# Exact Wire Correlation IDs Across `@apackdev/link`

Status: archived (landed 2026-12-04 in `spankyed/apack-link#42` and `#161`). Priority: P1. Depends on: PR `#69` (`@apackdev/state/inspect`) and a coordinated wire
extension in `@apackdev/link` (`spankyed/apack-link#42`).

## Problem

In PR `#69` (`src/inspect.ts`), every causal edge **within** a single system is 100% exact because `StepLog` carries
explicit `id` (for asks/follows) and `since` (for timers/work/listeners).

**Between** systems (window ↔ backend), `Port` and `@apackdev/link` frames carry no sender correlation token. As a
result, `src/inspect.ts` maintains ~150 lines of conservative heuristic matching (`tells`, `asks`, `shouts`, `blind`,
`unsure`, `overflowed`):
- If two windows send the same `(ref, event)` or `(ref, ask)` concurrently, **both** lose their causal edge.
- If a window lags behind two broadcasts of the same name, **both** broadcasts lose their causal edge.
- If a `tell` or `broadcast` is dropped when a link closes, the inspector cannot distinguish "dropped" from "still in
  flight" and can leave a pool permanently blind.
- `clear()` must preserve per-name blind counts and broadcast cursors rather than resetting cleanly.

## Goal

Thread a lightweight, optional, payload-free **correlation token** through `Port`, `@apackdev/link`, and `StepLog` so
every cross-system `tell`, `ask`, `progress`, `answer`, `broadcast`, and `follow` edge is **100% exact** under
arbitrary concurrency, reconnects, drops, and `clear()` — allowing deletion of the heuristic pool/shout code in
`src/inspect.ts`.

## Proposed Design

### 1. Opaque correlation token (`src/port.ts` & `@apackdev/link`)

Define a minimal, payload-free origin tag:

```ts
/** Opaque correlation tag emitted on outbound port calls when a system has a `log` hook. */
export interface WireOrigin {
  /** Monotonic per-process or per-system opaque sender token (never user payload). */
  readonly from: string
  /** Step number in the sender system that emitted this message. */
  readonly step: number
  /** Sender's local operation id, when this message starts or updates an ask/follow. */
  readonly opId?: number
}
```

Add an optional trailing `origin?: WireOrigin` parameter to `Port.tell`, `Port.ask`, and `Port.follow` (and carry it on
`@apackdev/link`'s `tell` / `ask` / `follow` wire frames). When no `log` hook is attached on the sender, `origin` is
omitted (`undefined`) for zero serialization overhead in uninspected runs.

### 2. Kernel emission & recording (`src/kernel.ts`)

- Each `system()` instance gets a unique opaque `systemId` (or uses an optional `host.id` / monotonic counter).
- When `host.log` is present:
  - Outbound `tell`, `broadcast`, `ask`, `follow` attach `origin = { from: systemId, step: currentStep, opId }`.
  - Inbound `port.tell` / `port.ask` / `port.follow` stamp `Handled.origin?: WireOrigin` (replacing or augmenting
    `Handled.across`), and `StepLog` exposes `systemId?: string` (or `inspector.hooks()` captures it on first step).
- Because `origin` carries only `(from, step, opId)`, `StepLog` remains strictly **payload-free**.

### 3. Inspector simplification (`src/inspect.ts`)

- Map `systemId -> systemName` as each hooked system logs its first step.
- When `h.origin` is present on an incoming `event`, `ask`, `answer`, `progress`, or `view`:
  - Resolve `fromSystem = byId.get(h.origin.from)` directly and emit the exact `CausalEdge` with `fromStep: h.origin.step`
    and `opId: h.origin.opId`.
- **Delete** `Pool`, `Channel`, `Shouts`, `tells`, `asks`, `shouts`, `shoutsOverflowed`, `leave()`, `arrive()`,
  `shoutsOf()`, `hear()`, and `blindShouts()` from `src/inspect.ts`.
- `clear()` becomes a clean reset with zero residual channel state.

## Invariants & Edge Cases

- **Payload-free contract preserved:** `WireOrigin` contains only structural identifiers (`from`, `step`, `opId`), never
  event fields, ask arguments, or answers.
- **Uninspected peer / partial hooking:** If `h.origin.from` is not in `byId` (an unhooked system sent the message),
  no edge is emitted — still 100% sound (never a wrong edge).
- **Duplicate `hooks(name)` names:** Each `system()` instance has its own `systemId`, so two systems hooked under
  `'window'` (`'window'` and `'window (2)'`) map cleanly to distinct `fromSystem` names without ambiguity.
- **Multi-window concurrent sends & broadcast lag:** Two windows telling `'notes'` `'PING'` at the same time each carry
  their own `{ from, step }`, so both get exact edges regardless of arrival order.
- **Backward compatibility:** `apack-state` and `apack-link` are pre-launch siblings; update both contracts outright in
  lockstep and bump the pinned `@apackdev/link` tarball in `package.json`.

## Verification Plan

- Update `apack-link` wire tests to verify `origin` round-trips across `tell`, `ask`, `follow`, and disconnects without
  altering view-hold ordering.
- Update `checks/inspect-edges-check.mts`:
  - Two windows concurrently sending the same tell/ask **both** receive exact edges (replacing the old blinding test).
  - A lagging window receiving 3 queued broadcasts receives exact edges for all 3.
  - `clear()` followed by in-flight arrivals produces no stale edge pointing into pre-clear retained `edges`, and fresh
    post-clear sends recover immediately with zero retained maps.
- Mutation testing: `src/inspect.ts` shrinks by ~150 lines with 0 unlisted survivors.

## Open Questions

1. Should `systemId` be assigned lazily inside `system()` (e.g., `s1`, `s2` per JS realm + random prefix across
   processes/Electron IPC so backend and renderer processes never collide)? Yes — a short per-process nonce + counter
   guarantees cross-process uniqueness over Electron IPC without needing `node:crypto` (works in browsers via
   `Math.random()` / `crypto.getRandomValues()`).
