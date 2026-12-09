// A draft: the data a handler reads, as a copy it may edit in place, and the change the edit makes of it. A handler
// that returns `{ data: (draft) => { draft.list.push(item) } }` returns, by the time the kernel sees it, the fields
// the edit changed, written as the plain change every handler gives.
//
// Edits run over lazy copy-on-write proxies so untouched subtrees are never copied. Every object has one canonical
// identity (`orig` for values from `data`, or the object itself for fresh values created by the edit), and finalization
// allocates at most one output object per canonical identity — preserving shared references and cycles by construction.
// Every traversal uses an explicit work list and never the call stack, so data is as deep as it is.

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

/**
 * Among materialized copies in `dirty`, returns the canonical `orig` -> `copy` map of those that actually differ
 * from their originals, comparing child references by canonical identity `canon`. Handles cycles and reverted edits.
 */
const changedCopies = (dirty: ReadonlySet<DraftState>, canon: (value: unknown) => unknown): Map<object, Table> => {
  const byOrig = new Map<object, Table>()
  for (const state of dirty) byOrig.set(state.orig, state.copy as Table)

  const same = new Map<object, boolean>()
  const holdsTheSame = (orig: object, copy: Table): boolean => {
    if (Object.getPrototypeOf(copy) !== Object.getPrototypeOf(orig)) return false
    if (Array.isArray(copy) && copy.length !== (orig as readonly unknown[]).length) return false
    const keys = Reflect.ownKeys(copy).filter((key) => !(Array.isArray(copy) && key === 'length'))
    const before = ownValues(orig)
    if (keys.length !== before.length) return false
    for (const [key, value, enumerable] of before) {
      const now = Reflect.getOwnPropertyDescriptor(copy, key)
      if (now === undefined || !('value' in now) || now.enumerable !== enumerable) return false
      const held = canon(now.value)
      if (Object.is(held, value)) {
        if (typeof held === 'object' && held !== null && same.get(held) === false) return false
        continue
      }
      return false
    }
    return true
  }

  const holders = new Map<object, Set<object>>()
  for (const [orig, copy] of byOrig) {
    same.set(orig, true)
    for (const key of Reflect.ownKeys(copy)) {
      if (Array.isArray(copy) && key === 'length') continue
      const desc = Reflect.getOwnPropertyDescriptor(copy, key)
      if (desc === undefined || !('value' in desc)) continue
      const child = canon(desc.value)
      if (typeof child !== 'object' || child === null || !byOrig.has(child)) continue
      let of = holders.get(child)
      if (of === undefined) {
        of = new Set()
        holders.set(child, of)
      }
      of.add(orig)
    }
  }

  const left: object[] = [...byOrig.keys()]
  for (let orig = left.pop(); orig !== undefined; orig = left.pop()) {
    if (same.get(orig) === false || holdsTheSame(orig, byOrig.get(orig) as Table)) continue
    same.set(orig, false)
    for (const holder of holders.get(orig) ?? []) if (same.get(holder) === true) left.push(holder)
  }

  const kept = new Map<object, Table>()
  for (const [orig, copy] of byOrig) {
    if (same.get(orig) === false) kept.set(orig, copy)
  }
  return kept
}

