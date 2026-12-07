# Durability Output Gate

Status: kernel prototype implemented (`src/kernel.ts`, `checks/store.mts`, `checks/durability-gate-check.mts`). Remaining
work waits on `elmdb` v3 (`spankyed/elmdb#299`, `hardwood` storage cutover) exposing `transactWithReceipt` and
`durable(seq)` / `waitDurable(seq)` to JavaScript for `checks/store-elmdb.mts` and `apack`.

Once wired to real `elmdb` v3, fold this document into [design.md](../design.md) and [plan.md](../plan.md) and remove
this file.

## Problem

Under `elmdb` v2, a synchronous commit that fails its post-commit sync throws `NOT_DURABLE` **after** the commit has
been applied and its change set delivered to watches (`elmdb/docs/architecture/engine.md`, durability). Because the
kernel only sees an exception thrown out of `host.transact`, it cannot tell whether the database rolled back before
commit or committed and then failed durability. Under plain sync `transact`, the `lost` path therefore has to tell
callers that the database outcome is unknown (`lostReason: 'unknown'`) and warns them not to retry as though refused
(`src/kernel.ts`, [plan.md](../plan.md) Rows rule 8).

## Upstream Primitive (`elmdb` v3 on `hardwood`)

Under `elmdb` v3 on `hardwood` (`elmdb/docs/v3/api-decisions.md` §2 & §11, `elmdb/docs/v3/seam.md` §2):

