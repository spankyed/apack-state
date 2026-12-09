// A draft: the data a handler reads, as a copy it may edit in place, and the change the edit makes of it. A handler
// that returns `{ data: (draft) => { draft.list.push(item) } }` returns, by the time the kernel sees it, the fields
// the edit changed, written as the plain change every handler gives.
//
// Edits run over lazy copy-on-write proxies so untouched subtrees are never copied. What is copied is what a kernel
// reads into: plain objects and arrays, through every own key. Anything else, a class instance, a `Map`, a date, is
// opaque, and the copy holds the very value the data does. Every traversal uses an explicit work list and never the
// call stack, so data is as deep as it is.

type Table = Record<PropertyKey, unknown>

interface DraftState {
  readonly orig: object
  readonly shell: Table
  copy: Table | undefined
  written: Set<PropertyKey> | undefined
  proxy: object
}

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

/** A shallow copy of `orig` preserving prototype, array length/holes, and non-enumerable own data keys. */
const shallowCopy = (orig: object): Table => {
  const copy = emptyLike(orig)
  for (const [key, value, enumerable] of ownValues(orig)) put(copy, key, value, enumerable)
  return copy
}

/** Shallowly clones a plain object preserving all own property descriptors, substituting values via `replace`. */
const cloneMapped = (node: object, replace: (value: unknown) => unknown): Table => {
  const copy = emptyLike(node)
  for (const key of Reflect.ownKeys(node)) {
    if (Array.isArray(node) && key === 'length') continue
    const desc = Reflect.getOwnPropertyDescriptor(node, key)
    if (desc === undefined) continue
    if ('value' in desc) {
      Object.defineProperty(copy, key, { ...desc, value: replace(desc.value) })
    } else {
      Object.defineProperty(copy, key, desc)
    }
  }
  if (Object.isFrozen(node)) Object.freeze(copy)
  else if (Object.isSealed(node)) Object.seal(copy)
  else if (!Object.isExtensible(node)) Object.preventExtensions(copy)
  return copy
}

/**
 * Replaces every draft proxy reachable from `dirty` (through keys written by the edit) with its underlying copy or
 * original, iteratively without the stack. If a non-writable or frozen plain container holds a draft proxy (for
 * example `Object.freeze({ box: draft.a })` or `Object.freeze(draft.o)`), it is cloned with the proxy unwrapped so no
 * live draft proxy can escape `edited()`.
 */
