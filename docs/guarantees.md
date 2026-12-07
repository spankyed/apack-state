# Guarantees and boundaries

What `@apackdev/state` guarantees, where each guarantee ends, and what it assumes of the host around it. For the API and
an example, see [design.md](design.md).

## Four lifetimes

The kernel tracks four distinct lifetimes. They nest, but they are **not** interchangeable:

| Lifetime | Begins | Ends | What is atomic or cancelled |
|---|---|---|---|
| **System** | `system(...)` | `stop()` / `[Symbol.dispose]()` or a lost transaction | Stops all running states, cancels all work and asks, detaches ports |
| **State** | Root `start()` or parent `starts` / transition `at` | Parent removes it, state moves away, top-level `stop(handle)`, or system stops | Cancels owned `setup`, `run()`, `starts`, `follows`, `loads`, `calls`, `arms`, and runs `onExit` releases (LIFO) |
| **Work** (`run` or `answers` handler) | Handler is invoked | Handler returns or throws, state leaves, asker leaves, or system stops | Cancels any kernel `ask()`, `sleep()` or `outside()` it started, runs `defer` releases (LIFO, interleaved with `onExit` on state exit), and closes its scope so later `raise`/`tell`/`progress` calls are ignored |
| **Transactional step** | One outside arrival (`send`, `ask`, view update, work result) | `transact` returns and `flush()` runs | Data updates, database rows written via `transact`, and managed outgoing sends (`tell`, `broadcast`, `ask`, `answer`, `peer`) commit or roll back together |

