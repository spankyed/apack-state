// The reference: the contract as the simplest program that meets it. It is written to be read and to be right, not
// to be fast: every lookup is a scan, and every change copies what it changes. The kernel is held to it.
//
// A configuration is a value that is never written to. A step works on a copy of its bindings, and a handler that
// fails is undone by putting back the configuration it began with and cutting off what it added to the step's
// outputs and queue.
import { gate } from './gate.ts'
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

// ---- The configuration ----

/** One state running at an address. `entered[depth]` names this entry of the state at that depth; 0 is the root. */
interface Running {
  readonly ref: string
  /** Which run of the address this is. */
  readonly run: number
  readonly def: Def
  readonly path: readonly string[]
  readonly entered: readonly number[]
  readonly data: Data
  /** How many times its path has changed. */
  readonly moves: number
}

/** Work that was launched and has not settled. Not `flying`, it was dropped and is only waited for. */
interface WorkEntry {
  readonly id: number
  readonly run: number
  readonly ref: string
  /** The entry of the state that declares it. */
  readonly entry: number
  readonly where: string
  readonly kind: 'answer' | 'write' | 'run'
  readonly name: string
  readonly flying: boolean
  /** An answer's asker, until it leaves. */
  readonly from: string | undefined
  readonly args: unknown
  /** The work that made the ask this answers, where work did. */
  readonly by: number | undefined
  /** The asks this work answers at the end of, outermost first, each as `ref NAME`. Its own asks nest under them. */
  readonly chain: readonly string[]
}

interface HoldEntry {
  readonly id: number
  readonly run: number
  readonly ref: string
  readonly entry: number
  readonly where: string
  readonly name: string
  /** `leaving`: its state was left while it was being acquired, so it is released when that ends. */
  readonly status: 'acquiring' | 'held' | 'leaving' | 'releasing'
  readonly release: Hold['release']
}

interface TimerEntry {
  readonly id: number
  readonly entry: number
  readonly ref: string
  readonly name: string
}

type Item =
  | {
      readonly kind: 'event'
      readonly event: AnyEvent
      readonly origin: 'outside' | 'inside'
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
      /** The asks the work that made this one answers at the end of. Empty where no work asked. */
      readonly chain: readonly string[]
    }

/**
 * Something a state postponed. It is kept for the states under `parent`, and ends when that is left. The list of
 * them is in the order they were kept.
 */
interface Kept {
  readonly run: number
  readonly ref: string
  readonly parent: number
  readonly item: Item
}

/** A stop that waits for what it dropped to settle and what was held to be released. */
interface Stopping {
  readonly ref: string | undefined
  readonly runs: readonly number[]
  readonly gaveUp: readonly string[]
}

interface Cfg {
  readonly limits: Limits
  readonly now: Time
  /** The last identifier made. Runs, entries, work, holds and timers all draw on it. */
  readonly ids: number
  readonly steps: number
  /** Whether passing the limit on steps has been reported. */
  readonly spent: boolean
  readonly running: Readonly<Record<string, Running>>
  readonly work: readonly WorkEntry[]
  readonly holds: readonly HoldEntry[]
  readonly timers: readonly TimerEntry[]
  readonly kept: readonly Kept[]
  readonly stopping: readonly Stopping[]
}

const open = (config: Config): Cfg => config as unknown as Cfg
const close = (cfg: Cfg): Config => cfg as unknown as Config

// ---- A step in progress ----

interface Queued {
  readonly ref: string
  readonly item: Item
}

interface Change {
  readonly ref: string
  readonly fields: readonly string[]
  readonly moved: boolean
}

interface Working {
  cfg: Cfg
  readonly input: Input
  readonly unit: Unit
  readonly now: Time
  /** The number this step has if it turns out to be one. */
  readonly number: number
  /** Past the limit on steps: no handler runs. A stop is still taken, and what is owed is still settled. */
  readonly refusing: boolean
  readonly out: Output[]
  readonly queue: Queued[]
  head: number
  readonly handled: Handled[]
  readonly changes: Change[]
  /** How many handlers have run. */
  count: number
  halted: boolean
}

/** A change a handler returned that cannot be made. */
class Refused extends Error {}

const must = <T>(value: T | undefined): T => {
  if (value === undefined) throw new Error('the reference lost track of something it holds')
  return value
}

const textOf = (error: unknown): string => (error instanceof Error ? error.message : String(error))

const nextId = (w: Working): number => {
  w.cfg = { ...w.cfg, ids: w.cfg.ids + 1 }
  return w.cfg.ids
}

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

// ---- Definitions ----

/** A declaration: an own enumerable key of a definition, and nothing it inherits. */
const decl = <K extends keyof Def>(def: Def, key: K): Def[K] | undefined =>
  Object.prototype.propertyIsEnumerable.call(def, key) ? def[key] : undefined

/** An entry of a table by a name from outside: its own, or nothing. */
const own = <T>(table: Readonly<Record<string, T>> | undefined, name: string): T | undefined =>
  table !== undefined && Object.prototype.propertyIsEnumerable.call(table, name) ? table[name] : undefined

const fieldsOf = (def: Def): string[] => Object.keys(decl(def, 'data') ?? {})

/** The definitions along a path, the root's first. */
const defsOn = (root: Def, path: readonly string[]): Def[] => {
  const defs = [root]
  let at = root
  for (const name of path) {
    at = must(own(decl(at, 'states'), name))
    defs.push(at)
  }
  return defs
}

const whereOf = (ref: string, path: readonly string[]): string => (path.length === 0 ? ref : `${ref}:${path.join('.')}`)

