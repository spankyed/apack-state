// What a Vue component uses to read a running state and tell it things.
//
//   const { provide, useState } = vueBinding<{ threads: typeof threadsSurface }>()
//
//   provide(app, system)                                          // once, where the app is made
//
//   <script setup lang="ts">
//   const { state: threads, send, child } = useState('threads')
//   const { state: thread } = useState(() => child('thread', props.threadId))   // one of many, following the prop
//   </script>
//
//   <template>
//     <h1>{{ threads.data.titles[id] }}</h1>                       <!-- renders again when a title changes -->
//     <p v-if="thread">{{ thread.data.messages.length }}</p>      <!-- nothing while that thread is not running -->
//     <button @click="send({ type: 'OPEN_THREAD', threadId })">Open</button>
//   </template>
//
// What `useState` gives is taken apart by name, as Vue's composables are: a ref that a component's setup holds by
// name is read in its template without `.value`. In the script it is `threads.value`.
//
// A component reads and sends. It does not ask: an ask is work with an owner, and a component is not one. What a
// component needs done, it sends to a state, whose `run` does it.
import {
  computed,
  getCurrentScope,
  inject,
  onScopeDispose,
  shallowRef,
  toValue,
  watch,
  type App,
  type ComputedRef,
  type InjectionKey,
  type MaybeRefOrGetter,
} from '@vue/runtime-core'
import { mirrors, type Shared } from './mirror.ts'
import type { System } from './kernel.ts'
import type { AllStarts, AnyEvent, AnyState, Asks, Each, HandleOf, Read, Started, State, Value } from './types.ts'

const SYSTEM: InjectionKey<System> = Symbol.for('@apackdev/state/vue/system')

/** Reaching a state that this one starts: by the name it is declared under, and by key where there is one for each. */
export type Child<C> = <K extends keyof C & string>(
  name: K,
  ...key: C[K] extends Each<any> ? [key: string] : []
) => HandleOf<C[K]>

/** A running state, as a component has it. */
export interface Bound<V, E extends AnyEvent, C> {
  /** What it is: where it is and the data there. Whatever reads a place in it runs again when that place changes. */
  readonly state: ComputedRef<V>
  send(event: Read<E>): void
  readonly child: Child<C>
}
export type BoundTo<X> = X extends State<infer S, infer E, any, any> ? Bound<Value<S>, E, AllStarts<S>> : never

/**
 * `Top` is what the window runs at its outermost, by the name each is started under. In the app a pack's generated
 * facade would give it, so a name that is not running does not compile. Pass `resolve` to map bare own-pack surface
 * names to qualified runtime refs (applied to string `useState(name)` calls, never to `Started` child handles).
 *
 * `resolve` must be a pure, deterministic function returning a non-empty string (never dynamic runtime lookups).
 * Valid results are memoized per binding instance; throwing or returning an empty/non-string value fails fast in `setup()`.
 */
export function vueBinding<Top extends Record<string, AnyState>>(resolve?: (name: string) => string) {
  const resolved = new Map<string, string>()
  const resolveName = (name: string): string => {
    if (!resolve) return name
    const cached = resolved.get(name)
    if (cached !== undefined) return cached
    const target = resolve(name)
    if (typeof target !== 'string' || !target)
      throw new Error(`vueBinding resolver for ${name} must return a non-empty string`)
    resolved.set(name, target)
    return target
  }
  /**
   * Reads a state the window runs, by name. Retains its last committed snapshot per `useState` call across a
   * synchronous stop (including through Vue teardown hooks) until the state starts again under the same ref.
   */
  function useState<K extends keyof Top & string>(name: K): BoundTo<Top[K]>
  /**
   * Reads a state another started. Given as a function, it is followed: when the handle it returns changes, as when
   * a prop does, this reads the other state from then on. It reads as nothing while its state is not running.
   */
  function useState<V extends { data: object }, E extends AnyEvent, C>(
    of: MaybeRefOrGetter<Started<V, E, Asks, C>>,
  ): Bound<V | undefined, E, C>
  function useState(
    source: string | MaybeRefOrGetter<{ readonly ref: string }>,
  ): Bound<unknown, AnyEvent, Record<string, never>> {
    const system = inject(SYSTEM)
    if (!system)
      throw new Error('No system was provided to this app. Call `provide(app, system)` where the app is made')
    const all = mirrors(system)
    const bound = (
      state: ComputedRef<unknown>,
      refOf: () => string,
    ): Bound<unknown, AnyEvent, Record<string, never>> => ({
      state,
      send: (event) => system.send({ ref: refOf() } as never, event as never),
      child: ((name: string, key?: string) =>
        (system.child as (of: { ref: string }, name: string, key?: string) => unknown)(
          { ref: refOf() },
          name,
          key,
        )) as never,
    })

    if (typeof source === 'string') {
      const target = resolveName(source)
      const held = all.acquire(target)
      // Each top-level `useState` keeps its own snapshot of the last live `Shown` object so that a synchronous stop
      // leaves this caller's reads intact through Vue teardown (including `onUnmounted` and child unmounts, which run
      // after `instance.scope.stop()`) without leaking pre-stop snapshots into newly mounted callers.
      const snapshot = shallowRef(held.box.now)
      watch(
        () => held.box.now,
        (now) => {
          if (now !== undefined) snapshot.value = now
        },
        { flush: 'sync' },
      )
      if (getCurrentScope())
        onScopeDispose(() => {
          all.release(held)
        })
      return bound(
        computed(() => snapshot.value),
        () => target,
      )
    }

    const ref = computed(() => toValue(source).ref)

    // One mirror is held at a time, taken before the one before is let go, so that a state both name is not dropped
    // and made again. It is swapped as the handle changes, before anything reads through it.
    const current = shallowRef<Shared>()
    let held: Shared | undefined
    watch(
      ref,
      (now) => {
        const next = all.acquire(now)
        if (held) all.release(held)
        held = next
        current.value = next
      },
      { immediate: true, flush: 'sync' },
    )
    if (getCurrentScope())
      onScopeDispose(() => {
        if (held) all.release(held)
        held = undefined
      })

    return bound(
      computed(() => current.value!.box.now),
      () => ref.value,
    )
  }

  return {
    /** Gives an app the system its components read. */
    provide: (app: App, system: System): void => {
      app.provide(SYSTEM, system)
    },
    useState,
  }
}
