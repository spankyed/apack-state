// The forms the door takes that the contract does not have, each written out as the forms it does have. What a
// kernel is handed is a definition of the contract and nothing else: a kernel never learns that a change was a
// draft, that a hold was written as a short function or that a read was an ask.
//
//   `{ data: (draft) => ... }`   the fields the edit changed, on every handler's change
//   `hold((data, scope) => ...)` a contract hold whose release runs the cleanup returned by acquire
//   `entered: (scope) => ...`    a `setup`, whose change may be a draft's edit
//   `defer(fn)` in work          what runs sequentially, last first, when the work ends or is dropped
//   `load(to, NAME, options)`    a load whose work asks, and whose `done` is handed how the ask ended
import {
  answered,
  type Data,
  type Def,
  isAnswered,
  isPrepared,
  type Next,
  noArgs,
  prepared,
  type Signal,
  type WorkScope,
} from '../contract/index.ts'
import { edited } from './draft.ts'

type Table = Readonly<Record<string, unknown>>
type Fn = (...given: unknown[]) => unknown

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

interface Threw {
  readonly threw: true
  readonly error: unknown
}

/**
 * A list of cleanups, run one after another, last first, once. Each cleanup is awaited before the next begins.
 * One that throws or rejects does not keep the rest from running, and the first failure is returned once all have
 * settled (never as an unhandled rejection).
 */
const cleanups = (
  onLateError?: (error: unknown) => void,
): {
  readonly add: (fn: unknown) => () => void
  readonly run: () => Threw | undefined | PromiseLike<Threw | undefined>
  readonly wait: () => PromiseLike<void> | undefined
} => {
  const list: (() => unknown)[] = []
  let ran = false
  let draining = false
  let pending: PromiseLike<void> | undefined

  const drainAsync = (
    firstPending: PromiseLike<unknown>,
    initial: Threw | undefined,
  ): PromiseLike<Threw | undefined> => {
    let first = initial
    draining = true
    const step = (): Threw | undefined | PromiseLike<Threw | undefined> => {
      for (let fn = list.pop(); fn !== undefined; fn = list.pop()) {
        let result: unknown
        try {
          result = fn()
        } catch (error) {
          first ??= { threw: true, error }
          continue
        }
        if (isThenable(result)) {
          return result.then(
            () => step(),
            (error: unknown) => {
              first ??= { threw: true, error }
              return step()
            },
          )
        }
      }
      draining = false
      return first
    }
    return firstPending.then(
      () => step(),
      (error: unknown) => {
        first ??= { threw: true, error }
        return step()
      },
    )
  }

  const run = (): Threw | undefined | PromiseLike<Threw | undefined> => {
    if (ran) return undefined
    ran = true
    let first: Threw | undefined
    draining = true
    for (let fn = list.pop(); fn !== undefined; fn = list.pop()) {
      let result: unknown
      try {
        result = fn()
      } catch (error) {
        first ??= { threw: true, error }
        continue
      }
      if (isThenable(result)) {
        const p = drainAsync(result, first)
        pending = p.then(
          () => {},
          () => {},
        )
        return p
      }
    }
    draining = false
    return first
  }

  const settleLate = (p: PromiseLike<unknown>): PromiseLike<void> =>
    p.then(
      () => {},
      (error: unknown) => {
        onLateError?.(error)
      },
    )

  const trackLate = (p: PromiseLike<unknown>): void => {
    const prev = pending
    pending = prev !== undefined ? prev.then(() => settleLate(p)) : settleLate(p)
  }

  return {
    add: (fn) => {
      if (typeof fn !== 'function') throw new TypeError('what is deferred is a function, to run as it is let go')
      const one = (): unknown => (fn as () => unknown)()
      // One added while cleanups are draining joins the active LIFO pass
      if (draining) {
        list.push(one)
        return () => {
          const at = list.indexOf(one)
          if (at >= 0) list.splice(at, 1)
        }
      }
      // One added once all have run runs at once (chained after any pending late cleanup)
      if (ran) {
        if (pending !== undefined) {
          const prev = pending
          pending = prev.then(() => {
            let result: unknown
            try {
              result = one()
            } catch (error) {
              onLateError?.(error)
              return
            }
            if (isThenable(result)) return settleLate(result)
            return undefined
          })
          return () => {}
        }
        let result: unknown
        try {
          result = one()
        } catch (error) {
          if (onLateError !== undefined) {
            onLateError(error)
            return () => {}
          }
          throw error
        }
        if (isThenable(result)) trackLate(result)
        return () => {}
      }
      list.push(one)
      return () => {
        const at = list.indexOf(one)
        if (at >= 0) list.splice(at, 1)
      }
    },
    run,
    wait: () => pending,
  }
}