/** What is wrong with what a state declares to be called: each must be a function where one is needed. */
const uncallable = (def: Def, where: string): string | undefined => {
  const fn = (value: unknown): boolean => typeof value === 'function'
  const maybe = (value: unknown): boolean => value === undefined || fn(value)
  for (const key of ['on', 'internal', 'answers', 'arms', 'holds', 'invariants', 'data', 'states'] as const) {
    const declared: unknown = decl(def, key)
    if (declared !== undefined && !table(declared)) return `${where} declares ${key} that is not a table`
  }
  for (const kind of ['write', 'run'] as const) {
    const own: unknown = decl(def, kind)
    if (own === undefined) continue
    if (!table(own)) return `${where} declares a ${kind} that is not a declaration`
    if (!fn(own['work'])) return `${where} declares a ${kind} with no work`
    if (kind === 'write' ? !fn(own['done']) : !maybe(own['done'])) return `${where} declares a ${kind} with no done`
    if (!maybe(own['args'])) return `${where} declares a ${kind} whose args is not a function`
    if (!maybe(own['progress'])) return `${where} declares a ${kind} whose progress is not a function`
  }
  for (const [name, hold] of Object.entries<unknown>(decl(def, 'holds') ?? {})) {
    if (!table(hold) || !fn(hold['acquire']) || !fn(hold['release']))
      return `${where} holds ${name} with no acquire or no release`
    if (!maybe(hold['args']) || !maybe(hold['acquired']) || !maybe(hold['failed']))
      return `${where} holds ${name} with an args, acquired or failed that is not a function`
  }
  for (const [name, answerer] of Object.entries<unknown>(decl(def, 'answers') ?? {})) {
    if (fn(answerer)) continue
    if (!table(answerer) || !fn(answerer['work']) || !fn(answerer['done']))
      return `${where} answers ${name} with no work or no done`
    if (!maybe(answerer['prepare'])) return `${where} answers ${name} with a prepare that is not a function`
  }
  for (const key of ['on', 'internal'] as const) {
    for (const [name, handler] of Object.entries(decl(def, key) ?? {})) {
      if (!fn(handler)) return `${where} handles ${name} with what is not a function`
    }
  }
  for (const [name, arm] of Object.entries<unknown>(decl(def, 'arms') ?? {})) {
    if (!table(arm) || !fn(arm['expired'])) return `${where} arms ${name} with no expired`
    const after = arm['after']
    if (after !== undefined && !(typeof after === 'number' && Number.isFinite(after) && after >= 0))
      return `${where} arms ${name} for ${String(after)}, which is not a time to wait`
    const whenArmed = arm['whenArmed']
    if (whenArmed !== undefined && whenArmed !== 'restart' && whenArmed !== 'ignore')
      return `${where} arms ${name} to ${String(whenArmed)} when it is set, which is neither restart nor ignore`
  }
  for (const [name, holds] of Object.entries(decl(def, 'invariants') ?? {})) {
    if (!fn(holds)) return `${where} declares an invariant ${name} that is not a function`
  }
  if (!maybe(decl(def, 'setup'))) return `${where} declares a setup that is not a function`
  const postpones: unknown = decl(def, 'postpones')
  if (postpones !== undefined && !(Array.isArray(postpones) && postpones.every((name) => typeof name === 'string')))
    return `${where} postpones what is not a list of names`
  return undefined
}

const wrong = (def: Def, above: readonly string[], where: string, writes?: string): string | undefined => {
  if (!table(def)) return `${where} is not a definition`
  if (decl(def, 'write') !== undefined) {
    if (writes !== undefined) return `${where} declares a write, and so does ${writes} above it`
    writes = where
  }
  const called = uncallable(def, where)
  if (called !== undefined) return called
  const fields = fieldsOf(def)
  for (const field of fields) {
    if (field === '__proto__') return `${where} declares a field named __proto__`
    if (above.includes(field)) return `${where} declares the field ${field}, which a state above it declares`
  }
  const states = decl(def, 'states')
  const initial = decl(def, 'initial')
  if ((states === undefined) !== (initial === undefined))
    return `${where} declares states without initial, or initial without states`
  if (states === undefined) return undefined
  const names = Object.keys(states)
  if (names.length === 0) return `${where} declares no state under states`
  if (typeof initial === 'string' && own(states, initial) === undefined)
    return `${where} starts in ${initial}, which is not one of its states`
  for (const name of names) {
    if (name.includes('.') || name === '') return `${where} has a state named \`${name}\``
    const found = wrong(own(states, name) as Def, [...above, ...fields], `${where}.${name}`, writes)
    if (found !== undefined) return found
  }
  return undefined
}

// ---- Data ----

/** Whether a value is a plain object or an array: what a kernel reads into and freezes. Anything else is opaque. */
const plain = (value: object): boolean => {
  const proto: unknown = Object.getPrototypeOf(value)
  return proto === null || proto === Object.prototype || Array.isArray(value)
}

/** A table of declarations or fields: a plain object that is no array. */
const table = (value: unknown): value is Readonly<Record<string, unknown>> =>
  typeof value === 'object' && value !== null && !Array.isArray(value) && plain(value)

/** Whether a table has a field of its own that is listed: the only fields of a change or of what is given. */
const lists = (fields: object, field: string): boolean => Object.prototype.propertyIsEnumerable.call(fields, field)

/** Throws `Refused` for a getter anywhere in a value's plain objects and arrays, having changed nothing. */
const single = (value: unknown, seen = new Set<object>()): void => {
  if (typeof value !== 'object' || value === null || seen.has(value) || !plain(value)) return
  seen.add(value)
  // Every own key, whatever it is and whether or not it is listed, and no getter is called to look
  for (const key of Reflect.ownKeys(value)) {
    const held = Object.getOwnPropertyDescriptor(value, key)
    if (held === undefined) continue
    // A getter may answer differently each time it is read, which freezing does not end
    if (!('value' in held)) throw new Refused(`a value reads ${String(key)} through a getter, so it is not one value`)
    single(held.value, seen)
  }
}

const frozen = (value: unknown, seen: Set<object>): void => {
  if (typeof value !== 'object' || value === null || seen.has(value) || !plain(value)) return
  seen.add(value)
  Object.freeze(value)
  for (const key of Reflect.ownKeys(value)) {
    const held = Object.getOwnPropertyDescriptor(value, key)
    if (held === undefined) continue
    // Once it is frozen a value cannot say of a key what is not so, so one that hid a getter until now is found
    if (!('value' in held)) throw new Refused(`a value reads ${String(key)} through a getter, so it is not one value`)
    frozen(held.value, seen)
  }
}

/**
 * Freezes a value through its plain objects and arrays, or throws `Refused` for one that is not one value and
 * leaves it as it was. One that is frozen already is walked all the same, since what is frozen at its top may
 * hold what is not.
 */
