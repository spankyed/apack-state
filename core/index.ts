// The kernel: the contract over a configuration that is indexed and shared. `README.md` beside this says what each
// structure costs.
//
// A configuration is a value that is never written to. A step works on a copy of its bindings, each a map that
// shares all it does not change with the one before, so a handler that fails is undone by putting the bindings back
// and cutting off what it added to the step's outputs and queue.
import {
  type AnswerScope,
  type AnyEvent,
  type Arm,
  type Changed,
  type Config,
  type Data,
  type Def,
  defined,
  given,
  type Handled,
  type Handler,
  type Hold,
  type Input,
  isAnswered,
  isPrepared,
  isRefusal,
  type Kernel,
  type Limits,
  type Next,
  type Outcome,
  type Output,
  type Peer,
  Refusal,
  type Settled,
  type Setup,
  type Stepped,
  type StepScope,
  type Time,
  type TwoPhase,
  type Unit,
  type Value,
  type WorkFailure,
  type WorkOutcome,
} from '../contract/index.ts'
import { compile, type Node } from './definition.ts'
import { gate } from './gate.ts'
import { ascending, drop, each, empty, get, type Key, type PMap, put } from './map.ts'
import { freeze, lists, Refused, table, thenable } from './value.ts'

// ---- The configuration ----

type Item =
  | {
      readonly kind: 'event'
      readonly event: AnyEvent
      readonly inside: boolean
      /** What reported it, where something held did. */
      readonly hold?: number
    }
  | {
      readonly kind: 'ask'
      readonly name: string
      readonly args: unknown
      readonly from: string
      /** The work that asks, where work does. */
      readonly by: number | undefined
      /** The asks the work that made this one answers at the end of. Nothing where no work asked. */
      readonly chain: Chain | undefined
    }

/**
 * The asks a piece of work answers at the end of, the innermost first, each named `ref NAME`. An ask that work
 * makes nests under them, and a chain is one link longer than the one above, which it shares.
 */
interface Chain {
  readonly target: string
  readonly above: Chain | undefined
  readonly depth: number
}

interface Queued {
  readonly ref: string
  readonly item: Item
}

interface TimerSet {
  readonly name: string
  readonly id: number
}

/** One state on a running state's path, and what this entry of it owns. */
interface Level {
  readonly node: Node
  /** Names this entry of the state. */
  readonly entry: number
  /** The timers set on it, in the order they were set. */
  readonly timers: readonly TimerSet[]
  /** What it is acquiring or holds, in the order declared. */
  readonly holds: readonly number[]
  /** The work it launched that has not settled, by id. */
  readonly work: PMap<true>
  /** Its write while that has not settled, or 0. */
  readonly write: number
  /** What the state under it postponed, by the order it was kept in. */
  readonly kept: PMap<Item>
}

/** One state running at an address. */
interface Running {
  readonly ref: string
  /** Which run of the address this is. */
  readonly run: number
  /** Its path, the root first. */
  readonly levels: readonly Level[]
  readonly data: Data
  /** What a reader is given, made when the path or the data last changed. */
  readonly value: Value
  /** What the root postponed. */
  readonly kept: PMap<Item>
  /** How much work and how many holds this run has that are not yet crossed off. */
  readonly owed: number
}

/** Work that was launched and has not settled. Not `flying`, it was dropped and is only waited for. */
interface WorkEntry {
  readonly id: number
  readonly run: number
  readonly ref: string
  readonly depth: number
  readonly where: string
  readonly kind: 'answer' | 'write' | 'run'
  readonly name: string
  readonly flying: boolean
  /** An answer's asker, until it leaves. */
  readonly from: string | undefined
  readonly args: unknown
  /** The work that made the ask this answers, where work did. */
  readonly by: number | undefined
  /** The asks this work answers at the end of. Its own asks nest under them. */
  readonly chain: Chain | undefined
  /** What runs when it settles: an answer's `done`, or its state's own. */
  readonly answer: TwoPhase | undefined
  readonly done: ((outcome: WorkOutcome, scope: StepScope) => Next | void) | undefined
  /** What takes each update a state's own work reports. */
  readonly progress: ((update: unknown, scope: StepScope) => Next | void) | undefined
}

interface HoldEntry {
  readonly id: number
  readonly run: number
  readonly ref: string
  readonly depth: number
  readonly where: string
  readonly name: string
  /** `leaving`: its state was left while it was being acquired, so it is released when that ends. */
  readonly status: 'acquiring' | 'held' | 'leaving' | 'releasing'
  readonly hold: Hold
  /** When it came to be held, among everything kept in order; 0 until then. */
  readonly since: number
}

interface TimerEntry {
  readonly id: number
  readonly ref: string
  readonly depth: number
  readonly name: string
  readonly arm: Arm
}

/** Where something kept is: at an address, under the state at `depth`, or under the run itself at -1. */
interface KeptAt {
  readonly ref: string
  readonly depth: number
  readonly name: string
}

/** What one asker is owed, so that its leaving or its ending finds it without looking at anyone else's. */
interface Asker {
  readonly work: PMap<true>
  readonly kept: PMap<KeptAt>
}

/** A run that was stopped and is still owed something. */
interface Gone {
  readonly owed: number
  readonly stop: number
}

/** A stop that waits for what it dropped to settle and what was held to be released. */
interface Stopping {
  readonly ref: string | undefined
  readonly gaveUp: readonly string[]
  /** How many of its runs are still owed something. */
  readonly runs: number
}

interface Cfg {
  readonly limits: Limits
  readonly now: Time
  /** The last identifier made. Runs, entries, work, holds and timers all draw on it. */
  readonly ids: number
  /** The last place given in the order things are kept, held and stopped in. It names nothing outside. */
  readonly order: number
  readonly steps: number
  /** Whether passing the limit on steps has been reported. */
  readonly spent: boolean
  /** How much is in flight: work not settled, and holds being acquired or released. */
  readonly busy: number
  readonly running: PMap<Running>
  readonly work: PMap<WorkEntry>
  readonly holds: PMap<HoldEntry>
  readonly timers: PMap<TimerEntry>
  /** What each asker is owed, by the token it asks with. */
  readonly askers: PMap<Asker>
  /** What each piece of work that asked is owed, by its id. An ask made by work is under both. */
  readonly askedBy: PMap<Asker>
  readonly gone: PMap<Gone>
  readonly stopping: PMap<Stopping>
}

const open = (config: Config): Cfg => config as unknown as Cfg
const close = (cfg: Cfg): Config => cfg as unknown as Config

// ---- A step in progress ----

interface Change {
  readonly ref: string
  readonly fields: readonly string[]
  readonly moved: boolean
}

interface Working {
  /** The configuration as the step has made it so far. Only this object is written to, and it is the step's own. */
  s: { -readonly [K in keyof Cfg]: Cfg[K] }
  readonly input: Input
  readonly unit: Unit
  readonly now: Time
  /** The number this step has if it turns out to be one. */
  readonly number: number
  /** Past the limit on steps: no handler runs. A stop is still taken, and what is owed is still settled. */
  readonly refusing: boolean
  readonly out: Output[]
  /** What the step has queued, taken from `head` on. */
  readonly back: Queued[]
  head: number
  /** What goes before all of `back`, the next to take last: what was kept and is due again. */
  readonly front: Queued[]
  readonly handled: Handled[]
  readonly changes: Change[]
  /** How many handlers have run. */
  count: number
  halted: boolean
  /** Whether the handler now running changed its path. */
  moved: boolean
}

/** A change a handler returned that cannot be made. */

const must = <T>(value: T | undefined): T => {
  if (value === undefined) throw new Error('the kernel lost track of something it holds')
  return value
}

const textOf = (error: unknown): string => (error instanceof Error ? error.message : String(error))

const nextId = (w: Working): number => ++w.s.ids

