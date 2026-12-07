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

// How deep a tree of keys that hash alike is, having looked at all of it: its keys are of the one hash and in
// order, and its two sides differ in height by one at most
const heightOf = (at, hash, when) => {
  if (at === undefined) return 0
  const left = heightOf(at.left, hash, when)
  const right = heightOf(at.right, hash, when)
  ok(at.leaf.h === hash, `a key of another hash among keys that hash alike, ${when}`)
  ok(Math.abs(left - right) <= 1, `a side ${left} deep beside one ${right} deep, ${when}`)
  ok(at.left === undefined || at.left.leaf.k < at.leaf.k, `a higher key on the left, ${when}`)
  ok(at.right === undefined || at.right.leaf.k > at.leaf.k, `a lower key on the right, ${when}`)
  return 1 + Math.max(left, right)
}
// Every such tree in a map, wherever it sits
const sound = (node, when) => {
  if (node === undefined || node.t === 0) return
  if (node.t === 2) heightOf(node, node.h, when)
  else for (const slot of node.slots) sound(slot, when)
}

// Numbers whose hashes are the same, each a multiple of 4294967297, in clashes of a few and of hundreds, among
// numbers that fill a branch and ones far apart
const numbers = (below) => {
  const roll = below(10)
  if (roll < 4) return below(600)
  if (roll < 6) return below(6) * 4294967297 + below(3)
  if (roll < 9) return below(700) * 4294967297
  return below(2 ** 40)
}
// Addresses made to hash alike, from the review of the map: every one of them lands in one clash
const ALIKE = [
  '7yzlaa9rjfga3tzlmapuj6raovl6xajr933av8209a9rj6fbd437lb70mzrbg0mzxbda933b',
  'e6apaa9rjfga3tzlmapuj6raovl6xajr933av8209a9rj6fbd437lb70mzrbg0mzxbda933b',
  '7yzlaaapfhga3tzlmapuj6raovl6xajr933av8209a9rj6fbd437lb70mzrbg0mzxbda933b',
]
const strings = (below) => {
  const roll = below(8)
  if (roll === 0) return ALIKE[below(ALIKE.length)]
  return `${roll === 1 ? 'a rather longer address ' : ''}${below(900)}`
}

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
        sound(map.root, `after ${op} operations`)
        earlier.push([map, sorted(model)])
      }
    }
    deepStrictEqual(entries(map), sorted(model))
    for (const [was, held] of earlier) deepStrictEqual(entries(was), held, 'an earlier map is as it was')
    for (const [k] of model) map = drop(map, k)
    ok(map === empty() && map.size === 0, 'a map with everything removed is the empty one')
  })
}

// What a clash costs is read from the map itself and not from a clock: the keys of one hash are a tree whose two
// sides differ in height by one at most wherever it is looked at. Such a tree of n keys is at most
// 1.45 log2(n + 2) deep, so no key is found by reading through the others
test('keys that hash alike are held at the log of how many they are', () => {
  const shallow = (map, held, when) => {
    ok(map.size === held && map.root.t === 2, `${held} keys of one hash are one tree, ${when}`)
    const deep = heightOf(map.root, map.root.h, when)
    ok(deep <= 1.45 * Math.log2(held + 2), `${held} keys of one hash are ${deep} deep, ${when}`)
  }
  const n = 20000
  const below = seeded(n)
  const shuffled = Array.from({ length: n }, (_, key) => key)
  for (let i = n - 1; i > 0; i--) {
    const j = below(i + 1)
    ;[shuffled[i], shuffled[j]] = [shuffled[j], shuffled[i]]
  }
  // Each order leans the tree its own way as it grows, and each removal empties one side of it
  for (const [order, keys] of [
    ['lowest first', Array.from({ length: n }, (_, key) => key)],
    ['highest first', Array.from({ length: n }, (_, key) => n - 1 - key)],
    ['in no order', shuffled],
  ]) {
    let map = empty()
    for (const key of keys) map = put(map, key * 4294967297, key)
    shallow(map, n, `set ${order}`)
    for (const [removed, gone] of [
      ['a third', (key) => key % 3 === 0],
      ['the lower half', (key) => key < n / 2],
      ['the upper half', (key) => key >= n / 2],
      ['all but the ends', (key) => key >= 8 && key < n - 8],
    ]) {
      let less = map
      for (const key of keys) if (gone(key)) less = drop(less, key * 4294967297)
      shallow(less, less.size, `set ${order}, once ${removed} are removed`)
      for (let key = 0; key < n; key++) ok(get(less, key * 4294967297) === (gone(key) ? undefined : key))
    }
  }

  let alike = empty()
  for (const key of ALIKE) alike = put(alike, key, key.length)
  ok(alike.root.t === 2 && alike.size === 3, 'the addresses the review found do hash alike, and are one clash')
  for (const key of ALIKE) ok(get(alike, key) === key.length)
})

test('the keys of a map keyed by number come out lowest first', () => {
  let map = empty()
  for (const key of [9, 4294967297, 3, 0, 77, 41]) map = put(map, key, true)
  deepStrictEqual(ascending(map), [0, 3, 9, 41, 77, 4294967297])
})
