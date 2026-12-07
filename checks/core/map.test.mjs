// The map every index of the kernel is, against the language's own: the same operations from a seed on both, with
// keys chosen so that hashes clash and branches fill, and every earlier map still as it was.
//
//   node --test 'checks/core/map.test.mjs'
import { deepStrictEqual, ok } from 'node:assert'
import { test } from 'node:test'
import { ascending, drop, each, empty, get, put } from '../../core/map.ts'

const seeded = (seed) => {
  let a = seed >>> 0
  return (n) => {
    a = (a + 0x6d2b79f5) >>> 0
    let t = a
    t = Math.imul(t ^ (t >>> 15), t | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    return Math.floor((((t ^ (t >>> 14)) >>> 0) / 4294967296) * n)
  }
}

const entries = (map) => {
  const all = []
  each(map, (value, key) => all.push([key, value]))
  return all.sort((a, b) => (a[0] < b[0] ? -1 : 1))
}
const sorted = (model) => [...model].sort((a, b) => (a[0] < b[0] ? -1 : 1))

// Numbers whose hashes are the same, 4294967297 apart, among numbers that fill a branch and ones far apart
const numbers = (below) => {
  const roll = below(10)
  if (roll < 5) return below(600)
  if (roll < 8) return below(6) * 4294967297 + below(3)
  return below(2 ** 40)
}
const strings = (below) => `${below(4) === 0 ? 'a rather longer address ' : ''}${below(900)}`

for (const [what, key] of [
  ['numbers', numbers],
  ['strings', strings],
]) {
  test(`a map keyed by ${what} holds what the language's own does, and no earlier map changes`, () => {
    const below = seeded(what.length)
    let map = empty()
    const model = new Map()
    const earlier = []
    for (let op = 0; op < 60000; op++) {
      const k = key(below)
      if (below(5) < 3) {
        const value = below(4)
        const next = put(map, k, value)
        ok(model.get(k) !== value || next === map, 'setting what is there already gives the map back')
        model.set(k, value)
        map = next
      } else {
        const next = drop(map, k)
        ok(model.has(k) || next === map, 'removing what is not there gives the map back')
        model.delete(k)
        map = next
      }
      ok(map.size === model.size, `after ${op} operations it holds ${map.size}, and should hold ${model.size}`)
      const probe = key(below)
      ok(get(map, probe) === model.get(probe), `after ${op} operations ${probe} reads wrongly`)
      if (op % 4000 === 0) {
        deepStrictEqual(entries(map), sorted(model), `after ${op} operations`)
        earlier.push([map, sorted(model)])
      }
    }
    deepStrictEqual(entries(map), sorted(model))
    for (const [was, held] of earlier) deepStrictEqual(entries(was), held, 'an earlier map is as it was')
    for (const [k] of model) map = drop(map, k)
    ok(map === empty() && map.size === 0, 'a map with everything removed is the empty one')
  })
}

test('the keys of a map keyed by number come out lowest first', () => {
  let map = empty()
  for (const key of [9, 4294967297, 3, 0, 77, 41]) map = put(map, key, true)
  deepStrictEqual(ascending(map), [0, 3, 9, 41, 77, 4294967297])
})
