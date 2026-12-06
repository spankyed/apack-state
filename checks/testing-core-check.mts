// Zero-peer testing helpers (`@apackdev/state/testing/core`): deterministic `manualClock` and `defectGuard` watching
// an `Inspector` (both directly via `defectGuard(inspector)` and dynamically via `guard.watch(inspector)`).
import { deepStrictEqual, ok, rejects, strictEqual, throws } from 'node:assert'
import { vi } from 'vitest'
import { run } from './checks.mts'
import { forNet, given } from '../src/index.ts'
import { createInspector, type GraphJson, type InspectorUpdate, type StateGraph } from '../src/inspect.ts'
import { system, type Defect } from '../src/kernel.ts'
import { defectGuard, exploreState, manualClock, waitFor } from '../src/testing-core.ts'
import { nextTurn } from '../src/turn.ts'

const state = forNet()

const counter = state<{ data: { count: number } }, { type: 'INC' }>()({
  data: { count: 0 },
  on: { INC: (_, { data }) => ({ data: { count: data.count + 1 } }) },
})

const boom = new Error('boom')
const throwing = state<{ data: { n: number } }, { type: 'BOOM' }>()({
  data: { n: 0 },
  on: {
    BOOM: () => {
      throw boom
    },
  },
})

/** What `waiting` has settled with so far: `'pending'` until it settles, after letting a turn pass. */
const settledWith = async (waiting: Promise<unknown>): Promise<unknown> => {
  let outcome: unknown = 'pending'
  waiting.then(
    (value) => {
      outcome = value
    },
    (error: unknown) => {
      outcome = error
    },
  )
  await new Promise<void>(nextTurn)
  return outcome
}

/** The kernel's defect for `throwing` refusing `BOOM` at step 2. */
const boomDefect = (error: unknown): Defect => ({
  message: 'x threw handling BOOM, and nothing changed: boom',
  ref: 'x',
  step: 2,
  error,
})

interface FakeInspector {
  readonly subscribe: (listener: (update: InspectorUpdate) => void) => () => void
  readonly emit: (update: InspectorUpdate) => void
  readonly unsubscribeCalls: () => number
}

const fakeInspector = (): FakeInspector => {
  const listeners = new Set<(update: InspectorUpdate) => void>()
  let unsubscribes = 0
  return {
    subscribe: (listener) => {
      listeners.add(listener)
      return () => {
        unsubscribes++
        listeners.delete(listener)
      }
    },
    emit: (update) => {
      for (const listener of [...listeners]) listener(update)
    },
    unsubscribeCalls: () => unsubscribes,
  }
}

