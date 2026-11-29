# First-Class `async run` (Perfection Inside Pure `async/await`)

Status: planned, 2026-11-28. Priority: P1.

## Problem

`@apackdev/state` has made declarative state transitions (`on`, `loads`, `calls`, `arms`, `starts`, `follows`) atomic,
race-free, statically verified, and deterministic under `@apackdev/orderings`. By contrast, `async run` (and `async`
`answers`) still feels like an escape hatch with five structural sharp edges inherited from standard JS Promises:

1. **Swallowed cancellation (`Cancelled` vs `try/catch`):** Throwing `Cancelled` at an `await` multiplexes state-exit
   control flow onto JavaScript's exception channel. Any `try { ... } catch {}`, `.catch()`, 2-arg `.then()`,
   `Promise.allSettled()`, or `Promise.any()` can intercept `Cancelled` and resume zombie code after the state exited.
   Preventing this today requires both developer discipline (`if (e instanceof Cancelled) throw e`) and a complex
   4-state AST classifier in `src/graph.ts`.
2. **Async teardown race (`finally` runs too late):** Even when `Cancelled` is not swallowed, a `finally` block inside
   `async run` runs asynchronously on a later microtask—*after* the next state's `enter()` has already executed.
   Re-entering a state or reacquiring a shared handle (PTY, file lock, socket) races against the previous state's
   `finally` cleanup.
3. **Non-transactional mid-workflow commits & missed-event races:** Multi-step workflows cannot atomically commit
   `data` + `elmdb` rows + outgoing messages mid-`run`. Authors either shred one linear flow into 4–5 artificial states
   with `| null` fields and internal `STEP_2_DONE` events, or leave state stale until `run` finishes. Even if an async
   `await s.update(...)` existed, its microtask yield would open a race window before waiting on the next event.
4. **Eager Promises break structured concurrency:** Standard `Promise`s start immediately on construction, so combinators
   cannot enforce bounded concurrency (`all(..., { concurrency })`), clean per-branch `AbortSignal`s (`race`, `timeout`),
   or safe retries (`retry`). And `Promise.race([fetch(), sleep(5000)])` leaks the microtask gap.
5. **Callback / push sources & blind graphs:** Push-based I/O (PTY output, file watchers, SSE, Brain step callbacks)
   still requires manual `new Promise(...)` + `signal.addEventListener('abort', ...)` hacks, and `StateGraph` /
   `inFlight()` / `StepLog` lose visibility once execution enters `run`.

**Hard design boundary:** `function*` / `yield*` coroutines are explicitly **out of scope** (recorded as declined for
forks in [nested-scopes-and-generators.md](../deferred/nested-scopes-and-generators.md)). Everything in this plan
must work inside **100% idiomatic TypeScript `async/await`**, serving as a model of what is achievable within
JavaScript's runtime semantics.

---

## Goal

Make `async run` a first-class, pit-of-success companion to declarative `loads`/`calls`/`arms`/`starts`/`follows`—with:
- **Zero `Cancelled` error class** and structurally unswallowable cancellation in plain `async/await`.
- **Synchronous, deterministic LIFO cleanup** that completes *before* the next state enters.
- **Synchronous atomic mid-workflow `s.step(...)`** with zero missed-event race before `await s.take(...)` / `await s.race(...)`.
- **Cold-thenable `Work<T>`** combinators (`s.io`, `s.ask`, `s.sleep`, `s.take`, `s.race`, `s.all`, `s.timeout`, `s.retry`)
  returning `Outcome` (never throwing domain errors), plus backpressured `s.stream()`.
- **Instant IDE feedback** (3 tiny zero-false-positive lint rules) and full `StateGraph` / `StepLog` / `inFlight()` visibility.

---

## End-to-End Example

