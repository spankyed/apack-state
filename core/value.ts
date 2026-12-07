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

/** Throws `Refused` for a getter anywhere in a value's plain objects and arrays, having changed nothing. */
const single = (value: object, seen: Set<object>): void => {
  if (seen.has(value) || !plain(value)) return
  seen.add(value)
  // Every own key, whatever it is and whether or not it is listed, and no getter is called to look
  for (const key of Reflect.ownKeys(value)) {
    const held = Object.getOwnPropertyDescriptor(value, key)
    if (held === undefined) continue
    // A getter may answer differently each time it is read, which freezing does not end
    if (!('value' in held)) throw new Refused(`a value reads ${String(key)} through a getter, so it is not one value`)
    const inner: unknown = held.value
    if (typeof inner === 'object' && inner !== null) single(inner, seen)
  }
}

const frozen = (value: object, seen: Set<object>): void => {
  if (seen.has(value) || !plain(value)) return
  seen.add(value)
  Object.freeze(value)
  for (const key of Reflect.ownKeys(value)) {
    const held = Object.getOwnPropertyDescriptor(value, key)
    if (held === undefined) continue
    // Once it is frozen a value cannot say of a key what is not so, so one that hid a getter until now is found
    if (!('value' in held)) throw new Refused(`a value reads ${String(key)} through a getter, so it is not one value`)
    const inner: unknown = held.value
    if (typeof inner === 'object' && inner !== null) frozen(inner, seen)
  }
}

/**
 * Freezes a value through its plain objects and arrays, or throws `Refused` for one that reads a key through a
 * getter at any depth and leaves it as it was: all of it is read before any of it is frozen. Each key is looked at
 * again as its value is frozen, so a value made to hide a getter from the first look is refused then. One that is frozen
 * already is walked all the same, since what is frozen at its top may hold what is not; what was seen ends a walk
 * of a value that holds itself. It costs by the size of the value, so it is asked only of what comes in: what a
 * configuration holds was frozen through when it came.
 */
export const freeze = (value: unknown): void => {
  if (typeof value !== 'object' || value === null) return
  single(value, new Set())
  frozen(value, new Set())
}

/** Whether a value is what `await` would wait for: an object or a function whose `then` is a function. */
export const thenable = (value: unknown): boolean =>
  ((typeof value === 'object' && value !== null) || typeof value === 'function') &&
  typeof (value as { then?: unknown }).then === 'function'
