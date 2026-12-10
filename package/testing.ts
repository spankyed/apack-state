// What a test of a state uses: a clock moved by hand, a wait for a state to be some way, a guard that fails on a
// defect, two systems joined as a backend and its window are, and runs of events drawn from a seed.

import type { AnyEvent, Def } from '../contract/index.ts'
import type { Asks, Read, Shape, State } from '../door/index.ts'
import type { Clock, Defect, Giving, Handle, Shown, System } from '../runtime/index.ts'
import { system as made } from './index.ts'
import { seeded, type Random } from './random.ts'

export { seeded, type Random }

export interface ManualClock extends Clock {
  /**
   * Moves the time on, running each timer that falls due, in the order they fall due and then the order set. The
   * time never goes back: an amount below nothing is refused, and a timer that moves the clock further leaves it there.
   */
  readonly advance: (ms: number) => void
  /** How many timers are set and have neither run nor been taken back. */
  readonly pending: () => number
}

/** A clock that stands still until it is moved. */
export const manualClock = (start = 0): ManualClock => {
  let now = start
  let made = 0
  const timers = new Map<number, { readonly due: number; readonly run: () => void }>()
  return {
    now: () => now,
    after: (ms, run) => {
      const id = made++
      timers.set(id, { due: now + ms, run })
      return () => void timers.delete(id)
    },
    advance: (ms) => {
      if (!Number.isFinite(ms) || ms < 0)
        throw new Error(`a clock is moved on, and ${String(ms)} is not a time to move it by`)
      const until = now + ms
      for (;;) {
        let next: number | undefined
        for (const [id, timer] of timers) {
          if (timer.due > until) continue
          if (next === undefined || timer.due < (timers.get(next)?.due ?? 0)) next = id
        }
        if (next === undefined) break
        const timer = timers.get(next)
        timers.delete(next)
        if (timer === undefined) break
        now = Math.max(now, timer.due)
        timer.run()
      }
      // A timer may have moved the clock on itself, and it does not go back
      now = Math.max(now, until)
    },
    pending: () => timers.size,
  }
}

/** What gives a wait up: an `AbortSignal`, as far as a wait uses one. */
export interface Aborting {
  readonly aborted: boolean
  readonly reason?: unknown
  readonly addEventListener: (type: 'abort', listener: () => void) => void
  readonly removeEventListener: (type: 'abort', listener: () => void) => void
}

export interface WaitForOptions {
  /** Gives the wait up as it aborts, with its reason. */
  readonly signal?: Aborting
  /**
   * How many steps that changed the state waited for may leave with `is` not so before the wait is given up: a whole
   * number, or `Infinity`, which is what it is without one. Steps that changed only other states do not count.
   */
  readonly steps?: number
}

/**
 * Settles with what the state shows once `is` says it is so: now, or when a step that changed a state has left.
 * It is given up, as a rejection that says why, when the state is not running as the wait begins, when it stops,
 * when the system closes, when `is` throws, when the signal aborts, or once the steps it is bounded by have left.
 * Once it has settled it holds nothing of the system's or the signal's.
 */
export function waitFor<S extends Shape, V extends Shown<S>>(
  system: System,
  of: Handle<S, never>,
  is: (this: void, shown: Shown<S>) => shown is V,
  options?: WaitForOptions,
): Promise<V>
export function waitFor<S extends Shape>(
  system: System,
  of: Handle<S, never>,
  is: (this: void, shown: Shown<S>) => boolean,
  options?: WaitForOptions,
): Promise<Shown<S>>
export function waitFor<S extends Shape>(
  system: System,
  of: Handle<S, never>,
  is: (this: void, shown: Shown<S>) => boolean,
  options: WaitForOptions = {},
): Promise<Shown<S>> {
  return new Promise((resolve, reject) => {
    const { signal, steps = Infinity } = options
    if (!(steps === Infinity || (Number.isInteger(steps) && steps >= 0))) {
      reject(new RangeError(`a wait is bounded by a whole number of steps, and ${String(steps)} is none`))
      return
    }
    if (signal?.aborted === true) {
      reject(signal.reason)
      return
    }
    let left = steps
    let over = false
    const stops: (() => void)[] = []
    const end = (settle: () => void): void => {
      over = true
      for (const stop of stops.splice(0)) stop()
      settle()
    }
    const giveUp = (why: string): void => end(() => reject(new Error(`${of.ref} was waited for, and ${why}`)))
    /** Looks at the state: as the wait begins, or once a step that changed the states `changed` names has left. */
    const look = (changed?: readonly string[]): void => {
      let shown: Shown<S> | undefined
      try {
        shown = system.read(of)
        if (shown !== undefined && is(shown)) {
          const found = shown
          end(() => resolve(found))
          return
        }
      } catch (error) {
        end(() => reject(error))
        return
      }
      if (system.closed()) return giveUp('the system has closed')
      if (shown === undefined) return giveUp(changed === undefined ? 'it is not running' : 'it stopped')
      if (changed?.includes(of.ref) === true) left -= 1
      if (left <= 0) giveUp(`${steps} step(s) of it left with it not so`)
    }
    look()
    if (over) return
    stops.push(system.subscribe((changed) => look(changed)))
    if (over) return
    stops.push(system.onClose((why) => giveUp(`the system closed: ${why}`)))
    if (signal === undefined || over) return
    const aborted = (): void => end(() => reject(signal.reason))
    signal.addEventListener('abort', aborted)
    stops.push(() => signal.removeEventListener('abort', aborted))
  })
}

