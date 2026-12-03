// Deterministic 32-bit PRNG (Mulberry32) shared by `@apackdev/state/testing/core` and `@apackdev/state/testing`.

/** Numbers drawn from a seed: the same seed, the same draws. */
export interface Random {
  /** A whole number from 0 up to, not including, `below`. */
  int(below: number): number
  /** One of these. */
  pick<T>(from: readonly T[]): T
}

/** Creates a deterministic `Random` stream from a 32-bit integer seed. */
export const seeded = (seed: number): Random => {
  let state = seed >>> 0
  const next = (): number => {
    state = (state + 0x6d2b79f5) >>> 0
    let t = state
    t = Math.imul(t ^ (t >>> 15), t | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
  return {
    int: (below) => Math.floor(next() * below),
    pick: (from) => {
      if (!from.length) throw new Error('There is nothing to pick from')
      return from[Math.floor(next() * from.length)]!
    },
  }
}
