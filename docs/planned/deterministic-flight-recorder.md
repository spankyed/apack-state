# Deterministic Flight Recorder & Replayable Bug Bundles

Status: planned, 2026-11-28. Priority: P3. Depends on: PR `#69` (`@apackdev/state/inspect`) and injected `Clock`.

## Problem

`@apackdev/state` already has every deterministic building block:
- Pure, synchronous, transactional handlers (`transact`).
- Injected `Clock` (`StepLog.now` stamped on every step).
- Structured `StepLog`, `Defect`, and `ExportedTrace` (PR `#69`).
- Deterministic scheduling (`@apackdev/orderings` + `explore()`).

Yet there is still a gap between **live failures** and **reproducible tests**:
- `ExportedTrace` is strictly payload-free (great for production telemetry and causal graphs), so it shows *what
  happened*, not *the exact inputs* needed to re-execute the run.
- When a subtle bug occurs in a dev session or user bug report, developers and AI agents still have to manually
  reconstruct a vitest scenario from prose logs.

## Goal

Build an opt-in **flight recorder** (`@apackdev/state/inspect` or `@apackdev/state/testing`) for dev and bug-capture
modes that records the **external boundary** of a system into a compact, JSON-serializable bundle that can be:
1. **Replayed deterministically** step-for-step against the real state definitions in a unit test (`replayBundle(bundle)`).
2. **Stepped backward/forward** in a DevTools time-travel inspector (by replaying up to step `N`).
3. **Redacted / sanitized** before export so sensitive fields (tokens, secrets, file contents) never leave the user's
   machine unintentionally.

## Proposed Design

### 1. What the boundary needs (and nothing more)

Because handlers are pure and transactional, deterministic replay of a system requires recording **only external
nondeterminism** (bounded ring buffer from the last full snapshot checkpoint):

1. **Checkpoint:** Initial `sys.start(ref, def, given)` calls + periodic frozen snapshots (so a bounded ring buffer of
   the last `N` steps can replay from the nearest checkpoint without recording from process start).
2. **External inputs:** `sys.send(handle, event)`, `sys.ask(handle, name, args)`, inbound `port.tell` / `port.ask` /
   `port.follow` view updates, and `listen` callbacks.
3. **Clock observations:** `clock.now()` values returned on steps and timer firing order (`clock.after` firing indices).
4. **External async outcomes:** Settlement values/errors of `outside(promise)` and local `work` (PR `#99`).

### 2. API sketch

```ts
import { createRecorder, replayRecording } from '@apackdev/state/inspect'

// Opt-in in dev / bug-report mode (never on by default in prod):
const recorder = createRecorder({
  limit: 200,
  redact: (path, value) => (path.endsWith('token') ? '[REDACTED]' : value),
})
const sys = system({ side: 'window', clock: recorder.clock(realClock), ...recorder.hooks('window') })

// On a defect or user "Copy Bug Bundle" click:
const bundle = recorder.export() // JSON-serializable RecordedRun

// In a vitest regression test (or agent repro script):
const result = await replayRecording(bundle, {
  states: { panel: panelState },
})
// Asserts identical StepLog sequence, final snapshot, and reproduces any Defect deterministically.
```

### 3. Privacy & payload safety

- **Explicit opt-in only:** Default `createInspector()` remains 100% payload-free (zero change to PR `#69`'s guarantee).
- **Mandatory redaction hook / allowlist option** for any user-exportable bundle, plus a clear `containsPayloads: true`
  marker on the exported JSON envelope so tooling never confuses a recording with a payload-free `ExportedTrace`.

## Invariants & Edge Cases

- **Determinism verification:** Replaying a recording against the unchanged state definitions must produce the **exact**
  same `StepLog` sequence (`handled`, `changed`, `sent`, `status`) and final `snapshot()`. Any divergence is surfaced as
  a replay mismatch error naming the first divergent step (which immediately detects accidental impure reads like raw
  `Date.now()` or `Math.random()` inside handlers!).
- **Non-serializable values:** Values passed to local `work` or `outside()` (e.g., `AbortSignal`, class instances,
  functions, `Error` subclasses) are serialized via a structured-clone-safe codec with explicit placeholders for
  opaque handles.
- **Database rows (`elmdb`):** For backend systems backed by `elmdb`, checkpoints either pair with an in-memory row
  snapshot (`memory()` store) or replay at the `ViewHost` boundary for window-only captures.

## Verification Plan

- Unit checks in `checks/recorder-check.mts`:
  - Record a multi-step scenario with timers, `loads`, `calls`, `outside()`, and a thrown defect; export JSON; replay
    in a fresh `system()` and verify identical `StepLog` sequence, snapshots, and reproduced `Defect`.
  - Verify redaction transforms sensitive fields before export.
  - Verify an intentionally impure handler (`Math.random()` in `on`) is caught as a replay divergence.
  - Verify ring-buffer checkpointing replays cleanly after evicting early steps.

## Open Questions

1. Start with **window-side** recording first (zero `elmdb` row-checkpoint complexity, covers UI + IPC boundary) before
   extending to backend + `elmdb`? Yes — window-side recording is self-contained and immediately unlocks DevTools
   time-travel and UI bug-repro bundles.
2. Should `replayRecording` also emit a minimal vitest code snippet (e.g., `toTestCode(bundle)`) for coding agents?
   Nice follow-on once the JSON replay engine is solid.
