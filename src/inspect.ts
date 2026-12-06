// Headless causal inspector over `StepLog`, `Defect`, and `@apackdev/state/graph`.
// Pure TypeScript with zero runtime dependencies and zero Node built-ins (runs identically in Node and browsers).
// Payload-free by default; optional snapshot capture uses the kernel's frozen structural-sharing values.
//
// Within one system an edge is exact: an ask, its progress, its answer and what is done with it carry one id, as do a
// view and its updates, and everything else a step began says which step that was: a timer's expiry the step that
// armed it, what a state's work comes to the step it began in, and what work or a listener sent later the step that
// began it. Between systems every outbound `tell`, `broadcast`, `ask`, `progress`, and `answer` from an inspected
// system carries a payload-free `WireOrigin` (`{ from, step, opId?, ref? }`) across `@apackdev/link` (which delivers
// asynchronously after the sender step is logged), and the receiving `StepLog` records it on `Handled.origin` (or
// `Handled.origins` for frame-batched progress from multiple sender steps). Every cross-system `tell`, `broadcast`,
// `ask`, `progress`, and `answer` edge is therefore exact under arbitrary concurrency, drops, and `clear()`.
// Messages from an uninspected system carry no known `systemId` and emit no edge, so no edge is ever guessed.
import type { GraphJson, StateGraph } from './graph.ts'
import type { Defect, Handled, Sent, StepLog } from './kernel.ts'
import type { WireOrigin } from './port.ts'

export type { GraphEdge, GraphFinding, GraphJson, StateGraph, SystemLink } from './graph.ts'
export type { Defect, Handled, Sent, StepLog } from './kernel.ts'
export type { WireOrigin } from './port.ts'

/** A structured defect captured by the inspector (serializable, with error reduced to text). */
export interface InspectedDefect {
  readonly seq: number
  readonly system: string
  readonly message: string
  readonly ref?: string
  readonly step?: number
  readonly error?: string
  readonly invariant?: string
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
    | 'reload'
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

/** Options for `createInspector`. */
export interface InspectorOptions {
  /**
   * How many steps are kept, and what everything else kept is bounded by: as many defects and ignored entries, as many
   * states' coverage, and four times as many asks and follows. A whole number of at least 1 (defaults to 500): a
   * fraction is rounded down, and what is less, or not a number, is 1.
   */
  readonly limit?: number
  /** When true, capture `sys.snapshot()` after each committed step for any system wired via `bind()`. */
  readonly captureSnapshots?: boolean
  /**
   * Static `@apackdev/state/graph` `StateGraph`s to enforce live on every committed step and use as the default for
   * `coverage()`. Pass a `Record<string, StateGraph>` keyed by runtime ref, a `GraphJson` envelope emitted by
   * `apack-state-graph --json` (matched to running refs by exact title or unique case-insensitive title; `coverage()`
   * reports only refs that ran or had a defect), or a `(ref, system) => StateGraph | undefined` resolver; running refs
   * with no matching graph are left unchecked. Malformed records, malformed `--json` envelopes, or ambiguous title
   * matches are refused with a `TypeError`.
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
   * a state with no states of its own and where that is not known, `on: '(arm)'` and `to` the timer's name), once for each, in the order the step made them (starts, arms, and
   * moves all appear in `log.handled` in exact chronological order). All undeclared moves in the step and any forwarded `log` callback run first; a single throw is rethrown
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
  /**
   * Asserts that configured `graphs` actually enforced the running system:
   * - For a `Record<string, StateGraph>`, every key must match at least one running state ref (or defect ref); otherwise
   *   throws an `Error` naming the unused keys and any observed refs.
   * - For a non-empty `GraphJson` envelope or resolver function, at least one running state ref (or defect ref) must
   *   resolve to a graph (catching both ref/title mismatches and forgotten `inspector.hooks(...)`); an empty `GraphJson`
   *   is a no-op only when no refs were observed.
   * - Tracking is unaffected by `limit` LRU eviction and resets on `clear()`. No-op when no `graphs` were configured.
   */
  assertGraphsUsed(): void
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

/** A step that caused another: which system, which step, and for an ask or its answer, which operation id. */
interface Pending {
  readonly system: string
  readonly step: number
  readonly opId: number | undefined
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
  readonly byKey: boolean
  readonly resolve: (ref: string, system: string) => StateGraph | undefined
  readonly entries: readonly (readonly [string, StateGraph])[]
  readonly titles?: readonly string[]
}

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)
const everyDense = (value: unknown, check: (item: unknown) => boolean): boolean => {
  if (!Array.isArray(value)) return false
  for (let i = 0; i < value.length; i++) if (!check(value[i])) return false
  return true
}
const isNames = (value: unknown): boolean => everyDense(value, (name) => typeof name === 'string')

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
    !everyDense(
      value.moves,
      (move) => isObject(move) && typeof move.from === 'string' && typeof move.on === 'string' && isNames(move.to),
    )
  )
    return 'its moves are not each { from, on, to: [names] }'
  if (!everyDense(value.arms, isArmEntry)) return 'its arms are not each { name, in, kind, after, whenArmed }'
  if (!everyDense(value.unreadArms, isUnreadArmEntry)) return 'its unreadArms are not each { name, in }'
  if (
    !everyDense(value.unknown, (each) => isObject(each) && typeof each.from === 'string' && typeof each.on === 'string')
  )
    return 'its unknown are not each { from, on }'
  return undefined
}

