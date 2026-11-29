# Nested work scopes and generator-based work

Status: superseded, 2026-11-28.

- **Nested scopes & first-class `async run`:** promoted to the active architectural plan in
  [docs/planned/async-run-excellence.md](../planned/async-run-excellence.md). That plan delivers structured
  concurrency (`s.race`, `s.all`, `s.timeout`, `s.retry`), backpressured `s.stream()`, synchronous atomic
  `s.step()`, synchronous LIFO `s.defer()`, and Never-Settle cancellation (deleting `Cancelled` and `outside()`)
  **entirely inside idiomatic JavaScript `async/await`**.
- **Generator-based work (`function*` + `yield*`):** **declined** (left to forks).

## Why generators (`function*` + `yield*`) are declined

A kernel-stepped generator interpreter (`function* run(s)` over branded `Op<T>` descriptors) can prevent bare
`Promise` awaits at compile time and unwind via `gen.return()`, **but it crosses an unacceptable DevEx boundary for
`@apackdev/state`**:

- Idiomatic TypeScript `async/await` is a hard requirement for contributors, pack authors, and generated code.
  Forcing `function*` and `yield*` breaks standard JS muscle memory and ecosystem familiarity.
- Nearly all of the algorithmic guarantees generators offer can be achieved **inside pure `async/await`** via:
  1. **Never-Settle cancellation + synchronous LIFO `s.defer()`** — makes swallowing cancellation in `try/catch`,
     `.catch()`, `Promise.allSettled()`, and `Promise.any()` structurally impossible and deletes `Cancelled` (with
     GC-reclaimable suspended frames).
  2. **Synchronous atomic `s.step(label, fn)`** — closes the missed-event microtask gap before `await s.take(...)` /
     `await s.race(...)`.
  3. **Cold-thenable `Work<T>` (`PromiseLike<T>`)** — gives direct `await` ergonomics for single waits alongside
     branch-scoped `s.race`, concurrency-capped `s.all`, `s.timeout`, and `s.retry`.
  4. **3-rule IDE lint (`@apackdev/state/lint`) + `StateGraph` phase extraction** — catches bare `await`, floating
     `Work<T>`, and `finally`-around-`await` live in the editor while making `run` phases and exits statically visible.

Forks that want a pure generator/algebraic-effect runtime are free to build one, but `@apackdev/state` commits to
pushing native `async/await` to its theoretical limit. See
[docs/planned/async-run-excellence.md](../planned/async-run-excellence.md) for the full design.
