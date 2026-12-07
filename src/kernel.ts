/// <reference lib="esnext.disposable" preserve="true" />
// The kernel: systems that run states, steps, asks, and the link between a backend and its windows. What a state's
// code is checked against is `types.ts`; what one system offers another is `port.ts`.
//
// A state's value is where it is and the data there:  { at: 'thread.sending', data: { … } }
//
// States run in a system. A backend system and each window's system are separate, joined by a link. Within a
// system, one message from outside and everything it causes is one step, and nothing leaves until the step commits.
//
//   tell(name, event)        to a backend system: nobody waits
//   ask(name, ask, args)     of a backend system: exactly one answer, refusal or failure comes back
//   progress(update)         from the handler of an ask, to whoever asked, before it answers. It arrives in batches
//   broadcast(name, event)   from the backend to that surface in every window
//   report(event)            from a state that was started, to the state that started it
//
//   call(name, key?)         from a state: fires one of the asks it declares under `calls`, once
//   cancel(name, key?)       cancels an in-flight call
//   reload(name, key?)       imperatively refreshes a standing load declared under `loads`
//
// What a state starts, the views it follows and the asks it loads are declared, each naming the fields of the data
// it depends on. Which of them are live follows from the data, and is looked at again only when one of those changes.
// Those are standing: while the data says so, they go on. An imperative call is not, and is fired by saying so.

import { freeze, produce, put } from './draft.ts'
import { nextTurn } from './turn.ts'
import {
  ANSWERED,
  TWO_PHASE_ANSWER,
  given,
  type AllStarts,
  type Answered,
  type AnyEvent,
  type AnyOutcome,
  type AnyState,
  type ArmedEach,
  type ArmedSingle,
  type Asks,
  type CalledEach,
  type CalledMany,
  type CalledSingle,
  type Each,
  type Followed,
  type Handle,
  type HandleOf,
  type Loaded,
  type Net,
  type OutcomeOf,
  type OwnWork,
  type WorkScope,
  type ProgressOf,
  type Read,
  type RootGiven,
  type Shape,
  type Started,
  type State,
  type Value,
  type ViewHost,
  type ViewUpdate,
  holds,
  startsOf,
  tablesOf,
} from './types.ts'
import type { Clock, Failure, Following, Lane, PeerPort, Port, PortOutcome, PortSending, WireOrigin } from './port.ts'

/** Per-process CSPRNG nonce + monotonic counter giving each `system()` a unique opaque id across realms and processes. */
const PROCESS_NONCE = Array.from(globalThis.crypto.getRandomValues(new Uint8Array(6)), (b) =>
  (b | 256).toString(16).slice(1),
).join('')
let systemSeq = 0
const utf8Bytes = new TextEncoder()
const ORIGIN_MAX_BYTES = 256

/** A null-prototype record for runtime-keyed maps, so keys like `toString` or `__proto__` never collide with `Object.prototype`. */
const dict = <V = unknown>(entries?: Iterable<readonly [string, V]>): Record<string, V> => {
  const out: Record<string, V> = Object.create(null)
  if (entries) for (const [k, v] of entries) out[k] = v
  return out
}
/**
 * Own-property lookup on an author-provided table, so names like `toString` or `__proto__` never resolve on
 * `Object.prototype`, and one that is not enumerable, which nothing that reads the table sees, is not found either.
 */
const own = <T>(table: Readonly<Record<string, T>> | undefined, key: string): T | undefined =>
  table && holds(table, key) ? table[key] : undefined
/** What a definition declares under `key`, if it declares it itself: what it inherits is not a declaration. */
const part = <K extends keyof DefParts>(def: LooseDef, key: K): DefParts[K] =>
  holds(def, key) ? (def as DefParts)[key] : undefined
