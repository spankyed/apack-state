// What data is, as an author sees it. A kernel freezes every plain value it holds through, so the door types what it
// hands an author as that: nothing of it can be assigned, at any depth, and a list a field holds cannot be changed in
// place. Changes go back through what a handler returns.

/**
 * What has nothing inside it to write. Asked first, so that a string marked as a kind of id, which is a string and an
 * object at once, stays the string it is.
 */
type Whole = string | number | bigint | boolean | symbol | null | undefined

/**
 * A value as it is read. No field of it can be assigned, at any depth, and a field that is a list, a map or a set
 * cannot be changed in place. A list further in than a field is typed as it was declared.
 *
 * Each half goes as far as it costs nothing. A read-only object is taken wherever a writable one is expected, so
 * read-only fields at every depth ask nothing of a helper that takes the object. A read-only list is refused where a
 * writable one is expected, which is the one thing the compiler holds a caller to: said of a field's own list it is
 * kept across a call, and said of every list inside a value it would refuse the value wherever its declared type is
 * asked for. What holds at every depth, whatever the types say, is that the value is frozen.
 */
export type Read<T> = T extends Whole
  ? T
  : T extends (...given: never[]) => unknown
    ? T
    : T extends ReadonlyMap<infer Key, infer Held>
      ? ReadonlyMap<Key, Inside<Held>>
      : T extends ReadonlySet<infer Item>
        ? ReadonlySet<Item>
        : T extends object
          ? { readonly [K in keyof T]: Held<T[K]> }
          : T

/** What a field holds, as it is read: a list, a map or a set that cannot be changed in place, and an object whose fields cannot be assigned. */
type Held<T> = T extends Whole
  ? T
  : T extends (...given: never[]) => unknown
    ? T
    : T extends ReadonlyMap<infer Key, infer Inner>
      ? ReadonlyMap<Key, Inside<Inner>>
      : T extends ReadonlySet<infer Item>
        ? ReadonlySet<Item>
        : T extends object
          ? { readonly [K in keyof T]: Inside<T[K]> }
          : T

/**
 * What is further in than a field: an object's fields cannot be assigned, at any depth, and a list, a map or a set is
 * as it was declared. A read-only object is taken wherever a writable one is expected, so saying it costs no caller
 * anything. A read-only list is not, so one further in is left writable in its type, and frozen.
 */
type Inside<T> = T extends Whole
  ? T
  : T extends (...given: never[]) => unknown
    ? T
    : T extends ReadonlyMap<unknown, unknown> | ReadonlySet<unknown>
      ? T
      : T extends readonly unknown[]
        ? { [K in keyof T]: Inside<T[K]> }
        : T extends object
          ? { readonly [K in keyof T]: Inside<T[K]> }
          : T

/** What a field may be given: its own type, or that read from somewhere it cannot be written. */
export type Givable<D> = { readonly [K in keyof D]: D[K] | Read<D[K]> }
