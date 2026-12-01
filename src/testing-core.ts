/// <reference lib="esnext.disposable" preserve="true" />
// Zero-peer testing helpers (`@apackdev/state/testing/core`): waiting for a running state to match a predicate
// (`waitFor`), a deterministic manual clock (`manualClock`), and capturing structured kernel and inspector defects
// (`defectGuard`), with no runtime or type dependency on `@apackdev/link` or `@apackdev/orderings`.
import type { Clock } from './port.ts'
import type { Asks, Handle } from './types.ts'
import type { Defect, System } from './kernel.ts'
import type { Inspector } from './inspect.ts'
import { nextTurn } from './turn.ts'

export type { Defect } from './kernel.ts'

/** A deterministic `Clock` whose time advances only when `advance(ms)` or `run(ms)` is called. */
export interface ManualClock extends Clock {
  /**
   * Advances time by `ms` milliseconds, firing all due timers in due-time (then insertion) order, including timers
   * scheduled from inside callbacks whose due time is at or before the target time.
   */
  advance(ms: number): void
  /**
   * Asynchronously advances time by `ms` milliseconds, yielding a macrotask turn before the first check and after each
   * due timer so pending microtasks and async work settle and can schedule subsequent timers due at or before the
   * target time.
   */
  run(ms: number): Promise<void>
  /** Number of currently scheduled timers that have neither fired nor been cancelled. */
  readonly pending: number
}

interface ScheduledTimer {
  readonly at: number
  readonly run: () => void
}

const flush = (): Promise<void> => new Promise(nextTurn)

const checkStep = (method: string, ms: number): void => {
  if (!Number.isFinite(ms) || ms < 0)
    throw new RangeError(`manualClock ${method} must be a finite non-negative number, got ${String(ms)}`)
}

/**
 * Creates a deterministic zero-dependency `Clock` whose time only advances when `advance(ms)` or `run(ms)` is called.
 * Works directly with `system({ clock })` (`arms`, `sleep`, `scope.now`) and `waitFor(..., { clock })`.
 */
export function manualClock(start = 0): ManualClock {
  if (!Number.isFinite(start)) throw new RangeError(`manualClock start must be finite, got ${String(start)}`)
  let time = start
  let running = false
  const timers: ScheduledTimer[] = []
  return {
    now: () => time,
    after: (ms, run) => {
      if (!Number.isFinite(ms)) throw new RangeError(`manualClock delay must be finite, got ${String(ms)}`)
      const at = time + Math.max(0, ms)
      const entry: ScheduledTimer = { at, run }
      let index = timers.length
      while (index > 0 && timers[index - 1]!.at > at) index--
      timers.splice(index, 0, entry)
      return () => {
        const i = timers.indexOf(entry)
        if (i >= 0) timers.splice(i, 1)
      }
    },
    advance: (ms) => {
      checkStep('advance', ms)
      const target = time + ms
      while (timers.length > 0 && timers[0]!.at <= target) {
        const next = timers.shift()!
        time = next.at
        next.run()
      }
      time = Math.max(time, target)
    },
    run: async (ms) => {
      checkStep('run', ms)
      if (running) throw new Error('manualClock.run() is already running')
      running = true
      try {
        const target = time + ms
        await flush()
        while (timers.length > 0 && timers[0]!.at <= target) {
          const next = timers.shift()!
          time = next.at
          next.run()
          await flush()
        }
        time = Math.max(time, target)
      } finally {
        running = false
      }
    },
    get pending() {
      return timers.length
    },
  }
}

/** Options for `waitFor`: a timeout (in ms, using `clock.after` when given) and/or an `AbortSignal`. */
export interface WaitForOptions {
  /**
   * Reject if the predicate has not matched within this many milliseconds: a finite number, 0 or more. Any other value
   * is refused with a `RangeError` before anything is waited on, whichever clock is used.
   */
  readonly timeout?: number
  /**
   * Clock whose `after` schedules `timeout`. Without one it is `setTimeout`, and a timeout longer than a timer can hold
   * (2^31 - 1 ms) is waited out in full rather than firing at once.
   */
  readonly clock?: Pick<Clock, 'after'>
  /** Reject early if aborted before the predicate matches. */
  readonly signal?: AbortSignal
}

/** The longest delay `setTimeout` holds; a longer one fires at once. */
const LONGEST_TIMER = 2 ** 31 - 1

