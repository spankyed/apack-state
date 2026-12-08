// What a Vue component uses to read a running state and send it events.
//
//   const { provide, useState } = vueBinding<{ threads: typeof threads }>()
//   provide(app, system)                                   // once, where the app is made
//
//   const { state, send, child } = useState('threads')     // in a component's setup
//   const { state: thread } = useState(() => child('thread', props.id, threadState))
//
// A component reads and sends. It does not ask: an ask is work with an owner, and a component is not one.
import {
  computed,
  inject,
  onScopeDispose,
  shallowRef,
  toValue,
  watch,
  type App,
  type ComputedRef,
  type InjectionKey,
  type MaybeRefOrGetter,
  type ShallowRef,
} from 'vue'
import type { AnyEvent } from '../contract/index.ts'
import type { Asks, Read, Shape, State } from '../door/index.ts'
import { address, type Handle, type Owned, type Shown, type System } from '../runtime/index.ts'

const SYSTEM: InjectionKey<System> = Symbol.for('@apackdev/state/vue/system')

/** A state another started, by the name it is declared under, the key where it is one of many, and what it is. */
export type Child = <S extends Shape = Shape, E extends AnyEvent = AnyEvent, A extends Asks = Asks>(
  name: string,
  key?: string,
  of?: State<S, E, A>,
) => Owned<S, E, A>

/** A running state, as a component has it. */
export interface Bound<V, E extends AnyEvent> {
  /** Where it is and the fields there, as of the last step that left. It changes when a step that changed it leaves. */
  readonly state: ComputedRef<V>
  /** What is sent may be what was read from a state, as it is. */
  readonly send: (event: Read<E>) => void
  readonly child: Child
}

type AnyState = State<Shape, AnyEvent, Asks>
type BoundTo<X> = X extends State<infer S, infer E, Asks> ? Bound<Shown<S>, E> : never

/** What every component reading one address shares: one box, told by one subscription for the whole system. */
interface Boxes {
  readonly at: Map<string, { readonly box: ShallowRef<unknown>; readers: number }>
  readonly stop: () => void
}
const boxes = new WeakMap<System, Boxes>()

const reading = (system: System, ref: string): { readonly box: ShallowRef<unknown>; readonly done: () => void } => {
  let all = boxes.get(system)
  if (all === undefined) {
    const at: Boxes['at'] = new Map()
    const stop = system.subscribe((refs) => {
      for (const changed of refs) {
        const found = at.get(changed)
        if (found !== undefined) found.box.value = system.read({ ref: changed })
      }
    })
    all = { at, stop }
    boxes.set(system, all)
  }
  const found = all.at.get(ref) ?? { box: shallowRef<unknown>(system.read({ ref })), readers: 0 }
  all.at.set(ref, found)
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
    child: ((name: string, key?: string) => system.at(address(refOf(), name, key))) as Child,
  })

  /** Reads a state the window runs, by name. It keeps the last it read through a stop, until the state runs again. */
  function useState<K extends keyof Top & string>(name: K): BoundTo<Top[K]>
  /**
   * Reads a state another started. Given as a function, it is followed: when the handle it gives changes, as when a
   * prop does, this reads the other state from then on. It reads as nothing while that state is not running.
   */
  function useState<S extends Shape, E extends AnyEvent>(
    of: MaybeRefOrGetter<Handle<S, E>>,
  ): Bound<Shown<S> | undefined, E>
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
      const last = shallowRef(box.value)
      watch(box, (now) => now !== undefined && (last.value = now), { flush: 'sync' })
      const state = computed(() => {
        if (last.value === undefined) throw new Error(`${ref} is read by a component, and no state has run there`)
        return last.value
      })
      return bound(system, state, () => ref)
    }
    const held = shallowRef<{ readonly box: ShallowRef<unknown>; readonly done: () => void }>()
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
