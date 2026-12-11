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
 * Strips unresolved generic deferrals at each field/element node (`never` where `Bad` hangs on an unresolved type
 * parameter, `Bad` where a concrete non-plain kind was found) so a concrete non-plain sibling beside a generic `T`
 * (e.g. `{ cur: T | null; when: Date | null }`) is still refused.
 */
type Definite<Bad> = [NoneOf<Bad>] extends [never] ? Bad & string : never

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
      : T extends Function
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

/** Non-plain kinds on extra string/literal-number properties of an `Array` subclass or intersected array. */
type ArrayExtra<T, Seen, Depth extends readonly unknown[]> = {
  [
    K in keyof T as K extends (T extends unknown[] ? keyof unknown[] & string : keyof (readonly unknown[]) & string)
      ? never
      : number extends K
        ? never
        : K extends string | number
          ? K
          : never
  ]-?: Definite<NonPlain<T[K], Seen, Depth>>
}

/**
 * What is not plain data in `T` on string/number-keyed properties up to depth 16 (depth 0 = declared root, depth 16 =
 * 16 nested property/array hops; deeper positions and symbol-keyed properties are left to run time so internal phantom
 * symbol brands such as `Started<...>` are untouched). Stops on regular recursive types via `SeenIn` and on expanding
 * recursive types (such as `type Grow<T> = { v: T; next: Grow<T[]> | null }`) at depth 16 without TS2589.
 */
export type NonPlain<T, Seen = never, Depth extends readonly unknown[] = []> = unknown extends T
  ? never
  : T extends unknown
    ? T extends Whole
      ? never
      : [LeafBad<T>] extends [never]
        ? Depth['length'] extends 16
          ? never
          : SeenIn<T, Seen> extends true
            ? never
            : T extends readonly (infer U)[]
              ? | Definite<NonPlain<U, Seen | T, [...Depth, 0]>>
                | ArrayExtra<T, Seen | T, [...Depth, 0]>[keyof ArrayExtra<T, Seen | T, [...Depth, 0]>]
              : {
                  [K in keyof T & (string | number)]-?: Definite<NonPlain<T[K], Seen | T, [...Depth, 0]>>
                }[keyof T & (string | number)]
        : LeafBad<T>
    : never

type BadShapeData<S> =
  | (S extends { readonly data: infer D } ? Definite<NonPlain<D>> : never)
  | (S extends { readonly given: infer G } ? Definite<NonPlain<G>> : never)

type BadCall<C> = C extends { readonly single: infer In }
  ? Definite<NonPlain<In>>
  : C extends { readonly each: infer In }
    ? Definite<NonPlain<In>>
    : C extends { readonly many: infer In }
      ? Definite<NonPlain<In>>
      : never

type BadCalls<C> = { [K in keyof C]-?: Definite<BadCall<C[K]>> }[keyof C]

type BadShapeOther<S> =
  | (S extends { readonly reports: infer R } ? Definite<NonPlain<R>> : never)
  | (S extends { readonly progress: infer P } ? Definite<NonPlain<P>> : never)
  | (S extends { readonly calls: infer C } ? Definite<BadCalls<C>> : never)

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

type BadRefuses<F> = F extends string ? never : NonPlain<F>

type BadAsk<Q> = Q extends unknown
  ? | ('args' extends keyof Q ? Definite<NonPlain<Required<Q>['args' & keyof Q]>> : never)
    | (Q extends { readonly answer: infer R } ? Definite<NonPlain<R>> : never)
    | ('progress' extends keyof Q ? Definite<NonPlain<Required<Q>['progress' & keyof Q]>> : never)
    | ('refuses' extends keyof Q ? Definite<BadRefuses<Required<Q>['refuses' & keyof Q]>> : never)
  : never

type BadAsks<A> = { [K in keyof A]-?: Definite<BadAsk<A[K]>> }[keyof A]

/** Refuses any non-plain kind declared in a state's shape (`data`, `given`, `reports`, `progress`, `calls`, nested `states`), events, internal events, or asks. */
export type PlainDeclared<S, E, A, I> = PlainStates<S> &
  RefusalFor<NonPlain<E>, 'events hold'> &
  RefusalFor<NonPlain<I>, 'internal events hold'> &
  RefusalFor<BadAsks<A>, 'asks hold'>
