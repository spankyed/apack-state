# Handoff

Where the rewrite stands. One file, rewritten as it moves; the history is in git.

## Who does what

The owner lifted the clean room on 2026-12-07: anyone may read anything. Whoever writes a part does not review it.

| Session | Does |
|---|---|
| state (rfc) | The contract, the reference, the cases, the door, the exemplars, the models, the host, the tooling |
| core-kernel | `core/`, and its check against the reference input by input |
| clean-room | Reviews every pull request, to break it |

## Pull requests

| | Holds | State |
|---|---|---|
| 191 to 194, 196, 197, 199 to 201, 204 to 209 | Ledger, contract, reference, cases, door, exemplars, gate, progress, reconciling, models, deep values, the host and simulated ports, the runtime, the door for a net, the package | Merged |
| 195, 198, 203 | `core/`, in three slices, by core-kernel | Merged |
| 210 | What apack needs of the package: work asks a peer or a state its own started, a real `AbortSignal`, typed refusals, `within`, exports | Merged |
| 212 | The differential marks: `checks/differential/`, each mark placed with a mutant only its check kills | Merged |
| 211 | The package's system is made from `core/`, and the host settles read identity and snapshot order | Merged |

Each was merged with CI green and no finding from clean-room left open, with three exceptions in how they landed:

- 195 and 198 were not merged on their own. 203 carried their commits, and when it merged at f92cce6, with CI green,
  GitHub marked both merged. 195's last review, at 1d528bf, listed 17 defects: 16 shared with the reference, settled
  in 197, and one of core's alone, which 197's rule closed once core followed it in 203. 198's last review, at
  11b3078, listed one shared defect, how deep an input may be nested, settled in 204 and in `core/` by f0ef1bf and
  d2d8c76, which landed through 203.
- 203 has no review or comment on GitHub.

`master` publishes `pkg-<commit>` for each commit from 51a2439 (209), which brought the packages workflow; the merges
from 191 to 208 have no release. No pull request onto `master` is open; 175 and 188 are onto `legacy`, the old
kernel's branch.

## Gates

| Stage | Open |
|---|---|
| 1 to 6 | None: `npm run gate -- 1` to `-- 6` each say every need is held, at `master` 0de86d3 |

Stage 4's differential needs are held by `checks/differential/`: `kernel.test.mjs` holds `core/` to the reference
input by input, `gate.test.mjs` the two gates, and `host.test.mjs` the simulated host under every order. Each mark
there was placed with a mutant of `core/` or of the host that only its check kills.

Stage 6's own needs are the graph analyser's claims, each held by a case of `checks/graph/` (the kind `graph`); the
rest of `npm run gate -- 6` is the needs of stages 1 to 5 again. apack's move is not a claim of this ledger and nothing
here can hold it; it is the pull request left for the owner, below, and its evidence is apack's own chain.

## What is left

- Stage 6: apack on the new package, as one pull request left for the owner. Under way in the monorepo worktree
  `monorepo-worktrees.noindex/state-new-kernel`, branch `session/state-new-kernel`, cut from
  `feat/state-cutover-hardening` (apack's `master` does not use this package yet: pull requests 677 and 719 of the
  monorepo bring it in, and the move sits on 719). The worktree's `package.json` pins `pkg-51a2439`, with a build of
  210 laid over `node_modules/@apackdev/state/dist` by hand. 210 is merged and in `pkg-5693a22` and `pkg-0de86d3`;
  the pin moves to the latter, which also holds 211, and nothing has moved it yet.
  Order: the SDK and the pack generator; then the host, server, renderer and test kit beside the built-in pack's
  features, templates and fixture packs; then the cross-feature specs and one chain run.
