# Planned Architecture Roadmap

Status: planned, 2026-11-28 (updated 2026-12-04 after landing `#153`, `#156`, `#161`, `#162`, `#163`, and
`spankyed/apack-link#42`).
Designed at the architectural level; remaining P3 and on-demand follow-ups are ready to pick up when needed.

Each document here covers one high-leverage capability that moves `@apackdev/state` from a strong state kernel to an
end-to-end verified, observable, fault-isolated platform for desktop apps and third-party packs. Nothing here is
speculative framework bloat: each item directly closes a concrete gap visible in `apack-state`, `apack-link`, or
`monorepo`, while preserving the kernel's core invariants (single mutation model, affordances, and pure `async/await`).

*(Built on `master` and moved to [docs/archived/](../archived/README.md): frame-batched `progress` on local `work` in
`#153`, per-state runtime `invariants` in `#156`, exact wire `origin` correlation IDs across `@apackdev/link` in
`spankyed/apack-link#42` + `#161`, `whenPending`/`concurrency` policies on `calls`/`loads` in `#162`, and whole-app
`composeGraphs()` static verification in `#163`; earlier `outside((signal) => …, options?)` and `defer(release)` landed
in `#105` — see [api.md](../api.md), [design.md](../design.md), and [guarantees.md](../guarantees.md).)*

## Index & Recommended Order

| Priority | Plan | What it unlocks | Depends on |
|---|---|---|---|
| **P3** | [pack-fault-containment-and-drain.md](pack-fault-containment-and-drain.md) | Per-root-handle step budgets and fault isolation so a runaway third-party pack cannot halt the backend, plus `drain(handle)` for clean pack hot-reload/uninstall | Current kernel |
| **P3** | [deterministic-flight-recorder.md](deterministic-flight-recorder.md) | Opt-in boundary input recorder that turns any live bug report or DevTools session into a deterministic replayable test and time-travel trace | `#69`, `#105`, `Clock` (landed) |
| Waits on call sites | [run-combinators.md](run-combinators.md) | `race`, `all({ concurrency })`, `timeout`, `retry` and `stream` over branches that each get a scope of their own, so a branch given up has its asks and sleeps ended at once | Three call sites in apack (`#105` landed) |
| Waits on call sites | [vue-router.md](vue-router.md) | Optional `@apackdev/state/vue-router` entry point (`useRouteSync`) providing superseding latest-wins bidirectional URL ↔ state reconciliation | `@apackdev/state/vue`, `vue-router` optional peer |

## Sequencing Rationale

1. **Before opening third-party community packs widely, [pack-fault-containment-and-drain.md](pack-fault-containment-and-drain.md) and [deterministic-flight-recorder.md](deterministic-flight-recorder.md):**
   - Fault containment and graceful drain protect the desktop host from buggy packs and make hot-reload predictable.
   - The flight recorder closes the loop between production/DevTools bugs and deterministic tests.
2. **On demand, [run-combinators.md](run-combinators.md) and [vue-router.md](vue-router.md):**
   - The combinators start when apack has three real call sites that race scope waits, fan out with a bound, or put a deadline on part of some work that then continues, where `loads`, `calls`, and `arms` express them worse.
   - `vue-router` sync starts when multiple Vue shells need shared bidirectional URL ↔ state reconciliation and an optional `vue-router` peer sub-entry justifies carrying the adapter in this package.
