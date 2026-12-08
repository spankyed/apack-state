// A draft: the data a handler reads, as a copy it may edit in place, and the change the edit makes of it. A handler
// that returns `{ data: (draft) => { draft.list.push(item) } }` returns, by the time the kernel sees it, the fields
// the edit changed, written as the plain change every handler gives.
//
// What is copied is what a kernel reads into: plain objects and arrays, through every own key. Anything else, a class
// instance, a `Map`, a date, is opaque, and the copy holds the very value the data does. A copy is walked with a list
// and never the stack, so data is as deep as it is.

type Table = Record<PropertyKey, unknown>

const isPlain = (value: unknown): value is object => {
  if (typeof value !== 'object' || value === null) return false
  const proto: unknown = Object.getPrototypeOf(value)
  return proto === null || proto === Object.prototype || Array.isArray(value)
}

/** An empty value of the kind `of` is: an array of its length, every place a hole, or an object with its prototype. */
const emptyLike = (of: object): Table => {
  if (!Array.isArray(of)) return Object.create(Object.getPrototypeOf(of) as object | null) as Table
  const empty: unknown[] = []
  empty.length = of.length
  return empty as unknown as Table
}

/** The value of each own key of a plain value, or a throw for one read through a getter, which is no value. */
const ownValues = (of: object): readonly (readonly [PropertyKey, unknown, boolean])[] =>
  Reflect.ownKeys(of)
    .filter((key) => !(Array.isArray(of) && key === 'length'))
    .map((key) => {
      const held = Reflect.getOwnPropertyDescriptor(of, key)
      if (held === undefined || !('value' in held)) {
        throw new TypeError(`a draft reads ${String(key)} through a getter, so it is no value to copy`)
      }
      return [key, held.value as unknown, held.enumerable === true] as const
    })

const put = (on: Table, key: PropertyKey, value: unknown, enumerable: boolean): void =>
  void Object.defineProperty(on, key, { value, writable: true, enumerable, configurable: true })

/** A copy of every plain value reached from `root`, each one once, by the value it copies. */
const copyThrough = (root: object): Map<object, Table> => {
  const copies = new Map<object, Table>([[root, emptyLike(root)]])
  const left: object[] = [root]
  for (let node = left.pop(); node !== undefined; node = left.pop()) {
    const copy = copies.get(node) as Table
    for (const [key, value, enumerable] of ownValues(node)) {
      if (isPlain(value) && !copies.has(value)) {
        copies.set(value, emptyLike(value))
        left.push(value)
      }
      put(copy, key, isPlain(value) ? copies.get(value) : value, enumerable)
    }
  }
  return copies
}

/**
 * Which copies the edit left as they were made: the same kind of value, with the same keys, each holding what the
 * value it copies holds or a copy that is the same in turn. What is the same is given back as the value it copies,
 * so a change shares every part the edit did not touch. A circle is taken to be the same until something in it is
 * found to differ.
 */
const unchangedOf = (copies: ReadonlyMap<object, Table>): ((copy: unknown) => boolean) => {
  const originalOf = new Map<unknown, object>([...copies].map(([original, copy]) => [copy, original]))
  const same = new Map<unknown, boolean>()
  /** Whether one copy holds what its value does, given what is known of the copies it holds. */
  const holdsTheSame = (copy: Table, original: object): boolean => {
    if (Object.getPrototypeOf(copy) !== Object.getPrototypeOf(original)) return false
    if (Array.isArray(copy) && copy.length !== (original as readonly unknown[]).length) return false
    const keys = Reflect.ownKeys(copy).filter((key) => !(Array.isArray(copy) && key === 'length'))
    const before = ownValues(original)
    if (keys.length !== before.length) return false
    for (const [key, value, enumerable] of before) {
      const now = Reflect.getOwnPropertyDescriptor(copy, key)
      if (now === undefined || !('value' in now) || now.enumerable !== enumerable) return false
      const held: unknown = now.value
      if (Object.is(held, value)) continue
      if (originalOf.get(held) !== value || same.get(held) === false) return false
    }
    return true
  }
  // Each copy is taken to be the same, and every copy that holds one found to differ is looked at again, until
  // nothing more is found to differ
  const holders = new Map<unknown, Set<Table>>()
  for (const copy of copies.values()) {
    same.set(copy, true)
    for (const key of Reflect.ownKeys(copy)) {
      const held: unknown = Reflect.getOwnPropertyDescriptor(copy, key)?.value
      if (!originalOf.has(held)) continue
      const of = holders.get(held) ?? new Set()
      holders.set(held, of)
      of.add(copy)
    }
  }
  const left: Table[] = [...copies.values()]
  for (let copy = left.pop(); copy !== undefined; copy = left.pop()) {
    if (same.get(copy) === false || holdsTheSame(copy, originalOf.get(copy) as object)) continue
    same.set(copy, false)
    for (const holder of holders.get(copy) ?? []) if (same.get(holder) === true) left.push(holder)
  }
  return (copy) => same.get(copy) === true
}

/**
 * Runs `edit` on a copy of `data` and gives the fields it changed, each sharing what it did not change with the
 * value it had. An edit changes its draft and gives nothing back. One that gives something, or removes a field,
 * throws: a field is set and never removed.
 */
export const edited = (data: object, edit: (draft: unknown) => unknown): Table => {
  const copies = copyThrough(data)
  const draft = copies.get(data) as Table
  const gave = edit(draft)
  if (gave !== undefined) {
    throw new TypeError('a draft is changed in place, and what changes it gives nothing back: give the field instead')
  }
  const unchanged = unchangedOf(copies)
  const originals = new Map<unknown, object>([...copies].map(([original, copy]) => [copy, original]))
  const settled = (value: unknown): unknown => (unchanged(value) ? originals.get(value) : value)
  // What the edit left is walked once, and each copy in it that is the same is put back as the value it copies
  const seen = new Set<object>()
  const left: object[] = [draft]
  for (let node = left.pop(); node !== undefined; node = left.pop()) {
    if (seen.has(node) || Object.isFrozen(node)) continue
    seen.add(node)
    for (const key of Reflect.ownKeys(node)) {
      const held = Reflect.getOwnPropertyDescriptor(node, key)
      if (held === undefined || !('value' in held)) continue
      const value: unknown = held.value
      if (!isPlain(value)) continue
      if (unchanged(value)) {
        if (held.writable === true) (node as Table)[key] = originals.get(value)
      } else left.push(value)
    }
  }
  const changed: Table = {}
  const before = new Map(ownValues(data).map(([key, value]) => [key, value]))
  for (const key of before.keys()) {
    if (!Object.hasOwn(draft, key)) throw new TypeError(`a draft removed ${String(key)}, and a field is never removed`)
  }
  for (const key of Object.keys(draft)) {
    const value = settled(draft[key])
    if (!before.has(key) || !Object.is(before.get(key), value)) changed[key] = value
  }
  return changed
}
