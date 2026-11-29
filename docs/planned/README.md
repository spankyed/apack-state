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
| **P1** | [async-run-excellence.md](async-run-excellence.md) | First-class pure `async/await` `run`: callback-form `outside((signal) => ...)`, Never-Settle cancellation + synchronous LIFO `defer()`, cold-thenable structured concurrency (`race`, `all({ concurrency })`, flattened `timeout`, `retry`), backpressured `stream()`, and 3-rule IDE lint (`@apackdev/state/lint`) — deletes `Cancelled` while keeping domain errors flowing to `failed` | `#69`, `#98`, `#101` |
| **P1** | [local-work-streaming-and-policies.md](local-work-streaming-and-policies.md) | Frame-batched `progress` on local `work` (**P1**, making linear multi-step I/O pipelines first-class with UI phases), plus `whenPending: 'ignore' \| 'restart'` on `calls` and `concurrency` caps on `each`/`many` (**P2**) | `#99` |
| **P1** | [state-invariants.md](state-invariants.md) | Per-state safety properties checked after every committed step in dev builds and across every DPOR interleaving in `explore()` | `#69` (optional, for `explain()` attribution) |
| **P1** | [wire-correlation-ids.md](wire-correlation-ids.md) | Exact cross-system causal edges across `@apackdev/link`, deleting ~150 lines of conservative blinding heuristics in `src/inspect.ts` | `#69`, coordinated `apack-link` wire bump |
| **P2** | [whole-app-graph-verification.md](whole-app-graph-verification.md) | Cross-system `composeGraphs()` static pass: cross-system ask-cycle detection, refusal exhaustiveness, substate-reachability mismatches, and unused backend endpoints | `#98`, `#101` |
| **P3** | [pack-fault-containment-and-drain.md](pack-fault-containment-and-drain.md) | Per-root-handle step budgets and fault isolation so a runaway third-party pack cannot halt the backend, plus `drain(handle)` for clean pack hot-reload/uninstall | Current kernel |
| **P3** | [deterministic-flight-recorder.md](deterministic-flight-recorder.md) | Opt-in boundary input recorder that turns any live bug report or DevTools session into a deterministic replayable test and time-travel trace | `#69`, `Clock`, `async-run-excellence` |

## Sequencing Rationale

1. **Start with [async-run-excellence.md](async-run-excellence.md), `progress` from [local-work-streaming-and-policies.md](local-work-streaming-and-policies.md), [state-invariants.md](state-invariants.md), and [wire-correlation-ids.md](wire-correlation-ids.md):**
   - `progress` on local `work` gives linear multi-step I/O pipelines UI phases inside the existing handler model, while `async-run-excellence` completes `async run` with `outside((signal) => ...)`, Never-Settle + `defer()`, structured concurrency (`race`, `all`, flattened `timeout`, `retry`), `stream()`, and live IDE lint (deleting `Cancelled`).
   - `state-invariants` has a tiny API surface and immediately multiplies the bug-finding power of every existing `explore()` test by checking intermediate states, not just final assertions.
   - `wire-correlation-ids` removes the last heuristic approximation in `@apackdev/state/inspect` before DevTools panels or automated agents depend on cross-system traces under heavy multi-window concurrency.
2. **Next, `whenPending`/`concurrency` in [local-work-streaming-and-policies.md](local-work-streaming-and-policies.md) and [whole-app-graph-verification.md](whole-app-graph-verification.md):**
   - `whenPending: 'restart'` and `concurrency` remove manual `cancel + call` pairs and unbounded fan-outs.
   - `composeGraphs()` extends `@apackdev/state/graph` from per-file checks to whole-app / `apack pack validate` seam verification.
3. **Before opening third-party community packs widely, [pack-fault-containment-and-drain.md](pack-fault-containment-and-drain.md) and [deterministic-flight-recorder.md](deterministic-flight-recorder.md):**
   - Fault containment and graceful drain protect the desktop host from buggy packs and make hot-reload predictable.
   - The flight recorder closes the loop between production/DevTools bugs and deterministic tests.