/** `setTimeout` for any finite delay: one longer than a timer holds is waited out in parts. */
const afterOnTimers = (ms: number, run: () => void): (() => void) => {
  let id: ReturnType<typeof setTimeout>
  const wait = (left: number): void => {
    const part = Math.min(left, LONGEST_TIMER)
    id = setTimeout(
      part < left
        ? () => {
            wait(left - part)
          }
        : run,
      part,
    )
  }
  wait(ms)
  return () => {
    clearTimeout(id)
  }
}

/**
 * Waits until a running state's value matches `predicate`, resolving with that value. Checks the current value first;
 * rejects if `predicate` throws, the state is not running (or stops before matching), `timeout` elapses, or `signal`
 * aborts, and at once with a `RangeError` if `timeout` is not a finite number 0 or more. Always unsubscribes and clears
 * any timer or abort listener on settlement, including one settled while its timer was being set.
 */
export function waitFor<V, S extends V>(
  sys: System,
  handle: Handle<V, never, Asks, any>,
  predicate: (value: V) => value is S,
  options?: WaitForOptions,
): Promise<S>
export function waitFor<V>(
  sys: System,
  handle: Handle<V, never, Asks, any>,
  predicate: (value: V) => boolean,
  options?: WaitForOptions,
): Promise<V>
export function waitFor<V>(
  sys: System,
  handle: Handle<V, never, Asks, any>,
  predicate: (value: V) => boolean,
  options: WaitForOptions = {},
): Promise<V> {
  const { timeout } = options
  if (timeout !== undefined && !(Number.isFinite(timeout) && timeout >= 0))
    return Promise.reject(
      new RangeError(`waitFor timeout must be a finite non-negative number of ms, got ${String(timeout)}`),
    )
  if (options.signal?.aborted) return Promise.reject(options.signal.reason)
  const current = sys.read(handle) as V | undefined
  if (current === undefined) return Promise.reject(new Error(`${handle.ref} is not running`))
  try {
    if (predicate(current)) return Promise.resolve(current)
  } catch (error) {
    return Promise.reject(error)
  }
  return new Promise<V>((resolve, reject) => {
    let cancelTimer: (() => void) | undefined
    let settled = false
    const onAbort = (): void => {
      cleanup()
      reject(options.signal!.reason)
    }
    const cleanup = (): void => {
      if (settled) return
      settled = true
      unsubscribe()
      cancelTimer?.()
      options.signal?.removeEventListener('abort', onAbort)
    }
    const unsubscribe = sys.subscribe((changed) => {
      if (!changed.includes(handle.ref)) return
      const next = sys.read(handle) as V | undefined
      if (next === undefined) {
        cleanup()
        reject(new Error(`${handle.ref} stopped before waitFor matched`))
        return
      }
      try {
        if (predicate(next)) {
          cleanup()
          resolve(next)
        }
      } catch (error) {
        cleanup()
        reject(error)
      }
    })
    options.signal?.addEventListener('abort', onAbort)
    if (timeout !== undefined) {
      const onTimeout = (): void => {
        cleanup()
        reject(new Error(`waitFor(${handle.ref}) timed out after ${timeout}ms`))
      }
      try {
        cancelTimer = options.clock ? options.clock.after(timeout, onTimeout) : afterOnTimers(timeout, onTimeout)
        // Settled while the timer was being set (the signal aborted, say): cleanup ran before there was one to cancel.
        if (settled) cancelTimer()
      } catch (error) {
        cleanup()
        reject(error)
      }
    }
  })
}

/** Records every structured kernel `Defect` and fails on any that were not explicitly allowed. */
export interface DefectGuard {
  /** Pass directly as `system({ onDefect: guard.onDefect })`. */
  readonly onDefect: (defect: Defect) => void
  /** Every structured defect recorded so far (in order). */
  readonly defects: readonly Defect[]
  /**
   * Subscribes to an `Inspector`'s defect stream until the returned function or `[Symbol.dispose]()` is called.
   * Watching an inspector already watched changes nothing and returns the same function.
   */
  watch(inspector: Pick<Inspector, 'subscribe'>): () => void
  /** Allows defects matching `pattern` (substring or regex on `defect.message`, or a predicate on `Defect`). */
  allow(pattern: string | RegExp | ((defect: Defect) => boolean)): void
  /** Throws if any unallowed defect was reported. Also called automatically by `[Symbol.dispose]()`. */
  assertNone(): void
  [Symbol.dispose](): void
}

interface MutableDefect {
  readonly message: string
  readonly ref?: string
  readonly step?: number
  error?: unknown
}

interface PendingWatch {
  readonly entry: MutableDefect
  readonly errorText: string | undefined
}

