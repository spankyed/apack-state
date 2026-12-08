// The typed door: a definition written against the shape of its data, its events and its asks, checked by the
// compiler and handed on as the contract's plain definition. Nothing here is known to a kernel: what the types
// refuse is refused before there is anything to run.
import {
  type Answered,
  type AnswerScope as AnswerScopePlain,
  type AskFailure,
  type AnyEvent,
  answered as answeredPlain,
  type Awaits,
  define,
  type Def,
  type Exit,
  type given,
  isAnswered,
  isAwaits,
  type Peer,
  type Prepared,
  prepared as preparedPlain,
  type Refusal,
  type StepScope,
  type Time,
  type Value,
  type Work as PlainWork,
  type WorkFailure,
  type WorkScope,
} from '../contract/index.ts'
import {
  standing,
  type ArgsGiven,
  type StartGiven,
  type Asking,
  type KeyOf,
  type KeysField,
  type Nameable,
  type Unwritten,
} from './from.ts'
import type { Givable, Read } from './read.ts'
import type { Unshadowed } from './shadow.ts'

export type { Read } from './read.ts'
export type { Refused } from './shadow.ts'

// ---- What a definition is written against ----

/** One ask: what it is given, what it answers, and the kinds it may refuse as. */
export interface AskShape {
  readonly args: unknown
  readonly answer: unknown
  /** The kinds it may refuse as: their names, or each with the fields a refusal of that kind carries. */
  readonly refuses?: string | Readonly<Record<string, object>>
  /** What its work may report to whoever asked, while it runs. An ask that names none reports nothing. */
  readonly progress?: unknown
}
export type Asks = Readonly<Record<string, AskShape>>

/**
 * The shape of a state: the fields it starts with a value for, the fields whoever enters it must give, the states
 * inside it, and the one of them it starts in where that is always the same one.
 */
export interface Shape {
  readonly data?: object
  readonly given?: object
  readonly states?: Readonly<Record<string, Shape>>
  /** The state it starts in. A shape that names it is held to it, and a move into it gives that state's fields only. */
  readonly initial?: string
  /** What its own work, a `write` or a `run`, reports while it runs. A state that names none has work that reports nothing. */
  readonly progress?: unknown
  /** What it reports to the state that started it. A state that names none reports nothing. */
  readonly reports?: AnyEvent
}

type None = Record<never, never>

// ---- What a state can reach ----

/**
 * What a state can reach by name: the states of its own system, which it tells and its work asks; the peers of its
 * system, which it tells and, where one says what it answers, its work asks; and the views it follows, by feature
 * and then by name.
 */
export interface Net {
  readonly here: Readonly<Record<string, { readonly events: AnyEvent; readonly asks?: Asks }>>
  readonly peers?: Readonly<Record<string, { readonly events: AnyEvent; readonly asks?: Asks }>>
  readonly views: Readonly<Record<string, Readonly<Record<string, { readonly args: unknown; readonly rows: unknown }>>>>
}

declare const NET: unique symbol
/** A root shape that says what its states can reach. One that does not is held to nothing: any name, any event. */
type In<S, N extends Net> = S & { readonly [NET]?: N }
type NetOf<R> = R extends { readonly [NET]?: infer N extends Net } ? N : never

declare const STARTED: unique symbol
declare const SHOWN: unique symbol
/**
 * A state another started, as `child` gives it in a net: its address, held apart from a name. Text is always a
 * name, whoever is handed it, and this is always an address. `V` is what reading it gives where it runs: a value of
 * the state started, as its shape says where that is known.
 */
export interface Started<V = Value> {
  readonly started: string
  readonly [STARTED]: true
  readonly [SHOWN]?: V
}

/** What `read` gives of what it is handed where something runs there: a started state's value, or any value. */
export type ReadOf<T> = T extends { readonly [SHOWN]?: infer V } ? V : Value

/**
 * `K` where it is one name. One of several is refused: the event would be held to what any of them takes, and the
 * state told is only one of them.
 */
type Single<K> = [K] extends [Meet<K>] ? K : never

/** Tells a state of this system or a peer of it an event. Nobody waits. */
type Tell<N extends Net> = [N] extends [never]
  ? (to: string | Peer, event: AnyEvent) => void
  : {
      <K extends keyof N['here'] & string>(to: Single<K>, event: Read<N['here'][K]['events']>): void
      <K extends keyof N['peers'] & string>(
        to: { readonly peer: Single<K> },
        event: Read<NonNullable<N['peers']>[K]['events']>,
      ): void
      /** A state this one started takes what its definition says, which its address does not carry. */
      (to: Started<unknown>, event: AnyEvent): void
    }

type AsksOf<N extends Net, K extends keyof N['here']> = N['here'][K] extends { readonly asks: infer A extends Asks }
  ? A
  : None
/** An ask of a table of them, as the shape it is. */
type Shaped<Q> = Q extends AskShape ? Q : never
type AsksOfPeer<N extends Net, K extends keyof N['peers']> = N['peers'][K] extends {
  readonly asks: infer A extends Asks
}
  ? A
  : None

/**
 * What work watches to learn it was dropped: an `AbortSignal` where the program is compiled against one, as it is
 * wherever it runs, and what every signal has where it is not.
 */
export type Dropped = typeof globalThis extends { readonly AbortSignal: { readonly prototype: infer S } }
  ? S
  : WorkScope['signal']

/** An ask's refusals by kind, with what each carries: nothing, where only the kinds were named. */
type Refusals<Q> = Q extends { readonly refuses: infer R }
  ? [R] extends [string]
    ? { readonly [K in R]: None }
    : R
  : None
type Refuses<Q> = keyof Refusals<Q> & string
/** What `refuse` is given beside the kind and the message: the fields that kind carries, where it carries any. */
type RefusalData<D> = [keyof D] extends [never] ? [] : None extends D ? [data?: D] : [data: D]

/**
 * How an ask ends that nothing answered: its handler or its work `failed`; the work that asked ended, so it was
 * `abandoned`; nothing answers under that name, so it is `unavailable`; whoever asked has `gone`; or its system
 * stopped before it was answered, `unconfirmed`, or `lost` what it was built on.
 */
export type Unanswered = 'failed' | 'abandoned' | 'unavailable' | 'gone' | 'unconfirmed' | 'lost'

