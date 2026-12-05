/// <reference lib="esnext.disposable" preserve="true" />
// Zero-peer testing helpers (`@apackdev/state/testing/core`): waiting for a running state to match a predicate
// (`waitFor`), a deterministic manual clock (`manualClock`), capturing structured kernel and inspector defects
// (`defectGuard`), and seeded deterministic state exploration (`exploreState`), with no runtime or type dependency on
// `@apackdev/link` or `@apackdev/orderings`.
import type { Clock } from './port.ts'
import type { AnyEvent, Asks, Handle, RootGiven, Shape, State, Value } from './types.ts'
import { system as kernel, type Defect, type System } from './kernel.ts'
import {
  createInspector,
  type Inspector,
  type InspectorOptions,
  type StateCoverage,
  type StateGraph,
} from './inspect.ts'
import { seeded, type Random } from './random.ts'
import { nextTurn } from './turn.ts'

export type { Defect } from './kernel.ts'
export type { Random } from './random.ts'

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

/** Options for `defectGuard`. */
export interface DefectGuardOptions {
  /**
   * When `true`, `assertNone()` (and therefore `[Symbol.dispose]()`) also calls `assertGraphsUsed()` on every watched
   * `Inspector` that provides it, failing the test if any configured graph key went unused or no running ref matched.
   * Note: with `using`, an early assertion error thrown before all refs start will cause `[Symbol.dispose]()` to chain
   * an `assertGraphsUsed()` error into a `SuppressedError`; call `inspector.assertGraphsUsed()` explicitly at the end
   * of a test if you prefer avoiding that.
   */
  readonly requireGraphsUsed?: boolean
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
  watch(inspector: Pick<Inspector, 'subscribe'> & Partial<Pick<Inspector, 'assertGraphsUsed'>>): () => void
  /** Allows defects matching `pattern` (substring or regex on `defect.message`, or a predicate on `Defect`). */
  allow(pattern: string | RegExp | ((defect: Defect) => boolean)): void
  /** Throws if any unallowed defect was reported (and, with `requireGraphsUsed: true`, checks watched inspectors' graphs). Also called automatically by `[Symbol.dispose]()`. */
  assertNone(): void
  [Symbol.dispose](): void
}