const defect = (w: Working, message: string, more: { ref?: string; error?: unknown; inStep?: boolean } = {}): void => {
  w.out.push({
    kind: 'defect',
    message,
    ...(more.ref === undefined ? {} : { ref: more.ref }),
    ...(more.inStep ? { step: w.number } : {}),
    ...(more.error === undefined ? {} : { error: more.error }),
  })
}

const answer = (w: Working, to: string, outcome: Outcome): void => {
  w.out.push({ kind: 'answer', to, outcome })
}

const failure = (kind: string, message: string): Outcome => ({ ok: false, failure: { kind, message } })

const whereOf = (ref: string, node: Node): string => (node.at === '' ? ref : `${ref}:${node.at}`)

// ---- Running states ----

const current = (w: Working, ref: string): Running => must(get(w.s.running, ref))

const setRunning = (w: Working, r: Running): void => {
  w.s.running = put(w.s.running, r.ref, r)
}

const leafOf = (r: Running): Node => must(r.levels[r.levels.length - 1]).node

/** The levels with the one at `depth` replaced. It copies the path, which is as long as the state is deep. */
const withLevel = (levels: readonly Level[], depth: number, level: Level): Level[] => {
  const next = levels.slice()
  next[depth] = level
  return next
}

/** The fields a state at `depth` may read: its own and those of the states above it. */
const visible = (r: Running, depth: number): Data => {
  // The innermost state reads every field there is, in the order the data holds them
  if (depth === r.levels.length - 1) return r.data
  const data: Record<string, unknown> = {}
  for (let d = 0; d <= depth; d++) for (const field of must(r.levels[d]).node.fields) data[field] = r.data[field]
  return Object.freeze(data)
}

// ---- Askers, and what is owed ----

const NO_ASKER: Asker = Object.freeze({ work: empty<true>(), kept: empty<KeptAt>() })

/** An index of what is owed with one entry changed, and without the entry once it is owed nothing. */
const owing = (index: PMap<Asker>, key: Key, change: (asker: Asker) => Asker): PMap<Asker> => {
  const asker = change(get(index, key) ?? NO_ASKER)
  return asker.work.size === 0 && asker.kept.size === 0 ? drop(index, key) : put(index, key, asker)
}

/** Notes the work that answers an ask, or strikes it, under whoever asked and under the work that did. */
const askWork = (w: Working, from: string, by: number | undefined, id: number, there: boolean): void => {
  const change = (asker: Asker): Asker => ({
    work: there ? put(asker.work, id, true) : drop(asker.work, id),
    kept: asker.kept,
  })
  w.s.askers = owing(w.s.askers, from, change)
  if (by !== undefined) w.s.askedBy = owing(w.s.askedBy, by, change)
}

/** Notes where an ask is kept, or strikes it, under whoever asked and under the work that did. */
const askKept = (w: Working, item: Item & { kind: 'ask' }, place: number, at: KeptAt | undefined): void => {
  const change = (asker: Asker): Asker => ({
    work: asker.work,
    kept: at === undefined ? drop(asker.kept, place) : put(asker.kept, place, at),
  })
  w.s.askers = owing(w.s.askers, item.from, change)
  if (item.by !== undefined) w.s.askedBy = owing(w.s.askedBy, item.by, change)
}

/** How an ask made by work ends when the work has: given up, since nobody is left to use its answer. */
const workEnded = (name: string): Outcome => failure('abandoned', `the work that asked ${name} has ended`)

/**
 * Whoever made some asks is no longer there for their answers: the work of each is aborted and answers nobody, and
 * each that was kept ends. Where the asker is work that has ended, which may be running yet, each is `told` how it
 * ended; an asker that left is sent nothing. It costs by what that asker is owed.
 */
const gone = (w: Working, asker: Asker | undefined, told?: (name: string) => Outcome): void => {
  if (asker === undefined) return
  for (const id of ascending(asker.work)) {
    const work = must(get(w.s.work, id))
    const from = must(work.from)
    w.out.push({ kind: 'abort', id })
    if (told !== undefined) answer(w, from, told(work.name))
    askWork(w, from, work.by, id, false)
    w.s.work = put(w.s.work, id, { ...work, from: undefined })
  }
  for (const place of ascending(asker.kept)) {
    const at = must(get(asker.kept, place))
    w.out.push({ kind: 'trace', about: 'gone', line: `${at.ref}: whoever asked ${at.name} left while it was kept` })
    const r = current(w, at.ref)
    const level = at.depth < 0 ? undefined : must(r.levels[at.depth])
    const kept = level === undefined ? r.kept : level.kept
    const item = must(get(kept, place))
    if (item.kind !== 'ask') continue
    if (told !== undefined) answer(w, item.from, told(item.name))
    askKept(w, item, place, undefined)
    const less = drop(kept, place)
    setRunning(
      w,
      level === undefined
        ? { ...r, kept: less }
        : { ...r, levels: withLevel(r.levels, at.depth, { ...level, kept: less }) },
    )
  }
}

/**
 * Crosses one piece of work or one hold off what a run is owed. Where that was the last thing a stopped run was
 * owed, and the run was the last its stop waited for, the stop has finished and says so.
 */
const crossOff = (w: Working, ref: string, run: number): void => {
  const r = get(w.s.running, ref)
  if (r !== undefined && r.run === run) return setRunning(w, { ...r, owed: r.owed - 1 })
  const gone = must(get(w.s.gone, run))
  if (gone.owed > 1) {
    w.s.gone = put(w.s.gone, run, { owed: gone.owed - 1, stop: gone.stop })
    return
  }
  w.s.gone = drop(w.s.gone, run)
  const stopping = must(get(w.s.stopping, gone.stop))
  if (stopping.runs > 1) {
    w.s.stopping = put(w.s.stopping, gone.stop, { ...stopping, runs: stopping.runs - 1 })
    return
  }
  w.s.stopping = drop(w.s.stopping, gone.stop)
  w.out.push({ kind: 'stopped', ref: stopping.ref, gaveUp: stopping.gaveUp })
}

// ---- Leaving and entering ----

/** What was kept under one parent ends, oldest first. */
const endKept = (w: Working, ref: string, kept: PMap<Item>, why: string): void => {
  for (const place of ascending(kept)) {
    const item = must(get(kept, place))
    if (item.kind === 'ask') {
      askKept(w, item, place, undefined)
      answer(w, item.from, failure('unavailable', `${item.name} was kept and ${why}`))
    } else w.out.push({ kind: 'trace', about: 'dropped', line: `${ref}: ${item.event.type} was kept and ${why}` })
  }
}

/**
 * Takes down what the entry at `depth` of a running state owns: timers are taken back, work is dropped, what is
 * held is released, and what was kept for the state under it ends. It costs by what the entry owns. The state is
 * still on its path while this runs, so that work which is dropped finds the asks it made where they are kept.
 */
