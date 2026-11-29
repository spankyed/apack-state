# First-Class `async run` (Perfection Inside Pure `async/await`)

Status: planned, 2026-11-28. Priority: P1.

## Problem

`@apackdev/state` makes declarative transitions (`on`, `loads`, `calls`, `arms`, `starts`, `follows`) atomic,
race-free, statically verified, and deterministic under `@apackdev/orderings`. By contrast, `async run` (and `async`
`answers`) still has five structural sharp edges inherited from standard JavaScript Promises:

1. **Swallowed cancellation (`Cancelled` vs `try/catch`):** Throwing `Cancelled` at an `await` multiplexes state-exit
   control flow onto JavaScript's exception channel. Any `try { ... } catch {}`, `.catch()`, 2-arg `.then()`,
   `Promise.allSettled()`, or `Promise.any()` can intercept `Cancelled` and resume stale code after the state exited.
   Preventing this today requires both developer discipline (`if (e instanceof Cancelled) throw e`) and a complex
   4-state AST classifier in `src/graph.ts`.
2. **Orphaned outside I/O:** `outside(promise)` lets a caller forget to pass the `AbortSignal` to the underlying I/O,
   so leaving the state stops waiting on the promise without actually cancelling the request.
3. **Async teardown race (`finally` runs too late):** Even when `Cancelled` is not swallowed, a `finally` block inside
   `async run` runs asynchronously on a later microtask—*after* the next state's `enter()` has already executed.
   Re-entering a state or reacquiring a shared resource (PTY, lock, socket) races against the previous state's
   `finally` cleanup.
4. **Eager Promises break structured concurrency:** Standard `Promise`s start immediately on construction, so
   combinators cannot enforce bounded concurrency (`all(..., { concurrency })`), branch-scoped `AbortSignal`s
   (`race`, `timeout`), or clean retries (`retry`). And `Promise.race([fetch(), sleep(5000)])` remains a microtask
   gap trap.
5. **Callback / push sources:** Push-based I/O (PTY output, file watchers, SSE, Brain step callbacks) still forces
   manual `new Promise(...)` + `signal.addEventListener('abort', ...)` hacks.

---

## Design Boundaries (What We Deliberately Do *Not* Add)

Excellence here means respecting—not undercutting—the kernel's foundational invariants:

- **Pure `async/await` only (`function*` / `yield*` declined — left to forks):** See
  [nested-scopes-and-generators.md](../deferred/nested-scopes-and-generators.md).
- **No `take(event)` inside `run`:** [plan.md](../plan.md) item 8 (*Affordances*) guarantees that `at` + the recorded
  graph always answer *"what can be done right now?"*. Whenever the set of accepted events changes (e.g., waiting for
  the user to click Confirm), that *is* a state transition—never a hidden pause inside `run`.
- **No ad-hoc `update()` / `s.step()` inside `run`:** Every state/DB change in `@apackdev/state` flows through a
  declared event or handler (`on`, `done`, `progress`, or `raise` of a declared `internal` event) so it has a name in
  `StepLog`, `StateGraph`, and `explore()`. Linear multi-step I/O pipelines that publish UI phases belong in PR `#99`'s
  declarative local `work` + **`progress`** ([local-work-streaming-and-policies.md](local-work-streaming-and-policies.md)).
- **Domain errors still throw from `outside` to `failed`:** An async `run` already declares `failed(error)`, so the
  common case ("any unexpected failure goes to `failed`") needs **zero `if (!r.ok)` boilerplate** on every `await`.

---

## Goal

Achieve algorithmic and developer excellence **entirely inside idiomatic `async/await`** without violating a single
state-machine invariant:

- **`outside((signal) => ...)`** always supplies a branch-scoped `AbortSignal` while keeping domain errors throwing
  cleanly to `failed`.
- **Never-Settle cancellation + synchronous LIFO `defer()`** deletes `Cancelled` from the API, makes swallowing
  cancellation in `try/catch`, `.catch()`, `allSettled()`, and `Promise.any()` structurally impossible, and runs
  teardown **synchronously before the next state's `enter()`**.
- **Cold-thenable `Work<T>` (`PromiseLike<T>`)** powers structured concurrency (`race`, `all({ concurrency })`,
  flattened `timeout`, `retry`) with immediate synchronous loser cancellation and zero nested `Outcome<Outcome<...>>`.
