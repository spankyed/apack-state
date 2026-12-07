// What a model runs a kernel in: a host, a store and a gate, small enough to visit every order its parts can land
// in. The schedule chooses when each piece of work runs and settles, when what is held is acquired and released,
// when a timer expires, and when the store says a commit is durable or lost. The host does what a runtime does and
// no more: one input at a time, an input sent while outputs leave queued behind them, and a step's outputs done
// only when the gate lets the step go.
import type { Schedule } from '@apackdev/orderings'
import type {
  AnyEvent,
  Config,
  Data,
  Def,
  GateConfig,
  GateInput,
  Input,
  Kernel,
  Limits,
  Outcome,
  Output,
  Signal,
  Value,
  WorkOutcome,
} from '../contract/index.ts'

/** An input without its time, which the world gives. */
export type Body = Input extends infer I ? (I extends unknown ? Omit<I, 'at'> : never) : never

/** One step the kernel took, or one input it took no step for. */
export interface Took {
  readonly input: Body
  readonly outputs: readonly Output[]
  /** The commit the step made, or for a step that wrote no row the commit it read at. */
  readonly commit: number
  readonly wrote: boolean
}

/** One output that left, with the commit of its step and how far the store was durable when it did. */
export interface Left {
  readonly output: Output
  readonly commit: number
  readonly durable: number
}

export interface Flight {
  readonly ref: string
  /** What the work was given. */
  readonly input: unknown
  readonly signal: { aborted: boolean }
  ran: boolean
  /** Whether the kernel has been told how it ended. */
  ended: boolean
}

export interface Held {
  readonly ref: string
  readonly signal: { aborted: boolean }
  acquired: boolean
  released: boolean
  /** Whether its acquire or its release is on its way: the kernel is still to be told how it ended. */
  owed: boolean
}

export interface Options {
  readonly limits?: Partial<Limits>
  /** Whether the store says how far it is durable. Without it a step leaves as it commits. */
  readonly watermark?: boolean
  /** The commit the store loses, with every one after it. */
  readonly loses?: number
  /** Whether a stop finds the store durable up to all it was given, as one that is flushed as it closes is. */
  readonly flushes?: boolean
}

export interface World {
  /** Hands the kernel an input: now, or once the outputs that are leaving have left. */
  readonly send: (input: Body) => void
  readonly start: (ref: string, state: Def, given?: Data, owner?: string) => void
  readonly event: (to: string, event: string | AnyEvent) => void
  readonly ask: (to: string, name: string, from: string, args?: unknown) => void
  /** Writes a row. In a handler it is part of the step, and taken back with a handler that fails. */
  readonly put: (key: string, value: unknown) => void
  /** Stops the gate, as a runtime does when its system stops. */
  readonly close: (why: string) => void
  /** What a reader sees: the configuration of the last step that left. */
  readonly read: (ref: string) => Value | undefined
  readonly snapshot: () => Readonly<Record<string, Value>>
  /** What the kernel holds, whether or not it has left. */
  readonly ahead: (ref: string) => Value | undefined
  /** Runs after every step and every input the gate is given: what must hold at each of them. */
  readonly always: (check: () => void) => void
  /** Runs for each output as it leaves, before it is done. */
  readonly leaving: (see: (left: Left) => void) => void
  readonly took: readonly Took[]
  readonly left: readonly Left[]
  readonly of: <K extends Output['kind']>(kind: K) => Extract<Output, { kind: K }>[]
  /** How each ask ended, by its asker: one outcome for each time it was ended. */
  readonly ends: ReadonlyMap<string, readonly Outcome[]>
  /** Every ask the kernel was given, by its asker. */
  readonly asked: ReadonlySet<string>
  readonly defects: readonly string[]
  readonly works: ReadonlyMap<number, Flight>
  readonly holds: ReadonlyMap<number, Held>
  /** The commits the gate dropped, each with why. */
  readonly dropped: readonly { readonly commit: number; readonly why: string }[]
  readonly commit: () => number
  readonly durable: () => number
  /** Whether the gate halted or was stopped. */
  readonly closed: () => boolean
  readonly idle: () => boolean
}

const failed = (error: unknown): { ok: false; failure: { kind: 'failed'; message: string; error: unknown } } => ({
  ok: false,
  failure: { kind: 'failed', message: error instanceof Error ? error.message : String(error), error },
})