const indexGraph = (map: Map<string, StateGraph[]>, key: string, graph: StateGraph): void => {
  const list = map.get(key)
  if (list) list.push(graph)
  else map.set(key, [graph])
}

const parseGraphJson = (version: unknown, files: unknown): ResolvedGraphs => {
  if (version !== 1) throw new TypeError(`graphs has unsupported --json version ${errorText(version)}: expected 1`)
  if (!Array.isArray(files)) throw new TypeError('graphs.files is not a list')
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
      const { title } = valid
      indexGraph(byTitle, title, valid)
      indexGraph(byLower, title.toLowerCase(), valid)
    }
  }
  return {
    byKey: false,
    resolve: (ref) => {
      const exact = byTitle.get(ref)
      if (exact) {
        if (exact.length === 1) return exact[0]
        throw new TypeError(
          `graphs matches ${exact.length} graphs titled '${ref}' for ref '${ref}': pass a Record<string, StateGraph> or resolver to disambiguate`,
        )
      }
      const lower = byLower.get(ref.toLowerCase())
      if (lower) {
        if (lower.length === 1) return lower[0]
        throw new TypeError(
          `graphs matches ${lower.length} graphs for ref '${ref}' (case-insensitive '${ref}'): pass a Record<string, StateGraph> or resolver to disambiguate`,
        )
      }
      return undefined
    },
    entries: [],
    titles: [...byTitle.keys()].map((t) => t || '(untitled)'),
  }
}