- **Backpressured `stream()`** bridges push callbacks into `for await` with deterministic synchronous `dispose()`.
- **3-rule IDE-live lint (`@apackdev/state/lint`)** turns the remaining safety rules into instant editor diagnostics.

---

## End-to-End Example

```ts
syncing: {
  run: async ({ data, outside, ask, race, all, timeout, retry, defer, raise }) => {
    const lock = acquireSyncLock(data.repoId)
    defer(() => lock.release()) // runs synchronously on state exit (before next enter) OR on run completion

    // Domain errors throw straight to `failed` — zero `if (!r.ok)` noise; cancellation never settles
    const token = await ask(auth, 'TOKEN', undefined, { timeoutMs: 5_000 })
    if (!token.ok) return { at: 'failed', data: { reason: token.reason } } // flat: includes 'timedOut'

    // Structured race with per-branch AbortSignal; loser aborted & halted synchronously before resuming
    const mirror = await race({
      primary:  outside((signal) => fetchManifest(data.primaryUrl, token.value, signal)),
      fallback: outside((signal) => fetchManifest(data.fallbackUrl, token.value, signal)),
    })

    // Declared internal event keeps mid-run state changes named in StepLog, StateGraph, and explore()
    raise({ type: 'MANIFEST_READY', count: mirror.value.files.length })

    // Bounded-concurrency fan-out with per-attempt retry and branch-scoped AbortSignals
    const results = await all(
      mirror.value.files.map((file) =>
        retry(
          () => outside((signal) => downloadFile(file, token.value, signal)),
          { attempts: 3, delayMs: 500 },
        ),
      ),
      { concurrency: 4 },
    )

    return { at: 'synced', data: { files: results } }
  },
  failed: (error) => ({ at: 'failed', data: { reason: String(error) } }),
}
```

And for linear multi-step I/O pipelines that only need UI phases (`manifest → downloading → verifying`), use local
`work` + `progress` ([local-work-streaming-and-policies.md](local-work-streaming-and-policies.md))—zero `outside()`
needed at all.

---

## Proposed Design

### 1. Never-Settle Cancellation + Synchronous LIFO `defer()`

When a state exits (or a `race`/`timeout` branch loses, or `sys.stop()` runs), every pending owned wait (`outside`,
`ask`, `sleep`, `race`, `all`, `timeout`, `retry`, `stream`) **never resolves and never rejects**:

```ts
function ownedWait<T>(
  owner: OwnerLifetime,
  start: (signal: AbortSignal, resolve: (v: T) => void, reject: (err: unknown) => void) => void,
): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    let ok: ((v: T) => void) | null = resolve
    let fail: ((err: unknown) => void) | null = reject
    const ctrl = new AbortController()

    const stop = () => {
      ok = null       // drop references to resolve & reject
      fail = null
      ctrl.abort()    // cancel underlying fetch / timer / ask / stream
    }
    const unreg = owner.onStop(stop)

    start(
      ctrl.signal,
      (value) => {
        unreg()
        const fn = ok
        ok = fail = null
        if (fn && owner.alive) fn(value)
      },
      (error) => {
        unreg()
        const fn = fail
        ok = fail = null
        if (fn && owner.alive) fn(error)
      },
    )
  })
}
```

#### Why this works cleanly in JavaScript
- **Domain errors still throw normally** (while `owner.alive`): `outside((signal) => ...)` rejects on real failures
  (routing straight to `failed`, or catchable in `try/catch` for inline recovery). Zero `if (!r.ok)` ceremony.
- **Cancellation is structurally unswallowable:** On state exit, `stop()` clears `ok` and `fail` and never calls
  either. `try { await outside(...) } catch {}`, `.catch()`, 2-arg `.then()`, `Promise.allSettled()`, and
  `Promise.any()` **never resume**. `Cancelled` is deleted from the public API.
- **Zero memory leak:** While suspended, the paused `async` frame is retained only via `ok`/`fail`. Once `stop()`
  clears both and the kernel drops its reference to `run`'s Promise, nothing reachable in the heap points to the
  Promise or suspended stack frame; V8/SpiderMonkey/JSC collect the entire chain on the next GC cycle (verified in CI
  with `FinalizationRegistry`).
