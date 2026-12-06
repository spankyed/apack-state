// Superseding latest-wins bidirectional URL <-> state reconciliation for Vue routers.
//
// Keeps state definitions pure and router-free: the shell boots from `router.isReady()` via `given` and
// `initial(data)`, and calls `useRouteSync(router, route, bound, spec)` once in setup. Structurally typed against
// any router offering `push` and `replace` (such as `vue-router` 4/5 or typed `unplugin-vue-router`), importing only
// `@vue/runtime-core` at runtime.
import { getCurrentScope, onScopeDispose, watch, type Ref } from '@vue/runtime-core'

/** Structural subset of a router (such as `vue-router`'s `Router`) needed for bidirectional sync. */
export interface RouteSyncRouter<To = unknown> {
  push(to: To): Promise<unknown>
  replace(to: To): Promise<unknown>
}

/** Structural subset of `@apackdev/state/vue`'s `Bound<V, E, C>` (or any reactive `{ state, send }` surface). */
export interface RouteSyncBound<V, E> {
  readonly state: Readonly<Ref<V>>
  send(event: E): void
}

/**
 * Projection and reconciliation contract between a reactive route object and a running state surface.
 *
 * `equal` must be an equivalence relation over `Slice` (reflexive, symmetric, transitive) so echo loops, duplicate
 * pushes, and same-tick commit races are suppressed accurately.
 */
export interface RouteSyncSpec<V, E, Slice, Route, To> {
  /** Parse the URL-owned slice atomically from the current route. */
  readRoute(route: NoInfer<Route>): Slice
  /** Project the same slice from the state snapshot. */
  readState(value: NoInfer<V>): Slice
  /** Structural equality between two slices (prevents echo loops and duplicate pushes). */
  equal(a: NoInfer<Slice>, b: NoInfer<Slice>): boolean
  /** Build the event that applies a route change into the state. */
  toEvent(slice: NoInfer<Slice>): E
  /**
   * Build the target router location for a state-driven slice change.
   * `route` is the current route, allowing callers to carry forward unmanaged query parameters or hash fragments.
   */
  toLocation(slice: NoInfer<Slice>, route: NoInfer<Route>): To
  /**
   * Choose `'push'` (default for state-driven moves) or `'replace'` (default for same-slice state normalizations,
   * such as `list -> notFound`). `prev` is the current committed route slice.
   */
  mode?(next: NoInfer<Slice>, prev: NoInfer<Slice>, value: NoInfer<V>): 'push' | 'replace'
  /** Optional error sink when the active navigation rejects (suppressed after disposal or superseding). */
  onError?(error: unknown): void
}

const readAt = (value: unknown): unknown =>
  typeof value === 'object' && value !== null && 'at' in value ? (value as { readonly at?: unknown }).at : undefined

/**
 * Reconciles a reactive route object bidirectionally with a running `@apackdev/state/vue` surface using superseding
 * latest-wins semantics.
 *
 * Returns a `stop()` handle that cancels both watchers and suppresses any subsequent in-flight settlement; when called
 * inside an active Vue effect scope (such as component `setup()`), `stop` is also registered with `onScopeDispose`.
 */
export function useRouteSync<V, const E, const Slice, Route, const To>(
  router: RouteSyncRouter<To>,
  route: Route,
  bound: RouteSyncBound<V, E>,
  spec: RouteSyncSpec<V, E, Slice, Route, To>,
): () => void {
  let active = true
  let latestNav = {}
  let inFlight = 0
  let lastStateSlice = spec.readState(bound.state.value)
  let lastRouteSlice = spec.readRoute(route)

  const syncToRouter = async (slice: Slice, replace: boolean): Promise<void> => {
    const token = (latestNav = {})
    inFlight++
    let caught: { readonly error: unknown } | undefined
    try {
      const loc = spec.toLocation(slice, route)
      await (replace ? router.replace(loc) : router.push(loc))
    } catch (error) {
      caught = { error }
    } finally {
      inFlight--
    }
    if (!active || token !== latestNav) return
    if (caught) {
      spec.onError?.(caught.error)
      if (!active) return
    }
    // If state already moved ahead of lastStateSlice synchronously (e.g. `onError` sent a recovery event
    // or a concurrent microtask called `send` before Vue's pre-flush state watcher), let the state watcher dispatch it.
    const current = spec.readState(bound.state.value)
    if (!spec.equal(current, lastStateSlice)) return
    // No newer state intent: pull state back to the actual route whenever they disagree
    // (covers guard aborts, redirects, redirects back to the current route, cancelled navs, and rejections).
    const actual = spec.readRoute(route)
    lastRouteSlice = actual
    if (!spec.equal(actual, current)) applyRoute(actual, current)
  }

  const applyRoute = (next: Slice, before: Slice): void => {
    const beforeAt = readAt(bound.state.value)
    bound.send(spec.toEvent(next))
    const after = spec.readState(bound.state.value)
    // Advance lastStateSlice only when state accepted `next`:
    // - Ignored/refused/stopped (`after === before` and same `at`): keeps `before` so lastStateSlice is never poisoned.
    // - Normalized to a different slice (`after !== next`, `after !== before`): keeps `before` so the state watcher reconciles the URL.
    // - Normalized back to the previous slice via a state transition (e.g. `list -> notFound`): reconciles the URL directly.
    if (spec.equal(after, next)) {
      lastStateSlice = after
    } else if (spec.equal(after, before) && readAt(bound.state.value) !== beforeAt) {
      void syncToRouter(after, spec.mode?.(after, next, bound.state.value) !== 'push')
    }
  }

  // 1. State -> route (registered first so mount-time normalization in step 3 triggers reconciliation cleanly).
  // Wrap in a fresh 1-tuple so Vue never swallows a same-tick `A -> B -> A` round-trip on primitive or cached slices
  // behind `lastStateSlice`'s back; `spec.equal(next, lastStateSlice)` below performs the exact deduplication.
  const stopState = watch(
    () => [spec.readState(bound.state.value)] as const,
    ([next]) => {
      if (spec.equal(next, lastStateSlice)) return
      lastStateSlice = next
      const routeSlice = spec.readRoute(route)
      lastRouteSlice = routeSlice
      const sameAsRoute = spec.equal(next, routeSlice)
      // When nothing is in flight and the route already matches, skip navigation.
      // When a navigation IS in flight (e.g. A -> B (slow) -> A), call `router.replace(A)` so vue-router
      // cancels B immediately via `pendingLocation` with zero ghost B entry and zero duplicate push.
      if (sameAsRoute && inFlight === 0) return
      void syncToRouter(next, sameAsRoute || spec.mode?.(next, routeSlice, bound.state.value) === 'replace')
    },
  )

  // 2. Route -> state (back/forward, deep links, external <RouterLink> / redirects).
  const stopRoute = watch(
    () => [spec.readRoute(route)] as const,
    ([next]) => {
      const prevRoute = lastRouteSlice
      lastRouteSlice = next
      if (spec.equal(next, prevRoute)) return
      const current = spec.readState(bound.state.value)
      if (spec.equal(next, current)) return
      // An echo of our own committed lastStateSlice must not clobber a newer unflushed state intent.
      if (spec.equal(next, lastStateSlice)) return
      latestNav = {}
      applyRoute(next, current)
    },
  )

  // 3. Mount-time self-healing if the component mounted before `router.isReady()` settled.
  if (!spec.equal(lastRouteSlice, lastStateSlice)) applyRoute(lastRouteSlice, lastStateSlice)

  const stop = (): void => {
    active = false
    stopState()
    stopRoute()
  }
  if (getCurrentScope()) onScopeDispose(stop)
  return stop
}
