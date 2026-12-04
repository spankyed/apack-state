# Per-State Runtime Invariants

Status: archived (landed 2026-12-04 in `#156`). Priority: P1.

## Problem

Today, `@apackdev/state/testing`'s `explore()` checks that a scenario finishes without throwing and satisfies a final
assertion at the end of each interleaving. That leaves a blind spot: **transient illegal states** that occur mid-run
and are overwritten by a later step pass silently.

In live dev builds, the same class of bug (e.g., `at === 'ready'` while `data.items.length === 0`, `pending.save`
still set after leaving a state, or a derived total drifting from rows) surfaces far away from the step that broke it.

## Goal

Allow any state definition to declare lightweight, pure **invariants** checked automatically after **every committed
step** in dev/test and across **every interleaving** in `explore()`, with zero runtime cost when disabled in
production.

## Proposed Design

### 1. State definition surface (`src/types.ts`)

Add an optional `invariants` table on a state definition (at root or inside any substate; a substate's invariants run
only while that substate is active):

```ts
export const checkout = state<CheckoutShape, CheckoutEvent>()({
  data: { items: [], total: 0 },
  initial: 'editing',
  invariants: {
    'total matches items': ({ data }) =>
      data.total === data.items.reduce((sum, item) => sum + item.price, 0),
  },
  states: {
    editing: {},
    ready: {
      invariants: {
        'ready requires at least one item': ({ data }) => data.items.length > 0,
      },
    },
  },
})
```

Each invariant receives the read-only state value (`Value<R>` scoped at that state, or `{ at, data, pending, armed }`)
and returns `boolean` (or `string | true` to include a custom failure explanation without throwing). Returning `false`
(or a failure string) — or throwing — reports a violation.

### 2. Kernel host opt-in (`src/kernel.ts`)

Add `invariants?: boolean` to `system({ ... })`:
- Defaults to `false` in `system()` so production pays zero per-step overhead.
- Enabled automatically in `checks/checks.mts`, `onSchedule()`, and dev-mode desktop builds.
- Checked **after `commit`** (once `changed` states have settled and rows are kept, right before subscribers fire) only
  for states in `changed`, keeping the cost proportional to the states touched in that step.

### 3. Violation behavior

- **Inside `system()`:** Emits a structured `Defect` (`{ message: "invariant '<name>' failed on <ref> at <at>", ref, step, invariant: "<name>" }`)
  via `host.onDefect` and `host.trace`. Because `Defect.step` matches `StepLog.number`, `inspector.explain(ref)` walks
  directly backward from the breaking step to its root cause.
- **Inside `explore()` / `onSchedule()`:** Fails the current interleaving immediately on the first invariant defect and
  prints the causal trace (via PR #69's inspector) ending right at the violating step — not ten steps later.

## Invariants & Edge Cases

- **Read-only guarantee:** Invariants receive the already-frozen committed snapshot, so mutating `data` inside an
  invariant throws immediately (`WROTE_TO_WHAT_WAS_READ`).
- **No re-entrancy:** Invariants are pure predicates with no `Scope` (cannot `send`, `tell`, `ask`, `call`, or `arm`).
- **Substate scoping:** Walking the active state chain from `root` down to the leaf ensures a substate's invariant runs
  only when that substate is active, never before entry or after exit.
- **Throwing invariant:** Caught via `safely` and reported as a `Defect` with `step` and `error` so it cannot corrupt
  subsequent commit flushes.
- **Zero impact on `StepLog` / production bundles:** When `host.invariants` is falsy, the kernel skips the check
  completely; step numbers, `StepLog`, and DPOR schedule choices are unchanged.

## Verification Plan

- Unit checks in `checks/invariants-check.mts`:
  - Root and substate invariants pass when satisfied, fire `Defect` with matching `step` and `ref` when violated.
  - Substate invariant is skipped when inactive and runs immediately upon entering the substate.
  - Transient violation (broken in step 2, repaired in step 3) is caught at step 2 in both direct runs and `explore()`.
  - `host.invariants: false` (default) never executes invariant functions.
  - Mutating frozen data or throwing inside an invariant produces a `Defect` without breaking commit flush.
- Type tests in `type-tests/invariants.ts`: substate invariants see substate `data`, cannot mutate `data`, and have no
  effect verbs.
- Mutation testing: 100% mutant kill on the new kernel check lines.

## Open Questions

1. Should invariant failures inside a step trigger rollback (`NOT_MADE`) or stay observational (`Defect` after commit)?
   Observational is strongly preferred: turning invariants on/off in dev vs prod must never alter state-machine control
   flow.
2. Should `invariants` also accept a `(value, read)` second helper for cross-child checks (e.g., parent invariant
   checking a started child's snapshot), or stay strictly local to the state's own snapshot in v1? Start local in v1.