**A multi-step async `run()` is not one transaction.** Each synchronous phase (entering the state, handling an event,
applying `run()`'s return value or `failed()`) is its own transactional step. Cancelling a `run()` mid-flight stops future
kernel work; it does not roll back database rows committed by earlier steps or undo external side effects (files, git,
network) that already ran.

**A two-phase `answers` handler (`answer(name, { prepare?, work, done })`) spans two separate transactions, and a committed write is owed to its owning state.**
- `prepare(args, scope)` runs synchronously inside the **arriving** step with full `EventScope` authority plus `refuse`. If `prepare` throws (or returns a bare `Refusal` when the answer type is `unknown`), the step rolls back and `work` never launches. Returning `answered(refuse(...))` commits the arriving step, answers refused immediately, and skips `work` (and `done`). If the arriving step's `transact` throws (`lost`), the ask settles as failed with unknown outcome (matching `#184`) and `work` never launches.
- Once the arriving step commits without refusing, the write is **owed** to the answering state:
  - `work(prepared, scope)` launches after commit, completely **outside** `host.transact`, with `WorkScope` (`{ signal, ask, progress? }`; no state or DB authority). `signal` aborts if the answering state exits or the caller disconnects; `ask(...)` is bound to the work and owning state (so asks like teardown survive caller disconnect and cancel when `work` ends or the answering state exits). `progress(update)` delivers updates without opening transactions or counting against `host.limit` (frame-batched on `sys.ask` / `scope.ask` callers).
  - `done(outcome, scope)` runs synchronously in a **fresh committing step** inside `host.transact` with full `EventScope` authority plus `args` and `refuse`. Because `prepare` and `done` are separate transactions, any state invariant that could change while `work` was in flight must be re-checked against fresh `data` in `done`.
  - **Ownership on cancellation:** If the caller cancels *before* `prepare` runs, nothing executes. Once `prepare` commits, a caller disconnect aborts `work`'s `signal` and drops only the answer (`abandoned`): if the caller disconnected before `work` launched, `work` is skipped and `done` runs with a `Cancelled` failure; if `work` was already running, `done` still runs when `work` settles while the answering state remains active (`sys.idle()` stays `false` until `done` settles). If the answering state itself exits after `prepare` commits and before `done` runs, `done` never runs and the kernel emits a structured `Defect` naming the unsettled write.
- **Kept refusals (`return answered(refuse(...), next?)`) across `answers`:** Throwing `refuse(...)` (or returning a bare `Refusal` when typed `unknown`) rolls back the handler's savepoint, data edits, and sayings (`unsay`) and answers refused. Returning `answered(refuse(...), next?)` commits the step's database writes, managed sends, and optional `next` update while still answering refused. If `next` itself is refused or invalid alongside a kept refusal, the entire step rolls back (neither rows, sends, nor data are kept) and the ask settles as `failed`.
- **Writes outside the store:** For external effects whose target can be listed (such as files or directories on disk), a crash between the external write and `done`'s commit can leave one without the other. Make `done` redoable — reading the external world with `work`'s result as a hint rather than ground truth — and run the same reconciliation when the system starts. For non-listable external services, write an intent row with an idempotency key before launching `work`.

## Atomicity and delivery

- **One step, whole or none.** Inside a step, a handler that throws or returns a refused data/transition update rolls back
  its own data edits, savepointed database rows, and everything it said (`unsay`), leaving the rest of the system intact.
- **Database transaction failure (`status: 'lost'`).** Under plain synchronous `transact`, if the outer `transact` throws,
  previously captured frozen snapshots are untouched while live state is cleared during shutdown, nothing normal leaves
  from the kernel to windows or peers, outstanding asks are settled as failed without claiming nothing changed (whether
  the database rolled back or threw after committing — e.g., a post-commit durability error — is unknown to the kernel;
  database-native watches may already have seen a committed write), `Defect.error` preserves the original thrown error,
  `afterTransact` is skipped, the step is logged with `status: 'lost'` and `lostReason: 'unknown'`, and the system stops.
  Under a durability frontier (`transactWithReceipt` + `durable` + `waitDurable`), each non-releasing step records its
  specific `StepLog.lostReason` (`'pre-commit'`, `'durability-lost'`, `'kept-stopped'`, `'read-stopped'`,
  `'stopped-unconfirmed'`, `'stopped-read'`, or `'unknown'`), and a pre-commit refusal keeps earlier committed steps
  ahead of it in FIFO order until their own durability settles.
- **Durability-gated external reads (`sys.read()` / `sys.snapshot()`).** When `transact` is wired with a durability
  frontier, pipelined steps execute against the latest committed head (`latest`), while externally observable snapshots
  (`sys.read()`, `sys.snapshot()`, and subscriber notifications) stay at the last confirmed durable step (`committed`)
  and advance strictly in FIFO order as each step's sync confirms `'durable'`. Accordingly, right after a writing step,
  inside `host.afterTransact`, or right after `sys.start()` queued behind an un-synced commit, `sys.read()` returns the
  prior durable snapshot (or `undefined` for a newly started state) until that step's sync releases.
- **Runaway step halt.** If synchronous local propagation within one step hits the runaway queue budget (`RUNAWAY`),
  the kernel reports a defect, logs the step with `status: 'halted'`, and commits the accepted prefix processed so far
  (subsequent outside inputs remain accepted).
- **Commit-time ordering.** Nothing leaves until the step commits. Commit flush runs with reentrancy deferred (`flushing`):
  if a subscriber or named peer synchronously calls `send()` or `ask()`, that call queues behind the current flush and runs
  as a separate subsequent step.
- **Per-state `invariants` are observational.** When `system({ invariants: true })` (or `onSchedule()` / `exploreState()`)
  is enabled, each active state's `invariants` run on the frozen committed snapshot right after `transact` commits for
  states touched in that step, never altering state-machine control flow; failures or throws emit a structured `Defect`
  with `ref` and `step` matching `StepLog.number`. When `invariants` is disabled (default), predicates never run.
- **Local `work` progress ordering.** Own-work `loads` and `calls` with a `progress` handler batch `scope.progress(update)`
  updates once per frame through the same `gather`/`handOver` queue used for system asks, flush any buffered updates
  before `done` is delivered (whether `work` returns, resolves, throws, or rejects), and silently ignore updates emitted
  after `work` settles or after cancellation.
- **A stale delivery takes no step.** A view's update, how a load or a call ended, a batch of its progress, a
  timer's expiry, and a load's poll tick each belong to one thing a state holds: the view it follows, the ask it awaits
  or has pending, the timer it armed. One is stale when, as its turn comes, the state no longer holds that thing: it left, stopped
  following or awaiting it, cancelled or disarmed it, or began it again, so that what is held under the name is
  another. A stale delivery is dropped before a step opens: no handler runs, no `StepLog` is written, the step numbers
  have no gap for it, and it does not count against `limit`. That holds whether it went stale before it arrived or
  while it waited behind the step that made it so. An answer that crosses a link to an ask already given up is not one
  of these: it is taken in a step, logged as `answer`, and reaches nobody.
- **An `args` that throws changes nothing that is live, and is asked once.** Where the `args` of a `follows` or
  `loads` entry throws, a `Defect` is reported (`could not say what to ask … for`) and what that entry had live goes on
  as it was: a view followed is not stopped and is still heard, a read under way is not given up and how it ends is
  heard, and where nothing was live nothing is asked. The values it threw for are what it has then seen. `args` is not
  called for them again, so one defect is reported and not one at each later look: one of many is not asked again
  because another key came or went, or because what any of them delivered was written into the field their keys come
  from, and a single one is not asked again because some other field changed. On a polling `loads` entry (`every`,
  finite milliseconds `>= 1` or `{ ms, first?: 'immediately' | 'after' }`, read once when the state starts and polled on
  as it was then for the state's life, for each key of an `each` too), a throw in `args` — whether on a `from`
  change or on a poll tick — likewise pauses further polling for those values (cancelling any waiting poll timer while
  letting a read already under way finish and be heard) so only one defect is reported. A named field changed by a
  delivery it led to, which is refused as a circle and asks nothing, still lets go of those values: polling goes on as
  it was, the next poll armed `ms` after the step that let them go, or after the read under way ends. A poll timer is
  cancelled at most once, and only while it waits: never after it has fired. With `first: 'after'`, entering
  the state or adding a new `each` key skips the initial fetch and schedules the first poll after `ms` (keeping `idle()`
  true and `inFlight()` empty while waiting, and cancelling with zero requests if the state exits or the key is removed
  before `ms` elapses); if a watched `from` field changes before that first poll fires, the waiting timer is cancelled
  and a fresh load runs immediately for the new inputs. It is asked again when a field it names changes, when its key
  goes and comes back, or when its state is left and entered again.
- **Windows vs. named peers.** Broadcasts and answers to windows wait for any affected views' `caughtUp()` hold (when wired
  through `@apackdev/link` or a `ViewHost`) so a window never sees a message ahead of the rows it reflects. Named peer tells
  (`tell({ peer }, event)`) are delivered after commit with no view hold.

## Cancellation, `defer`, and `onExit`

- **`scope.signal` vs. work completion.** `scope.signal` aborts on *cancellation* only (the state was left, the asker left,
  or the system stopped). It does **not** abort on normal completion of `run()` or an ask handler.
- **Kernel-owned `ask()` / `sleep()`.** Any `ask()` or `sleep()` started from `run()` or an ask handler is bound to the
  work lifetime: when `run()` returns or throws (for example, when one branch of `Promise.race()` wins), unfinished losing
  `ask()` / `sleep()` calls reject with `Cancelled`.
- **`outside((signal) => …)`.** Work the kernel did not start, waited for through the scope, is bound to the work
  lifetime as `ask()` and `sleep()` are: it calls `work` with a signal that aborts when the state is left, whoever
  asked goes, or the work ends, does not call `work` if the owner has already gone, rejects with `Cancelled` when the
  owner goes, and gives what the work ends with otherwise. Synchronous throws from `work` reject at `await`. Pass one
  of `{ defer }` (runs last first alongside `onExit` when the work ends or its owner leaves), `{ onExit }` (runs last
  first when the state is left, surviving `run` finishing, or at once if the wait settled after its owner left), or
  `{ onCancel }` (runs only if cancelled, including after settling before work resumed, or never awaited; an awaited
  wait holds no listener on the signal). Both synchronous throws and rejected promises from cleanup callbacks report a
  `Defect` rather than an unhandled rejection. A late failure is traced, as work that fails after its state was left
  is, and is not an unhandled rejection. A failure that arrives while the owner is there is thrown where it is awaited;
  one that nothing has waited for by the time its work ends is traced then, and is not an unhandled rejection either.
- **`scope.defer(release)`.** Work-scoped counterpart to `scope.onExit(release)`: runs registered callbacks last first
  alongside `onExit` when `run` or an `answers` handler ends or its owner leaves, whichever comes first. On state exit
  each release is invoked synchronously after in-flight waits abort and before the next state's `enter`; the kernel
  does not await a returned promise (so async work after a release's first `await` is not ordered before the next
  `enter` — when asynchronous teardown must finish before the next state runs, model a `closing` state whose `run`
  awaits it before moving on). Returns a function that takes `release` back without running it. If called after the work or its owner has
  already ended, `release` runs at once. Throwing or rejecting releases (in `defer`, `onExit`, or `setup` cleanup)
  report a `Defect` and the remaining releases still run.
- **Outside work that has ended is given on a later turn.** A promise's ending is heard in a microtask, with whatever
  else was queued in that turn still to run, and any of it may leave the state. So `outside()` does not end its wait
  there: it ends it on the system's next turn, by itself, when the only thing queued behind it is its work going on.
  A state left in between is `Cancelled` where it waited, and its work does not go on. The cost is one turn for each
  wait. It holds where the host's `later` is a later turn, as the default and a schedule are: one that runs what it is
  given in a microtask puts the ending back among whatever else is queued.
- **An `ask()` that has been answered is not taken back.** An answer is given as the step that carries it commits,
  and that step may run in a microtask, when what it waited on was a promise. A state left after its ask was answered
  and before its work went on (a leaving sent from a promise callback in that same turn) lets the work run to its next
  wait, where it is `Cancelled`. Until then what it says through its scope does nothing and what it returns is
  dropped, and what it does outside the kernel happens. An answer is not put off a turn as outside work is: an ask
  taken back with its step ends as taken back and not as `Cancelled`, which a later turn would lose, and every ask
  would be one more thing for a schedule to order ([will not do](wont-do/ask-on-a-later-turn.md)). A `sleep()` ends
  on the clock's own turn, with nothing queued behind it, where the clock fires each timer on its own turn (as real
  timers and a schedule do); a synchronous test clock that fires several timers in one call leaves the same gap
  between them.
