// A map that is never written to: a hash trie, 32 ways at each level. Setting or removing a key copies the nodes on
// the way to it, at most seven of at most 32 slots each, and shares every other node with the map it was made from.
// So a configuration holding a million entries is changed by a step at the cost of the few it touches.
//
// Keys are strings or numbers, never both in one map. Nothing here is ordered: whoever needs an order sorts what it
// took out, which costs by what was taken and not by what the map holds.

export type Key = string | number

const LEAF = 0
const BRANCH = 1
const CLASH = 2

interface Leaf<V> {
  readonly t: typeof LEAF
  readonly h: number
  readonly k: Key
  readonly v: V
}

/** `bits` says which of the 32 slots are filled, and `slots` holds those, in order. */
interface Branch<V> {
  readonly t: typeof BRANCH
  readonly bits: number
  readonly slots: readonly Slot<V>[]
}

/** Keys whose hashes are the same number. */
interface Clash<V> {
  readonly t: typeof CLASH
  readonly h: number
  readonly leaves: readonly Leaf<V>[]
}

type Slot<V> = Leaf<V> | Branch<V> | Clash<V>

export interface PMap<V> {
  readonly root: Slot<V> | undefined
  readonly size: number
}

const NOTHING: PMap<never> = Object.freeze({ root: undefined, size: 0 })

export const empty = <V>(): PMap<V> => NOTHING

const hash = (key: Key): number => {
  // A counter's low bits are spread already, so a number is its own hash, folded to 32 bits
  if (typeof key === 'number') return (key ^ (key / 4294967296)) | 0
  let h = 0x811c9dc5
  for (let i = 0; i < key.length; i++) h = Math.imul(h ^ key.charCodeAt(i), 0x01000193)
  h ^= h >>> 16
  h = Math.imul(h, 0x85ebca6b)
  h ^= h >>> 13
  return h | 0
}

/** How many bits of `x` are set. */
const count = (x: number): number => {
  x -= (x >>> 1) & 0x55555555
  x = (x & 0x33333333) + ((x >>> 2) & 0x33333333)
  return Math.imul((x + (x >>> 4)) & 0x0f0f0f0f, 0x01010101) >>> 24
}

export const get = <V>(map: PMap<V>, key: Key): V | undefined => {
  const h = hash(key)
  let node = map.root
  for (let shift = 0; node !== undefined; shift += 5) {
    if (node.t === LEAF) return node.k === key ? node.v : undefined
    if (node.t === CLASH) {
      for (const leaf of node.leaves) if (leaf.k === key) return leaf.v
      return undefined
    }
    const bit = 1 << ((h >>> shift) & 31)
    if ((node.bits & bit) === 0) return undefined
    node = node.slots[count(node.bits & (bit - 1))]
  }
  return undefined
}

/** A branch over two nodes whose hashes differ, as deep as the first five bits that tell them apart. */
const fork = <V>(a: Leaf<V> | Clash<V>, b: Leaf<V>, shift: number): Branch<V> => {
  const ia = (a.h >>> shift) & 31
  const ib = (b.h >>> shift) & 31
  if (ia === ib) return { t: BRANCH, bits: 1 << ia, slots: [fork(a, b, shift + 5)] }
  return { t: BRANCH, bits: (1 << ia) | (1 << ib), slots: ia < ib ? [a, b] : [b, a] }
}