/** Why an ask of `Q` has no answer: a refusal of a kind it declares, with what that kind carries, or none came. */
export type AskFailed<Q extends AskShape = AskShape> =
  | {
      readonly [K in Refuses<Q>]: { readonly kind: K; readonly message: string } & Readonly<Refusals<Q>[K]>
    }[Refuses<Q>]
  | (AskFailure & { readonly kind: Unanswered })

/** How an ask ends for whoever made it: its answer, or why there is none. */
export type AskEnded<Q extends AskShape> =
  | { readonly ok: true; readonly value: Q['answer'] }
  | { readonly ok: false; readonly failure: AskFailed<Q> }

/**
 * Asks a state of this system, a peer of it, or a state its own started. The ask is given up when the work that
 * made it ends or is dropped.
 */
type Ask<N extends Net> = [N] extends [never]
  ? WorkScope['ask']
  : {
      <K extends keyof N['here'] & string, Q extends keyof AsksOf<N, K> & string>(
        to: Single<K>,
        name: Q,
        args: Read<Shaped<AsksOf<N, K>[Q]>['args']>,
        progress?: (this: void, updates: readonly ProgressOf<AsksOf<N, K>[Q]>[]) => void,
      ): PromiseLike<AskEnded<Shaped<AsksOf<N, K>[Q]>>>
      <K extends keyof N['peers'] & string, Q extends keyof AsksOfPeer<N, K> & string>(
        to: { readonly peer: Single<K> },
        name: Q,
        args: Read<Shaped<AsksOfPeer<N, K>[Q]>['args']>,
        progress?: (this: void, updates: readonly ProgressOf<AsksOfPeer<N, K>[Q]>[]) => void,
      ): PromiseLike<AskEnded<Shaped<AsksOfPeer<N, K>[Q]>>>
      /**
       * A state this one started answers what its definition says, which its address does not carry: its answer is
       * unknown, and it may refuse as any kind.
       */
      (
        to: Started<unknown>,
        name: string,
        args: unknown,
        progress?: (updates: readonly unknown[]) => void,
      ): PromiseLike<
        { readonly ok: true; readonly value: unknown } | { readonly ok: false; readonly failure: AskFailure }
      >
    }
type Own<S> = (S extends { readonly data: infer D } ? D : None) & Given<S>
/** The fields a state must be given. Each is given, so one its shape writes with a `?` is read as written without. */
type Given<S> = S extends { readonly given: infer G } ? Required<G> : None
type Sub<S, K> = S extends { readonly states: infer T } ? (K extends keyof T ? T[K] : never) : never
type Names<S> = S extends { readonly states: infer T } ? keyof T & string : never
type Join<H extends string, K extends string> = H extends '' ? K : `${H}.${K}`

/** Every state under `S`, as the path to it. */
export type Paths<S> = S extends { readonly states: infer T }
  ? { [K in keyof T & string]: K | `${K}.${Paths<T[K]>}` }[keyof T & string]
  : never

/** The fields of the states on the path `P` under `S`, `S`'s own included. */
export type DataAt<S, P extends string> = Own<S> &
  (P extends '' ? None : P extends `${infer K}.${infer Rest}` ? DataAt<Sub<S, K>, Rest> : DataAt<Sub<S, P>, ''>)

/** What must be given to enter every state on `P` below `S`. */
type GivenAlong<S, P extends string> = P extends ''
  ? None
  : P extends `${infer K}.${infer Rest}`
    ? Given<Sub<S, K>> & GivenAlong<Sub<S, K>, Rest>
    : Given<Sub<S, P>>

/**
 * What a handler of the state at `H` must give to move to `P`: the fields marked as given of every state the move
 * enters. A state the two paths share is not entered, but for the last of `P`, which is entered again.
 */
type Entered<S, P extends string, H extends string> = P extends `${infer K}.${infer Rest}`
  ? H extends `${K}.${infer Below}`
    ? Entered<Sub<S, K>, Rest, Below>
    : H extends K
      ? GivenAlong<Sub<S, K>, Rest>
      : GivenAlong<S, P>
  : GivenAlong<S, P>

/**
 * `F` where it is one of `Names` and no other: the one state a shape says it starts in. A shape that says one of
 * several says nothing a move could rely on, and is read as one that names none.
 */
type One<F, Names> = [F] extends [never] ? never : [F] extends [Meet<F>] ? (F extends Names ? F : never) : never

type Meet<U> = (U extends unknown ? (each: U) => void : never) extends (all: infer I) => void ? I : never

/** What a move cannot give: the fields of a state whose shape does not say which of its states it starts in. */
export interface Unsaid {
  readonly 'the shape does not say which state this one starts in, and they are given different fields': never
}

/** What each state under `S` must be given to be the one entered, as one of a union. */
type EachBelow<T> = { [K in keyof T]: Given<T[K]> & GivenBelow<T[K]> }[keyof T]

/** The fields every state under `S` is given, where they are all given the same, and what cannot be given where not. */
type Agreed<U> = [U] extends [Meet<U>] ? Meet<U> : Unsaid

/**
 * What must be given for the states entered below `S`. Entering a state enters its initial child, and that one's.
 * Where a shape names its initial state, that is the child entered and its fields are what is asked for. Where it
 * does not, any child may be the one, and a state is given the fields of the states entered and no other: so the
 * children must all be given the same fields, and those are what is asked for. Where they are not, nothing a move
 * could give is right for each of them, and the move names the child, or the shape names the one it starts in.
 */
type GivenBelow<S> = S extends { readonly states: infer T }
  ? keyof T extends never
    ? None
    : S extends { readonly initial: infer First }
      ? [One<First, keyof T>] extends [never]
        ? Agreed<EachBelow<T>>
        : Given<T[One<First, keyof T>]> & GivenBelow<T[One<First, keyof T>]>
      : Agreed<EachBelow<T>>
  : None

/** The state at the path `P` under `S`. */
type At<S, P extends string> = P extends '' ? S : P extends `${infer K}.${infer Rest}` ? At<Sub<S, K>, Rest> : Sub<S, P>

/** What a move to `P` by a handler of the state at `H` must give: for the states on the way and for those below. */
type Needed<S, P extends string, H extends string> = Entered<S, P, H> & GivenBelow<At<S, P>>