const describeError = (error: unknown): string | undefined => {
  if (error === undefined) return undefined
  try {
    if (error instanceof Error) return error.message || error.name
    try {
      return String(error)
    } catch {
      return Object.prototype.toString.call(error)
    }
  } catch {
    return '[unprintable error]'
  }
}

/**
 * Watches a system's `onDefect` hook or an `Inspector`'s defect stream so tests cannot silently swallow handler
 * throws, refused changes, or inspector-reported defects. Pair with `using` in LIFO order:
 *
 *   using guard = defectGuard()
 *   using sys = system({ side: 'backend', onDefect: guard.onDefect })
 *
 * When using an `Inspector`, pass it directly to `defectGuard(inspector)` (or attach it later via
 * `guard.watch(inspector)`) and spread `inspector.hooks(...)` into `system(...)` — you do not need to also forward
 * `{ onDefect: guard.onDefect }`, though combining both safely deduplicates and preserves the original `Error` cause:
 *
 *   const inspector = createInspector()
 *   using guard = defectGuard(inspector)
 *   using sys = system({ side: 'backend', ...inspector.hooks('backend') })
 *
 * The deduplication holds where `guard.onDefect` is the hook's forward, `inspector.hooks(name, { onDefect:
 * guard.onDefect })`, which hears a defect after the inspector has recorded it. A `guard.onDefect` called before the
 * inspector's own hook records the defect twice: matching in that order would mistake another system's identical
 * defect, reported directly just before, for the inspected one, and drop the inspected one.
 *
 * Disposing stops `sys` first (capturing any teardown defects), then runs `guard.assertNone()` and unsubscribes all
 * watched inspectors.
 */
export function defectGuard(forward?: ((defect: Defect) => void) | Pick<Inspector, 'subscribe'>): DefectGuard {
  const defects: Defect[] = []
  const allowed = new Set<string | RegExp | ((defect: Defect) => boolean)>()
  const watching = new Map<Pick<Inspector, 'subscribe'>, () => void>()
  const sink = typeof forward === 'function' ? forward : undefined
  let pendingWatch: PendingWatch | undefined
  const record = (defect: Defect): void => {
    defects.push(defect)
    sink?.(defect)
  }
  const onDefect = (defect: Defect): void => {
    const pending = pendingWatch
    pendingWatch = undefined
    if (
      pending &&
      pending.entry.message === defect.message &&
      pending.entry.ref === defect.ref &&
      pending.entry.step === defect.step &&
      pending.errorText === describeError(defect.error)
    ) {
      if (defect.error !== undefined) pending.entry.error = defect.error
      return
    }
    record(defect)
  }
  const watch = (inspector: Pick<Inspector, 'subscribe'>): (() => void) => {
    const already = watching.get(inspector)
    if (already) return already
    const unsubscribe = inspector.subscribe((update) => {
      if (update.kind !== 'defect') {
        pendingWatch = undefined
        return
      }
      const { message, ref, step, error } = update.defect
      const entry: MutableDefect = {
        message,
        ...(ref === undefined ? {} : { ref }),
        ...(step === undefined ? {} : { step }),
        ...(error === undefined ? {} : { error }),
      }
      const current: PendingWatch = { entry, errorText: error }
      pendingWatch = current
      queueMicrotask(() => {
        if (pendingWatch === current) pendingWatch = undefined
      })
      record(entry)
    })
    const stop = (): void => {
      if (watching.get(inspector) !== stop) return
      watching.delete(inspector)
      unsubscribe()
    }
    watching.set(inspector, stop)
    return stop
  }
  if (forward && typeof forward !== 'function') watch(forward)
  const matches = (defect: Defect): boolean => {
    for (const pattern of allowed) {
      if (typeof pattern === 'function') {
        if (pattern(defect)) return true
      } else if (typeof pattern === 'string' ? defect.message.includes(pattern) : defect.message.search(pattern) >= 0)
        return true
    }
    return false
  }
  const assertNone = (): void => {
    pendingWatch = undefined
    const unexpected = defects.filter((defect) => !matches(defect))
    if (!unexpected.length) return
    const cause = unexpected.find((d) => d.error !== undefined)?.error
    const message = `Unexpected kernel defect(s):\n${unexpected.map((d) => `DEFECT: ${d.message}`).join('\n')}`
    throw cause === undefined ? new Error(message) : new Error(message, { cause })
  }
  return {
    onDefect,
    defects,
    watch,
    allow: (pattern) => {
      allowed.add(pattern)
    },
    assertNone,
    [Symbol.dispose]: () => {
      try {
        assertNone()
      } finally {
        for (const stop of watching.values()) stop()
      }
    },
  }
}