- **Detached external promises.** JavaScript cannot forcibly cancel arbitrary non-kernel promises. If a losing branch of
  `Promise.race()` settles *after* `run()` has already returned, the work scope is closed: `raise`, `tell`, `progress`, and
  `onExit` calls from that closed scope are ignored (while `defer(release)` runs `release` at once, since the work
  lifetime has already ended), and cooperative code should check `scope.signal.aborted`.
- **Late `onExit()` while work is still in flight.** If the state is left *while* async `run()` is still running (before
  `run()` returns), any subsequent `onExit(release)` registered before `run()` exits executes `release()` immediately under
  exception isolation so acquired resources are not leaked.
- **`scope.rootSignal`.** Available on all scopes (`EventScope`, `Scope`, `AskScope`), backed by the running state's
  root `AbortController`. Unlike `scope.signal`, `rootSignal` does not abort on substate transitions, asking client
  disconnects, or normal `run`/`answers` completion — it aborts only when that running state itself stops (`sys.stop()`,
  `sys.stop(handle)`, or its starter stopping it). Each `starts`-managed child state has its own `rootSignal` distinct
  from its starter's. Because `rootSignal` survives substate transitions, static graph analysis does not accept
  `rootSignal.aborted` as a cancellation guard for unowned awaits in `run()` (use `signal.aborted`).
