# Planned Architecture Roadmap

Status: planned, 2026-11-28. Designed at the architectural level; ready to pick up after landing the current open PRs
(`#69` causal inspector, `#98` graph wait checks, `#99` local work in `loads`/`calls`, `#101` located findings) and
migrating `monorepo` call sites.

Each document here covers one high-leverage capability that moves `@apackdev/state` from a strong state kernel to an
end-to-end verified, observable, fault-isolated platform for desktop apps and third-party packs. Nothing here is
speculative framework bloat: each item directly closes a concrete gap visible in `apack-state`, `apack-link`, or
`monorepo`.

## Index & Recommended Order

| Priority | Plan | What it unlocks | Depends on |
|---|---|---|---|
| **P1** | [async-run-excellence.md](async-run-excellence.md) | First-class pure `async/await` `run`: Never-Settle cancellation + synchronous LIFO `s.defer()`, synchronous atomic `s.step()`, cold-thenable `Work<T>` (`io`, `ask`, `take`, `sleep`, `race`, `all`, `timeout`, `retry`), backpressured `s.stream()`, 3-rule IDE lint, and `StateGraph` phase extraction (deletes `Cancelled` and `outside()`) | `#69`, `#98`, `#101` |
| **P1** | [state-invariants.md](state-invariants.md) | Per-state safety properties checked after every committed step in dev builds and across every DPOR interleaving in `explore()` | `#69` (optional, for `explain()` attribution) |
| **P1** | [wire-correlation-ids.md](wire-correlation-ids.md) | Exact cross-system causal edges across `@apackdev/link`, deleting ~150 lines of conservative blinding heuristics in `src/inspect.ts` | `#69`, coordinated `apack-link` wire bump |
| **P2** | [local-work-streaming-and-policies.md](local-work-streaming-and-policies.md) | Frame-batched `progress` on local `work`, `whenPending: 'ignore' \| 'restart'` on `calls`, and `concurrency` caps on `each`/`many` | `#99` |
| **P2** | [whole-app-graph-verification.md](whole-app-graph-verification.md) | Cross-system `composeGraphs()` static pass: cross-system ask-cycle detection, refusal exhaustiveness, substate-reachability mismatches, and unused backend endpoints | `#98`, `#101`, `async-run-excellence` |
| **P3** | [pack-fault-containment-and-drain.md](pack-fault-containment-and-drain.md) | Per-root-handle step budgets and fault isolation so a runaway third-party pack cannot halt the backend, plus `drain(handle)` for clean pack hot-reload/uninstall | Current kernel |
| **P3** | [deterministic-flight-recorder.md](deterministic-flight-recorder.md) | Opt-in boundary input recorder that turns any live bug report or DevTools session into a deterministic replayable test and time-travel trace | `#69`, `Clock`, `async-run-excellence` |

## Sequencing Rationale

1. **Start with [async-run-excellence.md](async-run-excellence.md), [state-invariants.md](state-invariants.md), and [wire-correlation-ids.md](wire-correlation-ids.md):**
   - `async-run-excellence` completes the core execution model inside pure `async/await` (deleting `Cancelled` and `outside()` before wider adoption) and unifies declarative (`loads`/`calls`/`arms`) and imperative (`run`) workflows under one mental model.
   - `state-invariants` has a tiny API surface and immediately multiplies the bug-finding power of every existing `explore()` test by checking intermediate states, not just final assertions.
   - `wire-correlation-ids` removes the last heuristic approximation in `@apackdev/state/inspect` before DevTools panels or automated agents depend on cross-system traces under heavy multi-window concurrency.
2. **Next, [local-work-streaming-and-policies.md](local-work-streaming-and-policies.md) and [whole-app-graph-verification.md](whole-app-graph-verification.md):**
   - Streaming `progress` and `whenPending` cover reactive local-work reads/writes cleanly without manual `cancel + call` pairs.
   - `composeGraphs()` extends `@apackdev/state/graph` from per-file checks (including `run` phases/exits from `async-run-excellence`) to whole-app / `apack pack validate` seam verification.
3. **Before opening third-party community packs widely, [pack-fault-containment-and-drain.md](pack-fault-containment-and-drain.md) and [deterministic-flight-recorder.md](deterministic-flight-recorder.md):**
   - Fault containment and graceful drain protect the desktop host from buggy packs and make hot-reload predictable.
   - The flight recorder closes the loop between production/DevTools bugs and deterministic tests.
