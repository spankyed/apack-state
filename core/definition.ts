// A definition, read once when a state is started from it, into the form a step looks things up in. Every table a
// step consults by a name from outside is built here, so that finding the handler of an event, the answerer of an
// ask, a timer or a field is one lookup, however deep the state is.
//
// The tables of a state are chained to those of the state above it: a table holds what its own state declares and
// has the table above as its prototype. A name is then found on the innermost state that declares it, which is the
// order the contract gives, and a state costs only its own declarations to read.
import type { Arm, Data, Declared, Def, Hold, Run, Value, Write } from '../contract/index.ts'
import { table } from './value.ts'

/** What takes an event or an ask on a path: a state that postpones it, or the innermost handler of it. */
export interface Route {
  /** How deep the state that declares it is; the root is 0. */
  readonly depth: number
  readonly kept: boolean
  /** The handler or answerer, as declared. */
  readonly take: unknown
}

export interface Armed {
  readonly depth: number
  readonly arm: Arm
}

/** Where on a path something is declared: the depth of the state, and its place among what that state declares. */
export interface Found {
  readonly depth: number
  readonly index: number
}

/** The state a `starts` begins, read with the definition that declares it: `node` is set before any of it runs. */
export interface Slot {
  node: Node | undefined
}

/** Something a state declares under `starts`, `follows` or `loads`: what it asks for follows from its data. */
export interface Declaration {
  readonly kind: 'starts' | 'follows' | 'loads'
  readonly name: string
  readonly declared: Declared
  /** The fields it is asked from. */
  readonly from: readonly string[]
  /** The state it starts, where it starts one. */
  readonly child: Slot | undefined
}

type Table<T> = Readonly<Record<string, T>>

/** One state of a definition. */
export interface Node {
  readonly def: Def
  readonly depth: number
  /** Its path from the root, `'outer.inner'`, and `''` for the root. */
  readonly at: string
  /** The fields it declares itself, in the order declared, and what each starts as. */
  readonly fields: readonly string[]
  readonly defaults: Data
  /** Every field declared on the way down to it, with the depth of the state that declares it. Chained. */
  readonly declares: Table<number>
  readonly initial: string | ((data: Data) => string) | undefined
  /** The states inside it, by name, or `undefined` where it has none. Its own, with no prototype. */
  readonly states: Table<Node> | undefined
  /** What takes an event from outside, by type. Chained. */
  readonly outside: Table<Route>
  /** What takes an event the running state raised itself. Chained. */
  readonly inside: Table<Route>
  /** What takes an ask, by name. Chained. */
  readonly asks: Table<Route>
  /** The timers that may be set from it. Chained. */
  readonly arms: Table<Armed>
  readonly holds: readonly (readonly [string, Hold])[]
  readonly write: Write | undefined
  readonly run: Run | undefined
  readonly setup: Def['setup']
  readonly exit: Def['exit']
  readonly invariants: readonly (readonly [string, (value: Value) => boolean | string])[]
  /** What it starts, follows and loads, in that order and in the order declared. */
  readonly declared: readonly Declaration[]
  /** The states that may be named from it as started, and the reads that may be reloaded. Chained. */
  readonly starts: Table<Found>
  readonly loads: Table<Found>
  /** What on the way down to it is asked from each field. Chained, each entry holding those above it. */
  readonly reads: Table<readonly Found[]>
}

/** A declaration: an own enumerable key of a definition, and nothing it inherits. */
const decl = <K extends keyof Def>(def: Def, key: K): Def[K] | undefined =>
  Object.prototype.propertyIsEnumerable.call(def, key) ? def[key] : undefined

const NO_DATA: Data = Object.freeze({})

const chained = <T>(above: Table<T> | undefined): Record<string, T> => Object.create(above ?? null) as Record<string, T>

/**
 * Sets a table's own entry. Assigning would throw where the frozen table above holds the same name, so the entry
 * is defined.
 */
const set = <T>(table: Record<string, T>, name: string, value: T): void => {
  Object.defineProperty(table, name, { value, enumerable: true, writable: true, configurable: true })
}

const fn = (value: unknown): boolean => typeof value === 'function'
const maybe = (value: unknown): boolean => value === undefined || fn(value)
const TABLES = Object.freeze([
  'on',
  'internal',
  'answers',
  'arms',
  'holds',
  'starts',
  'follows',
  'loads',
  'invariants',
  'data',
  'states',
] as const)
const DECLARED = Object.freeze(['starts', 'follows', 'loads'] as const)
const OWN_WORK = Object.freeze(['write', 'run'] as const)
const HANDLERS = Object.freeze(['on', 'internal'] as const)

/** The entries of a table a state declares, or none where it declares no such table. */
const entriesOf = (
  def: Def,
  key: 'holds' | 'answers' | 'on' | 'internal' | 'arms' | 'invariants' | 'starts' | 'follows' | 'loads',
): [string, unknown][] => Object.entries<unknown>(decl(def, key) ?? {})

/**
 * What is wrong with what a state declares: each table must be a table, and each thing it is called by a function
 * where one is needed.
 */
