// Headless causal inspector over `StepLog`, `Defect`, and `@apackdev/state/graph`.
// Pure TypeScript with zero runtime dependencies and zero Node built-ins (runs identically in Node and browsers).
// Payload-free by default; optional snapshot capture uses the kernel's frozen structural-sharing values.
//
// Within one system an edge is exact: an ask, its progress, its answer and what is done with it carry one id, as do a
// view and its updates, and everything else a step began says which step that was: a timer's expiry the step that
// armed it, what a state's work comes to the step it began in, and what work or a listener sent later the step that
// began it. Between systems nothing a log holds says which message a step took, only where it went and
// what it was called, so an edge between systems is given when one message alone could be the one, and not given
// when two could: two windows that told a backend the same thing, a broadcast a window has not caught up with. A step
// then has no edge from another system; it never has a wrong one. That rests on three things: every system that sends
// is hooked, under a name of its own; a message is taken after the step that sent it was logged, which is so of a link,
// which delivers on a later turn; and what was sent across a link arrives. An arrival that nothing sent explains turns
// its name off, which holds the first two. A tell or a broadcast that a link dropped as it closed is not known of.
import type { StateGraph } from './graph.ts'
import type { Defect, Handled, Sent, StepLog } from './kernel.ts'

export type { GraphFinding, StateGraph } from './graph.ts'
export type { Defect, Handled, Sent, StepLog } from './kernel.ts'

/** A structured defect captured by the inspector (serializable, with error reduced to text). */
export interface InspectedDefect {
  readonly seq: number
  readonly system: string
  readonly message: string
  readonly ref?: string
  readonly step?: number
  readonly error?: string
}

/** A directed causal edge connecting an earlier step's emission or operation to a later step's handling. */
export interface CausalEdge {
  /**
   * `tell` and `broadcast` are between systems. The rest are what the later step handled: within one system for all
   * of them, and between two for an `ask`, its `progress` and its `answer`.
   */
  readonly kind:
    | 'ask'
    | 'answer'
    | 'progress'
    | 'done'
    | 'view'
    | 'tell'
    | 'broadcast'
    | 'event'
    | 'result'
    | 'failure'
    | 'call'
    | 'cancel'
    | 'arm'
    | 'disarm'
    | 'expired'
    | 'poll'
  readonly fromSystem: string
  readonly fromStep: number
  readonly toSystem: string
  readonly toStep: number
  readonly opId?: number
  readonly ref: string
  /** What was handled, as the state names it. What a state's work came to is named for the state it is the work of. */
  readonly name: string
}

/** One recorded step from an attached system, enriched with correlated defects, causal parents, and optional snapshot. */
export interface InspectedStep {
  /** Global monotonic sequence across all attached systems, starting at 1. */
  readonly seq: number
  /** The system it is a step of, as it was hooked: its name, and for one hooked after another of that name, `name (2)` and so on. */
  readonly system: string
  /** Raw `StepLog` emitted by the kernel. */
  readonly log: StepLog
  /** Structured defects reported during this step or its commit flush. */
  readonly defects: readonly InspectedDefect[]
  /** Causal parent edges pointing from earlier steps (in this or another attached system) into this step. */
  readonly causes: readonly CausalEdge[]
  /** Frozen `sys.snapshot()` captured right after commit when `captureSnapshots: true` and `bind()` is active. */
  readonly snapshot?: Readonly<Record<string, unknown>>
}

/** An ask a system made or is answering, a state's own work, or a view it follows, that has not yet ended. */
export interface InFlightOp {
  readonly kind: 'ask' | 'follow' | 'work'
  readonly system: string
  readonly opId: number
  readonly startedStep: number
  readonly startedAt?: number
  readonly to: string
  readonly name: string
}

/** An ignored event, dropped/failed peer tell, or defect explaining why an action had no effect. */
export interface IgnoredEntry {
  readonly seq: number
  readonly system: string
  readonly step?: number
  readonly kind: 'event' | 'peer' | 'defect'
  readonly ref: string
  readonly name?: string
  readonly detail: string
}

/** Result of walking causal edges backward from the latest step touching a state ref (and optional field). */
export interface CausalExplanation {
  readonly ref: string
  readonly field?: string
  readonly steps: readonly InspectedStep[]
  readonly edges: readonly CausalEdge[]
  readonly text: string
}

/** Static-vs-runtime coverage overlay for one state ref against its `@apackdev/state/graph` `StateGraph`. */
export interface StateCoverage {
  readonly title: string
  /** The system the state ran in. Not there for a graph given by name that no system ran. */
  readonly system?: string
  readonly ref: string
  readonly declaredStates: readonly string[]
  readonly visitedStates: readonly string[]
  readonly unvisitedStates: readonly string[]
  readonly declaredMoves: ReadonlyArray<{
    readonly from: string
    readonly on: string
    readonly to: string
    readonly hit: boolean
  }>
  readonly observedMoves: ReadonlyArray<{ readonly from: string; readonly on: string; readonly to: string }>
  /** Observed runtime moves, initial placements (`from: ''`, `on: '(start)'`), and armed timers (`on: '(arm)'`) not covered by `graph.moves`, `graph.unknown`, `graph.initials`, `graph.arms`, or `graph.unreadArms` (indicates a static-analysis soundness hole). */
  readonly undeclaredMoves: ReadonlyArray<{ readonly from: string; readonly on: string; readonly to: string }>
  /** Observed runtime moves taken through a handler listed in `graph.unknown` (reported separately from holes). */
  readonly unknownMoves: ReadonlyArray<{ readonly from: string; readonly on: string; readonly to: string }>
  readonly defects: number
  readonly currentAt?: string
}

/** Portable, payload-free (unless `captureSnapshots` is enabled) JSON-serializable trace snapshot. */
export interface ExportedTrace {
  readonly version: 1
  readonly systems: readonly string[]
  readonly steps: readonly InspectedStep[]
  readonly defects: readonly InspectedDefect[]
  readonly inFlight: readonly InFlightOp[]
  readonly ignored: readonly IgnoredEntry[]
}

/** Versioned JSON envelope emitted by `apack-state-graph --json`. */
export interface GraphJson {
  /** Envelope schema version (always `1`). */
  readonly version: 1
  /** Analysed source files and the static `StateGraph`s discovered in each. */
  readonly files: ReadonlyArray<{
    readonly file: string
    readonly graphs: readonly StateGraph[]
  }>
}