const freeze = (value: unknown): void => {
  single(value)
  frozen(value, new Set())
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

/** Whether a value is what `await` would wait for: an object or a function whose `then` is a function. */
const thenable = (value: unknown): boolean =>
  ((typeof value === 'object' && value !== null) || typeof value === 'function') &&
  typeof (value as { then?: unknown }).then === 'function'

/** The fields a state at `depth` may read: its own and those of the states above it. */
const visible = (r: Running, depth: number): Data => {
  const defs = defsOn(r.def, r.path)
  const data: Record<string, unknown> = {}
  for (let d = 0; d <= depth; d++) for (const field of fieldsOf(must(defs[d]))) data[field] = r.data[field]
  return Object.freeze(data)
}

const valueOf = (r: Running): Value => Object.freeze({ at: r.path.join('.'), data: r.data })

const setRunning = (w: Working, r: Running | undefined, ref: string): void => {
  const running: Record<string, Running> = Object.assign(Object.create(null), w.cfg.running)
  if (r === undefined) delete running[ref]
  else running[ref] = r
  w.cfg = { ...w.cfg, running }
}

const current = (w: Working, ref: string): Running => must(w.cfg.running[ref])

// ---- Leaving and entering ----

const endKept = (w: Working, kept: Kept, why: string): void => {
  if (kept.item.kind === 'ask')
    answer(w, kept.item.from, failure('unavailable', `${kept.item.name} was kept and ${why}`))
  else w.out.push({ kind: 'trace', about: 'dropped', line: `${kept.ref}: ${kept.item.event.type} was kept and ${why}` })
}

/**
 * Takes down what the entries in `leaving` own, innermost first: timers are taken back, standing work is dropped,
 * what is held is released, and what was kept for the states under them ends. Returns the writes given up.
 */
const leave = (w: Working, leaving: readonly number[], stopping: boolean): string[] => {
  const gaveUp: string[] = []
  for (const entry of leaving) {
    for (const timer of w.cfg.timers.filter((timer) => timer.entry === entry)) {
      w.out.push({ kind: 'untimer', timer: timer.id })
    }
    w.cfg = { ...w.cfg, timers: w.cfg.timers.filter((timer) => timer.entry !== entry) }

    for (const work of w.cfg.work.filter((work) => work.entry === entry && work.flying)) {
      w.out.push({ kind: 'abort', id: work.id })
      gone(w, (_from, by) => by === work.id, workEnded)
      if (work.kind === 'answer') {
        const what = `${work.where}'s answer ${work.name}`
        if (stopping) gaveUp.push(what)
        else {
          defect(
            w,
            `${work.where} was left before the work of its answer ${work.name} had settled, so its done will not run`,
            {
              ref: work.ref,
              inStep: true,
            },
          )
        }
        // Its asker as it is now: work dropped earlier in this leaving may have been it, and was told then
        const from = w.cfg.work.find((other) => other.id === work.id)?.from
        if (from !== undefined) {
          answer(w, from, failure('abandoned', `${work.where} was left before ${work.name} had settled`))
        }
      } else if (work.kind === 'write') gaveUp.push(`${work.where}'s write`)
    }
    w.cfg = {
      ...w.cfg,
      // Dropped work answers nobody: its asker, if it had one, was told just now
      work: w.cfg.work.map((work) =>
        work.entry === entry && work.flying ? { ...work, flying: false, from: undefined } : work,
      ),
    }

    w.cfg = {
      ...w.cfg,
      holds: w.cfg.holds.map((hold): HoldEntry => {
        if (hold.entry !== entry) return hold
        if (hold.status === 'held') {
          w.out.push({ kind: 'release', hold: hold.id, fn: hold.release })
          return { ...hold, status: 'releasing' }
        }
        if (hold.status === 'acquiring') {
          w.out.push({ kind: 'abort', id: hold.id })
          return { ...hold, status: 'leaving' }
        }
        return hold
      }),
    }

    for (const kept of w.cfg.kept.filter((kept) => kept.parent === entry))
      endKept(w, kept, 'the state it was kept under was left')
    w.cfg = { ...w.cfg, kept: w.cfg.kept.filter((kept) => kept.parent !== entry) }
  }
  return gaveUp
}

/** What `args` makes of a state's data, or that it threw: a defect, and the declaration asks for nothing. */
const argsOf = (
  w: Working,
  r: Running,
  depth: number,
  what: string,
  args: ((data: Data) => unknown) | undefined,
): { readonly input: unknown } | undefined => {
  if (args === undefined) return { input: undefined }
  try {
    return { input: args(visible(r, depth)) }
  } catch (error) {
    defect(
      w,
      `${whereOf(r.ref, r.path.slice(0, depth))}: the args of its ${what} threw, so it was not started: ${textOf(error)}`,
      {
        ref: r.ref,
        error,
        inStep: true,
      },
    )
    return undefined
  }
}

/** Starts what the state at `depth` declares for as long as it is active, then runs its `setup`. */
const enter = (w: Working, ref: string, depth: number): void => {
  const r = current(w, ref)
  const def = must(defsOn(r.def, r.path)[depth])
  const entry = must(r.entered[depth])
  const where = whereOf(ref, r.path.slice(0, depth))

  for (const [name, hold] of Object.entries(decl(def, 'holds') ?? {})) {
    const made = argsOf(w, r, depth, `hold ${name}`, hold.args)
    if (made === undefined) continue
    const id = nextId(w)
    w.cfg = {
      ...w.cfg,
      holds: [...w.cfg.holds, { id, run: r.run, ref, entry, where, name, status: 'acquiring', release: hold.release }],
    }
    w.out.push({ kind: 'acquire', hold: id, ref, fn: hold.acquire, input: made.input, release: hold.release })
  }

  for (const kind of ['write', 'run'] as const) {
    const declared = decl(def, kind)
    if (declared === undefined) continue
    const made = argsOf(w, r, depth, kind, declared.args)
    if (made === undefined) continue
    const id = nextId(w)
    w.cfg = {
      ...w.cfg,
      work: [
        ...w.cfg.work,
        {
          id,
          run: r.run,
          ref,
          entry,
          where,
          kind,
          name: kind,
          flying: true,
          from: undefined,
          args: undefined,
          by: undefined,
          chain: [],
        },
      ],
    }
    w.out.push({ kind: 'launch', work: id, ref, fn: declared.work, input: made.input })
  }

  const setup = decl(def, 'setup')
  if (setup !== undefined) within(w, ref, depth, (scope) => setup(scope))
}

/**
 * Puts a running state on a path: the states at depths up to `keep` stay as they are, those below are left, and
 * `target` is entered from there, on to the state each compound state starts in. Nothing is changed before all of
 * it is known to be allowed.
 */
const place = (
  w: Working,
  r: Running,
  keep: number,
  target: readonly string[],
  give: Data,
  starting: boolean,
): void => {
  const data: Record<string, unknown> = {}
  const declared = new Set<string>()
  const touched = new Set<string>(Object.keys(give))
  const path: string[] = []
  const defs: Def[] = []

  const add = (def: Def): void => {
    const depth = defs.length
    defs.push(def)
    for (const field of fieldsOf(def)) {
      declared.add(field)
      if (depth > keep) touched.add(field)
      const value = lists(give, field) ? give[field] : depth <= keep ? r.data[field] : must(decl(def, 'data'))[field]
      if (value === given) throw new Refused(`${whereOf(r.ref, path)} is entered without its field ${field}`)
      data[field] = value
    }
  }

  let def = r.def
  add(def)
  for (const name of target) {
    const child = own(decl(def, 'states'), name)
    if (child === undefined) throw new Refused(`${whereOf(r.ref, path)} has no state ${name}`)
    def = child
    path.push(name)
    add(def)
  }
  for (;;) {
    const states = decl(def, 'states')
    if (states === undefined) break
    const initial = decl(def, 'initial')
    const name: unknown = typeof initial === 'function' ? initial(Object.freeze({ ...data })) : initial
    const child = typeof name === 'string' ? own(states, name) : undefined
    if (child === undefined)
      throw new Refused(`${whereOf(r.ref, path)} starts in ${String(name)}, which is not one of its states`)
    def = child
    path.push(name as string)
    add(def)
  }
  for (const field of Object.keys(give)) {
    if (!declared.has(field)) throw new Refused(`no state on ${whereOf(r.ref, path)} declares the field ${field}`)
  }

  const leaving = r.entered.slice(keep + 1).reverse()
  const held = w.cfg.work.find((work) => work.kind === 'write' && leaving.includes(work.entry))
  if (held !== undefined)
    throw new Refused(`${held.where} is left only by its write's done, and its write has not settled`)

  for (const field of Object.keys(data)) freeze(data[field])
  for (const state of defsOn(r.def, r.path).slice(keep + 1)) for (const field of fieldsOf(state)) touched.add(field)

  const entered = r.entered.slice(0, keep + 1)
  while (entered.length < defs.length) entered.push(nextId(w))
  setRunning(w, { ...r, path, entered, data: Object.freeze(data), moves: starting ? 0 : r.moves + 1 }, r.ref)
  w.changes.push({ ref: r.ref, fields: [...touched], moved: true })

  leave(w, leaving, false)
  for (let depth = keep + 1; depth < defs.length; depth++) enter(w, r.ref, depth)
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
    const declared = defsOn(r.def, r.path).flatMap(fieldsOf)
    const data: Record<string, unknown> = { ...r.data }
    for (const field of fields) {
      if (!declared.includes(field))
        throw new Refused(`no state on ${whereOf(ref, r.path)} declares the field ${field}`)
      const value = (give as Data)[field]
      if (value === given) throw new Refused(`the field ${field} is set to the mark for a field that must be given`)
      data[field] = value
    }
    for (const field of fields) freeze(data[field])
    setRunning(w, { ...r, data: Object.freeze(data) }, ref)
    w.changes.push({ ref, fields, moved: false })
    return
  }

  if (typeof next.at !== 'string') throw new Refused('the at of a change is a path')
  const target = next.at === '' ? [] : next.at.split('.')
  if (target.length === 0) throw new Refused('the root is left only by a stop')
  let keep = 0
  while (keep < target.length && keep < r.path.length && target[keep] === r.path[keep]) keep++
  // A state the path is in or under is left and entered again
  if (keep === target.length) keep = target.length - 1
  place(w, r, keep, target, give as Data, false)
}