export interface DefectGuardOptions {
  /** Returns true for a defect the test expects; `check` throws only for defects not expected. */
  readonly expects?: (this: void, defect: Defect) => boolean
}

export interface DefectGuard {
  /** Hand it to a system as `onDefect`. */
  readonly onDefect: (defect: Defect) => void
  readonly defects: readonly Defect[]
  /** Throws if there was an unexpected defect, naming each. Call it when the test has done what it does. */
  readonly check: () => void
}

/** Keeps every defect a system reports, for a test that expects none or only those `expects` says it expects. */
export const defectGuard = (options?: DefectGuardOptions): DefectGuard => {
  const expects = options?.expects
  const defects: Defect[] = []
  return {
    onDefect: (defect) => void defects.push(defect),
    defects,
    check: () => {
      const unexpected = expects === undefined ? defects : defects.filter((defect) => expects(defect) !== true)
      if (unexpected.length === 0) return
      throw new Error(`${unexpected.length} defect(s): ${unexpected.map((defect) => defect.message).join('; ')}`)
    },
  }
}

/**
 * Joins a window and a backend as a transport would: what either tells a name no peer of its has goes to the
 * other, and the window's views are followed through the backend. It gives a way to part them.
 */
export const connect = (window: System, backend: System): (() => void) => {
  const parts = [window.attach(backend.port), backend.attach(window.port)]
  return () => {
    for (const part of parts) part()
  }
}

/** Every event a definition takes under `on`, at any depth: what the state says it may be sent. */
const declared = (def: Def): Set<string> => {
  const found = new Set<string>()
  const walk = (at: Def): void => {
    for (const type of Object.keys(at.on ?? {})) found.add(type)
    for (const inner of Object.values(at.states ?? {})) walk(inner)
  }
  walk(def)
  return found
}

/** One way to make each event a state takes, by its type, from numbers drawn from a seed. */
export type Makers<E extends AnyEvent> = {
  readonly [K in E['type']]: (this: void, random: Random) => Extract<E, { type: K }>
}

/** What `fromEvents` runs: a state, the events it is sent and what holds after each, drawn from a seed. */
export type FromEvents<S extends Shape, E extends AnyEvent, A extends Asks> = {
  /** The state, and a way to make each event it takes under `on`. An event it takes with no way to make it is refused. */
  readonly state: State<S, E, A>
  readonly events: Makers<E>
  /** Sets up what the state runs among, on the system and the clock of the run, before the state is started. */
  readonly around?: (this: void, system: System, clock: ManualClock) => void
  /** Holds after every step that changed anything: what is read of the state then, and what was sent so far. */
  readonly always: (this: void, shown: Shown<S> | undefined, sent: readonly Read<E>[]) => void
  /** Returns true for a defect the run expects, which does not fail the run. */
  readonly expects?: (this: void, defect: Defect) => boolean
  /** How many events a run sends, how many runs there are, and the seed the first is drawn from. */
  readonly steps: number
  readonly runs: number
  readonly seed: number
} & (Giving<S> extends [given: infer G] ? { readonly given: G } : { readonly given?: never })

/**
 * Runs a state on the events it takes: each run sends `steps` of them, drawn from its seed, one after another, each
 * once the step the one before began has left, on a system of its own with a clock that stands still. `always` is held
 * after every step that changed anything, and a defect fails the run too. It throws for the first run that fails,
 * naming the seed that makes it again and the events it sent; nothing more is sent once something has failed.
 */
export const fromEvents = async <S extends Shape, E extends AnyEvent, A extends Asks>(
  options: FromEvents<S, E, A>,
): Promise<void> => {
  const makers = options.events as Readonly<Record<string, (random: Random) => E>>
  const types = [...declared(options.state)].sort()
  const missing = types.filter((type) => !Object.hasOwn(makers, type))
  if (missing.length > 0) throw new Error(`No way to make ${missing.join(', ')}, which the state takes`)
  if (types.length === 0) throw new Error('The state takes no event, so there is nothing to send it')
  for (let run = 0; run < options.runs; run++) {
    const seed = (options.seed + run) >>> 0
    const random = seeded(seed)
    const events = Array.from({ length: options.steps }, () => {
      const make = makers[random.pick(types)] as (r: Random) => Read<E>
      return make(random)
    })
    const sent: Read<E>[] = []
    let failed: { readonly error: unknown } | undefined
    const fail = (error: unknown): void => void (failed ??= { error })
    const { expects } = options
    const clock = manualClock()
    const sys = made({
      clock,
      onDefect: (defect) => {
        try {
          if (expects?.(defect) === true) return
        } catch (error) {
          fail(error)
          return
        }
        fail(new Error(`a defect: ${defect.message}`, { cause: defect }))
      },
    })
    try {
      const { around, always } = options
      around?.(sys, clock)
      const start = sys.start as unknown as (ref: string, state: State<S, E, A>, ...given: unknown[]) => Handle<S, E, A>
      const handle =
        'given' in options ? start('under test', options.state, options.given) : start('under test', options.state)
      sys.subscribe(() => {
        try {
          always(sys.read(handle), sent)
        } catch (error) {
          fail(error)
        }
      })
      for (const event of events) {
        if (failed !== undefined) break
        sent.push(event)
        await sys.send(handle, event)
      }
    } catch (error) {
      fail(error)
    } finally {
      sys.close()
    }
    if (failed === undefined) continue
    const { error } = failed
    const what = sent.map((event) => event.type).join(', ') || 'nothing'
    throw new Error(
      `Run ${run + 1}, from seed ${seed}, failed after sending ${what}: ${error instanceof Error ? error.message : String(error)}`,
      { cause: error },
    )
  }
}
