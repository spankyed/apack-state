// `@apackdev/state/vue-router` held to its contract on the clean-room kernel:
//   1. Real `vue-router` 4 (`createRouter` + `createMemoryHistory` + `useRouter` + `useRoute` + `beforeEach` guards)
//      proving deep-link startup, atomic multi-field push, unmanaged query/hash preservation via
//      `toLocation(slice, route)`, `A -> B (slow) -> A` and `A -> B (slow) -> C` cancellation without ghost history
//      entries, guard aborts/redirects/throws, external navigations, 404 `replace` + Back, and teardown.
//   2. Deterministic race & edge-case checks over a controllable reactive router double: same-tick flush-order races
//      (A1/A2), duplicate-push prevention, `onError` recovery & `stop()` suppression, sync `toLocation` throw, ignored
//      `ROUTE_SYNCED` without `lastStateSlice` poisoning, mount-time & same-slice `list -> notFound` normalization (with
//      explicit and default `mode`), guard-aborted normalization termination, and standalone out-of-scope / primitive /
//      nullable `bound.state` handling.
//
//   node --test checks/package/vue-router.test.mjs
import { deepStrictEqual, ok, strictEqual } from 'node:assert'
import { test } from 'node:test'
import { createRenderer, defineComponent, h, nextTick, reactive, ref } from 'vue'
import { createMemoryHistory, createRouter, useRoute, useRouter } from 'vue-router'
import { given, state, system } from '../../package/index.ts'
import { manualClock } from '../../package/testing.ts'
import { vueBinding } from '../../package/vue.ts'
import { useRouteSync } from '../../package/vue-router.ts'

