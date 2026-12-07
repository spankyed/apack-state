# Deferred patterns

Patterns left out of [the plan](../plan.md) **for now** — each waiting on a concrete call site, consumer, or upstream
prerequisite before it is worth building. Distinct from [`docs/wont-do/`](../wont-do/) (explicitly declined on
architectural principle) and [`docs/planned/`](../planned/) (approved next-up work).

| Document | Deferred capability | Trigger to start |
|---|---|---|
| [durable-outbox.md](durable-outbox.md) | Disk-backed transactional outbox for step sayings | Resumable brain flows that survive app quit/crash |
| [nested-scopes.md](nested-scopes.md) | Nested work scopes (`race`, `all`, `timeout`, `retry`, `stream` — designed in [`../planned/run-combinators.md`](../planned/run-combinators.md)) | 3+ real `apack` call sites needing sub-scope cancellation (`outside`/`defer` are already built) |
| [one-store-for-data.md](one-store-for-data.md) | Unified memory/DB-backed `data` interface | Multiple backend features duplicating `data` + `elmdb` views for shared multi-window state |
| [phases.md](phases.md) | Declared work with several phases (`phases: [{ work, done }, …]`), run by the kernel, in place of work that asks its own state | A straight-line operation of two or more works with an asker waiting for its end, that is not better written as states |
| [restore-postpone-and-timers.md](restore-postpone-and-timers.md) | Kept-state `restore()` + Standard Schema boundary validation; Erlang `postpone`; timer-only states without `failed`; `loads`/`follows` `{ debounce }`; `fromEvents` state coverage | Resumable flows (`restore`); 2–3 real `pending: Event[]` buffer sites (`postpone`); recurring dummy `failed` timer states; 2–3 real `debouncedQuery` + `arms` sites (`debounce`); deeper multi-system fuzzing |
| [step-replay-on-write-conflict.md](step-replay-on-write-conflict.md) | Rolling back and replaying a step when a database `transact` throws `WRITE_CONFLICT` (plus the 2026-12-04 cross-process and in-process writer census) | A process other than the running app writing rows a system's steps read while the app runs |
| [vue-devtools.md](vue-devtools.md) | Vue DevTools plugin (timeline + state inspector over `StepLog` / `snapshot`) | App surfaces running on the kernel and actively debugged in Vue DevTools |
| [wall-deadlines.md](wall-deadlines.md) | Wall-clock `scope.until(wallTime)` & derived due times (beside `@apackdev/clock`) | Real calendar-deadline caller needing wake-aware wall-clock timers |
