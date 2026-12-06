// `setup` takes a state-lifetime `EventScope` (no `ask`, `sleep`, `outside`, or `defer`) and returns cleanup or nothing; `stop(handle)` accepts any top-level handle and refuses child handles.
// Compiled by `npm run typecheck`, never run: each `@ts-expect-error` is a line that must not compile, and one that
// compiled would fail the check as an unused directive.

import { forNet, state, system, type Each } from '../src/index.ts'

type Net = {
  systems: { svc: { events: { type: 'PING' }; asks: { GET: { args: {}; answer: string } } } }
  surfaces: { panel: { events: { type: 'FLASH' } } }
  views: {}
}
const netState = forNet<Net>()

type Shape = {
  data: { count: number }
  internal: { type: 'TICK' }
  states: { a: {}; b: {} }
}
type Event = { type: 'GO' }

// Valid `setup` usages (returns cleanup or void, at root and in substates, independent of `run`).
const validRoot = netState<Shape, Event, { READ: { args: {}; answer: number } }>()({
  data: { count: 0 },
  initial: 'a',
  setup({ raise, tell, broadcast, onExit, data, signal }) {
    void data.count
    void signal.aborted
    raise({ type: 'TICK' })
    raise({ type: 'GO' })
    tell('svc', { type: 'PING' })
    broadcast('panel', { type: 'FLASH' })
    onExit(async () => {})
    return async () => {}
  },
  on: { GO: () => ({ at: 'b' }) },
  internal: { TICK: (_, { data }) => ({ data: { count: data.count + 1 } }) },
  answers: { READ: (_, { data }) => data.count },
  states: {
    a: {
      setup: ({ raise }) => { raise({ type: 'TICK' }) },
      async run({ ask }) { await ask('svc', 'GET', {}) },
      failed: () => ({ at: 'b' }),
    },
    b: {},
  },
})

// `stop(handle)` accepts any top-level handle returned by `sys.start(...)` and refuses child handles from `sys.child(...)`.
{
  const kid = state<{ data: { id: string } }>()({ data: { id: '' } })
  const bare = state<{}>()({})
  const withStarts = state<{ data: { ids: string[] }; starts: { kid: Each<typeof kid> } }, { type: 'NOOP' }>()({
    data: { ids: [] },
    starts: (start) => ({ kid: start(kid, { each: 'ids', given: () => ({}) }) }),
  })
  const sys = system({ side: 'backend' })
  const hRich = sys.start('rich', validRoot)
  const hBare = sys.start('bare', bare)
  const hParent = sys.start('parent', withStarts)
  const hChild = sys.child(hParent, 'kid', 'k1')
  sys.stop(hRich)
  sys.stop(hBare)
  sys.stop(hParent)
  // @ts-expect-error child handles belong to their starter; change the starter's data to stop them
  sys.stop(hChild)
  sys.stop()

  const _idleAll: boolean = sys.idle()
  const _idleTop: boolean = sys.idle(hParent)
  // @ts-expect-error child handles belong to their starter; check idle on the top-level starter instead
  sys.idle(hChild)
  const _draining: Promise<void> = sys.drain(hParent, { signal: new AbortController().signal })
  const _drainingBare: Promise<void> = sys.drain(hBare)
  // @ts-expect-error child handles belong to their starter; drain the top-level starter instead
  sys.drain(hChild)
  void _idleAll
  void _idleTop
  void _draining
  void _drainingBare
}

// What must not compile in `setup`:
netState<Shape, Event>()({
  data: { count: 0 },
  initial: 'a',
  // @ts-expect-error asking is for `run` and for an ask's handler, not `setup`
  setup: ({ ask }) => { void ask },
  states: { a: {}, b: {} },
})

netState<Shape, Event>()({
  data: { count: 0 },
  initial: 'a',
  // @ts-expect-error sleeping is for `run` and for an ask's handler, not `setup`
  setup: ({ sleep }) => { void sleep },
  states: { a: {}, b: {} },
})

netState<Shape, Event>()({
  data: { count: 0 },
  initial: 'a',
  // @ts-expect-error waiting for outside work is for `run` and for an ask's handler, not `setup`
  setup: ({ outside }) => { void outside },
  states: { a: {}, b: {} },
})

netState<Shape, Event>()({
  data: { count: 0 },
  initial: 'a',
  // @ts-expect-error work-scoped deferral is for `run` and for an ask's handler, not `setup`
  setup: ({ defer }) => { void defer },
  states: { a: {}, b: {} },
})

netState<Shape, Event>()({
  data: { count: 0 },
  initial: 'a',
  // @ts-expect-error `setup` returns a cleanup function or nothing, never a transition
  setup: () => ({ at: 'b' }),
  states: { a: {}, b: {} },
})

netState<Shape, Event>()({
  data: { count: 0 },
  initial: 'a',
  // @ts-expect-error `setup` must be synchronous (a Promise is not a cleanup function)
  async setup() {},
  states: { a: {}, b: {} },
})

// Callbacks declare `this: void` and are called unbound: none may depend on a `this` receiver.
netState<Shape, Event, { READ: { args: {}; answer: number } }>()({
  data: { count: 0 },
  // @ts-expect-error `initial` is called unbound (`this: void`), so it cannot declare a `this` receiver
  initial(this: { a: number }) { void this.a; return 'a' as const },
  // @ts-expect-error `setup` is called unbound (`this: void`), so it cannot declare a `this` receiver
  setup(this: { a: number }) { void this.a },
  // @ts-expect-error `run` is called unbound (`this: void`), so it cannot declare a `this` receiver
  run(this: { a: number }) { void this.a },
  // @ts-expect-error `failed` is called unbound (`this: void`), so it cannot declare a `this` receiver
  failed(this: { a: number }) { void this.a },
  on: {
    // @ts-expect-error `on` handlers are called unbound (`this: void`), so they cannot declare a `this` receiver
    GO(this: { a: number }) { void this.a },
  },
  internal: {
    // @ts-expect-error `internal` handlers are called unbound (`this: void`), so they cannot declare a `this` receiver
    TICK(this: { a: number }) { void this.a },
  },
  answers: {
    // @ts-expect-error `answers` handlers are called unbound (`this: void`), so they cannot declare a `this` receiver
    READ(this: { a: number }) { void this.a; return 0 },
  },
  // @ts-expect-error table builders are called unbound (`this: void`), so they cannot declare a `this` receiver
  loads(this: { a: number }) { void this.a; return {} },
  states: { a: {}, b: {} },
})

// `scope.rootSignal` is readonly AbortSignal on EventScope, Scope, and AskScope, absent on WorkScope,
// and `afterTransact` is accepted on `system(...)`.
void system({ side: 'backend', afterTransact() {} })
netState<Shape, Event, { READ: { args: {}; answer: number } }>()({
  data: { count: 0 },
  initial: 'a',
  setup(scope) {
    const _rs: AbortSignal = scope.rootSignal
    void _rs
    // @ts-expect-error rootSignal is readonly on EventScope
    scope.rootSignal = scope.signal
  },
  run(scope) {
    const _rs: AbortSignal = scope.rootSignal
    void _rs
  },
  answers: {
    READ(_, scope) {
      const _rs: AbortSignal = scope.rootSignal
      void _rs
      return 0
    },
  },
  loads: (load) => ({
    item: load({
      work: async (_, workScope) => {
        // @ts-expect-error WorkScope carries only signal (and optional progress), not rootSignal
        void workScope.rootSignal
        return 'ok'
      },
      done: () => {},
    }),
  }),
  states: { a: {}, b: {} },
})
