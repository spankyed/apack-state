// The least a host does, so that an exemplar runs as it would in apack: it does what each output asks, and hands
// back what that brings as the next input. One input at a time, a clock moved by hand, and nothing durable.
import {
  targetOf,
  type AnyEvent,
  type Config,
  type Data,
  type Def,
  type Input,
  type Kernel,
  type Outcome,
  type Output,
  type Unit,
  type Value,
} from '../contract/index.ts'

type Body = Input extends infer I ? (I extends unknown ? Omit<I, 'at'> : never) : never

export interface Host {
  readonly start: (ref: string, state: Def, given?: Data) => void
  readonly stop: (ref?: string) => void
  readonly send: <E extends AnyEvent>(to: string, event: E) => void
  /** Asks, and settles with what the ask ends with. */
  readonly ask: (to: string, name: string, args?: unknown) => Promise<Outcome>
  readonly read: (ref: string) => Value | undefined
  /** Settles once whatever was ready to go on has gone on, with what still waits left waiting. */
  readonly turn: () => Promise<void>
  /** Settles once nothing launched, acquired or released is still on its way. */
  readonly settled: () => Promise<void>
  /** Moves the clock on, expiring the timers that come due, in order. */
  readonly advance: (ms: number) => void
  /** Every output so far. */
  readonly outputs: Output[]
  readonly defects: () => string[]
  readonly idle: () => boolean
}

/** The peers a host joins: each answers what it is asked with what it gives, and one not here is unavailable. */
export type Peers = Readonly<Record<string, (name: string, args: unknown) => unknown>>