const uncallable = (def: Def, where: string): string | undefined => {
  for (const key of TABLES) {
    const declared: unknown = decl(def, key)
    if (declared !== undefined && !table(declared)) return `${where} declares ${key} that is not a table`
  }
  for (const kind of OWN_WORK) {
    const own: unknown = decl(def, kind)
    if (own === undefined) continue
    if (!table(own)) return `${where} declares a ${kind} that is not a declaration`
    if (!fn(own['work'])) return `${where} declares a ${kind} with no work`
    if (kind === 'write' ? !fn(own['done']) : !maybe(own['done'])) return `${where} declares a ${kind} with no done`
    if (!maybe(own['args'])) return `${where} declares a ${kind} whose args is not a function`
    if (!maybe(own['progress'])) return `${where} declares a ${kind} whose progress is not a function`
  }
  for (const [name, hold] of entriesOf(def, 'holds')) {
    if (!table(hold) || !fn(hold['acquire']) || !fn(hold['release']))
      return `${where} holds ${name} with no acquire or no release`
    if (!maybe(hold['args']) || !maybe(hold['acquired']) || !maybe(hold['failed']))
      return `${where} holds ${name} with an args, acquired or failed that is not a function`
  }
  for (const [name, answerer] of entriesOf(def, 'answers')) {
    if (fn(answerer)) continue
    if (!table(answerer) || !fn(answerer['work']) || !fn(answerer['done']))
      return `${where} answers ${name} with no work or no done`
    if (!maybe(answerer['prepare'])) return `${where} answers ${name} with a prepare that is not a function`
  }
  for (const key of HANDLERS) {
    for (const [name, handler] of entriesOf(def, key)) {
      if (!fn(handler)) return `${where} handles ${name} with what is not a function`
    }
  }
  for (const [name, arm] of entriesOf(def, 'arms')) {
    if (!table(arm) || !fn(arm['expired'])) return `${where} arms ${name} with no expired`
    const after = arm['after']
    if (after !== undefined && !(typeof after === 'number' && Number.isFinite(after) && after >= 0))
      return `${where} arms ${name} for ${String(after)}, which is not a time to wait`
    const whenArmed = arm['whenArmed']
    if (whenArmed !== undefined && whenArmed !== 'restart' && whenArmed !== 'ignore')
      return `${where} arms ${name} to ${String(whenArmed)} when it is set, which is neither restart nor ignore`
  }
  for (const [name, holds] of entriesOf(def, 'invariants')) {
    if (!fn(holds)) return `${where} declares an invariant ${name} that is not a function`
  }
  for (const kind of DECLARED) {
    for (const [name, declared] of entriesOf(def, kind)) {
      const what = `${where} ${kind} ${name}`
      if (!table(declared)) return `${what} with what is not a declaration`
      // A name and a key are each one part of an address, so neither holds what parts it
      if (kind === 'starts' && name.includes('/')) return `${what}, a name that holds a /, which parts an address`
      if (!maybe(declared['each']) || !maybe(declared['args']))
        return `${what} with an each or an args that is not a function`
      const from = declared['from']
      if (from !== undefined && !(Array.isArray(from) && from.every((field) => typeof field === 'string')))
        return `${what} from what is not a list of fields`
      if (kind === 'follows') {
        if (typeof declared['feature'] !== 'string' || typeof declared['view'] !== 'string')
          return `${what} with no feature or no view`
        if (!fn(declared['updated'])) return `${what} with no updated`
      }
      if (kind === 'loads') {
        if (!fn(declared['work']) || !fn(declared['done'])) return `${what} with no work or no done`
        if (!maybe(declared['progress'])) return `${what} with a progress that is not a function`
      }
    }
  }
  if (!maybe(decl(def, 'setup'))) return `${where} declares a setup that is not a function`
  if (!maybe(decl(def, 'exit'))) return `${where} declares an exit that is not a function`
  const postpones: unknown = decl(def, 'postpones')
  if (postpones !== undefined && !(Array.isArray(postpones) && postpones.every((name) => typeof name === 'string')))
    return `${where} postpones what is not a list of names`
  return undefined
}

