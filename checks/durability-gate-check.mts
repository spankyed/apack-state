// Prototype checks for the `elmdb` v3 (`hardwood`) durability output gate (`docs/planned/durability-gate.md`).
// Runs against `memory()`'s schedule-controlled durability frontier today; once `spankyed/elmdb#299` lands,
// `checks/store-elmdb.mts` will wire `transactWithReceipt` + `admin.durable` / `admin.waitDurable` so the same
// properties hold on real `elmdb` v3 alongside `@apackdev/orderings` interleaving checks.
//
//   npx vitest run durability-gate
import { deepStrictEqual, ok, strictEqual } from 'node:assert'
import { explore } from '@apackdev/orderings'
import { answered, forNet, state, type Defect, type StepLog, type Transact } from '../src/index.ts'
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

await run(
  [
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
        const exited: string[] = []
        const subRefs: string[][] = []
        let idleDuringStop: boolean | undefined
        const sys = system<GateNet>({
          side: 'backend',
          transact: store.durability,
          onDefect: (d) => defects.push(d),
          log: (l) => logs.push(l),
        })
        sys.peer('out', (event) => heard.push(event.id))
        sys.subscribe((refs) => {
          subRefs.push([...refs])
          if (Object.keys(sys.snapshot()).length === 0) idleDuringStop = sys.idle()
        })

        const svc = sys.start(
          'svc',
          forNet<GateNet>()<{ data: { n: number } }, never, { INC: { args: { id: string }; answer: number } }>()({
            data: { n: 0 },
            setup: ({ onExit }) => {
              onExit(() => {
                exited.push('svc')
              })
            },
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
        sys.start(
          'other',
          state<{}>()({
            setup: ({ onExit }) => {
              onExit(() => {
                exited.push('other')
              })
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
        deepStrictEqual(exited, ['other', 'svc'])
        strictEqual(subRefs.length, 4)
        ok(subRefs.at(-1)?.includes('svc'))
        strictEqual(idleDuringStop, false)
        strictEqual(defects.length, 1)
        ok(defects.some((d) => d.message.includes('commit seq 2 was lost')))
        const lostLog = logs.find((l) => l.status === 'lost')
        ok(lostLog)
        ok(lostLog.sent.some((s) => s.kind === 'answer' && s.outcome === 'failed'))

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
    [
      'own-work launches (calls and loads) wait for D and never launch for a lost suffix',
      async () => {
        const store = memory()
        store.holdDurability()
        const callLaunches: string[] = []
        const loadLaunches: string[] = []
        const sys = system({ side: 'backend', transact: store.durability, onDefect: () => {} })
        const svc = sys.start(
          'svc',
          state<
            { data: { n: number; keys: Record<string, true> }; calls: { writeExt: { each: { id: string } } } },
            never,
            { DO: { args: { id: string }; answer: number } }
          >()({
            data: { n: 0, keys: {} },
            loads: (load) => ({
              watch: load({
                each: 'keys',
                args: (key) => key,
                work: (key) => {
                  loadLaunches.push(key)
                  return key
                },
                done: () => {},
              }),
            }),
            calls: ({ each }) => ({
              writeExt: each({
                work: ({ id }) => {
                  callLaunches.push(id)
                  return id
                },
                done: () => {},
              }),
            }),
            answers: {
              DO: ({ id }, { data, call }) => {
                const next = data.n + 1
                store.put('thread', id, { n: next })
                call('writeExt', id, { id })
                return answered(next, { data: { n: next, keys: { ...data.keys, [id]: true } } })
              },
            },
          }),
        )

        const p1 = sys.ask(svc, 'DO', { id: 'first' })
        const p2 = sys.ask(svc, 'DO', { id: 'second' })
        await settle()
        strictEqual(store.commits, 2)
        deepStrictEqual(callLaunches, [])
        deepStrictEqual(loadLaunches, [])

        // Advance D to 1: only step 1's call and load may launch; step 2 stays gated.
        store.advanceDurable(1)
        deepStrictEqual(await p1, { ok: true, value: 1 })
        deepStrictEqual(callLaunches, ['first'])
        deepStrictEqual(loadLaunches, ['first'])

        // Lose from seq 2: step 2's call and load never launch.
        store.loseFrom(2)
        const out2 = await p2
        strictEqual(!out2.ok && out2.failure.kind, 'failed')
        await settle()
        deepStrictEqual(callLaunches, ['first'])
        deepStrictEqual(loadLaunches, ['first'])
        strictEqual(sys.idle(), true)
      },
    ],
    [
      'pre-commit throw on a later step keeps earlier held commits pending waitDurable (durable, lost, or failed wait)',
      async () => {
        // 1a. Later step fails pre-commit, earlier held commit becomes durable and releases.
        {
          const store = memory()
          store.holdDurability()
          const heard: string[] = []
          const logs: StepLog[] = []
          const sys = system<GateNet>({
            side: 'backend',
            transact: store.durability,
            onDefect: () => {},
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

          let p1Settled: unknown
          const p1 = sys.ask(svc, 'INC', { id: 'kept' }).then((r) => {
            p1Settled = r
            return r
          })
          await settle()
          strictEqual(p1Settled, undefined)

          store.failNext('WRITE_CONFLICT', 'abort')
          const out2 = await sys.ask(svc, 'INC', { id: 'conflicted' })
          strictEqual(!out2.ok && out2.failure.kind, 'failed')
          ok(!out2.ok && out2.failure.message.includes('nothing in the database was changed'))
          // Step 1 was NOT prematurely dropped as lost!
          strictEqual(p1Settled, undefined)
          deepStrictEqual(heard, [])
          strictEqual(sys.idle(), false)

          store.advanceDurable(1)
          deepStrictEqual(await p1, { ok: true, value: 1 })
          deepStrictEqual(heard, ['kept'])
          strictEqual(store.durableGet('thread', 'kept')?.n, 1)
          strictEqual(store.durableGet('thread', 'conflicted'), undefined)
          ok(
            logs.some((l) => l.status === 'committed' && l.sent.some((s) => s.kind === 'answer' && s.outcome === 'ok')),
          )
          strictEqual(sys.idle(), true)
        }

        // 1b. Later step fails pre-commit, then earlier held commit actually loses durability.
        {
          const store = memory()
          store.holdDurability()
          const heard: string[] = []
          const defects: Defect[] = []
          let subCalls = 0
          const sys = system<GateNet>({
            side: 'backend',
            transact: store.durability,
            onDefect: (d) => defects.push(d),
          })
          sys.peer('out', (event) => heard.push(event.id))
          sys.subscribe(() => {
            subCalls++
          })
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

          const p1 = sys.ask(svc, 'INC', { id: 'also-lost' })
          await settle()
          store.failNext('WRITE_CONFLICT', 'abort')
          const out2 = await sys.ask(svc, 'INC', { id: 'conflicted' })
          strictEqual(!out2.ok && out2.failure.kind, 'failed')
          const subsAfterPreCommit = subCalls

          store.loseFrom(1)
          const out1 = await p1
          strictEqual(!out1.ok && out1.failure.kind, 'failed')
          ok(!out1.ok && out1.failure.message.includes('nothing from it had left'))
          deepStrictEqual(heard, [])
          strictEqual(subCalls, subsAfterPreCommit)
          strictEqual(defects.length, 2)
          ok(defects.some((d) => d.message.includes('commit seq 1 was lost')))
          strictEqual(sys.idle(), true)
        }

        // 1c. Later step fails pre-commit, then earlier held commit's waitDurable rejects (unknown outcome).
        {
          const store = memory()
          store.holdDurability()
          const sys = system({ side: 'backend', transact: store.durability, onDefect: () => {} })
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

          const p1 = sys.ask(svc, 'INC', { id: 'unknown' })
          await settle()
          store.failNext('WRITE_CONFLICT', 'abort')
          await sys.ask(svc, 'INC', { id: 'conflicted' })

          store.failWait(new Error('device io failed'))
          const out1 = await p1
          strictEqual(!out1.ok && out1.failure.kind, 'failed')
          ok(!out1.ok && out1.failure.message.includes('whether its rows were kept is unknown'))
          ok(!out1.ok && !out1.failure.message.includes('was lost before reaching disk'))
          strictEqual(sys.idle(), true)
        }
      },
    ],
    [
      'read-only step reading a non-durable external commit waits on readSeq even when gated queue is empty',
      async () => {
        const store = memory()
        store.holdDurability()
        const sys = system({ side: 'backend', transact: store.durability, onDefect: () => {} })
        const svc = sys.start(
          'svc',
          state<{}, never, { READ_EXT: { args: { id: string }; answer: number | null } }>()({
            answers: {
              READ_EXT: ({ id }) => {
                const row = store.get('thread', id)
                return row ? (row.n as number) : null
              },
            },
          }),
        )
        strictEqual(sys.idle(), true)

        // External process commits seq = 1 while D = 0; this system's gated queue is empty!
        store.otherProcess((w) => w.put('thread', 'ext', { n: 42 }))
        strictEqual(store.currentSeq, 1)
        strictEqual(store.durableWatermark, 0)

        let settled: unknown
        const p = sys.ask(svc, 'READ_EXT', { id: 'ext' }).then((r) => {
          settled = r
          return r
        })
        await settle()
        // Must NOT leak non-durable external commit before D >= readSeq (1).
        strictEqual(settled, undefined)
        strictEqual(sys.idle(), false)
        strictEqual(store.waitDurableCalls, 1)

        store.advanceDurable(1)
        deepStrictEqual(await p, { ok: true, value: 42 })
        strictEqual(sys.idle(), true)

        // External commit seq = 2 that is already lost before read: read drops synchronously without another waitDurable.
        store.otherProcess((w) => w.put('thread', 'gone', { n: 99 }))
        store.loseFrom(2)
        const lostRead = await sys.ask(svc, 'READ_EXT', { id: 'gone' })
        strictEqual(!lostRead.ok && lostRead.failure.kind, 'failed')
        ok(!lostRead.ok && lostRead.failure.message.includes('nothing from it had left'))
        strictEqual(store.waitDurableCalls, 1)
        strictEqual(sys.idle(), true)
      },
    ],
    [
      'durability gate enforces speculative tailSeq barrier, non-reentrant flushing, stale waiter ignoring, and unsaid cleanup',
      async () => {
        // 1. Zero-write step returning readSeq=0 inherits gated tailSeq (so coalesced wait targets seq 2, not 0)
        //    and stays in FIFO order even when durability flips to 'durable' before the queue drains.
        {
          let depth = 0
          let seq = 0
          let wrote = false
          const statuses = new Map<number, 'durable' | 'not_yet'>([
            [0, 'durable'],
            [1, 'not_yet'],
            [2, 'not_yet'],
          ])
          const waitTargets: number[] = []
          const waiters = new Map<number, (s: 'durable' | 'lost') => void>()
          const host: Transact = {
            transactWithReceipt: (fn) => {
              const outer = depth === 0
              depth++
              try {
                const value = fn()
                if (!outer) return { value, seq: null, readSeq: 0 }
                if (wrote) {
                  wrote = false
                  seq++
                  return { value, seq, readSeq: 0 }
                }
                return { value, seq: null, readSeq: 0 }
              } finally {
                depth--
              }
            },
            durable: (s) => statuses.get(s) ?? 'not_yet',
            waitDurable: (target) => {
              waitTargets.push(target)
              return new Promise<'durable' | 'lost'>((resolve) => {
                waiters.set(target, resolve)
              })
            },
          }
          const releaseOrder: string[] = []
          const sys = system({ side: 'backend', transact: host })
          const svc = sys.start(
            'svc',
            state<
              { data: { n: number } },
              never,
              { W: { args: {}; answer: number }; R: { args: {}; answer: number } }
            >()({
              data: { n: 0 },
              answers: {
                W: (_, { data }) => {
                  wrote = true
                  return answered(data.n + 1, { data: { n: data.n + 1 } })
                },
                R: (_, { data }) => data.n,
              },
            }),
          )
          const pw1 = sys.ask(svc, 'W', {}).then((r) => {
            releaseOrder.push('w1')
            return r
          })
          const pw2 = sys.ask(svc, 'W', {}).then((r) => {
            releaseOrder.push('w2')
            return r
          })
          let rSettled: unknown
          const pr = sys.ask(svc, 'R', {}).then((r) => {
            rSettled = r
            releaseOrder.push('r1')
            return r
          })
          await settle()
          strictEqual(rSettled, undefined)
          statuses.set(1, 'durable')
          waiters.get(1)!('durable')
          deepStrictEqual(await pw1, { ok: true, value: 1 })
          await settle()
          // Because R inherited tailSeq = 2, the coalesced wait for [W2, R] MUST target 2 (not 0).
          deepStrictEqual(waitTargets, [1, 2])
          // Flip seq 2 to durable synchronously BEFORE R2 arrives (while gated is still non-empty): FIFO must hold!
          statuses.set(2, 'durable')
          const pr2 = sys.ask(svc, 'R', {}).then((r) => {
            releaseOrder.push('r2')
            return r
          })
          waiters.get(2)!('durable')
          deepStrictEqual(await pw2, { ok: true, value: 2 })
          deepStrictEqual(await pr, { ok: true, value: 2 })
          deepStrictEqual(await pr2, { ok: true, value: 2 })
          deepStrictEqual(releaseOrder, ['w1', 'w2', 'r1', 'r2'])
          sys.stop()
        }

        // 2. Re-entrant sends during releaseConfirmed and settleGatedStop queue cleanly (flushing=true),
        //    and stale waiters settling after stop are ignored.
        {
          let depth = 0
          let seq = 0
          let started = false
          const states = new Map<number, 'durable' | 'not_yet' | 'lost'>([[0, 'durable']])
          const waiters: Array<(s: 'durable' | 'lost') => void> = []
          const host: Transact = {
            transactWithReceipt: (fn) => {
              const outer = depth === 0
              const readSeq = seq
              depth++
              try {
                const value = fn()
                if (!outer) return { value, seq: null, readSeq }
                if (!started) {
                  started = true
                  return { value, seq: null, readSeq }
                }
                seq++
                if (!states.has(seq)) states.set(seq, 'not_yet')
                return { value, seq, readSeq }
              } finally {
                depth--
              }
            },
            durable: (s) => states.get(s) ?? 'not_yet',
            waitDurable: () =>
              new Promise<'durable' | 'lost'>((resolve) => {
                waiters.push(resolve)
              }),
          }
          const order: string[] = []
          const defects: Defect[] = []
          const sys = system<GateNet>({ side: 'backend', transact: host, onDefect: (d) => defects.push(d) })
          let svcRef!: { ref: string }
          sys.peer('out', (event) => {
            order.push(`peer:${event.id}`)
            if (event.id === 'a') {
              sys.send(svcRef as never, { type: 'PING' } as never)
              order.push('after-reentrant-send')
            }
          })
          svcRef = sys.start(
            'svc',
            forNet<GateNet>()<
              { data: { n: number } },
              { type: 'PING' },
              { INC: { args: { id: string }; answer: number } }
            >()({
              data: { n: 0 },
              on: {
                PING: () => {
                  order.push('handled-ping')
                },
              },
              answers: {
                INC: ({ id }, { data, tell }) => {
                  tell({ peer: 'out' }, { type: 'WROTE', id })
                  return answered(data.n + 1, { data: { n: data.n + 1 } })
                },
              },
            }),
          )
          const p1 = sys.ask(svcRef as never, 'INC', { id: 'a' })
          await settle()
          states.set(1, 'durable')
          waiters[0]!('durable')
          await p1
          await settle()
          // Release PING's commit (seq 2) so the queue drains cleanly before the stale-waiter check.
          states.set(2, 'durable')
          waiters[1]!('durable')
          await settle()
          // Because flushing=true during releaseConfirmed, PING ran AFTER peer callback finished, never re-entrantly!
          deepStrictEqual(order.slice(0, 3), ['peer:a', 'after-reentrant-send', 'handled-ping'])

          // Now queue seq 3 (not_yet), keep its waiter UNRESOLVED while seq 3 & 4 flip to lost and seq 4 triggers
          // synchronous resolveLost (rotating waitToken); then resolve the stale waiter — must be ignored!
          const p3 = sys.ask(svcRef as never, 'INC', { id: 'c' })
          await settle()
          const staleWaiter = waiters.at(-1)!
          states.set(3, 'lost')
          states.set(4, 'lost')
          const p4 = sys.ask(svcRef as never, 'INC', { id: 'd' })
          await Promise.all([p3, p4])
          const defectsAtStop = defects.length
          staleWaiter('lost')
          await settle()
          await settle()
          strictEqual(defects.length, defectsAtStop)
        }

        // 3. `settleGatedStop` runs under `flushing = true` (observed via `sys.idle() === false` with pending === 0)
        //    and flushes `stopLeaving` (settling an open async ask as abandoned) when stopping on durability loss.
        {
          const store = memory()
          store.holdDurability()
          let idleDuringStop: boolean | undefined
          const sys = system({ side: 'backend', transact: store.durability, onDefect: () => {} })
          sys.subscribe(() => {
            if (Object.keys(sys.snapshot()).length === 0) idleDuringStop = sys.idle()
          })
          const svc = sys.start(
            'svc',
            state<{ data: { n: number } }, { type: 'WRITE' }, { HOLD: { args: {}; answer: string } }>()({
              data: { n: 0 },
              on: {
                WRITE: (_, { data }) => {
                  store.put('thread', 'k', { n: data.n + 1 })
                  return { data: { n: data.n + 1 } }
                },
              },
              answers: {
                HOLD: async (_, { signal }) =>
                  await new Promise<string>((resolve) => {
                    signal.addEventListener('abort', () => resolve('aborted'), { once: true })
                  }),
              },
            }),
          )
          // Open an async ask so `end(ref)` produces a `stopLeaving` entry (`abandoned`) when `loseFrom` fires.
          const holdOutcome = sys.ask(svc, 'HOLD', {})
          await settle()
          sys.send(svc, { type: 'WRITE' })
          await settle()
          store.loseFrom(1)
          const settledHold = await holdOutcome
          await settle()
          strictEqual(!settledHold.ok && settledHold.failure.kind, 'abandoned')
          strictEqual(sys.idle(), true)
          // Also verify `flushing = true` with zero pending asks (pure `sys.send` write + `loseFrom`).
          const store2 = memory()
          store2.holdDurability()
          const sys2 = system({ side: 'backend', transact: store2.durability, onDefect: () => {} })
          sys2.subscribe(() => {
            if (Object.keys(sys2.snapshot()).length === 0) idleDuringStop = sys2.idle()
          })
          const svc2 = sys2.start(
            'svc2',
            state<{ data: { n: number } }, { type: 'WRITE' }>()({
              data: { n: 0 },
              on: {
                WRITE: (_, { data }) => {
                  store2.put('thread', 'k', { n: data.n + 1 })
                  return { data: { n: data.n + 1 } }
                },
              },
            }),
          )
          sys2.send(svc2, { type: 'WRITE' })
          await settle()
          store2.loseFrom(1)
          await settle()
          await settle()
          strictEqual(idleDuringStop, false)
          strictEqual(sys2.idle(), true)
        }

        // 4. A non-lost step arriving after seq 1 flipped durable (before waitDurable(1) resolves) does not release seq 1
        //    synchronously via resolveLost; it stays queued until durabilityLane delivers waitDurable(1).
        {
          let depth = 0
          let seq = 0
          let started = false
          const statuses = new Map<number, 'durable' | 'not_yet'>([
            [0, 'durable'],
            [1, 'not_yet'],
            [2, 'not_yet'],
          ])
          const waiters = new Map<number, (s: 'durable' | 'lost') => void>()
          const host: Transact = {
            transactWithReceipt: (fn) => {
              const outer = depth === 0
              const readSeq = seq
              depth++
              try {
                const value = fn()
                if (!outer) return { value, seq: null, readSeq }
                if (!started) {
                  started = true
                  return { value, seq: null, readSeq }
                }
                seq++
                return { value, seq, readSeq }
              } finally {
                depth--
              }
            },
            durable: (s) => statuses.get(s) ?? 'not_yet',
            waitDurable: (target) =>
              new Promise<'durable' | 'lost'>((resolve) => {
                waiters.set(target, resolve)
              }),
          }
          const sys = system({ side: 'backend', transact: host })
          const svc = sys.start(
            'svc',
            state<{}, never, { W: { args: { v: number }; answer: number } }>()({
              answers: { W: ({ v }) => v },
            }),
          )
          let p1Settled = false
          const p1 = sys.ask(svc, 'W', { v: 1 }).then((r) => {
            p1Settled = true
            return r
          })
          await settle()
          // Flip seq 1 to durable without resolving waitDurable(1) yet, then commit seq 2 (not_yet).
          statuses.set(1, 'durable')
          const p2 = sys.ask(svc, 'W', { v: 2 })
          await settle()
          strictEqual(p1Settled, false)
          waiters.get(1)!('durable')
          deepStrictEqual(await p1, { ok: true, value: 1 })
          statuses.set(2, 'durable')
          waiters.get(2)!('durable')
          deepStrictEqual(await p2, { ok: true, value: 2 })
          sys.stop()
        }
      },
    ],
    [
      'waitDurable rejection or throw releases confirmed durable prefix and settles unsettled asks as unknown outcome',
      async () => {
        // Async rejection: seq 1 confirmed durable, seq 2 still unsettled when waitDurable(2) rejects.
        {
          const store = memory()
          store.holdDurability()
          const heard: string[] = []
          const defects: Defect[] = []
          const sys = system<GateNet>({
            side: 'backend',
            transact: store.durability,
            onDefect: (d) => defects.push(d),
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

          const p1 = sys.ask(svc, 'INC', { id: 'a' })
          const p2 = sys.ask(svc, 'INC', { id: 'b' })
          await settle()
          // Both steps coalesced onto one waitDurable(2); advance D to 1 (does not resolve waitDurable(2)), then fail wait.
          store.advanceDurable(1)
          store.failWait(new Error('sync daemon unreachable'))

          const [out1, out2] = await Promise.all([p1, p2])
          deepStrictEqual(out1, { ok: true, value: 1 })
          strictEqual(!out2.ok && out2.failure.kind, 'failed')
          ok(!out2.ok && out2.failure.message.includes('whether its rows were kept is unknown'))
          ok(!out2.ok && !out2.failure.message.includes('was lost before reaching disk'))
          deepStrictEqual(heard, ['a'])
          ok(
            defects.some(
              (d) => d.message.includes('durability wait failed') && d.message.includes('sync daemon unreachable'),
            ),
          )
          strictEqual(sys.idle(), true)
        }

        // Synchronous throw from waitDurable reports the same unknown-outcome refusal.
        {
          let seq = 0
          const throwingHost: Transact = {
            transactWithReceipt: (fn) => {
              const readSeq = seq
              const value = fn()
              seq++
              return { value, seq, readSeq }
            },
            durable: () => 'not_yet',
            waitDurable: () => {
              throw new Error('sync exploded')
            },
          }
          const defects: Defect[] = []
          const sys = system({ side: 'backend', transact: throwingHost, onDefect: (d) => defects.push(d) })
          const svc = sys.start(
            'svc',
            state<{}, never, { PING: { args: {}; answer: string } }>()({
              answers: { PING: () => 'ok' },
            }),
          )
          const out = await sys.ask(svc, 'PING', {})
          strictEqual(!out.ok && out.failure.kind, 'failed')
          ok(!out.ok && out.failure.message.includes('whether its rows were kept is unknown'))
          ok(defects.some((d) => d.message.includes('sync exploded')))
          strictEqual(sys.idle(), true)
        }
      },
    ],
    [
      'partial loss waits on earlier unsettled commit before dropping lost suffix',
      async () => {
        // Custom depth-aware frontier where coalesced waitDurable(3) reports lost while seq 2 is still not_yet,
        // then seq 2 settles durable and seq 3 drops as lost.
        let depth = 0
        let seq = 0
        let started = false
        const states = new Map<number, 'durable' | 'not_yet' | 'lost'>([
          [0, 'durable'],
          [1, 'not_yet'],
          [2, 'not_yet'],
          [3, 'not_yet'],
        ])
        const waiters = new Map<number, (state: 'durable' | 'lost') => void>()
        const customHost: Transact = {
          transactWithReceipt: (fn) => {
            const outer = depth === 0
            const readSeq = seq
            depth++
            try {
              const value = fn()
              if (!outer) return { value, seq: null, readSeq }
              if (!started) {
                started = true
                return { value, seq: null, readSeq }
              }
              seq++
              return { value, seq, readSeq }
            } finally {
              depth--
            }
          },
          durable: (s) => states.get(s) ?? 'not_yet',
          waitDurable: (s) =>
            new Promise<'durable' | 'lost'>((resolve) => {
              waiters.set(s, resolve)
            }),
        }
        const defects: Defect[] = []
        const sys = system({ side: 'backend', transact: customHost, onDefect: (d) => defects.push(d) })
        const svc = sys.start(
          'svc',
          state<{}, never, { WRITE: { args: { v: number }; answer: number } }>()({
            answers: { WRITE: ({ v }) => v },
          }),
        )

        let out2Settled: unknown
        const p1 = sys.ask(svc, 'WRITE', { v: 1 })
        const p2 = sys.ask(svc, 'WRITE', { v: 2 }).then((r) => {
          out2Settled = r
          return r
        })
        const p3 = sys.ask(svc, 'WRITE', { v: 3 })
        await settle()
        // First wait targets seq 1 (pushed by step 1); completing seq 1 coalesces seq 2 and seq 3 onto waitDurable(3).
        states.set(1, 'durable')
        waiters.get(1)!('durable')
        deepStrictEqual(await p1, { ok: true, value: 1 })
        await settle()
        ok(waiters.has(3))

        // Coalesced waitDurable(3) reports lost while seq 2 is still not_yet.
        states.set(3, 'lost')
        waiters.get(3)!('lost')
        await settle()
        await settle()
        // Seq 2 must NOT be released or dropped while still not_yet; kernel must wait on seq 2.
        strictEqual(out2Settled, undefined)
        ok(waiters.has(2))

        // Seq 2 settles durable: seq 2 releases and seq 3 drops as lost.
        states.set(2, 'durable')
        waiters.get(2)!('durable')
        const [r2, r3] = await Promise.all([p2, p3])
        deepStrictEqual(r2, { ok: true, value: 2 })
        strictEqual(!r3.ok && r3.failure.kind, 'failed')
        ok(!r3.ok && r3.failure.message.includes('nothing from it had left'))
        ok(defects.some((d) => d.message.includes('commit seq 3 was lost')))
        strictEqual(sys.idle(), true)
      },
    ],
    [
      'cross-epoch stop words each dropped commit by its own durable(seq) status and waits on head when tail resolves early',
      async () => {
        const E1 = 2 ** 32
        // 1. a1 durable in epoch 1, a2 lost in epoch 1, b durable in epoch 2, c still not_yet in epoch 2.
        {
          const a1 = E1 + 9
          const a2 = E1 + 10
          const b = 2 * E1 + 2
          const c = 2 * E1 + 3
          const seqs = [a1, a2, b, c]
          let next = 0
          let depth = 0
          let last = 0
          let started = false
          const truth = new Map<number, 'durable' | 'not_yet' | 'lost'>([[0, 'durable']])
          const waiters: Array<{ readonly seq: number; readonly resolve: (s: 'durable' | 'lost') => void }> = []
          const host: Transact = {
            transactWithReceipt: (fn) => {
              const outer = depth === 0
              depth++
              try {
                const value = fn()
                if (!outer) return { value, seq: null, readSeq: last }
                if (!started) {
                  started = true
                  return { value, seq: null, readSeq: last }
                }
                const seq = seqs[next++]!
                const readSeq = last
                last = seq
                truth.set(seq, 'not_yet')
                return { value, seq, readSeq }
              } finally {
                depth--
              }
            },
            durable: (s) => truth.get(s) ?? 'not_yet',
            waitDurable: (s) =>
              new Promise<'durable' | 'lost'>((resolve) => {
                waiters.push({ seq: s, resolve })
              }),
          }
          const sys = system({ side: 'backend', transact: host, onDefect: () => {} })
          const svc = sys.start(
            'svc',
            state<{ data: { n: number } }, never, { W: { args: {}; answer: number } }>()({
              data: { n: 0 },
              answers: { W: (_, { data }) => answered(data.n + 1, { data: { n: data.n + 1 } }) },
            }),
          )
          const asks = [
            sys.ask(svc, 'W', {}),
            sys.ask(svc, 'W', {}),
            sys.ask(svc, 'W', {}),
            sys.ask(svc, 'W', {}),
          ] as const
          await settle()
          truth.set(a1, 'durable')
          truth.set(a2, 'lost')
          truth.set(b, 'durable')
          truth.set(c, 'not_yet')
          // Drain waiters: a1 releases ok, then tail wait on c/b triggers resolveLost on lost head a2.
          while (waiters.length > 0) {
            const w = waiters.shift()!
            const s = truth.get(w.seq)
            w.resolve(s === 'durable' ? 'durable' : 'lost')
            await settle()
            await settle()
          }
          const [o1, o2, o3, o4] = await Promise.all(asks)
          deepStrictEqual(o1, { ok: true, value: 1 })
          strictEqual(!o2.ok && o2.failure.kind, 'failed')
          ok(!o2.ok && o2.failure.message.includes('was lost before reaching disk'))
          strictEqual(!o3.ok && o3.failure.kind, 'failed')
          ok(!o3.ok && o3.failure.message.includes("This step's rows were kept"))
          ok(!o3.ok && o3.failure.message.includes('must not be retried'))
          ok(!o3.ok && !o3.failure.message.includes('unknown'))
          ok(!o3.ok && !o3.failure.message.includes('was lost before reaching disk'))
          strictEqual(!o4.ok && o4.failure.kind, 'failed')
          ok(!o4.ok && o4.failure.message.includes('whether its rows were kept is unknown'))
          ok(!o4.ok && !o4.failure.message.includes('was lost before reaching disk'))
          strictEqual(sys.idle(), true)
        }

        // 2. Tail (b, epoch 2) resolves durable while head (a2, epoch 1) is still not_yet: kernel waits on head (a2)
        //    instead of spinning on tail (b), then releases both in order once a2 becomes durable.
        {
          const a1 = E1 + 1
          const a2 = E1 + 2
          const b = 2 * E1 + 1
          const seqs = [a1, a2, b]
          let next = 0
          let depth = 0
          let last = 0
          let started = false
          const truth = new Map<number, 'durable' | 'not_yet' | 'lost'>([[0, 'durable']])
          const waitTargets: number[] = []
          const waiters = new Map<number, (s: 'durable' | 'lost') => void>()
          const host: Transact = {
            transactWithReceipt: (fn) => {
              const outer = depth === 0
              depth++
              try {
                const value = fn()
                if (!outer) return { value, seq: null, readSeq: last }
                if (!started) {
                  started = true
                  return { value, seq: null, readSeq: last }
                }
                const seq = seqs[next++]!
                const readSeq = last
                last = seq
                truth.set(seq, 'not_yet')
                return { value, seq, readSeq }
              } finally {
                depth--
              }
            },
            durable: (s) => truth.get(s) ?? 'not_yet',
            waitDurable: (s) => {
              waitTargets.push(s)
              return new Promise<'durable' | 'lost'>((resolve) => {
                waiters.set(s, resolve)
              })
            },
          }
          const sys = system({ side: 'backend', transact: host })
          const svc = sys.start(
            'svc',
            state<{ data: { n: number } }, never, { W: { args: {}; answer: number } }>()({
              data: { n: 0 },
              answers: { W: (_, { data }) => answered(data.n + 1, { data: { n: data.n + 1 } }) },
            }),
          )
          const p1 = sys.ask(svc, 'W', {})
          const p2 = sys.ask(svc, 'W', {})
          const p3 = sys.ask(svc, 'W', {})
          await settle()
          // Release a1 so the next coalesced wait targets tail b.
          truth.set(a1, 'durable')
          waiters.get(a1)!('durable')
          deepStrictEqual(await p1, { ok: true, value: 1 })
          await settle()
          deepStrictEqual(waitTargets, [a1, b])
          // Tail b resolves durable while head a2 is still not_yet -> kernel switches to waitDurable(a2).
          truth.set(b, 'durable')
          waiters.get(b)!('durable')
          await settle()
          await settle()
          deepStrictEqual(waitTargets, [a1, b, a2])
          // Head a2 becomes durable -> both a2 and b release cleanly.
          truth.set(a2, 'durable')
          waiters.get(a2)!('durable')
          deepStrictEqual(await Promise.all([p2, p3]), [
            { ok: true, value: 2 },
            { ok: true, value: 3 },
          ])
          strictEqual(sys.idle(), true)
          sys.stop()
        }
      },
    ],
  ],
  async ({ every }) => {
    for (const mode of ['all-durable', 'lose-at-1', 'lose-at-2', 'fail-wait'] as const) {
      await every(`model property #3 (${mode}): no output or write launch leaves ahead of D or for a lost suffix`, () =>
        explore((schedule) => {
          const store = memory()
          store.holdDurability()
          const launched: Array<{ readonly id: string; readonly barrier: number; readonly watermarkAtLaunch: number }> =
            []
          const heard: Array<{ readonly id: string; readonly barrier: number; readonly watermarkAtSend: number }> = []
          const answerBarriers = new Map<string, number>()

          const sys = system<GateNet>({
            side: 'backend',
            transact: store.durability,
            later: schedule.later,
            onDefect: () => {},
          })
          sys.peer('out', (event) => {
            const barrier = answerBarriers.get(event.id) ?? 0
            heard.push({ id: event.id, barrier, watermarkAtSend: store.durableWatermark })
          })

          const svc = sys.start(
            'svc',
            forNet<GateNet>()<
              { data: { n: number }; calls: { extWrite: { each: { id: string; barrier: number } } } },
              never,
              {
                WRITE: { args: { id: string }; answer: number }
                READ_EXT: { args: {}; answer: number | null }
              }
            >()({
              data: { n: 0 },
              calls: ({ each }) => ({
                extWrite: each({
                  work: ({ id, barrier }) => {
                    launched.push({ id, barrier, watermarkAtLaunch: store.durableWatermark })
                    return id
                  },
                  done: () => {},
                }),
              }),
              answers: {
                WRITE: ({ id }, { data, tell, call }) => {
                  const next = data.n + 1
                  const barrier = store.currentSeq + 1
                  answerBarriers.set(id, barrier)
                  store.put('thread', id, { n: next })
                  tell({ peer: 'out' }, { type: 'WROTE', id })
                  call('extWrite', id, { id, barrier })
                  return answered(next, { data: { n: next } })
                },
                READ_EXT: () => {
                  const row = store.get('thread', 'ext')
                  return row ? (row.n as number) : null
                },
              },
            }),
          )

          let o1: { ok: boolean; failure?: { kind: string; message: string } } | undefined
          let o2: { ok: boolean; failure?: { kind: string; message: string } } | undefined
          let rOut: { ok: boolean; failure?: { kind: string; message: string } } | undefined
          let rWatermark = -1
          let rObservedBarrier = 0

          schedule.does(
            'writes',
            [
              'write w1',
              () => {
                void sys.ask(svc, 'WRITE', { id: 'w1' }).then((out) => {
                  o1 = out as typeof o1
                })
              },
            ],
            [
              'write w2',
              () => {
                void sys.ask(svc, 'WRITE', { id: 'w2' }).then((out) => {
                  o2 = out as typeof o2
                })
              },
            ],
          )
          schedule.does('external', [
            'external commit and read',
            () => {
              store.otherProcess((w) => w.put('thread', 'ext', { n: 7 }))
              rObservedBarrier = store.currentSeq
              void sys.ask(svc, 'READ_EXT', {}).then((out) => {
                rOut = out as typeof rOut
                rWatermark = store.durableWatermark
              })
            },
          ])
          if (mode === 'all-durable') {
            schedule.does(
              'sync',
              ['advance D to 1', () => store.advanceDurable(1)],
              ['advance D to latest', () => store.advanceDurable()],
              ['advance D to final', () => store.advanceDurable()],
            )
          } else if (mode === 'lose-at-1') {
            schedule.does('sync', ['lose from 1', () => store.loseFrom(1)])
          } else if (mode === 'lose-at-2') {
            schedule.does('sync', ['lose from 2', () => store.loseFrom(2)])
          } else {
            schedule.does(
              'sync',
              ['advance D to 1', () => store.advanceDurable(1)],
              ['refuse waitDurable', () => store.failWait(new Error('sync refused'))],
            )
          }

          return () => {
            // 1. Output & launch gate: nothing with barrier > D ever left or launched.
            for (const item of heard) {
              ok(
                item.barrier <= item.watermarkAtSend,
                `[${mode}] peer send ${item.id} (barrier ${item.barrier}) left at D=${item.watermarkAtSend}`,
              )
            }
            for (const item of launched) {
              ok(
                item.barrier <= item.watermarkAtLaunch,
                `[${mode}] call launch ${item.id} (barrier ${item.barrier}) ran at D=${item.watermarkAtLaunch}`,
              )
            }
            if (rOut?.ok) {
              ok(
                rObservedBarrier <= rWatermark,
                `[${mode}] read answer (barrier ${rObservedBarrier}) left at D=${rWatermark}`,
              )
            }

            // 2. Lost suffix & restart consistency: nothing >= L ever left/launched; durable rows match released prefix.
            if (mode === 'lose-at-1') {
              strictEqual(o1?.ok, false)
              strictEqual(o2?.ok, false)
              deepStrictEqual(heard, [])
              deepStrictEqual(launched, [])
              strictEqual(store.durableGet('thread', 'w1'), undefined)
              strictEqual(store.durableGet('thread', 'w2'), undefined)
            } else if (mode === 'lose-at-2') {
              for (const item of heard) ok(item.barrier < 2)
              for (const item of launched) ok(item.barrier < 2)
              strictEqual(store.durableGet('thread', 'w2'), undefined)
            } else if (mode === 'all-durable') {
              if (o1) strictEqual(o1.ok, true)
              if (o2) strictEqual(o2.ok, true)
              if (store.durableWatermark >= (answerBarriers.get('w1') ?? 999)) {
                strictEqual(store.durableGet('thread', 'w1')?.n, 1)
              }
              if (store.durableWatermark >= (answerBarriers.get('w2') ?? 999)) {
                strictEqual(store.durableGet('thread', 'w2')?.n, 2)
              }
            } else if (mode === 'fail-wait') {
              if (o1 && !o1.ok) ok(!o1.failure?.message.includes('was lost before reaching disk'))
              if (o2 && !o2.ok) ok(!o2.failure?.message.includes('was lost before reaching disk'))
            }
            sys.stop()
          }
        }),
      )
    }
  },
)
