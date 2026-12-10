// The simulated host's ports: a store, a clock and the calls outside, each done when a schedule says. The schedule
// is `@apackdev/orderings`'s, so the same ports run under every order, under orders drawn from a seed, or under one
// order again. The store says each commit is durable late, or loses one; work lands when its lane is chosen.
//
// Port-member fault matrix (RFC §5.2):
// - Store.step: `aborted`, `unknown`, `throw-before` (before `run(unit)`), `throw-after` (after committing rows).
// - Store.committed: `throw-committed` (read throws when armed by the schedule).
// - Store.durable: `throw-durable` (throws once armed by the schedule, e.g. on `close()`), `throw-durable-init`
//   (throws immediately on host startup).
// - Store.watch: `throw-watch` (throws when registering the watcher on host startup); watcher notifications may be
//   delivered `duplicate`, `out-of-order`, or `both` on schedule lanes.
// - Clock.now: cannot fail on a real JavaScript clock (`Date.now()` never throws; backward wall-clock jumps are
//   ordinary `Time` values covered by `host.time-never-goes-back`).
// - Clock.after: timer registration is in-process (`setTimeout` cannot fail for finite waits; `package/` chunks long
//   waits). Its failure modes are `lateTimers` (cancelled timer still fires), `duplicate-expiry` (timer callback
//   fires twice on separate lanes), and `cancel-throws` (the returned cancel function throws when called).
// - Calls: the runner itself upholds the port contract ("`job` runs once, `landed` is told once"); external jobs
//   fail by throwing synchronously or rejecting (`work-throws`, `work-rejects`, `acquire-throws`, `release-throws`),
//   each armed on its own schedule lane so every interleaving is explored and replayable.
import type { Schedule } from '@apackdev/orderings'
import type { Unit } from '../contract/index.ts'
import type { Calls, Clock, StepEnded, Store, StoreTold } from '../host/index.ts'

export type StoreStepFault = 'aborted' | 'unknown' | 'throw-before' | 'throw-after'
export type StoreMemberFault =
  | StoreStepFault
  | 'throw-committed'
  | 'throw-durable'
  | 'throw-durable-init'
  | 'throw-watch'
export type WatchFault = 'duplicate' | 'out-of-order' | 'both'
export type ClockFault = 'cancel-throws' | 'duplicate-expiry'
export type CallsFault = 'work-throws' | 'work-rejects' | 'acquire-throws' | 'release-throws'

/**
 * Schedule-driven port faults. Every armable fault schedules one task on its own lane so the schedule chooses when
 * (or whether) it fires relative to steps, work, timers and closes, with zero external randomness. When `faults` is
 * omitted, no extra lanes are scheduled and every existing schedule is unchanged.
 */
export interface Faults {
  readonly store?: readonly StoreMemberFault[]
  readonly watch?: WatchFault
  readonly clock?: readonly ClockFault[]
  readonly calls?: readonly CallsFault[]
}

export interface Options {
  /** Whether the store says how far it is durable. Without it a step leaves as it commits. */
  readonly watermark?: boolean
  /** The commit the store loses, with every one after it. */
  readonly loses?: number
  /** Whether a timer that was taken back still expires, as one whose expiry was already on its way does. */
  readonly lateTimers?: boolean
  /** Schedule-driven faults on the simulated store, clock and calls ports. */
  readonly faults?: Faults
}

/** What a piece of work did. */
export interface Flown {
  ran: boolean
  /** Whether the host has been told how it ended. */
  ended: boolean
}

/** What happened to something held. */
export interface Kept {
  acquired: boolean
  released: boolean
  /** Whether its acquire or its release is on its way. */
  owed: boolean
}

/** How a case tells the simulated store to end its next step. */
export type NextStepFault =
  | { readonly kind: 'aborted'; readonly why: unknown }
  | { readonly kind: 'unknown'; readonly why: unknown }
  | { readonly kind: 'throw'; readonly error: unknown; readonly when?: 'before' | 'after' }

export interface SimStore extends Store {
  /** Writes a row. In a handler it is part of the step, and taken back with a handler that fails. */
  readonly put: (key: string, value: unknown) => void
  readonly get: (key: string) => unknown
  /** The number of the last commit, with nothing counted that a step has not finished (never triggers faults). */
  readonly count: () => number
  /** How far the store is durable (observer helper: never triggers `Store.durable` faults). */
  readonly durableCount: () => number
  /** Makes it durable up to all it was given, as a store that is flushed as it closes is. */
  readonly flush: () => void
  /** Tells the store how its next step ends. Cleared once that step runs. */
  readonly failNext: (how: NextStepFault) => void
}