export const host = (kernel: Kernel, unit?: Unit, peers: Peers = {}): Host => {
  let config: Config = kernel.create()
  let now = 0
  let asked = 0
  const outputs: Output[] = []
  const signals = new Map<number, { aborted: boolean }>()
  const held = new Map<number, unknown>()
  const timers = new Map<number, number>()
  const askers = new Map<string, (outcome: Outcome) => void>()
  /** What each asker is handed of what the work answering it reports, where it asked to be. */
  const hearing = new Map<string, (updates: readonly unknown[]) => void>()
  const flying = new Set<Promise<void>>()

  const plainError = (thrown: unknown, seen = new Set<object>(), depth = 0): unknown => {
    if (thrown instanceof Error) {
      if (seen.has(thrown) || depth >= 16) return { name: 'Thrown', message: '[Circular]' }
      seen.add(thrown)
      try {
        const code: unknown = (thrown as { readonly code?: unknown }).code
        const cause: unknown = (thrown as { readonly cause?: unknown }).cause
        return {
          name: thrown.name,
          message: thrown.message,
          ...(typeof thrown.stack === 'string' ? { stack: thrown.stack } : {}),
          ...(typeof code === 'string' || typeof code === 'number' ? { code } : {}),
          ...(cause !== undefined ? { cause: plainError(cause, seen, depth + 1) } : {}),
        }
      } finally {
        seen.delete(thrown)
      }
    }
    if (typeof thrown !== 'function' && (typeof thrown !== 'object' || thrown === null)) return thrown
    if (typeof thrown === 'object' && thrown !== null) {
      const proto: unknown = Object.getPrototypeOf(thrown)
      if (proto === null || proto === Object.prototype || (Array.isArray(thrown) && proto === Array.prototype)) {
        return thrown
      }
    }
    return { name: 'Thrown', message: String(thrown) }
  }

  const failed = (error: unknown) =>
    ({
      ok: false,
      failure: {
        kind: 'failed',
        message: error instanceof Error ? error.message : String(error),
        error: plainError(error),
      },
    }) as const

  /** Runs `job` later, and takes what it gives or throws as an input. */
  const later = (job: () => unknown, then: (value: unknown) => Body, otherwise: (error: unknown) => Body): void => {
    const flight: Promise<void> = Promise.resolve()
      .then(job)
      .then(
        (value) => step(then(value)),
        (error: unknown) => step(otherwise(error)),
      )
      .finally(() => flying.delete(flight))
    flying.add(flight)
  }

  const act = (output: Output): void => {
    switch (output.kind) {
      case 'launch': {
        const signal = { aborted: false }
        signals.set(output.work, signal)
        later(
          () =>
            output.fn(output.input, {
              signal,
              defect: (error) =>
                void outputs.push({
                  kind: 'defect',
                  ref: output.ref,
                  message: `the work of ${output.ref} failed outside its outcome: ${error instanceof Error ? error.message : String(error)}`,
                }),
              progress: (update) => step({ kind: 'progress', work: output.work, updates: [update] }),
              ask: (to, name, args, progress) => {
                // Read once, as the system's host reads it: a peer first, then a root, each text, or the work fails
                const target = typeof to === 'string' ? to : targetOf(to)
                if (target === undefined) {
                  throw new Error(`work ${output.work}: what it asked is neither a name, a peer nor a root`)
                }
                return new Promise((resolve) => {
                  // A peer this host does not join is one nothing asks
                  if (typeof target !== 'string' && 'peer' in target) {
                    const peer = Object.hasOwn(peers, target.peer) ? peers[target.peer] : undefined
                    if (peer !== undefined) return resolve({ ok: true, value: peer(name, args) })
                    const message = `${target.peer} is a peer nothing asks`
                    return resolve({ ok: false, failure: { kind: 'unavailable', message } })
                  }
                  const from = `asker ${++asked}`
                  askers.set(from, resolve)
                  if (progress !== undefined) hearing.set(from, progress)
                  // A state an input started, asked so, is asked at its address, and answered only if one runs there
                  if (typeof target !== 'string') {
                    return step({ kind: 'ask', to: target.root, root: true, name, args, from, by: output.work })
                  }
                  step({ kind: 'ask', to: target, name, args, from, by: output.work })
                })
              },
            }),
          (value) => ({ kind: 'settled', work: output.work, outcome: { ok: true, value } }),
          (error) => ({ kind: 'settled', work: output.work, outcome: failed(error) }),
        )
        break
      }
      case 'acquire': {
        const signal = { aborted: false }
        signals.set(output.hold, signal)
        const report = (event: AnyEvent): void => step({ kind: 'reported', hold: output.hold, event })
        later(
          () => output.fn(output.input, { signal, report }),
          (value) => {
            held.set(output.hold, value)
            return { kind: 'acquired', hold: output.hold, outcome: { ok: true } }
          },
          (error) => ({ kind: 'acquired', hold: output.hold, outcome: failed(error) }),
        )
        break
      }
      case 'release':
        later(
          () => output.fn(held.get(output.hold)),
          () => ({ kind: 'released', hold: output.hold, outcome: { ok: true } }),
          (error) => ({ kind: 'released', hold: output.hold, outcome: failed(error) }),
        )
        break
      case 'abort': {
        const signal = signals.get(output.id)
        if (signal !== undefined) signal.aborted = true
        break
      }
      case 'timer':
        timers.set(output.timer, now + output.after)
        break
      case 'untimer':
        timers.delete(output.timer)
        break
      case 'answer':
        askers.get(output.to)?.(output.outcome)
        askers.delete(output.to)
        hearing.delete(output.to)
        break
      case 'progress': {
        const hear = hearing.get(output.to)
        // Heard once this step's outputs are done, as an input of its own would be
        if (hear !== undefined) void Promise.resolve().then(() => hear(output.updates))
        break
      }
      default:
        break
    }
  }

  const step = (input: Body): void => {
    const stepped = kernel.step(config, { ...input, at: now } as Input, unit)
    config = stepped.config
    outputs.push(...stepped.outputs)
    for (const output of stepped.outputs) act(output)
  }

  return {
    start: (ref, state, given) =>
      step(given === undefined ? { kind: 'start', ref, state } : { kind: 'start', ref, state, given }),
    stop: (ref) => step(ref === undefined ? { kind: 'stop' } : { kind: 'stop', ref }),
    send: (to, event) => step({ kind: 'event', to, event }),
    ask: (to, name, args) =>
      new Promise((resolve) => {
        const from = `asker ${++asked}`
        askers.set(from, resolve)
        step({ kind: 'ask', to, name, args, from })
      }),
    read: (ref) => kernel.read(config, ref),
    turn: async () => {
      for (let turns = 0; turns < 16; turns++) await Promise.resolve()
    },
    settled: async () => {
      while (flying.size > 0) await Promise.all(flying)
    },
    advance: (ms) => {
      const until = now + ms
      for (;;) {
        const due = [...timers].filter(([, at]) => at <= until).sort((a, b) => a[1] - b[1] || a[0] - b[0])[0]
        if (due === undefined) break
        timers.delete(due[0])
        now = due[1]
        step({ kind: 'expired', timer: due[0] })
      }
      now = until
    },
    outputs,
    defects: () => outputs.flatMap((output) => (output.kind === 'defect' ? [output.message] : [])),
    idle: () => kernel.idle(config),
  }
}
