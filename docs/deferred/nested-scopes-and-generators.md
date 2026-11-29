# Kernel-stepped coroutine `run` (nested scopes and generators)

Status: deferred plan, 2026-11-28 (supersedes the 2026-11-27 survey at this path). Fully designed at the
architectural level; deferred until the current open PRs (`#69`, `#98`, `#99`, `#101`) land and multi-step
workflows (resumable brain flows, interactive protocols, or pre-1.0 pack API freeze) justify replacing `async run`.

---

## 1. Root Cause: Why `async run` Fights the Kernel

`@apackdev/state` currently contains two competing execution worlds:

1. **The Kernel World** (`on`, `enter`, `exit`, `loads`, `calls`, `starts`, `follows`, `arms`)
   - Synchronous, atomic, transactional (`data` + `elmdb` rows + outgoing messages commit or roll back as one unit).
   - 100% owned by the kernel's scheduler: zero microtask gaps, total cancellation at state exit, deterministic under
     `@apackdev/orderings`, and structurally visible to `StateGraph` and `StepLog`.
2. **The `async run` / `async answers` World**
   - Hands execution control to **V8's Promise microtask queue**, which the kernel does **not** own.

Every workaround built around `run` stems from losing scheduler ownership at `await`:

| Pathology in `async run` | Current workaround | Remaining cost |
|---|---|---|
| **Microtask zombie gap:** an external or pre-resolved Promise resumes user code after state exit | `scope.outside(p)` + `later()` turn deferral + `Promise.race` caveats | Extra turn latency; bare `await` still compiles silently; `Promise.race([fetch(), sleep()])` remains a trap |
| **Control flow multiplexed with errors:** `Cancelled` is thrown through `try/catch` | `if (e instanceof Cancelled) throw e` + 4-state AST analyzer in `src/graph.ts` (`#98`) | Developers must learn `Cancelled` rules; static analysis is heuristic rather than guaranteed by the language |
| **Non-transactional half-steps:** cannot atomically commit `data` + `elmdb` + broadcasts mid-workflow | Self-`tell` internal events (`STEP_2_DONE`) or shredding one workflow into 5 states with `\| null` fields | Boilerplate, event-enum bloat, nullable data invariants |
| **Missed-event race:** microtask yield between emitting a message and awaiting the next event | Push event buffering into `data` or fall back to state handlers | Subtle ordering bugs under concurrency |
| **Opaque execution:** kernel cannot see where `run` is parked or what phase it reached | Only state enter/exit and `ask`/`sleep` appear in `StepLog` / `inFlight()` | Choosing linear `run` sacrifices `StateGraph` and inspector visibility |
| **Callback / push sources:** PTY output, watchers, Brain step callbacks | Manual `new Promise(...)` + `signal.addEventListener('abort', ...)` | Hand-rolled cleanup; `outside()` does not cover callbacks |

### Re-evaluating the 2026-11-27 survey