/** Listens for a signal's abort where it can be listened to, as a real `AbortSignal` can. */
const onAbort = (signal: Signal, then: () => void): void => {
  const listen = (signal as { readonly addEventListener?: unknown }).addEventListener
  if (typeof listen === 'function') listen.call(signal, 'abort', then, { once: true })
}

/**
 * Work, given `defer`: what it defers runs one after another, last first, each awaited before the next, when the
 * work ends or is dropped, whichever is first. A cleanup that throws or rejects fails the work once every other has
 * settled; one that throws or rejects as the work is dropped is reported as a defect instead, with no unhandled
 * rejection, and the work settles only once every registered cleanup has settled.
 */
const deferring = (fn: unknown): unknown => {
  if (typeof fn !== 'function') return fn
  return (input: unknown, scope: WorkScope): unknown => {
    const deferred = cleanups((error) => {
      scope.defect(error)
    })
    onAbort(scope.signal, () => {
      const done = deferred.run()
      if (isThenable(done)) {
        void done.then((threw) => {
          if (threw !== undefined) scope.defect(threw.error)
        })
      } else if (done !== undefined) {
        scope.defect(done.error)
      }
    })
    const settleAll = (then: () => unknown): unknown => {
      const p = deferred.wait()
      if (p === undefined) return then()
      return p.then(() => (deferred.wait() === p ? then() : settleAll(then)))
    }
    const finishOk = <T>(value: T): T | PromiseLike<T> => {
      const done = deferred.run()
      if (isThenable(done)) {
        return done.then((threw) =>
          settleAll(() => {
            if (threw !== undefined) throw threw.error
            return value
          }),
        ) as PromiseLike<T>
      }
      if (deferred.wait() !== undefined) {
        return settleAll(() => {
          if (done !== undefined) throw done.error
          return value
        }) as PromiseLike<T>
      }
      if (done !== undefined) throw done.error
      return value
    }
    const finishErr = (error: unknown): never | PromiseLike<never> => {
      const done = deferred.run()
      if (isThenable(done)) {
        return done.then(() =>
          settleAll(() => {
            throw error
          }),
        ) as PromiseLike<never>
      }
      if (deferred.wait() !== undefined) {
        return settleAll(() => {
          throw error
        }) as PromiseLike<never>
      }
      throw error
    }
    let gave: unknown
    try {
      gave = (fn as Fn)(input, { ...scope, defer: deferred.add })
    } catch (error) {
      return finishErr(error)
    }
    if (!isThenable(gave)) return finishOk(gave)
    return gave.then(finishOk, finishErr)
  }
}

/**
 * A short hold written as a function, turned into the contract `Hold` it is: `args` hands the state's data, `acquire`
 * runs the function with `(data, { signal, report })` and checks that it gives a cleanup function or nothing, and
 * `release` calls that cleanup and returns its result so the host waits on an asynchronous cleanup.
 */
const shortHold = (acquire: Fn): Table => ({
  args: (data: Data) => data,
  acquire: (input: unknown, scope: unknown): unknown => {
    const check = (value: unknown): (() => unknown) | undefined => {
      if (value === undefined) return undefined
      if (typeof value !== 'function') {
        throw new TypeError('a hold gives what lets go of it, a function, or nothing')
      }
      return value as () => unknown
    }
    const gave = acquire(input, scope)
    return isThenable(gave) ? gave.then(check) : check(gave)
  },
  release: (cleanup: unknown) => (typeof cleanup === 'function' ? (cleanup as () => unknown)() : undefined),
})

/** What the door adds to a state at `path` and the states inside it, under the root `root`. */
const formsOf = (typed: Table, path: string, root: Def): Table => {
  const made: Record<string, unknown> = { ...typed }
  const handlers = (key: string): void => {
    const table = typed[key]
    if (table === null || typeof table !== 'object') return
    made[key] = Object.fromEntries(Object.entries(table as Table).map(([type, fn]) => [type, step(fn, 1, root)]))
  }
  handlers('on')
  handlers('internal')

  if ('setup' in typed) {
    throw new TypeError(
      `the state at '${path}' has a setup: what it does as it is entered is its entered, and what it holds outside its holds`,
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
          `the entered of the state at '${path}' gives a function: what is undone as the state is left is given by its holds`,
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
    made[key] = Object.fromEntries(
      Object.entries(table as Table).map(([name, entry]) => [
        name,
        key === 'holds' && typeof entry === 'function' ? shortHold(entry as Fn) : one(entry, steps),
      ]),
    )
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