- **`setup` vs. `run()`.** `setup` runs synchronously on entry (before `run()`) with a state-lifetime `EventScope` (no
  `ask`, `sleep`, `outside`, or `defer`) and does not block `sys.idle()`. If it returns a cleanup function, that function is registered with
  `onExit` and runs LIFO on exit (returning a non-function non-`undefined` value reports a `Defect`). Any late callback
  firing after the state exits ignores `raise`, `tell`, `broadcast`, `call`, `cancel`, `arm`, `disarm`, and `report`, while a late
  `onExit(release)` runs `release()` immediately under exception isolation so resources never leak (consistent with
  `run()`). Throwing synchronously inside `setup` rolls back its writes, sayings (`unsay`), and any `onExit` releases it
  registered before throwing, skips `run()`, and routes the failure to `failed` (or reports a `Defect` if `failed` is
  absent, matching synchronous `run()`).
- **Imperative calls (`calls`) and timers (`arms`).** Each projects into one flat namespace per machine (`pending` and
  `armed`). Because an active child and its enclosing ancestors run simultaneously and share one snapshot map, a
  nested state may not redeclare a call or timer name already declared by an enclosing state; sibling states may
  share a name provided their kinds match, while conflicting kinds (`single` vs `each` vs `many`) across states of one
  machine are refused at compile time and on `start()`. `arm` and `disarm` enqueue onto the step's internal queue so
  they obey exact FIFO ordering within a step (`disarm; arm`, `arm; disarm`) and roll back whole under `unsay` if the
  handler throws or returns a refused edit. Armed timers belong to the active state instance that declared them
  (disarming automatically when that state exits, self-re-enters, or the system stops; to arm a timer on entry or
  self-transition, call `arm` from that state's `setup` or `run`), never block `sys.idle()`, and never deliver or log
  stale expirations after disarm, re-arm, or exit. An `each` key must be a string — calling or arming an `each` entry
  with `undefined`, a number, or any other non-string reports a structured `Defect` without starting the call or timer,
  because `pending` and `armed` are plain objects where `5` and `'5'` would coerce to one entry `'5'` while
  `scope.key` is typed `string` (and `undefined` would omit `'/'` and overwrite `{}` with `true`). Arming with a
  non-finite or negative `ms`, or without a `clock` on the system, likewise reports a structured `Defect`. A timer
  declared with anything but an options object where its options go (a bare number, a function, `null`, an array),
  or with a `whenArmed` that is neither `'restart'` nor `'ignore'`, is refused on `start()`, saying what it was given;
  no options at all, `undefined`, and an object of them are taken as they are; a throwing
  `expired` handler reports a `Defect` and rolls back its own sayings while still clearing the expired timer from
  `armed`.

- **What starts first.** A state named by `initial` (whether a static child name or returned by a function
  `initial(data)`) is entered with nothing given, so a field of its data that is `given` is refused, by its name, where
  the definition is written, and the state does not start (`cannot start at <state> without <field>`). A state whose
  data all has values of its own may be entered first. What the compiler cannot tell is left to `start()` or the move: a
  field written as a value typed `any`, or as one that may be `given` or a value (`cond ? '' : given`), compiles, and
  the state is refused where it starts if the field turns out to be given. An `initial` itself typed `any` (or a
  function `initial` returning `any`) names every state at once to the compiler, so a `given` field in any of them is
  refused where the definition is written. When entering a nested compound state chain (`outer` → `inner`), all
  `initial(data)` functions along the chain are resolved up front against the frozen entering/merged data before any
  state is exited or any `setup`/`run` executes, so an `initial` that throws, returns what is not one of its states, or
  writes to the plain data it is given (frozen, so the write throws) refuses the entire start or move atomically. What
  it is given is the data as the state will hold it, copied so that a refused start or move leaves its values unfrozen.
  What `freeze` looks at is read as `freeze` reads it and copied and frozen, holes and array class kept: an object's
  enumerable keys and an array's items, through a getter as much as not, so what a getter there returns is given as a
  frozen copy held as a value, and a write through it throws and refuses too. Every other key holds the very value the
  data does: one under a symbol, one that is not enumerated, and an array's key that is not an item. A class instance
  (`Map`, `Date`, a class of its own) is the very one the data holds, which is not frozen, so what `initial` does to one
  is not undone when the start or move is refused.
- **`setup` and `run` lifecycle guarantees.** `setup` and `run` are distinct primitives with separate scopes and
  lifetimes:
  - **Mental model:** `setup` establishes synchronous state-lifetime behavior and resources; `run` performs tracked,
    cancellable work; `onExit` releases state-owned resources when the state exits; `defer` releases work-owned
    resources when `run` (or an ask) ends or its owner exits, whichever comes first.
  - **Entry order:** On entering a state, `data` is initialized and deeply frozen first, then `setup(EventScope)` runs
    synchronously (if present), then `run(Scope)` starts synchronously (if present and the state was not already
    aborted), and then child states are entered top-down.
  - **Scope separation:** `setup` receives `EventScope` (`data`, `snapshot`, `now`, `signal`, `raise`, `tell`,
    `broadcast`, `child`, `call`, `arm`, `disarm`, `onExit`) — never `ask`, `sleep`, `outside`, or `defer`. `run`
    receives `Scope` (adding `ask`, `sleep`, `outside`, and `defer`). Neither promotes capabilities across lifetimes.
  - **Cleanup & return contract (`setup`):** Returning a cleanup function from `setup` registers it in the state's
    `onExit` release list (or invokes it immediately via `safely` if the state was already aborted). Returning any
    non-function, non-`undefined` value reports a `Defect` and is not applied as a transition. On state exit, `onExit`
    releases run in LIFO order.
  - **Rollback & failure routing (`setup`):** `setup` executes inside `host.transact` with `sayings()`/`unsay()`. A
    synchronous throw rolls back `host.transact` and all sayings made during `setup`, runs any `onExit` releases
    already registered on that state in LIFO order and clears them, queues a failure to `failed` (or reports a `Defect`
    if `failed` is absent), and skips `run`.
  - **Idleness:** `setup` and its registered `onExit` cleanups do not block `sys.idle()`; async `run` work does until
    it settles or is cancelled on state exit.
- **Unified `run()` turn path.** Whatever `run()` returns — synchronous or asynchronous — is applied through `apply()`
  against the state's data then, with any draft edit and function `initial(data)` running once on frozen data: a
  synchronous data-only return (`at` omitted) applies on entry after `run()` returns, while a move (`at` present) joins
  the end of the step's queue so states entered after it and anything queued for the same state run first (matching
  async `run()`). If the state is left before a queued move's turn, the move is dropped. If a return value is refused,
  it reports a `Defect` and leaves `data` and caller objects untouched and unfrozen, while keeping what `run()` already
  wrote and said before returning (matching async `run()`). Only a synchronous `throw` inside `run()` rolls back its
  `transact` writes and sayings (`unsay`), and routes the error to `failed` (or a `Defect` if `failed` is absent).

