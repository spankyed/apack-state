# Will-not-do patterns

Patterns that were reviewed or tried and **explicitly declined on architectural principle** — distinct from
[`docs/deferred/`](../deferred/) (things waiting on a concrete call site or trigger) and
[`docs/planned/`](../planned/) (approved next-up work).

Check this directory before proposing new `Def` keys, `Scope` verbs, or top-level exports so declined patterns are not
re-introduced under a new name. The shared architectural criterion is recorded in
[#169](https://github.com/spankyed/apack-state/issues/169) and
[docs/paper/state-system-programming.md](../paper/state-system-programming.md): a state is the unit of ownership, a
step is the unit of atomicity, and a system is the consistency boundary — evaluate proposals against the state-system
contract, not feature parity with actor or statechart runtimes.

| Document | Declined patterns | What to use instead |
|---|---|---|
| [declined-ergonomics.md](declined-ergonomics.md) | Declarative `forward` / ask-delegation; `scope.cancelAll()`; `when` / `enabled` option on `loads` & `follows` | Direct child addressing or headless system-only features; `cancel(name)` on `each`, substate-scoped `calls`, and `whenPending: 'restart'`; `args` returning `null \| undefined \| false` (field gating), substates (mode gating), and `reload(name, key?)` (imperative refresh) |
| [reviewed-and-declined.md](reviewed-and-declined.md) | `actor.trigger.EVENT()` proxy; parallel regions & history states; `always` / `final` / `output`; mutable `refs` & `watch`/`track`; `reenter: true`; `peersFor<Net>()`; runtime `(ref, askName)` cycle-membership banning | Plain event objects; separate states + atomic steps; `starts`/`follows`/`loads` + `report(event)`; `setup`/`run` closures + `onExit`/`defer`; `{ at }` re-entry vs `{ data }` in-place update; `system<N>()`; `MAX_ASK_DEPTH` + static graph verification |
| [generators-take-and-update.md](generators-take-and-update.md) | Generator-based `run` (`function*` / `yield*`); `take(event)` inside `run`; mid-`run` `update()` mutations | Pure `async/await` `run` + `outside`/`defer`; explicit states & `on` handlers; `calls`/`loads` + `answered(value, next)` |
| [ask-on-a-later-turn.md](ask-on-a-later-turn.md) | Deferring `ask()` dispatch to a later turn | Synchronous step-commit dispatch so schedule orderings stay minimal and deterministic |
