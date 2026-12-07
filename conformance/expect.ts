// What a case asserts with. The suite uses no library, so that it runs wherever a kernel does.

const show = (value: unknown): string => {
  const seen = new Set<object>()
  const text = (value: unknown): string => {
    if (typeof value === 'function') return '[function]'
    if (typeof value === 'symbol' || typeof value === 'bigint' || value === undefined) return String(value)
    if (typeof value !== 'object' || value === null) return JSON.stringify(value)
    if (seen.has(value)) return '[seen]'
    seen.add(value)
    if (Array.isArray(value)) return `[${value.map(text).join(', ')}]`
    if (value instanceof Error) return `${value.name}(${JSON.stringify(value.message)})`
    return `{ ${Object.entries(value)
      .map(([key, held]) => `${key}: ${text(held)}`)
      .join(', ')} }`
  }
  return text(value)
}

/** Whether two values are the same through their own enumerable keys. Functions and errors are compared by identity. */
export const same = (a: unknown, b: unknown): boolean => {
  if (Object.is(a, b)) return true
  if (typeof a !== 'object' || typeof b !== 'object' || a === null || b === null) return false
  if (a instanceof Error || b instanceof Error) return false
  if (Array.isArray(a) !== Array.isArray(b)) return false
  const keys = Object.keys(a)
  if (keys.length !== Object.keys(b).length) return false
  return keys.every(
    (key) =>
      Object.prototype.propertyIsEnumerable.call(b, key) &&
      same((a as Record<string, unknown>)[key], (b as Record<string, unknown>)[key]),
  )
}

export function equal(actual: unknown, expected: unknown, what: string): void {
  if (!same(actual, expected)) throw new Error(`${what}: expected ${show(expected)}, and got ${show(actual)}`)
}

export function ok(holds: unknown, what: string): asserts holds {
  if (!holds) throw new Error(what)
}

/** Whether `run` throws. */
export const throws = (run: () => unknown): boolean => {
  try {
    run()
  } catch {
    return true
  }
  return false
}