const makeGraphResolver = (graphs: GraphsInput): ResolvedGraphs => {
  if (typeof graphs === 'function') {
    return {
      byKey: false,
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
  if (!isObject(graphs) || Object.prototype.toString.call(graphs) !== '[object Object]') {
    throw new TypeError(
      'graphs must be a Record<string, StateGraph>, a GraphJson envelope, or a (ref, system) => StateGraph | undefined resolver, not an array, Map, Set, or primitive',
    )
  }
  // A value a step is checked against is checked here, or the step's log hook throws on it and the step is not kept.
  // Each is read once, so the value checked is the value kept, whatever reading it again would give.
  const given: Readonly<Record<string, unknown>> = graphs as Readonly<Record<string, unknown>>
  const read = Object.entries(given)
  const byRef = new Map<string, unknown>(read)
  if (
    byRef.has('version') &&
    byRef.has('files') &&
    notAGraph(byRef.get('version')) !== undefined &&
    notAGraph(byRef.get('files')) !== undefined
  ) {
    return parseGraphJson(byRef.get('version'), byRef.get('files'))
  }
  for (const [key, value] of byRef) {
    const why = notAGraph(value)
    if (why) throw new TypeError(`graphs.${key} is not a StateGraph: ${why}`)
  }
  const checked = byRef as Map<string, StateGraph>
  return {
    byKey: true,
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
  const parts = [h.kind, h.ref, h.kind === 'start' ? h.at : h.name]
  if (h.key !== undefined) parts.push(`[${h.key}]`)
  if (h.id !== undefined) parts.push(`#${h.id}`)
  if (h.own) parts.push('(own)')
  if (h.across) parts.push(`(from ${h.across === 'window' ? 'a window' : 'the backend'})`)
  if (h.cancelled) parts.push('(cancelled)')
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
  /** Maps each hooked system's opaque `StepLog.systemId` to its attached inspector name; preserved across `clear()`. */
  const byId = new Map<string, string>()
  /** Where each state with states of its own is, by `${system}\0${ref}`, to tell where a move was from; preserved across `clear()`. */
  const lastAt = new Map<string, string>()
  /** Which stateful refs are currently running, by `${system}\0${ref}`; preserved across `clear()`. */
  const knownRunning = new Set<string>()
  /** What each state was seen to be in and to do, by `${system}\0${ref}`. */
  const seen = new Map<string, Seen>()
  /** Unmatched `Record` graph keys, bounded recent observed refs, and match flag for `assertGraphsUsed()`. */
  const unusedKeys = new Set<string>(configuredGraphs?.entries.map(([ref]) => ref))
  const recentRefs = new Set<string>()
  let matchedAnyGraph = false
  let probeError: { readonly error: unknown } | undefined
  const probeGraphMatch = (ref: string, systemName: string): void => {
    if (!configuredGraphs || matchedAnyGraph) return
    const { resolve } = configuredGraphs
    try {
      if (resolve(ref, systemName)) matchedAnyGraph = true
    } catch (error) {
      probeError ??= { error }
    }
  }
  const noteObservedRef = (ref: string): void => {
    recentRefs.delete(ref)
    recentRefs.add(ref)
    if (recentRefs.size > limit) recentRefs.delete(recentRefs.values().next().value!)
    unusedKeys.delete(ref)
  }
  /** How many systems have been hooked under each name. */
  const hooked = new Map<string, number>()
  /** The name each system was hooked under, by what it is recorded as. */
  const namedFor = new Map<string, string>()

  /** Holds a map to so many entries, the oldest going first. */
  const capMap = <K, V>(map: Map<K, V>, max: number, onEvict?: (value: V) => void): void => {
    for (const [oldest, value] of map) {
      if (map.size <= max) break
      map.delete(oldest)
      onEvict?.(value)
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
  const touch = <V>(map: Map<string, V>, key: string, make: () => V, max: number, onEvict?: (value: V) => void): V => {
    const value = map.get(key) ?? make()
    map.delete(key)
    map.set(key, value)
    capMap(map, max, onEvict)
    return value
  }

  const pushBounded = <T>(list: T[], item: T, onEvict?: (evicted: T) => void): void => {
    list.push(item)
    if (list.length > limit) {
      const evicted = list.shift()!
      onEvict?.(evicted)
    }
  }

  const emit = (update: InspectorUpdate): void => {
    for (const listener of [...listeners]) {
      try {
        listener(update)
      } catch {}
    }
  }

  /** Resolves a wire origin to an attached system's causal parent, or `undefined` when unhooked or step-less. */
  const originPending = (origin: WireOrigin | undefined): Pending | undefined => {
    if (!origin || origin.step === undefined) return undefined
    const from = byId.get(origin.from)
    if (from === undefined) return undefined
    return { system: from, step: origin.step, opId: origin.opId }
  }

  const recordStep = (systemName: string, log: StepLog, forwardLog?: (step: StepLog) => void): void => {
    if (log.systemId !== undefined) byId.set(log.systemId, systemName)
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
      more: Pick<Op, 'across'> = {},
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
        const sent = originPending(h.origin)
        if (sent) cause(h.across === 'backend' ? 'broadcast' : 'tell', sent, h)
        continue
      }
      const opKey = `${systemName}\0${h.id}`
      if (h.kind === 'ask') {
        const asker = originPending(h.origin)
        begin('ask', h.id!, h.ref, h.name!, h.across ? { across: true as const } : {})
        if (asker) cause('ask', asker, h)
        continue
      }
      const op = ops.get(opKey)
      if (op) {
        // What is done with an answer follows the step that answered; everything before follows the step it began in.
        cause(
          h.kind as CausalEdge['kind'],
          { system: systemName, step: op.answered ?? op.flight.startedStep, opId: h.id },
          h,
        )
        if (h.kind === 'answer') op.answered = log.number
        if (h.kind === 'done') ops.delete(opKey)
      }
      if (h.kind === 'progress') {
        for (const origin of h.origins ?? [h.origin]) {
          const from = originPending(origin)
          if (from) cause('progress', from, h)
        }
      } else {
        const from = originPending(h.origin)
        if (from) cause(h.cancelled ? 'cancel' : (h.kind as CausalEdge['kind']), from, h)
      }
    }

    // 2. What the step sent: what begins, what ends, and peer failures.
    for (const s of log.sent) {
      const opKey = `${systemName}\0${s.id}`
      if (s.kind === 'ask') {
        begin('ask', s.id!, s.to!, s.name!)
      } else if (s.kind === 'work') {
        begin('work', s.id!, s.to!, s.name!)
      } else if (s.kind === 'follow') {
        begin('follow', s.id!, s.to!, s.name!)
      } else if (s.kind === 'unfollow' || s.kind === 'cancelled') {
        ops.delete(opKey)
      } else if (s.kind === 'answer' || s.kind === 'abandoned') {
        const op = ops.get(opKey)
        if (!op) continue
        op.open = false
        // Nothing more is heard here of an ask that came across a link. One made here is kept for what is done with it.
        if (op.across) ops.delete(opKey)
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

    // A step whose `transact` threw stops its system. What was under way is said to end as its states do, as in any
    // step; that they ended is not said, since the kernel released nothing for the step, and they are nowhere now.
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
      const seenOf = (ref: string): Seen => {
        noteObservedRef(ref)
        return touch(
          seen,
          `${systemName}\0${ref}`,
          () => ({ system: systemName, ref, states: new Set<string>(), initials: [], moves: [], arms: [] }),
          limit,
          (evicted) => probeGraphMatch(evicted.ref, evicted.system),
        )
      }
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
        if (graph) matchedAnyGraph = true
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
      const startedIn = new Set(log.handled.filter((h) => h.kind === 'start').map((h) => h.ref))
      // Violations are said in the order what they are of happened. A state first seen here, neither started nor
      // moved in the step, was where it is before the step began.
      for (const [ref, change] of Object.entries(log.changed)) {
        const wasRunning = knownRunning.has(`${systemName}\0${ref}`)
        if (!change.at) continue
        if (startedIn.has(ref) || movedIn.has(ref)) continue
        // Where an arm in this step was made, where nothing seen before says it.
        lastAt.set(`${systemName}\0${ref}`, change.at)
        if (!wasRunning) checkInitial(ref, change.at)
      }
      // Starts, arms, and moves appear in `log.handled` in the exact order they happened.
      for (const h of log.handled) {
        if (h.kind === 'start') {
          lastAt.set(`${systemName}\0${h.ref}`, h.at!)
          visit(h.ref, h.at!)
          checkInitial(h.ref, h.at!)
          continue
        }
        // The kernel names every arm it logs. Where a state is, if it is known, is where its last placement or move
        // left it; the log says only where it is once the step is over, which a later move in the step changes.
        if (h.kind === 'arm') {
          const graph = resolveGraph(h.ref)
          const at = lastAt.get(`${systemName}\0${h.ref}`) || undefined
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
      for (const [ref, change] of Object.entries(log.changed)) {
        const stateKey = `${systemName}\0${ref}`
        seenOf(ref)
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
    if (d.ref !== undefined) noteObservedRef(d.ref)
    const entry: InspectedDefect = {
      seq: ++seq,
      system: systemName,
      message: d.message,
      ...(d.ref === undefined ? {} : { ref: d.ref }),
      ...(d.step === undefined ? {} : { step: d.step }),
      ...(d.error === undefined ? {} : { error: errorText(d.error) }),
      ...(d.invariant === undefined ? {} : { invariant: d.invariant }),
    }
    pushBounded(defects, entry, (evicted) => {
      if (evicted.ref !== undefined) probeGraphMatch(evicted.ref, evicted.system)
    })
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

    assertGraphsUsed(): void {
      if (!configuredGraphs) return
      const observed = [...recentRefs]
      if (configuredGraphs.byKey) {
        if (unusedKeys.size) {
          const unused = [...unusedKeys]
          const hint = observed.length ? ` (observed refs: ${observed.join(', ')})` : ''
          throw new Error(
            `Unused graph key${unused.length === 1 ? '' : 's'} in inspector graphs: ${unused.join(', ')}${hint}`,
          )
        }
        return
      }
      if (probeError) throw probeError.error
      if (matchedAnyGraph) return
      if (!observed.length) {
        if (configuredGraphs.titles && !configuredGraphs.titles.length) return
        const titles = configuredGraphs.titles ? `; available graph titles: ${configuredGraphs.titles.join(', ')}` : ''
        throw new Error(`No running ref matched any graph in inspector graphs (no refs observed${titles})`)
      }
      const checked = new Set<string>()
      const check = (ref: string, system: string): boolean => {
        const key = `${system}\0${ref}`
        if (checked.has(key)) return false
        checked.add(key)
        if (!configuredGraphs.resolve(ref, system)) return false
        matchedAnyGraph = true
        return true
      }
      for (const { system, ref } of seen.values()) {
        if (check(ref, system)) return
      }
      for (const d of defects) {
        if (d.ref !== undefined && check(d.ref, d.system)) return
      }
      const titles = configuredGraphs.titles?.length
        ? `; available graph titles: ${configuredGraphs.titles.join(', ')}`
        : ''
      throw new Error(
        `No running ref matched any graph in inspector graphs (observed refs: ${observed.join(', ')}${titles})`,
      )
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
      matchedAnyGraph = false
      probeError = undefined
      unusedKeys.clear()
      if (configuredGraphs) for (const [ref] of configuredGraphs.entries) unusedKeys.add(ref)
      for (const kept of [pendingDefects, ops, seen, recentRefs]) kept.clear()
    },
  }

  return api
}
