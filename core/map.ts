// A map that is never written to: a hash trie, 32 ways at each level. Setting or removing a key copies the nodes on
// the way to it, at most seven of at most 32 slots each, and shares every other node with the map it was made from.
// So a configuration holding a million entries is changed by a step at the cost of the few it touches.
//
// Keys are whatever a host passes, so they may be chosen to hash alike. Those that do are kept in a balanced tree
// in the order of the keys themselves, which is searched and changed at the log of how many they are: no choice of
// keys makes a lookup read through the others.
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

/**
 * Keys whose hashes are the same number: a tree of them, ordered by key, whose two sides differ in height by one
 * at most. It is made of two keys and stays a tree for as long as one of them is left.
 */
interface Clash<V> {
  readonly t: typeof CLASH
  readonly h: number
  readonly leaf: Leaf<V>
  readonly left: Clash<V> | undefined
  readonly right: Clash<V> | undefined
  readonly height: number
}

type Slot<V> = Leaf<V> | Branch<V> | Clash<V>

export interface PMap<V> {
  readonly root: Slot<V> | undefined
  readonly size: number
}

/** A map is an object of this class, so that what walks a configuration can tell a map from a value it holds. */
class Trie<V> implements PMap<V> {
  readonly root: Slot<V> | undefined
  readonly size: number
  constructor(root: Slot<V> | undefined, size: number) {
    this.root = root
    this.size = size
  }
}

const NOTHING: PMap<never> = Object.freeze(new Trie<never>(undefined, 0))

/** Whether a value is a map, and not a value that has the same fields. */
export const isMap = (value: unknown): value is PMap<unknown> => value instanceof Trie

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
      for (let at: Clash<V> | undefined = node; at !== undefined; at = key < at.leaf.k ? at.left : at.right) {
        if (at.leaf.k === key) return at.leaf.v
      }
      return undefined
    }
    const bit = 1 << ((h >>> shift) & 31)
    if ((node.bits & bit) === 0) return undefined
    node = node.slots[count(node.bits & (bit - 1))]
  }
  return undefined
}

// ---- Keys that hash alike ----

const heightOf = (tree: Clash<unknown> | undefined): number => (tree === undefined ? 0 : tree.height)

const tree = <V>(leaf: Leaf<V>, left: Clash<V> | undefined, right: Clash<V> | undefined): Clash<V> => ({
  t: CLASH,
  h: leaf.h,
  leaf,
  left,
  right,
  height: 1 + Math.max(heightOf(left), heightOf(right)),
})

/** A tree of `leaf` between two trees whose heights differ by two at most, with its sides evened out. */
const even = <V>(leaf: Leaf<V>, left: Clash<V> | undefined, right: Clash<V> | undefined): Clash<V> => {
  if (left !== undefined && left.height > heightOf(right) + 1) {
    const inner = left.right
    if (inner === undefined || heightOf(left.left) >= inner.height)
      return tree(left.leaf, left.left, tree(leaf, inner, right))
    return tree(inner.leaf, tree(left.leaf, left.left, inner.left), tree(leaf, inner.right, right))
  }
  if (right !== undefined && right.height > heightOf(left) + 1) {
    const inner = right.left
    if (inner === undefined || heightOf(right.right) >= inner.height)
      return tree(right.leaf, tree(leaf, left, inner), right.right)
    return tree(inner.leaf, tree(leaf, left, inner.left), tree(right.leaf, inner.right, right.right))
  }
  return tree(leaf, left, right)
}

/** The tree with `leaf` in it. It is the tree it was given where the key held that value already. */
const grow = <V>(at: Clash<V> | undefined, leaf: Leaf<V>, grew: { by: number }): Clash<V> => {
  if (at === undefined) {
    grew.by = 1
    return tree(leaf, undefined, undefined)
  }
  if (leaf.k === at.leaf.k) return at.leaf.v === leaf.v ? at : { ...at, leaf }
  if (leaf.k < at.leaf.k) {
    const left = grow(at.left, leaf, grew)
    return left === at.left ? at : even(at.leaf, left, at.right)
  }
  const right = grow(at.right, leaf, grew)
  return right === at.right ? at : even(at.leaf, at.left, right)
}

/** The tree without `key`. It is the tree it was given where the key was not in it. */
const shrink = <V>(at: Clash<V> | undefined, key: Key): Clash<V> | undefined => {
  if (at === undefined) return undefined
  if (key === at.leaf.k) {
    if (at.right === undefined) return at.left
    let least = at.right
    while (least.left !== undefined) least = least.left
    return even(least.leaf, at.left, shrink(at.right, least.leaf.k))
  }
  if (key < at.leaf.k) {
    const left = shrink(at.left, key)
    return left === at.left ? at : even(at.leaf, left, at.right)
  }
  const right = shrink(at.right, key)
  return right === at.right ? at : even(at.leaf, at.left, right)
}

const climb = <V>(at: Clash<V> | undefined, visit: (value: V, key: Key) => void): void => {
  if (at === undefined) return
  climb(at.left, visit)
  visit(at.leaf.v, at.leaf.k)
  climb(at.right, visit)
}

// ---- Setting and removing ----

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
    return node.h === leaf.h ? grow(tree(node, undefined, undefined), leaf, grew) : fork(node, leaf, shift)
  }
  if (node.h !== leaf.h) {
    grew.by = 1
    return fork(node, leaf, shift)
  }
  return grow(node, leaf, grew)
}

/** The map with `key` set. It is the map it was given where the key held that value already. */
export const put = <V>(map: PMap<V>, key: Key, value: V): PMap<V> => {
  const grew = { by: 0 }
  const root = insert(map.root, 0, { t: LEAF, h: hash(key), k: key, v: value }, grew)
  return root === map.root ? map : new Trie(root, map.size + grew.by)
}

const remove = <V>(node: Slot<V>, shift: number, h: number, key: Key): Slot<V> | undefined => {
  if (node.t === LEAF) return node.k === key ? undefined : node
  if (node.t === CLASH) {
    // A key of another hash is not in the tree, and is not found in it
    return shrink(node, key)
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
  return root === undefined ? NOTHING : new Trie(root, map.size - 1)
}

const walk = <V>(node: Slot<V>, visit: (value: V, key: Key) => void): void => {
  if (node.t === LEAF) visit(node.v, node.k)
  else if (node.t === CLASH) climb(node, visit)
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
