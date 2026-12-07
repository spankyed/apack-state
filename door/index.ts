// The typed door: a definition written against the shape of its data, its events and its asks, checked by the
// compiler and handed on as the contract's plain definition. Nothing here is known to a kernel: what the types
// refuse is refused before there is anything to run.
import {
  type Answered,
  type AnyEvent,
  answered as answeredPlain,
  define,
  type Def,
  type given,
  type Peer,
  type Prepared,
  prepared as preparedPlain,
  type Refusal,
  type Time,
  type Value,
  type HoldScope,
  type WorkFailure,
  type WorkScope,
} from '../contract/index.ts'

// ---- What a definition is written against ----

/** One ask: what it is given, what it answers, and the kinds it may refuse as. */
export interface AskShape {
  readonly args: unknown
  readonly answer: unknown
  readonly refuses?: string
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
type EachBelow<T> = { [K in keyof T]: Flat<Given<T[K]> & GivenBelow<T[K]>> }[keyof T]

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

type Flat<T> = { readonly [K in keyof T]: T[K] }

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

/** The change a handler of the state at `H` may return. */
export type Next<R, H extends string> =
  | { readonly at?: undefined; readonly data: Partial<Flat<DataAt<R, H>>> }
  | {
      [P in Paths<R>]: keyof Needed<R, P, H> extends never
        ? { readonly at: P; readonly data?: Partial<Flat<DataAt<R, P>>> }
        : { readonly at: P; readonly data: Flat<Needed<R, P, H>> & Partial<Flat<DataAt<R, P>>> }
    }[Paths<R>]

// ---- What a handler is given ----

export interface Scope<R, H extends string, E extends AnyEvent, I extends AnyEvent> {
  readonly ref: string
  readonly at: string
  readonly data: Flat<DataAt<R, H>>
  readonly now: Time
  /** Queues an event for this state, handled in this step once the handler has returned. */
  readonly raise: (event: E | I) => void
  readonly tell: (to: string | Peer, event: AnyEvent) => void
  readonly arm: (name: string, ms?: number) => void
  readonly disarm: (name: string) => void
  /** Hands the state that started this one an event: one its shape says it reports. */
  readonly report: (event: Reported<R>) => void
  /** The address of a state declared under `starts` on this state or one above it. */
  readonly child: (name: string, key?: string) => string
  /** Launches a read declared under `loads` again, once this step has handled everything. */
  readonly reload: (name: string, key?: string) => void
}

/** The scope of a handler of something declared under `follows` or `loads`: its key, where it has an `each`. */
export type Keyed<
  R,
  H extends string,
  E extends AnyEvent,
  I extends AnyEvent,
  Key extends string | undefined = string | undefined,
> = Scope<R, H, E, I> & {
  readonly key: Key
}

/** What a state of the shape `S` reports to the state that started it. */
type Reported<S> = S extends { readonly reports: infer P extends AnyEvent } ? P : never

export interface AnswerScope<
  R,
  H extends string,
  E extends AnyEvent,
  I extends AnyEvent,
  Q extends AskShape,
> extends Scope<R, H, E, I> {
  readonly refuse: (
    kind: Q extends { readonly refuses: infer K extends string } ? K : never,
    message: string,
    data?: Readonly<Record<string, unknown>>,
  ) => Refusal
}

declare const TYPED: unique symbol

/** An answer given at once, with the change that goes with it. */
export type AnsweredWith<T, N> = Answered & { readonly [TYPED]?: readonly [T, N] }
/** What `prepare` hands its work, with the change that goes with it. */
export type PreparedWith<In, N> = Prepared & { readonly [TYPED]?: readonly [In, N] }

/** Answers at once: with a value, or with a refusal that is kept beside the change. */
export const answered = <T, N = undefined>(answer: T & Settled<T>, next?: N): AnsweredWith<T, N> =>
  answeredPlain(answer, next as never) as AnsweredWith<T, N>

/** What `prepare` hands its work, with a change to make as it launches. */
export const prepared = <In, N = undefined>(input: In & Settled<In>, next?: N): PreparedWith<In, N> =>
  preparedPlain(input, next as never) as PreparedWith<In, N>

/** What work gave, or how it failed. */
export type Outcome<Out> =
  | { readonly ok: true; readonly value: Out }
  | { readonly ok: false; readonly failure: WorkFailure }

type Ends<R, H extends string, Q extends AskShape> =
  | Settled<Q['answer']>
  | Refusal
  | AnsweredWith<Settled<Q['answer']> | Refusal, Next<R, H> | undefined>

/** What work is given beside its input: a signal, a way to report `P`, and a way to ask a state of its system. */
export interface WorkGiven<P> {
  readonly signal: WorkScope['signal']
  readonly progress: (update: P) => void
  readonly ask: WorkScope['ask']
}

/**
 * Work: a value in and a value out. It is given a signal, a way to report progress and a way to ask, and nothing of
 * its state. Work that is given no type of progress can report none.
 */
export type Work<In, Out, P = never> = (input: In, scope: WorkGiven<P>) => Out | PromiseLike<Out>

declare const BUILT: unique symbol
/**
 * An entry made by the builder its table is given, so that its work's types are those of one call. Only a builder
 * makes one: the mark is a key nothing outside this file can write.
 */
export interface Built<Kind extends string> {
  readonly [BUILT]: Kind
}

interface Phases<R, H extends string, E extends AnyEvent, I extends AnyEvent, Q extends AskShape, In, Out> {
  /** A step: it may refuse, answer at once, or say what the work is given and change its state. */
  readonly prepare?: (
    args: Q['args'],
    scope: AnswerScope<R, H, E, I, Q>,
  ) =>
    | Settled<In>
    | PreparedWith<In, Next<R, H> | undefined>
    | AnsweredWith<Settled<Q['answer']> | Refusal, Next<R, H> | undefined>
  /** What it reports is for whoever asked, and is what the ask says its progress is. */
  readonly work: Work<In, Out, Q extends { readonly progress: infer P } ? P : never>
  /** A step of its own, run while the answering state is active. */
  readonly done: (
    outcome: Outcome<Out>,
    scope: AnswerScope<R, H, E, I, Q> & { readonly args: Q['args'] },
  ) => Ends<R, H, Q>
}

type AnswerBuilder<R, H extends string, E extends AnyEvent, A extends Asks, I extends AnyEvent> = <
  K extends keyof A & string,
  In = A[K]['args'],
  Out = unknown,
>(
  name: K,
  phases: Phases<R, H, E, I, A[K], In, Out>,
) => Built<`answer ${K}`>

type AnswerTable<R, H extends string, E extends AnyEvent, A extends Asks, I extends AnyEvent> = {
  readonly [K in keyof A & string]?:
    | ((args: A[K]['args'], scope: AnswerScope<R, H, E, I, A[K]>) => Ends<R, H, A[K]>)
    | Built<`answer ${K}`>
}

type Step<R, H extends string, E extends AnyEvent, I extends AnyEvent> = (scope: Scope<R, H, E, I>) => Next<R, H> | void

type HoldBuilder<R, H extends string, E extends AnyEvent, I extends AnyEvent> = <In = undefined, Held = unknown>(hold: {
  /** A part of a step: what it makes of the data is what acquiring is given. */
  readonly args?: (data: Flat<DataAt<R, H>>) => Settled<In>
  /** Work, given also a way for what it holds to report an event to its state. */
  readonly acquire: (
    input: In,
    scope: Omit<HoldScope, 'report'> & { readonly report: (event: E | I) => void },
  ) => Held | PromiseLike<Held>
  readonly release: (held: Held) => unknown
  readonly acquired?: Step<R, H, E, I>
  readonly failed?: (failure: WorkFailure, scope: Scope<R, H, E, I>) => Next<R, H> | void
}) => Built<'hold'>

type OwnBuilder<R, H extends string, E extends AnyEvent, I extends AnyEvent, Kind extends 'write' | 'run'> = <
  In = undefined,
  Out = unknown,
>(
  own: {
    /** A part of a step: what it makes of the data is what the work is given. */
    readonly args?: (data: Flat<DataAt<R, H>>) => Settled<In>
    /** What it reports is what the shape of its state says its work's progress is. */
    readonly work: Work<In, Out, Reports<At<R, H>>>
    /** A step for each update the work reports, in the order it reported them and before its `done`. */
    readonly progress?: (update: Reports<At<R, H>>, scope: Scope<R, H, E, I>) => Next<R, H> | void
  } & (Kind extends 'write'
    ? { readonly done: (outcome: Outcome<Out>, scope: Scope<R, H, E, I>) => Next<R, H> | void }
    : { readonly done?: (outcome: Outcome<Out>, scope: Scope<R, H, E, I>) => Next<R, H> | void }),
) => Built<Kind>

/** What an `args` gives: what is asked for, or `null`, `undefined` or `false` to ask for nothing under that key. */
type Asked<T> = Settled<T> | null | undefined | false

/** What `starts`, `follows` and `loads` share: the fields of this state or one above it that they are asked from. */
interface From<R, H extends string> {
  /** Without it, it is asked once, when the state is entered. */
  readonly from?: readonly (keyof DataAt<R, H> & string)[]
}

/** The keys an `each` gives: a list of text, there when it returns. */
type Keys = readonly string[] & { readonly then?: NotCalled }

/** Declared once for each key its `each` gives, and handed that key. */
interface Each<R, H extends string> extends From<R, H> {
  readonly each: (data: Flat<DataAt<R, H>>) => Keys
}

/** Declared once, with no key. */
interface Once<R, H extends string> extends From<R, H> {
  readonly each?: undefined
}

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
  R,
  H extends string,
  I extends AnyEvent,
  CS extends Shape,
  CE extends AnyEvent,
  CA extends Asks,
  Key,
  Gives,
> = {
  readonly state: [Reported<CS>] extends [I] ? State<CS, CE, CA> : never
} & (keyof Entering<CS> extends never
  ? { readonly args?: (data: Flat<DataAt<R, H>>, key: Key) => Gives & Only<Gives, None> }
  : { readonly args: (data: Flat<DataAt<R, H>>, key: Key) => Gives & Only<Gives, Entering<CS>> })

interface StartBuilder<R, H extends string, I extends AnyEvent> {
  <CS extends Shape, CE extends AnyEvent, CA extends Asks, Gives extends Asked<Flat<Entering<CS>>>>(
    start: Each<R, H> & Start<R, H, I, CS, CE, CA, string, Gives>,
  ): Built<'start'>
  <CS extends Shape, CE extends AnyEvent, CA extends Asks, Gives extends Asked<Flat<Entering<CS>>>>(
    start: Once<R, H> & Start<R, H, I, CS, CE, CA, undefined, Gives>,
  ): Built<'start'>
}

interface Follow<
  R,
  H extends string,
  E extends AnyEvent,
  I extends AnyEvent,
  Key extends string | undefined,
  Args,
  Rows,
> {
  readonly args?: (data: Flat<DataAt<R, H>>, key: Key) => Asked<Args>
  readonly feature: string
  readonly view: string
  /** A step for the rows the runtime has, each time it has them. */
  readonly updated: (rows: Rows, scope: Keyed<R, H, E, I, Key>) => Next<R, H> | void
}

interface FollowBuilder<R, H extends string, E extends AnyEvent, I extends AnyEvent> {
  <Args = undefined, Rows = unknown>(follow: Each<R, H> & Follow<R, H, E, I, string, Args, Rows>): Built<'follow'>
  <Args = undefined, Rows = unknown>(follow: Once<R, H> & Follow<R, H, E, I, undefined, Args, Rows>): Built<'follow'>
}

interface Load<
  R,
  H extends string,
  E extends AnyEvent,
  I extends AnyEvent,
  Key extends string | undefined,
  In,
  Out,
  P,
> {
  readonly args?: (data: Flat<DataAt<R, H>>, key: Key) => Asked<In>
  readonly work: Work<In, Out, P>
  readonly done: (outcome: Outcome<Out>, scope: Keyed<R, H, E, I, Key>) => Next<R, H> | void
  readonly progress?: (update: P, scope: Keyed<R, H, E, I, Key>) => Next<R, H> | void
}

interface LoadBuilder<R, H extends string, E extends AnyEvent, I extends AnyEvent> {
  <In = undefined, Out = unknown, P = never>(load: Each<R, H> & Load<R, H, E, I, string, In, Out, P>): Built<'load'>
  <In = undefined, Out = unknown, P = never>(load: Once<R, H> & Load<R, H, E, I, undefined, In, Out, P>): Built<'load'>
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
            ? Names<S> | ((data: Flat<DataAt<R, H>>) => Names<S>)
            : One<First, Names<S>>
          : never
        : Names<S> | ((data: Flat<DataAt<R, H>>) => Names<S>)
      readonly states: { readonly [K in keyof T & string]: Typed<R, Join<H, K>, T[K], E, A, I> }
    }
  : { readonly initial?: undefined; readonly states?: undefined }

/** The definition of the state at `H` under the root `R`, checked against their shapes. */
export type Typed<R, H extends string, S, E extends AnyEvent, A extends Asks, I extends AnyEvent> = DataKey<S> &
  StatesKey<R, H, S, E, A, I> & {
    readonly on?: {
      readonly [T in E['type']]?: (
        event: Extract<E, { readonly type: T }>,
        scope: Scope<R, H, E, I>,
      ) => Next<R, H> | void
    }
    /** Handlers of what this state raised itself. */
    readonly internal?: {
      readonly [T in I['type']]?: (
        event: Extract<I, { readonly type: T }>,
        scope: Scope<R, H, E, I>,
      ) => Next<R, H> | void
    }
    readonly answers?:
      | AnswerTable<R, H, E, A, I>
      | ((answer: AnswerBuilder<R, H, E, A, I>) => AnswerTable<R, H, E, A, I>)
    /** Names kept, unhandled, while this state is active. */
    readonly postpones?: readonly (E['type'] | (keyof A & string))[]
    readonly arms?: Readonly<
      Record<
        string,
        { readonly after?: number; readonly whenArmed?: 'restart' | 'ignore'; readonly expired: Step<R, H, E, I> }
      >
    >
    readonly holds?: (hold: HoldBuilder<R, H, E, I>) => Readonly<Record<string, Built<'hold'>>>
    readonly write?: (write: OwnBuilder<R, H, E, I, 'write'>) => Built<'write'>
    readonly run?: (run: OwnBuilder<R, H, E, I, 'run'>) => Built<'run'>
    /** States this one starts, by name. */
    readonly starts?: (start: StartBuilder<R, H, I>) => Readonly<Record<string, Built<'start'>>>
    /** Views of the store this one follows, by name. */
    readonly follows?: (follow: FollowBuilder<R, H, E, I>) => Readonly<Record<string, Built<'follow'>>>
    /** Standing reads, by name. */
    readonly loads?: (load: LoadBuilder<R, H, E, I>) => Readonly<Record<string, Built<'load'>>>
    readonly setup?: (scope: Scope<R, H, E, I>) => undefined
    readonly invariants?: Readonly<Record<string, (value: Value) => boolean | string>>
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

/** The contract's definition of a typed one: each table a builder made is built, and the rest is as written. */
const plain = (typed: Readonly<Record<string, unknown>>): Def => {
  const def: Record<string, unknown> = { ...typed }
  if (typeof typed['answers'] === 'function') def['answers'] = (typed['answers'] as (build: unknown) => unknown)(named)
  for (const key of ['holds', 'write', 'run', 'starts', 'follows', 'loads']) {
    if (typeof typed[key] === 'function') def[key] = (typed[key] as (build: unknown) => unknown)(same)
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
  (def: Typed<S, '', S, E, A, I>): State<S, E, A> =>
    define(plain(def as Readonly<Record<string, unknown>>)) as State<S, E, A>