// ---- Handlers ----

/**
 * Runs `body`, a handler, with a scope for the state at `depth`, and ends the scope when it returns: before the
 * change it returned is made, so nothing the move calls can use it.
 */
function within<T>(w: Working, ref: string, depth: number, body: (scope: StepScope, answering: AnswerScope) => T): T {
  const r = current(w, ref)
  const where = whereOf(ref, r.path.slice(0, depth))
  let live = true
  const alive = (): void => {
    if (!live) throw new Error(`${where}: a scope was used after the handler it was given to had returned`)
  }
  /** The first thing the scope refused to do. A handler that was refused has failed, whether or not it caught it. */
  let broke: { readonly error: unknown } | undefined
  const held = <A extends unknown[], T>(does: (...args: A) => T) => {
    return (...args: A): T => {
      try {
        return does(...args)
      } catch (error) {
        if (live) broke ??= { error }
        throw error
      }
    }
  }
  const timerAt = (name: string): { arm: Arm; entry: number } => {
    const now = current(w, ref)
    const defs = defsOn(now.def, now.path)
    for (let d = Math.min(depth, defs.length - 1); d >= 0; d--) {
      const arm = own(decl(must(defs[d]), 'arms'), name)
      if (arm !== undefined) return { arm, entry: must(now.entered[d]) }
    }
    throw new Error(`${where}: no timer ${name} is declared on it or above it`)
  }
  const takeBack = (entry: number, name: string): boolean => {
    const set = w.cfg.timers.find((timer) => timer.entry === entry && timer.name === name)
    if (set === undefined) return false
    w.cfg = { ...w.cfg, timers: w.cfg.timers.filter((timer) => timer !== set) }
    w.out.push({ kind: 'untimer', timer: set.id })
    return true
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
    at: r.path.join('.'),
    data: visible(r, depth),
    now: w.now,
    raise: held((event) => {
      alive()
      said(event)
      w.queue.push({ ref, item: { kind: 'event', event, origin: 'inside' } })
    }),
    tell: held((to: string | Peer, event) => {
      alive()
      said(event)
      if (typeof to === 'string') w.queue.push({ ref: to, item: { kind: 'event', event, origin: 'outside' } })
      else w.out.push({ kind: 'send', peer: to.peer, event })
    }),
    arm: held((name, ms) => {
      alive()
      const { arm, entry } = timerAt(name)
      const after = ms ?? arm.after
      if (typeof after !== 'number' || !Number.isFinite(after) || after < 0) {
        throw new Error(`${where}: the timer ${name} is set for ${String(after)}, which is not a time to wait`)
      }
      const set = w.cfg.timers.some((timer) => timer.entry === entry && timer.name === name)
      if (set && arm.whenArmed === 'ignore') return
      takeBack(entry, name)
      const id = nextId(w)
      w.cfg = { ...w.cfg, timers: [...w.cfg.timers, { id, entry, ref, name }] }
      w.out.push({ kind: 'timer', timer: id, after })
    }),
    disarm: held((name) => {
      alive()
      takeBack(timerAt(name).entry, name)
    }),
  }
  const answering: AnswerScope = {
    ...scope,
    refuse: (kind: string, message: string, data?: Data) => {
      alive()
      return new Refusal(kind, message, data)
    },
  }
  try {
    const made = body(scope, answering)
    if (broke !== undefined) throw broke.error
    return made
  } finally {
    live = false
  }
}