export interface Sim {
  readonly store: SimStore
  readonly clock: Clock
  readonly calls: Calls
  readonly works: ReadonlyMap<number, Flown>
  readonly holds: ReadonlyMap<number, Kept>
}

export const sim = (schedule: Schedule, options: Options = {}): Sim => {
  const watermark = options.watermark === true
  const faults = options.faults
  const storeFaults = faults?.store ?? []
  const watchFault = faults?.watch
  const clockFaults = new Set(faults?.clock ?? [])
  const callsFaults = new Set(faults?.calls ?? [])

  let rows = new Map<string, unknown>()
  let dirty = false
  let commit = 0
  let durable = 0
  let lost = false
  let told: StoreTold | undefined
  let nextFault: NextStepFault | undefined
  let committedFault: Error | undefined
  let durableFault: Error | undefined = storeFaults.includes('throw-durable-init')
    ? new Error('simulated store.durable failed on init')
    : undefined
  let watchThrow: Error | undefined = storeFaults.includes('throw-watch')
    ? new Error('simulated store.watch failed')
    : undefined
  let cancelFault: Error | undefined
  let workFault: { readonly mode: 'throw' | 'reject'; readonly error: Error } | undefined
  let acquireFault: Error | undefined
  let releaseFault: Error | undefined

  const works = new Map<number, Flown>()
  const holds = new Map<number, Kept>()
  const lanes = new Map<string, { readonly label: string }>()
  /** One lane for each thing that keeps its order: a piece of work, something held, the store. */
  const lane = (label: string): { readonly label: string } => {
    const found = lanes.get(label) ?? { label }
    lanes.set(label, found)
    return found
  }

  // Schedule each armable fault on its own lane so the schedule explores firing it at every interleaving point.
  for (const kind of storeFaults) {
    if (kind === 'aborted') {
      schedule.later(lane('fault store aborted'), () => {
        nextFault = { kind: 'aborted', why: new Error('simulated store aborted') }
      })
    } else if (kind === 'unknown') {
      schedule.later(lane('fault store unknown'), () => {
        nextFault = { kind: 'unknown', why: new Error('simulated store unknown') }
      })
    } else if (kind === 'throw-before') {
      schedule.later(lane('fault store throw-before'), () => {
        nextFault = { kind: 'throw', when: 'before', error: new Error('simulated store.step threw before commit') }
      })
    } else if (kind === 'throw-after') {
      schedule.later(lane('fault store throw-after'), () => {
        nextFault = { kind: 'throw', when: 'after', error: new Error('simulated store.step threw after commit') }
      })
    } else if (kind === 'throw-committed') {
      schedule.later(lane('fault store throw-committed'), () => {
        committedFault = new Error('simulated store.committed threw')
      })
    } else if (kind === 'throw-durable') {
      schedule.later(lane('fault store throw-durable'), () => {
        durableFault = new Error('simulated store.durable threw')
      })
    }
  }
  if (clockFaults.has('cancel-throws')) {
    schedule.later(lane('fault clock cancel-throws'), () => {
      cancelFault = new Error('simulated clock cancel threw')
    })
  }
  if (callsFaults.has('work-throws')) {
    schedule.later(lane('fault calls work-throws'), () => {
      workFault = { mode: 'throw', error: new Error('simulated work threw') }
    })
  }
  if (callsFaults.has('work-rejects')) {
    schedule.later(lane('fault calls work-rejects'), () => {
      workFault = { mode: 'reject', error: new Error('simulated work rejected') }
    })
  }
  if (callsFaults.has('acquire-throws')) {
    schedule.later(lane('fault calls acquire-throws'), () => {
      acquireFault = new Error('simulated acquire threw')
    })
  }
  if (callsFaults.has('release-throws')) {
    schedule.later(lane('fault calls release-throws'), () => {
      releaseFault = new Error('simulated release threw')
    })
  }

  const unit: Unit = (run) => {
    const [held, was] = [new Map(rows), dirty]
    try {
      return run()
    } catch (error) {
      rows = held
      dirty = was
      throw error
    }
  }

  const store: SimStore = {
    watermark,
    step: (run): StepEnded => {
      const fault = nextFault
      nextFault = undefined
      const [beforeRows, beforeDirty] = [new Map(rows), dirty]
      if (fault?.kind === 'throw' && fault.when === 'before') {
        throw fault.error
      }
      run(unit)
      if (fault !== undefined) {
        if (fault.kind === 'aborted') {
          rows = beforeRows
          dirty = beforeDirty
          return { kind: 'aborted', why: fault.why }
        }
        if (fault.kind === 'unknown') {
          dirty = false
          return { kind: 'unknown', why: fault.why }
        }
        // `throw` (default or `when: 'after'`): rows committed before throwing
        if (dirty) {
          dirty = false
          commit += 1
        }
        throw fault.error
      }
      if (!dirty) return { kind: 'committed', commit }
      dirty = false
      commit += 1
      if (watermark) {
        const mine = commit
        // A store confirms a commit by itself, or a group at once: all it was given by the time it gets to it
        const confirms = (upTo: () => number): void => {
          const reach = upTo()
          if (lost || reach <= durable) return
          const loses = options.loses
          if (loses !== undefined && loses <= reach) {
            const kept = Math.max(durable, loses - 1)
            durable = kept
            lost = true
            const why = `the store lost commit ${loses}`
            told?.lost(durable, why)
            if (watchFault === 'duplicate' || watchFault === 'both') {
              schedule.later(lane('store dup'), () => told?.lost(kept, why))
            }
            if (watchFault === 'out-of-order' || watchFault === 'both') {
              schedule.later(lane('store ooo'), () => told?.durable(kept))
            }
            return
          }
          durable = reach
          told?.durable(durable)
          if (watchFault === 'duplicate' || watchFault === 'both') {
            schedule.later(lane('store dup'), () => told?.durable(reach))
          }
          if ((watchFault === 'out-of-order' || watchFault === 'both') && reach > 1) {
            schedule.later(lane('store ooo'), () => told?.durable(reach - 1))
          }
        }
        schedule.later(lane('store'), () => confirms(() => mine))
        schedule.later(lane('store group'), () => confirms(() => commit))
      }
      return { kind: 'committed', commit }
    },
    committed: () => {
      if (committedFault !== undefined) {
        const error = committedFault
        committedFault = undefined
        throw error
      }
      return commit
    },
    durable: () => {
      if (durableFault !== undefined) {
        const error = durableFault
        durableFault = undefined
        throw error
      }
      return durable
    },
    watch: (tell) => {
      if (watchThrow !== undefined) {
        const error = watchThrow
        watchThrow = undefined
        throw error
      }
      told = tell
      return () => {
        told = undefined
      }
    },
    put: (key, value) => {
      rows.set(key, value)
      dirty = true
    },
    get: (key) => rows.get(key),
    count: () => commit,
    durableCount: () => durable,
    flush: () => {
      durable = commit
    },
    failNext: (how) => {
      nextFault = how
    },
  }

  let timerSeq = 0
  const clock: Clock = {
    now: () => schedule.clock.now(),
    after: (ms, run) => {
      const id = ++timerSeq
      const fire = (): void => {
        run()
        if (clockFaults.has('duplicate-expiry')) {
          schedule.later(lane(`timer dup ${id}`), () => run())
        }
      }
      const cancel = schedule.clock.after(ms, fire)
      return () => {
        if (options.lateTimers !== true) cancel()
        if (cancelFault !== undefined) {
          const error = cancelFault
          cancelFault = undefined
          throw error
        }
      }
    },
  }

  const calls: Calls = (what, id, job, landed) => {
    const mine = lane(what === 'work' ? `work ${id}` : `hold ${id}`)
    const flown: Flown = { ran: false, ended: false }
    if (what === 'work') works.set(id, flown)
    const kept: Kept = holds.get(id) ?? { acquired: false, released: false, owed: false }
    if (what !== 'work') {
      holds.set(id, kept)
      kept.owed = true
    }
    const lands = (how: Parameters<typeof landed>[0]): void =>
      schedule.later(mine, () => {
        flown.ended = true
        if (what === 'acquire') kept.acquired = how.ok
        if (what !== 'work') kept.owed = false
        landed(how)
      })
    schedule.later(mine, () => {
      flown.ran = true
      let gave: unknown
      try {
        if (what === 'work' && workFault !== undefined) {
          const fault = workFault
          workFault = undefined
          if (fault.mode === 'throw') throw fault.error
          gave = Promise.reject(fault.error)
        } else if (what === 'acquire' && acquireFault !== undefined) {
          const error = acquireFault
          acquireFault = undefined
          throw error
        } else if (what === 'release' && releaseFault !== undefined) {
          const error = releaseFault
          releaseFault = undefined
          kept.released = true
          throw error
        } else {
          gave = job()
        }
      } catch (error) {
        if (what === 'release') kept.released = true
        lands({ ok: false, error })
        return
      }
      if (what === 'release') kept.released = true
      void Promise.resolve(gave).then(
        (value) => lands({ ok: true, value }),
        (error: unknown) => lands({ ok: false, error }),
      )
    })
  }

  return { store, clock, calls, works, holds }
}