- The graph analyser (`@apackdev/state/graph`) reads the rewrite's definitions. apack's two pack validators built on
  it are switched off by the move and say so. `validate-graphs.ts` runs on it as it is; `validate-machine-handlers.ts`
  finds no machine of the rewrite until it asks the analyser for its definitions (`findStateDefinitions`) and walks
  them by `STATE_KEYS`, which a copy of it does with every case passing ([design](design.md#the-graph-analyser)).

## Decided for the owner

Each is in `docs/design.md` with its reason. The ones most worth a second look:

- What a handler returns as data is frozen whether or not the change is made. This replaced a claim that a refused
  change leaves its values unfrozen, which cannot hold without copying every value.
- Values that are not plain objects or arrays are opaque to a kernel: not frozen, not read. A plain value that
  reads a key through a getter is taken nowhere.
- What is no input is a defect, and `step` does not throw for it. Work that does not say how it ended failed; an
  acquire or a release that does not say it failed is taken to have gone well, so what may be held is released.
- A handler that raises or tells what is no event has failed.
- An ask made by work is answered `abandoned` when that work ends or is dropped.
- A loss at the gate is measured against the last step that left, not what the store said after the gate closed.
- A write beside an answer with work is not refused in the definition: the order they settle in decides.
- A timer belongs to the state that declares it, not the state whose handler set it.
- `create` throws for a limit that is no count, and `define` throws for a table it cannot settle.
- A state another started is stopped only by its starter's data; a `stop` naming it is a defect that has finished.
  Its own stop is said as `ended`, which nothing waits for.
- A drain waits for everything under its owner, whichever stop left it, and refuses that owner's starts meanwhile.
- A delivery that sets a field its declaration is asked from is refused as a circle, only while its state stays
  active.
- A key of a started state is any text, a file's path for one. Its `%` and `/` are written `%25` and `%2F` in the
  address. Before, a key with a `/` was a defect, which froze a table keyed by paths.
- Only a state that `state` made is started through the door, and it is given its fields and no other.
- Where a shape does not say where a state starts and the states under it are given different fields, a move into
  it does not compile: it names the child. Before, the door asked for all their fields, which the kernel refuses.
- A stop is modelled with a store durable as far as it said, and with one flushed as it closes.
- The host is one program over ports, and the model host is that program on simulated ports.
- The per-input check of `core/` against the reference is core-kernel's, in `checks/differential/`. No second one is
  written.
- A value is as deep as it is: no limit on depth in the contract, and a kernel walks a value without the stack.
- An ask made of a system that has closed ends at once, as the kind its close was.

- In a net, what `child` gives is a value of its own (`Started`) and not text. All text is a name and is resolved.
  Addresses are compared by what they hold.
- A name `resolve` refuses fails the handler or the work that used it, though it caught what was thrown.
- What is told is an address or a peer: anything else fails the handler.
- An asker's name is one open ask's, and is kept from when the asker goes until its answer can no longer leave.
- A system attached twice is told once, and parted when each join is taken back.
- A system is made for a kernel, `runtime(kernel)`, and the package's is `core/`.
- The host settles read identity and snapshot order, so `core/` and the reference give the same reads.
- A component reads a whole state, and a wait ends only by the state being so.
- A clock moved by hand never goes back.
- A signal stays in the host's table until its work or acquire lands, aborted if the work was dropped or the system
  closed, so `signal(id)` answers for work that has not ended. What a listener of it throws is the program's
  uncaught error, as it is of any signal.
- A read gives the value it gave before while the state holds the same data at the same place, kept for each state
  apart, and a snapshot lists its states in the one order an object can keep them: array indices first, as numbers,
  then the rest in code-unit order.
- The package is packed from each `master` commit as `legacy`'s are, under the same tag form, `pkg-<commit>`.
- Work asks a peer as it tells one, and the first system joined is asked; the kernel has no part in it.
- A timer declared with `each` is one for each key, so apack's keyed timers are declared as they are.
- A view that fails is the program's to say in its rows: apack's rows are its own envelope.
- apack's `calls` stay calls: `single`, `each` and `many`, with `whenPending`, `concurrency`, `call` and `cancel`,
  launched once their handler has returned. A read that follows a state's data is still better as standing work.
- A state declares no call, load or timer a state above or below it declares, and states that share a name declare
  it alike; the kernel refuses a definition that does otherwise as it starts, and the door refuses the shape.

## Not verified

- The Vue binding was run in a scope with no page: no component was mounted in a browser.
- Nothing of apack has run on the new package.
- The simulated store is written to by one process. Commits from another process are not modelled.
- The ledger reads a suite's list and a project's files with a reader of its own, not the compiler.
- The door cannot tell an instance of a class with fields alone from a table; the kernel refuses it when given.
- clean-room wrote `/tmp/tsconfig.json` during a pass and removed it; whether a file of that name was there before
  is not known.