/** What the own work of the state `S` reports. */
type Reports<S> = S extends { readonly progress: infer P } ? P : never

type Plain = null | undefined | void | string | number | boolean | bigint | symbol
/** What a field named `then` may hold in a value a step gives: anything but a function, which `await` would call. */
type NotCalled = Plain | (object & { readonly call?: never; readonly apply?: never; readonly bind?: never })
/** Any value that is not a promise: a step gives what it gives when it returns. A field named `then` is data. */
type NotThenable = Plain | (object & { readonly then?: NotCalled })
/**
 * `T` without what could be awaited. Where `T` takes any value, what is left is every value but a thenable, so a
 * step declared to give `unknown` is still refused a promise.
 */
export type Settled<T> = 0 extends 1 & T
  ? NotThenable
  : unknown extends T
    ? NotThenable
    : T extends Plain
      ? T
      : T & { readonly then?: NotCalled }

/**
 * The change a handler of the state at `H` may return. A field may be given what was read from data as it is, since
 * a change is a new value and not a write into the old one.
 */
export type Next<R, H extends string> =
  | { readonly at?: undefined; readonly data: Partial<Givable<DataAt<R, H>>> }
  | {
      [P in Paths<R>]: keyof Needed<R, P, H> extends never
        ? { readonly at: P; readonly data?: Partial<Givable<DataAt<R, P>>> }
        : { readonly at: P; readonly data: Givable<Needed<R, P, H>> & Partial<Givable<DataAt<R, P>>> }
    }[Paths<R>]

// ---- What a handler is given ----

export interface Scope<R, H extends string, E extends AnyEvent, I extends AnyEvent> {
  readonly ref: string
  readonly at: string
  /** The fields of the states on its path, frozen through: nothing of them is written, at any depth. */
  readonly data: Read<DataAt<R, H>>
  /** The running state as a reader sees it, as the handler was given it, frozen through as its data is. */
  readonly snapshot: { readonly at: string; readonly data: Read<DataAt<R, H>> }
  readonly now: Time
  /**
   * The running state, or one running under its address as `child` gives it, as the step has it now: `undefined`
   * where nothing runs there.
   */
  readonly read: <T extends string | Started<unknown>>(ref: T) => Read<ReadOf<T>> | undefined
  /**
   * Runs `fn` when this handler's state is left, in the step that leaves it: a step, which gives nothing back and
   * waits for nothing. A handler that fails takes it back.
   */
  readonly onExit: (fn: (this: void, scope: Scope<R, H, E, I>) => undefined) => void
  /** Queues an event for this state, handled in this step once the handler has returned. */
  readonly raise: (event: Read<E | I>) => void
  readonly tell: Tell<NetOf<R>>
  readonly arm: (name: string, ms?: number) => void
  readonly disarm: (name: string) => void
  /** Hands the state that started this one an event: one its shape says it reports. */
  readonly report: (event: Read<Reported<R>>) => void
  /** The address of a state declared under `starts` on this state or one above it. */
  readonly child: (name: string, key?: string) => [NetOf<R>] extends [never] ? string : Started
  /** Launches a read declared under `loads` again, once this step has handled everything. */
  readonly reload: (name: string, key?: string) => void
}

/**
 * The scope of a handler of something declared under `follows` or `loads`: its key, where it has an `each`. One
 * declared once has no key to read.
 */
export type Keyed<
  R,
  H extends string,
  E extends AnyEvent,
  I extends AnyEvent,
  Key extends string | undefined = string | undefined,
> = Scope<R, H, E, I> & ([Key] extends [undefined] ? {} : { readonly key: Key })

/** What a state of the shape `S` reports to the state that started it. */
type Reported<S> = S extends { readonly reports: infer P extends AnyEvent } ? P : never

export interface AnswerScope<
  R,
  H extends string,
  E extends AnyEvent,
  I extends AnyEvent,
  Q extends AskShape,
  K extends string = string,
> extends Scope<R, H, E, I> {
  readonly refuse: <F extends Refuses<Q>>(kind: F, message: string, ...data: RefusalData<Refusals<Q>[F]>) => Refusal
  /** Answers once work has settled: with what it gives, or with what `then` makes of it in a step of its own. */
  readonly awaits: Awaiter<R, H, E, I, Q, K>
  /**
   * Answers with the answer of the same ask, by name and args, of a state or a peer that answers it as this one
   * does: within this ask's answer, refusing only as it may.
   */
  readonly forward: Forward<NetOf<R>, K, Q>
}

declare const AWAITING: unique symbol
/**
 * An answer that waits for work, for an ask of the shape `Q`: one that answers within `Q`'s answer and refuses only
 * as `Q` may. Only an answer scope's `awaits` and `forward` make one.
 */
export type Awaiting<Q extends AskShape> = Awaits & {
  readonly [AWAITING]: readonly [answer: Q['answer'], refuses: Refuses<Q>]
}

/** What the work of an ask may report to whoever asked: what the ask declares, and nothing where it declares none. */
type ProgressOf<Q> = Q extends { readonly progress: infer P } ? P : never

interface Awaiter<R, H extends string, E extends AnyEvent, I extends AnyEvent, Q extends AskShape, K extends string> {
  /** What the work gives is the answer, and a failure of it answers `failed` where `failed` is not given. */
  (
    work: (this: void, scope: WorkGiven<ProgressOf<Q>, NetOf<R>>) => Answer<Q> | PromiseLike<Answer<Q>>,
    then?: undefined,
    failed?: (this: void, failure: WorkFailure, scope: AnswerScope<R, H, E, I, Q, K>) => Ends<R, H, Q>,
  ): Awaiting<Q>
  /** `then` makes the answer of what the work gives, and may await more work. */
  <Out>(
    work: (this: void, scope: WorkGiven<ProgressOf<Q>, NetOf<R>>) => Out | PromiseLike<Out>,
    then: (this: void, value: Out, scope: AnswerScope<R, H, E, I, Q, K>) => Ends<R, H, Q>,
    failed?: (this: void, failure: WorkFailure, scope: AnswerScope<R, H, E, I, Q, K>) => Ends<R, H, Q>,
  ): Awaiting<Q>
}

