// What a state keeps, takes and answers is plain data: nothing, a truth, a number, text, a list and an object of
// these. Where a shape, event or ask declares a Map, Set, Date, bytes, Error, RegExp, Promise, function or class
// instance with private members, the door refuses it, naming the kind.
import type { Refused } from './shadow.ts'

type Whole = string | number | bigint | boolean | symbol | null | undefined
type Bytes = ArrayBufferLike | ArrayBufferView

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
                    : T extends Error
                      ? 'an Error'
                      : T extends PromiseLike<unknown>
                        ? 'a Promise'
                        : T extends Bytes
                          ? 'bytes'
                          : [{ [K in keyof T]: T[K] }] extends [T]
                            ? never
                            : 'a class instance'
    : never

/** Walks one level deeper into plain arrays and objects; stops on non-plain leaves and `unknown`/`any`. */
type Deeper<T, Next> = unknown extends T
  ? never
  : T extends unknown
    ? T extends Whole
      ? never
      : [LeafBad<T>] extends [never]
        ? T extends readonly (infer U)[]
          ? Next extends 0
            ? LeafBad<U>
            : Next extends 1
              ? NonPlain1<U>
              : Next extends 2
                ? NonPlain2<U>
                : Next extends 3
                  ? NonPlain3<U>
                  : NonPlain4<U>
          : {
              [K in keyof T]-?: Next extends 0
                ? LeafBad<T[K]>
                : Next extends 1
                  ? NonPlain1<T[K]>
                  : Next extends 2
                    ? NonPlain2<T[K]>
                    : Next extends 3
                      ? NonPlain3<T[K]>
                      : NonPlain4<T[K]>
            }[keyof T]
        : LeafBad<T>
    : never

type NonPlain1<T> = Deeper<T, 0>
type NonPlain2<T> = Deeper<T, 1>
type NonPlain3<T> = Deeper<T, 2>
type NonPlain4<T> = Deeper<T, 3>

/** What is not plain data in `T`, down to five levels deep (non-recursive so recursive plain types never overflow). */
export type NonPlain<T> = Deeper<T, 4>

type BadShapeData<S> =
  | (S extends { readonly data: infer D } ? NonPlain<D> : never)
  | (S extends { readonly given: infer G } ? NonPlain<G> : never)

type BadShapeOther<S> =
  | (S extends { readonly reports: infer R } ? NonPlain<R> : never)
  | (S extends { readonly progress: infer P } ? NonPlain<P> : never)

type PlainStates<S> = ([BadShapeData<S>] extends [never]
  ? unknown
  : { readonly data: Refused<`data holds ${BadShapeData<S>}, which is not plain data`> }) &
  ([BadShapeOther<S>] extends [never] ? unknown : Refused<`shape holds ${BadShapeOther<S>}, which is not plain data`>) &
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
  ([NonPlain<E>] extends [never] ? unknown : Refused<`events hold ${NonPlain<E>}, which is not plain data`>) &
  ([NonPlain<I>] extends [never] ? unknown : Refused<`internal events hold ${NonPlain<I>}, which is not plain data`>) &
  ([BadAsks<A>] extends [never] ? unknown : Refused<`asks hold ${BadAsks<A>}, which is not plain data`>)
