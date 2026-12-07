// The gate: a queue of steps that committed, let go from the front as the store says how far it is durable.
import type { Config, Gate, GateConfig, GateInput, GateOutput, Outcome, Output } from '../contract/index.ts'

interface Held {
  readonly commit: number
  readonly config: Config
  readonly outputs: readonly Output[]
  readonly asked: string | undefined
}

interface Cfg {
  readonly watermark: boolean
  /** How far the store has said it is durable. */
  readonly durable: number
  /** The steps held, in the order they committed. */
  readonly held: readonly Held[]
  /** Why nothing more is held, once it has halted or stopped. */
  readonly closed: { readonly kind: string; readonly because: string } | undefined
}

const open = (gate: GateConfig): Cfg => gate as unknown as Cfg
const close = (cfg: Cfg): GateConfig => Object.freeze(cfg) as unknown as GateConfig

const failure = (kind: string, because: string): Outcome => ({ ok: false, failure: { kind, message: because } })

/** A step that will never leave: each of its askers once, in the order the step names them. */
const drop = (step: Held, kind: string, because: string): GateOutput => {
  const askers: string[] = []
  const name = (asker: string): void => {
    if (!askers.includes(asker)) askers.push(asker)
  }
  if (step.asked !== undefined) name(step.asked)
  for (const output of step.outputs) if (output.kind === 'answer') name(output.to)
  return {
    kind: 'dropped',
    commit: step.commit,
    why: because,
    answers: askers.map((to) => ({ to, outcome: failure(kind, because) })),
  }
}

/** The steps at the front that are durable up to `durable`, and the rest. */
const split = (held: readonly Held[], durable: number): [readonly Held[], readonly Held[]] => {
  const first = held.findIndex((step) => step.commit > durable)
  return first === -1 ? [held, []] : [held.slice(0, first), held.slice(first)]
}

const go = (step: Held): GateOutput => ({
  kind: 'go',
  commit: step.commit,
  config: step.config,
  outputs: step.outputs,
})

const ending = (cfg: Cfg, durable: number, kind: string, because: string): [Cfg, GateOutput[]] => {
  const [leaving, rest] = split(cfg.held, durable)
  return [
    { ...cfg, durable, held: [], closed: { kind, because } },
    [...leaving.map(go), ...rest.map((step) => drop(step, kind, because))],
  ]
}

/** Why a store that kept up to `durable` is a loss, and of what: more than it held, where it had said more. */
const loss = (cfg: Cfg, durable: number, why: string): string => {
  const said =
    durable < cfg.durable
      ? `, though it had said it was durable up to ${cfg.durable}, so what the steps between asked for has left`
      : ''
  return `the store lost what was committed after ${durable}${said}: ${why}`
}

/** The gate closes on a loss: what the store kept leaves, the rest is dropped, and it is a defect and a halt. */
const lose = (cfg: Cfg, durable: number, why: string): { gate: GateConfig; outputs: readonly GateOutput[] } => {
  const because = loss(cfg, durable, why)
  const [next, outputs] = ending(cfg, durable, 'lost', because)
  return { gate: close(next), outputs: [...outputs, { kind: 'defect', message: because }, { kind: 'halt' }] }
}

const step = (gate: GateConfig, input: GateInput): { gate: GateConfig; outputs: readonly GateOutput[] } => {
  const cfg = open(gate)
  if (cfg.closed !== undefined) {
    if (input.kind === 'committed') {
      const step: Held = { commit: input.commit, config: input.config, outputs: input.outputs, asked: input.asked }
      return { gate, outputs: [drop(step, cfg.closed.kind, cfg.closed.because)] }
    }
    if (input.kind === 'durable') {
      return input.upTo > cfg.durable
        ? { gate: close({ ...cfg, durable: input.upTo }), outputs: [] }
        : { gate, outputs: [] }
    }
    // A closed gate holds nothing to drop, but a store that kept less than it had said has lost what left
    if (!(input.durable < cfg.durable)) return { gate, outputs: [] }
    const because = loss(cfg, input.durable, input.why)
    const halted = cfg.closed.kind === 'lost'
    return {
      gate: close({ ...cfg, durable: input.durable, closed: { kind: 'lost', because } }),
      outputs: [{ kind: 'defect', message: because }, ...(halted ? [] : [{ kind: 'halt' } as const])],
    }
  }
  switch (input.kind) {
    case 'committed': {
      const step: Held = { commit: input.commit, config: input.config, outputs: input.outputs, asked: input.asked }
      const leaves = !cfg.watermark || (cfg.held.length === 0 && input.commit <= cfg.durable)
      return leaves
        ? { gate, outputs: [go(step)] }
        : { gate: close({ ...cfg, held: [...cfg.held, step] }), outputs: [] }
    }
    case 'durable': {
      if (!(input.upTo > cfg.durable)) return { gate, outputs: [] }
      const [leaving, held] = split(cfg.held, input.upTo)
      return { gate: close({ ...cfg, durable: input.upTo, held }), outputs: leaving.map(go) }
    }
    case 'lost':
      return lose(cfg, input.durable, input.why)
    case 'stop': {
      // A stop that finds the store durable below what it had said is a loss, and is told as one
      if (input.durable < cfg.durable) return lose(cfg, input.durable, input.why)
      const because = `the system stopped before the store was durable past ${input.durable}: ${input.why}`
      const [next, outputs] = ending(cfg, input.durable, 'unconfirmed', because)
      return { gate: close(next), outputs }
    }
  }
}

export const gate: Gate = {
  create: ({ watermark }) => close({ watermark, durable: -Infinity, held: [], closed: undefined }),
  step,
  idle: (gate) => open(gate).held.length === 0,
}
