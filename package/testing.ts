// What a test of a state uses: a clock moved by hand, a wait for a state to be some way, a guard that fails on a
// defect, and two systems joined as a backend and its window are.

import type { Shape } from '../door/index.ts'
import type { Clock, Defect, Handle, Shown, System } from '../runtime/index.ts'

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

/** Settles with what the state shows once `is` says it is so: now, or when a step that changed it has left. */
export const waitFor = <S extends Shape>(
  system: System,
  of: Handle<S, never>,
  is: (shown: Shown<S>) => boolean,
): Promise<Shown<S>> =>
  new Promise((resolve) => {
    const look = (): boolean => {
      const shown = system.read(of)
      if (shown === undefined || !is(shown)) return false
      resolve(shown)
      return true
    }
    if (look()) return
    const stop = system.subscribe(() => {
      if (look()) stop()
    })
  })

export interface DefectGuard {
  /** Hand it to a system as `onDefect`. */
  readonly onDefect: (defect: Defect) => void
  readonly defects: readonly Defect[]
  /** Throws if there was a defect, naming each. Call it when the test has done what it does. */
  readonly check: () => void
}

/** Keeps every defect a system reports, for a test that expects none. */
export const defectGuard = (): DefectGuard => {
  const defects: Defect[] = []
  return {
    onDefect: (defect) => void defects.push(defect),
    defects,
    check: () => {
      if (defects.length === 0) return
      throw new Error(`${defects.length} defect(s): ${defects.map((defect) => defect.message).join('; ')}`)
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