- **Zero hung event loop / zero warnings:** Promises do not keep Node's event loop alive (underlying timers/sockets
  are torn down synchronously via `ctrl.abort()`), and runtimes never warn on discarded pending Promises.
- **Instant `sys.idle()`:** The kernel marks the work stopped synchronously during state exit—no waiting for an async
  `Cancelled` unwind microtask.

#### Deterministic cleanup via `defer(fn)`
Because a never-settling `await` does not enter a JS `finally` block on state exit, cleanup is registered via
`defer(fn: () => void)`:
- Runs callbacks in **LIFO order** on whichever happens first: `run` settling (return or throw) **or** state exit.
- On state exit, runs **synchronously during exit—strictly before the next state's `enter()`**, eliminating the async
  teardown/setup race of `finally`.
- Replaces `onExit` inside `run`/`answers` with one clean primitive (each callback runs inside `safely` so a throwing
  cleanup logs a `Defect` without skipping earlier defers).
- Returns an optional disarm callback `() => void` for resources released manually before `run` finishes.

---

### 2. Callback-Form `outside((signal) => ...)` + Cold-Thenable `Work<T>`

Replace `outside(promise)` with callback-form `outside((signal) => ...)`, and have every scope wait (`outside`, `ask`,
`sleep`, `race`, `all`, `timeout`, `retry`) return a **cold `Work<T>` descriptor** implementing `PromiseLike<T>`:

```ts
export interface Work<T> extends PromiseLike<T> {
  readonly [WORK_BRAND]: true
  readonly label?: string
}
```

- **Cold until awaited or passed to a combinator:** Constructing `outside((signal) => ...)` does not start the I/O
  until either `.then()` runs (from `await outside(...)`) or a combinator (`race`, `all`, `timeout`) schedules it with
  its own child `OwnerLifetime` and `AbortSignal`.
- **Single-use protection:** Starting the same `Work<T>` instance twice throws a clear developer error immediately
  (use a factory `() => outside(...)` with `retry`).
- **Same-tick settlement protection:** Every `Work<T>` delivers its resolution/rejection through the kernel's
  turn/schedule gate checking `owner.alive` right before calling `resolve`/`reject`, so even
  `outside(() => Promise.resolve(42))` never resumes if the state exited on the same tick.

#### Complete Structured Concurrency Surface (`WorkScope`)

| Method | Return type | Semantics |
|---|---|---|
| `outside(fn)` / `outside(label, fn)` | `Work<Awaited<T>>` | Runs `(signal: AbortSignal) => PromiseLike<T> \| T`; throws domain errors to `failed` (or inline `try/catch`); halts silently on exit/cancel |
| `ask(target, name, args?, opts?)` | `Work<Outcome<Reply, Refusal \| TimedOut>>` | Managed ask; optional `{ timeoutMs }` produces a **flat** `{ ok: false, reason: 'timedOut' }` (never nested `Outcome<Outcome<...>>`) |
| `sleep(ms)` | `Work<void>` | Monotonic `Clock.after(ms)` wait |
| `race(branches)` | `Work<RaceWinner<B>>` | Runs a named record of cold `Work`s with per-branch `AbortSignal`s; synchronously aborts & halts all losers *before* resolving `{ winner: K, value: V }` |
| `all(branches, opts?)` | `Work<AllResults<B>>` | Runs a record or array of cold `Work`s with optional `{ concurrency?: number }`; on first error (or state exit), synchronously aborts & halts all sibling branches |
| `timeout(ms, work)` | `Work<TimeoutResult<T>>` | Runs `work` with a monotonic `ms` deadline; returns flat `{ ok: true, value: T } \| { ok: false, timedOut: true }` for `outside`/`sleep`, and flattens `Outcome`-returning `ask` into `Outcome<Reply, Refusal> \| { ok: false, reason: 'timedOut' }` (zero double-nesting!) |
| `retry(factory, opts)` | `Work<Awaited<T>>` | Calls `() => Work<T>` up to `attempts` with monotonic `Clock` backoff (`delayMs`, exponential factor) and optional `when(error)` filter; fresh `AbortSignal` per attempt; throws last error to `failed` if exhausted |
| `defer(fn)` | `() => void` | Registers synchronous LIFO cleanup on state exit or `run` completion |

