// `@apackdev/state/vue-router` held to its contract, in Node and Chromium:
//   1. Real `vue-router` 4 (`createRouter` + `createMemoryHistory` + `useRouter` + `useRoute` + `beforeEach` guards)
//      proving zero-cast TypeScript inference, deep-link startup, atomic multi-field push, unmanaged query/hash
//      preservation via `toLocation(slice, route)`, `A -> B (slow) -> A` and `A -> B (slow) -> C` cancellation without
//      ghost history entries, guard aborts/redirects/throws, external navigations, 404 `replace` + Back, and teardown.
//   2. Deterministic race & edge-case checks over a controllable reactive router double: same-tick flush-order races
//      (A1/A2), duplicate-push prevention, `onError` recovery & `stop()` suppression, sync `toLocation` throw, ignored
//      `ROUTE_SYNCED` without `lastStateSlice` poisoning, mount-time & same-slice `list -> notFound` normalization (with
//      explicit and default `mode`), guard-aborted normalization termination, and standalone out-of-scope / primitive /
//      nullable `bound.state` handling.
//
//   npx vitest run vue-router
import { deepStrictEqual, ok, strictEqual } from 'node:assert'
import { createRenderer, defineComponent, h, nextTick, reactive, ref } from '@vue/runtime-core'
import { createMemoryHistory, createRouter, useRoute, useRouter, type RouteLocationRaw } from 'vue-router'
import { given, state } from '../src/index.ts'
import { mirrors } from '../src/mirror.ts'
import { vueBinding } from '../src/vue.ts'
import { useRouteSync } from '../src/vue-router.ts'
import { rest, run, system } from './checks.mts'

interface Node {
  type: string
  text: string
  children: Node[]
  parent: Node | undefined
}
const node = (type: string, text = ''): Node => ({ type, text, children: [], parent: undefined })
const { createApp } = createRenderer<Node, Node>({
  createElement: (type) => node(type),
  createText: (text) => node('#text', text),
  createComment: (text) => node('#comment', text),
  setText: (of, text) => {
    of.text = text
  },
  setElementText: (of, text) => {
    of.children = [Object.assign(node('#text', text), { parent: of })]
  },
  insert: (child, parent, anchor) => {
    if (child.parent) child.parent.children.splice(child.parent.children.indexOf(child), 1)
    child.parent = parent
    const at = anchor ? parent.children.indexOf(anchor) : -1
    if (at < 0) parent.children.push(child)
    else parent.children.splice(at, 0, child)
  },
  remove: (child) => {
    if (child.parent) child.parent.children.splice(child.parent.children.indexOf(child), 1)
    child.parent = undefined
  },
  parentNode: (of) => of.parent ?? null,
  nextSibling: (of) => {
    const among = of.parent?.children ?? []
    return among[among.indexOf(of) + 1] ?? null
  },
  patchProp: () => {},
})
const shown = (of: Node): string =>
  of.type === '#text' ? of.text : of.type === '#comment' ? '' : of.children.map(shown).filter(Boolean).join('')

type Panel = 'chat' | 'diff'
type RouteSlice = { readonly id: string | null; readonly panel: Panel }
type ThreadsShape = {
  data: { selectedId: string | null; panel: Panel; revision: number }
  states: { list: {}; detail: {}; locked: {}; notFound: {} }
}
type ThreadsEvent =
  | { type: 'ROUTE_SYNCED'; id: string | null; panel: Panel }
  | { type: 'OPEN'; id: string; panel: Panel }
  | { type: 'BUMP_REV' }
  | { type: 'LOCK' }
  | { type: 'UNLOCK' }
  | { type: 'NOT_FOUND' }

const syncRoute = ({ id, panel }: { id: string | null; panel: Panel }) =>
  id === 'missing'
    ? ({ at: 'notFound', data: { selectedId: null, panel: 'chat' } } as const)
    : ({ at: id ? 'detail' : 'list', data: { selectedId: id, panel } } as const)

const threadsSurface = state<ThreadsShape, ThreadsEvent>()({
  data: { selectedId: given, panel: given, revision: 0 },
  initial: ({ selectedId }) => (selectedId ? 'detail' : 'list'),
  on: {
    OPEN: ({ id, panel }) => ({ at: 'detail', data: { selectedId: id, panel } }),
    BUMP_REV: (_, { data }) => ({ data: { revision: data.revision + 1 } }),
    LOCK: () => ({ at: 'locked' }),
    NOT_FOUND: () => ({ at: 'notFound', data: { selectedId: null, panel: 'chat' } }),
  },
  states: {
    list: { on: { ROUTE_SYNCED: syncRoute } },
    detail: { on: { ROUTE_SYNCED: syncRoute } },
    locked: { on: { UNLOCK: (_, { data }) => ({ at: data.selectedId ? 'detail' : 'list' }) } },
    notFound: { on: { ROUTE_SYNCED: syncRoute } },
  },
})

