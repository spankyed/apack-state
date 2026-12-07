// Prototype checks for the `elmdb` v3 (`hardwood`) durability output gate (`docs/planned/durability-gate.md`).
// Runs against `memory()`'s schedule-controlled durability frontier today; once `spankyed/elmdb#299` lands,
// `checks/store-elmdb.mts` will wire `transactWithReceipt` + `admin.durable` / `admin.waitDurable` so the same
// properties hold on real `elmdb` v3 alongside `@apackdev/orderings` interleaving checks.
//
//   npx vitest run durability-gate
import { deepStrictEqual, ok, strictEqual } from 'node:assert'
import { answered, forNet, state, type Defect, type StepLog } from '../src/index.ts'
import { nextTurn } from '../src/turn.ts'
import { run, system } from './checks.mts'
import { memory } from './store.mts'

type GateNet = {
  systems: {}
  surfaces: {}
  views: {}
  peers: { out: { events: { type: 'WROTE'; id: string } } }
}

const settle = () => new Promise<void>((resolve) => nextTurn(resolve))

run([
  [
    'holds answers, peer sends, and subscriber word until D advances while subsequent steps keep pipelining',
    async () => {
      const store = memory()
      store.holdDurability()
      const heard: string[] = []
      const subs: number[] = []
      const sys = system<GateNet>({ side: 'backend', transact: store.durability })
      sys.peer('out', (event) => heard.push(event.id))
      sys.subscribe(() => subs.push(subs.length + 1))

      const svc = sys.start(
        'svc',
        forNet<GateNet>()<{ data: { n: number } }, never, { INC: { args: { id: string }; answer: number } }>()({
          data: { n: 0 },
          answers: {
            INC: ({ id }, { data, tell }) => {
              const next = data.n + 1
              store.put('thread', id, { n: next })
              tell({ peer: 'out' }, { type: 'WROTE', id })
              return answered(next, { data: { n: next } })
            },
          },
        }),
      )
      // Zero-write start step released immediately when queue was empty.
      strictEqual(sys.idle(), true)
      strictEqual(subs.length, 1)

      let settled1: unknown
      let settled2: unknown
      const p1 = sys.ask(svc, 'INC', { id: 'a' }).then((r) => {
        settled1 = r
        return r
      })
      const p2 = sys.ask(svc, 'INC', { id: 'b' }).then((r) => {
        settled2 = r
        return r
      })

      await settle()
      // Both steps pipelined against committed rows, but nothing externally observable left before D.
      strictEqual(store.commits, 2)
      strictEqual(store.get('thread', 'b')?.n, 2)
      strictEqual(settled1, undefined)
      strictEqual(settled2, undefined)
      deepStrictEqual(heard, [])
      strictEqual(subs.length, 1)
      strictEqual(sys.idle(), false)

      // Advancing D to 1 releases only step 1; step 2 stays gated.
      store.advanceDurable(1)
      deepStrictEqual(await p1, { ok: true, value: 1 })
      strictEqual(settled2, undefined)
      deepStrictEqual(heard, ['a'])
      strictEqual(sys.idle(), false)

      // Advancing D to 2 releases step 2 and brings the system to rest.
      store.advanceDurable(2)
      deepStrictEqual(await p2, { ok: true, value: 2 })
      deepStrictEqual(heard, ['a', 'b'])
      strictEqual(sys.idle(), true)
      sys.stop()
    },
  ],
  [
    'zero-write step inherits tail seq when queue is non-empty and releases immediately when empty',
    async () => {
      const store = memory()
      store.holdDurability()
      const sys = system({ side: 'backend', transact: store.durability })
      const svc = sys.start(
        'svc',
        state<
          { data: { n: number } },
          never,
          { WRITE: { args: {}; answer: number }; READ: { args: {}; answer: number } }
        >()({
          data: { n: 0 },
          answers: {
            WRITE: (_, { data }) => {
              const next = data.n + 1
              store.put('thread', 't', { n: next })
              return answered(next, { data: { n: next } })
            },
            READ: (_, { data }) => data.n,
          },
        }),
      )

      // Queue empty: zero-write READ releases immediately without waiting on durability.
      deepStrictEqual(await sys.ask(svc, 'READ', {}), { ok: true, value: 0 })
      strictEqual(store.waitDurableCalls, 0)

      // Queue non-empty: READ saw speculative state n=1 and must wait behind WRITE's seq=1.
      let readOutcome: unknown
      const w = sys.ask(svc, 'WRITE', {})
      const r = sys.ask(svc, 'READ', {}).then((out) => {
        readOutcome = out
        return out
      })
      await settle()
      strictEqual(readOutcome, undefined)
      strictEqual(sys.idle(), false)

      store.advanceDurable(1)
      deepStrictEqual(await w, { ok: true, value: 1 })
      deepStrictEqual(await r, { ok: true, value: 1 })
      strictEqual(sys.idle(), true)
      sys.stop()
    },
  ],
  [
    'coalesces pipelined writing steps into one waitDurable call per group sync',
    async () => {
      const store = memory()
      store.holdDurability()
      const sys = system({ side: 'backend', transact: store.durability })
      const svc = sys.start(
        'svc',
        state<{ data: { n: number } }, never, { INC: { args: { id: string }; answer: number } }>()({
          data: { n: 0 },
          answers: {
            INC: ({ id }, { data }) => {
              const next = data.n + 1
              store.put('thread', id, { n: next })
              return answered(next, { data: { n: next } })
            },
          },
        }),
      )

      const p1 = sys.ask(svc, 'INC', { id: '1' })
      const p2 = sys.ask(svc, 'INC', { id: '2' })
      const p3 = sys.ask(svc, 'INC', { id: '3' })
      await settle()
      // Three pipelined writing steps share a single pending waitDurable call.
      strictEqual(store.commits, 3)
      strictEqual(store.waitDurableCalls, 1)

      // Advancing D past all 3 drains seq 1..3 in a single coalesced waitDurable call.
      store.advanceDurable(3)
      deepStrictEqual(await Promise.all([p1, p2, p3]), [
        { ok: true, value: 1 },
        { ok: true, value: 2 },
        { ok: true, value: 3 },
      ])
      strictEqual(store.waitDurableCalls, 1)
      strictEqual(sys.idle(), true)
      sys.stop()
    },
  ],
  [
    'durability lost from L releases durable prefix < L, drops seq >= L, and stops the system',
    async () => {
      const store = memory()
      store.holdDurability()
      const heard: string[] = []
      const defects: Defect[] = []
      const logs: StepLog[] = []
      const sys = system<GateNet>({
        side: 'backend',
        transact: store.durability,
        onDefect: (d) => defects.push(d),
        log: (l) => logs.push(l),
      })
      sys.peer('out', (event) => heard.push(event.id))

      const svc = sys.start(
        'svc',
        forNet<GateNet>()<{ data: { n: number } }, never, { INC: { args: { id: string }; answer: number } }>()({
          data: { n: 0 },
          answers: {
            INC: ({ id }, { data, tell }) => {
              const next = data.n + 1
              store.put('thread', id, { n: next })
              tell({ peer: 'out' }, { type: 'WROTE', id })
              return answered(next, { data: { n: next } })
            },
          },
        }),
      )

      const p1 = sys.ask(svc, 'INC', { id: 'kept' })
      const p2 = sys.ask(svc, 'INC', { id: 'lost' })
      await settle()
      strictEqual(heard.length, 0)

      // Commit 1 becomes durable, while commit 2 is lost from L = 2.
      store.loseFrom(2)
      const [out1, out2] = await Promise.all([p1, p2])
      deepStrictEqual(out1, { ok: true, value: 1 })
      strictEqual(!out2.ok && out2.failure.kind, 'failed')
      ok(!out2.ok && out2.failure.message.includes('nothing from it had left'))

      // Only the durable prefix left; nothing for seq >= 2 left; durable rows match prefix < 2.
      deepStrictEqual(heard, ['kept'])
      strictEqual(store.durableGet('thread', 'kept')?.n, 1)
      strictEqual(store.durableGet('thread', 'lost'), undefined)
      ok(defects.some((d) => d.message.includes('commit seq 2 was lost')))
      ok(logs.some((l) => l.status === 'lost'))

      // System stopped and refuses further asks.
      const after = await sys.ask(svc, 'INC', { id: 'after' })
      strictEqual(!after.ok && after.failure.kind, 'unavailable')
    },
  ],
  [
    'pre-commit throw under receipt+frontier reports definite nothing-changed refusal',
    async () => {
      const store = memory()
      const defects: Defect[] = []
      const sys = system({
        side: 'backend',
        transact: store.durability,
        onDefect: (d) => defects.push(d),
      })
      const svc = sys.start(
        'svc',
        state<{ data: { n: number } }, never, { INC: { args: {}; answer: number } }>()({
          data: { n: 0 },
          answers: {
            INC: (_, { data }) => {
              store.put('thread', 'a', { n: data.n + 1 })
              return answered(data.n + 1, { data: { n: data.n + 1 } })
            },
          },
        }),
      )

      store.failNext('WRITE_CONFLICT', 'abort')
      const out = await sys.ask(svc, 'INC', {})
      strictEqual(!out.ok && out.failure.kind, 'failed')
      ok(!out.ok && out.failure.message.includes('nothing in the database was changed'))
      ok(defects.some((d) => d.message.includes('nothing in the database was changed')))
      strictEqual(store.get('thread', 'a'), undefined)
    },
  ],
  [
    'system(host) rejects half-wired durability storage shapes at compile time',
    () => {
      const store = memory()
      const _missingFrontier = () =>
        // @ts-expect-error — transactWithReceipt cannot be wired without durable and waitDurable
        system({ side: 'backend', transact: { transactWithReceipt: store.durability.transactWithReceipt } })
      const _missingReceipt = () =>
        // @ts-expect-error — waitDurable cannot be wired without transactWithReceipt and durable
        system({ side: 'backend', transact: { waitDurable: store.durability.waitDurable } })
      ok(typeof _missingFrontier === 'function' && typeof _missingReceipt === 'function')
    },
  ],
])
