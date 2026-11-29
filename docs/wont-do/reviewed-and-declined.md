# Reviewed and declined patterns

Status: will not do, 2026-11-25. Patterns reviewed from XState v6, Zag.js v1, and earlier PRs and declined outright
rather than deferred. Recorded here so they are not re-proposed without new evidence. They are left out of
[the plan](../plan.md) on purpose.

- **Typed `trigger` proxy (`actor.trigger.EVENT()` from XState v6 / `@xstate/store`):** Poor fit for dotted event
  names used across `apack` (e.g. `'commit.STAGE_FILE'`).
- **Parallel regions and history states (XState v6 / SCXML):** Already declined in [the plan](../plan.md); separate
  states plus atomic steps handle concurrency without region-interaction complexity.
- **`always` eventless transitions and `final`/`output` (XState v6):** Plain JS handlers compute targets directly;
  standing reactions belong in `starts`/`follows`/`loads`; child completion already uses `report(event)`.
- **Mutable non-reactive `refs` and `watch`/`track` (Zag.js v1):** Mutable `refs` break frozen-value/rollback
  guarantees (`run()` closures + `onExit(release)` / `defer(release)` hold handles instead); declarative `from`/`each`
  replace `watch`.
- **`reenter: true` (XState v6):** Unnecessary because `{ data }` updates in place while `{ at }` always enters the
  target state afresh.
- **Standalone `peersFor<Net>()` curried helper (PR #63):** Declined to avoid `xxxFor<Net>()` export sprawl;
  replaced by optionally generic `system<N extends Net = Net>(host)` (PR #70), which types `sys.peer(name, peer)`
  directly with zero new runtime exports.
- **Runtime `(ref, askName)` membership banning for ask cycles (PR #64):** Declined because `answers` handlers are
  concurrent and reentrant rather than per-`(ref, askName)` mutexes; `chain.includes(edge)` falsely rejects finite
  recursive asks on different `args`. Replaced by `MAX_ASK_DEPTH = 64` with repeating cycle-slice reporting (PR #71),
  matching `RUNAWAY` and Erlang/Orleans/gRPC precedent.