/**
 * Whether an ask `K` of a table `A` may answer for one of the shape `Q`: it takes `Q`'s args, answers within `Q`'s
 * answer, refuses only as `Q` may and reports only what `Q` may, since what it reports is reported as `Q`'s.
 * `unknown` where it may, `never` where it may not.
 */
type Fits<A, K extends string, Q extends AskShape> = K extends keyof A
  ? [Q['args']] extends [Shaped<A[K]>['args']]
    ? [Shaped<A[K]>['answer']] extends [Q['answer']]
      ? [Refuses<Shaped<A[K]>>] extends [Refuses<Q>]
        ? [ProgressOf<Shaped<A[K]>>] extends [ProgressOf<Q>]
          ? unknown
          : never
        : never
      : never
    : never
  : never

type Forward<N extends Net, K extends string, Q extends AskShape> = [N] extends [never]
  ? (to: string | Peer) => Awaiting<Q>
  : {
      /** A state this one started answers what its definition says, which its address does not carry. */
      (to: Started<unknown>): Awaiting<Q>
      <T extends keyof N['peers'] & string>(to: {
        readonly peer: Single<T> & Fits<AsksOfPeer<N, T>, K, Q>
      }): Awaiting<Q>
      <T extends keyof N['here'] & string>(to: Single<T> & Fits<AsksOf<N, T>, K, Q>): Awaiting<Q>
    }

declare const TYPED: unique symbol

/** An answer given at once, with the change that goes with it. */
export type AnsweredWith<T, N> = Answered & { readonly [TYPED]?: readonly [T, N] }
/** What `prepare` hands its work, with the change that goes with it. */
export type PreparedWith<In, N> = Prepared & { readonly [TYPED]?: readonly [In, N] }

/**
 * Answers at once: with a value, or with a refusal that is kept beside the change. Given no change, it is typed as
 * coming with none, and not with whatever change the place it is returned to would take.
 */
export const answered: {
  <T>(answer: T & Settled<T>): AnsweredWith<T, undefined>
  <T, N>(answer: T & Settled<T>, next: N): AnsweredWith<T, N>
} = (answer: unknown, next?: unknown) => answeredPlain(answer as never, next as never) as never

/**
 * What `prepare` hands its work, with a change to make as it launches. Given no change, it is typed as coming with
 * none, as `answered` is.
 */
export const prepared: {
  <In>(input: In & Settled<In>): PreparedWith<In, undefined>
  <In, N>(input: In & Settled<In>, next: N): PreparedWith<In, N>
} = (input: unknown, next?: unknown) => preparedPlain(input as never, next as never) as never

/** What work gave, or how it failed. */
export type Outcome<Out> =
  | { readonly ok: true; readonly value: Out }
  | { readonly ok: false; readonly failure: WorkFailure }

/** An ask's answer as a step gives it: what it declares, or that as it was read from data. */
type Answer<Q extends AskShape> = Settled<Q['answer'] | Read<Q['answer']>>

type Ends<R, H extends string, Q extends AskShape> =
  | Answer<Q>
  | Refusal
  | Awaiting<Q>
  | AnsweredWith<Answer<Q> | Refusal | Awaiting<Q>, Next<R, H> | undefined>

/**
 * What work is given beside its input: a signal, a way to ask a state of its system, and a way to report `P` where
 * it has a type of progress. Where it has none, `progress` is nothing to call, and work is called without one.
 */
export type WorkGiven<P, N extends Net = never> = {
  readonly signal: Dropped
  readonly ask: Ask<N>
  /** Work written for one net is work of that net: what it may ask is not what another's may. */
  readonly [NET]?: (net: N) => N
} & ([P] extends [never]
  ? { readonly progress?: undefined }
  : {
      /** What it reports may be what it read from data, as it is. */
      readonly progress: (update: P | Read<P>) => void
    })

/**
 * Work: a value in and a value out. It is given a signal, a way to report progress and a way to ask, and nothing of
 * its state. Work that is given no type of progress can report none.
 */
export type Work<In, Out, P = never, N extends Net = never> = (
  this: void,
  input: In,
  scope: WorkGiven<P, N>,
) => Out | PromiseLike<Out>

declare const BUILT: unique symbol
/**
 * An entry made by the builder its table is given, so that its work's types are those of one call. Only a builder
 * makes one: the mark is a key nothing outside this file can write.
 */
export interface Built<Kind extends string> {
  readonly [BUILT]: Kind
}

declare const FOR: unique symbol
/**
 * An entry a builder made for one state, carrying what it was typed against: the root's shape, the state's path, its
 * events and the ask. An entry made for one state is no entry of another, whose data and scope its steps were not
 * written for.
 */
export interface BuiltFor<Kind extends string, Against> extends Built<Kind> {
  readonly [FOR]: (against: Against) => Against
}

/**
 * What prepare hands its work, of all it may return: what it awaits, or answers beside a change, is the answer's and
 * no input. `never` where that is all it returns, since the work then never runs.
 */
type Handed<In> = In extends Awaits | Answered ? never : In

interface Phases<
  R,
  H extends string,
  E extends AnyEvent,
  I extends AnyEvent,
  Q extends AskShape,
  K extends string,
  In,
  Out,
> {
  /** A step: it may refuse, answer at once, await work instead, or say what the work is given and change its state. */
  readonly prepare?: (
    this: void,
    args: Q['args'],
    scope: AnswerScope<R, H, E, I, Q, K>,
  ) =>
    | Settled<Handed<In>>
    | PreparedWith<In, Next<R, H> | undefined>
    | Awaiting<Q>
    | AnsweredWith<Answer<Q> | Refusal | Awaiting<Q>, Next<R, H> | undefined>
  /** What it reports is for whoever asked, and is what the ask says its progress is. */
  readonly work: Work<Handed<In>, Out, Q extends { readonly progress: infer P } ? P : never, NetOf<R>>
  /** A step of its own, run while the answering state is active. */
  readonly done: (
    this: void,
    outcome: Outcome<Out>,
    scope: AnswerScope<R, H, E, I, Q, K> & { readonly args: Q['args'] },
  ) => Ends<R, H, Q>
}

/** A two-phase answer the builder made, for the state at `H` under `R` alone. */
type TwoPhase<
  R,
  H extends string,
  E extends AnyEvent,
  A extends Asks,
  I extends AnyEvent,
  K extends keyof A & string,