## Handle semantics

A `Handle` (`sys.start(...)`, `sys.child(...)`, or `scope.child(...)`) is a **logical `{ ref }` address**, not an
incarnation token:

- Reading or sending to a handle while no state runs at that ref returns `undefined` / drops safely (or answers `unavailable`
  for asks).
- If a child at `parent/card/a` is stopped and later recreated under the same key `a`, an earlier handle for `parent/card/a`
  addresses the new incarnation. Callers that need to distinguish incarnations should carry a domain/generation id in the
  event or data.
- **Per-ref `stop(handle)`.** Calling `sys.stop(handle)` stops only that top-level state and everything it started, leaving
  sibling top-level states untouched so a ref can be unloaded or hot-reloaded immediately with `sys.start(ref, nextState)`.
  Passing a handle that is not currently running is a safe no-op; passing a child handle started via `starts` is refused
  at compile time, and at runtime throws synchronously (or reports a `Defect` if deferred behind a queued start) without
  disturbing the starter or later queued work. `System` lifecycle methods (`start`, `stop`) are host-level imperatives
  outside handler transaction rollback (not `Scope` operations). In `@apackdev/state/vue`, each top-level
  `useState(name)` binding retains its own last committed snapshot across a synchronous stop (including through Vue
  teardown hooks) until the ref starts again, while `Started` child bindings still transition cleanly to `undefined`.
