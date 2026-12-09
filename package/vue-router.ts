// Superseding latest-wins bidirectional URL <-> state reconciliation for Vue routers.
//
// Keeps state definitions pure and router-free: the shell boots from `router.isReady()` via `given` and
// `initial(data)`, and calls `useRouteSync(router, route, bound, spec)` once in setup. Structurally typed against
// any router offering `push` and `replace` (such as `vue-router` 4/5 or typed `unplugin-vue-router`), importing only
// `vue` at runtime.
import { getCurrentScope, onScopeDispose, watch, type Ref } from 'vue'

/** Structural subset of a router (such as `vue-router`'s `Router`) needed for bidirectional sync. */
export interface RouteSyncRouter<To = unknown> {
  push(to: To): Promise<unknown>
  replace(to: To): Promise<unknown>
}

/** Structural subset of `@apackdev/state/vue`'s `Bound<V, E, S>` (or any reactive `{ state, send }` surface). */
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
  readonly readRoute: (this: void, route: NoInfer<Route>) => Slice
  /** Project the same slice from the state snapshot. */
  readonly readState: (this: void, value: NoInfer<V>) => Slice
  /** Structural equality between two slices (prevents echo loops and duplicate pushes). */
  readonly equal: (this: void, a: NoInfer<Slice>, b: NoInfer<Slice>) => boolean
  /** Build the event that applies a route change into the state. */
  readonly toEvent: (this: void, slice: NoInfer<Slice>) => E
  /**
   * Build the target router location for a state-driven slice change.
   * `route` is the current route, allowing callers to carry forward unmanaged query parameters or hash fragments.
   */
  readonly toLocation: (this: void, slice: NoInfer<Slice>, route: NoInfer<Route>) => To
  /**
   * Choose `'push'` (default for state-driven moves) or `'replace'` (default for same-slice state normalizations,
   * such as `list -> notFound`). `prev` is the current committed route slice.
   */
  readonly mode?: (this: void, next: NoInfer<Slice>, prev: NoInfer<Slice>, value: NoInfer<V>) => 'push' | 'replace'
  /** Optional error sink when the active navigation rejects (suppressed after disposal or superseding). */
  readonly onError?: (this: void, error: unknown) => void
}

/**
 * Reconciles a reactive route object bidirectionally with a running `@apackdev/state/vue` surface using superseding
 * latest-wins semantics.
 *
 * Preconditions:
 * - Intended for a booted shell state whose `bound.send` commits synchronously into `bound.state.value` (standard on
 *   window systems without a durability gate), not a late-starting child state that is `undefined` at mount.
 * - Same-slice normalizations are detected by snapshot reference change (`bound.state.value !== beforeValue`), so a
 *   state that ignores an event (keeping the same snapshot) never fights the router; a handler that normalizes a bad
 *   URL back to the previous slice must change `at` or a data field for the URL to be replaced.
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
    // Pass `allowNormalize = false` so a hostile/aborting guard on a normalization replace terminates in 1 step.
    const actual = spec.readRoute(route)
    lastRouteSlice = actual
    if (!spec.equal(actual, current)) applyRoute(actual, current, false)
  }

  const applyRoute = (next: Slice, before: Slice, allowNormalize = true): void => {
    const beforeValue = bound.state.value
    bound.send(spec.toEvent(next))
    const afterValue = bound.state.value
    const after = spec.readState(afterValue)
    // Advance lastStateSlice only when state accepted `next`:
    // - Ignored/refused/stopped (`afterValue === beforeValue`): keeps `before` so lastStateSlice is never poisoned.
    // - Normalized to a different slice (`after !== next`, `after !== before`): keeps `before` so the state watcher reconciles the URL.
    // - Normalized back to `before` while updating state (`afterValue !== beforeValue`, e.g. `list -> notFound`,
    //   `notFound -> notFound` with a new `missingId`, or a flat state setting an error): reconciles the URL directly.
    if (spec.equal(after, next)) {
      lastStateSlice = after
    } else if (allowNormalize && spec.equal(after, before) && afterValue !== beforeValue) {
      void syncToRouter(after, spec.mode?.(after, next, afterValue) !== 'push')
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

  const stop = (): void => {
    active = false
    stopState()
    stopRoute()
  }

  // 3. Mount-time self-healing if the component mounted before `router.isReady()` settled.
  // Clean up both watchers if mount-time reconciliation throws synchronously (avoids leaks in standalone calls).
  if (!spec.equal(lastRouteSlice, lastStateSlice)) {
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
