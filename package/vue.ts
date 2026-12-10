// What a Vue component uses to read a running state and send it events.
//
//   const { provide, useState } = vueBinding<{ threads: typeof threads }>()
//   provide(app, system)                                   // once, where the app is made
//
//   const { state, send, child } = useState('threads')     // in a component's setup
//   const { state: thread } = useState(() => child('thread', props.id))
//
// A component reads and sends. It does not ask: an ask is work with an owner, and a component is not one.
//
// Each running state is mirrored a field at a time: top-level `data` fields, `at`, `pending`, and `armed` are tracked
// apart so a step that replaces other fields does not re-run a reader of unchanged ones. Values are compared by
// identity (`Object.is`) and handed out as the kernel froze them, never copied and never deep-proxied.
import {
  computed,
  inject,
  onScopeDispose,
  shallowReactive,
  shallowReadonly,
  shallowRef,
  toValue,
  watch,
  type App,
  type ComputedRef,
  type InjectionKey,
  type MaybeRefOrGetter,
  type ShallowRef,
} from 'vue'
import type { AnyEvent, Armed, Pending, Value } from '../contract/index.ts'
import type { AnyState, Asks, Read, Shape, State } from '../door/index.ts'
import { address, type ChildOf, type Handle, type Shown, type System } from '../runtime/index.ts'

const SYSTEM: InjectionKey<System> = Symbol.for('@apackdev/state/vue/system')

/** A running state of the shape `S`, as a component has it. */
export interface Bound<V, E extends AnyEvent, S = Shape> {
  /** Where it is and the fields there, as of the last step that left. Each field is tracked apart. */
  readonly state: ComputedRef<V>
  /** What is sent may be what was read from a state, as it is. Resolves once the step leaves, or rejects if its commit fails. */
  readonly send: (event: Read<E>) => Promise<void>
  /**
   * A state it started, by the name it is declared under and the key where it is one of many, as the shape says it
   * starts: its handle is that state's.
   */
  readonly child: ChildOf<S>
}

/** What `useState` gives for a state the window runs by name. */
export type BoundTo<X> = X extends State<infer S, infer E, Asks> ? Bound<Shown<S>, E, S> : never

/** A read-only reactive record backed by a Vue `shallowReactive(Map)`, so every string key is tracked safely. */
interface Tracked<V> {
  readonly raw: Map<string | symbol, V>
  readonly map: Map<string | symbol, V>
  readonly view: Readonly<Record<string, V>>
}

interface TrackedGroup {
  readonly outer: Tracked<boolean | number | Readonly<Record<string, true>>>
  readonly each: Map<string, Tracked<true>>
}

interface Mirror {
  readonly whole: { at: string }
  readonly view: Value
  readonly data: Tracked<unknown>
  readonly pending: TrackedGroup
  readonly armed: TrackedGroup
  lastData: Value['data']
  lastPending: Value['pending']
  lastArmed: Value['armed']
}

const EMPTY_RECORD: Readonly<Record<string, never>> = Object.freeze(Object.create(null))

const readValue = (system: System, ref: string): Value | undefined => {
  const raw = system.read({ ref }) as Partial<Value> | undefined
  if (raw === undefined) return undefined
  if (raw.at !== undefined && raw.data !== undefined && raw.pending !== undefined && raw.armed !== undefined) {
    return raw as Value
  }
  return {
    at: raw.at ?? '',
    data: raw.data ?? EMPTY_RECORD,
    pending: raw.pending ?? EMPTY_RECORD,
    armed: raw.armed ?? EMPTY_RECORD,
  }
}

const deny = (): false => false