/** Options for `createInspector`. */
export interface InspectorOptions {
  /**
   * How many steps are kept, and what everything else kept is bounded by: as many defects and ignored entries, as many
   * states' coverage, as many names under way between systems, and four times as many asks and follows. A whole number
   * of at least 1 (defaults to 500): a fraction is rounded down, and what is less, or not a number, is 1.
   */
  readonly limit?: number
  /** When true, capture `sys.snapshot()` after each committed step for any system wired via `bind()`. */
  readonly captureSnapshots?: boolean
  /**
   * Static `@apackdev/state/graph` `StateGraph`s to enforce live on every committed step and use as the default for
   * `coverage()`. Pass a `Record<string, StateGraph>` keyed by runtime ref, a `GraphJson` envelope emitted by
   * `apack-state-graph --json` (matched to running refs by exact title, unique case-insensitive title, or child-ref
   * segment), or a `(ref, system) => StateGraph | undefined` resolver; running refs with no matching graph are left
   * unchecked. Malformed records, malformed `--json` envelopes, or ambiguous title matches are refused with a `TypeError`.
   */
  readonly graphs?:
    | Readonly<Record<string, StateGraph>>
    | GraphJson
    | ((ref: string, system: string) => StateGraph | undefined)
  /**
   * Called synchronously after recording each committed step that made a move outside its configured `graphs`
   * (neither in `graph.moves` nor covered by `graph.unknown`), entered an initial state outside `graph.initials`
   * (reported with `from: ''` and `on: '(start)'`), or armed a timer that neither `graph.arms` nor `graph.unreadArms`
   * names as declared by the state it was armed in or one around it (reported with `from` the state it was in, `''` for
   * a state with no states of its own and where that is not known, `on: '(arm)'` and `to` the timer's name), once for each, in the order the step made them: a placement where
   * the log's `started[].after` puts it among the step's handled entries. All undeclared moves in the step and any forwarded `log` callback run first; a single throw is rethrown
   * as-is, and multiple throws are rethrown as an `AggregateError`.
   *
   * To fail tests on what the graphs do not declare, pass a throwing `onUndeclared`:
   * `onUndeclared: (m) => { throw new Error(m.on === '(arm)' ? \`Undeclared arm on ${m.ref}: ${m.to}\` : \`Undeclared move on ${m.ref}: ${m.from} -> ${m.to} on ${m.on}\`) }`
   * (when wired into `system()`, the kernel's `safely` guard routes a throwing `log` hook to `onDefect`, so forward
   * `onDefect: guard.onDefect` to `defectGuard()` — or subscribe `defectGuard().onDefect` to `{ kind: 'defect' }`
   * updates via `inspector.subscribe`).
   */
  readonly onUndeclared?: (move: {
    readonly system: string
    readonly step: number
    readonly ref: string
    readonly title: string
    readonly from: string
    readonly on: string
    readonly to: string
  }) => void
}

/** Optional downstream callbacks forwarded when wiring `inspector.hooks(...)` into `system(...)`. */
export interface HookForward {
  readonly log?: (step: StepLog) => void
  readonly onDefect?: (defect: Defect) => void
}

/** Host callbacks returned by `inspector.hooks(...)`, ready to spread into `system({ side, ... })`. */
export interface InspectorHooks {
  readonly log: (step: StepLog) => void
  readonly onDefect: (defect: Defect) => void
}

/** Filter options for `inspector.format(...)`. */
export interface FormatOptions {
  /** Only include the last `N` steps: a fraction is rounded down, and what is less than 0, or not a number, is 0. */
  readonly last?: number
  /** Only include steps from this attached system name. */
  readonly system?: string
  /** Only include steps that handled, changed, or sent to this state ref. */
  readonly ref?: string
}

/** Notification emitted to `inspector.subscribe(...)` listeners. */
export type InspectorUpdate =
  | { readonly kind: 'step'; readonly step: InspectedStep }
  | { readonly kind: 'defect'; readonly defect: InspectedDefect }

/** Unified multi-system causal inspector built over `StepLog`, `Defect`, and `StateGraph`. */
export interface Inspector {
  /**
   * Returns `{ log, onDefect }` hooks to spread into `system({ side, ...inspector.hooks('backend') })`. Called once
   * for each system: a second call under a name is another system, whose steps count from 1 again, and it is
   * recorded as `name (2)`, so no two steps are told by one name and number.
   */
  hooks(systemName: string, forward?: HookForward): InspectorHooks
  /** Binds a running `System` (or snapshot provider) under `systemName` for live `snapshots()` and optional per-step snapshot capture. */
  bind(systemName: string, sys: { snapshot(): Record<string, unknown> }): () => void
  /** All retained steps across attached systems, in global causal arrival order, as they stand when read. */
  readonly steps: readonly InspectedStep[]
  /** All recorded defects across attached systems, as they stand when read. */
  readonly defects: readonly InspectedDefect[]
  /** All causal edges linking retained steps, as they stand when read. */
  readonly edges: readonly CausalEdge[]
  /**
   * Walks backward from the latest step touching `ref` (and optional `field`) to its root cause(s). Two systems may
   * each run a state under one ref, as a feature's system and its surface do: `system` says which is meant.
   */
  explain(ref: string, options?: { readonly field?: string; readonly system?: string }): CausalExplanation
  /** Every ask, own work, and follow under way across attached systems: an ask is under way where it was made and where it is being answered. */
  inFlight(): readonly InFlightOp[]
  /** Every ignored event, dropped/failed peer tell, and defect (optionally filtered to `ref`). */
  whyIgnored(ref?: string): readonly IgnoredEntry[]
  /**
   * Overlays observed runtime transitions and defects onto static `@apackdev/state/graph` `StateGraph`s: one overlay
   * for each system that ran a state under a ref a graph is given for, since two systems may each run one. Defaults
   * to the `graphs` passed to `createInspector`, if any.
   */
  coverage(
    graphs?:
      | Readonly<Record<string, StateGraph>>
      | GraphJson
      | ((ref: string, system: string) => StateGraph | undefined),
  ): readonly StateCoverage[]
  /** Current `snapshot()` of every bound `System`, keyed by attached system name. */
  snapshots(): Readonly<Record<string, Record<string, unknown>>>
  /** Formats steps, defects, and causal links into a compact human- and agent-readable timeline. */
  format(options?: FormatOptions): string
  /** Exports a portable JSON-serializable trace snapshot. */
  export(): ExportedTrace
  /** Subscribes to live step and defect updates; returns an unsubscribe function. */
  subscribe(listener: (update: InspectorUpdate) => void): () => void
  /** Clears all recorded steps, defects, edges, ignored entries, and in-flight tracking. */
  clear(): void
}

/** Something a step sent to another system: which step, and for an ask or its answer, which one. */
interface Pending {
  readonly system: string
  readonly step: number
  readonly opId: number | undefined
  /** Its asker gave it up after it left, so it may never be taken. */
  cancelled?: true
}

/** What windows have sent a backend under one name and it has not yet taken, oldest first. */
interface Pool {
  entries: Pending[]
  /** How many of what is to be taken next cannot be told apart, and so are given no edge. */
  blind: number
}

/** What a backend has broadcast under one name: the last steps that did, and how far each system has taken them. */
interface Shouts {
  /** How many there have been. */
  sent: number
  /** The step that made each of the last of them, by how many there had been before it. */
  readonly last: Map<number, Pending>
  readonly heard: Map<string, { upTo: number; unsure: number }>
}

/** What one state in one system was seen to be in, and the moves and arms it was seen to make. */
interface Seen {
  readonly system: string
  readonly ref: string
  readonly states: Set<string>
  readonly initials: string[]
  readonly moves: Array<{ readonly from: string; readonly on: string; readonly to: string }>
  readonly arms: Array<{ readonly from: string | undefined; readonly to: string }>
}

/** An ask or a follow one system has under way, or has finished and may still hear of. */
interface Op {
  readonly flight: InFlightOp
  open: boolean
  /** Taken here from a link: nothing is done with its answer here. */
  readonly across?: true
  /** The step its answer was handled in. */
  answered?: number
  /** For one taken here: the ask in another system that it is. */
  readonly asker?: Pending
  /** For one sent from here: what was sent, which another system may be still to take. */
  readonly sent?: Pending
  /** For one sent from here: the step in another system that answered it. */
  reply?: Pending
  /**
   * For one sent from here: the step in another system that said something of it and has not been heard here yet,
   * and whether more have said something since, which may or may not be heard with it.
   */
  said?: { readonly first: Pending; more: boolean }
  /** For one sent from here: which step said what is heard next can no longer be told. */
  deaf?: true
}

