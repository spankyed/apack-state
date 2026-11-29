# `async run`: `outside` given its signal, and `defer`

Status: planned, 2026-11-28. Priority: P1.

Two small changes to the work scope that `run` and an ask's handler are given. Combinators (`race`, `all`, `timeout`,
`retry`, `stream`) are a plan of their own, [run-combinators.md](run-combinators.md), which waits on call sites.

## Problem

1. **The signal is easy to leave out.** `outside(promise)` ends the wait when the work's owner goes, but the promise
   was made before `outside` saw it, so the signal reaches the outside work only if the caller passed it by hand.
   Forgetting it is silent: the state is left, the work stops waiting, and the request it made goes on.
2. **Cleanup has no place tied to the work.** `onExit(release)` runs when the state is left, which is the state's
   lifetime and not the work's: a lock or a handle taken for the length of `run` is held after `run` ends, for as long
   as the state stays. A `finally` around a wait runs when the `Cancelled` is thrown there, which is a microtask after
   the leaving step, so after the next state's `enter`; a next state that takes the same resource races it.

## Design

### 1. `outside((signal) => ...)`

One form, in place of `outside(promise)`:

```ts
outside<T>(work: (signal: AbortSignal) => T | PromiseLike<T>): Promise<Awaited<T>>
```

- `work` is called at once with a signal that aborts when the work's owner goes: the state is left, whoever asked goes,
  or the work ends. A promise already made is `outside(() => restore.ready)`.
- Everything else is as `outside` is today ([guarantees](../guarantees.md), Cancellation and `onExit`): what the work
  ends with is given on the system's next turn, a wait whose owner has gone ends with `Cancelled`, and what the work
  ends with after that is taken and dropped, a failure traced.
- What `work` throws, at once or by rejecting, is thrown where `outside` is awaited, and so reaches `failed` unless it
  is caught. A synchronous throw does not escape the call to `outside`.
- The graph check reads it as it reads `outside` now: a wait of the scope's. Its fix message becomes `wait for it with
  outside((signal) => ...)`.

### 2. `defer(release)`

```ts
defer(release: () => void): () => void
```

- `release` runs once, at whichever comes first: the work ends (`run` returns or throws, an ask's handler answers or
  refuses), or its owner goes. On a leaving it runs in the leaving step, before the next state's `enter`.
- Releases run last-registered first, alongside `onExit`'s, each on its own so that one that throws is a defect and
  the rest still run.
- What it returns takes `release` back, for a resource let go by hand before the work ends.
- `onExit` stays what it is: what the state holds. `defer` is what the work holds.

## What this does not change

- **`Cancelled` stays.** A wait whose owner has gone ends with `Cancelled`, `finally` runs, and the kernel discards it
  at the top of `run`. Never settling it instead was tried first and is recorded in [the plan](../plan.md), under the
  decision that an ask whose asker has gone throws `Cancelled`: a promise that never settles skips every `finally` after
  it, including those in helpers and libraries no check reads, and `Promise.all` over it hangs.
- **No `take(event)` and no `update()` in `run`**, for the reasons in
  [nested-scopes-and-generators.md](../deferred/nested-scopes-and-generators.md). A linear pipeline that shows its
  phases is local `work` with `progress` ([local-work-streaming-and-policies.md](local-work-streaming-and-policies.md)).

## Call sites

- **`outside((signal) => ...)`:** every `outside` in apack once its pin moves: entity opening and `unreachable` until
  they are local `work`, the terminal's `awaitRestore` at its 8 callers (`outside(() => restore.ready)`), and the
  terminal's `initializing`, whose unguarded `endUnclaimedKept()` the graph check reports.
- **`defer`:** not yet named. It is built when a site in apack takes something for the length of some work and
  releases it in a `finally`, or holds it past the work's end through `onExit`.

## Verification

- `checks/outside-check.mts`: the signal aborts for each of the three ways the owner goes and when the work ends; a
  synchronous throw from `work` is thrown where awaited; what ends after the owner has gone is dropped and traced, under
  every ordering.
- `defer`: runs in the leaving step before the next state's `enter`, once, on either end; last-registered first with
  `onExit`; taken back by what it returns; a throwing release is a defect and the rest run.
- `checks/graph-check.mts`: the new form is a wait of the scope's, and the fix message names it.
- Every new kernel line killed by Stryker, or listed in `mutants.allowed.json` with why.