const tracked = <V>(proto: object | null): Tracked<V> => {
  const raw = new Map<string | symbol, V>()
  const map = shallowReactive(raw)
  const view = new Proxy(Object.create(proto) as Record<string, V>, {
    get: (_, prop, receiver) => {
      if (map.has(prop)) return map.get(prop)
      if (prop === '__v_isReactive' || prop === '__v_isShallow' || prop === '__v_isReadonly') return true
      return proto !== null ? Reflect.get(proto, prop, receiver) : undefined
    },
    has: (_, prop) => map.has(prop) || (proto !== null && prop in proto),
    ownKeys: () => [...map.keys()],
    getOwnPropertyDescriptor: (_, prop) =>
      raw.has(prop) ? { configurable: true, enumerable: true, writable: false, value: raw.get(prop) } : undefined,
    set: deny,
    deleteProperty: deny,
    defineProperty: deny,
    setPrototypeOf: deny,
    preventExtensions: deny,
  })
  return { raw, map, view }
}

const syncData = (into: Tracked<unknown>, from: Readonly<Record<string, unknown>>): void => {
  for (const key of into.raw.keys()) {
    if (!Object.hasOwn(from, key)) into.map.delete(key)
  }
  for (const [key, value] of Object.entries(from)) {
    if (!into.raw.has(key) || !Object.is(into.raw.get(key), value)) into.map.set(key, value)
  }
}

const syncGroup = (into: TrackedGroup, from: Readonly<Record<string, Pending | Armed>>): void => {
  for (const key of into.outer.raw.keys()) {
    if (!Object.hasOwn(from, key)) {
      if (typeof key === 'string') into.each.delete(key)
      into.outer.map.delete(key)
    }
  }
  for (const [name, value] of Object.entries(from)) {
    if (value === null || typeof value !== 'object') {
      into.each.delete(name)
      if (!into.outer.raw.has(name) || !Object.is(into.outer.raw.get(name), value)) {
        into.outer.map.set(name, value)
      }
      continue
    }
    let keys = into.each.get(name)
    if (keys === undefined) {
      keys = tracked<true>(null)
      for (const k of Object.keys(value)) keys.map.set(k, true)
      into.each.set(name, keys)
      into.outer.map.set(name, keys.view)
    } else {
      for (const k of keys.raw.keys()) {
        if (!Object.hasOwn(value, k)) keys.map.delete(k)
      }
      for (const k of Object.keys(value)) {
        if (!keys.raw.has(k)) keys.map.set(k, true)
      }
    }
  }
}

const makeGroup = (from: Readonly<Record<string, Pending | Armed>>): TrackedGroup => {
  const group: TrackedGroup = { outer: tracked(null), each: new Map() }
  syncGroup(group, from)
  return group
}

const makeMirror = (now: Value): Mirror => {
  const data = tracked<unknown>(Object.prototype)
  syncData(data, now.data)
  const pending = makeGroup(now.pending)
  const armed = makeGroup(now.armed)
  const whole = shallowReactive({
    at: now.at,
    data: data.view,
    pending: pending.outer.view,
    armed: armed.outer.view,
  })
  return {
    whole,
    view: shallowReadonly(whole) as Value,
    data,
    pending,
    armed,
    lastData: now.data,
    lastPending: now.pending,
    lastArmed: now.armed,
  }
}

const syncMirror = (mirror: Mirror, now: Value): void => {
  if (mirror.whole.at !== now.at) mirror.whole.at = now.at
  if (mirror.lastData !== now.data) {
    syncData(mirror.data, now.data)
    mirror.lastData = now.data
  }
  if (mirror.lastPending !== now.pending) {
    syncGroup(mirror.pending, now.pending)
    mirror.lastPending = now.pending
  }
  if (mirror.lastArmed !== now.armed) {
    syncGroup(mirror.armed, now.armed)
    mirror.lastArmed = now.armed
  }
}

interface Entry {
  readonly box: ShallowRef<Value | undefined>
  mirror: Mirror | undefined
  readers: number
}

/** What every component reading one address shares: one mirror, told by one subscription for the whole system. */
interface Boxes {
  readonly at: Map<string, Entry>
  readonly stop: () => void
}
const boxes = new WeakMap<System, Boxes>()