> = BuiltFor<`answer ${K}`, readonly [R, H, E, I, A[K]]>

type AnswerBuilder<R, H extends string, E extends AnyEvent, A extends Asks, I extends AnyEvent> = <
  K extends keyof A & string,
  In = A[K]['args'],
  Out = unknown,
>(
  name: K,
  phases: Phases<R, H, E, I, A[K], K, In, Out>,
) => TwoPhase<R, H, E, A, I, K>

type Answerer<R, H extends string, E extends AnyEvent, I extends AnyEvent, Q extends AskShape, K extends string> = (
  this: void,
  args: Q['args'],
  scope: AnswerScope<R, H, E, I, Q, K>,
) => Ends<R, H, Q>

/** Answers written as they are: each a step, and none what a builder made, which is had only through the builder. */
type AnswerTable<R, H extends string, E extends AnyEvent, A extends Asks, I extends AnyEvent> = {
  readonly [K in keyof A & string]?: Answerer<R, H, E, I, A[K], K>
}

/** Answers written through the builder: a step, or a two-phase answer it made for this state. */
type BuiltAnswers<R, H extends string, E extends AnyEvent, A extends Asks, I extends AnyEvent> = {
  readonly [K in keyof A & string]?: Answerer<R, H, E, I, A[K], K> | TwoPhase<R, H, E, A, I, K>
}

type Step<R, H extends string, E extends AnyEvent, I extends AnyEvent> = (
  this: void,
  scope: Scope<R, H, E, I>,
) => Next<R, H> | void

type HoldBuilder<R, H extends string, E extends AnyEvent, I extends AnyEvent> = <In = undefined, Held = unknown>(hold: {
  /** A part of a step: what it makes of the data is what acquiring is given. */
  readonly args?: (this: void, data: Read<DataAt<R, H>>) => Settled<In>
  /** Work, given also a way for what it holds to report an event to its state. */
  readonly acquire: (
    this: void,
    input: In,
    scope: { readonly signal: Dropped; readonly report: (event: Read<E | I>) => void },
  ) => Held | PromiseLike<Held>
  readonly release: (this: void, held: Held) => unknown
  readonly acquired?: Step<R, H, E, I>
  readonly failed?: (this: void, failure: WorkFailure, scope: Scope<R, H, E, I>) => Next<R, H> | void
}) => Built<'hold'>

type OwnBuilder<R, H extends string, E extends AnyEvent, I extends AnyEvent, Kind extends 'write' | 'run'> = <
  In = undefined,
  Out = unknown,
>(
  own: {
    /** A part of a step: what it makes of the data is what the work is given. */
    readonly args?: (this: void, data: Read<DataAt<R, H>>) => Settled<In>
    /** What it reports is what the shape of its state says its work's progress is. */
    readonly work: Work<In, Out, Reports<At<R, H>>, NetOf<R>>
    /** A step for each update the work reports, in the order it reported them and before its `done`. */
    readonly progress?: (this: void, update: Reports<At<R, H>>, scope: Scope<R, H, E, I>) => Next<R, H> | void
  } & (Kind extends 'write'
    ? { readonly done: (this: void, outcome: Outcome<Out>, scope: Scope<R, H, E, I>) => Next<R, H> | void }
    : { readonly done?: (this: void, outcome: Outcome<Out>, scope: Scope<R, H, E, I>) => Next<R, H> | void }),
) => Built<Kind>

/** What an `args` gives: what is asked for, or `null`, `undefined` or `false` to ask for nothing under that key. */
type Asked<T> = Settled<T> | null | undefined | false

/** What must be given to start a state of the shape `S`: its own given fields, and those of the states it enters. */
type Entering<S> = Given<S> & GivenBelow<S>

/**
 * `T` where it gives the fields `W` and no other, or asks for nothing: a table with a field more, a list, a promise
 * and a value that is no table at all are each nothing a state is started with.
 */
type Only<T, W> = T extends null | undefined | false
  ? T
  : T extends object
    ? Exclude<keyof T, keyof W> extends never
      ? T
      : never
    : never

/**
 * A state this one starts, which is one `state` made. `args` gives the fields its shape marks as given, its own and
 * those of the states it starts in, and is needed where it marks any. What it reports is handled by this state as an
 * event of its own, so its shape may report only what this state raises.
 */
type Start<
  I extends AnyEvent,
  CS extends Shape,
  CE extends AnyEvent,
  CA extends Asks,
  Given extends unknown[],
  Gives,
> = {
  readonly state: [Reported<CS>] extends [I] ? State<CS, CE, CA> : never
} & (keyof Entering<CS> extends never
  ? { readonly args?: (this: void, ...given: Given) => Gives & Only<Gives, None> }
  : { readonly args: (this: void, ...given: Given) => Gives & Only<Gives, Entering<CS>> })

/**
 * Each of `starts`, `follows` and `loads` takes, after its own, the fields given outright as `K`, the field it is
 * declared for each key of as `Many`, and what its `from` was written as.
 */
interface StartBuilder<R, H extends string, I extends AnyEvent> {
  <
    CS extends Shape,
    CE extends AnyEvent,
    CA extends Asks,
    Gives extends Asked<Givable<Entering<CS>>>,
    K extends keyof DataAt<R, H> & string = never,
    Many extends KeysField<DataAt<R, H>> | undefined = undefined,
    From extends Nameable<DataAt<R, H>, K, Many> | undefined = Unwritten<K, Many>,
  >(
    start: Asking<From, Many> & Start<I, CS, CE, CA, StartGiven<DataAt<R, H>, Many>, Gives>,
  ): Built<'start'>
}

interface Follow<R, H extends string, E extends AnyEvent, I extends AnyEvent, From, Many, Args, Rows> {
  readonly args?: (this: void, ...given: ArgsGiven<DataAt<R, H>, From, Many>) => Asked<Args>
  readonly feature: string
  readonly view: string
  /** A step for the rows the runtime has, each time it has them. */
  readonly updated: (this: void, rows: Rows, scope: Keyed<R, H, E, I, KeyOf<Many>>) => Next<R, H> | void
}