const errorText = (error: unknown): string => {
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

/** A count someone gave: the whole number at or below it, no less than `least`, and `least` for what is not a number. */
const countOf = (given: number, least: number): number =>
  Number.isNaN(given) ? least : Math.max(least, Math.floor(given))

const stepTouchesRef = (step: InspectedStep, ref: string): boolean =>
  Object.hasOwn(step.log.changed, ref) ||
  step.log.handled.some((h) => h.ref === ref) ||
  step.log.sent.some((s) => s.to === ref)

/** What began a move, as `@apackdev/state/graph` names it in a `StateGraph`'s moves. */
const graphTriggerOf = (h: Handled): string => {
  switch (h.kind) {
    case 'done':
      return `${h.name} (done)`
    case 'progress':
      return `${h.name} (progress)`
    case 'view':
      return `${h.name} (updated)`
    case 'expired':
      return `${h.name} (expired)`
    case 'result':
      return '(its work ends)'
    case 'failure':
      return '(its work fails)'
    case 'ask':
    case 'answer':
      return `${h.name} (answering)`
    default:
      return `${h.name}`
  }
}

/** Whether an observed origin `obsFrom` matches a declared handler location `declaredFrom`. */
const matchesFrom = (obsFrom: string, declaredFrom: string): boolean =>
  declaredFrom === 'anywhere' ||
  (obsFrom !== '' && (obsFrom === declaredFrom || obsFrom.startsWith(`${declaredFrom}.`)))

/**
 * Whether a graph says a state at `at` may arm the timer it calls `name`: the kernel arms the timer declared by the
 * state it was made in or an enclosing state (`in: ''` for the root state, or any prefix of `at`; ancestor/descendant
 * timer shadowing is refused by the type system and kernel, so at most one scope on the path declares `name`). Where
 * the state is not known to be anywhere, `at` is `undefined` and every state the graph names may be the one.
 */
const armsTimer = (graph: StateGraph, name: string, at: string | undefined): boolean => {
  const around = at === undefined ? graph.states : at.split('.').map((_, i, parts) => parts.slice(0, i + 1).join('.'))
  const scopes = new Set(['', ...around])
  const matches = (entry: { readonly name: string; readonly in: string }): boolean =>
    entry.name === name && scopes.has(entry.in)
  return graph.arms.some(matches) || graph.unreadArms.some(matches)
}

/** Whether an observed settled state `obsTo` matches a declared target `target` via compound `initials`. */
const matchesTarget = (obsTo: string, target: string, initials: StateGraph['initials']): boolean => {
  if (obsTo === target) return true
  if (!Object.hasOwn(initials, target)) return false
  const init = initials[target]!
  if (init === 'any') {
    const child = obsTo.slice(target.length + 1).split('.')[0]!
    if (!child) return false
    return matchesTarget(obsTo, `${target}.${child}`, initials)
  }
  return init.some((child) => matchesTarget(obsTo, `${target}.${child}`, initials))
}

/** Whether an observed initial placement `obsAt` matches declared root and nested `initials`. */
const matchesInitial = (obsAt: string, initials: StateGraph['initials']): boolean => {
  if (!Object.hasOwn(initials, '')) return true
  const root = initials['']!
  if (root === 'any') {
    const child = obsAt.split('.')[0]!
    if (!child) return false
    return matchesTarget(obsAt, child, initials)
  }
  return !root.length || root.some((child) => matchesTarget(obsAt, child, initials))
}

interface ObservedMove {
  readonly from: string
  readonly on: string
  readonly to: string
}

interface UndeclaredMove {
  readonly system: string
  readonly step: number
  readonly ref: string
  readonly title: string
  readonly from: string
  readonly on: string
  readonly to: string
}

type GraphsInput =
  | Readonly<Record<string, StateGraph>>
  | GraphJson
  | ((ref: string, system: string) => StateGraph | undefined)

interface ResolvedGraphs {
  readonly resolve: (ref: string, system: string) => StateGraph | undefined
  readonly entries: readonly (readonly [string, StateGraph])[]
}

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)
const isNames = (value: unknown): boolean => Array.isArray(value) && value.every((name) => typeof name === 'string')

const isArmEntry = (value: unknown): boolean =>
  isObject(value) &&
  typeof value.name === 'string' &&
  typeof value.in === 'string' &&
  (value.kind === 'single' || value.kind === 'each') &&
  typeof value.after === 'string' &&
  (value.whenArmed === 'restart' || value.whenArmed === 'ignore')
const isUnreadArmEntry = (value: unknown): boolean =>
  isObject(value) && typeof value.name === 'string' && typeof value.in === 'string'

const isJsonEnvelope = (value: Record<string, unknown>): boolean =>
  Object.hasOwn(value, 'version') && Object.hasOwn(value, 'files') && Array.isArray(value.files)

/**
 * What keeps a value from being a graph the inspector can hold a state to, or `undefined` when nothing does: the parts
 * a step is checked against and coverage is drawn from.
 */
const notAGraph = (value: unknown): string | undefined => {
  if (!isObject(value)) return 'it is not an object'
  if (isJsonEnvelope(value))
    return "it is apack-state-graph's --json output ({ version, files }), not a single StateGraph: pass it directly as graphs, not as one entry"
  if (typeof value.title !== 'string') return 'its title is not a string'
  if (!isNames(value.states)) return 'its states are not a list of names'
  if (!isObject(value.initials) || !Object.values(value.initials).every((each) => each === 'any' || isNames(each)))
    return "its initials are not each a list of names or 'any'"
  if (
    !Array.isArray(value.moves) ||
    !value.moves.every(
      (move) => isObject(move) && typeof move.from === 'string' && typeof move.on === 'string' && isNames(move.to),
    )
  )
    return 'its moves are not each { from, on, to: [names] }'
  if (!Array.isArray(value.arms) || !value.arms.every(isArmEntry))
    return 'its arms are not each { name, in, kind, after, whenArmed }'
  if (!Array.isArray(value.unreadArms) || !value.unreadArms.every(isUnreadArmEntry))
    return 'its unreadArms are not each { name, in }'
  if (
    !Array.isArray(value.unknown) ||
    !value.unknown.every((each) => isObject(each) && typeof each.from === 'string' && typeof each.on === 'string')
  )
    return 'its unknown are not each { from, on }'
  return undefined
}

const indexGraph = (map: Map<string, StateGraph[]>, key: string, graph: StateGraph): void => {
  const list = map.get(key)
  if (list) list.push(graph)
  else map.set(key, [graph])
}

