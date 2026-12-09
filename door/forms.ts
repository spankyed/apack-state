// The forms the door takes that the contract does not have, each written out as the forms it does have. What a
// kernel is handed is a definition of the contract and nothing else: a kernel never learns that a change was a
// draft, that a hold was an `effect` or that a read was an ask.
//
//   `{ data: (draft) => ... }`   the fields the edit changed, on every handler's change
//   `effect: (scope) => ...`     a hold, acquired once the entering step has left and released as the state is left,
//                                and the handler of what it tells and reports through its state
//   `entered: (scope) => ...`    a `setup`, whose change may be a draft's edit
//   `defer(fn)` in work          what runs when the work ends or is dropped
//   `load(to, NAME, options)`    a load whose work asks, and whose `done` is handed how the ask ended
import {
  answered,
  type AnyEvent,
  type Data,
  type Def,
  given as contractGiven,
  isAnswered,
  isPrepared,
  type Next,
  noArgs,
  prepared,
  type Signal,
  type WorkScope,
} from '../contract/index.ts'
import { edited } from './draft.ts'

const DOOR_GIVEN = Symbol.for('@apackdev/state/door-given')
const isDoorGiven = (value: unknown): boolean => typeof value === 'function' && DOOR_GIVEN in value

type Table = Readonly<Record<string, unknown>>
type Fn = (...given: unknown[]) => unknown

/** The name of the hold an `effect` is. A hold of that name is the door's to declare. */
export const EFFECT = '@apackdev/state/effect'
/**
 * The type of the event an effect of the state at `path` tells or reports with, handled by its state. An event of that
 * type is the door's to handle.
 */
export const effectSends = (path: string): string => `@apackdev/state/effect ${path}`

const isThenable = (value: unknown): value is PromiseLike<unknown> =>
  (typeof value === 'object' || typeof value === 'function') &&
  value !== null &&
  typeof (value as { readonly then?: unknown }).then === 'function'

/** The fields the states on `path` declare, read from the definition at `root`. */
const fieldsAlong = (root: Def, path: string): ReadonlySet<string> => {
  const fields = new Set<string>(Object.keys(root.data ?? {}))
  let at: Def | undefined = root
  for (const name of path === '' ? [] : path.split('.')) {
    at = at?.states?.[name]
    for (const field of Object.keys(at?.data ?? {})) fields.add(field)
  }
  return fields
}

/**
 * A change, with a draft's edit made into the fields it changed. In a move, a field of a state the move leaves is
 * edited before it is left, so it is left out. What is no change with an edit is handed on as it is, for the kernel
 * to judge.
 */
const settleNext = (gave: unknown, data: Data, root: Def): unknown => {
  if (typeof gave !== 'object' || gave === null || Object.getPrototypeOf(gave) !== Object.prototype) return gave
  const held = Object.getOwnPropertyDescriptor(gave, 'data')
  if (held === undefined || !('value' in held) || typeof held.value !== 'function') return gave
  const changed = edited(data, held.value as (draft: unknown) => unknown)
  const at = Object.getOwnPropertyDescriptor(gave, 'at')
  const target = at !== undefined && 'value' in at && typeof at.value === 'string' ? at.value : undefined
  if (target === undefined) return { ...gave, data: changed }
  const kept = fieldsAlong(root, target)
  return { ...gave, data: Object.fromEntries(Object.entries(changed).filter(([field]) => kept.has(field))) }
}

/** What an answerer or a `prepare` gives, with the change beside an answer or an input made plain. */
const settleAnswer = (gave: unknown, data: Data, root: Def): unknown => {
  if (isAnswered(gave) && gave.next !== undefined) {
    return answered(gave.answer, settleNext(gave.next, data, root) as Next)
  }
  if (isPrepared(gave) && gave.next !== undefined) {
    return prepared(gave.input, settleNext(gave.next, data, root) as Next)
  }
  return gave
}

/** A handler whose scope is the argument at `at`, whose change may be a draft's edit. */
const step = (fn: unknown, at: number, root: Def, settle = settleNext): unknown => {
  if (typeof fn !== 'function') return fn
  return (...given: unknown[]): unknown => {
    const scope = given[at] as { readonly data: Data }
    return settle((fn as Fn)(...given), scope.data, root)
  }
}

/**
 * A list of cleanups, run last first, once. One that throws does not keep the rest from running, and the first that
 * threw is thrown once all have run.
 */