```ts
uploading: {
  run: async (s) => {
    const token = await s.ask(auth, 'TOKEN')
    if (!token.ok) return { at: 'failed', data: { reason: token.reason } }

    // Synchronous atomic kernel transaction (data + elmdb + broadcasts) + named phase in StepLog & StateGraph
    s.step('awaiting-confirm', (d) => {
      d.phase = 'confirming'
    })

    // Armed in the exact same synchronous turn after s.step — zero missed-event race
    const choice = await s.race({
      confirm: s.take('CONFIRM'),
      cancel:  s.take('CANCEL'),
      expired: s.sleep(30_000),
    })
    if (choice.winner !== 'confirm') return { at: 'idle' }

    // Deterministic LIFO cleanup: runs synchronously on state exit (before next enter) OR on run completion
    const lock = acquireUploadLock(choice.value.file)
    s.defer(() => lock.release())

    // External async I/O with branch-scoped AbortSignal, retries, and Outcome return (no try/catch)
    const saved = await s.retry(
      () => s.io('upload', (signal) => uploadBlob(token.value, choice.value.file, { signal })),
      { attempts: 3, backoff: { initialMs: 500, factor: 2 } },
    )
    if (!saved.ok) return { at: 'failed', data: { reason: saved.error } }

    // Final atomic commit + state transition
    return {
      at: 'done',
      mutate: (d, rows) => {
        d.url = saved.value.url
        rows.put(saved.value)
      },
    }
  },
}
```

What disappears completely: `Cancelled`, `outside()`, `try/catch` boilerplate, `if (signal.aborted)` guards, `| null`
intermediate data fields, and internal self-`tell` choreography events.

---

## Proposed Design

### 1. Never-Settle Cancellation + Synchronous LIFO `s.defer()`

When a state exits (or a `race` branch loses, or `sys.stop()` runs), every pending owned wait (`ask`, `io`, `sleep`,
`take`, `race`, `all`, `stream`) **never resolves and never rejects**:

```ts
function ownedWait<T>(
  owner: OwnerLifetime,
  start: (signal: AbortSignal, done: (value: T) => void) => void,
): Promise<T> {
  return new Promise<T>((resolve) => {
    let settle: ((value: T) => void) | null = resolve
    const ctrl = new AbortController()

    const stop = () => {
      settle = null   // drop closure reference to `resolve`
      ctrl.abort()    // cancel underlying fetch / timer / ask / stream
    }
    const unreg = owner.onStop(stop)

    start(ctrl.signal, (value) => {
      unreg()
      const fn = settle
      settle = null
      if (fn && owner.alive) fn(value)
    })
  })
}
```

#### Why this solves cancellation inside pure `async/await`
- **Unswallowable by construction:** Because neither `resolve` nor `reject` is ever called on exit, `try/catch`,
  `.catch()`, 2-arg `.then()`, `Promise.allSettled()`, and `Promise.any()` **never resume**. Zero lines of code after
  the `await` can execute.
- **Zero memory leak:** While parked, the paused `async` frame is retained only via `settle` (`resolve`). Once `stop()`
  runs and sets `settle = null` (and the kernel drops its reference to `run`'s Promise), nothing reachable in the heap
  references the Promise or the suspended async frame. V8/SpiderMonkey/JSC collect the entire chain on the next GC cycle.
- **Zero hung event loop / zero warnings:** Promises do not keep Node's event loop alive (underlying timers/sockets are
  already stopped synchronously via `ctrl.abort()` / `unreg()`), and Node/browsers only warn on unhandled rejections,
  never on discarded pending Promises.
- **Instant `sys.idle()`:** On state exit, the kernel marks the work ended synchronously—no waiting for async `Cancelled`
  unwind microtasks.

#### Deterministic cleanup via `s.defer(fn)`
Because a never-settling `await` does not enter a JS `finally` block on state exit, cleanup is registered via
`s.defer(fn: () => void)`:
- Runs registered callbacks in **LIFO order** on whichever happens first: `run` settling (return or throw) **or** the
  state exiting.
- On state exit, runs **synchronously inside state exit—strictly before the next state's `enter()`**, eliminating the
  async teardown/setup race of `finally`.
- Replaces `onExit` inside `run` with one unified mental model (exceptions thrown by a `defer` callback are caught via
  `safely` and reported as a `Defect` so later defers still run).