/** What was kept under a running state goes to the front of the queue, oldest first. Its path has just changed. */
const requeue = (w: Working, ref: string): void => {
  const r = w.cfg.running[ref]
  if (r === undefined) return
  const due = w.cfg.kept.filter((kept) => kept.run === r.run)
  if (due.length === 0) return
  w.cfg = { ...w.cfg, kept: w.cfg.kept.filter((kept) => !due.includes(kept)) }
  w.queue.splice(w.head, 0, ...due.map((kept) => ({ ref, item: kept.item })))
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
  const saved = { cfg: w.cfg, out: w.out.length, queue: w.queue.length, changes: w.changes.length }
  const moves = w.cfg.running[record.ref]?.moves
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
    w.cfg = saved.cfg
    w.out.length = saved.out
    w.queue.length = saved.queue
    w.changes.length = saved.changes
    const refused = error instanceof Refused || isRefusal(error)
    w.handled.push({ ...record, outcome: refused ? 'refused' : 'threw' })
    if (failed !== undefined) failed(error)
    else reportFailure(w, record, error)
    return
  }
  w.handled.push({ ...record, outcome: 'ok' })
  const after = w.cfg.running[record.ref]
  if (after !== undefined && after.moves !== moves) requeue(w, record.ref)
}

const reportFailure = (w: Working, record: Omit<Handled, 'outcome'>, error: unknown): void => {
  const how = error instanceof Refused ? 'returned a change that was refused' : 'threw'
  defect(
    w,
    `${record.ref}: the handler of ${record.kind} ${record.name} ${how}, and nothing it did was kept: ${textOf(error)}`,
    {
      ref: record.ref,
      inStep: true,
      ...(error instanceof Refused ? {} : { error }),
    },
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

const keep = (w: Working, r: Running, depth: number, queued: Queued): void => {
  const parent = depth === 0 ? r.run : must(r.entered[depth - 1])
  const where = whereOf(r.ref, r.path.slice(0, depth))
  const name = queued.item.kind === 'ask' ? queued.item.name : queued.item.event.type
  if (w.cfg.kept.filter((kept) => kept.parent === parent).length >= w.cfg.limits.keep) {
    if (queued.item.kind === 'ask') {
      answer(
        w,
        queued.item.from,
        failure('unavailable', `${where} keeps ${w.cfg.limits.keep} already and could not keep ${name}`),
      )
    }
    defect(w, `${where} keeps ${w.cfg.limits.keep} already, so ${name} was not kept`, { ref: r.ref })
    return
  }
  w.cfg = { ...w.cfg, kept: [...w.cfg.kept, { run: r.run, ref: r.ref, parent, item: queued.item }] }
  w.out.push({ kind: 'trace', about: 'kept', line: `${where} postpones ${name}` })
}

/** What is held under `id` while it may report: from when its acquire begins until its state is left. */
const reporting = (w: Working, id: number): HoldEntry | undefined =>
  w.cfg.holds.find((hold) => hold.id === id && (hold.status === 'acquiring' || hold.status === 'held'))

const takeEvent = (w: Working, queued: Queued, item: Item & { kind: 'event' }): void => {
  const r = w.cfg.running[queued.ref]
  const type: unknown = item.event?.type
  if (r === undefined || typeof type !== 'string') {
    w.out.push({ kind: 'trace', about: 'ignored', line: `${queued.ref}: nothing runs there to take ${String(type)}` })
    return
  }
  if (item.hold !== undefined && !reporting(w, item.hold)) {
    w.out.push({
      kind: 'trace',
      about: 'dropped',
      line: `${whereOf(r.ref, r.path)}: ${type} was reported by what it no longer holds`,
    })
    return
  }
  const defs = defsOn(r.def, r.path)
  for (let depth = defs.length - 1; depth >= 0; depth--) {
    const def = must(defs[depth])
    if (decl(def, 'postpones')?.includes(type)) return keep(w, r, depth, queued)
    const handler =
      (item.origin === 'inside' ? own(decl(def, 'internal'), type) : undefined) ?? own(decl(def, 'on'), type)
    if (handler === undefined) continue
    return handle(w, { ref: r.ref, kind: 'event', name: type }, () =>
      apply(
        w,
        r.ref,
        within(w, r.ref, depth, (scope) => handler(item.event, scope)),
      ),
    )
  }
  w.out.push({ kind: 'trace', about: 'ignored', line: `${whereOf(r.ref, r.path)} does not handle ${type}` })
}

const takeAsk = (w: Working, queued: Queued, item: Item & { kind: 'ask' }): void => {
  const r = w.cfg.running[queued.ref]
  if (r === undefined)
    return answer(w, item.from, failure('unavailable', `nothing runs at ${queued.ref} to answer ${item.name}`))
  const defs = defsOn(r.def, r.path)
  for (let depth = defs.length - 1; depth >= 0; depth--) {
    const def = must(defs[depth])
    if (decl(def, 'postpones')?.includes(item.name)) return keep(w, r, depth, queued)
    const answerer = own(decl(def, 'answers'), item.name)
    if (answerer === undefined) continue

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
            within(w, r.ref, depth, (_scope, answering) => answerer(item.args, answering)),
          )
          return
        }
        const entry = must(r.entered[depth])
        let input = item.args
        const prepare = answerer.prepare
        if (prepare !== undefined) {
          const made = within(w, r.ref, depth, (_scope, answering) => prepare(item.args, answering))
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
          if (!current(w, r.ref).entered.includes(entry)) {
            throw new Refused(`the prepare of ${item.name} left the state that answers it`)
          }
        }
        {
          const id = nextId(w)
          const where = whereOf(r.ref, r.path.slice(0, depth))
          w.cfg = {
            ...w.cfg,
            work: [
              ...w.cfg.work,
              {
                id,
                run: r.run,
                ref: r.ref,
                entry,
                where,
                kind: 'answer',
                name: item.name,
                flying: true,
                from: item.from,
                args: item.args,
                by: item.by,
                chain: [...item.chain, `${r.ref} ${item.name}`],
              },
            ],
          }
          w.out.push({ kind: 'launch', work: id, ref: r.ref, fn: answerer.work, input })
        }
      },
      (error) => {
        ended.outcome = failedAsk(w, record, error)
      },
    )
    if (ended.outcome !== undefined) answer(w, item.from, ended.outcome)
    return
  }
  answer(w, item.from, failure('unavailable', `${whereOf(r.ref, r.path)} does not answer ${item.name}`))
}

