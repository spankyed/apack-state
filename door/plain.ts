// What a state keeps, takes and answers is plain data: nothing, a truth, a number, text, a list and an object of
// these. Where a shape, event or ask declares a Map, Set, Date, bytes, Error (exact type), RegExp, Promise, function
// or class instance with private members, the door refuses it, naming the kind.
import type { Refused } from './shadow.ts'

type Whole = string | number | bigint | boolean | symbol | null | undefined
type Bytes = ArrayBufferLike | ArrayBufferView

/** Strict type identity (not structural assignability), so plain records with `name`/`message`/`stack` are not confused with `Error`. */
type Exact<A, B> = (<V>() => V extends A ? 1 : 2) extends <V>() => V extends B ? 1 : 2 ? true : false

/** Whether `T` is one of `Seen`, by type identity, so recursive plain types stop cleanly without a shallow depth cap. */
type SeenIn<T, Seen> = [Seen] extends [never]
  ? false
  : [T] extends [Seen]
    ? true extends (Seen extends unknown ? Exact<T, Seen> : never)
      ? true
      : false
    : false

/** `true` where there are no non-plain kinds, and `never` where there are. */
type NoneOf<Bad> = [Bad] extends [never] ? true : never

/**
 * `Refusal` where a concrete non-plain kind is found, and `unknown` where none is found or where the type hangs on an
 * unresolved generic parameter (matching `HeldToFix` in `door/index.ts` so generic state factories compile).
 */
type HeldPlain<Bad, Refusal> = [NoneOf<Bad>] extends [never] ? Refusal : unknown

/** Non-plain kind at a single type node, or `never` when plain or `unknown`/`any`. */
type LeafBad<T> = unknown extends T
  ? never
  : T extends unknown
    ? T extends Whole
      ? never
      : T extends (...args: never[]) => unknown
        ? 'a function'
        : T extends ReadonlyMap<unknown, unknown>
          ? 'a Map'
          : T extends ReadonlySet<unknown>
            ? 'a Set'
            : T extends WeakMap<object, unknown>
              ? 'a WeakMap'
              : T extends WeakSet<object>
                ? 'a WeakSet'
                : T extends Date
                  ? 'a Date'
                  : T extends RegExp
                    ? 'a RegExp'
                    : Exact<T, Error> extends true
                      ? 'an Error'
                      : T extends PromiseLike<unknown>
                        ? 'a Promise'
                        : T extends Bytes
                          ? 'bytes'
                          : [{ [K in keyof T]: T[K] }] extends [T]
                            ? never
                            : 'a class instance'
    : never

/** What is not plain data in `T` at any depth; stops on recursive types via `SeenIn`. */
export type NonPlain<T, Seen = never> = unknown extends T
  ? never
  : T extends unknown
    ? T extends Whole
      ? never
      : [LeafBad<T>] extends [never]
        ? SeenIn<T, Seen> extends true
          ? never
          : T extends readonly (infer U)[]
            ? NonPlain<U, Seen | T>
            : { [K in keyof T & (string | number)]-?: NonPlain<T[K], Seen | T> }[keyof T & (string | number)]
        : LeafBad<T>
    : never

type BadShapeData<S> =
  | (S extends { readonly data: infer D } ? NonPlain<D> : never)
  | (S extends { readonly given: infer G } ? NonPlain<G> : never)

type BadShapeOther<S> =
  | (S extends { readonly reports: infer R } ? NonPlain<R> : never)
  | (S extends { readonly progress: infer P } ? NonPlain<P> : never)

type RefusalData<Bad> = HeldPlain<
  Bad,
  { readonly data: Refused<`data holds ${Bad & string}, which is not plain data`> }
>
type RefusalFor<Bad, Prefix extends string> = HeldPlain<
  Bad,
  Refused<`${Prefix} ${Bad & string}, which is not plain data`>
>

type PlainStates<S> = RefusalData<BadShapeData<S>> &
  RefusalFor<BadShapeOther<S>, 'shape holds'> &
  (S extends { readonly states: infer T }
    ? { readonly states: { readonly [K in keyof T]: PlainStates<T[K]> } }
    : unknown)

type BadAsk<Q> =
  | (Q extends { readonly args: infer G } ? NonPlain<G> : never)
  | (Q extends { readonly answer: infer R } ? NonPlain<R> : never)
  | (Q extends { readonly progress: infer P } ? NonPlain<P> : never)
  | (Q extends { readonly refuses: infer F } ? (F extends string ? never : NonPlain<F>) : never)

type BadAsks<A> = { [K in keyof A]-?: BadAsk<A[K]> }[keyof A]

/** Refuses any non-plain kind declared in a state's shape (`data`, `given`, `reports`, `progress`, nested `states`), events, internal events, or asks. */
export type PlainDeclared<S, E, A, I> = PlainStates<S> &
  RefusalFor<NonPlain<E>, 'events hold'> &
  RefusalFor<NonPlain<I>, 'internal events hold'> &
  RefusalFor<BadAsks<A>, 'asks hold'>
