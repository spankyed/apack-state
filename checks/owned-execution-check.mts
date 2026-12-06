// Private owned-execution engine (`src/execution.ts`) + `sys.drain(handle)` / `sys.idle(handle?)` checks.
//
//   npx vitest run owned-execution
import { deepStrictEqual, ok, rejects, strictEqual, throws } from 'node:assert'
import { rest, run, system } from './checks.mts'
import { startOwnedExecution } from '../src/execution.ts'
import { Cancelled, forNet, state } from '../src/index.ts'
import { nextTurn } from '../src/turn.ts'

const tick = () => new Promise<void>((r) => nextTurn(r))

const latch = <T = void,>() => {
  let resolve!: (value: T) => void
  let reject!: (error: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

const checks: Array<[string, () => Promise<void>]> = [
  [
    'startOwnedExecution awaits children before LIFO finalizers and isolates finalizer defects',
    async () => {
      const order: string[] = []
      const defects: unknown[] = []
      const childGate = latch()
      const finGate = latch()
      const exec = startOwnedExecution(
        async (ctx) => {
          ctx.defer(() => {
            order.push('parent-fin-1')
          })
          ctx.defer(async () => {
            order.push('parent-fin-2-start')
            await finGate.promise
            order.push('parent-fin-2-end')
            throw new Error('fin-boom')
          })
          ctx.fork(async (childCtx) => {
            childCtx.defer(() => {
              throw new Error('child-fin-boom')
            })
            childCtx.defer(async () => {
              order.push('child-fin-start')
              await childGate.promise
              order.push('child-fin-end')
            })
            await new Promise<void>((r) => childCtx.signal.addEventListener('abort', () => r()))
          })
          return 'done'
        },
        { onDefect: (e) => defects.push(e) },
      )
      deepStrictEqual(await exec.result, { kind: 'success', value: 'done' })
      await rest()
      deepStrictEqual(order, ['child-fin-start'])
      childGate.resolve()
      await rest()
      deepStrictEqual(order, ['child-fin-start', 'child-fin-end', 'parent-fin-2-start'])
      finGate.resolve()
      await exec.closed
      deepStrictEqual(order, [
        'child-fin-start',
        'child-fin-end',
        'parent-fin-2-start',
        'parent-fin-2-end',
        'parent-fin-1',
      ])
      strictEqual(defects.length, 2)
    },
  ],
  [
    'startOwnedExecution handles sync primitives, null, plain objects, sync throws, async rejects, and pre-aborted signals',
    async () => {
      const nonThenable = Object.fromEntries([['th' + 'en', 123]])
      for (const value of [7, null, undefined, { plain: true }, nonThenable]) {
        const exec = startOwnedExecution(() => value)
        // Synchronous completion settles immediately; a subsequent interrupt neither aborts signal nor overrides result.
        exec.interrupt('after-sync')
        strictEqual(exec.signal.aborted, false)
        deepStrictEqual(await exec.result, { kind: 'success', value })
        await exec.closed
      }
      // Throwing finalizer with no onDefect callback still completes closed without unhandled rejection.
      const noDefectCb = startOwnedExecution((ctx) => {
        ctx.defer(() => {
          throw new Error('swallowed-without-callback')
        })
      })
      await noDefectCb.closed
      // Multi-settling custom PromiseLike only triggers teardown once.
      let finCount = 0
      const multiKey = 'th' + 'en'
      const multi = Object.fromEntries([
        [
          multiKey,
          (onFulfilled: (v: string) => void, onRejected: (e: unknown) => void) => {
            onFulfilled('first')
            onFulfilled('second')
            onRejected(new Error('late'))
          },
        ],
      ]) as unknown as PromiseLike<string>
      const multiExec = startOwnedExecution((ctx) => {
        ctx.defer(() => {
          finCount++
        })
        return multi
      })
      deepStrictEqual(await multiExec.result, { kind: 'success', value: 'first' })
      await multiExec.closed
      strictEqual(finCount, 1)
      const boom = new Error('sync-boom')
      const syncErr = startOwnedExecution(() => {
        throw boom
      })
      deepStrictEqual(await syncErr.result, { kind: 'defect', cause: boom })
      await syncErr.closed

      const asyncBoom = new Error('async-boom')
      const asyncErr = startOwnedExecution(async () => {
        throw asyncBoom
      })
      deepStrictEqual(await asyncErr.result, { kind: 'defect', cause: asyncBoom })
      await asyncErr.closed

      const pre = new AbortController()
      pre.abort('pre-cancelled')
      let ran = false
      const preExec = startOwnedExecution(
        () => {
          ran = true
          return 1
        },
        { parentSignal: pre.signal },
      )
      strictEqual(ran, false)
      deepStrictEqual(await preExec.result, { kind: 'interrupted', reason: 'pre-cancelled' })
      await preExec.closed
    },
  ],
  [
    'startOwnedExecution fork isolates sibling cancellation, does not abort completed children, and rejects late forks',
    async () => {
      const gate = latch()
      let abortedB = false
      let abortedSync = false
      let lateChildRan = false
      const exec = startOwnedExecution(async (ctx) => {
        const syncChild = ctx.fork((sCtx) => {
          sCtx.signal.addEventListener('abort', () => {
            abortedSync = true
          })
          return 'sync'
        })
        const a = ctx.fork(async (aCtx) => {
          await new Promise<void>((r) => aCtx.signal.addEventListener('abort', () => r()))
          return 'a'
        })
        const b = ctx.fork(async (bCtx) => {
          bCtx.signal.addEventListener('abort', () => {
            abortedB = true
          })
          await gate.promise
          return 'b'
        })
        a.interrupt('cancel-a')
        deepStrictEqual(await a.result, { kind: 'interrupted', reason: 'cancel-a' })
        strictEqual(abortedB, false)
        strictEqual(ctx.signal.aborted, false)
        gate.resolve()
        deepStrictEqual(await b.result, { kind: 'success', value: 'b' })
        deepStrictEqual(await syncChild.result, { kind: 'success', value: 'sync' })
        return ctx
      })
      const exit = await exec.result
      strictEqual(exit.kind, 'success')
      await exec.closed
      // Neither completed child had its abort listener fired when the parent finished!
      strictEqual(abortedB, false)
      strictEqual(abortedSync, false)
      const late = exit.value.fork(() => {
        lateChildRan = true
        return 'nope'
      })
      strictEqual(lateChildRan, false)
      strictEqual((await late.result).kind, 'interrupted')
      await late.closed
    },
  ],
  [
    'startOwnedExecution propagates parentSignal abort, defaults interrupt() reason, and arbitrates single-decision result',
    async () => {
      const parent = new AbortController()
      const gate = latch<string>()
      let savedCtx!: Parameters<Parameters<typeof startOwnedExecution>[0]>[0]
      let childSignal!: AbortSignal
      const exec = startOwnedExecution(
        async (ctx) => {
          savedCtx = ctx
          const child = ctx.fork(async (cCtx) => {
            await new Promise<void>((r) => cCtx.signal.addEventListener('abort', () => r()))
          })
          childSignal = child.signal
          return gate.promise
        },
        { parentSignal: parent.signal },
      )
      parent.abort('parent-gone')
      // Child signal aborts immediately while parent body is still suspended, and mid-cancel fork is rejected.
      strictEqual(childSignal.aborted, true)
      let midCancelForkRan = false
      const midFork = savedCtx.fork(() => {
        midCancelForkRan = true
        return 'nope'
      })
      strictEqual(midCancelForkRan, false)
      strictEqual((await midFork.result).kind, 'interrupted')
      deepStrictEqual(await exec.result, { kind: 'interrupted', reason: 'parent-gone' })
      exec.interrupt('second')
      gate.resolve('late-win')
      await exec.closed
      deepStrictEqual(await exec.result, { kind: 'interrupted', reason: 'parent-gone' })

      // Normal completion detaches its 'abort' listener from parentSignal.
      const liveParent = new AbortController()
      const removed: string[] = []
      const origRemove = liveParent.signal.removeEventListener.bind(liveParent.signal)
      liveParent.signal.removeEventListener = ((
        type: string,
        fn: EventListenerOrEventListenerObject,
        opts?: boolean | EventListenerOptions,
      ) => {
        removed.push(type)
        origRemove(type, fn, opts)
      }) as typeof liveParent.signal.removeEventListener
      const doneExec = startOwnedExecution(() => 'ok', { parentSignal: liveParent.signal })
      await doneExec.closed
      deepStrictEqual(removed, ['abort'])

      // Calling interrupt() with no argument falls back to signal.reason (AbortError).
      const g2 = latch<string>()
      const exec2 = startOwnedExecution(async () => g2.promise)
      exec2.interrupt()
      const exit2 = await exec2.result
      strictEqual(exit2.kind, 'interrupted')
      strictEqual(exit2.reason, exec2.signal.reason)
      g2.resolve('late')
      await exec2.closed
    },
  ],
  [
    'startOwnedExecution awaits nested defer during drain, runs post-close defer, and isolates duplicate disarm',
    async () => {
      const order: string[] = []
      const defects: unknown[] = []
      const nestedGate = latch()
      const postGate = latch()
      let savedCtx!: Parameters<Parameters<typeof startOwnedExecution>[0]>[0]
      const dup = () => {
        order.push('dup')
      }
      const exec = startOwnedExecution(
        async (ctx) => {
          savedCtx = ctx
          const d1 = ctx.defer(dup)
          ctx.defer(dup)
          d1()
          d1()
          ctx.defer(() => {
            order.push('outer-fin')
            ctx.defer(async () => {
              order.push('nested-fin-start')
              await nestedGate.promise
              order.push('nested-fin-end')
            })
          })
          return 'ok'
        },
        { onDefect: (e) => defects.push(e) },
      )
      await exec.result
      await tick()
      deepStrictEqual(order, ['outer-fin', 'nested-fin-start'])
      nestedGate.resolve()
      await exec.closed
      deepStrictEqual(order, ['outer-fin', 'nested-fin-start', 'nested-fin-end', 'dup'])
      const noopDisarm = savedCtx.defer(async () => {
        order.push('post-close')
        postGate.resolve()
        throw new Error('post-boom')
      })
      noopDisarm()
      await postGate.promise
      await tick()
      deepStrictEqual(order, ['outer-fin', 'nested-fin-start', 'nested-fin-end', 'dup', 'post-close'])
      strictEqual(defects.length, 1)
    },
  ],
  [
    'sys.drain stops run, follows, loads, and timers while letting in-flight calls and open answers finish',
    async () => {
      type Net = { systems: {}; surfaces: {}; views: { v: { items: { args: {}; result: number } } } }
      type Asks = { SAVE: { args: {}; answer: string } }
      const callGate = latch<string>()
      const askGate = latch<string>()
      let runAborted = false
      let followStopped = false
      let loadAborted = false
      let callDone = false
      const timers = new Set<() => void>()
      const sys = system<Net>({
        side: 'backend',
        clock: {
          now: () => 0,
          after: (_ms, fn) => {
            timers.add(fn)
            return () => timers.delete(fn)
          },
        },
        views: () => () => {
          followStopped = true
        },
      })
      const svc = forNet<Net>()<
        { data: { count: number }; calls: { save: 'single' }; arms: { tick: 'single' } },
        { type: 'FIRE' },
        Asks
      >()({
        data: { count: 0 },
        setup: ({ arm }) => {
          arm('tick')
        },
        run: async ({ signal }) => {
          await new Promise<void>((r) =>
            signal.addEventListener('abort', () => {
              runAborted = true
              r()
            }),
          )
        },
        failed: () => {},
        follows: (follow) => ({ items: follow('v', 'items', { from: [], updated: () => {} }) }),
        loads: (load) => ({
          bg: load({
            from: [],
            work: (_args, { signal }) =>
              new Promise<string>((r) =>
                signal.addEventListener('abort', () => {
                  loadAborted = true
                  r('aborted')
                }),
              ),
            done: () => {},
          }),
        }),
        calls: ({ single }) => ({
          save: single({
            work: () => callGate.promise,
            done: () => {
              callDone = true
            },
          }),
        }),
        arms: ({ single }) => ({ tick: single({ after: 50 }) }),
        on: {
          FIRE: (_, { call }) => {
            call('save')
          },
        },
        answers: { SAVE: async () => askGate.promise },
      })
      const h = sys.start('svc', svc)
      strictEqual(sys.idle(h), false)
      sys.send(h, { type: 'FIRE' })
      const inFlightAsk = sys.ask(h, 'SAVE', {})
      let drained = false
      const draining = sys.drain(h).then(() => {
        drained = true
      })
      strictEqual(runAborted, true)
      strictEqual(followStopped, true)
      strictEqual(loadAborted, true)
      strictEqual(timers.size, 0)
      strictEqual(sys.read(h).armed.tick, false)
      const rejected = await sys.ask(h, 'SAVE', {})
      strictEqual(!rejected.ok && rejected.failure.kind, 'unavailable')
      ok(!rejected.ok && rejected.failure.message.includes('svc is draining'))
      callGate.resolve('saved')
      await tick()
      strictEqual(callDone, true)
      strictEqual(drained, false)
      askGate.resolve('answered')
      deepStrictEqual(await inFlightAsk, { ok: true, value: 'answered' })
      await draining
      strictEqual(drained, true)
      sys.stop()
    },
  ],
  [
    'sys.drain revokes run scope, runs onExit immediately in unwinding run, and blocks new calls, arms, substate runs, and matchStale',
    async () => {
      const callGate = latch<void>()
      const runUnwind = latch()
      let newCallStarted = 0
      let substateRunStarted = false
      let unwoundEventSeen = false
      let lateOnExitRan = false
      let substateLoadRan = false
      const sys = system({ side: 'backend', clock: { now: () => 0, after: () => () => {} } })
      const svc = state<
        {
          states: { active: {}; next: {} }
          calls: { first: 'single'; second: 'single' }
          arms: { t: 'single' }
          internal: { type: 'SELF' }
        },
        { type: 'START' }
      >()({
        initial: 'active',
        calls: ({ single }) => ({
          first: single({
            work: () => callGate.promise,
            done: (_, { call, arm }) => {
              call('second')
              arm('t')
              return { at: 'next' }
            },
          }),
          second: single({
            work: async () => {
              newCallStarted++
            },
            done: () => {},
          }),
        }),
        arms: ({ single }) => ({ t: single({ after: 10 }) }),
        internal: {
          SELF: () => {
            unwoundEventSeen = true
          },
        },
        states: {
          active: {
            on: {
              START: (_, { call }) => {
                call('first')
              },
            },
            run: async ({ signal, raise, onExit }) => {
              try {
                await new Promise<void>((r) => signal.addEventListener('abort', () => r()))
              } finally {
                raise({ type: 'SELF' })
                onExit(() => {
                  lateOnExitRan = true
                })
                runUnwind.resolve()
              }
            },
            failed: () => {},
          },
          next: {
            loads: (load) => ({
              l: load({
                from: [],
                work: async () => {
                  substateLoadRan = true
                },
                done: () => {},
              }),
            }),
            run: async () => {
              substateRunStarted = true
            },
            failed: () => {},
          },
        },
      })
      const h = sys.start('svc', svc)
      sys.send(h, { type: 'START' })
      const draining = sys.drain(h)
      await runUnwind.promise
      callGate.resolve()
      await draining
      strictEqual(unwoundEventSeen, false)
      strictEqual(lateOnExitRan, true)
      strictEqual(newCallStarted, 0)
      strictEqual(substateRunStarted, false)
      strictEqual(substateLoadRan, false)
      strictEqual(sys.read(h).at, 'next')
      strictEqual(sys.read(h).armed.t, false)
      sys.stop()
    },
  ],
  [
    'sys.drain ignores external events with log/trace while preserving self-raised internal events and child reports',
    async () => {
      const childGate = latch()
      const seen: string[] = []
      const ignored: Array<{ name?: string; ignored?: string }> = []
      const traces: string[] = []
      const child = state<{ reports: { type: 'CHILD_DONE' }; calls: { finish: 'single' } }, { type: 'GO' }>()({
        calls: ({ single }) => ({
          finish: single({
            work: () => childGate.promise,
            done: (_, { report }) => {
              report({ type: 'CHILD_DONE' })
            },
          }),
        }),
        on: {
          GO: (_, { call }) => {
            call('finish')
          },
        },
      })
      const parent = state<
        { starts: { kid: typeof child }; internal: { type: 'INTERNAL_OK' } },
        { type: 'EXT' } | { type: 'CHILD_DONE'; from: 'kid' }
      >()({
        starts: () => ({ kid: child }),
        on: {
          EXT: () => {
            seen.push('ext')
          },
          CHILD_DONE: (_, { raise }) => {
            seen.push('child-report')
            raise({ type: 'INTERNAL_OK' })
          },
        },
        internal: {
          INTERNAL_OK: () => {
            seen.push('internal')
          },
        },
      })
      const sys = system({
        side: 'backend',
        log: (l) => {
          for (const h of l.handled) if (h.ignored) ignored.push({ name: h.name, ignored: h.ignored })
        },
        trace: (line) => traces.push(line),
      })
      const h = sys.start('p', parent)
      sys.send(sys.child(h, 'kid'), { type: 'GO' })
      const draining = sys.drain(h)
      sys.send(h, { type: 'EXT' })
      childGate.resolve()
      await draining
      deepStrictEqual(seen, ['child-report', 'internal'])
      deepStrictEqual(ignored, [{ name: 'EXT', ignored: 'unhandled' }])
      ok(traces.some((t) => t.includes('p ignored EXT while draining')))
      sys.stop()
    },
  ],
  [
    'sys.drain awaits stopped child async onExit cleanups without conflating sibling prefix refs',
    async () => {
      const childExitGate = latch()
      const siblingExitGate = latch()
      const deferGate = latch()
      const onCancelGate = latch()
      const outsideGate = latch<string>()
      let onCancelRan = false
      const child = state<{}>()({
        setup: () => async () => {
          await childExitGate.promise
        },
      })
      const parent = state<
        { states: { withChild: { starts: { kid: typeof child } }; without: {} } },
        { type: 'DROP_CHILD' }
      >()({
        initial: 'withChild',
        states: {
          withChild: {
            starts: () => ({ kid: child }),
            on: { DROP_CHILD: () => ({ at: 'without' }) },
          },
          without: {},
        },
        run: async ({ defer, outside }) => {
          defer(async () => {
            await deferGate.promise
          })
          await outside(() => outsideGate.promise, {
            onCancel: async () => {
              onCancelRan = true
              await onCancelGate.promise
            },
          })
        },
        failed: () => {},
      })
      const sibling = state<{}>()({
        setup: () => async () => {
          await siblingExitGate.promise
        },
      })
      const sys = system({ side: 'backend' })
      const h = sys.start('p', parent)
      const h2 = sys.start('p2', sibling)
      // Stop sibling `p2` so `p2` stays in `closingByRef` — must NOT block draining `p`!
      sys.stop(h2)
      sys.send(h, { type: 'DROP_CHILD' })
      let drained = false
      const draining = sys.drain(h).then(() => {
        drained = true
      })
      outsideGate.resolve('acquired-late')
      // Resolve parent's own cleanups FIRST so ONLY `p/kid` (and unrelated `p2`) remain in closingByRef!
      deferGate.resolve()
      onCancelGate.resolve()
      await tick()
      strictEqual(drained, false)
      strictEqual(sys.idle(h), false)
      childExitGate.resolve()
      await draining
      // Stopping child `p/kid` must NOT mark parent `p`'s shared Owner stopped, so `sys.drain(h)` actually interrupted `p`'s `run`!
      strictEqual(onCancelRan, true)
      strictEqual(drained, true)
      strictEqual(sys.idle(h), true)
      // System-wide idle is still false while sibling `p2` is closing!
      strictEqual(sys.idle(), false)
      siblingExitGate.resolve()
      await rest()
      strictEqual(sys.idle(), true)
      sys.stop()
    },
  ],
  [
    'sys.drain settles cleanly under host.limit (including in-flight answers) and when host.transact throws (lost)',
    async () => {
      // 1. Under host.limit with an in-flight async answer AND an in-flight call: turnAway clears both so drain resolves!
      const askGate = latch<string>()
      const callGate = latch<void>()
      const limited = system({ side: 'backend', limit: 3 })
      const lh = limited.start(
        'svc',
        state<{ calls: { c: 'single' } }, { type: 'GO' }, { HOLD: { args: {}; answer: string } }>()({
          calls: ({ single }) => ({ c: single({ work: () => callGate.promise, done: () => {} }) }),
          on: {
            GO: (_, { call }) => {
              call('c')
            },
          },
          answers: { HOLD: async () => askGate.promise },
        }),
      )
      limited.send(lh, { type: 'GO' })
      const asked = limited.ask(lh, 'HOLD', {})
      const draining = limited.drain(lh)
      askGate.resolve('late')
      callGate.resolve()
      const out = await asked
      strictEqual(!out.ok && out.failure.kind, 'unavailable')
      await draining
      limited.stop()

      // 1b. Queued sys.start() in flushing discarded on host.limit clears `starting` so idle/drain never hang.
      const cap = system({ side: 'backend', limit: 3 })
      let queuedH!: ReturnType<typeof cap.start<{}, never, {}>>
      const base = cap.start(
        'base',
        state<{ data: { n: number } }, { type: 'INC' }>()({
          data: { n: 0 },
          on: { INC: (_, { data }) => ({ data: { n: data.n + 1 } }) },
        }),
      )
      cap.subscribe(() => {
        if (!queuedH) {
          cap.send(base, { type: 'INC' })
          queuedH = cap.start('queued', state<{}>()({}))
        }
      })
      cap.send(base, { type: 'INC' })
      strictEqual(cap.idle(queuedH), true)
      await cap.drain(queuedH)
      cap.stop()

      // 2. Deferred drain queued during stepping when host.transact throws on commit (`lost`) still resolves!
      let failNextTx = false
      let txDepth = 0
      let drainFromStep!: Promise<void>
      const brokenSys = system({
        side: 'backend',
        onDefect: () => {},
        transact: (fn) => {
          txDepth++
          try {
            const res = fn()
            if (txDepth === 1 && failNextTx) throw new Error('tx commit failed')
            return res
          } finally {
            txDepth--
          }
        },
      })
      const bh = brokenSys.start(
        'svc',
        state<{ data: { n: number } }, { type: 'BOOM' }>()({
          data: { n: 0 },
          on: {
            BOOM: (_, { data }) => {
              failNextTx = true
              drainFromStep = brokenSys.drain(bh)
              return { data: { n: data.n + 1 } }
            },
          },
        }),
      )
      brokenSys.send(bh, { type: 'BOOM' })
      await drainFromStep
      brokenSys.stop()
    },
  ],
  [
    'sys.drain defers safely during stepping, flushing, and right after sys.start() in flushing, and clears stale outside items',
    async () => {
      const callGate = latch<void>()
      const sys = system({ side: 'backend' })
      let idleDuringStep = true
      let idleDuringFlush = true
      let idleWhileStarting = true
      let drainDuringStep!: Promise<void>
      let drainStartedDuringFlush!: Promise<void>
      let stepDrainDone = false
      let lateStartedDrained = false
      const svc = state<{ data: { n: number }; calls: { c: 'single' } }, { type: 'GO' }>()({
        data: { n: 0 },
        calls: ({ single }) => ({ c: single({ work: () => callGate.promise, done: () => {} }) }),
        on: {
          GO: (_, { data, call }) => {
            call('c')
            idleDuringStep = sys.idle(h)
            drainDuringStep = sys.drain(h).then(() => {
              stepDrainDone = true
            })
            return { data: { n: data.n + 1 } }
          },
        },
      })
      const h = sys.start('svc', svc)
      let startedInFlush = false
      let lateH!: ReturnType<typeof sys.start<{}, never, { PING: { args: {}; answer: string } }>>
      sys.subscribe(() => {
        idleDuringFlush = sys.idle(h)
        if (!startedInFlush) {
          startedInFlush = true
          lateH = sys.start(
            'late',
            state<{}, never, { PING: { args: {}; answer: string } }>()({
              answers: { PING: () => 'pong' },
            }),
          )
          idleWhileStarting = sys.idle(lateH)
          drainStartedDuringFlush = sys.drain(lateH).then(() => {
            lateStartedDrained = true
          })
        }
      })
      sys.send(h, { type: 'GO' })
      strictEqual(idleDuringStep, false)
      strictEqual(idleDuringFlush, false)
      strictEqual(idleWhileStarting, false)
      // `late` was started during flushing and immediately drained after start -> rejects new asks as draining!
      await drainStartedDuringFlush
      strictEqual(lateStartedDrained, true)
      const lateAsk = await sys.ask(lateH, 'PING', {})
      strictEqual(!lateAsk.ok && lateAsk.failure.kind, 'unavailable')
      strictEqual(stepDrainDone, false)
      callGate.resolve()
      await drainDuringStep
      strictEqual(stepDrainDone, true)
      sys.stop()
    },
  ],
  [
    'sys.drain preserves live drain waiters across stop+start hot-reload, cleans up aborted drains, and refuses child handles',
    async () => {
      const exitGate = latch()
      const gate = latch<string>()
      const child = state<{}>()({})
      const svc = state<{ starts: { kid: typeof child } }, { type: 'NOOP' }, { HOLD: { args: {}; answer: string } }>()({
        starts: () => ({ kid: child }),
        setup: () => async () => {
          await exitGate.promise
        },
        answers: { HOLD: async () => gate.promise },
      })
      const sys = system({ side: 'backend' })
      const h = sys.start('pack', svc)
      const ch = sys.child(h, 'kid')
      throws(() => sys.drain(ch as never), /cannot drain pack\/kid/)
      throws(() => sys.idle(ch as never), /cannot check idle on pack\/kid/)

      // Already-aborted signal rejects with `drain pack` message without marking pack draining.
      const pre = new AbortController()
      pre.abort()
      await rejects(
        () => sys.drain(h, { signal: pre.signal }),
        (err: unknown) => err instanceof Cancelled && err.message.includes('drain pack'),
      )

      // Concurrent drains + abort one + hot-reload (`stop` + `start`) while live waiter still awaits h1's cleanup!
      const asked = sys.ask(h, 'HOLD', {})
      const timeout = new AbortController()
      const d1 = sys.drain(h, { signal: timeout.signal })
      let d2Done = false
      const d2 = sys.drain(h).then(() => {
        d2Done = true
      })
      timeout.abort()
      await rejects(
        () => d1,
        (err: unknown) => err instanceof Cancelled && err.message.includes('drain pack'),
      )
      sys.stop(h)
      gate.resolve('late')
      await asked
      // Restart under same ref with an active `run` loop: `d2` (for h1) is detached so h2's run does not block `d2`,
      // and calling `sys.drain(h2)` interrupts h2's run loop independently!
      let h2RunAborted = false
      const h2 = sys.start(
        'pack',
        state<{}, never, { PING: { args: {}; answer: string } }>()({
          run: async ({ signal }) => {
            await new Promise<void>((r) =>
              signal.addEventListener('abort', () => {
                h2RunAborted = true
                r()
              }),
            )
          },
          failed: () => {},
          answers: { PING: () => 'pong' },
        }),
      )
      deepStrictEqual(await sys.ask(h2, 'PING', {}), { ok: true, value: 'pong' })
      strictEqual(d2Done, false)
      exitGate.resolve()
      await d2
      strictEqual(d2Done, true)
      // h2 is still running its own `run` loop undisturbed until explicitly drained!
      strictEqual(h2RunAborted, false)
      await sys.drain(h2)
      strictEqual(h2RunAborted, true)
      sys.stop(h2)
      await sys.drain(h2)
      sys.stop()
    },
  ],
  [
    'sys.drain emits no subscriber notification when draining a state with no armed timers',
    async () => {
      let notifications = 0
      const sys = system({ side: 'backend' })
      const h = sys.start('quiet', state<{ data: { n: number } }>()({ data: { n: 0 } }))
      sys.subscribe(() => {
        notifications++
      })
      await sys.drain(h)
      strictEqual(notifications, 0)
      sys.stop()
    },
  ],
  [
    'sys.idle(handle) tracks in-flight loads, open asks, and sync-stopped async runs per subtree independently',
    async () => {
      const loadGate = latch<string>()
      const pGate = latch<string>()
      const syncStopUnwind = latch()
      const sys = system({ side: 'backend' })
      const a = sys.start(
        'a',
        state<{}>()({
          loads: (load) => ({
            bg: load({
              from: [],
              work: () => loadGate.promise,
              done: () => {},
            }),
          }),
        }),
      )
      const c = sys.start(
        'c',
        state<{}, never, { S: { args: {}; answer: string } }>()({
          answers: { S: async () => pGate.promise },
        }),
      )
      strictEqual(sys.idle(a), false)
      strictEqual(sys.idle(c), true)
      loadGate.resolve('loaded')
      await tick()
      strictEqual(sys.idle(a), true)
      const cAsk = sys.ask(c, 'S', {})
      strictEqual(sys.idle(c), false)
      strictEqual(sys.idle(a), true)
      pGate.resolve('ok')
      await cAsk
      strictEqual(sys.idle(c), true)
      // Sync `sys.stop(h)` inside an async `run()` before its first await still tracks `exec.closed`.
      const d = sys.start(
        'd',
        state<{}>()({
          run: async () => {
            sys.stop({ ref: 'd' } as typeof a)
            await syncStopUnwind.promise
          },
          failed: () => {},
        }),
      )
      strictEqual(sys.idle(d), false)
      let dDrained = false
      const dDrain = sys.drain(d).then(() => {
        dDrained = true
      })
      await tick()
      strictEqual(dDrained, false)
      syncStopUnwind.resolve()
      await dDrain
      strictEqual(dDrained, true)
      strictEqual(sys.idle(), true)
      sys.stop()
    },
  ],
  [
    'sys.drain waits for queued outside items and wakes after pump skips stale deliveries',
    async () => {
      type Net = { systems: {}; surfaces: {}; views: { v: { items: { args: {}; result: number } } } }
      let pushView!: (u: { ok: true; value: number }) => void
      const callGate = latch<void>()
      const events: string[] = []
      const sys = system<Net>({
        side: 'backend',
        views: (_f, _v, _a, updated) => {
          pushView = updated
          return () => {}
        },
      })
      const svc = forNet<Net>()<{ data: { n: number }; calls: { c: 'single' } }, { type: 'GO' } | { type: 'PING' }>()({
        data: { n: 0 },
        follows: (follow) => ({ items: follow('v', 'items', { from: [], updated: () => {} }) }),
        calls: ({ single }) => ({
          c: single({
            work: () => callGate.promise,
            done: (_, { data }) => ({ data: { n: data.n + 1 } }),
          }),
        }),
        on: {
          GO: (_, { call }) => {
            call('c')
          },
          PING: () => {
            events.push('ping')
          },
        },
      })
      const h = sys.start('svc', svc)
      sys.send(h, { type: 'GO' })
      let drained = false
      const draining = sys.drain(h).then(() => {
        drained = true
      })
      // When call `c` finishes and commits `data.n = 1`, subscribe runs during `flushing`:
      // pushing a stale view update onto `outside` must defer drain until `pump()` skips it and runs `checkDrains()`!
      let injected = false
      sys.subscribe(() => {
        if (!injected) {
          injected = true
          pushView({ ok: true, value: 99 })
          sys.send(h, { type: 'PING' })
        }
      })
      callGate.resolve()
      await draining
      strictEqual(drained, true)
      deepStrictEqual(events, [])
      sys.stop()
    },
  ],
  [
    'overlapping async cleanups on one ref and async listeners keep idle accurate',
    async () => {
      const g1 = latch()
      const g2 = latch()
      let txCount = 0
      const sys = system({
        side: 'backend',
        transact: (fn) => {
          txCount++
          return fn()
        },
      })
      // Async listener without a state ref (`safely` with `ref === undefined`) must not hold `sys.idle()` false.
      sys.subscribe(() => new Promise<void>(() => {}) as unknown as void)
      const svc = state<{ states: { a: {}; b: {} } }, { type: 'GO' }>()({
        initial: 'a',
        states: {
          a: {
            setup: ({ onExit }) => {
              onExit(() => g1.promise)
              onExit(() => g2.promise)
            },
            on: { GO: () => ({ at: 'b' }) },
          },
          b: {},
        },
      })
      const h = sys.start('svc', svc)
      strictEqual(sys.idle(), true)
      strictEqual(sys.idle(h), true)
      sys.send(h, { type: 'GO' })
      strictEqual(sys.idle(h), false)
      strictEqual(sys.idle(), false)
      g1.resolve()
      await tick()
      // One cleanup finished, the second is still pending: refcount must still be 1.
      strictEqual(sys.idle(h), false)
      strictEqual(sys.idle(), false)
      g2.resolve()
      await tick()
      strictEqual(sys.idle(h), true)
      strictEqual(sys.idle(), true)
      sys.stop(h)
      // Draining an already-stopped handle must not schedule a spurious host.transact step.
      const beforeTx = txCount
      await sys.drain(h)
      strictEqual(txCount, beforeTx)
      sys.stop()
    },
  ],
  [
    'host.limit turns away queued loads and queued starts while drain on unstarted ref resolves without defects',
    async () => {
      type Net = {
        systems: { worker: { events: never; asks: { GET: { args: {}; answer: number } } } }
        surfaces: {}
        views: {}
      }
      const loadGate = latch<number>()
      const defects: string[] = []
      const sys = system<Net>({
        side: 'backend',
        limit: 3,
        onDefect: (d) => defects.push(d.message),
      })
      const worker = forNet<Net>()<{}, never, { GET: { args: {}; answer: number } }>()({
        answers: { GET: () => loadGate.promise },
      })
      // System-ask load leaves `live.done` undefined, exercising `item.live.done?.()` and `item.live.inFlight = false` in `turnAway`.
      const loader = forNet<Net>()<{ data: { n: number }; loads: { item: 'single' } }, { type: 'NOOP' }>()({
        data: { n: 0 },
        loads: (load) => ({
          item: load('worker', 'GET', {
            done: (out) => (out.ok ? { data: { n: out.value } } : undefined),
          }),
        }),
        on: { NOOP: () => {} },
      })
      const plain = forNet<Net>()<{ data: { ok: boolean } }, never>()({ data: { ok: true } })
      sys.start('worker', worker)
      let queuedB!: { ref: string }
      let drainB!: Promise<void>
      let subRan = false
      sys.subscribe(() => {
        if (!subRan) {
          subRan = true
          // Step 2 just started `loader` (`steps === 2 < limit: 3`): queue NOOP (consumes step 3), then start('b')
          // and drain(b). In `pump()`, NOOP hits `limit: 3`, `b` is turned away, and `drain(b)` sees `!running.has('b')`.
          sys.send({ ref: 'loader' } as never, { type: 'NOOP' })
          queuedB = sys.start('b', plain)
          drainB = sys.drain(queuedB)
        }
      })
      const h = sys.start('loader', loader)
      await drainB
      strictEqual(sys.read(queuedB as never), undefined)
      strictEqual(sys.idle(queuedB as never), true)
      // Resolving the in-flight system-ask load after `host.limit` hits `turnAway` (`item.kind === 'done'`, `made === false`).
      strictEqual(sys.idle(h), false)
      loadGate.resolve(42)
      await tick()
      await tick()
      strictEqual(sys.idle(h), true)
      strictEqual(sys.read(h).data.n, 0)
      strictEqual(defects.length, 1)
      ok(defects[0]!.includes('took 3 steps'))
      sys.stop()
    },
  ],
  [
    'lost() resolves pending drain on starting ref and drain on broken stopped handle resolves without hanging',
    async () => {
      let txDepth = 0
      let outerTx = 0
      const defects: string[] = []
      const sys = system({
        side: 'backend',
        onDefect: (d) => defects.push(d.message),
        transact: (fn) => {
          txDepth++
          if (txDepth === 1) outerTx++
          try {
            const out = fn()
            if (txDepth === 1 && outerTx === 2) throw new Error('disk full')
            return out
          } finally {
            txDepth--
          }
        },
      })
      const plain = state<{ data: { ok: boolean } }, { type: 'NOOP' }>()({
        data: { ok: true },
        on: { NOOP: () => {} },
      })
      let drainB!: Promise<void>
      let subRan = false
      sys.subscribe(() => {
        if (!subRan) {
          subRan = true
          // Queue NOOP (outerTx === 2 -> throws in transact -> lost()), then queue start('b') + drain(b)
          // so `b` is still in `starting` (not in `running`) and `drains.get('b')` has `started: false` when `lost()` runs!
          sys.send({ ref: 'a' } as never, { type: 'NOOP' })
          const b = sys.start('b', plain)
          drainB = sys.drain(b)
        }
      })
      const a = sys.start('a', plain)
      // Step 2 (`NOOP`) threw in transact -> `lost()` marked drains started and stopped `a`.
      await drainB
      // Draining an already-stopped handle on a broken system must resolve immediately (`active === false`).
      await sys.drain(a, {})
      ok(defects.some((m) => m.includes('disk full')))
    },
  ],
  [
    'concurrent drains, re-entrant mid-step drain, mid-drain abort, and signal listener cleanup',
    async () => {
      const callGate = latch<void>()
      const sys = system({ side: 'backend' })
      let reentrantDrain!: Promise<void>
      const svc = state<{ states: { working: { calls: { c: 'single' } }; done: {} } }, { type: 'GO' }>()({
        initial: 'working',
        states: {
          working: {
            calls: ({ single }) => ({
              c: single({
                work: () => callGate.promise,
                done: () => {
                  // While `stepping === true`, `entry.started === true`, and `active.pending.size === 0`
                  // (`isSubtreeIdle` true), a re-entrant `sys.drain(h)` must NOT delete `entry` mid-step!
                  reentrantDrain = sys.drain(h)
                  return { at: 'done' }
                },
              }),
            }),
            on: {
              GO: (_, { call }) => {
                call('c')
              },
            },
          },
          done: {},
        },
      })
      const h = sys.start('svc', svc)
      sys.send(h, { type: 'GO' })
      const abortCtrl = new AbortController()
      const liveCtrl = new AbortController()
      const removed: string[] = []
      const origRemove = liveCtrl.signal.removeEventListener.bind(liveCtrl.signal)
      liveCtrl.signal.removeEventListener = ((
        type: string,
        fn: EventListenerOrEventListenerObject,
        opts?: boolean | EventListenerOptions,
      ) => {
        removed.push(type)
        origRemove(type, fn, opts)
      }) as typeof liveCtrl.signal.removeEventListener
      // Three concurrent callers share one DrainEntry: one aborts mid-drain, two stay and await completion.
      const d1 = sys.drain(h)
      const d2 = sys.drain(h, { signal: liveCtrl.signal })
      const dAborted = sys.drain(h, { signal: abortCtrl.signal })
      abortCtrl.abort('caller-timeout')
      await rejects(dAborted, Cancelled)
      callGate.resolve()
      await Promise.all([d1, d2])
      await reentrantDrain
      strictEqual(sys.read(h).at, 'done')
      deepStrictEqual(removed, ['abort'])
      sys.stop()
    },
  ],
  [
    'hot-reload after drain(stopped) or mid-step drain+stop+start isolates Owner epochs without poisoning or wedging h2',
    async () => {
      // A: stop(h1) with two pending cleanups -> stop(h1b) with pending cleanup -> drain waits for ALL stopped epochs,
      // keeps idle accurate across 2->1->0 refcounts, removes abort listeners, and leaves hot-reloaded h2 unaffected.
      const exitGate = latch()
      const exitGateB = latch()
      const exitGate2 = latch()
      const run2Gate = latch()
      let h2Events = 0
      let txCount = 0
      const sys = system({
        side: 'backend',
        transact: (fn) => {
          txCount++
          return fn()
        },
      })
      const def1 = state<{}>()({
        setup: ({ onExit }) => {
          onExit(() => exitGate.promise)
          onExit(() => exitGateB.promise)
        },
      })
      const def1b = state<{}>()({
        setup: ({ onExit }) => {
          onExit(() => exitGate2.promise)
        },
      })
      const def2 = state<{ data: { n: number } }, { type: 'PING' }, { ECHO: { args: {}; answer: string } }>()({
        data: { n: 0 },
        run: async ({ signal }) => {
          await new Promise<void>((r) => signal.addEventListener('abort', () => r()))
          await run2Gate.promise
        },
        failed: () => {},
        on: {
          PING: (_, { data }) => {
            h2Events++
            return { data: { n: data.n + 1 } }
          },
        },
        answers: { ECHO: () => 'ok' },
      })
      const h1 = sys.start('pack', def1)
      sys.stop(h1)
      // Resolve 1 of 2 cleanups on h1: h1 still has closing === 1 so idle(h1) stays false!
      exitGate.resolve()
      await tick()
      strictEqual(sys.idle(h1), false)
      // Hot-reload h1b under the same ref and stop it while h1 is STILL closing -> two concurrent stopped Owners in closingOwnersByRef!
      const h1b = sys.start('pack', def1b)
      sys.stop(h1b)
      const stoppedCtrl = new AbortController()
      const stoppedRemoved: string[] = []
      const origStopRemove = stoppedCtrl.signal.removeEventListener.bind(stoppedCtrl.signal)
      stoppedCtrl.signal.removeEventListener = ((
        type: string,
        fn: EventListenerOrEventListenerObject,
        opts?: boolean | EventListenerOptions,
      ) => {
        stoppedRemoved.push(type)
        origStopRemove(type, fn, opts)
      }) as typeof stoppedCtrl.signal.removeEventListener
      let d1Done = false
      const d1 = sys.drain(h1, { signal: stoppedCtrl.signal }).then(() => {
        d1Done = true
      })
      // Add a second concurrent waiter and abort it AFTER d1 is registered (no subsequent drain re-adds h1 to closingOwners!):
      const abortStopped = new AbortController()
      const dAborted = sys.drain(h1, { signal: abortStopped.signal })
      abortStopped.abort('cancel-wait')
      await rejects(dAborted, (e) => e instanceof Cancelled && e.message.includes('drain pack'))
      // Finish h1b (the SECOND owner) FIRST while h1 (the FIRST owner) is still closing: proves h1b did not overwrite h1 in closingOwnersByRef!
      exitGate2.resolve()
      await tick()
      strictEqual(d1Done, false)
      strictEqual(sys.idle(h1), false)
      // Finish h1: now both stopped owners are closed, d1 resolves (proving abortStopped did NOT remove h1 from closingOwners!), abort listener removed, idle(h1) becomes true!
      exitGateB.resolve()
      await d1
      strictEqual(d1Done, true)
      deepStrictEqual(stoppedRemoved, ['abort'])
      strictEqual(sys.idle(h1), true)
      // Now hot-reload h2 and drain h2; verify second drain on already-drained h2 schedules zero extra transactions.
      const h2 = sys.start('pack', def2)
      sys.send(h2, { type: 'PING' })
      strictEqual(h2Events, 1)
      let d2Done = false
      const d2 = sys.drain(h2).then(() => {
        d2Done = true
      })
      await tick()
      strictEqual(d2Done, false)
      run2Gate.resolve()
      await d2
      strictEqual(d2Done, true)
      const txBeforeSecondDrain = txCount
      await sys.drain(h2)
      strictEqual(txCount, txBeforeSecondDrain)
      sys.stop()

      // B: Mid-step drain(h1) + stop(h1) + start(h2) MUST NOT drain or wedge h2!
      const sysB = system({ side: 'backend' })
      let dMid!: Promise<void>
      let h2B!: ReturnType<typeof sysB.start<{}, { type: 'GO' }, { ECHO: { args: {}; answer: string } }>>
      let h2Hits = 0
      const targetDef = state<{}, { type: 'GO' }, { ECHO: { args: {}; answer: string } }>()({
        on: {
          GO: () => {
            h2Hits++
          },
        },
        answers: { ECHO: () => 'alive' },
      })
      const h1B = sysB.start('pack', targetDef)
      const driver = sysB.start(
        'driver',
        state<{}, { type: 'SWAP' | 'STOP_DRAIN_SWAP' }>()({
          on: {
            SWAP: () => {
              dMid = sysB.drain(h1B)
              sysB.stop(h1B)
              h2B = sysB.start('pack', targetDef)
            },
            STOP_DRAIN_SWAP: () => {
              sysB.stop(h2B)
              dMid = sysB.drain(h2B)
              h2B = sysB.start('pack', targetDef)
            },
          },
        }),
      )
      sysB.send(driver, { type: 'SWAP' })
      await dMid
      sysB.send(h2B, { type: 'GO' })
      strictEqual(h2Hits, 1)
      const echo = await sysB.ask(h2B, 'ECHO', {})
      strictEqual(echo.ok && echo.value, 'alive')

      // C: Mid-step stop(h) + drain(h) (zero async cleanups) + start(h2) isolates sentinel drain from h2!
      sysB.send(driver, { type: 'STOP_DRAIN_SWAP' })
      await dMid
      sysB.send(h2B, { type: 'GO' })
      strictEqual(h2Hits, 2)
      await sysB.drain(h2B)
      sysB.stop()
    },
  ],
  [
    'concurrency-capped calls and loads converge under host.limit without hanging sys.drain or sys.idle',
    async () => {
      const c1 = latch<void>()
      const c2 = latch<void>()
      const l1 = latch<number>()
      const l2 = latch<number>()
      let loadIdx = 0
      let callIdx = 0
      const defects: string[] = []
      const idleInDefect: boolean[] = []
      let h!: ReturnType<
        typeof sys.start<
          { data: { keys: string[] }; loads: { item: 'each' }; calls: { save: 'many' } },
          { type: 'GO' },
          {}
        >
      >
      const sys = system({
        side: 'backend',
        limit: 2,
        onDefect: (d) => {
          defects.push(d.message)
          idleInDefect.push(sys.idle(h))
        },
      })
      const svc = state<
        { data: { keys: string[] }; loads: { item: 'each' }; calls: { save: 'many' } },
        { type: 'GO' }
      >()({
        data: { keys: ['a', 'b'] },
        loads: (load) => ({
          item: load({
            each: 'keys',
            concurrency: 1,
            work: () => (loadIdx++ === 0 ? l1.promise : l2.promise),
            done: () => {},
          }),
        }),
        calls: ({ many }) => ({
          save: many({
            concurrency: 1,
            work: () => (callIdx++ === 0 ? c1.promise : c2.promise),
            done: () => {},
          }),
        }),
        on: {
          GO: (_, { call }) => {
            call('save')
            call('save')
          },
        },
      })
      h = sys.start('svc', svc)
      // Step 2 hits host.limit: 2 while queueing save#2 (in SlotPool) and load 'b' (in SlotPool)!
      sys.send(h, { type: 'GO' })
      // Resolve l1 and flush waits BEFORE drain/stop so pump() hits host.limit -> clearQueuedPools() discards BOTH
      // queued load 'b' (`live.inFlight = false`) and queued call 'save'#2 (`stopInner === undefined`)!
      l1.resolve(1)
      await tick()
      await tick()
      strictEqual(defects.length, 1)
      deepStrictEqual(idleInDefect, [false])
      // Also resolve c1 BEFORE drain(h) so we verify `sys.idle(h) === true` while discarded load 'b' is STILL in
      // `active.awaiting` (proving `beginLoad`'s discard callback cleared `live.inFlight = false`)!
      c1.resolve()
      await tick()
      await tick()
      strictEqual(sys.idle(h), true)
      await sys.drain(h)
      strictEqual(sys.idle(h), true)
      sys.stop()
    },
  ],
  [
    're-entrant sys.stop(parent) during drainRefNow or sibling child setup causes no crash or double live.stop()',
    async () => {
      // A: Re-entrant sys.stop(parent) inside follows view stop() during drainRefNow with a started child
      // (both zero-closing and async-closing, including aborting the post-stop wait).
      type Net = { systems: {}; surfaces: {}; views: { v: { item: { args: {}; result: number } } } }
      let viewStops = 0
      let stopTarget!: { ref: string }
      const sys = system<Net>({
        side: 'backend',
        views: () => () => {
          viewStops++
          sys.stop(stopTarget as never)
        },
      })
      const child = forNet<Net>()<{}>()({})
      const parent = forNet<Net>()<{ starts: { kid: typeof child } }>()({
        starts: () => ({ kid: child }),
        follows: (follow) => ({ item: follow('v', 'item', { from: [], updated: () => {} }) }),
      })
      const h = sys.start('pack', parent)
      stopTarget = h
      ok(sys.snapshot()['pack/kid'] !== undefined)
      await sys.drain(h)
      strictEqual(viewStops, 1)
      strictEqual(sys.read(h), undefined)
      // A2: Same re-entrant stop inside drainRefNow, but with pending async onExit cleanup: drain awaits closing and honors signal!
      const closeGateA2 = latch()
      const parentClosing = forNet<Net>()<{}>()({
        setup: ({ onExit }) => {
          onExit(() => closeGateA2.promise)
        },
        follows: (follow) => ({ item: follow('v', 'item', { from: [], updated: () => {} }) }),
      })
      const hA2 = sys.start('pack', parentClosing)
      stopTarget = hA2
      let dA2Done = false
      const dA2 = sys.drain(hA2).then(() => {
        dA2Done = true
      })
      await tick()
      strictEqual(dA2Done, false)
      closeGateA2.resolve()
      await dA2
      strictEqual(dA2Done, true)
      // A3: Re-entrant stop inside drainRefNow with pending cleanup + caller abort signal!
      const closeGateA3 = latch()
      const parentClosingAbort = forNet<Net>()<{}>()({
        setup: ({ onExit }) => {
          onExit(() => closeGateA3.promise)
        },
        follows: (follow) => ({ item: follow('v', 'item', { from: [], updated: () => {} }) }),
      })
      const hA3 = sys.start('pack', parentClosingAbort)
      stopTarget = hA3
      const acA3 = new AbortController()
      const dA3 = sys.drain(hA3, { signal: acA3.signal })
      acA3.abort('stop-wait')
      await rejects(dA3, (e) => e instanceof Cancelled && e.message.includes('drain pack'))
      closeGateA3.resolve()
      await tick()
      // A4: Two concurrent live drains -> sys.stop(h) migrates both to closingWaiters and clears liveOwner.drain ->
      // aborting one must not throw on missing liveOwner.drain AND must NOT delete liveOwner from closingOwners for the survivor!
      const closeGateA4 = latch()
      const liveDrainGate = latch()
      const sysA4 = system({ side: 'backend' })
      const hA4 = sysA4.start(
        'pack',
        state<{}>()({
          setup: ({ onExit }) => {
            onExit(() => closeGateA4.promise)
          },
          run: async ({ signal }) => {
            await new Promise<void>((r) => signal.addEventListener('abort', () => r()))
            await liveDrainGate.promise
          },
          failed: () => {},
        }),
      )
      const acA4 = new AbortController()
      let dA4KeepDone = false
      const dA4Keep = sysA4.drain(hA4).then(() => {
        dA4KeepDone = true
      })
      const dA4 = sysA4.drain(hA4, { signal: acA4.signal })
      sysA4.stop(hA4)
      acA4.abort('abort-after-stop')
      await rejects(dA4, (e) => e instanceof Cancelled && e.message.includes('drain pack'))
      liveDrainGate.resolve()
      closeGateA4.resolve()
      await dA4Keep
      strictEqual(dA4KeepDone, true)
      sysA4.stop()
      sys.stop()

      // B: First sibling child's setup synchronously stops parent during match() — second sibling's `given` and `setup` must not run;
      // and a child whose own `given()` synchronously stops parent must not start its `setup`.
      const sysB = system({ side: 'backend' })
      let firstRan = false
      let secondGivenRan = false
      let secondRan = false
      const childA = state<{}>()({
        setup: () => {
          firstRan = true
          sysB.stop({ ref: 'root' } as never)
        },
      })
      const childB = state<{ data: { k: number } }>()({
        data: { k: 0 },
        setup: () => {
          secondRan = true
        },
      })
      const parentHandle = sysB.start(
        'root',
        state<{ starts: { a: typeof childA; b: typeof childB } }>()({
          starts: (start) => ({
            a: childA,
            b: start(childB, {
              given: () => {
                secondGivenRan = true
                return { k: 1 }
              },
            }),
          }),
        }),
      )
      strictEqual(firstRan, true)
      strictEqual(secondGivenRan, false)
      strictEqual(secondRan, false)
      strictEqual(sysB.read(parentHandle), undefined)

      let thirdRan = false
      const childC = state<{ data: { k: number } }>()({
        data: { k: 0 },
        setup: () => {
          thirdRan = true
        },
      })
      const parentC = sysB.start(
        'rootC',
        state<{ starts: { c: typeof childC } }>()({
          starts: (start) => ({
            c: start(childC, {
              given: () => {
                sysB.stop({ ref: 'rootC' } as never)
                return { k: 1 }
              },
            }),
          }),
        }),
      )
      strictEqual(thirdRan, false)
      strictEqual(sysB.read(parentC), undefined)
      sysB.stop()
    },
  ],
  [
    'sys.drain waits across outside() microtask-settle to waits-macrotask window before onCancel async cleanup runs',
    async () => {
      const closeGate = latch()
      let onCancelStarted = false
      const sys = system({ side: 'backend' })
      const svc = state<{}>()({
        run: async ({ outside }) => {
          await outside(async () => 'conn', {
            onCancel: async () => {
              onCancelStarted = true
              await closeGate.promise
            },
          })
        },
        failed: () => {},
      })
      const h = sys.start('svc', svc)
      // Flush microtasks ONLY (NOT nextTurn!) so outside()'s Promise.resolve('conn') has settled and queued `waits`,
      // while `waits` (nextTurn) has NOT executed `onLate` yet!
      await Promise.resolve()
      await Promise.resolve()
      let drained = false
      const draining = sys.drain(h).then(() => {
        drained = true
      })
      await Promise.resolve()
      await Promise.resolve()
      strictEqual(drained, false)
      strictEqual(sys.idle(h), false)
      // Advance nextTurn so `waits` runs `onLate` -> starts async `onCancel` cleanup (blocked on closeGate).
      await tick()
      strictEqual(onCancelStarted, true)
      strictEqual(drained, false)
      strictEqual(sys.idle(h), false)
      closeGate.resolve()
      await draining
      strictEqual(drained, true)
      strictEqual(sys.idle(h), true)
      sys.stop()
    },
  ],
]

await run(checks)