- `src/graph.ts` and `@apackdev/state/lint` flag any `try { ... await ... } finally { ... }` inside `run` (or `answers`)
  with a direct fix pointing to `s.defer(...)`.

---

### 2. Synchronous Atomic `s.step(label, fn)`

Add synchronous `s.step(label, fn)` on the `run` scope:

```ts
step(
  label: string,
  fn: (draft: Draft<Data>, rows: Rows, emit: StepEmit<Net, Events>) => void,
): boolean
```

- **Why synchronous:** `run` is launched *after* `enter` commits, and every `await` resumes on a turn when no kernel
  transaction is in progress. Therefore `s.step(...)` can execute a full atomic kernel transaction (`data` + `elmdb`
  `transact` + commit-time `tell`/`broadcast`/`arm`/`disarm` enqueued to the next turn + named `StepLog` entry)
  **synchronously without returning a Promise**.
- **Zero missed-event race:** Because `s.step(...)` does not yield a microtask, the very next line (`await s.take(...)`
  or `await s.race(...)`) arms its event waiter in the **same synchronous turn**, before the kernel can dequeue any
  incoming event.
- **Live `s.data` refresh:** Immediately after `s.step(...)` commits, `s.data` reflects the new frozen snapshot.
- **Safety when dead or rolled back:** If the state has already exited (e.g., after an unowned wait) or `transact`
  refuses/rolls back, `s.step(...)` applies nothing and returns `false` (matching `tell`/`raise` dead-owner semantics).
- **Guard against re-entrancy:** Calling `s.step(...)` synchronously inside `s.step(...)` is rejected with a clear
  `Defect` (nested steps are forbidden).

---

### 3. Cold-Thenable `Work<T>` & `Outcome`-Only Waits

Every scope wait returns a **cold `Work<T>` descriptor** implementing `PromiseLike<T>`:

```ts
export interface Work<T> extends PromiseLike<T> {
  readonly [WORK_BRAND]: true
  readonly label?: string
}
```

- **Cold until awaited or scheduled by a combinator:** Constructing `s.io(...)`, `s.ask(...)`, `s.sleep(...)`, or
  `s.take(...)` records the descriptor without starting side effects yet.
- **Directly awaitable:** Calling `await s.io(...)` invokes `.then(...)`, which starts the work on the current scope
  and returns its `Promise<Outcome<T, WorkFailure>>`.
- **Single-use protection:** A `Work<T>` instance can be started once (either via direct `await` or by one combinator);
  reusing an already-started `Work<T>` throws a clear developer error immediately (use a thunk `() => s.io(...)` with
  `s.retry`).
- **Same-tick settlement protection:** Every `Work<T>` delivers its resolution through the kernel's turn/schedule gate
  (checking `owner.alive` immediately before calling `resolve`), so even `s.io('cached', () => Promise.resolve(42))`
  never resumes if the state exited on the same tick.

#### Complete `WorkScope` primitives

| Method | Return type | Semantics |
|---|---|---|
| `s.ask(target, name, args?)` | `Work<Outcome<Reply, Refusal>>` | Managed ask; never throws domain failures; aborts on exit or branch cancel |
| `s.io(label, fn)` / `s.io(fn)` | `Work<Outcome<T, WorkFailure>>` | Runs `(signal: AbortSignal) => PromiseLike<T> \| T`; captures sync throws and rejections into `Outcome`; aborts `signal` and detaches on exit |
| `s.take(type, guard?)` | `Work<EventOf<E, Type>>` | Parks until a matching declared event arrives; state-level `on[type]` takes precedence |
| `s.sleep(ms)` | `Work<void>` | Monotonic `Clock.after(ms)` wait |
| `s.race(branches)` | `Work<RaceWinner<B>>` | Runs named record of cold `Work`s with branch-scoped `AbortSignal`s; synchronously aborts and halts every loser *before* resolving `{ winner: K, value: V }` |
| `s.all(branches, opts?)` | `Work<AllResults<B>>` | Runs record or array of cold `Work`s with optional `{ concurrency?: number }`; cancels remaining branches on state exit |
| `s.timeout(ms, work)` | `Work<{ ok: true; value: T } \| { ok: false; timedOut: true }>` | Shorthand over `s.race({ value: work, expired: s.sleep(ms) })` |
| `s.retry(factory, opts)` | `Work<Outcome<T, WorkFailure>>` | Calls `() => Work<Outcome<T, E>>` up to `attempts` with monotonic `Clock` backoff (`delayMs` / exponential / jitter-free under `@apackdev/orderings`) and optional `when(error)` predicate |
| `s.defer(fn)` | `() => void` | Registers synchronous LIFO cleanup (returns an optional cancel/disarm function if resource is manually released early) |
| `s.step(label, fn)` | `boolean` | Synchronous atomic kernel transaction (`data` + `elmdb` + queued emits) |