const cleanups = (): {
  readonly add: (fn: unknown) => () => void
  readonly run: () => { readonly threw: true; readonly error: unknown } | undefined
} => {
  const list: (() => unknown)[] = []
  let ran = false
  const run = (): { readonly threw: true; readonly error: unknown } | undefined => {
    if (ran) return undefined
    ran = true
    let first: { readonly threw: true; readonly error: unknown } | undefined
    for (let fn = list.pop(); fn !== undefined; fn = list.pop()) {
      try {
        fn()
      } catch (error) {
        first ??= { threw: true, error }
      }
    }
    return first
  }
  return {
    add: (fn) => {
      if (typeof fn !== 'function') throw new TypeError('what is deferred is a function, to run as it is let go')
      const one = (): unknown => (fn as () => unknown)()
      // One added once all have run runs at once, as it would have had it been added before
      if (ran) {
        one()
        return () => {}
      }
      list.push(one)
      return () => {
        const at = list.indexOf(one)
        if (at >= 0) list.splice(at, 1)
      }
    },
    run,
  }
}

/** Listens for a signal's abort where it can be listened to, as a real `AbortSignal` can. */
const onAbort = (signal: Signal, then: () => void): void => {
  const listen = (signal as { readonly addEventListener?: unknown }).addEventListener
  if (typeof listen === 'function') listen.call(signal, 'abort', then, { once: true })
}

/**
 * Work, given `defer`: what it defers runs, last first, when the work ends or is dropped, whichever is first. A
 * cleanup that throws fails the work, once all have run. Nothing hears how dropped work ends, so one that throws as
 * the work is dropped is reported as a defect instead.
 */
const deferring = (fn: unknown): unknown => {
  if (typeof fn !== 'function') return fn
  return (input: unknown, scope: WorkScope): unknown => {
    const deferred = cleanups()
    onAbort(scope.signal, () => {
      const threw = deferred.run()
      if (threw !== undefined) scope.defect(threw.error)
    })
    const end = <T>(value: T): T => {
      const threw = deferred.run()
      if (threw !== undefined) throw threw.error
      return value
    }
    let gave: unknown
    try {
      gave = (fn as Fn)(input, { ...scope, defer: deferred.add })
    } catch (error) {
      deferred.run()
      throw error
    }
    if (!isThenable(gave)) return end(gave)
    return gave.then(end, (error: unknown) => {
      deferred.run()
      throw error
    })
  }
}

/** A signal aborted once, by what holds it: an `AbortSignal` wherever there is one. */
const leaving = (): { readonly signal: Signal; readonly abort: () => void } => {
  const Controller = (globalThis as { readonly AbortController?: new () => { signal: Signal; abort: () => void } })
    .AbortController
  if (Controller !== undefined) {
    const controller = new Controller()
    return { signal: controller.signal, abort: () => controller.abort() }
  }
  const signal = { aborted: false }
  return { signal, abort: () => void (signal.aborted = true) }
}

/** What an effect holds while its state is: the signal it was given, and what undoes what it set up. */
interface Effecting {
  readonly left: ReturnType<typeof leaving>
  readonly held: ReturnType<typeof cleanups>
}

/** Lets go of an effect: its signal is aborted, then what it set up is undone, last first. */
const letGo = ({ left, held }: Effecting): { readonly threw: true; readonly error: unknown } | undefined => {
  left.abort()
  return held.run()
}

/**
 * An `effect` or shorthand `holds` entry as the contract hold it is: acquiring it runs the function after the step
 * that enters its state, with the data the state was entered with, ways to raise an event of the state's own and to
 * tell and report through the state, a signal, and `defer` (plus `onExit` for legacy `effect`). Releasing it, as the
 * state is left, aborts the signal and runs cleanups last-first, the returned cleanup first of all.
 */
const effectHold = (effect: Fn, sends: string, withOnExit = true): Table => ({
  args: (data: Data) => data,
  acquire: (data: Data, { report }: { readonly report: (e: AnyEvent) => void }): Effecting => {
    const effecting: Effecting = { left: leaving(), held: cleanups() }
    const { held } = effecting
    try {
      const gave = effect({
        data,
        signal: effecting.left.signal,
        raise: report,
        tell: (to: unknown, event: AnyEvent) => report({ type: sends, to, event } as AnyEvent),
        report: (event: AnyEvent) => report({ type: sends, event } as AnyEvent),
        defer: held.add,
        ...(withOnExit ? { onExit: (fn: unknown) => void held.add(fn) } : {}),
      })
      if (gave !== undefined) {
        if (typeof gave !== 'function') {
          throw new TypeError(
            withOnExit
              ? 'an effect gives what lets go of it, a function, or nothing'
              : 'a hold gives what lets go of it, a function, or nothing',
          )
        }
        held.add(gave)
      }
    } catch (error) {
      letGo(effecting)
      throw error
    }
    return effecting
  },
  release: (effecting: Effecting) => {
    const threw = letGo(effecting)
    if (threw !== undefined) throw threw.error
  },
})