const parseGraphJson = (version: unknown, files: readonly unknown[]): ResolvedGraphs => {
  if (version !== 1) throw new TypeError(`graphs has unsupported --json version ${String(version)}: expected 1`)
  const byTitle = new Map<string, StateGraph[]>()
  const byLower = new Map<string, StateGraph[]>()
  for (let i = 0; i < files.length; i++) {
    const entry = files[i]
    if (!isObject(entry)) throw new TypeError(`graphs.files[${i}] is not an object`)
    const file = entry.file
    const list = entry.graphs
    if (typeof file !== 'string') throw new TypeError(`graphs.files[${i}].file is not a string`)
    if (!Array.isArray(list)) throw new TypeError(`graphs.files[${i}].graphs is not a list`)
    for (let j = 0; j < list.length; j++) {
      const graph = list[j]
      const why = notAGraph(graph)
      if (why) throw new TypeError(`graphs.files[${i}].graphs[${j}] is not a StateGraph: ${why}`)
      const valid = graph as StateGraph
      indexGraph(byTitle, valid.title, valid)
      indexGraph(byLower, valid.title.toLowerCase(), valid)
    }
  }
  const pick = (name: string, ref: string): StateGraph | undefined => {
    const exact = byTitle.get(name)
    if (exact) {
      if (exact.length === 1) return exact[0]
      throw new TypeError(
        `graphs matches ${exact.length} graphs titled '${name}' for ref '${ref}': pass a Record<string, StateGraph> or resolver to disambiguate`,
      )
    }
    const lower = byLower.get(name.toLowerCase())
    if (lower) {
      if (lower.length === 1) return lower[0]
      throw new TypeError(
        `graphs matches ${lower.length} graphs for ref '${ref}' (case-insensitive '${name}'): pass a Record<string, StateGraph> or resolver to disambiguate`,
      )
    }
    return undefined
  }
  return {
    resolve: (ref) => {
      const direct = pick(ref, ref)
      if (direct) return direct
      const slash = ref.lastIndexOf('/')
      if (slash < 0) return undefined
      const tail = ref.slice(slash + 1)
      const colon = tail.indexOf(':')
      return pick(colon < 0 ? tail : tail.slice(0, colon), ref)
    },
    entries: [],
  }
}

const makeGraphResolver = (graphs: GraphsInput): ResolvedGraphs => {
  if (typeof graphs === 'function') {
    return {
      resolve: (ref, system) => {
        const value = graphs(ref, system)
        if (value === undefined) return undefined
        const why = notAGraph(value)
        if (why) throw new TypeError(`graphs(${ref}, ${system}) is not a StateGraph: ${why}`)
        return value
      },
      entries: [],
    }
  }
  if (!isObject(graphs) || graphs instanceof Map || graphs instanceof Set) {
    throw new TypeError(
      'graphs must be a Record<string, StateGraph>, a GraphJson envelope, or a (ref, system) => StateGraph | undefined resolver, not an array, Map, Set, or primitive',
    )
  }
  // A value a step is checked against is checked here, or the step's log hook throws on it and the step is not kept.
  // Each is read once, so the value checked is the value kept, whatever reading it again would give.
  const given: Readonly<Record<string, unknown>> = graphs as Readonly<Record<string, unknown>>
  const read = Object.entries(given)
  const byRef = new Map<string, unknown>(read)
  if (byRef.has('version') && Array.isArray(byRef.get('files'))) {
    return parseGraphJson(byRef.get('version'), byRef.get('files') as readonly unknown[])
  }
  for (const [key, value] of byRef) {
    const why = notAGraph(value)
    if (why) throw new TypeError(`graphs.${key} is not a StateGraph: ${why}`)
  }
  const checked = byRef as Map<string, StateGraph>
  return {
    resolve: (ref) => checked.get(ref),
    entries: [...checked],
  }
}

/** Whether an observed move matches one declared `(from, on, to)` edge of `graph`. */
const matchesDeclaredMove = (
  obs: ObservedMove,
  from: string,
  on: string,
  to: string,
  initials: StateGraph['initials'],
): boolean => obs.on === on && matchesFrom(obs.from, from) && matchesTarget(obs.to, to, initials)

/** Classifies an observed move against a static `StateGraph`: `undefined` when declared, else `'unknown'` or `'undeclared'`. */
const classifyMove = (obs: ObservedMove, graph: StateGraph): 'unknown' | 'undeclared' | undefined => {
  if (graph.moves.some((m) => m.to.some((to) => matchesDeclaredMove(obs, m.from, m.on, to, graph.initials))))
    return undefined
  if (graph.unknown.some((u) => obs.on === u.on && matchesFrom(obs.from, u.from))) return 'unknown'
  return 'undeclared'
}

const formatHandled = (h: Handled): string => {
  const parts = [h.kind, h.ref, h.name]
  if (h.key !== undefined) parts.push(`[${h.key}]`)
  if (h.id !== undefined) parts.push(`#${h.id}`)
  if (h.own) parts.push('(own)')
  if (h.across) parts.push(`(from ${h.across === 'window' ? 'a window' : 'the backend'})`)
  if (h.ignored) parts.push('(ignored)')
  return parts.join(' ')
}

const formatSent = (s: Sent): string => {
  const parts = [s.kind, `-> ${s.to}`, s.name]
  if (s.id !== undefined) parts.push(`#${s.id}`)
  if (s.outcome) parts.push(`[${s.outcome}]`)
  return parts.join(' ')
}

/** Formats a list of `InspectedStep`s into a concise causal timeline string. */
export function formatCausalTrace(steps: readonly InspectedStep[], defects: readonly InspectedDefect[] = []): string {
  if (!steps.length && !defects.length) return '(no steps recorded)'
  const lines: string[] = []
  const attachedDefectSeqs = new Set<number>()
  for (const step of steps) {
    const time = step.log.now === undefined ? '' : ` @ ${step.log.now}ms`
    const causeNote = step.causes.length
      ? `  ← ${step.causes.map((c) => `${c.fromSystem}#${c.fromStep} (${c.kind}${c.opId === undefined ? '' : `#${c.opId}`})`).join(', ')}`
      : ''
    lines.push(`${step.system}#${step.log.number} [${step.log.status}${time}]${causeNote}`)
    for (const h of step.log.handled) lines.push(`  ◀ ${formatHandled(h)}`)
    for (const [ref, change] of Object.entries(step.log.changed)) {
      const bits: string[] = []
      if (change.moved) bits.push(`at=${change.at}`)
      if (change.fields.length) bits.push(`fields=[${change.fields.join(', ')}]`)
      if (change.pending) bits.push('pending')
      if (change.armed) bits.push('armed')
      if (bits.length) lines.push(`  Δ ${ref}: ${bits.join(', ')}`)
    }
    for (const s of step.log.sent) lines.push(`  ▶ ${formatSent(s)}`)
    for (const d of step.defects) {
      attachedDefectSeqs.add(d.seq)
      lines.push(`  ⚠ DEFECT${d.ref ? ` (${d.ref})` : ''}: ${d.message}`)
    }
  }
  for (const d of defects) {
    if (attachedDefectSeqs.has(d.seq)) continue
    lines.push(
      `${d.system}${d.step === undefined ? '' : `#${d.step}`} ⚠ DEFECT${d.ref ? ` (${d.ref})` : ''}: ${d.message}`,
    )
  }
  return lines.join('\n')
}

/**
 * Creates a unified causal inspector across one or more `apack-state` systems.
 * Spread `inspector.hooks(name)` into `system({ side, ... })` to capture steps, defects, ignored events,
 * in-flight async operations, and cross-system causal edges with zero payload logging.
 */