const unwrapProxies = (
  dirty: ReadonlySet<DraftState>,
  byOrig: ReadonlyMap<object, DraftState>,
  byProxy: WeakMap<object, DraftState>,
): void => {
  const targetOf = (value: unknown): unknown => {
    if (typeof value !== 'object' || value === null) return value
    const drafted = byProxy.get(value)
    return drafted === undefined ? value : (drafted.copy ?? drafted.orig)
  }

  // Phase 1: walk everything reachable from written keys (including frozen user containers) to discover any
  // non-extensible/frozen containers that directly or transitively hold a draft proxy.
  interface Frame {
    readonly node: object
    readonly keys: readonly PropertyKey[]
    next: number
    hasProxy: boolean
  }
  const visited = new Set<object>()
  const onStack = new Set<object>()
  const needsClone = new Set<object>()
  const dirtyCopies = new Map<object, DraftState>()
  let hasCycle = false

  for (const state of dirty) {
    if (state.copy !== undefined) dirtyCopies.set(state.copy, state)
  }

  const stack: Frame[] = []
  for (const state of dirty) {
    const copy = state.copy as Table
    if (visited.has(copy)) continue
    const keys =
      state.written !== undefined && state.written.size > 0
        ? Array.from(state.written)
        : !Object.isExtensible(copy)
          ? Reflect.ownKeys(copy)
          : []
    if (keys.length === 0) continue
    visited.add(copy)
    onStack.add(copy)
    stack.push({ node: copy, keys, next: 0, hasProxy: false })
  }

  while (stack.length > 0) {
    const top = stack[stack.length - 1] as Frame
    if (top.next === top.keys.length) {
      stack.pop()
      onStack.delete(top.node)
      if (top.hasProxy && !Object.isExtensible(top.node)) {
        needsClone.add(top.node)
        const parent = stack[stack.length - 1]
        if (parent !== undefined) parent.hasProxy = true
      }
      continue
    }
    const key = top.keys[top.next++] as PropertyKey
    if (Array.isArray(top.node) && key === 'length') continue
    const desc = Reflect.getOwnPropertyDescriptor(top.node, key)
    if (desc === undefined || !('value' in desc)) continue
    const val: unknown = desc.value
    if (typeof val !== 'object' || val === null) continue
    if (byProxy.has(val)) {
      if (desc.writable === true) {
        ;(top.node as Table)[key] = targetOf(val)
      } else {
        top.hasProxy = true
      }
      continue
    }
    if (!isPlain(val) || byOrig.has(val) || dirtyCopies.has(val)) continue
    if (needsClone.has(val)) {
      top.hasProxy = true
      continue
    }
    if (onStack.has(val)) {
      hasCycle = true
      continue
    }
    if (visited.has(val)) continue
    visited.add(val)
    onStack.add(val)
    stack.push({ node: val, keys: Reflect.ownKeys(val), next: 0, hasProxy: false })
  }

  // If a cycle existed among frozen containers, conservatively clone all non-extensible visited nodes that hold one
  if (hasCycle && needsClone.size > 0) {
    let grew = true
    while (grew) {
      grew = false
      for (const node of visited) {
        if (needsClone.has(node) || Object.isExtensible(node)) continue
        for (const key of Reflect.ownKeys(node)) {
          const val: unknown = Reflect.getOwnPropertyDescriptor(node, key)?.value
          if (typeof val === 'object' && val !== null && needsClone.has(val)) {
            needsClone.add(node)
            grew = true
            break
          }
        }
      }
    }
  }

  if (needsClone.size === 0) return

  // Phase 2: clone every non-extensible container that held a proxy, unwrapping both proxies and cloned children.
  const cloned = new Map<object, Table>()
  for (const node of needsClone) {
    cloned.set(node, emptyLike(node))
  }
  const mapVal = (value: unknown): unknown => {
    const unwrapped = targetOf(value)
    if (typeof unwrapped === 'object' && unwrapped !== null) {
      const c = cloned.get(unwrapped)
      if (c !== undefined) return c
    }
    return unwrapped
  }
  for (const [node, copy] of cloned) {
    for (const key of Reflect.ownKeys(node)) {
      if (Array.isArray(node) && key === 'length') continue
      const desc = Reflect.getOwnPropertyDescriptor(node, key)
      if (desc === undefined) continue
      if ('value' in desc) {
        Object.defineProperty(copy, key, { ...desc, value: mapVal(desc.value) })
      } else {
        Object.defineProperty(copy, key, desc)
      }
    }
    if (Object.isFrozen(node)) Object.freeze(copy)
    else if (Object.isSealed(node)) Object.seal(copy)
    else if (!Object.isExtensible(node)) Object.preventExtensions(copy)
  }
  // Update mutable parents and any dirty state whose own copy was cloned
  for (const [origCopy, state] of dirtyCopies) {
    const next = cloned.get(origCopy)
    if (next !== undefined) state.copy = next
  }
  for (const node of visited) {
    if (cloned.has(node)) continue
    for (const key of Reflect.ownKeys(node)) {
      if (Array.isArray(node) && key === 'length') continue
      const desc = Reflect.getOwnPropertyDescriptor(node, key)
      if (desc === undefined || !('value' in desc) || desc.writable !== true) continue
      const val: unknown = desc.value
      if (typeof val !== 'object' || val === null) continue
      const next = cloned.get(val)
      if (next !== undefined) (node as Table)[key] = next
    }
  }
}

/**
 * Among materialized copies in `dirty`, returns the subset that actually differ from their originals. A copy that
 * reverted back to holding the exact same prototype, length, keys, enumerability and values (or unchanged copies)
 * as its original is treated as unchanged, including across cycles.
 */
