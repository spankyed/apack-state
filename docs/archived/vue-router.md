# Bidirectional `vue-router` Sync (`@apackdev/state/vue-router`)

Status: archived (implemented 2026-12-06 as `@apackdev/state/vue-router`). Structurally typed against any router
offering `push`/`replace` with zero `vue-router` peer dependency (only `@vue/runtime-core`), `toLocation(slice, route)`
for carrying forward unmanaged query/hash, and 100% Stryker mutation coverage; for the live contract see
[docs/api.md](../api.md).

## Problem

Connecting a Vue shell's `vue-router` instance to a running `@apackdev/state/vue` surface by hand is deceptively subtle.
Naive two-watcher bridges break in seven recurring ways:

- **Multi-field history corruption:** Watching URL params and query fields separately emits intermediate history entries
  when a single state step changes more than one field at once.
- **Ghost history and head-of-line blocking:** Serializing navigations in a FIFO queue behind a slow async guard lets
  `A → B (slow) → A` commit a ghost `B` entry to browser history and blocks `A → B (slow) → C` behind `B`.
- **Same-tick commit clobbering:** Because Vue's default watchers flush asynchronously (`flush: 'pre'`), a committing
  navigation `B` and a newer state intent `C` in the same turn can fire the route watcher ahead of (or behind) the state
  watcher, overwriting `C` back to `B` or flickering `B → C → B → C`.
- **Stale rejection hijacking:** In `vue-router` 4, guard throws and lazy-chunk failures reject inside `runGuardQueue`
  before cancellation checks run, so a superseded navigation can still reject and trigger an `onError` recovery that
  kicks the user off the newer active route.
- **Guard abort / redirect-to-current-route desync:** Checking `isNavigationFailure` bitmasks misses redirects that land
  back on the current route (`NavigationFailureType.duplicated`) and mixes error handling with reconciliation.
- **`lastStateSlice` poisoning and mount-time normalization:** Advancing the deduplication cursor unconditionally breaks
  when a substate (such as an unsaved-changes confirmation modal) ignores `ROUTE_SYNCED`, or when mount-time
  normalization rejects an invalid initial route (including same-slice transitions such as `list → notFound`).
- **Sticky history-mode flags:** Storing `historyMode: 'push' | 'replace'` inside state `data` leaks router mechanics
  into every transition handler.

## Design

### Pure state definitions, thin optional sub-entry

State definitions remain completely router-free so `apack-state-graph` reads their transitions and `initial(data)`
statically with `complete: true`:

- **Deep-link startup:** The shell awaits `router.isReady()` before calling `sys.start(...)`, passing the parsed initial
  URL slice via `given` and letting `initial(data)` choose the starting state.
- **One optional sub-entry (`@apackdev/state/vue-router`):** Depends on `vue-router` only as an optional peer dependency
  and exports `useRouteSync` (plus a typed `RouteSyncSpec`), accepting any `Bound<V, E, C>` without constraining `V`.

```ts
export interface RouteSyncSpec<V, E, Slice> {
  /** Parse the URL-owned slice atomically from the current route. */
  readRoute(route: RouteLocationNormalizedLoaded): Slice
  /** Project the same slice from the state snapshot. */
  readState(value: V): Slice
  /** Structural equality between two slices (prevents echo loops and duplicate pushes). */
  equal(a: Slice, b: Slice): boolean
  /** Build the event that applies a route change into the state. */
  toEvent(slice: Slice): E
  /** Build the target vue-router location for a state-driven slice change. */
  toLocation(slice: Slice): RouteLocationRaw
  /** Choose `'push'` (default) or `'replace'` from `(next, prevCommittedRoute, value)`. */
  mode?(next: Slice, prev: Slice, value: V): 'push' | 'replace'
  /** Optional error sink when the active navigation rejects (suppressed on disposal or superseding). */
  onError?(error: unknown): void
}

export function useRouteSync<V, E, Slice>(
  router: Pick<Router, 'push' | 'replace'>,
  route: RouteLocationNormalizedLoaded,
  bound: { readonly state: Readonly<Ref<V>>; readonly send: (event: E) => void },
  spec: RouteSyncSpec<NoInfer<V>, NoInfer<E>, Slice>,
): () => void
```

### Superseding latest-wins reconciliation

Rather than queueing navigations or inspecting `vue-router` failure bitmasks, `useRouteSync` tracks four small scalars
(`latestNav`, `inFlight`, `lastStateSlice`, `lastRouteSlice`) and delegates in-flight cancellation natively to
`vue-router`'s `pendingLocation`:

1. **State → route watcher (registered first):**
   - Deduplicates reactive re-evaluations via `spec.equal(next, lastStateSlice)` so unrelated state changes do not fire
     duplicate pushes or guard runs.
   - Advances `lastStateSlice = next` and snapshots `routeSlice = spec.readRoute(route)` (`lastRouteSlice = routeSlice`).
   - If `spec.equal(next, routeSlice)` and `inFlight === 0`, skips navigation.
   - If `spec.equal(next, routeSlice)` and `inFlight > 0` (`A → B (slow) → A`), calls `router.replace(toLocation(A))` so
     `vue-router` cancels `B` immediately via `pendingLocation` with zero ghost history entry and zero duplicate push.
   - Otherwise calls `router.push` or `router.replace` per `spec.mode?.(next, routeSlice, bound.state.value) ?? 'push'`.
2. **Route → state watcher (registered second):**
   - Does not block behind `inFlight`: an external `<RouterLink>` or Back/Forward commit updates state immediately and
     supersedes any in-flight push via `latestNav++`.
   - Tracks `prevRoute = lastRouteSlice; lastRouteSlice = next` and exits early when `spec.equal(next, prevRoute)` or
     `spec.equal(next, current)`.
   - Suppresses same-tick echoes of our own committed `lastStateSlice` when a newer state intent is already pending
     (`spec.equal(next, lastStateSlice) && !spec.equal(current, lastStateSlice)`).
3. **`applyRoute(next)` acceptance and normalization:**
   - Captures `before` and `readAt(bound.state.value)` (inspecting `'at' in value` without adding a weak-type constraint
     on `V`), dispatches `bound.send(spec.toEvent(next))`, and reads `after`.
   - Advances `lastStateSlice = after` only if `spec.equal(after, next)` — keeping `before` when `ROUTE_SYNCED` was
     ignored/refused/stopped (no poisoning) or normalized to a different slice (state watcher reconciles the URL).
   - When state normalized back to the previous slice via a state transition (`spec.equal(after, before)` and
     `afterAt !== beforeAt`, e.g. `list → notFound`), triggers `syncToRouter(after, mode)` directly.
4. **Epoch-guarded `syncToRouter` settlement:**
   - Captures rejections in `catch` and decrements `inFlight--` in `finally` before checking `!active || id !== latestNav`.
   - Invokes `spec.onError?.(error)` only when the navigation is still active and current, then re-checks
     `!active || id !== latestNav` and `spec.equal(readState(state), lastStateSlice)` so synchronous recovery sends or
     concurrent microtasks are never clobbered.
   - Reconciles whenever `!spec.equal(spec.readRoute(route), current)` (handling aborts, redirects, `duplicated`
     redirects back to the current route, and rejections uniformly without inspecting `vue-router` failure bitmasks).
5. **Mount-time self-healing and cleanup:**
   - Runs an initial `if (!spec.equal(lastRouteSlice, lastStateSlice)) applyRoute(lastRouteSlice)` after both watchers
     are registered, so mount-time normalization reconciles cleanly if mounted before `router.isReady()`.
   - Returns a `stop()` handle that sets `active = false` and stops both watchers, and auto-registers
     `onScopeDispose(stop)` when `getCurrentScope()` is active.

## Costs

- New package export (`./vue-router`) in `package.json`, `tsconfig.build.json`, API Extractor report (`etc/vue-router.api.md`),
  and optional peer dependency on `vue-router` (`^4`).
- Real `vue-router` devDependency (or router test double) and browser + Node verification in `checks/`.
- Stryker mutation coverage on the new entry point.

## Verification

- Atomic multi-field transitions produce a single `push` with no intermediate URL.
- `A → B (slow guard) → A` cancels `B` with zero ghost history entry; `A → B (slow) → C` commits `C` without waiting on `B`.
- Same-tick races between `B` committing and a newer `C` intent (both flush orders) never drop `C` or flicker.
- Stale/superseded navigation rejections suppress `onError` and never hijack the active route; active `onError` sync
  recovery sends are not clobbered by rollback.
- External `<RouterLink>`, guard aborts, redirects (including redirect-to-current-route), `locked` substates ignoring
  `ROUTE_SYNCED`, structural `notFound` `replace` + Back, mount-time and same-slice `list → notFound` normalization,
  flat states without `at`, out-of-scope `stop()`, unmount during in-flight rejection, and post-`sys.stop()` `router.back()`.
- Node + Chromium tests and 100% Stryker mutation kill rate on the new entry point.

## Open questions

1. Should `@apackdev/state/vue-router` also export a small `readSingle` helper for `LocationQueryValue | LocationQueryValue[]`
   and `string | string[]` params, or leave parsing entirely to callers?
2. Should `useRouteSync` accept a custom `preserveQuery` / merge hook so `router.replace(A)` on `A → B (slow) → A` does
   not strip unmanaged query params or hash fragments when `toLocation` omits them?
3. If an external navigation hits a broken route twice in a row while already in `notFound` (same `at` and same slice as
   `before`), should `spec` expose an optional `isNormalized?(value, next): boolean` predicate to distinguish re-normalization
   from an ignored event?