const insert = <V>(node: Slot<V> | undefined, shift: number, leaf: Leaf<V>, grew: { by: number }): Slot<V> => {
  if (node === undefined) {
    grew.by = 1
    return leaf
  }
  if (node.t === BRANCH) {
    const bit = 1 << ((leaf.h >>> shift) & 31)
    const at = count(node.bits & (bit - 1))
    if ((node.bits & bit) === 0) {
      grew.by = 1
      const slots = node.slots.slice()
      slots.splice(at, 0, leaf)
      return { t: BRANCH, bits: node.bits | bit, slots }
    }
    const old = node.slots[at]
    const next = insert(old, shift + 5, leaf, grew)
    if (next === old) return node
    const slots = node.slots.slice()
    slots[at] = next
    return { t: BRANCH, bits: node.bits, slots }
  }
  if (node.t === LEAF) {
    if (node.k === leaf.k) return node.v === leaf.v ? node : leaf
    grew.by = 1
    return node.h === leaf.h ? { t: CLASH, h: leaf.h, leaves: [node, leaf] } : fork(node, leaf, shift)
  }
  if (node.h !== leaf.h) {
    grew.by = 1
    return fork(node, leaf, shift)
  }
  const at = node.leaves.findIndex((other) => other.k === leaf.k)
  if (at < 0) {
    grew.by = 1
    return { t: CLASH, h: node.h, leaves: [...node.leaves, leaf] }
  }
  if (node.leaves[at]?.v === leaf.v) return node
  const leaves = node.leaves.slice()
  leaves[at] = leaf
  return { t: CLASH, h: node.h, leaves }
}

/** The map with `key` set. It is the map it was given where the key held that value already. */
export const put = <V>(map: PMap<V>, key: Key, value: V): PMap<V> => {
  const grew = { by: 0 }
  const root = insert(map.root, 0, { t: LEAF, h: hash(key), k: key, v: value }, grew)
  return root === map.root ? map : { root, size: map.size + grew.by }
}

const remove = <V>(node: Slot<V>, shift: number, h: number, key: Key): Slot<V> | undefined => {
  if (node.t === LEAF) return node.k === key ? undefined : node
  if (node.t === CLASH) {
    if (node.h !== h) return node
    const at = node.leaves.findIndex((leaf) => leaf.k === key)
    if (at < 0) return node
    if (node.leaves.length === 2) return node.leaves[1 - at]
    return { t: CLASH, h, leaves: node.leaves.filter((_, index) => index !== at) }
  }
  const bit = 1 << ((h >>> shift) & 31)
  if ((node.bits & bit) === 0) return node
  const at = count(node.bits & (bit - 1))
  const old = node.slots[at]
  if (old === undefined) return node
  const next = remove(old, shift + 5, h, key)
  if (next === old) return node
  if (next === undefined) {
    if (node.slots.length === 1) return undefined
    // A branch left with one entry is that entry, which may sit anywhere on the way to where it hashes
    const other = node.slots.length === 2 ? node.slots[1 - at] : undefined
    if (other !== undefined && other.t !== BRANCH) return other
    return { t: BRANCH, bits: node.bits ^ bit, slots: node.slots.filter((_, index) => index !== at) }
  }
  if (node.slots.length === 1 && next.t !== BRANCH) return next
  const slots = node.slots.slice()
  slots[at] = next
  return { t: BRANCH, bits: node.bits, slots }
}

/** The map without `key`. It is the map it was given where the key was not in it. */
export const drop = <V>(map: PMap<V>, key: Key): PMap<V> => {
  if (map.root === undefined) return map
  const root = remove(map.root, 0, hash(key), key)
  if (root === map.root) return map
  return root === undefined ? NOTHING : { root, size: map.size - 1 }
}

const walk = <V>(node: Slot<V>, visit: (value: V, key: Key) => void): void => {
  if (node.t === LEAF) visit(node.v, node.k)
  else if (node.t === CLASH) for (const leaf of node.leaves) visit(leaf.v, leaf.k)
  else for (const slot of node.slots) walk(slot, visit)
}

/** Every entry, in no order that means anything. */
export const each = <V>(map: PMap<V>, visit: (value: V, key: Key) => void): void => {
  if (map.root !== undefined) walk(map.root, visit)
}

/** The keys of a map keyed by number, lowest first. */
export const ascending = (map: PMap<unknown>): number[] => {
  const keys: number[] = []
  each(map, (_, key) => keys.push(key as number))
  return keys.length > 1 ? keys.sort((a, b) => a - b) : keys
}
