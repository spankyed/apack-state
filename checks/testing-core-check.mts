// Zero-peer testing helpers (`@apackdev/state/testing/core`): deterministic `manualClock` and `defectGuard` watching
// an `Inspector` (both directly via `defectGuard(inspector)` and dynamically via `guard.watch(inspector)`).
import { deepStrictEqual, ok, rejects, strictEqual, throws } from 'node:assert'
import { run } from './checks.mts'
import { forNet } from '../src/index.ts'
import { createInspector, type InspectorUpdate } from '../src/inspect.ts'
import { system, type Defect } from '../src/kernel.ts'
import { defectGuard, manualClock, waitFor } from '../src/testing-core.ts'

const state = forNet()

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
        { timeout: Number.NaN, clock, signal: controller.signal },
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
])