/** What the step that handles what an effect sends is given to send it with. */
interface EffectSending {
  readonly tell: (to: unknown, event: AnyEvent) => void
  readonly report: (event: AnyEvent) => void
}

/** What the door adds to a state at `path` and the states inside it, under the root `root`. */
const formsOf = (typed: Table, path: string, root: Def): Table => {
  const made: Record<string, unknown> = { ...typed }
  const dataTable = typed['data']
  if (dataTable !== null && typeof dataTable === 'object' && Object.getPrototypeOf(dataTable) === Object.prototype) {
    const dataEntries = Object.entries(dataTable as Table)
    if (dataEntries.some(([, value]) => isDoorGiven(value))) {
      made['data'] = Object.fromEntries(
        dataEntries.map(([field, value]) => [field, isDoorGiven(value) ? contractGiven : value]),
      )
    }
  }
  const handlers = (key: string): void => {
    const table = typed[key]
    if (table === null || typeof table !== 'object') return
    made[key] = Object.fromEntries(Object.entries(table as Table).map(([type, fn]) => [type, step(fn, 1, root)]))
  }
  handlers('on')
  handlers('internal')

  if ('setup' in typed) {
    throw new TypeError(
      `the state at '${path}' has a setup: what it does as it is entered is its entered, and what it holds outside its effect`,
    )
  }
  const entered = typed['entered']
  if (entered !== undefined) {
    delete made['entered']
    if (typeof entered !== 'function') throw new TypeError(`the state at '${path}' is entered with what is no function`)
    const entering = (scope: unknown): unknown => {
      const gave = (entered as Fn)(scope)
      if (typeof gave === 'function') {
        throw new TypeError(
          `the entered of the state at '${path}' gives a function: what is undone as the state is left is given by its effect`,
        )
      }
      return gave
    }
    made['setup'] = step(entering, 0, root)
  }

  const answers = typed['answers']
  if (answers !== null && typeof answers === 'object') {
    made['answers'] = Object.fromEntries(
      Object.entries(answers as Table).map(([name, entry]) => {
        if (typeof entry === 'function') return [name, step(entry, 1, root, settleAnswer)]
        if (entry === null || typeof entry !== 'object') return [name, entry]
        const phases = entry as Table
        return [
          name,
          {
            ...phases,
            ...('prepare' in phases ? { prepare: step(phases['prepare'], 1, root, settleAnswer) } : {}),
            ...('done' in phases ? { done: step(phases['done'], 1, root, settleAnswer) } : {}),
            ...('work' in phases ? { work: deferring(phases['work']) } : {}),
          },
        ]
      }),
    )
  }

  /** Each entry of a table, with its handlers' changes made plain and its work given `defer`. */
  const entries = (key: string, steps: Readonly<Record<string, number>>): void => {
    const table = typed[key]
    if (table === null || typeof table !== 'object') return
    made[key] = Object.fromEntries(Object.entries(table as Table).map(([name, entry]) => [name, one(entry, steps)]))
  }
  const one = (entry: unknown, steps: Readonly<Record<string, number>>): unknown => {
    if (entry === null || typeof entry !== 'object') return entry
    const own: Record<string, unknown> = { ...(entry as Table) }
    for (const [key, at] of Object.entries(steps)) if (key in own) own[key] = step(own[key], at, root)
    if ('work' in own) own['work'] = deferring(own['work'])
    return own
  }
  entries('arms', { expired: 0 })
  entries('calls', { progress: 1, done: 1 })
  entries('holds', { acquired: 0, failed: 1 })
  entries('follows', { updated: 1 })
  entries('loads', { progress: 1, done: 1 })
  for (const key of ['write', 'run']) if (key in typed) made[key] = one(typed[key], { progress: 1, done: 1 })

  const unifiedWork = typed['work']
  if (unifiedWork !== undefined) {
    delete made['work']
    if (typed['run'] !== undefined || typed['write'] !== undefined) {
      throw new TypeError(`the state at '${path}' has both work and run/write: use work alone`)
    }
    if (unifiedWork === null || typeof unifiedWork !== 'object') {
      throw new TypeError(`the state at '${path}' has a work that is no options table`)
    }
    const { cancel, run: runFn, args, ...rest } = unifiedWork as Table
    if (cancel !== undefined && cancel !== 'abort' && cancel !== 'settle') {
      throw new TypeError(`the state at '${path}' has work.cancel '${String(cancel)}': expected 'abort' or 'settle'`)
    }
    const targetKey = cancel === 'settle' ? 'write' : 'run'
    const normalized: Record<string, unknown> = {
      ...rest,
      args: args === undefined ? (data: Data) => data : args,
      ...('run' in (unifiedWork as Table) ? { work: runFn } : {}),
    }
    made[targetKey] = one(normalized, { progress: 1, done: 1 })
  }

  const sends = effectSends(path)
  let needsEffectRelay = false

  const holdsTable = made['holds']
  if (holdsTable !== null && typeof holdsTable === 'object') {
    const entriesList = Object.entries(holdsTable as Table)
    if (entriesList.some(([, entry]) => typeof entry === 'function')) {
      needsEffectRelay = true
      made['holds'] = Object.fromEntries(
        entriesList.map(([holdName, entry]) => [
          holdName,
          typeof entry === 'function' ? effectHold(entry as Fn, sends, false) : entry,
        ]),
      )
    }
  }

  const effect = typed['effect']
  if (effect !== undefined) {
    delete made['effect']
    if (typeof effect !== 'function') throw new TypeError(`the state at '${path}' has an effect that is no function`)
    needsEffectRelay = true
    const holds = made['holds'] ?? {}
    if (holds !== null && typeof holds === 'object') {
      if (Object.hasOwn(holds, EFFECT)) {
        throw new TypeError(`the state at '${path}' holds ${EFFECT}, which is the name of its effect`)
      }
      made['holds'] = { ...holds, [EFFECT]: effectHold(effect as Fn, sends, true) }
    }
  }

  if (needsEffectRelay) {
    const holds = made['holds'] ?? {}
    const internal = made['internal'] ?? {}
    // A table of holds or of internal handlers that is no table is handed on as it is, for the kernel to refuse
    if (holds !== null && typeof holds === 'object' && internal !== null && typeof internal === 'object') {
      if (Object.hasOwn(internal, sends)) {
        throw new TypeError(`the state at '${path}' handles ${sends}, which is what its effect sends with`)
      }
      // What an effect or shorthand hold tells or reports, handled in a step of its own
      const sent = (event: { readonly to?: unknown; readonly event: AnyEvent }, scope: EffectSending): void => {
        if ('to' in event) scope.tell(event.to, event.event)
        else scope.report(event.event)
      }
      made['internal'] = { ...internal, [sends]: sent }
    }
  }

  const states = typed['states']
  if (states !== null && typeof states === 'object') {
    made['states'] = Object.fromEntries(
      Object.entries(states as Table).map(([name, state]) => [
        name,
        state !== null && typeof state === 'object'
          ? formsOf(state as Table, path === '' ? name : `${path}.${name}`, root)
          : state,
      ]),
    )
  }
  return made
}