const leave = (w: Working, ref: string, depth: number, stopping: boolean, gaveUp: string[]): void => {
  const level = must(current(w, ref).levels[depth])
  for (const timer of level.timers) {
    w.out.push({ kind: 'untimer', timer: timer.id })
    w.s.timers = drop(w.s.timers, timer.id)
  }

  for (const id of ascending(level.work)) {
    const work = must(get(w.s.work, id))
    w.out.push({ kind: 'abort', id })
    // What this work asked is given up with it
    gone(w, get(w.s.askedBy, id), workEnded)
    if (work.kind === 'answer') {
      if (stopping) gaveUp.push(`${work.where}'s answer ${work.name}`)
      else {
        defect(
          w,
          `${work.where} was left before the work of its answer ${work.name} had settled, so its done will not run`,
          { ref: work.ref, inStep: true },
        )
      }
      if (work.from !== undefined) {
        // Its ask ends here, so it is struck from what its asker is owed: nothing answers that asker again
        askWork(w, work.from, work.by, id, false)
        answer(w, work.from, failure('abandoned', `${work.where} was left before ${work.name} had settled`))
      }
    } else if (work.kind === 'write') gaveUp.push(`${work.where}'s write`)
    w.s.work = put(w.s.work, id, { ...work, flying: false })
  }

  if (level.holds.length > 0) {
    // Those still being acquired first, as declared, then those held, in the order they came to be
    const holds = level.holds.map((id) => must(get(w.s.holds, id)))
    if (holds.length > 1) holds.sort((a, b) => a.since - b.since || a.id - b.id)
    for (const hold of holds) {
      if (hold.status === 'held') {
        w.out.push({ kind: 'release', hold: hold.id, fn: hold.hold.release })
        w.s.holds = put(w.s.holds, hold.id, { ...hold, status: 'releasing' })
        w.s.busy++
      } else {
        w.out.push({ kind: 'abort', id: hold.id })
        w.s.holds = put(w.s.holds, hold.id, { ...hold, status: 'leaving' })
      }
    }
  }

  // What is kept is read now: an ask made by work that was just dropped has ended already
  endKept(w, ref, must(current(w, ref).levels[depth]).kept, 'the state it was kept under was left')
}

/** What `args` makes of a state's data, or that it threw: a defect, and the declaration asks for nothing. */
const argsOf = (
  w: Working,
  r: Running,
  level: Level,
  what: string,
  args: ((data: Data) => unknown) | undefined,
): { readonly input: unknown } | undefined => {
  if (args === undefined) return { input: undefined }
  try {
    return { input: args(visible(r, level.node.depth)) }
  } catch (error) {
    defect(w, `${whereOf(r.ref, level.node)}: the args of its ${what} threw, so it was not started: ${textOf(error)}`, {
      ref: r.ref,
      error,
      inStep: true,
    })
    return undefined
  }
}

const OWN_WORK = Object.freeze(['write', 'run'] as const)

/** Starts what the state at `depth` declares for as long as it is active, then runs its `setup`. */
const enter = (w: Working, ref: string, depth: number): void => {
  const r = current(w, ref)
  const level = must(r.levels[depth])
  const node = level.node
  const where = whereOf(ref, node)
  const holds: number[] = []
  let work = level.work
  let write = 0
  let owed = 0

  for (const [name, hold] of node.holds) {
    const made = argsOf(w, r, level, `hold ${name}`, hold.args)
    if (made === undefined) continue
    const id = nextId(w)
    w.s.holds = put(w.s.holds, id, { id, run: r.run, ref, depth, where, name, status: 'acquiring', hold, since: 0 })
    holds.push(id)
    owed++
    w.out.push({ kind: 'acquire', hold: id, ref, fn: hold.acquire, input: made.input, release: hold.release })
  }

  for (const kind of OWN_WORK) {
    const declared = node[kind]
    if (declared === undefined) continue
    const made = argsOf(w, r, level, kind, declared.args)
    if (made === undefined) continue
    const id = nextId(w)
    w.s.work = put(w.s.work, id, {
      id,
      run: r.run,
      ref,
      depth,
      where,
      kind,
      name: kind,
      flying: true,
      from: undefined,
      args: undefined,
      by: undefined,
      chain: undefined,
      answer: undefined,
      done: declared.done,
      progress: declared.progress,
    })
    work = put(work, id, true)
    if (kind === 'write') write = id
    owed++
    w.out.push({ kind: 'launch', work: id, ref, fn: declared.work, input: made.input })
  }

  if (owed > 0) {
    w.s.busy += owed
    setRunning(w, {
      ...r,
      owed: r.owed + owed,
      levels: withLevel(r.levels, depth, { ...level, holds, work, write }),
    })
  }

  const setup = node.setup
  if (setup !== undefined) within(w, ref, depth, (scope) => setup(scope))
}

/**
 * Puts a running state on a path: the states at depths up to `keep` stay as they are, those below are left, and
 * `target` is entered from there, on to the state each compound state starts in. Nothing is changed before all of
 * it is known to be allowed.
 */
const place = (w: Working, r: Running, root: Node, keep: number, target: readonly string[], give: Data): void => {
  const data: Record<string, unknown> = {}
  const touched = new Set<string>(Object.keys(give))
  const nodes: Node[] = []

  // Nothing here is frozen: what is given was frozen when it was handed over, what a state declares when it was
  // defined, and what is carried when it came
  const add = (node: Node): void => {
    const depth = nodes.length
    nodes.push(node)
    for (const field of node.fields) {
      if (depth > keep) touched.add(field)
      const value = lists(give, field) ? give[field] : depth <= keep ? r.data[field] : node.defaults[field]
      if (value === given) throw new Refused(`${whereOf(r.ref, node)} is entered without its field ${field}`)
      data[field] = value
    }
  }

  let node = root
  add(node)
  for (const name of target) {
    const child = node.states?.[name]
    if (child === undefined) throw new Refused(`${whereOf(r.ref, node)} has no state ${name}`)
    node = child
    add(node)
  }
  while (node.states !== undefined) {
    const initial = node.initial
    const name: unknown = typeof initial === 'function' ? initial(Object.freeze({ ...data })) : initial
    const child = typeof name === 'string' ? node.states[name] : undefined
    if (child === undefined)
      throw new Refused(`${whereOf(r.ref, node)} starts in ${String(name)}, which is not one of its states`)
    node = child
    add(node)
  }
  for (const field of Object.keys(give)) {
    if (!(field in node.declares)) throw new Refused(`no state on ${whereOf(r.ref, node)} declares the field ${field}`)
  }

  for (let depth = keep + 1; depth < r.levels.length; depth++) {
    const level = must(r.levels[depth])
    if (level.write !== 0) {
      throw new Refused(`${whereOf(r.ref, level.node)} is left only by its write's done, and its write has not settled`)
    }
  }

  for (let depth = keep + 1; depth < r.levels.length; depth++) {
    for (const field of must(r.levels[depth]).node.fields) touched.add(field)
  }
  const entered: Level[] = []
  for (let depth = keep + 1; depth < nodes.length; depth++) {
    entered.push({
      node: must(nodes[depth]),
      entry: nextId(w),
      timers: [],
      holds: [],
      work: empty(),
      write: 0,
      kept: empty(),
    })
  }
  Object.freeze(data)
  w.changes.push({ ref: r.ref, fields: [...touched], moved: true })
  w.moved = true

  // The states left are taken down while they are still on the path, innermost first. Dropping work may end asks
  // kept under a state that stays, so the path is put together from what is there once that is done
  const gaveUp: string[] = []
  for (let depth = r.levels.length - 1; depth > keep; depth--) leave(w, r.ref, depth, false, gaveUp)
  const stays = get(w.s.running, r.ref) ?? r
  const levels = [...stays.levels.slice(0, keep + 1), ...entered]
  setRunning(w, { ...stays, levels, data, value: Object.freeze({ at: node.at, data }) })
  for (let depth = keep + 1; depth < nodes.length; depth++) enter(w, r.ref, depth)
}

