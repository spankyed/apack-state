// What a kernel reads into, and what it leaves alone. A plain object or an array is read and frozen through every
// key of its own, and is not taken if one of them is read through a getter; any other value is its owner's, and is
// neither frozen nor read.

/** What a kernel will not take: a handler that threw it was refused, and the message says why. */
export class Refused extends Error {}

/** Whether a value is a plain object or an array: what a kernel reads into and freezes. Anything else is opaque. */
export const plain = (value: object): boolean => {
  const proto: unknown = Object.getPrototypeOf(value)
  return proto === null || proto === Object.prototype || Array.isArray(value)
}

/** A table of declarations or fields: a plain object that is no array. */
export const table = (value: unknown): value is Readonly<Record<string, unknown>> =>
  typeof value === 'object' && value !== null && !Array.isArray(value) && plain(value)

/** Whether a table has a field of its own that is listed: the only fields of a change or of what is given. */
export const lists = (fields: object, field: string): boolean =>
  Object.prototype.propertyIsEnumerable.call(fields, field)

/** Plain objects and arrays whose entire reachable plain subgraph has been frozen and verified getter-free. */
const verifiedFrozen = new WeakSet<object>()

/** Whether a value is walked into: a plain object or an array not yet verified frozen or seen in this walk. */
const walked = (value: unknown, seen: Set<object>): value is object =>
  typeof value === 'object' && value !== null && !verifiedFrozen.has(value) && !seen.has(value) && plain(value)

/** An object being walked: its own keys, and how many of them have been looked at. */
interface Open {
  readonly value: object
  readonly keys: readonly PropertyKey[]
  next: number
}

/**
 * Freezes a value through its plain objects and arrays, or throws `Refused` for one that reads a key through a
 * getter at any depth and leaves it as it was: all of it is read before any of it is frozen. Each key is looked at
 * again as its value is frozen, so a value made to hide a getter from the first look is refused then. Plain values
 * previously frozen and verified by this function are skipped in O(1), while externally frozen values are still
 * walked so unfrozen children inside them are frozen too. What is still to walk is kept on a list and never on the
 * stack, so depth is unbounded.
 */
export const freeze = (value: unknown): void => {
  if (typeof value !== 'object' || value === null || verifiedFrozen.has(value) || !plain(value)) return
  const seen = new Set<object>([value])
  const found: object[] = [value]
  // Pass 1: depth-first pre-order descriptor validation without freezing anything, so a getter refuses leaving the
  // input untouched.
  const open: Open[] = [{ value, keys: Reflect.ownKeys(value), next: 0 }]
  while (open.length > 0) {
    const top = open[open.length - 1] as Open
    if (top.next === top.keys.length) {
      open.pop()
      continue
    }
    const key = top.keys[top.next++] as PropertyKey
    const held = Object.getOwnPropertyDescriptor(top.value, key)
    if (held === undefined) continue
    // A getter may answer differently each time it is read, which freezing does not end
    if (!('value' in held)) throw new Refused(`a value reads ${String(key)} through a getter, so it is not one value`)
    const inner: unknown = held.value
    if (!walked(inner, seen)) continue
    seen.add(inner)
    found.push(inner)
    open.push({ value: inner, keys: Reflect.ownKeys(inner), next: 0 })
  }
  // Pass 2: freeze every plain object collected and re-verify its own descriptors once frozen, so a Proxy that hid
  // a getter or swapped in an unfrozen plain value on the first look is still refused or frozen. Any newly revealed
  // plain object is walked depth-first immediately so getter reporting order matches a full DFS walk (`reference`).
  const revealed: object[] = []
  const freezeDfs = (root: object): void => {
    seen.add(root)
    Object.freeze(root)
    revealed.push(root)
    const stack: Open[] = [{ value: root, keys: Reflect.ownKeys(root), next: 0 }]
    while (stack.length > 0) {
      const top = stack[stack.length - 1] as Open
      if (top.next === top.keys.length) {
        stack.pop()
        continue
      }
      const key = top.keys[top.next++] as PropertyKey
      const held = Object.getOwnPropertyDescriptor(top.value, key)
      if (held === undefined) continue
      if (!('value' in held)) throw new Refused(`a value reads ${String(key)} through a getter, so it is not one value`)
      const inner: unknown = held.value
      if (!walked(inner, seen)) continue
      seen.add(inner)
      Object.freeze(inner)
      revealed.push(inner)
      stack.push({ value: inner, keys: Reflect.ownKeys(inner), next: 0 })
    }
  }
  for (let i = 0; i < found.length; i++) {
    const obj = found[i] as object
    Object.freeze(obj)
    for (const key of Reflect.ownKeys(obj)) {
      const held = Object.getOwnPropertyDescriptor(obj, key)
      if (held === undefined) continue
      if (!('value' in held)) throw new Refused(`a value reads ${String(key)} through a getter, so it is not one value`)
      const inner: unknown = held.value
      if (walked(inner, seen)) freezeDfs(inner)
    }
  }
  for (let i = 0; i < found.length; i++) verifiedFrozen.add(found[i] as object)
  for (let i = 0; i < revealed.length; i++) verifiedFrozen.add(revealed[i] as object)
}

/** Whether a value is what `await` would wait for: an object or a function whose `then` is a function. */
export const thenable = (value: unknown): boolean =>
  ((typeof value === 'object' && value !== null) || typeof value === 'function') &&
  typeof (value as { then?: unknown }).then === 'function'