#### What happens to `scope.outside(p)` and `Cancelled`
- **`scope.outside(p)` is replaced by `s.io(label, (signal) => ...)`** (which gives branch-scoped `AbortSignal`, cold
  composability with `race`/`all`/`timeout`/`retry`, `Outcome` error values, and labeled `inFlight()` visibility).
- **`Cancelled` is deleted** from `src/index.ts` and `src/kernel.ts`.
- **Unexpected synchronous bugs** inside `run` (e.g., `TypeError`) still reject `run`'s Promise and route cleanly to the
  state's `failed` handler (only while `owner.alive`; post-exit throws cannot happen because nothing resumes post-exit).
- **`answers` handlers** adopt the exact same Never-Settle + `s.defer()` + `Work<T>` model (with `s.ask`, `s.io`,
  `s.sleep`, `s.race`, `s.all`, `s.timeout`, `s.retry`, `s.defer`; without `s.step`/`s.take` since answers mutate via
  `answer(reply, mutate)`).

---

### 4. Backpressured `s.stream()` Over `for await`

Bridge any callback/push source (PTY output, file watchers, SSE, git progress, Brain step callbacks) cleanly into
`async run`:

```ts
const ptyStream = s.stream('pty', (emit, signal) => {
  const sub = pty.onData(emit)
  return () => sub.dispose()
}, { max: 200, drop: 'oldest' })

for await (const batch of ptyStream.batches()) {
  s.step('append-output', (d) => {
    d.lines.push(...batch)
  })
}
```

- **Bounded buffer:** `{ max: number, drop: 'oldest' | 'newest' | 'error' }` guarantees memory safety under fast
  producers.
- **Two pull modes:** `for await (const item of stream)` (one by one) or `for await (const batch of stream.batches())`
  (drains all queued items per turn into one atomic `s.step(...)` commit).
- **Clean termination:** producer calls `emit.close()` to end the `for await` loop normally; on state exit, the
  returned `dispose()` runs **synchronously via `s.defer()`** and the pending iterator promise **never settles**,
  halting the loop immediately.

---

### 5. Shift-Left IDE Enforcement & `StateGraph` Phase Extraction

#### Shrinking the static analyzer to 3 razor-sharp rules
With `Cancelled` gone, PR #98's 4-state `owned | any | swallowed | external` classifier and its `instanceof Cancelled` /
`signal.aborted` / `.catch` / `allSettled` / `Promise.any` heuristics are **deleted** and replaced by **3 zero-false-positive
rules**:

1. **Owned `await` only:** every `await` inside `run` or `answers` must await a `Work<T>` (from `s.*`) or `Stream`
   (from `s.stream`), never a bare `Promise`, `fetch()`, `Promise.race`, `Promise.all`, etc.
2. **No floating `Work<T>` (`#[must_use]`):** any expression whose type is `Work<T>` used as a discarded expression
   statement (not `await`ed, returned, or passed into `s.race`/`s.all`/`s.timeout`) is flagged.
3. **No `finally` around `await`:** any `try { ... await ... } finally { ... }` inside `run` or `answers` is flagged
   with: *"A `finally` around `await` does not run when the state exits; use `s.defer(...)` for synchronous cleanup."*

Plus one event-routing sanity check:
4. **`on` vs `take` collision:** flag when a state declares both `on[E]` and `s.take(E)` without an explicit guard so
   precedence is never accidental.

