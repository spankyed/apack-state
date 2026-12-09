// Superseding latest-wins bidirectional URL <-> state reconciliation for Vue routers.
//
// Keeps state definitions pure and router-free: the shell boots from `router.isReady()` via `given` and
// `initial(data)`, and calls `useRouteSync(router, bound, spec)` once (either in `setup()` for automatic
// `onScopeDispose` teardown, or at app bootstrap right after `await router.isReady()`). Structurally typed against
// any router offering `currentRoute`, `push`, and `replace` (such as `vue-router` 4/5 or typed `unplugin-vue-router`),
// importing only `vue` at runtime.
import { getCurrentScope, onScopeDispose, watch, type Ref } from 'vue'

/** Structural subset of a router (such as `vue-router`'s `Router`) needed for bidirectional sync. */
export interface RouteSyncRouter<Route = unknown, To = unknown> {
  readonly currentRoute: Readonly<Ref<Route>>
  push(to: To): Promise<unknown>
  replace(to: To): Promise<unknown>
}

/** Structural subset of `@apackdev/state/vue`'s `Bound<V, E, S>` (or any reactive `{ state, send }` surface). */
export interface RouteSyncBound<V, E> {
  readonly state: Readonly<Ref<V>>
  send(event: E): void
}

/**
 * Projection and reconciliation contract between a reactive router and a running state surface.
 *
 * When provided, `equal` must be an equivalence relation over `Slice` (reflexive, symmetric, transitive). When
 * omitted, a built-in shallow equality check compares primitives, flat arrays, and flat plain objects (including
 * array-valued fields such as multi-value query params).
 */
export interface RouteSyncSpec<V, E, Slice, Route, To> {
  /** Parse the URL-owned slice atomically from the current route. */
  readonly readRoute: (this: void, route: NoInfer<Route>) => Slice
  /** Project the same slice from the state snapshot. */
  readonly readState: (this: void, value: NoInfer<V>) => Slice
  /** Optional structural equality between two slices (defaults to shallow equality over primitives, arrays, and records). */
  readonly equal?: (this: void, a: NoInfer<Slice>, b: NoInfer<Slice>) => boolean
  /** Build the event that applies a route change into the state. */
  readonly toEvent: (this: void, slice: NoInfer<Slice>) => E
  /**
   * Build the target router location for a state-driven slice change.
   * `route` is the current route, allowing callers to carry forward unmanaged query parameters or hash fragments.
   */
  readonly toLocation: (this: void, slice: NoInfer<Slice>, route: NoInfer<Route>) => To
  /**
   * Choose `'push'` (default for state-driven moves) or `'replace'` (default for route-driven normalizations,
   * such as `list -> notFound` or `detail -> notFound`). `prev` is the current committed route slice.
   */
  readonly mode?: (this: void, next: NoInfer<Slice>, prev: NoInfer<Slice>, value: NoInfer<V>) => 'push' | 'replace'
  /** Optional error sink when the active navigation rejects (suppressed after disposal or superseding). */
  readonly onError?: (this: void, error: unknown) => void
}

const isPlain = (value: unknown): value is Record<string, unknown> => {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false
  const proto: unknown = Object.getPrototypeOf(value)
  return proto === Object.prototype || proto === null
}

const sameArray = (a: readonly unknown[], b: readonly unknown[]): boolean => {
  if (a.length !== b.length) return false
  for (let i = 0; i < a.length; i++) if (!Object.is(a[i], b[i])) return false
  return true
}

/** Shallow equivalence relation over primitives, flat arrays, and flat plain objects (with 1-level array fields). */
const shallowEqual = (a: unknown, b: unknown): boolean => {
  if (Object.is(a, b)) return true
  if (Array.isArray(a) || Array.isArray(b)) return Array.isArray(a) && Array.isArray(b) && sameArray(a, b)
  if (!isPlain(a) || !isPlain(b) || Object.getPrototypeOf(a) !== Object.getPrototypeOf(b)) return false
  const keys = Object.keys(a)
  if (keys.length !== Object.keys(b).length) return false
  for (const key of keys) {
    if (!Object.hasOwn(b, key)) return false
    const av = a[key]
    const bv = b[key]
    if (Object.is(av, bv)) continue
    if (Array.isArray(av) && Array.isArray(bv) && sameArray(av, bv)) continue
    return false
  }
  return true
}

/**
 * Reconciles a reactive router bidirectionally with a running `@apackdev/state/vue` surface using superseding
 * latest-wins semantics.
 *
 * Preconditions:
 * - Intended for a booted shell state whose `bound.send` commits synchronously into `bound.state.value` (standard on
 *   window systems without a durability gate), not a late-starting child state that is `undefined` at mount.
 * - Route-driven normalizations are detected by snapshot reference change (`bound.state.value !== beforeValue`), so a
 *   state that ignores an event (keeping the same snapshot) never fights the router; a handler that normalizes a bad
 *   URL back to the previous slice must change `at` or a data field for the URL to be replaced.
 *
 * Returns a `stop()` handle that cancels both watchers and suppresses any subsequent in-flight settlement; when called
 * inside an active Vue effect scope (such as component `setup()`), `stop` is also registered with `onScopeDispose`.
 */
