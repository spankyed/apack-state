# Nested work scopes, generator-based work, and declined `run` extensions

Status: updated, 2026-11-28.

- **Structured concurrency in `async run` (`race`, `all`, flattened `timeout`, `retry`, `stream`, `outside((signal) => ...)`, Never-Settle cancellation + `defer`):** promoted to the active architectural plan in
  [docs/planned/async-run-excellence.md](../planned/async-run-excellence.md).
- **Linear multi-step pipelines with UI phases:** handled by `progress` on PR `#99`'s local `work` in
  [docs/planned/local-work-streaming-and-policies.md](../planned/local-work-streaming-and-policies.md).
- **Declined (recorded below so they are not re-proposed without overturning a core invariant):**
  1. **Generator-based work (`function*` + `yield*`)** — left to forks.
  2. **`take(event)` inside `run`** — breaks affordances.
  3. **`update()` / `s.step()` inside `run`** — breaks the single mutation model.

---

## Declined: Generator-based work (`function*` + `yield*`)

A kernel-stepped generator interpreter (`function* run(s)` over branded `Op<T>` descriptors) can prevent bare
`Promise` awaits at compile time and unwind via `gen.return()`, but it crosses a hard DevEx boundary for
`@apackdev/state`:

- Idiomatic TypeScript `async/await` is non-negotiable for contributors, pack authors, and generated code.
- Nearly all of the same guarantees are achievable **inside pure `async/await`** via Never-Settle cancellation +
  synchronous LIFO `defer()`, cold-thenable `Work<T>` (`outside((signal) => ...)`, `race`, `all`, flattened
  `timeout`, `retry`, `stream`), and 3-rule live IDE lint (`@apackdev/state/lint`).

Forks that want a pure generator/algebraic-effect runtime are welcome to build one; `@apackdev/state` commits to
pushing native `async/await` to its limit.

---

## Declined: `take(event)` inside `run`

Parking `run` on `await take('CONFIRM')` hides an interactive waiting state inside imperative code:

- **Breaks [plan.md](../plan.md) item 8 (*Affordances*):** the app and driving agents must be able to answer *"what
  can be done right now?"* strictly from `at` and the recorded graph. If `CONFIRM` is only accepted when `run` happens
  to be parked on line 14, `at` lies about the surface's affordances.
- **Re-introduces event postponement:** deciding what happens when `CONFIRM` arrives before `take('CONFIRM')` is
  reached (or while `run` is awaiting I/O) requires a hidden mailbox—the exact postponement machinery already deferred
  in [restore-postpone-and-timers.md](restore-postpone-and-timers.md).

**Rule:** whenever the set of events a surface accepts changes, that is a state transition (`at`), never an `await`
inside `run`.

---

## Declined: Ad-hoc `update()` / `s.step()` inside `run`

Allowing `run` to mutate `data` and `elmdb` rows directly mid-body creates a second state-mutation channel outside
declared events and handlers:

- Every change to state in `@apackdev/state` has a declared name in `StepLog`, `StateGraph`, and `explore()`.
- Linear multi-step I/O pipelines that want to publish intermediate UI phases (`manifest → downloading → verifying`)
  are expressed cleanly as PR `#99` local `work` with `progress`
  ([local-work-streaming-and-policies.md](../planned/local-work-streaming-and-policies.md)): top-to-bottom `async/await`, lexical
  non-nullable locals, one `AbortSignal`, zero `outside()` wrappers, and atomic `done`.
- When `run` genuinely needs a mid-flight atomic commit, `raise` of a declared `internal` event keeps the step named
  and visible in the graph and step log.
