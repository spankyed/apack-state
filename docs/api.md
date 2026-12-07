# `@apackdev/state` API reference

Terse reference for every public entry point and its exports, every `Def` key and `load` option, and every
`apack-state-graph` CLI flag. For conceptual design and rationale see [design.md](design.md); for runtime invariants and
failure contracts see [guarantees.md](guarantees.md).

`npm run api:docs:check` (`scripts/api-doc-check.mjs`) holds this page to `etc/*.api.md` and the source:

- Each entry point has a row in the table below and a section of its own, which names every export its report lists.
- Each type a `ts` block in an entry's section declares, where that entry exports it, has exactly the members its
  report gives: properties, methods, accessors and index signatures, read through intersections, unions, `Pick`,
  `Omit`, `Readonly`, `Partial`, `Required`, what an interface extends and the branches of a conditional type. What has
  no members to read that way (a function or mapped type, a literal, a type parameter) is held to the report's text
  instead, as the TypeScript printer writes both, and so is what a conditional type tests.
- Each members table the script lists (`System`, `system`'s host options, the scopes, `Inspector`, `GraphOptions`,
  `ManualClock`, `DefectGuard`) has exactly the members its report gives, and each row of the scopes table says
  exactly which scopes have that member: `All scopes`, or the scopes named once each, in any order.
- The `Def` keys, `Def` signature shapes, `load` options, and `load` option shapes are those of `Def` and `Load`.
- The CLI table names every flag spelling `runGraphCli` accepts, and every long flag written in the graph section is
  one it accepts. What it accepts is read from its `if` chains and `switch` on each argument; its unknown-option
  branch must refuse, a test an earlier one already takes is refused as never reached, and so is any other use of its
  arguments, any flag-shaped string in `src/graph.ts` or a module under `src/` it imports that it does not test, and
  any regex in `src/graph.ts` that could match a `-`.

What the script cannot read is a failure that names it, never a pass. Descriptions are not checked.

## Entry points

Node `>=24.12.0`. All peer dependencies are optional (`peerDependenciesMeta`).

| Entry point | Provides | Optional peer dependencies |
|---|---|---|
| `@apackdev/state` | State definition (`state`, `forNet`, `given`, `within`, `answered`, `Cancelled`, `isRefusal`), kernel (`system`), `windowFrame`, port/clock/log types | None |
| `@apackdev/state/vue` | Vue 3 composable binding (`vueBinding`) over shared shallow mirrors | `@vue/reactivity` `^3.5.0`, `@vue/runtime-core` `^3.5.0` |
| `@apackdev/state/inspect` | Headless multi-system causal inspector (`createInspector`, `formatCausalTrace`), live graph enforcement (`graphs` / `onUndeclared`), and static-vs-runtime coverage (Node & browser) | None |
| `@apackdev/state/testing/core` | Zero-peer testing helpers (`waitFor`, `manualClock`, `defectGuard`, `exploreState`) and `Defect` / `DefectGuard` / `ManualClock` / `WaitForOptions` / `ExploreStateOptions` / `ExploreStateResult` / `Random` | None |
| `@apackdev/state/testing` | Deterministic interleaving harness (`onSchedule`, `connect`, `fromEvents`, `inspectOrder`), `@apackdev/orderings` re-exports, and all `@apackdev/state/testing/core` re-exports (`waitFor`, `manualClock`, `defectGuard`, `exploreState`) | `@apackdev/orderings` `*`, `@apackdev/link` `*` |
| `@apackdev/state/graph` | Static TypeScript state-graph analyser (`analyseGraphs`, `composeGraphs`, `formatGraphs`, `runGraphCli`, `GraphJson`, `StateGraph`, `SystemGraph`, `SystemLink`, `ComposeOptions`, `GraphEdge`, `GraphFinding`, `GraphOptions`) (Node only) | `typescript` `>=5.7.0` |
| `apack-state-graph` (CLI) | Packaged binary (`bin/apack-state-graph.mjs`) calling `runGraphCli(process.argv.slice(2))` | `typescript` `>=5.7.0` |

---

## `@apackdev/state`

### Defining states

```ts
state<S extends Shape, E extends AnyEvent = never, A extends Asks = {}>()(def): State<S, E, A, GivenIn<D>>
forNet<N extends Net = Nothing>(resolve?: (name: string) => string):
  <S extends Shape, E extends AnyEvent = never, A extends Asks = {}>() =>
    (def) => State<S, E, A, GivenIn<D>>
```