const build = (
  def: Def,
  depth: number,
  at: string,
  where: string,
  above: Node | undefined,
  /** The state above that declares a write, as it is named in what is wrong: a path has at most one. */
  writes: string | undefined,
  /** The definitions reached as states another starts, each read once however often it is reached. */
  seen: Map<Def, Slot>,
): Node | string => {
  if (!table(def)) return `${where} is not a definition`
  if (decl(def, 'write') !== undefined) {
    if (writes !== undefined) return `${where} declares a write, and so does ${writes} above it`
    writes = where
  }
  const called = uncallable(def, where)
  if (called !== undefined) return called

  const defaults = decl(def, 'data') ?? NO_DATA
  const fields = Object.keys(defaults)
  const declares = chained(above?.declares)
  for (const field of fields) {
    if (field === '__proto__') return `${where} declares a field named __proto__`
    if (field in declares) return `${where} declares the field ${field}, which a state above it declares`
    set(declares, field, depth)
  }

  const declared: Declaration[] = []
  for (const kind of DECLARED) {
    for (const [name, one] of entriesOf(def, kind)) {
      const from = (one as Declared).from ?? []
      for (const field of from) {
        if (!(field in declares))
          return `${where} ${kind} ${name} from the field ${field}, which neither it nor a state above it declares`
      }
      declared.push({ kind, name, declared: one as Declared, from, child: undefined })
    }
  }
  for (const [at, one] of declared.entries()) {
    if (one.kind !== 'starts') continue
    // A state may start one of its own kind, so a definition is read once however often it is reached
    const state = (one.declared as { state: Def }).state
    let slot = seen.get(state)
    if (slot === undefined) {
      slot = { node: undefined }
      seen.set(state, slot)
      const made = build(state, 0, '', `${where}'s ${one.name}`, undefined, undefined, seen)
      if (typeof made === 'string') return made
      slot.node = made
    }
    declared[at] = { ...one, child: slot }
  }

  const inner = decl(def, 'states')
  const initial = decl(def, 'initial')
  if ((inner === undefined) !== (initial === undefined))
    return `${where} declares states without initial, or initial without states`
  const names = inner === undefined ? [] : Object.keys(inner)
  if (inner !== undefined) {
    if (names.length === 0) return `${where} declares no state under states`
    if (typeof initial === 'string' && !Object.prototype.propertyIsEnumerable.call(inner, initial))
      return `${where} starts in ${initial}, which is not one of its states`
  }

  const outside = chained(above?.outside)
  const inside = chained(above?.inside)
  const asks = chained(above?.asks)
  const arms = chained(above?.arms)
  const on = decl(def, 'on')
  if (on !== undefined) {
    for (const type of Object.keys(on)) {
      const route: Route = { depth, kept: false, take: on[type] }
      set(outside, type, route)
      set(inside, type, route)
    }
  }
  const internal = decl(def, 'internal')
  if (internal !== undefined) {
    for (const type of Object.keys(internal)) set(inside, type, { depth, kept: false, take: internal[type] })
  }
  const answers = decl(def, 'answers')
  if (answers !== undefined) {
    for (const name of Object.keys(answers)) set(asks, name, { depth, kept: false, take: answers[name] })
  }
  // A name a state postpones is kept before any handler of its own is looked for
  const postpones = decl(def, 'postpones')
  if (postpones !== undefined) {
    const kept: Route = { depth, kept: true, take: undefined }
    for (const name of postpones) {
      set(outside, name, kept)
      set(inside, name, kept)
      set(asks, name, kept)
    }
  }
  const timers = decl(def, 'arms')
  if (timers !== undefined) {
    for (const name of Object.keys(timers)) set(arms, name, { depth, arm: timers[name] as Arm })
  }

  const starts = chained(above?.starts)
  const loads = chained(above?.loads)
  const reads = chained(above?.reads)
  for (const [index, one] of declared.entries()) {
    if (one.kind === 'starts') set(starts, one.name, { depth, index })
    if (one.kind === 'loads') set(loads, one.name, { depth, index })
    for (const field of new Set(one.from)) set(reads, field, [...(reads[field] ?? []), { depth, index }])
  }

  const states: Record<string, Node> | undefined = inner === undefined ? undefined : chained<Node>(undefined)
  const node: Node = {
    def,
    depth,
    at,
    fields,
    defaults,
    declares: Object.freeze(declares),
    initial,
    states,
    outside: Object.freeze(outside),
    inside: Object.freeze(inside),
    asks: Object.freeze(asks),
    arms: Object.freeze(arms),
    holds: Object.entries(decl(def, 'holds') ?? {}),
    write: decl(def, 'write'),
    run: decl(def, 'run'),
    setup: decl(def, 'setup'),
    exit: decl(def, 'exit'),
    invariants: Object.entries(decl(def, 'invariants') ?? {}),
    declared,
    starts: Object.freeze(starts),
    loads: Object.freeze(loads),
    reads: Object.freeze(reads),
  }
  if (inner !== undefined && states !== undefined) {
    for (const name of names) {
      if (name.includes('.') || name === '') return `${where} has a state named \`${name}\``
      const made = build(
        inner[name] as Def,
        depth + 1,
        at === '' ? name : `${at}.${name}`,
        `${where}.${name}`,
        node,
        writes,
        seen,
      )
      if (typeof made === 'string') return made
      set(states, name, made)
    }
    Object.freeze(states)
  }
  return Object.freeze(node)
}

/**
 * The definition as its root state, or what is wrong with it, found whole before anything is started from it, so
 * that nothing a step later reads of it can be other than what it is called as. The states it starts are read with
 * it, each definition once, so starting one of them later reads nothing. It costs by the size of the definition and
 * of those it starts, once for each state an input starts.
 */
export const compile = (def: Def, ref: string): Node | string => {
  const seen = new Map<Def, Slot>()
  const root = build(def, 0, '', ref, undefined, undefined, seen)
  for (const slot of seen.values()) Object.freeze(slot)
  return root
}
