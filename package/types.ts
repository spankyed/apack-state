// What a program checks a state against, and reads a state's value as: a contract a state is held to both ways, and a
// value as it is read, which nothing writes.
import type { AnyEvent } from '../contract/index.ts'
import type { ArgsOf, Asks, AskShape, DeclaredArgs, NoArgs, Refused, State } from '../door/index.ts'

/** What `Matches<T, C>` holds a state to. Each part that is left out is held to nothing, but for `events` and `asks`. */
export interface StateContract {
  /** The events the state takes, every one of them and no other but those `allow` lets it. None where left out. */
  readonly events?: AnyEvent
  /** The asks it answers, each with its arguments, answer, refusals and progress, and no other. None where left out. */
  readonly asks?: Asks
  /** Events it may take as well, and need not: what the host tells every state of its kind, for one. */
  readonly allow?: AnyEvent
  /** What it reports to the state that started it, every one and no other. Held only where it is said. */
  readonly reports?: AnyEvent
  /** The names of the fields whoever starts it must give, every one and no other. Held only where it is said. */
  readonly given?: string
}

type IsAny<T> = 0 extends 1 & T ? true : false
/** Whether two types are each the other: neither `any` unless both are, and each assignable to the other. */
type Same<X, Y> =
  IsAny<X> extends true
    ? IsAny<Y>
    : IsAny<Y> extends true
      ? false
      : [X] extends [Y]
        ? [Y] extends [X]
          ? true
          : false
        : false

/** Whether a state's type says nothing: its shape, what it is given, its events or its asks are any of each. */
type Untyped<S, E extends AnyEvent, A extends Asks> =
  IsAny<S> extends true
    ? true
    : IsAny<S extends { readonly given: infer G } ? G : never> extends true
      ? true
      : IsAny<E> extends true
        ? true
        : IsAny<A> extends true
          ? true
          : string extends E['type']
            ? true
            : string extends keyof A
              ? true
              : false

/** An ask's refusals by kind, with what each carries, whether it named its kinds or said what each carries. */
type RefusalsOf<Q> = Q extends { readonly refuses: infer R }
  ? [R] extends [string]
    ? { readonly [K in R]: Record<never, never> }
    : R
  : Record<never, never>
type ProgressOf<Q> = Q extends { readonly progress: infer P } ? P : never

/** What is wrong with one ask the state and the contract both have, or `never`. */
type AskMismatch<K extends string, Q extends AskShape, CQ extends AskShape> =
  | (Same<ArgsOf<Q>, ArgsOf<CQ>> extends true ? never : `state ask "${K}" args do not match the contract`)
  | (Same<Q['answer'], CQ['answer']> extends true ? never : `state ask "${K}" answer does not match the contract`)
  | (Same<RefusalsOf<Q>, RefusalsOf<CQ>> extends true ? never : `state ask "${K}" refuses do not match the contract`)
  | (Same<ProgressOf<Q>, ProgressOf<CQ>> extends true ? never : `state ask "${K}" progress does not match the contract`)

/**
 * Each ask of a table, the state's or the contract's, whose arguments are declared `undefined` or `void` alone, said
 * with the fix: an ask that takes nothing declares none.
 */
type ArgsUndeclared<Whose extends string, A> = {
  [K in keyof A & string]: DeclaredArgs<A[K]> extends Refused<string> ? `${Whose} ask "${K}": ${NoArgs}` : never
}[keyof A & string]

/** What is wrong with the events a state takes, held to `CE` and allowed `Allow` as well. */
type EventMismatch<E extends AnyEvent, CE extends AnyEvent, Allow extends AnyEvent> =
  | (Exclude<CE['type'], E['type']> extends infer M extends string
      ? [M] extends [never]
        ? never
        : `state is missing contract event "${M}"`
      : never)
  | (Exclude<E['type'], (CE | Allow)['type']> extends infer X extends string
      ? [X] extends [never]
        ? never
        : `state accepts unexpected event "${X}"`
      : never)
  | {
      [K in E['type'] & (CE | Allow)['type']]: Same<
        Extract<E, { readonly type: K }>,
        Extract<K extends CE['type'] ? CE : Allow, { readonly type: K }>
      > extends true
        ? never
        : `state event "${K}" payload does not match the contract`
    }[E['type'] & (CE | Allow)['type']]