- **A stop is never turned away.** A system that has taken every step `limit` allows refuses work — events, asks,
  starts, deliveries — and still takes `stop()` and `stop(handle)`, whether called then or queued behind a step it
  refuses. A queued stop is a kind of its own that nothing which turns work away accepts. A system that stopped after a
  step's transaction failed has ended every state already, and a stop sent to it takes no step.

## Name resolution (`forNet(resolve)` / `vueBinding(resolve)`)

`resolve` is a static namespace prefixing hook (e.g., mapping bare local names to `<namespace>/<name>`), **not** a
dynamic service locator:

- **Purity and stability.** `resolve` must be pure, deterministic, and return a non-empty string. At runtime the kernel
  memoizes each name's first valid resolution per running state instance for that instance's lifetime, so an unstable
  resolver cannot drift mid-flight.
- **Fault isolation.** If `resolve` throws or returns an empty/non-string value, the kernel reports a structured `Defect`
  and skips the operation without corrupting state, `at.following`, `at.awaiting`, or `at.pending` (and `scope.ask()`
  resolves to a `failed` outcome). In `vueBinding(resolve)`, valid results are memoized per binding instance and
  non-empty-string validation runs inside `useState(name)` so a broken resolver fails fast in Vue `setup()` rather than
  silently rendering `undefined`.

## Static graph boundary

- **A complete graph is complete as far as TypeScript's static types are right at run time.** `StateGraph.complete`
  says every move, initial, arm and start the graph names covers what the kernel can do, provided each value is what
  its static type says. A value whose static type is wrong at run time is outside it, whether a lie made it so (a cast
  that lies, `any`, `eval`, a Proxy, a write that contradicts the type, through a wider name, `defineProperty`,
  `Object.assign` or `Reflect.set`, a getter that writes, a `__proto__` whose value contradicts it) or one of TypeScript's own holes: a
  narrowing kept past a call that undoes it, and everything made from the narrowed name; `in` on a union keeping only
  the members that declare the name; a spread or a merge of type parameters typed as if what is spread held nothing
  its type leaves out; and an `answered(...)` merged with other fields and handed on under a type that requires them.
- **What is wrong at run time is caught where it runs.** `createInspector({ graphs })` records a step that makes a
  move, places a state at a start, or arms a timer the graph does not name (a timer the graph says nothing can arm is
  not among its `arms`), and `defectGuard` fails on it, for each path a test runs. A path no test runs is not checked.
- **What says too little is said.** An honest value whose type does not say which state it names leaves the graph
  `complete: false`, with a finding that names the value, its type and one fix: a `let` without an annotation, a
  dynamic key, a spread that is not a `const` literal nothing writes, a result typed `void`, one whose `at` is optional
  or only an index signature's (`at?: never` included) or not declared at all (fix: an `at` its type requires,
  `at: undefined` where it stays, or an object written out), an answer of a type `answered(...)` is assignable to
  (fix: wrap in `answered(answer)` or `answered(answer, next)`), and
  what `Object.assign` or a merge of type parameters makes where a source says nothing of `at`. A definition held in a
  name is not read where it is written, and each handler, event, ask and timer it may hear is unknown.