interface FollowBuilder<R, H extends string, E extends AnyEvent, I extends AnyEvent> {
  <
    Args = undefined,
    Rows = unknown,
    K extends keyof DataAt<R, H> & string = never,
    Many extends KeysField<DataAt<R, H>> | undefined = undefined,
    From extends Nameable<DataAt<R, H>, K, Many> | undefined = Unwritten<K, Many>,
  >(
    follow: Asking<From, Many> & Follow<R, H, E, I, From, Many, Args, Rows>,
  ): Built<'follow'>
}

interface Load<R, H extends string, E extends AnyEvent, I extends AnyEvent, From, Many, In, Out, P> {
  readonly args?: (this: void, ...given: ArgsGiven<DataAt<R, H>, From, Many>) => Asked<In>
  readonly work: Work<In, Out, P, NetOf<R>>
  readonly done: (this: void, outcome: Outcome<Out>, scope: Keyed<R, H, E, I, KeyOf<Many>>) => Next<R, H> | void
  readonly progress?: (this: void, update: P, scope: Keyed<R, H, E, I, KeyOf<Many>>) => Next<R, H> | void
}

/** A view the net names: what it is given and the rows it has are the net's to say. */
type NetFollow<R, H extends string, E extends AnyEvent, I extends AnyEvent, From, Many, F, W, V> = {
  readonly feature: F
  readonly view: W
  /** A step for the rows the runtime has, each time it has them. */
  readonly updated: (
    this: void,
    rows: V extends { readonly rows: infer Rows } ? Rows : never,
    scope: Keyed<R, H, E, I, KeyOf<Many>>,
  ) => Next<R, H> | void
} & (V extends { readonly args: infer Args }
  ? undefined extends Args
    ? { readonly args?: (this: void, ...given: ArgsGiven<DataAt<R, H>, From, Many>) => Asked<Args | Read<Args>> }
    : { readonly args: (this: void, ...given: ArgsGiven<DataAt<R, H>, From, Many>) => Asked<Args | Read<Args>> }
  : never)

interface NetFollowBuilder<R, H extends string, E extends AnyEvent, I extends AnyEvent, V extends Net['views']> {
  <
    F extends keyof V & string,
    W extends keyof V[F] & string,
    K extends keyof DataAt<R, H> & string = never,
    Many extends KeysField<DataAt<R, H>> | undefined = undefined,
    From extends Nameable<DataAt<R, H>, K, Many> | undefined = Unwritten<K, Many>,
  >(
    follow: Asking<From, Many> & NetFollow<R, H, E, I, From, Many, F, W, V[F][W]>,
  ): Built<'follow'>
}

interface LoadBuilder<R, H extends string, E extends AnyEvent, I extends AnyEvent> {
  <
    In = undefined,
    Out = unknown,
    P = never,
    K extends keyof DataAt<R, H> & string = never,
    Many extends KeysField<DataAt<R, H>> | undefined = undefined,
    From extends Nameable<DataAt<R, H>, K, Many> | undefined = Unwritten<K, Many>,
  >(
    load: Asking<From, Many> & Load<R, H, E, I, From, Many, In, Out, P>,
  ): Built<'load'>
}

// ---- A definition ----

type DataKey<S> = keyof Own<S> extends never
  ? { readonly data?: undefined }
  : {
      /** Each field's value on entry, or `given` for one that whoever enters must give. */
      readonly data: { readonly [K in keyof Own<S>]: K extends keyof Given<S> ? typeof given : Own<S>[K] }
    }

type StatesKey<R, H extends string, S, E extends AnyEvent, A extends Asks, I extends AnyEvent> = S extends {
  readonly states: infer T
}
  ? {
      /** Where the shape names one state, that one. A shape that names a state it does not have defines nothing. */
      readonly initial: S extends { readonly initial: infer First }
        ? [First] extends [Names<S>]
          ? [One<First, Names<S>>] extends [never]
            ? Names<S> | ((this: void, data: Read<DataAt<R, H>>) => Names<S>)
            : One<First, Names<S>>
          : never
        : Names<S> | ((this: void, data: Read<DataAt<R, H>>) => Names<S>)
      readonly states: { readonly [K in keyof T & string]: Typed<R, Join<H, K>, T[K], E, A, I> }
    }
  : { readonly initial?: undefined; readonly states?: undefined }

/** The paths under `S` of the states with none inside them: where a state that is active may be. */
type Leaves<S> = {
  [K in Names<S>]: [Names<Sub<S, K>>] extends [never] ? K : `${K}.${Leaves<Sub<S, K>>}`
}[Names<S>]

/** Where a state is while the state at `H` is active: at `H`, or at a state inside it. */
type Within<R, H extends string> = [Names<At<R, H>>] extends [never]
  ? H
  : H extends ''
    ? Leaves<R>
    : `${H}.${Leaves<At<R, H>>}`

/**
 * What an invariant of the state at `H` reads: the value of its run while that state is active, so where it is is a
 * path at or inside `H`, and its data the fields of the states on that path, frozen through.
 */
export type Seen<R, H extends string> = {
  [P in Within<R, H>]: { readonly at: P; readonly data: Read<DataAt<R, P>> }
}[Within<R, H>]

