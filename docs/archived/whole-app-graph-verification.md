# Whole-App Cross-System Static Graph Verification

Status: archived (landed 2026-12-04 in `#163`). Priority: P2. Depends on: PR `#98` (unsafe wait analysis) and PR `#101` (`GraphFinding`
locations).

## Problem

`@apackdev/state/graph` (`analyseGraphs`) currently inspects **one state definition at a time**. That catches local
defects (unreachable states, unarmed timers, unhandled declared events, unsafe `run` waits), but cannot see defects
at the **seams between states and systems**:

1. **Cross-system ask cycles:** State `A` asks `B` (`B.SYNC`) while `B.SYNC` asks `A` (`A.REFRESH`). Today this is
   only caught at runtime when hitting `MAX_ASK_DEPTH`.
2. **Dead / uncalled backend endpoints:** A backend state declares `answers: { OLD_MIGRATION: ... }` or takes an
   external event `LEGACY_SYNC`, and nothing in any backend state, window surface, or pack ever sends or asks it.
3. **Substate-mismatch warnings (informational / strict mode):** Window surface `panel` sends `tell('notes', { type: 'SAVE' })`,
   and `notes` declares `SAVE`, but only inside a substate (`editing`) that is unreachable from `notes`'s current
   external entry points.
4. **Unhandled declared refusals:** `notes`'s `WRITE` ask declares `refuses: { empty: ... }`, and `panel` calls
   `WRITE` via `calls`/`loads`, but `panel`'s `done` handler never branches on `failure.kind === 'empty'` (or has no
   fallback branch).
5. **Pack-level wiring checks:** In `apack pack validate`, packs define multiple backend states and frontend surfaces
   that talk to each other through a `Net` — verifying the pack as a whole graph catches cross-file wiring bugs before
   install.

## Goal

Add a composable **`composeGraphs()`** static pass to `@apackdev/state/graph` that links individual `StateGraph`s
(plus their structured call/tell/broadcast/ask edges and refusal types) into a whole-system / whole-pack graph and
emits located `GraphFinding` diagnostics ready for `apack pack validate`.

## Proposed Design

### 1. Structured edges on `StateGraph` (`src/graph.ts`)

Today `reaches` is a formatted string list (`"tell 'notes' SAVE"`, `"ask 'notes' WRITE"`). Retain `reaches` for text
snapshots and add structured, typed outbound references (each carrying its AST `file:line:col` location):

```ts
export interface GraphEdge {
  readonly kind: 'tell' | 'ask' | 'broadcast' | 'follow' | 'load' | 'call' | 'start'
  readonly target: string
  readonly name?: string
  readonly fromState: string
  readonly file: string
  readonly line: number
  readonly column: number
}
```

### 2. Whole-system composition (`composeGraphs`)

```ts
export interface SystemGraph {
  /** All individual state graphs keyed by registered ref (or file + title when unbound). */
  readonly states: ReadonlyMap<string, StateGraph>
  /** Cross-state edges resolved across all provided state definitions. */
  readonly links: ReadonlyArray<{ readonly from: string; readonly to: string; readonly edge: GraphEdge }>
  /** Cross-system findings with 1-based file:line:col locations. */
  readonly findings: readonly GraphFinding[]
  /** Canonical human-readable whole-system summary. */
  readonly text: string
}

export function composeGraphs(
  graphs: ReadonlyMap<string, readonly StateGraph[]>,
  wiring?: Readonly<Record<string, string>>, // optional ref -> StateGraph title/export binding
): SystemGraph
```

### 3. Cross-system checks (zero-false-positives discipline)

Only report findings that are **provably** wrong given the full set of files analyzed:
- **Ask cycles (error):** Build the directed graph `(state, askName) -> (targetState, targetAskName)` from `answers`
  handlers calling `ask(...)`, plus `loads`/`calls` triggered synchronously by ask side effects. Any cycle produces a
  located `GraphFinding` naming the full cycle (`A.X -> B.Y -> A.X`).
- **Missing local target (error when closed-world):** When validating a closed pack/app with `--closed` (all refs
  known), a `tell`/`ask`/`broadcast` to a ref no state in the set registers flags the exact call site.
- **Unreached answers/events (advisory/optional):** Under `--unused`, flag `answers` or `on` events declared on
  internal-only states that no state in the set ever asks or tells (skipping public pack-exported surfaces/APIs).
- **Refusal exhaustiveness (advisory):** When an ask declares named `refuses`, check whether the caller's `done`
  handler narrows `outcome.failure.kind` exhaustively (or handles the fallback branch).

## Invariants & Edge Cases

- **Zero false positives on partial file sets:** Running `analyseGraphs([singleFile])` remains unchanged and never
  guesses about unanalyzed files. Cross-system checks run **only** when explicitly invoked via `composeGraphs()` (e.g.
  from `apack pack validate` or `apack-state-graph --compose`).
- **Dynamic targets / unread handlers:** Follow the exact same soundness rule as `src/graph.ts`'s timer liveness pass —
  if any caller has a dynamic target (`tell(dynTarget, ...)`), suppress "unused target" findings so dynamic wiring
  never causes false positives.
- **Scoped/resolved refs (`forNet(resolve)`):** Support prefix/namespace mapping (e.g., `pack:<id>/...`) via `wiring`
  so pack-local bare names resolve cleanly against qualified host refs.

## Verification Plan

- Unit checks in `checks/graph-compose-check.mts`:
  - Direct 2-hop and 3-hop cross-system ask cycles (`A -> B -> A`) detected with exact `file:line:col`.
  - Non-cyclic diamond (`A -> B -> D`, `A -> C -> D`) produces zero findings.
  - Closed-world missing target flagged at the `tell`/`ask` call site; dynamic target suppresses unused findings.
  - CLI integration (`apack-state-graph --compose <files...>`) outputs deterministic summary and non-zero exit code on
    errors.
- Wire into `apack pack validate` in `monorepo` once merged.

## Open Questions

1. How should `composeGraphs` learn the runtime `ref` name each `State` is started under (`sys.start('notes', notes)`)?
   Options: (a) scan `sys.start(literalRef, stateExpr)` calls in the same TypeScript program automatically, with
   explicit `wiring` override for dynamic starts; (b) match by `Net` system/surface key when states are declared via
   `forNet<Net>()`. Combining (a) and (b) covers both static apps and packs cleanly.
