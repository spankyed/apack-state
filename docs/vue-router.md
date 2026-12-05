# Syncing `vue-router` with `@apackdev/state/vue`

`@apackdev/state/vue` intentionally has no `vue-router` dependency: syncing URL params and query fields with a running
state is a small, structural bridge in Vue's own `setup()`. This guide covers:

1. **Deep-link startup** via `given` + `initial(data)`
2. **Atomic multi-field two-way sync** with a reusable `useRouteSync` composable that handles:
   - multi-param/query transitions in a single history entry (no intermediate URLs)
   - `router.push` vs `router.replace` (avoiding Back-button redirect traps on 404/deleted-resource normalization)
   - async navigation guard cancellation & redirect reconciliation (with stale-promise protection)
   - teardown safety across synchronous `sys.stop()`

All four behaviors are verified in [checks/vue-check.mts](../checks/vue-check.mts) (both Node and Chromium).

---

## Design principle

Keep the state definition pure and router-free:
- **Route → state** enters at startup via `given` (with `initial(data)` for deep links) and over time via a single
  atomic event (for example `ROUTE_SYNCED`).
- **State → route** lives in one shell component (or composable) that projects the URL-owned fields into a single
  slice value, compares it structurally against the current route, and calls `router.push` or `router.replace` **only
  when the slice differs**.

Because both directions guard on structural equality over the **whole route slice**, deep links, multi-field
programmatic moves, and browser back/forward navigation converge in one step with zero echo loops and zero
intermediate history entries.

---

## 1. Deep-link startup via `given` and `initial(data)`

Pass every URL-owned field into `sys.start(...)` via `given` and derive the initial substate with `initial(data)`.
Track whether the last state move was a normalization (such as a 404 clearing a missing thread) so the router sync
knows to use `router.replace` rather than `router.push`:

```ts
import { given, state } from '@apackdev/state'

export type Panel = 'chat' | 'diff'
export type RouteSlice = { readonly id: string | null; readonly panel: Panel }

type ThreadsShape = {
  data: {
    selectedId: string | null
    panel: Panel
    historyMode: 'push' | 'replace'
  }
  states: { list: {}; detail: {} }
}

type ThreadsEvent =
  | { type: 'ROUTE_SYNCED'; id: string | null; panel: Panel }
  | { type: 'OPEN'; id: string; panel: Panel }
  | { type: 'NOT_FOUND' }

export const threadsSurface = state<ThreadsShape, ThreadsEvent>()({
  data: { selectedId: given, panel: given, historyMode: 'push' },
  initial: ({ selectedId }) => (selectedId ? 'detail' : 'list'),
  on: {
    ROUTE_SYNCED: ({ id, panel }) => ({
      at: id ? 'detail' : 'list',
      data: { selectedId: id, panel, historyMode: 'push' },
    }),
    OPEN: ({ id, panel }) => ({
      at: 'detail',
      data: { selectedId: id, panel, historyMode: 'push' },
    }),
    // Example 404 normalization: return to the list and ask the router bridge to replace rather than push.
    NOT_FOUND: () => ({
      at: 'list',
      data: { selectedId: null, panel: 'chat', historyMode: 'replace' },
    }),
  },
  states: { list: {}, detail: {} },
})
```

Boot from the current route before mounting:

```ts
const readParam = (value: string | string[] | undefined): string | null => {
  const first = Array.isArray(value) ? value[0] : value
  return first ? first : null
}

const readSlice = (route: { params: Record<string, string | string[] | undefined>; query: Record<string, unknown> }): RouteSlice => ({
  id: readParam(route.params.id),
  panel: route.query.panel === 'diff' ? 'diff' : 'chat',
})

const initial = readSlice(router.currentRoute.value)
sys.start('threads', threadsSurface, { selectedId: initial.id, panel: initial.panel })
```

---

## 2. Reusable atomic `useRouteSync` composable

Rather than attaching one `watch` per param (which fires sequentially and pushes corrupt intermediate history entries
when `id` and `panel` change together), project the whole URL slice in one composable:

```ts
import { onScopeDispose, watch, type Ref } from 'vue'
import { isNavigationFailure, NavigationFailureType, type RouteLocationRaw, type Router, type RouteLocationNormalizedLoaded } from 'vue-router'

export interface RouteSyncSpec<V, E, Slice> {
  /** Parse the URL-owned slice atomically from the current route. */
  readRoute(route: RouteLocationNormalizedLoaded): Slice
  /** Project the same slice from the state snapshot. */
  readState(value: V): Slice
  /** Structural equality between two slices (prevents echo loops). */
  equal(a: Slice, b: Slice): boolean
  /** Build the event that applies a route change into the state. */
  toEvent(slice: Slice): E
  /** Build the target vue-router location for a state-driven slice change. */
  toLocation(slice: Slice): RouteLocationRaw
  /** Choose `'push'` (default) or `'replace'` (e.g. for 404/deleted-resource normalization). */
  mode?(next: Slice, prev: Slice, value: V): 'push' | 'replace'
}

export function useRouteSync<V, E, Slice>(
  router: Pick<Router, 'push' | 'replace'>,
  route: RouteLocationNormalizedLoaded,
  bound: { readonly state: Readonly<Ref<V>>; readonly send: (event: E) => void },
  spec: RouteSyncSpec<V, E, Slice>,
): void {
  let active = true
  let latestNav = 0
  onScopeDispose(() => {
    active = false
  })

  // 1. Route → state (back/forward, deep links, external router.push / redirects).
  watch(
    () => spec.readRoute(route),
    (next) => {
      if (!spec.equal(next, spec.readState(bound.state.value))) {
        bound.send(spec.toEvent(next))
      }
    },
  )

  // 2. State → route (user clicks, keyboard shortcuts, backend-driven moves & normalizations).
  watch(
    () => spec.readState(bound.state.value),
    async (next, prev) => {
      if (spec.equal(next, spec.readRoute(route))) return
      const token = ++latestNav
      const mode = spec.mode?.(next, prev, bound.state.value) ?? 'push'
      const target = spec.toLocation(next)
      const failure = await (mode === 'replace' ? router.replace(target) : router.push(target))
      // Ignore superseded navigations and unmounted scopes.
      if (!active || token !== latestNav) return
      // If a navigation guard aborted or redirected this push/replace, reconcile state back to the actual route.
      if (failure && !isNavigationFailure(failure, NavigationFailureType.duplicated)) {
        const actual = spec.readRoute(route)
        if (!spec.equal(actual, spec.readState(bound.state.value))) {
          bound.send(spec.toEvent(actual))
        }
      }
    },
  )
}
```

### Usage in your shell component

```ts
import { useRoute, useRouter } from 'vue-router'
import { useState } from './binding'
import { useRouteSync, type RouteSlice } from './useRouteSync'

export function useThreadRouteSync() {
  const route = useRoute()
  const router = useRouter()
  const bound = useState('threads')

  useRouteSync(router, route, bound, {
    readRoute: readSlice,
    readState: (v): RouteSlice => ({ id: v.data.selectedId, panel: v.data.panel }),
    equal: (a, b) => a.id === b.id && a.panel === b.panel,
    toEvent: ({ id, panel }) => ({ type: 'ROUTE_SYNCED', id, panel }),
    toLocation: ({ id, panel }) =>
      id
        ? { name: 'thread-detail', params: { id }, query: panel === 'diff' ? { panel } : {} }
        : { name: 'thread-list' },
    mode: (_next, _prev, v) => v.data.historyMode,
  })

  return bound
}
```

---

## Pitfalls avoided by this pattern

- **Multi-field history corruption:** changing both `id` and `panel` in a single `OPEN` step updates one `RouteSlice`
  and performs one `router.push(...)`, never two sequential pushes with an intermediate URL.
- **Back-button redirect loops on 404:** returning `'replace'` from `mode` when a backend `done` handler normalizes a
  missing/deleted resource replaces the bad URL in history instead of pushing over it, so clicking Back goes cleanly
  to the previous valid page.
- **Async navigation guard aborts & redirects:** awaiting `router.push`/`router.replace` and checking
  `isNavigationFailure` reconciles state back to `readRoute(route)` if a `beforeEach` or `beforeRouteLeave` guard
  cancelled or redirected the navigation, while the `latestNav` token prevents stale promises from clobbering newer
  navigations. (For unsaved-changes prompts, prefer modeling confirmation as a substate or confirming before calling
  `send` so state only transitions after the user confirms.)
- **Teardown safety across `sys.stop()`:** top-level `useState('threads')` retains its last committed snapshot across
  a synchronous `sys.stop(...)` until the component unmounts, `send` becomes a safe no-op once stopped, and
  `onScopeDispose` prevents late-resolving navigation promises from dispatching after unmount.
- **Static graph compatibility:** because the state definition takes plain `given` + events and never imports
  `vue-router`, `apack-state-graph` reads its transitions and `initial(data)` statically with `complete: true`.
