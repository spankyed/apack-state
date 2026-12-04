// Per-state runtime invariants: checked after every committed step that touched a running state when enabled,
// silent/disabled by default in production, and failing immediately with causal traces under explore() / exploreState().
//
//   npx vitest run invariants
import { deepStrictEqual, ok, rejects, strictEqual } from 'node:assert'
import { answered, state, system as rawSystem, type Defect, type StepLog } from '../src/index.ts'
import { createInspector } from '../src/inspect.ts'
import {
  defectGuard,
  explore,
  exploreState,
  fromEvents,
  inspectOrder,
  manualClock,
  onSchedule,
} from '../src/testing.ts'
import { rest, run, system } from './checks.mts'

type CartShape = {
  data: { items: number[]; total: number }
  states: {
    editing: {}
    ready: { data: { confirmed: boolean } }
  }
}
type CartEvent =
  | { type: 'ADD'; price: number }
  | { type: 'DRIFT'; delta: number }
  | { type: 'FIX' }
  | { type: 'MARK_READY'; confirmed: boolean }
  | { type: 'BACK' }

const makeCart = (calls: string[] = []) =>
  state<CartShape, CartEvent>()({
    data: { items: [], total: 0 },
    initial: 'editing',
    invariants: {
      'total matches items': ({ data }) => {
        calls.push('root:total')
        const expected = data.items.reduce((a, b) => a + b, 0)
        return data.total === expected ? true : `expected ${expected}, got ${data.total}`
      },
    },
    on: {
      ADD: ({ price }) => ({
        data: (d) => {
          d.items.push(price)
          d.total += price
        },
      }),
      DRIFT: ({ delta }) => ({
        data: (d) => {
          d.total += delta
        },
      }),
      FIX: () => ({
        data: (d) => {
          d.total = d.items.reduce((a, b) => a + b, 0)
        },
      }),
    },
    states: {
      editing: {
        on: {
          MARK_READY: ({ confirmed }) => ({ at: 'ready', data: { confirmed } }),
        },
      },
      ready: {
        data: { confirmed: false },
        invariants: {
          'ready needs items': ({ data }) => {
            calls.push('ready:items')
            return data.items.length > 0
          },
          'ready confirmed': ({ data }) => {
            calls.push('ready:confirmed')
            return data.confirmed ? true : ''
          },
        },
        on: {
          BACK: () => ({ at: 'editing' }),
        },
      },
    },
  })