- Every commit returns `{ value, seq, readSeq }` via `transactWithReceipt(fn)`: `seq` is the commit's sequence number
  (`null` when a unit wrote nothing or rolled back all writes) and `readSeq` is the snapshot sequence observed when the
  outer unit opened (so a zero-write step reading another process's un-synced commit still waits on `readSeq`).
- `durable(seq)` / `waitDurable(seq)` answers `'durable'`, `'lost'`, or `'not_yet'` (with `waitDurable(seq)` resolving
  to `'durable' | 'lost'`, or rejecting when the sync wait itself fails).
- Recovery may open a new epoch `(epoch << 32) | place` where a later-epoch commit becomes `'durable'` while an
  earlier-epoch commit is `'lost'`. Therefore the kernel does **not** collapse durability into one scalar watermark
  cache; it checks `probeDurable(entry.commitSeq ?? entry.readSeq)` directly for each entry.

## Design

### 1. Rule 6's "kept" becomes durable

- **`transact` never waits for disk sync and never throws after a commit:** the host wires `transactWithReceipt`
  **without** `waitDurable: true`.
- **Separate execution plane vs external observation plane (`latest` vs `committed`):** `latest` tracks the committed
  head for pipelined execution, `diffRestarted`, and `host.invariants`, while `committed` (backing `sys.read()` and
  `sys.snapshot()`), subscribers, answers, outgoing sends, own-work launches (`calls`, `loads`, timers), and `StepLog`
  advance strictly in FIFO order inside `entry.release()` — so a caller, `afterTransact`, or subscriber (including
  `src/mirror.ts`) never observes speculative state from an un-synced or lost step.
- **2-variant FIFO queue (`step` + `lost-tail`) with explicit `{ commitSeq, readSeq }`:**
  - Every `'step'` entry keeps its own `commitSeq: number | null` and `readSeq: number` with no cross-epoch arithmetic
    or watermark cache. Release waits until every earlier entry has released and `probeDurable(commitSeq ?? readSeq)` is
    `'durable'` (with `0` treated as `'durable'` and any throw from `durable()` caught cleanly as an unknown failure).
  - Backward-scan target selection (`pickWaitTarget`) coalesces single-epoch queues onto the tail in O(1) while skipping
    already-settled tail entries across epochs with zero wasted `waitDurable` calls.
  - When a later step throws pre-commit (`WRITE_CONFLICT`) while earlier commits are held in `gated`, its own refused
    answers, `turnAway`s, stop flush, and `StepLog` append as a `'lost-tail'` entry behind them so answers, subscribers,
    and `StepLog.number` stay strictly in step order (`1, 2, ...`).
  - Whole-system `sys.stop()` acts as an immediate kill-switch (`flushStopAllGate`): it releases any already-durable
    prefix, reports a defect and marks the system broken if any probe observes `'lost'` or throws, drops remaining
    unsettled entries with truthful stop-vs-failure wording (`'stopped-unconfirmed'` / `'stopped-read'` when nothing
    failed), clears `committed`, notifies subscribers of all removed refs, and returns to rest immediately.
- **One wait per group sync, not per step:** while queued entries exist, the kernel awaits durability once on the target
  returned by `pickWaitTarget()`, coalescing arbitrarily many steps into one wait per group sync.
- **Pipelined execution (Cloudflare Durable Objects output gate):** subsequent steps keep running while syncs are
  pending, reading and writing against the database's latest committed head. States run ahead of durability, **never**
  ahead of the rows, and nothing externally observable leaves until the step's sync confirms `'durable'`.

### 2. Explicit `StepLog.lostReason` outcomes

Under the durability gate, `status: 'lost'` distinguishes each concrete outcome via `StepLog.lostReason` and matching
ask refusal wording:

1. **`'pre-commit'`** — outer `transact` threw before commit (e.g., `WRITE_CONFLICT`); nothing in the database changed.
2. **`'durability-lost'`** — `durable(commitSeq)` answered `'lost'`; nothing from this step had left.
3. **`'kept-stopped'`** — `durable(commitSeq)` answered `'durable'`, so its rows were kept, while an earlier entry did
   not release before shutdown (must not be retried as though refused).
4. **`'read-stopped'`** — zero-write step (`commitSeq === null`) dropped because an earlier commit failed durability;
   nothing left and nothing in the database changed.
5. **`'stopped-unconfirmed'`** — writing step dropped by plain `sys.stop()` while still `'not_yet'` durable; nothing
   failed, and whether its rows were kept is unknown (must not be retried as though refused).
6. **`'stopped-read'`** — zero-write step dropped by plain `sys.stop()` while an earlier commit was still `'not_yet'`
   durable; nothing failed, nothing left, and nothing in the database changed.
7. **`'unknown'`** — outer plain sync `transact` threw, `waitDurable` rejected/threw, `durable()` threw, or a writing
   commit was still `'not_yet'` when a durability failure stopped the system; whether its rows were kept is unknown.

Rule 8 ("Nothing has left yet") holds for all kernel outputs: nothing leaves ahead of durability confirmation.

### 3. Host integration (zero-export bias, indivisible seam)

Expose the durability signal through an existing `system(host)` option — as one **indivisible** storage shape rather
than separate optional callbacks that a host could half-wire, and with no new top-level export from `@apackdev/state`.
A host either supplies a plain synchronous `transact` (simple / in-memory stores) or the receipt+frontier pair together
(TypeScript rejects wiring `transactWithReceipt` without `waitDurable`, or vice versa):
- the step's commit `seq: number | null` (from `transactWithReceipt`, called without `waitDurable`);
- a frontier wait/query over `durable(seq)` / `waitDurable(seq)`.

## Decisions Recorded

### 1. Views over the link stay on committed head (Rule 7) — **Decided (Option B)**

Under `elmdb` v3, watches stay on the newest commit, and only step output (answers, outgoing sends, progress, and
subscriber word) waits for the durability watermark `D`:

- **Why:** gating views on `D` (Option A) would delay every UI echo behind a group sync. Keeping views on committed
  head (Option B) means a window may briefly show a commit that is later `lost`, which only happens after a failed
  sync — and the system stops then anyway (and recovery restores the durable prefix).
- **Rule 7 still holds:** answers wait for `D` and views already reflect the commit before `D` passes, so a window
  never receives a confirming answer before its views show the step's rows.
- **`elmdb` impact:** `packages/ears/src/watch.ts` and `apack-host/src/views/index.ts` need **no change**.
- **Rule 7 sentence to add in [plan.md](../plan.md) when built:** *"Views run on the newest commit while step output
  waits for the durability watermark `D`, so a window may briefly show a commit whose sync is later `lost` (at which
  point the system stops and no answer, send, or subscriber word for that commit ever left)."*

### 2. Latency and throughput cost

- **Answer latency:** each writing step's answer waits for the next group sync (the same latency already paid by
  synchronous durable commits, without blocking subsequent steps behind it).
- **Throughput:** unchanged — steps continue pipelining on the writer while prior syncs flush in the background, and
  only one wait is outstanding per group sync.

## Relationship to Deferred & Planned Work

- **Transactional outbox ([../deferred/durable-outbox.md](../deferred/durable-outbox.md)):** the durability gate is an
  **in-memory** output gate for a live process — it guarantees nothing leaves before `D`, and drops unsynced outputs if
  the commit is lost, without writing sayings to disk. A crash *after* `D` passes and *before* an in-memory send
  finishes still loses that send; closing *that* gap belongs to the disk-backed outbox in
  [durable-outbox.md](../deferred/durable-outbox.md), which stays deferred until resumable flows outlive the process.