/** The definition of the state at `H` under the root `R`, checked against their shapes. */
export type Typed<R, H extends string, S, E extends AnyEvent, A extends Asks, I extends AnyEvent> = DataKey<S> &
  StatesKey<R, H, S, E, A, I> & {
    readonly on?: {
      readonly [T in E['type']]?: (
        this: void,
        event: Extract<E, { readonly type: T }>,
        scope: Scope<R, H, E, I>,
      ) => Next<R, H> | void
    }
    /** Handlers of what this state raised itself. */
    readonly internal?: {
      readonly [T in I['type']]?: (
        this: void,
        event: Extract<I, { readonly type: T }>,
        scope: Scope<R, H, E, I>,
      ) => Next<R, H> | void
    }
    readonly answers?:
      | AnswerTable<R, H, E, A, I>
      | ((this: void, answer: AnswerBuilder<R, H, E, A, I>) => BuiltAnswers<R, H, E, A, I>)
    /** Names kept, unhandled, while this state is active. */
    readonly postpones?: readonly (E['type'] | (keyof A & string))[]
    readonly arms?: Readonly<
      Record<
        string,
        { readonly after?: number; readonly whenArmed?: 'restart' | 'ignore'; readonly expired: Step<R, H, E, I> }
      >
    >
    readonly holds?: (this: void, hold: HoldBuilder<R, H, E, I>) => Readonly<Record<string, Built<'hold'>>>
    readonly write?: (this: void, write: OwnBuilder<R, H, E, I, 'write'>) => Built<'write'>
    readonly run?: (this: void, run: OwnBuilder<R, H, E, I, 'run'>) => Built<'run'>
    /** States this one starts, by name. */
    readonly starts?: (this: void, start: StartBuilder<R, H, I>) => Readonly<Record<string, Built<'start'>>>
    /** Views of the store this one follows, by name. */
    readonly follows?: (
      this: void,
      follow: [NetOf<R>] extends [never] ? FollowBuilder<R, H, E, I> : NetFollowBuilder<R, H, E, I, NetOf<R>['views']>,
    ) => Readonly<Record<string, Built<'follow'>>>
    /** Standing reads, by name. */
    readonly loads?: (this: void, load: LoadBuilder<R, H, E, I>) => Readonly<Record<string, Built<'load'>>>
    readonly setup?: (this: void, scope: Scope<R, H, E, I>) => undefined
    /** A step run as the state is left, in the step that leaves it: it gives nothing back and waits for nothing. */
    readonly exit?: (this: void, scope: Scope<R, H, E, I>) => undefined
    /** Read from each step that changed its run while this state is active, which they only observe. */
    readonly invariants?: Readonly<Record<string, (this: void, value: Seen<R, H>) => boolean | string>>
  }

/**
 * A definition a kernel starts, carrying what it was checked against. Only `state` makes one, so a state that is
 * started by another is one whose shape is known.
 */
export type State<S extends Shape, E extends AnyEvent, A extends Asks> = Def & {
  readonly [TYPED]: readonly [S, E, A]
}

const same = <T>(entry: T): T => entry
const named = <T>(_name: string, entry: T): T => entry

/** The tables a builder makes each entry of, and what the builder makes of what it is given. */
const BUILDERS: Readonly<Record<string, (entry: Readonly<Record<string, unknown>>) => unknown>> = {
  holds: same,
  write: same,
  run: same,
  starts: (entry) => standing(entry, 'whole'),
  follows: (entry) => standing(entry, 'named'),
  loads: (entry) => standing(entry, 'named'),
}

/** The contract's definition of a typed one: each table a builder made is built, and the rest is as written. */
const plain = (typed: Readonly<Record<string, unknown>>): Def => {
  const def: Record<string, unknown> = { ...typed }
  if (typeof typed['answers'] === 'function') def['answers'] = (typed['answers'] as (build: unknown) => unknown)(named)
  for (const [key, build] of Object.entries(BUILDERS)) {
    if (typeof typed[key] === 'function') def[key] = (typed[key] as (build: unknown) => unknown)(build)
  }
  const states = typed['states'] as Readonly<Record<string, Readonly<Record<string, unknown>>>> | undefined
  if (states !== undefined) {
    def['states'] = Object.fromEntries(Object.keys(states).map((name) => [name, plain(states[name] ?? {})]))
  }
  return def as Def
}

/**
 * Defines a state against the shape of its data `S`, the events it takes `E`, the asks it answers `A` and the
 * events it raises for itself `I`.
 */
export const state =
  <S extends Shape, E extends AnyEvent = never, A extends Asks = None, I extends AnyEvent = never>() =>
  (def: Typed<S, '', S, E, A, I> & Unshadowed<S>): State<S, E, A> =>
    define(plain(def as Readonly<Record<string, unknown>>)) as State<S, E, A>

// ---- A definition that says what it can reach ----

type Fn = (...given: unknown[]) => unknown
type Table = Readonly<Record<string, unknown>>

/** What `read` is handed, as the address it reads: the one a `Started` holds, and anything else as it is. */
const address = (to: unknown): string => {
  try {
    const started: unknown = (to as Readonly<Record<string, unknown>>)['started']
    return (typeof started === 'string' ? started : to) as never
  } catch {
    // What cannot be read, `null` and `undefined` among it, is the kernel's to refuse, in a scope that fails its
    // handler
    return to as never
  }
}

/**
 * Whom a handler in a net tells or its work asks, as each is to be handed on: a name resolved, a peer's name
 * resolved, and the address a `Started` holds. What is none of these is handed on as it is, to be refused as it
 * would be.
 */
const whom = (to: unknown, named: (name: string) => string): string | Peer => {
  if (typeof to === 'string') return named(to)
  if (to === null || to === undefined) return to as never
  /** One field, read once. What cannot be read is the kernel's to read, in a scope that fails its handler. */
  const read = (field: 'peer' | 'started'): { readonly value: unknown } | undefined => {
    try {
      return { value: (to as Readonly<Record<string, unknown>>)[field] }
    } catch {
      return undefined
    }
  }
  // A peer is read first, and one that is text is resolved whatever else is there to read
  const peer = read('peer')
  if (peer === undefined) return to as never
  if (typeof peer.value === 'string') return { peer: named(peer.value) }
  if (peer.value !== undefined) return to as never
  const started = read('started')
  // An address is text: what holds anything else is no address, and the kernel refuses it as it is
  return (typeof started?.value === 'string' ? started.value : to) as never
}

/**
 * The same definition, with every name a handler tells, every name its work asks and every feature it follows
 * handed through `resolve` first. What `child` gives is an address and no text, and is told as it is.
 */
