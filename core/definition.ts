// A definition, read once when a state is started from it, into the form a step looks things up in. Every table a
// step consults by a name from outside is built here, so that finding the handler of an event, the answerer of an
// ask, a timer or a field is one lookup, however deep the state is.
//
// The tables of a state are chained to those of the state above it: a table holds what its own state declares and
// has the table above as its prototype. A name is then found on the innermost state that declares it, which is the
// order the contract gives, and a state costs only its own declarations to read.
import type { Arm, Data, Def, Hold, Run, Value, Write } from '../contract/index.ts'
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
  readonly invariants: readonly (readonly [string, (value: Value) => boolean | string])[]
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
const TABLES = Object.freeze(['on', 'internal', 'answers', 'arms', 'holds', 'invariants', 'data', 'states'] as const)
const OWN_WORK = Object.freeze(['write', 'run'] as const)
const HANDLERS = Object.freeze(['on', 'internal'] as const)

/** The entries of a table a state declares, or none where it declares no such table. */
const entriesOf = (
  def: Def,
  key: 'holds' | 'answers' | 'on' | 'internal' | 'arms' | 'invariants',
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
  if (!maybe(decl(def, 'setup'))) return `${where} declares a setup that is not a function`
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
    invariants: Object.entries(decl(def, 'invariants') ?? {}),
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
 * that nothing a step later reads of it can be other than what it is called as. It costs by the size of the
 * definition, once for each state started.
 */
export const compile = (def: Def, ref: string): Node | string => build(def, 0, '', ref, undefined, undefined)