const changedCopies = (dirty: ReadonlySet<DraftState>): Map<object, Table> => {
  const originalOf = new Map<unknown, object>()
  const copies: Table[] = []
  for (const state of dirty) {
    const copy = state.copy as Table
    originalOf.set(copy, state.orig)
    copies.push(copy)
  }
  const same = new Map<unknown, boolean>()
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
  const holders = new Map<unknown, Set<Table>>()
  for (const copy of copies) {
    same.set(copy, true)
    for (const key of Reflect.ownKeys(copy)) {
      const held: unknown = Reflect.getOwnPropertyDescriptor(copy, key)?.value
      if (!originalOf.has(held)) continue
      const of = holders.get(held) ?? new Set()
      holders.set(held, of)
      of.add(copy)
    }
  }
  const left: Table[] = [...copies]
  for (let copy = left.pop(); copy !== undefined; copy = left.pop()) {
    if (same.get(copy) === false || holdsTheSame(copy, originalOf.get(copy) as object)) continue
    same.set(copy, false)
    for (const holder of holders.get(copy) ?? []) if (same.get(holder) === true) left.push(holder)
  }
  const kept = new Map<object, Table>()
  for (const copy of copies) {
    if (same.get(copy) === false) kept.set(originalOf.get(copy) as object, copy)
  }
  // Any reference inside a kept copy pointing to a reverted copy is put back to its original
  if (kept.size < copies.length) {
    for (const [orig, copy] of kept) {
      let hasFrozenRevert = false
      for (const key of Reflect.ownKeys(copy)) {
        const held = Reflect.getOwnPropertyDescriptor(copy, key)
        if (held === undefined || !('value' in held)) continue
        if (same.get(held.value) !== true) continue
        if (held.writable === true) copy[key] = originalOf.get(held.value)
        else hasFrozenRevert = true
      }
      if (hasFrozenRevert) {
        kept.set(
          orig,
          cloneMapped(copy, (v) => (same.get(v) === true ? originalOf.get(v) : v)),
        )
      }
    }
  }
  return kept
}

/**
 * Exact reverse-BFS reachability for cyclic graphs: returns every plain object reachable from `root` that has a
 * directed path to any original in `replaced` (including cross-edges into cyclic SCCs).
 */
const cyclicAncestorsOf = (root: object, replaced: ReadonlyMap<object, Table>): Set<object> => {
  const visited = new Set<object>([root])
  const reverse = new Map<object, object[]>()
  const work: object[] = [root]

  for (let node = work.pop(); node !== undefined; node = work.pop()) {
    const target = replaced.get(node) ?? node
    for (const key of Reflect.ownKeys(target)) {
      if (Array.isArray(target) && key === 'length') continue
      const desc = Reflect.getOwnPropertyDescriptor(target, key)
      if (desc === undefined || !('value' in desc)) continue
      const child: unknown = desc.value
      if (!isPlain(child)) continue
      let parents = reverse.get(child)
      if (parents === undefined) {
        parents = []
        reverse.set(child, parents)
      }
      parents.push(node)
      if (!visited.has(child)) {
        visited.add(child)
        work.push(child)
      }
    }
  }

  const reaches = new Set<object>()
  const queue: object[] = []
  for (const node of replaced.keys()) {
    if (visited.has(node)) {
      reaches.add(node)
      queue.push(node)
    }
  }
  for (let node = queue.pop(); node !== undefined; node = queue.pop()) {
    for (const parent of reverse.get(node) ?? []) {
      if (!reaches.has(parent)) {
        reaches.add(parent)
        queue.push(parent)
      }
    }
  }
  return reaches
}

/**
 * Finds every plain object reachable from `root` that (directly or transitively) references an original in `replaced`,
 * without cloning untouched subtrees or recursing on the call stack. Uses zero-reverse-edge post-order DFS for trees
 * and DAGs, falling back to exact reverse-BFS only when a cycle is detected.
 */
const ancestorsOf = (root: object, replaced: ReadonlyMap<object, Table>): Set<object> => {
  interface Frame {
    readonly node: object
    readonly target: object
    readonly keys: readonly PropertyKey[]
    next: number
    hit: boolean
  }
  const visited = new Set<object>()
  const onStack = new Set<object>()
  const reaches = new Set<object>()
  let hasCycle = false

  const frameOf = (node: object): Frame => {
    const target = replaced.get(node) ?? node
    return { node, target, keys: Reflect.ownKeys(target), next: 0, hit: replaced.has(node) }
  }

  visited.add(root)
  onStack.add(root)
  const stack: Frame[] = [frameOf(root)]

  while (stack.length > 0) {
    const top = stack[stack.length - 1] as Frame
    if (top.next === top.keys.length) {
      stack.pop()
      onStack.delete(top.node)
      if (top.hit) {
        reaches.add(top.node)
        const parent = stack[stack.length - 1]
        if (parent !== undefined) parent.hit = true
      }
      continue
    }
    const key = top.keys[top.next++] as PropertyKey
    if (Array.isArray(top.target) && key === 'length') continue
    const desc = Reflect.getOwnPropertyDescriptor(top.target, key)
    if (desc === undefined || !('value' in desc)) continue
    const child: unknown = desc.value
    if (!isPlain(child)) continue
    if (replaced.has(child) || reaches.has(child)) {
      top.hit = true
      if (!visited.has(child)) {
        visited.add(child)
        onStack.add(child)
        stack.push(frameOf(child))
      }
      continue
    }
    if (onStack.has(child)) {
      hasCycle = true
      continue
    }
    if (visited.has(child)) continue
    visited.add(child)
    onStack.add(child)
    stack.push(frameOf(child))
  }

  return hasCycle ? cyclicAncestorsOf(root, replaced) : reaches
}