- **Under `strict`, nothing unchecked is relied on.** A value computed, through any name, parameter, return, property
  or spread of the program's code, from one declared without a value TypeScript checked (`declare`, a declaration file
  outside the default library and this package) is not read by its type, and its finding names that declaration.
- **A definition is frozen as it is built**, so nothing rewrites a table after construction; a write to a shared
  template before the definition is built is a write to what it is made from, and a template written so is not read as
  written.

## Trusted-host boundary

Every callback supplied to `system(...)` has a defined failure contract:

| Host callback | Exception-isolated? | If it throws |
|---|---|---|
| `trace(line)` | Yes (`try/catch`, ignored) | Never aborts a step, commit flush, or `onDefect` |
| `onDefect(defect)` | Yes (`try/catch`, ignored) | Never recurses or aborts a step or commit flush |
| `log(step)` | Yes (`safely` → defect) | Reported as a defect; step is already committed |
| `subscribe(...)` listener | Yes (`safely` → defect) | Reported as a defect; remaining subscribers and flush items still run |
| `PeerPort.tell(...)` | Yes (`safely` → defect, `outcome: 'failed'`) | Reported as a defect and logged; remaining peers and flush items still run |
| `ViewHost` start/stop | Yes (`safely` → defect) | Reported as a defect; state continues running |
| `Port.ask` / `Port.tell` | Yes (`safely` → defect / failure outcome) | Ask settles as `failed`; system continues running |
| `forNet(resolve)` | Yes (`try/catch` + non-empty string check → defect) | Reported as a defect before mutating `following`/`awaiting`/`pending`; `ask()` resolves to `failed`; valid results memoized per running state |
| `transact(fn)` | Atomic boundary | Inner throw rolls back one handler; outer commit throw stops the system (`status: 'lost'`) and settles pending asks |
| `afterTransact()` | Yes (`safely` → defect with `step`) | Fires once on every committed step (including without `transact`, and on committed `stop()` / `'halted'` steps) after `transact` returns and before `flush()` / `log()`, while `flushing` queues any follow-up `raise`/`tell`/`send`/`ask`/`start`/`stop` for the next step without re-entrancy. Under plain sync `transact` (or no `transact`), committed snapshots are already installed for `sys.read()`; under a durability frontier, `sys.read()` / `sys.snapshot()` still reflect the last confirmed durable step until this step's sync releases. Skipped on rolled-back (`lost`) or aborted steps. Both sync throws and returned rejected promises preserve `defect.step`. For follow-ups: a root `setup` `raise` stays alive while the root state runs but stamps the `start` step as `since`; a committing `EventScope` handler's `raise` stamps the committing step only if its state did not exit (not from sync `run`/`answers`, whose signal aborts on return); `sys.send` dispatches externally with no `since` edge (`on` only). |
| `clock.now()` / `clock.after()` | `after` throw rejects `sleep()` or reports a `Defect` for `arms` (preserving any prior armed timer on re-arm); `cancel` isolated (`safely`); `now` during `stop()` falls back to last timestamp | A healthy clock must not throw from `now()` during normal steps; `clock.now()` is assumed monotonic and clamped if it moves backward |

## Cycle and deadlock boundaries

- **Detected by the kernel:**
  - **Synchronous tell loops (`RUNAWAY`)** and **reactive `follows`/`loads` data cycles**.
  - **Local in-system ask depth cap (`MAX_ASK_DEPTH = 64`):** Each answering handler carries its local `(ref, askName)`
    call chain. Because `answers` handlers are concurrent and reentrant, finite recursion on the same `(ref, askName)`
    with different `args` (depth `< 64`) completes cleanly with no defect. Once a local call chain reaches 64 nested asks,
    the next local `ask()` immediately resolves to `{ ok: false, failure: { kind: 'failed', message } }` and reports a
    structured `Defect` — extracting and formatting the repeating cycle slice (`Ask cycle (depth 64): a PING -> b PONG -> a PING`)
    when the target repeats in the chain, or the trailing frames (`Ask depth exceeded (64): ...`) for a non-repeating chain.
    Concurrent independent asks and cross-link asks are unaffected.
- **Not detected by the kernel:**
  - **Cross-link or external deadlocks:** Call chains are local to one system (they do not cross `@apackdev/link` ports),
    and the kernel cannot inspect deadlocks inside arbitrary external non-kernel promises or locks.
- **Durability outside `transact`.** State snapshots live in memory; durability comes from the database rows written inside
  `transact` and the transport contract (`@apackdev/link`).
