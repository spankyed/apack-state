// The simulated host's ports: a store, a clock and the calls outside, each done when a schedule says. The schedule
// is `@apackdev/orderings`'s, so the same ports run under every order, under orders drawn from a seed, or under one
// order again. The store says each commit is durable late, or loses one; work lands when its lane is chosen.
import type { Schedule } from '@apackdev/orderings'
import type { Unit } from '../contract/index.ts'
import type { Calls, Clock, StepEnded, Store, StoreTold } from '../host/index.ts'

export interface Options {
  /** Whether the store says how far it is durable. Without it a step leaves as it commits. */
  readonly watermark?: boolean
  /** The commit the store loses, with every one after it. */
  readonly loses?: number
  /** Whether a timer that was taken back still expires, as one whose expiry was already on its way does. */
  readonly lateTimers?: boolean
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

/** How a case tells the simulated store to end its next step (row 2 adds schedule-driven faults). */
export type NextStepFault =
  | { readonly kind: 'aborted'; readonly why: unknown }
  | { readonly kind: 'unknown'; readonly why: unknown }
  | { readonly kind: 'throw'; readonly error: unknown }

export interface SimStore extends Store {
  /** Writes a row. In a handler it is part of the step, and taken back with a handler that fails. */
  readonly put: (key: string, value: unknown) => void
  readonly get: (key: string) => unknown
  /** The number of the last commit, with nothing counted that a step has not finished. */
  readonly count: () => number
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
  let rows = new Map<string, unknown>()
  let dirty = false
  let commit = 0
  let durable = 0
  let lost = false
  let told: StoreTold | undefined
  let nextFault: NextStepFault | undefined
  const works = new Map<number, Flown>()
  const holds = new Map<number, Kept>()
  const lanes = new Map<string, { readonly label: string }>()
  /** One lane for each thing that keeps its order: a piece of work, something held, the store. */
  const lane = (label: string): { readonly label: string } => {
    const found = lanes.get(label) ?? { label }
    lanes.set(label, found)
    return found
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
        dirty = false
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
            told?.lost(durable, `the store lost commit ${loses}`)
            return
          }
          durable = reach
          told?.durable(durable)
        }
        schedule.later(lane('store'), () => confirms(() => mine))
        schedule.later(lane('store group'), () => confirms(() => commit))
      }
      return { kind: 'committed', commit }
    },
    committed: () => commit,
    durable: () => durable,
    watch: (tell) => {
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
    flush: () => {
      durable = commit
    },
    failNext: (how) => {
      nextFault = how
    },
  }

  const clock: Clock = {
    now: () => schedule.clock.now(),
    after: (ms, run) => {
      const cancel = schedule.clock.after(ms, run)
      return options.lateTimers === true ? () => {} : cancel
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
        gave = job()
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