/** Makes the change a handler returned, or throws `Refused` having made none of it. */
const apply = (w: Working, ref: string, next: Next | void): void => {
  if (next === undefined) return
  if (typeof next !== 'object' || next === null || Array.isArray(next) || thenable(next)) {
    throw new Refused('a handler returns a change or nothing, and is synchronous')
  }
  for (const key of Object.keys(next)) {
    if (key !== 'at' && key !== 'data') throw new Refused(`a change has no ${key}`)
  }
  const give: unknown = next.data === undefined ? {} : next.data
  if (!table(give)) throw new Refused('the data of a change is its fields')
  // What a handler returns is the kernel's from here, whether or not the change is made
  freeze(give)
  const r = current(w, ref)

  if (next.at === undefined) {
    const fields = Object.keys(give)
    if (fields.length === 0) return
    const leaf = leafOf(r)
    const data: Record<string, unknown> = { ...r.data }
    for (const field of fields) {
      if (!(field in leaf.declares)) throw new Refused(`no state on ${whereOf(ref, leaf)} declares the field ${field}`)
      const value = give[field]
      if (value === given) throw new Refused(`the field ${field} is set to the mark for a field that must be given`)
      data[field] = value
    }
    Object.freeze(data)
    setRunning(w, { ...r, data, value: Object.freeze({ at: leaf.at, data }) })
    w.changes.push({ ref, fields, moved: false })
    return
  }

  if (typeof next.at !== 'string') throw new Refused('the at of a change is a path')
  const target = next.at === '' ? [] : next.at.split('.')
  if (target.length === 0) throw new Refused('the root is left only by a stop')
  // The names of the path are the last name of each state on it
  const names = leafOf(r).at === '' ? [] : leafOf(r).at.split('.')
  let keep = 0
  while (keep < target.length && keep < names.length && target[keep] === names[keep]) keep++
  // A state the path is in or under is left and entered again
  if (keep === target.length) keep = target.length - 1
  place(w, r, must(r.levels[0]).node, keep, target, give)
}

/**
 * Freezes what is handed over as an event, and throws for what is none: a table whose `type` is a field that
 * holds text. It is looked at once frozen, when it can no longer say of its type what is not so.
 */
const eventOf = (value: unknown): AnyEvent => {
  freeze(value)
  if (!table(value) || typeof value['type'] !== 'string')
    throw new Refused('it is not an event, which is a table whose type is text')
  return value as unknown as AnyEvent
}

// ---- Handlers ----

type Refuse = AnswerScope['refuse']

/**
 * Runs `body`, a handler, with a scope for the state at `depth`, and ends the scope when it returns: before the
 * change it returned is made, so nothing the move calls can use it. `refuse` is what an answerer's scope has more.
 */
function within<T>(w: Working, ref: string, depth: number, body: (scope: StepScope, refuse: Refuse) => T): T {
  const r = current(w, ref)
  const where = whereOf(ref, must(r.levels[depth]).node)
  let live = true
  const alive = (): void => {
    if (!live) throw new Error(`${where}: a scope was used after the handler it was given to had returned`)
  }
  /** The first thing the scope refused to do. A handler that was refused has failed, whether or not it caught it. */
  let broke: { readonly error: unknown } | undefined
  const held = <A extends unknown[], R>(does: (...args: A) => R) => {
    return (...args: A): R => {
      try {
        return does(...args)
      } catch (error) {
        broke ??= { error }
        throw error
      }
    }
  }
  /** The timer of this name declared on the scope's state or above it, and the running state as it now is. */
  const timerAt = (name: string): { arm: Arm; depth: number; now: Running } => {
    const now = current(w, ref)
    const found = must(now.levels[Math.min(depth, now.levels.length - 1)]).node.arms[name]
    if (found === undefined) throw new Error(`${where}: no timer ${name} is declared on it or above it`)
    return { arm: found.arm, depth: found.depth, now }
  }
  /** The level's timers without the one of this name, taken back if it was set. */
  const takeBack = (level: Level, name: string): readonly TimerSet[] => {
    const set = level.timers.find((timer) => timer.name === name)
    if (set === undefined) return level.timers
    w.s.timers = drop(w.s.timers, set.id)
    w.out.push({ kind: 'untimer', timer: set.id })
    return level.timers.filter((timer) => timer !== set)
  }
  /** What a handler says is an event, or the handler has failed. */
  const said = (event: unknown): void => {
    try {
      eventOf(event)
    } catch (error) {
      throw new Error(`${where}: what it said was not taken: ${textOf(error)}`)
    }
  }
  const scope: StepScope = {
    ref,
    at: leafOf(r).at,
    data: visible(r, depth),
    now: w.now,
    raise: held((event) => {
      alive()
      said(event)
      w.back.push({ ref, item: { kind: 'event', event, inside: true } })
    }),
    tell: held((to: string | Peer, event) => {
      alive()
      said(event)
      if (typeof to === 'string') w.back.push({ ref: to, item: { kind: 'event', event, inside: false } })
      else w.out.push({ kind: 'send', peer: to.peer, event })
    }),
    arm: held((name, ms) => {
      alive()
      const { arm, depth: declared, now } = timerAt(name)
      const after = ms ?? arm.after
      if (typeof after !== 'number' || !Number.isFinite(after) || after < 0) {
        throw new Error(`${where}: the timer ${name} is set for ${String(after)}, which is not a time to wait`)
      }
      const level = must(now.levels[declared])
      if (arm.whenArmed === 'ignore' && level.timers.some((timer) => timer.name === name)) return
      const timers = takeBack(level, name)
      const id = nextId(w)
      w.s.timers = put(w.s.timers, id, { id, ref, depth: declared, name, arm })
      setRunning(w, {
        ...now,
        levels: withLevel(now.levels, declared, { ...level, timers: [...timers, { name, id }] }),
      })
      w.out.push({ kind: 'timer', timer: id, after })
    }),
    disarm: held((name) => {
      alive()
      const { depth: declared, now } = timerAt(name)
      const level = must(now.levels[declared])
      const timers = takeBack(level, name)
      if (timers !== level.timers)
        setRunning(w, { ...now, levels: withLevel(now.levels, declared, { ...level, timers }) })
    }),
  }
  const refuse: Refuse = (kind, message, data) => {
    alive()
    return new Refusal(kind, message, data)
  }
  try {
    const made = body(scope, refuse)
    if (broke !== undefined) throw broke.error
    return made
  } finally {
    live = false
  }
}

/** What was kept under a running state goes before everything queued, oldest first. Its path has just changed. */
const requeue = (w: Working, ref: string): void => {
  const r = get(w.s.running, ref)
  if (r === undefined) return
  let levels: Level[] | undefined
  const due: { readonly place: number; readonly item: Item }[] = []
  const take = (kept: PMap<Item>): void => each(kept, (item, place) => due.push({ place: place as number, item }))
  take(r.kept)
  for (let depth = 0; depth < r.levels.length; depth++) {
    const level = must(r.levels[depth])
    if (level.kept.size === 0) continue
    take(level.kept)
    levels ??= r.levels.slice()
    levels[depth] = { ...level, kept: empty() }
  }
  if (due.length === 0) return
  setRunning(w, { ...r, kept: empty(), levels: levels ?? r.levels })
  due.sort((a, b) => b.place - a.place)
  for (const { place, item } of due) {
    if (item.kind === 'ask') askKept(w, item, place, undefined)
    w.front.push({ ref, item })
  }
}

/**
 * Runs one handler in a unit of the store. If it throws, or the change it returns is refused, everything it did is
 * put back: the configuration, what it queued, what it would have sent, and through the unit the rows it wrote.
 */
const handle = (
  w: Working,
  record: Omit<Handled, 'outcome'>,
  body: () => void,
  failed?: (error: unknown) => void,
): void => {
  w.count++
  const saved = { s: { ...w.s }, out: w.out.length, back: w.back.length, changes: w.changes.length }
  w.moved = false
  // What the handler threw is caught here as well as through the unit, so a unit that keeps it is not believed
  const thrown: { error?: unknown } = {}
  let threw = false
  try {
    w.unit(() => {
      try {
        body()
      } catch (error) {
        threw = true
        thrown.error = error
        throw error
      }
    })
  } catch (error) {
    if (!threw) thrown.error = error
    threw = true
  }
  if (threw) {
    const error = thrown.error
    w.s = saved.s
    w.out.length = saved.out
    w.back.length = saved.back
    w.changes.length = saved.changes
    const refused = error instanceof Refused || isRefusal(error)
    w.handled.push({ ...record, outcome: refused ? 'refused' : 'threw' })
    if (failed !== undefined) failed(error)
    else reportFailure(w, record, error)
    return
  }
  w.handled.push({ ...record, outcome: 'ok' })
  if (w.moved) requeue(w, record.ref)
}