/** Whether the step has run as many handlers as it may. */
const spent = (w: Working): boolean => w.count >= w.cfg.limits.budget

/** The step is halted with more to handle: a defect, and what it had queued is dropped, so nothing halts it again. */
const halt = (w: Working): void => {
  w.halted = true
  defect(w, `the step ran ${w.cfg.limits.budget} handlers, which is its budget, and was halted with more to handle`, {
    inStep: true,
  })
  for (const { ref, item } of w.queue.slice(w.head)) {
    if (item.kind === 'ask') answer(w, item.from, failure('failed', `the step ${item.name} waited in was halted`))
    else
      w.out.push({
        kind: 'trace',
        about: 'dropped',
        line: `${ref}: ${String(item.event?.type)} was dropped with a halted step`,
      })
  }
  w.head = w.queue.length
}

/** Handles what the step has queued, until nothing is left or its budget is passed. */
const drain = (w: Working): void => {
  while (w.head < w.queue.length) {
    if (spent(w)) return halt(w)
    const queued = must(w.queue[w.head++])
    if (queued.item.kind === 'event') takeEvent(w, queued, queued.item)
    else takeAsk(w, queued, queued.item)
  }
}

// ---- What was launched comes back ----

/** Says a stop has finished, once nothing it dropped is still owed. */
const joined = (w: Working): void => {
  const owed = (run: number): boolean =>
    w.cfg.work.some((work) => work.run === run) || w.cfg.holds.some((hold) => hold.run === run)
  for (const stopping of w.cfg.stopping) {
    if (stopping.runs.some(owed)) continue
    w.out.push({ kind: 'stopped', ref: stopping.ref, gaveUp: stopping.gaveUp })
    w.cfg = { ...w.cfg, stopping: w.cfg.stopping.filter((other) => other !== stopping) }
  }
}

const settled = (w: Working, id: number, outcome: WorkOutcome): void => {
  const work = w.cfg.work.find((work) => work.id === id)
  if (work === undefined) return
  w.cfg = { ...w.cfg, work: w.cfg.work.filter((other) => other !== work) }
  if (!work.flying) return joined(w)
  gone(w, (_from, by) => by === work.id, workEnded)
  const r = current(w, work.ref)
  const depth = r.entered.indexOf(work.entry)
  const def = must(defsOn(r.def, r.path)[depth])
  const unhandled = (): void => {
    if (!outcome.ok)
      defect(w, `${work.where}: its run failed and it declares no done: ${outcome.failure.message}`, { ref: r.ref })
  }
  if (w.refusing) {
    if (work.from !== undefined)
      answer(w, work.from, failure('unavailable', `the system takes no more steps, so ${work.name} was not finished`))
    // No handler runs, and a failure nothing was declared to handle is a defect all the same
    if (work.kind !== 'answer' && must(decl(def, work.kind)).done === undefined) unhandled()
    return
  }

  if (work.kind === 'answer') {
    const two = must(own(decl(def, 'answers'), work.name)) as TwoPhase
    const record = { ref: r.ref, kind: 'done', name: work.name } as const
    const ended: { outcome?: Outcome } = {}
    handle(
      w,
      record,
      () =>
        void (ended.outcome = conclude(
          w,
          r.ref,
          within(w, r.ref, depth, (_scope, answering) => two.done(outcome, { ...answering, args: work.args })),
        )),
      (error) => {
        ended.outcome = failedAsk(w, record, error)
      },
    )
    if (work.from !== undefined) answer(w, work.from, must(ended.outcome))
    else
      w.out.push({
        kind: 'trace',
        about: 'gone',
        line: `${work.where}: whoever asked ${work.name} has left, so its answer went nowhere`,
      })
    return
  }

  const done = must(decl(def, work.kind)).done
  if (done === undefined) return unhandled()
  handle(w, { ref: r.ref, kind: 'done', name: work.kind }, () =>
    apply(
      w,
      r.ref,
      within(w, r.ref, depth, (scope) => done(outcome, scope)),
    ),
  )
}

/** Hands over what work reported: to whoever asked, or to the `progress` its state declares, one update at a time. */
const progress = (w: Working, id: number, updates: readonly unknown[]): void => {
  if (w.refusing) return
  const flying = (): WorkEntry | undefined => w.cfg.work.find((work) => work.id === id && work.flying)
  const work = flying()
  if (work === undefined) return
  if (work.kind === 'answer') {
    if (work.from !== undefined) w.out.push({ kind: 'progress', to: work.from, updates })
    return
  }
  for (const [at, update] of updates.entries()) {
    if (flying() === undefined) return
    if (spent(w)) {
      // Each update is a handler run, so a batch is held to the step's budget as what a step queues is
      halt(w)
      w.out.push({
        kind: 'trace',
        about: 'dropped',
        line: `${work.ref}: ${updates.length - at} of what its ${work.kind} said was dropped with a halted step`,
      })
      return
    }
    const r = current(w, work.ref)
    const depth = r.entered.indexOf(work.entry)
    const handler = must(decl(must(defsOn(r.def, r.path)[depth]), work.kind)).progress
    if (handler === undefined) return
    handle(w, { ref: r.ref, kind: 'progress', name: work.kind }, () =>
      apply(
        w,
        r.ref,
        within(w, r.ref, depth, (scope) => handler(update, scope)),
      ),
    )
  }
}