interface MutableDefect {
  readonly message: string
  readonly ref?: string
  readonly step?: number
  readonly invariant?: string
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
export function defectGuard(
  forward?: ((defect: Defect) => void) | (Pick<Inspector, 'subscribe'> & Partial<Pick<Inspector, 'assertGraphsUsed'>>),
  options?: DefectGuardOptions,
): DefectGuard {
  const defects: Defect[] = []
  const allowed = new Set<string | RegExp | ((defect: Defect) => boolean)>()
  const watching = new Map<Pick<Inspector, 'subscribe'> & Partial<Pick<Inspector, 'assertGraphsUsed'>>, () => void>()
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
      pending.entry.invariant === defect.invariant &&
      pending.errorText === describeError(defect.error)
    ) {
      if (defect.error !== undefined) pending.entry.error = defect.error
      return
    }
    record(defect)
  }
  const watch = (
    inspector: Pick<Inspector, 'subscribe'> & Partial<Pick<Inspector, 'assertGraphsUsed'>>,
  ): (() => void) => {
    const already = watching.get(inspector)
    if (already) return already
    const unsubscribe = inspector.subscribe((update) => {
      if (update.kind !== 'defect') {
        pendingWatch = undefined
        return
      }
      const { message, ref, step, invariant, error } = update.defect
      const entry: MutableDefect = {
        message,
        ...(ref === undefined ? {} : { ref }),
        ...(step === undefined ? {} : { step }),
        ...(invariant === undefined ? {} : { invariant }),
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
    if (unexpected.length) {
      const cause = unexpected.find((d) => d.error !== undefined)?.error
      const message = `Unexpected kernel defect(s):\n${unexpected.map((d) => `DEFECT: ${d.message}`).join('\n')}`
      throw cause === undefined ? new Error(message) : new Error(message, { cause })
    }
    if (options?.requireGraphsUsed) {
      for (const inspector of watching.keys()) inspector.assertGraphsUsed?.()
    }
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

/** Options for seeded deterministic state exploration (`exploreState`). */
export type ExploreStateOptions<S extends Shape, E extends AnyEvent, A extends Asks, G extends string = never> = {
  /** The state definition under test. */
  readonly state: State<S, E, A, G>
  /**
   * Runtime ref to start `state` under (defaults to the sole graph's non-empty `title` when `graphs` is a
   * single-graph `GraphJson`, or `'under test'`).
   */
  readonly ref?: string
  /** System side to run on (defaults to `'backend'`). */
  readonly side?: 'backend' | 'window'
  /**
   * Makers for the events to send, keyed by event type. Each step picks randomly from the provided makers, advances
   * `manualClock` by a `tickMs` increment when timers are pending, or flushes a turn (`settle`) when async work is in
   * flight (`!sys.idle()`).
   */
  readonly events?: {
    readonly [K in E['type']]?: (random: Random, value: Value<S>) => Extract<E, { type: K }>
  }
  /**
   * Static graph(s) enforced live via `createInspector({ graphs })` and aggregated into `result.coverage`: a single
   * `StateGraph` (automatically bound to `ref`), a `Record<string, StateGraph>`, a `GraphJson` envelope from
   * `apack-state-graph --json`, or a `(ref, system) => StateGraph | undefined` resolver. Any undeclared move, initial
   * placement, or armed timer fails the run immediately through the built-in `defectGuard`.
   */
  readonly graphs?: StateGraph | InspectorOptions['graphs']
  /** Optional per-run setup invoked before starting `state` (e.g. to start peer states on `sys`). */
  readonly setup?: (sys: System, clock: ManualClock) => void
  /** Optional invariant checked after startup and after every action. */
  readonly invariant?: (value: Value<S>, trace: readonly string[]) => void
  /**
   * Positive finite clock advance increment(s) in ms used with `manualClock.run(ms)` whenever timers are pending (or
   * when no event makers are provided).
   */
  readonly tickMs?: number | readonly number[]
  /** Actions (event sends, clock ticks, or async `settle` turns) per run (integer >= 0, defaults to `50`). */
  readonly steps?: number
  /** Number of seeded runs (integer >= 1, defaults to `20`). */
  readonly runs?: number
  /** Base 32-bit PRNG seed (defaults to `1`); run `i` uses `(seed + i) >>> 0`. */
  readonly seed?: number
  /** Optional defect allowlist patterns forwarded to each run's `defectGuard`. */
  readonly allowDefects?: ReadonlyArray<string | RegExp | ((defect: Defect) => boolean)>
} & ([G] extends [never] ? { readonly given?: never } : { readonly given: RootGiven<State<S, E, A, G>> })

/** Result returned by `exploreState` after all seeded runs succeed. */
export interface ExploreStateResult {
  /** Number of runs completed cleanly. */
  readonly runs: number
  /** Total actions executed across all runs. */
  readonly steps: number
  /** Base seed used. */
  readonly seed: number
  /** Aggregated `StateCoverage` across all runs when `graphs` was provided (empty otherwise). */
  readonly coverage: readonly StateCoverage[]
}

type ExploreAction<E extends AnyEvent> =
  | { readonly event: E; readonly label: string }
  | { readonly ms: number; readonly label: string }
  | { readonly label: 'settle' }

interface ExplorePlan<S extends Shape, E extends AnyEvent, A extends Asks, G extends string> {
  readonly state: State<S, E, A, G>
  readonly ref: string
  readonly side: 'backend' | 'window'
  readonly given: unknown
  readonly graphs: InspectorOptions['graphs']
  readonly setup?: (sys: System, clock: ManualClock) => void
  readonly invariant?: (value: Value<S>, trace: readonly string[]) => void
  readonly allowDefects?: ReadonlyArray<string | RegExp | ((defect: Defect) => boolean)>
}

const isSingleGraph = (value: unknown): value is StateGraph =>
  typeof value === 'object' &&
  value !== null &&
  typeof (value as Record<string, unknown>).title === 'string' &&
  Array.isArray((value as Record<string, unknown>).states)

const soleGraphTitle = (graphs: InspectorOptions['graphs']): string | undefined => {
  if (
    typeof graphs !== 'object' ||
    !Object.hasOwn(graphs, 'files') ||
    !Array.isArray((graphs as { readonly files?: unknown }).files)
  )
    return undefined
  const all = (graphs as { readonly files: ReadonlyArray<{ readonly graphs: readonly StateGraph[] }> }).files.flatMap(
    (entry) => entry.graphs,
  )
  return all.length === 1 && all[0]!.title ? all[0]!.title : undefined
}

const checkWhole = (name: string, value: number, min: number): void => {
  if (!Number.isInteger(value) || value < min)
    throw new RangeError(`exploreState ${name} must be an integer >= ${min}, got ${String(value)}`)
}

const normalizeTicks = (tickMs: number | readonly number[] | undefined): readonly number[] => {
  if (tickMs === undefined) return []
  const list = Array.isArray(tickMs) ? tickMs : [tickMs]
  if (!list.length)
    throw new RangeError('exploreState tickMs must be a positive finite number or non-empty list of them')
  for (let i = 0; i < list.length; i++) {
    const ms = list[i]
    if (!Number.isFinite(ms) || ms <= 0)
      throw new RangeError('exploreState tickMs must be a positive finite number or non-empty list of them')
  }
  return list
}

const mergeMoveList = (
  a: ReadonlyArray<{ readonly from: string; readonly on: string; readonly to: string }>,
  b: ReadonlyArray<{ readonly from: string; readonly on: string; readonly to: string }>,
): ReadonlyArray<{ readonly from: string; readonly on: string; readonly to: string }> => {
  const seen = new Set(a.map((m) => `${m.from}\0${m.on}\0${m.to}`))
  const merged = [...a]
  for (const m of b) {
    const key = `${m.from}\0${m.on}\0${m.to}`
    if (!seen.has(key)) {
      seen.add(key)
      merged.push(m)
    }
  }
  return merged
}

const mergeCoverage = (into: Map<string, StateCoverage>, items: readonly StateCoverage[]): void => {
  for (const item of items) {
    const prev = into.get(item.ref)
    if (!prev) {
      into.set(item.ref, item)
      continue
    }
    const visited = new Set([...prev.visitedStates, ...item.visitedStates])
    const system = item.system ?? prev.system
    into.set(item.ref, {
      title: prev.title,
      ...(system === undefined ? {} : { system }),
      ref: prev.ref,
      declaredStates: prev.declaredStates,
      visitedStates: prev.declaredStates.filter((s) => visited.has(s)),
      unvisitedStates: prev.declaredStates.filter((s) => !visited.has(s)),
      declaredMoves: prev.declaredMoves.map((move) => ({
        ...move,
        hit:
          move.hit ||
          item.declaredMoves.some(
            (other) => other.hit && other.from === move.from && other.on === move.on && other.to === move.to,
          ),
      })),
      observedMoves: mergeMoveList(prev.observedMoves, item.observedMoves),
      undeclaredMoves: mergeMoveList(prev.undeclaredMoves, item.undeclaredMoves),
      unknownMoves: mergeMoveList(prev.unknownMoves, item.unknownMoves),
      defects: prev.defects + item.defects,
    })
  }
}

const startExplored = <S extends Shape, E extends AnyEvent, A extends Asks, G extends string>(
  plan: ExplorePlan<S, E, A, G>,
) => {
  const clock = manualClock()
  const inspector = createInspector({ graphs: plan.graphs })
  const guard = defectGuard(inspector)
  if (plan.allowDefects) for (const pattern of plan.allowDefects) guard.allow(pattern)
  const sys = kernel({ side: plan.side, clock, invariants: true, ...inspector.hooks(plan.side) })
  const start = (): Handle<Value<S>, E, A> => {
    plan.setup?.(sys, clock)
    return (sys.start as (ref: string, state: State<S, E, A, G>, entering: unknown) => Handle<Value<S>, E, A>)(
      plan.ref,
      plan.state,
      plan.given,
    )
  }
  return { clock, inspector, guard, sys, start }
}

const replayActions = async <S extends Shape, E extends AnyEvent, A extends Asks, G extends string>(
  plan: ExplorePlan<S, E, A, G>,
  actions: readonly ExploreAction<E>[],
): Promise<{ readonly ok: true } | { readonly ok: false; readonly error: unknown; readonly trace: string }> => {
  const { clock, inspector, guard, sys, start } = startExplored(plan)
  try {
    const handle = start()
    const labels: string[] = []
    guard.assertNone()
    plan.invariant?.(sys.read(handle) as Value<S>, labels)
    for (const action of actions) {
      labels.push(action.label)
      if ('event' in action) sys.send(handle, action.event as never)
      else if ('ms' in action) await clock.run(action.ms)
      else await flush()
      guard.assertNone()
      plan.invariant?.(sys.read(handle) as Value<S>, labels)
    }
    sys.stop()
    guard.assertNone()
    return { ok: true }
  } catch (error) {
    const trace = inspector.format({ last: 20 })
    sys.stop()
    return { ok: false, error, trace }
  }
}

const shrinkFailure = async <S extends Shape, E extends AnyEvent, A extends Asks, G extends string>(
  plan: ExplorePlan<S, E, A, G>,
  recorded: readonly ExploreAction<E>[],
  error: unknown,
  trace: string,
): Promise<{
  readonly actions: readonly ExploreAction<E>[]
  readonly error: unknown
  readonly trace: string
}> => {
  if (!recorded.length) return { actions: recorded, error, trace }
  const base = await replayActions(plan, recorded)
  if (base.ok) return { actions: recorded, error, trace }
  let best = recorded
  let bestError = base.error
  let bestTrace = base.trace
  for (let chunk = best.length; chunk >= 1;) {
    let reduced = false
    for (let i = 0; i < best.length; i += chunk) {
      const candidate = [...best.slice(0, i), ...best.slice(i + chunk)]
      const attempt = await replayActions(plan, candidate)
      if (!attempt.ok) {
        best = candidate
        bestError = attempt.error
        bestTrace = attempt.trace
        reduced = true
        break
      }
    }
    if (!reduced) chunk = Math.floor(chunk / 2)
  }
  return { actions: best, error: bestError, trace: bestTrace }
}

/**
 * Seeded deterministic state explorer with zero peer dependencies: drives `manualClock`, `createInspector({ graphs })`,
 * and `defectGuard` across `runs` seeded runs, checking `invariant` and kernel/graph defects after startup and every
 * step. On the first failure, shrinks the failing prefix to a 1-minimal action trace and throws an `Error` naming the
 * reproducing seed, minimal trace, and causal trace captured before teardown (with the underlying failure as `cause`).
 */
export async function exploreState<S extends Shape, E extends AnyEvent, A extends Asks, G extends string = never>(
  options: ExploreStateOptions<S, E, A, G>,
): Promise<ExploreStateResult> {
  const side = options.side ?? 'backend'
  const stepCount = options.steps ?? 50
  const runCount = options.runs ?? 20
  const baseSeed = options.seed ?? 1
  checkWhole('runs', runCount, 1)
  checkWhole('steps', stepCount, 0)
  if (!Number.isFinite(baseSeed)) throw new RangeError(`exploreState seed must be finite, got ${String(baseSeed)}`)
  const ticks = normalizeTicks(options.tickMs)
  const makers = (options.events ?? {}) as Record<string, ((random: Random, value: Value<S>) => E) | undefined>
  const eventKeys = Object.keys(makers)
    .filter((key) => makers[key] !== undefined)
    .sort()
  if (stepCount > 0 && !eventKeys.length && !ticks.length)
    throw new Error('exploreState requires at least one event maker in events or tickMs')

  const graphs = isSingleGraph(options.graphs) ? { [options.ref ?? 'under test']: options.graphs } : options.graphs
  const probe = createInspector({ graphs })
  const ref = options.ref ?? soleGraphTitle(graphs) ?? 'under test'
  if (graphs !== undefined) {
    probe.hooks(side).onDefect({ message: ref, ref })
    if (!probe.coverage().some((c) => c.ref === ref)) {
      throw new Error(`exploreState graphs matched no graph for ref '${ref}': pass ref matching a graph title or key`)
    }
  }

  const plan: ExplorePlan<S, E, A, G> = {
    state: options.state,
    ref,
    side,
    given: options.given,
    graphs,
    ...(options.setup ? { setup: options.setup } : {}),
    ...(options.invariant ? { invariant: options.invariant } : {}),
    ...(options.allowDefects ? { allowDefects: options.allowDefects } : {}),
  }
  const coverageByRef = new Map<string, StateCoverage>()
  let totalSteps = 0

  for (let run = 0; run < runCount; run++) {
    const runSeed = (baseSeed + run) >>> 0
    const random = seeded(runSeed)
    const { clock, inspector, guard, sys, start } = startExplored(plan)
    const recorded: ExploreAction<E>[] = []
    const labels: string[] = []
    try {
      const handle = start()
      guard.assertNone()
      plan.invariant?.(sys.read(handle) as Value<S>, labels)
      for (let step = 0; step < stepCount; step++) {
        const canTick = ticks.length > 0 && (clock.pending > 0 || !eventKeys.length)
        const canSettle = !sys.idle()
        const choice = random.int(eventKeys.length + (canTick ? 1 : 0) + (canSettle ? 1 : 0))
        if (choice < eventKeys.length) {
          const type = eventKeys[choice]!
          const event = makers[type]!(random, sys.read(handle) as Value<S>)
          recorded.push({ event, label: event.type })
          labels.push(event.type)
          sys.send(handle, event as never)
        } else if (canTick && choice === eventKeys.length) {
          const ms = random.pick(ticks)
          const label = `tick ${ms}ms`
          recorded.push({ ms, label })
          labels.push(label)
          await clock.run(ms)
        } else {
          recorded.push({ label: 'settle' })
          labels.push('settle')
          await flush()
        }
        totalSteps++
        guard.assertNone()
        plan.invariant?.(sys.read(handle) as Value<S>, labels)
      }
      sys.stop()
      guard.assertNone()
    } catch (error) {
      const causalTrace = inspector.format({ last: 20 })
      sys.stop()
      const minimal = await shrinkFailure(plan, recorded, error, causalTrace)
      const detail = minimal.error instanceof Error ? minimal.error.message : String(minimal.error)
      const shrunkNote = minimal.actions.length < recorded.length ? ` (shrunk from ${recorded.length})` : ''
      const traceText = minimal.actions.map((a) => a.label).join(' -> ') || '(startup)'
      throw new Error(
        `exploreState failed on run ${run + 1} (seed ${runSeed}) after ${minimal.actions.length} step(s)${shrunkNote}:\n${detail}\nTrace: ${traceText}\n\nCausal trace:\n${minimal.trace}`,
        { cause: minimal.error },
      )
    }
    mergeCoverage(coverageByRef, inspector.coverage())
  }

  return { runs: runCount, steps: totalSteps, seed: baseSeed, coverage: [...coverageByRef.values()] }
}