const reportFailure = (w: Working, record: Omit<Handled, 'outcome'>, error: unknown): void => {
  const how = error instanceof Refused ? 'returned a change that was refused' : 'threw'
  defect(
    w,
    `${record.ref}: the handler of ${record.kind} ${record.name} ${how}, and nothing it did was kept: ${textOf(error)}`,
    { ref: record.ref, inStep: true, ...(error instanceof Refused ? {} : { error }) },
  )
}

/** What an ask ends with when its handler failed: the refusal it threw, or `failed` and a defect. */
const failedAsk = (w: Working, record: Omit<Handled, 'outcome'>, error: unknown): Outcome => {
  if (isRefusal(error)) return { ok: false, failure: { ...error.data, kind: error.kind, message: error.message } }
  reportFailure(w, record, error)
  return failure('failed', `${record.name} failed, and nothing it did was kept: ${textOf(error)}`)
}

/** What a handler of an ask returned, as the outcome it means, with any change beside it made. */
const conclude = (w: Working, ref: string, value: unknown): Outcome => {
  if (isRefusal(value)) throw value
  if (isAnswered(value)) {
    const told = value.answer
    if (thenable(told)) throw new Refused('a handler is synchronous, and so is what it answers with')
    apply(w, ref, value.next)
    return isRefusal(told)
      ? { ok: false, failure: { ...told.data, kind: told.kind, message: told.message } }
      : { ok: true, value: told }
  }
  if (thenable(value)) throw new Refused('a handler is synchronous')
  return { ok: true, value }
}

// ---- Events and asks ----

/** Keeps what the state at `depth` postpones under that state's parent, where the parent has room. */
const keep = (w: Working, r: Running, depth: number, queued: Queued): void => {
  const parent = depth === 0 ? undefined : must(r.levels[depth - 1])
  const kept = parent === undefined ? r.kept : parent.kept
  const where = whereOf(r.ref, must(r.levels[depth]).node)
  const item = queued.item
  const name = item.kind === 'ask' ? item.name : item.event.type
  if (kept.size >= w.s.limits.keep) {
    if (item.kind === 'ask') {
      answer(
        w,
        item.from,
        failure('unavailable', `${where} keeps ${w.s.limits.keep} already and could not keep ${name}`),
      )
    }
    defect(w, `${where} keeps ${w.s.limits.keep} already, so ${name} was not kept`, { ref: r.ref })
    return
  }
  const place = ++w.s.order
  const more = put(kept, place, item)
  setRunning(
    w,
    parent === undefined
      ? { ...r, kept: more }
      : { ...r, levels: withLevel(r.levels, depth - 1, { ...parent, kept: more }) },
  )
  if (item.kind === 'ask') askKept(w, item, place, { ref: r.ref, depth: depth - 1, name: item.name })
  w.out.push({ kind: 'trace', about: 'kept', line: `${where} postpones ${name}` })
}

/** What is held under `id` while it may report: from when its acquire begins until its state is left. */
const reporting = (w: Working, id: number): HoldEntry | undefined => {
  const hold = get(w.s.holds, id)
  return hold !== undefined && (hold.status === 'acquiring' || hold.status === 'held') ? hold : undefined
}

const takeEvent = (w: Working, queued: Queued, item: Item & { kind: 'event' }): void => {
  const r = get(w.s.running, queued.ref)
  const type: unknown = (item.event as AnyEvent | undefined)?.type
  if (r === undefined || typeof type !== 'string') {
    w.out.push({ kind: 'trace', about: 'ignored', line: `${queued.ref}: nothing runs there to take ${String(type)}` })
    return
  }
  const leaf = leafOf(r)
  if (item.hold !== undefined && reporting(w, item.hold) === undefined) {
    w.out.push({
      kind: 'trace',
      about: 'dropped',
      line: `${whereOf(r.ref, leaf)}: ${type} was reported by what it no longer holds`,
    })
    return
  }
  const route = (item.inside ? leaf.inside : leaf.outside)[type]
  if (route === undefined) {
    w.out.push({ kind: 'trace', about: 'ignored', line: `${whereOf(r.ref, leaf)} does not handle ${type}` })
    return
  }
  if (route.kept) return keep(w, r, route.depth, queued)
  const handler = route.take as Handler
  handle(w, { ref: r.ref, kind: 'event', name: type }, () =>
    apply(
      w,
      r.ref,
      within(w, r.ref, route.depth, (scope) => handler(item.event, scope)),
    ),
  )
}

const takeAsk = (w: Working, queued: Queued, item: Item & { kind: 'ask' }): void => {
  const r = get(w.s.running, queued.ref)
  if (r === undefined)
    return answer(w, item.from, failure('unavailable', `nothing runs at ${queued.ref} to answer ${item.name}`))
  const leaf = leafOf(r)
  const route = leaf.asks[item.name]
  if (route === undefined)
    return answer(w, item.from, failure('unavailable', `${whereOf(r.ref, leaf)} does not answer ${item.name}`))
  if (route.kept) return keep(w, r, route.depth, queued)

  const depth = route.depth
  const answerer = route.take as ((args: unknown, scope: AnswerScope) => unknown) | TwoPhase
  const record = { ref: r.ref, kind: 'ask', name: item.name } as const
  const ended: { outcome?: Outcome } = {}
  handle(
    w,
    record,
    () => {
      if (typeof answerer === 'function') {
        ended.outcome = conclude(
          w,
          r.ref,
          within(w, r.ref, depth, (scope, refuse) => answerer(item.args, { ...scope, refuse })),
        )
        return
      }
      const entry = must(r.levels[depth]).entry
      let input = item.args
      const prepare = answerer.prepare
      if (prepare !== undefined) {
        const made = within(w, r.ref, depth, (scope, refuse) => prepare(item.args, { ...scope, refuse }))
        if (isRefusal(made) || isAnswered(made)) {
          ended.outcome = conclude(w, r.ref, made)
          return
        }
        if (isPrepared(made)) {
          if (thenable(made.input)) throw new Refused('a handler is synchronous, and so is what it prepares')
          apply(w, r.ref, made.next)
          input = made.input
        } else if (thenable(made)) {
          throw new Refused('a handler is synchronous')
        } else input = made
        if (current(w, r.ref).levels[depth]?.entry !== entry) {
          throw new Refused(`the prepare of ${item.name} left the state that answers it`)
        }
      }
      const id = nextId(w)
      const now = current(w, r.ref)
      const level = must(now.levels[depth])
      const target = `${now.ref} ${item.name}`
      w.s.work = put(w.s.work, id, {
        id,
        run: now.run,
        ref: now.ref,
        depth,
        where: whereOf(now.ref, level.node),
        kind: 'answer',
        name: item.name,
        flying: true,
        from: item.from,
        args: item.args,
        by: item.by,
        chain: { target, above: item.chain, depth: (item.chain?.depth ?? 0) + 1 },
        answer: answerer,
        done: undefined,
        progress: undefined,
      })
      w.s.busy++
      setRunning(w, {
        ...now,
        owed: now.owed + 1,
        levels: withLevel(now.levels, depth, { ...level, work: put(level.work, id, true) }),
      })
      askWork(w, item.from, item.by, id, true)
      w.out.push({ kind: 'launch', work: id, ref: now.ref, fn: answerer.work, input })
    },
    (error) => {
      ended.outcome = failedAsk(w, record, error)
    },
  )
  if (ended.outcome !== undefined) answer(w, item.from, ended.outcome)
}

