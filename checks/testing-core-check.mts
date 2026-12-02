// Zero-peer testing helpers (`@apackdev/state/testing/core`): deterministic `manualClock` and `defectGuard` watching
// an `Inspector` (both directly via `defectGuard(inspector)` and dynamically via `guard.watch(inspector)`).
import { deepStrictEqual, ok, rejects, strictEqual, throws } from 'node:assert'
import { vi } from 'vitest'
import { run } from './checks.mts'
import { forNet } from '../src/index.ts'
import { createInspector, type InspectorUpdate } from '../src/inspect.ts'
import { system, type Defect } from '../src/kernel.ts'
import { defectGuard, manualClock, waitFor } from '../src/testing-core.ts'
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
])
