# Declined ergonomics: `forward`, `scope.cancelAll()`, and `when`/`enabled` on `loads`/`follows`

Status: will not do, 2026-12-04. Three convenience APIs surfaced during the `apack` monorepo integration audit and
declined outright rather than deferred. Each papers over a modeling smell or breaks a TypeScript/lifetime invariant
while a smaller native pattern already exists. Recorded here so they are not re-proposed.

---

## 1. Declarative `forward` / ask-delegation to children

### What was proposed
A `Def` clause (e.g. `forward: { child: ['ASK_A', 'ASK_B'] }` or event-forwarding sugar) to replace boilerplate like
`codeSystem`'s 103-ask `delegateAsks()` proxy and `commitState`'s 52-handler `tell(child(...))` forwarding trampoline.

### Why it is declined
- **Encourages god-router parents.** Pass-through forwarding only appears when unrelated domains are crammed behind a
  single parent ref (`code` wrapping `explorer`, `search`, `commit`, `pr`, `terminal`, `github`, etc.) or when a UI
  component sends to a parent instead of directly to the child handle it already holds.
- **Breaks ownership clarity.** Forwarding duplicates every child's event/ask surface onto its parent's contract,
  doubles step hops in `StepLog`/DPOR traces, and hides which state actually owns the interaction.

### What to use instead
- **Backend:** Register independent domains as separate headless system-only features (`system` + `contract`, no
  `surface`) so callers address them directly over `Net`.
- **Frontend:** Bind to the child with `useState(() => parent.child('composer'))` and call `child.send(...)` directly;
  parents coordinate only cross-child invariants and shared lifecycle.

---

## 2. `scope.cancelAll()`

### What was proposed
A blunt `cancelAll()` verb on `Scope` / `EventScope` to cancel every in-flight `call` owned by the current state at
once, motivated by multi-call cancel lists (`leaveDiscussionCalls`, `ROW_ASKS`) and `Object.keys(snapshot.pending.<x>)`
loops.

### Why it is declined
- **Over-cancels parent/sibling work.** Auditing real `apack` call sites showed that multi-call cancel groups almost
  always leave other calls on the same state running (e.g. cancelling PR `details`/`comments`/`threads`/`fileDiff` while
  keeping `list` and `access` alive, or cancelling database row queries while keeping `export`/`import`/`reset` alive).
  A blunt `cancelAll()` either clobbers unrelated work or forces opt-out flags.
- **Duplicates state exit semantics.** Atomic cancellation of a group of calls is already what leaving or re-entering a
  substate does.

### What to use instead
- **All active keys of one `each` call:** `cancel(name)` without `key` (symmetric with `disarm(name)`).
- **Superseding a call on the same state:** `whenPending: 'restart'` on `calls` (see
  [local-work-streaming-and-policies.md](../planned/local-work-streaming-and-policies.md)).
- **Cancelling a group of calls together on navigation/selection change:** Declare those `calls` on a child substate
  (e.g. `selected`); leaving or re-entering that substate cancels the group atomically without touching ancestor calls.

---

## 3. `when` / `enabled` option on `loads` and `follows`

### What was proposed
A separate boolean guard predicate (`when: (data) => boolean` or `enabled: (data) => boolean`) beside `args` on standing
`loads` and `follows` entries (as in TanStack Query).

### Why it is declined
- **Breaks TypeScript type narrowing.** `when: ({ blamePath }) => blamePath !== null` does **not** narrow `blamePath`
  inside `args: ({ blamePath }) => ({ path: blamePath })`, forcing non-null assertions (`blamePath!`) or repeating the
  same null check twice.
- **Two mechanisms for one concept.** `args` already accepts `Read<A> | null | undefined | false` (a single `filterMap`
  expression), where returning nothing aborts any in-flight load or stops the view without calling `done`/`updated`.
- **Hides missing lifecycle states.** When a `{}`-taking load or view has no nullable input to narrow (e.g. *"only
  follow `schemaView` after `SURFACE_STARTED`"*), a root `when` flag encourages boolean-mode soup instead of putting the
  `follow`/`load` on the substate where it belongs.

### What to use instead
- **Field-gated reads (nullable input):** Return early from `args`:
  ```ts
  args: ({ blamePath }) => { if (blamePath) return { path: blamePath } }
  ```
- **Mode-gated reads (`{}` args, lifecycle/visibility gate):** Declare the `follow` or `load` on the substate
  (`states: { booting: {}, ready: { follows: ... } }`).
- **Imperative refresh with unchanged inputs:** Do not add fake `*Rev` counters to `from`; use `reload(name, key?)`
  once added (or an explicit `call` when the operation is an imperative command rather than a standing read).