/** The step is halted with more to handle: a defect, and what it had queued is dropped, so nothing halts it again. */
const halt = (w: Working): void => {
  w.halted = true
  defect(w, `the step ran ${w.s.limits.budget} handlers, which is its budget, and was halted with more to handle`, {
    inStep: true,
  })
  const dropped = (queued: Queued): void => {
    const { ref, item } = queued
    if (item.kind === 'ask') answer(w, item.from, failure('failed', `the step ${item.name} waited in was halted`))
    else {
      const type: unknown = (item.event as AnyEvent | undefined)?.type
      w.out.push({ kind: 'trace', about: 'dropped', line: `${ref}: ${String(type)} was dropped with a halted step` })
    }
  }
  for (let at = w.front.length - 1; at >= 0; at--) dropped(must(w.front[at]))
  for (let at = w.head; at < w.back.length; at++) dropped(must(w.back[at]))
  w.front.length = 0
  w.head = w.back.length
}

/** Handles what the step has queued, until nothing is left or its budget is passed. */
const drain = (w: Working): void => {
  while (w.front.length > 0 || w.head < w.back.length) {
    if (w.count >= w.s.limits.budget) return halt(w)
    const queued = must(w.front.length > 0 ? w.front.pop() : w.back[w.head++])
    if (queued.item.kind === 'event') takeEvent(w, queued, queued.item)
    else takeAsk(w, queued, queued.item)
  }
}

// ---- What was launched comes back ----

const settled = (w: Working, id: number, outcome: WorkOutcome): void => {
  const work = get(w.s.work, id)
  if (work === undefined) return
  w.s.work = drop(w.s.work, id)
  w.s.busy--
  if (!work.flying) return crossOff(w, work.ref, work.run)

  // What this work asked is given up with it
  gone(w, get(w.s.askedBy, id), workEnded)
  // Work that flies belongs to a state that is still entered, so its run is the one at its address
  const r = current(w, work.ref)
  const level = must(r.levels[work.depth])
  setRunning(w, {
    ...r,
    owed: r.owed - 1,
    levels: withLevel(r.levels, work.depth, {
      ...level,
      work: drop(level.work, id),
      write: level.write === id ? 0 : level.write,
    }),
  })
  if (work.from !== undefined) askWork(w, work.from, work.by, id, false)
  const unhandled = (): void => {
    if (!outcome.ok)
      defect(w, `${work.where}: its run failed and it declares no done: ${outcome.failure.message}`, { ref: r.ref })
  }
  if (w.refusing) {
    if (work.from !== undefined)
      answer(w, work.from, failure('unavailable', `the system takes no more steps, so ${work.name} was not finished`))
    // No handler runs, and a failure nothing was declared to handle is a defect all the same
    if (work.kind !== 'answer' && work.done === undefined) unhandled()
    return
  }

  if (work.kind === 'answer') {
    const two = must(work.answer)
    const record = { ref: r.ref, kind: 'done', name: work.name } as const
    const ended: { outcome?: Outcome } = {}
    handle(
      w,
      record,
      () =>
        void (ended.outcome = conclude(
          w,
          r.ref,
          within(w, r.ref, work.depth, (scope, refuse) => two.done(outcome, { ...scope, refuse, args: work.args })),
        )),
      (error) => {
        ended.outcome = failedAsk(w, record, error)
      },
    )
    if (work.from !== undefined) answer(w, work.from, must(ended.outcome))
    else {
      w.out.push({
        kind: 'trace',
        about: 'gone',
        line: `${work.where}: whoever asked ${work.name} has left, so its answer went nowhere`,
      })
    }
    return
  }

  const done = work.done
  if (done === undefined) return unhandled()
  handle(w, { ref: r.ref, kind: 'done', name: work.kind }, () =>
    apply(
      w,
      r.ref,
      within(w, r.ref, work.depth, (scope) => done(outcome, scope)),
    ),
  )
}

/** Hands over what work reported: to whoever asked, or to the `progress` its state declares, one update at a time. */
const progress = (w: Working, id: number, updates: readonly unknown[]): void => {
  if (w.refusing) return
  const flying = (): WorkEntry | undefined => {
    const work = get(w.s.work, id)
    return work !== undefined && work.flying ? work : undefined
  }
  const first = flying()
  if (first === undefined) return
  if (first.kind === 'answer') {
    if (first.from !== undefined) w.out.push({ kind: 'progress', to: first.from, updates })
    return
  }
  for (const [at, update] of updates.entries()) {
    // A handler of an update before this one may have dropped the work, which ends the batch
    const work = flying()
    if (work === undefined) return
    if (w.count >= w.s.limits.budget) {
      // Each update is a handler run, so a batch is held to the step's budget as what a step queues is
      halt(w)
      w.out.push({
        kind: 'trace',
        about: 'dropped',
        line: `${work.ref}: ${updates.length - at} of what its ${work.kind} said was dropped with a halted step`,
      })
      return
    }
    const handler = work.progress
    if (handler === undefined) return
    handle(w, { ref: work.ref, kind: 'progress', name: work.kind }, () =>
      apply(
        w,
        work.ref,
        within(w, work.ref, work.depth, (scope) => handler(update, scope)),
      ),
    )
  }
}

const expired = (w: Working, id: number): void => {
  const timer = get(w.s.timers, id)
  if (timer === undefined) return
  w.s.timers = drop(w.s.timers, id)
  const r = current(w, timer.ref)
  const level = must(r.levels[timer.depth])
  setRunning(w, {
    ...r,
    levels: withLevel(r.levels, timer.depth, { ...level, timers: level.timers.filter((set) => set.id !== id) }),
  })
  if (w.refusing) return
  handle(w, { ref: r.ref, kind: 'expired', name: timer.name }, () =>
    apply(
      w,
      r.ref,
      within(w, r.ref, timer.depth, (scope) => timer.arm.expired(scope)),
    ),
  )
}

const acquired = (w: Working, id: number, failed: WorkFailure | undefined): void => {
  const hold = get(w.s.holds, id)
  if (hold === undefined || (hold.status !== 'acquiring' && hold.status !== 'leaving')) return

  if (hold.status === 'leaving') {
    // Its state has gone: what was acquired is released, and what was not is owed nothing
    if (failed === undefined) {
      w.s.holds = put(w.s.holds, id, { ...hold, status: 'releasing' })
      w.out.push({ kind: 'release', hold: id, fn: hold.hold.release })
    } else {
      w.s.holds = drop(w.s.holds, id)
      w.s.busy--
      crossOff(w, hold.ref, hold.run)
    }
    return
  }

  // One being acquired belongs to a state that is still entered
  const r = current(w, hold.ref)
  w.s.busy--
  if (failed === undefined) w.s.holds = put(w.s.holds, id, { ...hold, status: 'held', since: ++w.s.order })
  else {
    const level = must(r.levels[hold.depth])
    w.s.holds = drop(w.s.holds, id)
    setRunning(w, {
      ...r,
      owed: r.owed - 1,
      levels: withLevel(r.levels, hold.depth, { ...level, holds: level.holds.filter((other) => other !== id) }),
    })
  }
  // Past the limit no handler runs, and a failure nothing was declared to handle is a defect all the same
  if (w.refusing && (failed === undefined || hold.hold.failed !== undefined)) return
  const record = { ref: r.ref, kind: 'acquired', name: hold.name } as const
  if (failed === undefined) {
    const handler = hold.hold.acquired
    if (handler !== undefined)
      handle(w, record, () =>
        apply(
          w,
          r.ref,
          within(w, r.ref, hold.depth, (scope) => handler(scope)),
        ),
      )
    return
  }
  const handler = hold.hold.failed
  if (handler === undefined) {
    defect(w, `${hold.where}: acquiring ${hold.name} failed and it declares no failed: ${failed.message}`, {
      ref: r.ref,
    })
    return
  }
  handle(w, record, () =>
    apply(
      w,
      r.ref,
      within(w, r.ref, hold.depth, (scope) => handler(failed, scope)),
    ),
  )
}

/** An event from what a state is acquiring or holds is handled as one the state raised. Any other is too late. */
const reported = (w: Working, id: number, event: AnyEvent): void => {
  const hold = reporting(w, id)
  if (hold === undefined || w.refusing) return
  w.back.push({ ref: hold.ref, item: { kind: 'event', event, inside: true, hold: id } })
}