#### Unified `answers` handlers
`answers` handlers use the exact same Never-Settle + `defer()` + cold-thenable `Work<T>` primitives (`outside`, `ask`,
`sleep`, `race`, `all`, `timeout`, `retry`, `defer`), allowing `Cancelled` and the old `outside(promise)` form to be
deleted across the entire package.

---

### 3. Backpressured `stream()` Over `for await`

Bridge callback/push sources (PTY output, file watchers, SSE, Brain step callbacks) cleanly into `run`:

```ts
const ptyStream = stream('pty', (emit) => {
  const sub = pty.onData(emit)
  return () => sub.dispose()
}, { max: 200, drop: 'oldest' })

for await (const batch of ptyStream.batches()) {
  raise({ type: 'OUTPUT_BATCH', lines: batch })
}
```

- **Bounded memory:** `{ max: number, drop: 'oldest' | 'newest' | 'error' }` enforces explicit backpressure.
- **Two pull modes:** `for await (const item of s)` or `for await (const batch of s.batches())` (draining queued items
  per turn into one declared event).
- **Clean teardown:** Producer calls `emit.close()` for normal completion; on state exit, `dispose()` runs
  **synchronously via `defer()`** and the pending iterator promise **never settles**, halting the loop immediately with
  zero leaked listeners and zero `new Promise(() => {})` hacks.

---

### 4. Shift-Left 3-Rule IDE Lint (`@apackdev/state/lint`) & `inFlight()` Visibility

#### Replacing PR `#98`'s 4-state `Cancelled` classifier with 3 tiny rules
Because `Cancelled` is deleted and `try/catch`/`.catch`/`allSettled`/`Promise.any` cannot swallow cancellation,
`src/graph.ts` deletes its `Cancelled` guard, `signal.aborted` polarity, `.catch`, 2-arg `.then`, `allSettled`, and
`Promise.any` logic and enforces just **3 zero-false-positive rules**:

1. **Owned `await` only:** every `await` in `run` / `answers` awaits a `Work<T>` from the scope (or a `Stream` from
   `stream()`), never a bare Promise, `fetch()`, `Promise.race`, or `Promise.all`.
2. **No floating `Work<T>` (`#[must_use]`):** any expression of type `Work<T>` used as a discarded statement (neither
   `await`ed, returned, nor passed to `race`/`all`/`timeout`) is flagged.
3. **No `finally` around `await`:** any `try { ... await ... } finally { ... }` inside `run` / `answers` is flagged
   with: *"A `finally` around `await` does not run when the state exits; register cleanup with `defer(...)`."*

#### Live IDE feedback + Inspector `Work` trees
- Package the 3 rules as `@apackdev/state/lint` (an oxlint / ESLint plugin sharing the AST core with `src/graph.ts`)
  so mistakes show up as **live red squiggles in <50ms** in the editor.
- Expose the active `Work` tree (`race(primary, fallback)`, `all(4/12 active)`, `stream('pty')`) to
  `@apackdev/state/inspect`'s `inFlight()` so operators and agents see exactly what every `run` body is waiting on.

---

## Invariants & Edge Cases

- **No hidden affordances:** `run` never intercepts declared events (`take` is excluded); `at` + `StateGraph` remains
  the single source of truth for affordances.
- **One mutation model:** `run` never mutates `data` or `elmdb` rows directly; state changes go through `return`,
  `failed`, `raise` of declared `internal` events, or declarative `work` + `progress`/`done`.
- **External libraries inside `outside((signal) => ...)`:** Inside the callback, normal JS `try/catch/finally` and
  standard Promises work completely unchanged. If a third-party library ignores `signal` and settles after state exit,
  the detached wrapper absorbs both resolution and rejection (zero `UnhandledPromiseRejection`, zero stale execution).
- **Nested `race` / `all` / `timeout` lifetimes:** Each branch owns a child `OwnerLifetime` linked to its parent.
  Winning a `race`, timing out, failing in `all`, or exiting the state synchronously stops every child lifetime in
  LIFO order (aborting signals and halting promises) before resuming the caller.
