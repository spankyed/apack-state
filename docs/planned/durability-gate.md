# Durability Output Gate

Status: approved design, not built (2026-12-06). Waits on `elmdb` v3 (`spankyed/elmdb#299`, `hardwood` storage cutover)
exposing `transactWithReceipt` and `durable(seq)` / `waitDurable(seq)` to JavaScript.

When built, move this document's design into [design.md](../design.md) and [plan.md](../plan.md) in the same PR.

## Problem

Under `elmdb` v2, a synchronous commit that fails its post-commit sync throws `NOT_DURABLE` **after** the commit has
been applied and its change set delivered to watches (`elmdb/docs/architecture/engine.md`, durability). Because the
kernel only sees an exception thrown out of `host.transact`, it cannot tell whether the database rolled back before
commit or committed and then failed durability. Today's `lost` path therefore has to tell callers that the database
outcome is unknown and warns them not to retry as though refused (`src/kernel.ts`, [plan.md](../plan.md) Rows rule 8).

## Upstream Primitive (`elmdb` v3 on `hardwood`)

Under `elmdb` v3 on `hardwood` (`elmdb/docs/v3/api-decisions.md` §2 & §11, `elmdb/docs/v3/seam.md` §2):

- Every commit returns its monotonic commit sequence `seq` (or `null` when a unit wrote nothing or rolled back all
  writes) via `engine.transactWithReceipt(fn, opts)` → `{ value, seq, durable }`.
- `admin.durable(seq)` / `admin.waitDurable(seq)` answers one of three settled/pending states backed by `hardwood`'s
  `Db::durable(seq)` and `Db::wait_durable(seq)`: **`durable`**, **`lost`**, or **`not yet`** (with `waitDurable(seq)`
  always resolving to a settled `'durable' | 'lost'`).
- Durability is strictly prefix-monotonic: recovery always opens to the durable prefix, so a `lost` commit takes every
  later commit with it.

Therefore durability across the whole database collapses to **one watermark `D`** that moves monotonically forward, or a
single **`lost` from sequence `L`** (meaning every commit with `seq >= L` is gone).

## Design

### 1. Rule 6's "kept" becomes durable

- **`transact` never waits for disk sync and never throws after a commit:** the host wires `transactWithReceipt`
  **without** `waitDurable: true`.
- **Separate execution plane vs external observation plane (`latest` vs `committed`):** `latest` tracks the committed
  head for pipelined execution, `diffRestarted`, and `host.invariants`, while `committed` (backing `sys.read()` and
  `sys.snapshot()`), subscribers, answers, outgoing sends, own-work launches (`calls`, `loads`, timers), and `StepLog`
  advance strictly in FIFO order inside `entry.release()` — so a subscriber (including `src/mirror.ts`) notified of an
  earlier durable step never observes speculative state from a later un-synced or lost step.
- **2-variant FIFO queue (`step` + `lost-tail`) with explicit `{ commitSeq, readSeq }`:**
  - Every `'step'` entry keeps its own `commitSeq: number | null` and `readSeq: number` with no cross-epoch arithmetic
    or watermark cache. Release waits until every earlier entry has released and `probeDurable(commitSeq ?? readSeq)` is
    `'durable'` (with `0` treated as `'durable'` and any throw from `durable()` caught cleanly as an unknown failure).
  - Backward-scan target selection (`pickWaitTarget`) coalesces single-epoch queues onto the tail in O(1) while skipping
    already-settled tail entries across epochs with zero wasted `waitDurable` calls.
  - When a later step throws pre-commit (`WRITE_CONFLICT`) while earlier commits are held in `gated`, its stop flush and
    `StepLog` append as a `'lost-tail'` entry behind them so `StepLog.number` stays strictly monotonic (`1, 2, ...`) and
    subscribers never receive phantom updates after stop.
  - When stopping on a lost head or durability error, each dropped `'step'` entry is worded truthfully: zero-write steps
    (`commitSeq === null`) report that nothing in the database was changed; writing steps ask `probeDurable(commitSeq)`
    and report `'lost'` (nothing left), `'durable'` (rows were kept; must not retry), or unknown (`'not_yet'` / error).
  - Whole-system `sys.stop()` acts as an immediate kill-switch: it releases any already-durable prefix, drops remaining
    unsettled entries truthfully without waiting on a hung disk, clears `committed`, notifies subscribers of all removed
    refs, and returns to rest immediately.
- **One wait per group sync, not per step:** while queued entries exist, the kernel awaits durability once on the newest
  pending `seq` (or listens to the frontier signal), coalescing arbitrarily many steps into one wait per group sync.
- **Pipelined execution (Cloudflare Durable Objects output gate):** subsequent steps keep running while syncs are
  pending, reading and writing against the database's latest committed head. States run ahead of `D`, **never** ahead of
  the rows, and nothing externally observable leaves until `D` passes the step's `seq`.

### 2. Definite `lost` semantics (Rule 8 becomes literally true)

With the gate in place, `status: 'lost'` splits cleanly into two definite causes — no "unknown outcome" ambiguity:

1. **Refused before commit (`transact` threw pre-commit):** e.g., `WRITE_CONFLICT`, `DATA_REPLACED`, or a disk/write
   error before commit. Nothing changed in the database; `src/kernel.ts`'s ask refusal can accurately state that nothing
   was changed again.
2. **`durable(seq)` answered `lost` from `L`:** the commit was made in memory/journal and is now definitively gone
   (along with every commit `>= L`); nothing for `seq >= L` had left the kernel; the system stops.

Rule 8 ("Nothing has left yet") becomes literally true for kernel outputs.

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

## Call Sites Affected When Built

### `@apackdev/state`
- `src/kernel.ts`: `system(host)` host option (durability signal alongside `transact`), `seq`-keyed leaving queue
  released at `D` (O(1) amortized, one wait per sync), and definite pre-commit vs. durability-`lost` refusal/defect
  wording.
- `checks/store.mts`: add a schedule-controlled durability frontier (`D` / `L`) to `memory()` so checks run without
  `elmdb`.
- `checks/store-elmdb.mts`: switch from `engine.transact` to `engine.transactWithReceipt` + `admin.waitDurable` /
  `admin.durable`; remove any v2 `NOT_DURABLE` test workaround once v3 replaces it.
- `checks/rows-check.mts`: the commit-then-throw case becomes commit-then-lost with the same assertions, plus new
  ordering checks below.
- `docs/design.md` & `docs/plan.md` (Rows rules 6, 7, 8): fold this doc in and delete `docs/planned/durability-gate.md`.

### `elmdb` (`spankyed/elmdb`)
- `packages/ears/src/engine.ts` (`transactWithReceipt`, `admin.durable`, `admin.waitDurable`) and
  `packages/ears/src/database.ts` (`transactWithReceipt`, `durable`, `waitDurable`): expose receipt `{ value, seq, durable }`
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

## Verification Plan (When Built)

Run under `@apackdev/orderings` across all interleavings of `D` advancing by any amount at any point, `lost` occurring
at any `L`, and a sync failing mid-step (exhaustive where feasible, seeded otherwise, with failures naming their seed).
Hold two properties:

1. **Output gate:** nothing belonging to a step with `seq > D` ever left (no answer, send, progress, or subscriber
   notification).
2. **Restart consistency:** after a lost commit at `L`, a system started again has states equal to what the database
   rows hold (the durable prefix `< L`).