const released = (w: Working, id: number, failed: WorkFailure | undefined): void => {
  const hold = get(w.s.holds, id)
  if (hold === undefined || hold.status !== 'releasing') return
  w.s.holds = drop(w.s.holds, id)
  w.s.busy--
  if (failed !== undefined)
    defect(w, `${hold.where}: releasing ${hold.name} failed: ${failed.message}`, { ref: hold.ref })
  crossOff(w, hold.ref, hold.run)
}

// ---- Starting and stopping ----

const NO_DATA: Data = Object.freeze({})

const start = (w: Working, ref: string, state: Def, give: Data): void => {
  // Every start is a step: one that cannot be taken is logged as refused
  const problem =
    get(w.s.running, ref) !== undefined
      ? `${ref}: a state runs there already`
      : !defined(state)
        ? `${ref} was not built by define`
        : !table(give)
          ? `${ref} is given what is not its fields`
          : undefined
  const root = problem ?? compile(state, ref)
  if (typeof root === 'string') {
    w.handled.push({ ref, kind: 'start', name: 'start', outcome: 'refused' })
    return defect(w, `${root}, so nothing was started`, { ref, inStep: true })
  }
  handle(w, { ref, kind: 'start', name: 'start' }, () => {
    const run = nextId(w)
    const value: Value = Object.freeze({ at: '', data: NO_DATA })
    place(w, { ref, run, levels: [], data: NO_DATA, value, kept: empty(), owed: 0 }, root, -1, [], give)
  })
}

const stop = (w: Working, ref: string | undefined): void => {
  const stopped: Running[] = []
  if (ref === undefined) {
    each(w.s.running, (r) => stopped.push(r))
    stopped.sort((a, b) => b.run - a.run)
  } else {
    const r = get(w.s.running, ref)
    if (r !== undefined) stopped.push(r)
  }
  const gaveUp: string[] = []
  const id = ++w.s.order
  let runs = 0
  for (const r of stopped) {
    for (let depth = r.levels.length - 1; depth >= 0; depth--) leave(w, r.ref, depth, true, gaveUp)
    endKept(w, r.ref, current(w, r.ref).kept, 'the state it was kept under was left')
    w.s.running = drop(w.s.running, r.ref)
    if (r.owed > 0) {
      w.s.gone = put(w.s.gone, r.run, { owed: r.owed, stop: id })
      runs++
    }
    w.handled.push({ ref: r.ref, kind: 'stop', name: 'stop', outcome: 'ok' })
    w.changes.push({ ref: r.ref, fields: [], moved: true })
  }
  if (runs === 0) w.out.push({ kind: 'stopped', ref, gaveUp })
  else w.s.stopping = put(w.s.stopping, id, { ref, gaveUp, runs })
}

/** An ask arrives. One made by work nests under the asks that work answers, and is refused past the limit on depth. */
const ask = (w: Working, input: Input & { kind: 'ask' }): void => {
  let chain: Chain | undefined
  if (input.by !== undefined) {
    // Work is named by a number: anything else names none, and the ask ends as one made by work that has ended
    const by = typeof input.by === 'number' ? get(w.s.work, input.by) : undefined
    if (by === undefined || !by.flying) return answer(w, input.from, workEnded(input.name))
    chain = by.chain
    const depth = chain === undefined ? 0 : chain.depth
    if (depth >= w.s.limits.asks) {
      // Only here is the chain read through, the outermost ask first
      const names: string[] = []
      for (let link = chain; link !== undefined; link = link.above) names.push(link.target)
      names.reverse()
      const target = `${input.to} ${input.name}`
      const first = names.indexOf(target)
      const message =
        first === -1
          ? `Ask depth exceeded (${depth}): ${[...names, target].join(' -> ')}`
          : `Ask cycle (depth ${depth}): ${[...names.slice(first), target].join(' -> ')}`
      defect(w, message, { ref: by.ref })
      return answer(w, input.from, failure('failed', message))
    }
  }
  w.back.push({
    ref: input.to,
    item: { kind: 'ask', name: input.name, args: input.args, from: input.from, by: input.by, chain },
  })
}

// ---- The step ----

/** What a step that ran committed is checked against: each changed state's invariants, which only observe. */
const checkInvariants = (w: Working, refs: readonly string[]): void => {
  for (const ref of refs) {
    const r = get(w.s.running, ref)
    if (r === undefined) continue
    for (const { node } of r.levels) {
      for (const [name, holds] of node.invariants) {
        const where = whereOf(ref, node)
        let got: boolean | string
        try {
          got = holds(r.value)
        } catch (error) {
          defect(w, `${where}: its invariant ${name} threw: ${textOf(error)}`, { ref, error, inStep: true })
          continue
        }
        if (got === false || typeof got === 'string') {
          defect(w, `${where}: its invariant ${name} does not hold${typeof got === 'string' ? `: ${got}` : ''}`, {
            ref,
            inStep: true,
          })
        }
      }
    }
  }
}

const KEYS = Object.freeze([
  'limits',
  'now',
  'ids',
  'order',
  'steps',
  'spent',
  'busy',
  'running',
  'work',
  'holds',
  'timers',
  'askers',
  'askedBy',
  'gone',
  'stopping',
] as const satisfies readonly (keyof Cfg)[])

const finish = (w: Working, before: Config): Stepped => {
  if (w.handled.length === 0) {
    const was = open(before)
    // `order` only names places, so an input that moved nothing else gives back the configuration it was given
    const same = KEYS.every((key) => key === 'order' || w.s[key] === was[key])
    return { config: same ? before : close(Object.freeze(w.s)), outputs: w.out }
  }
  const changed: Record<string, Changed> = Object.create(null)
  for (const { ref, fields, moved } of w.changes) {
    const so = changed[ref]
    changed[ref] = {
      fields: [...new Set([...(so?.fields ?? []), ...fields])].sort(),
      moved: moved || (so?.moved ?? false),
      at: get(w.s.running, ref)?.value.at,
    }
  }
  const refs = Object.keys(changed)
  checkInvariants(w, refs)

  const outputs: Output[] = refs.length === 0 ? [...w.out] : [{ kind: 'publish', changed: refs }, ...w.out]
  const left: Record<string, number> = Object.create(null)
  for (const output of outputs) left[output.kind] = (left[output.kind] ?? 0) + 1
  outputs.push({
    kind: 'log',
    step: {
      number: w.number,
      now: w.now,
      began: w.input.kind,
      status: w.halted ? 'halted' : 'committed',
      handled: w.handled,
      changed,
      left,
    },
  })
  w.s.steps = w.number
  w.s.now = w.now
  return { config: close(Object.freeze(w.s)), outputs }
}

const DEFAULTS: Limits = Object.freeze({ budget: 1000, keep: 64, steps: Number.POSITIVE_INFINITY, asks: 64 })
const LEAST = Object.freeze({ budget: 1, keep: 0, steps: 0, asks: 1 } as const satisfies Limits)
const LIMITS = Object.freeze(Object.keys(LEAST) as (keyof Limits)[])

/** The limits a configuration is made with, or a throw for one that is no count. */
const limitsOf = (setup: Setup): Limits => {
  const limits = { ...DEFAULTS, ...setup.limits }
  for (const name of LIMITS) {
    const limit: unknown = limits[name]
    const count = typeof limit === 'number' && (Number.isInteger(limit) || limit === Number.POSITIVE_INFINITY)
    if (!count || limit < LEAST[name])
      throw new TypeError(`the limit ${name} is ${String(limit)}, and is a whole number of at least ${LEAST[name]}`)
  }
  return Object.freeze(limits)
}