#### Shipping `@apackdev/state/lint` (IDE-live diagnostics)
Package those same rules as an oxlint / ESLint plugin (or TS Language Service Plugin) so violations appear as **live red
squiggles in the editor in <50ms** instead of waiting for `npm run graph:check` in CI.

#### Full `StateGraph`, `StepLog`, and `inFlight()` visibility into `run`
- **`StateGraph` (`src/graph.ts`):** statically extracts `s.step('label')`, `s.io('label')`, `s.take('EVENT')`, and
  `return { at: 'target' }` into structured sub-phases and outgoing edges on the state's graph. Linear `run` bodies now
  participate fully in reachability checks and [whole-app-graph-verification.md](whole-app-graph-verification.md).
- **`StepLog`:** `s.step('awaiting-confirm', ...)` emits a standard `StepLog` entry with `{ kind: 'work-step', label: 'awaiting-confirm' }`.
- **Causal Inspector `inFlight()` (`src/inspect.ts`):** reports the exact active `Work` tree (e.g.
  `uploading: race(take('CONFIRM'), sleep(30000)) [last step: 'awaiting-confirm']`).

---

## Invariants & Edge Cases

- **Event precedence (`on` vs `take`):** State-level `on[type]` handlers always run first. If an `on` handler transitions
  out of the state, the `run` scope stops synchronously (running `s.defer()` callbacks and halting all pending waits).
  If no `on` handler consumes the event and the coroutine is parked on `s.take(type, guard?)` with a matching guard, the
  event wakes that `take` wait.
- **Event arrival when not parked on `take`:** `s.take` only listens while active (like a reactive subscription, never
  silently buffering unbounded past events). To catch an event that may arrive *while* I/O is running, combine them in
  `s.race({ work: s.io(...), cancel: s.take('CANCEL') })`.
- **Synchronous `s.step()` followed by `return { at }`:** If `s.step` transitions out of the state (or another event
  already left the state), the scope immediately becomes inactive: subsequent `s.step()` calls return `false` and
  subsequent `await s.*` calls halt silently.
- **External `async` libraries inside `s.io(...)`:** Inside the `(signal) => ...` thunk, normal JS `try/catch/finally`
  and standard Promises work completely unchanged. If a third-party SDK ignores `signal` and resolves or rejects after
  state exit, the detached wrapper silently absorbs it (zero `UnhandledPromiseRejection`, zero stale writes).
- **`s.io` with synchronous throw:** Caught inside `s.io` and returned as `{ ok: false, error }` (`WorkFailure`), never
  escaping as an uncaught exception.
- **Nested `s.race` / `s.all` cancellation:** Each branch gets its own child `OwnerLifetime` linked to its parent. When
  the parent exits OR a `race` branch wins, every child lifetime stops synchronously in LIFO order before the winning
  branch's value is delivered.
- **DPOR (`@apackdev/orderings`):** Because every `s.io`, `s.ask`, `s.sleep`, `s.take`, `s.race`, `s.all`, and
  `s.stream` delivers through the system's `schedule` / `Clock`, DPOR explores every interleaving deterministically—and
  Never-Settle eliminates spurious post-exit cancellation-unwind microtasks from the schedule space.
- **GC verification:** A dedicated Node check (`--expose-gc` + `FinalizationRegistry`) verifies that a large object
  captured in a `run` closure paused on an aborted `s.io`/`s.ask`/`s.sleep`/`s.take` is garbage-collected after state
  exit.

---

## Phased Rollout Plan

1. **Phase 1 — Kernel & types (`src/types.ts`, `src/kernel.ts`):**
   - Implement `OwnerLifetime`, Never-Settle `ownedWait`, synchronous LIFO `s.defer()`, and cold-thenable `Work<T>`.
   - Implement `s.io`, `s.ask` (Never-Settle), `s.sleep` (Never-Settle), `s.step`, `s.take`, `s.race`, `s.all`,
     `s.timeout`, `s.retry`, and `s.stream`.
   - Delete `scope.outside()` and `Cancelled` outright (pre-1.0 clean cutover; no dual compatibility mode).