const reading = (
  system: System,
  ref: string,
): { readonly box: ShallowRef<Value | undefined>; readonly done: () => void } => {
  let all = boxes.get(system)
  if (all === undefined) {
    const at: Boxes['at'] = new Map()
    const stop = system.subscribe((refs) => {
      for (const changed of refs) {
        const found = at.get(changed)
        if (found === undefined) continue
        const now = readValue(system, changed)
        if (now === undefined) {
          // Leave the previous mirror intact so named readers keep their last values through a stop.
          found.mirror = undefined
          found.box.value = undefined
        } else if (found.mirror === undefined) {
          const mirror = makeMirror(now)
          found.mirror = mirror
          found.box.value = mirror.view
        } else {
          syncMirror(found.mirror, now)
        }
      }
    })
    all = { at, stop }
    boxes.set(system, all)
  }
  let found = all.at.get(ref)
  if (found === undefined) {
    const initial = readValue(system, ref)
    const mirror = initial === undefined ? undefined : makeMirror(initial)
    found = { box: shallowRef<Value | undefined>(mirror?.view), mirror, readers: 0 }
    all.at.set(ref, found)
  }
  found.readers += 1
  const mine = all
  return {
    box: found.box,
    done: () => {
      found.readers -= 1
      if (found.readers > 0) return
      mine.at.delete(ref)
      if (mine.at.size > 0) return
      mine.stop()
      boxes.delete(system)
    },
  }
}

/**
 * `Top` is what the window runs at its outermost, by the name each is started under, so that a name that does not
 * run there does not compile. `resolve` makes the name a component writes the address its system knows; it is not
 * given the address of a state another started.
 */
export const vueBinding = <Top extends Readonly<Record<string, AnyState>>>(resolve?: (name: string) => string) => {
  const bound = (system: System, state: ComputedRef<unknown>, refOf: () => string): Bound<unknown, AnyEvent> => ({
    state,
    send: (event) => system.send({ ref: refOf() }, event as never),
    child: ((name: string, key?: string) => system.at(address(refOf(), name, key))) as ChildOf<Shape>,
  })

  /** Reads a state the window runs, by name. It keeps the last it read through a stop, until the state runs again. */
  function useState<K extends keyof Top & string>(name: K): BoundTo<Top[K]>
  /**
   * Reads a state another started. Given as a function, it is followed: when the handle it gives changes, as when a
   * prop does, this reads the other state from then on. It reads as nothing while that state is not running.
   */
  function useState<S extends Shape, E extends AnyEvent, A extends Asks>(
    of: MaybeRefOrGetter<Handle<S, E, A>>,
  ): Bound<Shown<S> | undefined, E, S>
  function useState(source: string | MaybeRefOrGetter<{ readonly ref: string }>): Bound<unknown, AnyEvent> {
    const system = inject(SYSTEM)
    if (system === undefined) {
      throw new Error('No system was provided to this app. Call `provide(app, system)` where the app is made')
    }
    if (typeof source === 'string') {
      const ref = resolve === undefined ? source : resolve(source)
      const { box, done } = reading(system, ref)
      onScopeDispose(done)
      // A component that is being taken down still reads what it last drew
      const last = shallowRef<Value | undefined>(box.value)
      watch(box, (now) => now !== undefined && (last.value = now), { flush: 'sync' })
      const state = computed(() => {
        if (last.value === undefined) throw new Error(`${ref} is read by a component, and no state has run there`)
        return last.value
      })
      return bound(system, state, () => ref)
    }
    const held = shallowRef<{ readonly box: ShallowRef<Value | undefined>; readonly done: () => void }>()
    watch(
      () => toValue(source).ref,
      (ref) => {
        held.value?.done()
        held.value = reading(system, ref)
      },
      { immediate: true, flush: 'sync' },
    )
    onScopeDispose(() => held.value?.done())
    return bound(
      system,
      computed(() => held.value?.box.value),
      () => toValue(source).ref,
    )
  }

  return {
    /** Gives an app the system its components read. */
    provide: (app: App, system: System): void => void app.provide(SYSTEM, system),
    useState,
  }
}
