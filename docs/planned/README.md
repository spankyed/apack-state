# Planned Architecture Roadmap

Status: planned, 2026-11-28. Designed at the architectural level; ready to pick up after landing the current open PRs
(`#69` causal inspector, `#98` graph wait checks, `#99` local work in `loads`/`calls`, `#101` located findings) and
migrating `monorepo` call sites.

Each document here covers one high-leverage capability that moves `@apackdev/state` from a strong state kernel to an
end-to-end verified, observable, fault-isolated platform for desktop apps and third-party packs. Nothing here is
speculative framework bloat: each item directly closes a concrete gap visible in `apack-state`, `apack-link`, or
`monorepo`, while preserving the kernel's core invariants (single mutation model, affordances, and pure `async/await`).

## Index & Recommended Order

| Priority | Plan | What it unlocks | Depends on |
|---|---|---|---|
| **P1** | [async-run-excellence.md](async-run-excellence.md) | `outside((signal) => ...)`, so the signal always reaches outside work, and `defer(release)`, cleanup that runs when the work ends or its owner goes, before the next state's `enter`. `Cancelled` stays | `#98` |
| Waits on call sites | [run-combinators.md](run-combinators.md) | `race`, `all({ concurrency })`, `timeout`, `retry` and `stream` over branches that each get a scope of their own, so a branch given up has its asks and sleeps ended at once | Three call sites in apack, and `async-run-excellence` |
| **P1** | [local-work-streaming-and-policies.md](local-work-streaming-and-policies.md) | Frame-batched `progress` on local `work` (**P1**, making linear multi-step I/O pipelines first-class with UI phases), plus `whenPending: 'ignore' \| 'restart'` on `calls` and `concurrency` caps on `each`/`many` (**P2**) | `#99` |
| **P1** | [state-invariants.md](state-invariants.md) | Per-state safety properties checked after every committed step in dev builds and across every DPOR interleaving in `explore()` | `#69` (optional, for `explain()` attribution) |
| **P1** | [wire-correlation-ids.md](wire-correlation-ids.md) | Exact cross-system causal edges across `@apackdev/link`, deleting ~150 lines of conservative blinding heuristics in `src/inspect.ts` | `#69`, coordinated `apack-link` wire bump |
| **P2** | [whole-app-graph-verification.md](whole-app-graph-verification.md) | Cross-system `composeGraphs()` static pass: cross-system ask-cycle detection, refusal exhaustiveness, substate-reachability mismatches, and unused backend endpoints | `#98`, `#101` |
| **P3** | [pack-fault-containment-and-drain.md](pack-fault-containment-and-drain.md) | Per-root-handle step budgets and fault isolation so a runaway third-party pack cannot halt the backend, plus `drain(handle)` for clean pack hot-reload/uninstall | Current kernel |
| **P3** | [deterministic-flight-recorder.md](deterministic-flight-recorder.md) | Opt-in boundary input recorder that turns any live bug report or DevTools session into a deterministic replayable test and time-travel trace | `#69`, `Clock`, `async-run-excellence` |

## Sequencing Rationale

1. **Start with [async-run-excellence.md](async-run-excellence.md), `progress` from [local-work-streaming-and-policies.md](local-work-streaming-and-policies.md), [state-invariants.md](state-invariants.md), and [wire-correlation-ids.md](wire-correlation-ids.md):**
   - `progress` on local `work` gives linear multi-step I/O pipelines UI phases inside the existing handler model, while `async-run-excellence` makes the signal reach outside work in `run` (`outside((signal) => ...)`) and gives work cleanup of its own (`defer()`). The combinators in [run-combinators.md](run-combinators.md) start when apack has the call sites for them.
   - `state-invariants` has a tiny API surface and immediately multiplies the bug-finding power of every existing `explore()` test by checking intermediate states, not just final assertions.
   - `wire-correlation-ids` removes the last heuristic approximation in `@apackdev/state/inspect` before DevTools panels or automated agents depend on cross-system traces under heavy multi-window concurrency.
2. **Next, `whenPending`/`concurrency` in [local-work-streaming-and-policies.md](local-work-streaming-and-policies.md) and [whole-app-graph-verification.md](whole-app-graph-verification.md):**
   - `whenPending: 'restart'` and `concurrency` remove manual `cancel + call` pairs and unbounded fan-outs.
   - `composeGraphs()` extends `@apackdev/state/graph` from per-file checks to whole-app / `apack pack validate` seam verification.
3. **Before opening third-party community packs widely, [pack-fault-containment-and-drain.md](pack-fault-containment-and-drain.md) and [deterministic-flight-recorder.md](deterministic-flight-recorder.md):**
   - Fault containment and graceful drain protect the desktop host from buggy packs and make hot-reload predictable.
   - The flight recorder closes the loop between production/DevTools bugs and deterministic tests.