- **Frozen plain state data.** Every plain object and array stored in state data is frozen deeply when it enters state —
  including before synchronous `setup` and `run` handlers execute on entry, and as a change to data is made, whether
  it is an object literal or an edit to a draft. A change that is refused is never made, so what it was handed stays
  its giver's, unfrozen. Non-plain values (class instances, `Map`, `Date`) are left untouched. Freezing stops at objects that are
  already frozen, so external plain objects handed into state must either be unfrozen or already deeply frozen (never
  shallowly frozen with writable plain children).
- **Frozen definitions.** `state()(def)` (and every `forNet` builder) deep-freezes what it returns before returning it:
  the `State`, its `def`, and every plain object and array reached from it through its own enumerable keys — handler
  tables, nested `states`, option objects, `data`'s starting values, and an object it shares with what it was spread
  from or built beside, which is then frozen for every holder. Functions and class instances are not frozen (the rule
  `data` is frozen with), and unlike data's freezing it walks on through an object that is already frozen, so a part
  the author froze shallowly has its plain children frozen too. A write after construction throws in strict code,
  wherever it is made: through `g.def`, or through a spread source's shared nested object. Every callback, handler,
  table builder, and table-option hook (`setup`, `run`, `on`, `internal`, `answers`, `failed`, `initial`,
  `starts`/`follows`/`loads`/`calls`/`arms`, `given`, `args`, `work`, `updated`, `done`, `progress`, `expired`) is typed
  `this: void` and called unbound (`this === undefined`), never on `def`, an entry object, or an internal wrapper.
- **Built tables, and when each is built.** The kernel never calls a table builder: it reads the tables the builder
  made, each built once and frozen through with every plain value its entries hold, what the builder closes over and
  hands back included (a `from` list, an `every`, option objects). `follows`, `loads`, `calls` and `arms`, at every
  depth, are built as `state()(def)` builds the definition, before it returns. `starts` is built the first time a
  state declaring it is started, in the check that start makes before anything registers or runs (a builder that
  throws refuses that start), and frozen then; it cannot be built at construction, because
  a state may start itself (a subflow), and its builder names a state that does not exist until the builder that
  makes it has returned. So every entry is frozen when anything reads it, and its hooks are called unbound (`this === undefined`). The one
  window left: what a `starts` builder closes over and hands back, between the definition being built and its first
  start, can still be written to; from the first start it is frozen. A definition made without the builder has every
  table built and frozen the first time a system reads it.
- **Own keys only.** The kernel reads
  a definition's keys (`data`, `initial`, `states`, `on`, `internal`, `answers`, `setup`, `run`, `failed`, `starts`,
  `follows`, `loads`, `calls`, `arms`) and its tables' entries as own enumerable properties only, so a key inherited
  from `Object.prototype` or any prototype, or held without being enumerated (which is not frozen with the rest), is not
  a declaration. A key written as a getter is read through it, each time the kernel reads that key.
- **Null-prototype runtime-keyed maps and own-property lookups.** Every record keyed by arbitrary runtime strings —
  `each` entries under `pending` and `armed` (on both kernel snapshots and Vue mirrors), `sys.snapshot()`,
  `StepLog.changed`, and the `fields`/`changes` maps passed to `sys.subscribe(...)` — is created with a `null` prototype
  (`Object.create(null)`). Reading an absent key named `'toString'`, `'constructor'`, `'__proto__'`, `'hasOwnProperty'`,
  or `'valueOf'` therefore yields `undefined` rather than an inherited `Object.prototype` property or Vue helper. Use
  plain indexed reads (`map[key]`) or `Object.hasOwn(map, key)` rather than `map.hasOwnProperty(key)`, and in tests using
  `deepStrictEqual` compare against a null-prototype object (`Object.assign(Object.create(null), { ... })`) or spread
  (`{ ...map }`) rather than a `{}` literal. Fixed schema records (`data`, outer `pending`, outer `armed`) keep
  `Object.prototype` on both kernel snapshots and Vue mirrors, and a definition's keys and its author-provided tables
  (`on`, `internal`, `answers`, `states`, `calls`, `arms`, `invariants`) resolve own enumerable properties only.
- **Payload-free cross-system correlation.** Outbound `Port` calls carry `PortSending.origin` (`WireOrigin: { from, step?, opId?, ref? }`)
  only when `host.log` is attached on the sender (omitted when uninspected for zero wire overhead) and never include user
  event payloads, ask arguments, or answers. `@apackdev/state/inspect` resolves cross-system edges exclusively from
  known hooked `systemId`s, so uninspected peers never poison or produce guessed edges; custom `Port`/`PeerPort` adapters
  should deliver asynchronously (after the sender's step completes and logs) so the sender's `StepLog` is indexed first.