const naming = (def: Def, resolve: (name: string) => string): Def => {
  /**
   * A handler whose scope is the argument at `at`, given a scope that resolves what it tells. One that answers has
   * what it awaits given the same: the work resolves whom it asks, and what runs when it settles is a handler too.
   */
  const step = (fn: unknown, at: number, answers = false): unknown => {
    if (typeof fn !== 'function') return fn
    return (...given: unknown[]): unknown => {
      const scope = given[at] as Pick<StepScope, 'tell' | 'child' | 'read' | 'onExit'> & Partial<AnswerScopePlain>
      // A name that is refused has failed the handler, whether or not the handler caught it
      let refused: { readonly error: unknown } | undefined
      const named = (name: string): string => {
        try {
          return resolve(name)
        } catch (error) {
          refused ??= { error }
          throw error
        }
      }
      given[at] = {
        ...scope,
        tell: (to: string | Peer | Pick<Started, 'started'>, event: AnyEvent) => scope.tell(whom(to, named), event),
        child: (name: string, key?: string) => Object.freeze({ started: scope.child(name, key) }),
        // Text read is an address, which no name is resolved to
        read: (to: unknown) => scope.read(address(to)),
        onExit: (exit: unknown) => scope.onExit(step(exit, 0) as Exit),
        ...forwarding(scope.forward, named),
      }
      const gave = (fn as Fn)(...given)
      if (refused !== undefined) throw refused.error
      return answers ? relay(gave) : gave
    }
  }
  /** What `forward` made: whom it asks is resolved already. */
  const forwarded = new WeakSet<Awaits>()
  /** An answer scope's `forward`, resolving whom it forwards to here, once: its work asks that as it is. */
  const forwarding = (
    forward: AnswerScopePlain['forward'] | undefined,
    named: (name: string) => string,
  ): { forward?: AnswerScopePlain['forward'] } =>
    forward === undefined
      ? {}
      : {
          forward: (to) => {
            const made = forward(whom(to, named))
            forwarded.add(made)
            return made
          },
        }
  /** What an answer awaits, with its work and what runs when it settles resolving names as the answer does. */
  const awaiting = (awaited: Awaits): Awaits =>
    Object.freeze({
      ...awaited,
      work: forwarded.has(awaited) ? awaited.work : (work(awaited.work) as PlainWork),
      onValue: step(awaited.onValue, 1, true) as Awaits['onValue'],
      onFailure: step(awaited.onFailure, 1, true) as Awaits['onFailure'],
    })
  /** What an answer gave, with what it awaits given names to resolve, bare or beside a change. */
  const relay = (gave: unknown): unknown => {
    if (isAwaits(gave)) return awaiting(gave)
    if (isAnswered(gave) && isAwaits(gave.answer)) return answeredPlain(awaiting(gave.answer), gave.next)
    return gave
  }
  /** Work, given a way to ask that resolves whom it asks. */
  const work = (fn: unknown): unknown => {
    if (typeof fn !== 'function') return fn
    return (input: unknown, scope: WorkScope): unknown => {
      // A name that is refused has failed the work, whether or not the work caught it, as it fails a handler
      let refused: { readonly error: unknown } | undefined
      const named = (name: string): string => {
        try {
          return resolve(name)
        } catch (error) {
          refused ??= { error }
          throw error
        }
      }
      const ask = (
        to: unknown,
        name: string,
        args: unknown,
        progress?: (updates: readonly unknown[]) => void,
      ): PromiseLike<unknown> => scope.ask(whom(to, named), name, args, progress)
      const failing = <T>(gave: T): T => {
        if (refused !== undefined) throw refused.error
        return gave
      }
      const gave = (fn as Fn)(input, { ...scope, ask })
      const later = gave !== null && typeof gave === 'object' && typeof (gave as Table)['then'] === 'function'
      // What work gave to be awaited is handed on with its failure, so that nothing it rejects with is left unheard
      return later ? (gave as PromiseLike<unknown>).then(failing) : failing(gave)
    }
  }
  /** Each entry of a table, with the handlers under `steps` given their scope at the place each names. */
  const each = (table: unknown, steps: Readonly<Record<string, number>>, more?: (entry: Table) => Table): unknown => {
    if (table === null || typeof table !== 'object') return table
    return Object.fromEntries(Object.entries(table as Table).map(([name, entry]) => [name, one(entry, steps, more)]))
  }
  const one = (
    entry: unknown,
    steps: Readonly<Record<string, number>>,
    more?: (entry: Table) => Table,
    answers = false,
  ): unknown => {
    if (entry === null || typeof entry !== 'object') return entry
    const made: Record<string, unknown> = { ...(entry as Table) }
    for (const [key, at] of Object.entries(steps)) if (key in made) made[key] = step(made[key], at, answers)
    if ('work' in made) made['work'] = work(made['work'])
    return more === undefined ? made : more(made)
  }
  const state = (typed: Table): Table => {
    const made: Record<string, unknown> = { ...typed }
    for (const key of ['on', 'internal']) {
      const table = typed[key]
      if (table !== null && typeof table === 'object') {
        made[key] = Object.fromEntries(Object.entries(table as Table).map(([type, fn]) => [type, step(fn, 1)]))
      }
    }
    const answers = typed['answers']
    if (answers !== null && typeof answers === 'object') {
      made['answers'] = Object.fromEntries(
        Object.entries(answers as Table).map(([name, entry]) => [
          name,
          typeof entry === 'function' ? step(entry, 1, true) : one(entry, { prepare: 1, done: 1 }, undefined, true),
        ]),
      )
    }
    made['arms'] = each(typed['arms'], { expired: 0 })
    made['holds'] = each(typed['holds'], { acquired: 0, failed: 1 })
    for (const key of ['write', 'run']) made[key] = one(typed[key], { progress: 1, done: 1 })
    made['follows'] = each(typed['follows'], { updated: 1 }, (follow) =>
      typeof follow['feature'] === 'string' ? { ...follow, feature: resolve(follow['feature']) } : follow,
    )
    made['loads'] = each(typed['loads'], { progress: 1, done: 1 })
    made['setup'] = step(typed['setup'], 0)
    made['exit'] = step(typed['exit'], 0)
    made['states'] = each(typed['states'], {}, state)
    for (const key of Object.keys(made)) if (made[key] === undefined && !(key in typed)) delete made[key]
    return made
  }
  return state(def as Table) as Def
}

/**
 * Defines states against what they can reach: `N` names the states of their system, its peers and the views they
 * may follow, and what a handler tells, what its work asks and what it follows are held to it. `resolve` makes the
 * name a definition writes the name its system knows, as where a pack writes its own features bare. It is called
 * with each name as it is used, and must give the same for the same.
 */
export const stateIn =
  <N extends Net>(resolve?: (name: string) => string) =>
  <S extends Shape, E extends AnyEvent = never, A extends Asks = None, I extends AnyEvent = never>() =>
  (def: Typed<In<S, N>, '', In<S, N>, E, A, I> & Unshadowed<S>): State<S, E, A> => {
    const made = plain(def as Readonly<Record<string, unknown>>)
    return define(naming(made, resolve ?? ((name) => name))) as State<S, E, A>
  }
