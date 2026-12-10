# Two Worlds, One Bridge: SSP v0.2 and the Pit-of-Success Platform

Request for comments. Written 2026-12-10 against `master` at `5e1a62d` (through PR #235) and open PRs #236–#240.
Side-by-side before/after TypeScript examples and execution walkthroughs live in
[two-worlds-one-bridge-examples.md](./two-worlds-one-bridge-examples.md).
Evidence labels match [the SSP paper](../paper/state-system-programming.md): **Defined** (required by the core model
or stated contract), **Demonstrated** (reproduced in executable code), **Hypothesized** (awaiting empirical
evaluation), and **Proposed** (new design introduced by this RFC).

**The problem.** The rewritten `apack-state` kernel (`core/`, `reference/`, `host/`) delivers a substantially stronger
execution model than `legacy`: pure transactional steps, explicit ownership and incarnation checks, durability-gated
publication, and dual-kernel differential verification. Yet the surrounding platform—the default data profile, the
store-finalization contract, default defect reporting, runtime and UI locality, held resource capabilities, and
multi-stage async workflows—still leaks that rigor. As a result, ordinary application code can silently corrupt
rolled-back snapshots through a `Map`, diverge from disk on an uncertain commit, miss thrown defects, trigger unrelated
Vue re-renders, or resort to module-level `Map` registries and closure-carrying internal events to get real work done.

**The thesis.** Keep the rewritten kernel and its dual-kernel verification discipline intact, separate the
language-independent **SSP Core** from the **`apack-state` Implementation Profile**, and organize the platform around
one invariant:

> *There are two worlds—the **Managed World** (synchronous, atomic, pure + participating database, snapshot-published)
> and the **External World** (ordinary `async/await` JavaScript + real OS/network handles)—and every crossing between
> them is explicit, incarnation-checked, safe by default, and causally explained.*

| Pillar | What changes | What stays untouched | Target milestone |
|---|---|---|---|
| 1. Safe-by-default data | Readonly collection views (`ReadonlyMap`/`ReadonlySet`), explicit opaque escape hatch, rollback-immutability gate, tree-first draft evaluation | Pure `core/` value freezing & differential parity with `reference/` | Milestone 1 (P0) |
| 2. Complete held resources | In-place `update(handle, nextArgs)` on `holds` + work-only capability borrowing (`use(name)`), revoked automatically on exit | Declarative reconciliation on state entry/exit; pure step handlers stay resource-free | Milestone 2 (P1) |
| 3. Sequential work & named re-entry | Canonical 1-hop `awaits(work, { change?, then, failed? })` + named awaited self-step `await step('NAME', data)` inside `work` | No anonymous `commit(fn)` closures; every state change stays named, pure-data, and graph-visible | Milestone 1–2 (P1) |
| 4. Bulletproof boundaries & locality | Explicit 3-way store finalization (`committed`/`rolled_back`/`uncertain` with fencing), visible default defects, `O(affected)` runtime/host indexes, field-level Vue mirror, publication-aware adapters | `core/` persistent maps, durability gate semantics, bounded `WRITE_CONFLICT` replay (#236) | Milestone 1 & 3 (P0/P1) |
| 5. Causal explainability & Paper v0.2 | First-class `explain()` / causal timeline built on existing causation & durability metadata; Paper v0.2 decoupled from implementation profile and re-pinned to a full workspace benchmark | Strict `Defined`/`Demonstrated`/`Hypothesized` evidence discipline | Milestone 3 (P1/P2) |

---

## 1. Diagnosis: Six Historical Traps and Current Codebase Reality

Interactive state systems repeatedly fail in one of six well-known ways:

1. **Statechart Explosion (Harel / XState).** Forcing every temporary asynchronous phase into a named state turns a
   15-line sequential algorithm into half a dozen synthetic states, synthetic events, and nullable context fields.
2. **Actor Coordination (Erlang / Akka / Orleans).** Conflating state ownership with independent execution and
   publication forces applications to hand-roll sagas, locks, or version protocols just to update two local owners
   atomically.
3. **Async Transactions (naive STM / long DB locks / legacy `outside()`).** Allowing a transactional scope or stale
   closure to span an `await` lets handlers read obsolete state, perform unowned writes, or commit from dead
   incarnations.
4. **Ambient Reactivity (MobX / Signals / React `useEffect`).** Making mutation easy everywhere hides lifetimes,
   cleanup obligations, and publication boundaries, producing zombie subscriptions and torn snapshots.
5. **Proof-Over-Product (over-encoded DSLs & rigid analyzers).** When types, builders, or static analyzers make common
   patterns awkward, authors bypass the framework—smuggling live handles into module-level maps and closures into event
   payloads—which quietly destroys the invariants the machinery was built to protect.
6. **The Leaky Wrapper.** A mathematically pristine core kernel loses its value if the surrounding door, host, store
   adapter, or UI binding drops immutability, hides failures, diverges on uncertain commits, or scans unrelated state.

`apack-state` on `master` (`5e1a62d`) together with PRs #236–#239 has decisively defeated Traps 2, 3, and 4. It
remains exposed to Traps 1, 5, and 6 in six concrete, verified places:

| Area | Current state (`5e1a62d` + PRs #236–#239) | Evidence & impact |
|---|---|---|
| Snapshot safety | **Open.** [door/read.ts](../../door/read.ts) puts `ReadonlySet` (matching `Map`/`Set`) and `Date` in `Kept`, leaving `.set()`/`.add()`/`.setTime()` callable in handlers. | **Demonstrated:** mutating a `Map` in a throwing handler mutates both previously captured and current snapshots despite rollback. |
| Store finalization | **Partially fixed (#236).** PR #236 added `Store.step` atomic rollback, bounded `WRITE_CONFLICT` replay, durability-gate ordering on exhausted conflicts, and `failFatal`. However, `Store.committed()` is still overloaded (SQLite runs `COMMIT` inside it; see [checks/real/sqlite-store.mjs](../../checks/real/sqlite-store.mjs)), and the host lacks an explicit **`uncertain`** outcome that fences admission. | **Demonstrated:** an adapter failure whose storage commit status is unknown has no first-class protocol separating definite rollback from indeterminate storage state. |
| Default defect visibility | **Open.** [runtime/index.ts](../../runtime/index.ts) leaves `onDefect` optional; `await sys.send(h, ev)` resolves normally even when a handler throws a programming defect. | **Demonstrated:** ordinary `await sys.send(...)` reads like success while exceptions disappear unless a sink was wired manually. |
| Runtime & UI locality | **Open.** [runtime/index.ts](../../runtime/index.ts) materializes `[...begun.keys()]` and scans all historical roots in `admit()` plus all `listing` entries in `both()`; [host/index.ts](../../host/index.ts) uses `Array.shift()` and scans all open asks on watermark advance; [package/vue.ts](../../package/vue.ts) shares one `shallowRef` per address and types `Bound.send` as `void`, leaving [package/vue-router.ts](../../package/vue-router.ts) dependent on an undocumented synchronous-host assumption. | **Demonstrated:** mutating `data.b` re-runs Vue effects reading only `data.a`; local root updates scale with total historical roots instead of affected owners. |
| Held resource capabilities | **Open.** Listed under [docs/design.md](../design.md#open): a live held resource cannot be reconfigured in place, and its handle cannot be safely borrowed by `work`. | **Demonstrated** in `apack`: watchers over-watch and filter in steps, while PTY/repository handles leak into module registries or event payloads. |
| Multi-stage async workflows & API clarity | **Partially fixed (#237–#239).** PRs #237–#239 introduced `defineNet`, unified `work`, shorthand `holds`, key-less answers, `givenOf<T>()`, `InferShape`, `state.of`/`net.stateOf`, and plain aliases (`Snapshot`, `Causation`, `AbortSignal`). Remaining gaps: `answered(awaits(...), change)` overloads `answered` for pending continuations; `entered` still logs as `setup`; and multi-stage workflows (e.g., `apack-terminal` restart with 9 callback-events and 24 `commitInStep` sites) still lack a clean sequential bridge. | **Demonstrated** in `apack` census and [door/index.ts](../../door/index.ts). |

---

## 2. Precedence and Separation: SSP Core vs. Implementation Profile

Future design decisions follow a strict four-tier precedence order:

1. **Required observable application behavior.** What must become visible together, which work must settle even if an
   asker disconnects, what may be cancelled, and which failure outcomes callers must distinguish.
2. **Chosen semantic guarantees.** Once the model promises atomic publication, incarnation-checked admission, safe
   snapshots, or uncertain-commit fencing, syntactic convenience may never silently weaken it.
3. **Simplest safe authoring form with acceptable measured costs.** Among designs that uphold (1) and (2), choose the
   one developers can read, compose, refactor into helpers, and debug reliably—with end-to-end costs proportional to
   affected state.
4. **Internal architecture, type encoding, and static-analysis preferences.** Kernel structure, TypeScript generics,
   and graph extraction serve (1)–(3), not vice versa. "The current analyzer prefers this shape" is never sufficient
   reason to push accidental complexity onto every application author.

### Decoupling the model from this repository's implementation profile

[README.md](../../README.md) currently attributes three implementation rules—a pure functional `step`, reconciliation
after durability, and value-in/value-out work builders—directly to [the paper](../paper/state-system-programming.md).
That conflates the research model with one enforcement strategy.

Going forward, both the README and Paper v0.2 will draw a clean boundary:

- **SSP Core (language-independent model):**
  - Four separated concerns: **Ownership** (State), **Execution & Atomicity** (Step), **Consistency Domain** (System),
    and **Declarative Existence** (Children & Held Resources).
  - Synchronous bounded steps; no storage transaction held open across asynchronous waits.
  - Incarnation-checked admission of asynchronous results and explicit 3-way store finalization (`committed` /
    `rolled_back` / `uncertain`).
  - Capability-scoped held resources and lifetime-checked sequential re-entry.
- **`apack-state` Implementation Profile (engineering choices in this repo):**
  - Dual kernels (`reference/` and `core/`) verified input-by-input through differential testing.
  - Pure functional `Kernel.step` + `Kernel.gate` separated from the imperative `host/` and `runtime/`.
  - Finite-schedule model checking (`@apackdev/orderings`) and mutation-tested conformance suites.
  - TypeScript typed `door/`, static `graph/` analyzer, and framework bindings (`vue`, `vue-router`).

---

## 3. Pillar 1: Safe-by-Default State Data and Tree-First Representation

### 3.1 The default data profile

The default state data contract must satisfy one non-negotiable invariant (**Proposed**, enforced at both compile time
and runtime):

> **Snapshot Rollback Stability.** *No operation permitted by the default typed scope on a state's data can mutate a
> previously published snapshot or survive a rolled-back handler.*

Concrete changes:

1. **Restore readonly collection views in [door/read.ts](../../door/read.ts).**
   - `Read<Map<K, V>>` maps to `ReadonlyMap<Read<K>, Read<V>>`.
   - `Read<Set<T>>` maps to `ReadonlySet<Read<T>>`.
   - `Date` either exposes a readonly view (`Omit<Date, 'set...'>` / `ReadonlyDate`) or is discouraged in favor of
     epoch timestamps (`number`), while private-class opaque types remain distinguishable when opted in.
2. **Make mutable opaque values an explicit escape hatch, never a silent default.**
   - By default, `define` / `freeze` accepts **pure value data**: primitives, plain objects, arrays, and explicitly
     supported immutable values (`ReadonlyMap`/`ReadonlySet` frozen or snapshot-cloned at the door, or an explicit
     value-collection wrapper).
   - Arbitrary mutable class instances (handles, sockets, timers, mutable `Map`s) are **rejected by default** unless
     explicitly wrapped in a narrow escape hatch (e.g., `opaque(value)` with a documented contract warning) or—in 99%
     of real cases—moved into a held resource (`holds`, Section 4).
3. **External-alias defense.** Readonly TypeScript views alone cannot stop an external reference held outside the
   state from mutating a `Map` passed into `sys.start` or returned from a handler. Enforcing runtime cloning or
   immutable collection proxies at the boundary—and rejecting raw mutable handles in the default profile—backs the
   type guarantee with runtime truth.

### 3.2 Evaluating an acyclic tree-first default for `O(depth)` drafts

PRs #233 and #234 made [door/draft.ts](../../door/draft.ts) exact on arbitrary shared DAGs and cyclic plain object
graphs using a canonical-node bijection (~310 LOC). However, supporting arbitrary shared/cyclic plain graphs imposes an
inherent traversal tax: any nested edit (`draft.runs[id].status = 'done'`) must scan untouched branches to detect
aliases.

Because application state snapshots are overwhelmingly JSON-shaped trees (and cycles cannot serialize across IPC,
storage, or devtools anyway), this RFC proposes measuring real `apack` states and evaluating a **tree-first default**:

- If `core/value.ts` rejects shared-object aliases and cycles in the default value profile (or tracks a sound
  disjoint-tree proof only when values are freshly built/cloned without aliasing), then `door/draft.ts` can walk
  parent pointers directly from dirty nodes in **`O(depth)`** time and allocation—with split-copy bugs
  structurally impossible and untouched sibling subtrees never visited.
- Cyclic or DAG-shared data, if a concrete use case requires it, remains an explicit opt-in mode rather than an
  unmeasured tax on every nested edit.

---

## 4. Pillar 2: Complete Capability-Scoped Resources (`holds` v2)

Section "Open" of [docs/design.md](../design.md#open) identifies two unresolved questions for `holds`:

1. How a live held resource is reconfigured when state data changes without tearing it down and re-acquiring it.
2. How a live held value reaches the `work` that needs it.

Until both are answered, real applications (`apack-terminal` PTY handles, file watchers, repository handles) will keep
storing mutable handles in module-level maps or smuggling them inside events.

### 4.1 In-place reconfiguration (`update`)

Extend `holds` entries with an optional `update` callback alongside `acquire` and `release`:

```ts
holds: (hold) => ({
  watcher: hold({
    args: (data) => ({ paths: data.watchedPaths }),
    acquire: async ({ paths }, { signal, report }) => {
      const w = await openWatcher(paths, signal, (ev) => report({ type: 'FILE_CHANGED', path: ev.path }))
      return w
    },
    update: async (w, { paths }, { signal }) => {
      await w.setPaths(paths, signal)
    },
    release: async (w) => {
      await w.close()
    },
  }),
})
```

**Semantics (Proposed):**
- When `args(data)` produces a new value (by `Object.is` deep value equality, matching `from`) while the state remains
  active:
  - If `update` is declared, the host invokes `update(handle, nextArgs, scope)` serially on the existing live resource
    (coalescing superseded updates if multiple commits land while an update is in flight; aborting an obsolete update
    signal when superseded or on state exit).
  - If `update` is omitted, existing semantics hold: release the old resource and acquire with the new args (or keep
    unchanged if `args` did not change).
- If `update` throws, the failure is reported through the hold's failure contract (defect or declared `failed` handler,
  never silently swallowed) and the resource is cleanly released if marked unrecoverable.
- Shorthand `hold((scope) => cleanup)` (from PR #238) remains the zero-ceremony form for resources that need neither
  `update` nor a borrowed handle.

### 4.2 Work-only capability borrowing (`use`)

A resource returned by `acquire` stays owned by the runtime—**never placed in snapshots and never exposed to pure step
handlers**. Only `work` (and `answers` work) on the owning state (or descendants within its active path) may borrow it
via a typed `use(name)` capability:

```ts
work: (work) =>
  work({
    cancel: 'settle',
    run: async (_input, { use, signal }) => {
      const pty = await use('pty') // awaits acquisition if pending; throws Cancelled if owner exits
      return await pty.writeAndWait('npm test\n', signal)
    },
    done: (outcome) => (outcome.ok ? { data: { lastExit: outcome.value } } : undefined),
  })
```

**Semantics & safety rules (Proposed):**
- **Type safety:** `use` only accepts hold names declared along the state's active path (`Shape['holds']` or inferred
  from the state's `holds` table), returning `Promise<HandleOf<Hold>>`.
- **Acquisition readiness:** If the hold is still acquiring after entry, `await use('pty')` suspends until acquisition
  succeeds (or rejects with `Cancelled` if the state exits or acquisition fails). If already live, it resolves on the
  current turn.
- **Lifetime & revocation:** Borrowing increments an active-use counter tied to the work's incarnation. When the state
  exits, work's `signal` aborts immediately; `release(handle)` runs according to the hold's teardown policy (either
  immediately on exit if the handle supports safe concurrent close, or after in-flight aborted borrows unwind within a
  bounded grace window, reporting a defect if a handle refuses to unwind).
- **Pure steps stay pure:** Step handlers (`on`, `internal`, `entered`, `exit`, `prepare`, `done`) have **no `use`**.
  Rollback never depends on undoing arbitrary imperative handle calls.

---

## 5. Pillar 3: Ordinary Sequential Work and Named Managed Re-entry

The sharpest UX tension in `apack-state` is crossing between External World (`async`/`await`) and Managed World
(transactional steps) without either exploding into synthetic states or smuggling closures.

This RFC proposes **two composable forms**—one for the 80% single-hop case, and one for the 20% multi-stage case—both
lowering onto the exact same incarnation-checked step scheduler.

### 5.1 Canonical 1-hop form: `awaits` with explicit options

Today `answered` carries three conflicting meanings: immediate answer (`answered(v)`), kept refusal
(`answered(refuse(...), change)`), and *not answered yet* (`answered(awaits(...), change)`). Failure-only handlers
also require the awkward positional `awaits(work, undefined, failed)`.

Replace nested `answered(awaits(...), change)` with a single options form on `awaits` (lowering directly to the
existing two-phase continuation machinery):

```ts
answers: {
  IMPORT: ({ url }, { data, awaits }) => {
    const revision = data.revision
    return awaits(
      async ({ signal }) => {
        const raw = await downloadDocument(url, signal)
        return parseDocument(raw)
      },
      {
        change: { data: { status: 'importing' } }, // applied in the initiating step
        then: (doc, { data, refuse }) => {          // fresh transactional completion step
          if (data.revision !== revision) throw refuse('stale')
          const saved = repository.insert(doc)
          return answered({ id: saved.id }, { data: { status: 'idle', documentId: saved.id } })
        },
        failed: (_err) =>
          answered(refuse('download_failed'), { data: { status: 'idle' } }),
      },
    )
  },
}
```

Rules:
- `answered(...)` **always** means "this step terminates the ask" (either with a value or with a kept refusal).
- `awaits(work, options)` **always** means "this step launches owned async work and settles the ask in a later fresh
  step".
- `prepare` / `work` / `done` (including key-less answers from PR #238) remains available for cases that want explicit
  `cancel: 'settle'`, `progress`, or separated `prepare` steps; the quickstart and docs teach `awaits` as the default
  1-hop pattern.

### 5.2 Multi-stage workflows: Named awaited self-step (`step`)

Real workflows like `apack-terminal`'s restart (`ALLOCATE_OPENING` -> spawn PTY -> `ATTACH_RESTARTED` -> wait ready ->
`COMMIT_RESTARTED`) or pack disable (commit `"disabling"` -> stop child systems -> commit `"disabled"`) genuinely need
multiple transactional commits interleaved with external I/O.

In `legacy`, `apack` implemented this by smuggling `settle`/`done` closures inside `internal` events (24 `commitInStep`
call sites plus 9 `terminal.ts` events). Anonymous `commit(fn)` closures solve the syntax but re-introduce unnamed
state transitions that blind static graph analysis, complicate `WRITE_CONFLICT` replay, and weaken causal traces.

Instead, expose **named, awaited self-step re-entry** (`step`) on `WorkScope`, completing the communication matrix:

| | Fire-and-forget | Awaited (returns value after commit/durability) |
|---|---|---|
| To another state / peer | `tell(to, event)` | `ask(to, name, args)` |
| To own state's private transitions | `raise(event)` | **`step(name, payload)` (Proposed)** |

A state declares its private named steps in a typed table (or typed `internal` transitions with a return value via
`returned(value, next?)`):

```ts
const terminal = state.of<{ shape: TerminalShape; events: TerminalEvent; steps: TerminalSteps }>()({
  // ...
  holds: (hold) => ({ pty: hold({ /* acquire, update, release */ }) }),
  steps: {
    BEGIN_RESTART: ({ reason }, { data, refuse }) => {
      if (data.closing) throw refuse('closing')
      const generation = data.generation + 1
      return returned({ generation }, { data: { generation, phase: 'restarting', reason } })
    },
    COMMIT_RESTARTED: ({ pid, generation }, { data, refuse }) => {
      if (data.generation !== generation) throw refuse('superseded')
      return returned({ pid }, { data: { pid, phase: 'running' } })
    },
  },
  answers: (answer) => ({
    RESTART: answer({
      cancel: 'settle',
      work: async ({ reason }, { use, step, signal }) => {
        const { generation } = await step('BEGIN_RESTART', { reason })
        const pty = await use('pty')
        const pid = await pty.respawn(signal)
        return await step('COMMIT_RESTARTED', { pid, generation })
      },
      done: (outcome) =>
        outcome.ok ? outcome.value : answered(refuse('restart_failed'), { data: { phase: 'failed' } }),
    }),
  }),
})
```

**Operational semantics of `await step(name, payload)` (Proposed):**

1. **Data-only boundary.** `payload` must be pure value data (no functions/closures); enforced by both TypeScript and
   the kernel's value check.
2. **Fresh managed step.** Calling `step(name, payload)` enqueues a step input tagged with the calling work's
   `(ownerRef, incarnationId, workId)`. It never holds a database transaction open across the surrounding `await`.
3. **Admission check.** When the kernel schedules the step:
   - If the owning state incarnation has exited, or the owning path is no longer active, or the work is already
     cancelled (for `cancel: 'abort'` work), the step is **not executed** and the promise rejects with `Cancelled`.
   - For `cancel: 'settle'` work whose asker disconnected while the owning state remains alive, `step` is **still
     admitted** while the state stays active (matching the settled-writes contract).
4. **Atomicity, replay, and publication.** The handler runs inside a normal synchronous managed step (participating in
   the store transaction, `WRITE_CONFLICT` replay, reconciliation, and durability gate). The returned promise resolves
   with the handler's `value` **only after** that step commits and crosses the durability/publication boundary.
5. **Refusals and failures.**
   - A thrown refusal rolls back *this* step and rejects the `await step(...)` promise with a typed `Refusal`.
   - A kept refusal (`returned(refuse(...), next)`) commits `next` and rejects/returns the refusal explicitly.
   - An outer store rollback rejects with `StepFailed`; an `uncertain` commit fences the system and rejects with
     `CommitUncertain`.
   - **No retroactive rollback:** Earlier committed `step(...)` calls are **never** rolled back if later external work
     or a later `step(...)` fails. The `work` function handles compensation explicitly in `try`/`catch` or `done`.
6. **Self-exit rule.** If a `step` handler moves the state to a path that exits the work's owning state, the move
   commits cleanly, the work's `signal` aborts, and the `await step(...)` promise rejects with `Cancelled` (or resolves
   if and only if the step was explicitly terminal)—so dead work can never regain authority after exiting its owner.
7. **Concurrent `step()` calls from one work invocation.** Serialized in FIFO enqueue order per `workId`; each sees the
   committed state left by prior steps, and an incarnation exit cancels all queued calls.
8. **Static graph & replay preservation.** Because every re-entry targets a declared named entry in `steps` with pure
   data in and out, `@apackdev/state/graph` sees every possible transition, every `tell`/`arm`/`call`, and every
   `refuse` with zero anonymous closure inspection—and `host/` can replay the step cleanly on `WRITE_CONFLICT`.

### 5.3 Vocabulary cleanup and type/analyzer proportionality

- **Trace alignment:** Public step logs and diagnostics report `entered` (matching what authors write) rather than the
  internal contract name `setup`.
- **One cleanup pattern per lifetime:** `entered`/`exit` for synchronous transactional entry/exit; `holds` (`acquire` /
  `update` / `release`, or shorthand `hold((scope) => cleanup)`) for state-owned resources; `defer` for per-work task
  cleanup.
- **Proportionality discipline for types and graph analysis:**
  - Every type-level safety check must pass four criteria: good programs compile without casts, extracted helpers stay
    usable, compiler errors point to the offending property, and real-app compile times stay within budget.
  - `@apackdev/state/graph` bases hard failures on proven violations of canonical forms and declared types; advanced
    control-flow interpretation stays conservative and bounded, marking uncertainty explicitly rather than forcing
    business logic into unnatural shapes to satisfy the analyzer.

---

## 6. Pillar 4: Bulletproof Host Boundaries and End-to-End Locality

### 6.1 Explicit three-way store finalization protocol

PR #236 replaced `Store.rollback` with `Store.step` for atomic multi-handler replay, which solved handler double-writes
and caught fatal throws cleanly. One critical protocol gap remains: `Store.committed()` is still overloaded as both a
read-only receipt query and (in [checks/real/sqlite-store.mjs](../../checks/real/sqlite-store.mjs)) the place that runs
SQL `COMMIT`, and the host has no distinct outcome for an **indeterminate commit**.

Replace the split `step` + `committed()` boundary with one explicit step-transaction operation on `Store`
(**Proposed**):

```ts
export type StepCommit =
  | { readonly status: 'committed'; readonly seq: number; readonly durable: boolean }
  | { readonly status: 'rolled_back'; readonly retryable?: boolean; readonly error: unknown }
  | { readonly status: 'uncertain'; readonly error: unknown }

export interface Store {
  /** Current committed receipt (pure read, never commits a transaction). */
  readonly receipt: () => { readonly seq: number; readonly durable: boolean }
  /** Runs one step transaction, finalizes it, and reports whether storage committed, rolled back, or is uncertain. */
  readonly transact: <T>(run: (unit: Unit) => T) => { readonly value?: T; readonly commit: StepCommit }
  /** Optional durability frontier subscription for async-fsync stores. */
  readonly onDurable?: (listener: (seq: number) => void) => () => void
}
```

| `StepCommit.status` | Host behavior | Pending callers (`ask` / `send`) | Subsequent system admission |
|---|---|---|---|
| `committed` | Install `stepped.config`; pass `{ seq, durable }` to the durability gate; release outputs/launches once durable. | Answered / published at durability boundary. | Normal. |
| `rolled_back` (`retryable: true`) | Discard speculative state; replay pure `kernel.step` up to `maxConflictRetries` (#236). If exhausted, treat as definite rollback below. | Wait during retry; on exhaustion, answered `failed` (in strict gate order when `leaving.length > 0`). | Normal (state remains cleanly at `before`). |
| `rolled_back` (`retryable?: false`) | Preserve `before` configuration; emit defect with error & step context. | Answered `failed` (definite: nothing was written). | Normal or stopped per host policy (memory and disk are guaranteed consistent). |
| `uncertain` | **Fence the system immediately.** Do *not* install `stepped.config` and do *not* pretend `before` is still authoritative on disk; emit high-severity `uncertain_commit` defect; mark system fenced/closed. | Pending asks fail as `unconfirmed` (explicitly indeterminate); sends reject or report uncertain outcome. | **Refused.** No further normal steps are admitted until the host restarts/reconciles from storage. |

This directly satisfies [SSP §4–§5](../paper/state-system-programming.md#L151-L188) and makes it impossible for an
uncertain database commit to leave an apparently healthy, diverged in-memory system running.

### 6.2 Visible defects by default

Silent failure on `await sys.send(handle, { type: 'BOOM' })` violates the pit of success.

- **Default host (`system()`):** When `onDefect` is omitted, log a structured error diagnostic (including owner,
  operation, causation, and stack) rather than dropping it silently; in strict/development mode (or via an explicit
  `onDefect: 'throw' | 'console' | fn` option, defaulting to `'console'` in runtime and `'throw'` in `testSystem()`),
  unexpected defects are immediately visible.
- **Test harness (`@apackdev/state/testing`):** Provide `testSystem(options?)` whose default fails the test
  automatically on any unexpected defect unless explicitly asserted via `expectDefect(...)`.
- **Diagnostic-sink resilience:** If a user-supplied `onDefect` or `onStep` callback itself throws, never swallow it
  silently—report it through a fallback sink (`console.error` or host fault hook).
- **Clear documentation:** Document `sys.send` explicitly as a **publication receipt** (resolved when the step is
  processed/published, not a business-success verdict) and `sys.ask` as the operation with an explicit acceptance/result
  contract.

### 6.3 End-to-end algorithmic locality

The pure `core/` kernel already documents and keeps `O(affected)` step work ([core/README.md](../../core/README.md)).
The outer layers must preserve that locality end-to-end:

1. **Runtime root & peer indexing ([runtime/index.ts](../../runtime/index.ts)).**
   - Separate historical address recognition (`everStarted` trie/set) from **active roots** (`activeRoots`) and
     **reverse peer declarations** (`peerDeclaredBy: Map<peerName, Set<ownerRef>>`).
   - Finding an owning root in `admit(ref)` walks `/` path prefixes of `ref` against `activeRoots` in **`O(depth)`**
     instead of allocating `[...begun.keys()]` and scanning every historical root.
   - Checking peer/state collisions in `both(ref, state)` becomes `O(|peersOf(state)|)` map lookups instead of a full
     scan over `listing`.
2. **Host queues & durability retirement ([host/index.ts](../../host/index.ts)).**
   - Replace `Array.shift()`/`unshift()` on step and leaving queues with an `O(1)` cursor deque.
   - Index cancelled asks by their commit sequence in a commit-ordered bucket queue so advancing the durability
     watermark retires only entries up to `durableSeq` in **`O(released)`** instead of scanning all open asks.
3. **Fine-grained Vue reactivity & publication-aware adapters.**
   See [package/vue.ts](../../package/vue.ts) and [package/vue-router.ts](../../package/vue-router.ts):
   - Restore field- and key-level reactive tracking (as `legacy`'s `mirror.ts` did) behind the exact same `useState`
     surface: maintain per-address field `shallowRef`s (created lazily on read, diffed on publication by `Object.is`)
     plus keyed `pending`/`armed` trackers so updating `data.b` never re-runs effects or templates reading `data.a`.
   - Change `Bound.send` to return `Promise<void>` (propagating `System.send`'s publication receipt).
   - Update `useRouteSync` in [package/vue-router.ts](../../package/vue-router.ts) to either await/supersede on the
     publication promise or explicitly detect and reject asynchronous-durability hosts at registration time instead of
     relying on a source comment.

### 6.4 Representative end-to-end benchmark matrix

Every optimization in Section 6.3 is gated by a small, repeatable benchmark suite scaling unrelated population 10×–100×
while holding the actual update constant:

| Workload | Scaling variable | Target property |
|---|---|---|
| Local root update | 100 -> 10,000 active + historical roots | Latency & allocations independent of unrelated/historical roots |
| Nested draft edit | 100 -> 100,000 untouched sibling keys | Measured & predictable; `O(depth)` if tree-first default lands |
| Durability backlog release | 10 -> 10,000 queued steps / open asks | Cost proportional to released entries, not total open asks |
| Owner cancellation | 10 -> 10,000 concurrent owners | Cancelling one owner does not scan other owners' work |
| Vue field locality | 100 -> 5,000 effects reading `data.a` while `data.b` mutates | **0** invalidations of unrelated `data.a` consumers |
| Typecheck & graph analysis | Full workspace + `apack` fixture suite | Compile & analysis latency tracked per PR against baseline |

---

## 7. Pillar 5: Causal Explainability ("Why?")

Because SSP already maintains incarnation tokens, causation ties (`cause`, `origin`), step sequence numbers,
durability watermarks, reconciliation diffs, and admission decisions, the runtime has everything needed to answer the
five questions developers actually ask when debugging async systems—with zero ad-hoc logging:

```ts
const report = sys.explain(handle)          // current state, live resources, pending work, recent rejections
const why = sys.explain({ askId })          // why an ask is pending, refused, lost, or abandoned
const history = sys.timeline({ limit: 50 }) // structured causal chain across steps, stores, and work
```

Illustrative structured records rendered into one-line human explanations:

| Question | Causal explanation produced from existing runtime metadata |
|---|---|
| Why was `IMPORT`'s result ignored? | `Work IMPORT (#w14) discarded: owner 'editor/doc-3' (incarnation #4) exited at step #19 via CLOSE_DOC (caused by 'workspace').` |
| Why is `SAVE` still pending? | `Ask SAVE (#a9) committed at step #42; waiting for store durability seq #42 (current durable: #41).` |
| Why is resource `pty` still alive? | `Hold 'pty' active for 'terminal/t1' at path 'running' (acquired step #4, updated step #12).` |
| Why did `BEGIN_RESTART` fail? | `Step BEGIN_RESTART refused ('closing') at step #27; step rolled back; prior work step #21 remains committed.` |
| Why did the system stop? | `System fenced at step #51: store returned 'uncertain' (SQLITE_IOERR_FSYNC); admission halted to prevent divergence.` |

This turns formal runtime structure into an immediate, everyday developer superpower.

---

## 8. Research Paper v0.2 Program

[docs/paper/state-system-programming.md](../paper/state-system-programming.md) is currently pinned to legacy revision
`69b8978` (5 December 2026). Updating it to v0.2 alongside this RFC produces a materially stronger, more defensible
technical report:

1. **Separate SSP Core from the `apack-state` Profile.** Present the four-way separation, 3-way commit/durability
   protocol, capability-scoped held resources, and named sequential re-entry as the language-independent model; present
   dual-kernel differential testing and TypeScript door inference as one concrete implementation profile.
2. **Re-pin executable evidence.** Re-run and extend the observable traces—publication coherence, rollback stability
   including mutable-value rejection, incarnation admission, reentrancy, 3-way store finalization (`uncertain` fencing),
   and durability-gated release—through the full public package, SQLite store, and Vue adapter at the Milestone 3 tag.
3. **Comparative workflow evaluation on equivalent requirements.** Implement one realistic **Document Workspace**
   application (open/close documents, edit/save with SQLite durability, `IMPORT` with stale-revision check, live file
   watcher reconfiguration, and multi-stage PTY `RESTART`) across three styles—(a) raw async/actors, (b) `legacy`
   `apack-state`, and (c) SSP v0.2—holding observable guarantees identical, and measure:
   - coordination code vs. business logic,
   - defect classes prevented by construction vs. runtime checks,
   - end-to-end locality benchmarks (Section 6.4),
   - causal debugging output on injected faults.
4. **Honest evidence labeling.** Maintain the `Defined` / `Demonstrated` / `Hypothesized` distinction rigorously; never
   claim unmeasured developer comprehension gains as demonstrated fact.

---

## 9. Phased Roadmap, Acceptance Criteria, and Non-Goals

### Execution order

- **Phase 0 — Land open PRs #236–#240.** Merge the already-verified `Store.step` conflict replay (#236), `defineNet`
  (#237), unified `work`/shorthand `holds`/key-less answers (#238), `givenOf<T>()`/`InferShape`/plain names (#239), and
  updated `docs/handoff.md` (#240).
- **Milestone 1 — Trustworthy Boundaries (P0):**
  1. Explicit 3-way `Store.transact` protocol (`committed` / `rolled_back` / `uncertain`) with mandatory system fencing
     and real SQLite fault-injection tests.
  2. Safe snapshot defaults (`ReadonlyMap`/`ReadonlySet` in `door/read.ts`, runtime enforcement / explicit opaque
     boundary, rollback-immutability test suite).
  3. Visible default defects (`onDefect` default reporting + strict `testSystem()`).
  4. Canonical 1-hop `awaits(work, { change?, then, failed? })` and trace label alignment (`entered`).
- **Milestone 2 — Complete Capabilities, Named Re-entry, and the Reference Workspace (P1):**
  1. `holds` v2: in-place `update(handle, nextArgs)` + work-only `use(name)` capability with incarnation revocation.
  2. Named awaited self-step `await step('NAME', payload)` on `WorkScope` with data-only payloads, graph support, and
     differential/model checks.
  3. Build the complete **Document Workspace + Import + Watcher + PTY Restart** example using only public
     `@apackdev/state` exports (SQLite + Vue) and write the consumer-facing public manual & quickstart directly from
     that compiling example.
- **Milestone 3 — End-to-End Locality, Causal Explainability, and Paper v0.2 (P1/P2):**
  1. Active-root & reverse-peer indexes in `runtime/index.ts`; cursor deque & commit-ordered cancellation buckets in
     `host/index.ts`; tree-first draft evaluation in `door/draft.ts`.
  2. Field- and key-level reactive mirror in `package/vue.ts`; `Promise<void>` publication receipts on `Bound.send`;
     explicit publication contract in `package/vue-router.ts`.
  3. Causal `explain()` / `timeline()` API + consumer inspector updates.
  4. End-to-end benchmark suite (Section 6.4) + Paper v0.2 re-pinned to the Milestone 3 release.

### Hard acceptance criteria

| Scenario | Required end-to-end behavior (through public package + adapters) |
|---|---|
| Throwing handler touches state data | Rolled back cleanly; previously captured snapshots are byte-for-byte unchanged through any value admitted by the default data profile. |
| Store returns `uncertain` commit | System fences immediately, rejects subsequent normal admission, emits an `uncertain_commit` defect, and reports `unconfirmed` to waiting callers. |
| Handler throws with default `system()` | Diagnostic is emitted visibly without manual wiring; `testSystem()` fails the test automatically. |
| `IMPORT` completes after doc revision changed | Completion step refuses against current state before inserting rows; answer reports refusal. |
| `IMPORT` completes after owner closed | Obsolete completion cannot write rows or mutate state; `explain()` names the exiting step and cause. |
| Watcher paths change while active | `holds` `update` reconfigures the live watcher in place without tearing it down; `work` borrows it via `use` and loses access on exit. |
| Multi-stage `RESTART` runs `step()` twice | Each `step()` runs in a fresh atomic transaction with graph-visible transitions; no closures in events; later failure never silently rolls back earlier commits. |
| `data.b` changes in Vue | 0 re-executions of `watchEffect` / `computed` reading only `data.a`; unrelated root updates scale independently of historical roots. |

### Decision gate for future additions

Every new public API or abstraction proposed during Milestones 1–3 must answer three questions before acceptance:

1. *Which repeated application problem or guarantee gap does this eliminate?*
2. *Does it reduce the number of things an application author must get right by hand?*
3. *Which runnable example, adversarial test, or benchmark proves it worked?*

### Explicit non-goals

- **No anonymous `commit(fn)` closures.** State transitions remain declared, named, pure-data, statically visible to
  `@apackdev/state/graph`, replayable on `WRITE_CONFLICT`, and explainable in causal timelines.
- **No distributed two-phase commit or cross-process atomicity.** A system remains a bounded local consistency domain.
- **No implicit rollback of external side effects.** Disk writes, network calls, and child processes outside the
  participating store cannot be undone by the kernel; `cancel: 'settle'` and explicit compensation handle them honestly.
- **No hiding transaction boundaries behind async-looking handlers.** The boundary between Managed World and External
  World remains syntactically visible so authors never mistakenly assume state did not change across an `await`.
