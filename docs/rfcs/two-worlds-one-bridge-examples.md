# Two Worlds, One Bridge — Before & After TypeScript Examples

Companion examples to [Two Worlds, One Bridge](./two-worlds-one-bridge.md). Each section shows:

1. **Before** — what you write today on `master` (`5e1a62d`, plus PRs #236–#239) and what actually happens at runtime.
2. **After** — what you write under the RFC proposal.
3. **How it works** — the exact Managed World / External World execution trace and invariants enforced by the runtime.

> All `After` snippets illustrate **Proposed** APIs from [two-worlds-one-bridge.md](./two-worlds-one-bridge.md); none of
> the proposed shapes are implemented on `master` yet.

---

## 1. Safe-by-Default Data & Rollback Stability (Pillar 1)

### Before (`master` at `5e1a62d`)

[door/read.ts](../../door/read.ts) places `ReadonlySet` (which structurally matches `Map` and `Set`) and `Date` in
`Kept`. The kernel never freezes them, and the door types them as writable in both handlers and drafts:

```ts
import { state, system } from '@apackdev/state'

type CounterShape = { data: { counts: Map<string, number>; n: number } }
type CounterEvent = { type: 'FAIL' } | { type: 'EDIT' }

const counter = state<CounterShape, CounterEvent>()({
  data: { counts: new Map([['x', 1]]), n: 0 },
  on: {
    // Compiles cleanly even though `data` is supposed to be read-only!
    FAIL: (_ev, { data }) => {
      data.counts.set('x', 99) // mutates live Map held by earlier snapshots
      throw new Error('boom')  // rolls back `n`, CANNOT undo `counts`
    },
    // Draft edit compiles cleanly, mutates the shared Map in place, and publishes NOTHING
    // (or tears the snapshot if `draft.n` is also assigned).
    EDIT: () => ({
      data: (draft) => {
        draft.counts.set('x', 2)
        draft.n = 1
      },
    }),
  },
})

const sys = system()
const h = sys.start('c', counter)
const snapBefore = sys.read(h) // snapBefore.data.n === 0, counts.get('x') === 1

await sys.send(h, { type: 'FAIL' })
// BUG: snapBefore.data.counts.get('x') is now 99 despite rollback!

await sys.send(h, { type: 'EDIT' })
// BUG: snapBefore.data.n === 0, yet snapBefore.data.counts.get('x') === 2 (torn snapshot)!
```

### After (RFC Pillar 1)

`Read<T>` maps `Map`/`Set` to `ReadonlyMap`/`ReadonlySet` (and `Date` without mutating setters), the runtime enforces
immutability on kept snapshots, drafts copy collections on write (or reject aliasing in tree-first mode), and mutable
handles belong in `holds` (or an explicit `opaque(val)` escape hatch):

```ts
import { opaque, state, system } from '@apackdev/state'

type CounterShape = { data: { counts: Map<string, number>; n: number } }
type CounterEvent = { type: 'FAIL' } | { type: 'EDIT' }

const counter = state<CounterShape, CounterEvent>()({
  data: { counts: new Map([['x', 1]]), n: 0 },
  on: {
    FAIL: (_ev, { data }) => {
      // @ts-expect-error Property 'set' does not exist on type 'ReadonlyMap<string, number>'
      data.counts.set('x', 99)
      throw new Error('boom')
    },
    EDIT: () => ({
      data: (draft) => {
        draft.counts.set('x', 2) // copies `counts` on first write; `snapBefore` untouched
        draft.n = 1
      },
    }),
  },
})

// If a rare case truly needs an uncloned external object, opt in explicitly:
type CacheShape = { data: { ref: ReturnType<typeof opaque<WeakCache>> } }
```

### How it works

1. **Compile time:** `Read<Map<K, V>>` resolves to `ReadonlyMap<Read<K>, Read<V>>`, refusing `.set()`/`.delete()`/
   `.clear()` inside handlers.
2. **Runtime freeze:** When a step commits, the kernel freezes plain objects, arrays, and kept `Map`/`Set` instances
   (blocking mutator methods on published snapshots so even untyped JS or casts throw instead of corrupting history).
3. **Copy-on-write draft:** Inside `EDIT`, writing `draft.counts.set('x', 2)` allocates a shallow copy of the `Map`
   bound to the new revision. If the handler throws, the copy is discarded and `snapBefore` stays bit-for-bit intact;
   if it commits, `sys.read(h)` publishes a brand-new snapshot while `snapBefore` still reads `x => 1, n => 0`.
4. **Tree-first draft evaluation:** For acyclic plain-tree state, finalizing a nested edit (`draft.runs[id].status =
   'done'`) walks only the dirty ancestor chain in `O(depth)` instead of scanning untouched sibling subtrees.

---

## 2. Held Resources: In-Place `update` & Work-Only `use(name)` (Pillar 2)

### Before (`master` at `5e1a62d` + PR #238)

`holds` has no `update` hook and no way for `work` to borrow the held handle ([docs/design.md](../design.md#open)).
Real apps (`apack-terminal` PTYs, file watchers) fall back to module-level registries or tear down and recreate handles
on every path change:

```ts
import { state } from '@apackdev/state'

// Anti-pattern forced today: mutable handles parked in module-level Maps outside the runtime!
const livePtys = new Map<string, PtyProcess>()
const liveWatchers = new Map<string, FileWatcher>()

type TermShape = { data: { id: string; watchedPaths: readonly string[]; lastExit: number | null } }
type TermEvents = { type: 'WATCH'; paths: readonly string[] } | { type: 'FILE_CHANGED'; path: string }
type TermAsks = { EXEC: { args: { cmd: string }; answer: { exitCode: number } } }

const terminalBefore = state<TermShape, TermEvents, TermAsks>()({
  data: { id: 't1', watchedPaths: [], lastExit: null },
  holds: (hold) => ({
    // No `update`: either over-watch everything and filter in steps, or tear down & re-open.
    watcher: hold(({ report }) => {
      const w = openWatcher([], (ev) => report({ type: 'FILE_CHANGED', path: ev.path }))
      liveWatchers.set('t1', w)
      return () => {
        liveWatchers.delete('t1')
        return w.close()
      }
    }),
    pty: hold(() => {
      const p = spawnPty()
      livePtys.set('t1', p)
      return () => {
        livePtys.delete('t1')
        return p.kill()
      }
    }),
  }),
  on: {
    WATCH: ({ paths }) => {
      // Side effect smuggled into a pure handler, or leaked into a separate effect!
      liveWatchers.get('t1')?.setPaths(paths)
      return { data: { watchedPaths: paths } }
    },
  },
  answers: (answer) => ({
    EXEC: answer({
      work: async ({ cmd }, { signal }) => {
        // Bypasses incarnation & acquisition checks: races with startup and teardown!
        const p = livePtys.get('t1')
        if (!p) throw new Error('pty missing')
        return { exitCode: await p.writeAndWait(cmd, signal) }
      },
      done: (out) => (out.ok ? out.value : { exitCode: -1 }),
    }),
  }),
})
```

### After (RFC Pillar 2 — `holds` v2)

Zero module-level maps. `holds` declares `args`, `acquire`, optional in-place `update`, and `release`. Only `work`
(never pure step handlers) can borrow a handle via typed `await use(name)`:

```ts
import { state } from '@apackdev/state'

type TermShape = { data: { watchedPaths: readonly string[]; lastExit: number | null } }
type TermEvents = { type: 'WATCH'; paths: readonly string[] } | { type: 'FILE_CHANGED'; path: string }
type TermAsks = { EXEC: { args: { cmd: string }; answer: { exitCode: number } } }

const terminalAfter = state<TermShape, TermEvents, TermAsks>()({
  data: { watchedPaths: [], lastExit: null },
  holds: (hold) => ({
    watcher: hold({
      args: (data) => ({ paths: data.watchedPaths }),
      acquire: async ({ paths }, { signal, report }) =>
        await openWatcher(paths, signal, (ev) => report({ type: 'FILE_CHANGED', path: ev.path })),
      update: async (watcher, { paths }, { signal }) => {
        await watcher.setPaths(paths, signal)
      },
      release: async (watcher) => {
        await watcher.close()
      },
    }),
    pty: hold({
      acquire: async (_args, { signal }) => await spawnPty(signal),
      release: async (pty) => {
        await pty.kill()
      },
    }),
  }),
  on: {
    // 100% pure! No `use` exists on step handlers; rollback stays trivial.
    WATCH: ({ paths }) => ({ data: { watchedPaths: paths } }),
  },
  answers: (answer) => ({
    EXEC: answer({
      cancel: 'settle',
      work: async ({ cmd }, { use, signal }) => {
        // Suspends if `pty` is still acquiring; rejects with Cancelled if state exits.
        const pty = await use('pty')
        return { exitCode: await pty.writeAndWait(cmd, signal) }
      },
      done: (out) => (out.ok ? out.value : { exitCode: -1 }),
    }),
  }),
})
```

### How it works

1. **In-place `update`:** On commit, the reconciler compares `args(nextData)` by deep value equality against the last
   applied args. When `watchedPaths` changes, the host calls `update(watcher, nextArgs, scope)` serially on the live
   watcher — coalescing superseded commits and aborting obsolete update signals — instead of closing and re-opening.
2. **Work-only `use('pty')`:**
   - The handle lives inside the host's per-incarnation resource table, never in state snapshots.
   - `await use('pty')` waits if `acquire` is still running, resolves immediately if live, and increments an active
     borrow counter bound to the state's incarnation.
   - If the state exits while `EXEC` is running, `signal` aborts immediately and `release(pty)` runs after the aborted
     borrow unwinds (within a bounded grace window, emitting a defect if a handle leaks).

---

## 3. Canonical 1-Hop Async Answers: `awaits` Options Form (Pillar 3a)

### Before (`master` at `5e1a62d`)

`answered(...)` serves three conflicting roles — immediate reply, kept refusal, and *not answered yet* — while
failure-only continuations force positional `undefined`:

```ts
answers: {
  IMPORT: ({ url }, { data, awaits, answered, refuse }) => {
    const rev = data.revision
    // Confusing: `answered(...)` here does NOT answer the ask; it wraps a deferred `awaits(...)`!
    return answered(
      awaits(
        async ({ signal }) => parseDocument(await downloadDocument(url, signal)),
        (doc, { data: cur, refuse: r }) => {
          if (cur.revision !== rev) throw r('stale')
          const saved = repo.insert(doc)
          return answered({ id: saved.id }, { data: { status: 'idle', documentId: saved.id } })
        },
        (_err) => answered(refuse('download_failed'), { data: { status: 'idle' } }),
      ),
      { data: { status: 'importing' } },
    )
  },
  // Failure-only handler forces positional `undefined`:
  PING: (_args, { awaits, answered, refuse }) =>
    awaits(pingServer, undefined, () => answered(refuse('unreachable'))),
}
```

### After (RFC Pillar 3a)

`answered(...)` **always** means "this step terminates the ask." `awaits(work, options)` **always** means "launch owned
async work and settle the ask in a fresh completion step":

```ts
answers: {
  IMPORT: ({ url }, { data, awaits, answered, refuse }) => {
    const rev = data.revision
    return awaits(
      async ({ signal }) => parseDocument(await downloadDocument(url, signal)),
      {
        change: { data: { status: 'importing' } },
        then: (doc, { data: cur, refuse: r }) => {
          if (cur.revision !== rev) throw r('stale')
          const saved = repo.insert(doc)
          return answered({ id: saved.id }, { data: { status: 'idle', documentId: saved.id } })
        },
        failed: (_err) => answered(refuse('download_failed'), { data: { status: 'idle' } }),
      },
    )
  },
  PING: (_args, { awaits, answered, refuse }) =>
    awaits(pingServer, {
      failed: () => answered(refuse('unreachable')),
    }),
}
```

### How it works

1. **Step 1 (Managed World):** `IMPORT` commits `{ data: { status: 'importing' } }`. No database transaction stays open.
   Once Step 1 crosses the durability boundary, the host launches the async download callback in the External World.
2. **External World:** `downloadDocument` and `parseDocument` run with ordinary `async`/`await` and an abort `signal`.
3. **Step 2 (Managed World):** When the work settles, the host checks that the owning state's incarnation is still live:
   - If the document closed while downloading, the completion is discarded (and explained by `explain()`).
   - If still live, `then` runs in a **fresh atomic transaction**, verifies `cur.revision === rev`, inserts the row,
     and terminates the ask with `answered({ id }, ...)`.

---

## 4. Multi-Stage Async Workflows: Named Awaited `step()` (Pillar 3b)

### Before (`legacy` / `master` workarounds)

A multi-stage workflow like terminal restart (commit `"restarting"` -> respawn PTY -> commit `"running"`) either splits
into synthetic states/events or smuggles resolver closures inside internal events (`commitInStep`):

```ts
// Before: synthetic internal events + smuggled closures or scattered state transitions
type Events =
  | { type: '_BEGIN_RESTART'; reason: string; resolve: (gen: number) => void; reject: (e: unknown) => void }
  | { type: '_COMMIT_RESTARTED'; pid: number; gen: number; resolve: (r: { pid: number }) => void }

// Static graph analyzer cannot see the flow; `WRITE_CONFLICT` cannot safely replay closures;
// module-level maps or closures leak across the Managed/External boundary.
```

### After (RFC Pillar 3b — Named Awaited Self-Step)

Private named steps live in a typed `steps` table (pure data in, pure data out via `returned`). `work` calls
`await step('NAME', payload)` in straight-line `async`/`await`:

```ts
import { returned, state } from '@apackdev/state'

type TermShape = { data: { generation: number; pid: number | null; phase: string; closing: boolean } }
type TermSteps = {
  BEGIN_RESTART: { args: { reason: string }; result: { generation: number } }
  COMMIT_RESTARTED: { args: { pid: number; generation: number }; result: { pid: number } }
}
type TermAsks = { RESTART: { args: { reason: string }; answer: { pid: number } } }

const terminal = state.of<{ shape: TermShape; steps: TermSteps; asks: TermAsks }>()({
  data: { generation: 0, pid: null, phase: 'running', closing: false },
  holds: (hold) => ({
    pty: hold({
      acquire: async (_a, { signal }) => await spawnPty(signal),
      release: async (pty) => await pty.kill(),
    }),
  }),
  steps: {
    BEGIN_RESTART: ({ reason }, { data, refuse }) => {
      if (data.closing) throw refuse('closing')
      const generation = data.generation + 1
      return returned({ generation }, { data: { generation, phase: `restarting:${reason}` } })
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
      done: (out, { answered, refuse }) =>
        out.ok ? out.value : answered(refuse('restart_failed'), { data: { phase: 'failed' } }),
    }),
  }),
})
```

### How it works

1. **Managed Step #1 (`BEGIN_RESTART`):** Enqueues a pure-data input tagged with `(ownerRef, incarnationId, workId)`.
   Checks incarnation, runs atomically (with full store transaction & `WRITE_CONFLICT` replay), and resolves
   `await step(...)` **only after** Step #1 commits and crosses durability.
2. **External I/O:** `pty.respawn(signal)` runs with zero DB transaction open.
3. **Managed Step #2 (`COMMIT_RESTARTED`):** Re-checks incarnation and `data.generation === generation`. If the owner
   exited during respawn, Step #2 is rejected with `Cancelled` without running.
4. **No silent retroactive rollback:** If `pty.respawn` throws after Step #1 committed, Step #1 stays committed; `work`
   handles explicit compensation in `try`/`catch` or `done`.
5. **Graph & replay preserved:** Because every re-entry targets a declared named entry in `steps` with pure-data
   payloads, `@apackdev/state/graph` sees every possible transition without closure inspection.

---

## 5. Explicit 3-Way `Store.transact` & Uncertain-Commit Fencing (Pillar 4a)

### Before (`master` at `5e1a62d`)

[checks/real/sqlite-store.mjs](../../checks/real/sqlite-store.mjs) runs SQL `COMMIT` inside `committed()`, which the
host calls without catching errors or distinguishing definite rollback from an uncertain disk commit:

```ts
// Before: `committed()` is both a receipt getter AND where SQLite runs `COMMIT`
const storeBefore = {
  watermark: true,
  unit: (run) => {
    if (!open) db.exec('BEGIN')
    open = true
    db.exec('SAVEPOINT handler')
    try {
      const gave = run()
      db.exec('RELEASE handler')
      return gave
    } catch (err) {
      db.exec('ROLLBACK TO handler; RELEASE handler')
      throw err
    }
  },
  committed: () => {
    // If `COMMIT` throws after writing (e.g. fsync/IO error), the raw error escapes to
    // `send`'s caller, NO defect fires, and the system STAYS OPEN with stale in-memory state!
    if (open) db.exec('COMMIT')
    open = false
    return ++seq
  },
  durable: () => durableSeq,
  watch: (told) => subscribe(told),
}
```

### After (RFC Pillar 4a)

One explicit `Store.transact(run)` operation owns the whole step transaction and returns a 3-way `StepCommit`:

```ts
import type { StepCommit, Store } from '@apackdev/state'

const storeAfter: Store = {
  receipt: () => ({ seq: committedSeq, durable: durableSeq >= committedSeq }),

  transact: <T>(run: (unit: <R>(fn: () => R) => R) => T) => {
    let wrote = false
    db.exec('BEGIN')
    const unit = <R>(fn: () => R): R => {
      db.exec('SAVEPOINT handler')
      try {
        const res = fn()
        db.exec('RELEASE handler')
        return res
      } catch (err) {
        db.exec('ROLLBACK TO handler; RELEASE handler')
        throw err
      }
    }

    let value: T
    try {
      value = run(unit)
    } catch (err) {
      db.exec('ROLLBACK')
      const retryable = isWriteConflict(err)
      const commit: StepCommit = { status: 'rolled_back', retryable, error: err }
      return { commit }
    }

    try {
      db.exec('COMMIT')
      if (wrote) committedSeq += 1
      return {
        value,
        commit: { status: 'committed', seq: committedSeq, durable: durableSeq >= committedSeq },
      }
    } catch (err) {
      // If SQLite is still in a transaction, rollback is definite; otherwise outcome is uncertain!
      if (db.isInTransaction) {
        db.exec('ROLLBACK')
        return { commit: { status: 'rolled_back', retryable: isWriteConflict(err), error: err } }
      }
      return { commit: { status: 'uncertain', error: err } }
    }
  },

  onDurable: (listener) => subscribeDurable(listener),
}
```

### How it works

- **`committed`:** Host installs `stepped.config`, hands `{ seq, durable }` to the durability gate, and releases
  publications/work once durable.
- **`rolled_back` (`retryable: true`):** Host discards speculative state and replays pure `kernel.step` from `before`
  up to `maxConflictRetries`; because `ROLLBACK` ran across the whole step, double-writes are impossible.
- **`rolled_back` (`retryable: false`):** Memory and disk agree on `before`; host emits a defect and fails the ask.
- **`uncertain` (or an uncaught throw from `transact`):** Host **fences the system immediately** — refusing further
  normal steps, emitting an `uncertain_commit` defect, and settling pending asks as `unconfirmed` so the app never
  continues running with memory diverged from disk.

---

## 6. Visible Defects by Default & `testSystem()` (Pillar 4b)

### Before (`master` at `5e1a62d`)

```ts
import { state, system } from '@apackdev/state'

const broken = state<{ data: { n: number } }, { type: 'BOOM' }>()({
  data: { n: 0 },
  on: {
    BOOM: () => {
      throw new Error('unexpected null pointer')
    },
  },
})

const sys = system() // no `onDefect` passed
const h = sys.start('b', broken)
await sys.send(h, { type: 'BOOM' })
// Resolves cleanly! Nothing is logged to console, and a unit test passes silently!
```

### After (RFC Pillar 4b)

```ts
import { system } from '@apackdev/state'
import { testSystem } from '@apackdev/state/testing'

// 1. Production / dev default: prints structured diagnostic (owner, handler, cause, stack)
const sys = system() // default: onDefect: 'console'
const h = sys.start('b', broken)
await sys.send(h, { type: 'BOOM' })
// -> console.error('[apack-state defect] owner=b handler=BOOM ... Error: unexpected null pointer')

// Silence is explicit:
const quiet = system({ onDefect: () => {} })

// 2. Test harness default: fails the test automatically on any unexpected defect
const tsys = testSystem()
const th = tsys.start('b', broken)
await tsys.send(th, { type: 'BOOM' }) // FAILS TEST unless wrapped in tsys.expectDefect(...)!

await tsys.expectDefect({ owner: 'b', message: /unexpected null pointer/ }, async () => {
  await tsys.send(th, { type: 'BOOM' })
})
```

### How it works

`system()` supplies a default console diagnostic sink (just as it supplies the real clock), while `testSystem()`
defaults `onDefect` to `'throw'` / test-failure collection. If a custom `onDefect` callback itself throws, the host
routes that failure to a fallback sink rather than swallowing it.

---

## 7. Field-Level Vue Reactivity & Publication-Aware `Bound.send` (Pillar 4c)

### Before (`master` at `5e1a62d`)

[package/vue.ts](../../package/vue.ts) shares one `shallowRef` per state address and types `Bound.send` as `void`:

```ts
import { watchEffect } from 'vue'
import { vueBinding } from '@apackdev/state/vue'
import { useRouteSync } from '@apackdev/state/vue-router'

const { useState } = vueBinding<{ editor: typeof editorState }>()
const bound = useState('editor')

let renders = 0
watchEffect(() => {
  // Only reads `data.title`
  void bound.state.value.data.title
  renders += 1
})

// Mutating unrelated `data.cursorLine` replaces the whole address `shallowRef`!
bound.send({ type: 'MOVE_CURSOR', line: 42 }) // returns `void`, not `Promise<void>`
// BUG: `renders` incremented even though `data.title` did not change!

// `useRouteSync` silently assumes `bound.send` published synchronously before the next line.
useRouteSync(router, bound, spec)
```

### After (RFC Pillar 4c)

Same `useState` surface, backed by lazy per-field `shallowRef` boxes diffed by `Object.is`, and `Bound.send` returns
`Promise<void>`:

```ts
import { watchEffect } from 'vue'
import { vueBinding } from '@apackdev/state/vue'
import { useRouteSync } from '@apackdev/state/vue-router'

const { useState } = vueBinding<{ editor: typeof editorState }>()
const bound = useState('editor')

let renders = 0
watchEffect(() => {
  // Lazily subscribes ONLY to the `data.title` field box
  void bound.state.value.data.title
  renders += 1
})

// Awaitable publication receipt; unrelated `data.title` watchers do NOT re-run!
await bound.send({ type: 'MOVE_CURSOR', line: 42 })
// `renders` is STILL 1 (`Object.is(prev.data.title, next.data.title) === true`)!

// `useRouteSync` awaits/supersedes on the publication promise (or rejects async hosts explicitly).
useRouteSync(router, bound, spec)
```

### How it works

1. **Field locality:** Because the kernel shares untouched field references across revisions, the Vue adapter keeps
   lazy per-field `shallowRef` boxes (and per-key `pending`/`armed` boxes) behind a read-only proxy. On publication,
   only fields where `!Object.is(prev, next)` write to their box — giving **0** invalidations of unrelated readers.
2. **Publication-aware `Bound.send`:** Returning `Promise<void>` exposes the system's publication boundary to callers
   and allows `useRouteSync` to reconcile safely even when an asynchronous-durability store (such as `elmdb` or WAL
   SQLite) gates publication.

---

## 8. Causal Explainability: `explain()` & `timeline()` (Pillar 5)

### Before (`master` at `5e1a62d`)

When an `IMPORT` completion is dropped, a `SAVE` ask hangs, or a resource stays open, developers add temporary
`console.log` statements across handlers and host hooks to reconstruct what happened.

### After (RFC Pillar 5)

Query structured causal explanations directly from the runtime's existing incarnation, causation, and durability
metadata:

```ts
// 1. Inspect a live (or recently stopped) owner
const docReport = sys.explain(docHandle)
// {
//   ref: 'editor/doc-3',
//   incarnation: 4,
//   status: 'exited',
//   exitedAtStep: 19,
//   cause: { event: 'CLOSE_DOC', from: 'workspace' },
//   droppedWork: [
//     {
//       name: 'IMPORT',
//       workId: 'w14',
//       reason: 'owner_exited',
//       summary: "Work IMPORT (#w14) discarded: owner 'editor/doc-3' (incarnation #4) " +
//         "exited at step #19 via CLOSE_DOC (caused by 'workspace').",
//     },
//   ],
// }

// 2. Inspect a pending ask
const saveWhy = sys.explain({ askId: 'a9' })
// "Ask SAVE (#a9) committed at step #42; waiting for store durability seq #42 (current durable: #41)."

// 3. Inspect recent causal history
const recent = sys.timeline({ limit: 50 })
for (const entry of recent) {
  console.log(`#${entry.step} [${entry.owner}] ${entry.label} -> ${entry.outcome}`)
}
```

### How it works

The host and kernel already record `(step, ownerRef, incarnationId, cause, since, origin, durableSeq)` on every step,
reconciliation diff, and durability-gate entry. `explain()` and `timeline()` project those existing records into
structured objects and one-line summaries with zero user instrumentation.
