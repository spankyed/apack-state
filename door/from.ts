// What `starts`, `follows` and `loads` are asked from. Each is asked when its state is entered and again when a field
// its `from` names changes. One declared for each key of a field names that field as `each`, is asked again as its
// keys come and go, and is given its key first.
//
// What a view or a read is asked with is what it is asked for, so its `args` is given the fields `from` names and no
// other: a field it read and did not name could change without its being asked again. A state that is started is
// given what it starts with once, so its `args` reads its starter's data, all of it, as it is then, and `from` says
// only what starts it again.
//
// This is written as the contract has it: `each` a function of the data, `from` the fields that ask it again, and
// `args` given the data and the key. `standing` makes one of the other.
import { type Declared, noArgs } from '../contract/index.ts'
import type { Read } from './read.ts'

/** A field whose value says which there are: a list of text, or a table by its keys. */
export type KeysField<D> = {
  [K in keyof D & string]: D[K] extends readonly string[] | Readonly<Record<string, unknown>> ? K : never
}[keyof D & string]

/** The fields a `from` names. */
type FieldsOf<From> = From extends readonly (infer Field)[] ? Field & string : never

/** The fields `K` of `D`, as they are read. */
type Named<D, K extends string> = Read<Pick<D, K & keyof D>>

/**
 * What `args` is given, as the kernel gives it. One for each key is given its key, and after it the fields `from`
 * names where there is a `from`: an empty table for `from: []`, and nothing at all where there is none. One that is
 * not is given the fields `from` names, an empty table where it names none. A `from` of `undefined` is no `from`, a
 * `from` that may be `undefined` may give none, and one typed `any` says nothing of there being fields, so it gives
 * none.
 */
export type ArgsGiven<D, From, Many> = 0 extends 1 & From
  ? [Many] extends [string]
    ? [key: string]
    : [from: Named<D, never>]
  : [Many] extends [string]
    ? [From] extends [undefined]
      ? [key: string]
      : undefined extends From
        ? [key: string, from: Named<D, FieldsOf<From>> | undefined]
        : [key: string, from: Named<D, FieldsOf<From>>]
    : [from: undefined extends From ? Partial<Named<D, FieldsOf<From>>> : Named<D, FieldsOf<From>>]

/** What a start's `args` is given: its key first where it is one of many, and its starter's data, read once. */
export type StartGiven<D, Many> = [Many] extends [string] ? [key: string, data: Read<D>] : [data: Read<D>]

/** The key a handler of what was declared is given: text for one of many, and `undefined` for one alone. */
export type KeyOf<Many> = [Many] extends [string] ? string : undefined

/**
 * `from` and `each`. `from` may be left out, or `undefined`, only where its type says it may be: a `from` whose type
 * names fields is there to give them. The two ways it is written are both read to work out its type, and the
 * required one is what keeps the `undefined` of a `from` that may be one: an optional property is read without it.
 * Whether there is one or one for each key is what the entry is, so `each` is a field's name or is not there: one that
 * may be `undefined` is no field's name, and is refused as any other value that is none.
 */
export type Asking<From, Many> = (undefined extends From
  ? {
      /** The fields it is asked from. It is asked again when one of them changes. */
      readonly from?: From
    }
  : {
      /** The fields it is asked from. It is asked again when one of them changes. */
      readonly from: From
    }) &
  ([Many] extends [undefined]
    ? { readonly each?: undefined }
    : {
        /** The field it is declared once for each key of: a list of text, or a table by its keys. */
        readonly each: Exclude<Many, undefined>
      })

/**
 * The fields a `from` may name: those of the state, or those given outright as `K`, and never the field `each` names,
 * which asks it again by itself.
 */
export type Nameable<D, K extends string, Many> = readonly Exclude<[K] extends [never] ? keyof D & string : K, Many>[]

/** What `from` is where it was not written: nothing, or, where the fields were given outright, those fields. */
export type Unwritten<K extends string, Many> = [K] extends [never] ? undefined : readonly Exclude<K, Many>[]

// ---- What it is made into ----

type Table = Readonly<Record<string, unknown>>

/** The keys a field holds: a list as it is, and a table by its own keys. What is neither is handed on to be refused. */
const keysOf = (held: unknown): unknown =>
  Array.isArray(held) || held === null || typeof held !== 'object' ? held : Object.keys(held)

/** The fields named, and no other. */
const picked = (data: Table, from: readonly string[]): Table =>
  Object.freeze(Object.fromEntries(from.map((field) => [field, data[field]])))

/**
 * The contract's declaration of one written at the door: `each` a field's name made a function of the data that
 * gives its keys, and asked again from that field; `args` given what the door says it is given, the fields `from`
 * names or, for a start, the whole of its starter's data.
 */
export const standing = (entry: Table, reads: 'named' | 'whole'): Declared & Table => {
  const { each, from, args, ...rest } = entry
  const made: Record<string, unknown> = { ...rest }
  const named = Array.isArray(from) ? (from as readonly string[]) : undefined
  if (typeof each === 'string') {
    made['each'] = (data: Table): unknown => keysOf(data[each])
    // A `from` that is no list is handed on as it is, for the kernel to refuse
    made['from'] = from === undefined || named !== undefined ? [each, ...(named ?? [])] : from
  } else {
    // What is no field's name is handed on as it is, for the kernel to refuse
    if (each !== undefined) made['each'] = each
    if (from !== undefined) made['from'] = from
  }
  if (typeof args === 'function') {
    const given = args as (...given: unknown[]) => unknown
    made['args'] =
      reads === 'whole'
        ? typeof each !== 'string'
          ? (data: Table): unknown => given(data)
          : (data: Table, key: string): unknown => given(key, data)
        : typeof each !== 'string'
          ? (data: Table): unknown => given(picked(data, named ?? []))
          : named === undefined
            ? (_data: Table, key: string): unknown => given(key)
            : (data: Table, key: string): unknown => given(key, picked(data, named))
  } else if (!noArgs(args)) made['args'] = args
  return made as Declared & Table
}