export const world = (schedule: Schedule, kernel: Kernel, options: Options = {}): World => {
  const watermark = options.watermark === true
  let config: Config = kernel.create(options.limits === undefined ? {} : { limits: options.limits })
  let shown: Config = config
  // A store that has just been opened is durable up to what it holds, which is nothing
  let gate: GateConfig = kernel.gate.step(kernel.gate.create({ watermark }), { kind: 'durable', upTo: 0 }).gate
  let commit = 0
  let durable = 0
  let lost = false
  let closed = false
  let leaving = false
  let writes = 0
  let rows = new Map<string, unknown>()
  const waiting: (() => void)[] = []
  const took: Took[] = []
  const left: Left[] = []
  const ends = new Map<string, Outcome[]>()
  const asked = new Set<string>()
  const gone = new Set<string>()
  const askers = new Map<string, (outcome: Outcome) => void>()
  const defects: string[] = []
  const works = new Map<number, Flight>()
  const holds = new Map<number, Held>()
  const kept = new Map<number, unknown>()
  const dropped: { commit: number; why: string }[] = []
  const checks: (() => void)[] = []
  const watchers: ((left: Left) => void)[] = []
  const lanes = new Map<string, { readonly label: string }>()
  /** One lane for each thing that keeps its order: a piece of work, something held, the store. */
  const lane = (label: string): { readonly label: string } => {
    const found = lanes.get(label) ?? { label }
    lanes.set(label, found)
    return found
  }

  /** One thing at a time: what is asked for while another is under way waits for it, in the order asked. */
  const turn = (run: () => void): void => {
    if (leaving) {
      waiting.push(run)
      return
    }
    leaving = true
    try {
      run()
      for (let next = waiting.shift(); next !== undefined; next = waiting.shift()) next()
    } finally {
      leaving = false
    }
  }

  const end = (to: string, outcome: Outcome): void => {
    ends.set(to, [...(ends.get(to) ?? []), outcome])
    askers.get(to)?.(outcome)
    askers.delete(to)
  }

  /** Ends every ask the kernel was given that nothing has ended, as a runtime does once its gate is closed. */
  const giveUp = (kind: string): void => {
    for (const from of asked) {
      if (ends.has(from) || gone.has(from)) continue
      end(from, { ok: false, failure: { kind, message: `the system stopped: ${kind}` } })
    }
    for (const flight of works.values()) flight.signal.aborted = true
    for (const held of holds.values()) held.signal.aborted = true
  }

  const send = (input: Body): void => turn(() => take(input))

  const act = (output: Output): void => {
    switch (output.kind) {
      case 'launch': {
        const mine = lane(`work ${output.work}`)
        const flight: Flight = {
          ref: output.ref,
          input: output.input,
          signal: { aborted: false },
          ran: false,
          ended: false,
        }
        works.set(output.work, flight)
        const settle = (outcome: WorkOutcome) => () => {
          flight.ended = true
          send({ kind: 'settled', work: output.work, outcome })
        }
        let asks = 0
        schedule.later(mine, () => {
          flight.ran = true
          let gave: unknown
          try {
            gave = output.fn(output.input, {
              signal: flight.signal as Signal,
              progress: (update) => send({ kind: 'progress', work: output.work, updates: [update] }),
              ask: (to, name, args) =>
                new Promise((resolve) => {
                  const from = `work ${output.work} ask ${++asks}`
                  askers.set(from, resolve)
                  send({ kind: 'ask', to, name, args, from, by: output.work })
                }),
            })
          } catch (error) {
            schedule.later(mine, settle(failed(error)))
            return
          }
          void Promise.resolve(gave).then(
            (value) => schedule.later(mine, settle({ ok: true, value })),
            (error: unknown) => schedule.later(mine, settle(failed(error))),
          )
        })
        break
      }
      case 'acquire': {
        const mine = lane(`hold ${output.hold}`)
        const held: Held = {
          ref: output.ref,
          signal: { aborted: false },
          acquired: false,
          released: false,
          owed: true,
        }
        holds.set(output.hold, held)
        schedule.later(mine, () => {
          let gave: unknown
          try {
            gave = output.fn(output.input, {
              signal: held.signal as Signal,
              report: (event) => send({ kind: 'reported', hold: output.hold, event }),
            })
          } catch (error) {
            schedule.later(mine, () => {
              held.owed = false
              send({ kind: 'acquired', hold: output.hold, outcome: failed(error) })
            })
            return
          }
          kept.set(output.hold, gave)
          schedule.later(mine, () => {
            held.acquired = true
            held.owed = false
            send({ kind: 'acquired', hold: output.hold, outcome: { ok: true } })
          })
        })
        break
      }
      case 'release': {
        const held = holds.get(output.hold)
        if (held !== undefined) held.owed = true
        schedule.later(lane(`hold ${output.hold}`), () => {
          let outcome: { ok: true } | ReturnType<typeof failed> = { ok: true }
          try {
            output.fn(kept.get(output.hold))
          } catch (error) {
            outcome = failed(error)
          }
          if (held !== undefined) held.released = true
          schedule.later(lane(`hold ${output.hold}`), () => {
            if (held !== undefined) held.owed = false
            send({ kind: 'released', hold: output.hold, outcome })
          })
        })
        break
      }
      case 'abort': {
        const signal = works.get(output.id)?.signal ?? holds.get(output.id)?.signal
        if (signal !== undefined) signal.aborted = true
        break
      }
      // A timer that was taken back still expires: its expiry is on its way, and the kernel is to take none of it.
      case 'timer':
        schedule.clock.after(output.after, () => send({ kind: 'expired', timer: output.timer }))
        break
      case 'answer':
        end(output.to, output.outcome)
        break
      case 'defect':
        defects.push(output.message)
        break
      default:
        break
    }
  }

  const check = (): void => {
    for (const run of checks) run()
  }

  const into = (input: GateInput): void => {
    const stepped = kernel.gate.step(gate, input)
    gate = stepped.gate
    for (const output of stepped.outputs) {
      switch (output.kind) {
        case 'go':
          shown = output.config
          for (const one of output.outputs) {
            const leaves = { output: one, commit: output.commit, durable }
            left.push(leaves)
            for (const see of watchers) see(leaves)
            act(one)
          }
          break
        case 'dropped':
          dropped.push({ commit: output.commit, why: output.why })
          for (const answer of output.answers) end(answer.to, answer.outcome)
          break
        case 'defect':
          defects.push(output.message)
          break
        case 'halt':
          closed = true
          giveUp('lost')
          break
      }
    }
    check()
  }

  const take = (input: Body): void => {
    if (closed) return
    const before = writes
    const stepped = kernel.step(config, { ...input, at: schedule.clock.now() } as Input, (run) => {
      const [held, count] = [new Map(rows), writes]
      try {
        return run()
      } catch (error) {
        rows = held
        writes = count
        throw error
      }
    })
    const wrote = writes !== before
    if (wrote) {
      commit += 1
      if (watermark) {
        const mine = commit
        // A store confirms a commit by itself, or a group at once: all it was given by the time it gets to it
        const confirms = (upTo: () => number): void =>
          turn(() => {
            const reach = upTo()
            if (lost || reach <= durable) return
            const loses = options.loses
            if (loses !== undefined && loses <= reach) {
              const kept = Math.max(durable, loses - 1)
              if (mine < loses) {
                if (kept === durable) return
                durable = kept
                into({ kind: 'durable', upTo: durable })
                return
              }
              durable = kept
              lost = true
              into({ kind: 'lost', durable, why: `the store lost commit ${loses}` })
              return
            }
            durable = reach
            into({ kind: 'durable', upTo: durable })
          })
        schedule.later(lane('store'), () => confirms(() => mine))
        schedule.later(lane('store group'), () => confirms(() => commit))
      }
    }
    if (input.kind === 'ask') asked.add(input.from)
    if (input.kind === 'asker-gone') gone.add(input.from)
    took.push({ input, outputs: stepped.outputs, commit, wrote })
    if (stepped.config === config && stepped.outputs.length === 0) {
      check()
      return
    }
    config = stepped.config
    into({
      kind: 'committed',
      commit,
      config,
      outputs: stepped.outputs,
      ...(input.kind === 'ask' ? { asked: input.from } : {}),
    })
  }

  return {
    send,
    start: (ref, state, given, owner) =>
      send({
        kind: 'start',
        ref,
        state,
        ...(given === undefined ? {} : { given }),
        ...(owner === undefined ? {} : { owner }),
      }),
    event: (to, event) => send({ kind: 'event', to, event: typeof event === 'string' ? { type: event } : event }),
    ask: (to, name, from, args) => send({ kind: 'ask', to, name, from, args }),
    put: (key, value) => {
      rows.set(key, value)
      writes += 1
    },
    close: (why) =>
      turn(() => {
        if (closed) return
        if (options.flushes === true) durable = commit
        into({ kind: 'stop', durable, why })
        closed = true
        giveUp('unconfirmed')
      }),
    read: (ref) => kernel.read(shown, ref),
    snapshot: () => kernel.snapshot(shown),
    ahead: (ref) => kernel.read(config, ref),
    always: (run) => void checks.push(run),
    leaving: (see) => void watchers.push(see),
    took,
    left,
    of: (kind) =>
      left.flatMap(({ output }) => (output.kind === kind ? [output as Extract<Output, { kind: typeof kind }>] : [])),
    ends,
    asked,
    defects,
    works,
    holds,
    dropped,
    commit: () => commit,
    durable: () => durable,
    closed: () => closed,
    idle: () => kernel.idle(config) && kernel.gate.idle(gate),
  }
}