- `state`: alias for `forNet()` — standalone state reaching no named systems, surfaces, views, or peers.
- `forNet<N>(resolve?)`: binds state definitions to a typed network `N`. Optional pure, deterministic `resolve` maps bare local target names to qualified runtime refs (applied to string `tell`, `{ surface }`, `broadcast`, string `ask`, `loads`, `calls`, and `follows`; never to handles or `{ peer }`). Results are memoized per running state instance; empty/non-string returns or throws report a `Defect`.
- A definition is a value, frozen as it is built: `state()(def)` and every `forNet` builder deep-freeze what they return before returning it — the `State`, its `def`, and every plain object and array reached from it through its own enumerable keys (handler tables, nested `states`, option objects, `data`'s starting values, and an object shared with whatever the definition was spread from or built beside, which is frozen where it is shared too). Functions and class instances are left as they are, by the rule `data` is frozen with; unlike data's freezing, it walks on through an object that is frozen already, so a shallowly frozen part has its plain children frozen too. A write to any of it afterwards throws in strict code: `g.def.states.a.on.GO = …`, or a write to a spread source's nested object. Every callback, handler, table builder, and table-option hook (`setup`, `run`, `on`, `internal`, `answers`, `failed`, `initial`, `starts`/`follows`/`loads`/`calls`/`arms`, `given`, `args`, `prepare`, `work`, `updated`, `done`, `progress`, `expired`) is typed `this: void` and called unbound (`this === undefined`), never on `def`, an entry object, or an internal wrapper. The kernel never calls a table builder: `answers`, `follows`, `loads`, `calls` and `arms` are built, at every depth, as the definition is built, and frozen with every plain value their entries hold (a closed-over `from` list or `every` included); `starts` is built when a state declaring it is first started, and frozen then, because a state may start itself and its own name is not bound while its builder runs. The one window: what a `starts` builder closes over and hands back can be written to between construction and the first start. A table builder that throws now throws from `state()(def)`; a `starts` builder that throws refuses the first start, as any other check does: `sys.start` throws, and a child started through `starts` is reported as a `Defect` and not started. The kernel reads a definition's keys (`data`, `initial`, `states`, `on`, `internal`, `answers`, `setup`, `run`, `failed`, `starts`, `follows`, `loads`, `calls`, `arms`) and its tables' entries as its own enumerable properties only, so nothing inherited, from `Object.prototype` or any other prototype, and nothing it holds without enumerating, is taken as a declaration.
- `given: unique symbol` (`Symbol.for('@apackdev/state/given')`): marks a `data` field that whoever enters the state (or calls `sys.start` for a root state) must supply. Refused in any child state entered via `initial` (whether named statically or returned by `initial(data)`).
- Compile-time definition rules: nested states cannot shadow ancestor `data`, `calls`, `arms`, or `loads` names; `calls` and `arms` names cannot declare conflicting kinds across states of one machine; child states selectable via `initial` (static or function) cannot mark `data` fields `given`.

```ts
type AppNet = {
  systems: { store: { events: never; asks: { SAVE: { args: { label: string; count: number }; answer: void } } } }
  surfaces: {}
  views: {}
}

const define = forNet<AppNet>((name) => `app/${name}`)

type Counter = {
  data: { count: number }
  internal: { type: 'RESET_DONE' }
  calls: { save: { single: { label: string } } }
  arms: { cooldown: 'single' }
}

const counter = define<Counter, { type: 'INC' }, { GET: { args: {}; answer: number } }>()({
  data: { count: 0 },
  on: {
    INC: (_, { data, call, arm }) => {
      call('save', { label: 'inc' })
      arm('cooldown')
      return { data: { count: data.count + 1 } }
    },
  },
  answers: { GET: (_, { data }) => data.count },
  calls: ({ single }) => ({
    save: single('store', 'SAVE', {
      args: (input, data) => ({ label: input.label, count: data.count }),
      done: () => {},
    }),
  }),
  arms: ({ single }) => ({ cooldown: single({ after: 1000 }) }),
})
```

#### `Shape` and `Net`

```ts
type AnyEvent = { readonly type: string }
type AskShape = { args: object; answer: unknown; refuses?: string | Record<string, object>; progress?: unknown }
type Asks = Record<string, AskShape>

type Shape = {
  data?: object
  states?: Record<string, Shape>
  starts?: Record<string, AnyState | Each<AnyState>>
  reports?: AnyEvent                                        // root only: events sent to starter via report()
  internal?: AnyEvent                                       // root only: self-raised events taken by `internal`
  calls?: Record<
    string,
    'single' | 'each' | 'many'
    | { readonly single: unknown }
    | { readonly each: unknown }
    | { readonly many: unknown }
  >
  arms?: Record<
    string,
    'single' | 'each' | { readonly single: 'at arm' } | { readonly each: 'at arm' }
  >
  loads?: Record<string, 'single' | 'each'>                 // optional: enables typed reload(name, key?)
}

type Net = {
  systems: Record<string, { events: AnyEvent; asks: Asks }>
  surfaces: Record<string, { events: AnyEvent }>
  views: Record<string, Record<string, { args: object; result: unknown }>>
  peers?: Record<string, { events: AnyEvent }>
}
```

- `AnyEvent`: base event contract (`{ readonly type: string }`). `AskShape` declares one ask's `args`, `answer`, optional `refuses` (kind union or `Record<kind, data>`), and optional `progress`; `Asks` is `Record<string, AskShape>`.
- `Each<T>`: marker in `Shape.starts` for keyed dynamic child states (`starts: { thread: Each<typeof thread> }`).
- `calls` snapshot (`value.pending`): `'single'` → `boolean`, `'each'` → `Readonly<Record<string, true>>`, `'many'` → `number`. Wrapping in `{ single: In }` / `{ each: In }` / `{ many: In }` declares a typed input passed to `call(...)`, `args`, and `scope.input`.
- `arms` snapshot (`value.armed`): `'single'` → `boolean`, `'each'` → `Readonly<Record<string, true>>`. `{ single: 'at arm' }` / `{ each: 'at arm' }` omits `after` in the declaration and requires `ms` on every `arm(...)`.
- `loads` (optional on `Shape`): declares standing load cardinalities (`'single'` or `'each'`) so handlers can call `reload(name, key?)` with compile-time checking (`Def.loads` is then checked to match keys and cardinalities, and nested states cannot shadow enclosing `loads` names). States that do not call `reload` need not declare `loads` in `Shape`. Does not add a field to `Value<S>`.

#### `Def` keys

Every key applies uniformly at any nesting depth, and is read as the definition's own enumerable property: one it inherits is not a declaration. The whole definition is frozen as it is built.

| Key | Signature / form | Semantics |
|---|---|---|
| `data` | `{ [K in keyof DataOf<S>]-?: DataOf<S>[K] \| typeof given }` | Required when `Shape.data` has keys (omitted otherwise). Plain objects/arrays are deeply frozen on entry/update. |
| `initial`, `states` | `initial: Names<S> \| ((data: Read<DataAt<R, H>>) => Names<S>)`, `states: Record<Names<S>, Def>` | Required together when `Shape.states` is present. `initial` names the default child state statically or via a pure synchronous `(data) => name` function: (1) `data` has deeply frozen plain objects/arrays (class instances are passed as-is, not cloned/frozen); (2) not called when a move names a child state directly (e.g. `{ at: 'outer.b' }`); (3) children that `initial(data)` can pick cannot declare `given` fields; (4) nested compound `initial(data)` chains resolve atomically up front before any exit or `setup`/`run` executes (throws or invalid returns roll back the start or move). |
| `on` | `{ [T in E['type']]?: (event, scope: EventScope) => Next \| void }` | Synchronous external event handlers. Dispatched to the innermost active state that handles `event.type`. |
| `internal` | `{ [T in Internal['type']]?: (event, scope: EventScope) => Next \| void }` | Synchronous handlers for self-raised `internal` events; ignored (`ignored: 'internal'`) if sent from outside. |
| `answers` | `{ [Q in keyof A]?: (args, scope: AskScope) => Answer \| Answered \| Promise<...> } \| ((answer) => ...)` | Sync or async ask handlers (innermost active state wins). After `await`, `answered(v, next)` requires a draft updater `(d) => void` for changes to existing/ancestor data (moving into a state with gained required `Shape.data` fields supplies those gained fields as a plain object). Return `answered(refuse(...), next?)` to commit the step (and optional `next`) while answering refused; `throw refuse(...)` rolls back the step. Pass a builder `(answer) => ({ ... })` to declare two-phase `answer(name, { prepare?, work, done })` handlers: optional synchronous `prepare` runs inside the arriving step with `EventScope` and `refuse`, `work` runs off-transaction with `WorkScope` (`{ signal, ask, progress? }`) after commit, and synchronous `done` commits inside a fresh step transaction with `EventScope`, `args`, and `refuse` while the answering state remains active. |
| `setup` | `(scope: EventScope) => (() => void \| PromiseLike<void>) \| void` | Runs synchronously on entry before `run`; state-lifetime scope; does not block `idle()`. Returned cleanup registers with `onExit`. |
| `invariants` | `Readonly<Record<string, (value) => boolean \| string>>` | Pure safety predicates checked after every committed step touching the state when `system({ invariants: true })` (or `onSchedule()` / `exploreState()`) is enabled. A substate's invariants run only while active; returning `false` or a failure string (or throwing) emits a `Defect` with matching `ref` and `step`. |
| `run` | `(scope: Scope) => Next \| void \| Promise<Next \| void>` | State-owned work started on entry. An async `run` requires `failed`. |
| `failed` | `(error: unknown, scope: EventScope) => Next \| void` | Runs when `run` (or sync `setup`) throws/rejects. Never receives `Cancelled`. |
| `starts` | `(start: Start<Data>) => { [K]: State \| OneOf \| EachOf }` | Standing child states. Bare `state` or `start(state, { given })` for one; `start(state, { each, given })` for one per key/item of a `Record` or `string[]` field. |
| `follows` | `(follow: Follow) => Record<string, Followed>` | Standing database views: `follow(feature, view, { from?, each?, args?, updated })`. Re-subscribes when a `from` field changes; stops when `args` returns `null \| undefined \| false`. |
| `loads` | `(load: Load) => Record<string, Loaded>` (or `{ [K in keyof M]: Loaded<..., M[K]> }` when `Shape.loads` is declared) | Standing reads: `load(system, ask, { from?, each?, args?, every?, concurrency?, progress?, done })` or own-work `load({ from?, each?, args?, every?, concurrency?, progress?, work, done })`. Re-loads when a `from` field changes or when a handler calls `reload(name, key?)`; cancels/stops when `args` returns `null \| undefined \| false`. Nested states cannot shadow an enclosing state's `loads` name even when `Shape.loads` is omitted (refused when started: `sys.start` throws, and a child started through `starts` is reported as a `Defect` and not started). Optional `every?: number \| { readonly ms: number; readonly first?: 'immediately' \| 'after' }` enables standing fixed-delay polling on the system `clock` (`ms` a finite number `>= 1`; any other `every`, or a `first` that is neither value, refuses the state declaring it when it is started: `sys.start` throws, and a child started through `starts` is reported as a `Defect` and not started). The kernel reads `every`, its `ms` and its `first`, once, as it checks it when the state starts, and polls on that for the state's life, for every key of an `each` and every state inside however late it comes; a value written to `every` later changes nothing. It schedules the next poll `ms` after each settled result without overlapping in-flight work (`idle()` stays `true` while waiting). `first` defaults to `'immediately'`; `first: 'after'` waits `ms` after state entry or adding an `each` key before the first poll (no `args` call or request until then), while any `from` change or `reload` cancels the waiting timer and loads immediately. Polling pauses if `args` returns nothing or throws (one defect) until `from` changes, `reload` is called, the key is removed and re-added, or the state is re-entered. Optional `concurrency?: number` (whole number `>= 1`, allowed only with `each`) caps concurrent active keys and queues additional keys FIFO. Put `work` after `args` (and after `progress`, or annotate `scope: WorkScope<P>`) for parameter type inference. |
| `calls` | `({ single, each, many }) => Record<string, Called*>` | Imperative writes fired via `call(...)`: `single/each/many(system, ask, { whenPending?, concurrency?, args?, progress?, done })` or own-work `single/each/many({ whenPending?, concurrency?, args?, progress?, work, done })`. `whenPending?: 'ignore' \| 'restart'` (default `'ignore'`) applies to `single` and `each`; `concurrency?: number` (whole number `>= 1`, FIFO queue) applies to `each` and `many`. Put `work` after `args` (and after `progress`, or annotate `scope: WorkScope<P>`) for parameter type inference. |
| `arms` | `({ single, each }) => Record<string, Armed*>` | Imperative timers armed via `arm(...)`: `single/each({ after?, whenArmed?: 'restart' \| 'ignore', expired? })` (or `single()`/`each()` for `'at arm'`). Does not block `idle()`. |

Handler return (`Next`): `{ data: Partial<D> | ((draft: D) => void) }`, `{ at: TargetPath, data?: Partial<TargetData> | ((draft: CurrentData) => void) }`, or `void`. A draft updater `{ at, data: (draft) => void }` edits the current state's data before moving and is only valid when the entered state(s) add no required (non-optional) `Shape.data` fields (whether defaulted in `def.data` or marked `given`); entering a state that adds required `Shape.data` fields must supply those gained fields as a plain object in `data`.

#### Type extraction & narrowing utilities

- `within(value, state): value is Extract<V, { readonly at: P | `${P}.${string}` }>` — narrows a state `Value` to a compound state or leaf path.
- `State<S, E, A, G>` (`{ def, resolve? }`, frozen with its `def` as it is built), `AnyState`, `ShapeOf<T>`, `EventsOf<T>`, `AsksOf<T>`, `AllStarts<S>`, `StateContract`, `Matches<T, C>`, `Value<S>`, `Read<T>`. `Matches<T, C>` checks a typed `State` (or union of `State`s, each checked independently) bidirectionally against a `StateContract` (`{ events?, asks?, allow?, reports?, given? }`), resolving to `true` or pinpoint mismatch string literals naming the exact missing/unexpected/drifted event, ask (`args`/`answer`/`refuses`/`progress`), report, or `given` field; started children's `reports` are allowed automatically (including across sibling substates sharing a start name), and non-`State`, `AnyState`, `any`, `never`, and `unknown` values are refused.
- `Handle<V, E, A, C>` (`{ readonly ref: string }`), `Started<V, E, A, C>` (extends `Handle`, marks child handles that read as `V | undefined`), `HandleOf<T>`.
- Builder/descriptor types: `Start`, `OneOf`, `EachOf`, `Follow`, `Followed`, `Load`, `Loaded`, `CallSingle`, `CallEach`, `CallMany`, `CalledSingle`, `CalledEach`, `CalledMany`, `ArmSingle`, `ArmEach`, `ArmedSingle`, `ArmedEach`, `OwnWork<A, T, P, N>`, `WorkScope<P, N>` (`{ readonly signal: AbortSignal; readonly progress?: undefined }` when `P` is `never`, else `{ readonly signal: AbortSignal; readonly progress: (this: void, update: P) => void }`, intersected with `Pick<Scope<{}, '', never, N>, 'ask'>`), `WorkFailure` (`{ readonly kind: 'failed'; readonly message: string; readonly error: unknown }`).

---

### Handler & work scopes

Three scope interfaces share one base:

- **`EventScope<R, H, E, N>`** (`Omit<Scope, 'ask' | 'sleep' | 'outside' | 'defer'>`): passed to `on`, `internal`, `setup`, `failed`, `follows.updated`, `loads.done`/`progress`, `calls.done`/`progress`, `arms.expired`, and two-phase `answers`'s `prepare` (adds `refuse`) and `done` (adds `args` and `refuse`; `work` receives `WorkScope<Read<ProgressOf<A[Q]>>, N>`). Keyed `each` callbacks additionally include `{ readonly key: string }`; typed-input `calls` callbacks include `{ readonly input: Read<I> }`.
- **`Scope<R, H, E, N>`**: passed to `run`. Adds async/work-lifetime primitives (`ask`, `sleep`, `outside`, `defer`).
- **`AskScope<R, H, E, N, A>`** (`extends Scope`): passed to `answers` handlers. Adds `refuse` and `progress`.

| Member | Available on | Signature / semantics |
|---|---|---|
| `data` | All scopes | `readonly data: Read<DataAt<R, H>>` — deeply frozen data visible at this state and ancestors. |
| `snapshot` | All scopes | `readonly snapshot: Value<R>` — full frozen value (`at`, `data`, `pending`, `armed`). |
| `now` | All scopes | `readonly now: number` — step-stamped time inside a step (`StepLog.now`); live clock after `await` in work. Throws if system has no `clock`. |
| `signal` | All scopes | `readonly signal: AbortSignal` — aborts on cancellation (state exit, asker left, system stop); does not abort on normal `run`/`answers` return. |
| `rootSignal` | All scopes | `readonly rootSignal: AbortSignal` — aborts only when this running state stops (`sys.stop()`, `sys.stop(handle)`, or its starter stopping it); survives substate transitions, asking client disconnects, and normal `run`/`answers` return. |
| `raise(event)` | All scopes | Sends an `E \| InternalOf<R>` event to this state: inside a synchronous step (`on`, `internal`, `answers`, `setup`, sync `run`, `expired`), enqueued and handled within the current step; after an `await` in async `run` / `answers` work (or from an async `setup` callback), arrives as a new step. |
| `tell(to, event)` | All scopes | Fire-and-forget event to a backend system name, any `Handle`, `{ surface }` (window-local), or `{ peer }` (non-window peer, no view hold). Same-side tells (any `Handle`, `{ surface }` on a window, or a backend system name on the backend) are enqueued and handled within the current step inside a synchronous step (`on`, `internal`, `answers`, `setup`, sync `run`, `expired`), and arrive as a new step after an `await` in async `run` / `answers` work (or from an async `setup` callback); cross-system (window → backend) and `{ peer }` tells are delivered at commit. |
| `broadcast(to, event)` | All scopes | Backend-only: sends `event` to surface `to` in every attached window after commit and view hold. |
| `report(event)` | All scopes | Child state only: delivers `ReportsOf<R>` event to the state that started it. |
| `call(name, ...rest)` | All scopes | Fires a declared `calls` entry on commit (`(name, input?)` for `single`/`many`; `(name, key, input?)` for `each`). `single`/`each` dedupe while in flight. |
| `cancel(name, key?)` | All scopes | Cancels an in-flight `call` (`single`, one key of `each`, or all active keys when `key` is omitted on `each` or all instances on `many`). Aborts responder; `done` is not called. |
| `arm(name, ...rest)` | All scopes | Arms a declared `arms` timer (`(name, ms?)` for `single`; `(name, key, ms?)` for `each`; `ms` required for `'at arm'`). Default `whenArmed: 'restart'`. |
| `disarm(name, key?)` | All scopes | Disarms a timer (omitting `key` on `each` disarms all keys). |
| `reload(name, key?)` | All scopes | Imperatively reloads a standing `loads` entry declared on this state or an enclosing state (`Shape.loads`): coalesces within the step and settles against the step's final active states, `data`, and `each` keys — aborting any in-flight request or waiting `every` poll timer, re-evaluating `args` against final `data`, and starting a fresh load immediately (or staying idle if `args` returns nothing). For `each`, pass `key` to reload that active key alone (no-op if inactive at step end), or omit `key` to reload every active key. Rolled back if the handler throws/refuses; no-op if the declaring state exits in the same step. |
| `child(name, key?)` | All scopes | Returns a `HandleOf` (`Started`) handle to a declared `starts` child (`key` required for `Each`). |
| `read(handle)` | All scopes | Reads another state's frozen value (`V \| undefined` for `Started`, `V` for `Handle`). |
| `onExit(release)` | All scopes | Registers a state-lifetime cleanup run LIFO (interleaved with `defer`) synchronously on state exit. |
| `defer(release)` | `Scope`, `AskScope` | Registers a work-lifetime cleanup run LIFO when `run`/`answers` ends or owner leaves; returns a disarm function `() => void`. |
| `ask(of, name, args, progress?)` | `Scope`, `AskScope` | Sends an ask to a backend system name or `Handle`; returns `Promise<OutcomeOf<...>>`. `progress` receives batched updates at most once per frame. Rejects with `Cancelled` if owner leaves. |
| `sleep(ms)` | `Scope`, `AskScope` | Waits `ms` on the system's monotonic `clock`. Rejects with `RangeError` (non-finite `ms`), `Error` (no clock), or `Cancelled`. |
| `outside(work, options?)` | `Scope`, `AskScope` | Runs `(signal: AbortSignal) => PromiseLike<T> \| T` bound to work lifetime; settles on a later turn, rejects with `Cancelled` if owner leaves. `options?: OutsideOptions<Awaited<T>>` accepts one of `{ defer }`, `{ onExit }`, or `{ onCancel }` to release the acquired value without leaking across cancellation. |
| `refuse(kind, message, ...data)` | `AskScope` | Returns a branded refusal `Error`: `throw scope.refuse('not-found', 'Missing')` rolls back the step and answers refused; `return answered(scope.refuse('busy', 'In progress'), next?)` commits the step (and optional `next`) while answering refused (also available on two-phase `answers`'s `prepare` and `done` scopes). `data` is the data that kind declares: a required third argument when it declares a required field, an optional one when all its fields are optional, and not accepted when it declares none (a kind of a `refuses` string union declares none). |
| `progress(update)` | `AskScope` | Streams a `ProgressOf<A>` update to whoever made this ask (batched per frame). |

```ts
type OutsideOptions<T> =
  | { readonly defer: (value: T) => void | PromiseLike<void>; readonly onExit?: never; readonly onCancel?: never }
  | { readonly onExit: (value: T) => void | PromiseLike<void>; readonly defer?: never; readonly onCancel?: never }
  | { readonly onCancel: (value: T) => void | PromiseLike<void>; readonly defer?: never; readonly onExit?: never }
```

- `OutsideOptions<T>`: chooses one release lifetime for a value acquired by `scope.outside()`: `defer` releases when `run`/`answers` ends or its owner leaves; `onExit` releases when the state exits (or immediately if settled after exit); `onCancel` releases only if the wait was cancelled (including the settle-to-resume gap) or never awaited.

---

### Return, outcome, and cancellation helpers

```ts
interface Answered<V, X = undefined> {
  readonly [ANSWERED]: true // internal Symbol.for('@apackdev/state/answered') brand
  readonly answer: V
  readonly next: X
}

function answered<V>(answer: V): Answered<V, undefined>
function answered<V, X>(answer: V, next: X): Answered<V, X>

class Cancelled extends Error {
  constructor(what: string) // this.name = 'Cancelled'
}

function isRefusal(error: unknown): boolean

type AskEnd = 'failed' | 'abandoned' | 'unavailable' | 'disconnected'
type AskFailure<A = {}> =
  | { [K in Refuses<A>]: { readonly kind: K; readonly message: string } & Readonly<Refusals<A>[K]> }[Refuses<A>]
  | { readonly kind: AskEnd; readonly message: string }
type Outcome<V, F = AskFailure> =
  | { readonly ok: true; readonly value: V }
  | { readonly ok: false; readonly failure: F }
type OutcomeOf<A extends AskShape> = Outcome<A['answer'], AskFailure<A>>
type ProgressOf<A extends AskShape> = A extends { progress: infer P } ? P : never
```

- `answered(answer)` / `answered(answer, next)`: returns a branded `Answered<V, X>` (`{ answer, next }`). The two-argument form delivers the ask answer and applies `next` atomically in the same committing step (if `next` is refused, the ask settles as `failed`); the single-argument form (`next: undefined`) delivers the answer without changing state or data — useful when an answer's static type (`unknown`, `{}`, `Record<string, unknown>`, or a generic type parameter) would otherwise look ambiguous to `@apackdev/state/graph`.
- `AskEnd` (`'failed' | 'abandoned' | 'unavailable' | 'disconnected'`): kernel-level ask failure kinds (handler throw, responder left, no handler, or link closed). `AskFailure<A>` unions declared refusals (with any declared refusal fields) with `AskEnd`; `Outcome<V, F>` and `OutcomeOf<A>` wrap success/failure results, and `ProgressOf<A>` extracts an ask's progress payload type.
- Refusals: throw `scope.refuse(kind, message, ...data)` inside an `answers` handler (or inside a draft updater after `await`), with `data` as the `refuse` row of the scopes table says. Prefer keeping `try/catch` tightly around the foreign I/O call rather than wrapping cancellable `scope.ask`/`scope.sleep`/`scope.outside` calls; when a shared helper or broader `try/catch` must catch across `answers`, rethrow both `isRefusal(err)` and `err instanceof Cancelled` intact (`if (isRefusal(err) || err instanceof Cancelled) throw err`). `isRefusal` tests *thrown* `scope.refuse(...)` errors only, not delivered `outcome.failure` (`AskFailure`) objects (for which it returns `false`, as for plain `Error`, `Cancelled`, primitives, and plain objects).
- Cancellation: check with `err instanceof Cancelled` in `catch` blocks; uncaught `Cancelled` is silently discarded at the top of `run` (never routed to `failed`), whereas in `answers` it settles the ask with `{ ok: false, failure: { kind: 'abandoned', message } }`.

---

### Runtime: `system(host)` and `System<N>`

```ts
function system<N extends Net = Net>(host: {
  side: 'backend' | 'window'
  name?: string
  views?: ViewHost
  transact?: Transact
  afterTransact?(): void
  later?(lane: Lane, run: () => void): void
  frame?(run: () => void): void
  trace?(line: string): void
  onDefect?(defect: Defect): void
  log?(step: StepLog): void
  clock?: Clock
  limit?: number
  invariants?: boolean
}): System<N>
```

| Host option | Semantics |
|---|---|
| `side` | `'backend'` (serves asks/views, broadcasts to attached windows) or `'window'` (attaches to one backend, tells surfaces). |
| `name` | Label used in scheduler `Lane` labels (defaults to `side`). |
| `views` | `ViewHost`: `(feature, view, args, updated) => (() => void) \| Following`. Returning `Following` with `caughtUp(then, soon)` enables backend-to-window view holds. |
| `transact` | `Transact`: either a plain synchronous unit (`<T>(run: () => T) => T`) or an indivisible receipt + durability frontier (`{ transactWithReceipt: <T>(run: () => T) => { value: T; seq: number | null; readSeq: number }; durable(seq): 'durable' \| 'not_yet' \| 'lost'; waitDurable(seq): Promise<'durable' \| 'lost'> }`). Wraps each step (and savepoints individual handlers) so DB rows, data, and outgoing sends commit or roll back atomically. Under plain sync `transact`, an outer throw logs `status: 'lost'` (`lostReason: 'unknown'`), reports the original error in `Defect.error`, fails in-step asks without claiming nothing changed (the database outcome is unknown), and stops the system. Under the durability frontier, committed steps pipeline against the latest head while external outputs (`sys.read`/`sys.snapshot`, subscribers, answers, sends, own-work launches, and `StepLog`) wait in strict FIFO order until `durable(seq ?? readSeq)` confirms `'durable'`; pre-commit throws hold their own answers and stop flush behind earlier committed entries in FIFO order and report that nothing changed; `'lost'` stops the system and words each dropped entry by its own `commitSeq` and `durable(commitSeq)` status; `waitDurable` rejections and `durable` throws stop with unknown-outcome wording; plain `sys.stop()` releases any durable prefix and drops unconfirmed entries with stop-specific wording (`'stopped-unconfirmed'` / `'stopped-read'`) unless a probe observes `'lost'` or throws (in which case it reports a defect and marks the system broken). |
| `afterTransact` | Called once on every committed step (including when `transact` is omitted, and on committed `stop()` and `'halted'` steps) right after `transact` returns and `stepping` clears — before subscribers, outgoing deliveries, and `log` flush — while `flushing` still queues any follow-up `raise`, `tell`, `send`, `ask`, `start`, or `stop` cleanly for the next step in the same pump turn without re-entrancy. Under plain sync `transact` (or no `transact`), committed snapshots are already installed for `sys.read()`; under a durability frontier, `sys.read()` / `sys.snapshot()` remain at the last confirmed durable snapshot until this step's sync releases. Skipped whenever `transact` throws (`lost`, whether the database rolled back or threw after committing); sync throws and rejected promises report a `Defect` with `step` set. For follow-ups: a `raise` captured in root `setup` stays alive while the root state runs but stamps the `start` step as `since`; a `raise` captured from a committing `EventScope` handler stamps the committing step as `since` only if that handler's state did not exit (not from sync `run` or sync `answers`, whose per-invocation signal aborts on return); `sys.send` dispatches as an external event with no `since` edge (`on` only). |
| `later` | Schedules deferred work on a `Lane` (`{ readonly label: string }`); defaults to next event-loop turn (never a microtask). |
| `frame` | Schedules per-frame progress batches; defaults to scheduling through `host.later` on a frame lane (falling back to the next event-loop turn when `host.later` is also omitted). In browsers pass `windowFrame(...)`. |
| `trace` | Receives diagnostic lines and `DEFECT: ...` strings. Exceptions are ignored. |
| `onDefect` | Receives structured `Defect` (`{ message, ref?, error?, step? }`) for handler throws, refused edits, cycles, runaway steps, or lost transactions. Exceptions are ignored. |
| `log` | Receives payload-free `StepLog` after every finished step (`number`, `systemId?`, `now?`, `status`, `handled`, `changed`, `sent`). `handled` records every state placement (`kind: 'start'`, with `ref` and initial `at`) and every handled item in exact chronological order across all refs (with optional `origin` / `origins` for cross-system port arrivals). Each `changed[ref]` entry records `{ fields, moved, at, pending, armed }`. |
| `clock` | `Clock` (`{ now(): number; after(ms: number, run: () => void): () => void }`). Required for `scope.now`, `scope.sleep`, `arms`, and `loads` with `every`. |
| `limit` | How many steps the system takes. Once it has taken that many, every later step but a stop's is refused: the first refusal reports a `Defect`, asks waiting to be taken are answered `unavailable`, and `start` throws. `stop()` and `stop(handle)` still end their states, running their `onExit` cleanups, in a step that is logged (and counted), whether called then or queued behind a step that is refused: a refusal turns away work and never a stop. For checks; the app gives none. |
| `invariants` | Enables checking per-state `Def.invariants` after every committed step that touched a running state (defaults to `false` for zero production overhead; enabled automatically by `onSchedule()` and `exploreState()`). |

#### `System<N>` members

| Member | Signature | Semantics |
|---|---|---|
| `start` | `start(ref, state, ...given): Handle<Value<S>, E, A, AllStarts<S>>` | Starts a top-level state at `ref` (`given` required if root marks fields `given`). |
| `child` | `child(handle, name, key?): HandleOf<C[K]>` | Returns a `Started` handle for a child declared under `starts`. |
| `send` | `send(handle, event): void` | Sends an external event to a running state as a step. |
| `ask` | `ask(handle, name, args, progress?): Promise<OutcomeOf<A[Q]>>` | Sends an ask to a running state and returns its `Outcome`. |
| `read` | `read(handle): V` / `read(started): V \| undefined` | Reads the current deeply frozen `Value` (`undefined` for a `Started` child not currently running). |
| `snapshot` | `snapshot(): Record<string, unknown>` | Null-prototype map of all running states' current values keyed by ref. |
| `subscribe` | `subscribe(listener): () => void` | Called once per committing step that changed any state with `(changed, fields, changes)` (`Changes`: `{ moved, pending, armed }`). Returns unsubscribe. |
| `port` | `readonly port: Omit<Port, 'follow'> & { follow(...): Following & Disposable }` | Port offered to another system across `@apackdev/link` (`join(link, sys.port)`); `follow()` returns a `Disposable` `Following` for `using`. |
| `attach` | `attach(port: Port): () => void` | Attaches a remote port (windows on backend; one backend on window). Returns detach function. |
| `peer` | `peer(name, peer: TypedPeer): () => void` | Registers a named non-window tell-only peer (`(event) => void` or `PeerPort`). Throws on duplicate name. Returns remove function. |
| `idle` | `idle(): boolean` | `true` when no `run`, in-flight ask/work, queued lane item, or pending progress batch is active (`setup`, `arms`, and waiting `loads` `every` poll timers do not block `idle`). |
| `stop` | `stop(handle?): void` | Stops one top-level `handle` (and its children) or, with no argument, every running state in reverse start order. Child `Started` handles are refused. |
| `[Symbol.dispose]` | `[Symbol.dispose](): void` | Alias for `stop()` for `using` cleanup. |

#### `windowFrame` and port/log types

```ts
function windowFrame(env: WindowFrames): (run: () => void) => void
interface WindowFrames {
  hidden(): boolean
  frame(run: () => void): void
  later(run: () => void): void
  onHidden(listener: () => void): void
}
```

- `windowFrame(env: WindowFrames)`: takes a `WindowFrames` adapter (`hidden`, `frame`, `later`, `onHidden`), schedules via `env.frame` (`requestAnimationFrame`) while visible and falls back to `env.later` while hidden; when `env.onHidden` fires, queued callbacks are rescheduled via `env.later(once)` (not invoked synchronously inside `visibilitychange`), each running at most once.
- Port & view contracts: `Port` (`tell`, `ask` returning `(how?: PortSending) => void`, `follow` — each accepting optional trailing `how?: PortSending`), `PeerPort` (`Pick<Port, 'tell'>`), `PortSending` (`{ cause?, private?, origin? }`), `WireOrigin` (`{ from, step?, opId?, ref? }`), `Following` (`stop(how?)`, `[Symbol.dispose]?()`, `caughtUp?(then, soon)`), `Failure` (`{ kind, message }`), `PortOutcome`, `ViewUpdate<T>`, `ViewHost`, `TypedPeer<E>`, `Transact`, `Clock`, `Lane`.
- Log & defect types: `StepLog`, `Handled`, `Sent`, `Changes`, `Defect`.
  - `Handled`: `kind` is `'start' | 'event' | 'ask' | 'result' | 'failure' | 'view' | 'done' | 'progress' | 'call' | 'cancel' | 'arm' | 'disarm' | 'reload' | 'expired' | 'poll' | 'answer'`; a `'start'` entry records a state's initial placement in exact chronological order among all other entries in `handled` (with `ref` and initial `at`); an `'arm'` entry means the timer was armed: an arm that took no effect, such as one of a timer no state declares, is not logged; `from?: string` records the state path immediately before a move and `at?: string` records the state path after a move (or the initial state path for `kind: 'start'`); `since?: number` points to the earlier step that triggered it (timer arm, load `every` poll scheduling, state work start, or post-step sends); `cancelled?: true` marks an async `kind: 'answer'` step caused by a remote cancellation; `origin?: WireOrigin` (and `origins?: readonly WireOrigin[]` for multi-step frame-batched `progress`) records payload-free cross-system sender metadata carried across `Port`.
  - `StepLog['changed'][string]`: `{ fields, moved, at, pending, armed }` — the data fields that changed, whether the state moved and where it ended the step, and whether its pending calls or armed timers changed.
  - `StepLog['status']`: `'committed'`, `'lost'` (the step did not release as durable — see `StepLog['lostReason']`), or `'halted'` (step hit the runaway budget and committed the accepted prefix).
  - `StepLog['lostReason']`: present when `status === 'lost'`, naming why the step did not release — `'pre-commit'` (outer `transact` threw before commit under a durability frontier; nothing changed), `'durability-lost'` (`durable(commitSeq)` answered `'lost'`; nothing left), `'kept-stopped'` (`durable(commitSeq)` answered `'durable'`, so its rows were kept, while an earlier entry did not release before shutdown), `'read-stopped'` (zero-write step dropped because an earlier commit failed durability; nothing changed), `'stopped-unconfirmed'` (writing step dropped by `sys.stop()` while still `'not_yet'` durable; nothing failed, rows unknown), `'stopped-read'` (zero-write step dropped by `sys.stop()` while an earlier commit was still `'not_yet'` durable; nothing failed and nothing changed), or `'unknown'` (outer plain sync `transact` threw, `waitDurable`/`durable` failed, or a writing commit was still `'not_yet'` when a durability failure stopped the system).

---

## `@apackdev/state/vue`

```ts
function vueBinding<Top extends Record<string, AnyState>>(resolve?: (name: string) => string): {
  provide: (app: App, system: System) => void
  useState: {
    <K extends keyof Top & string>(name: K): BoundTo<Top[K]>
    <V extends { data: object }, E extends AnyEvent, C>(
      of: MaybeRefOrGetter<Started<V, E, Asks, C>>,
    ): Bound<V | undefined, E, C>
  }
}

interface Bound<V, E extends AnyEvent, C> {
  readonly state: ComputedRef<V>
  send(event: Read<E>): void
  readonly child: Child<C>
}
type BoundTo<X> = X extends State<infer S, infer E, any, any> ? Bound<Value<S>, E, AllStarts<S>> : never
type Child<C> = <K extends keyof C & string>(name: K, ...key: C[K] extends Each<any> ? [key: string] : []) => HandleOf<C[K]>
```

```ts
const { provide, useState } = vueBinding<{ threads: typeof threadsSurface }>()
provide(app, winSystem)

// Inside <script setup>:
const { state: threads, send, child } = useState('threads')
const { state: thread } = useState(() => child('thread', props.threadId))
```

- **`resolve`**: optional pure deterministic mapper applied to string `useState(name)` refs (never to `Started` handles); memoized per binding instance and throws in `setup()` if it returns an empty/non-string value.
- **`provide`**: `useState` throws in `setup()` when no system was provided to the app with `provide(app, system)`.
- **Mirror reactivity**: one ref-counted shallow reactive mirror per running ref is shared across all components reading it (created on first reader, released on Vue scope disposal). `state.value` is Vue's `shallowReadonly` of the mirror (`undefined` while a `Started` child state is not running), so Vue ignores a write to it, with a warning in development. Each top-level string read (`useState(name)`) retains its own last committed snapshot across a synchronous `sys.stop(...)` (including through Vue teardown hooks and child unmounts) until a new state starts under the same ref, so watchers, computeds, renders, and unmount hooks never observe `undefined` during teardown and newly mounted callers while stopped never inherit another component's pre-stop snapshot; `Started` child reads still transition cleanly to `undefined` when stopped. Its `data`, `pending` and `armed`, and each keyed entry of `pending` and `armed`, are not Vue proxies but the mirror's own `Proxy`s over a Vue `shallowReactive` `Map`: `isReactive` is `true` of them and `isReadonly` `false`, and setting or deleting a property of one throws a `TypeError` in strict-mode code (a module, `<script setup>`) and does nothing otherwise. What each `data` field holds is the kernel's own frozen value, neither copied nor wrapped. Reads re-run when `at`, a replaced top-level `data` field, or a specific `pending`/`armed` key changes. For per-item granularity inside a field, use `computed(...)` or give items their own child state via `starts`. Components read and `send`; they do not `ask`.
- **Exported types**: `Bound<V, E, C>` (composable return `{ state: ComputedRef<V>, send, child }`), `BoundTo<X>` (maps a `State` to its `Bound` return type), and `Child<C>` (typed `child(name, key?)` accessor).

---

## `@apackdev/state/inspect`

Zero-dependency causal inspector over `StepLog`, `Defect`, and `StateGraph` (browser and Node). Both within one system (via `id` and `since`) and across systems (via `StepLog.systemId` and payload-free `WireOrigin` carried over `Port` / `@apackdev/link`), causal edges are exact under arbitrary concurrency, drops, and `clear()`. Messages arriving without a known `systemId` emit no edge; custom `Port` / `PeerPort` transports must deliver asynchronously (after the sender's step logs, as `@apackdev/link` and IPC transports do) so the sender's `StepLog` is recorded before the receiver's.

```ts
function createInspector(options?: InspectorOptions): Inspector
function formatCausalTrace(steps: readonly InspectedStep[], defects?: readonly InspectedDefect[]): string

interface GraphJson {
  readonly version: 1
  readonly files: ReadonlyArray<{ readonly file: string; readonly graphs: readonly StateGraph[] }>
  readonly composed?: {
    readonly states: readonly string[]
    readonly links: readonly SystemLink[]
    readonly findings: readonly GraphFinding[]
  }
}

interface InspectorOptions {
  readonly limit?: number             // retained steps & bounds (default 500; floored and clamped to >= 1, NaN -> 1)
  readonly captureSnapshots?: boolean // capture sys.snapshot() per step for bound systems
  readonly graphs?: Readonly<Record<string, StateGraph>> | GraphJson | ((ref: string, system: string) => StateGraph | undefined)
  readonly onUndeclared?: (move: {
    readonly system: string
    readonly step: number
    readonly ref: string
    readonly title: string
    readonly from: string
    readonly on: string
    readonly to: string
  }) => void
}
```

- `graphs`: static `StateGraph`s enforced live on every committed step and used as the default for `coverage()`. Pass a `Record<string, StateGraph>` keyed by runtime ref, a `GraphJson` envelope emitted by `apack-state-graph --json` (`{ version: 1, files: [{ file, graphs }] }`, matched to running refs by exact title or unique case-insensitive title), or a `(ref, system) => StateGraph | undefined` resolver. Non-plain objects (arrays, `Map`, `Set`, `Date`, `RegExp`, `Promise`, etc.), primitives, records with a non-graph value (naming the key), malformed `--json` envelopes (unsupported `version`, invalid `files[]` entries, sparse arrays, or non-graph elements), and ambiguous title matches inside a `--json` envelope are rejected with `TypeError`. `coverage(graphs)` validates the same. A record's values are each read once, as it is given, so the graph checked is the graph kept. A resolver is asked once for each ref a step checks; a value from it that is not a graph (other than `undefined`) is one `TypeError` naming `graphs(ref, system)` and why, thrown by the step's `log` hook after the step is recorded. Running refs with no matching graph are left unchecked. Each undeclared move (or initial placement, or armed timer) is recorded as an `InspectedDefect` of its step, listed by `whyIgnored()` and emitted as a `{ kind: 'defect' }` update, so `defectGuard(inspector)` fails on it with or without `onUndeclared`; `coverage()` does not count these in `defects`.
- `onUndeclared`: called synchronously after recording each committed step that makes a move outside its configured `graphs` (neither in `graph.moves` nor `graph.unknown`), enters an initial state outside `graph.initials` (reported with `from: ''` and `on: '(start)'`), or arms a timer that neither `graph.arms` nor `graph.unreadArms` names as declared by the state it was armed in or one around it (reported with `from` the state it was in, `''` for a state with no states of its own and where that is not known, `on: '(arm)'` and `to` the timer's name; a graph lists only the timers it says can be armed, and an arm is held to the timer the kernel armed, so a timer of that name another state declares is not it; an arm the kernel did not make, of a name neither the state it was made in nor one around it declares, by a state the step has since left, refused, or ignored while its timer is armed, is not logged and so is not checked), once for each, in the order the step made them: placements (`kind: 'start'`), arms, and moves all appear in `log.handled` in exact chronological order across all refs, so a state's placement comes before a move it made from there and after one it made before it was started again. All undeclared moves in the step and any forwarded `log` callback run first; a single throw is rethrown as-is, and multiple throws are aggregated and rethrown via `AggregateError`. When wired into `system()`, the kernel's `safely` guard routes throws from `log` to `onDefect` (wire `defectGuard(inspector)` or forward `{ onDefect: guard.onDefect }` to fail tests).

```ts
const inspector = createInspector({ limit: 500 })
const backend = system({ side: 'backend', ...inspector.hooks('backend') })
const win = system({ side: 'window', ...inspector.hooks('window') })
const unbind = inspector.bind('window', win)
```

#### `Inspector` members

| Member | Signature | Semantics |
|---|---|---|
| `hooks` | `hooks(systemName: string, forward?: HookForward): InspectorHooks` | Returns `{ log, onDefect }` to spread into `system(...)`, optionally forwarding to existing callbacks. Re-using `systemName` disambiguates as `name (2)`, etc. |
| `bind` | `bind(systemName: string, sys: { snapshot(): Record<string, unknown> }): () => void` | Registers a snapshot provider for `snapshots()` and optional per-step `captureSnapshots`. Returns unbind function. |
| `steps` | `readonly steps: readonly InspectedStep[]` | Retained steps across all hooked systems in global causal arrival order (`seq`, `system`, `log`, `defects`, `causes`, `snapshot?`). |
| `defects` | `readonly defects: readonly InspectedDefect[]` | Retained serializable defects across all systems (`seq`, `system`, `message`, `ref?`, `step?`, `error?`, `invariant?`). |
| `edges` | `readonly edges: readonly CausalEdge[]` | All directed causal edges (`kind` — includes `'poll'` and `'reload'` alongside `'ask' \| 'answer' \| 'progress' \| 'done' \| 'view' \| 'tell' \| 'broadcast' \| 'event' \| 'result' \| 'failure' \| 'call' \| 'cancel' \| 'arm' \| 'disarm' \| 'expired'`, `fromSystem`, `fromStep`, `toSystem`, `toStep`, `opId?`, `ref`, `name`) linking retained steps. |
| `inFlight` | `inFlight(): readonly InFlightOp[]` | Active asks (on caller and responder), own work, and follows (`kind`, `system`, `opId`, `startedStep`, `startedAt?`, `to`, `name`). |
| `whyIgnored` | `whyIgnored(ref?: string): readonly IgnoredEntry[]` | Ignored events (`unhandled` / `internal`), dropped/failed peer tells, and defects (optionally filtered to `ref`). |
| `explain` | `explain(ref: string, options?: { field?: string; system?: string }): CausalExplanation` | Walks causal edges backward from the latest step touching `ref` (and optional `field`/`system`), returning `{ ref, field?, steps, edges, text }`. |
| `coverage` | `coverage(graphs?: Readonly<Record<string, StateGraph>> \| GraphJson \| ((ref, system) => StateGraph \| undefined)): readonly StateCoverage[]` | Overlays runtime states, moves, and defects onto static `StateGraph`s (`graphs` is optional and defaults to `InspectorOptions.graphs`, and with neither returns `[]`; invalid inputs throw `TypeError`). One `StateCoverage` for each system that ran a state, or had a defect reported of one, under a ref the graphs give a graph for, and one without `system` for each ref of a `Record` that no system ran. |
| `assertGraphsUsed` | `assertGraphsUsed(): void` | Asserts that configured `graphs` actually enforced the running system: for a `Record<string, StateGraph>`, every key must match at least one running state ref (or defect ref), throwing an `Error` naming any unused keys and observed refs; for a non-empty `GraphJson` envelope or resolver function, throws if zero refs were observed (catching forgotten `inspector.hooks(...)`) or none matched any graph (naming observed refs and available graph titles); an empty `GraphJson` is a no-op only when no refs were observed. Tracking survives `limit` LRU eviction and resets on `clear()`. No-op when `graphs` is absent. |
| `snapshots` | `snapshots(): Readonly<Record<string, Record<string, unknown>>>` | Current `snapshot()` of every bound system, keyed by system name. |
| `format` | `format(options?: FormatOptions): string` | Formats steps, defects, and causal links (`FormatOptions`: `{ last?, system?, ref? }`). |
| `export` | `export(): ExportedTrace` | Returns JSON-serializable `{ version: 1, systems, steps, defects, inFlight, ignored }` (payload-free unless `captureSnapshots: true`). |
| `subscribe` | `subscribe(listener: (update: InspectorUpdate) => void): () => void` | Emits `{ kind: 'step', step }` and `{ kind: 'defect', defect }` live. Returns unsubscribe. |
| `clear` | `clear(): void` | Clears retained steps, defects, edges, ignored entries, and in-flight tracking. |

#### `StateCoverage`

```ts
interface StateCoverage {
  readonly title: string           // the graph's title
  readonly system?: string         // the system that ran it; absent for a graph of a `Record` that no system ran
  readonly ref: string
  readonly declaredStates: readonly string[]
  readonly visitedStates: readonly string[]
  readonly unvisitedStates: readonly string[]
  readonly declaredMoves: ReadonlyArray<{ readonly from: string; readonly on: string; readonly to: string; readonly hit: boolean }>
  readonly observedMoves: ReadonlyArray<{ readonly from: string; readonly on: string; readonly to: string }>
  readonly undeclaredMoves: ReadonlyArray<{ readonly from: string; readonly on: string; readonly to: string }>
  readonly unknownMoves: ReadonlyArray<{ readonly from: string; readonly on: string; readonly to: string }>
  readonly defects: number
  readonly currentAt?: string
}
```

- `visitedStates` / `unvisitedStates`: the graph's `states` that the state was or was never in (being in `a.b` is being in `a` too).
- `declaredMoves`: one entry for each target of each of the graph's `moves`, `hit` when a run made it. `observedMoves`: every distinct move the runs made, up to `limit`.
- `undeclaredMoves`: runtime moves in neither `moves` nor `unknown`, plus initial placements outside `initials` (with `from: ''` and `on: '(start)'`) and armed timers outside `arms` / `unreadArms` (with `on: '(arm)'` and `to` the timer's name). `unknownMoves`: runtime moves through a handler in `graph.unknown`.
- `defects`: how many kernel defects were reported of this ref in this system (undeclared moves are not counted). `currentAt`: the last `at` recorded for it in this system, when there is one.

Exported types: `GraphJson`, `Inspector`, `InspectorOptions`, `HookForward`, `InspectorHooks`, `InspectorUpdate`, `FormatOptions`, `InspectedStep`, `InspectedDefect`, `CausalEdge`, `CausalExplanation`, `InFlightOp`, `IgnoredEntry`, `StateCoverage`, `ExportedTrace`; re-exports `StepLog`, `Handled`, `Sent`, `Defect`, `WireOrigin`, `StateGraph`, `GraphEdge`, `GraphFinding`, `SystemLink`.

---

## `@apackdev/state/testing/core`

Zero-dependency testing helpers with no optional peer dependencies (`@apackdev/orderings` and `@apackdev/link` are not required).

| Export | Signature | Semantics |
|---|---|---|
| `manualClock` | `manualClock(start = 0): ManualClock` | Creates a deterministic `ManualClock` whose time is `start` until it is advanced. Throws `RangeError` for a non-finite `start`. |
| `waitFor` | `waitFor(sys, handle, predicate, options?: WaitForOptions): Promise<V>` | Resolves when `predicate(value)` returns true (supports type-guard narrowing). Rejects at once with a `RangeError` if `timeout` is given and is not a finite number 0 or more, whichever clock would schedule it; then with `signal.reason` if `options.signal` has already aborted; then reads the current value, rejecting if the state is not running and resolving if it matches. After that it rejects if the state stops before matching, `predicate` throws, `options.signal` aborts, `timeout` elapses, or `clock.after` throws (with what it threw). `timeout` is scheduled with `options.clock.after`, or without a clock with `setTimeout`, which waits out a timeout longer than a timer holds (2^31 - 1 ms) in parts rather than firing at once. Once it settles it holds no subscription, abort listener or timer: it cancels its timer, including when it settled while the timer was being set. |
| `defectGuard` | `defectGuard(forward?: ((defect: Defect) => void) \| (Pick<Inspector, 'subscribe'> & Partial<Pick<Inspector, 'assertGraphsUsed'>>), options?: DefectGuardOptions): DefectGuard` | Makes a `DefectGuard`. Given a function, it also passes each defect it records to that function; given an inspector, it watches it, as `guard.watch(inspector)` does. With `{ requireGraphsUsed: true }`, `assertNone()` (and `[Symbol.dispose]()`) also calls `assertGraphsUsed()` on every watched inspector that provides it (prefer explicit `inspector.assertGraphsUsed()` at test end if you don't want early assertion failures wrapped in a `SuppressedError` by `using` disposal). |
| `exploreState` | `exploreState(options: ExploreStateOptions<S, E, A, G>): Promise<ExploreStateResult>` | Zero-peer seeded state explorer: runs `runs` (default `20`) deterministic runs of up to `steps` (default `50`) actions from finite `seed` (default `1`), driving `manualClock`, `createInspector({ graphs })`, `invariants: true`, and `defectGuard`. Sends random events from `events`, advances `manualClock.run(ms)` by `tickMs` when timers are pending (or when no events are given), and flushes a turn (`settle`) when async work is in flight (`!sys.idle()`), checking `Def.invariants`, `options.invariant`, and kernel/graph defects after startup and every step. Accepts a single `StateGraph` (bound to `ref`), `Record<string, StateGraph>`, `GraphJson` (`--json` envelope; automatically defaults `ref` to the sole graph's non-empty `title` when `ref` is omitted and the envelope holds one graph), or resolver in `graphs`, validating up front before run 1 that `graphs` resolves a graph for `ref` and returning aggregated `coverage` (including root-only states with no substates). On the first failure, shrinks the failing prefix via delta debugging (`ddmin`) to a 1-minimal action trace (including 0-step startup/teardown failures) and rejects with an `Error` naming the seed, minimal trace, and causal trace captured before teardown (with the failure as `cause`). |

Exported types: `Defect`, `DefectGuard`, `DefectGuardOptions`, `ExploreStateOptions`, `ExploreStateResult`, `ManualClock`, `Random`, `WaitForOptions`.

```ts
const clock = manualClock()
const inspector = createInspector()
using guard = defectGuard(inspector)
using sys = system({ side: 'backend', clock, ...inspector.hooks('backend') })
```

#### `ManualClock`

`interface ManualClock extends Clock`:

| Member | Signature | Semantics |
|---|---|---|
| `now` | `now(): number` | The clock's time: `start`, until `advance` or `run` moves it. |
| `after` | `after(ms: number, run: () => void): () => void` | Schedules `run` at `now() + max(0, ms)` and returns a function that cancels it. Throws `RangeError` for a non-finite `ms`. |
| `advance` | `advance(ms: number): void` | Synchronously fires every timer due by `now() + ms` in due-time (then insertion) order, including timers those callbacks schedule due by then, with `now()` at each timer's due time, and ends at `now() + ms`. Throws `RangeError` for a non-finite or negative `ms`. |
| `run` | `run(ms: number): Promise<void>` | As `advance`, but yields a macrotask turn before the first timer and after each one, so async work settles and can schedule timers due by then. Rejects with `RangeError` for a non-finite or negative `ms`, and with `Error` while another `run` is under way. |
| `pending` | `readonly pending: number` | How many timers have neither fired nor been cancelled. |

#### `WaitForOptions`

```ts
interface WaitForOptions {
  readonly timeout?: number             // reject when the predicate has not matched within this many ms (finite, >= 0)
  readonly clock?: Pick<Clock, 'after'> // what schedules `timeout` (defaults to `setTimeout`, in parts past its 2^31 - 1 ms limit)
  readonly signal?: AbortSignal         // reject with `signal.reason` when it aborts
}
```

#### `DefectGuard`

| Member | Signature | Semantics |
|---|---|---|
| `onDefect` | `readonly onDefect: (defect: Defect) => void` | Records a defect: pass it as `system({ onDefect: guard.onDefect })`, or as the `onDefect` an `inspector.hooks(name, { onDefect })` forwards to. A defect a watched inspector has just recorded is not recorded again, and its entry keeps the original `error`; that holds where `onDefect` is the hook's forward, which hears a defect after the inspector recorded it (one called before the inspector's own hook records it twice). |
| `defects` | `readonly defects: readonly Defect[]` | Every defect recorded so far, in order, allowed ones included. |
| `watch` | `watch(inspector: Pick<Inspector, 'subscribe'> & Partial<Pick<Inspector, 'assertGraphsUsed'>>): () => void` | Records each `{ kind: 'defect' }` update the inspector emits (undeclared moves included) until the returned function, or `[Symbol.dispose]()`, stops watching it. Watching an inspector already watched returns the same function and records nothing twice. |
| `allow` | `allow(pattern: string \| RegExp \| ((defect: Defect) => boolean)): void` | Allows defects matching `pattern`: a string as a substring of `message`, a `RegExp` searched in `message`, a function given the whole `Defect`. |
| `assertNone` | `assertNone(): void` | Throws an `Error` listing every recorded defect no `allow` matches. Its `cause` is the `error` of the first of those defects that has one, and it has none when none of them does. When `DefectGuardOptions.requireGraphsUsed` is `true`, then calls `assertGraphsUsed()` on every watched inspector that provides it. |
| `[Symbol.dispose]` | `[Symbol.dispose](): void` | Runs `assertNone()`, then stops watching every inspector, whether or not it threw. |

#### `ExploreStateOptions`

```ts
type ExploreStateOptions<S extends Shape, E extends AnyEvent, A extends Asks, G extends string = never> = {
  readonly state: State<S, E, A, G>
  readonly ref?: string
  readonly side?: 'backend' | 'window'
  readonly events?: { readonly [K in E['type']]?: (random: Random, value: Value<S>) => Extract<E, { type: K }> }
  readonly graphs?: StateGraph | InspectorOptions['graphs']
  readonly setup?: (sys: System, clock: ManualClock) => void
  readonly invariant?: (value: Value<S>, trace: readonly string[]) => void
  readonly tickMs?: number | readonly number[]
  readonly steps?: number
  readonly runs?: number
  readonly seed?: number
  readonly allowDefects?: ReadonlyArray<string | RegExp | ((defect: Defect) => boolean)>
} & ([G] extends [never] ? { readonly given?: never } : { readonly given: RootGiven<State<S, E, A, G>> })
```

#### `ExploreStateResult`

```ts
interface ExploreStateResult {
  readonly runs: number
  readonly steps: number
  readonly seed: number
  readonly coverage: readonly StateCoverage[]
}
```

#### `Random`

```ts
interface Random {
  int(below: number): number
  pick<T>(from: readonly T[]): T
}
```

---

## `@apackdev/state/testing`

Deterministic interleaving, link wiring, and event fuzzing (requires optional peers `@apackdev/orderings` and `@apackdev/link`). Re-exports every value and type from `@apackdev/state/testing/core` (`waitFor`, `defectGuard`, `manualClock`, `exploreState`, `ManualClock`, `DefectGuard`, `DefectGuardOptions`, `WaitForOptions`, `ExploreStateOptions`, `ExploreStateResult`, `Random`, `Defect`).

| Export | Signature | Semantics |
|---|---|---|
| `onSchedule` | `onSchedule(schedule: Schedule, name = 'a system', forward?: HookForward): { later, frame, clock, invariants: true, onDefect, log? }` | Spread into `system({ side, ...onSchedule(schedule, name, forward) })` to drive lanes, frames, clock, and per-state invariant checking from `schedule`. Pass `hooks(name)` or `defectGuard()` as `forward` rather than spreading them separately alongside `onSchedule(...)`, since both return `onDefect`. |
| `connect` | `connect(window: System, backend: System, schedule?: Pick<Schedule, 'later'>, name = 'the window'): Connected` | Joins two systems over an in-memory `@apackdev/link` pair (two schedule lanes when `schedule` is given). `Connected`: `{ close(), [Symbol.dispose](), drain(), window: Link, backend: Link }` (`drain()` awaits frames already handed to the link in either direction, including `join()` peer holds; with a `schedule`, settles as the schedule runs the link lanes). |
| `fromEvents` | `fromEvents(options: FromEvents<S, E, A, G>): Promise<void>` | Runs `runs` scenarios of `state` seeded from `seed`, sending `steps` random declared `on` events from `events: Makers<E>` (given `Random`: `{ int(below), pick(from) }`) and checking `always(value, sent)` after every changing step (optional `around(system, schedule)` setup; `given` required iff root marks fields `given`). Each run starts `state` on a `'window'` system under an ordering drawn from the run's seed. The returned promise rejects, before any run, if a declared `on` event type has no maker in `events` or the state declares no `on` events at all; and for the first run that fails, with its seed, the events it sent, and its causal trace. |
| `inspectOrder` | `inspectOrder(scenario: (schedule, hooks) => () => void \| Promise<void>, options?: InspectOrderOptions): Promise<Explored>` | Runs `explore()` with a fresh `createInspector()` per ordering (`InspectOrderOptions extends ExploreOptions` adds `last?: number`, default `30`), failing immediately at any violating state-invariant step. If an ordering fails, the returned promise rejects with an `Error` whose `cause` is the failure, naming what the ordering took, its `replay` choices, and the causal trace of its last `last` steps. |

Exported types: `Connected`, `FromEvents`, `InspectOrderOptions`, `Makers`, plus `@apackdev/state/testing/core` re-exports (`waitFor`, `defectGuard`, `manualClock`, `exploreState`, `ManualClock`, `DefectGuard`, `DefectGuardOptions`, `WaitForOptions`, `ExploreStateOptions`, `ExploreStateResult`, `Random`, `Defect`).

#### Re-exports from `@apackdev/orderings` (and `HookForward`, `InspectorHooks`)

- `everyOrder(scenario: Scenario, options?: ExploreOptions): Promise<number>` — runs every ordering, rejecting on the first failure or past `limit`.
- `explore(scenario: Scenario, options?: ExploreOptions): Promise<Explored>` — explores all orderings (or DPOR equivalence classes when tasks opt into `{ tracked: true }` and `reduce !== false`; default `limit: 50_000`).
- `sample(scenario: Scenario, options: { seed: number; runs: number }): Promise<Explored>` — samples random orderings from a 32-bit seed.
- `replay(scenario: Scenario, choices: readonly number[]): Promise<{ taken: readonly string[]; error?: unknown }>` — replays one recorded choice sequence.
- Re-exported types: `Clock`, `Explored`, `ExploreOptions`, `Scenario`, `Schedule` (from `@apackdev/orderings`), plus `HookForward`, `InspectorHooks`.

---

## `@apackdev/state/graph` & `apack-state-graph` CLI

Static TypeScript analysis of state definitions (detected by resolved `State<S, E, A, G>` return type, so `state`, `forNet<N>()`, and custom aliases all work). Requires Node and peer dependency `typescript >= 5.7.0`.

```ts
function analyseGraphs(files: readonly string[], options?: GraphOptions): ReadonlyMap<string, readonly StateGraph[]>
function composeGraphs(
  graphs: ReadonlyMap<string, readonly StateGraph[]> | readonly StateGraph[],
  options?: ComposeOptions,
): SystemGraph
function formatGraphs(graphs: readonly StateGraph[]): string
function runGraphCli(argv: readonly string[], io?: { readonly out?: (text: string) => void; readonly err?: (text: string) => void }): number
```

#### `GraphOptions`

| Option | Type | Semantics |
|---|---|---|
| `tsconfig` | `string` | Path to `tsconfig.json` for compiler options and path aliases (defaults to nearest `tsconfig.json`). Ignored when `program` is provided. Throws if explicitly passed without `program` and missing, a directory, not a readable file, or invalid JSON / config. |
| `program` | `{ getSourceFile, getSourceFiles, getTypeChecker, isSourceFileDefaultLibrary }` | Pre-built TypeScript `Program` to analyse instead of creating one. Skips `tsconfig` and disk readability checks, reads files directly from `program` (including in-memory virtual programs and symlinked paths in either direction), and lets callers share one `Program` and `TypeChecker` across graph analysis and custom static checks. Must come from a compatible peer `typescript` version (`ts.isSourceFile` rejects mismatched AST `SyntaxKind` versions, falling back from the file's package directory to `process.cwd()` and this package's resolved `typescript` in monorepos). |
| `onSkipped` | `(skipped: GraphFinding) => void` | Invoked for each state definition skipped during analysis (e.g. suppressed by `@ts-expect-error` or `@ts-ignore`). |
| `strict` | `boolean` | Static types are relied on without it. `strict: true` does not rely on a type no value was checked against: a value read for a move, an `initial` or an `arm` that is made, where it is written, from one declared without a value TypeScript checked (`declare`, a declaration file outside the default library and this package), is unknown, with an `uncertain` finding naming that declaration (in `answers`, only an answer that may be `answered(...)`). What it is made from is what it is read off or called on, each operand, what a call whose code is not read is handed, what a name is given where it is declared, and what a helper's code returns. A value assigned later, written under a property, held by data or passed as an argument is read by its type. |

#### `StateGraph` and `GraphFinding`

```ts
interface GraphFinding {
  readonly kind: 'defect' | 'uncertain' | 'advisory' // 'defect': dead states/timers, unhandled events/asks, run() defects; 'uncertain': statically unreadable; 'advisory': non-blocking structural nudges
  readonly file: string                 // absolute resolved path
  readonly line: number                 // 1-based
  readonly column: number               // 1-based
  readonly message: string
}

interface GraphEdge {
  readonly kind: 'tell' | 'ask' | 'broadcast' | 'follow' | 'load' | 'call'
  readonly target?: string
  readonly targetKind?: 'system' | 'surface'
  readonly name?: string
  readonly fromState: string
  readonly reachable?: boolean
  readonly fromAsk?: string
  readonly handledRefusals?: readonly string[] | 'exhaustive'
  readonly file: string
  readonly line: number
  readonly column: number
}

interface SystemLink {
  readonly from: string
  readonly to: string
  readonly edge: GraphEdge
}

interface ComposeOptions {
  readonly wiring?: Readonly<Record<string, string>>
  readonly closed?: boolean
  readonly unused?: boolean
  readonly publicRefs?: readonly string[]
}

interface SystemGraph {
  readonly states: ReadonlyMap<string, StateGraph>
  readonly links: readonly SystemLink[]
  readonly findings: readonly GraphFinding[]
  readonly text: string
}

interface StateGraph {
  readonly title: string
  readonly states: readonly string[]
  readonly initials: Readonly<Record<string, readonly string[] | 'any'>>
  readonly moves: ReadonlyArray<{ readonly from: string; readonly on: string; readonly to: readonly string[] }>
  readonly stays: readonly string[]
  readonly unknown: ReadonlyArray<{ readonly from: string; readonly on: string }>
  readonly answers: readonly string[]
  readonly starts: readonly string[]
  readonly follows: readonly string[]
  readonly loads: readonly string[]
  readonly calls: readonly string[]
  readonly arms: ReadonlyArray<{
    readonly name: string
    readonly in: string
    readonly kind: 'single' | 'each'
    readonly after: string
    readonly whenArmed: 'restart' | 'ignore'
  }>
  readonly unreadArms: ReadonlyArray<{ readonly name: string; readonly in: string }>
  readonly reaches: readonly string[]
  readonly edges?: readonly GraphEdge[]
  readonly events?: ReadonlyArray<{ readonly name: string; readonly in: string; readonly reachable: boolean }>
  readonly answerHandlers?: ReadonlyArray<{ readonly name: string; readonly in: string; readonly reachable: boolean }>
  readonly askRefuses?: Readonly<Record<string, readonly string[]>>
  readonly startedChildren?: readonly string[]
  readonly selfEvents?: readonly string[]
  readonly reportedEvents?: readonly string[]
  readonly location?: { readonly file: string; readonly line: number; readonly column: number }
  readonly findings: readonly GraphFinding[]
  readonly complete: boolean
  readonly text: string
}

interface GraphJson {
  readonly version: 1
  readonly files: ReadonlyArray<{ readonly file: string; readonly graphs: readonly StateGraph[] }>
  readonly composed?: {
    readonly states: readonly string[]
    readonly links: readonly SystemLink[]
    readonly findings: readonly GraphFinding[]
  }
}
```

- `title`: the shape type argument as written (`state<Counter>()` is `Counter`), or else the shape type as the checker prints it. A shape that is an inline type literal takes instead the name of what the definition is bound to, where it is bound: a variable, a property, `export default` (`default`), or the function whose body or `return` it is. An inline one whose title another definition in the file shares is qualified by the names enclosing it (`outer.inner`), and inline ones still sharing a title, bound to something or not, are numbered in source order, `title (1)`, `title (2)`, skipping any title a state already has. A shape that is named is titled by its name wherever it is used, so two `state<Shape>()` definitions are both `Shape`.
- `initials`: maps each compound state path (`''` for root) to its statically resolved initial child state name(s), or `'any'` when a data-dependent `initial(data)` cannot be statically narrowed (setting `complete: false` with an `uncertain` finding).
- `arms`: the timers the state may arm whose entry in an `arms` table was read, each `{ name, in, kind, after, whenArmed }` (`in: ''` for the root state, `kind: 'single' | 'each'`, `after` the formatted duration, `whenArmed: 'restart' | 'ignore'`).
- `unreadArms`: the timers the state may arm whose entry could not be read, each `{ name, in }` (`in: ''` for the root state): the table is not an arrow function returning an object literal, the entry is spread in or is not a call of `single` or `each`, or the definition is not an inline object literal. An `uncertain` finding says what was not read. A timer nothing can arm is in neither list, and a `defect` finding says so: where the state that declares it can be entered, one names the timer after `nothing arms` (`nothing arms u, so nothing arms v`); where it cannot, one names that state as never entered (`b is never entered`, `p is never entered, so nothing enters p.b`), and not the timer. The inspector holds a run's armed timers to the two lists by exact `{ name, in }` matching (no delimiter parsing; ancestor/descendant timer shadowing is refused by the type system and kernel).
- `findings`: static analysis findings for this state, each with `kind: 'defect' | 'uncertain' | 'advisory'`, 1-based `file`/`line`/`column`, and `message`. Advisory findings are non-blocking architectural nudges (they leave `complete: true` and do not fail `--check` or `--strict`):
  - **Pass-through child trampoline cluster:** 3 or more pure `on` / `answers` handlers on the same state that only forward to the same `child('<slot>', ...)` (with no state move, data edit, or other scope actions), advising addressing the child directly or registering it as its own system.
  - **Multi-call cancel list:** a single handler calling `cancel(...)` on 3 or more distinct statically known call names, advising declaring the group on a child substate so leaving or re-entering cancels them automatically.
- `complete`: `true` when every handler, move target, table (including spreads of `const` object literals nothing writes), arm target, and `initial` was read without uncertainty: every move, initial, arm and start the graph names covers what the kernel can do, **as far as TypeScript's static types are right at run time**. A name is read by the type it was declared with, not as narrowed. A result is read for a move by an `at` its type requires; one typed `void`, one whose `at` is optional or only an index signature's (`at?: never` included), and one that declares no `at` may carry any, with no lie told, so each leaves the graph incomplete with a finding naming the fix: an `at` its type requires (`at: undefined` where it stays), or an object written out. So does an answer of a type `answered(...)` is assignable to (wrap in `answered(answer)` when it makes no change, or return an object written out), and what `Object.assign` or a merge of type parameters makes where a source says nothing of `at`. A definition held in a name rather than written where `state()` is called is incomplete, and each handler, event, ask and timer it may hear is `unknown`. A value whose static type is wrong at run time is outside it: one a lie makes so (a cast that lies, `any`, `eval`, a Proxy, a write the type does not allow, through a wider name or not, a getter that writes, a `__proto__` whose value contradicts the type), and one TypeScript's own holes make so (a narrowing kept past a call that undoes it, and what is made from the narrowed name; `in` on a union; a spread or a merge of type parameters typed as if what is spread held nothing more; an `answered(...)` merged with fields a type requires; under `strict`, a function called through a function type it is not written against). It is caught at run time by `createInspector({ graphs })` where a run goes through it (moves, placements and armed timers). A finding `could not statically read moves of …: …`, `… initial: …` or `… arm: …` names the value, its type and one fix.
- `text`: canonical formatted graph, an outline nested as the states are. Under each state, one to a line: its `initial → …` (every compound state; `→ a | b` when `initial(data)` may pick either, `→ ?` when `'any'`), its handlers (`on EVENT → …`, `internal EVENT → …`, `run ends → …`, `run fails → …`, or `: data only`), and what it `answers`, `starts`, `follows`, `loads`, `calls` and `arms`, each followed by what it hears (`done`, `progress`, `updated`, `expired`, `answering`) indented under it. Targets are full paths. Polling `loads` show their interval (`every <ms>ms[, first after]`, said only where the `every` object is read as written: in place, or through `const`s that nothing writes to or lets escape; a number literal type is read as that number; anything else, an object read off its type alone included, is shown as its expression, `every <expression>`). `reaches` and `findings` close it (with `'advisory'` findings prefixed by `[advisory]`).

#### `apack-state-graph` CLI

```bash
apack-state-graph [--tsconfig <path>] [--check] [--strict] [--json] [--compose] [--closed] [--unused] [--] <file...>
```

| Flag | Semantics |
|---|---|
| `--tsconfig <path>` / `--tsconfig=<path>` | Compiler config to load (defaults to nearest `tsconfig.json`). |
| `--check` | Exit `1` if any analysed state has a `finding.kind === 'defect'`. |
| `--strict` | Enable strict analysis and exit `1` on any blocking finding (`defect` or `uncertain`; `advisory` findings are non-blocking), incomplete graph (`!graph.complete`), skipped state definition, or file with no state definitions. |
| `--json` | Emit versioned JSON envelope `{ version: 1, files: [{ file, graphs }] }` (plus `composed` when `--compose`, `--closed`, or `--unused` is set) on stdout while keeping warnings and errors on stderr. When `--check`, `--strict`, or `--compose` fails a run that read its files, stdout is still the JSON and stderr ends with a one-line failure summary. A run that cannot read its files writes nothing to stdout (see below). |
| `--compose` | Compose all analysed `StateGraph`s via `composeGraphs()` to detect cross-system ask cycles, substate-reachability mismatches, and non-exhaustive refusal handling. Exits `1` on any composed `defect` (or any blocking composed finding under `--strict`). |
| `--closed` | Implies `--compose` with `closed: true`, additionally flagging `tell`/`ask`/`broadcast`/`load`/`call` targets and endpoints missing from the composed set. |
| `--unused` | Implies `--compose` with `unused: true`, additionally flagging reachable `answers` and `on` events never targeted by any state in the composed set as opt-in `'uncertain'` findings (failing under `--strict`, distinct from non-blocking `'advisory'` architecture nudges; suppressed whenever any dynamic target or incomplete graph exists; skips `starts` child graphs and `publicRefs`). |
| `--` | End of flags; remaining arguments are treated as file paths. |

When analysis runs, writes formatted graphs per file (or `{ version: 1, files: [{ file, graphs }] }` under `--json`) to stdout (`io.out`) and writes diagnostics (`Skipped ...`, `No state definitions found ...`, under `--strict` `Incomplete graph: ...` when `!graph.complete && !blocking`, and under `--check --json` or `--strict --json` a one-line failure summary on exit `1`) to stderr (`io.err`). On argument/option errors or thrown analysis errors, writes only the error to stderr (`io.err`) and does not call `io.out`.

What each kind of input does, with or without `--json`:

- No file named, an unknown option, `--tsconfig` with no path, or a `--tsconfig` that is missing, a directory, not a readable file, or invalid JSON / config: stderr says so, nothing on stdout, exit `1`.
- A path that is not there (`No such file: <path>`), a directory (`<path> is a directory`), a file that cannot be read (`<path> cannot be read: <code>`, such as `EACCES`), or a file the TypeScript program does not read as source under its compiler options (`<path> is not a file TypeScript reads as source under its compiler options`: an extension it does not take, such as `.txt`, or `.js` without `allowJs`): stderr names each such path and why, nothing on stdout, exit `1`. Whether a path is a file that can be read is asked of every path first, and whether TypeScript reads it as source only once all of them are, so a run with both kinds names the first kind. Nothing is printed for the other paths either. `analyseGraphs` throws the same message (or, when `options.program` is supplied, skips disk readability checks and throws if any path is absent from `program` or `program` comes from a different TypeScript version).
- A source file that declares no states: no graphs for it (`graphs: []` under `--json`) and `No state definitions found in <file>` on stderr, exit `0`, or `1` under `--strict`.
- A source file that declares states: its graphs, exit `0` unless `--check` or `--strict` fails it.

| Exit code | Meaning |
|---|---|
| `0` | Analysis succeeded with no failure condition triggered. |
| `1` | Invalid/missing CLI arguments, a path that is missing, a directory, unreadable or not read as source, a `--tsconfig` that is missing, a directory, unreadable, or invalid JSON / config, `--check` found a `defect`, `--strict` found any `defect` / `uncertain` finding, incomplete graph, skipped definition, or empty file, or an analysis error was thrown. |