const OWN_FILE = /^(?:kernel|draft)\.[cm]?[jt]s\b/
/** Extracts this package's directory prefix from the running engine's stack trace. @internal */
export const ownDirOf = (stack: string | undefined): string | undefined =>
  stack?.match(/(?:^|\(|@|at )([^\r\n(@]+[/\\])kernel\.[cm]?[jt]s\b/)?.[1]
/** This package's directory as formatted by the running engine's stack traces. @internal */
export const OWN_DIR = ownDirOf(new Error().stack)
/** Whether a stack frame belongs to this package's own `kernel` or `draft` file (never skipping a caller's `types.ts`/`port.ts`). @internal */
export const isOwnFrame = (line: string, dir = OWN_DIR): boolean => {
  if (!dir) return false
  const at = line.indexOf(dir)
  return at >= 0 && OWN_FILE.test(line.slice(at + dir.length))
}

// ── the system ──────────────────────────────────────────────────────────────────────────────────────────────────────

/**
 * What an ask or a `sleep` is ended with when its owner has gone: the state exited, whoever asked has gone, the
 * work that started it finished, or the system stopped. It is raised where it is awaited, as cancellation is
 * everywhere else, so that `finally` runs and what was held is released. The kernel discards it at the top of `run`
 * and of an ask's handler; nothing has to catch it.
 */
export class Cancelled extends Error {
  constructor(what: string) {
    super(`${what} was cancelled before it finished`)
    this.name = 'Cancelled'
  }
}

/** What `outside` gives: a promise that knows whether anything has waited for it, so a failure nothing took can be said. */
class Waited<T> extends Promise<T> {
  static readonly [Symbol.species] = Promise
  heard = false
  // A promise's own `then`, kept and noted: `await` reaches a subclass through it.
  // oxlint-disable-next-line unicorn/no-thenable
  override then<A = T, B = never>(
    kept?: ((value: T) => A | PromiseLike<A>) | null,
    failed?: ((reason: unknown) => B | PromiseLike<B>) | null,
  ): Promise<A | B> {
    this.heard = true
    return super.then(kept, failed)
  }
}

/**
 * What the engine says of a write to something frozen: assigning a field, adding or removing one, and what a list's
 * `push`, `pop`, `sort` and the like come to. `kernel-check.mts` makes each kind of write and fails when one of them
 * is no longer said this way, which is what a change of engine would do.
 */
const WRITE_TO_FROZEN =
  /^Cannot (assign to read only property|add property|delete property|define property|redefine property)\b/
/** What is added to such an error, since what the engine says names neither the mistake nor what to do. @internal */
export const WROTE_TO_WHAT_WAS_READ =
  'That is what a write to data read from a state throws. Data is not written where it is read: it is changed by returning a change, `{ data: (d) => { … } }`, and `d` is what may be written to'
/**
 * An error as the kernel reports it. A write to what a state holds throws where it was tried, in a handler or in a
 * helper the handler passed the value to, and the engine's words for it are about a property and an object. So
 * they are followed by what happened and what to write, wherever the kernel reports what was thrown.
 * @internal
 */
export const said = (error: unknown): string => {
  try {
    if (error instanceof Error) {
      return error instanceof TypeError && WRITE_TO_FROZEN.test(error.message)
        ? `${error.message}. ${WROTE_TO_WHAT_WAS_READ}`
        : error.message
    }
    try {
      return String(error)
    } catch {
      return Object.prototype.toString.call(error)
    }
  } catch {
    return '[unprintable error]'
  }
}
class Refusal extends Error {
  constructor(
    readonly kind: string,
    message: string,
    readonly data?: object,
  ) {
    super(message)
  }
}

/**
 * Whether `error` is a thrown refusal constructed by `scope.refuse(...)`. Prefer keeping `try/catch` tightly around
 * the foreign I/O call rather than wrapping cancellable `scope.ask`/`scope.sleep`/`scope.outside` calls; when a shared
 * helper or broader `try/catch` must catch across `answers`, rethrow both `isRefusal(err)` and
 * `err instanceof Cancelled` intact instead of converting them into a generic error or defect. Tests thrown refusal
 * errors only — not delivered `outcome.failure` (`AskFailure`) objects, for which it returns `false`.
 */
export function isRefusal(error: unknown): boolean {
  return error instanceof Refusal
}
class Question {
  settled = false
  constructor(private readonly settle: (outcome: AnyOutcome, how?: PortSending) => void) {}
  end(outcome: AnyOutcome, how?: PortSending): void {
    if (!this.settled) {
      this.settled = true
      this.settle(outcome, how)
    }
  }
}
/** FIFO queue with O(1) amortized dequeue and mark/cut rollback for `inside` and `outside`. */
class Queue<T> {
  private items: Array<T | undefined> = []
  private head = 0
  get any(): boolean {
    return this.head < this.items.length
  }
  peek(): T {
    return this.items[this.head]!
  }
  push(item: T): void {
    this.items.push(item)
  }
  shift(): T {
    const item = this.items[this.head]!
    this.items[this.head++] = undefined
    if (this.head === this.items.length) {
      this.items.length = 0
      this.head = 0
    }
    return item
  }
  drain(): T[] {
    const out = this.items.slice(this.head) as T[]
    this.items.length = 0
    this.head = 0
    return out
  }
  mark(): number {
    return this.items.length
  }
  cut(since: number): T[] {
    const out = this.items.splice(since) as T[]
    if (this.head === this.items.length) {
      this.items.length = 0
      this.head = 0
    }
    return out
  }
}
const refusal = (kind: string, message: string, data?: object): Extract<AnyOutcome, { ok: false }> => ({
  ok: false,
  failure: { ...data, kind, message },
})

type Plain = Record<string, unknown>
// What a definition declares, as the kernel reads it: the entries `types.ts` has its builders make, without the types
// of the state they were declared in, which the builders checked. Every state's entries are the same to the kernel.
/**
 * A `starts` entry: a state started once, or one given what it starts with, for each key of `each` when it has one.
 * `EachOf` and `OneOf` type `given` by the state it starts; here it is typed as the kernel calls it, given the
 * starter's data (after the key, for one of many) and giving what the started state's data starts from.
 */
type LooseStart =
  | AnyState
  | { readonly state: AnyState; readonly each: string; readonly given: (key: string, data: Plain) => Plain }
  | { readonly state: AnyState; readonly each?: undefined; readonly given: (data: Plain) => Plain }
type LooseFollow = Followed<unknown, string, AnyEvent, Net>
type LooseLoad = Loaded<unknown, string, AnyEvent, Net>
type LooseCall = (
  | CalledSingle<unknown, string, AnyEvent, Net, unknown>
  | CalledEach<unknown, string, AnyEvent, Net, unknown>
  | CalledMany<unknown, string, AnyEvent, Net, unknown>
) & {
  readonly whenPending?: 'ignore' | 'restart'
  readonly concurrency?: number
}
/** A timer entry, or with `not` what was wrong with the options it was declared with. */
type LooseArm = (ArmedSingle<unknown, string, AnyEvent, Net> | ArmedEach<unknown, string, AnyEvent, Net>) & {
  readonly not?: string
}
/** `Omit` distributed over each member of a union, so discriminated forms stay separate. */
type Without<T, K extends PropertyKey> = T extends unknown ? Omit<T, K> : never
type LooseStartOptions = Without<Exclude<LooseStart, AnyState>, 'state'>
type LooseLoadBuilder = (of: string | LooseLoad, ask?: string, options?: Without<LooseLoad, 'of' | 'ask'>) => LooseLoad
type LooseCallBuilder<K extends LooseCall['kind']> = (
  of: string | Omit<Extract<LooseCall, { kind: K }>, 'kind'>,
  ask?: string,
  options?: Omit<Extract<LooseCall, { kind: K }>, 'kind' | 'of' | 'ask'>,
) => Extract<LooseCall, { kind: K }>
/** What handles an event, an ask's args or a failure: given it and the handler's scope, it says what happens next. */
type LooseHandler = (handled: unknown, scope: object) => unknown
/** Two-phase `{ prepare?, work, done }` ask descriptor produced by `answers: (answer) => ({ ... })`. */
interface LooseTwoPhaseAnswer {
  readonly [TWO_PHASE_ANSWER]: true
  readonly prepare?: (args: unknown, scope: object) => unknown
  readonly work: OwnWork<unknown, unknown, unknown>
  readonly done: (outcome: AnyOutcome, scope: object) => unknown
}
/** What a definition declares, by key: read with `part`, and never off the definition itself. */
type DefParts = {
  data?: Plain
  initial?: string | ((data: Plain) => string)
  on?: Record<string, LooseHandler>
  internal?: Record<string, LooseHandler>
  setup?: (scope: object) => unknown
  invariants?: Record<string, (this: void, value: unknown) => boolean | string>
  run?: (scope: object) => unknown
  failed?: LooseHandler
  states?: Record<string, LooseDef>
  starts?: (start: (state: AnyState, options: LooseStartOptions) => LooseStart) => Record<string, LooseStart>
  follows?: (
    follow: (feature: string, view: string, options: Without<LooseFollow, 'feature' | 'view'>) => LooseFollow,
  ) => Record<string, LooseFollow>
  loads?: (load: LooseLoadBuilder) => Record<string, LooseLoad>
  calls?: (calls: {
    single: LooseCallBuilder<'single'>
    each: LooseCallBuilder<'each'>
    many: LooseCallBuilder<'many'>
  }) => Record<string, LooseCall>
  arms?: (arms: {
    single: (options?: unknown) => LooseArm
    each: (options?: unknown) => LooseArm
  }) => Record<string, LooseArm>
}
declare const DEFINITION: unique symbol
/**
 * A definition, as the kernel holds it. It has no keys to read: each is read with `part`, which takes only what the
 * definition has of its own, so that nothing it inherits is taken as a declaration.
 */
type LooseDef = { readonly [DEFINITION]?: never }

/** A definition's tables but `starts`, as the kernel reads them: made by its builder as it was built, and frozen. */
interface Declared {
  readonly answers: Readonly<Record<string, LooseHandler | LooseTwoPhaseAnswer>>
  readonly follows: Readonly<Record<string, LooseFollow>>
  readonly loads: Readonly<Record<string, LooseLoad>>
  readonly calls: Readonly<Record<string, LooseCall>>
  readonly arms: Readonly<Record<string, LooseArm>>
}

interface Armed {
  stop?: () => void
}
interface SlotTask {
  readonly start: () => () => void
  stopInner?: () => void
}
interface SlotPool {
  readonly limit: number
  active: number
  readonly queue: Set<SlotTask>
}

interface Active {
  readonly top: Running
  readonly def: LooseDef
  readonly name: string
  readonly path: string
  readonly around: Active | undefined
  inside: Active | undefined
  readonly controller: AbortController
  readonly releases: Set<() => unknown>
  readonly questions: Set<Question>
  /** Two-phase writes whose arriving step committed and whose `done` has not yet run, mapped to ask name. */
  readonly owedWrites: Map<Question, string>
  /** The states it has started, by where each runs. */
  readonly started: Set<string>
  /**
   * The views it follows, by name and key: what each was asked for, how to stop following it, and which views'
   * deliveries led to it being asked that.
   */
  readonly following: Map<string, Live>
  /** The asks it loads, by name and key, in the same terms. */
  readonly awaiting: Map<string, Live>
  /** The imperative calls currently in flight, by name and key. */
  readonly pending: Map<string, Live>
  /** The imperative timers currently armed, by name and key. */
  readonly armed: Map<string, Armed>
  /** Concurrency slot pools for capped `loads.each`, `calls.each`, and `calls.many` declarations. */
  readonly slots: Map<string, SlotPool>
}
/**
 * One view being followed or one ask or own work loaded: the values of the fields it named when it was asked, how to
 * stop it, which deliveries led to it being asked, and (for own work) how to detach its cancel listener once `done` is
 * taken.
 */
interface Live {
  seen: readonly unknown[]
  readonly because: ReadonlySet<string>
  stop: () => void
  done?: () => void
  /** Releases this entry's concurrency slot after `done` finishes, draining the next queued task. */
  release?: () => void
  /**
   * Set when `args` threw for `seen`, so neither a finishing read nor a queued or stray poll callback polls for the
   * same values. `'stopped'` once nothing polls it any more: when those values are let go, it is armed again.
   */
  threw?: true | 'stopped'
  /** Cancels a pending poll timer without cancelling an in-flight read or followed view. */
  cancelPoll?: () => void
  /** Arms its next poll, for a load that polls. */
  again?: () => void
}
/** How often a load polls, and whether it waits out the first poll before it asks: its `every`, as its state started. */
interface Poll {
  readonly ms: number
  readonly after: boolean
}
interface Running {
  /** Each polling load its states declare, with its `every` as it was read when the state started. */
  readonly polls: ReadonlyMap<LooseLoad, Poll>
  /** Every imperative ask it can call, whichever of its states declares it, and which kind each is. */
  calls: Map<string, 'single' | 'each' | 'many'>
  /** Every imperative timer it can arm, whichever of its states declares it, and which kind each is. */
  arms: Map<string, 'single' | 'each'>
  /** Optional name resolver attached by `forNet(resolve)` for bare-to-qualified target resolution. */
  readonly resolve?: (this: void, name: string) => string
  /** Memoized bare-to-qualified name mappings for this running state's lifetime. */
  readonly resolved: Map<string, string>
  /** Fields of this running state already traced as `LARGE`, freed when the state stops. */
  readonly reported: Set<string>
  ref: string
  data: Plain
  root: Active
  starter?: { readonly ref: string; readonly from: string }
}

/** A change worked out before it is made: validated, with its data frozen only when committed to `top.data`. */
type Prepared = {
  /** The data it leaves before any move. */
  readonly value: Plain
  readonly touched: readonly (readonly string[])[]
  /**
   * Freezes `value` once the change is made, and not before: a change that is refused leaves what it was handed as it
   * was. An edit to a draft freezes only what it wrote and the containers it copied.
   */
  readonly seal: () => void
  /** Where it moves: what the states it enters are given, and the states it then starts at. */
  readonly move?: { readonly at: string; readonly entering: Plain; readonly initials: readonly string[] }
}

type Item = Led &
  (
    | {
        kind: 'event'
        ref: string
        event: AnyEvent
        /** Sent by the state to itself. */ own?: true
        /** Came through this system's port. */ across?: true
        /** Sender origin carried across the port, when the sender attached one. */ origin?: WireOrigin
      }
    | {
        kind: 'ask'
        ref: string
        name: string
        args: object
        question: Question
        progress?: (update: unknown, how?: PortSending) => void
        gone?: AbortSignal
        chain?: readonly string[]
        /** Came through this system's port. */ across?: true
        /** Sender origin carried across the port, when the sender attached one. */ origin?: WireOrigin
      }
    | {
        kind: 'result'
        of: Active
        value: unknown
      }
    | { kind: 'failure'; of: Active; error: unknown }
    | {
        kind: 'view'
        of: Active
        name: string
        id: string
        key: string | undefined
        live: Live
        update: ViewUpdate<unknown>
        opId: number
        origin?: WireOrigin
      }
    | {
        kind: 'done'
        made: boolean
        of: Active
        name: string
        id: string
        key: string | undefined
        hasInput?: boolean
        input?: unknown
        live: Live
        outcome: AnyOutcome
        opId: number
      }
    | {
        kind: 'progress'
        made: boolean
        of: Active
        name: string
        id: string
        key: string | undefined
        hasInput?: boolean
        input?: unknown
        live: Live
        updates: unknown[]
        opId: number
        origins?: readonly WireOrigin[]
      }
    | { kind: 'call'; of: Active; name: string; key: string | undefined; hasInput: boolean; input: unknown }
    | { kind: 'cancel'; of: Active; name: string; key: string | undefined }
    | { kind: 'arm'; of: Active; name: string; key: string | undefined; ms: number | undefined }
    | { kind: 'disarm'; of: Active; name: string; key: string | undefined }
    | { kind: 'reload'; of: Active; name: string; key: string | undefined }
    | { kind: 'expired'; of: Active; name: string; id: string; key: string | undefined; live: Armed }
    | { kind: 'poll'; made?: false; of: Active; name: string; id: string; key: string | undefined; live: Live }
    | {
        kind: 'answer'
        question: Question
        outcome: AnyOutcome
        change?: { of: Active; next: unknown }
        cancelled?: true
        origin?: WireOrigin
      }
    | {
        kind: 'answer-done'
        of: Active
        question: Question
        name: string
        args: object
        done: LooseTwoPhaseAnswer['done']
        outcome: AnyOutcome
        gone?: AbortSignal
      }
    | { kind: 'out'; leave: () => void; said?: Said }
  )

/** What is queued, and the earlier step that led to it, where it was queued outside any step by something a step began. */
type Led = { since?: number | undefined }

/** What comes of something a state holds: a view it follows, an ask it loads or called, a timer it armed, or a load's poll. */
type Delivery = Extract<Item, { kind: 'view' | 'done' | 'progress' | 'expired' | 'poll' }>

/** Work waiting outside a step: what a refusal may turn away. */
type Work = Item | { kind: 'run'; fn: () => void }
/**
 * A stop waiting outside a step. It is not `Work`, so nothing that turns work away can take it: a system that takes no
 * more steps still ends its states when it is told to.
 */
type Teardown = { kind: 'stop'; fn: () => void; readonly all?: true }
type Queued = Work | Teardown

/**
 * A database's `transact`, which is all the kernel knows of one: either a plain synchronous unit (`<T>(run: () => T) => T`)
 * or an indivisible receipt + durability frontier (`elmdb` v3 on `hardwood`), where `transactWithReceipt` commits without
 * waiting for disk sync and returns `{ value, seq, readSeq }` (`seq: null` when the unit wrote nothing, `readSeq` the
 * snapshot sequence it read), and `durable` / `waitDurable` answer each commit's durability in its own epoch.
 */
export type Transact =
  | (<T>(run: () => T) => T)
  | {
      readonly transactWithReceipt: <T>(run: () => T) => {
        readonly value: T
        readonly seq: number | null
        readonly readSeq: number
      }
      readonly durable: (seq: number) => 'durable' | 'not_yet' | 'lost'
      readonly waitDurable: (seq: number) => Promise<'durable' | 'lost'>
    }

/** One thing a step handled, as its log says it: what kind, for which running state, and its name. Never what it carried. */
export interface Handled {
  readonly kind:
    | 'start'
    | 'event'
    | 'ask'
    | 'result'
    | 'failure'
    | 'view'
    | 'done'
    | 'progress'
    | 'call'
    | 'cancel'
    | 'arm'
    | 'disarm'
    | 'reload'
    | 'expired'
    | 'poll'
    | 'answer'
  readonly ref: string
  /** An event's type, an ask's name, what is followed, loaded, called, or armed, as the state declares it. */
  readonly name?: string
  /** Which one, for one of many. */
  readonly key?: string
  /** An event the state raised. */
  readonly own?: true
  /** Monotonic per-system operation id correlating async asks, answers, progress, done, and view updates. */
  readonly id?: number
  /**
   * Set on an event no handler took: `'internal'` where it is one only its state raises and it was sent from outside,
   * and `'unhandled'` otherwise (the state is not running, or takes no such event where it is).
   */
  readonly ignored?: 'unhandled' | 'internal'
  /** Where its state was right before this moved it, if this moved it. */
  readonly from?: string
  /** Where its state was once this was handled (if this moved it), or the initial state path it was placed in (for `kind: 'start'`). */
  readonly at?: string
  /**
   * The earlier step of this system that led to this, where one did and no `id` says so: the step a timer was armed
   * in, the step that scheduled a load's poll, the step a state's work began in, and for what work or a
   * listener sent once its step was over, the step that began it. What came from outside any step, or was sent in the
   * step that handled it, says nothing.
   */
  readonly since?: number
  /** Where an event or ask came from, when it came through this system's port: a window, on a backend, or the backend, in a window. One sent, raised or asked here says nothing. */
  readonly across?: 'window' | 'backend'
  /** Set on an async `kind: 'answer'` step caused by a remote cancellation (asker left across the port). */
  readonly cancelled?: true
  /** Payload-free sender origin carried across the port, when the sender attached one. */
  readonly origin?: WireOrigin
  /** All distinct sender origins coalesced into a frame-batched `progress` delivery, when more than one sender step contributed. */
  readonly origins?: readonly WireOrigin[]
}
/** One thing that was sent at a step's commit, or that began or ended in it (a view followed or unfollowed, an ask `cancelled` by whoever made it): what kind, to whom, and its name. Never what it carried. */
export interface Sent {
  readonly kind:
    | 'answer'
    | 'abandoned'
    | 'cancelled'
    | 'progress'
    | 'tell'
    | 'peer'
    | 'ask'
    | 'work'
    | 'broadcast'
    | 'follow'
    | 'unfollow'
  readonly to?: string
  readonly name?: string
  /** How an answer finished (`ok`, or its failure's kind), or `dropped` / `failed` for a peer tell. */
  readonly outcome?: string
  /** Monotonic per-system operation id correlating outbound asks, own work, answers, abandoned, cancelled, progress, follow, and unfollow. */
  readonly id?: number
}
type Said = Sent | ((lost?: true) => Sent | undefined)
/**
 * One step, once it has finished, as a timeline or a devtools panel would read it: what began it and everything it
 * handled after, the fields of each state that changed, and what was sent at its commit. Never what any of it carried.
 */
export interface StepLog {
  /** This system's steps, counted from 1. A step the kernel threw out of is not logged and keeps its number, so there is a gap for it. */
  readonly number: number
  /** Opaque per-system id matching `WireOrigin.from` on outbound messages from this system. */
  readonly systemId?: string
  /** When this step began, in milliseconds since 1970, if the system was given a clock. */
  readonly now?: number
  /** `committed`; `lost`, when the step's transaction threw or did not release as durable (see `lostReason`); `halted`, when it ran away. */
  readonly status: 'committed' | 'lost' | 'halted'
  /**
   * Present when `status === 'lost'`, naming why the step did not release as durable:
   * - `'pre-commit'`: outer `transact` threw before commit under a durability frontier; nothing in the database changed.
   * - `'durability-lost'`: `durable(commitSeq)` answered `'lost'`; nothing from the step left.
   * - `'kept-stopped'`: `durable(commitSeq)` answered `'durable'`, so its rows were kept, but an earlier entry did not release before the system stopped.
   * - `'read-stopped'`: zero-write step dropped because an earlier commit failed durability; nothing left and nothing in the database changed.
   * - `'stopped-unconfirmed'`: writing step dropped by `sys.stop()` while its commit was still `'not_yet'` durable; nothing failed, and whether its rows were kept is unknown.
   * - `'stopped-read'`: zero-write step dropped by `sys.stop()` while an earlier commit was still `'not_yet'` durable; nothing failed, nothing left, and nothing in the database changed.
   * - `'unknown'`: outer plain sync `transact` threw, `waitDurable`/`durable` failed, or a writing commit was still `'not_yet'` when a durability failure stopped the system; whether its rows were kept is unknown.
   */
  readonly lostReason?:
    | 'pre-commit'
    | 'durability-lost'
    | 'kept-stopped'
    | 'read-stopped'
    | 'stopped-unconfirmed'
    | 'stopped-read'
    | 'unknown'
  /** Everything it handled and every state placement (`kind: 'start'`), in exact chronological order. */
  readonly handled: readonly Handled[]
  /** Each running state that changed: the fields of its data that did, whether it moved and where it is, and whether its pending calls or armed timers changed. */
  readonly changed: Readonly<
    Record<
      string,
      {
        readonly fields: readonly string[]
        readonly moved: boolean
        readonly at: string
        readonly pending: boolean
        readonly armed: boolean
      }
    >
  >
  /** What was sent at the commit, in order, after what ended outside any step since the step before: a view unfollowed as a window left its backend, an ask given up as the work that made it ended. */
  readonly sent: readonly Sent[]
}

/** What changed in one running state in one step: whether it moved to another state, and whether its pending calls or armed timers changed. */
export interface Changes {
  /** Whether the state moved to a different path. */
  readonly moved: boolean
  /** Whether its pending calls changed. */
  readonly pending: boolean
  /** Whether its armed timers changed. */
  readonly armed: boolean
}

/** A programming mistake or unrecoverable failure reported by the kernel. */
export interface Defect {
  /** Plain-English description of what went wrong (without any `DEFECT: ` prefix). */
  readonly message: string
  /** The running state involved, when the defect belongs to one. */
  readonly ref?: string
  /** The thrown error or value, when the defect was caused by a throw. */
  readonly error?: unknown
  /** Step number during which the defect occurred (matching `StepLog.number`), when inside a step or its flush. */
  readonly step?: number
  /** Name of the failed state invariant, when the defect was reported by a state `invariants` check. */
  readonly invariant?: string
}

/** A typed named-peer handler: either a direct event callback or a `PeerPort`-shaped object. */
export type TypedPeer<E = unknown> =
  | ((this: void, event: [AnyEvent] extends [E] ? unknown : Read<E>) => void)
  | { tell(peer: string, event: [AnyEvent] extends [E] ? unknown : Read<E>, how?: PortSending): void }

export interface System<N extends Net = Net> {
  start<S extends Shape, E extends AnyEvent, A extends Asks, G extends string = never>(
    ref: string,
    made: State<S, E, A, G>,
    ...given: [G] extends [never] ? [] : [given: RootGiven<State<S, E, A, G>>]
  ): Handle<Value<S>, E, A, AllStarts<S>>
  /**
   * A state that this one starts, by the name it is declared under, and by key where there is one for each. This is
   * how something outside a handler reaches one: a component reading one card of many.
   */
  child<C, K extends keyof C & string>(
    of: Handle<unknown, any, any, C>,
    name: K,
    ...key: C[K] extends Each<any> ? [key: string] : []
  ): HandleOf<C[K]>
  send<E extends AnyEvent>(to: Handle<unknown, E, Asks>, event: Read<E>): void
  ask<A extends Asks, Q extends keyof A & string>(
    of: Handle<unknown, never, A>,
    name: Q,
    args: Read<A[Q]['args']>,
    progress?: (this: void, updates: ReadonlyArray<ProgressOf<A[Q]>>) => void,
  ): Promise<OutcomeOf<A[Q]>>
  read<V>(of: Started<V, never, Asks, any>): V | undefined
  read<V>(of: Handle<V, never, Asks>): V
  /** Every running state here, as of the last commit. */
  snapshot(): Record<string, unknown>
  /** Called once per step that changed anything, after it has committed, until what it returns is called. */
  subscribe(
    listener: (
      this: void,
      changed: readonly string[],
      fields: Readonly<Record<string, readonly string[]>>,
      changes: Readonly<Record<string, Changes>>,
    ) => void,
  ): () => void
  /** What this system offers another across a link: pass straight to `@apackdev/link`'s `join`. */
  readonly port: Omit<Port, 'follow'> & {
    follow(
      feature: string,
      view: string,
      args: unknown,
      updated: (update: unknown, how?: PortSending) => void,
      failed: (failure: Failure, how?: PortSending) => void,
      how?: PortSending,
    ): Following & Disposable
  }
  /**
   * Attaches another system's port to this one, and returns what detaches it. On a backend, each attached port is a
   * window that `broadcast` reaches; on a window, the attached port is its backend (one at a time).
   */
  attach(port: Port): () => void
  /**
   * Names a non-window peer of this system, and returns what removes it. `tell({ peer: name }, event)` delivers the
   * event to it after the step commits, with no view hold. Accepts either a direct event callback or a
   * `PeerPort`-shaped object. Duplicate names throw.
   */
  peer<
    K extends (NonNullable<N['peers']> extends Record<string, { events: AnyEvent }>
      ? keyof NonNullable<N['peers']> & string
      : never),
  >(
    name: K,
    peer: TypedPeer<
      NonNullable<N['peers']> extends Record<string, { events: AnyEvent }>
        ? NonNullable<N['peers']>[K]['events']
        : never
    >,
  ): () => void
  /**
   * Whether nothing is under way here: no work a state is doing, no ask being answered or waited on, nothing put off
   * and nothing gathered. For a check, to wait until what it did has come to rest and not for a count of turns.
   */
  idle(): boolean
  /**
   * Stops every running state in reverse start order, or, when given a top-level handle, stops only that state and
   * everything it started. Stopping a handle that is not running is a no-op; child handles started via `starts` are
   * refused at compile time (and throw synchronously or report a defect if passed at runtime).
   */
  stop(of?: Handle<unknown, never, Asks, any> & { readonly _started?: never }): void
  [Symbol.dispose](): void
}

/** More than this handled in one step is states telling each other without end: the step is cut short and reported. */
const RUNAWAY = 10_000

/** More than this many nested local asks in one call chain is cut short and reported. */
const MAX_ASK_DEPTH = 64

/** A data field holding more items than this is reported: a collection that large belongs in a view. */
const LARGE = 10_000

export function system<N extends Net = Net>(host: {
  side: 'backend' | 'window'
  /** What this system is called in a lane's label and nowhere else. */
  name?: string
  views?: ViewHost
  /**
   * The `transact` of the database this system's rows are kept in. With one, a step is a unit of it: a handler's rows,
   * the data it changed and what it sent are kept together, and a handler that changes nothing has written nothing.
   * Without one, such a handler has still said nothing.
   */
  transact?: Transact
  /**
   * Called once on every committed step (including when `transact` is omitted, and on committed `stop()` and `'halted'`
   * steps) right after `transact` returns, `stepping` clears, and committed snapshots are installed — before
   * subscribers, outgoing deliveries, and `log` flush — while `flushing` still queues any follow-up `raise`, `tell`,
   * `send`, `ask`, `start`, or `stop` cleanly for the next step in the same pump turn without re-entrancy. Not called
   * whenever `transact` throws (`lost`, whether the database rolled back or threw after committing) or an internal
   * kernel error aborts the step. Sync throws and returned rejected promises are reported as a `Defect` with `step`
   * set to the committing step's number.
   *
   * Causal attribution for follow-up events: a `raise` captured in root `setup` stays alive while the root state runs
   * but stamps the `start` step as `since`; a `raise` captured from a committing `EventScope` handler stamps the
   * committing step as `since`, provided that handler's state was not exited by the step (not from sync `run` or sync
   * `answers`, whose per-invocation signal aborts on return before `afterTransact`); `sys.send` dispatches as an
   * external event with no `since` edge (`on` events only).
   */
  afterTransact?(): void
  /**
   * Runs something later, after whatever is ahead of it in its lane. The default is the next turn of the event loop.
   * A check gives a schedule here, which decides the order between lanes and can run every one of them. It is a later
   * turn and never a microtask: what `outside` gives is given by it, so that nothing is queued behind a wait's ending
   * but its work going on.
   */
  later?(lane: Lane, run: () => void): void
  /** Runs something once per frame. A window gives `requestAnimationFrame`; the default is the next turn of the event loop. */
  frame?(run: () => void): void
  /** Called for diagnostic lines and kernel defects. Exceptions thrown by `trace` itself are ignored. */
  trace?(line: string): void
  /**
   * Called for every kernel defect (a throwing handler/callback, refused data/move, cycle, runaway step, or lost
   * transaction), in addition to `trace`. Exceptions thrown by `onDefect` itself are ignored.
   */
  onDefect?(defect: Defect): void
  /** Told of each step once it has finished: what it handled, what it changed, and what was sent. Never a payload. */
  log?(step: StepLog): void
  /**
   * The clock this system takes `now` and `sleep` from (`new ClockController().clock` from `@apackdev/clock`, or
   * `schedule.clock` via `onSchedule(schedule)`). Without one, reading `now` throws and calling `sleep` rejects.
   */
  clock?: Clock
  /**
   * How many steps it will take before it takes no more. For a check, so that a kernel that never comes to rest is
   * heard from. The app gives none: one thing leading to the next for as long as it runs is what an agent's loop is.
   */
  limit?: number
  /**
   * Check per-state `invariants` after every committed step that touched a running state (defaults to `false` so
   * production pays zero per-step overhead; enabled automatically by `onSchedule()` and `exploreState()`).
   */
  invariants?: boolean
}): System<N> {
  const called = host.name ?? host.side
  const systemId = `${PROCESS_NONCE}-${++systemSeq}`
  const putOff =
    host.later ??
    ((_: Lane, run: () => void): void => {
      nextTurn(run)
    })
  const durability = typeof host.transact === 'object' ? host.transact : undefined
  const runInUnit: (<T>(run: () => T) => T) | undefined =
    typeof host.transact === 'function'
      ? host.transact
      : durability
        ? (run) => durability.transactWithReceipt(run).value
        : undefined
  const frames: Lane = { label: `${called}'s frame` }
  const waits: Lane = { label: `${called}'s outside work` }
  const durabilityLane: Lane = { label: `${called}'s durability` }

  // ── System state (lifetime of this system) ───────────────────────────────────
  const running = new Map<string, Running>()
  /** Refs whose `start()` is queued behind an active flush, until `begin()` runs. */
  const starting = new Set<string>()
  /** Externally published (durable) snapshots backing `sys.read()` and `sys.snapshot()`. */
  const committed = new Map<string, unknown>()
  /** Committed-head snapshots (identical to `committed` without a durability gate; ahead of `committed` while pipelining). */
  const latest = durability ? new Map<string, unknown>() : committed
  const listeners: Array<
    (
      changed: readonly string[],
      fields: Readonly<Record<string, readonly string[]>>,
      changes: Readonly<Record<string, Changes>>,
    ) => void
  > = []
  /** A window's attached backend port. */
  let up: Port | undefined
  /** A backend's attached window ports. */
  const down = new Set<Port>()
  /** This system's non-window peers, by name. */
  const peers = new Map<string, PeerPort>()
  /** What a definition declares, read from it once: each is a function of the helper its entries are made with. */
  /** For each ask a state here was asked, which it was: what its answer is said to be to. */
  const askedOf = new WeakMap<Question, { readonly ref: string; readonly name: string; readonly id: number }>()
  /** The state answering each ask it answers later, until the answer is taken; and each ask it left unanswered. */
  const answeringOf = new WeakMap<Question, Active>()
  const abandoned = new WeakSet<Question>()
  const abandonedAt = new WeakMap<Question, number>()
  /** How many things are under way: work, asks, and what was put off. Nothing is, when this is nought. */
  let pending = 0
  /** Deterministic counter for unkeyed concurrent (`many`) calls. */
  let manySeq = 0
  /** Monotonic per-system id correlating async asks, answers, progress, done, and follows in `StepLog`. */
  let causalSeq = 0
  let logged = 0
  let steps = 0
  let lastNow: number | undefined
  /** Set when a step's `transact` threw. Whether the states match the rows is unknown, and no more steps are taken. */
  let broken = false
  let spent = false

  // ── Step queues & frame batching ─────────────────────────────────────────────
  const outside = new Queue<Queued>()
  const inside = new Queue<Item>()
  /** What was sent in this step to a state that is not running, until the step's match says whether it is to be. */
  const held: Array<Extract<Item, { ref: string }>> = []
  /**
   * What leaves when the step commits: answers, progress, what crosses a link, and word to subscribers. `anyway` is
   * the kernel's own word, which leaves whether or not what it was said while handling was made. `unsaid` is what
   * taking one back has to end: an ask that will now never cross the link.
   */
  type LostReason = NonNullable<StepLog['lostReason']>
  const leaving: Array<
    (() => void) & {
      lost?: (reason: LostReason) => void
      said?: Said
      anyway?: true
      unsaid?: () => void
    }
  > = []
  /**
   * Durability output gate (`elmdb` v3 on `hardwood`): strict FIFO queue of committed step outputs (and any trailing
   * pre-commit `lost-tail`), keeping `committed`, subscribers, answers, sends, launches, and `StepLog` strictly in step
   * order and never exposing speculative pipelined state ahead of durability.
   */
  type GateEntry =
    | {
        readonly kind: 'step'
        readonly stepNumber: number
        readonly commitSeq: number | null
        readonly readSeq: number
        readonly release: () => void
        readonly drop: (reason: Exclude<LostReason, 'pre-commit'>) => void
        readonly log?: () => void
      }
    | {
        readonly kind: 'lost-tail'
        readonly stepNumber: number
        readonly flushStop: () => void
        readonly log?: () => void
      }
  const gated: GateEntry[] = []
  let waitingSeq: number | undefined
  let waitToken = {}
  /**
   * Progress gathered for this system, in the order it arrived: each entry is one ask's updates that came in a row.
   *
   * One change per update is quadratic for a collection that grows, and nothing reads a state faster than a frame, so
   * progress is handed over once a frame, as a list. **It is the only thing that waits.** And it never waits behind
   * anything: whatever else arrives here hands over what was gathered first (`handOver`), so progress is merged only
   * with progress that came straight after it, and its order against every other message is the order it was sent in.
   */
  const gathered: Array<{
    hears: (this: void, updates: unknown[], origins?: readonly WireOrigin[]) => void
    signal: AbortSignal | undefined
    updates: unknown[]
    origins?: WireOrigin[]
  }> = []
  let due = false

  // ── Step scratch (cleared at commit, rollback, or step exit) ─────────────────
  const changed = new Set<string>()
  /** Running states that were committed before this step and started afresh within it, so commit diffs them against their prior snapshot. */
  const restarted = new Set<string>()
  /** For each running state that changed in this step, the fields of its data that did. */
  const fields = new Map<string, Set<string>>()
  /**
   * The running states that changed since what they start and follow was last matched to their data, and which of
   * their fields did: all of them, where a state moved or has only begun.
   */
  const stale = new Map<string, Set<string> | 'all'>()
  /** Concurrency pools whose queue or active count changed in this step, drained after same-step effects and `matchStale`. */
  const dirtyPools = new Set<SlotPool>()
  /** Standing loads imperatively scheduled for reload in this step, keyed by declaring active state and load name. */
  const reloads = new Map<Active, Map<string, Set<string> | 'all'>>()
  /** Whether each moved, and whether its pending calls or armed timers changed, in this step. */
  const places = new Map<string, { moved: boolean; pending: boolean; armed: boolean }>()
  let activeStep: number | undefined
  let stepNow: number | undefined
  /**
   * The view whose delivery this step began with, and the views whose deliveries led to it being asked what it is.
   * Everything in the step follows from that delivery. Whatever it leads to being asked is asked because of it, and
   * it may not lead back to itself or to any of those: what views ask for may not depend on each other in a circle.
   */
  let hearing: { readonly id: string; readonly because: ReadonlySet<string> } | undefined
  /** The step being logged: what it has handled, and, once it finishes, what changed and what was sent. */
  let logging:
    | {
        now?: number
        handled: Handled[]
        changed: StepLog['changed']
        sent: Sent[]
        status: StepLog['status']
        lostReason?: LostReason
      }
    | undefined

  // ── Reentrancy flags ─────────────────────────────────────────────────────────
  let stepping = false
  let settling = false
  let flushing = false

  const trace = (line: string): void => {
    try {
      host.trace?.(line)
    } catch {}
  }
  const defect = (message: string, ref?: string, error?: unknown, invariant?: string, step = activeStep): void => {
    trace(`DEFECT: ${message}`)
    if (!host.onDefect) return
    const entry: Defect = {
      message,
      ...(ref === undefined ? {} : { ref }),
      ...(error === undefined ? {} : { error }),
      ...(step === undefined ? {} : { step }),
      ...(invariant === undefined ? {} : { invariant }),
    }
    try {
      host.onDefect(entry)
    } catch {}
  }
  /** Counts a promise as under way until it settles, and whatever its settling does is done. */
  const under = <T>(made: Promise<T>, done: (value: T) => void, failed: (error: unknown) => void): void => {
    pending++
    made.then(
      (value) => {
        try {
          done(value)
        } finally {
          pending--
        }
      },
      (error) => {
        try {
          failed(error)
        } finally {
          pending--
        }
      },
    )
  }
  const later = (lane: Lane, run: () => void): void => {
    pending++
    putOff(lane, () => {
      pending--
      run()
    })
  }
  const frame = host.frame ?? ((run: () => void): void => later(frames, run))
  /** Code that is not the kernel's, called where its throwing must not stop the step it is in. */
  const safely = (what: string, call: () => unknown, ref?: string): void => {
    const atStep = activeStep
    try {
      const result = call()
      if (typeof (result as PromiseLike<unknown> | null | undefined)?.then === 'function') {
        ;(result as PromiseLike<unknown>).then(undefined, (error) => {
          defect(`${what} threw: ${said(error)}`, ref, error, undefined, atStep)
        })
      }
    } catch (error) {
      defect(`${what} threw: ${said(error)}`, ref, error)
    }
  }
  const recordSent = (told: typeof logging, said: Said | undefined, lostAnswer?: true): void => {
    if (!told || !said) return
    const entry = typeof said === 'function' ? said(lostAnswer) : said
    if (entry) told.sent.push(entry)
  }
  /** Thrown inside a unit to have what it wrote undone, and caught around it. */
  const UNDONE = Symbol('undone')
  /**
   * Whether what was handled was made. Everything that takes something says which, as what it returns, so that a path
   * which forgets to does not compile: what was not made has its rows undone, and what was has them kept.
   */
  const MADE = true
  const NOT_MADE = false
  const TAKEN_BACK = 'What made this ask was not made, so it was never asked'
  /** Where what has been said in this step stands: what is waiting to be handled in it, and what is waiting to leave. */
  const sayings = (): { readonly inside: number; readonly leaving: number } => ({
    inside: inside.mark(),
    leaving: leaving.length,
  })
  /** Ends an ask whose handler was not made, once the step ends: nothing runs while a transaction is open. */
  const abandon = (question: Question): void => {
    const done = (): void => {
      question.end(refusal('abandoned', TAKEN_BACK))
    }
    leaving.push(Object.assign(done, { lost: done }))
  }
  /**
   * Takes back everything said since: what a handler sent, told, asked, called or cancelled, broadcast and reported
   * as progress. What it says is its own until it is made, as its rows are, so one that threw, refused, or returned a
   * change that could not be made has said nothing. An ask among it is ended, since nothing will now answer it. The
   * kernel's own word stays: whoever asked is still told that it failed.
   */
  const unsay = (since: { readonly inside: number; readonly leaving: number }): void => {
    const cut = leaving.splice(since.leaving)
    for (const item of inside.cut(since.inside)) if (item.kind === 'ask') abandon(item.question)
    for (const leave of cut) {
      if (leave.anyway) leaving.push(leave)
      else leave.unsaid?.()
    }
  }
  /**
   * Payload-free sender origin for outbound port calls, bounded to 256 UTF-8 JSON bytes (matching `@apackdev/link`'s
   * `ORIGIN` limit); omits `ref` if including it would exceed the cap, and omitted altogether when uninspected (`!host.log`).
   */
  const wireHow = (opId?: number, ref?: string): PortSending | undefined => {
    if (!host.log) return undefined
    const base: WireOrigin = {
      from: systemId,
      step: activeStep!,
      ...(opId === undefined ? {} : { opId }),
    }
    if (ref) {
      const withRef: WireOrigin = { ...base, ref }
      if (utf8Bytes.encode(JSON.stringify(withRef)).byteLength <= ORIGIN_MAX_BYTES) return { origin: withRef }
    }
    return { origin: base }
  }
  /** Plain-English refusal message for an ask whose step did not release as durable. */
  const lostMessage = (reason: LostReason): string => {
    switch (reason) {
      case 'pre-commit':
        return "This step's write failed before commit and the system stopped; nothing in the database was changed"
      case 'durability-lost':
        return "This step's commit was lost before reaching disk and the system stopped; nothing from it had left"
      case 'kept-stopped':
        return "This step's rows were kept, but an earlier commit did not release before the system stopped; it must not be retried as though refused"
      case 'read-stopped':
        return 'An earlier commit failed durability and the system stopped; nothing from this step had left and nothing in the database was changed'
      case 'stopped-unconfirmed':
        return "The system stopped before this step's commit was confirmed durable; whether its rows were kept is unknown, so it must not be retried as though refused"
      case 'stopped-read':
        return 'The system stopped before an earlier commit was confirmed durable; nothing from this step had left and nothing in the database was changed'
      case 'unknown':
        return "This step's write failed and the system stopped; whether its rows were kept is unknown, so it must not be retried as though refused"
    }
  }
  /** An answer leaves when the step's transaction returns. If it throws, whoever asked is told that it failed. */
  const answer = (question: Question, outcome: AnyOutcome): void => {
    const asked = askedOf.get(question)!
    const said: Said = (lost) => ({
      kind: 'answer',
      to: asked.ref,
      name: asked.name,
      id: asked.id,
      outcome: lost ? 'failed' : outcome.ok ? 'ok' : outcome.failure.kind,
    })
    leaving.push(
      Object.assign(() => question.end(outcome, wireHow(asked.id, asked.ref)), {
        lost: (reason: LostReason) =>
          question.end(refusal('failed', lostMessage(reason)), wireHow(asked.id, asked.ref)),
        said,
        anyway: true as const,
      }),
    )
  }
  const mark = (ref: string, field?: string): void => {
    changed.add(ref)
    const now = stale.get(ref)
    if (field === undefined) stale.set(ref, 'all')
    else if (now !== 'all') stale.set(ref, (now ?? new Set<string>()).add(field))
  }
  const touch = (ref: string, field: string): void => {
    mark(ref, field)
    fields.set(ref, (fields.get(ref) ?? new Set()).add(field))
  }
  const placesOf = (ref: string) =>
    places.get(ref) ?? places.set(ref, { moved: false, pending: false, armed: false }).get(ref)!
  /** What a state has pending changed. That is not its data, so nothing it starts, follows or loads is looked at again. */
  const pendingChanged = (top: Running): void => {
    changed.add(top.ref)
    placesOf(top.ref).pending = true
  }
  /** What timers a state has armed changed. That is not its data, so nothing it starts, follows or loads is looked at again. */
  const armedChanged = (top: Running): void => {
    changed.add(top.ref)
    placesOf(top.ref).armed = true
  }
  /** A move can add and remove fields as states are left and entered: each one that differs afterwards changed. */
  const moved = (top: Running, was: Plain, from: string): void => {
    mark(top.ref)
    placesOf(top.ref).moved = true
    // What is being handled is the last thing noted, and it is what moved the state.
    const by = logging?.handled.at(-1) as { ref: string; from?: string; at?: string } | undefined
    if (by?.ref === top.ref) {
      by.from = from
      by.at = innermost(top).path
    }
    for (const field of new Set([...Object.keys(was), ...Object.keys(top.data)])) {
      if (Object.hasOwn(was, field) !== Object.hasOwn(top.data, field) || !Object.is(was[field], top.data[field]))
        touch(top.ref, field)
    }
  }

  const innermost = (top: Running): Active => {
    let active = top.root
    while (active.inside) active = active.inside
    return active
  }
  const pendingOf = (top: Running): Plain => {
    // Which of the imperative asks it declares are currently in flight, in the active states.
    const pending: Plain = Object.fromEntries(
      [...top.calls].map(([name, kind]) => [name, kind === 'each' ? dict() : kind === 'many' ? 0 : false]),
    )
    for (let active: Active | undefined = top.root; active; active = active.inside) {
      for (const id of active.pending.keys()) {
        const cut = id.indexOf('/')
        if (cut < 0) pending[id] = true
        else {
          const name = id.slice(0, cut)
          if (top.calls.get(name) === 'many') pending[name] = (pending[name] as number) + 1
          else (pending[name] as Plain)[id.slice(cut + 1)] = true
        }
      }
    }
    return freeze(pending)
  }
  const valueOf = (top: Running): Plain => {
    const at = innermost(top).path
    const data = freeze(top.data)
    const value: Plain = at ? { at, data } : { data }
    if (top.calls.size) value.pending = pendingOf(top)
    if (top.arms.size) {
      // Which of the imperative timers it declares are currently armed, in the active states.
      const armed: Plain = Object.fromEntries(
        [...top.arms].map(([name, kind]) => [name, kind === 'each' ? dict() : false]),
      )
      for (let active: Active | undefined = top.root; active; active = active.inside) {
        for (const id of active.armed.keys()) {
          const cut = id.indexOf('/')
          if (cut === -1) armed[id] = true
          else (armed[id.slice(0, cut)] as Plain)[id.slice(cut + 1)] = true
        }
      }
      value.armed = freeze(armed)
    }
    return Object.freeze(value)
  }
  const refOf = (to: string | { ref: string }): string => (typeof to === 'string' ? to : to.ref)
  const isSurface = (to: unknown): to is { surface: string } => typeof to === 'object' && to !== null && 'surface' in to
  const isPeer = (to: string | { ref: string } | { surface: string } | { peer: string }): to is { peer: string } =>
    typeof to === 'object' && 'peer' in to

  /** Something to leave at the commit: of this step, or of one of its own if none is running. */
  /**
   * Says in the log what has already happened, and so stays said whether or not what was being handled is made. It
   * is said with what leaves at the next commit: this step's, or if none is under way, first in the next one's. No
   * step is taken to say it.
   */
  const say = (said: Sent): void => {
    const noop = (): void => {}
    leaving.push(Object.assign(noop, { lost: noop, said, anyway: true as const }))
  }
  /** Maps incoming cross-link ask questions to the remote cancel `WireOrigin` once the asker sends `left`. */
  const cancelOriginOf = new WeakMap<Question, WireOrigin>()
  const out = (leave: () => void, said?: Said, unsaid?: () => void): void => {
    if (stepping) leaving.push(Object.assign(leave, { said, unsaid }))
    else arrive({ kind: 'out', leave, ...(said ? { said } : {}) })
  }
  /** Calls a port teardown handle with exact 0-vs-1 arity so uninspected runs never pass an explicit `undefined`. */
  const callWithHow = (fn: (how?: PortSending) => void, how: PortSending | undefined): void =>
    how === undefined ? fn() : fn(how)
  /**
   * Irrevocable wire teardown whose local state is already gone: stays across `unsay()` (`anyway: true`) and `lost`
   * commits (`lost: inStep`), and never stamps an unrelated `activeStep` when triggered outside a step.
   */
  const leaveIrrevocably = (
    label: string,
    inStep: () => void,
    outside: () => void,
    said?: Sent,
    ref?: string,
  ): void => {
    if (stepping) {
      leaving.push(Object.assign(inStep, { lost: inStep, anyway: true as const, ...(said ? { said } : {}) }))
    } else {
      safely(label, outside, ref)
    }
  }

  /** A name is a backend system: here on the backend, across the link from a window. A handle is always here. */
  const isAcross = (to: string | { ref: string }): boolean => typeof to === 'string' && host.side === 'window'

  const tell = (
    to: string | { ref: string } | { surface: string } | { peer: string },
    event: AnyEvent,
    since?: number,
  ): void => {
    if (isSurface(to)) {
      // A surface is in a window, and is told there. The backend has one of it in every window, and broadcasts.
      if (host.side !== 'window') {
        defect(
          `${called} told the surface ${to.surface} ${event.type}. A surface is told from its own window, and broadcast to from the backend`,
        )
        return
      }
      enqueue({ kind: 'event', ref: to.surface, event }, since)
      return
    }
    if (isPeer(to)) {
      let outcome: 'dropped' | 'failed' | undefined
      out(
        () => {
          const target = peers.get(to.peer)
          if (!target) {
            outcome = 'dropped'
            trace(`no peer named ${to.peer} to tell ${event.type}`)
            return
          }
          try {
            target.tell(to.peer, event, wireHow(undefined, to.peer))
          } catch (error) {
            outcome = 'failed'
            throw error
          }
        },
        () => ({ kind: 'peer', to: to.peer, name: event.type, ...(outcome ? { outcome } : {}) }),
      )
      return
    }
    const ref = refOf(to)
    if (!isAcross(to)) {
      enqueue({ kind: 'event', ref, event }, since)
      return
    }
    const mine = up
    if (!mine) {
      trace(`nothing to tell ${ref}: not connected`)
      return
    }
    out(() => mine.tell(ref, event, wireHow(undefined, ref)), { kind: 'tell', to: ref, name: event.type })
  }

  const sameOrigin = (a: WireOrigin, b: WireOrigin): boolean => a.from === b.from && a.step === b.step
  const handOver = (): void => {
    due = false
    for (const { hears, signal, updates, origins } of gathered.splice(0))
      if (!signal?.aborted) safely('what hears progress', () => hears(updates, origins))
  }
  const gather =
    (
      hears: (this: void, updates: unknown[], origins?: readonly WireOrigin[]) => void,
      signal: AbortSignal | undefined,
    ) =>
    (update: unknown, origin?: WireOrigin): void => {
      const last = gathered[gathered.length - 1]
      if (last?.hears === hears) {
        last.updates.push(update)
        if (origin) {
          if (!last.origins) last.origins = [origin]
          else if (!last.origins.some((seen) => sameOrigin(seen, origin))) last.origins.push(origin)
        }
      } else gathered.push({ hears, signal, updates: [update], ...(origin ? { origins: [origin] } : {}) })
      if (!due) {
        due = true
        frame(handOver)
      }
    }

  /** An ask is under way from when it is made until it ends, however it ends. */
  const asked = <T>(made: Promise<T>): Promise<T> => {
    under(
      made,
      () => {},
      () => {},
    )
    return made
  }
  const ask = (
    to: string | { ref: string },
    name: string,
    args: object,
    signal: AbortSignal | undefined,
    onProgress: ((updates: unknown[], origins?: readonly WireOrigin[]) => void) | undefined,
    opId = ++causalSeq,
    chain?: readonly string[],
    since?: number,
    ownerRef?: string,
  ): Promise<never> =>
    asked(
      new Promise((resolve, reject) => {
        const ref = refOf(to)
        const progress = onProgress && gather(onProgress, signal)
        // Whoever asked has gone: the ask ends where it is awaited, with `Cancelled`, so the code that asked unwinds.
        const left = (): void => {
          trace(`an ask of ${ref} for ${name} was left unanswered by whoever made it`)
          reject(new Cancelled(name))
        }
        // Given up while it was under way, it is said to be: the log is where anything else learns the ask is over.
        const givenUp = (): void => {
          say({ kind: 'cancelled', to: ref, name, id: opId })
          left()
        }
        // What was gathered is handed over before the answer, so an answer is never ahead of progress sent before it.
        const question = new Question((outcome) => {
          handOver()
          signal?.removeEventListener('abort', givenUp)
          if (!signal?.aborted) (resolve as unknown as (outcome: AnyOutcome) => void)(outcome)
        })
        // Which ask it is, for what is logged of how it ends: here or across the link, it may end without being taken.
        askedOf.set(question, { ref, name, id: opId })
        // Made by what had already gone, it was never asked, and nothing is said of it.
        if (signal?.aborted) {
          left()
          return
        }
        signal?.addEventListener('abort', givenUp, { once: true })
        // In the same system the asker's own signal tells the answerer; across a link, the port does.
        if (!isAcross(to)) {
          enqueue(
            {
              kind: 'ask',
              ref,
              name,
              args,
              question,
              progress: progress ? (update) => progress(update) : undefined,
              gone: signal,
              chain,
            },
            since,
          )
          return
        }
        const peer = up
        if (!peer) {
          question.end(refusal('disconnected', `Not connected, so ${ref} cannot be asked`))
          return
        }
        // Only a state asks across a link, so it always has a signal.
        const abort = signal!
        out(
          () => {
            // Whoever asked may have left before the step committed: then the ask is never sent.
            if (abort.aborted) return
            // What lets the ask go is only wired once the port returns without already settling: if `peer.ask` throws, the
            // question still settles as `failed` instead of stranding `pending`, and the defect is logged by `safely`.
            let settled = false
            let leave: (how?: PortSending) => void
            const gone = (): void => {
              leaveIrrevocably(
                'leaving an ask',
                () => callWithHow(leave, wireHow(opId, ref)),
                () => leave(),
                undefined,
                ownerRef,
              )
            }
            try {
              leave = peer.ask(
                ref,
                name,
                args,
                (update, how) => progress?.(update, how?.origin),
                (outcome, how) => {
                  settled = true
                  abort.removeEventListener('abort', gone)
                  arrive({
                    kind: 'answer',
                    question,
                    outcome: outcome as AnyOutcome,
                    ...(how?.origin ? { origin: how.origin } : {}),
                  })
                },
                wireHow(opId, ref),
              )
            } catch (error) {
              if (!settled) arrive({ kind: 'answer', question, outcome: refusal('failed', said(error)) })
              throw error
            }
            if (settled) return
            if (abort.aborted) {
              gone()
              return
            }
            abort.addEventListener('abort', gone, { once: true })
          },
          { kind: 'ask', to: ref, name, id: opId },
          () => abandon(question),
        )
      }),
    )

  const readNow = (): number => {
    if (!host.clock) throw new Error(`${called} was given no clock; pass clock to system()`)
    const raw = host.clock.now()
    if (!Number.isFinite(raw)) throw new RangeError(`${called}'s clock returned a non-finite time: ${String(raw)}`)
    lastNow = lastNow === undefined ? raw : Math.max(lastNow, raw)
    return lastNow
  }
  /**
   * Work of a state's own, done where an ask would be made, for `name` of `ref`. It starts as the step that asked for
   * it commits, as an ask leaves then, and not at all when that step is taken back. What it gives is an `ok` outcome,
   * and what it throws, or the promise it gives rejecting, a `failed` one with what it threw. Given up, it ends with
   * `Cancelled` as an ask does: the work is not stopped by that, which is what `signal` is handed to it for, and what it
   * ends with then is taken and goes nowhere.
   */
  const doing = (
    at: Active,
    work: OwnWork<unknown, unknown, unknown, Net>,
    args: unknown,
    signal: AbortSignal,
    name: string,
    opId: number,
    live: Live,
    onProgress?: (updates: unknown[]) => void,
  ): Promise<AnyOutcome> =>
    asked(
      new Promise<AnyOutcome>((resolve, reject) => {
        const ref = at.top.ref
        const began = activeStep
        let started = false
        let settled = false
        const workOwn = new AbortController()
        const askSignal = AbortSignal.any([signal, workOwn.signal])
        const push = onProgress && gather(onProgress, signal)
        const workAsk = makeWorkAsk(at, askSignal, undefined, began)
        const scope = (push
          ? {
              signal,
              ask: workAsk,
              progress: (update: unknown): void => {
                if (!settled && !signal.aborted) push(update)
              },
            }
          : { signal, ask: workAsk }) as unknown as WorkScope<unknown, Net>
        const aborted = (): void => {
          workOwn.abort()
          if (started) say({ kind: 'cancelled', to: ref, name, id: opId })
          reject(new Cancelled(name))
        }
        // The signal is this one's own, made as it was asked for, so it has not aborted yet. The listener stays attached
        // until `done` is handled, so cancelling between settlement and `done` still logs `cancelled` and clears the
        // inspector's in-flight entry.
        signal.addEventListener('abort', aborted)
        live.done = () => {
          signal.removeEventListener('abort', aborted)
        }
        const finish = (outcome: AnyOutcome): void => {
          settled = true
          workOwn.abort()
          if (signal.aborted) return
          handOver()
          resolve(outcome)
        }
        const failed = (error: unknown): void => {
          const failure = { kind: 'failed', message: said(error), error }
          finish({ ok: false, failure })
        }
        out(
          () => {
            // Given up before its step committed, as by a state left later in that step, it is not started at all.
            if (signal.aborted) return
            started = true
            try {
              Promise.resolve(work(args, scope)).then((value) => {
                finish({ ok: true, value })
              }, failed)
            } catch (error) {
              failed(error)
            }
          },
          () => (started ? { kind: 'work', to: ref, name, id: opId } : undefined),
        )
      }),
    )
  const sleep = (ms: number, signal: AbortSignal): Promise<void> => {
    const clock = host.clock
    if (!clock) return Promise.reject(new Error(`${called} was given no clock; pass clock to system()`))
    if (!Number.isFinite(ms))
      return Promise.reject(new RangeError(`${called}'s sleep delay must be finite: ${String(ms)}`))
    return asked(
      new Promise<void>((resolve, reject) => {
        if (signal.aborted) {
          reject(new Cancelled('sleep'))
          return
        }
        let fired = false
        let cancel!: () => void
        const aborted = (): void => {
          safely('cancelling a sleep', cancel)
          reject(new Cancelled('sleep'))
        }
        try {
          cancel = clock.after(ms, () => {
            fired = true
            signal.removeEventListener('abort', aborted)
            resolve()
          })
        } catch (error) {
          reject(error)
          return
        }
        if (!fired) {
          if (signal.aborted) aborted()
          else signal.addEventListener('abort', aborted)
        }
      }),
    )
  }

  const resolveFor = (top: Running, name: string): string | undefined => {
    const { resolve } = top
    if (!resolve) return name
    const cached = top.resolved.get(name)
    if (cached !== undefined) return cached
    let target: unknown
    try {
      target = resolve(name)
    } catch (error) {
      defect(`${top.ref} could not resolve ${name}: ${said(error)}`, top.ref, error)
      return undefined
    }
    if (typeof target !== 'string' || !target) {
      defect(`${top.ref} could not resolve ${name}: resolver must return a non-empty string`, top.ref)
      return undefined
    }
    top.resolved.set(name, target)
    return target
  }
  const makeWorkAsk =
    (mine: Active, workSignal: AbortSignal, chain?: readonly string[], began?: number) =>
    (to: string | { ref: string }, name: string, args: object, hears?: (updates: unknown[]) => void) => {
      const target = typeof to === 'string' && !workSignal.aborted ? resolveFor(mine.top, to) : to
      if (target === undefined) return Promise.resolve(refusal('failed', `Could not resolve ${to as string}`))
      if (!workSignal.aborted && chain && !isAcross(target) && chain.length >= MAX_ASK_DEPTH) {
        const edge = `${refOf(target)} ${name}`
        const repeat = chain.lastIndexOf(edge)
        const message =
          repeat !== -1
            ? `Ask cycle (depth ${MAX_ASK_DEPTH}): ${[...chain.slice(repeat), edge].join(' -> ')}`
            : `Ask depth exceeded (${MAX_ASK_DEPTH}): ${[...chain.slice(-4), edge].join(' -> ')}`
        defect(message, mine.top.ref)
        return Promise.resolve(refusal('failed', message))
      }
      const asked = ask(target, name, args, workSignal, hears, undefined, chain, began, mine.top.ref)
      // An ask that was started and never awaited ends with `Cancelled` like any other, and that is not a failure of the process.
      asked.catch(() => {})
      return asked
    }

  const eventScopeOf = (mine: Active, key?: string, own?: AbortSignal) => {
    const alive = (): boolean => !mine.controller.signal.aborted && !own?.aborted
    const ref = mine.top.ref
    // What this scope sends once its step is over was led to by that step.
    const began = activeStep
    const scope = {
      get data() {
        return mine.top.data
      },
      get snapshot() {
        return valueOf(mine.top)
      },
      get now() {
        return stepNow ?? readNow()
      },
      signal: mine.controller.signal,
      rootSignal: mine.top.root.controller.signal,
      raise: (event: AnyEvent) => {
        if (alive()) enqueue({ kind: 'event', ref, event, own: true }, began)
      },
      tell: (to: string | { ref: string } | { surface: string } | { peer: string }, event: AnyEvent) => {
        if (!alive()) return
        if (typeof to === 'string') {
          const target = resolveFor(mine.top, to)
          if (target !== undefined) tell(target, event, began)
          return
        }
        if (isSurface(to)) {
          const target = resolveFor(mine.top, to.surface)
          if (target !== undefined) tell({ surface: target }, event, began)
          return
        }
        tell(to, event, began)
      },
      broadcast: (to: string, event: AnyEvent) => {
        if (!alive()) return
        const target = resolveFor(mine.top, to)
        if (target === undefined) return
        out(
          () => {
            const how = wireHow(undefined, target)
            for (const window of [...down]) safely('what is sent to a window', () => window.tell(target, event, how))
          },
          { kind: 'broadcast', to: target, name: event.type },
        )
      },
      call: (name: string, ...rest: unknown[]) => {
        if (!alive()) return
        const kind = mine.top.calls.get(name)
        const key = kind === 'each' ? (rest[0] as string) : undefined
        const hasInput = kind === 'each' ? rest.length > 1 : rest.length > 0
        const input = hasInput ? freeze(kind === 'each' ? rest[1] : rest[0]) : undefined
        enqueue({ kind: 'call', of: mine, name, key, hasInput, input }, began)
      },
      cancel: (name: string, k?: string) => {
        if (alive()) enqueue({ kind: 'cancel', of: mine, name, key: k }, began)
      },
      arm: (name: string, ...rest: unknown[]) => {
        if (!alive()) return
        const each = mine.top.arms.get(name) === 'each'
        enqueue(
          {
            kind: 'arm',
            of: mine,
            name,
            key: each ? (rest[0] as string) : undefined,
            ms: (each ? rest[1] : rest[0]) as number | undefined,
          },
          began,
        )
      },
      disarm: (name: string, k?: string) => {
        if (alive()) enqueue({ kind: 'disarm', of: mine, name, key: k }, began)
      },
      reload: (name: string, k?: string) => {
        if (alive()) enqueue({ kind: 'reload', of: mine, name, key: k }, began)
      },
      report: (event: AnyEvent) => {
        if (!alive()) return
        const starter = mine.top.starter
        if (!starter) {
          trace(`${ref} was started by nothing, so it has nobody to report ${event.type} to`)
          return
        }
        enqueue({ kind: 'event', ref: starter.ref, event: { ...event, from: starter.from } as AnyEvent }, began)
      },
      read: (target: { ref: string }) => {
        const found = running.get(target.ref)
        return found ? valueOf(found) : undefined
      },
      child: (name: string, k?: string) => ({ ref: k === undefined ? `${ref}/${name}` : `${ref}/${name}/${k}` }),
      onExit: (release: () => void | PromiseLike<void>) => {
        if (alive()) mine.releases.add(() => release())
        else if (mine.controller.signal.aborted && !own?.aborted) safely(`a release of ${ref}`, release, ref)
      },
    }
    return key === undefined ? scope : Object.assign(scope, { key })
  }
  const workScopeOf = (
    mine: Active,
    signal: AbortSignal,
    own: AbortSignal,
    workSignal: AbortSignal,
    chain?: readonly string[],
  ) => {
    const began = activeStep
    const base = eventScopeOf(mine, undefined, own)
    const deferred = new Set<() => unknown>()
    const runRelease = (fn: () => unknown): void => {
      safely(`a release of ${mine.top.ref}`, fn, mine.top.ref)
    }
    // On state exit, `exit()` drains `mine.releases` (both `onExit` and `defer`) in reverse registration order after
    // aborting `active.controller`. When work ends or an asker leaves while the state stays, drain only its `defer`s.
    workSignal.addEventListener('abort', () => {
      if (mine.controller.signal.aborted) return
      for (const entry of [...deferred].reverse()) {
        if (!deferred.delete(entry)) continue
        mine.releases.delete(entry)
        runRelease(entry)
      }
    })
    const defer = (release: () => void | PromiseLike<void>): (() => void) => {
      if (workSignal.aborted) {
        runRelease(release)
        return () => {}
      }
      const entry = (): unknown => release()
      deferred.add(entry)
      mine.releases.add(entry)
      return () => {
        deferred.delete(entry)
        mine.releases.delete(entry)
      }
    }
    return Object.assign(base, {
      signal,
      defer,
      ask: makeWorkAsk(mine, workSignal, chain, began),
      sleep: (ms: number) => {
        const waiting = sleep(ms, workSignal)
        // A sleep that was started and never awaited ends with `Cancelled` like any other, and that is not a failure of the process.
        waiting.catch(() => {})
        return waiting
      },
      outside: <T>(
        work: (signal: AbortSignal) => PromiseLike<T> | T,
        options?: {
          readonly defer?: (value: Awaited<T>) => void | PromiseLike<void>
          readonly onExit?: (value: Awaited<T>) => void | PromiseLike<void>
          readonly onCancel?: (value: Awaited<T>) => void | PromiseLike<void>
        },
      ): Promise<Awaited<T>> => {
        const where = `${mine.top.ref}${mine.path ? ` in ${mine.path}` : ''}`
        const onDefer = options?.defer
        const onLeave = options?.onExit
        const cleanup = onDefer ?? onLeave ?? options?.onCancel
        const waiting = new Waited<Awaited<T>>((resolve, reject) => {
          const left = [
            'abort',
            (): void => {
              reject(new Cancelled('waiting for outside work'))
            },
          ] as const
          const release =
            cleanup &&
            ((with_: unknown): void => {
              safely(`releasing outside work of ${where}`, () => cleanup(with_ as Awaited<T>), mine.top.ref)
            })
          // It is always taken, so that work failing after its owner has gone is not a failure of the process.
          const onLate = (failed: boolean, with_: unknown): void => {
            if (failed) trace(`${where} was no longer waiting for outside work when it failed: ${said(with_)}`)
            else release?.(with_)
          }
          // What the work ends with is given on a later turn and not as it ends. Nothing is then queued between the wait
          // ending and its work going on, so an owner that goes first, by anything queued behind the work's ending, is
          // `Cancelled` here and its work does not go on.
          const ended =
            <V>(settle: (with_: V) => void, failed: boolean) =>
            (with_: V): void => {
              if (workSignal.aborted) {
                onLate(failed, with_)
                return
              }
              later(waits, () => {
                if (workSignal.aborted) {
                  onLate(failed, with_)
                  return
                }
                workSignal.removeEventListener(...left)
                if (!failed && release) {
                  if (onDefer) defer(() => release(with_))
                  else if (onLeave) base.onExit(() => release(with_))
                  else if (!waiting.heard)
                    workSignal.addEventListener('abort', () => {
                      if (!waiting.heard) release(with_)
                    })
                }
                settle(with_)
                // A failure nothing has waited for yet may still be: it is said when its work ends with nothing having.
                if (failed && !waiting.heard)
                  workSignal.addEventListener('abort', () => {
                    if (!waiting.heard)
                      trace(`${where} did not wait for outside work it started, which failed: ${said(with_)}`)
                  })
              })
            }
          if (workSignal.aborted) {
            left[1]()
            return
          }
          workSignal.addEventListener(...left)
          let started: Promise<Awaited<T>>
          try {
            started = Promise.resolve(work(workSignal))
          } catch (error) {
            started = Promise.reject(error)
          }
          started.then(ended(resolve, false), ended(reject, true))
        })
        // One that was started and never awaited ends with `Cancelled` like any other, and that is not a failure of the
        // process. It is taken by a promise's own `then`, which does not count as having waited for it.
        Promise.prototype.then.call(waiting, undefined, () => {})
        return waiting
      },
    })
  }
  /** Aborts a handler's own signal after `unsay` has ended any taken-back asks, so taken-back asks resolve before aborting. */
  const abortAfterUnsay = (own: AbortController): void => {
    const stop = (): void => {
      own.abort()
    }
    leaving.push(Object.assign(stop, { anyway: true as const, lost: stop }))
  }

  const isPlainObject = (value: unknown): value is Plain =>
    typeof value === 'object' && value !== null && !Array.isArray(value)

  const enter = (top: Running, def: LooseDef, name: string, around: Active | undefined, entering: Plain): Active => {
    const path = around?.path ? `${around.path}.${name}` : name
    const active: Active = {
      top,
      def,
      name,
      path,
      around,
      inside: undefined,
      controller: new AbortController(),
      releases: new Set(),
      questions: new Set(),
      owedWrites: new Map(),
      started: new Set(),
      following: new Map(),
      awaiting: new Map(),
      pending: new Map(),
      armed: new Map(),
      slots: new Map(),
    }
    if (around) around.inside = active
    else top.root = active
    const entries = Object.entries(part(def, 'data') ?? {})
    if (entries.length) {
      const nextData: Plain = { ...top.data }
      for (const [field, initial] of entries)
        put(nextData, field, Object.hasOwn(entering, field) ? entering[field] : initial)
      top.data = freeze(nextData)
    }
    if (path) trace(`${top.ref} entered ${path}`)
    const setup = part(def, 'setup')
    if (setup) {
      let release: unknown
      const setupNow = (): unknown => setup(eventScopeOf(active))
      const before = sayings()
      try {
        release = runInUnit ? runInUnit(setupNow) : setupNow()
      } catch (error) {
        unsay(before)
        const list = [...active.releases].reverse()
        active.releases.clear()
        for (const cleanup of list) safely(`a release of ${top.ref}`, cleanup, top.ref)
        inside.push({ kind: 'failure', of: active, error })
        return active
      }
      if (typeof release === 'function') {
        const cleanup = release as () => void
        if (active.controller.signal.aborted) safely(`a release of ${top.ref}`, cleanup, top.ref)
        else active.releases.add(() => cleanup())
      } else if (release !== undefined) {
        defect(`${top.ref}${path ? ` in ${path}` : ''}'s setup returned a non-function value`, top.ref)
      }
    }
    const work = part(def, 'run')
    if (work && !active.controller.signal.aborted) {
      const own = new AbortController()
      const began = activeStep
      const workSignal = AbortSignal.any([active.controller.signal, own.signal])
      let made: unknown
      // What `run` throws synchronously rolls back its writes and everything it said, and queues a failure taken up
      // when the entering it is part of is done. Whatever it returns — sync or async — is applied at its turn.
      const runNow = (): void => {
        made = work(workScopeOf(active, active.controller.signal, own.signal, workSignal))
      }
      const before = sayings()
      try {
        if (runInUnit) runInUnit(runNow)
        else runNow()
      } catch (error) {
        unsay(before)
        abortAfterUnsay(own)
        if (!(error instanceof Cancelled)) inside.push({ kind: 'failure', of: active, error })
        return active
      }
      if (made instanceof Promise) {
        under(
          made,
          (value) => {
            own.abort()
            if (!active.controller.signal.aborted) arrive({ kind: 'result', of: active, value, since: began })
          },
          (error) => {
            own.abort()
            if (error instanceof Cancelled) return
            if (active.controller.signal.aborted) {
              leftFailed(active, error)
              return
            }
            arrive({ kind: 'failure', of: active, error, since: began })
          },
        )
      } else {
        own.abort()
        if (!active.controller.signal.aborted && made !== undefined && made !== null) {
          if ((made as { at?: string }).at === undefined) apply(active, made)
          else inside.push({ kind: 'result', of: active, value: made })
        }
      }
    }
    return active
  }

  const exit = (active: Active): void => {
    if (active.inside) exit(active.inside)
    if (active.path) trace(`${active.top.ref} left ${active.path}`)
    active.controller.abort()
    for (const live of [...active.following.values(), ...active.awaiting.values()]) live.stop()
    active.following.clear()
    active.awaiting.clear()
    if (active.pending.size) {
      for (const live of active.pending.values()) live.stop()
      active.pending.clear()
      pendingChanged(active.top)
    }
    if (active.armed.size) {
      const armed = [...active.armed.values()]
      active.armed.clear()
      for (const live of armed) live.stop!()
      armedChanged(active.top)
    }
    for (const ref of [...active.started].reverse()) end(ref)
    active.started.clear()
    for (const [question, askName] of active.owedWrites) {
      active.owedWrites.delete(question)
      defect(`${active.top.ref} left while ${askName} write was unsettled`, active.top.ref)
    }
    for (const question of active.questions) {
      // Ended as abandoned: an answer its handler gives later has nobody to go to, and is not one.
      abandoned.add(question)
      abandonedAt.set(question, steps)
      const asked = askedOf.get(question)!
      let settledHere = false
      const endAbandoned = (): void => {
        if (question.settled) return
        settledHere = true
        question.end(refusal('abandoned', 'It stopped before answering'), wireHow(asked.id, asked.ref))
      }
      leaving.push(
        Object.assign(endAbandoned, {
          lost: endAbandoned,
          anyway: true as const,
          said: () =>
            settledHere
              ? ({
                  kind: 'abandoned',
                  to: asked.ref,
                  name: asked.name,
                  id: asked.id,
                } satisfies Sent)
              : undefined,
        }),
      )
    }
    for (const release of [...active.releases].reverse()) {
      if (active.releases.delete(release)) safely(`a release of ${active.top.ref}`, release, active.top.ref)
    }
    const { ...rest } = active.top.data
    for (const field of Object.keys(part(active.def, 'data') ?? {})) delete rest[field]
    active.top.data = Object.freeze(rest)
    if (active.around) active.around.inside = undefined
  }

  const descend = (under: Active, names: readonly string[], entering: Plain): void => {
    let active = under
    for (const name of names) {
      if (active.controller.signal.aborted) return
      const def = own(part(active.def, 'states'), name) ?? {}
      active = enter(active.top, def, name, active, entering)
    }
  }

  /**
   * Goes to a path. The states on the way that are already the case are kept; everything else that was the case
   * ends, innermost first; the rest of the path is entered, outermost first. The target itself is entered afresh.
   */
  const go = (top: Running, at: string, entering: Plain, initials: readonly string[]): void => {
    const names = at.split('.')
    let kept = top.root
    let shared = 0
    while (shared < names.length - 1 && kept.inside?.name === names[shared]) {
      kept = kept.inside!
      shared++
    }
    if (kept.inside) exit(kept.inside)
    descend(kept, [...names.slice(shared), ...initials], entering)
  }
  const move = (top: Running, at: string, entering: Plain, initials: readonly string[]): void => {
    const from = innermost(top).path
    const was = top.data
    go(top, at, entering, initials)
    moved(top, was, from)
  }

  /** The tables a definition declares, as its builder made them and froze them: never its builders, called here. */
  const declaredBy = (def: LooseDef): Declared => tablesOf(def) as unknown as Declared
  const keysOf = (held: unknown): string[] => [
    ...new Set(Array.isArray(held) ? (held as string[]) : Object.keys((held ?? {}) as object)),
  ]
  /** Where an error was thrown, outside the kernel and the draft: the line of the handler that did it. */
  const whereOf = (error: unknown): string => {
    const frames = error instanceof Error && error.stack ? error.stack.split('\n').slice(1) : []
    // The first frame not in this package's own files, as source or as built.
    const frame = frames.find((line) => !isOwnFrame(line) && /\.[cm]?[jt]s/.test(line))
    // A window's frames name a file as it was served, with a query after it: `kernel-check.mts?import&t=1:139:37`.
    const found = frame?.match(/([^/\\(\s?]+\.[cm]?[jt]s)(?:\?[^:\s)]*)?:(\d+)/)
    return found ? ` (${found[1]}:${found[2]})` : ''
  }

  /**
   * A load's `every`, read once: how often it polls and whether it waits out the first, or why it cannot. Its `ms` and
   * `first` are each read here and nowhere else, so what the state polls on is what they were as it started.
   */
  const pollOf = (every: unknown): Poll | string | undefined => {
    if (every === undefined) return undefined
    if (isPlainObject(every)) {
      const { ms, first } = every
      if (!Number.isFinite(ms) || (ms as number) < 1) return `invalid every ${String(ms)}: must be a finite number >= 1`
      if (first !== undefined && first !== 'immediately' && first !== 'after')
        return `invalid every first ${String(first)}: must be 'immediately' or 'after'`
      return { ms: ms as number, after: first === 'after' }
    }
    if (!Number.isFinite(every) || (every as number) < 1)
      return `invalid every ${String(every)}: must be a finite number >= 1`
    return { ms: every as number, after: false }
  }
  const schedulePoll = (
    at: Active,
    name: string,
    id: string,
    key: string | undefined,
    live: Live,
    ms: number,
    since: number | undefined,
  ): void => {
    const top = at.top
    live.again = () => schedulePoll(at, name, id, key, live, ms, activeStep)
    const arm = (): void => {
      if (at.awaiting.get(id) !== live) return
      // What `args` threw for is not polled for: this is where its polling stops.
      if (live.threw) {
        live.threw = 'stopped'
        return
      }
      if (!host.clock) {
        defect(`${top.ref} cannot poll ${id}: ${called} was given no clock; pass clock to system()`, top.ref)
        return
      }
      let fired = false
      let cancel: () => void
      try {
        cancel = host.clock.after(ms, () => {
          fired = true
          live.cancelPoll = undefined
          if (at.awaiting.get(id) !== live || live.threw) return
          live.stop = () => {}
          arrive({ kind: 'poll', of: at, name, id, key, live, since })
        })
      } catch (error) {
        defect(`${top.ref} could not poll ${id}: ${said(error)}`, top.ref, error)
        return
      }
      if (!fired) {
        const stopPoll = (): void => {
          live.cancelPoll = undefined
          live.stop = () => {}
          safely(`cancelling ${top.ref}'s poll ${id}`, cancel, top.ref)
        }
        live.stop = stopPoll
        live.cancelPoll = stopPoll
      }
    }
    leaving.push(Object.assign(arm, { anyway: true as const }))
  }
  /**
   * One of what a state follows or loads, as it should be now. `seen` is the values of the fields it named,
   * after its key where it is one of many: the data is never changed in place, so a field that changed is a
   * different value, and comparing the two says whether to ask again without working anything out.
   */
  const settle = (
    top: Running,
    live: Map<string, Live>,
    id: string,
    seen: readonly unknown[],
    args: () => unknown,
    begin: (what: unknown, entry: Live) => (() => void) | undefined,
    force?: boolean,
    poll?: boolean,
  ): void => {
    const now = live.get(id)
    if (!force) {
      if (now && now.seen.length === seen.length && now.seen.every((value, index) => Object.is(value, seen[index])))
        return
    }
    let what: unknown
    try {
      what = args()
    } catch (error) {
      defect(`${top.ref} could not say what to ask ${id} for: ${said(error)}`, top.ref, error)
      // What it could not say for is what it has now seen: it is not asked to say again until one of those values
      // changes. What was asked before goes on as it was, and where nothing was, nothing is.
      if (now) {
        now.seen = seen
        // Its polling stops here if a poll is waiting, which is cancelled, or is being taken, which asks nothing. A
        // read under way goes on, and its polling stops as it ends.
        now.threw = now.threw === 'stopped' || now.cancelPoll || poll ? 'stopped' : true
        now.cancelPoll?.()
      } else live.set(id, { seen, because: new Set(), stop: () => {} })
      return
    }
    // There is nothing to ask for now: what was asked is given up, and nothing can come round.
    if (what === null || what === undefined || what === false) {
      live.set(id, { seen, because: new Set(), stop: () => {} })
      now?.stop()
      return
    }
    const here = `${top.ref}#${id}`
    // A circle would be asked again, deliver again, and never come to rest, each round a read. It is refused
    // where it closes: this one goes on as it was.
    if (!force && now && hearing && (hearing.id === here || hearing.because.has(here))) {
      defect(
        hearing.id === here
          ? `what ${here} delivered changed a field it is itself asked from. It goes on as it was`
          : `what ${hearing.id} delivered changed a field ${here} is asked from, and ${here} is what led to ${hearing.id} being asked. ${here} goes on as it was`,
        top.ref,
      )
      // What it was refused for is what it has now seen: it is not asked again for these values at some later look.
      // What `args` threw for is let go, and one whose polling stopped for it polls again.
      now.seen = seen
      const stopped = now.threw === 'stopped'
      delete now.threw
      if (stopped) now.again!()
      return
    }
    live.delete(id)
    now?.stop()
    const because: ReadonlySet<string> = hearing ? new Set([...hearing.because, hearing.id]) : new Set()
    // In place before it begins, so that whatever it delivers can be told from what an earlier one did.
    const entry: Live = { seen, because, stop: () => {} }
    live.set(id, entry)
    const stop = begin(what, entry)
    if (stop) entry.stop = stop
    else live.delete(id)
  }
  const picked = (top: Running, from: readonly string[]): Plain =>
    Object.fromEntries(from.map((field) => [field, top.data[field]]))
  const loadArgs = (top: Running, declared: LooseLoad, key: string | undefined, from: readonly string[]): unknown => {
    if (!declared.args) return {}
    if (declared.each !== undefined) {
      if (declared.from) {
        const { args } = declared
        return args(key!, picked(top, from))
      }
      const { args } = declared
      return args(key!)
    }
    const { args } = declared
    return args(picked(top, from))
  }
  /** Drains queued concurrency-capped tasks up to the pool's limit after same-step cancels, moves, and `matchStale`. */
  const drainSlots = (pool: SlotPool): void => {
    while (pool.active < pool.limit && pool.queue.size) {
      const next = pool.queue.values().next().value!
      pool.queue.delete(next)
      pool.active++
      next.stopInner = next.start()
    }
  }
  const drainDirtyPools = (): void => {
    while (dirtyPools.size) {
      const pool = dirtyPools.values().next().value!
      dirtyPools.delete(pool)
      drainSlots(pool)
    }
  }
  const runCapped = (at: Active, poolKey: string, limit: number, live: Live, start: () => () => void): (() => void) => {
    let pool = at.slots.get(poolKey)
    if (!pool) {
      pool = { limit, active: 0, queue: new Set() }
      at.slots.set(poolKey, pool)
    }
    const task: SlotTask = { start }
    live.release = () => {
      pool.active--
      dirtyPools.add(pool)
    }
    pool.queue.add(task)
    dirtyPools.add(pool)
    return () => {
      if (pool.queue.delete(task)) return
      pool.active--
      dirtyPools.add(pool)
      task.stopInner!()
    }
  }
  const beginLoad = (
    at: Active,
    name: string,
    declared: LooseLoad,
    of: string | undefined,
    id: string,
    key: string | undefined,
    what: unknown,
    live: Live,
  ): (() => void) => {
    const start = (): (() => void) => {
      const opId = ++causalSeq
      const given = new AbortController()
      const signal = AbortSignal.any([at.controller.signal, given.signal])
      const mine = (): boolean => at.awaiting.get(id) === live && !signal.aborted
      const hears =
        declared.progress &&
        ((updates: unknown[], origins?: readonly WireOrigin[]): void => {
          if (mine())
            arrive({
              kind: 'progress',
              made: false,
              of: at,
              name,
              id,
              key,
              live,
              updates,
              opId,
              ...(origins?.length ? { origins } : {}),
            })
        })
      const made = declared.work
        ? doing(at, declared.work, what, signal, name, opId, live, hears)
        : (ask(
            of!,
            declared.ask!,
            what as object,
            signal,
            hears,
            opId,
            undefined,
            undefined,
            at.top.ref,
          ) as unknown as Promise<AnyOutcome>)
      // Given up, it ends with `Cancelled`, which is that and nothing to hear of.
      made.then(
        (outcome) => {
          if (mine()) arrive({ kind: 'done', made: false, of: at, name, id, key, live, outcome, opId })
        },
        () => {},
      )
      return () => given.abort()
    }
    if (declared.concurrency !== undefined) {
      return runCapped(at, `load/${name}`, declared.concurrency, live, start)
    }
    return start()
  }
  const launchLoad = (
    at: Active,
    name: string,
    declared: LooseLoad,
    of: string | undefined,
    id: string,
    key: string | undefined,
    from: readonly string[],
    seen: readonly unknown[],
    force: boolean,
    poll = false,
  ): void => {
    settle(
      at.top,
      at.awaiting,
      id,
      seen,
      () => loadArgs(at.top, declared, key, from),
      (what, entry) => beginLoad(at, name, declared, of, id, key, what, entry),
      force,
      poll,
    )
  }

  /**
   * Makes what a running state has started, and the views it follows, match what it declares and the data it holds
   * now. This is all that ever starts or stops either. `touched` is which of its fields changed since last time:
   * what there is one of for each key of a field is looked at again only if that field did.
   */
  const match = (top: Running, touched: Set<string> | 'all'): void => {
    const looks = (field: string): boolean => touched === 'all' || touched.has(field)
    for (let active: Active | undefined = top.root; active; active = active.inside) {
      const at = active
      for (const [name, declared] of Object.entries(startsOf(at.def) as Readonly<Record<string, LooseStart>>)) {
        const under = `${top.ref}/${name}`
        const start = (
          ref: string,
          def: unknown,
          from: string,
          given: () => Plain,
          resolve?: (name: string) => string,
        ): void => {
          let entering: Plain
          try {
            entering = given()
          } catch (error) {
            defect(`${top.ref} could not say what to give ${ref}: ${said(error)}`, top.ref, error)
            return
          }
          const check = cannotBegin(def as LooseDef, entering)
          if (check.problem !== undefined) {
            defect(`${ref} ${check.problem}`, ref, check.error)
            return
          }
          at.started.add(ref)
          begin(ref, def as LooseDef, check.initials, check.polls, entering, { ref: top.ref, from }, resolve)
        }
        // A state is `{ def }`, with its resolver where it has one, and what `start` makes always holds `state`.
        if (!('state' in declared)) {
          if (!at.started.has(under)) start(under, declared.def, name, () => ({}), declared.resolve)
          continue
        }
        if (declared.each === undefined) {
          const { given } = declared
          if (!at.started.has(under))
            start(under, declared.state.def, name, () => given(top.data), declared.state.resolve)
          continue
        }
        if (!looks(declared.each)) continue
        trace(`${top.ref} looked at ${declared.each} for which ${name} to run`)
        const wanted = new Map<string, string>()
        for (const key of keysOf(top.data[declared.each])) {
          if (key.includes('/'))
            defect(`${top.ref} has a ${name} under ${JSON.stringify(key)}, and a key cannot hold a slash`, top.ref)
          else wanted.set(`${under}/${key}`, key)
        }
        for (const ref of [...at.started]) {
          if (ref.startsWith(`${under}/`) && !wanted.has(ref)) {
            at.started.delete(ref)
            end(ref)
          }
        }
        const { given } = declared
        for (const [ref, key] of wanted)
          if (!at.started.has(ref))
            start(ref, declared.state.def, key, () => given(key, top.data), declared.state.resolve)
      }

      /**
       * For one declared with `each`: the keys to look at now. Where the field changed, those are its keys, with what
       * went stopped. Where only a field named in `from` did, they are the keys there already were, each to be asked
       * again. Where neither did, none.
       */
      const keysNow = (
        live: Map<string, Live>,
        name: string,
        field: string,
        from: readonly string[],
        what: string,
      ): string[] => {
        if (!looks(field)) return from.some(looks) ? keysOf(top.data[field]) : []
        trace(`${top.ref} looked at ${field} for which ${name} to ${what}`)
        const keys = keysOf(top.data[field])
        const wanted = new Set(keys.map((key) => `${name}/${key}`))
        const removed: Live[] = []
        for (const [id, entry] of [...live]) {
          if (id.startsWith(`${name}/`) && !wanted.has(id)) {
            live.delete(id)
            removed.push(entry)
          }
        }
        for (const entry of removed) entry.stop()
        return keys
      }

      // A window with no views of its own follows its backend's, over the attached port: what a view delivers comes
      // back in order with everything else the backend sends, held by the link.
      const peer = up
      // A view is followed and unfollowed in the log wherever it is served: by this system's own views, at once, or
      // by its backend's, as the step commits.
      const serves = host.views
      const followVia = serves
        ? (
            feature: string,
            view: string,
            args: object,
            updated: (update: ViewUpdate<unknown>, origin?: WireOrigin) => void,
            opId: number,
          ) => {
            const running = serves(feature, view, args, (update) => updated(update))
            say({ kind: 'follow', to: feature, name: view, id: opId })
            return () => {
              say({ kind: 'unfollow', to: feature, name: view, id: opId })
              if (typeof running === 'function') running()
              else running.stop()
            }
          }
        : peer &&
          ((
            feature: string,
            view: string,
            args: object,
            updated: (update: ViewUpdate<unknown>, origin?: WireOrigin) => void,
            opId: number,
          ) => {
            let following: Following | undefined
            let stopped = false
            out(
              () => {
                if (stopped) return
                following = peer.follow(
                  feature,
                  view,
                  args,
                  (update, how) => updated(update as ViewUpdate<unknown>, how?.origin),
                  (failure, how) => {
                    following = undefined
                    updated({ ok: false, failure }, how?.origin)
                  },
                  wireHow(opId, feature),
                )
              },
              { kind: 'follow', to: feature, name: view, id: opId },
            )
            // It is unfollowed in the log whether or not the port still holds it: a follow the link ended, or one
            // stopped before it left, was still said to be followed.
            return () => {
              stopped = true
              const live = following
              following = undefined
              const unfollowed: Sent = { kind: 'unfollow', to: feature, name: view, id: opId }
              // In a step, the port is told as the step commits (and still runs across `unsay` / `lost`). Leaving its
              // backend takes no step: the unfollow is logged before stopping the port so a throwing `stop` cannot leak it.
              leaveIrrevocably(
                'stopping a view',
                () => {
                  if (!live) return
                  callWithHow(live.stop.bind(live), wireHow(opId, feature))
                },
                () => {
                  say(unfollowed)
                  live?.stop()
                },
                unfollowed,
                top.ref,
              )
            }
          })
      const matchFollows = (): void => {
        if (!followVia) return
        for (const [name, declared] of Object.entries(declaredBy(at.def).follows)) {
          const feature = resolveFor(top, declared.feature)
          if (feature === undefined) continue
          const followed = (
            id: string,
            key: string | undefined,
            seen: readonly unknown[],
            args: () => unknown,
          ): void => {
            settle(top, at.following, id, seen, args, (what, live) => {
              const opId = ++causalSeq
              let runningView: () => void
              try {
                runningView = followVia(
                  feature,
                  declared.view,
                  what as object,
                  (update, origin) => {
                    if (!at.controller.signal.aborted && at.following.get(id) === live)
                      arrive({
                        kind: 'view',
                        of: at,
                        name,
                        id,
                        key,
                        live,
                        update,
                        opId,
                        ...(origin ? { origin } : {}),
                      })
                  },
                  opId,
                )
              } catch (error) {
                defect(`${top.ref} could not follow ${id}: ${said(error)}`, top.ref, error)
                return undefined
              }
              return () => safely(`stopping ${top.ref}'s view ${id}`, runningView, top.ref)
            })
          }
          const from = declared.from ?? []
          const read = from.map((field) => top.data[field])
          if (declared.each !== undefined) {
            for (const key of keysNow(at.following, name, declared.each, from, 'follow'))
              followed(`${name}/${key}`, key, [key, ...read], () => {
                if (!declared.args) return {}
                if (declared.from) {
                  const { args } = declared
                  return args(key, picked(top, from))
                }
                const { args } = declared
                return args(key)
              })
          } else {
            if (!from.some(looks) && at.following.has(name)) continue
            followed(name, undefined, read, () => {
              if (!declared.args) return {}
              const { args } = declared
              return args(picked(top, from))
            })
          }
        }
      }
      matchFollows()

      const matchLoads = (): void => {
        const reloaded = reloads.get(at)
        reloads.delete(at)
        for (const [name, declared] of Object.entries(declaredBy(at.def).loads)) {
          const of = declared.work ? undefined : resolveFor(top, declared.of!)
          if (!declared.work && of === undefined) continue
          const from = declared.from ?? []
          const poll = top.polls.get(declared)
          const reloadFor = reloaded?.get(name)
          let ran = false
          const awaited = (id: string, key: string | undefined, seen: readonly unknown[], force = false): void => {
            ran = true
            if (!force && poll?.after && !at.awaiting.has(id)) {
              const entry: Live = { seen, because: new Set(), stop: () => {} }
              at.awaiting.set(id, entry)
              schedulePoll(at, name, id, key, entry, poll.ms, activeStep)
              return
            }
            // Nothing to ask for is nothing asked, and it is still looked at again when its fields change.
            launchLoad(at, name, declared, of, id, key, from, seen, force)
          }
          const read = from.map((field) => top.data[field])
          if (declared.each !== undefined) {
            for (const key of keysNow(at.awaiting, name, declared.each, from, 'await'))
              awaited(`${name}/${key}`, key, [key, ...read], reloadFor === 'all' || Boolean(reloadFor?.has(key)))
            if (!reloadFor || ran) continue
            for (const key of keysOf(top.data[declared.each]))
              if (reloadFor === 'all' || reloadFor.has(key)) awaited(`${name}/${key}`, key, [key, ...read], true)
            continue
          }
          if (reloadFor === 'all') {
            awaited(name, undefined, read, true)
            continue
          }
          if (!from.some(looks) && at.awaiting.has(name)) continue
          awaited(name, undefined, read)
        }
      }
      matchLoads()
    }
  }
  /** Matches every state that changed, and whatever that starts, until nothing is left to match. */
  const matchStale = (): void => {
    while (stale.size) {
      for (const [ref, touched] of [...stale]) {
        stale.delete(ref)
        const top = running.get(ref)
        if (top) match(top, touched)
      }
    }
    reloads.clear()
  }

  type EntryCheck =
    | { readonly initials: readonly string[]; readonly problem?: undefined; readonly error?: undefined }
    | { readonly problem: string; readonly error?: unknown; readonly initials?: undefined }
  /** A start's check, which also reads each polling load's `every`, once, for the state's life. */
  type BeginCheck =
    | {
        readonly initials: readonly string[]
        readonly polls: ReadonlyMap<LooseLoad, Poll>
        readonly problem?: undefined
        readonly error?: undefined
      }
    | Extract<EntryCheck, { readonly problem: string }>

  /**
   * The data an `initial` is given: the data as the state will hold it, copied so that a start or move it refuses leaves
   * what it was given unfrozen. What `freeze` freezes is copied and frozen here, its class and holes kept: a plain
   * object, an array, and what either holds where `freeze` looks, read as `freeze` reads it — an object's enumerable
   * keys and an array's items, through a getter as much as not, so that what a getter returns is copied and frozen
   * like any other value there and the copy holds it as a value. Everything else is the value itself, under the same
   * key, as `freeze` leaves it: an instance of a class, what is frozen already, and what is held under a symbol, a key
   * that is not enumerated, or a key of an array's that is not an item.
   */
  const frozenCopy = (value: unknown): unknown => {
    const seen = new WeakMap<object, object>()
    const copy = (current: unknown): unknown => {
      if (Object.isFrozen(current) || current === Object.prototype || current === Array.prototype) return current
      const array = Array.isArray(current)
      const proto = Object.getPrototypeOf(current) as object | null
      if (!array && proto !== Object.prototype && proto !== null) return current
      const hit = seen.get(current as object)
      if (hit) return hit
      const from = current as Plain & unknown[]
      const keys = Reflect.ownKeys(from)
      if (!array) {
        const out = Object.create(proto) as Plain
        seen.set(from, out)
        for (const key of keys) {
          if (typeof key === 'string' && Object.prototype.propertyIsEnumerable.call(from, key)) {
            put(out, key, copy(from[key]))
          } else {
            const desc = Reflect.getOwnPropertyDescriptor(from, key)
            if (desc) Object.defineProperty(out, key, desc)
          }
        }
        return Object.freeze(out)
      }
      const out = Object.setPrototypeOf([], proto) as unknown[]
      out.length = from.length
      seen.set(from, out)
      // An array's own keys are listed as its items in order, then `length`, which it is made with, then the rest. An
      // item is copied, so a hole is left a hole, and the rest are kept as they are.
      let at = 0
      for (; keys[at] !== 'length'; at++) {
        const key = keys[at]!
        const desc = Reflect.getOwnPropertyDescriptor(from, key)
        if (!desc) continue
        Object.defineProperty(out, key, {
          value: copy(from[key as never]),
          enumerable: desc.enumerable,
        })
      }
      for (const key of keys.slice(at + 1)) {
        const desc = Reflect.getOwnPropertyDescriptor(from, key)
        if (desc) Object.defineProperty(out, key, desc)
      }
      return Object.freeze(out)
    }
    return copy(value)
  }

  /** Resolves one compound state's `initial` (static name or pure function of the frozen level data). */
  const pickInitial = (
    initial: string | ((data: Plain) => string),
    path: string,
    simData: Plain,
  ): { readonly name: string } | { readonly problem: string; readonly error?: unknown } => {
    let chosen: unknown
    if (typeof initial === 'function') {
      try {
        chosen = initial(frozenCopy(simData) as Plain)
      } catch (error) {
        return { problem: `${path ? `${path}'s ` : ''}initial threw: ${said(error)}`, error }
      }
    } else {
      chosen = initial
    }
    if (typeof chosen !== 'string') return { problem: `${path ? `${path}'s ` : ''}initial returned a non-string value` }
    return { name: chosen }
  }

  /**
   * Why a move cannot be made, if it cannot: worked out from the definition before anything is left or entered, so
   * that a move that is refused has done nothing. It follows `go`: the states on the way that are the case are kept,
   * the rest of the path is entered, and then whatever each of those starts at.
   */
  const cannotGo = (top: Running, at: string, entering: Plain, baseData: Plain): EntryCheck => {
    const names = at.split('.')
    let def = top.root.def
    const active: string[] = []
    for (let node = top.root.inside; node; node = node.inside) active.push(node.name)
    let shared = 0
    while (shared < names.length - 1 && active[shared] === names[shared]) shared++
    const after = new Set<string>()
    const simData: Plain = {}
    const keepFields = (node: LooseDef): void => {
      for (const field of Object.keys(part(node, 'data') ?? {})) {
        after.add(field)
        put(simData, field, Object.hasOwn(entering, field) ? entering[field] : baseData[field])
      }
    }
    keepFields(def)
    const enters = (inner: LooseDef, path: string): string | undefined => {
      for (const [field, initial] of Object.entries(part(inner, 'data') ?? {})) {
        after.add(field)
        if (initial === given && !Object.hasOwn(entering, field)) return `cannot enter ${path} without ${field}`
        put(simData, field, Object.hasOwn(entering, field) ? entering[field] : initial)
      }
      return undefined
    }
    for (const [index, name] of names.entries()) {
      const inner = own(part(def, 'states'), name)
      const path = names.slice(0, index + 1).join('.')
      if (!inner) return { problem: `has no state ${path} to go to` }
      // A state on the way that is already the case is kept, with its data. The last is entered afresh.
      if (index < shared) keepFields(inner)
      else {
        const problem = enters(inner, path)
        if (problem) return { problem }
      }
      def = inner
    }
    const initials: string[] = []
    for (let path = at, initial = part(def, 'initial'); initial !== undefined; initial = part(def, 'initial')) {
      const picked = pickInitial(initial, path, simData)
      if ('problem' in picked) return picked
      path = `${path}.${picked.name}`
      const inner = own(part(def, 'states'), picked.name)
      if (!inner) return { problem: `has no state ${path} to go to` }
      const problem = enters(inner, path)
      if (problem) return { problem }
      initials.push(picked.name)
      def = inner
    }
    const stray = Object.keys(entering).find((field) => !after.has(field))
    if (stray !== undefined) return { problem: `will have no field ${stray} at ${at}` }
    return { initials }
  }

  /** Why a state cannot start with what it is given, checked before anything registers or runs. */
  const cannotBegin = (def: LooseDef, entering: unknown): BeginCheck => {
    if (entering !== undefined && !isPlainObject(entering))
      return { problem: 'cannot start with non-object given data' }
    const polls = new Map<LooseLoad, Poll>()
    const provided: Plain = entering ?? {}
    const simData: Plain = {}
    for (const [field, initial] of Object.entries(part(def, 'data') ?? {})) {
      if (initial === given && !Object.hasOwn(provided, field)) return { problem: `cannot start without ${field}` }
      put(simData, field, Object.hasOwn(provided, field) ? provided[field] : initial)
    }
    const shadowed = (
      node: LooseDef,
      aboveData: ReadonlySet<string>,
      aboveCalls: ReadonlySet<string>,
      aboveArms: ReadonlySet<string>,
      aboveLoads: ReadonlySet<string>,
      path: string,
    ): string | undefined => {
      const ownData = Object.keys(part(node, 'data') ?? {})
      for (const field of ownData)
        if (aboveData.has(field)) return `declares ${field} again at ${path}, shadowing an enclosing state`
      const ownCalls = Object.keys(declaredBy(node).calls)
      for (const name of ownCalls)
        if (aboveCalls.has(name)) return `declares call ${name} again at ${path}, shadowing an enclosing state`
      const ownArms = Object.keys(declaredBy(node).arms)
      for (const name of ownArms)
        if (aboveArms.has(name)) return `declares timer ${name} again at ${path}, shadowing an enclosing state`
      const ownLoads = Object.keys(declaredBy(node).loads)
      for (const name of ownLoads)
        if (aboveLoads.has(name)) return `declares load ${name} again at ${path}, shadowing an enclosing state`
      const states = part(node, 'states')
      if (!states) return undefined
      const nextData = new Set([...aboveData, ...ownData])
      const nextCalls = new Set([...aboveCalls, ...ownCalls])
      const nextArms = new Set([...aboveArms, ...ownArms])
      const nextLoads = new Set([...aboveLoads, ...ownLoads])
      for (const [name, inner] of Object.entries(states)) {
        const problem = shadowed(inner, nextData, nextCalls, nextArms, nextLoads, path ? `${path}.${name}` : name)
        if (problem) return problem
      }
      return undefined
    }
    const shadow = shadowed(def, new Set(), new Set(), new Set(), new Set(), '')
    if (shadow) return { problem: shadow }
    const seenCalls = new Map<string, 'single' | 'each' | 'many'>()
    const seenArms = new Map<string, 'single' | 'each'>()
    const concurrencyOf = (given: unknown): string | undefined => {
      if (!Number.isSafeInteger(given) || (given as number) < 1) {
        return `concurrency ${String(given)}: it must be a whole number of at least 1`
      }
      return undefined
    }
    const conflicts = (node: LooseDef): string | undefined => {
      for (const [name, entry] of Object.entries(declaredBy(node).calls)) {
        const whenPending = (entry as { readonly whenPending?: unknown }).whenPending
        if (whenPending !== undefined) {
          if (entry.kind === 'many')
            return `declares call ${name} with whenPending: only single and each calls take whenPending`
          if (whenPending !== 'ignore' && whenPending !== 'restart') {
            return `declares call ${name} with whenPending ${typeof whenPending === 'string' ? `'${whenPending}'` : String(whenPending)}: it is 'ignore' or 'restart'`
          }
        }
        const concurrency = (entry as { readonly concurrency?: unknown }).concurrency
        if (concurrency !== undefined) {
          if (entry.kind === 'single')
            return `declares call ${name} with concurrency: only each and many calls take concurrency`
          const bad = concurrencyOf(concurrency)
          if (bad) return `declares call ${name} with ${bad}`
        }
        const prev = seenCalls.get(name)
        if (prev && prev !== entry.kind)
          return `declares call ${name} with conflicting kinds (${prev} and ${entry.kind})`
        seenCalls.set(name, entry.kind)
      }
      for (const [name, entry] of Object.entries(declaredBy(node).arms)) {
        if (entry.not) return `declares timer ${name} with ${entry.not}`
        const prev = seenArms.get(name)
        if (prev && prev !== entry.kind)
          return `declares timer ${name} with conflicting kinds (${prev} and ${entry.kind})`
        seenArms.set(name, entry.kind)
      }
      for (const [name, fn] of Object.entries(part(node, 'invariants') ?? {})) {
        if (typeof fn !== 'function') return `declares invariant ${name} that is not a function`
      }
      for (const inner of Object.values(part(node, 'states') ?? {})) {
        const problem = conflicts(inner)
        if (problem) return problem
      }
      return undefined
    }
    // One for each key of a field is not also asked again from that field: each key there would give up and ask again
    // whenever another came or went.
    const twice = (node: LooseDef, path: string): string | undefined => {
      for (const [kind, table] of [
        ['follows', declaredBy(node).follows],
        ['loads', declaredBy(node).loads],
      ] as const) {
        for (const [name, entry] of Object.entries(table)) {
          if (entry.from?.includes(entry.each!))
            return `${kind} ${name}${path ? ` at ${path}` : ''} for each key of ${entry.each} and again from ${entry.each}: name it once`
        }
      }
      for (const [name, entry] of Object.entries(declaredBy(node).loads)) {
        const poll = pollOf(entry.every)
        if (typeof poll === 'string') return `loads ${name}${path ? ` at ${path}` : ''} with ${poll}`
        if (poll) polls.set(entry, poll)
        if (entry.concurrency !== undefined) {
          if (entry.each === undefined)
            return `loads ${name}${path ? ` at ${path}` : ''} with concurrency without each: only each loads take concurrency`
          const bad = concurrencyOf(entry.concurrency)
          if (bad) return `loads ${name}${path ? ` at ${path}` : ''} with ${bad}`
        }
      }
      for (const [name, inner] of Object.entries(part(node, 'states') ?? {})) {
        const problem = twice(inner, path ? `${path}.${name}` : name)
        if (problem) return problem
      }
      return undefined
    }
    // `starts` is built the first time a state declaring it is started, here: a builder that throws refuses the start
    // before anything of it registers or runs.
    const startsBroke = (node: LooseDef, path: string): BeginCheck | undefined => {
      try {
        startsOf(node)
      } catch (error) {
        return { problem: `could not build its starts${path ? ` at ${path}` : ''}: ${said(error)}`, error }
      }
      for (const [name, inner] of Object.entries(part(node, 'states') ?? {})) {
        const broke = startsBroke(inner, path ? `${path}.${name}` : name)
        if (broke) return broke
      }
      return undefined
    }
    const broke = startsBroke(def, '')
    if (broke) return broke
    const named = twice(def, '')
    if (named) return { problem: named }
    const conflict = conflicts(def)
    if (conflict) return { problem: conflict }
    const initials: string[] = []
    for (
      let cur = def, path = '', initial = part(cur, 'initial');
      initial !== undefined;
      initial = part(cur, 'initial')
    ) {
      const picked = pickInitial(initial, path, simData)
      if ('problem' in picked) return picked
      path = path ? `${path}.${picked.name}` : picked.name
      const inner = own(part(cur, 'states'), picked.name)
      if (!inner) return { problem: `has no state ${path} to start at` }
      for (const [field, initial] of Object.entries(part(inner, 'data') ?? {})) {
        if (initial === given) return { problem: `cannot start at ${path} without ${field}` }
        put(simData, field, initial)
      }
      initials.push(picked.name)
      cur = inner
    }
    return { initials, polls }
  }

  const begin = (
    ref: string,
    def: LooseDef,
    initials: readonly string[],
    polls: ReadonlyMap<LooseLoad, Poll>,
    entering: Plain = {},
    starter?: Running['starter'],
    resolve?: (name: string) => string,
  ): void => {
    const calls = new Map<string, 'single' | 'each' | 'many'>()
    const arms = new Map<string, 'single' | 'each'>()
    const survey = (of: LooseDef): void => {
      for (const [name, called] of Object.entries(declaredBy(of).calls)) calls.set(name, called.kind)
      for (const [name, armed] of Object.entries(declaredBy(of).arms)) arms.set(name, armed.kind)
      for (const inner of Object.values(part(of, 'states') ?? {})) survey(inner)
    }
    survey(def)
    restarted.add(ref)
    mark(ref)
    const top: Running = {
      ref,
      data: Object.freeze({}),
      root: undefined as unknown as Active,
      starter,
      calls,
      arms,
      polls,
      resolve,
      resolved: new Map(),
      reported: new Set(),
    }
    running.set(ref, top)
    descend(enter(top, def, '', undefined, entering), initials, {})
    const initAt = innermost(top).path
    if (initAt && logging) logging.handled.push({ kind: 'start', ref, at: initAt })
  }

  const end = (ref: string): void => {
    const top = running.get(ref)
    if (!top) return
    exit(top.root)
    running.delete(ref)
    changed.add(ref)
  }

  const large = (top: Running, field: string): void => {
    const held = top.data[field]
    if (!Array.isArray(held) || held.length <= LARGE || top.reported.has(field)) return
    top.reported.add(field)
    trace(`LARGE: ${top.ref} holds ${held.length} items in ${field}. A collection this size belongs in a view`)
  }

  /** Produces a draft edit without committing or freezing it yet. */
  const draftEdit = (top: Running, data: (draft: Plain) => void, mayRefuse?: boolean): Prepared | undefined => {
    const before = top.data
    // Which fields there are is the states' to say, so the edit may change them and neither add nor remove one.
    // The write that tries throws there and then, and an edit that throws has changed nothing.
    try {
      const { value, touched, seal } = produce(before, data, { fixed: true, topLevel: true, freeze: 'later' })
      return { value, touched, seal }
    } catch (error) {
      // A change that came with an answer may refuse, with one of the refusals its ask declares.
      if (mayRefuse && error instanceof Refusal) throw error
      defect(`${top.ref}: ${said(error)}${whereOf(error)}`, top.ref, error)
      return undefined
    }
  }

  /**
   * Works out a change against the data the state holds, touching nothing: what the data will be and where it moves.
   * One that cannot be made is reported and comes back undefined, and a move that cannot be made takes its edit with
   * it.
   */
  const workOut = (top: Running, next: unknown, mayRefuse: boolean): Prepared | undefined => {
    const { at, data = {} } = next as { at?: string; data?: Plain | ((draft: Plain) => void) }
    const before = top.data
    let edited: Prepared | undefined
    if (typeof data === 'function') {
      // Edits to a draft. A field can be edited, never added or removed: which fields exist is the states' to say.
      edited = draftEdit(top, data, mayRefuse)
      if (!edited) return undefined
    } else if (!isPlainObject(data)) {
      defect(`${top.ref} cannot change data with a non-object value`, top.ref)
      return undefined
    } else if (at === undefined) {
      // The same rule for fields as for an edit: every one of them has to be a field there will be, or none is taken.
      // Without a move those are the fields there are. With one, they are the fields of the states it leaves it in.
      const stray = Object.keys(data).find((field) => !Object.hasOwn(before, field))
      if (stray !== undefined) {
        defect(`${top.ref} has no field ${stray} to change`, top.ref)
        return undefined
      }
    }
    const entering = edited ? {} : (data as Plain)
    // An edit that touches nothing leaves `before` itself.
    const value = edited ? edited.value : before
    let move: Prepared['move']
    if (at !== undefined) {
      // Checked against the data the change leaves, before any of it is frozen.
      const check = cannotGo(top, at, entering, value)
      if (check.problem !== undefined) {
        defect(`${top.ref} ${check.problem}`, top.ref, check.error)
        return undefined
      }
      move = { at, entering, initials: check.initials }
    }
    if (edited) return { ...edited, move }
    let nextData: Plain | undefined
    const touched: string[][] = []
    for (const [field, to] of Object.entries(entering)) {
      if (!Object.hasOwn(before, field) || Object.is(before[field], to)) continue
      touched.push([field])
      put((nextData ??= { ...before }), field, to)
    }
    // Frozen as it is made, so that a change refused before then leaves what it was given as it was.
    const made = nextData ?? before
    return { value: made, touched, move, seal: () => void freeze(made) }
  }

  /** Makes a change against the data the state holds now, leaving what it holds frozen all the way down. */
  const apply = (active: Active, next: unknown, mayRefuse = false): boolean => {
    if (next === undefined || next === null || active.controller.signal.aborted) return MADE
    const top = active.top
    const change = workOut(top, next, mayRefuse)
    if (!change) return NOT_MADE
    // Data first, then the move: the work of a state that is entered reads the data as the handler left it.
    for (const path of change.touched) touch(top.ref, path[0]!)
    change.seal()
    top.data = change.value
    for (const field of fields.get(top.ref) ?? []) large(top, field)
    if (change.move) move(top, change.move.at, change.move.entering, change.move.initials)
    return MADE
  }

  const leftFailed = (active: Active, error: unknown): void => {
    trace(`${active.top.ref}${active.path ? ` in ${active.path}` : ''} failed after it was left: ${said(error)}`)
  }
  /**
   * A state's work failed. If the state is still the case it goes where its `failed` says, with the error. If it was
   * left first (for example, an enclosing state's failure moved away in the same step), there is nowhere to go and the
   * failure is only reported.
   */
  const fail = (active: Active, error: unknown): boolean => {
    if (active.controller.signal.aborted) {
      leftFailed(active, error)
      return MADE
    }
    const where = `${active.top.ref}${active.path ? ` in ${active.path}` : ''}`
    trace(`${where} failed: ${said(error)}`)
    const failed = part(active.def, 'failed')
    if (!failed) {
      defect(`${where} says nowhere to go when its work fails, and stays as it is`, active.top.ref, error)
      return MADE
    }
    try {
      return apply(active, failed(error, eventScopeOf(active)))
    } catch (thrown) {
      defect(`${where}'s failed threw: ${said(thrown)}`, active.top.ref, thrown)
      return NOT_MADE
    }
  }

  /**
   * Makes the change an answer came with. The change is where to check what has to hold when it is made, since it is
   * made against the data as it is then: an edit that throws one of the ask's refusals answers with that refusal, and
   * nothing is changed. An answer whose change could not be made at all is not given either: the ask failed.
   */
  const withChange = (
    of: Active,
    next: unknown,
    outcome: AnyOutcome,
  ): { readonly outcome: AnyOutcome; readonly kept: boolean } => {
    let made: boolean
    try {
      made = apply(of, next, true)
    } catch (error) {
      if (error instanceof Refusal) return { outcome: refusal(error.kind, error.message, error.data), kept: false }
      throw error
    }
    return made
      ? { outcome, kept: true }
      : {
          outcome: refusal('failed', 'The change that came with the answer was refused, so nothing was changed'),
          kept: false,
        }
  }
  const resolveAnswer = (of: Active, made: unknown): { readonly outcome: AnyOutcome; readonly kept: boolean } => {
    if (made instanceof Refusal) return { outcome: refusal(made.kind, made.message, made.data), kept: false }
    if (isAnswered(made)) {
      const base: AnyOutcome =
        made.answer instanceof Refusal
          ? refusal(made.answer.kind, made.answer.message, made.answer.data)
          : { ok: true, value: made.answer }
      return withChange(of, made.next, base)
    }
    return { outcome: { ok: true, value: made }, kept: true }
  }
  const isAnswered = (made: unknown): made is Answered<unknown, unknown> =>
    typeof made === 'object' && made !== null && ANSWERED in made
  const isPromiseLike = (made: unknown): made is PromiseLike<unknown> =>
    typeof (made as PromiseLike<unknown> | null | undefined)?.then === 'function'
  const isTwoPhaseAnswer = (handler: LooseHandler | LooseTwoPhaseAnswer): handler is LooseTwoPhaseAnswer =>
    Boolean((handler as { [TWO_PHASE_ANSWER]?: boolean })[TWO_PHASE_ANSWER])

  const taker = <T extends 'on' | 'internal' | 'answers'>(
    top: Running,
    table: T,
    name: string,
  ): { handler: T extends 'answers' ? LooseHandler | LooseTwoPhaseAnswer : LooseHandler; of: Active } | undefined => {
    for (let of: Active | undefined = innermost(top); of; of = of.around) {
      const source = table === 'answers' ? declaredBy(of.def).answers : part(of.def, table)
      const handler = own(source as Record<string, LooseHandler | LooseTwoPhaseAnswer> | undefined, name)
      if (handler)
        return {
          handler: handler as T extends 'answers' ? LooseHandler | LooseTwoPhaseAnswer : LooseHandler,
          of,
        }
    }
    return undefined
  }

  /** What a log says of a thing handled: its kind, the state, and the name it was declared or sent by. */
  /** What is on the other side of this system's port. */
  const acrossFrom = host.side === 'backend' ? 'window' : 'backend'
  const handledOf = (item: Exclude<Item, { kind: 'out' }>): Handled =>
    item.since === undefined ? notedOf(item) : { ...notedOf(item), since: item.since }
  const notedOf = (item: Exclude<Item, { kind: 'out' }>): Handled => {
    switch (item.kind) {
      case 'event':
        return {
          kind: 'event',
          ref: item.ref,
          name: item.event.type,
          ...(item.own ? { own: true as const } : {}),
          ...(item.across ? { across: acrossFrom } : {}),
          ...(item.origin ? { origin: item.origin } : {}),
        }
      case 'ask':
        return {
          kind: 'ask',
          ref: item.ref,
          name: item.name,
          id: askedOf.get(item.question)!.id,
          ...(item.across ? { across: acrossFrom } : {}),
          ...(item.origin ? { origin: item.origin } : {}),
        }
      case 'result':
      case 'failure':
        return { kind: item.kind, ref: item.of.top.ref, name: item.of.path || item.of.name }
      case 'view':
        return {
          kind: 'view',
          ref: item.of.top.ref,
          name: item.name,
          ...(item.key === undefined ? {} : { key: item.key }),
          id: item.opId,
          ...(item.origin ? { origin: item.origin } : {}),
        }
      case 'done':
        return {
          kind: 'done',
          ref: item.of.top.ref,
          name: item.name,
          ...(item.key === undefined ? {} : { key: item.key }),
          id: item.opId,
        }
      case 'progress':
        return {
          kind: 'progress',
          ref: item.of.top.ref,
          name: item.name,
          ...(item.key === undefined ? {} : { key: item.key }),
          id: item.opId,
          ...(item.origins?.length
            ? { origin: item.origins[0]!, ...(item.origins.length > 1 ? { origins: item.origins } : {}) }
            : {}),
        }
      case 'call':
      case 'cancel':
      case 'arm':
      case 'disarm':
      case 'reload':
      case 'expired':
      case 'poll':
        return {
          kind: item.kind,
          ref: item.of.top.ref,
          name: item.name,
          ...(item.key === undefined ? {} : { key: item.key }),
        }
      // Every ask an answer comes back to was noted where it was made, or where it arrived to be answered.
      case 'answer': {
        const asked = askedOf.get(item.question)!
        return {
          kind: 'answer',
          ref: asked.ref,
          name: asked.name,
          id: asked.id,
          ...(item.cancelled ? { cancelled: true as const } : {}),
          ...(item.origin ? { origin: item.origin } : {}),
        }
      }
      case 'answer-done': {
        const asked = askedOf.get(item.question)!
        const origin = cancelOriginOf.get(item.question)
        return {
          kind: 'answer',
          ref: asked.ref,
          name: asked.name,
          id: asked.id,
          ...(item.gone?.aborted ? { cancelled: true as const, ...(origin ? { origin } : {}) } : {}),
        }
      }
    }
  }
  /**
   * Takes one thing, whole. What a handler wrote and what it said are kept only if what it did is: one that threw,
   * refused, or returned a change that could not be made has its rows and its word taken back, and those of
   * everything else in the step stay.
   */
  const handle = (item: Item): void => {
    const before = sayings()
    const within = runInUnit
    let made = NOT_MADE
    if (!within) made = take(item)
    else {
      try {
        within(() => {
          made = take(item)
          if (!made) throw UNDONE
        })
      } catch (error) {
        if (error !== UNDONE) throw error
      }
    }
    if (!made) unsay(before)
    if (item.kind === 'done') item.live.release?.()
  }
  const cancelCall = (
    at: Active,
    top: Running,
    kind: 'single' | 'each' | 'many',
    name: string,
    key: string | undefined,
  ): boolean => {
    if (kind === 'many' || (kind === 'each' && key === undefined)) {
      const prefix = `${name}/`
      const removed: Live[] = []
      for (const [entryId, live] of [...at.pending]) {
        if (!entryId.startsWith(prefix)) continue
        at.pending.delete(entryId)
        removed.push(live)
      }
      for (const live of removed) live.stop()
      if (removed.length) pendingChanged(top)
      return MADE
    }
    const id = key === undefined ? name : `${name}/${key}`
    const now = at.pending.get(id)
    if (!now) return MADE
    at.pending.delete(id)
    now.stop()
    pendingChanged(top)
    return MADE
  }
  const disarmTimer = (
    at: Active,
    top: Running,
    kind: 'single' | 'each',
    name: string,
    key: string | undefined,
  ): boolean => {
    if (kind === 'each' && key === undefined) {
      const prefix = `${name}/`
      let any = false
      for (const [entryId, live] of [...at.armed]) {
        if (!entryId.startsWith(prefix)) continue
        at.armed.delete(entryId)
        live.stop!()
        any = true
      }
      if (any) armedChanged(top)
      return MADE
    }
    const id = key === undefined ? name : `${name}/${key}`
    const now = at.armed.get(id)
    if (!now) return MADE
    at.armed.delete(id)
    now.stop!()
    armedChanged(top)
    return MADE
  }
  const takeAsk = (
    item: Extract<Item, { kind: 'ask' }>,
    top: Running | undefined,
    note: (handled: Exclude<Item, { kind: 'out' }>) => void,
  ): boolean => {
    const { name, args, question, progress, gone } = item
    // Whoever asked already left (or finished its work) before this ask was taken: do not run the handler.
    if (gone?.aborted) return MADE
    const askId = askedOf.get(question)?.id ?? ++causalSeq
    askedOf.set(question, { ref: item.ref, name, id: askId })
    note(item)
    const found = top && taker(top, 'answers', name)
    if (!found) {
      answer(question, refusal('unavailable', `${item.ref} does not take ${name}`))
      return MADE
    }
    const signal = gone ? AbortSignal.any([found.of.controller.signal, gone]) : found.of.controller.signal
    const failed = (error: unknown): Extract<AnyOutcome, { ok: false }> => {
      if (error instanceof Refusal) return refusal(error.kind, error.message, error.data)
      // The handler was itself asking, and whoever asked it went: it stopped answering, it did not fail.
      if (error instanceof Cancelled) return refusal('abandoned', error.message)
      // Whoever asked is told it failed. Where it failed is said here, since the asker may be in another process.
      const message = said(error)
      // Work that was passed `signal` throws when it aborts. That is the handler stopping as it was asked to.
      if (signal.aborted) {
        trace(`${item.ref} stopped answering ${name}, as whoever asked had gone: ${message}`)
        return refusal('abandoned', message)
      }
      trace(`${item.ref} failed answering ${name}: ${message}`)
      return refusal('failed', message)
    }
    const nextChain = [...(item.chain ?? []), `${item.ref} ${name}`]
    const makeRefuse = (kind: string, message: string, data?: object) => new Refusal(kind, message, data)
    const { handler } = found
    if (isTwoPhaseAnswer(handler)) {
      try {
        const { prepare, work, done } = handler
        const frozenArgs = frozenCopy(args) as object
        let prepared: unknown = frozenArgs
        if (prepare) {
          prepared = prepare(frozenArgs, Object.assign(eventScopeOf(found.of), { refuse: makeRefuse }))
          if (isPromiseLike(prepared)) {
            Promise.resolve(prepared).catch(() => {})
            const message = `${item.ref} ${name} prepare returned a Promise: prepare must be synchronous`
            defect(message, item.ref)
            answer(question, refusal('failed', message))
            return NOT_MADE
          }
          if (prepared instanceof Refusal) {
            answer(question, refusal(prepared.kind, prepared.message, prepared.data))
            return NOT_MADE
          }
          if (isAnswered(prepared) && prepared.answer instanceof Refusal && prepared.next !== undefined) {
            const message = `${item.ref} ${name} prepare cannot return a state change with a refusal`
            defect(message, item.ref)
            answer(question, refusal('failed', message))
            return NOT_MADE
          }
          if (isAnswered(prepared) && prepared.answer instanceof Refusal) {
            answer(question, refusal(prepared.answer.kind, prepared.answer.message, prepared.answer.data))
            return MADE
          }
        }
        const arrivedHow = wireHow(askId, item.ref)
        const began = activeStep
        const prepareStep = steps
        let settledByLost = false
        found.of.questions.add(question)
        found.of.owedWrites.set(question, name)
        answeringOf.set(question, found.of)
        const abandonCaller = (): void => {
          found.of.questions.delete(question)
          const end = (): void => question.end(refusal('abandoned', 'Whoever asked has gone'), arrivedHow)
          if (stepping) leaving.push(Object.assign(end, { anyway: true as const, lost: end }))
          else end()
        }
        leaving.push(
          Object.assign(
            () => {
              if (found.of.controller.signal.aborted) return
              if (gone?.aborted) {
                abandonCaller()
                const err = new Cancelled(name)
                const failure = { kind: 'failed', message: err.message, error: err }
                arrive({
                  kind: 'answer-done',
                  of: found.of,
                  question,
                  name,
                  args: frozenArgs,
                  done,
                  outcome: { ok: false, failure },
                  gone,
                })
                return
              }
              let settled = false
              pending++
              const workOwn = new AbortController()
              const workAskSignal = AbortSignal.any([found.of.controller.signal, workOwn.signal])
              const callerLeft = [
                'abort',
                (): void => {
                  abandonCaller()
                },
              ] as const
              const stateLeft = [
                'abort',
                (): void => {
                  settled = true
                  workOwn.abort()
                  gone?.removeEventListener(...callerLeft)
                  pending--
                },
              ] as const
              found.of.controller.signal.addEventListener(...stateLeft)
              gone?.addEventListener(...callerLeft)
              const workScope = {
                signal,
                ask: makeWorkAsk(found.of, workAskSignal, nextChain, began),
                progress: (update: unknown) => {
                  if (!settled && !signal.aborted && progress)
                    safely('what hears progress', () => progress(update, arrivedHow), item.ref)
                },
              } as unknown as WorkScope<unknown, Net>
              const finish = (outcome: AnyOutcome): void => {
                if (settled) return
                settled = true
                workOwn.abort()
                found.of.controller.signal.removeEventListener(...stateLeft)
                gone?.removeEventListener(...callerLeft)
                pending--
                arrive({
                  kind: 'answer-done',
                  of: found.of,
                  question,
                  name,
                  args: frozenArgs,
                  done,
                  outcome,
                  gone,
                })
              }
              let runningWork: Promise<unknown>
              try {
                runningWork = Promise.resolve(work(prepared, workScope))
              } catch (error) {
                runningWork = Promise.reject(error)
              }
              runningWork.then(
                (value) => finish({ ok: true, value }),
                (error) => {
                  const failure = { kind: 'failed', message: said(error), error }
                  finish({ ok: false, failure })
                },
              )
            },
            {
              lost: (reason: LostReason) => {
                found.of.owedWrites.delete(question)
                if (question.settled || abandonedAt.get(question) === prepareStep) return
                found.of.questions.delete(question)
                settledByLost = true
                question.end(refusal('failed', lostMessage(reason)), arrivedHow)
              },
              said: () =>
                settledByLost
                  ? ({ kind: 'answer', to: item.ref, name, id: askId, outcome: 'failed' } satisfies Sent)
                  : undefined,
            },
          ),
        )
        return MADE
      } catch (error) {
        answer(question, failed(error))
        return NOT_MADE
      }
    }
    const own = new AbortController()
    const workSignal = AbortSignal.any([signal, own.signal])
    try {
      const made = handler(
        args,
        Object.assign(workScopeOf(found.of, signal, own.signal, workSignal, nextChain), {
          refuse: makeRefuse,
          progress: (update: unknown) => {
            if (!workSignal.aborted)
              out(() => progress?.(update, wireHow(askId, item.ref)), {
                kind: 'progress',
                to: item.ref,
                name,
                id: askId,
              })
          },
        }),
      )
      if (made instanceof Promise) {
        found.of.questions.add(question)
        answeringOf.set(question, found.of)
        under(
          made,
          (value) => {
            own.abort()
            if (!abandoned.has(question))
              arrive(
                value instanceof Refusal
                  ? { kind: 'answer', question, outcome: refusal(value.kind, value.message, value.data) }
                  : isAnswered(value)
                    ? {
                        kind: 'answer',
                        question,
                        outcome:
                          value.answer instanceof Refusal
                            ? refusal(value.answer.kind, value.answer.message, value.answer.data)
                            : { ok: true, value: value.answer },
                        change: { of: found.of, next: value.next },
                      }
                    : { kind: 'answer', question, outcome: { ok: true, value } },
              )
          },
          (error) => {
            const outcome = failed(error)
            own.abort()
            const origin = error instanceof Refusal ? undefined : cancelOriginOf.get(question)
            if (!abandoned.has(question))
              arrive({ kind: 'answer', question, outcome, ...(origin ? { cancelled: true as const, origin } : {}) })
          },
        )
        // What it wrote before it waited is kept: it answers in a later step, and this one is made.
        return MADE
      }
      const resolved = resolveAnswer(found.of, made)
      answer(question, resolved.outcome)
      if (resolved.kept) own.abort()
      else abortAfterUnsay(own)
      return resolved.kept
    } catch (error) {
      const outcome = failed(error)
      abortAfterUnsay(own)
      answer(question, outcome)
      return NOT_MADE
    }
  }
  const take = (item: Item): boolean => {
    // What is handled is logged as it is taken: an event or ask held for a state not running yet is taken later.
    const note = (handled: Exclude<Item, { kind: 'out' }>): void => {
      if (logging) logging.handled.push(handledOf(handled))
    }
    switch (item.kind) {
      case 'out':
        leaving.push(Object.assign(item.leave, { said: item.said }))
        return MADE
      case 'result':
        note(item)
        return apply(item.of, item.value)
      case 'failure':
        note(item)
        return fail(item.of, item.error)
      case 'view': {
        note(item)
        const { updated } = declaredBy(item.of.def).follows[item.name]!
        hearing = { id: `${item.of.top.ref}#${item.id}`, because: item.live.because }
        try {
          return apply(item.of, updated(item.update, eventScopeOf(item.of, item.key)))
        } catch (error) {
          defect(
            `${item.of.top.ref} threw in ${item.id} updated, and nothing changed: ${said(error)}`,
            item.of.top.ref,
            error,
          )
          return NOT_MADE
        }
      }
      case 'call':
      case 'cancel': {
        note(item)
        const { name, key } = item
        // It is called by the state that declares it, which is the one it stops with: here, or a state around here.
        let of: Active | undefined = item.of
        while (of && !Object.hasOwn(declaredBy(of.def).calls, name)) of = of.around
        if (!of || of.controller.signal.aborted) return MADE
        const at = of
        const top = at.top
        const declared = declaredBy(at.def).calls[name]!
        if (item.kind === 'cancel') return cancelCall(at, top, declared.kind, name, key)
        if (declared.kind === 'each' && typeof key !== 'string') {
          defect(`${top.ref} cannot call ${name} without a string key`, top.ref)
          return NOT_MADE
        }
        const id = declared.kind === 'many' ? `${name}/${++manySeq}` : key === undefined ? name : `${name}/${key}`
        const prev = at.pending.get(id)
        // For `single` and `each`, one already in flight is deduped by default (`'ignore'`), or replaced on `'restart'`.
        if (prev && declared.whenPending !== 'restart') return MADE
        let asked: object
        try {
          if (declared.args) {
            // An `each` called without a string key was refused above, so `key` is one here.
            if (declared.kind === 'each') {
              const { args } = declared
              asked = (item.hasInput ? args(key!, item.input, top.data) : args(key!, top.data)) as object
            } else {
              const { args } = declared
              asked = (item.hasInput ? args(item.input, top.data) : args(top.data)) as object
            }
          } else {
            asked = (item.hasInput ? item.input : {}) as object
          }
        } catch (error) {
          defect(`${top.ref} could not say what to ask ${id} for: ${said(error)}`, top.ref, error)
          return NOT_MADE
        }
        const target = declared.work ? undefined : resolveFor(top, declared.of!)
        if (!declared.work && target === undefined) return NOT_MADE
        const { hasInput, input } = item
        const live = {} as Live
        at.pending.set(id, live)
        if (prev) prev.stop()
        else pendingChanged(top)
        const start = (): (() => void) => {
          const opId = ++causalSeq
          const given = new AbortController()
          const signal = AbortSignal.any([at.controller.signal, given.signal])
          const mine = (): boolean => at.pending.get(id) === live && !signal.aborted
          const hears =
            declared.progress &&
            ((updates: unknown[], origins?: readonly WireOrigin[]): void => {
              if (mine())
                arrive({
                  kind: 'progress',
                  made: true,
                  of: at,
                  name,
                  id,
                  key,
                  hasInput,
                  input,
                  live,
                  updates,
                  opId,
                  ...(origins?.length ? { origins } : {}),
                })
            })
          const made = declared.work
            ? doing(at, declared.work, asked, signal, name, opId, live, hears)
            : (ask(
                target!,
                declared.ask!,
                asked,
                signal,
                hears,
                opId,
                undefined,
                undefined,
                top.ref,
              ) as unknown as Promise<AnyOutcome>)
          // Cancelled, it ends with `Cancelled`, which is that and nothing to hear of.
          made.then(
            (outcome) => {
              if (mine())
                arrive({ kind: 'done', made: true, of: at, name, id, key, hasInput, input, live, outcome, opId })
            },
            () => {},
          )
          return () => given.abort()
        }
        live.stop =
          declared.concurrency !== undefined
            ? runCapped(at, `call/${name}`, declared.concurrency, live, start)
            : start()
        return MADE
      }
      case 'arm':
      case 'disarm': {
        // An arm is logged once it has armed its timer. One of a name neither its state nor one around it declares, one
        // made by a state that has since been left, one refused and one ignored while its timer is armed arm nothing.
        if (item.kind === 'disarm') note(item)
        const { name, key } = item
        let of: Active | undefined = item.of
        while (of && !Object.hasOwn(declaredBy(of.def).arms, name)) of = of.around
        if (!of || of.controller.signal.aborted) return MADE
        const at = of
        const top = at.top
        const declared = declaredBy(at.def).arms[name]!
        if (item.kind === 'disarm') return disarmTimer(at, top, declared.kind, name, key)
        if (declared.kind === 'each' && typeof key !== 'string') {
          defect(`${top.ref} cannot arm ${name} without a string key`, top.ref)
          return NOT_MADE
        }
        const id = key === undefined ? name : `${name}/${key}`
        const duration = item.ms ?? declared.after
        if (!Number.isFinite(duration) || (duration as number) < 0) {
          defect(`${top.ref} cannot arm ${id} with invalid duration ${String(duration)}`, top.ref)
          return NOT_MADE
        }
        if (!host.clock) {
          defect(`${top.ref} cannot arm ${id}: ${called} was given no clock; pass clock to system()`, top.ref)
          return NOT_MADE
        }
        const prev = at.armed.get(id)
        if (prev && declared.whenArmed === 'ignore') return MADE
        const live: Armed = {}
        at.armed.set(id, live)
        const since = activeStep
        let cancel: () => void
        try {
          cancel = host.clock.after(duration as number, () => {
            if (at.armed.get(id) === live) arrive({ kind: 'expired', of: at, name, id, key, live, since })
          })
        } catch (error) {
          if (prev) at.armed.set(id, prev)
          else at.armed.delete(id)
          defect(`${top.ref} could not arm ${id}: ${said(error)}`, top.ref, error)
          return NOT_MADE
        }
        if (prev) prev.stop!()
        live.stop = () => safely(`disarming ${top.ref}'s timer ${id}`, cancel, top.ref)
        if (!prev) armedChanged(top)
        note(item)
        return MADE
      }
      case 'expired': {
        note(item)
        const declared = declaredBy(item.of.def).arms[item.name]!
        const top = item.of.top
        item.of.armed.delete(item.id)
        armedChanged(top)
        const { expired } = declared
        if (!expired) return MADE
        try {
          return apply(item.of, expired(eventScopeOf(item.of, item.key)))
        } catch (error) {
          defect(`${top.ref} threw in ${item.id} expired, and nothing changed: ${said(error)}`, top.ref, error)
          return NOT_MADE
        }
      }
      case 'reload': {
        note(item)
        const { name, key } = item
        let of: Active | undefined = item.of
        while (of && !Object.hasOwn(declaredBy(of.def).loads, name)) of = of.around
        if (!of || of.controller.signal.aborted) return MADE
        const byName = reloads.get(of) ?? reloads.set(of, new Map()).get(of)!
        const now = byName.get(name)
        if (key === undefined) byName.set(name, 'all')
        else if (now !== 'all') byName.set(name, (now ?? new Set<string>()).add(key))
        if (!stale.has(of.top.ref)) stale.set(of.top.ref, new Set())
        return MADE
      }
      case 'poll': {
        note(item)
        const declared = declaredBy(item.of.def).loads[item.name]!
        const of = declared.work ? undefined : resolveFor(item.of.top, declared.of!)
        launchLoad(item.of, item.name, declared, of, item.id, item.key, declared.from ?? [], item.live.seen, true, true)
        return MADE
      }
      case 'done':
      case 'progress': {
        note(item)
        const table = item.made ? declaredBy(item.of.def).calls : declaredBy(item.of.def).loads
        const live = item.made ? item.of.pending : item.of.awaiting
        const declared = table[item.name]!
        const top = item.of.top
        const baseScope = eventScopeOf(item.of, item.key)
        const given = item.hasInput ? Object.assign(baseScope, { input: item.input }) : baseScope
        // What a read delivers may not lead round to itself. An imperative call has nothing to come round to.
        hearing = item.made ? undefined : { id: `${top.ref}#${item.id}`, because: item.live.because }
        if (item.kind === 'progress') {
          try {
            const { progress } = declared
            return apply(item.of, progress!(item.updates, given))
          } catch (error) {
            defect(`${top.ref} threw in ${item.id} progress, and nothing changed: ${said(error)}`, top.ref, error)
            return NOT_MADE
          }
        }
        // One that was called has finished, so it is no longer pending. That is the kernel's to say, and it is said before
        // the handler, which may call it again.
        item.live.done?.()
        if (item.made) {
          live.delete(item.id)
          pendingChanged(top)
        }
        // A read that has ended stays as what was asked, so that it is not asked again until its fields change. There
        // is nothing left of it to give up: stopping it later tells nobody.
        else {
          item.live.stop = () => {}
          const poll = item.of.top.polls.get(declared as LooseLoad)
          if (poll) schedulePoll(item.of, item.name, item.id, item.key, item.live, poll.ms, activeStep)
        }
        try {
          const { done } = declared
          return apply(item.of, done(item.outcome, given))
        } catch (error) {
          defect(`${top.ref} threw in ${item.id} done, and nothing changed: ${said(error)}`, top.ref, error)
          return NOT_MADE
        }
      }
      case 'answer': {
        note(item)
        answeringOf.get(item.question)?.questions.delete(item.question)
        // An answer that came with a change: the change is made here, in the step the answer leaves in.
        const resolved = item.change
          ? withChange(item.change.of, item.change.next, item.outcome)
          : { outcome: item.outcome, kept: item.outcome.ok }
        answer(item.question, resolved.outcome)
        return resolved.kept
      }
      case 'answer-done': {
        item.of.owedWrites.delete(item.question)
        item.of.questions.delete(item.question)
        note(item)
        const callerGone = Boolean(item.gone?.aborted)
        const abandonedReply = (): AnyOutcome => refusal('abandoned', 'Whoever asked has gone')
        const refuse = (kind: string, message: string, data?: object) => new Refusal(kind, message, data)
        try {
          const { done } = item
          const made = done(item.outcome, Object.assign(eventScopeOf(item.of), { args: item.args, refuse }))
          if (isPromiseLike(made)) {
            Promise.resolve(made).catch(() => {})
            const message = `${item.of.top.ref} ${item.name} done returned a Promise: done must be synchronous`
            defect(message, item.of.top.ref)
            answer(item.question, callerGone ? abandonedReply() : refusal('failed', message))
            return NOT_MADE
          }
          const resolved = resolveAnswer(item.of, made)
          answer(item.question, callerGone ? abandonedReply() : resolved.outcome)
          return resolved.kept
        } catch (error) {
          const outcome =
            error instanceof Refusal ? refusal(error.kind, error.message, error.data) : refusal('failed', said(error))
          if (!(error instanceof Refusal))
            trace(`${item.of.top.ref} failed answering ${item.name} in done: ${said(error)}`)
          answer(item.question, callerGone ? abandonedReply() : outcome)
          return NOT_MADE
        }
      }
      case 'event':
      case 'ask': {
        const top = running.get(item.ref)
        // Sent to a state that is not running. It may be one this step is about to start, so it waits until what runs
        // has been matched to the data.
        if (!top && !settling) {
          held.push(item)
          return MADE
        }
        switch (item.kind) {
          case 'event': {
            // What a state raises is looked for among what only it raises, and then among what anyone may. What
            // comes from outside is looked for among what anyone may send, and nowhere else.
            const found =
              top &&
              ((item.own ? taker(top, 'internal', item.event.type) : undefined) ?? taker(top, 'on', item.event.type))
            const internal = !found && !!top && !item.own && !!taker(top, 'internal', item.event.type)
            if (logging)
              logging.handled.push(
                found ? handledOf(item) : { ...handledOf(item), ignored: internal ? 'internal' : 'unhandled' },
              )
            if (!found) {
              trace(
                internal
                  ? `${item.ref} was sent ${item.event.type} from outside, which only it raises: ignored`
                  : `${item.ref} ignored ${item.event.type}`,
              )
              return MADE
            }
            // A handler that throws changes nothing: the state is as it was before the event, which it could handle.
            try {
              const { handler } = found
              return apply(found.of, handler(item.event, eventScopeOf(found.of)))
            } catch (error) {
              defect(
                `${item.ref} threw handling ${item.event.type}, and nothing changed: ${said(error)}`,
                item.ref,
                error,
              )
              return NOT_MADE
            }
          }
          case 'ask':
            return takeAsk(item, top, note)
        }
      }
    }
    return item satisfies never
  }

  /**
   * Answers every ask among what was waiting to be taken, and lets the rest go: for a system that takes no more
   * steps, so that nobody is left waiting on one.
   */
  const turnAway = (items: readonly Work[], why: string): void => {
    for (const item of items) {
      if (item.kind === 'ask' || item.kind === 'answer-done') {
        const owner = answeringOf.get(item.question)
        owner?.questions.delete(item.question)
        owner?.owedWrites.delete(item.question)
        safely('answering an ask that will not be taken', () => item.question.end(refusal('unavailable', why)))
      }
    }
  }
  const STOPPED = "It stopped after a step's transaction failed"
  const HALTED = 'The step was halted after running away'
  const LIMIT_REACHED = 'It has taken every step it is allowed'
  const clearScratch = (): void => {
    changed.clear()
    fields.clear()
    places.clear()
    stale.clear()
    dirtyPools.clear()
    restarted.clear()
    reloads.clear()
  }
  /**
   * A step's `transact` threw. Nothing from the kernel has left yet (though database-native watches may already have
   * been notified if the throw followed a commit). Whether the states match the rows is unknown, so the system stops,
   * all of it: an ask in the step is told it failed without claiming nothing changed, one that was waiting to be taken
   * is told there is nothing to take it, and every state ends, which ends the work it was doing and the asks it was
   * answering. Nothing is left that somebody could be waiting on.
   */
  const lost = (error: unknown, told: typeof logging): (() => void) => {
    broken = true
    const reason: LostReason = durability ? 'pre-commit' : 'unknown'
    defect(
      durability
        ? `${called}'s step transaction failed before commit, and it has stopped: nothing in the database was changed. ${said(error)}`
        : `${called}'s step transaction failed, and it has stopped: whether its states match its rows is unknown. ${said(error)}`,
      undefined,
      error,
    )
    clearScratch()
    // Whoever asked in this step is told it failed. Nothing else the step would have sent leaves.
    // When nothing is queued ahead in `gated`, settle this step's own answers before ending states so an in-system
    // asker hears the failure rather than `Cancelled`. When earlier commits are held in `gated`, hold every output
    // of this step (including `abandon()` and `turnAway`s) inside its `lost-tail` entry so outputs stay in step order.
    if (told) {
      told.status = 'lost'
      told.lostReason = reason
    }
    const settleStep = (
      stepLeaving: typeof leaving,
      turnedInside: readonly Item[],
      turnedHeld: readonly Item[],
    ): void => {
      for (const leave of stepLeaving) {
        if (!leave.lost) continue
        safely('what leaves at the commit', () => leave.lost!(reason))
        recordSent(told, leave.said, true)
      }
      turnAway(turnedInside, STOPPED)
      turnAway(turnedHeld, STOPPED)
    }
    const deferred = gated.length > 0
    const stepLeaving = leaving.splice(0)
    const turnedInside = inside.drain()
    const turnedHeld = held.splice(0)
    if (!deferred) settleStep(stepLeaving, turnedInside, turnedHeld)
    for (const ref of [...running.keys()].reverse()) end(ref)
    const endedRefs = [...changed]
    clearScratch()
    latest.clear()
    const stopLeaving = leaving.splice(0)
    return () => {
      if (deferred) settleStep(stepLeaving, turnedInside, turnedHeld)
      const refs = durability ? [...committed.keys()] : endedRefs
      committed.clear()
      for (const leave of stopLeaving) {
        safely('what leaves as it stops', leave)
        recordSent(told, leave.said)
      }
      for (const listener of [...listeners]) safely('a subscriber', () => listener(refs, dict(), dict()))
    }
  }
  type DurableProbe = 'durable' | 'not_yet' | 'lost' | { readonly error: unknown }
  /** Fault-safe durability check: `0` is always durable (empty initial store), and any throw becomes an unknown error. */
  const probeDurable = (seq: number): DurableProbe => {
    if (seq === 0) return 'durable'
    try {
      return durability!.durable(seq)
    } catch (error) {
      return { error }
    }
  }
  /** Computes the truthful per-entry drop reason for a gated step entry stopped by a durability failure. */
  const dropReasonOf = (entry: Extract<GateEntry, { kind: 'step' }>): Exclude<LostReason, 'pre-commit'> => {
    if (entry.commitSeq === null) return 'read-stopped'
    const status = probeDurable(entry.commitSeq)
    return status === 'lost' ? 'durability-lost' : status === 'durable' ? 'kept-stopped' : 'unknown'
  }
  /**
   * Releases every leading durable step and any trailing `lost-tail` in strict FIFO order, returning `undefined` when
   * empty, `'not_yet'` when waiting on an unsettled head, `{ lost }` on a lost head, or `{ error }` if `durable()` threw.
   */
  const releaseConfirmed = (): 'not_yet' | { readonly lost: number } | { readonly error: unknown } | undefined => {
    flushing = true
    try {
      while (gated.length > 0) {
        const head = gated[0]!
        if (head.kind === 'lost-tail') {
          gated.shift()
          activeStep = head.stepNumber
          head.flushStop()
          head.log?.()
          continue
        }
        const barrier = head.commitSeq ?? head.readSeq
        const status = probeDurable(barrier)
        if (typeof status === 'object') return status
        if (status === 'lost') return { lost: barrier }
        if (status !== 'durable') return 'not_yet'
        gated.shift()
        activeStep = head.stepNumber
        head.release()
        head.log?.()
      }
    } finally {
      activeStep = undefined
      flushing = false
    }
    return undefined
  }
  /**
   * Stops the system (if not already stopped by a pre-commit failure) and drops every remaining queued entry in strict
   * FIFO order, wording each dropped step truthfully by its own `commitSeq` and `probeDurable(commitSeq)` status.
   */
  const settleGatedStop = (defectMessage: string, error?: unknown): void => {
    waitToken = {}
    waitingSeq = undefined
    const alreadyBroken = broken
    broken = true
    const dropped = gated.splice(0)
    defect(defectMessage, undefined, error)
    flushing = true
    try {
      for (const entry of dropped) {
        activeStep = entry.stepNumber
        if (entry.kind === 'lost-tail') {
          entry.flushStop()
          entry.log?.()
          continue
        }
        entry.drop(dropReasonOf(entry))
        entry.log?.()
      }
      activeStep = undefined
      if (!alreadyBroken) {
        for (const ref of [...running.keys()].reverse()) end(ref)
        clearScratch()
        latest.clear()
        const stopLeaving = leaving.splice(0)
        const refs = [...committed.keys()]
        committed.clear()
        for (const leave of stopLeaving) {
          safely('what leaves as it stops', leave)
        }
        for (const listener of [...listeners]) safely('a subscriber', () => listener(refs, dict(), dict()))
      }
    } finally {
      activeStep = undefined
      flushing = false
    }
    pump()
  }
  const failDurability = (error: unknown): void => {
    settleGatedStop(
      `${called}'s durability wait failed, and it has stopped: whether its unsettled commits reached disk is unknown. ${said(error)}`,
      error,
    )
  }
  /**
   * Scans backward from the tail of `gated` for the newest still-`'not_yet'` step so single-epoch queues coalesce onto
   * the tail in O(1) while cross-epoch queues skip already-settled tail entries without wasted `waitDurable` calls.
   */
  const pickWaitTarget = (): number | { readonly error: unknown } | undefined => {
    for (let i = gated.length - 1; i >= 0; i--) {
      const entry = gated[i]!
      if (entry.kind !== 'step') continue
      const barrier = entry.commitSeq ?? entry.readSeq
      const status = probeDurable(barrier)
      if (typeof status === 'object') return status
      if (status === 'not_yet') return barrier
    }
    return undefined
  }
  /** Advances the gate after a commit or wait settlement: releases durable prefix, stops on loss/error, or waits. */
  const advanceGate = (): void => {
    const drained = releaseConfirmed()
    if (drained === 'not_yet') scheduleDurabilityWait()
    else if (drained && 'error' in drained) {
      failDurability(drained.error)
      return
    } else if (drained) {
      settleGatedStop(
        `${called}'s commit seq ${drained.lost} was lost before reaching disk, and it has stopped: nothing from seq >= ${drained.lost} left.`,
      )
      return
    }
    pump()
  }
  /** Coalesces arbitrarily many queued steps into a single `waitDurable` per group sync. */
  const scheduleDurabilityWait = (): void => {
    if (waitingSeq !== undefined) return
    const picked = pickWaitTarget()
    if (picked === undefined) {
      advanceGate()
      return
    }
    if (typeof picked === 'object') {
      failDurability(picked.error)
      return
    }
    const target = picked
    const token = waitToken
    waitingSeq = target
    const settle = (outcome: 'durable' | 'lost' | 'error', error?: unknown): void => {
      putOff(durabilityLane, () => {
        if (token !== waitToken) return
        waitingSeq = undefined
        if (outcome === 'error') {
          releaseConfirmed()
          failDurability(error)
          return
        }
        advanceGate()
      })
    }
    try {
      void durability!.waitDurable(target).then(
        (outcome) => settle(outcome),
        (error) => settle('error', error),
      )
    } catch (error) {
      settle('error', error)
    }
  }
  const diffRestarted = (
    ref: string,
    before: { at?: string; data: Plain },
    after: { at?: string; data: Plain },
  ): void => {
    if (before.at !== after.at) placesOf(ref).moved = true
    for (const field of new Set([...Object.keys(before.data), ...Object.keys(after.data)])) {
      if (
        Object.hasOwn(before.data, field) !== Object.hasOwn(after.data, field) ||
        !Object.is(before.data[field], after.data[field])
      ) {
        fields.set(ref, (fields.get(ref) ?? new Set()).add(field))
      }
    }
  }
  const checkDefInvariants = (ref: string, snapshot: unknown, atLabel: string, def: LooseDef): void => {
    const table = part(def, 'invariants')
    if (!table) return
    for (const name of Object.keys(table)) {
      const fn = table[name]!
      try {
        const result = fn(snapshot)
        if (result === true) continue
        const detail = typeof result === 'string' && result ? `: ${result}` : ''
        defect(`invariant '${name}' failed on ${ref} at ${atLabel}${detail}`, ref, undefined, name)
      } catch (error) {
        defect(`invariant '${name}' threw on ${ref} at ${atLabel}: ${said(error)}`, ref, error, name)
      }
    }
  }
  const checkInvariants = (refs: readonly string[]): void => {
    for (const ref of refs) {
      const top = running.get(ref)
      if (!top) continue
      const snapshot = latest.get(ref)
      const atLabel = (snapshot as { at?: string }).at || '(root)'
      for (let active: Active | undefined = top.root; active; active = active.inside)
        checkDefInvariants(ref, snapshot, atLabel, active.def)
    }
  }
  /**
   * Routes a committed step through the durability output gate: releases synchronously only when un-gated or when
   * `gated` is empty and `probeDurable(commitSeq ?? readSeq)` is `'durable'`. Whole-system `stopAll` flushes any
   * durable prefix, settles remaining unsettled entries truthfully without waiting on a hung disk, and finishes stopping.
   */
  /**
   * Synchronously drains any remaining durability-gated entries during a whole-system `sys.stop()`: releases any
   * genuinely durable prefix first, reports a defect and marks the system broken if any probe observes `'lost'` or
   * throws, drops remaining unsettled `'step'` entries with truthful stop-vs-failure wording, and flushes any queued
   * `'lost-tail'`.
   */
  const flushStopAllGate = (): void => {
    waitToken = {}
    waitingSeq = undefined
    const alreadyFlushing = flushing
    flushing = true
    let failureReported = false
    const reportStopFailure = (seq: number, status: 'lost' | { readonly error: unknown }): void => {
      broken = true
      if (failureReported) return
      failureReported = true
      if (status === 'lost') {
        defect(
          `${called}'s commit seq ${seq} was lost before reaching disk, and it has stopped: nothing from seq >= ${seq} left.`,
        )
      } else {
        defect(
          `${called}'s durability wait failed, and it has stopped: whether its unsettled commits reached disk is unknown. ${said(status.error)}`,
          undefined,
          status.error,
        )
      }
    }
    try {
      while (gated.length > 0) {
        const head = gated[0]!
        if (head.kind === 'lost-tail') break
        const barrier = head.commitSeq ?? head.readSeq
        const status = probeDurable(barrier)
        if (status !== 'durable') {
          if (status !== 'not_yet') reportStopFailure(barrier, status)
          break
        }
        gated.shift()
        activeStep = head.stepNumber
        head.release()
        head.log?.()
      }
      for (const entry of gated.splice(0)) {
        activeStep = entry.stepNumber
        if (entry.kind === 'lost-tail') {
          entry.flushStop()
          entry.log?.()
          continue
        }
        let reason: Exclude<LostReason, 'pre-commit'>
        if (entry.commitSeq === null) {
          reason = failureReported ? 'read-stopped' : 'stopped-read'
        } else {
          const status = probeDurable(entry.commitSeq)
          if (status === 'lost') {
            reportStopFailure(entry.commitSeq, status)
            reason = 'durability-lost'
          } else if (status === 'durable') {
            reason = 'kept-stopped'
          } else if (typeof status === 'object') {
            reportStopFailure(entry.commitSeq, status)
            reason = 'unknown'
          } else {
            reason = failureReported ? 'unknown' : 'stopped-unconfirmed'
          }
        }
        entry.drop(reason)
        entry.log?.()
      }
    } finally {
      activeStep = undefined
      flushing = alreadyFlushing
    }
  }
  const gateCommit = (
    commitSeq: number | null,
    readSeq: number,
    stepNumber: number,
    prepared: {
      readonly release: () => void
      readonly drop: (reason: Exclude<LostReason, 'pre-commit'>) => void
      readonly flushStopAll: () => void
    },
    emitLog: (() => void) | undefined,
    stopAll: boolean,
  ): 'wait' | 'advance' | { readonly error: unknown } | undefined => {
    if (!durability) {
      prepared.release()
      emitLog?.()
      return undefined
    }
    if (stopAll) {
      flushStopAllGate()
      activeStep = stepNumber
      prepared.flushStopAll()
      emitLog?.()
      return undefined
    }
    const barrier = commitSeq ?? readSeq
    const status = probeDurable(barrier)
    if (status === 'durable' && gated.length === 0) {
      prepared.release()
      emitLog?.()
      return undefined
    }
    gated.push({
      kind: 'step',
      stepNumber,
      commitSeq,
      readSeq,
      release: prepared.release,
      drop: prepared.drop,
      ...(emitLog ? { log: emitLog } : {}),
    })
    return typeof status === 'object' ? status : status === 'lost' ? 'advance' : 'wait'
  }
  const prepareCommit = (
    told: typeof logging,
  ): {
    readonly check: () => void
    readonly release: () => void
    readonly drop: (reason: Exclude<LostReason, 'pre-commit'>) => void
    readonly flushStopAll: () => void
  } => {
    let committedRefs: string[] | undefined
    let deltas: Array<readonly [string, unknown | undefined]> | undefined
    let pendingNotify:
      | {
          readonly refs: string[]
          readonly which: Record<string, readonly string[]>
          readonly where: Record<string, Changes>
        }
      | undefined
    if (changed.size) {
      const refs = [...changed]
      committedRefs = refs
      changed.clear()
      if (durability) deltas = []
      for (const ref of refs) {
        const before = restarted.has(ref) ? (latest.get(ref) as { at?: string; data: Plain } | undefined) : undefined
        const top = running.get(ref)
        if (top) {
          const after = valueOf(top) as { at?: string; data: Plain }
          latest.set(ref, after)
          deltas?.push([ref, after])
          if (before) diffRestarted(ref, before, after)
        } else {
          latest.delete(ref)
          deltas?.push([ref, undefined])
        }
      }
      restarted.clear()
      const which = dict([...fields].map(([ref, touched]) => [ref, [...touched]] as const))
      fields.clear()
      const where = dict(places)
      places.clear()
      pendingNotify = { refs, which, where }
      if (told)
        told.changed = dict(
          refs.map(
            (ref) =>
              [
                ref,
                {
                  fields: which[ref] ?? [],
                  moved: where[ref]?.moved ?? false,
                  pending: where[ref]?.pending ?? false,
                  armed: where[ref]?.armed ?? false,
                  at: (latest.get(ref) as { at?: string } | undefined)?.at ?? '',
                },
              ] as const,
          ),
        )
    }
    const now = leaving.splice(0)
    const applyDeltas = (): void => {
      if (!deltas) return
      for (const [ref, snap] of deltas) {
        if (snap === undefined) committed.delete(ref)
        else committed.set(ref, snap)
      }
    }
    return {
      check: () => {
        if (host.invariants && committedRefs) checkInvariants(committedRefs)
      },
      release: () => {
        applyDeltas()
        for (const leave of now) {
          safely('what leaves at the commit', leave)
          recordSent(told, leave.said)
        }
        if (pendingNotify) {
          const { refs, which, where } = pendingNotify
          for (const listener of [...listeners]) safely('a subscriber', () => listener(refs, which, where))
        }
      },
      drop: (reason) => {
        if (told) {
          told.status = 'lost'
          told.lostReason = reason
        }
        for (const leave of now) {
          if (!leave.lost) continue
          safely('what leaves at the commit', () => leave.lost!(reason))
          recordSent(told, leave.said, true)
        }
      },
      flushStopAll: () => {
        const refs = [...committed.keys()]
        committed.clear()
        for (const leave of now) {
          safely('what leaves as it stops', leave)
          recordSent(told, leave.said)
        }
        if (refs.length > 0)
          for (const listener of [...listeners]) safely('a subscriber', () => listener(refs, dict(), dict()))
      },
    }
  }

  /**
   * Why work is no longer taken, if it is not: the system stopped after a step's transaction failed, or has taken every
   * step it may. A stop is not work, and is not asked.
   */
  const refusing = (): string | undefined => {
    if (broken) return STOPPED
    if (host.limit !== undefined && steps >= host.limit) {
      if (!spent) {
        spent = true
        defect(`${called} took ${host.limit} steps and takes no more: something leads to something else without end`)
      }
      return LIMIT_REACHED
    }
    return undefined
  }
  /** One step: something from outside, then everything it caused inside, then the commit. */
  const step = (first: () => void, stopping = false, stopAll = false): void => {
    stepping = true
    const log = host.log
    // Whether everything was handled. A throw before that is the kernel's own; one after is `transact` failing.
    let handled = false
    let told: typeof logging
    let lostFlush: (() => void) | undefined
    let prepared:
      | {
          readonly check: () => void
          readonly release: () => void
          readonly drop: (reason: Exclude<LostReason, 'pre-commit'>) => void
          readonly flushStopAll: () => void
        }
      | undefined
    let commitSeq: number | null = null
    let readSeq = 0
    let stepCommitted = false
    const all = (): void => {
      first()
      let count = 0
      let halted = false
      for (;;) {
        for (; inside.any; count++) {
          const item = inside.shift()
          if (count < RUNAWAY) {
            handle(item)
            continue
          }
          // What it had done is committed, so that the states can be read and the report says where they got to.
          halted = true
          defect(
            `a step was halted after ${RUNAWAY} things, at ${'ref' in item ? item.ref : item.kind}: something tells something else without end`,
            'ref' in item ? item.ref : undefined,
          )
          if (told) told.status = 'halted'
          if (item.kind === 'ask')
            safely('answering an ask that will not be taken', () => item.question.end(refusal('unavailable', HALTED)))
          drainDirtyPools()
          turnAway(inside.drain(), HALTED)
          turnAway(held.splice(0), HALTED)
          break
        }
        // What runs is matched to the data once everything sent so far is handled, and not in between. So which
        // states run depends on the data the step leaves and not on the way it got there: a key taken out and put
        // back is a key that stayed, whether one handler did both or two did one each.
        matchStale()
        if (halted) {
          drainDirtyPools()
          turnAway(inside.drain(), HALTED)
          turnAway(held.splice(0), HALTED)
          break
        }
        drainDirtyPools()
        const ready = held.filter((item) => running.has(item.ref))
        if (!ready.length && !inside.any) break
        for (const item of ready) {
          held.splice(held.indexOf(item), 1)
          inside.push(item)
        }
      }
      // What is still waiting was sent to nothing that runs.
      settling = true
      try {
        for (const item of held.splice(0)) handle(item)
      } finally {
        settling = false
      }
      handled = true
    }
    try {
      if (host.clock) {
        if (stopping) {
          try {
            stepNow = readNow()
          } catch {
            stepNow = lastNow
          }
        } else stepNow = readNow()
      }
      steps++
      activeStep = logged + 1
      told = log
        ? {
            ...(stepNow === undefined ? {} : { now: stepNow }),
            handled: [],
            changed: dict(),
            sent: [],
            status: 'committed',
          }
        : undefined
      logging = told
      // The step is one unit: its rows are kept as `transact` returns, and only then does anything leave.
      try {
        if (durability) {
          const receipt = durability.transactWithReceipt(all)
          commitSeq = receipt.seq
          readSeq = receipt.readSeq
        } else if (typeof host.transact === 'function') {
          host.transact(all)
        } else {
          all()
        }
      } catch (error) {
        // The kernel's own throw: not a step that ended any way a log says, and not logged. Its number is still its
        // own: a defect it reported names it, and the next step is not given it.
        if (!handled) {
          logged++
          told = undefined
          clearScratch()
          throw error
        }
        lostFlush = lost(error, told)
      }
      if (!lostFlush) {
        stepCommitted = true
        prepared = prepareCommit(told)
      }
    } finally {
      stepping = false
      stepNow = undefined
      hearing = undefined
      logging = undefined
      if (!lostFlush && !prepared) activeStep = undefined
    }
    flushing = true
    const number = ++logged
    const emitLog = log && told ? () => safely('the step log', () => log({ number, systemId, ...told! })) : undefined
    let gateOutcome: 'wait' | 'advance' | { readonly error: unknown } | undefined
    try {
      if (stepCommitted && host.afterTransact) safely('afterTransact', () => host.afterTransact!())
      if (lostFlush) {
        if (gated.length > 0) {
          gated.push({
            kind: 'lost-tail',
            stepNumber: number,
            flushStop: lostFlush,
            ...(emitLog ? { log: emitLog } : {}),
          })
          if (stopAll) flushStopAllGate()
        } else {
          lostFlush()
          emitLog?.()
        }
      } else if (prepared) {
        prepared.check()
        gateOutcome = gateCommit(commitSeq, readSeq, number, prepared, emitLog, stopAll)
      }
    } finally {
      activeStep = undefined
      flushing = false
    }
    if (gateOutcome === 'advance') advanceGate()
    else if (gateOutcome === 'wait') scheduleDurabilityWait()
    else if (typeof gateOutcome === 'object') failDurability(gateOutcome.error)
  }
  /**
   * Whether what a delivery belongs to is no longer held: the state no longer follows, awaits, has pending
   * or has armed it, or has begun it again, so that what is held under its name is another — or a queued poll
   * whose load already threw in `args`, whose polling stops with it.
   */
  const isStale = (item: Delivery): boolean => {
    const kept: ReadonlyMap<string, Live | Armed> =
      item.kind === 'view'
        ? item.of.following
        : item.kind === 'expired'
          ? item.of.armed
          : item.made
            ? item.of.pending
            : item.of.awaiting
    if (kept.get(item.id) !== item.live) return true
    if (item.kind !== 'poll' || !item.live.threw) return false
    item.live.threw = 'stopped'
    return true
  }
  const pump = (): void => {
    while (!stepping && !flushing && outside.any) {
      const next = outside.peek()
      // A delivery only ever arrives from outside a step, so this is where each has its turn: one that is stale by
      // then takes no step, is not logged, and counts for nothing against the limit.
      if (('live' in next && isStale(next)) || (next.kind === 'answer-done' && next.of.controller.signal.aborted)) {
        outside.shift()
        continue
      }
      if (next.kind === 'stop') {
        outside.shift()
        // A system that stopped after a step's transaction failed has ended every state already; only a whole-system
        // stop drains any still-gated tail waiting behind an unsettled durability barrier.
        if (!broken) step(next.fn, true, next.all ?? false)
        else if (next.all) flushStopAllGate()
        continue
      }
      // Nothing more is taken: an ask that was waiting to be is answered, or it would wait for good.
      const why = refusing()
      if (why !== undefined) {
        turnAway(inside.drain(), why)
        outside.shift()
        turnAway([next], why)
        continue
      }
      if (next.kind === 'run') {
        outside.shift()
        step(next.fn)
      } else {
        step(() => {
          outside.shift()
          handle(next)
        })
      }
    }
  }
  const run = (fn: () => void, stopping = false, stopAll = false): void => {
    if (stepping) {
      fn()
      return
    }
    outside.push(stopping ? { kind: 'stop', fn, ...(stopAll ? { all: true as const } : {}) } : { kind: 'run', fn })
    pump()
  }
  const arrive = (item: Item): void => {
    handOver()
    outside.push(item)
    pump()
  }
  /** What is queued within a step is handled in it. Queued outside one, it is led to by the step that began what queued it. */
  const enqueue = (item: Item, since?: number): void => {
    if (stepping) inside.push(item)
    else {
      item.since = since
      arrive(item)
    }
  }

  const port: System['port'] = {
    tell: (to, event, how) =>
      arrive({
        kind: 'event',
        ref: to,
        event: event as AnyEvent,
        across: true,
        ...(how?.origin ? { origin: how.origin } : {}),
      }),
    ask: (to, name, args, progress, done, how) => {
      const gone = new AbortController()
      const question = new Question((outcome, replyHow) => done(outcome as PortOutcome, replyHow))
      arrive({
        kind: 'ask',
        ref: to,
        name,
        args: args as object,
        question,
        progress: (update, progressHow) => progress(update, progressHow),
        gone: gone.signal,
        across: true,
        ...(how?.origin ? { origin: how.origin } : {}),
      })
      return (cancelHow) => {
        if (gone.signal.aborted) return
        if (cancelHow?.origin) cancelOriginOf.set(question, cancelHow.origin)
        gone.abort(new Error('Whoever asked has gone'))
      }
    },
    follow: (feature, view, args, updated, failed) => {
      if (!host.views) {
        failed({ kind: 'unavailable', message: `${called} runs no views` })
        return { stop: () => {}, [Symbol.dispose]: () => {} }
      }
      const running = host.views(feature, view, args as object, (update) => updated(update))
      const following: Following = typeof running === 'function' ? { stop: () => running() } : running
      let stopped = false
      const stop = (stopHow?: PortSending): void => {
        if (stopped) return
        stopped = true
        safely('stopping a view', () => callWithHow(following.stop.bind(following), stopHow))
      }
      return {
        stop,
        [Symbol.dispose]: () => {
          stop()
        },
        ...(following.caughtUp ? { caughtUp: following.caughtUp.bind(following) } : {}),
      }
    },
  }

  const self: System = {
    port,
    start: (ref, made, ...entering) => {
      if (broken) throw new Error(`${called} cannot start ${ref}: ${STOPPED}`)
      if (host.limit !== undefined && steps >= host.limit)
        throw new Error(`${called} cannot start ${ref}: ${LIMIT_REACHED}`)
      if (running.has(ref) || starting.has(ref)) throw new Error(`${called} already has a running state named ${ref}`)
      const def = made.def as LooseDef
      const initial = entering[0] as Plain | undefined
      const check = cannotBegin(def, initial)
      if (check.problem !== undefined)
        throw new Error(`${ref} ${check.problem}`, check.error !== undefined ? { cause: check.error } : undefined)
      starting.add(ref)
      try {
        run(() => {
          starting.delete(ref)
          begin(ref, def, check.initials, check.polls, initial, undefined, made.resolve)
        })
      } catch (error) {
        starting.delete(ref)
        throw error
      }
      return { ref }
    },
    child: ((of: { ref: string }, name: string, key?: string) => ({
      ref: key === undefined ? `${of.ref}/${name}` : `${of.ref}/${name}/${key}`,
    })) as unknown as System['child'],
    send: (to, event) => arrive({ kind: 'event', ref: to.ref, event }),
    ask: (of, name, args, hears) => ask(of, name, args, undefined, hears as ((updates: unknown[]) => void) | undefined),
    read: (of) => committed.get(of.ref) as never,
    snapshot: () => dict(committed),
    subscribe: (listener) => {
      listeners.push(listener)
      return () => {
        const index = listeners.indexOf(listener)
        if (index >= 0) listeners.splice(index, 1)
      }
    },
    peer: ((name: string, peer: PeerPort | ((event: AnyEvent) => void)) => {
      const port: PeerPort = typeof peer === 'function' ? { tell: (_peer, event) => peer(event as AnyEvent) } : peer
      if (peers.has(name)) throw new Error(`${called} already has a peer named ${name}`)
      peers.set(name, port)
      return () => {
        if (peers.get(name) === port) peers.delete(name)
      }
    }) as System['peer'],
    attach: (port) => {
      if (host.side === 'backend') {
        down.add(port)
        return () => {
          down.delete(port)
        }
      }
      if (up) throw new Error(`${called} is already attached to a backend`)
      up = port
      if (!host.views && running.size && !broken)
        run(() => {
          for (const ref of running.keys()) stale.set(ref, 'all')
        })
      return () => {
        if (up !== port) return
        up = undefined
        if (host.views) return
        for (const top of running.values()) {
          for (let active: Active | undefined = top.root; active; active = active.inside) {
            for (const live of active.following.values()) live.stop()
            active.following.clear()
          }
        }
      }
    },
    idle: () => pending === 0 && !due && gated.length === 0 && !stepping && !flushing && !outside.any,
    stop: (of) => {
      if (of === undefined) {
        run(
          () => {
            for (const ref of [...running.keys()].reverse()) end(ref)
          },
          true,
          true,
        )
        return
      }
      const cannotStopChild = (starterRef: string): string =>
        `${called} cannot stop ${of.ref}: it was started by ${starterRef}; change its starter's data to stop it`
      const existing = running.get(of.ref)
      if (existing?.starter) throw new Error(cannotStopChild(existing.starter.ref))
      if (!existing && !outside.any) return
      run(() => {
        const top = running.get(of.ref)
        if (!top) return
        if (top.starter) {
          defect(cannotStopChild(top.starter.ref), of.ref)
          return
        }
        end(of.ref)
      }, true)
    },
    [Symbol.dispose]: () => {
      self.stop()
    },
  }
  return self as System<N>
}