/** Whether `obj` has any non-configurable, non-writable own data property whose value needs substitution. */
const hasLockedMappedField = (obj: object, resolve: (value: unknown) => unknown): boolean => {
  for (const key of Reflect.ownKeys(obj)) {
    if (Array.isArray(obj) && key === 'length') continue
    const desc = Reflect.getOwnPropertyDescriptor(obj, key)
    if (desc === undefined || !('value' in desc)) continue
    if (!desc.writable && !desc.configurable && !Object.is(desc.value, resolve(desc.value))) return true
  }
  return false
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
  const byCopy = new WeakMap<object, DraftState>()
  const dirty = new Set<DraftState>()

  const canon = (value: unknown): unknown => {
    if (typeof value !== 'object' || value === null) return value
    const state = byProxy.get(value) ?? byCopy.get(value)
    return state === undefined ? value : state.orig
  }

  const materialize = (state: DraftState): Table => {
    if (state.copy !== undefined) return state.copy
    const copy = state.shell
    if (Array.isArray(state.orig)) (copy as unknown as unknown[]).length = state.orig.length
    for (const [key, value, enumerable] of ownValues(state.orig)) put(copy, key, value, enumerable)
    state.copy = copy
    state.written = new Set()
    byCopy.set(copy, state)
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

  // Fast path 1: nothing was mutated at all -> zero copies allocated, zero graph walks
  if (dirty.size === 0) return {}

  // Step 1: prune materialized copies that reverted back to identical to their originals (using canonical identity)
  const changedDirty = changedCopies(dirty, canon)
  if (changedDirty.size === 0) return {}

  // Fast path 2: only the root `data` itself changed, and none of its written values reach a draft proxy
  const rootState = byOrig.get(data)
  if (changedDirty.size === 1 && rootState !== undefined && changedDirty.has(data) && rootState.copy !== undefined) {
    const rootCopy = rootState.copy
    let needsFullPass = !Object.isExtensible(rootCopy)
    if (!needsFullPass && rootState.written !== undefined) {
      const seenFresh = new Set<object>()
      const check: object[] = []
      for (const key of rootState.written) {
        if (Array.isArray(rootCopy) && key === 'length') continue
        const desc = Reflect.getOwnPropertyDescriptor(rootCopy, key)
        if (desc === undefined || !('value' in desc)) continue
        const val: unknown = desc.value
        if (typeof val !== 'object' || val === null) continue
        if (byProxy.has(val) || byCopy.has(val)) {
          needsFullPass = true
          break
        }
        if (!byOrig.has(val) && isPlain(val) && !seenFresh.has(val)) {
          seenFresh.add(val)
          check.push(val)
        }
      }
      for (let node = check.pop(); !needsFullPass && node !== undefined; node = check.pop()) {
        for (const key of Reflect.ownKeys(node)) {
          if (Array.isArray(node) && key === 'length') continue
          const desc = Reflect.getOwnPropertyDescriptor(node, key)
          if (desc === undefined || !('value' in desc)) continue
          const val: unknown = desc.value
          if (typeof val !== 'object' || val === null) continue
          if (byProxy.has(val) || byCopy.has(val)) {
            needsFullPass = true
            break
          }
          if (!byOrig.has(val) && isPlain(val) && !seenFresh.has(val)) {
            seenFresh.add(val)
            check.push(val)
          }
        }
      }
    }
    if (!needsFullPass) {
      const changed: Table = {}
      const before = new Map(rootOwn.map(([key, value]) => [key, value]))
      for (const key of before.keys()) {
        if (!Object.hasOwn(rootCopy, key))
          throw new TypeError(`a draft removed ${String(key)}, and a field is never removed`)
      }
      for (const key of Object.keys(rootCopy)) {
        const value: unknown = rootCopy[key]
        if (!before.has(key) || !Object.is(before.get(key), value)) changed[key] = value
      }
      return changed
    }
  }

  // Step 2: Single canonical graph pass over post-edit representations `rep(u) = changedDirty.get(u) ?? u`.
  // Every canonical node `u` is visited once using `canon(child)` edges, so `orig`, `copy`, and `proxy` always
  // collapse to the same graph vertex `u` and can never produce duplicate copies.
  const repOf = (u: object): object => changedDirty.get(u) ?? u

  interface Frame {
    readonly u: object
    readonly rep: object
    readonly keys: readonly PropertyKey[]
    next: number
    dirtyHit: boolean
    proxyHit: boolean
  }

  const visited = new Set<object>([data])
  const onStack = new Set<object>([data])
  const reachesDirty = new Set<object>()
  const holdsProxy = new Set<object>()
  const directProxy = new Set<object>()
  let hasCycle = false

  const makeFrame = (u: object): Frame => {
    const rep = repOf(u)
    return { u, rep, keys: Reflect.ownKeys(rep), next: 0, dirtyHit: changedDirty.has(u), proxyHit: false }
  }

  const stack: Frame[] = [makeFrame(data)]
  while (stack.length > 0) {
    const top = stack[stack.length - 1] as Frame
    if (top.next === top.keys.length) {
      stack.pop()
      onStack.delete(top.u)
      if (top.dirtyHit) reachesDirty.add(top.u)
      if (top.proxyHit) holdsProxy.add(top.u)
      const parent = stack[stack.length - 1]
      if (parent !== undefined) {
        if (top.dirtyHit) parent.dirtyHit = true
        if (top.proxyHit) parent.proxyHit = true
      }
      continue
    }
    const key = top.keys[top.next++] as PropertyKey
    if (Array.isArray(top.rep) && key === 'length') continue
    const desc = Reflect.getOwnPropertyDescriptor(top.rep, key)
    if (desc === undefined || !('value' in desc)) continue
    const raw: unknown = desc.value
    if (typeof raw !== 'object' || raw === null) continue
    if (byProxy.has(raw) || byCopy.has(raw)) {
      top.proxyHit = true
      directProxy.add(top.u)
    }
    const child = canon(raw)
    if (typeof child !== 'object' || child === null || !isPlain(child)) continue
    if (changedDirty.has(child) || reachesDirty.has(child)) top.dirtyHit = true
    if (holdsProxy.has(child)) top.proxyHit = true
    if (onStack.has(child)) {
      hasCycle = true
      continue
    }
    if (visited.has(child)) continue
    visited.add(child)
    onStack.add(child)
    stack.push(makeFrame(child))
  }

  // Exact reverse-BFS on canonical nodes whenever any cycle exists (handles all SCC cross-edges)
  if (hasCycle) {
    const reverse = new Map<object, object[]>()
    for (const u of visited) {
      const rep = repOf(u)
      for (const key of Reflect.ownKeys(rep)) {
        if (Array.isArray(rep) && key === 'length') continue
        const desc = Reflect.getOwnPropertyDescriptor(rep, key)
        if (desc === undefined || !('value' in desc)) continue
        const child = canon(desc.value)
        if (typeof child !== 'object' || child === null || !visited.has(child)) continue
        let parents = reverse.get(child)
        if (parents === undefined) {
          parents = []
          reverse.set(child, parents)
        }
        parents.push(u)
      }
    }
    const propagate = (seeds: Set<object>): void => {
      const q: object[] = [...seeds]
      for (let u = q.pop(); u !== undefined; u = q.pop()) {
        for (const p of reverse.get(u) ?? []) {
          if (!seeds.has(p)) {
            seeds.add(p)
            q.push(p)
          }
        }
      }
    }
    propagate(reachesDirty)
    propagate(holdsProxy)
  }

  // Step 3: Allocate AT MOST ONE output object `out.get(u)` per canonical node `u`.
  // A canonical node enters `out` iff:
  //   (a) it is in `reachesDirty` (mutated or reaches a mutated node), OR
  //   (b) it directly holds a proxy/copy reference (`directProxy`), OR
  //   (c) it is a locked/non-extensible fresh object reaching a proxy (`holdsProxy`).
  // Note: if a fresh non-extensible container enters `out` via (b)/(c), its ancestors must also rewrite their edge to it,
  // which is already guaranteed because any fresh object was assigned into a `changedDirty` node (so every ancestor of
  // a fresh object is already in `reachesDirty`, and any locked parent between them is in `holdsProxy`).
  const out = new Map<object, Table>()
  const inPlace = new Set<object>()

  const resolve = (value: unknown): unknown => {
    const c = canon(value)
    if (typeof c === 'object' && c !== null) {
      const mapped = out.get(c)
      if (mapped !== undefined) return mapped
    }
    return c
  }

  // First decide which canonical nodes need an entry in `out`
  const needOut = new Set<object>(reachesDirty)
  for (const u of directProxy) needOut.add(u)
  for (const u of holdsProxy) {
    if (!Object.isExtensible(repOf(u))) needOut.add(u)
  }

  // Allocate each output object once: only `changedDirty` copies (allocated by `materialize`) may be reused in place,
  // and only when no locked (non-writable, non-configurable) field needs remapping. Untouched original ancestors and
  // user-supplied objects are never mutated in place.
  for (const u of needOut) {
    const rep = repOf(u)
    if (changedDirty.has(u) && !hasLockedMappedField(rep, (v) => (needOut.has(canon(v) as object) ? {} : canon(v)))) {
      out.set(u, rep as Table)
      inPlace.add(u)
    } else {
      out.set(u, emptyLike(rep))
    }
  }

  // Step 4: Populate / rewrite every output object once using `resolve`, so every edge points to the unique output for
  // its canonical target and zero draft proxies can ever survive.
  for (const [u, dst] of out) {
    const rep = repOf(u)
    if (inPlace.has(u)) {
      for (const key of Reflect.ownKeys(dst)) {
        if (Array.isArray(dst) && key === 'length') continue
        const desc = Reflect.getOwnPropertyDescriptor(dst, key)
        if (desc === undefined || !('value' in desc)) continue
        const next = resolve(desc.value)
        if (!Object.is(desc.value, next)) {
          if (desc.writable === true) dst[key] = next
          else Object.defineProperty(dst, key, { ...desc, value: next })
        }
      }
    } else {
      // An untouched input ancestor from `data` never holds a draft proxy; only `changedDirty` copies and fresh
      // containers reaching a proxy may carry edit-applied freeze/seal/descriptor locks that should be preserved.
      const preserveLocks = changedDirty.has(u) || directProxy.has(u) || holdsProxy.has(u)
      for (const key of Reflect.ownKeys(rep)) {
        if (Array.isArray(rep) && key === 'length') continue
        const desc = Reflect.getOwnPropertyDescriptor(rep, key)
        if (desc === undefined) continue
        if ('value' in desc) {
          Object.defineProperty(dst, key, {
            ...desc,
            value: resolve(desc.value),
            ...(preserveLocks ? {} : { writable: true, configurable: true }),
          })
        } else {
          Object.defineProperty(dst, key, desc)
        }
      }
      if (preserveLocks) {
        if (Object.isFrozen(rep)) Object.freeze(dst)
        else if (Object.isSealed(rep)) Object.seal(dst)
        else if (!Object.isExtensible(rep)) Object.preventExtensions(dst)
      }
    }
  }

  const finalRoot = (out.get(data) ?? data) as Table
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