The 2026-11-27 survey (at `apack` commit `afc19f0f52`, 48 files, 16 `async run` bodies: 7 timers now covered by
`arms`, 1 read covered by `loads`, 1 `raise`, and 7 outside-work bodies — plus Brain's callback-based step) deferred
nested scopes and generators for two reasons that this plan directly addresses:

1. **It evaluated generators only as a drop-in for `outside()` + `catch`**, missing what happens when the kernel
   owns the coroutine interpreter end-to-end: compile-time `Op<T>` enforcement in `tsc`, zero-gap transactional
   `step()`, race-free `take()`, backpressured `stream()`, full `StateGraph` phase extraction, and deterministic
   replay.
2. **It assumed generators would be a second, coexisting way to write work.** Maintaining both `async` and generator
   work would indeed double kernel and tooling complexity. Instead, this plan **replaces** `async run` (and `async`
   `answers`) outright with one unified kernel-stepped coroutine model, *shrinking* the API by deleting `outside()`,
   `Cancelled`, and the `async`-wait AST heuristics.

---

## 2. Target Architecture: One Unified Scheduler

The library splits cleanly into two non-competing halves driven by **one synchronous kernel scheduler**:

- **Declarative (`loads`, `calls`, `arms`, `starts`, `follows`) — standing invariants:**
  *"While in this state, keep X loaded, armed, started, or subscribed in sync with `data`."*
- **Imperative (`run: function*`) — protocols and sagas:**
  *"Execute this multi-step workflow with lexical non-nullable locals, atomic transactional checkpoints, structured
  concurrency, event waits, and zero-boilerplate cancellation."*

### Example

```ts
uploading: {
  run: function* (s) {
    const token = yield* s.ask(auth, 'TOKEN')
    if (!token.ok) return s.go('failed', { reason: token.reason })

    // Atomic kernel transaction (data + elmdb + broadcasts) AND a named phase in StepLog / StateGraph
    yield* s.step('awaiting-confirm', (d) => {
      d.phase = 'confirming'
    })

    // Armed synchronously before the kernel dequeues the next event — zero missed-event race
    const choice = yield* s.race({
      confirm: s.take('CONFIRM'),
      cancel:  s.take('CANCEL'),
      expired: s.sleep(30_000),
    })
    if (choice.winner !== 'confirm') return s.go('idle')

    // External async I/O isolated to a leaf thunk; returns Outcome, auto-aborted on state exit
    const saved = yield* s.io('upload', (signal) =>
      uploadBlob(token.value, choice.event.file, { signal }),
    )
    if (!saved.ok) return s.go('failed', { reason: saved.error })

    // Final atomic commit + transition as the return value of run
    return s.go('done', (d, rows) => {
      d.url = saved.value.url
      rows.put(saved.value)
    })
  },
}
```

What disappears completely from user code:
- Zero `try / catch` for domain errors or cancellation.
- Zero `Cancelled` imports or `if (e instanceof Cancelled) throw e` guards.
- Zero `outside(...)` wrappers or `if (signal.aborted) return` checks.
- Zero `token: string | null` fields polluting `data`.
- Zero `INTERNAL_STEP_2` self-`tell` events.

---

## 3. Type-Level Pit of Success (`Op<T>` and `KernelOp`)

Every coroutine operation returns a **cold descriptor** `Op<T>` backed by an unexported branded `KernelOp`:

```ts
declare const KERNEL_OP: unique symbol

/** Internal instruction handed to the kernel interpreter. Not constructible by user code. */
export interface KernelOp {
  readonly [KERNEL_OP]: true
}

/** Cold, typed operation consumed strictly via `yield*`. */
export interface Op<T> {
  readonly [Symbol.iterator](): Generator<KernelOp, T, unknown>
}

export type WorkGenerator<At extends string, Data> =
  Generator<KernelOp, void | GoTransition<At, Data>, unknown>
```

### Compile-time guarantees in `tsc` (zero external linter required)

| Mistake | What TypeScript does immediately in the editor |
|---|---|
| `yield* fetch(url)` (bare Promise) | **Compile error:** `Promise<Response>` has no `[Symbol.iterator]` yielding `KernelOp` |
| `yield s.sleep(100)` (forgot `*`) | **Compile error:** `Op<void>` is not assignable to `KernelOp` |
| `yield* Promise.race([...])` | **Compile error:** `Promise<...>` is not an `Op` |
| `const res = yield* s.ask(auth, 'TOKEN')` | Infers `res: Outcome<TokenReply, TokenRefusal>` with zero annotations |
| `return s.go('typo')` | **Compile error:** `'typo'` is not a valid target state |

The one ergonomic mistake `tsc` alone does not catch is a **floating cold `Op`** written as a bare statement without
`yield*` (e.g. `s.step('save', ...)`). A 15-line rule in `src/graph.ts` (and/or oxlint) flags any `Op<T>` expression
whose value is discarded.

---

## 4. `CoroutineScope` Surface

Inside `run: function* (s)` (and `answers` handlers), the scope `s` provides:

| Member | Signature / Return | Semantics |
|---|---|---|
| `s.data` | `Read<Data>` | Live frozen snapshot of the state's current data (refreshed at every `yield*` resumption) |
| `s.now` | `number` | Monotonically clamped clock reading (step-stamped inside `step()`, live on resumption) |
| `s.ask(target, name, args?)` | `Op<Outcome<Reply, Refusal>>` | Managed cross-system/intra-system ask; never throws domain failures; auto-cancelled on exit |
| `s.io(label, fn)` | `Op<Outcome<T, WorkFailure>>` | Runs `(signal: AbortSignal) => PromiseLike<T> \| T` outside the kernel; returns `Outcome`; aborts `signal` and detaches on exit |
| `s.step(label, fn)` | `Op<void>` | Runs `(draft, rows, emit) => void` synchronously inside a full atomic kernel transaction; logged with `label` |
| `s.take(type, guard?)` | `Op<EventOf<E, Type>>` | Parks until a matching declared event arrives on this state |
| `s.sleep(ms)` | `Op<void>` | Monotonic duration wait on `Clock.after` |
| `s.race(branches)` | `Op<RaceWinner<B>>` | Runs cold `Op` branches concurrently; cancels every loser synchronously *before* resuming with `{ winner: K, value: V }` |
| `s.all(branches, opts?)` | `Op<AllResults<B>>` | Structured fan-out over a record or array of cold `Op`s (optional `{ concurrency?: number }`); cancels siblings on state exit |
| `s.timeout(ms, op)` | `Op<{ ok: true; value: T } \| { ok: false; timedOut: true }>` | Shorthand over `s.race({ value: op, expired: s.sleep(ms) })` |
| `s.stream(label, subscribe, opts)` | `Op<StreamHandle<T>>` | Bridges push callbacks `(emit, signal) => dispose` (PTY, watchers, SSE, Brain callbacks) into a bounded pull handle (`yield* stream.next()`, `yield* stream.batches()`) with `{ max, drop: 'oldest' \| 'newest' \| 'error' }` and guaranteed synchronous `dispose()` on exit |
| `s.go(at, fn?)` | `GoTransition<At, Data>` | Returned from `run` to commit an optional final transaction and transition atomically to `at` |

### Why `s.io` uses a thunk instead of a Promise

Passing `(signal) => fetch(url, { signal })` instead of an already-started `Promise`:
1. Keeps `Op<T>` **purely cold** — constructing `s.race({ a: s.io(...), b: s.io(...) })` or passing `Op`s to `s.all(..., { concurrency: 4 })` starts work only when the interpreter schedules it.
2. Gives each branch its own **branch-scoped `AbortSignal`** automatically (so losing a `race` aborts *only* the loser's `signal`, not the whole state).
3. Captures synchronous throws inside `fn` into the exact same `Outcome` (`{ ok: false, error }`) as async rejections.

---

## 5. Kernel Interpreter Semantics & Formal Invariants

### 5.1 Cooperative run-to-suspension (zero missed-event race)
When a state enters (or after an `s.step(...)` commits):
1. The kernel calls `gen.next(result)` **synchronously** inside the turn.
2. If the generator yields another immediate op (`s.step`), the kernel executes that transaction and continues advancing synchronously.
3. The kernel yields back to the event queue **only** when the generator either returns (`{ done: true }`) or parks on a blocking op (`ask`, `io`, `take`, `sleep`, `race`, `all`, `stream.next`).

**Invariant:** No external event can be dequeued between committing `s.step('show-modal', ...)` and parking on
`s.take('CONFIRM')`. This eliminates the classic Redux-Saga / `async/await` missed-event window by construction.

### 5.2 Cancellation via `gen.return()` (zero swallowed cancellations)
When the state exits (via an `on` transition, parent exit, `sys.stop()`, or losing a `race`):
1. Every pending branch `AbortSignal` is aborted and every detached `io` Promise callback is ignored (no
   `UnhandledPromiseRejection`, no stale writes, zero workflow lines executed).
2. Every active `stream` `dispose()` callback runs synchronously.
3. The kernel calls `gen.return(undefined)` synchronously.
   - Per ECMAScript semantics, `gen.return()` **bypasses every `catch` block** and runs every `finally` block (and
     `using` / `Symbol.dispose` disposer) from innermost to outermost, unwinding through nested `yield* helper(s)`
     call stacks automatically.

**Invariant:** User code cannot accidentally swallow state-exit cancellation with `try { ... } catch {}`. `Cancelled`
is removed from the public API.

### 5.3 Yielding inside `finally` during unwind is forbidden
Because state exit is atomic and synchronous (matching `exit()` handlers), `gen.return()` must reach `{ done: true }`
synchronously. If a `finally` block attempts `yield* s.io(...)` or any other `KernelOp` while unwinding:
- The kernel immediately abandons the generator, does not execute the yielded op, and records a `Defect`
  (`'yield-in-finally'`).
- Synchronous cleanup (`handle.close()`, `using lock = ...`) runs cleanly in `finally`.
- Async teardown belongs in an explicit `'draining'` state, keeping teardown visible in `StateGraph` and `StepLog`.

### 5.4 Event precedence between `on` and `take`
When an event arrives while a state's coroutine is parked on `s.take(type, guard?)`:
1. State-level `on[type]` handlers take precedence. If `on[type]` handles the event and transitions out of the state,
   the coroutine unwinds via `gen.return()`.
2. Otherwise, if the coroutine is parked on `s.take(type, guard?)` (directly or inside `s.race`) and `guard` matches,
   the event resumes the coroutine synchronously.
3. `src/graph.ts` reports a finding if a state declares *both* an `on[type]` handler and an `s.take(type)` for the
   same event type without an explicit guard, preventing silent shadowing.

### 5.5 Unifying `answers` handlers
`answers` handlers share the exact same `function*` coroutine interpreter (minus `s.step` / `s.take` / `s.go`, since
answers return a reply and optionally mutate via `answer(reply, mutate)`). Unifying both `run` and `answers` onto
one interpreter allows deleting `scope.outside()`, `Cancelled`, and `later()` from the **entire** package.

---

## 6. Impact on Tooling, Observability & Planned Capabilities

### `@apackdev/state/graph` (`src/graph.ts`)
- **Deleted:** the entire 4-state `async`-wait / `Cancelled` / `signal.aborted` classifier (`#98`).
- **Added (simpler and stronger):**
  1. **Floating `Op<T>` check:** flags any un-yielded `Op` statement.
  2. **Phase & exit extraction:** extracts `s.step('label')`, `s.io('label')`, `s.take('EVENT')`, and
     `return s.go('target')` directly into `StateGraph` so linear `run` bodies participate in reachability checks and
     [whole-app-graph-verification.md](../planned/whole-app-graph-verification.md) with zero blind spots.
  3. **`on` vs `take` collision check.**

### `@apackdev/state/inspect` (`src/inspect.ts`) & `StepLog`
- Every `s.step('label', ...)` produces a normal `StepLog` entry tagged with `{ kind: 'step', label }`.
- `inFlight()` reports the exact suspended `Op` tree (e.g. `uploading: race(take('CONFIRM'), sleep(30000))` after
  `step('awaiting-confirm')`), replacing opaque `"run active"` entries.

### Deterministic Flight Recorder & Durable Outbox
- Because every external nondeterminism boundary (`ask`, `io`, `sleep`, `take`, `stream`) returns its outcome through
  a single interpreter boundary (`gen.next(outcome)`), recording the sequence of `Op` outcomes enables:
  - Exact deterministic replay in [deterministic-flight-recorder.md](../planned/deterministic-flight-recorder.md)
    without mocking Promises or microtasks.
  - Future crash-resumable workflows alongside [durable-outbox.md](durable-outbox.md) by replaying persisted `Op`
    journals through the same generator.

---

## 7. Migration Plan (When Triggered)

1. **Kernel & types (`src/types.ts`, `src/kernel.ts`):** implement the `Op<T>` / `KernelOp` protocol and coroutine
   interpreter loop (`step`, `ask`, `io`, `take`, `sleep`, `race`, `all`, `timeout`, `stream`, `go`); delete
   `outside()`, `Cancelled`, and `later()`.
2. **Testing & DPOR (`src/testing.ts`, `checks/`):** model every blocking `Op` and `race` interleaving directly on
   `@apackdev/orderings`; add mutation-tested specs for run-to-suspension, `gen.return()` unwind, `yield-in-finally`
   defects, detached `io` absorption, and `stream` backpressure.
3. **Graph & inspector (`src/graph.ts`, `src/inspect.ts`):** replace the 4-state `async`-wait analyzer with floating
   `Op` detection, `run` phase/transition extraction, and `inFlight()` `Op`-tree reporting.
4. **Call-site migration (`monorepo`):** rewrite the remaining non-declarative `run` bodies (~7 sites after `arms`
   and `loads` migrations, including Brain's step executor via `s.stream`) and async `answers` handlers in one
   clean cutover (no dual-mode compatibility shim).

---

## 8. What Would Make This Worth Starting

Start this plan when **any** of the following holds:

1. **Resumable / multi-step brain flows:** porting Brain flows that combine sequential steps, mid-flow atomic DB
   checkpoints, callback streams, human-in-the-loop `take('APPROVE')` waits, timeouts, or step-by-step replay.
2. **Recurring `run` friction:** 3+ real workflows in `apack` or packs either shredding linear steps into artificial
   states with `| null` fields + self-`tell` events, or working around `outside()` / `Cancelled` / push callbacks.
3. **Pre-1.0 public pack API freeze:** before publishing `@apackdev/state` 1.0 for third-party community packs, so
   external pack authors learn one permanent, compile-time-safe `run` model instead of `outside()` + `Cancelled`.