- **Ceiling not taken now (in-process restart from rows):** on a `lost` commit from `L`, this design still stops the
  whole system rather than attempting to rewind or restart states from the durable rows in-process. Per-root fault
  isolation and graceful reload live in [fault-containment-and-drain.md](fault-containment-and-drain.md); in-process
  state rebuild after a lost durability prefix stays out of scope here.
- **Write-conflict replay ([../deferred/step-replay-on-write-conflict.md](../deferred/step-replay-on-write-conflict.md)):**
  unchanged — `WRITE_CONFLICT` remains a pre-commit refusal that stops the system as `lost` without replaying.

## Status & Remaining Call Sites

### `@apackdev/state`
- **Done (`src/kernel.ts`):** `Transact` durability frontier seam, `latest` vs `committed` snapshot isolation, 2-variant
  FIFO `gated` queue (`step` + `lost-tail`), `probeDurable`, `pickWaitTarget`, `flushStopAllGate`, and explicit
  `StepLog.lostReason` + matching refusal wording.
- **Done (`checks/store.mts`, `checks/durability-gate-check.mts`):** epoch-aware schedule-controlled `memory()`
  durability frontier (`holdDurability`, `advanceDurable`, `loseFrom`, `recoverNewEpoch`, `failWait`) and unit +
  7-mode `@apackdev/orderings` verification suite.
- **Remaining once `spankyed/elmdb#299` lands:**
  - `checks/store-elmdb.mts`: switch from `engine.transact` to `engine.transactWithReceipt` + `admin.waitDurable` /
    `admin.durable`; remove the v2 `NOT_DURABLE` test workaround once v3 replaces it.
  - `checks/rows-check.mts`: convert the commit-then-throw case to commit-then-lost.
  - `docs/design.md` & `docs/plan.md` (Rows rules 6, 7, 8): fold this doc in and delete `docs/planned/durability-gate.md`.

### `elmdb` (`spankyed/elmdb`)
- `packages/ears/src/engine.ts` (`transactWithReceipt`, `admin.durable`, `admin.waitDurable`) and
  `packages/ears/src/database.ts` (`transactWithReceipt`, `durable`, `waitDurable`): expose receipt `{ value, seq, readSeq }`
  and settled durability frontier backed by `hardwood`'s `Db::durable(seq)` / `Db::wait_durable(seq)`.
- `packages/ears/src/watch.ts` (`Watching.caughtUp`): **no change needed** (views stay on committed head under the
  Option B decision above).

### `apack` (`spankyed/monorepo`)
- `packages/apack-host/src/bus/app.ts` (`createAppBus`, currently `transact: (fn) => boundEars().transact(fn)`): switch
  to `boundEars().transactWithReceipt(fn)` (without `waitDurable`) and pass the durability frontier.
- `packages/apack-host/src/bus/bus.ts` (`createBus`, `system({ side: 'backend', transact, ... })`): forward the receipt
  and durability frontier into `@apackdev/state`'s `system(host)`.
- `packages/apack-host/src/views/index.ts` (`createViewHost`, `caughtUp`): **no change needed** (views stay on
  committed head).

## Verification (`checks/durability-gate-check.mts`)

Verified under `@apackdev/orderings` across 7 exhaustive modes (`all-durable`, `lose-at-1`, `lose-at-2`, `fail-wait`,
`cross-epoch`, `pre-commit-conflict`, `kill-stop`) holding 6 invariants per interleaving:

1. **Output & launch gate:** no peer send, own-work launch, or read answer ever leaves ahead of `durable(barrier) === 'durable'`.
2. **Snapshot isolation:** `sys.read()` and `sys.subscribe()` never expose non-durable pipelined state.
3. **Strictly monotonic `StepLog.number`:** step logs emit in exact `1, 2, 3, ...` order (including pre-commit `lost-tail`).
4. **No phantom subscriber updates:** once a stop notification (`undefined`) is delivered, no subscriber fires again.
5. **Truthful per-mode settlement & restart consistency:** durable rows match the released prefix; lost suffixes never
   leave or launch; `all-durable` finishes synced with all answers ok and `sys.idle() === true`; `kill-stop` reports
   zero defects and stop-specific wording (`stopped-unconfirmed` / `stopped-read`).
6. **Clean final shutdown:** `sys.stop()` clears `committed` snapshots synchronously.
