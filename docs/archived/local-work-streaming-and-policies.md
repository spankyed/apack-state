# Streaming `progress`, `whenPending`, and Concurrency Policies on Local Work

Status: archived (landed 2026-12-04: P1 `progress` on local `work` in `#153`, P2 `whenPending` and `concurrency` in `#162`). Depends on: PR `#99` (`feat/local-work`).

## Problem

PR `#99` adds declarative local `work` to `loads` and `calls` (`single`, `each`, `many`), retiring 6 of 7 remaining
`async run` bodies in `monorepo`. Three practical gaps remain before declarative `loads`/`calls` cover every linear
pipeline and reactive local-work pattern cleanly:

1. **No `progress` on local `work` (P1):** Multi-step linear pipelines (`fetchManifest → download → verify`) and
   streaming operations (LLM token streams, git/build/terminal output, download progress) fit PR `#99`'s local `work`
   naturally—one `signal`, lexical non-nullable locals, zero `outside()` wrappers, and atomic `done`—except they cannot
   publish intermediate phases to the UI. Adding `progress` reuses the kernel's existing ask-progress channel instead of
   inventing ad-hoc `update()` mutations inside `run` (see [generators-take-and-update.md](../wont-do/generators-take-and-update.md)).
2. **No `whenPending: 'restart'` on `calls.single` / `calls.each`:** `arms` has `whenArmed: 'restart' | 'ignore'`,
   but `calls.single` and `calls.each` are hardcoded to dedupe (`ignore` while pending). Implementing latest-wins /
   supersede on a write (e.g., "save latest draft" or "re-run validation") requires manually calling `cancel(name)`
   before `call(name, input)` at every call site.
3. **Unbounded fan-out on `loads.each` / `calls.many`:** Loading 50 packs with `loads.each` or triggering many
   concurrent `calls.many` starts all of them simultaneously, with no way to bound disk/network concurrency.

## Goal

Extend local `work` and `calls` with three small, composable options that reuse existing kernel mechanisms (`gather()`
for frame-batched progress, existing abort controllers for restart) without adding new primitives.

## Proposed Design

### 1. Optional `progress` on `WorkScope` (`src/types.ts`, `src/kernel.ts`)

Extend `WorkScope<P = never>`:

```ts
export interface WorkScope<P = never> {
  readonly signal: AbortSignal
  /** Emits a progress update, frame-batched into `progress(updates, scope)` just like system asks. */
  readonly progress: [P] extends [never] ? undefined : (this: void, update: P) => void
}
```

When a local `load` or `call` declares a `progress` handler (write `progress` before `work`, or annotate `scope: WorkScope<P>`, so TypeScript infers `P` left-to-right):

```ts
calls: ({ single }) => ({
  install: single({
    progress: (chunks: readonly number[], { data }) => ({
      data: { bytes: data.bytes + chunks.reduce((a, b) => a + b, 0) },
    }),
    work: async ({ url }, { signal, progress }) => {
      for await (const chunk of download(url, signal)) progress(chunk.bytes)
      return 'installed'
    },
    done: (outcome) => (outcome.ok ? { at: 'ready' } : { at: 'failed' }),
  }),
})
```

- Internally, `doing()` reuses the kernel's existing `gather(hears, signal)` pipeline (the exact same frame-batched
  queue used by `ask()`): updates are coalesced once per frame and flushed via `handOver()` before `done` settles, so
  `progress` never arrives after `done` or after cancellation.
- In `StepLog`: local work progress uses the existing `Handled { kind: 'progress' }` entry.

### 2. `whenPending: 'ignore' | 'restart'` on `calls.single` / `calls.each`

Mirror `arms`'s `whenArmed` option directly:

```ts
calls: ({ single }) => ({
  save: single({
    whenPending: 'restart', // default remains 'ignore' (dedupe)
    work: ({ text }, { signal }) => client.saveDraft(text, signal),
    done: (outcome) => (outcome.ok ? { data: { savedAt: outcome.value } } : undefined),
  }),
})
```

- Applies equally to **both** system asks (`single('svc', 'SAVE', { whenPending: 'restart', ... })`) and local work
  (`single({ whenPending: 'restart', work, done })`), and to both `single` and `each`.
- When `call(name, ...)` runs while an entry is already pending and `whenPending === 'restart'`:
  - Aborts the previous `Live` entry (`prev.stop()`), replaces it in `at.pending`, and starts the new one on commit.
  - Because `at.pending.get(id) === live` is checked on settlement (`mine()`), the superseded call's late outcome or
    progress is dropped cleanly.
  - If the handler that called `call()` later throws/rolls back (`NOT_MADE`), `unsay` restores the previous entry (or
    follow the exact same rollback pattern `arms`'s `whenArmed: 'restart'` uses at commit time!).

### 3. Optional `concurrency?: number` on `loads.each` / `calls.many`

- When `concurrency: N` (`N >= 1`, integer) is specified, at most `N` work invocations for that declaration run
  concurrently; additional keys/calls queue FIFO in memory and start as earlier slots finish or cancel.
- Cancelling a queued item removes it from the queue without ever invoking `work` (and without logging `{ kind: 'work' }`).
- Leaving the state clears the queue and aborts all active slots immediately.
- `pending.<name>` still reflects all active + queued calls (truthy / total count), matching user expectations.

## Invariants & Edge Cases

- **Progress ordering:** `handOver()` flushes gathered local progress right before `done` is delivered, preserving the
  kernel's "no progress after done" guarantee.
- **Progress after abort/completion:** Calling `progress(u)` after `signal.aborted` or after `work` has already
  resolved/rejected is a silent no-op (never delivers a stale step or leaks memory).
- **Restart rollback atomicity:** Under `whenPending: 'restart'`, if the event handler that called `call()` throws,
  the already-running previous call must **not** be aborted (abort the old call only after `call` handling commits, or
  note `call` already runs as a separate queued `Item` *after* the event handler's unit succeeds!).
- **Type inference:** Verify `args` → `work` → `progress` → `done` inference in both TS 5.7 (`typecheck:floor`) and TS 6.

## Verification Plan

- Runtime & DPOR (`explore`) checks:
  - Local `progress` batches bursts per frame, flushes before `done`, and drops updates emitted after exit/cancel.
  - `whenPending: 'restart'` aborts the superseded call, ignores its late completion, and preserves `pending === true`
    across the handoff.
  - `concurrency: 2` on `loads.each` (5 keys) and `calls.many` (5 calls) never exceeds 2 active invocations, starts
    queued items on completion or cancel, and cancels queued items cleanly on state exit.
- Static graph (`@apackdev/state/graph`): reads `progress` on local work declarations and reflects `whenPending: 'restart'`
  / `concurrency` if relevant.
- Mutation testing: 100% kill on all new kernel branches.

## Open Questions

1. Should `concurrency` apply to system asks as well as local work, or local work only? Applying it to both `loads.each`
   and `calls.many` (ask and local work) is uniform and avoids special-casing.
2. For `WorkScope.progress`, should `P` be inferred from the `progress` handler parameter (`progress: (updates: readonly Chunk[]) => ...`)
   or annotated on `work`? Inferring from the `progress` handler parameter mirrors how `args` infers `work` — verify
   sibling inference in TS 5.7 & TS 6 before locking the signature.
