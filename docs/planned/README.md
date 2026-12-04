# Planned Architecture Roadmap

Status: planned, 2026-11-28 (updated 2026-11-29 after landing `#69`, `#98`, `#99`, `#101`, `#104`, and `#105`).
Designed at the architectural level; ready to pick up alongside migrating `monorepo` call sites.

Each document here covers one high-leverage capability that moves `@apackdev/state` from a strong state kernel to an
end-to-end verified, observable, fault-isolated platform for desktop apps and third-party packs. Nothing here is
speculative framework bloat: each item directly closes a concrete gap visible in `apack-state`, `apack-link`, or
`monorepo`, while preserving the kernel's core invariants (single mutation model, affordances, and pure `async/await`).

*(Built on `master`: `outside((signal) => …, options?)` and `defer(release)` in `#105`, frame-batched `progress` on local `work`, per-state `invariants`, exact wire `origin` correlation IDs across `@apackdev/link`, `whenPending`/`concurrency` policies on `calls`/`loads`, and whole-app `composeGraphs()` static verification — see [design.md](../design.md) and [guarantees.md](../guarantees.md).)*

## Index & Recommended Order

| Priority | Plan | What it unlocks | Depends on |
|---|---|---|---|
| **Done** | [local-work-streaming-and-policies.md](local-work-streaming-and-policies.md) | Frame-batched `progress` on local `work`, `whenPending: 'ignore' \| 'restart'` on `calls`, and `concurrency` caps on `loads.each`/`calls.each`/`calls.many` | `#99` (landed) |
| **Done** | [state-invariants.md](state-invariants.md) | Per-state safety properties checked after every committed step in dev builds and across every DPOR interleaving in `explore()` / `exploreState()` | `#69` (landed) |
| **Done** | [wire-correlation-ids.md](wire-correlation-ids.md) | Exact cross-system causal edges across `@apackdev/link`, deleting ~150 lines of conservative blinding heuristics in `src/inspect.ts` | `#69` (landed), coordinated `apack-link` wire bump |
| **Done** | [whole-app-graph-verification.md](whole-app-graph-verification.md) | Cross-system `composeGraphs()` static pass: cross-system ask-cycle detection, refusal exhaustiveness, substate-reachability mismatches, and unused backend endpoints | `#98`, `#101` (landed) |
| **P3** | [pack-fault-containment-and-drain.md](pack-fault-containment-and-drain.md) | Per-root-handle step budgets and fault isolation so a runaway third-party pack cannot halt the backend, plus `drain(handle)` for clean pack hot-reload/uninstall | Current kernel |
| **P3** | [deterministic-flight-recorder.md](deterministic-flight-recorder.md) | Opt-in boundary input recorder that turns any live bug report or DevTools session into a deterministic replayable test and time-travel trace | `#69`, `#105`, `Clock` (landed) |
| Waits on call sites | [run-combinators.md](run-combinators.md) | `race`, `all({ concurrency })`, `timeout`, `retry` and `stream` over branches that each get a scope of their own, so a branch given up has its asks and sleeps ended at once | Three call sites in apack (`#105` landed) |

## Sequencing Rationale

1. **Start with `progress` from [local-work-streaming-and-policies.md](local-work-streaming-and-policies.md), [state-invariants.md](state-invariants.md), and [wire-correlation-ids.md](wire-correlation-ids.md):**
   - `progress` on local `work` gives linear multi-step I/O pipelines UI phases inside the existing handler model (building on `#99` and `#105`). The combinators in [run-combinators.md](run-combinators.md) start when apack has the call sites for them.
   - `state-invariants` has a tiny API surface and immediately multiplies the bug-finding power of every existing `explore()` test by checking intermediate states, not just final assertions.
   - `wire-correlation-ids` removes the last heuristic approximation in `@apackdev/state/inspect` before DevTools panels or automated agents depend on cross-system traces under heavy multi-window concurrency.
2. **Next, `whenPending`/`concurrency` in [local-work-streaming-and-policies.md](local-work-streaming-and-policies.md) and [whole-app-graph-verification.md](whole-app-graph-verification.md):**
   - `whenPending: 'restart'` and `concurrency` remove manual `cancel + call` pairs and unbounded fan-outs.
   - `composeGraphs()` extends `@apackdev/state/graph` from per-file checks to whole-app / `apack pack validate` seam verification.
3. **Before opening third-party community packs widely, [pack-fault-containment-and-drain.md](pack-fault-containment-and-drain.md) and [deterministic-flight-recorder.md](deterministic-flight-recorder.md):**
   - Fault containment and graceful drain protect the desktop host from buggy packs and make hot-reload predictable.
   - The flight recorder closes the loop between production/DevTools bugs and deterministic tests.