/** What is wrong with the asks a state answers, held to `CA`. */
type AsksMismatch<A extends Asks, CA extends Asks> =
  | (Exclude<keyof CA & string, keyof A & string> extends infer M extends string
      ? [M] extends [never]
        ? never
        : `state is missing contract ask "${M}"`
      : never)
  | (Exclude<keyof A & string, keyof CA & string> extends infer X extends string
      ? [X] extends [never]
        ? never
        : `state answers unexpected ask "${X}"`
      : never)
  | { [K in keyof A & keyof CA & string]: AskMismatch<K, A[K], CA[K]> }[keyof A & keyof CA & string]

/** What is wrong with what a state reports, held to `CR`. */
type ReportsMismatch<S, CR extends AnyEvent> = (
  S extends { readonly reports: infer R extends AnyEvent } ? R : never
) extends infer R extends AnyEvent
  ? | (Exclude<CR['type'], R['type']> extends infer M extends string
        ? [M] extends [never]
          ? never
          : `state is missing contract report "${M}"`
        : never)
    | (Exclude<R['type'], CR['type']> extends infer X extends string
        ? [X] extends [never]
          ? never
          : `state declares unexpected report "${X}"`
        : never)
    | {
        [K in R['type'] & CR['type']]: Same<
          Extract<R, { readonly type: K }>,
          Extract<CR, { readonly type: K }>
        > extends true
          ? never
          : `state report "${K}" payload does not match the contract`
      }[R['type'] & CR['type']]
  : never

/** What is wrong with the fields a state must be given, held to `CG`. */
type GivenMismatch<S, CG extends string> = (
  S extends { readonly given: infer G } ? keyof G & string : never
) extends infer G extends string
  ? | (Exclude<CG, G> extends infer M extends string
        ? [M] extends [never]
          ? never
          : `state is missing contract given field "${M}"`
        : never)
    | (Exclude<G, CG> extends infer X extends string
        ? [X] extends [never]
          ? never
          : `state requires unexpected given field "${X}"`
        : never)
  : never

/** A part of a contract, or `D` where it is left out. */
type Part<C, K extends keyof StateContract, D> = K extends keyof C ? Exclude<C[K], undefined> : D

/** Whether any part a contract says is `any`. */
type AnyPart<C> = true extends { [K in keyof C]: IsAny<C[K]> }[keyof C] ? true : false

/** What is wrong with one state held to `C`, or `never`. */
type Mismatch<S, E extends AnyEvent, A extends Asks, C extends StateContract> =
  | EventMismatch<E, Part<C, 'events', never>, Part<C, 'allow', never>>
  | AsksMismatch<A, Part<C, 'asks', Record<never, never>>>
  | ArgsUndeclared<'state', A>
  | ArgsUndeclared<'contract', Part<C, 'asks', Record<never, never>>>
  | ('reports' extends keyof C ? ReportsMismatch<S, Part<C, 'reports', never>> : never)
  | ('given' extends keyof C ? GivenMismatch<S, Part<C, 'given', never>> : never)

/**
 * Whether the state `T` is what the contract `C` says, both ways: `true` where it is, and where it is not, a sentence
 * for each thing that differs, naming it. It takes every event `events` names and no other but those `allow` lets
 * it, with the same fields; answers every ask `asks` names and no other, with the same arguments, answer, refusals
 * and progress; and, where the contract says, reports what `reports` names and must be given what `given` names. An
 * ask of either whose arguments are `undefined` or `void` alone is said with the fix, to declare none. A union of
 * states is each held to it. What is no state, a state that takes any event or answers any ask, and a
 * contract that is `any` are each said to be so, and are never `true`.
 */
export type Matches<T, C extends StateContract> =
  IsAny<C> extends true
    ? 'contract is untyped (any)'
    : [C] extends [never]
      ? 'contract is untyped (never)'
      : AnyPart<C> extends true
        ? 'contract is untyped (any)'
        : IsAny<T> extends true
          ? 'value is not a State'
          : [T] extends [never]
            ? 'value is not a State'
            : T extends State<infer S, infer E, infer A, unknown>
              ? Untyped<S, E, A> extends true
                ? 'state is untyped (AnyState or any events/asks)'
                : [Mismatch<S, E, A, C>] extends [never]
                  ? true
                  : Mismatch<S, E, A, C>
              : 'value is not a State'