const create = (setup: Setup = {}): Config =>
  close(
    Object.freeze({
      limits: limitsOf(setup),
      now: Number.NEGATIVE_INFINITY,
      ids: 0,
      order: 0,
      steps: 0,
      spent: false,
      busy: 0,
      running: empty<Running>(),
      work: empty<WorkEntry>(),
      holds: empty<HoldEntry>(),
      timers: empty<TimerEntry>(),
      askers: empty<Asker>(),
      askedBy: empty<Asker>(),
      gone: empty<Gone>(),
      stopping: empty<Stopping>(),
    }),
  )

const text = (value: unknown): boolean => typeof value === 'string'
const count = (value: unknown): boolean => typeof value === 'number'

/** What each kind of input must say for a step to be taken on it. What it carries is looked at where it is used. */
const SAYS: Readonly<Record<string, Readonly<Record<string, (value: unknown) => boolean>>>> = Object.freeze({
  start: { ref: text },
  stop: { ref: (value: unknown) => value === undefined || text(value) },
  event: { to: text },
  ask: { to: text, name: text, from: text },
  progress: { work: count, updates: Array.isArray },
  'asker-gone': { from: text },
  settled: { work: count },
  expired: { timer: count },
  acquired: { hold: count },
  reported: { hold: count },
  released: { hold: count },
})

/**
 * How something ended, as an outcome made here from what the input said, each field read once. What cannot be
 * read is `wrong`. Work that ended in what cannot be read failed. An acquire or a release gives nothing but
 * whether it went well, so one that does not say it failed is taken to have gone well: that reading leaks
 * nothing, since what may be held is then released.
 */
const ended = (kind: string, outcome: unknown): { outcome: WorkOutcome | Settled; wrong?: string } => {
  const read = (field: string): unknown => {
    const held = table(outcome) ? Object.getOwnPropertyDescriptor(outcome, field) : undefined
    return held !== undefined && 'value' in held ? held.value : undefined
  }
  let wrong: string | undefined
  try {
    // Frozen here, so that what hides a getter from one look is found now, while how it ended can still be said
    freeze(outcome)
  } catch (error) {
    wrong = textOf(error)
  }
  const failed = (message: string): { outcome: WorkOutcome; wrong: string } => ({
    outcome: { ok: false, failure: { kind: 'failed', message } },
    wrong: message,
  })
  const ok = read('ok')
  if (typeof ok !== 'boolean') wrong ??= 'it does not say whether it went well'
  if (kind !== 'settled' && ok !== false) return { outcome: { ok: true }, ...(wrong === undefined ? {} : { wrong }) }
  if (wrong !== undefined) return failed(wrong)
  if (ok === true) return { outcome: { ok: true, value: read('value') } }
  const failure = read('failure')
  if (!table(failure) || !text(failure['kind']) || !text(failure['message']))
    return failed('it failed, and does not say how')
  return { outcome: { ok: false, failure: failure as unknown as WorkFailure } }
}

/**
 * An input as the fields it held when it arrived: each is read once, here, and no getter is called to read it.
 * What is no input is not taken, and what is wrong with it is given instead: one that is not a plain object, one
 * that reads a field through a getter, one of no kind, and one that does not say what its kind must.
 */
const arrived = (input: unknown): { input: Input; wrong?: string } | string => {
  if (!table(input)) return 'it is not a plain object'
  const fields: Record<string, unknown> = {}
  for (const key of Object.keys(input)) {
    const held = Object.getOwnPropertyDescriptor(input, key)
    if (held === undefined) continue
    if (!('value' in held)) return `it reads ${key} through a getter, so it is not one input`
    fields[key] = held.value
  }
  const kind = fields['kind']
  const says = typeof kind === 'string' && Object.hasOwn(SAYS, kind) ? SAYS[kind] : undefined
  if (says === undefined) return `its kind is ${String(kind)}, which is no kind of input`
  for (const [field, right] of Object.entries(says)) {
    if (!right(fields[field])) return `it is a ${String(kind)} whose ${field} is ${String(fields[field])}`
  }
  if (kind !== 'settled' && kind !== 'acquired' && kind !== 'released') return { input: fields as unknown as Input }
  const { outcome, wrong } = ended(kind, fields['outcome'])
  fields['outcome'] = outcome
  return { input: fields as unknown as Input, ...(wrong === undefined ? {} : { wrong }) }
}

const step = (config: Config, given: Input, unit: Unit = (run) => run()): Stepped => {
  const cfg = open(config)
  let read: ReturnType<typeof arrived>
  try {
    read = arrived(given)
  } catch (error) {
    // Looking at what was handed over threw, which no value does
    read = `it could not be read: ${textOf(error)}`
  }
  const input = typeof read === 'string' ? ({ at: cfg.now, kind: 'stop' } satisfies Input) : read.input
  const w: Working = {
    s: { ...cfg },
    input,
    unit,
    // Time does not go back, and an `at` that is no time, no number or none that ends, gives none
    now: Number.isFinite(input.at) && input.at > cfg.now ? input.at : cfg.now,
    number: cfg.steps + 1,
    refusing: cfg.steps >= cfg.limits.steps,
    out: [],
    back: [],
    head: 0,
    front: [],
    handled: [],
    changes: [],
    count: 0,
    halted: false,
    moved: false,
  }
  if (typeof read === 'string') {
    defect(w, `an input was not taken: ${read}`)
    return finish(w, config)
  }
  if (read.wrong !== undefined) defect(w, `an input did not say how something ended: ${read.wrong}`)

  if (w.refusing && (input.kind === 'start' || input.kind === 'event' || input.kind === 'ask')) {
    if (!cfg.spent) {
      defect(w, `the system has taken the ${cfg.limits.steps} steps it is allowed, and takes only a stop now`)
      w.s.spent = true
    }
    if (input.kind === 'ask')
      answer(w, input.from, failure('unavailable', `the system takes no more steps, so ${input.name} was not taken`))
    return finish(w, config)
  }

  // What an input hands a handler is frozen through, so that a handler cannot make the input another input
  try {
    if (input.kind === 'event' || input.kind === 'reported') eventOf(input.event)
    if (input.kind === 'ask') freeze(input.args)
    if (input.kind === 'start') freeze(input.given)
    if (input.kind === 'progress') freeze(input.updates)
  } catch (error) {
    // An input that is not one value is not taken: no handler sees it
    const why = textOf(error)
    defect(w, `an input was not taken: ${why}`)
    if (input.kind === 'ask') answer(w, input.from, failure('failed', `${input.name} was not taken: ${why}`))
    return finish(w, config)
  }

  switch (input.kind) {
    case 'start':
      start(w, input.ref, input.state, input.given === undefined ? {} : input.given)
      break
    case 'stop':
      stop(w, input.ref)
      break
    case 'event':
      w.back.push({ ref: input.to, item: { kind: 'event', event: input.event, inside: false } })
      break
    case 'ask':
      ask(w, input)
      break
    case 'progress':
      progress(w, input.work, input.updates)
      break
    case 'asker-gone':
      gone(w, get(w.s.askers, input.from))
      break
    case 'settled':
      settled(w, input.work, input.outcome)
      break
    case 'expired':
      expired(w, input.timer)
      break
    case 'acquired':
      acquired(w, input.hold, input.outcome.ok ? undefined : input.outcome.failure)
      break
    case 'reported':
      reported(w, input.hold, input.event)
      break
    case 'released':
      released(w, input.hold, input.outcome.ok ? undefined : input.outcome.failure)
      break
  }
  drain(w)
  return finish(w, config)
}

const snapshot = (config: Config): Readonly<Record<string, Value>> => {
  const all: Record<string, Value> = Object.create(null)
  each(open(config).running, (r) => {
    all[r.ref] = r.value
  })
  return Object.freeze(all)
}

/** The kernel. */
export const core: Kernel = {
  gate,
  create,
  step,
  read: (config, ref) => get(open(config).running, ref)?.value,
  snapshot,
  idle: (config) => open(config).busy === 0,
}