await run([
  [
    'root and substate invariants pass when satisfied, report structured Defect with matching step on false/string, and scope to active substates',
    async () => {
      const calls: string[] = []
      const defects: Defect[] = []
      const logs: StepLog[] = []
      const sys = system({
        side: 'backend',
        onDefect: (d) => defects.push(d),
        log: (s) => logs.push(s),
      })
      const h = sys.start('cart', makeCart(calls))
      strictEqual(defects.length, 0)
      deepStrictEqual(calls, ['root:total'])

      // Entering ready with no items and confirmed: false triggers both substate invariants (false and empty string).
      calls.length = 0
      sys.send(h, { type: 'MARK_READY', confirmed: false })
      deepStrictEqual(calls, ['root:total', 'ready:items', 'ready:confirmed'])
      strictEqual(defects.length, 2)
      strictEqual(defects[0]!.message, "invariant 'ready needs items' failed on cart at ready")
      strictEqual(defects[0]!.ref, 'cart')
      strictEqual(defects[0]!.step, logs[logs.length - 1]!.number)
      strictEqual(defects[1]!.message, "invariant 'ready confirmed' failed on cart at ready")

      // Leaving ready stops running ready's invariants; drifting total reports custom string detail.
      defects.length = 0
      calls.length = 0
      sys.send(h, { type: 'BACK' })
      deepStrictEqual(calls, ['root:total'])
      strictEqual(defects.length, 0)

      sys.send(h, { type: 'DRIFT', delta: 5 })
      strictEqual(defects.length, 1)
      strictEqual(defects[0]!.message, "invariant 'total matches items' failed on cart at editing: expected 0, got 5")
      strictEqual(defects[0]!.step, logs[logs.length - 1]!.number)
    },
  ],

  [
    'invariants default to disabled in system() and never run unless invariants: true is passed',
    async () => {
      let ran = 0
      const defects: Defect[] = []
      const flat = state<{ data: { n: number } }, { type: 'BUMP' }>()({
        data: { n: 0 },
        invariants: {
          never: () => {
            ran++
            return false
          },
        },
        on: {
          BUMP: () => ({
            data: (d) => {
              d.n++
            },
          }),
        },
      })
      const prod = rawSystem({ side: 'backend', onDefect: (d) => defects.push(d) })
      const h = prod.start('flat', flat)
      prod.send(h, { type: 'BUMP' })
      prod.stop()
      strictEqual(ran, 0)
      strictEqual(defects.length, 0)

      // With invariants: true, a flat root-only state formats `(root)` cleanly.
      const dev = rawSystem({ side: 'backend', invariants: true, onDefect: (d) => defects.push(d) })
      const h2 = dev.start('flat', flat)
      dev.stop()
      strictEqual(ran, 1)
      strictEqual(defects.length, 1)
      strictEqual(defects[0]!.message, "invariant 'never' failed on flat at (root)")
      strictEqual(defects[0]!.step, 1)
      void h2
    },
  ],

  [
    'throwing or mutating frozen data inside an invariant reports a Defect without breaking commit flush, and this is undefined',
    async () => {
      let thisWasUndefined = false
      const defects: Defect[] = []
      const subscribed: number[] = []
      const s = state<{ data: { n: number } }, { type: 'INC' }>()({
        data: { n: 0 },
        invariants: {
          'check this and throw'(this: void, { data }) {
            thisWasUndefined = this === undefined
            if (data.n === 1) throw new Error('boom')
            if (data.n === 2) (data as { n: number }).n = 99
            return true
          },
        },
        on: {
          INC: () => ({
            data: (d) => {
              d.n++
            },
          }),
        },
      })
      const sys = system({ side: 'backend', onDefect: (d) => defects.push(d) })
      const h = sys.start('s', s)
      sys.subscribe(() => {
        subscribed.push(sys.read(h).data.n)
      })
      strictEqual(thisWasUndefined, true)
      strictEqual(defects.length, 0)

      sys.send(h, { type: 'INC' })
      strictEqual(sys.read(h).data.n, 1)
      deepStrictEqual(subscribed, [1])
      strictEqual(defects.length, 1)
      strictEqual(defects[0]!.invariant, 'check this and throw')
      ok(defects[0]!.message.startsWith("invariant 'check this and throw' threw on s at (root): boom"))
      ok(defects[0]!.error instanceof Error)

      sys.send(h, { type: 'INC' })
      strictEqual(sys.read(h).data.n, 2)
      deepStrictEqual(subscribed, [1, 2])
      strictEqual(defects.length, 2)
      strictEqual(defects[1]!.invariant, 'check this and throw')
      ok(defects[1]!.error instanceof TypeError)
      ok(defects[1]!.message.includes("invariant 'check this and throw' threw on s at (root):"))
    },
  ],

  [
    'invariants run only for states touched in the step and not for untouched or stopped states',
    async () => {
      let aChecks = 0
      let bChecks = 0
      const makeBox = (bump: () => void) =>
        state<{ data: { n: number } }, { type: 'INC' }>()({
          data: { n: 0 },
          invariants: {
            ok: () => {
              bump()
              return true
            },
          },
          on: {
            INC: () => ({
              data: (d) => {
                d.n++
              },
            }),
          },
        })
      const sys = system({ side: 'backend' })
      const a = sys.start(
        'a',
        makeBox(() => aChecks++),
      )
      const b = sys.start(
        'b',
        makeBox(() => bChecks++),
      )
      strictEqual(aChecks, 1)
      strictEqual(bChecks, 1)

      sys.send(a, { type: 'INC' })
      strictEqual(aChecks, 2)
      strictEqual(bChecks, 1)

      sys.stop(b)
      strictEqual(bChecks, 1)
    },
  ],

  [
    'transient violation broken in step 2 and repaired in step 3 is caught in explore(), inspectOrder(), fromEvents(), and exploreState()',
    async () => {
      const cart = makeCart()

      // 1. Direct explore() + onSchedule(): catches step 2 drift even though step 3 repairs it.
      const explored = await explore((schedule) => {
        const sys = system({ side: 'window', ...onSchedule(schedule, 'the window') })
        const h = sys.start('cart', cart)
        schedule.does(
          'user',
          ['drift', () => sys.send(h, { type: 'DRIFT', delta: 10 })],
          ['fix', () => sys.send(h, { type: 'FIX' })],
        )
        return () => {
          strictEqual(sys.read(h).data.total, 0)
        }
      })
      ok(explored.failure, 'expected explore() to catch transient invariant violation')
      const errMsg =
        explored.failure.error instanceof Error ? explored.failure.error.message : String(explored.failure.error)
      ok(errMsg.includes("invariant 'total matches items' failed on cart at editing: expected 0, got 10"))

      // 2. inspectOrder(): stops IMMEDIATELY at the violating step (never runs `fix`), preserves cause,
      // and works with both `{ ...onSchedule(...), ...hooks(...) }` and `{ ...onSchedule(..., hooks(...)) }`.
      for (const passForward of [false, true]) {
        let fixRan = false
        let caught: unknown
        try {
          await inspectOrder((schedule, hooks) => {
            const sys = system({
              side: 'window',
              ...(passForward
                ? onSchedule(schedule, 'w', hooks('w'))
                : { ...onSchedule(schedule, 'w'), ...hooks('w') }),
            })
            const h = sys.start('cart', cart)
            schedule.does(
              'user',
              ['drift', () => sys.send(h, { type: 'DRIFT', delta: 3 })],
              [
                'fix',
                () => {
                  fixRan = true
                  sys.send(h, { type: 'FIX' })
                },
              ],
            )
            return () => {}
          })
        } catch (error) {
          caught = error
        }
        strictEqual(fixRan, false)
        ok(caught instanceof Error)
        ok(caught.message.includes("invariant 'total matches items' failed on cart at editing: expected 0, got 3"))
        ok(caught.message.includes('after: user: drift\n'))
        ok(!caught.message.includes('user: fix'))
      }

      // 3. fromEvents(): catches invariant violation automatically.
      await rejects(
        fromEvents({
          state: cart,
          events: {
            ADD: () => ({ type: 'ADD', price: 1 }),
            DRIFT: () => ({ type: 'DRIFT', delta: 7 }),
            FIX: () => ({ type: 'FIX' }),
            MARK_READY: () => ({ type: 'MARK_READY', confirmed: true }),
            BACK: () => ({ type: 'BACK' }),
          },
          always: () => {},
          steps: 10,
          runs: 5,
          seed: 1,
        }),
        /invariant '/,
      )

      // 4. exploreState(): catches violation, shrinks to minimal 1-step trace, and prints causal trace.
      await rejects(
        exploreState({
          state: cart,
          ref: 'cart',
          events: {
            ADD: () => ({ type: 'ADD', price: 2 }),
            DRIFT: () => ({ type: 'DRIFT', delta: 4 }),
            FIX: () => ({ type: 'FIX' }),
          },
          steps: 8,
          runs: 5,
          seed: 1,
        }),
        /invariant 'total matches items' failed on cart at editing: expected \d+, got \d+/,
      )

      // 5. inspector.explain(ref) walks cleanly from the violating step.
      const inspector = createInspector()
      const sys = system({ side: 'backend', ...inspector.hooks('be') })
      const h = sys.start('cart', cart)
      sys.send(h, { type: 'DRIFT', delta: 9 })
      strictEqual(inspector.defects.length, 1)
      strictEqual(inspector.defects[0]!.step, 2)
      strictEqual(inspector.defects[0]!.invariant, 'total matches items')
      const explained = inspector.explain('cart')
      ok(explained.steps.some((s) => s.log.number === 2))

      // Non-invariant defect captured by inspector omits `invariant`.
      const nonInvInspector = createInspector()
      const sysPlain = system({ side: 'backend', ...nonInvInspector.hooks('be') })
      const hp = sysPlain.start(
        'p',
        state<{}, { type: 'ERR' }>()({
          on: {
            ERR: () => {
              throw new Error('plain defect')
            },
          },
        }),
      )
      sysPlain.send(hp, { type: 'ERR' })
      strictEqual(nonInvInspector.defects.length, 1)
      strictEqual('invariant' in nonInvInspector.defects[0]!, false)
    },
  ],
  [
    'validates invariant entries at start, ignores non-string return lengths, and handles non-invariant defects/causes in testing helpers',
    async () => {
      // 1. Start-time validation refuses non-function invariant entries.
      const sysBad = system({ side: 'backend', invariants: true })
      let threwStart: unknown
      try {
        sysBad.start(
          'bad',
          state<{ data: { n: number } }>()({
            data: { n: 0 },
            invariants: { broken: 'not-a-fn' as unknown as () => boolean },
          }),
        )
      } catch (error) {
        threwStart = error
      }
      ok(threwStart instanceof Error && /declares invariant broken that is not a function/.test(threwStart.message))

      // 2. Non-string array-like return value (`.length > 0` without `typeof === 'string'`) emits no bogus detail suffix.
      const defects: Defect[] = []
      const sysArr = system({ side: 'backend', invariants: true, onDefect: (d) => defects.push(d) })
      sysArr.start(
        'arr',
        state<{ data: { n: number } }>()({
          data: { n: 0 },
          invariants: { odd: () => ['not-a-string'] as unknown as boolean },
        }),
      )
      strictEqual(defects.length, 1)
      strictEqual(defects[0]!.message, "invariant 'odd' failed on arr at (root)")

      // 3. onSchedule(): ignores non-invariant defects, forwards defects/logs, schedules only once when tripped twice, and preserves cause.
      const scheduled: Array<() => void> = []
      const forwardedLogs: StepLog[] = []
      const guard = defectGuard()
      const hooks = onSchedule(
        {
          later: (_lane: unknown, fn: () => void) => {
            scheduled.push(fn)
          },
          clock: { now: () => 0, monotonic: () => 0, after: () => () => {}, sleep: () => Promise.resolve() },
        } as never,
        'test',
        { log: (s) => forwardedLogs.push(s), onDefect: guard.onDefect },
      )
      ok(typeof hooks.log === 'function')
      hooks.log({ number: 1, status: 'committed', handled: [], changed: {}, sent: [] })
      strictEqual(forwardedLogs.length, 1)
      const boom = new Error('inv boom')
      hooks.onDefect({ message: 'ordinary handler threw' })
      strictEqual(scheduled.length, 0)
      hooks.onDefect({ message: "invariant 'first' threw", error: boom, invariant: 'first' })
      hooks.onDefect({ message: "invariant 'second' failed", invariant: 'second' })
      strictEqual(scheduled.length, 1)
      strictEqual(guard.defects.length, 3)
      strictEqual(guard.defects[1]!.invariant, 'first')
      let thrown: unknown
      try {
        scheduled[0]!()
      } catch (error) {
        thrown = error
      }
      ok(thrown instanceof Error)
      strictEqual(thrown.message, "invariant 'first' threw")
      strictEqual(thrown.cause, boom)

      // 3b. Bare explore() + onSchedule() throws immediately from wrapped clock.after / later without extra frames lane,
      // and inspectOrder() catches setup-time start violations and schedule.work microtask violations with cause preserved.
      const timerBreak = state<{ data: { n: number }; arms: { tick: 'single' } }, { type: 'ARM' }>()({
        data: { n: 0 },
        invariants: { zero: ({ data }) => data.n === 0 || 'non-zero' },
        arms: ({ single }) => ({
          tick: single({ after: 10, expired: () => ({ data: { n: 1 } }) }),
        }),
        on: {
          ARM: (_, { arm }) => {
            arm('tick')
          },
        },
      })
      const timerExplored = await explore((schedule) => {
        const sys = system({ side: 'window', ...onSchedule(schedule, 'w') })
        const h = sys.start('t', timerBreak)
        sys.send(h, { type: 'ARM' })
        return () => {}
      })
      ok(timerExplored.failure)
      ok(
        timerExplored.failure.error instanceof Error &&
          timerExplored.failure.error.message.includes("invariant 'zero' failed on t at (root): non-zero"),
      )
      ok(!timerExplored.failure.taken.some((step) => step.includes("w's frame")))

      // Passing wrapped timer callback resets inWrapped to 0 so a later unwrapped schedule.does violation still trips via frames.
      const passThenBreak = state<
        { data: { n: number }; arms: { okTick: 'single' } },
        { type: 'ARM' } | { type: 'BREAK' }
      >()({
        data: { n: 0 },
        invariants: { zero: ({ data }) => data.n === 0 || 'broken later' },
        arms: ({ single }) => ({ okTick: single({ after: 5, expired: () => ({ data: { n: 0 } }) }) }),
        on: {
          ARM: (_, { arm }) => {
            arm('okTick')
          },
          BREAK: () => ({ data: { n: 1 } }),
        },
      })
      const passThenExplored = await explore((schedule) => {
        const sys = system({ side: 'window', ...onSchedule(schedule, 'w') })
        const h = sys.start('ptb', passThenBreak)
        sys.send(h, { type: 'ARM' })
        schedule.does('user', ['break', () => sys.send(h, { type: 'BREAK' })])
        return () => {}
      })
      ok(passThenExplored.failure)
      ok(
        passThenExplored.failure.error instanceof Error &&
          passThenExplored.failure.error.message.includes("invariant 'zero' failed on ptb at (root): broken later"),
      )

      const startBoom = new Error('start boom')
      const badStart = state<{ data: { n: number } }>()({
        data: { n: 1 },
        invariants: {
          bad: () => {
            throw startBoom
          },
        },
      })
      // inspectOrder with onSchedule alone (no makeHooks): synchronous start invariant stops before any scheduled step or check.
      let startUserRan = false
      let startCheckRan = false
      let startErr: unknown
      try {
        await inspectOrder((schedule) => {
          schedule.does('user', [
            'step-before-fail',
            () => {
              startUserRan = true
            },
          ])
          const sys = system({ side: 'window', ...onSchedule(schedule, 'w') })
          sys.start('bad', badStart)
          return () => {
            startCheckRan = true
          }
        })
      } catch (error) {
        startErr = error
      }
      strictEqual(startUserRan, false)
      strictEqual(startCheckRan, false)
      ok(startErr instanceof Error && !startErr.message.includes('step-before-fail'))
      ok(startErr instanceof Error && startErr.cause instanceof Error && startErr.cause.cause === startBoom)

      // onSchedule with forward.log only (no forward.onDefect) still handles defects cleanly.
      const logOnlyRes = await explore((schedule) => {
        const sys = system({ side: 'window', ...onSchedule(schedule, 'w', { log: () => {} }) })
        sys.start('bad', badStart)
        return () => {}
      })
      ok(logOnlyRes.failure)

      // inspectOrder with schedule.work and no subsequent scheduled tasks catches invFailure at post-run check.
      let workOnlyErr: unknown
      try {
        await inspectOrder((schedule, makeHooks) => {
          const workBreak = state<{ data: { n: number } }>()({
            data: { n: 0 },
            invariants: { ok: ({ data }) => data.n === 0 || 'broke in work' },
            loads: (load) => ({
              bg: load({
                from: [],
                work: () => schedule.work('bg', 1),
                done: (outcome) => (outcome.ok ? { data: { n: outcome.value } } : undefined),
              }),
            }),
          })
          const sys = system({ side: 'window', invariants: true, ...makeHooks('w') })
          sys.start('bg', workBreak)
          return () => {}
        })
      } catch (error) {
        workOnlyErr = error
      }
      ok(
        workOnlyErr instanceof Error &&
          workOnlyErr.message.includes("invariant 'ok' failed on bg at (root): broke in work"),
      )

      // inspectOrder catches invariant broken in a schedule.work async continuation before a subsequent task runs.
      let asyncErr: unknown
      let afterAsyncRan = false
      try {
        await inspectOrder((schedule, makeHooks) => {
          const asyncBreak = state<{ data: { n: number } }>()({
            data: { n: 0 },
            invariants: { ok: ({ data }) => data.n === 0 || 'broke async' },
            loads: (load) => ({
              bg: load({
                from: [],
                work: () => schedule.work('bg', 1),
                done: (outcome) => (outcome.ok ? { data: { n: outcome.value } } : undefined),
              }),
            }),
          })
          const sys = system({ side: 'window', ...onSchedule(schedule, 'w', makeHooks('w')) })
          sys.start('bg', asyncBreak)
          schedule.clock.after(10, () => {
            afterAsyncRan = true
          })
          return () => {}
        })
      } catch (error) {
        asyncErr = error
      }
      strictEqual(afterAsyncRan, false)
      ok(asyncErr instanceof Error && asyncErr.message.includes("invariant 'ok' failed on bg at (root): broke async"))

      // inspectOrder catches wrapped later + clock.after invariant violations immediately and keeps first of multiple failures.
      let afterTimerRan = false
      let timerOrderErr: unknown
      try {
        await inspectOrder((schedule, makeHooks) => {
          const sys = system({ side: 'window', ...onSchedule(schedule, 'w'), ...makeHooks('w') })
          const h = sys.start('t', timerBreak)
          sys.send(h, { type: 'ARM' })
          schedule.clock.after(20, () => {
            afterTimerRan = true
          })
          return () => {}
        })
      } catch (error) {
        timerOrderErr = error
      }
      strictEqual(afterTimerRan, false)
      ok(timerOrderErr instanceof Error && timerOrderErr.message.includes("invariant 'zero' failed on t at (root)"))

      let laterOrderRan = false
      let laterOrderErr: unknown
      try {
        await inspectOrder((schedule, makeHooks) => {
          const sys = system({ side: 'window', ...onSchedule(schedule, 'w'), ...makeHooks('w') })
          const h = sys.start('ptb', passThenBreak)
          const lane = { label: 'custom' }
          schedule.later(lane, () => sys.send(h, { type: 'BREAK' }))
          schedule.later(lane, () => {
            laterOrderRan = true
          })
          return () => {}
        })
      } catch (error) {
        laterOrderErr = error
      }
      strictEqual(laterOrderRan, false)
      ok(laterOrderErr instanceof Error && laterOrderErr.message.includes("invariant 'zero' failed on ptb at (root)"))

      // 4. fromEvents(): ignores non-invariant defects (keeps running subsequent events and `always`), preserves first invariant failure and cause.
      const nonInvState = state<{ data: { n: number } }, { type: 'BOOM' } | { type: 'INC' }>()({
        data: { n: 0 },
        on: {
          BOOM: () => {
            throw new Error('handler error')
          },
          INC: (_, { data }) => ({ data: { n: data.n + 1 } }),
        },
      })
      let alwaysAfterNonInv = 0
      await fromEvents({
        state: nonInvState,
        events: { BOOM: () => ({ type: 'BOOM' }), INC: () => ({ type: 'INC' }) },
        always: (_, sent) => {
          if (sent.some((e) => e.type === 'BOOM')) alwaysAfterNonInv++
        },
        steps: 8,
        runs: 1,
        seed: 1,
      })
      ok(alwaysAfterNonInv > 0)

      const invBoom = new Error('root cause')
      const multiInvState = state<{ data: { n: number } }, { type: 'GO' }>()({
        data: { n: 0 },
        invariants: {
          first: ({ data }) => {
            if (data.n > 0) throw invBoom
            return true
          },
          second: ({ data }) => data.n === 0 || 'second failed',
        },
        on: { GO: (_, { data }) => ({ data: { n: data.n + 1 } }) },
      })
      let fromEventsErr: unknown
      let alwaysRanOnViolation = false
      try {
        await fromEvents({
          state: multiInvState,
          events: { GO: () => ({ type: 'GO' }) },
          always: ({ data }) => {
            if (data.n > 0) alwaysRanOnViolation = true
          },
          steps: 2,
          runs: 1,
          seed: 1,
        })
      } catch (error) {
        fromEventsErr = error
      }
      strictEqual(alwaysRanOnViolation, false)
      ok(fromEventsErr instanceof Error)
      ok(fromEventsErr.message.includes("invariant 'first' threw"))
      ok(fromEventsErr.message.includes('DEFECT'))
      ok(fromEventsErr.cause instanceof Error && fromEventsErr.cause.cause === invBoom)

      // inspectOrder also keeps the FIRST invariant failure (and its cause) when two invariants fail in one step.
      let multiOrderErr: unknown
      try {
        await inspectOrder((schedule, makeHooks) => {
          const sys = system({ side: 'window', ...onSchedule(schedule, 'w'), ...makeHooks('w') })
          const h = sys.start('m', multiInvState)
          schedule.does('user', ['go', () => sys.send(h, { type: 'GO' })])
          return () => {}
        })
      } catch (error) {
        multiOrderErr = error
      }
      ok(multiOrderErr instanceof Error)
      ok(multiOrderErr.message.includes("invariant 'first' threw"))
      ok(multiOrderErr.cause instanceof Error && multiOrderErr.cause.cause === invBoom)

      // 5. inspectOrder(): ignores non-invariant defects when check passes.
      await inspectOrder((schedule, makeHooks) => {
        const sys = system({ side: 'window', ...onSchedule(schedule, 'w'), ...makeHooks('w') })
        const h = sys.start('s', nonInvState)
        schedule.does('user', ['boom', () => sys.send(h, { type: 'BOOM' })])
        return () => {}
      })
    },
  ],
  [
    'supports 3-level nesting, pending/armed/starts/run/answered steps, reentrant flush safety, and skips rolled-back transact commits',
    async () => {
      // 1. 3-level nesting inheritance: root -> a -> b -> c all run in root-to-leaf order.
      const order: string[] = []
      const nested = state<{
        data: { n: number }
        states: { a: { states: { b: { states: { c: {} } } } } }
      }>()({
        data: { n: 0 },
        initial: 'a',
        invariants: { rootInv: () => (order.push('root'), true) },
        states: {
          a: {
            initial: 'b',
            invariants: { aInv: () => (order.push('a'), true) },
            states: {
              b: {
                initial: 'c',
                invariants: { bInv: () => (order.push('b'), true) },
                states: {
                  c: { invariants: { cInv: () => (order.push('c'), true) } },
                },
              },
            },
          },
        },
      })
      const clock = manualClock()
      const defects: Defect[] = []
      const sys = system({ side: 'backend', clock, onDefect: (d) => defects.push(d) })
      sys.start('deep', nested)
      deepStrictEqual(order, ['root', 'a', 'b', 'c'])

      // 2. pending-only, armed-only, starts child, run(), and answered() all trigger invariants.
      let childChecks = 0
      let armChecks = 0
      let runChecks = 0
      const childDef = state<{ data: { v: number } }, { type: 'BUMP' }>()({
        data: { v: 0 },
        invariants: {
          childOk: ({ data }) => {
            childChecks++
            return data.v >= 0
          },
        },
        on: { BUMP: (_, { data }) => ({ data: { v: data.v + 1 } }) },
      })
      const parentDef = state<
        {
          data: { count: number; ran: boolean }
          arms: { t: 'single' }
          calls: { c: 'single' }
          starts: { kid: typeof childDef }
        },
        { type: 'ARM' } | { type: 'CALL' },
        { INC: { args: {}; answer: number } }
      >()({
        data: { count: 0, ran: false },
        starts: () => ({ kid: childDef }),
        invariants: {
          parentOk: ({ armed, pending, data }) => {
            if (armed.t) armChecks++
            if (pending.c || data.ran) runChecks++
            return true
          },
        },
        arms: ({ single }) => ({ t: single({ after: 50 }) }),
        calls: ({ single }) => ({ c: single({ work: () => 'ok', done: () => {} }) }),
        run: () => ({ data: { ran: true } }),
        answers: {
          INC: (_, { data }) => answered(data.count + 1, { data: { count: data.count + 1 } }),
        },
        on: {
          ARM: (_, { arm }) => {
            arm('t')
          },
          CALL: (_, { call }) => {
            call('c')
          },
        },
      })
      const p = sys.start('parent', parentDef)
      await rest()
      ok(childChecks >= 1)
      ok(runChecks >= 1)
      sys.send(p, { type: 'ARM' })
      strictEqual(armChecks, 1)
      sys.send(p, { type: 'CALL' })
      await rest()
      deepStrictEqual(await sys.ask(p, 'INC', {}), { ok: true, value: 1 })
      strictEqual(defects.length, 0)

      // 3. Reentrant sys.stop() inside onDefect (during flush, stepping === false) does not corrupt state.
      let stopNow: (() => void) | undefined
      let stoppedSafely = false
      const stopSys = system({
        side: 'backend',
        onDefect: (d) => {
          if (d.invariant === 'failNow') {
            stopNow?.()
            stoppedSafely = true
          }
        },
      })
      const stopHandle = stopSys.start(
        'reent',
        state<{ data: { n: number } }, { type: 'BAD' }>()({
          data: { n: 0 },
          invariants: { failNow: ({ data }) => data.n === 0 },
          on: { BAD: () => ({ data: { n: 1 } }) },
        }),
      )
      stopNow = () => stopSys.stop(stopHandle)
      stopSys.send(stopHandle, { type: 'BAD' })
      strictEqual(stoppedSafely, true)
      strictEqual(stopSys.read(stopHandle), undefined)

      // 4. Rolled-back host.transact does NOT run invariants on the aborted write.
      let rollbackChecks = 0
      const txDefects: Defect[] = []
      let shouldThrow = false
      let txDepth = 0
      const txSys = rawSystem({
        side: 'backend',
        invariants: true,
        transact: (fn) => {
          txDepth++
          try {
            const out = fn()
            if (txDepth === 1 && shouldThrow) throw new Error('tx failed')
            return out
          } finally {
            txDepth--
          }
        },
        onDefect: (d) => txDefects.push(d),
      })
      const txH = txSys.start(
        'tx',
        state<{ data: { n: number } }, { type: 'BREAK' }>()({
          data: { n: 0 },
          invariants: {
            zero: ({ data }) => {
              rollbackChecks++
              return data.n === 0
            },
          },
          on: { BREAK: () => ({ data: { n: -1 } }) },
        }),
      )
      strictEqual(rollbackChecks, 1)
      shouldThrow = true
      txSys.send(txH, { type: 'BREAK' })
      strictEqual(rollbackChecks, 1)
      strictEqual(txDefects.filter((d) => d.invariant !== undefined).length, 0)
      ok(txDefects.length > 0 && !Object.hasOwn(txDefects[0]!, 'invariant'))
    },
  ],
  [
    'defectGuard(inspector) preserves invariant, inspectOrder guards work/breaks/clock.sleep, and fromEvents preserves earlier always() failures',
    async () => {
      // 1. defectGuard(inspector) preserves `defect.invariant`, omits it on non-invariant defects, and dedupes by invariant.
      const invCause = new Error('inv cause')
      const dualDef = state<{ data: { n: number } }, { type: 'BAD_INV' } | { type: 'THROW' }>()({
        data: { n: 0 },
        invariants: {
          ok: ({ data }) => {
            if (data.n !== 0) throw invCause
            return true
          },
        },
        on: {
          BAD_INV: () => ({ data: { n: 1 } }),
          THROW: () => {
            throw new Error('plain boom')
          },
        },
      })
      const insp = createInspector()
      const guard = defectGuard(insp)
      const s1 = rawSystem({
        side: 'backend',
        invariants: true,
        ...insp.hooks('svc', { onDefect: guard.onDefect }),
      })
      const h1 = s1.start('svc', dualDef)
      s1.send(h1, { type: 'BAD_INV' })
      s1.send(h1, { type: 'THROW' })
      strictEqual(guard.defects.length, 2)
      strictEqual(guard.defects[0]!.invariant, 'ok')
      strictEqual(guard.defects[0]!.error, invCause)
      strictEqual(Object.hasOwn(guard.defects[1]!, 'invariant'), false)
      guard.allow((d) => d.invariant === 'ok')
      guard.allow((d) => d.message.includes('plain boom'))
      guard.assertNone()
      guard[Symbol.dispose]()

      // Dedupe rejects when invariant differs despite matching message/ref/step.
      const insp2 = createInspector()
      const guard2 = defectGuard(insp2)
      insp2.hooks('svc').onDefect({ message: 'same', ref: 'r', step: 1, invariant: 'a' })
      guard2.onDefect({ message: 'same', ref: 'r', step: 1, invariant: 'b' })
      strictEqual(guard2.defects.length, 2)
      guard2.allow(() => true)
      guard2[Symbol.dispose]()

      // exploreState({ allowDefects }) matches `defect.invariant` through defectGuard(inspector).
      const allowedExplore = await exploreState({
        state: dualDef,
        events: {
          BAD_INV: () => ({ type: 'BAD_INV' }),
          THROW: () => ({ type: 'THROW' }),
        },
        allowDefects: [(d) => d.invariant === 'ok', (d) => d.message.includes('plain boom')],
        steps: 3,
        runs: 2,
        seed: 7,
      })
      strictEqual(allowedExplore.runs, 2)

      // 2. inspectOrder guards schedule.work, schedule.breaks, and clock.sleep (normal, no-opts, empty-opts, pre-aborted, mid-abort, listener cleanup, labels, and invariant-stopped).
      let sleptNoOpts = false
      let sleptEmptyOpts = false
      let sleptNormally = false
      let removedAbortListener = false
      let preAbortedReason: unknown
      let midAbortedReason: unknown
      let workResult: unknown
      let breakCaught: unknown
      await inspectOrder((schedule) => {
        void schedule.clock.sleep(5).then(() => {
          sleptNoOpts = true
        })
        void schedule.clock.sleep(5, {}).then(() => {
          sleptEmptyOpts = true
        })
        const normalCtrl = new AbortController()
        const origRemove = normalCtrl.signal.removeEventListener.bind(normalCtrl.signal)
        normalCtrl.signal.removeEventListener = ((type: string, listener: EventListenerOrEventListenerObject) => {
          if (type === 'abort') removedAbortListener = true
          origRemove(type, listener)
        }) as typeof normalCtrl.signal.removeEventListener
        void schedule.clock.sleep(10, { signal: normalCtrl.signal }).then(() => {
          sleptNormally = true
          normalCtrl.abort(new Error('late abort'))
        })
        const preCtrl = new AbortController()
        preCtrl.abort('already gone')
        void schedule.clock.sleep(10, { signal: preCtrl.signal }).catch((err) => {
          preAbortedReason = err
        })
        const midCtrl = new AbortController()
        void schedule.clock.sleep(50, { signal: midCtrl.signal }).catch((err) => {
          midAbortedReason = err
        })
        schedule.clock.after(5, () => midCtrl.abort('cancelled mid-sleep'))
        void schedule.work('my-work', 42).then((v) => {
          workResult = v
        })
        void schedule.breaks('fail-work', new Error('expected break')).catch((err) => {
          breakCaught = err
        })
        return () => {}
      })
      strictEqual(sleptNoOpts, true)
      strictEqual(sleptEmptyOpts, true)
      strictEqual(sleptNormally, true)
      strictEqual(removedAbortListener, true)
      strictEqual(preAbortedReason, 'already gone')
      strictEqual(midAbortedReason, 'cancelled mid-sleep')
      strictEqual(workResult, 42)
      ok(breakCaught instanceof Error && breakCaught.message === 'expected break')

      // `breaks` preserves its lane label in `inspectOrder` failure traces.
      await rejects(
        inspectOrder((schedule, makeHooks) => {
          const bDef = state<{ data: { n: number } }>()({
            data: { n: 0 },
            invariants: { ok: ({ data }) => data.n === 0 || 'broke-after-break' },
            loads: (load) => ({
              a: load({
                from: [],
                work: () => schedule.breaks('fail-label', new Error('boom')),
                done: (o) => (o.ok ? undefined : { data: { n: 1 } }),
              }),
            }),
          })
          const sys = rawSystem({ side: 'window', ...onSchedule(schedule, 'w', makeHooks('w')) })
          sys.start('w', bDef)
          return () => {}
        }),
        /after: .*fail-label/,
      )

      // After an invariant breaks in a work delivery, pending work/breaks/sleep must not execute, and `work` preserves its lane label.
      for (const mode of ['work', 'breaks', 'sleep'] as const) {
        let laterRan = false
        await rejects(
          inspectOrder((schedule, makeHooks) => {
            const wDef = state<{ data: { n: number } }>()({
              data: { n: 0 },
              invariants: { ok: ({ data }) => data.n === 0 || 'broke' },
              loads: (load) => ({
                a: load({
                  from: [],
                  work: () => schedule.work('trip-label', 1),
                  done: (o) => (o.ok ? { data: { n: o.value } } : undefined),
                }),
              }),
            })
            const sys = rawSystem({ side: 'window', ...onSchedule(schedule, 'w', makeHooks('w')) })
            sys.start('w', wDef)
            sys.subscribe(() => {
              if (mode === 'work') {
                void schedule.work('after-w', 1).then(() => {
                  laterRan = true
                })
              } else if (mode === 'breaks') {
                void schedule.breaks('after-b', new Error('nope')).catch(() => {
                  laterRan = true
                })
              } else {
                void schedule.clock.sleep(10).then(() => {
                  laterRan = true
                })
              }
            })
            return () => {}
          }),
          /invariant 'ok' failed on w at \(root\): broke[\s\S]*after: .*trip-label/,
        )
        strictEqual(laterRan, false)
      }

      // 3. fromEvents keeps an earlier `always()` failure even if a later async load trips an invariant.
      const raceDef = state<{ data: { step: number; broken: boolean } }, { type: 'GO' }>()({
        data: { step: 0, broken: false },
        invariants: { intact: ({ data }) => !data.broken || 'later invariant' },
        loads: (load) => ({
          bg: load({
            from: ['step'],
            args: ({ step }) => (step > 0 ? { step } : null),
            work: () => Promise.resolve(true),
            done: (o) => (o.ok ? { data: { broken: o.value } } : undefined),
          }),
        }),
        on: { GO: (_, { data }) => ({ data: { step: data.step + 1 } }) },
      })
      await rejects(
        fromEvents({
          state: raceDef,
          events: { GO: () => ({ type: 'GO' }) },
          always: ({ data }) => {
            if (data.step > 0) throw new Error('earlier always failure')
          },
          steps: 1,
          runs: 1,
          seed: 1,
        }),
        /earlier always failure/,
      )
    },
  ],
])
