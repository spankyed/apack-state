# Per-Handle Fault Containment & Graceful Drain

Status: planned, 2026-11-28. Priority: P3.

## Problem

Modular applications and plugin hosts (such as `apack` dynamically loading, reloading, and uninstalling third-party /
community packs) run independent feature modules inside a shared backend `system()`. Two system-wide behaviors in
`src/kernel.ts` become host-stability risks once untrusted or buggy modules share a `system()`:

1. **System-wide runaway circuit breaker (`host.limit`):** Today `steps` and `spent` are global to the entire
   `system()`. A single buggy root state caught in a `raise()` / `loads` loop increments `steps` past `host.limit`,
   sets `spent = true`, and halts **every** state in the system (including unrelated core features and other healthy
   modules).
2. **Abrupt teardown with no per-handle drain:** `sys.stop(handle)` aborts all in-flight work immediately, and
   `sys.idle()` is global across the entire system. Before hot-reloading, disabling, or unloading a module, the host
   has no clean way to wait for *that root handle's* in-flight writes (`calls` / open `answers`) to finish while
   refusing new external work and cancelling standing reads (`loads` / `follows`).

## Goal

Provide **per-root-handle fault containment** (so a runaway or repeatedly failing root state stops only its own
subtree) and **graceful per-handle drain** (`sys.drain(handle)`) for clean module hot-reload and teardown.

## Proposed Design

### 1. Per-root-handle step budget & fault isolation (`src/kernel.ts`)

Add an optional `rootLimit?: number` (or per-`start` option `{ limit?: number }`, e.g. `sys.start(ref, state, given, { limit })`):
- Track a step/burst counter per top-level root handle (incremented when a step handles an item belonging to that root
  or any child it started via `starts`, reset once the system returns to idle or across macrotask turns for burst
  runaway detection).
- When a root handle exceeds its own budget:
  - Emit a structured `Defect` (`{ message: "<ref> exceeded its step budget and was stopped", ref }`).
  - Stop **only that root handle and its started subtree** (`end(rootRef)`), turning away any asks waiting on it with
    `unavailable`/`abandoned` — while every other top-level state in the system continues running normally.
- Keep `host.limit` unchanged as the global hard ceiling for test suites and DPOR scenarios.

### 2. Graceful drain (`sys.drain(handle, options?)`)

Add `drain(handle: Handle<...>, options?: { readonly signal?: AbortSignal }): Promise<void>` on `System`:

```ts
// Before hot-reloading or unloading a module:
await sys.drain(moduleHandle, { signal: AbortSignal.timeout(5_000) })
sys.stop(moduleHandle)
```

Semantics of `drain(handle)`:
1. Marks `handle` and its started subtree as **draining**:
   - New external `send()` / `tell()` / `ask()` into the draining subtree are turned away (asks answered
     `unavailable`; events ignored and logged as `ignored`).
   - Standing reads (`follows` and `loads`) and armed timers (`arms`) in the subtree stop immediately so they don't
     keep the subtree alive indefinitely.
   - Already-in-flight **writes** (`calls` and open `answers` being handled by the subtree) are allowed to finish
     naturally.
2. Resolves as soon as all in-flight `calls`, open `answers`, and active `run` work in that subtree have settled.
3. If `options.signal` aborts before draining completes, rejects with `Cancelled` (caller can then fall back to
   immediate `sys.stop(moduleHandle)`).

### 3. Per-handle `idle(handle?)`

Optionally allow `sys.idle(handle)` to query whether a specific top-level handle's subtree has any pending work, asks,
or queued items — useful in both module lifecycle hooks and isolated multi-feature tests.

## Invariants & Edge Cases

- **No leak into other subtrees:** Stopping a runaway root handle must never drop `inside`/`outside` items belonging to
  healthy sibling roots (only turn away items targeting the stopped subtree).
- **Child handles refused:** Just like `sys.stop()`, `sys.drain()` refuses child handles started via `starts` at
  compile time and reports a defect if called on one at runtime.
- **Idempotency:** Calling `drain(handle)` twice on the same handle returns a promise that resolves when the same drain
  completes; calling `drain()` on an already-stopped handle resolves immediately.
- **Database atomicity:** Stopping a runaway root runs after the current step's transaction boundary (or aborts the
  runaway step cleanly via rollback) so persisted rows never diverge from healthy states.

## Verification Plan

- Runtime & DPOR checks in `checks/containment-check.mts`:
  - Runaway `raise()` loop in `featureA` stops `featureA` and its children with a `Defect`, while `featureB` continues
    handling events and asks uninterrupted.
  - `drain(moduleHandle)` cancels standing `loads`/`follows`/`arms`, turns away new external `ask`s as `unavailable`,
    waits for an in-flight `call` and an open `answer` to finish, and resolves immediately once both complete.
  - Aborting `drain(moduleHandle, { signal })` rejects with `Cancelled`, and a subsequent `sys.stop(moduleHandle)` tears
    down cleanly with `sys.idle() === true`.
- Mutation testing: 100% mutant kill on containment and drain branches.

## Open Questions

1. Should a runaway step counter reset on every idle boundary (catching tight infinite loops in long-lived sessions,
   where a healthy module will easily take >10,000 steps over a week)? Yes — a **per-burst** budget (number of
   consecutive steps without reaching quiescence, or steps within one synchronous `pump()` drain) distinguishes an
   infinite loop from a long-running healthy module.
2. Should `drain()` wait for `run` bodies or abort them immediately? Waiting for in-flight `calls` + `answers` while
   aborting standing `loads`/`follows`/`arms` is unambiguous; for `run`, aborting on `drain` (since `run` is
   state-lifetime work, not an imperative write) is cleaner and avoids hanging on infinite `run` loops.
