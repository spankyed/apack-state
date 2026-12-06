# Archived Architecture Plans

Historical design plans that have shipped on `master`. Kept here as design-rationale records; for the live contract
and API, see [api.md](../api.md), [design.md](../design.md), and [guarantees.md](../guarantees.md).

## Index

| Plan | Shipped in | Summary |
|---|---|---|
| [local-work-streaming-and-policies.md](local-work-streaming-and-policies.md) | `#153`, `#162` | Frame-batched `progress` on local `work`, `whenPending: 'ignore' \| 'restart'` on `calls`, and FIFO `concurrency` caps on `loads.each` / `calls.each` / `calls.many` |
| [state-invariants.md](state-invariants.md) | `#156` | Per-state runtime `invariants` checked after every committed step in dev/test and across every DPOR interleaving in `explore()` / `exploreState()` |
| [wire-correlation-ids.md](wire-correlation-ids.md) | `spankyed/apack-link#42`, `#161` | Exact cross-system wire `origin` correlation IDs across `@apackdev/link`, `Port`, `StepLog`, and `Inspector` |
| [whole-app-graph-verification.md](whole-app-graph-verification.md) | `#163` | Cross-system `composeGraphs()` static pass and `--compose` / `--closed` / `--unused` CLI flags |
| [vue-router.md](vue-router.md) | `feat/vue-router-sync` | `@apackdev/state/vue-router` (`useRouteSync`) superseding latest-wins bidirectional URL ↔ state reconciler structurally typed for `vue-router` 4/5 and custom routers |