/** A definition with every form the door takes written as the contract's. */
export const forms = (def: Def): Def => formsOf(def as Table, '', def) as Def

/**
 * A load whose work asks `name` of `to`, given what `args` makes, and whose `done` is handed how the ask ended. Work
 * that failed, as one whose name `resolve` refused does, ended the ask as failed. What the answer reports while it
 * is worked out is the load's progress. The rest of what it is given, how often it is read again among it, is the
 * load's as it is.
 */
export const askLoad = (to: unknown, name: string, options: Table): Table => {
  const { done, progress, ...rest } = options
  // One whose `args` is no function, left out or written `undefined`, asks with `{}`, as every form that has none does
  const given = noArgs(options['args']) ? (): unknown => ({}) : (input: unknown): unknown => input
  return {
    ...rest,
    work: (input: unknown, scope: WorkScope) =>
      progress === undefined
        ? scope.ask(to as string, name, given(input))
        : scope.ask(to as string, name, given(input), (updates) => {
            for (const update of updates) scope.progress(update)
          }),
    // What is no function is handed on as it is, for the kernel to refuse
    done:
      typeof done === 'function'
        ? (outcome: { readonly ok: boolean; readonly value?: unknown; readonly failure?: unknown }, scope: unknown) =>
            (done as Fn)(outcome.ok ? outcome.value : { ok: false, failure: outcome.failure }, scope)
        : done,
    ...(progress === undefined ? {} : { progress }),
  }
}