export function createInspector(options: InspectorOptions = {}): Inspector {
  const limit = countOf(options.limit ?? 500, 1)
  const captureSnapshots = options.captureSnapshots ?? false
  const configuredGraphs = options.graphs !== undefined ? makeGraphResolver(options.graphs) : undefined
  const onUndeclared = options.onUndeclared

  let seq = 0
  let droppedSeq = 0
  const systems = new Set<string>()
  const bound = new Map<string, { snapshot(): Record<string, unknown> }>()
  const steps: InspectedStep[] = []
  const defects: InspectedDefect[] = []
  const liveDefects = new WeakSet<InspectedDefect>()
  const edges: CausalEdge[] = []
  const ignored: IgnoredEntry[] = []
  const listeners = new Set<(update: InspectorUpdate) => void>()

  /** Defects reported during a step before its `log(step)` callback fires, by `${system}#${step}`. */
  const pendingDefects = new Map<string, InspectedDefect[]>()
  /** Every ask and follow not yet over, and each ask that is over until what is done with it is heard, by `${system}\0${opId}`. */
  const ops = new Map<string, Op>()
  /** What windows have told and asked a backend and it has not taken, by `${ref}\0${name}`. Once overflowed, no edges are guessed. */
  type Channel = { readonly map: Map<string, Pool>; overflowed: boolean }
  const tells: Channel = { map: new Map(), overflowed: false }
  const asks: Channel = { map: new Map(), overflowed: false }
  /** What a backend has broadcast, by `${ref}\0${name}`. Once overflowed, no broadcast edges are guessed. */
  const shouts = new Map<string, Shouts>()
  let shoutsOverflowed = false
  /** Where each state with states of its own is, by `${system}\0${ref}`, to tell where a move was from; preserved across `clear()`. */
  const lastAt = new Map<string, string>()
  /** Which stateful refs are currently running, by `${system}\0${ref}`; preserved across `clear()`. */
  const knownRunning = new Set<string>()
  /** What each state was seen to be in and to do, by `${system}\0${ref}`. */
  const seen = new Map<string, Seen>()
  /** How many systems have been hooked under each name. */
  const hooked = new Map<string, number>()
  /** The name each system was hooked under, by what it is recorded as. */
  const namedFor = new Map<string, string>()

  /** Holds a map to so many entries, the oldest going first. */
  const capMap = <K, V>(map: Map<K, V>, max: number): void => {
    for (const oldest of map.keys()) {
      if (map.size <= max) break
      map.delete(oldest)
    }
  }
  /** Bounds `ops` while preferring to evict already-closed asks (which may never emit `done`) over live in-flight ops. */
  const capOps = (max: number): void => {
    for (const [key, op] of ops) {
      if (ops.size <= max) break
      if (!op.open) ops.delete(key)
    }
    capMap(ops, max)
  }
  /** What a map holds under a key, made if it is not there, and the newest in the map again. */
  const touch = <V>(map: Map<string, V>, key: string, make: () => V, max: number): V => {
    const value = map.get(key) ?? make()
    map.delete(key)
    map.set(key, value)
    capMap(map, max)
    return value
  }

  const pushBounded = <T>(list: T[], item: T): void => {
    list.push(item)
    if (list.length > limit) list.shift()
  }

  const emit = (update: InspectorUpdate): void => {
    for (const listener of [...listeners]) {
      try {
        listener(update)
      } catch {}
    }
  }

  /** A pool is kept only while it holds something: one that holds nothing is as one never made. Overflowing `limit` blinds the channel rather than evicting in-flight/poisoned names. */
  const keep = (ch: Channel, key: string, pool: Pool): void => {
    ch.map.delete(key)
    if (!pool.entries.length && !pool.blind) return
    ch.map.set(key, pool)
    if (ch.map.size > limit) {
      ch.overflowed = true
      ch.map.clear()
    }
  }
  /** Something was sent under a name. More of them than are kept cannot be told apart, and none of those is given an edge. */
  const leave = (ch: Channel, key: string, pending: Pending): void => {
    if (ch.overflowed) return
    const pool = ch.map.get(key) ?? { entries: [], blind: 0 }
    if (pool.blind) pool.blind++
    else if (pool.entries.push(pending) > limit) {
      pool.blind = pool.entries.length
      pool.entries = []
    }
    keep(ch, key, pool)
  }
  /**
   * Something sent under a name was taken: which, if only one could be. It is the oldest, where all that is waiting
   * is one system's, since a link keeps the order of what one system sends; two systems' are in no order, and one
   * given up behind which others wait may never come. Then none of what is waiting is told apart. Taken with nothing
   * waiting, it was sent by what is not inspected, or before its sender's step was logged, and the name is never
   * trusted again.
   */
  const arrive = (ch: Channel, key: string): Pending | undefined => {
    const pool = ch.map.get(key) ?? { entries: [], blind: 0 }
    const [first] = pool.entries
    let found: Pending | undefined
    if (pool.blind) pool.blind--
    else if (!first) pool.blind = Infinity
    else if (
      pool.entries.every((each) => each.system === first.system) &&
      !(first.cancelled && pool.entries.length > 1)
    )
      found = pool.entries.shift()
    else {
      pool.blind = pool.entries.length - 1
      pool.entries = []
    }
    keep(ch, key, pool)
    return found
  }
  /**
   * A broadcast was taken by a system: from which step, if only one could be. Every window joined to the backend is
   * sent each broadcast, in order, but which windows were joined when is in no log: so only when a system has
   * exactly one it has not taken is that the one. With more, none is told apart until it has taken as many as there
   * were, which a window that missed one never does. Taken with none waiting, it is not from what is inspected, and
   * what this system takes under the name is never trusted again.
   */
  const blindShouts = (): undefined => {
    shoutsOverflowed = true
    shouts.clear()
    return undefined
  }
  const shoutsOf = (key: string): Shouts | undefined => {
    if (shoutsOverflowed) return undefined
    const existing = shouts.get(key)
    if (existing) return existing
    if (shouts.size >= limit) return blindShouts()
    const created: Shouts = { sent: 0, last: new Map(), heard: new Map() }
    shouts.set(key, created)
    return created
  }
  const hear = (key: string, system: string): Pending | undefined => {
    const all = shoutsOf(key)
    if (!all) return undefined
    const mine = all.heard.get(system) ?? { upTo: 0, unsure: 0 }
    all.heard.set(system, mine)
    if (all.heard.size > limit) return blindShouts()
    const waiting = all.sent - mine.upTo
    if (waiting === 1 && !mine.unsure) return all.last.get(mine.upTo++)
    mine.unsure = waiting ? mine.unsure + 1 : Infinity
    if (mine.unsure === waiting) {
      mine.upTo = all.sent
      mine.unsure = 0
    }
    return undefined
  }

  const recordStep = (systemName: string, log: StepLog, forwardLog?: (step: StepLog) => void): void => {
    const stepSeq = ++seq
    const stepKey = `${systemName}#${log.number}`
    const stepDefects = pendingDefects.get(stepKey) ?? []
    pendingDefects.delete(stepKey)

    const causes: CausalEdge[] = []
    const cause = (kind: CausalEdge['kind'], from: Pending, to: Handled): void => {
      const edge: CausalEdge = {
        kind,
        fromSystem: from.system,
        fromStep: from.step,
        toSystem: systemName,
        toStep: log.number,
        ...(from.opId === undefined ? {} : { opId: from.opId }),
        ref: to.ref,
        name: to.name!,
      }
      causes.push(edge)
      // An edge is kept beside the steps while the step it is from is: the step it leads to always says what it came of.
      if (steps.some((step) => step.system === from.system && step.log.number === from.step)) edges.push(edge)
    }
    const begin = (
      kind: InFlightOp['kind'],
      opId: number,
      to: string,
      name: string,
      more: Pick<Op, 'across' | 'asker' | 'sent'> = {},
    ): void => {
      const flight: InFlightOp = {
        kind,
        system: systemName,
        opId,
        startedStep: log.number,
        ...(log.now === undefined ? {} : { startedAt: log.now }),
        to,
        name,
      }
      ops.set(`${systemName}\0${opId}`, { flight, open: true, ...more })
      capOps(limit * 4)
    }

    // 1. What the step handled: an event nothing took, and what each thing it took came of.
    for (const h of log.handled) {
      const key = `${h.ref}\0${h.name}`
      // What an earlier step of this system led to, where no id says so.
      if (h.since !== undefined)
        cause(h.kind as CausalEdge['kind'], { system: systemName, step: h.since, opId: undefined }, h)
      if (h.kind === 'event') {
        if (h.ignored) {
          pushBounded(ignored, {
            seq: stepSeq,
            system: systemName,
            step: log.number,
            kind: 'event',
            ref: h.ref,
            name: h.name!,
            detail:
              h.ignored === 'internal'
                ? `${h.ref} was sent ${h.name} from outside, which only it raises: ignored`
                : `${h.ref} ignored ${h.name}`,
          })
        }
        const sent =
          h.across === 'window' ? arrive(tells, key) : h.across === 'backend' ? hear(key, systemName) : undefined
        if (sent) cause(h.across === 'window' ? 'tell' : 'broadcast', sent, h)
        continue
      }
      const opKey = `${systemName}\0${h.id}`
      if (h.kind === 'ask') {
        const asker = h.across ? arrive(asks, key) : undefined
        begin('ask', h.id!, h.ref, h.name!, {
          ...(h.across ? { across: true as const } : {}),
          ...(asker ? { asker } : {}),
        })
        if (asker) cause('ask', asker, h)
        continue
      }
      const op = ops.get(opKey)
      if (!op) continue
      // What is done with an answer follows the step that answered; everything before follows the step it began in.
      cause(
        h.kind as CausalEdge['kind'],
        { system: systemName, step: op.answered ?? op.flight.startedStep, opId: h.id },
        h,
      )
      // What is heard is a list of what was said, oldest first: the oldest not yet heard is surely in it. Whether a
      // later one is, nothing in a log says, so with more than one waiting none after the first is told apart again.
      if (h.kind === 'progress' && op.said) {
        cause('progress', op.said.first, h)
        if (op.said.more) op.deaf = true
        op.said = undefined
      }
      if (h.kind === 'answer') {
        op.answered = log.number
        if (op.reply) cause('answer', op.reply, h)
        // Answered by no step that is known, as when its link ended: if it is still waiting to be taken, it may never be.
        else if (op.sent) op.sent.cancelled = true
      }
      if (h.kind === 'done') ops.delete(opKey)
    }

    // 2. What the step sent: what begins, what ends, and what another system may take.
    // An ask given up in the step that made it never left.
    const neverLeft = new Set(log.sent.filter((s) => s.kind === 'cancelled').map((s) => s.id))
    for (const s of log.sent) {
      const key = `${s.to}\0${s.name}`
      const opKey = `${systemName}\0${s.id}`
      const sent: Pending = { system: systemName, step: log.number, opId: s.id }
      if (s.kind === 'ask') {
        if (neverLeft.has(s.id)) continue
        begin('ask', s.id!, s.to!, s.name!, { sent })
        leave(asks, key, sent)
      } else if (s.kind === 'work') {
        begin('work', s.id!, s.to!, s.name!)
      } else if (s.kind === 'follow') {
        begin('follow', s.id!, s.to!, s.name!)
      } else if (s.kind === 'unfollow') {
        ops.delete(opKey)
      } else if (s.kind === 'cancelled') {
        // Given up after it left, it may still be taken, and may not.
        const sent = ops.get(opKey)?.sent
        if (sent) sent.cancelled = true
        ops.delete(opKey)
      } else if (s.kind === 'answer' || s.kind === 'abandoned') {
        const op = ops.get(opKey)
        if (!op) continue
        op.open = false
        const asking = op.asker && ops.get(`${op.asker.system}\0${op.asker.opId}`)
        if (asking?.open) asking.reply = sent
        // Nothing more is heard here of an ask that came across a link. One made here is kept for what is done with it.
        if (op.across) ops.delete(opKey)
      } else if (s.kind === 'progress') {
        // What an ask taken from a link says is heard where it was asked.
        const asker = ops.get(opKey)?.asker
        const asking = asker && ops.get(`${asker.system}\0${asker.opId}`)
        if (asking?.open && !asking.deaf) {
          if (asking.said) asking.said.more = true
          else asking.said = { first: sent, more: false }
        }
      } else if (s.kind === 'tell') {
        leave(tells, key, sent)
      } else if (s.kind === 'broadcast') {
        const all = shoutsOf(key)
        if (all) {
          all.last.set(all.sent++, sent)
          capMap(all.last, limit)
        }
      } else if (s.outcome) {
        // What is left that says how it ended is a tell to a peer, and it says so only when it was dropped or failed.
        pushBounded(ignored, {
          seq: stepSeq,
          system: systemName,
          step: log.number,
          kind: 'peer',
          ref: s.to!,
          name: s.name!,
          detail: `peer ${s.to} ${s.name} ${s.outcome}`,
        })
      }
    }

    // A step whose rows could not be kept stops its system. What was under way is said to end as its states do, as
    // in any step; that they ended is not said, since nothing of the step was kept, and they are nowhere now.
    const undeclared: UndeclaredMove[] = []
    const undeclaredDefects: InspectedDefect[] = []
    const errors: unknown[] = []
    if (log.status === 'lost') {
      const mine = `${systemName}\0`
      for (const key of [...lastAt.keys()]) if (key.startsWith(mine)) lastAt.delete(key)
      for (const key of [...ops.keys()]) if (key.startsWith(mine)) ops.delete(key)
      for (const key of [...knownRunning]) if (key.startsWith(mine)) knownRunning.delete(key)
    } else {
      // 3. Where each state that changed is now, and each move that took it there, for coverage and live enforcement.
      const seenOf = (ref: string): Seen =>
        touch(
          seen,
          `${systemName}\0${ref}`,
          () => ({ system: systemName, ref, states: new Set<string>(), initials: [], moves: [], arms: [] }),
          limit,
        )
      // In a state, it is in each state that one is inside.
      const visit = (ref: string, at: string): void => {
        if (!at) return
        at.split('.').forEach((_, depth, path) => seenOf(ref).states.add(path.slice(0, depth + 1).join('.')))
      }
      const recordUndeclared = (ref: string, graph: StateGraph, move: ObservedMove, message: string): void => {
        const violation: UndeclaredMove = {
          system: systemName,
          step: log.number,
          ref,
          title: graph.title,
          from: move.from,
          on: move.on,
          to: move.to,
        }
        const entry: InspectedDefect = {
          seq: ++seq,
          system: systemName,
          message,
          ref,
          step: log.number,
        }
        liveDefects.add(entry)
        pushBounded(defects, entry)
        pushBounded(ignored, {
          seq: entry.seq,
          system: systemName,
          step: log.number,
          kind: 'defect',
          ref,
          detail: entry.message,
        })
        pushBounded(stepDefects, entry)
        undeclaredDefects.push(entry)
        undeclared.push(violation)
      }
      // Each state's graph is asked for once in a step, so a resolver's value that is not one is one error.
      const graphsOf = new Map<string, StateGraph | undefined>()
      const resolveGraph = (ref: string): StateGraph | undefined => {
        if (graphsOf.has(ref)) return graphsOf.get(ref)
        let graph: StateGraph | undefined
        try {
          graph = configuredGraphs?.resolve(ref, systemName)
        } catch (error) {
          errors.push(error)
        }
        graphsOf.set(ref, graph)
        return graph
      }
      const checkInitial = (ref: string, at: string): void => {
        const { initials } = seenOf(ref)
        if (!initials.includes(at)) pushBounded(initials, at)
        const graph = resolveGraph(ref)
        if (graph && !matchesInitial(at, graph.initials)) {
          recordUndeclared(
            ref,
            graph,
            { from: '', on: '(start)', to: at },
            `Undeclared initial state on ${ref} (${graph.title}): -> ${at}`,
          )
        }
      }
      // What moved a state is what it handled that says so.
      const moving = (h: Handled): h is Handled & { readonly at: string } =>
        h.at !== undefined && Object.hasOwn(log.changed, h.ref) && log.changed[h.ref]!.moved
      const movedIn = new Set(log.handled.filter(moving).map((h) => h.ref))
      // Violations are said in the order what they are of happened. A state first seen here, neither started nor
      // moved in the step, was where it is before the step began.
      for (const [ref, change] of Object.entries(log.changed)) {
        const wasRunning = knownRunning.has(`${systemName}\0${ref}`)
        if (!change.at) continue
        if (change.started?.length || movedIn.has(ref)) continue
        // Where an arm in this step was made, where nothing seen before says it.
        lastAt.set(`${systemName}\0${ref}`, change.at)
        if (!wasRunning) checkInitial(ref, change.at)
      }
      // Each start in the step, where it falls among what the step handled: the log says how many came before it.
      const starts = Object.entries(log.changed)
        .flatMap(([ref, change]) => (change.started ?? []).map((start) => ({ ref, ...start })))
        .sort((one, other) => one.after - other.after)
      let placed = 0
      /** Says where each state started before the handled entry at `index` was placed. */
      const placeBefore = (index: number): void => {
        for (; placed < starts.length && starts[placed]!.after <= index; placed++) {
          const { ref, at } = starts[placed]!
          lastAt.set(`${systemName}\0${ref}`, at)
          visit(ref, at)
          checkInitial(ref, at)
        }
      }
      // A step may handle several things, and each that moved its state says where from and where to:
      // a move to the state it was in is a move: it left, and entered again.
      for (const [index, h] of log.handled.entries()) {
        placeBefore(index)
        // The kernel names every arm it logs. Where a state is, if it is known, is where its last placement or move
        // left it; the log says only where it is once the step is over, which a later move in the step changes.
        if (h.kind === 'arm') {
          const graph = resolveGraph(h.ref)
          const at = lastAt.get(`${systemName}\0${h.ref}`)
          const { arms } = seenOf(h.ref)
          if (!arms.some((a) => a.from === at && a.to === h.name!)) pushBounded(arms, { from: at, to: h.name! })
          if (graph && !armsTimer(graph, h.name!, at)) {
            recordUndeclared(
              h.ref,
              graph,
              { from: at ?? '', on: '(arm)', to: h.name! },
              `Undeclared arm on ${h.ref} (${graph.title}): ${h.name}`,
            )
          }
        }
        if (!moving(h)) continue
        const stateKey = `${systemName}\0${h.ref}`
        const from =
          h.from ?? lastAt.get(stateKey) ?? (h.kind === 'result' || h.kind === 'failure' ? h.name : undefined)
        lastAt.set(stateKey, h.at)
        visit(h.ref, h.at)
        if (from === undefined) continue
        visit(h.ref, from)
        const move = { from, on: graphTriggerOf(h), to: h.at }
        const { moves } = seenOf(h.ref)
        if (!moves.some((m) => m.from === move.from && m.on === move.on && m.to === move.to)) pushBounded(moves, move)
        const graph = resolveGraph(h.ref)
        if (graph && classifyMove(move, graph) === 'undeclared') {
          recordUndeclared(
            h.ref,
            graph,
            move,
            `Undeclared move on ${h.ref} (${graph.title}): ${move.from || '(root)'} -> ${move.to} on ${move.on}`,
          )
        }
      }
      placeBefore(Infinity)
      for (const [ref, change] of Object.entries(log.changed)) {
        const stateKey = `${systemName}\0${ref}`
        lastAt.delete(stateKey)
        if (!change.at) {
          knownRunning.delete(stateKey)
          continue
        }
        knownRunning.add(stateKey)
        lastAt.set(stateKey, change.at)
        capMap(lastAt, limit * 4)
        visit(ref, change.at)
      }
    }

    const sys = captureSnapshots ? (bound.get(systemName) ?? bound.get(namedFor.get(systemName)!)) : undefined
    const record: InspectedStep = {
      seq: stepSeq,
      system: systemName,
      log,
      defects: stepDefects,
      causes,
      ...(sys ? { snapshot: sys.snapshot() } : {}),
    }
    steps.push(record)
    if (steps.length > limit) {
      // The oldest step goes, and each edge from it: a step an edge leads to came after, and is still kept.
      const dropped = steps.shift()!
      droppedSeq = dropped.seq
      const kept = edges.filter((edge) => edge.fromSystem !== dropped.system || edge.fromStep !== dropped.log.number)
      edges.length = 0
      edges.push(...kept)
    }
    emit({ kind: 'step', step: record })
    for (const defect of undeclaredDefects) emit({ kind: 'defect', defect })
    for (const violation of undeclared) {
      try {
        onUndeclared?.(violation)
      } catch (error) {
        errors.push(error)
      }
    }
    try {
      forwardLog?.(log)
    } catch (error) {
      errors.push(error)
    }
    if (errors.length) {
      throw errors.length === 1 ? errors[0] : new AggregateError(errors, 'Multiple inspector callbacks threw')
    }
  }

  const recordDefect = (systemName: string, d: Defect): void => {
    const entry: InspectedDefect = {
      seq: ++seq,
      system: systemName,
      message: d.message,
      ...(d.ref === undefined ? {} : { ref: d.ref }),
      ...(d.step === undefined ? {} : { step: d.step }),
      ...(d.error === undefined ? {} : { error: errorText(d.error) }),
    }
    pushBounded(defects, entry)
    pushBounded(ignored, {
      seq: entry.seq,
      system: systemName,
      ...(d.step === undefined ? {} : { step: d.step }),
      kind: 'defect',
      ref: d.ref ?? systemName,
      detail: d.message,
    })
    if (d.step !== undefined) {
      // Attach immutably if the step was already logged (e.g. a defect inside a throwing log callback), otherwise buffer.
      const existingIdx = steps.findIndex((s) => s.system === systemName && s.log.number === d.step)
      if (existingIdx >= 0) {
        const existing = steps[existingIdx]!
        steps[existingIdx] = { ...existing, defects: [...existing.defects, entry] }
      } else {
        const key = `${systemName}#${d.step}`
        const list = pendingDefects.get(key)
        if (list) pushBounded(list, entry)
        else {
          pendingDefects.set(key, [entry])
          capMap(pendingDefects, limit)
        }
      }
    }
    emit({ kind: 'defect', defect: entry })
  }

  const api: Inspector = {
    hooks(name: string, forward: HookForward = {}): InspectorHooks {
      let nth = (hooked.get(name) ?? 0) + 1
      let systemName = nth === 1 ? name : `${name} (${nth})`
      while (namedFor.has(systemName)) systemName = `${name} (${++nth})`
      hooked.set(name, nth)
      namedFor.set(systemName, name)
      // What was broadcast before a system was hooked was not sent to it.
      for (const all of shouts.values()) {
        all.heard.set(systemName, { upTo: all.sent, unsure: 0 })
        if (all.heard.size > limit) {
          blindShouts()
          break
        }
      }
      systems.add(systemName)
      return {
        log: (step: StepLog) => {
          recordStep(systemName, step, forward.log)
        },
        onDefect: (d: Defect) => {
          recordDefect(systemName, d)
          forward.onDefect?.(d)
        },
      }
    },

    bind(systemName: string, sys: { snapshot(): Record<string, unknown> }): () => void {
      systems.add(systemName)
      bound.set(systemName, sys)
      return () => {
        if (bound.get(systemName) === sys) bound.delete(systemName)
      }
    },

    get steps(): readonly InspectedStep[] {
      return [...steps]
    },
    get defects(): readonly InspectedDefect[] {
      return [...defects]
    },
    get edges(): readonly CausalEdge[] {
      return [...edges]
    },

    explain(
      ref: string,
      { field, system }: { readonly field?: string; readonly system?: string } = {},
    ): CausalExplanation {
      const index = new Map<string, InspectedStep>()
      for (const s of steps) index.set(`${s.system}#${s.log.number}`, s)

      let target: InspectedStep | undefined
      for (let i = steps.length - 1; i >= 0; i--) {
        const s = steps[i]!
        if (system !== undefined && s.system !== system) continue
        if (field !== undefined) {
          if (Object.hasOwn(s.log.changed, ref) && s.log.changed[ref]!.fields.includes(field)) {
            target = s
            break
          }
        } else if (stepTouchesRef(s, ref)) {
          target = s
          break
        }
      }
      if (!target) {
        return {
          ref,
          ...(field === undefined ? {} : { field }),
          steps: [],
          edges: [],
          text: `(no recorded step touched ${field === undefined ? ref : `${ref}.data.${field}`})`,
        }
      }

      const visited = new Set<string>()
      const chainSteps: InspectedStep[] = []
      const chainEdges: CausalEdge[] = []
      const queue: InspectedStep[] = [target]
      while (queue.length) {
        const current = queue.shift()!
        const key = `${current.system}#${current.log.number}`
        if (visited.has(key)) continue
        visited.add(key)
        chainSteps.push(current)
        for (const edge of current.causes) {
          chainEdges.push(edge)
          const parent = index.get(`${edge.fromSystem}#${edge.fromStep}`)
          if (parent) queue.push(parent)
        }
      }
      chainSteps.sort((a, b) => a.seq - b.seq)
      return {
        ref,
        ...(field === undefined ? {} : { field }),
        steps: chainSteps,
        edges: chainEdges,
        text: formatCausalTrace(chainSteps),
      }
    },

    inFlight(): readonly InFlightOp[] {
      return [...ops.values()].filter((op) => op.open).map((op) => op.flight)
    },

    whyIgnored(ref?: string): readonly IgnoredEntry[] {
      return ref === undefined ? [...ignored] : ignored.filter((entry) => entry.ref === ref)
    },

    coverage(graphs?: GraphsInput): readonly StateCoverage[] {
      const resolved = graphs !== undefined ? makeGraphResolver(graphs) : configuredGraphs
      if (!resolved) return []
      const kernelDefects = defects.filter((d) => !liveDefects.has(d))
      const overlay = (
        graph: StateGraph,
        ref: string,
        system: string | undefined,
        was: Seen | undefined,
      ): StateCoverage => {
        const visited = was?.states ?? new Set<string>()
        const moves = was?.moves ?? []
        const undeclaredMoves: ObservedMove[] = []
        const unknownMoves: ObservedMove[] = []
        if (was) {
          for (const initAt of was.initials) {
            if (!matchesInitial(initAt, graph.initials)) undeclaredMoves.push({ from: '', on: '(start)', to: initAt })
          }
          for (const arm of was.arms) {
            if (!armsTimer(graph, arm.to, arm.from)) {
              undeclaredMoves.push({ from: arm.from ?? '', on: '(arm)', to: arm.to })
            }
          }
        }
        for (const obs of moves) {
          const kind = classifyMove(obs, graph)
          if (kind === 'unknown') unknownMoves.push(obs)
          else if (kind === 'undeclared') undeclaredMoves.push(obs)
        }
        // A graph no system ran is nowhere: nothing is kept under no system.
        const currentAt = system === undefined ? undefined : lastAt.get(`${system}\0${ref}`)
        return {
          title: graph.title,
          ...(system === undefined ? {} : { system }),
          ref,
          declaredStates: graph.states,
          visitedStates: graph.states.filter((s) => visited.has(s)),
          unvisitedStates: graph.states.filter((s) => !visited.has(s)),
          declaredMoves: graph.moves.flatMap((m) =>
            m.to.map((to) => ({
              from: m.from,
              on: m.on,
              to,
              hit: moves.some((obs) => matchesDeclaredMove(obs, m.from, m.on, to, graph.initials)),
            })),
          ),
          observedMoves: [...moves],
          undeclaredMoves,
          unknownMoves,
          defects: kernelDefects.filter((d) => d.ref === ref && d.system === system).length,
          ...(currentAt === undefined ? {} : { currentAt }),
        }
      }
      // Each state a system ran, and each a defect was reported of, under a ref a graph is given for.
      const ran = new Map<string, { system: string; ref: string }>()
      for (const { system, ref } of seen.values()) ran.set(`${system}\0${ref}`, { system, ref })
      for (const d of kernelDefects)
        if (d.ref !== undefined) ran.set(`${d.system}\0${d.ref}`, { system: d.system, ref: d.ref })
      const out: StateCoverage[] = []
      const given = new Set<string>()
      for (const [key, { system, ref }] of ran) {
        const graph = resolved.resolve(ref, system)
        if (!graph) continue
        given.add(ref)
        out.push(overlay(graph, ref, system, seen.get(key)))
      }
      // A graph given by name that no system ran is all still to visit.
      // A function names none.
      for (const [ref, graph] of resolved.entries)
        if (!given.has(ref)) out.push(overlay(graph, ref, undefined, undefined))
      return out
    },

    snapshots(): Readonly<Record<string, Record<string, unknown>>> {
      return Object.fromEntries([...bound].map(([name, sys]) => [name, sys.snapshot()]))
    },

    format(opts: FormatOptions = {}): string {
      let selected = steps
      if (opts.system !== undefined) selected = selected.filter((s) => s.system === opts.system)
      if (opts.ref !== undefined) selected = selected.filter((s) => stepTouchesRef(s, opts.ref!))
      const keep = countOf(opts.last ?? Infinity, 0)
      selected = selected.slice(selected.length - Math.min(selected.length, keep))
      const minSeq = selected.length && (opts.last !== undefined || droppedSeq > 0) ? selected[0]!.seq : undefined
      const selectedDefects =
        opts.last !== undefined && minSeq === undefined && (droppedSeq > 0 || keep === 0)
          ? []
          : defects.filter(
              (d) =>
                (opts.system === undefined || d.system === opts.system) &&
                (opts.ref === undefined || d.ref === opts.ref) &&
                (minSeq === undefined || d.seq >= minSeq),
            )
      return formatCausalTrace(selected, selectedDefects)
    },

    export(): ExportedTrace {
      return {
        version: 1,
        systems: [...systems],
        steps: [...steps],
        defects: [...defects],
        inFlight: api.inFlight(),
        ignored: [...ignored],
      }
    },

    subscribe(listener: (update: InspectorUpdate) => void): () => void {
      listeners.add(listener)
      return () => {
        listeners.delete(listener)
      }
    },

    clear(): void {
      seq = 0
      droppedSeq = 0
      steps.length = 0
      defects.length = 0
      edges.length = 0
      ignored.length = 0
      // Keep per-name in-flight counts and broadcast cursors while dropping step references:
      // messages already in flight get no stale edge, and everything sent afterward recovers cleanly.
      for (const ch of [tells, asks]) {
        for (const pool of ch.map.values()) {
          pool.blind += pool.entries.length
          pool.entries = []
        }
      }
      for (const all of shouts.values()) all.last.clear()
      for (const kept of [pendingDefects, ops, seen]) kept.clear()
    },
  }

  return api
}