/**
 * Runs `edit` on a lazy copy-on-write proxy of `data` and gives the fields it changed, each sharing what it did not
 * change with the value it had. An edit changes its draft and gives nothing back. One that gives something, or removes
 * a field, throws: a field is set and never removed.
 */
export const edited = (data: object, edit: (draft: unknown) => unknown): Table => {
  const rootOwn = ownValues(data)
  const byOrig = new Map<object, DraftState>()
  const byProxy = new WeakMap<object, DraftState>()
  const dirty = new Set<DraftState>()

  const materialize = (state: DraftState): Table => {
    if (state.copy !== undefined) return state.copy
    const copy = state.shell
    if (Array.isArray(state.orig)) (copy as unknown as unknown[]).length = state.orig.length
    for (const [key, value, enumerable] of ownValues(state.orig)) put(copy, key, value, enumerable)
    state.copy = copy
    state.written = new Set()
    dirty.add(state)
    return copy
  }

  const wrap = (orig: object): object => {
    const existing = byOrig.get(orig)
    if (existing !== undefined) return existing.proxy
    const shell = (Array.isArray(orig) ? [] : Object.create(Object.getPrototypeOf(orig) as object | null)) as Table
    const state: DraftState = { orig, shell, copy: undefined, written: undefined, proxy: shell }
    const proxy = new Proxy(shell, {
      get(_target, prop, receiver) {
        const source = state.copy ?? state.orig
        const desc = Reflect.getOwnPropertyDescriptor(source, prop)
        if (desc === undefined) return Reflect.get(source, prop, receiver)
        if (!('value' in desc)) {
          if (state.copy === undefined) {
            throw new TypeError(`a draft reads ${String(prop)} through a getter, so it is no value to copy`)
          }
          return Reflect.get(source, prop, receiver)
        }
        const value: unknown = desc.value
        if (state.copy !== undefined && (state.written?.has(prop) || (!desc.configurable && !desc.writable))) {
          return value
        }
        return isPlain(value) ? wrap(value) : value
      },
      has(_target, prop) {
        return Reflect.has(state.copy ?? state.orig, prop)
      },
      ownKeys() {
        return Reflect.ownKeys(state.copy ?? state.orig)
      },
      getOwnPropertyDescriptor(target, prop) {
        const source = state.copy ?? state.orig
        const desc = Reflect.getOwnPropertyDescriptor(source, prop)
        if (desc === undefined) return undefined
        if (Array.isArray(source) && prop === 'length') {
          if (state.copy === undefined) (target as unknown as unknown[]).length = source.length
          return desc
        }
        if (!('value' in desc)) {
          if (state.copy === undefined) {
            throw new TypeError(`a draft reads ${String(prop)} through a getter, so it is no value to copy`)
          }
          return state.copy !== undefined ? desc : { ...desc, configurable: true }
        }
        const raw: unknown = desc.value
        if (state.copy !== undefined) {
          if (state.written?.has(prop) || (!desc.configurable && !desc.writable)) return desc
          return { ...desc, value: isPlain(raw) ? wrap(raw) : raw }
        }
        return {
          value: isPlain(raw) ? wrap(raw) : raw,
          writable: true,
          enumerable: desc.enumerable === true,
          configurable: true,
        }
      },
      set(_target, prop, value) {
        const copy = materialize(state)
        const ok = Reflect.set(copy, prop, value)
        if (ok) state.written?.add(prop)
        return ok
      },
      deleteProperty(_target, prop) {
        const copy = materialize(state)
        state.written?.add(prop)
        return Reflect.deleteProperty(copy, prop)
      },
      defineProperty(_target, prop, descriptor) {
        const copy = materialize(state)
        const ok = Reflect.defineProperty(copy, prop, descriptor)
        if (ok && ('value' in descriptor || 'get' in descriptor || 'set' in descriptor)) state.written?.add(prop)
        return ok
      },
      getPrototypeOf() {
        return Reflect.getPrototypeOf(state.copy ?? state.orig)
      },
      setPrototypeOf(_target, proto) {
        const copy = materialize(state)
        return Reflect.setPrototypeOf(copy, proto)
      },
      preventExtensions(target) {
        const copy = materialize(state)
        // Wrap plain unwrapped children in place before locking extensibility so subsequent reads keep Proxy invariants
        for (const key of Reflect.ownKeys(copy)) {
          if (Array.isArray(copy) && key === 'length') continue
          if (state.written?.has(key)) continue
          const desc = Reflect.getOwnPropertyDescriptor(copy, key)
          if (desc === undefined || !('value' in desc) || desc.writable !== true) continue
          if (isPlain(desc.value)) {
            copy[key] = wrap(desc.value)
            state.written?.add(key)
          }
        }
        return Reflect.preventExtensions(target)
      },
    })
    state.proxy = proxy
    byOrig.set(orig, state)
    byProxy.set(proxy, state)
    return proxy
  }

  const rootProxy = wrap(data)
  const gave = edit(rootProxy)
  if (gave !== undefined) {
    throw new TypeError('a draft is changed in place, and what changes it gives nothing back: give the field instead')
  }

  // Nothing was mutated: zero copies allocated, zero graph walks
  if (dirty.size === 0) return {}

  unwrapProxies(dirty, byOrig, byProxy)

  const replaced = changedCopies(dirty)
  if (replaced.size === 0) return {}

  // If any nested object changed, copy only the ancestors that reach a changed original (preserving DAG sharing & cycles)
  if (!(replaced.size === 1 && replaced.has(data))) {
    const reaches = ancestorsOf(data, replaced)
    for (const node of reaches) {
      if (!replaced.has(node)) replaced.set(node, shallowCopy(node))
    }
    // Rewrite references inside every materialized/ancestor copy (and any fresh plain objects written by the edit)
    const writtenByCopy = new Map<object, ReadonlySet<PropertyKey>>()
    for (const state of dirty) {
      if (state.copy !== undefined && state.written !== undefined) writtenByCopy.set(state.copy, state.written)
    }
    const rewritten = new Set<object>()
    const rewriteQueue: (readonly [object, boolean, object | undefined])[] = []
    for (const [orig, copy] of replaced) {
      rewritten.add(copy)
      rewriteQueue.push([copy, false, orig])
    }
    for (let entry = rewriteQueue.pop(); entry !== undefined; entry = rewriteQueue.pop()) {
      const [node, isFresh, origKey] = entry
      const written = isFresh ? undefined : writtenByCopy.get(node)
      let needsFrozenReplace = false
      for (const key of Reflect.ownKeys(node)) {
        if (Array.isArray(node) && key === 'length') continue
        const desc = Reflect.getOwnPropertyDescriptor(node, key)
        if (desc === undefined || !('value' in desc)) continue
        const val: unknown = desc.value
        if (typeof val !== 'object' || val === null) continue
        const next = replaced.get(val)
        if (next !== undefined) {
          if (desc.writable === true) (node as Table)[key] = next
          else needsFrozenReplace = true
          continue
        }
        if (
          (isFresh || written?.has(key) === true) &&
          !rewritten.has(val) &&
          !Object.isFrozen(val) &&
          !byOrig.has(val) &&
          isPlain(val)
        ) {
          rewritten.add(val)
          rewriteQueue.push([val, true, undefined])
        }
      }
      if (needsFrozenReplace && origKey !== undefined) {
        replaced.set(
          origKey,
          cloneMapped(node, (v) => (typeof v === 'object' && v !== null ? (replaced.get(v) ?? v) : v)),
        )
      }
    }
  }

  const finalRoot = (replaced.get(data) ?? data) as Table
  const changed: Table = {}
  const before = new Map(rootOwn.map(([key, value]) => [key, value]))
  for (const key of before.keys()) {
    if (!Object.hasOwn(finalRoot, key))
      throw new TypeError(`a draft removed ${String(key)}, and a field is never removed`)
  }
  for (const key of Object.keys(finalRoot)) {
    const value: unknown = finalRoot[key]
    if (!before.has(key) || !Object.is(before.get(key), value)) changed[key] = value
  }
  return changed
}