await run([
  [
    'manualClock starts at 0 or a custom start and advances time without pending timers',
    () => {
      const zero = manualClock()
      strictEqual(zero.now(), 0)
      strictEqual(zero.pending, 0)
      zero.advance(25)
      strictEqual(zero.now(), 25)
      zero.advance(0)
      strictEqual(zero.now(), 25)

      const custom = manualClock(1_000)
      strictEqual(custom.now(), 1_000)
      custom.advance(500)
      strictEqual(custom.now(), 1_500)
    },
  ],
  [
    'manualClock fires due timers in chronological then FIFO order and stamps now() per timer',
    () => {
      const clock = manualClock(100)
      const fired: Array<[string, number]> = []
      clock.after(30, () => fired.push(['thirty', clock.now()]))
      clock.after(10, () => fired.push(['ten-a', clock.now()]))
      clock.after(10, () => fired.push(['ten-b', clock.now()]))
      clock.after(50, () => fired.push(['fifty', clock.now()]))
      clock.after(51, () => fired.push(['fifty-one', clock.now()]))
      strictEqual(clock.pending, 5)

      clock.advance(50)
      deepStrictEqual(fired, [
        ['ten-a', 110],
        ['ten-b', 110],
        ['thirty', 130],
        ['fifty', 150],
      ])
      strictEqual(clock.now(), 150)
      strictEqual(clock.pending, 1)

      clock.advance(1)
      deepStrictEqual(fired.at(-1), ['fifty-one', 151])
      strictEqual(clock.pending, 0)
    },
  ],
  [
    'manualClock fires timers scheduled inside callbacks when due at or before target and stays monotonic on re-entrant advance',
    () => {
      const clock = manualClock(0)
      const log: Array<[string, number]> = []
      clock.after(30, () => log.push(['thirty', clock.now()]))
      clock.after(10, () => {
        log.push(['ten', clock.now()])
        clock.after(0, () => log.push(['zero-from-ten', clock.now()]))
        clock.after(15, () => log.push(['twenty-five', clock.now()]))
        clock.after(100, () => log.push(['one-ten', clock.now()]))
      })

      clock.advance(50)
      deepStrictEqual(log, [
        ['ten', 10],
        ['zero-from-ten', 10],
        ['twenty-five', 25],
        ['thirty', 30],
      ])
      strictEqual(clock.now(), 50)
      strictEqual(clock.pending, 1)

      clock.advance(60)
      deepStrictEqual(log.at(-1), ['one-ten', 110])
      strictEqual(clock.pending, 0)

      // Re-entrant advance past the outer target must not move now() backwards when the outer advance completes.
      const reentrant = manualClock(0)
      reentrant.after(10, () => reentrant.advance(50))
      reentrant.advance(20)
      strictEqual(reentrant.now(), 60)
    },
  ],
  [
    'manualClock cancels timers before due or inside callbacks and keeps double or post-fire cancel idempotent',
    () => {
      const clock = manualClock(0)
      const fired: string[] = []
      const cancelFirst = clock.after(5, () => fired.push('first'))
      const cancelMiddle = clock.after(20, () => fired.push('middle'))
      const cancelFired = clock.after(10, () => {
        fired.push('ten')
        cancelMiddle()
      })
      clock.after(30, () => fired.push('last'))
      strictEqual(clock.pending, 4)

      // Cancelling the first entry twice leaves every other pending timer intact.
      cancelFirst()
      cancelFirst()
      strictEqual(clock.pending, 3)

      clock.advance(15)
      deepStrictEqual(fired, ['ten'])
      strictEqual(clock.pending, 1)

      // Cancelling an already-fired timer must not remove the remaining pending timer.
      cancelFired()
      strictEqual(clock.pending, 1)
      clock.advance(20)
      deepStrictEqual(fired, ['ten', 'last'])
      strictEqual(clock.pending, 0)
    },
  ],
  [
    'manualClock clamps negative delays to 0 without running synchronously and rejects invalid start, delay, or advance',
    () => {
      const clock = manualClock(100)
      const fired: Array<[string, number]> = []
      clock.after(0, () => fired.push(['zero', clock.now()]))
      clock.after(-5, () => fired.push(['neg', clock.now()]))
      deepStrictEqual(fired, [])
      strictEqual(clock.pending, 2)

      clock.advance(0)
      deepStrictEqual(fired, [
        ['zero', 100],
        ['neg', 100],
      ])
      strictEqual(clock.now(), 100)

      for (const bad of [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY]) {
        throws(() => manualClock(bad), RangeError)
        throws(() => manualClock(bad), /start.*finite/)
        throws(() => clock.after(bad, () => {}), RangeError)
        throws(() => clock.after(bad, () => {}), /delay.*finite/)
        throws(() => clock.advance(bad), RangeError)
        throws(() => clock.advance(bad), /advance.*finite.*non-negative/)
      }
      throws(() => clock.advance(-1), RangeError)
      throws(() => clock.advance(-1), /advance.*finite.*non-negative/)
      strictEqual(clock.pending, 0)
      strictEqual(clock.now(), 100)
    },
  ],
  [
    'manualClock.run flushes async polling chains across multiple due timers up to target',
    async () => {
      const clock = manualClock(0)
      const requests: number[] = []
      const scheduleNext = (): void => {
        clock.after(1_000, () => {
          requests.push(clock.now())
          void (async () => {
            await Promise.resolve()
            await Promise.resolve()
            await Promise.resolve()
            scheduleNext()
          })()
        })
      }
      scheduleNext()

      await clock.run(5_000)
      deepStrictEqual(requests, [1_000, 2_000, 3_000, 4_000, 5_000])
      strictEqual(clock.now(), 5_000)
      strictEqual(clock.pending, 1)

      await clock.run(0)
      strictEqual(clock.now(), 5_000)
      strictEqual(clock.pending, 1)

      await clock.run(500)
      strictEqual(clock.now(), 5_500)
      strictEqual(clock.pending, 1)
    },
  ],
  [
    'manualClock.run flushes already-started async work before checking due timers and stays monotonic on re-entrant advance',
    async () => {
      const clock = manualClock(0)
      const requests: number[] = []
      const poll = (): void => {
        clock.after(1_000, () => {
          requests.push(clock.now())
          void Promise.resolve()
            .then(() => undefined)
            .then(() => poll())
        })
      }
      // Work started just before run(5000) asynchronously schedules the first timer at t = 1000.
      void Promise.resolve()
        .then(() => undefined)
        .then(() => poll())

      await clock.run(5_000)
      deepStrictEqual(requests, [1_000, 2_000, 3_000, 4_000, 5_000])
      strictEqual(clock.now(), 5_000)
      strictEqual(clock.pending, 1)

      const reentrant = manualClock(0)
      reentrant.after(10, () => reentrant.advance(50))
      await reentrant.run(20)
      strictEqual(reentrant.now(), 60)
    },
  ],
  [
    'manualClock.run rejects invalid ms and rejects at throwing timer timestamp leaving later timers queued',
    async () => {
      const clock = manualClock(100)
      for (const bad of [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, -1]) {
        await rejects(clock.run(bad), RangeError)
        await rejects(clock.run(bad), /run.*finite.*non-negative/)
      }
      strictEqual(clock.now(), 100)

      const fired: Array<[string, number]> = []
      clock.after(10, () => fired.push(['first', clock.now()]))
      clock.after(20, () => {
        throw new Error('timer boom')
      })
      clock.after(30, () => fired.push(['third', clock.now()]))

      await rejects(clock.run(50), /timer boom/)
      deepStrictEqual(fired, [['first', 110]])
      strictEqual(clock.now(), 120)
      strictEqual(clock.pending, 1)

      await clock.run(10)
      deepStrictEqual(fired, [
        ['first', 110],
        ['third', 130],
      ])
      strictEqual(clock.now(), 130)
      strictEqual(clock.pending, 0)
    },
  ],
  [
    'manualClock.run rejects concurrent runs while letting the active run finish and subsequent runs succeed',
    async () => {
      const clock = manualClock(0)
      const fired: number[] = []
      clock.after(10, () => fired.push(clock.now()))
      clock.after(20, () => fired.push(clock.now()))

      const first = clock.run(10)
      const second = clock.run(10)
      await rejects(Promise.all([first, second]), /already running/)
      await rejects(second, /already running/)
      await first
      deepStrictEqual(fired, [10])
      strictEqual(clock.now(), 10)

      await clock.run(10)
      deepStrictEqual(fired, [10, 20])
      strictEqual(clock.now(), 20)
      strictEqual(clock.pending, 0)
    },
  ],
  [
    'manualClock.run(ms) ends ms after the time it was called at, whatever advances before it first yields',
    async () => {
      const clock = manualClock(0)
      const fired: number[] = []
      clock.after(12, () => fired.push(clock.now()))

      const running = clock.run(10)
      clock.advance(5)
      await running
      strictEqual(clock.now(), 10)
      deepStrictEqual(fired, [])
    },
  ],
  [
    'manualClock drives waitFor timeouts and cleans up timers when matching early',
    async () => {
      const clock = manualClock(0)
      const counter = state<{ data: { count: number } }, { type: 'INC' }>()({
        data: { count: 0 },
        on: { INC: (_, { data }) => ({ data: { count: data.count + 1 } }) },
      })
      using sys = system({ side: 'window', clock })
      const h = sys.start('counter', counter)

      const timedOut = waitFor(sys, h, (v) => v.data.count === 1, { timeout: 50, clock })
      strictEqual(clock.pending, 1)
      clock.advance(49)
      strictEqual(clock.pending, 1)
      clock.advance(1)
      await rejects(timedOut, /waitFor\(counter\) timed out after 50ms/)
      strictEqual(clock.pending, 0)

      const matched = waitFor(sys, h, (v) => v.data.count === 1, { timeout: 50, clock })
      strictEqual(clock.pending, 1)
      sys.send(h, { type: 'INC' })
      strictEqual((await matched).data.count, 1)
      strictEqual(clock.pending, 0)
    },
  ],
  [
    'waitFor cleans up system subscription and abort listener when clock.after throws synchronously',
    async () => {
      const clock = manualClock(0)
      const counter = state<{ data: { count: number } }, { type: 'INC' }>()({
        data: { count: 0 },
        on: { INC: (_, { data }) => ({ data: { count: data.count + 1 } }) },
      })
      using sys = system({ side: 'window', clock })
      const h = sys.start('counter', counter)

      let subscribes = 0
      let unsubscribes = 0
      const trackedSys: typeof sys = {
        ...sys,
        subscribe: (listener) => {
          subscribes++
          const off = sys.subscribe(listener)
          return () => {
            unsubscribes++
            off()
          }
        },
      }

      let abortAdds = 0
      const abortListeners = new Set<unknown>()
      const controller = new AbortController()
      const { addEventListener, removeEventListener } = controller.signal
      controller.signal.addEventListener = ((type: string, listener: EventListenerOrEventListenerObject) => {
        if (type === 'abort') {
          abortAdds++
          abortListeners.add(listener)
        }
        addEventListener.call(controller.signal, type, listener)
      }) as AbortSignal['addEventListener']
      controller.signal.removeEventListener = ((type: string, listener: EventListenerOrEventListenerObject) => {
        if (type === 'abort') abortListeners.delete(listener)
        removeEventListener.call(controller.signal, type, listener)
      }) as AbortSignal['removeEventListener']

      let predicateCalls = 0
      const pending = waitFor(
        trackedSys,
        h,
        (v) => {
          predicateCalls++
          return v.data.count === 1
        },
        {
          timeout: 10,
          clock: {
            after: () => {
              throw new RangeError('the clock refused the delay')
            },
          },
          signal: controller.signal,
        },
      )
      const settled = rejects(pending, RangeError)
      strictEqual(subscribes, 1)
      strictEqual(unsubscribes, 1)
      strictEqual(abortAdds, 1)
      strictEqual(abortListeners.size, 0)
      await settled

      // Neither subsequent state updates nor aborting the controller should invoke leaked listeners.
      const callsBefore = predicateCalls
      sys.send(h, { type: 'INC' })
      controller.abort(new Error('late abort'))
      strictEqual(predicateCalls, callsBefore)
      strictEqual(unsubscribes, 1)
    },
  ],
  [
    'waitFor aborted while its timeout is being set leaves no timer behind',
    async () => {
      const clock = manualClock(0)
      using sys = system({ side: 'window' })
      const h = sys.start('counter', counter)
      const controller = new AbortController()
      const abortingClock = {
        after: (ms: number, fire: () => void) => {
          controller.abort(new Error('aborted while setting the timeout'))
          return clock.after(ms, fire)
        },
      }

      await rejects(
        waitFor(sys, h, () => false, { timeout: 10, clock: abortingClock, signal: controller.signal }),
        /aborted while setting the timeout/,
      )
      strictEqual(clock.pending, 0)
    },
  ],
  [
    'waitFor cleanup is idempotent when clock.after aborts the signal and then throws',
    async () => {
      using sys = system({ side: 'window' })
      const h = sys.start('counter', counter)
      let unsubscribes = 0
      const trackedSys: typeof sys = {
        ...sys,
        subscribe: (listener) => {
          const off = sys.subscribe(listener)
          return () => {
            unsubscribes++
            off()
          }
        },
      }
      const controller = new AbortController()
      const abortAndThrowClock = {
        after: () => {
          controller.abort(new Error('aborted before throw'))
          throw new Error('clock boom')
        },
      }

      await rejects(
        waitFor(trackedSys, h, () => false, { timeout: 10, clock: abortAndThrowClock, signal: controller.signal }),
        /aborted before throw/,
      )
      strictEqual(unsubscribes, 1)
    },
  ],
  [
    'waitFor refuses a timeout that is not a finite non-negative number, the same with either clock',
    async () => {
      using sys = system({ side: 'window' })
      const h = sys.start('counter', counter)
      // Fake timers, so that a timeout taken rather than refused leaves nothing running once the case ends.
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
      try {
        for (const timeout of [Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, Number.NaN, -1]) {
          const clock = manualClock(0)
          for (const options of [{ timeout }, { timeout, clock }]) {
            const outcome = await settledWith(waitFor(sys, h, () => false, options))
            ok(outcome instanceof RangeError, `${String(timeout)}: ${String(outcome)}`)
            ok(/waitFor timeout.*finite.*non-negative/.test(outcome.message))
          }
          strictEqual(clock.pending, 0)
        }
      } finally {
        vi.useRealTimers()
      }
    },
  ],
  [
    'waitFor takes a timeout of 0, which times out once the clock is next advanced',
    async () => {
      using sys = system({ side: 'window' })
      const h = sys.start('counter', counter)
      const clock = manualClock(0)
      const waiting = waitFor(sys, h, () => false, { timeout: 0, clock })
      strictEqual(await settledWith(waiting), 'pending')
      clock.advance(0)
      ok(String(await settledWith(waiting)).includes('timed out after 0ms'))
    },
  ],
  [
    "waitFor's default clock times out when the timeout has elapsed and not before, past setTimeout's limit too",
    async () => {
      using sys = system({ side: 'window' })
      const h = sys.start('counter', counter)
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
      try {
        for (const timeout of [50, 2 ** 31]) {
          const waiting = waitFor(sys, h, () => false, { timeout })
          vi.advanceTimersByTime(timeout - 1)
          strictEqual(await settledWith(waiting), 'pending', `${timeout}`)
          vi.advanceTimersByTime(1)
          ok(String(await settledWith(waiting)).includes(`timed out after ${timeout}ms`), `${timeout}`)
        }
      } finally {
        vi.useRealTimers()
      }
    },
  ],
  [
    "waitFor's default clock leaves no timer running once it settles, in whichever part of a long timeout it is",
    async () => {
      using sys = system({ side: 'window' })
      const h = sys.start('counter', counter)
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
      try {
        for (const [timeout, before] of [
          [50, 0],
          [2 ** 31, 0],
          [2 ** 31, 2 ** 31 - 1],
        ] as const) {
          const target = sys.read(h).data.count + 1
          const waiting = waitFor(sys, h, (value) => value.data.count === target, { timeout })
          vi.advanceTimersByTime(before)
          strictEqual(vi.getTimerCount(), 1, `${timeout} after ${before}`)
          sys.send(h, { type: 'INC' })
          strictEqual(((await waiting) as { data: { count: number } }).data.count, target)
          strictEqual(vi.getTimerCount(), 0, `${timeout} after ${before}`)
        }
      } finally {
        vi.useRealTimers()
      }
    },
  ],
  [
    'defectGuard(inspector) captures live kernel defects via inspector.hooks and fails on dispose',
    () => {
      const faulty = state<{ data: { n: number } }, { type: 'OK' } | { type: 'BOOM' }>()({
        data: { n: 0 },
        on: {
          OK: (_, { data }) => ({ data: { n: data.n + 1 } }),
          BOOM: () => {
            throw new Error('handler exploded')
          },
        },
      })

      // Clean run with step notifications passes without defects.
      const cleanInspector = createInspector()
      {
        using _guard = defectGuard(cleanInspector)
        using sys = system({ side: 'backend', ...cleanInspector.hooks('backend') })
        const h = sys.start('f', faulty)
        sys.send(h, { type: 'OK' })
      }

      // Defect thrown inside a handler is observed through inspector.subscribe and fails dispose with cause.
      const failingInspector = createInspector()
      let captured: Defect[] = []
      throws(
        () => {
          using guard = defectGuard(failingInspector)
          captured = guard.defects as Defect[]
          using sys = system({ side: 'backend', ...failingInspector.hooks('backend') })
          const h = sys.start('f', faulty)
          sys.send(h, { type: 'BOOM' })
        },
        (err: unknown) => {
          ok(err instanceof Error && /handler exploded/.test(err.message))
          strictEqual(err.cause, 'handler exploded')
          return true
        },
      )
      strictEqual(captured.length, 1)
      strictEqual(captured[0]!.ref, 'f')
      strictEqual(captured[0]!.step, 2)
      strictEqual(captured[0]!.error, 'handler exploded')
    },
  ],
  [
    'defectGuard converts synthetic inspector defect updates faithfully and honors allow()',
    () => {
      const insp = fakeInspector()
      const guard = defectGuard(insp)

      // Step notifications are ignored without throwing or recording defects.
      insp.emit({
        kind: 'step',
        step: {
          seq: 1,
          system: 'backend',
          log: { number: 1, status: 'committed', handled: [], changed: {}, sent: [] },
          defects: [],
          causes: [],
        },
      })
      strictEqual(guard.defects.length, 0)

      // Minimal defect omits optional keys rather than attaching undefined properties.
      insp.emit({ kind: 'defect', defect: { seq: 1, system: 'backend', message: 'undeclared move' } })
      deepStrictEqual(guard.defects, [{ message: 'undeclared move' }])
      strictEqual('ref' in guard.defects[0]!, false)
      strictEqual('step' in guard.defects[0]!, false)
      strictEqual('error' in guard.defects[0]!, false)
      throws(
        () => guard.assertNone(),
        (err: unknown) => {
          ok(err instanceof Error && /undeclared move/.test(err.message))
          strictEqual('cause' in err, false)
          return true
        },
      )

      // Full defect preserves ref, step, and error and can be allowed by predicate or pattern.
      insp.emit({
        kind: 'defect',
        defect: { seq: 2, system: 'backend', message: 'bad transition', ref: 'doc', step: 4, error: 'oops' },
      })
      deepStrictEqual(guard.defects[1], { message: 'bad transition', ref: 'doc', step: 4, error: 'oops' })

      guard.allow('undeclared move')
      throws(
        () => guard.assertNone(),
        (err: unknown) => {
          ok(err instanceof Error && /bad transition/.test(err.message))
          strictEqual(err.cause, 'oops')
          return true
        },
      )
      guard.allow((d) => d.ref === 'doc' && d.step === 4 && d.error === 'oops')
      guard[Symbol.dispose]()
      strictEqual(insp.unsubscribeCalls(), 1)
    },
  ],
  [
    'guard.watch attaches inspectors dynamically, forwards defects, supports idempotent unwatch, and unsubscribes even if dispose throws',
    () => {
      const forwarded: Defect[] = []
      const insp1 = fakeInspector()
      const insp2 = fakeInspector()
      const guard = defectGuard((d) => forwarded.push(d))
      const unwatch1 = guard.watch(insp1)
      const unwatch2 = guard.watch(insp2)

      insp1.emit({ kind: 'defect', defect: { seq: 1, system: 'a', message: 'from one' } })
      strictEqual(guard.defects.length, 1)
      strictEqual(forwarded.length, 1)

      // Calling unwatch1 twice unsubscribes once and stops tracking future defects from insp1.
      unwatch1()
      unwatch1()
      strictEqual(insp1.unsubscribeCalls(), 1)
      insp1.emit({ kind: 'defect', defect: { seq: 2, system: 'a', message: 'after unwatch' } })
      strictEqual(guard.defects.length, 1)

      // Disposing throws for the unallowed defect AND still unsubscribes insp2 (without double-unsubscribing insp1).
      throws(() => guard[Symbol.dispose](), /from one/)
      strictEqual(insp1.unsubscribeCalls(), 1)
      strictEqual(insp2.unsubscribeCalls(), 1)

      // Post-dispose unwatch is a no-op and post-dispose inspector events are not recorded.
      unwatch2()
      strictEqual(insp2.unsubscribeCalls(), 1)
      insp2.emit({ kind: 'defect', defect: { seq: 3, system: 'b', message: 'after dispose' } })
      strictEqual(guard.defects.length, 1)
    },
  ],
  [
    'defectGuard deduplicates when combining defectGuard(inspector) with inspector.hooks({ onDefect }) and preserves Error cause',
    () => {
      const boom = new Error('handler exploded')
      const empty = new Error()
      const faulty = state<{ data: { n: number } }, { type: 'BOOM' } | { type: 'EMPTY' } | { type: 'RAW' }>()({
        data: { n: 0 },
        on: {
          BOOM: () => {
            throw boom
          },
          EMPTY: () => {
            throw empty
          },
          RAW: () => {
            throw 42
          },
        },
      })

      const inspector = createInspector()
      let captured: readonly Defect[] = []
      throws(
        () => {
          using guard = defectGuard(inspector)
          captured = guard.defects
          using sys = system({
            side: 'backend',
            ...inspector.hooks('backend', { onDefect: guard.onDefect }),
          })
          const h = sys.start('f', faulty)
          sys.send(h, { type: 'BOOM' })
          sys.send(h, { type: 'EMPTY' })
          sys.send(h, { type: 'RAW' })
        },
        (err: unknown) => {
          ok(err instanceof Error && /handler exploded/.test(err.message))
          strictEqual(err.cause, boom)
          return true
        },
      )
      strictEqual(captured.length, 3)
      strictEqual(captured[0]!.error, boom)
      strictEqual(captured[1]!.error, empty)
      strictEqual(captured[2]!.error, 42)
    },
  ],
  [
    'defectGuard records two defects for two identical throws in one step and forwards once per defect when both wirings are active',
    () => {
      const counter = state<{ data: { n: number } }, { type: 'INC' }>()({
        data: { n: 0 },
        on: { INC: (_, { data }) => ({ data: { n: data.n + 1 } }) },
      })
      const runWithTwoThrows = (
        mode: 'both' | 'watch' | 'onDefect',
      ): { defects: readonly Defect[]; forwarded: Defect[] } => {
        const err1 = new Error('same subscriber boom')
        const err2 = new Error('same subscriber boom')
        const inspector = createInspector()
        const forwarded: Defect[] = []
        const guard = defectGuard((d) => forwarded.push(d))
        if (mode !== 'onDefect') guard.watch(inspector)
        guard.allow('same subscriber boom')
        {
          using sys = system({
            side: 'backend',
            ...(mode === 'onDefect'
              ? { onDefect: guard.onDefect }
              : inspector.hooks('backend', mode === 'both' ? { onDefect: guard.onDefect } : undefined)),
          })
          const h = sys.start('c', counter)
          const off1 = sys.subscribe(() => {
            throw err1
          })
          const off2 = sys.subscribe(() => {
            throw err2
          })
          sys.send(h, { type: 'INC' })
          off1()
          off2()
        }
        guard[Symbol.dispose]()
        if (mode !== 'watch') {
          strictEqual(guard.defects[0]!.error, err1)
          strictEqual(guard.defects[1]!.error, err2)
        }
        return { defects: guard.defects, forwarded }
      }

      const both = runWithTwoThrows('both')
      strictEqual(both.defects.length, 2)
      strictEqual(both.forwarded.length, 2)

      const watchOnly = runWithTwoThrows('watch')
      strictEqual(watchOnly.defects.length, 2)
      strictEqual(watchOnly.forwarded.length, 2)

      const onDefectOnly = runWithTwoThrows('onDefect')
      strictEqual(onDefectOnly.defects.length, 2)
      strictEqual(onDefectOnly.forwarded.length, 2)
    },
  ],
  [
    'defectGuard deduplication checks every defect field, omits absent error key, and clears pending state across microtasks and assertNone',
    async () => {
      const insp = fakeInspector()
      const guard = defectGuard(insp)
      guard.allow(() => true)

      // Matching defect without an error deduplicates without attaching an explicit `error: undefined` property.
      insp.emit({ kind: 'defect', defect: { seq: 1, system: 'b', message: 'no err', ref: 'r', step: 1 } })
      guard.onDefect({ message: 'no err', ref: 'r', step: 1 })
      strictEqual(guard.defects.length, 1)
      strictEqual('error' in guard.defects[0]!, false)

      // Mismatch in any of message, ref, step, or error stringification records both defects.
      const base = { seq: 2, system: 'b', message: 'a', ref: 'x', step: 1, error: 'e1' }
      insp.emit({ kind: 'defect', defect: base })
      guard.onDefect({ message: 'b', ref: 'x', step: 1, error: new Error('e1') })
      strictEqual(guard.defects.length, 3)

      insp.emit({ kind: 'defect', defect: base })
      guard.onDefect({ message: 'a', ref: 'y', step: 1, error: new Error('e1') })
      strictEqual(guard.defects.length, 5)

      insp.emit({ kind: 'defect', defect: base })
      guard.onDefect({ message: 'a', ref: 'x', step: 2, error: new Error('e1') })
      strictEqual(guard.defects.length, 7)

      insp.emit({ kind: 'defect', defect: base })
      guard.onDefect({ message: 'a', ref: 'x', step: 1, error: new Error('e2') })
      strictEqual(guard.defects.length, 9)

      // Pending watch expires after a microtask turn so a later independent onDefect is not swallowed.
      insp.emit({ kind: 'defect', defect: base })
      await Promise.resolve()
      guard.onDefect({ message: 'a', ref: 'x', step: 1, error: new Error('e1') })
      strictEqual(guard.defects.length, 11)

      // assertNone clears pending watch state as well.
      insp.emit({ kind: 'defect', defect: base })
      guard.assertNone()
      guard.onDefect({ message: 'a', ref: 'x', step: 1, error: new Error('e1') })
      strictEqual(guard.defects.length, 13)

      guard[Symbol.dispose]()
    },
  ],
  [
    'defectGuard deduplicates unprintable error values without throwing when combining inspector and onDefect',
    () => {
      const inspector = createInspector()
      const guard = defectGuard(inspector)
      guard.allow(() => true)
      const hooks = inspector.hooks('backend', { onDefect: guard.onDefect })

      const nullProto = Object.create(null) as unknown
      hooks.onDefect({ message: 'null proto', ref: 'r', step: 1, error: nullProto })
      strictEqual(guard.defects.length, 1)
      strictEqual(guard.defects[0]!.error, nullProto)

      const badToString = {
        toString(): string {
          throw new Error('toString failed')
        },
      }
      hooks.onDefect({ message: 'bad toString', ref: 'r', step: 2, error: badToString })
      strictEqual(guard.defects.length, 2)
      strictEqual(guard.defects[1]!.error, badToString)

      const badMessage = new Error('ignored')
      Object.defineProperty(badMessage, 'message', {
        get(): string {
          throw new Error('message getter failed')
        },
      })
      hooks.onDefect({ message: 'bad message', ref: 'r', step: 3, error: badMessage })
      strictEqual(guard.defects.length, 3)
      strictEqual(guard.defects[2]!.error, badMessage)

      guard[Symbol.dispose]()
    },
  ],
  [
    'defectGuard microtask expiry only clears its own pending watch entry',
    async () => {
      const insp = fakeInspector()
      const guard = defectGuard(insp)
      guard.allow(() => true)

      const d1 = { seq: 1, system: 'b', message: 'first', ref: 'x', step: 1, error: 'e1' }
      const d2 = { seq: 2, system: 'b', message: 'second', ref: 'x', step: 2, error: 'e2' }
      insp.emit({ kind: 'defect', defect: d1 })
      const betweenMicrotasks = new Promise<void>((resolve) => {
        queueMicrotask(() => {
          guard.onDefect({ message: 'second', ref: 'x', step: 2, error: new Error('e2') })
          resolve()
        })
      })
      insp.emit({ kind: 'defect', defect: d2 })
      await betweenMicrotasks
      strictEqual(guard.defects.length, 2)
      ok(guard.defects[1]!.error instanceof Error)

      guard[Symbol.dispose]()
    },
  ],
  [
    'defectGuard clears pending watch on step updates so identical synchronous defects across two systems both record',
    () => {
      const bad = state<{ data: { n: number } }, never>()({
        data: { n: 0 },
        run: () => {
          throw new Error('startup boom')
        },
      })
      const inspector = createInspector()
      const guard = defectGuard(inspector)
      guard.allow('nowhere to go when its work fails')
      {
        using sysA = system({ side: 'backend', ...inspector.hooks('a') })
        using sysB = system({ side: 'backend', onDefect: guard.onDefect })
        sysA.start('counter', bad)
        sysB.start('counter', bad)
      }
      strictEqual(guard.defects.length, 2)
      guard[Symbol.dispose]()
    },
  ],
  [
    'guard.watch of an inspector already watched records each defect once, with its original error',
    () => {
      const inspector = createInspector()
      const guard = defectGuard(inspector)
      guard.watch(inspector)
      guard.allow(() => true)
      {
        using sys = system({ side: 'backend', ...inspector.hooks('a', { onDefect: guard.onDefect }) })
        sys.send(sys.start('x', throwing), { type: 'BOOM' })
      }
      strictEqual(guard.defects.length, 1)
      strictEqual(guard.defects[0]!.error, boom)
      guard[Symbol.dispose]()
    },
  ],
  [
    'the unwatch a repeated guard.watch returns stops the watch',
    () => {
      const insp = fakeInspector()
      const guard = defectGuard(insp)
      guard.allow(() => true)
      guard.watch(insp)()
      insp.emit({ kind: 'defect', defect: { seq: 1, system: 'a', message: 'after unwatch' } })
      strictEqual(guard.defects.length, 0)

      guard.watch(insp)
      insp.emit({ kind: 'defect', defect: { seq: 2, system: 'a', message: 'watched again' } })
      strictEqual(guard.defects.length, 1)
      guard[Symbol.dispose]()
    },
  ],
  [
    'defectGuard records a defect reported directly after one it matched to the inspector in the same tick',
    () => {
      const inspector = createInspector()
      const guard = defectGuard(inspector)
      guard.allow(() => true)
      const hooks = inspector.hooks('a', { onDefect: guard.onDefect })

      hooks.onDefect(boomDefect(new Error('boom')))
      guard.onDefect(boomDefect(new Error('boom')))
      strictEqual(guard.defects.length, 2)
      guard[Symbol.dispose]()
    },
  ],
  [
    'defectGuard keeps both a defect reported directly and an identical one the inspector hears after it',
    () => {
      const inspector = createInspector()
      const guard = defectGuard(inspector)
      guard.allow(() => true)
      {
        using direct = system({ side: 'backend', onDefect: guard.onDefect })
        using inspected = system({ side: 'backend', ...inspector.hooks('a') })
        direct.send(direct.start('x', throwing), { type: 'BOOM' })
        inspected.send(inspected.start('x', throwing), { type: 'BOOM' })
      }
      strictEqual(guard.defects.length, 2)
      guard[Symbol.dispose]()
    },
  ],
  [
    'defectGuard requireGraphsUsed enforces assertGraphsUsed on assertNone and dispose without breaking minimal stubs or default behavior',
    () => {
      const g: StateGraph = {
        title: 'Simple',
        states: ['a'],
        initials: { '': ['a'] },
        moves: [],
        stays: [],
        unknown: [],
        answers: [],
        starts: [],
        follows: [],
        loads: [],
        calls: [],
        arms: [],
        unreadArms: [],
        reaches: [],
        findings: [],
        complete: true,
        text: 'Simple',
      }
      const simple = state<{ states: { a: {} } }, never>()({ initial: 'a', states: { a: {} } })

      // Default (omitted / false) does not call assertGraphsUsed even when a graph key goes unused.
      const unusedDefault = createInspector({ graphs: { typo: g } })
      {
        using _guard = defectGuard(unusedDefault)
        using _guardFalse = defectGuard(unusedDefault, { requireGraphsUsed: false })
        using sys = system({ side: 'backend', ...unusedDefault.hooks('b') })
        sys.start('actual', simple)
      }

      // requireGraphsUsed: true throws on assertNone() and [Symbol.dispose]() when a key is unused,
      // and still unsubscribes on dispose.
      const unusedStrict = createInspector({ graphs: { typo: g } })
      const strictGuard = defectGuard(unusedStrict, { requireGraphsUsed: true })
      {
        using sys = system({ side: 'backend', ...unusedStrict.hooks('b') })
        sys.start('actual', simple)
      }
      throws(
        () => strictGuard.assertNone(),
        (err: unknown) =>
          err instanceof Error && err.message === 'Unused graph key in inspector graphs: typo (observed refs: actual)',
      )
      throws(
        () => strictGuard[Symbol.dispose](),
        (err: unknown) =>
          err instanceof Error && err.message === 'Unused graph key in inspector graphs: typo (observed refs: actual)',
      )
      // Disposed guard is no longer subscribed.
      unusedStrict.hooks('b').onDefect({ message: 'after dispose' })
      strictEqual(strictGuard.defects.length, 0)

      // Passes when every graph key was used (including via guard.watch).
      const matched = createInspector({ graphs: { okRef: g } })
      {
        using guard = defectGuard(undefined, { requireGraphsUsed: true })
        guard.watch(matched)
        using sys = system({ side: 'backend', ...matched.hooks('b') })
        sys.start('okRef', simple)
      }

      // Minimal stub without assertGraphsUsed still works cleanly under requireGraphsUsed: true.
      const minimal = fakeInspector()
      {
        using _guard = defectGuard(minimal, { requireGraphsUsed: true })
      }

      // Unexpected kernel defects take precedence over unused graph keys.
      const bothFail = createInspector({ graphs: { typo: g } })
      const precedenceGuard = defectGuard(bothFail, { requireGraphsUsed: true })
      bothFail.hooks('b').onDefect({ message: 'boom defect' })
      throws(
        () => precedenceGuard.assertNone(),
        (err: unknown) =>
          err instanceof Error && err.message.includes('Unexpected kernel defect(s):\nDEFECT: boom defect'),
      )
      precedenceGuard.allow('boom defect')
      throws(
        () => precedenceGuard.assertNone(),
        (err: unknown) => err instanceof Error && err.message === 'Unused graph key in inspector graphs: typo',
      )

      // Unwatching an inspector skips its assertGraphsUsed() check on assertNone() and dispose.
      const unwatched = createInspector({ graphs: { typo: g } })
      {
        using guard = defectGuard(undefined, { requireGraphsUsed: true })
        const stopWatching = guard.watch(unwatched)
        stopWatching()
        guard.assertNone()
      }

      // requireGraphsUsed also catches forgotten hooks on a watched GraphJson inspector (including as 2nd watched inspector).
      const usedFirst = createInspector({ graphs: { okRef: g } })
      const forgottenJson = createInspector({ graphs: { version: 1, files: [{ file: 's.ts', graphs: [g] }] } })
      const multiGuard = defectGuard(usedFirst, { requireGraphsUsed: true })
      multiGuard.watch(forgottenJson)
      {
        using sys = system({ side: 'backend', ...usedFirst.hooks('b') })
        sys.start('okRef', simple)
      }
      throws(
        () => multiGuard[Symbol.dispose](),
        (err: unknown) =>
          err instanceof Error &&
          err.message ===
            'No running ref matched any graph in inspector graphs (no refs observed; available graph titles: Simple)',
      )
    },
  ],
  [
    'exploreState runs deterministic seeded sequences, checks invariants, and supports given, setup, and window side',
    async () => {
      const peer = state<{ data: { n: number } }, { type: 'PING' }>()({
        data: { n: 0 },
        on: { PING: (_, { data }) => ({ data: { n: data.n + 1 } }) },
      })
      const gated = state<
        { data: { base: number; count: number }; states: { low: {}; high: {} } },
        { type: 'ADD'; by: number } | { type: 'RESET' }
      >()({
        data: { base: given, count: 0 },
        initial: 'low',
        on: {
          ADD: ({ by }, { data }) => {
            const count = data.count + by
            return { at: count >= data.base ? 'high' : 'low', data: { count } }
          },
          RESET: () => ({ at: 'low', data: { count: 0 } }),
        },
        states: { low: {}, high: {} },
      })
      const seenA: string[] = []
      const seenB: string[] = []
      let peerStarts = 0
      const runWith = (log: string[], reverseKeys: boolean) =>
        exploreState({
          state: gated,
          ref: 'gated',
          side: 'window',
          given: { base: 3 },
          setup: (sys) => {
            peerStarts++
            sys.start('peer', peer)
          },
          events: reverseKeys
            ? {
                RESET: () => ({ type: 'RESET' }),
                ADD: (random, value) => ({ type: 'ADD', by: random.int(3) + (value.at === 'high' ? 0 : 1) }),
              }
            : {
                ADD: (random, value) => ({ type: 'ADD', by: random.int(3) + (value.at === 'high' ? 0 : 1) }),
                RESET: () => ({ type: 'RESET' }),
              },
          invariant: (value, trace) => {
            ok(value.data.count >= 0)
            log.push(`${trace.at(-1) ?? 'start'}:${value.at}:${value.data.count}`)
          },
          steps: 10,
          runs: 3,
          seed: 7,
        })
      const resA = await runWith(seenA, false)
      const resB = await runWith(seenB, true)
      deepStrictEqual(resA, resB)
      strictEqual(resA.runs, 3)
      strictEqual(resA.steps, 30)
      strictEqual(resA.seed, 7)
      deepStrictEqual(resA.coverage, [])
      deepStrictEqual(seenA, seenB)
      strictEqual(peerStarts, 6)
    },
  ],
  [
    'exploreState drives manualClock ticks for timers and timer-only states, and supports steps: 0',
    async () => {
      const timed = state<
        { data: { fired: number; pings: number }; arms: { t: 'single' }; states: { idle: {}; armed: {} } },
        { type: 'ARM' } | { type: 'PING' }
      >()({
        data: { fired: 0, pings: 0 },
        initial: 'idle',
        arms: ({ single }) => ({
          t: single({
            after: 10,
            expired: ({ data }) => ({ at: 'idle', data: { fired: data.fired + 1 } }),
          }),
        }),
        on: {
          ARM: (_, { arm }) => {
            arm('t')
            return { at: 'armed' }
          },
          PING: (_, { data }) => ({ data: { pings: data.pings + 1 } }),
        },
        states: { idle: {}, armed: {} },
      })
      let maxFired = 0
      let eventsWhileArmed = 0
      let ticksSeen = 0
      const res = await exploreState({
        state: timed,
        events: { ARM: () => ({ type: 'ARM' }), PING: () => ({ type: 'PING' }) },
        tickMs: [5, 10],
        invariant: (value, trace) => {
          maxFired = Math.max(maxFired, value.data.fired)
          const last = trace.at(-1)
          if (last?.startsWith('tick ')) ticksSeen++
          else if (value.at === 'armed' && last) eventsWhileArmed++
        },
        steps: 25,
        runs: 4,
        seed: 3,
      })
      ok(maxFired > 0, `expected timers to fire, got ${maxFired}`)
      ok(eventsWhileArmed > ticksSeen, `expected events (${eventsWhileArmed}) > ticks (${ticksSeen})`)
      strictEqual(res.steps, 100)

      // Never ticks when clock.pending === 0 (state with no timers), and timed state without tickMs never calls clock.
      await exploreState({
        state: counter,
        events: { INC: () => ({ type: 'INC' }) },
        tickMs: 10,
        invariant: (_, trace) => {
          ok(!trace.some((step) => step.startsWith('tick ')), `unexpected tick with no pending timers: ${trace.join()}`)
        },
        steps: 10,
        runs: 2,
        seed: 1,
      })
      await exploreState({
        state: timed,
        events: { ARM: () => ({ type: 'ARM' }) },
        steps: 3,
        runs: 1,
        seed: 1,
      })

      // Timer-only state (no events, single tickMs number).
      const autoTimer = state<{ data: { done: boolean }; arms: { t: 'single' }; states: { a: {}; b: {} } }>()({
        data: { done: false },
        initial: 'a',
        arms: ({ single }) => ({ t: single({ after: 5, expired: () => ({ at: 'b', data: { done: true } }) }) }),
        states: {
          a: {
            setup: ({ arm }) => {
              arm('t')
            },
          },
          b: {},
        },
      })
      let reachedB = false
      await exploreState({
        state: autoTimer,
        tickMs: 5,
        invariant: (value) => {
          if (value.at === 'b') reachedB = true
        },
        steps: 2,
        runs: 1,
      })
      strictEqual(reachedB, true)

      // steps: 0 runs startup invariant without needing events or tickMs.
      let startupChecked = 0
      const zero = await exploreState({
        state: autoTimer,
        steps: 0,
        runs: 2,
        invariant: (value, trace) => {
          strictEqual(value.at, 'a')
          deepStrictEqual(trace, [])
          startupChecked++
        },
      })
      strictEqual(startupChecked, 2)
      strictEqual(zero.steps, 0)
    },
  ],
  [
    'exploreState enforces single StateGraph, GraphJson envelopes, and aggregates coverage across runs',
    async () => {
      const twoPath = state<
        { states: { a: {}; b: {}; c: {} } },
        { type: 'TO_B' } | { type: 'TO_C' } | { type: 'BACK' }
      >()({
        initial: 'a',
        on: {
          TO_B: () => ({ at: 'b' }),
          TO_C: () => ({ at: 'c' }),
          BACK: () => ({ at: 'a' }),
        },
        states: { a: {}, b: {}, c: {} },
      })
      const fullGraph: StateGraph = {
        title: 'TwoPath',
        states: ['a', 'b', 'c'],
        initials: { '': ['a'] },
        moves: [
          { from: 'anywhere', on: 'TO_B', to: ['b'] },
          { from: 'anywhere', on: 'TO_C', to: ['c'] },
          { from: 'anywhere', on: 'BACK', to: ['a'] },
        ],
        stays: [],
        unknown: [],
        answers: [],
        starts: [],
        follows: [],
        loads: [],
        calls: [],
        arms: [],
        unreadArms: [],
        reaches: [],
        findings: [],
        complete: true,
        text: 'TwoPath',
      }
      // Single StateGraph bound automatically to ref; 1 step per run across multiple runs aggregates both b and c.
      const singleRes = await exploreState({
        state: twoPath,
        events: {
          TO_B: () => ({ type: 'TO_B' }),
          TO_C: () => ({ type: 'TO_C' }),
          BACK: () => ({ type: 'BACK' }),
        },
        graphs: fullGraph,
        steps: 1,
        runs: 12,
        seed: 1,
      })
      strictEqual(singleRes.coverage.length, 1)
      const cov = singleRes.coverage[0]!
      strictEqual(cov.ref, 'under test')
      strictEqual(cov.system, 'backend')
      deepStrictEqual(cov.visitedStates, ['a', 'b', 'c'])
      deepStrictEqual(cov.unvisitedStates, [])
      strictEqual(cov.declaredMoves.filter((m) => m.hit).length >= 2, true)
      ok(cov.observedMoves.length >= 2)
      strictEqual(cov.currentAt, undefined)

      // GraphJson (--json envelope) matches ref 'twopath' case-insensitively to title 'TwoPath', deduplicates observedMoves,
      // and tracks unvisitedStates + unhit declaredMoves accurately across runs.
      const json: GraphJson = { version: 1, files: [{ file: '/two.ts', graphs: [fullGraph] }] }
      const jsonRes = await exploreState({
        state: twoPath,
        ref: 'twopath',
        events: { TO_B: () => ({ type: 'TO_B' }) },
        graphs: json,
        steps: 2,
        runs: 3,
        seed: 1,
      })
      strictEqual(jsonRes.coverage.length, 1)
      const jsonCov = jsonRes.coverage[0]!
      strictEqual(jsonCov.title, 'TwoPath')
      deepStrictEqual(jsonCov.visitedStates, ['a', 'b'])
      deepStrictEqual(jsonCov.unvisitedStates, ['c'])
      deepStrictEqual(jsonCov.observedMoves, [
        { from: 'a', on: 'TO_B', to: 'b' },
        { from: 'b', on: 'TO_B', to: 'b' },
      ])
      deepStrictEqual(
        jsonCov.declaredMoves.map((m) => [m.on, m.hit]),
        [
          ['TO_B', true],
          ['TO_C', false],
          ['BACK', false],
        ],
      )

      // GraphJson with a single graph auto-binds ref to the graph's title when ref is omitted.
      const autoJsonRes = await exploreState({
        state: twoPath,
        events: { TO_B: () => ({ type: 'TO_B' }) },
        graphs: json,
        steps: 1,
        runs: 1,
        seed: 1,
      })
      strictEqual(autoJsonRes.coverage.length, 1)
      strictEqual(autoJsonRes.coverage[0]!.ref, 'TwoPath')
      deepStrictEqual(autoJsonRes.coverage[0]!.visitedStates, ['a', 'b'])

      // Root-only state (states: []) with single-graph GraphJson auto-matches and reports coverage cleanly.
      const counterGraph: StateGraph = {
        ...fullGraph,
        title: 'Counter',
        states: [],
        initials: {},
        moves: [],
      }
      const counterRes = await exploreState({
        state: counter,
        events: { INC: () => ({ type: 'INC' }) },
        graphs: { version: 1, files: [{ file: '/counter.ts', graphs: [counterGraph] }] },
        steps: 3,
        runs: 2,
        seed: 1,
      })
      strictEqual(counterRes.coverage.length, 1)
      strictEqual(counterRes.coverage[0]!.ref, 'Counter')
      strictEqual(counterRes.coverage[0]!.system, 'backend')

      // Inherited `files` on prototype of a graphs Record is ignored by soleGraphTitle, and empty title falls back to 'under test'.
      const inheritedGraphs = Object.assign(Object.create({ files: [null] }), { 'under test': fullGraph })
      const inheritedRes = await exploreState({
        state: twoPath,
        events: { TO_B: () => ({ type: 'TO_B' }) },
        graphs: inheritedGraphs,
        steps: 1,
        runs: 1,
      })
      strictEqual(inheritedRes.coverage[0]!.ref, 'under test')
      await rejects(
        exploreState({
          state: twoPath,
          events: { TO_B: () => ({ type: 'TO_B' }) },
          graphs: { version: 1, files: [{ file: '/empty.ts', graphs: [{ ...fullGraph, title: '' }] }] },
          steps: 1,
          runs: 1,
        }),
        /exploreState graphs matched no graph for ref 'under test'/,
      )

      // Multi-graph GraphJson or Record without a matching ref throws before run 1 (setup never runs).
      let unmatchedSetupCalls = 0
      const twoGraphsJson: GraphJson = {
        version: 1,
        files: [{ file: '/two.ts', graphs: [fullGraph, { ...fullGraph, title: 'Other' }] }],
      }
      await rejects(
        exploreState({
          state: twoPath,
          setup: () => {
            unmatchedSetupCalls++
          },
          events: { TO_B: () => ({ type: 'TO_B' }) },
          graphs: twoGraphsJson,
          steps: 1,
          runs: 1,
        }),
        /exploreState graphs matched no graph for ref 'under test'/,
      )
      strictEqual(unmatchedSetupCalls, 0)
      await rejects(
        exploreState({
          state: twoPath,
          setup: (sys) => {
            sys.start('other', twoPath)
          },
          events: { TO_B: () => ({ type: 'TO_B' }) },
          graphs: { other: fullGraph },
          steps: 1,
          runs: 1,
        }),
        /exploreState graphs matched no graph for ref 'under test'/,
      )
      await rejects(
        exploreState({
          state: twoPath,
          events: { TO_B: () => ({ type: 'TO_B' }) },
          graphs: { version: 1, files: [] },
          steps: 1,
          runs: 1,
        }),
        /exploreState graphs matched no graph for ref 'under test'/,
      )

      // Resolver returning graphs with differing declaredMoves lengths across runs merges cleanly by exact (from, on, to).
      const richGraph: StateGraph = {
        ...fullGraph,
        moves: [
          { from: 'anywhere', on: 'TO_B', to: ['b', 'c'] },
          { from: 'b', on: 'TO_B', to: ['b'] },
          { from: 'anywhere', on: 'TO_C', to: ['b', 'c'] },
        ],
      }
      const altGraph: StateGraph = {
        ...fullGraph,
        moves: [{ from: 'anywhere', on: 'TO_B', to: ['b'] }],
      }
      let runIdx = 0
      let varySend = 0
      const varyRes = await exploreState({
        state: twoPath,
        ref: 'vary',
        setup: () => {
          runIdx++
        },
        events: {
          TO_B: () => ({ type: ++varySend === 1 ? 'TO_C' : 'TO_B' }) as { type: 'TO_B' },
        },
        graphs: (r) => (r === 'vary' ? (runIdx <= 1 ? richGraph : altGraph) : undefined),
        steps: 1,
        runs: 2,
      })
      deepStrictEqual(varyRes.coverage[0]!.declaredMoves, [
        { from: 'anywhere', on: 'TO_B', to: 'b', hit: true },
        { from: 'anywhere', on: 'TO_B', to: 'c', hit: false },
        { from: 'b', on: 'TO_B', to: 'b', hit: false },
        { from: 'anywhere', on: 'TO_C', to: 'b', hit: false },
        { from: 'anywhere', on: 'TO_C', to: 'c', hit: true },
      ])

      // Resolver function and Record with 'title'/'states' keys are accepted without being mistaken for a single StateGraph.
      const fnRes = await exploreState({
        state: twoPath,
        ref: 'custom',
        events: { TO_B: () => ({ type: 'TO_B' }) },
        graphs: (r) => (r === 'custom' ? fullGraph : undefined),
        steps: 1,
        runs: 1,
      })
      strictEqual(fnRes.coverage[0]!.ref, 'custom')
      const keyRes = await exploreState({
        state: twoPath,
        ref: 'title',
        events: { TO_B: () => ({ type: 'TO_B' }) },
        graphs: { title: fullGraph, states: fullGraph },
        steps: 1,
        runs: 1,
      })
      strictEqual(keyRes.coverage.length, 2)

      // Record<string, StateGraph> merges system upgrades (unran on run 1, started in setup on run 2) and defect sums.
      const defective = state<{ states: { a: {} } }, { type: 'BOOM' }>()({
        initial: 'a',
        on: {
          BOOM: () => {
            throw new Error('allowed boom')
          },
        },
        states: { a: {} },
      })
      const defGraph: StateGraph = {
        ...fullGraph,
        title: 'Def',
        states: ['a'],
        initials: { '': ['a'] },
        moves: [],
      }
      let setupRun = 0
      const allowedRes = await exploreState({
        state: defective,
        ref: 'def',
        setup: (sys) => {
          setupRun++
          if (setupRun === 2) sys.start('sometimes', defective)
        },
        events: { BOOM: () => ({ type: 'BOOM' }) },
        graphs: { def: defGraph, sometimes: defGraph, idleRef: defGraph },
        allowDefects: ['allowed boom'],
        steps: 2,
        runs: 2,
        seed: 1,
      })
      const defCov = allowedRes.coverage.find((c) => c.ref === 'def')!
      const sometimesCov = allowedRes.coverage.find((c) => c.ref === 'sometimes')!
      const idleCov = allowedRes.coverage.find((c) => c.ref === 'idleRef')!
      strictEqual(defCov.defects, 4)
      strictEqual(sometimesCov.system, 'backend')
      strictEqual(Object.hasOwn(idleCov, 'system'), false)
      strictEqual(idleCov.currentAt, undefined)
    },
  ],
  [
    'exploreState fails immediately on undeclared moves, kernel defects, startup/teardown errors, and shrinks to a 1-minimal trace',
    async () => {
      let exits = 0
      const buggy = state<
        { data: { armed: boolean }; states: { a: {}; b: {}; c: {} } },
        { type: 'NOOP' } | { type: 'PRIME' } | { type: 'TRIGGER' }
      >()({
        data: { armed: false },
        initial: 'a',
        setup: ({ onExit }) => {
          onExit(() => {
            exits++
          })
        },
        on: {
          NOOP: () => {},
          PRIME: () => ({ at: 'b', data: { armed: true } }),
          TRIGGER: (_, { data }) => (data.armed ? { at: 'c' } : undefined),
        },
        states: { a: {}, b: {}, c: {} },
      })
      const missingCGraph: StateGraph = {
        title: 'Buggy',
        states: ['a', 'b', 'c'],
        initials: { '': ['a'] },
        moves: [{ from: 'anywhere', on: 'PRIME', to: ['b'] }],
        stays: [],
        unknown: [],
        answers: [],
        starts: [],
        follows: [],
        loads: [],
        calls: [],
        arms: [],
        unreadArms: [],
        reaches: [],
        findings: [],
        complete: true,
        text: 'Buggy',
      }
      // Fails on undeclared move b -> c and shrinks noisy NOOPs down to exact 2-step trace PRIME -> TRIGGER.
      let caught: Error | undefined
      try {
        await exploreState({
          state: buggy,
          events: {
            NOOP: () => ({ type: 'NOOP' }),
            PRIME: () => ({ type: 'PRIME' }),
            TRIGGER: () => ({ type: 'TRIGGER' }),
          },
          graphs: missingCGraph,
          steps: 30,
          runs: 10,
          seed: 1,
        })
      } catch (error) {
        caught = error as Error
      }
      ok(caught instanceof Error)
      ok(caught.message.includes('Undeclared move'), caught.message)
      ok(caught.message.includes('Trace: PRIME -> TRIGGER'), caught.message)
      ok(caught.message.includes('after 2 step(s) (shrunk from '), caught.message)
      ok(caught.message.includes('Causal trace:'), caught.message)
      // Causal trace is captured before sys.stop(), so it ends at the failing step rather than a teardown step.
      ok(caught.message.includes('backend#3 [committed'), caught.message)
      ok(!caught.message.includes('backend#4 ['), caught.message)
      ok(caught.cause instanceof Error)
      ok(exits > 0, 'failing run must stop system and run onExit')

      // Fixpoint 1-minimal shrinking: dropping a later step unlocks removing an earlier step ([A, B, D] -> [D]).
      const unlock = state<{ data: { s: number; failed: boolean } }, { type: 'A' } | { type: 'B' } | { type: 'D' }>()({
        data: { s: 0, failed: false },
        on: {
          A: () => ({ data: { s: 1 } }),
          B: (_, { data }) => ({ data: { s: data.s === 0 ? 99 : 0 } }),
          D: (_, { data }) => ({ data: { failed: data.s === 0 || data.s === 1 } }),
        },
      })
      let stepIdx = 0
      const scripted = ['A', 'B', 'D'] as const
      await rejects(
        exploreState({
          state: unlock,
          events: {
            A: () => ({ type: scripted[stepIdx++] as 'A' }),
          },
          invariant: (value) => {
            if (value.data.failed) throw new Error('unlocked fail')
          },
          steps: 3,
          runs: 1,
          seed: 1,
        }),
        (err: unknown) =>
          err instanceof Error &&
          err.message.includes('after 1 step(s) (shrunk from 3)') &&
          err.message.includes('Trace: D\n'),
      )

      // Timer-triggered failure shrinks with clock tick actions replayed and formatted as `tick <ms>ms`.
      const badTimer = state<
        { arms: { boom: 'single' }; states: { idle: {}; armed: {}; bad: {} } },
        { type: 'NOOP' } | { type: 'ARM' }
      >()({
        initial: 'idle',
        arms: ({ single }) => ({ boom: single({ after: 10, expired: () => ({ at: 'bad' }) }) }),
        on: {
          NOOP: () => {},
          ARM: (_, { arm }) => {
            arm('boom')
            return { at: 'armed' }
          },
        },
        states: { idle: {}, armed: {}, bad: {} },
      })
      await rejects(
        exploreState({
          state: badTimer,
          events: { NOOP: () => ({ type: 'NOOP' }), ARM: () => ({ type: 'ARM' }) },
          tickMs: 10,
          invariant: (value, trace) => {
            if (value.at === 'bad') {
              strictEqual(trace.at(-1), 'tick 10ms')
              throw new Error('timer reached bad')
            }
          },
          steps: 30,
          runs: 5,
          seed: 2,
        }),
        (err: unknown) =>
          err instanceof Error &&
          err.message.includes('timer reached bad') &&
          err.message.includes('Trace: ARM -> tick 10ms'),
      )

      // Run 2 reports run 2 with seed baseSeed + 1, and 1-step failure captures causal trace before teardown.
      await rejects(
        exploreState({
          state: buggy,
          events: { NOOP: () => ({ type: 'NOOP' }) },
          invariant: (_, trace) => {
            if (trace.length === 1) throw new Error('one-step fail')
          },
          steps: 3,
          runs: 1,
          seed: 10,
        }),
        (err: unknown) =>
          err instanceof Error &&
          err.message.startsWith('exploreState failed on run 1 (seed 10) after 1 step(s):\none-step fail\n') &&
          err.message.includes('backend#2 [committed') &&
          !err.message.includes('backend#3 ['),
      )

      // Long trace (100 NOOPs + 1 fail) shrinks fast via ddmin chunk halving (far fewer than 100 replays).
      let ddminSetups = 0
      let ddminStep = 0
      await rejects(
        exploreState({
          state: counter,
          setup: () => {
            ddminSetups++
          },
          events: {
            INC: () => ({ type: 'INC' }),
          },
          invariant: (value) => {
            if (ddminStep === 0 && value.data.count === 60) {
              ddminStep = 1
              throw new Error('fail-at-60')
            }
            if (ddminStep > 0 && value.data.count === 1) throw new Error('fail-at-1')
          },
          steps: 60,
          runs: 1,
          seed: 1,
        }),
        (err: unknown) =>
          err instanceof Error &&
          err.message.includes('after 1 step(s) (shrunk from 60)') &&
          err.message.includes('Trace: INC\n'),
      )
      ok(ddminSetups < 20, `expected ddmin chunk halving (<20 setups), got ${ddminSetups}`)

      let runTwoSeen = 0
      await rejects(
        exploreState({
          state: buggy,
          setup: () => {
            runTwoSeen++
          },
          events: { NOOP: () => ({ type: 'NOOP' }) },
          invariant: (_, trace) => {
            if (runTwoSeen === 2 && trace.length === 1) throw new Error('run-two fail')
          },
          steps: 1,
          runs: 2,
          seed: 10,
        }),
        (err: unknown) =>
          err instanceof Error && err.message.startsWith('exploreState failed on run 2 (seed 11) after 1 step(s):\n'),
      )

      // Deep failure >20 steps bounds Causal trace to last 20 steps (omitting backend#1).
      await rejects(
        exploreState({
          state: counter,
          events: { INC: () => ({ type: 'INC' }) },
          invariant: (value, trace) => {
            if (value.data.count === 25) {
              strictEqual(trace.length, 25)
              throw new Error('hit 25')
            }
          },
          steps: 30,
          runs: 1,
          seed: 1,
        }),
        (err: unknown) =>
          err instanceof Error &&
          err.message.includes('hit 25') &&
          err.message.includes('backend#25 [') &&
          !err.message.includes('backend#1 ['),
      )

      // Startup invariant failure reports (startup) trace, handles non-Error throws, and does not replay an empty trace.
      let startupSetups = 0
      await rejects(
        exploreState({
          state: buggy,
          setup: () => {
            startupSetups++
          },
          events: { NOOP: () => ({ type: 'NOOP' }) },
          invariant: () => {
            throw 'bad-start'
          },
          steps: 5,
          runs: 1,
        }),
        (err: unknown) =>
          err instanceof Error &&
          err.message.startsWith(
            'exploreState failed on run 1 (seed 1) after 0 step(s):\nbad-start\nTrace: (startup)',
          ) &&
          err.cause === 'bad-start',
      )
      strictEqual(startupSetups, 1)

      // Teardown defect (throwing in onExit) is caught at sys.stop() and shrinks a 1-step run to 0 steps ((startup)).
      const badExit = state<{ states: { a: {} } }, { type: 'NOOP' }>()({
        initial: 'a',
        setup: ({ onExit }) => {
          onExit(() => {
            throw new Error('exit boom')
          })
        },
        on: { NOOP: () => {} },
        states: { a: {} },
      })
      await rejects(
        exploreState({
          state: badExit,
          events: { NOOP: () => ({ type: 'NOOP' }) },
          steps: 1,
          runs: 1,
        }),
        (err: unknown) =>
          err instanceof Error &&
          err.message.includes('exit boom') &&
          err.message.includes('after 0 step(s) (shrunk from 1)') &&
          err.message.includes('Trace: (startup)'),
      )

      // Non-reproducible failure (external state flips once) keeps the original failing trace bounded to last 20 steps.
      let once = true
      await rejects(
        exploreState({
          state: counter,
          events: { INC: () => ({ type: 'INC' }) },
          invariant: (_, trace) => {
            if (trace.length === 25 && once) {
              once = false
              throw new Error('transient')
            }
          },
          steps: 25,
          runs: 1,
        }),
        (err: unknown) =>
          err instanceof Error &&
          err.message.includes('transient') &&
          err.message.includes('after 25 step(s):\n') &&
          err.message.includes('backend#25 [') &&
          !err.message.includes('backend#1 [') &&
          !err.message.includes('shrunk'),
      )
    },
  ],
  [
    'exploreState validates runs, steps, tickMs, missing actions, and invalid graphs up front',
    async () => {
      const base = { state: counter, events: { INC: () => ({ type: 'INC' as const }) } }
      for (const bad of [0, -1, 1.5, Number.NaN]) {
        await rejects(exploreState({ ...base, runs: bad }), { name: 'RangeError', message: /exploreState runs/ })
      }
      for (const bad of [-1, 1.5, Number.NaN]) {
        await rejects(exploreState({ ...base, steps: bad }), { name: 'RangeError', message: /exploreState steps/ })
      }
      for (const bad of [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY]) {
        await rejects(exploreState({ ...base, seed: bad }), { name: 'RangeError', message: /exploreState seed/ })
      }
      // eslint-disable-next-line no-sparse-arrays
      const sparseTicks = [10, , 20] as unknown as readonly number[]
      for (const bad of [0, -5, Number.POSITIVE_INFINITY, [], [10, 0], sparseTicks] as const) {
        await rejects(exploreState({ ...base, tickMs: bad }), { name: 'RangeError', message: /exploreState tickMs/ })
      }
      await rejects(exploreState({ state: counter, steps: 1 }), /at least one event maker/)
      await rejects(exploreState({ state: counter, events: { INC: undefined }, steps: 1 }), /at least one event maker/)
      for (const badGraph of [null, 42, []] as const) {
        await rejects(exploreState({ ...base, graphs: badGraph as never }), {
          name: 'TypeError',
          message: /graphs must be/,
        })
      }
      await rejects(exploreState({ ...base, graphs: { version: 99, files: [] } as never }), {
        name: 'TypeError',
        message: /unsupported --json version 99/,
      })
      await rejects(exploreState({ ...base, graphs: { version: 1, files: [null] } as never }), {
        name: 'TypeError',
        message: /graphs\.files\[0\] is not an object/,
      })
      await rejects(exploreState({ ...base, graphs: { title: 'Half', states: [] } as never }), {
        name: 'TypeError',
        message: /graphs\.under test is not a StateGraph/,
      })
      await rejects(exploreState({ ...base, graphs: { states: [] } as never }), {
        name: 'TypeError',
        message: /graphs\.states is not a StateGraph/,
      })

      // Graph-resolution TypeErrors raised during post-run coverage() propagate directly rather than shrinking as a state failure.
      const flatPeer = state<{ data: { n: number } }>()({ data: { n: 0 } })
      const emptyGraph = (title: string): StateGraph => ({
        title,
        states: [],
        initials: {},
        moves: [],
        stays: [],
        unknown: [],
        answers: [],
        starts: [],
        follows: [],
        loads: [],
        calls: [],
        arms: [],
        unreadArms: [],
        reaches: [],
        findings: [],
        complete: true,
        text: title,
      })
      const ambiguousPeerEnvelope: GraphJson = {
        version: 1,
        files: [
          {
            file: 'a.mts',
            graphs: [emptyGraph('Counter'), emptyGraph('Peer'), emptyGraph('peer')],
          },
        ],
      }
      let peerSetups = 0
      await rejects(
        exploreState({
          ...base,
          ref: 'Counter',
          graphs: ambiguousPeerEnvelope,
          setup: (sys) => {
            peerSetups++
            sys.start('PEER', flatPeer)
          },
          steps: 3,
          runs: 1,
        }),
        (err: unknown) =>
          err instanceof TypeError &&
          err.message.includes("matches 2 graphs for ref 'PEER'") &&
          !err.message.includes('exploreState failed on run'),
      )
      strictEqual(peerSetups, 1)
    },
  ],
  [
    'exploreState settles in-flight async loads when events are given and no timer is armed, and shrinks settle traces',
    async () => {
      type AsyncShape = {
        data: { n: number }
        states: {
          loading: {}
          ready: {}
        }
      }
      type AsyncEvent = { type: 'PING' } | { type: 'FAIL' }
      const loader = state<AsyncShape, AsyncEvent>()({
        data: { n: 0 },
        initial: 'loading',
        states: {
          loading: {
            loads: (load) => ({
              page: load({
                work: async () => 1,
                done: () => ({ at: 'ready', data: { n: 1 } }),
              }),
            }),
            on: {
              PING: () => ({
                data: (d) => {
                  d.n++
                },
              }),
            },
          },
          ready: {
            on: {
              FAIL: () => ({
                data: (d) => {
                  d.n = -1
                },
              }),
            },
          },
        },
      })

      let sawLoadingPing = false
      let sawReadyWithSettleLabel = false
      await exploreState({
        state: loader,
        events: { PING: () => ({ type: 'PING' }) },
        runs: 10,
        steps: 10,
        seed: 7,
        invariant: (v, trace) => {
          if (v.at === 'loading' && v.data.n > 0) sawLoadingPing = true
          if (v.at === 'ready') {
            ok(trace.includes('settle'), `expected 'settle' in trace: ${JSON.stringify(trace)}`)
            sawReadyWithSettleLabel = true
          }
        },
      })
      ok(sawLoadingPing, 'expected at least one mid-load PING before settle')
      ok(sawReadyWithSettleLabel, 'expected async load to settle into ready without tickMs')

      // When both tickMs (canTick) and in-flight async work (canSettle) are eligible, both tick and settle are drawn.
      let sawTickAndSettle = false
      await exploreState({
        state: loader,
        tickMs: [10],
        runs: 10,
        steps: 4,
        seed: 3,
        invariant: (v, trace) => {
          if (v.at === 'ready' && trace.includes('settle')) sawTickAndSettle = true
        },
      })
      ok(sawTickAndSettle, 'expected settle branch to be selected even while canTick is true')

      // Failure reachable only after async load settles (`settle -> FAIL`) shrinks deterministically.
      await rejects(
        exploreState({
          state: loader,
          events: {
            PING: () => ({ type: 'PING' }),
            FAIL: () => ({ type: 'FAIL' }),
          },
          runs: 10,
          steps: 12,
          seed: 7,
          invariant: (v) => {
            if (v.data.n < 0) throw new Error('negative n in ready')
          },
        }),
        (err: unknown) =>
          err instanceof Error &&
          err.message.includes('negative n in ready') &&
          err.message.includes('after 2 step(s)') &&
          err.message.includes('Trace: settle -> FAIL'),
      )
    },
  ],
])