const expired = (w: Working, id: number): void => {
  const timer = w.cfg.timers.find((timer) => timer.id === id)
  if (timer === undefined) return
  w.cfg = { ...w.cfg, timers: w.cfg.timers.filter((other) => other !== timer) }
  if (w.refusing) return
  const r = current(w, timer.ref)
  const depth = r.entered.indexOf(timer.entry)
  const arm = must(own(decl(must(defsOn(r.def, r.path)[depth]), 'arms'), timer.name))
  handle(w, { ref: r.ref, kind: 'expired', name: timer.name }, () =>
    apply(
      w,
      r.ref,
      within(w, r.ref, depth, (scope) => arm.expired(scope)),
    ),
  )
}

const acquired = (w: Working, id: number, failed: WorkFailure | undefined): void => {
  const hold = w.cfg.holds.find((hold) => hold.id === id)
  if (hold === undefined || (hold.status !== 'acquiring' && hold.status !== 'leaving')) return
  const others = w.cfg.holds.filter((other) => other !== hold)

  if (hold.status === 'leaving') {
    // Its state has gone: what was acquired is released, and what was not is owed nothing
    if (failed === undefined) {
      w.cfg = { ...w.cfg, holds: [...others, { ...hold, status: 'releasing' }] }
      w.out.push({ kind: 'release', hold: id, fn: hold.release })
    } else {
      w.cfg = { ...w.cfg, holds: others }
      joined(w)
    }
    return
  }

  w.cfg = { ...w.cfg, holds: failed === undefined ? [...others, { ...hold, status: 'held' }] : others }
  const r = current(w, hold.ref)
  const depth = r.entered.indexOf(hold.entry)
  const declared = must(own(decl(must(defsOn(r.def, r.path)[depth]), 'holds'), hold.name))
  const record = { ref: r.ref, kind: 'acquired', name: hold.name } as const
  // Past the limit no handler runs, and a failure nothing was declared to handle is a defect all the same
  if (w.refusing && (failed === undefined || declared.failed !== undefined)) return
  if (failed === undefined) {
    const handler = declared.acquired
    if (handler !== undefined)
      handle(w, record, () =>
        apply(
          w,
          r.ref,
          within(w, r.ref, depth, (scope) => handler(scope)),
        ),
      )
    return
  }
  const handler = declared.failed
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
      within(w, r.ref, depth, (scope) => handler(failed, scope)),
    ),
  )
}

/** An event from what a state is acquiring or holds is handled as one the state raised. Any other is too late. */
const reported = (w: Working, id: number, event: AnyEvent): void => {
  const hold = reporting(w, id)
  if (hold === undefined || w.refusing) return
  w.queue.push({ ref: hold.ref, item: { kind: 'event', event, origin: 'inside', hold: id } })
}

const released = (w: Working, id: number, failed: WorkFailure | undefined): void => {
  const hold = w.cfg.holds.find((hold) => hold.id === id)
  if (hold === undefined || hold.status !== 'releasing') return
  w.cfg = { ...w.cfg, holds: w.cfg.holds.filter((other) => other !== hold) }
  if (failed !== undefined)
    defect(w, `${hold.where}: releasing ${hold.name} failed: ${failed.message}`, { ref: hold.ref })
  joined(w)
}

// ---- Starting and stopping ----

const start = (w: Working, ref: string, state: Def, give: Data): void => {
  const problem =
    w.cfg.running[ref] !== undefined
      ? `${ref}: a state runs there already`
      : !defined(state)
        ? `${ref} was not built by define`
        : !table(give)
          ? `${ref} is given what is not its fields`
          : wrong(state, [], ref)
  if (problem !== undefined) {
    w.handled.push({ ref, kind: 'start', name: 'start', outcome: 'refused' })
    return defect(w, `${problem}, so nothing was started`, { ref, inStep: true })
  }
  handle(w, { ref, kind: 'start', name: 'start' }, () => {
    const run = nextId(w)
    place(w, { ref, run, def: state, path: [], entered: [], data: Object.freeze({}), moves: 0 }, -1, [], give, true)
  })
}

const stop = (w: Working, ref: string | undefined): void => {
  const all = Object.values(w.cfg.running).sort((a, b) => b.run - a.run)
  const stopped = ref === undefined ? all : all.filter((r) => r.ref === ref)
  // A stop of nothing has finished, and leaves the configuration the one it was given
  if (stopped.length === 0) return void w.out.push({ kind: 'stopped', ref, gaveUp: [] })
  const gaveUp: string[] = []
  for (const r of stopped) {
    gaveUp.push(...leave(w, [...r.entered].reverse().concat(r.run), true))
    setRunning(w, undefined, r.ref)
    w.handled.push({ ref: r.ref, kind: 'stop', name: 'stop', outcome: 'ok' })
    w.changes.push({ ref: r.ref, fields: [], moved: true })
  }
  w.cfg = { ...w.cfg, stopping: [...w.cfg.stopping, { ref, runs: stopped.map((r) => r.run), gaveUp }] }
  joined(w)
}

/**
 * Whoever made some asks is no longer there for their answers: the work of each is aborted and answers nobody, and
 * each that was kept ends. Where the asker is work that has ended, which may be running yet, each is `told` how it
 * ended; an asker that left is sent nothing.
 */
const gone = (
  w: Working,
  theirs: (from: string, by: number | undefined) => boolean,
  told?: (name: string) => Outcome,
): void => {
  const asked = (work: WorkEntry): boolean => work.from !== undefined && theirs(work.from, work.by)
  for (const work of w.cfg.work) {
    if (!asked(work)) continue
    if (work.flying) w.out.push({ kind: 'abort', id: work.id })
    if (told !== undefined) answer(w, must(work.from), told(work.name))
  }
  if (w.cfg.work.some(asked)) {
    w.cfg = { ...w.cfg, work: w.cfg.work.map((work) => (asked(work) ? { ...work, from: undefined } : work)) }
  }
  const kept = (kept: Kept): boolean => kept.item.kind === 'ask' && theirs(kept.item.from, kept.item.by)
  if (!w.cfg.kept.some(kept)) return
  for (const one of w.cfg.kept.filter(kept)) {
    const name = one.item.kind === 'ask' ? one.item.name : ''
    w.out.push({ kind: 'trace', about: 'gone', line: `${one.ref}: whoever asked ${name} left while it was kept` })
    if (told !== undefined && one.item.kind === 'ask') answer(w, one.item.from, told(name))
  }
  w.cfg = { ...w.cfg, kept: w.cfg.kept.filter((one) => !kept(one)) }
}