const node = (type, text = '') => ({ type, text, children: [], parent: undefined })
const { createApp } = createRenderer({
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
const shown = (of) =>
  of.type === '#text' ? of.text : of.type === '#comment' ? '' : of.children.map(shown).filter(Boolean).join('')

const syncRoute = ({ id, panel }) =>
  id === 'missing'
    ? { at: 'notFound', data: { selectedId: null, panel: 'chat' } }
    : { at: id ? 'detail' : 'list', data: { selectedId: id, panel } }

const threadsSurface = state()({
  data: { selectedId: given, panel: given, revision: 0 },
  initial: ({ selectedId }) => (selectedId ? 'detail' : 'list'),
  on: {
    OPEN: ({ id, panel }) => ({ at: 'detail', data: { selectedId: id, panel } }),
    BUMP_REV: (_event, { data }) => ({ data: { revision: data.revision + 1 } }),
    LOCK: () => ({ at: 'locked' }),
    NOT_FOUND: () => ({ at: 'notFound', data: { selectedId: null, panel: 'chat' } }),
  },
  states: {
    list: { on: { ROUTE_SYNCED: syncRoute } },
    detail: { on: { ROUTE_SYNCED: syncRoute } },
    locked: { on: { UNLOCK: (_event, { data }) => ({ at: data.selectedId ? 'detail' : 'list' }) } },
    notFound: { on: { ROUTE_SYNCED: syncRoute } },
  },
})

const readSingle = (value) => {
  const first = Array.isArray(value) ? value[0] : value
  return typeof first === 'string' && first ? first : null
}
const equalSlice = (a, b) => a.id === b.id && a.panel === b.panel

const flushMicrotasks = async (sys) => {
  await nextTick()
  await sys.settled()
  await new Promise((resolve) => setTimeout(resolve, 0))
  await nextTick()
}

const makeWatchedSystem = (t) => {
  const base = system({ clock: manualClock() })
  t.after(() => base.close())
  let activeSubscriptions = 0
  const watched = {
    ...base,
    subscribe: (told) => {
      activeSubscriptions++
      const off = base.subscribe(told)
      return () => {
        activeSubscriptions--
        off()
      }
    },
  }
  return { sys: watched, subscriptions: () => activeSubscriptions }
}

test('real vue-router 4: deep-link boot, atomic push, unmanaged query/hash preservation, A->B->A/C cancellation, guards, redirects, errors, 404 replace, and teardown', async (t) => {
  const history = createMemoryHistory()
  const Stub = defineComponent({ setup: () => () => h('div') })
  const router = createRouter({
    history,
    routes: [
      { name: 'thread-list', path: '/threads', component: Stub },
      { name: 'thread-detail', path: '/threads/:id', component: Stub },
    ],
  })

  let nextGuard = { kind: 'allow' }
  let gate
  const pauseNextGuard = () => {
    let release
    gate = new Promise((resolve) => {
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
  const routerErrorHookCalls = []
  router.onError((err) => {
    routerErrorHookCalls.push(err)
  })

  await router.push('/threads/t-42?utm=mail#top')
  await router.isReady()

  const { sys, subscriptions } = makeWatchedSystem(t)
  const readRealSlice = (r) => ({
    id: readSingle(r.params.id),
    panel: readSingle(r.query.panel) === 'diff' ? 'diff' : 'chat',
  })

  // 1. Deep-link boot via `given` + `initial(data)` after `router.isReady()`.
  const init = readRealSlice(router.currentRoute.value)
  const handle = sys.start('threads', threadsSurface, { selectedId: init.id, panel: init.panel })
  const binding = vueBinding()

  let pushCount = 0
  let replaceCount = 0
  const origPush = router.push.bind(router)
  const origReplace = router.replace.bind(router)
  router.push = (to) => {
    pushCount++
    return origPush(to)
  }
  router.replace = (to) => {
    replaceCount++
    return origReplace(to)
  }

  let send
  const syncErrors = []
  let routeSyncedCount = 0

  const Shell = defineComponent({
    setup() {
      const r = useRouter()
      const current = useRoute()
      const bound = binding.useState('threads')
      send = bound.send

      useRouteSync(r, current, bound, {
        readRoute: (loc) => ({
          id: readSingle(loc.params.id),
          panel: readSingle(loc.query.panel) === 'diff' ? 'diff' : 'chat',
        }),
        readState: (v) => ({ id: v.data.selectedId, panel: v.data.panel }),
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
  await flushMicrotasks(sys)

  strictEqual(shown(host), 'detail:t-42:chat')
  strictEqual(pushCount, 0)
  strictEqual(replaceCount, 0)
  strictEqual(routeSyncedCount, 0)

  // 2. Atomic multi-field move (id + panel) produces 1 push and preserves unmanaged `utm=mail#top`.
  send({ type: 'OPEN', id: 't-99', panel: 'diff' })
  await flushMicrotasks(sys)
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
  await flushMicrotasks(sys)
  strictEqual(replaceCount, replacesBeforeABA + 1)
  releaseB()
  await flushMicrotasks(sys)

  strictEqual(shown(host), 'detail:t-99:diff')
  strictEqual(router.currentRoute.value.fullPath, '/threads/t-99?utm=mail&panel=diff#top')
  // Prove zero ghost `t-slow-b` entry in real vue-router history: Back lands directly on `t-42`.
  router.back()
  await flushMicrotasks(sys)
  strictEqual(router.currentRoute.value.fullPath, '/threads/t-42?utm=mail#top')
  strictEqual(shown(host), 'detail:t-42:chat')
  router.forward()
  await flushMicrotasks(sys)
  strictEqual(router.currentRoute.value.fullPath, '/threads/t-99?utm=mail&panel=diff#top')
  strictEqual(shown(host), 'detail:t-99:diff')

  // 4. A -> B (slow beforeEach) -> C commits C immediately without waiting for B.
  const releaseSlowB2 = pauseNextGuard()
  send({ type: 'OPEN', id: 't-slow-b2', panel: 'chat' })
  await nextTick()
  send({ type: 'OPEN', id: 't-fast-c', panel: 'chat' })
  await flushMicrotasks(sys)
  strictEqual(shown(host), 'detail:t-fast-c:chat')
  strictEqual(router.currentRoute.value.params.id, 't-fast-c')
  releaseSlowB2()
  await flushMicrotasks(sys)
  strictEqual(shown(host), 'detail:t-fast-c:chat')
  strictEqual(router.currentRoute.value.params.id, 't-fast-c')

  // 5. Real `beforeEach` abort rolls state back with exactly 1 ROUTE_SYNCED.
  const syncedBeforeAbort = routeSyncedCount
  nextGuard = { kind: 'abort' }
  send({ type: 'OPEN', id: 't-aborted', panel: 'diff' })
  await flushMicrotasks(sys)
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
  await flushMicrotasks(sys)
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
  await flushMicrotasks(sys)
  strictEqual(shown(host), 'detail:t-redir:diff')
  strictEqual(router.currentRoute.value.params.id, 't-redir')
  strictEqual(routeSyncedCount, syncedBeforeDup + 1)

  // 8. Real `beforeEach` guard throw triggers `onError` and rolls state back;
  //    a superseded slow guard throw suppresses `onError`.
  const boom = new Error('real guard failure')
  nextGuard = { kind: 'throw', error: boom }
  send({ type: 'OPEN', id: 't-throw', panel: 'chat' })
  await flushMicrotasks(sys)
  deepStrictEqual(syncErrors, [boom])
  strictEqual(shown(host), 'detail:t-redir:diff')

  const releaseStaleThrow = pauseNextGuard()
  nextGuard = { kind: 'throw', error: new Error('stale guard throw') }
  send({ type: 'OPEN', id: 't-stale-throw', panel: 'chat' })
  await nextTick()
  send({ type: 'OPEN', id: 't-wins', panel: 'chat' })
  await flushMicrotasks(sys)
  releaseStaleThrow()
  await flushMicrotasks(sys)
  strictEqual(syncErrors.length, 1)
  strictEqual(shown(host), 'detail:t-wins:chat')
  strictEqual(router.currentRoute.value.params.id, 't-wins')
  ok(routerErrorHookCalls.length >= 1)

  // 9. External `router.push` during slow state push supersedes it immediately.
  const releaseSlowPush = pauseNextGuard()
  send({ type: 'OPEN', id: 't-state-slow', panel: 'diff' })
  await nextTick()
  await origPush({ name: 'thread-detail', params: { id: 't-ext' }, query: {} })
  await flushMicrotasks(sys)
  strictEqual(shown(host), 'detail:t-ext:chat')
  releaseSlowPush()
  await flushMicrotasks(sys)
  strictEqual(shown(host), 'detail:t-ext:chat')
  strictEqual(router.currentRoute.value.params.id, 't-ext')

  // 10. Structural 404 normalization (`notFound`) uses `replace`, so `router.back()` skips the bad URL.
  const pushesBefore404 = pushCount
  const replacesBefore404 = replaceCount
  send({ type: 'NOT_FOUND' })
  await flushMicrotasks(sys)
  strictEqual(shown(host), 'notFound:none:chat')
  strictEqual(router.currentRoute.value.name, 'thread-list')
  strictEqual(pushCount, pushesBefore404)
  strictEqual(replaceCount, replacesBefore404 + 1)

  router.back()
  await flushMicrotasks(sys)
  strictEqual(shown(host), 'detail:t-wins:chat')
  strictEqual(router.currentRoute.value.params.id, 't-wins')

  // 11. Synchronous `sys.stop()` + `router.back()` + `app.unmount()` are teardown-safe.
  await sys.stop(handle)
  await flushMicrotasks(sys)
  router.back()
  await flushMicrotasks(sys)
  strictEqual(shown(host), 'detail:t-wins:chat')
  app.unmount()
  strictEqual(subscriptions(), 0)
})

test('deterministic races: duplicate-push suppression, A1/A2 same-tick commit races, onError recovery & stop(), sync toLocation throw, locked substate, mount/same-slice normalization, default mode, and standalone/nullable states', async (t) => {
  const readFakeSlice = (r) => ({
    id: readSingle(r.params.id),
    panel: readSingle(r.query.panel) === 'diff' ? 'diff' : 'chat',
  })

  const history = [{ id: 't-42', panel: 'chat' }]
  let index = 0
  const route = reactive({ params: { id: 't-42' }, query: {} })
  const setRoute = (slice) => {
    route.params = slice.id ? { id: slice.id } : {}
    route.query = slice.panel === 'diff' ? { panel: 'diff' } : {}
  }

  let pushes = 0
  let replaces = 0
  let pendingToken = 0
  let nextDecision = { kind: 'allow' }
  let pauseGate
  const pauseNextNav = () => {
    let release
    pauseGate = new Promise((resolve) => {
      release = resolve
    })
    return release
  }

  const navigate = async (to, kind) => {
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
    push: (to) => navigate(to, 'push'),
    replace: (to) => navigate(to, 'replace'),
    back: () => {
      if (index > 0) {
        pendingToken++
        index--
        setRoute(history[index])
      }
    },
  }

  const { sys, subscriptions } = makeWatchedSystem(t)
  const initial = readFakeSlice(route)
  const handle = sys.start('threads', threadsSurface, { selectedId: initial.id, panel: initial.panel })
  const binding = vueBinding()
  let send
  let stopSync
  let onErrorHook
  let throwInToLocation
  const routeErrors = []
  let toEventCount = 0

  const Shell = defineComponent({
    setup() {
      const bound = binding.useState('threads')
      send = bound.send
      stopSync = useRouteSync(router, route, bound, {
        readRoute: readFakeSlice,
        // Read `revision` so `BUMP_REV` re-evaluates the state watcher with a structurally equal slice.
        readState: (v) => {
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
  await flushMicrotasks(sys)

  // 1. Unrelated data update (`BUMP_REV`) during idle AND during in-flight navigation never triggers duplicate pushes.
  send({ type: 'BUMP_REV' })
  await flushMicrotasks(sys)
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
  await flushMicrotasks(sys)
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
  await flushMicrotasks(sys)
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
  await flushMicrotasks(sys)
  releaseC2()
  await flushMicrotasks(sys)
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
  await flushMicrotasks(sys)
  deepStrictEqual(routeErrors, [boom])
  strictEqual(shown(host), 'detail:t-fallback:diff')
  deepStrictEqual(readFakeSlice(route), { id: 't-fallback', panel: 'diff' })

  // 4. Synchronous throw inside `toLocation` triggers `onError`, rolls state back, and balances `inFlight`.
  const locErr = new Error('bad location')
  throwInToLocation = locErr
  const syncedBeforeLocErr = toEventCount
  send({ type: 'OPEN', id: 't-loc-err', panel: 'chat' })
  await flushMicrotasks(sys)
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
  await flushMicrotasks(sys)
  strictEqual(shown(host), 'locked:t-fallback:diff')
  const pushesBeforeMatch = pushes
  const replacesBeforeMatch = replaces
  send({ type: 'UNLOCK' })
  await nextTick()
  send({ type: 'OPEN', id: 't-ignored', panel: 'chat' })
  await flushMicrotasks(sys)
  strictEqual(shown(host), 'detail:t-ignored:chat')
  deepStrictEqual(readFakeSlice(route), { id: 't-ignored', panel: 'chat' })
  strictEqual(pushes, pushesBeforeMatch)
  strictEqual(replaces, replacesBeforeMatch)

  // 5b. Same-tick convergence (external `setRoute(X)` and `OPEN(X)` before Vue pre-flush):
  //     Vue flushes `stopState` first (lower watcher ID), skips navigation, and `stopRoute` emits 0 ROUTE_SYNCED.
  const syncedBeforeSameTick = toEventCount
  setRoute({ id: 't-converged', panel: 'diff' })
  send({ type: 'OPEN', id: 't-converged', panel: 'diff' })
  await flushMicrotasks(sys)
  strictEqual(shown(host), 'detail:t-converged:diff')
  strictEqual(toEventCount, syncedBeforeSameTick)

  // 6. Post-mount `list -> notFound` normalization (same slice, different `at`) replaces URL cleanly,
  //    and a hostile guard aborting that replace terminates in 1 step with no loop.
  setRoute({ id: null, panel: 'chat' })
  await flushMicrotasks(sys)
  strictEqual(shown(host), 'list:none:chat')
  const replacesBefore404 = replaces
  setRoute({ id: 'missing', panel: 'chat' })
  await flushMicrotasks(sys)
  strictEqual(shown(host), 'notFound:none:chat')
  deepStrictEqual(readFakeSlice(route), { id: null, panel: 'chat' })
  strictEqual(replaces, replacesBefore404 + 1)

  // Reset to list and abort the normalization replace to prove zero infinite loop.
  setRoute({ id: 't-ok', panel: 'chat' })
  await flushMicrotasks(sys)
  setRoute({ id: null, panel: 'chat' })
  await flushMicrotasks(sys)
  strictEqual(shown(host), 'list:none:chat')
  const replacesBeforeHostile = replaces
  nextDecision = { kind: 'abort' }
  setRoute({ id: 'missing', panel: 'chat' })
  await flushMicrotasks(sys)
  strictEqual(shown(host), 'notFound:none:chat')
  strictEqual(replaces, replacesBeforeHostile + 1)

  // 7. `onError` calling `stop()` suppresses post-error rollback (`applyRoute` must NOT fire).
  setRoute({ id: 't-stable', panel: 'chat' })
  await flushMicrotasks(sys)
  strictEqual(shown(host), 'detail:t-stable:chat')
  const syncedBeforeStopErr = toEventCount
  nextDecision = { kind: 'throw', error: new Error('stop inside onError') }
  onErrorHook = () => {
    onErrorHook = undefined
    stopSync()
  }
  send({ type: 'OPEN', id: 't-stop-on-err', panel: 'diff' })
  await flushMicrotasks(sys)
  strictEqual(toEventCount, syncedBeforeStopErr)
  strictEqual(shown(host), 'detail:t-stop-on-err:diff')

  app.unmount()
  await sys.stop(handle)

  // 8. Mount-time self-healing + mount-time normalization (`detail('t-42')` + `route = 'missing'` -> `notFound`
  //    + URL replaced without poisoning `lastStateSlice`), plus unmount during in-flight rejection.
  setRoute({ id: 'missing', panel: 'chat' })
  const handle2 = sys.start('threads', threadsSurface, { selectedId: 't-42', panel: 'chat' })
  const host2 = node('root-2')
  const app2 = createApp(Shell)
  binding.provide(app2, sys)
  app2.mount(host2)
  await flushMicrotasks(sys)
  strictEqual(shown(host2), 'notFound:none:chat')
  deepStrictEqual(readFakeSlice(route), { id: null, panel: 'chat' })
  send({ type: 'OPEN', id: 't-42', panel: 'chat' })
  await flushMicrotasks(sys)
  strictEqual(shown(host2), 'detail:t-42:chat')
  deepStrictEqual(readFakeSlice(route), { id: 't-42', panel: 'chat' })

  const errorsBeforeUnmount = routeErrors.length
  const releaseLate = pauseNextNav()
  nextDecision = { kind: 'throw', error: new Error('late rejection after unmount') }
  send({ type: 'OPEN', id: 't-late', panel: 'chat' })
  await nextTick()
  app2.unmount()
  releaseLate()
  await flushMicrotasks(sys)
  strictEqual(routeErrors.length, errorsBeforeUnmount)
  await sys.stop(handle2)

  // 9. Omitted `mode` option defaults to `'push'` on normal state moves and `'replace'` on same-slice `list -> notFound`.
  setRoute({ id: null, panel: 'chat' })
  const handle3 = sys.start('threads', threadsSurface, { selectedId: null, panel: 'chat' })
  const DefaultModeShell = defineComponent({
    setup() {
      const bound = binding.useState('threads')
      send = bound.send
      useRouteSync(router, route, bound, {
        readRoute: readFakeSlice,
        readState: (v) => ({ id: v.data.selectedId, panel: v.data.panel }),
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
  await flushMicrotasks(sys)

  const pushesBeforeDefault = pushes
  const replacesBeforeDefault = replaces
  setRoute({ id: 'missing', panel: 'chat' })
  await flushMicrotasks(sys)
  strictEqual(shown(host3), 'notFound:none')
  deepStrictEqual(readFakeSlice(route), { id: null, panel: 'chat' })
  strictEqual(pushes, pushesBeforeDefault)
  strictEqual(replaces, replacesBeforeDefault + 1)

  send({ type: 'OPEN', id: 't-default-push', panel: 'chat' })
  await flushMicrotasks(sys)
  strictEqual(shown(host3), 'detail:t-default-push')
  strictEqual(pushes, pushesBeforeDefault + 1)
  strictEqual(replaces, replacesBeforeDefault + 1)

  // Omitted `onError` still rolls state back cleanly when a navigation throws.
  nextDecision = { kind: 'throw', error: new Error('throw with no onError handler') }
  send({ type: 'OPEN', id: 't-no-onerror', panel: 'chat' })
  await flushMicrotasks(sys)
  strictEqual(shown(host3), 'detail:t-default-push')
  app3.unmount()
  await sys.stop(handle3)

  // 9b. Explicit `mode: () => 'push'` on same-slice `list -> notFound` normalization respects `'push'`.
  setRoute({ id: null, panel: 'chat' })
  const handle3b = sys.start('threads', threadsSurface, { selectedId: null, panel: 'chat' })
  const PushNormShell = defineComponent({
    setup() {
      const bound = binding.useState('threads')
      useRouteSync(router, route, bound, {
        readRoute: readFakeSlice,
        readState: (v) => ({ id: v.data.selectedId, panel: v.data.panel }),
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
  await flushMicrotasks(sys)
  const pushesBeforePushNorm = pushes
  const replacesBeforePushNorm = replaces
  setRoute({ id: 'missing', panel: 'chat' })
  await flushMicrotasks(sys)
  strictEqual(shown(host3b), 'notFound:none')
  strictEqual(pushes, pushesBeforePushNorm + 1)
  strictEqual(replaces, replacesBeforePushNorm)
  app3b.unmount()
  await sys.stop(handle3b)

  // 10. Standalone (out-of-scope) `useRouteSync` handles flat objects, `null`, `undefined`, and primitives cleanly,
  //     emits zero Vue `onScopeDispose` warnings, and returns a `stop()` handle that detaches both watchers.
  const warnings = []
  const origWarn = console.warn
  console.warn = (...args) => {
    warnings.push(args)
  }
  const nullableState = ref(null)
  const standaloneEvents = []
  const pushesBeforeStandalone = pushes
  setRoute({ id: 't-start', panel: 'chat' })
  let stopNullable
  try {
    stopNullable = useRouteSync(
      router,
      route,
      {
        state: nullableState,
        send: (id) => {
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
  await flushMicrotasks(sys)
  strictEqual(pushes, pushesBeforeStandalone + 1)
  deepStrictEqual(readFakeSlice(route), { id: null, panel: 'chat' })

  setRoute({ id: 't-undef', panel: 'chat' })
  await flushMicrotasks(sys)
  strictEqual(nullableState.value, 't-undef')

  stopNullable()
  const pushesAfterStop = pushes
  nullableState.value = 't-after-stop-state'
  setRoute({ id: 't-after-stop-route', panel: 'chat' })
  await flushMicrotasks(sys)
  strictEqual(pushes, pushesAfterStop)
  strictEqual(standaloneEvents.length, 2)

  // Flat object without `at` also works cleanly outside a Vue scope.
  const flatState = ref({ slice: { id: 't-after-stop-route', panel: 'chat' } })
  let flatEvents = 0
  const stopFlat = useRouteSync(
    router,
    route,
    {
      state: flatState,
      send: (s) => {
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
  await flushMicrotasks(sys)
  strictEqual(flatEvents, 1)
  deepStrictEqual(flatState.value.slice, { id: 't-flat-2', panel: 'diff' })
  stopFlat()
  setRoute({ id: 't-flat-3', panel: 'chat' })
  await flushMicrotasks(sys)
  strictEqual(flatEvents, 1)

  // 11. Same-`at` data-updating normalization (`notFound -> notFound` with a new `missingId`) and flat-state
  //     (no `at` field) normalization both replace the invalid URL back to the normalized slice.
  {
    const missingAware = state()({
      data: { selectedId: null, missingId: null },
      initial: 'list',
      states: {
        list: {
          on: {
            ROUTE_SYNCED: ({ id }) =>
              id?.startsWith('missing')
                ? { at: 'notFound', data: { selectedId: null, missingId: id } }
                : { at: id ? 'detail' : 'list', data: { selectedId: id, missingId: null } },
          },
        },
        detail: {},
        notFound: {
          on: {
            ROUTE_SYNCED: ({ id }) =>
              id?.startsWith('missing')
                ? { at: 'notFound', data: { selectedId: null, missingId: id } }
                : { at: id ? 'detail' : 'list', data: { selectedId: id, missingId: null } },
          },
        },
      },
    })
    setRoute({ id: null, panel: 'chat' })
    const mh = sys.start('missingAware', missingAware)
    const mb = vueBinding()
    const mHost = node('root-missing')
    const mApp = createApp(
      defineComponent({
        setup() {
          const bound = mb.useState('missingAware')
          useRouteSync(router, route, bound, {
            readRoute: (r) => readSingle(r.params.id),
            readState: (v) => v.data.selectedId,
            equal: (a, b) => a === b,
            toEvent: (id) => ({ type: 'ROUTE_SYNCED', id }),
            toLocation: (id) => ({ id, panel: 'chat' }),
          })
          return () => h('div', `${bound.state.value.at}:${bound.state.value.data.missingId ?? 'none'}`)
        },
      }),
    )
    mb.provide(mApp, sys)
    mApp.mount(mHost)
    await flushMicrotasks(sys)

    setRoute({ id: 'missing-1', panel: 'chat' })
    await flushMicrotasks(sys)
    strictEqual(shown(mHost), 'notFound:missing-1')
    deepStrictEqual(readFakeSlice(route), { id: null, panel: 'chat' })

    // Second invalid URL while already in `notFound` (same `at`, same slice, new `missingId`) still replaces URL.
    const replacesBeforeSecond = replaces
    setRoute({ id: 'missing-2', panel: 'chat' })
    await flushMicrotasks(sys)
    strictEqual(shown(mHost), 'notFound:missing-2')
    deepStrictEqual(readFakeSlice(route), { id: null, panel: 'chat' })
    strictEqual(replaces, replacesBeforeSecond + 1)

    mApp.unmount()
    await sys.stop(mh)

    // Flat state (no `at` property) normalizing bad route back to `null` while setting an `error` field replaces URL.
    setRoute({ id: null, panel: 'chat' })
    const flatNorm = ref({ id: null, error: null })
    const replacesBeforeFlatNorm = replaces
    const stopFlatNorm = useRouteSync(
      router,
      route,
      {
        state: flatNorm,
        send: (id) => {
          flatNorm.value = id === 'missing' ? { id: null, error: 'not found' } : { id, error: null }
        },
      },
      {
        readRoute: (r) => readSingle(r.params.id),
        readState: (v) => v.id,
        equal: (a, b) => a === b,
        toEvent: (id) => id,
        toLocation: (id) => ({ id, panel: 'chat' }),
      },
    )
    setRoute({ id: 'missing', panel: 'chat' })
    await flushMicrotasks(sys)
    deepStrictEqual(flatNorm.value, { id: null, error: 'not found' })
    deepStrictEqual(readFakeSlice(route), { id: null, panel: 'chat' })
    strictEqual(replaces, replacesBeforeFlatNorm + 1)
    stopFlatNorm()
  }

  // 12. Synchronous throw during mount-time `applyRoute` cleans up both watchers so standalone callers never leak.
  {
    setRoute({ id: 't-mount-throw', panel: 'chat' })
    const mountState = ref(null)
    let toEventCalls = 0
    let toLocationCalls = 0
    let caught
    try {
      useRouteSync(
        router,
        route,
        {
          state: mountState,
          send: () => {},
        },
        {
          readRoute: (r) => readSingle(r.params.id),
          readState: (v) => v,
          equal: (a, b) => a === b,
          toEvent: () => {
            toEventCalls++
            throw new Error('mount toEvent boom')
          },
          toLocation: (id) => {
            toLocationCalls++
            return { id, panel: 'chat' }
          },
        },
      )
    } catch (error) {
      caught = error
    }
    ok(caught instanceof Error && caught.message === 'mount toEvent boom')
    strictEqual(toEventCalls, 1)
    mountState.value = 't-after-mount-throw'
    setRoute({ id: 't-after-mount-throw-route', panel: 'chat' })
    await flushMicrotasks(sys)
    strictEqual(toEventCalls, 1)
    strictEqual(toLocationCalls, 0)
  }

  strictEqual(subscriptions(), 0)
})
