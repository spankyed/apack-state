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
        store.advanceDurable(1)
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
        // 1a. Later step fails pre-commit, earlier held commit becomes durable and releases in strict FIFO order.
        {
          const store = memory()
          store.holdDurability()
          const heard: string[] = []
          const logs: StepLog[] = []
          const subObserved: Array<{ readonly refs: readonly string[]; readonly n: number | undefined }> = []
          const sys = system<GateNet>({
            side: 'backend',
            transact: store.durability,
            onDefect: () => {},
            log: (l) => logs.push(l),
          })
          sys.peer('out', (event) => heard.push(event.id))
          sys.subscribe((refs) => {
            const snap = sys.snapshot() as { svc?: { data: { n: number } } }
            subObserved.push({ refs: [...refs], n: snap.svc?.data.n })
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

          const order: string[] = []
          let p1Settled: unknown
          let p2Settled: unknown
          const p1 = sys.ask(svc, 'INC', { id: 'kept' }).then((r) => {
            p1Settled = r
            order.push('first')
            return r
          })
          await settle()
          strictEqual(p1Settled, undefined)

          store.failNext('WRITE_CONFLICT', 'abort')
          const p2 = sys.ask(svc, 'INC', { id: 'conflicted' }).then((r) => {
            p2Settled = r
            order.push('second')
            return r
          })
          await settle()
          // Step 1 was NOT prematurely dropped as lost, and Step 2's refused answer AND lost-tail wait behind Step 1
          // in strict FIFO order (neither answers ahead of Step 1's sync)!
          strictEqual(p1Settled, undefined)
          strictEqual(p2Settled, undefined)
          deepStrictEqual(order, [])
          deepStrictEqual(heard, [])
          strictEqual(sys.idle(), false)

          store.advanceDurable(1)
          deepStrictEqual(await p1, { ok: true, value: 1 })
          const out2 = await p2
          strictEqual(!out2.ok && out2.failure.kind, 'failed')
          ok(!out2.ok && out2.failure.message.includes('nothing in the database was changed'))
          deepStrictEqual(order, ['first', 'second'])
          deepStrictEqual(heard, ['kept'])
          strictEqual(store.durableGet('thread', 'kept')?.n, 1)
          strictEqual(store.durableGet('thread', 'conflicted'), undefined)
          // StepLogs are strictly monotonic: 1 (start), 2 (kept committed), 3 (conflicted lost/pre-commit)!
          deepStrictEqual(
            logs.map((l) => [l.number, l.status, l.lostReason]),
            [
              [1, 'committed', undefined],
              [2, 'committed', undefined],
              [3, 'lost', 'pre-commit'],
            ],
          )
          // Subscribers observed n=0 (start) -> n=1 (kept) -> undefined (stopped), never a phantom update after stop!
          deepStrictEqual(
            subObserved.map((s) => s.n),
            [0, 1, undefined],
          )
          strictEqual(sys.idle(), true)
        }

        // 1b. Later step fails pre-commit, then earlier held commit actually loses durability.
        {
          const store = memory()
          store.holdDurability()
          const heard: string[] = []
          const defects: Defect[] = []
          const logs: StepLog[] = []
          let subCalls = 0
          const sys = system<GateNet>({
            side: 'backend',
            transact: store.durability,
            onDefect: (d) => defects.push(d),
            log: (l) => logs.push(l),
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

          const order: string[] = []
          const p1 = sys.ask(svc, 'INC', { id: 'also-lost' }).then((r) => {
            order.push('first')
            return r
          })
          await settle()
          store.failNext('WRITE_CONFLICT', 'abort')
          const p2 = sys.ask(svc, 'INC', { id: 'conflicted' }).then((r) => {
            order.push('second')
            return r
          })
          await settle()
          // Refused step's answer and stop flush wait in lost-tail behind p1 until p1 settles.
          deepStrictEqual(order, [])
          strictEqual(subCalls, 1)

          store.loseFrom(1)
          const [out1, out2] = await Promise.all([p1, p2])
          strictEqual(!out1.ok && out1.failure.kind, 'failed')
          ok(!out1.ok && out1.failure.message.includes('nothing from it had left'))
          strictEqual(!out2.ok && out2.failure.kind, 'failed')
          ok(!out2.ok && out2.failure.message.includes('nothing in the database was changed'))
          deepStrictEqual(order, ['first', 'second'])
          deepStrictEqual(heard, [])
          // Exactly one final stop notification from lost-tail (2 total: start + stop), never doubled!
          strictEqual(subCalls, 2)
          strictEqual(defects.length, 2)
          deepStrictEqual(
            logs.map((l) => [l.number, l.status, l.lostReason]),
            [
              [1, 'committed', undefined],
              [2, 'lost', 'durability-lost'],
              [3, 'lost', 'pre-commit'],
            ],
          )
          ok(defects.some((d) => d.message.includes('commit seq 1 was lost')))
          strictEqual(sys.idle(), true)
        }

        // 1c. Later step fails pre-commit, then earlier held commit's waitDurable rejects (unknown outcome).
        {
          const store = memory()
          store.holdDurability()
          const logs: StepLog[] = []
          const sys = system({
            side: 'backend',
            transact: store.durability,
            onDefect: () => {},
            log: (l) => logs.push(l),
          })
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
          const p2 = sys.ask(svc, 'INC', { id: 'conflicted' })
          await settle()

          store.failWait(new Error('device io failed'))
          const [out1, out2] = await Promise.all([p1, p2])
          strictEqual(!out1.ok && out1.failure.kind, 'failed')
          ok(!out1.ok && out1.failure.message.includes('whether its rows were kept is unknown'))
          ok(!out1.ok && !out1.failure.message.includes('was lost before reaching disk'))
          strictEqual(!out2.ok && out2.failure.kind, 'failed')
          ok(!out2.ok && out2.failure.message.includes('nothing in the database was changed'))
          deepStrictEqual(
            logs.map((l) => [l.number, l.status, l.lostReason]),
            [
              [1, 'committed', undefined],
              [2, 'lost', 'unknown'],
              [3, 'lost', 'pre-commit'],
            ],
          )
          strictEqual(sys.idle(), true)
        }

        // 1d. Two held commits followed by a pre-commit failure (`[w1, w2, lost-tail]`): advancing seq 1 makes
        //     `pickWaitTarget()` scan past `lost-tail` at the tail and wait directly on seq 2 (not `undefined`).
        {
          const store = memory()
          store.holdDurability()
          const waitTargets: number[] = []
          const logs: StepLog[] = []
          const host: Transact = {
            transactWithReceipt: store.durability.transactWithReceipt,
            durable: (s) => {
              if (typeof s !== 'number') throw new Error(`unexpected non-number seq ${String(s)}`)
              return store.durability.durable(s)
            },
            waitDurable: (s) => {
              waitTargets.push(s)
              return store.durability.waitDurable(s)
            },
          }
          const sys = system({ side: 'backend', transact: host, onDefect: () => {}, log: (l) => logs.push(l) })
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
          const p1 = sys.ask(svc, 'INC', { id: 'a' })
          const p2 = sys.ask(svc, 'INC', { id: 'b' })
          await settle()
          store.failNext('WRITE_CONFLICT', 'abort')
          const p3 = sys.ask(svc, 'INC', { id: 'c' })
          await settle()

          store.advanceDurable(1)
          deepStrictEqual(await p1, { ok: true, value: 1 })
          await settle()
          deepStrictEqual(waitTargets, [1, 2])
          store.advanceDurable(2)
          deepStrictEqual(await p2, { ok: true, value: 2 })
          const out3 = await p3
          strictEqual(!out3.ok && out3.failure.kind, 'failed')
          await settle()
          deepStrictEqual(
            logs.map((l) => [l.number, l.status, l.lostReason]),
            [
              [1, 'committed', undefined],
              [2, 'committed', undefined],
              [3, 'committed', undefined],
              [4, 'lost', 'pre-commit'],
            ],
          )
          strictEqual(sys.idle(), true)
        }

        // 1e. Plain sync `transact` (empty `gated`): when a step's commit throws, an in-system async `run` awaiting
        //     `ask(...)` hears `{ ok: false, failure.kind: 'failed' }` before its state is ended (not `Cancelled`),
        //     and `StepLog.lostReason` is `'unknown'`.
        {
          let depth = 0
          let outer = 0
          const logs: StepLog[] = []
          const sys = system({
            side: 'backend',
            onDefect: () => {},
            log: (l) => logs.push(l),
            transact: (fn) => {
              depth++
              if (depth === 1) outer++
              try {
                const out = fn()
                if (depth === 1 && outer === 2) throw new Error('disk io error')
                return out
              } finally {
                depth--
              }
            },
          })
          const svc = sys.start(
            'svc',
            state<{}, never, { GET: { args: {}; answer: number } }>()({ answers: { GET: () => 1 } }),
          )
          const seen: string[] = []
          sys.start(
            'driver',
            state<{}>()({
              run: async ({ ask }) => {
                try {
                  const o = await ask(svc, 'GET', {})
                  seen.push(`answered:${o.ok}:${o.ok ? '' : o.failure.kind}`)
                } catch (e) {
                  seen.push(`threw:${String(e)}`)
                }
              },
              failed: () => {},
            }),
          )
          await settle()
          await settle()
          deepStrictEqual(seen, ['answered:false:failed'])
          strictEqual(logs.at(-1)?.status, 'lost')
          strictEqual(logs.at(-1)?.lostReason, 'unknown')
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

        // External commit seq = 2 that is already lost before read: read drops synchronously without another waitDurable
        // and reports truthfully that nothing in the database was changed (not "rows were kept").
        store.otherProcess((w) => w.put('thread', 'gone', { n: 99 }))
        store.loseFrom(2)
        const lostRead = await sys.ask(svc, 'READ_EXT', { id: 'gone' })
        strictEqual(!lostRead.ok && lostRead.failure.kind, 'failed')
        ok(!lostRead.ok && lostRead.failure.message.includes('nothing in the database was changed'))
        ok(!lostRead.ok && !lostRead.failure.message.includes("This step's rows were kept"))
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

          // Also verify a stale waitDurable rejection arriving after sys.stop() rotates waitToken is ignored
          // (no spurious defect emitted).
          let rejectStale!: (error: unknown) => void
          const defects2: Defect[] = []
          let depth2 = 0
          let seq2 = 0
          let started2 = false
          const host2: Transact = {
            transactWithReceipt: (fn) => {
              const outer = depth2 === 0
              const readSeq = seq2
              depth2++
              try {
                const value = fn()
                if (!outer) return { value, seq: null, readSeq }
                if (!started2) {
                  started2 = true
                  return { value, seq: null, readSeq }
                }
                seq2++
                return { value, seq: seq2, readSeq }
              } finally {
                depth2--
              }
            },
            durable: () => 'not_yet',
            waitDurable: () =>
              new Promise<'durable' | 'lost'>((_resolve, reject) => {
                rejectStale = reject
              }),
          }
          const sys2 = system({ side: 'backend', transact: host2, onDefect: (d) => defects2.push(d) })
          const svc2 = sys2.start(
            'svc2',
            state<{}, never, { W: { args: {}; answer: number } }>()({ answers: { W: () => 1 } }),
          )
          const pw = sys2.ask(svc2, 'W', {})
          await settle()
          sys2.stop()
          await pw
          rejectStale(new Error('late stale rejection'))
          await settle()
          await settle()
          deepStrictEqual(defects2, [])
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

        // 5. Snapshot isolation: pipelined un-synced state (n=2) never leaks through sys.read()/sys.snapshot() inside
        //    an earlier durable step's subscriber callback (n=1).
        {
          const store = memory()
          store.holdDurability()
          const observedBySub: Array<number | undefined> = []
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
          sys.subscribe(() => {
            const snap = sys.read(svc)
            observedBySub.push(snap?.data.n)
          })

          const p1 = sys.ask(svc, 'INC', { id: 'a' })
          const p2 = sys.ask(svc, 'INC', { id: 'b' })
          await settle()
          // Neither un-synced commit has entered sys.read()/sys.snapshot().
          strictEqual(sys.read(svc)?.data.n, 0)
          strictEqual((sys.snapshot() as { svc?: { data: { n: number } } }).svc?.data.n, 0)

          // Advance D to 1: Step 1 releases and subscriber sees EXACTLY n=1 (never speculative n=2!).
          store.advanceDurable(1)
          deepStrictEqual(await p1, { ok: true, value: 1 })
          strictEqual(sys.read(svc)?.data.n, 1)
          deepStrictEqual(observedBySub, [1])

          // Lose seq 2: subscriber receives stop (undefined), and speculative n=2 NEVER appeared anywhere!
          store.loseFrom(2)
          const out2 = await p2
          strictEqual(!out2.ok && out2.failure.kind, 'failed')
          deepStrictEqual(observedBySub, [1, undefined])
          deepStrictEqual({ ...sys.snapshot() }, {})
          strictEqual(sys.idle(), true)
        }

        // 6. Whole-system sys.stop() acts as an immediate kill-switch over a hung disk, while sys.stop(handle)
        //    still notifies subscribers of removed refs if an earlier commit is lost.
        {
          const store = memory()
          store.holdDurability()
          const subSnapshots: Array<Record<string, unknown>> = []
          const defects: Defect[] = []
          const logs: StepLog[] = []
          const sys = system({
            side: 'backend',
            transact: store.durability,
            onDefect: (d) => defects.push(d),
            log: (l) => logs.push(l),
          })
          sys.subscribe(() => subSnapshots.push(sys.snapshot()))
          const svc = sys.start(
            'svc',
            state<
              { data: { n: number } },
              never,
              {
                INC: { args: { id: string }; answer: number }
                READ: { args: {}; answer: number }
                HOLD: { args: {}; answer: string }
              }
            >()({
              data: { n: 0 },
              answers: {
                INC: ({ id }, { data }) => {
                  const next = data.n + 1
                  store.put('thread', id, { n: next })
                  return answered(next, { data: { n: next } })
                },
                READ: (_, { data }) => data.n,
                HOLD: async (_, { signal }) =>
                  await new Promise<string>((resolve) => {
                    signal.addEventListener('abort', () => resolve('stopped'), { once: true })
                  }),
              },
            }),
          )
          const hold = sys.ask(svc, 'HOLD', {})
          const p1 = sys.ask(svc, 'INC', { id: 'a' })
          const p2 = sys.ask(svc, 'INC', { id: 'b' })
          const pr = sys.ask(svc, 'READ', {})
          await settle()
          // Make seq 1 durable without advancing durabilityLane yet; seq 2 stays hung ('not_yet').
          store.advanceDurable(1)
          sys.stop()
          // Kill-switch completed synchronously: seq 1 released, seq 2 stopped-unconfirmed (not "write failed"),
          // read stopped-read (not "failed durability"), HOLD abandoned, and zero defects!
          deepStrictEqual(await p1, { ok: true, value: 1 })
          const out2 = await p2
          strictEqual(!out2.ok && out2.failure.kind, 'failed')
          ok(!out2.ok && out2.failure.message.includes("The system stopped before this step's commit was confirmed"))
          ok(!out2.ok && out2.failure.message.includes('whether its rows were kept is unknown'))
          ok(!out2.ok && !out2.failure.message.includes('write failed'))
          const outR = await pr
          strictEqual(!outR.ok && outR.failure.kind, 'failed')
          ok(!outR.ok && outR.failure.message.includes('The system stopped before an earlier commit was confirmed'))
          ok(!outR.ok && outR.failure.message.includes('nothing in the database was changed'))
          ok(!outR.ok && !outR.failure.message.includes('failed durability'))
          const outHold = await hold
          strictEqual(!outHold.ok && outHold.failure.kind, 'abandoned')
          deepStrictEqual(defects, [])
          deepStrictEqual(
            logs.filter((l) => l.status === 'lost').map((l) => l.lostReason),
            ['stopped-unconfirmed', 'stopped-read'],
          )
          await settle()
          deepStrictEqual({ ...subSnapshots.at(-1) }, {})
          strictEqual(sys.idle(), true)
          // Calling sys.stop() a second time on an already-empty system emits no extra subscriber notification.
          const subCountAfterStop = subSnapshots.length
          sys.stop()
          strictEqual(subSnapshots.length, subCountAfterStop)

          // Defect 3: loss or durable() throw encountered during sys.stop() reports a defect, marks the system broken
          // (subsequent sys.start throws), and uses failure wording instead of clean-stop wording.
          {
            const storeL = memory()
            storeL.holdDurability()
            const defectsL: Defect[] = []
            const logsL: StepLog[] = []
            const sysL = system({
              side: 'backend',
              transact: storeL.durability,
              onDefect: (d) => defectsL.push(d),
              log: (l) => logsL.push(l),
            })
            const svcDef = state<
              { data: { n: number } },
              never,
              { INC: { args: { id: string }; answer: number }; PEEK: { args: {}; answer: number } }
            >()({
              data: { n: 0 },
              answers: {
                INC: ({ id }, { data }) => {
                  const next = data.n + 1
                  storeL.put('thread', id, { n: next })
                  return answered(next, { data: { n: next } })
                },
                PEEK: (_, { data }) => data.n,
              },
            })
            const svcL = sysL.start('svc', svcDef)
            const pw = sysL.ask(svcL, 'INC', { id: 'a' })
            const prL = sysL.ask(svcL, 'PEEK', {})
            storeL.loseFrom(1)
            sysL.stop()
            const outW = await pw
            const outRL = await prL
            strictEqual(!outW.ok && outW.failure.kind, 'failed')
            ok(!outW.ok && outW.failure.message.includes('was lost before reaching disk'))
            strictEqual(!outRL.ok && outRL.failure.kind, 'failed')
            ok(!outRL.ok && outRL.failure.message.includes('An earlier commit failed durability'))
            strictEqual(defectsL.length, 1)
            ok(defectsL[0]!.message.includes('commit seq 1 was lost'))
            deepStrictEqual(
              logsL.filter((l) => l.status === 'lost').map((l) => l.lostReason),
              ['durability-lost', 'read-stopped'],
            )
            let startErr = ''
            try {
              sysL.start('svc2', svcDef)
            } catch (error) {
              startErr = String(error)
            }
            ok(startErr.includes("It stopped after a step's transaction failed"))

            // Also verify a zero-write read at head of gated whose external readSeq was lost reports a defect during sys.stop().
            const storeR = memory()
            storeR.holdDurability()
            const defectsR: Defect[] = []
            const logsR: StepLog[] = []
            const sysR = system({
              side: 'backend',
              transact: storeR.durability,
              onDefect: (d) => defectsR.push(d),
              log: (l) => logsR.push(l),
            })
            const svcR = sysR.start('svc', svcDef)
            storeR.otherProcess((w) => w.put('thread', 'ext', { n: 5 }))
            const pReadLost = sysR.ask(svcR, 'PEEK', {})
            storeR.loseFrom(1)
            sysR.stop()
            const outReadLost = await pReadLost
            strictEqual(!outReadLost.ok && outReadLost.failure.kind, 'failed')
            ok(!outReadLost.ok && outReadLost.failure.message.includes('An earlier commit failed durability'))
            strictEqual(defectsR.length, 1)
            ok(defectsR[0]!.message.includes('commit seq 1 was lost'))
            deepStrictEqual(
              logsR.filter((l) => l.status === 'lost').map((l) => l.lostReason),
              ['read-stopped'],
            )
          }

          // Mixed sys.stop(): [w1(not_yet), w2(lost), w3(durable), w4(not_yet), r(null)] and durable() throw during stop.
          {
            let depthM = 0
            let seqM = 0
            let wroteM = false
            const truthM = new Map<number, 'durable' | 'not_yet' | 'lost' | 'throw'>([
              [1, 'not_yet'],
              [2, 'lost'],
              [3, 'durable'],
              [4, 'not_yet'],
            ])
            const hostM: Transact = {
              transactWithReceipt: (fn) => {
                const outer = depthM === 0
                const readSeq = seqM
                depthM++
                try {
                  const value = fn()
                  if (!outer) return { value, seq: null, readSeq }
                  if (!wroteM) return { value, seq: null, readSeq }
                  wroteM = false
                  seqM++
                  return { value, seq: seqM, readSeq }
                } finally {
                  depthM--
                }
              },
              durable: (s) => {
                const state = truthM.get(s) ?? 'not_yet'
                if (state === 'throw') throw new Error('stop durable boom')
                return state
              },
              waitDurable: () => new Promise<'durable' | 'lost'>(() => {}),
            }
            const defectsM: Defect[] = []
            const logsM: StepLog[] = []
            const sysM = system({
              side: 'backend',
              transact: hostM,
              onDefect: (d) => defectsM.push(d),
              log: (l) => logsM.push(l),
            })
            const svcM = sysM.start(
              'svc',
              state<{}, never, { W: { args: {}; answer: number }; R: { args: {}; answer: string } }>()({
                answers: {
                  W: () => {
                    wroteM = true
                    return 1
                  },
                  R: () => 'READ',
                },
              }),
            )
            const a1 = sysM.ask(svcM, 'W', {})
            const a2 = sysM.ask(svcM, 'W', {})
            const a3 = sysM.ask(svcM, 'W', {})
            const a4 = sysM.ask(svcM, 'W', {})
            const a5 = sysM.ask(svcM, 'R', {})
            await settle()
            sysM.stop()
            const [o1, o2, o3, o4, o5] = await Promise.all([a1, a2, a3, a4, a5])
            ok(!o1.ok && o1.failure.message.includes("The system stopped before this step's commit was confirmed"))
            ok(!o2.ok && o2.failure.message.includes('was lost before reaching disk'))
            ok(!o3.ok && o3.failure.message.includes("This step's rows were kept"))
            ok(!o4.ok && o4.failure.message.includes("This step's write failed and the system stopped"))
            ok(!o5.ok && o5.failure.message.includes('An earlier commit failed durability'))
            strictEqual(defectsM.length, 1)
            ok(defectsM[0]!.message.includes('commit seq 2 was lost'))
            deepStrictEqual(
              logsM.filter((l) => l.status === 'lost').map((l) => l.lostReason),
              ['stopped-unconfirmed', 'durability-lost', 'kept-stopped', 'unknown', 'read-stopped'],
            )
            strictEqual(sysM.idle(), true)

            // durable() throwing during sys.stop() (on head AND on a later entry) reports a defect and marks broken.
            for (const throwSeq of [1, 2] as const) {
              let d2 = 0
              let s2 = 0
              let st2 = false
              let calls2 = 0
              const hostT: Transact = {
                transactWithReceipt: (fn) => {
                  const outer = d2 === 0
                  const readSeq = s2
                  d2++
                  try {
                    const value = fn()
                    if (!outer) return { value, seq: null, readSeq }
                    if (!st2) {
                      st2 = true
                      return { value, seq: null, readSeq }
                    }
                    s2++
                    return { value, seq: s2, readSeq }
                  } finally {
                    d2--
                  }
                },
                durable: (s) => {
                  calls2++
                  if (s === throwSeq && calls2 >= 4) throw new Error('stop probe boom')
                  return 'not_yet'
                },
                waitDurable: () => new Promise<'durable' | 'lost'>(() => {}),
              }
              const defectsT: Defect[] = []
              const logsT: StepLog[] = []
              const sysT = system({
                side: 'backend',
                transact: hostT,
                onDefect: (d) => defectsT.push(d),
                log: (l) => logsT.push(l),
              })
              const svcDefT = state<{}, never, { W: { args: {}; answer: number } }>()({ answers: { W: () => 1 } })
              const svcT = sysT.start('svc', svcDefT)
              const t1 = sysT.ask(svcT, 'W', {})
              const t2 = sysT.ask(svcT, 'W', {})
              await settle()
              sysT.stop()
              const [rt1, rt2] = await Promise.all([t1, t2])
              strictEqual(rt1.ok, false)
              strictEqual(rt2.ok, false)
              ok(!rt2.ok && rt2.failure.message.includes('whether its rows were kept is unknown'))
              strictEqual(defectsT.length, 1)
              ok(defectsT[0]!.message.includes('stop probe boom'))
              ok(logsT.some((l) => l.status === 'lost' && l.lostReason === 'unknown'))
              let errT = ''
              try {
                sysT.start('again', svcDefT)
              } catch (e) {
                errT = String(e)
              }
              ok(errT.includes("It stopped after a step's transaction failed"))
              strictEqual(sysT.idle(), true)
            }
          }

          // Probe E: whole-system sys.stop() whose own step throws at commit (e.g. onExit writes and conflicts)
          // still drains gated synchronously to idle.
          {
            const storeE = memory()
            storeE.holdDurability()
            const sysE = system({ side: 'backend', transact: storeE.durability, onDefect: () => {} })
            const svcE = sysE.start(
              'svc',
              state<{ data: { n: number } }, never, { INC: { args: { id: string }; answer: number } }>()({
                data: { n: 0 },
                setup: ({ onExit }) => {
                  onExit(() => storeE.put('thread', 'exit-row', { n: 99 }))
                },
                answers: {
                  INC: ({ id }, { data }) => {
                    const next = data.n + 1
                    storeE.put('thread', id, { n: next })
                    return answered(next, { data: { n: next } })
                  },
                },
              }),
            )
            const pE = sysE.ask(svcE, 'INC', { id: 'a' })
            await settle()
            storeE.failNext(new Error('refused'))
            sysE.stop()
            const outE = await pE
            strictEqual(!outE.ok && outE.failure.kind, 'failed')
            ok(!outE.ok && outE.failure.message.includes("The system stopped before this step's commit was confirmed"))
            strictEqual(sysE.idle(), true)
          }

          // Single-handle sys.stop(svc) while gated + loseFrom(1) still notifies subscribers of 'svc' removal.
          const store2 = memory()
          store2.holdDurability()
          const subRefs2: string[][] = []
          const sys2 = system({ side: 'backend', transact: store2.durability, onDefect: () => {} })
          sys2.subscribe((refs) => subRefs2.push([...refs]))
          const svc2 = sys2.start(
            'svc2',
            state<{ data: { n: number } }, never, { INC: { args: { id: string }; answer: number } }>()({
              data: { n: 0 },
              answers: {
                INC: ({ id }, { data }) => {
                  const next = data.n + 1
                  store2.put('thread', id, { n: next })
                  return answered(next, { data: { n: next } })
                },
              },
            }),
          )
          const p = sys2.ask(svc2, 'INC', { id: 'x' })
          await settle()
          sys2.stop(svc2)
          // Single-handle stop stays FIFO behind pending seq 1 (does NOT kill-switch p!).
          strictEqual(sys2.idle(), false)
          strictEqual(sys2.read(svc2)?.data.n, 0)
          store2.loseFrom(1)
          const out = await p
          strictEqual(!out.ok && out.failure.kind, 'failed')
          ok(subRefs2.at(-1)?.includes('svc2'))
          deepStrictEqual({ ...sys2.snapshot() }, {})
          strictEqual(sys2.idle(), true)

          // Single-handle sys.stop(svc) followed by advanceDurable deletes the key from committed snapshot (not `undefined` value).
          const store3 = memory()
          store3.holdDurability()
          const sys3 = system({ side: 'backend', transact: store3.durability, onDefect: () => {} })
          const svc3 = sys3.start(
            'svc3',
            state<{ data: { n: number } }, never, { INC: { args: { id: string }; answer: number } }>()({
              data: { n: 0 },
              answers: {
                INC: ({ id }, { data }) => {
                  const next = data.n + 1
                  store3.put('thread', id, { n: next })
                  return answered(next, { data: { n: next } })
                },
              },
            }),
          )
          const p3 = sys3.ask(svc3, 'INC', { id: 'y' })
          await settle()
          sys3.stop(svc3)
          store3.advanceDurable(1)
          deepStrictEqual(await p3, { ok: true, value: 1 })
          await settle()
          strictEqual('svc3' in sys3.snapshot(), false)
          strictEqual(sys3.idle(), true)

          // Whole-system sys.stop() AFTER a pre-commit conflict left `[w1(durable), lost-tail]` gated drains synchronously
          // without ever probing `lost-tail`, runs under `flushing = true` (zero pending asks), and works without a logger.
          const store4 = memory()
          store4.holdDurability()
          let idleDuringLostTailStop: boolean | undefined
          let subCalls4 = 0
          let badSeqCalls = 0
          const host4: Transact = {
            transactWithReceipt: store4.durability.transactWithReceipt,
            durable: (s) => {
              if (typeof s !== 'number') {
                badSeqCalls++
                return 'durable'
              }
              return store4.durability.durable(s)
            },
            waitDurable: store4.durability.waitDurable,
          }
          const sys4 = system({ side: 'backend', transact: host4, onDefect: () => {} })
          const svc4 = sys4.start(
            'svc4',
            state<{ data: { n: number } }, { type: 'INC'; id: string }>()({
              data: { n: 0 },
              on: {
                INC: ({ id }, { data }) => {
                  const next = data.n + 1
                  store4.put('thread', id, { n: next })
                  return { data: { n: next } }
                },
              },
            }),
          )
          sys4.subscribe(() => {
            subCalls4++
            if (Object.keys(sys4.snapshot()).length === 0) idleDuringLostTailStop = sys4.idle()
          })
          sys4.send(svc4, { type: 'INC', id: 'a' })
          await settle()
          store4.failNext('WRITE_CONFLICT', 'abort')
          sys4.send(svc4, { type: 'INC', id: 'c' })
          // Advance seq 1 durable without draining durabilityLane yet: queue is `[w1(durable), lost-tail]`.
          store4.advanceDurable(1)
          sys4.stop()
          await settle()
          strictEqual(badSeqCalls, 0)
          strictEqual(idleDuringLostTailStop, false)
          strictEqual(subCalls4, 2)
          strictEqual(sys4.read(svc4), undefined)
          strictEqual(sys4.idle(), true)

          // Also verify `releaseConfirmed` flushing a `lost-tail` works without a logger AND fast-path already-durable
          // commit probes `durable()` exactly once (no double probe through `gated`).
          const store5 = memory()
          store5.holdDurability()
          const sys5 = system({ side: 'backend', transact: store5.durability, onDefect: () => {} })
          const svc5 = sys5.start(
            'svc5',
            state<{ data: { n: number } }, { type: 'INC'; id: string }>()({
              data: { n: 0 },
              on: {
                INC: ({ id }, { data }) => {
                  const next = data.n + 1
                  store5.put('thread', id, { n: next })
                  return { data: { n: next } }
                },
              },
            }),
          )
          sys5.send(svc5, { type: 'INC', id: 'a' })
          await settle()
          store5.failNext('WRITE_CONFLICT', 'abort')
          sys5.send(svc5, { type: 'INC', id: 'b' })
          store5.advanceDurable(1)
          await settle()
          await settle()
          strictEqual(sys5.read(svc5), undefined)
          strictEqual(sys5.idle(), true)

          // Fast-path already-durable commit (queue empty) probes durable(seq) exactly once.
          const store6 = memory()
          let fastDurableCalls = 0
          const host6: Transact = {
            transactWithReceipt: store6.durability.transactWithReceipt,
            durable: (s) => {
              fastDurableCalls++
              return store6.durability.durable(s)
            },
            waitDurable: store6.durability.waitDurable,
          }
          const sys6 = system({ side: 'backend', transact: host6 })
          const svc6 = sys6.start(
            'svc6',
            state<{ data: { n: number } }, { type: 'INC'; id: string }>()({
              data: { n: 0 },
              on: {
                INC: ({ id }, { data }) => {
                  const next = data.n + 1
                  store6.put('thread', id, { n: next })
                  return { data: { n: next } }
                },
              },
            }),
          )
          sys6.send(svc6, { type: 'INC', id: 'fast' })
          strictEqual(fastDurableCalls, 1)
          strictEqual(sys6.read(svc6)?.data.n, 1)
          sys6.stop()
        }

        // 7. Fault-safe probeDurable: throws from durability.durable(seq) on a single exact call at gateCommit (1),
        //    pickWaitTarget (2), releaseConfirmed (3), or dropReasonOf (3) never wedge or crash; plus flipped-in-pick.
        {
          for (const throwAt of ['gate', 'pick', 'release', 'drop'] as const) {
            let depth = 0
            let seq = 0
            let started = false
            let durableCalls = 0
            let waitCalls = 0
            let resolveWait!: (s: 'durable' | 'lost') => void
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
              durable: (s) => {
                durableCalls++
                if (throwAt === 'gate' && durableCalls === 1) throw new Error('durable boom in gate')
                if (throwAt === 'pick' && durableCalls === 2) throw new Error('durable boom in pick')
                if (throwAt === 'release' && durableCalls === 3) throw new Error('durable boom in release')
                if (throwAt === 'drop' && durableCalls === 3) throw new Error('durable boom in drop')
                return s === 1 && throwAt === 'drop' ? 'lost' : 'not_yet'
              },
              waitDurable: () => {
                waitCalls++
                return new Promise<'durable' | 'lost'>((resolve) => {
                  resolveWait = resolve
                })
              },
            }
            const defects: Defect[] = []
            const sys = system({ side: 'backend', transact: host, onDefect: (d) => defects.push(d) })
            const svc = sys.start(
              'svc',
              state<{}, never, { W: { args: { v: number }; answer: number } }>()({
                answers: { W: ({ v }) => v },
              }),
            )
            const p1 = sys.ask(svc, 'W', { v: 1 })
            await settle()
            if (throwAt === 'release') resolveWait('durable')
            const out1 = await p1
            strictEqual(!out1.ok && out1.failure.kind, 'failed')
            ok(!out1.ok && out1.failure.message.includes('whether its rows were kept is unknown'))
            strictEqual(defects.length, 1)
            if (throwAt !== 'drop') {
              ok(defects[0]!.message.includes(`durable boom in ${throwAt}`))
            }
            if (throwAt === 'gate' || throwAt === 'pick') strictEqual(waitCalls, 0)
            strictEqual(sys.idle(), true)
          }

          // Durability flips from 'not_yet' (call 1 in gateCommit) to 'durable' (call 2 in pickWaitTarget):
          // scheduleDurabilityWait sees picked === undefined and releases immediately via advanceGate with 0 waitDurable calls.
          {
            let depth = 0
            let seq = 0
            let started = false
            let durableCalls = 0
            let waitCalls = 0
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
              durable: () => (++durableCalls === 1 ? 'not_yet' : 'durable'),
              waitDurable: () => {
                waitCalls++
                return new Promise<'durable' | 'lost'>(() => {})
              },
            }
            const sys = system({ side: 'backend', transact: host })
            const svc = sys.start(
              'svc',
              state<{}, never, { W: { args: { v: number }; answer: number } }>()({
                answers: { W: ({ v }) => v },
              }),
            )
            deepStrictEqual(await sys.ask(svc, 'W', { v: 9 }), { ok: true, value: 9 })
            strictEqual(waitCalls, 0)
            strictEqual(sys.idle(), true)
            sys.stop()
          }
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
        // 1. a1 durable in epoch 1, a2 lost in epoch 1, b durable in epoch 2, c still not_yet in epoch 2, plus a
        //    zero-write read R behind b (must NEVER report "This step's rows were kept").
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
          let wrote = false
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
                if (!wrote) return { value, seq: null, readSeq: last }
                wrote = false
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
          const asks = [
            sys.ask(svc, 'W', {}),
            sys.ask(svc, 'W', {}),
            sys.ask(svc, 'W', {}),
            sys.ask(svc, 'R', {}),
            sys.ask(svc, 'W', {}),
          ] as const
          await settle()
          truth.set(a1, 'durable')
          truth.set(a2, 'lost')
          truth.set(b, 'durable')
          truth.set(c, 'not_yet')
          while (waiters.length > 0) {
            const w = waiters.shift()!
            const s = truth.get(w.seq)
            w.resolve(s === 'durable' ? 'durable' : 'lost')
            await settle()
            await settle()
          }
          const [o1, o2, o3, oR, o4] = await Promise.all(asks)
          deepStrictEqual(o1, { ok: true, value: 1 })
          strictEqual(!o2.ok && o2.failure.kind, 'failed')
          ok(!o2.ok && o2.failure.message.includes('was lost before reaching disk'))
          strictEqual(!o3.ok && o3.failure.kind, 'failed')
          ok(!o3.ok && o3.failure.message.includes("This step's rows were kept"))
          ok(!o3.ok && o3.failure.message.includes('must not be retried'))
          ok(!o3.ok && !o3.failure.message.includes('unknown'))
          ok(!o3.ok && !o3.failure.message.includes('was lost before reaching disk'))
          // Zero-write read R must report nothing changed — never "This step's rows were kept"!
          strictEqual(!oR.ok && oR.failure.kind, 'failed')
          ok(!oR.ok && oR.failure.message.includes('nothing in the database was changed'))
          ok(!oR.ok && !oR.failure.message.includes("This step's rows were kept"))
          strictEqual(!o4.ok && o4.failure.kind, 'failed')
          ok(!o4.ok && o4.failure.message.includes('whether its rows were kept is unknown'))
          ok(!o4.ok && !o4.failure.message.includes('was lost before reaching disk'))
          strictEqual(sys.idle(), true)
        }

        // 2. Tail (b, epoch 2) is already durable while head (a2, epoch 1) is still not_yet: backward-scan pickWaitTarget
        //    skips already-durable tail b and waits directly on a2 with ZERO redundant waitDurable(b) calls!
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
          // Both a1 and tail b become durable while a2 is still not_yet.
          truth.set(a1, 'durable')
          truth.set(b, 'durable')
          waiters.get(a1)!('durable')
          deepStrictEqual(await p1, { ok: true, value: 1 })
          await settle()
          // Backward scan skipped already-durable tail b and waited DIRECTLY on a2 (zero wasted waitDurable(b))!
          deepStrictEqual(waitTargets, [a1, a2])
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
    [
      'two-phase answers gate work on prepare sync, answer on done sync, and word/log lost or stopped prepare truthfully',
      async () => {
        // 1. Happy path: work waits for prepare sync, answer waits for done sync (two waits).
        {
          const store = memory()
          store.holdDurability()
          let workRan = 0
          const sys = system({ side: 'backend', transact: store.durability })
          const svc = sys.start(
            'svc',
            state<{ data: { n: number } }, never, { SAVE: { args: { id: string }; answer: number } }>()({
              data: { n: 0 },
              answers: (answer) => ({
                SAVE: answer('SAVE', {
                  prepare: ({ id }, { data }) => {
                    const next = data.n + 1
                    store.put('thread', `${id}:prep`, { n: next })
                    return { id, next }
                  },
                  work: async ({ id, next }) => {
                    workRan++
                    return `${id}:${next}`
                  },
                  done: (outcome, { data }) => {
                    if (!outcome.ok) throw new Error('unexpected')
                    const next = data.n + 1
                    store.put('thread', outcome.value, { n: next })
                    return answered(next, { data: { n: next } })
                  },
                }),
              }),
            }),
          )
          let got: unknown
          const p = sys.ask(svc, 'SAVE', { id: 'a' }).then((r) => {
            got = r
            return r
          })
          await settle()
          strictEqual(workRan, 0)
          strictEqual(got, undefined)
          strictEqual(store.waitDurableCalls, 1)

          store.advanceDurable(1)
          await settle()
          await settle()
          strictEqual(workRan, 1)
          strictEqual(got, undefined)
          strictEqual(store.waitDurableCalls, 2)

          store.advanceDurable(2)
          deepStrictEqual(await p, { ok: true, value: 1 })
          strictEqual(sys.idle(), true)
          sys.stop()
        }

        // 2. Lost prepare commit: work never launches, asker gets durability-lost refusal (not abandoned),
        //    prepare StepLog records lostReason 'durability-lost' AND sent answer outcome 'failed', and no spurious
        //    unsettled-write defect is reported.
        {
          const store = memory()
          store.holdDurability()
          let workRan = 0
          const defects: Defect[] = []
          const logs: StepLog[] = []
          const sys = system({
            side: 'backend',
            transact: store.durability,
            onDefect: (d) => defects.push(d),
            log: (l) => logs.push(l),
          })
          const svc = sys.start(
            'svc',
            state<{ data: { n: number } }, never, { SAVE: { args: { id: string }; answer: number } }>()({
              data: { n: 0 },
              answers: (answer) => ({
                SAVE: answer('SAVE', {
                  prepare: ({ id }) => {
                    store.put('thread', id, { n: 1 })
                    return id
                  },
                  work: async () => {
                    workRan++
                    return 1
                  },
                  done: () => 1,
                }),
              }),
            }),
          )
          const p = sys.ask(svc, 'SAVE', { id: 'lost-prep' })
          await settle()
          store.loseFrom(1)
          const out = await p
          strictEqual(workRan, 0)
          strictEqual(!out.ok && out.failure.kind, 'failed')
          ok(!out.ok && out.failure.message.includes('was lost before reaching disk'))
          strictEqual(defects.length, 1)
          ok(defects[0]!.message.includes('commit seq 1 was lost'))
          const prepLog = logs.find((l) => l.status === 'lost')
          ok(prepLog)
          strictEqual(prepLog.lostReason, 'durability-lost')
          ok(prepLog.sent.some((s) => s.kind === 'answer' && s.name === 'SAVE' && s.outcome === 'failed'))
          strictEqual(sys.idle(), true)
        }

        // 3. Plain sys.stop() over an unconfirmed prepare: work never launches, asker gets stopped-unconfirmed
        //    (not abandoned), prepare StepLog records lostReason 'stopped-unconfirmed' + sent answer 'failed',
        //    and the stop StepLog does not emit a duplicate/phantom 'abandoned' entry.
        {
          const store = memory()
          store.holdDurability()
          let workRan = 0
          const logs: StepLog[] = []
          const sys = system({
            side: 'backend',
            transact: store.durability,
            onDefect: () => {},
            log: (l) => logs.push(l),
          })
          const svc = sys.start(
            'svc',
            state<{ data: { n: number } }, never, { SAVE: { args: { id: string }; answer: number } }>()({
              data: { n: 0 },
              answers: (answer) => ({
                SAVE: answer('SAVE', {
                  prepare: ({ id }) => {
                    store.put('thread', id, { n: 1 })
                    return id
                  },
                  work: async () => {
                    workRan++
                    return 1
                  },
                  done: () => 1,
                }),
              }),
            }),
          )
          const p = sys.ask(svc, 'SAVE', { id: 'stop-prep' })
          await settle()
          sys.stop()
          const out = await p
          strictEqual(workRan, 0)
          strictEqual(!out.ok && out.failure.kind, 'failed')
          ok(!out.ok && out.failure.message.includes("The system stopped before this step's commit was confirmed"))
          const prepLog = logs.find((l) => l.status === 'lost')
          ok(prepLog)
          strictEqual(prepLog.lostReason, 'stopped-unconfirmed')
          ok(prepLog.sent.some((s) => s.kind === 'answer' && s.name === 'SAVE' && s.outcome === 'failed'))
          const stopLog = logs.at(-1)!
          strictEqual(
            stopLog.sent.some((s) => s.kind === 'abandoned' && s.name === 'SAVE'),
            false,
          )
          strictEqual(sys.idle(), true)
        }

        // 4. waitDurable rejection on prepare: asker gets 'unknown' wording, log records lostReason 'unknown'
        //    and sent answer 'failed'.
        {
          const store = memory()
          store.holdDurability()
          const logs: StepLog[] = []
          const sys = system({
            side: 'backend',
            transact: store.durability,
            onDefect: () => {},
            log: (l) => logs.push(l),
          })
          const svc = sys.start(
            'svc',
            state<{ data: { n: number } }, never, { SAVE: { args: { id: string }; answer: number } }>()({
              data: { n: 0 },
              answers: (answer) => ({
                SAVE: answer('SAVE', {
                  prepare: ({ id }) => {
                    store.put('thread', id, { n: 1 })
                    return id
                  },
                  work: async () => 1,
                  done: () => 1,
                }),
              }),
            }),
          )
          const p = sys.ask(svc, 'SAVE', { id: 'err-prep' })
          await settle()
          store.failWait(new Error('sync closed'))
          const out = await p
          strictEqual(!out.ok && out.failure.kind, 'failed')
          ok(!out.ok && out.failure.message.includes('whether its rows were kept is unknown'))
          const prepLog = logs.find((l) => l.status === 'lost')
          ok(prepLog)
          strictEqual(prepLog.lostReason, 'unknown')
          ok(prepLog.sent.some((s) => s.kind === 'answer' && s.name === 'SAVE' && s.outcome === 'failed'))
          strictEqual(sys.idle(), true)
        }
      },
    ],
  ],
  async ({ every }) => {
    for (const mode of [
      'all-durable',
      'lose-at-1',
      'lose-at-2',
      'fail-wait',
      'cross-epoch',
      'pre-commit-conflict',
      'kill-stop',
    ] as const) {
      await every(
        `model property #3 (${mode}): durability gate, snapshot isolation, and log/subscriber invariants`,
        () =>
          explore((schedule) => {
            const store = memory()
            store.holdDurability()
            const launched: Array<{
              readonly id: string
              readonly barrier: number
              readonly stateAtLaunch: 'durable' | 'not_yet' | 'lost'
            }> = []
            const heard: Array<{
              readonly id: string
              readonly barrier: number
              readonly stateAtSend: 'durable' | 'not_yet' | 'lost'
            }> = []
            const stepNumbers: number[] = []
            const subscriberEvents: Array<{
              readonly n: number | undefined
              readonly stateAtEmit: 'durable' | 'not_yet' | 'lost' | 'stopped'
            }> = []
            const answerBarriers = new Map<string, number>()
            const barrierByN = new Map<number, number>([[0, 0]])
            const defects: Defect[] = []
            const logs: StepLog[] = []

            const sys = system<GateNet>({
              side: 'backend',
              transact: store.durability,
              later: schedule.later,
              onDefect: (d) => defects.push(d),
              log: (entry) => {
                stepNumbers.push(entry.number)
                logs.push(entry)
              },
            })
            sys.peer('out', (event) => {
              const barrier = answerBarriers.get(event.id) ?? 0
              heard.push({ id: event.id, barrier, stateAtSend: store.durability.durable(barrier) })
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
                      launched.push({ id, barrier, stateAtLaunch: store.durability.durable(barrier) })
                      return id
                    },
                    done: () => {},
                  }),
                }),
                answers: {
                  WRITE: ({ id }, { data, tell, call }) => {
                    const next = data.n + 1
                    const barrier = store.nextSeq
                    answerBarriers.set(id, barrier)
                    barrierByN.set(next, barrier)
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

            let sawStop = false
            let phantomAfterStop = false
            sys.subscribe(() => {
              if (sawStop) phantomAfterStop = true
              const snap = sys.read(svc)
              if (snap === undefined) {
                sawStop = true
                subscriberEvents.push({ n: undefined, stateAtEmit: 'stopped' })
                return
              }
              const barrier = barrierByN.get(snap.data.n) ?? 0
              subscriberEvents.push({ n: snap.data.n, stateAtEmit: store.durability.durable(barrier) })
            })

            const expectedN = new Map<string, number>()
            let o1: { ok: boolean; failure?: { kind: string; message: string } } | undefined
            let o2: { ok: boolean; failure?: { kind: string; message: string } } | undefined
            let rOut: { ok: boolean; failure?: { kind: string; message: string } } | undefined
            let rStateAtAnswer: 'durable' | 'not_yet' | 'lost' | undefined
            let rObservedBarrier = 0
            let readLeak = false
            let killStopReadAfterStop: unknown = undefined
            let killStopSnapKeysAfterStop = -1

            const checkNoReadLeak = (): void => {
              const snap = sys.read(svc)
              if (snap && snap.data.n > 0) {
                const barrier = barrierByN.get(snap.data.n) ?? 0
                if (store.durability.durable(barrier) !== 'durable') readLeak = true
              }
            }

            const hasExternal = mode !== 'cross-epoch' && mode !== 'kill-stop'
            const writeStepsCount = mode === 'kill-stop' ? 3 : 2
            const syncStepsCount =
              mode === 'lose-at-2' ? 3 : mode === 'lose-at-1' || mode === 'pre-commit-conflict' ? 1 : 2
            let remainingSteps = writeStepsCount + (hasExternal ? 1 : 0) + syncStepsCount
            const finishStep = (): void => {
              if (--remainingSteps > 0) return
              // After all concurrent producer and mid-flight sync steps have run in this ordering, settle any
              // still-unsettled commits so the postcondition checks quiescence and restart equivalence unconditionally.
              schedule.later({ label: 'sync-final' }, () => {
                if (
                  mode === 'all-durable' ||
                  mode === 'pre-commit-conflict' ||
                  mode === 'cross-epoch' ||
                  mode === 'kill-stop'
                ) {
                  store.advanceDurable()
                } else if (mode === 'lose-at-1') {
                  store.loseFrom(1)
                } else if (mode === 'lose-at-2') {
                  store.advanceDurable(1)
                  store.loseFrom(2)
                } else if (mode === 'fail-wait') {
                  store.advanceDurable(1)
                  store.failWait(new Error('sync refused'))
                }
              })
            }

            if (mode === 'kill-stop') {
              schedule.does(
                'writes',
                [
                  'write w1',
                  () => {
                    expectedN.set('w1', 1)
                    void sys.ask(svc, 'WRITE', { id: 'w1' }).then((out) => {
                      o1 = out as typeof o1
                    })
                    checkNoReadLeak()
                    finishStep()
                  },
                ],
                [
                  'write w2',
                  () => {
                    expectedN.set('w2', 2)
                    void sys.ask(svc, 'WRITE', { id: 'w2' }).then((out) => {
                      o2 = out as typeof o2
                    })
                    checkNoReadLeak()
                    finishStep()
                  },
                ],
                [
                  'read behind writes',
                  () => {
                    rObservedBarrier = store.currentSeq
                    void sys.ask(svc, 'READ_EXT', {}).then((out) => {
                      rOut = out as typeof rOut
                      rStateAtAnswer = store.durability.durable(rObservedBarrier)
                    })
                    finishStep()
                  },
                ],
              )
            } else {
              schedule.does(
                'writes',
                [
                  'write w1',
                  () => {
                    expectedN.set('w1', 1)
                    void sys.ask(svc, 'WRITE', { id: 'w1' }).then((out) => {
                      o1 = out as typeof o1
                    })
                    checkNoReadLeak()
                    finishStep()
                  },
                ],
                [
                  'write w2',
                  () => {
                    expectedN.set('w2', 2)
                    if (mode === 'pre-commit-conflict') {
                      store.failNext(new Error('write conflict'))
                    }
                    void sys.ask(svc, 'WRITE', { id: 'w2' }).then((out) => {
                      o2 = out as typeof o2
                    })
                    checkNoReadLeak()
                    finishStep()
                  },
                ],
              )
            }

            if (hasExternal) {
              schedule.does('external', [
                'external commit and read',
                () => {
                  store.otherProcess((w) => w.put('thread', 'ext', { n: 7 }))
                  rObservedBarrier = store.currentSeq
                  void sys.ask(svc, 'READ_EXT', {}).then((out) => {
                    rOut = out as typeof rOut
                    rStateAtAnswer = store.durability.durable(rObservedBarrier)
                  })
                  finishStep()
                },
              ])
            }

            if (mode === 'all-durable') {
              schedule.does(
                'sync',
                [
                  'advance D to 1',
                  () => {
                    store.advanceDurable(1)
                    finishStep()
                  },
                ],
                [
                  'advance D to latest',
                  () => {
                    store.advanceDurable()
                    finishStep()
                  },
                ],
              )
            } else if (mode === 'lose-at-1') {
              schedule.does('sync', [
                'lose from 1',
                () => {
                  store.loseFrom(1)
                  finishStep()
                },
              ])
            } else if (mode === 'lose-at-2') {
              schedule.does(
                'sync',
                [
                  'advance D to 1',
                  () => {
                    store.advanceDurable(1)
                    finishStep()
                  },
                ],
                [
                  'lose from 2',
                  () => {
                    store.loseFrom(2)
                    finishStep()
                  },
                ],
                [
                  'advance D to 1 final',
                  () => {
                    store.advanceDurable(1)
                    finishStep()
                  },
                ],
              )
            } else if (mode === 'fail-wait') {
              schedule.does(
                'sync',
                [
                  'advance D to 1',
                  () => {
                    store.advanceDurable(1)
                    finishStep()
                  },
                ],
                [
                  'refuse waitDurable',
                  () => {
                    store.failWait(new Error('sync refused'))
                    finishStep()
                  },
                ],
              )
            } else if (mode === 'cross-epoch') {
              schedule.does(
                'epoch',
                [
                  'recover new epoch',
                  () => {
                    store.recoverNewEpoch()
                    finishStep()
                  },
                ],
                [
                  'advance current epoch durable',
                  () => {
                    store.advanceDurable()
                    finishStep()
                  },
                ],
              )
            } else if (mode === 'pre-commit-conflict') {
              schedule.does('sync', [
                'advance D to latest',
                () => {
                  store.advanceDurable()
                  finishStep()
                },
              ])
            } else {
              schedule.does(
                'stop',
                [
                  'advance D to 1',
                  () => {
                    store.advanceDurable(1)
                    finishStep()
                  },
                ],
                [
                  'kill-switch sys.stop()',
                  () => {
                    sys.stop()
                    killStopReadAfterStop = sys.read(svc)
                    killStopSnapKeysAfterStop = Object.keys(sys.snapshot()).length
                    finishStep()
                  },
                ],
              )
            }

            return () => {
              // 1. Output & launch gate: nothing non-durable ever left or launched.
              for (const item of heard) {
                strictEqual(
                  item.stateAtSend,
                  'durable',
                  `[${mode}] peer send ${item.id} (barrier ${item.barrier}) left at state=${item.stateAtSend}`,
                )
              }
              for (const item of launched) {
                strictEqual(
                  item.stateAtLaunch,
                  'durable',
                  `[${mode}] call launch ${item.id} (barrier ${item.barrier}) ran at state=${item.stateAtLaunch}`,
                )
              }
              if (rOut?.ok) {
                strictEqual(
                  rStateAtAnswer,
                  'durable',
                  `[${mode}] read answer (barrier ${rObservedBarrier}) left at state=${rStateAtAnswer}`,
                )
              }

              // 2. Snapshot isolation: sys.read() and sys.subscribe() never expose non-durable state.
              strictEqual(readLeak, false, `[${mode}] sys.read() exposed a non-durable pipelined snapshot`)
              for (const ev of subscriberEvents) {
                if (ev.n !== undefined && ev.n > 0) {
                  strictEqual(
                    ev.stateAtEmit,
                    'durable',
                    `[${mode}] subscriber saw n=${ev.n} at state=${ev.stateAtEmit}`,
                  )
                }
              }

              // 3. Strictly monotonic StepLog.number (1, 2, 3, ...).
              for (let i = 0; i < stepNumbers.length; i++) {
                strictEqual(
                  stepNumbers[i],
                  i + 1,
                  `[${mode}] non-monotonic StepLog.number: ${JSON.stringify(stepNumbers)}`,
                )
              }

              // 4. No phantom subscriber updates after stop (undefined).
              strictEqual(phantomAfterStop, false, `[${mode}] subscriber fired after stop notification`)

              // 5. Unconditional settlement, quiescence, and output-to-durable-row consistency across all modes.
              strictEqual(sys.idle(), true, `[${mode}] system did not reach idle() === true`)
              ok(o1 !== undefined, `[${mode}] w1 ask never settled`)
              ok(o2 !== undefined, `[${mode}] w2 ask never settled`)
              if (hasExternal || mode === 'kill-stop') ok(rOut !== undefined, `[${mode}] READ_EXT ask never settled`)

              const heardIds = new Set(heard.map((item) => item.id))
              const launchedIds = new Set(launched.map((item) => item.id))
              for (const [id, out] of [
                ['w1', o1],
                ['w2', o2],
              ] as const) {
                const barrier = answerBarriers.get(id)
                strictEqual(heardIds.has(id), out.ok, `[${mode}] peer send mismatch for ${id}`)
                if (!out.ok) {
                  strictEqual(launchedIds.has(id), false, `[${mode}] call launched for non-ok ${id}`)
                } else if (mode !== 'pre-commit-conflict' && mode !== 'kill-stop') {
                  // When the state stops before a durable commit releases (pre-commit conflict or kill-stop),
                  // its aborted controller signal intentionally suppresses launching new call work.
                  strictEqual(launchedIds.has(id), true, `[${mode}] call did not launch for durable ${id}`)
                }
                if (out.ok) {
                  ok(barrier !== undefined, `[${mode}] ${id} answered ok without committing`)
                  strictEqual(
                    store.durability.durable(barrier),
                    'durable',
                    `[${mode}] ${id} answered ok while not durable`,
                  )
                  strictEqual(
                    store.durableGet('thread', id)?.n,
                    expectedN.get(id),
                    `[${mode}] durable row mismatch for released ${id}`,
                  )
                } else if (barrier !== undefined && store.durability.durable(barrier) === 'lost') {
                  strictEqual(
                    store.durableGet('thread', id),
                    undefined,
                    `[${mode}] lost commit ${id} remained in durable prefix`,
                  )
                }
              }

              // 6. Mode-specific unconditional invariants.
              if (mode === 'all-durable') {
                strictEqual(o1.ok, true)
                strictEqual(o2.ok, true)
                strictEqual(rOut!.ok, true)
                strictEqual(heard.length, 2)
                strictEqual(launched.length, 2)
                strictEqual(store.durableGet('thread', 'w1')?.n, 1)
                strictEqual(store.durableGet('thread', 'w2')?.n, 2)
                strictEqual(sys.read(svc)?.data.n, 2)
              } else if (mode === 'lose-at-1') {
                strictEqual(o1.ok, false)
                strictEqual(o2.ok, false)
                deepStrictEqual(heard, [])
                deepStrictEqual(launched, [])
                strictEqual(store.durableGet('thread', 'w1'), undefined)
                strictEqual(store.durableGet('thread', 'w2'), undefined)
                strictEqual(sys.read(svc), undefined)
              } else if (mode === 'lose-at-2') {
                const b1 = answerBarriers.get('w1')
                if (b1 === 1) {
                  strictEqual(o1.ok, true)
                  strictEqual(store.durableGet('thread', 'w1')?.n, 1)
                } else {
                  strictEqual(o1.ok, false)
                  strictEqual(store.durableGet('thread', 'w1'), undefined)
                }
                strictEqual(o2.ok, false)
                strictEqual(store.durableGet('thread', 'w2'), undefined)
                for (const item of heard) ok(item.barrier < 2)
                for (const item of launched) ok(item.barrier < 2)
              } else if (mode === 'fail-wait') {
                if (!o1.ok) ok(!o1.failure?.message.includes('was lost before reaching disk'))
                if (!o2.ok) ok(!o2.failure?.message.includes('was lost before reaching disk'))
              } else if (mode === 'cross-epoch') {
                const b1 = answerBarriers.get('w1')
                if (b1 !== undefined && store.durability.durable(b1) === 'lost') {
                  strictEqual(o1.ok, false)
                  strictEqual(o2.ok, false)
                  strictEqual(store.durableGet('thread', 'w1'), undefined)
                } else {
                  strictEqual(o1.ok, true)
                  strictEqual(o2.ok, true)
                  strictEqual(store.durableGet('thread', 'w1')?.n, 1)
                  strictEqual(store.durableGet('thread', 'w2')?.n, 2)
                }
              } else if (mode === 'pre-commit-conflict') {
                strictEqual(o1.ok, true)
                strictEqual(o2.ok, false)
                strictEqual(store.durableGet('thread', 'w1')?.n, 1)
                strictEqual(store.durableGet('thread', 'w2'), undefined)
                strictEqual(sys.read(svc), undefined)
              } else if (mode === 'kill-stop') {
                strictEqual(killStopReadAfterStop, undefined)
                strictEqual(killStopSnapKeysAfterStop, 0)
                deepStrictEqual(defects, [])
                for (const ans of [o1, o2]) {
                  if (!ans.ok && ans.failure?.kind === 'failed') {
                    ok(
                      ans.failure.message.includes("The system stopped before this step's commit was confirmed"),
                      `unexpected writer stop wording: ${ans.failure.message}`,
                    )
                    ok(!ans.failure.message.includes('write failed'))
                  }
                }
                if (!rOut!.ok && rOut!.failure?.kind === 'failed') {
                  ok(
                    rOut!.failure.message.includes('The system stopped before an earlier commit was confirmed'),
                    `unexpected reader stop wording: ${rOut!.failure.message}`,
                  )
                  ok(!rOut!.failure.message.includes('failed durability'))
                }
                for (const entry of logs) {
                  if (entry.status === 'lost') {
                    ok(
                      entry.lostReason === 'stopped-unconfirmed' || entry.lostReason === 'stopped-read',
                      `unexpected lostReason under clean sys.stop(): ${String(entry.lostReason)}`,
                    )
                  }
                }
              }

              // 7. Final stop always clears snapshots synchronously.
              sys.stop()
              strictEqual(sys.read(svc), undefined)
              deepStrictEqual({ ...sys.snapshot() }, {})
            }
          }),
      )
    }
  },
)