export function useRouteSync<V, const E, const Slice, Route, const To>(
  router: RouteSyncRouter<Route, To>,
  bound: RouteSyncBound<V, E>,
  spec: RouteSyncSpec<V, E, Slice, Route, To>,
): () => void {
  const same = spec.equal ?? shallowEqual
  let active = true
  let pendingNav: object | undefined
  let lastStateSlice = spec.readState(bound.state.value)
  let lastRouteSlice = spec.readRoute(router.currentRoute.value)

  const syncToRouter = async (slice: Slice, replace: boolean, fromNormalize = false): Promise<void> => {
    const token = (pendingNav = {})
    let caught: { readonly error: unknown } | undefined
    try {
      const loc = spec.toLocation(slice, router.currentRoute.value)
      await (replace ? router.replace(loc) : router.push(loc))
    } catch (error) {
      caught = { error }
    }
    if (!active || token !== pendingNav) return
    pendingNav = undefined
    if (caught) {
      spec.onError?.(caught.error)
      if (!active) return
    }
    // If state already moved ahead of lastStateSlice synchronously (e.g. `onError` sent a recovery event
    // or a concurrent microtask called `send` before Vue's pre-flush state watcher), let the state watcher dispatch it.
    const current = spec.readState(bound.state.value)
    if (!same(current, lastStateSlice)) return
    // No newer state intent: pull state back to the actual route whenever they disagree
    // (covers guard aborts, redirects, redirects back to the current route, cancelled navs, and rejections).
    // When this navigation was itself a normalization, disallow re-normalizing on abort so hostile guards end in 1 step.
    const actual = spec.readRoute(router.currentRoute.value)
    lastRouteSlice = actual
    if (!same(actual, current)) applyRoute(actual, current, !fromNormalize)
  }

  const applyRoute = (next: Slice, before: Slice, allowNormalize = true): void => {
    const beforeValue = bound.state.value
    bound.send(spec.toEvent(next))
    const afterValue = bound.state.value
    const after = spec.readState(afterValue)
    // - Accepted `next` (`same(after, next)`): advance `lastStateSlice`.
    // - Ignored/refused/stopped (`afterValue === beforeValue` and `same(after, before)`): keep `lastStateSlice` unpoisoned.
    // - Normalized (`!same(after, next)` with `afterValue !== beforeValue`, whether `after` matches `before` like
    //   `list -> notFound` or differs like `detail -> notFound`): advance `lastStateSlice` and reconcile the URL
    //   directly (defaulting to `'replace'`), bounded to 1 step via `allowNormalize`.
    if (same(after, next)) {
      lastStateSlice = after
    } else if (afterValue !== beforeValue) {
      lastStateSlice = after
      if (allowNormalize) void syncToRouter(after, spec.mode?.(after, next, afterValue) !== 'push', true)
    }
  }

  // 1. State -> route (registered first so same-tick state intent runs ahead of route watcher).
  // Wrap in a fresh 1-tuple so Vue never swallows a same-tick `A -> B -> A` round-trip on primitive or cached slices
  // behind `lastStateSlice`'s back; `same(next, lastStateSlice)` below performs the exact deduplication.
  const stopState = watch(
    () => [spec.readState(bound.state.value)] as const,
    ([next]) => {
      if (same(next, lastStateSlice)) return
      lastStateSlice = next
      const routeSlice = spec.readRoute(router.currentRoute.value)
      lastRouteSlice = routeSlice
      const sameAsRoute = same(next, routeSlice)
      // When nothing is pending and the route already matches, skip navigation.
      // When a navigation IS pending (e.g. A -> B (slow) -> A), call `router.replace(A)` so vue-router
      // cancels B immediately via `pendingLocation` with zero ghost B entry and zero duplicate push.
      if (sameAsRoute && pendingNav === undefined) return
      void syncToRouter(next, sameAsRoute || spec.mode?.(next, routeSlice, bound.state.value) === 'replace')
    },
  )

  // 2. Route -> state (back/forward, deep links, external <RouterLink> / redirects).
  const stopRoute = watch(
    () => [spec.readRoute(router.currentRoute.value)] as const,
    ([next]) => {
      const prevRoute = lastRouteSlice
      lastRouteSlice = next
      if (same(next, prevRoute)) return
      const current = spec.readState(bound.state.value)
      if (same(next, current)) return
      // An echo of our own committed lastStateSlice must not clobber a newer unflushed state intent.
      if (same(next, lastStateSlice)) return
      pendingNav = undefined
      applyRoute(next, current)
    },
  )

  const stop = (): void => {
    active = false
    pendingNav = undefined
    stopState()
    stopRoute()
  }

  // 3. Mount-time self-healing if mounted before `router.isReady()` settled.
  // Clean up both watchers if mount-time reconciliation throws synchronously (avoids leaks in standalone calls).
  if (!same(lastRouteSlice, lastStateSlice)) {
    try {
      applyRoute(lastRouteSlice, lastStateSlice)
    } catch (error) {
      stop()
      throw error
    }
  }

  if (getCurrentScope()) onScopeDispose(stop)
  return stop
}