- **DPOR (`@apackdev/orderings`):** Every `Work<T>` and `stream()` schedules settlements through the system's
  `schedule` / `Clock`, and Never-Settle removes post-exit cancellation-unwind microtasks from the schedule space.
- **GC verification:** A dedicated Node check (`--expose-gc` + `FinalizationRegistry`) proves that closures captured in
  a cancelled suspended `async run` are collected after state exit.

---

## Phased Rollout Plan

1. **Phase 1 — Kernel & types (`src/types.ts`, `src/kernel.ts`):**
   - Implement `OwnerLifetime`, Never-Settle `ownedWait`, synchronous LIFO `defer()`, cold-thenable `Work<T>`,
     callback-form `outside((signal) => ...)`, flattened `timeout`/`ask({ timeoutMs })`, `race`, `all({ concurrency })`,
     `retry`, and `stream()`.
   - Delete `Cancelled` and the old `outside(promise)` form outright (clean pre-1.0 cutover).
2. **Phase 2 — Graph, IDE lint & Inspector (`src/graph.ts`, `src/inspect.ts`, `src/lint.ts`):**
   - Replace the 4-state `Cancelled`/catch analyzer with the 3 rules (owned `await`, floating `Work<T>`,
     `finally`-around-`await`).
   - Surface active `Work` trees in `inFlight()` and ship `@apackdev/state/lint`.
3. **Phase 3 — Verification & Migration (`checks/`, `type-tests/`, `monorepo`):**
   - Vitest (Node + Chromium), `@apackdev/orderings` DPOR, Stryker 100% mutant kill, `FinalizationRegistry` GC check,
     and TS 5.7/6 type-tests.
   - Migrate `monorepo` `outside(...)` call sites to `outside((signal) => ...)` and Brain's callback step to `stream()`.

---

## Verification Plan

- **Runtime & DPOR (`checks/async-run-check.mts`):**
  - Unswallowable cancellation: `try { await outside(...) } catch { leaked = true }`, `.catch()`, `Promise.allSettled`,
    and `Promise.any` never resume after state exit across all interleavings.
  - Domain errors still flow to `failed(error)` (and inline `try/catch` works when the state stays alive).
  - Synchronous `defer()` ordering: LIFO execution strictly *before* the next state's `enter()`, and on normal `run`
    return/throw; a throwing `defer` logs a `Defect` and still runs remaining defers.
  - Cold-thenable combinators: `race` aborts losers synchronously before resolving with discriminated winner; `all`
    respects `{ concurrency }` and cancels siblings on first failure; `timeout` flattens both `outside` and `ask`
    without double-nested `Outcome`s; `retry` passes a fresh `AbortSignal` per attempt; reusing a started `Work<T>`
    throws immediately.
  - `stream()`: backpressure (`drop: 'oldest' | 'newest' | 'error'`), `batches()`, synchronous `dispose()` on exit,
    zero post-exit iterations.
  - GC check (`FinalizationRegistry` + `gc()`): cancelled suspended `async run` closures are reclaimed.
- **Static & type tests (`checks/graph-check.mts`, `type-tests/async-run.ts`):**
  - Bare `await fetch()`, floating `outside(...)`, and `try { await outside(...) } finally {}` each produce located
    findings; `try/catch` around `outside` produces zero findings.
  - Flattened `timeout` return types and `race` discriminated unions infer cleanly on TS 5.7 and TS 6.
- **Mutation testing:** 100% Stryker kill rate on all new kernel and graph lines.

---

## Open Questions

1. **`timeout` over `ask` API shape:** Offer both `ask(target, name, args, { timeoutMs })` and flattened
   `timeout(ms, ask(...))`, or only one of the two? *(Supporting flattened `timeout(ms, work)` works uniformly for
   `outside`, `ask`, `race`, and `all` with one combinator, while `ask(..., { timeoutMs })` is a handy shorthand.)*
2. **`all()` failure policy:** Should `all(branches)` default to fail-fast (abort siblings on first throw, routing to
   `failed`) with an optional `{ settle: 'all' }` mode for collecting per-branch `Outcome`s, or stay fail-fast only?
3. **IDE plugin target:** Ship `@apackdev/state/lint` first as an **oxlint JS plugin** (matching `.oxlintrc.json`) or an
   ESLint flat-config plugin (or both from one shared AST core)?
