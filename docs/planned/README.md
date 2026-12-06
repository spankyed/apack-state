# Planned Architecture Roadmap

Status: planned, 2026-11-28 (updated 2026-12-04 after landing `#153`, `#156`, `#161`, `#162`, `#163`, and
`spankyed/apack-link#42`).
Designed at the architectural level; remaining P3 and on-demand follow-ups are ready to pick up when needed.

Each document here covers one high-leverage capability that moves `@apackdev/state` from a strong state kernel to an
end-to-end verified, observable, fault-isolated platform for modular applications and plugins. Nothing here is
speculative framework bloat: each item directly closes a concrete gap visible in real hosts while preserving the
kernel's core invariants (single mutation model, affordances, and pure `async/await`).

*(Built on `master` and moved to [docs/archived/](../archived/README.md): frame-batched `progress` on local `work` in
`#153`, per-state runtime `invariants` in `#156`, exact wire `origin` correlation IDs across `@apackdev/link` in
`spankyed/apack-link#42` + `#161`, `whenPending`/`concurrency` policies on `calls`/`loads` in `#162`, and whole-app
`composeGraphs()` static verification in `#163`; earlier `outside((signal) => …, options?)` and `defer(release)` landed
in `#105` — see [api.md](../api.md), [design.md](../design.md), and [guarantees.md](../guarantees.md).)*

## Index & Recommended Order

| Priority | Plan | What it unlocks | Depends on |
|---|---|---|---|
| **P3** | [durability-gate.md](durability-gate.md) | `seq`-ordered in-memory output gate releasing step answers, sends, and subscriber word at the database durability watermark `D`, splitting `lost` into definite pre-commit refusal vs. definite post-commit durability loss | `elmdb` v3 (`spankyed/elmdb#299`: `transactWithReceipt` + `durable(seq)` / `waitDurable(seq)`) |
| **P3** | [fault-containment-and-drain.md](fault-containment-and-drain.md) | Per-root-handle step budgets and fault isolation so a runaway module or plugin cannot halt the host system, plus `drain(handle)` for clean hot-reload and teardown | Current kernel |
| **P3** | [deterministic-flight-recorder.md](deterministic-flight-recorder.md) | Opt-in boundary input recorder that turns any live bug report or DevTools session into a deterministic replayable test and time-travel trace | `#69`, `#105`, `Clock` (landed) |
| Waits on call sites | [run-combinators.md](run-combinators.md) | `race`, `all({ concurrency })`, `timeout`, `retry` and `stream` over branches that each get a scope of their own, so a branch given up has its asks and sleeps ended at once | Three real call sites (`#105` landed) |
| Waits on call sites | [vue-router.md](vue-router.md) | Optional `@apackdev/state/vue-router` entry point (`useRouteSync`) providing superseding latest-wins bidirectional URL ↔ state reconciliation | `@apackdev/state/vue`, `vue-router` optional peer |

## Sequencing Rationale

1. **Before running untrusted or dynamically loaded plugins (e.g., third-party community packs in `apack`), [fault-containment-and-drain.md](fault-containment-and-drain.md) and [deterministic-flight-recorder.md](deterministic-flight-recorder.md):**
   - Fault containment and graceful drain protect the host from buggy modules and make hot-reload predictable.
   - The flight recorder closes the loop between production/DevTools bugs and deterministic tests.
2. **On demand, [run-combinators.md](run-combinators.md) and [vue-router.md](vue-router.md):**
   - The combinators start when consumers have three real call sites that race scope waits, fan out with a bound, or put a deadline on part of some work that then continues, where `loads`, `calls`, and `arms` express them worse.
   - `vue-router` sync starts when multiple Vue shells need shared bidirectional URL ↔ state reconciliation and an optional `vue-router` peer sub-entry justifies carrying the adapter in this package.