2. **Phase 2 — Graph, IDE lint & Inspector (`src/graph.ts`, `src/inspect.ts`, `src/lint.ts`):**
   - Replace the 4-state `async`-wait / `Cancelled` analyzer with the 3+1 rules (owned `await`, floating `Work<T>`,
     `finally`-around-`await`, `on`/`take` collision).
   - Add `StateGraph` phase/edge extraction for `s.step`, `s.io`, `s.take`, and `return { at }`, plus `inFlight()` `Work`
     tree reporting.
   - Expose `@apackdev/state/lint` for instant IDE diagnostics.
3. **Phase 3 — Verification & Migration (`checks/`, `type-tests/`, `monorepo`):**
   - Full Vitest (Node + Chromium) + `@apackdev/orderings` DPOR + Stryker mutation coverage + `FinalizationRegistry` GC
     check + TS 5.7/6 type-tests.
   - Migrate `monorepo`'s remaining `run` bodies (including Brain's callback step via `s.stream` and entity opening /
     pack frontends via `s.io` + `s.step`) and `answers` handlers.

---

## Verification Plan

- **Runtime & DPOR (`checks/async-run-check.mts`):**
  - Swallowing impossibility: `try { await s.io(...) } catch { leaked = true }`, `.catch(...)`, `Promise.allSettled`,
    and `Promise.any` never resume after state exit (assert `leaked === false` across turns and under every ordering).
  - Synchronous `s.defer()` ordering: LIFO execution strictly *before* the next state's `enter()` runs, and on normal
    `run` completion; throwing inside one `defer` still runs remaining defers and records a `Defect`.
  - Zero missed-event race: `s.step('arm', ...)` emitting a self/peer trigger immediately followed by `await s.take(...)`
    never drops the triggered event under every ordering.
  - Cold-thenable combinators: `s.race` aborts losers synchronously before resolving with discriminated winner; `s.all`
    respects `{ concurrency }`; `s.retry` creates a fresh `AbortSignal` per attempt and halts immediately on exit;
    reusing a started `Work<T>` throws immediately.
  - `s.stream`: backpressure (`drop: 'oldest' | 'newest' | 'error'`), `batches()` atomic `s.step` commits, synchronous
    `dispose()` on exit, zero iterations after exit.
  - GC freedom (`FinalizationRegistry` + `gc()`): cancelled suspended `async run` closures are reclaimed.
- **Static & type tests (`checks/graph-check.mts`, `type-tests/async-run.ts`):**
  - Bare `await fetch()`, floating `s.io(...)`, `try { await s.io(...) } finally {}`, and unguarded `on`+`take`
    collisions each produce located findings; `try/catch` around `s.io` produces zero findings.
  - `StateGraph` emits `s.step` phases and `return { at }` edges; `s.race` / `s.all` / `s.take` / `s.io` infer exact
    narrowed types on TS 5.7 and TS 6.
- **Mutation testing:** 100% Stryker kill rate on all new kernel and graph lines.

---

## Open Questions

1. **`return { at, mutate }` vs `s.step` + `return { at }`:** Should `run`'s return value support an inline `mutate: (d, rows) => void` (combining final commit and transition atomically in one transaction) in addition to `{ at, data }`, or keep `s.step` + `return { at }` separate? *(Supporting `mutate` on the return value guarantees the final DB/data write and state transition are strictly one transaction.)*
2. **Single `s.step` transitioning immediately:** Should `s.step` stay data/rows/emit-only (while `return { at }` owns transitions so every exit from `run` is statically obvious as a `return` statement), or allow `go()` inside `s.step`? *(Recommended: keep transitions exclusively on `return { at }` so every exit is a literal `return`, making control flow unmistakable to both humans and `src/graph.ts`.)*
3. **IDE plugin target:** Ship `@apackdev/state/lint` first as an **oxlint JS plugin** (matching the repo's `.oxlintrc.json`) or an ESLint flat-config plugin (or both from one shared AST core)?
