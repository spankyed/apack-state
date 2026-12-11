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

  const isPlainObj = (value: object): boolean => {
    const proto: unknown = Object.getPrototypeOf(value)
    return proto === null || proto === Object.prototype || (Array.isArray(value) && proto === Array.prototype)
  }

  const isPlainAcyclic = (root: unknown): boolean => {
    if (typeof root === 'function') return false
    if (typeof root !== 'object' || root === null) return true
    try {
      if (!isPlainObj(root)) return false
      const seen = new Set<object>([root])
      const onStack = new Set<object>([root])
      const open: { readonly value: object; readonly keys: readonly PropertyKey[]; next: number }[] = [
        { value: root, keys: Reflect.ownKeys(root), next: 0 },
      ]
      while (open.length > 0) {
        const top = open[open.length - 1]!
        if (top.next === top.keys.length) {
          open.pop()
          onStack.delete(top.value)
          continue
        }
        const key = top.keys[top.next++]!
        const desc = Object.getOwnPropertyDescriptor(top.value, key)
        if (desc === undefined) continue
        if (!('value' in desc)) return false
        const inner: unknown = desc.value
        if (typeof inner === 'function') return false
        if (typeof inner !== 'object' || inner === null) continue
        if (onStack.has(inner)) return false
        if (seen.has(inner)) continue
        if (!isPlainObj(inner)) return false
        seen.add(inner)
        onStack.add(inner)
        open.push({ value: inner, keys: Reflect.ownKeys(inner), next: 0 })
      }
      return true
    } catch {
      return false
    }
  }

  const isErrorLike = (value: unknown): value is Error => {
    if (typeof value !== 'object' || value === null) return false
    try {
      if (value instanceof Error) return true
      let proto: unknown = Object.getPrototypeOf(value)
      while (typeof proto === 'object' && proto !== null) {
        const name = Object.getOwnPropertyDescriptor(proto, 'name')
        const message = Object.getOwnPropertyDescriptor(proto, 'message')
        if (
          name !== undefined &&
          'value' in name &&
          name.value === 'Error' &&
          message !== undefined &&
          'value' in message &&
          message.value === ''
        ) {
          return true
        }
        proto = Object.getPrototypeOf(proto)
      }
    } catch {
      return false
    }
    return false
  }

  const safeText = (value: unknown): string => {
    try {
      return String(value)
    } catch {
      try {
        return Object.prototype.toString.call(value)
      } catch {
        return '[unprintable]'
      }
    }
  }

  const plainError = (thrown: unknown, seen = new Set<object>(), depth = 0): unknown => {
    if (isErrorLike(thrown)) {
      if (seen.has(thrown)) return { name: 'Thrown', message: '[Circular]' }
      if (depth >= 16) return { name: 'Thrown', message: safeText(thrown) }
      seen.add(thrown)
      try {
        const readStr = (key: string, fallback: string): string => {
          try {
            const v: unknown = (thrown as unknown as Record<string, unknown>)[key]
            return typeof v === 'string' ? v : fallback
          } catch {
            return fallback
          }
        }
        let stack: string | undefined
        try {
          const s: unknown = thrown.stack
          if (typeof s === 'string') stack = s
        } catch {
          // ignore throwing stack getter
        }
        let code: string | number | undefined
        try {
          const c: unknown = (thrown as { readonly code?: unknown }).code
          if (typeof c === 'string' || typeof c === 'number') code = c
        } catch {
          // ignore throwing code getter
        }
        let hasCause = false
        let cause: unknown
        try {
          const rawCause: unknown = (thrown as { readonly cause?: unknown }).cause
          if (rawCause !== undefined) {
            hasCause = true
            cause = plainError(rawCause, seen, depth + 1)
          }
        } catch {
          // ignore throwing cause getter
        }
        return {
          name: readStr('name', 'Error'),
          message: readStr('message', ''),
          ...(stack === undefined ? {} : { stack }),
          ...(code === undefined ? {} : { code }),
          ...(hasCause ? { cause } : {}),
        }
      } finally {
        seen.delete(thrown)
      }
    }
    if (isPlainAcyclic(thrown)) return thrown
    return { name: 'Thrown', message: safeText(thrown) }
  }

  const failed = (error: unknown) => {
    const plain = plainError(error)
    let message: string
    if (isErrorLike(error)) {
      try {
        message = typeof error.message === 'string' ? error.message : safeText(error)
      } catch {
        message = safeText(error)
      }
    } else {
      message = safeText(error)
    }
    return {
      ok: false,
      failure: {
        kind: 'failed',
        message,
        error: plain,
      },
    } as const
  }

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