/** How an ask made by work ends when the work has: given up, since nobody is left to use its answer. */
const workEnded = (name: string): Outcome => failure('abandoned', `the work that asked ${name} has ended`)

/** An ask arrives. One made by work nests under the asks that work answers, and is refused past the limit on depth. */
const ask = (w: Working, input: Input & { kind: 'ask' }): void => {
  let chain: readonly string[] = []
  if (input.by !== undefined) {
    const by = w.cfg.work.find((work) => work.id === input.by && work.flying)
    if (by === undefined) {
      return answer(w, input.from, workEnded(input.name))
    }
    chain = by.chain
    if (chain.length >= w.cfg.limits.asks) {
      const target = `${input.to} ${input.name}`
      const first = chain.indexOf(target)
      const message =
        first === -1
          ? `Ask depth exceeded (${chain.length}): ${[...chain, target].join(' -> ')}`
          : `Ask cycle (depth ${chain.length}): ${[...chain.slice(first), target].join(' -> ')}`
      defect(w, message, { ref: by.ref })
      return answer(w, input.from, failure('failed', message))
    }
  }
  w.queue.push({
    ref: input.to,
    item: { kind: 'ask', name: input.name, args: input.args, from: input.from, by: input.by, chain },
  })
}

// ---- The step ----

/** What a step that ran committed is checked against: each changed state's invariants, which only observe. */
const checkInvariants = (w: Working, refs: readonly string[]): void => {
  for (const ref of refs) {
    const r = w.cfg.running[ref]
    if (r === undefined) continue
    const value = valueOf(r)
    defsOn(r.def, r.path).forEach((def, depth) => {
      for (const [name, holds] of Object.entries(decl(def, 'invariants') ?? {})) {
        const where = whereOf(ref, r.path.slice(0, depth))
        let got: boolean | string
        try {
          got = holds(value)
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
    })
  }
}

const finish = (w: Working, before: Config): Stepped => {
  if (w.handled.length === 0) {
    return { config: w.cfg === open(before) ? before : close(w.cfg), outputs: w.out }
  }
  const changed: Record<string, Changed> = Object.create(null)
  for (const { ref, fields, moved } of w.changes) {
    const so = changed[ref]
    changed[ref] = {
      fields: [...new Set([...(so?.fields ?? []), ...fields])].sort(),
      moved: moved || (so?.moved ?? false),
      at: w.cfg.running[ref]?.path.join('.'),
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
  return { config: close({ ...w.cfg, steps: w.number, now: w.now }), outputs }
}

const DEFAULTS: Limits = { budget: 1000, keep: 64, steps: Number.POSITIVE_INFINITY, asks: 64 }

/** The limits a configuration is made with, or a throw for one that is no count. */
const limitsOf = (setup: Setup): Limits => {
  const limits = { ...DEFAULTS, ...setup.limits }
  const least = { budget: 1, keep: 0, steps: 0, asks: 1 } as const
  for (const name of Object.keys(least) as (keyof Limits)[]) {
    const limit: unknown = limits[name]
    const count = typeof limit === 'number' && (Number.isInteger(limit) || limit === Number.POSITIVE_INFINITY)
    if (!count || limit < least[name])
      throw new TypeError(`the limit ${name} is ${String(limit)}, and is a whole number of at least ${least[name]}`)
  }
  return limits
}

const create = (setup: Setup = {}): Config =>
  close({
    limits: limitsOf(setup),
    now: Number.NEGATIVE_INFINITY,
    ids: 0,
    steps: 0,
    spent: false,
    running: Object.create(null) as Record<string, Running>,
    work: [],
    holds: [],
    timers: [],
    kept: [],
    stopping: [],
  })

const text = (value: unknown): boolean => typeof value === 'string'
const count = (value: unknown): boolean => typeof value === 'number'

/** What each kind of input must say for a step to be taken on it. What it carries is looked at where it is used. */
const SAYS: Readonly<Record<string, Readonly<Record<string, (value: unknown) => boolean>>>> = {
  start: { ref: text },
  stop: { ref: (value) => value === undefined || text(value) },
  event: { to: text },
  ask: { to: text, name: text, from: text },
  progress: { work: count, updates: Array.isArray },
  'asker-gone': { from: text },
  settled: { work: count },
  expired: { timer: count },
  acquired: { hold: count },
  reported: { hold: count },
  released: { hold: count },
}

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
  const says = typeof kind === 'string' ? own(SAYS, kind) : undefined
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
    cfg,
    input,
    unit,
    // Time does not go back, and an `at` that is no time, no number or none that ends, gives none
    now: Number.isFinite(input.at) && input.at > cfg.now ? input.at : cfg.now,
    number: cfg.steps + 1,
    refusing: cfg.steps >= cfg.limits.steps,
    out: [],
    queue: [],
    head: 0,
    handled: [],
    changes: [],
    count: 0,
    halted: false,
  }
  if (typeof read === 'string') {
    defect(w, `an input was not taken: ${read}`)
    return finish(w, config)
  }
  if (read.wrong !== undefined) defect(w, `an input did not say how something ended: ${read.wrong}`)

  if (w.refusing && (input.kind === 'start' || input.kind === 'event' || input.kind === 'ask')) {
    if (!cfg.spent) {
      defect(w, `the system has taken the ${cfg.limits.steps} steps it is allowed, and takes only a stop now`)
      w.cfg = { ...w.cfg, spent: true }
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
      w.queue.push({ ref: input.to, item: { kind: 'event', event: input.event, origin: 'outside' } })
      break
    case 'ask':
      ask(w, input)
      break
    case 'progress':
      progress(w, input.work, input.updates)
      break
    case 'asker-gone':
      gone(w, (from) => from === input.from)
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
  for (const r of Object.values(open(config).running)) all[r.ref] = valueOf(r)
  return Object.freeze(all)
}

/** The reference kernel. */
export const reference: Kernel = {
  gate,
  create,
  step,
  read: (config, ref) => {
    const r = open(config).running[ref]
    return r === undefined ? undefined : valueOf(r)
  },
  snapshot,
  idle: (config) => {
    const cfg = open(config)
    // A stop that is not finished is owed work or a release, so it needs no clause of its own
    return cfg.work.length === 0 && cfg.holds.every((hold) => hold.status === 'held')
  },
}
