// Type tests for `@apackdev/state/vue-router`: zero-cast structural inference against real `vue-router` 4 and
// `@apackdev/state/vue`'s `Bound<V, E, S>` (including `Read<E>` events and nullable child states).
import type { RouteLocationNormalizedLoaded, RouteLocationRaw, Router } from 'vue-router'
import { given, state, type Each } from '../package/index.ts'
import { vueBinding } from '../package/vue.ts'
import { useRouteSync } from '../package/vue-router.ts'

type Panel = 'chat' | 'diff'
type ThreadsShape = {
  given: { selectedId: string | null; panel: Panel }
  data: { tags: string[] }
  states: { list: {}; detail: {}; notFound: {} }
}
type ThreadsEvent =
  | { type: 'ROUTE_SYNCED'; id: string | null; panel: Panel; tags: string[] }
  | { type: 'OPEN'; id: string; panel: Panel }

const threads = state<ThreadsShape, ThreadsEvent>()({
  data: { selectedId: given, panel: given, tags: [] },
  initial: ({ selectedId }) => (selectedId ? 'detail' : 'list'),
  states: {
    list: {},
    detail: {},
    notFound: {},
  },
})

const parentShape = state<{ data: { ids: string[] }; starts: { child: Each<typeof threads> } }>()({
  data: { ids: [] },
  starts: (start) => ({
    child: start({
      each: 'ids',
      args: (key) => ({ selectedId: key, panel: 'chat' as const }),
      state: threads,
    }),
  }),
})

const binding = vueBinding<{ threads: typeof threads; parent: typeof parentShape }>()
declare const router: Router
declare const route: RouteLocationNormalizedLoaded

const bound = binding.useState('threads')

// Real vue-router 4 + vueBinding infer Route, To, Slice, and discriminated-union Event with zero casts
export const realRouterZeroCast: () => void = useRouteSync(router, route, bound, {
  readRoute: (loc) => ({
    id: typeof loc.params.id === 'string' ? loc.params.id : null,
    panel: (loc.query.panel === 'diff' ? 'diff' : 'chat') as Panel,
    tags: typeof loc.query.tag === 'string' ? ([loc.query.tag] as readonly string[]) : ([] as readonly string[]),
  }),
  readState: (v) => ({
    id: v.data.selectedId,
    panel: v.data.panel,
    tags: v.data.tags,
  }),
  equal: (a, b) => a.id === b.id && a.panel === b.panel && a.tags.length === b.tags.length,
  toEvent: ({ id, panel, tags }) => ({ type: 'ROUTE_SYNCED', id, panel, tags }),
  toLocation: ({ id, panel }, loc): RouteLocationRaw => ({
    name: id ? 'thread-detail' : 'thread-list',
    params: id ? { id } : {},
    query: { ...loc.query, panel },
    hash: loc.hash,
  }),
  mode: (_next, _prev, v) => (v.at === 'notFound' ? 'replace' : 'push'),
})

// Child state (`Shown<S> | undefined`) works cleanly with `useRouteSync`
const parent = binding.useState('parent')
const child = binding.useState(() => parent.child('child', 'k'))
export const nullableChild: () => void = useRouteSync(router, route, child, {
  readRoute: (loc) => (typeof loc.params.id === 'string' ? loc.params.id : null),
  readState: (v) => v?.data.selectedId ?? null,
  equal: (a, b) => a === b,
  toEvent: (id) => ({ type: 'ROUTE_SYNCED', id, panel: 'chat', tags: [] }),
  toLocation: (id) => (id ? { path: `/threads/${id}` } : { path: '/threads' }),
})

// Valid 0-arg mode (`mode: () => 'replace'`) must NOT break `Slice` inference!
export const zeroArgMode: () => void = useRouteSync(router, route, bound, {
  readRoute: (loc) => (typeof loc.params.id === 'string' ? loc.params.id : null),
  readState: (v) => v.data.selectedId,
  equal: (a, b) => a === b,
  toEvent: (id) => ({ type: 'ROUTE_SYNCED', id, panel: 'chat', tags: [] }),
  toLocation: (id) => (id ? `/threads/${id}` : '/threads'),
  mode: () => 'replace',
})

// Refusals: wrong event, wrong field, wrong mode, wrong location
export const refusals = () => {
  useRouteSync(router, route, bound, {
    readRoute: (loc) => (typeof loc.params.id === 'string' ? loc.params.id : null),
    readState: (v) => v.data.selectedId,
    equal: (a, b) => a === b,
    // @ts-expect-error an event the state does not take
    toEvent: (id) => ({ type: 'UNKNOWN', id }),
    toLocation: (id) => (id ? `/threads/${id}` : '/threads'),
  })

  useRouteSync(router, route, bound, {
    readRoute: (loc) => (typeof loc.params.id === 'string' ? loc.params.id : null),
    // @ts-expect-error a field the state does not hold
    readState: (v) => v.data.nonexistent,
    equal: (a, b) => a === b,
    toEvent: (id) => ({ type: 'ROUTE_SYNCED', id, panel: 'chat', tags: [] }),
    toLocation: (id) => (id ? `/threads/${id}` : '/threads'),
  })

  useRouteSync(router, route, bound, {
    readRoute: (loc) => (typeof loc.params.id === 'string' ? loc.params.id : null),
    readState: (v) => v.data.selectedId,
    equal: (a, b) => a === b,
    toEvent: () => ({ type: 'OPEN', id: 'x', panel: 'chat' }),
    toLocation: (id) => (id ? `/threads/${id}` : '/threads'),
    // @ts-expect-error mode returns only 'push' or 'replace'
    mode: () => 'reload',
  })

  useRouteSync(router, route, bound, {
    readRoute: (loc) => (typeof loc.params.id === 'string' ? loc.params.id : null),
    readState: (v) => v.data.selectedId,
    equal: (a, b) => a === b,
    toEvent: () => ({ type: 'OPEN', id: 'x', panel: 'chat' }),
    // @ts-expect-error a number is not a valid vue-router RouteLocationRaw
    toLocation: () => 42,
  })

  useRouteSync(router, route, bound, {
    // @ts-expect-error spec callbacks are `this: void`
    readRoute(this: { readonly x: number }, loc) {
      return typeof loc.params.id === 'string' ? `${loc.params.id}${this.x}` : null
    },
    readState: (v) => v.data.selectedId,
    equal: (a, b) => a === b,
    toEvent: () => ({ type: 'OPEN', id: 'x', panel: 'chat' }),
    toLocation: (id) => (id ? `/threads/${id}` : '/threads'),
  })
}