const readSingle = (value: string | null | readonly (string | null)[] | undefined): string | null => {
  const first = Array.isArray(value) ? value[0] : value
  return typeof first === 'string' && first ? first : null
}
const equalSlice = (a: RouteSlice, b: RouteSlice): boolean => a.id === b.id && a.panel === b.panel

const flushMicrotasks = async () => {
  await nextTick()
  await rest()
  await nextTick()
}

run([
  [
    'real vue-router 4: deep-link boot, atomic push, unmanaged query/hash preservation, A->B->A/C cancellation, guards, redirects, errors, 404 replace, and teardown',
    async () => {
      const history = createMemoryHistory()
      const Stub = defineComponent({ setup: () => () => h('div') })
      const router = createRouter({
        history,
        routes: [
          { name: 'thread-list', path: '/threads', component: Stub },
          { name: 'thread-detail', path: '/threads/:id', component: Stub },
        ],
      })

      type GuardAction =
        | { kind: 'allow' }
        | { kind: 'abort' }
        | { kind: 'redirect'; to: RouteLocationRaw }
        | { kind: 'throw'; error: Error }
      let nextGuard: GuardAction = { kind: 'allow' }
      let gate: Promise<void> | undefined
      const pauseNextGuard = () => {
        let release!: () => void
        gate = new Promise<void>((resolve) => {
          release = resolve
        })
        return release
      }

      router.beforeEach(async () => {
        const pending = gate
        gate = undefined
        const action = nextGuard
        nextGuard = { kind: 'allow' }
        if (pending) await pending
        if (action.kind === 'abort') return false
        if (action.kind === 'redirect') return action.to
        if (action.kind === 'throw') throw action.error
        return true
      })

      // Suppress vue-router's default console.error logging for intentional guard throws in tests.
      const routerErrorHookCalls: unknown[] = []
      router.onError((err) => {
        routerErrorHookCalls.push(err)
      })

      await router.push('/threads/t-42?utm=mail#top')
      await router.isReady()

      const sys = system({ side: 'window' })
      const readRealSlice = (r: ReturnType<typeof useRoute>): RouteSlice => ({
        id: readSingle(r.params.id),
        panel: readSingle(r.query.panel) === 'diff' ? 'diff' : 'chat',
      })

      // 1. Deep-link boot via `given` + `initial(data)` after `router.isReady()`.
      const init = readRealSlice(router.currentRoute.value)
      const handle = sys.start('threads', threadsSurface, { selectedId: init.id, panel: init.panel })
      const binding = vueBinding<{ threads: typeof threadsSurface }>()

      let pushCount = 0
      let replaceCount = 0
      const origPush = router.push.bind(router)
      const origReplace = router.replace.bind(router)
      router.push = ((to: RouteLocationRaw) => {
        pushCount++
        return origPush(to)
      }) as typeof router.push
      router.replace = ((to: RouteLocationRaw) => {
        replaceCount++
        return origReplace(to)
      }) as typeof router.replace

      let send!: (e: ThreadsEvent) => void
      const syncErrors: unknown[] = []
      let routeSyncedCount = 0

      const Shell = defineComponent({
        setup() {
          const r = useRouter()
          const current = useRoute()
          const bound = binding.useState('threads')
          send = bound.send

          // Notice zero type casts: `r`, `current`, `bound` infer `To = RouteLocationRaw` and `Route = RouteLocationNormalizedLoaded`.
          useRouteSync(r, current, bound, {
            readRoute: (loc) => ({
              id: readSingle(loc.params.id),
              panel: readSingle(loc.query.panel) === 'diff' ? 'diff' : 'chat',
            }),
            readState: (v): RouteSlice => ({ id: v.data.selectedId, panel: v.data.panel }),
            equal: equalSlice,
            toEvent: ({ id, panel }) => {
              routeSyncedCount++
              return { type: 'ROUTE_SYNCED', id, panel }
            },
            toLocation: ({ id, panel }, loc) => {
              const query = { ...loc.query }
              if (panel === 'diff') query.panel = 'diff'
              else delete query.panel
              return id
                ? { name: 'thread-detail', params: { id }, query, hash: loc.hash }
                : { name: 'thread-list', query, hash: loc.hash }
            },
            mode: (_next, _prev, v) => (v.at === 'notFound' ? 'replace' : 'push'),
            onError: (err) => {
              syncErrors.push(err)
            },
          })
          return () =>
            h(
              'div',
              `${bound.state.value.at}:${bound.state.value.data.selectedId ?? 'none'}:${bound.state.value.data.panel}`,
            )
        },
      })

      const host = node('root')
      const app = createApp(Shell)
      app.use(router)
      binding.provide(app, sys)
      app.mount(host)
      await flushMicrotasks()

      strictEqual(shown(host), 'detail:t-42:chat')
      strictEqual(pushCount, 0)
      strictEqual(replaceCount, 0)
      strictEqual(routeSyncedCount, 0)

      // 2. Atomic multi-field move (id + panel) produces 1 push and preserves unmanaged `utm=mail#top`.
      send({ type: 'OPEN', id: 't-99', panel: 'diff' })
      await flushMicrotasks()
      strictEqual(shown(host), 'detail:t-99:diff')
      strictEqual(router.currentRoute.value.fullPath, '/threads/t-99?utm=mail&panel=diff#top')
      strictEqual(pushCount, 1)
      strictEqual(replaceCount, 0)
      strictEqual(routeSyncedCount, 0)

      // 3. A -> B (slow beforeEach) -> A cancels B via vue-router's `pendingLocation` with 0 ghost history entry
      //    and preserves unmanaged query/hash.
      const pushesBeforeABA = pushCount
      const replacesBeforeABA = replaceCount
      const releaseB = pauseNextGuard()
      send({ type: 'OPEN', id: 't-slow-b', panel: 'chat' })
      await nextTick()
      strictEqual(pushCount, pushesBeforeABA + 1)

      send({ type: 'OPEN', id: 't-99', panel: 'diff' })
      await flushMicrotasks()
      strictEqual(replaceCount, replacesBeforeABA + 1)
      releaseB()
      await flushMicrotasks()

      strictEqual(shown(host), 'detail:t-99:diff')
      strictEqual(router.currentRoute.value.fullPath, '/threads/t-99?utm=mail&panel=diff#top')
      // Prove zero ghost `t-slow-b` entry in real vue-router history: Back lands directly on `t-42`.
      router.back()
      await flushMicrotasks()
      strictEqual(router.currentRoute.value.fullPath, '/threads/t-42?utm=mail#top')
      strictEqual(shown(host), 'detail:t-42:chat')
      router.forward()
      await flushMicrotasks()
      strictEqual(router.currentRoute.value.fullPath, '/threads/t-99?utm=mail&panel=diff#top')
      strictEqual(shown(host), 'detail:t-99:diff')

      // 4. A -> B (slow beforeEach) -> C commits C immediately without waiting for B.
      const releaseSlowB2 = pauseNextGuard()
      send({ type: 'OPEN', id: 't-slow-b2', panel: 'chat' })
      await nextTick()
      send({ type: 'OPEN', id: 't-fast-c', panel: 'chat' })
      await flushMicrotasks()
      strictEqual(shown(host), 'detail:t-fast-c:chat')
      strictEqual(router.currentRoute.value.params.id, 't-fast-c')
      releaseSlowB2()
      await flushMicrotasks()
      strictEqual(shown(host), 'detail:t-fast-c:chat')
      strictEqual(router.currentRoute.value.params.id, 't-fast-c')

      // 5. Real `beforeEach` abort rolls state back with exactly 1 ROUTE_SYNCED.
      const syncedBeforeAbort = routeSyncedCount
      nextGuard = { kind: 'abort' }
      send({ type: 'OPEN', id: 't-aborted', panel: 'diff' })
      await flushMicrotasks()
      strictEqual(shown(host), 'detail:t-fast-c:chat')
      strictEqual(router.currentRoute.value.params.id, 't-fast-c')
      strictEqual(routeSyncedCount, syncedBeforeAbort + 1)

      // 6. Real `beforeEach` redirect to another route reconciles state once.
      const syncedBeforeRedirect = routeSyncedCount
      nextGuard = {
        kind: 'redirect',
        to: { name: 'thread-detail', params: { id: 't-redir' }, query: { panel: 'diff' } },
      }
      send({ type: 'OPEN', id: 't-want-redir', panel: 'chat' })
      await flushMicrotasks()
      strictEqual(shown(host), 'detail:t-redir:diff')
      strictEqual(router.currentRoute.value.params.id, 't-redir')
      strictEqual(routeSyncedCount, syncedBeforeRedirect + 1)

      // 7. Real `beforeEach` redirect back to current route (`NavigationFailureType.duplicated`) reconciles state back.
      const syncedBeforeDup = routeSyncedCount
      nextGuard = {
        kind: 'redirect',
        to: { name: 'thread-detail', params: { id: 't-redir' }, query: { panel: 'diff' } },
      }
      send({ type: 'OPEN', id: 't-dup-target', panel: 'chat' })
      await flushMicrotasks()
      strictEqual(shown(host), 'detail:t-redir:diff')
      strictEqual(router.currentRoute.value.params.id, 't-redir')
      strictEqual(routeSyncedCount, syncedBeforeDup + 1)

      // 8. Real `beforeEach` guard throw triggers `onError` and rolls state back;
      //    a superseded slow guard throw suppresses `onError`.
      const boom = new Error('real guard failure')
      nextGuard = { kind: 'throw', error: boom }
      send({ type: 'OPEN', id: 't-throw', panel: 'chat' })
      await flushMicrotasks()
      deepStrictEqual(syncErrors, [boom])
      strictEqual(shown(host), 'detail:t-redir:diff')

      const releaseStaleThrow = pauseNextGuard()
      nextGuard = { kind: 'throw', error: new Error('stale guard throw') }
      send({ type: 'OPEN', id: 't-stale-throw', panel: 'chat' })
      await nextTick()
      send({ type: 'OPEN', id: 't-wins', panel: 'chat' })
      await flushMicrotasks()
      releaseStaleThrow()
      await flushMicrotasks()
      strictEqual(syncErrors.length, 1)
      strictEqual(shown(host), 'detail:t-wins:chat')
      strictEqual(router.currentRoute.value.params.id, 't-wins')
      ok(routerErrorHookCalls.length >= 1)

      // 9. External `router.push` during slow state push supersedes it immediately.
      const releaseSlowPush = pauseNextGuard()
      send({ type: 'OPEN', id: 't-state-slow', panel: 'diff' })
      await nextTick()
      await origPush({ name: 'thread-detail', params: { id: 't-ext' }, query: {} })
      await flushMicrotasks()
      strictEqual(shown(host), 'detail:t-ext:chat')
      releaseSlowPush()
      await flushMicrotasks()
      strictEqual(shown(host), 'detail:t-ext:chat')
      strictEqual(router.currentRoute.value.params.id, 't-ext')

      // 10. Structural 404 normalization (`notFound`) uses `replace`, so `router.back()` skips the bad URL.
      const pushesBefore404 = pushCount
      const replacesBefore404 = replaceCount
      send({ type: 'NOT_FOUND' })
      await flushMicrotasks()
      strictEqual(shown(host), 'notFound:none:chat')
      strictEqual(router.currentRoute.value.name, 'thread-list')
      strictEqual(pushCount, pushesBefore404)
      strictEqual(replaceCount, replacesBefore404 + 1)

      router.back()
      await flushMicrotasks()
      strictEqual(shown(host), 'detail:t-wins:chat')
      strictEqual(router.currentRoute.value.params.id, 't-wins')

      // 11. Synchronous `sys.stop()` + `router.back()` + `app.unmount()` are teardown-safe.
      sys.stop(handle)
      await flushMicrotasks()
      router.back()
      await flushMicrotasks()
      strictEqual(shown(host), 'detail:t-wins:chat')
      app.unmount()
      strictEqual(mirrors(sys).size, 0)
    },
  ],
  [
    'deterministic races: duplicate-push suppression, A1/A2 same-tick commit races, onError recovery & stop(), sync toLocation throw, locked substate, mount/same-slice normalization, default mode, and standalone/nullable states',
    async () => {
      type FakeRoute = {
        params: { id?: string | string[] }
        query: { panel?: string | null | (string | null)[] }
      }
      type NavDecision =
        | { kind: 'allow' }
        | { kind: 'abort' }
        | { kind: 'redirect'; to: RouteSlice }
        | { kind: 'throw'; error: Error }

      const readFakeSlice = (r: FakeRoute): RouteSlice => ({
        id: readSingle(r.params.id),
        panel: readSingle(r.query.panel) === 'diff' ? 'diff' : 'chat',
      })

      const history: RouteSlice[] = [{ id: 't-42', panel: 'chat' }]
      let index = 0
      const route = reactive<FakeRoute>({ params: { id: 't-42' }, query: {} })
      const setRoute = (slice: RouteSlice) => {
        route.params = slice.id ? { id: slice.id } : {}
        route.query = slice.panel === 'diff' ? { panel: 'diff' } : {}
      }

      let pushes = 0
      let replaces = 0
      let pendingToken = 0
      let nextDecision: NavDecision = { kind: 'allow' }
      let pauseGate: Promise<void> | undefined
      const pauseNextNav = () => {
        let release!: () => void
        pauseGate = new Promise<void>((resolve) => {
          release = resolve
        })
        return release
      }

      const navigate = async (to: RouteSlice, kind: 'push' | 'replace'): Promise<void> => {
        const token = ++pendingToken
        if (kind === 'push') pushes++
        else replaces++
        const decision = nextDecision
        nextDecision = { kind: 'allow' }
        const gate = pauseGate
        pauseGate = undefined
        if (gate) await gate
        // Real vue-router runs guard throws BEFORE checking pendingLocation cancellation.
        if (decision.kind === 'throw') throw decision.error
        if (token !== pendingToken) return
        if (decision.kind === 'abort') return
        const target = decision.kind === 'redirect' ? decision.to : to
        if (equalSlice(target, readFakeSlice(route))) return
        if (kind === 'push') {
          history.splice(index + 1)
          history.push(target)
          index = history.length - 1
        } else {
          history[index] = target
        }
        setRoute(target)
      }

      const router = {
        push: (to: RouteSlice) => navigate(to, 'push'),
        replace: (to: RouteSlice) => navigate(to, 'replace'),
        back: () => {
          if (index > 0) {
            pendingToken++
            index--
            setRoute(history[index]!)
          }
        },
      }

      const sys = system({ side: 'window' })
      const initial = readFakeSlice(route)
      const handle = sys.start('threads', threadsSurface, { selectedId: initial.id, panel: initial.panel })
      const binding = vueBinding<{ threads: typeof threadsSurface }>()
      let send!: (e: ThreadsEvent) => void
      let stopSync!: () => void
      let onErrorHook: ((error: unknown) => void) | undefined
      let throwInToLocation: Error | undefined
      const routeErrors: unknown[] = []
      let toEventCount = 0

      const Shell = defineComponent({
        setup() {
          const bound = binding.useState('threads')
          send = bound.send
          stopSync = useRouteSync(router, route, bound, {
            readRoute: readFakeSlice,
            // Read `revision` so `BUMP_REV` re-evaluates the state watcher with a structurally equal slice.
            readState: (v): RouteSlice => {
              void v.data.revision
              return { id: v.data.selectedId, panel: v.data.panel }
            },
            equal: equalSlice,
            toEvent: ({ id, panel }) => {
              toEventCount++
              return { type: 'ROUTE_SYNCED', id, panel }
            },
            toLocation: (slice) => {
              if (throwInToLocation) {
                const err = throwInToLocation
                throwInToLocation = undefined
                throw err
              }
              return slice
            },
            mode: (_next, _prev, v) => (v.at === 'notFound' ? 'replace' : 'push'),
            onError: (error) => {
              routeErrors.push(error)
              onErrorHook?.(error)
            },
          })
          return () =>
            h(
              'div',
              `${bound.state.value.at}:${bound.state.value.data.selectedId ?? 'none'}:${bound.state.value.data.panel}`,
            )
        },
      })

      const host = node('root')
      const app = createApp(Shell)
      binding.provide(app, sys)
      app.mount(host)
      await flushMicrotasks()

      // 1. Unrelated data update (`BUMP_REV`) during idle AND during in-flight navigation never triggers duplicate pushes.
      send({ type: 'BUMP_REV' })
      await flushMicrotasks()
      strictEqual(pushes, 0)
      strictEqual(replaces, 0)

      const releaseIdleCheck = pauseNextNav()
      send({ type: 'OPEN', id: 't-one', panel: 'diff' })
      await nextTick()
      strictEqual(pushes, 1)
      send({ type: 'BUMP_REV' })
      await nextTick()
      strictEqual(pushes, 1)
      releaseIdleCheck()
      await flushMicrotasks()
      strictEqual(shown(host), 'detail:t-one:diff')

      // 2. Same-tick races between committing `B` and newer `OPEN(C)` intent:
      //    Variant A1: `B` commits `route = B`, then `OPEN(C)` runs before Vue pre-flush -> `C` is NOT clobbered.
      const releaseA1 = pauseNextNav()
      send({ type: 'OPEN', id: 't-a1-b', panel: 'chat' })
      await nextTick()
      releaseA1()
      await Promise.resolve()
      deepStrictEqual(readFakeSlice(route), { id: 't-a1-b', panel: 'chat' })
      send({ type: 'OPEN', id: 't-a1-c', panel: 'diff' })
      await flushMicrotasks()
      deepStrictEqual(readFakeSlice(route), { id: 't-a1-c', panel: 'diff' })
      strictEqual(shown(host), 'detail:t-a1-c:diff')

      //    Variant A2: `OPEN(C2)` enqueues state watcher, then stale `B2` route commit runs before Vue pre-flush ->
      //    no rollback flicker and cancelling back to `B2` while `C2` is paused still cancels `C2`.
      const releaseC2 = pauseNextNav()
      send({ type: 'OPEN', id: 't-a2-c', panel: 'chat' })
      setRoute({ id: 't-a2-b', panel: 'chat' })
      await nextTick()
      strictEqual(shown(host), 'detail:t-a2-c:chat')
      send({ type: 'OPEN', id: 't-a2-b', panel: 'chat' })
      await flushMicrotasks()
      releaseC2()
      await flushMicrotasks()
      deepStrictEqual(readFakeSlice(route), { id: 't-a2-b', panel: 'chat' })
      strictEqual(shown(host), 'detail:t-a2-b:chat')

      // 3. `onError` synchronous recovery send is NOT clobbered by rollback.
      const boom = new Error('chunk failed')
      nextDecision = { kind: 'throw', error: boom }
      onErrorHook = () => {
        onErrorHook = undefined
        send({ type: 'OPEN', id: 't-fallback', panel: 'diff' })
      }
      send({ type: 'OPEN', id: 't-crash', panel: 'diff' })
      await flushMicrotasks()
      deepStrictEqual(routeErrors, [boom])
      strictEqual(shown(host), 'detail:t-fallback:diff')
      deepStrictEqual(readFakeSlice(route), { id: 't-fallback', panel: 'diff' })

      // 4. Synchronous throw inside `toLocation` triggers `onError`, rolls state back, and balances `inFlight`.
      const locErr = new Error('bad location')
      throwInToLocation = locErr
      const syncedBeforeLocErr = toEventCount
      send({ type: 'OPEN', id: 't-loc-err', panel: 'chat' })
      await flushMicrotasks()
      deepStrictEqual(routeErrors, [boom, locErr])
      strictEqual(shown(host), 'detail:t-fallback:diff')
      deepStrictEqual(readFakeSlice(route), { id: 't-fallback', panel: 'diff' })
      strictEqual(toEventCount, syncedBeforeLocErr + 1)

      // 5. Ignored `ROUTE_SYNCED` in `locked` substate NEVER poisons `lastStateSlice`;
      //    and moving state to a slice that ALREADY matches the committed route while idle (`inFlight === 0`)
      //    skips both `push` and `replace`.
      send({ type: 'LOCK' })
      await nextTick()
      await router.push({ id: 't-ignored', panel: 'chat' })
      await flushMicrotasks()
      strictEqual(shown(host), 'locked:t-fallback:diff')
      const pushesBeforeMatch = pushes
      const replacesBeforeMatch = replaces
      send({ type: 'UNLOCK' })
      await nextTick()
      send({ type: 'OPEN', id: 't-ignored', panel: 'chat' })
      await flushMicrotasks()
      strictEqual(shown(host), 'detail:t-ignored:chat')
      deepStrictEqual(readFakeSlice(route), { id: 't-ignored', panel: 'chat' })
      strictEqual(pushes, pushesBeforeMatch)
      strictEqual(replaces, replacesBeforeMatch)

      // 5b. Same-tick convergence (external `setRoute(X)` enqueued before `OPEN(X)` before Vue pre-flush)
      //     hits `stopRoute` first and emits 0 redundant ROUTE_SYNCED.
      const syncedBeforeSameTick = toEventCount
      setRoute({ id: 't-converged', panel: 'diff' })
      send({ type: 'OPEN', id: 't-converged', panel: 'diff' })
      await flushMicrotasks()
      strictEqual(shown(host), 'detail:t-converged:diff')
      strictEqual(toEventCount, syncedBeforeSameTick)

      // 6. Post-mount `list -> notFound` normalization (same slice, different `at`) replaces URL cleanly,
      //    and a hostile guard aborting that replace terminates in 1 step with no loop.
      setRoute({ id: null, panel: 'chat' })
      await flushMicrotasks()
      strictEqual(shown(host), 'list:none:chat')
      const replacesBefore404 = replaces
      setRoute({ id: 'missing', panel: 'chat' })
      await flushMicrotasks()
      strictEqual(shown(host), 'notFound:none:chat')
      deepStrictEqual(readFakeSlice(route), { id: null, panel: 'chat' })
      strictEqual(replaces, replacesBefore404 + 1)

      // Reset to list and abort the normalization replace to prove zero infinite loop.
      setRoute({ id: 't-ok', panel: 'chat' })
      await flushMicrotasks()
      setRoute({ id: null, panel: 'chat' })
      await flushMicrotasks()
      strictEqual(shown(host), 'list:none:chat')
      const replacesBeforeHostile = replaces
      nextDecision = { kind: 'abort' }
      setRoute({ id: 'missing', panel: 'chat' })
      await flushMicrotasks()
      strictEqual(shown(host), 'notFound:none:chat')
      strictEqual(replaces, replacesBeforeHostile + 1)

      // 7. `onError` calling `stop()` suppresses post-error rollback (`applyRoute` must NOT fire).
      setRoute({ id: 't-stable', panel: 'chat' })
      await flushMicrotasks()
      strictEqual(shown(host), 'detail:t-stable:chat')
      const syncedBeforeStopErr = toEventCount
      nextDecision = { kind: 'throw', error: new Error('stop inside onError') }
      onErrorHook = () => {
        onErrorHook = undefined
        stopSync()
      }
      send({ type: 'OPEN', id: 't-stop-on-err', panel: 'diff' })
      await flushMicrotasks()
      strictEqual(toEventCount, syncedBeforeStopErr)
      strictEqual(shown(host), 'detail:t-stop-on-err:diff')

      app.unmount()
      sys.stop(handle)

      // 8. Mount-time self-healing + mount-time normalization (`detail('t-42')` + `route = 'missing'` -> `notFound`
      //    + URL replaced without poisoning `lastStateSlice`), plus unmount during in-flight rejection.
      setRoute({ id: 'missing', panel: 'chat' })
      const handle2 = sys.start('threads', threadsSurface, { selectedId: 't-42', panel: 'chat' })
      const host2 = node('root-2')
      const app2 = createApp(Shell)
      binding.provide(app2, sys)
      app2.mount(host2)
      await flushMicrotasks()
      strictEqual(shown(host2), 'notFound:none:chat')
      deepStrictEqual(readFakeSlice(route), { id: null, panel: 'chat' })
      send({ type: 'OPEN', id: 't-42', panel: 'chat' })
      await flushMicrotasks()
      strictEqual(shown(host2), 'detail:t-42:chat')
      deepStrictEqual(readFakeSlice(route), { id: 't-42', panel: 'chat' })

      const errorsBeforeUnmount = routeErrors.length
      const releaseLate = pauseNextNav()
      nextDecision = { kind: 'throw', error: new Error('late rejection after unmount') }
      send({ type: 'OPEN', id: 't-late', panel: 'chat' })
      await nextTick()
      app2.unmount()
      releaseLate()
      await flushMicrotasks()
      strictEqual(routeErrors.length, errorsBeforeUnmount)
      sys.stop(handle2)

      // 9. Omitted `mode` option defaults to `'push'` on normal state moves and `'replace'` on same-slice `list -> notFound`.
      setRoute({ id: null, panel: 'chat' })
      const handle3 = sys.start('threads', threadsSurface, { selectedId: null, panel: 'chat' })
      const DefaultModeShell = defineComponent({
        setup() {
          const bound = binding.useState('threads')
          send = bound.send
          useRouteSync(router, route, bound, {
            readRoute: readFakeSlice,
            readState: (v): RouteSlice => ({ id: v.data.selectedId, panel: v.data.panel }),
            equal: equalSlice,
            toEvent: ({ id, panel }) => ({ type: 'ROUTE_SYNCED', id, panel }),
            toLocation: (slice) => slice,
          })
          return () => h('div', `${bound.state.value.at}:${bound.state.value.data.selectedId ?? 'none'}`)
        },
      })
      const host3 = node('root-3')
      const app3 = createApp(DefaultModeShell)
      binding.provide(app3, sys)
      app3.mount(host3)
      await flushMicrotasks()

      const pushesBeforeDefault = pushes
      const replacesBeforeDefault = replaces
      setRoute({ id: 'missing', panel: 'chat' })
      await flushMicrotasks()
      strictEqual(shown(host3), 'notFound:none')
      deepStrictEqual(readFakeSlice(route), { id: null, panel: 'chat' })
      strictEqual(pushes, pushesBeforeDefault)
      strictEqual(replaces, replacesBeforeDefault + 1)

      send({ type: 'OPEN', id: 't-default-push', panel: 'chat' })
      await flushMicrotasks()
      strictEqual(shown(host3), 'detail:t-default-push')
      strictEqual(pushes, pushesBeforeDefault + 1)
      strictEqual(replaces, replacesBeforeDefault + 1)

      // Omitted `onError` still rolls state back cleanly when a navigation throws.
      nextDecision = { kind: 'throw', error: new Error('throw with no onError handler') }
      send({ type: 'OPEN', id: 't-no-onerror', panel: 'chat' })
      await flushMicrotasks()
      strictEqual(shown(host3), 'detail:t-default-push')
      app3.unmount()
      sys.stop(handle3)

      // 9b. Explicit `mode: () => 'push'` on same-slice `list -> notFound` normalization respects `'push'`.
      setRoute({ id: null, panel: 'chat' })
      const handle3b = sys.start('threads', threadsSurface, { selectedId: null, panel: 'chat' })
      const PushNormShell = defineComponent({
        setup() {
          const bound = binding.useState('threads')
          useRouteSync(router, route, bound, {
            readRoute: readFakeSlice,
            readState: (v): RouteSlice => ({ id: v.data.selectedId, panel: v.data.panel }),
            equal: equalSlice,
            toEvent: ({ id, panel }) => ({ type: 'ROUTE_SYNCED', id, panel }),
            toLocation: (slice) => slice,
            mode: () => 'push',
          })
          return () => h('div', `${bound.state.value.at}:${bound.state.value.data.selectedId ?? 'none'}`)
        },
      })
      const host3b = node('root-3b')
      const app3b = createApp(PushNormShell)
      binding.provide(app3b, sys)
      app3b.mount(host3b)
      await flushMicrotasks()
      const pushesBeforePushNorm = pushes
      const replacesBeforePushNorm = replaces
      setRoute({ id: 'missing', panel: 'chat' })
      await flushMicrotasks()
      strictEqual(shown(host3b), 'notFound:none')
      strictEqual(pushes, pushesBeforePushNorm + 1)
      strictEqual(replaces, replacesBeforePushNorm)
      app3b.unmount()
      sys.stop(handle3b)

      // 10. Standalone (out-of-scope) `useRouteSync` handles flat objects, `null`, `undefined`, and primitives cleanly,
      //     emits zero Vue `onScopeDispose` warnings, and returns a `stop()` handle that detaches both watchers.
      const warnings: unknown[][] = []
      const origWarn = console.warn
      console.warn = (...args: unknown[]) => {
        warnings.push(args)
      }
      const nullableState = ref<string | null | undefined>(null)
      const standaloneEvents: Array<string | null> = []
      const pushesBeforeStandalone = pushes
      setRoute({ id: 't-start', panel: 'chat' })
      let stopNullable!: () => void
      try {
        stopNullable = useRouteSync(
          router,
          route,
          {
            state: nullableState,
            send: (id: string | null) => {
              standaloneEvents.push(id)
              nullableState.value = id
            },
          },
          {
            readRoute: (r) => readSingle(r.params.id),
            readState: (v) => v ?? null,
            equal: (a, b) => a === b,
            toEvent: (id) => id,
            toLocation: (id) => ({ id, panel: 'chat' }),
          },
        )
      } finally {
        console.warn = origWarn
      }
      strictEqual(warnings.length, 0)
      // Mount-time sync moved `null -> 't-start'` (exercising `readAt(null)` and `readAt('t-start')`).
      deepStrictEqual(standaloneEvents, ['t-start'])
      strictEqual(nullableState.value, 't-start')

      // Transition `undefined` -> `'t-undef'` exercises `readAt(undefined)`.
      nullableState.value = undefined
      await flushMicrotasks()
      strictEqual(pushes, pushesBeforeStandalone + 1)
      deepStrictEqual(readFakeSlice(route), { id: null, panel: 'chat' })

      setRoute({ id: 't-undef', panel: 'chat' })
      await flushMicrotasks()
      strictEqual(nullableState.value, 't-undef')

      stopNullable()
      const pushesAfterStop = pushes
      nullableState.value = 't-after-stop-state'
      setRoute({ id: 't-after-stop-route', panel: 'chat' })
      await flushMicrotasks()
      strictEqual(pushes, pushesAfterStop)
      strictEqual(standaloneEvents.length, 2)

      // Flat object without `at` also works cleanly outside a Vue scope.
      const flatState = ref<{ slice: RouteSlice }>({ slice: { id: 't-after-stop-route', panel: 'chat' } })
      let flatEvents = 0
      const stopFlat = useRouteSync(
        router,
        route,
        {
          state: flatState,
          send: (s: RouteSlice) => {
            flatEvents++
            flatState.value = { slice: s }
          },
        },
        {
          readRoute: readFakeSlice,
          readState: (v) => v.slice,
          equal: equalSlice,
          toEvent: (s) => s,
          toLocation: (s) => s,
        },
      )
      setRoute({ id: 't-flat-2', panel: 'diff' })
      await flushMicrotasks()
      strictEqual(flatEvents, 1)
      deepStrictEqual(flatState.value.slice, { id: 't-flat-2', panel: 'diff' })
      stopFlat()
      setRoute({ id: 't-flat-3', panel: 'chat' })
      await flushMicrotasks()
      strictEqual(flatEvents, 1)

      strictEqual(mirrors(sys).size, 0)
    },
  ],
])
