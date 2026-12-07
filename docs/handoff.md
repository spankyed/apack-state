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
| 191 to 194, 196, 197, 199 to 201, 204 to 209 | Ledger, contract, reference, cases, door, exemplars, gate, progress, reconciling, models, deep values, the host and simulated ports, the runtime, the door for a net, the package | Merged into `master`, which publishes `pkg-<commit>` |
| 210 | What apack needs of the package: work asks a peer or a state its own started, a real `AbortSignal`, typed refusals, `within`, exports | In review |
| 195, 198, 203 | `core/`, in three slices, by core-kernel. 203 holds all three | Its one finding is fixed; it merges `master` in and is merged at a green head |

Each merges into `master` once review has no open finding and CI is green.

## Gates

| Stage | Open |
|---|---|
| 1 to 3 | None |
| 4 | 70, each a claim with no differential: `core/` is to be held to the reference on it by `checks/core/differential.test.mjs` |
| 5 | The 70 of stage 4, and none of its own |
| 6 | Not begun: the 70 of stage 4 |

`npm run gate -- 4` lists each. They close when `core/` is on `master` and its differential tells the reference's
mutants from the reference: measured at 1500 sequences it killed 269, missed 88 and could not run 65; about 40 of
the missed are of the models and the store, and about 45 are of the kernel (freezing, timers, work called in the
step, asks, holds, order, reconciling). core-kernel has the list.

## What is left

- `core/` on `master`, then `package/index.ts` makes its system from `core` (one line) and the checks that list
  kernels (host, runtime, real, door, package, models) list it.
- The differential marks of stage 4.
- Stage 6: apack on the new package, as one pull request left for the owner. Under way in the monorepo worktree
  `monorepo-worktrees.noindex/state-new-kernel`, branch `session/state-new-kernel`, cut from
  `feat/state-cutover-hardening` (apack's `master` does not use this package yet: pull requests 677 and 719 of the
  monorepo bring it in, and the move sits on 719). The worktree is pinned to `pkg-51a2439` with a build of 210 laid
  over `node_modules/@apackdev/state/dist` by hand; it is pinned to the release that holds 210 once that merges.
  Order: the SDK and the pack generator; then the host, server, renderer and test kit beside the built-in pack's
  features, templates and fixture packs; then the cross-feature specs and one chain run.
- The graph analyser (`@apackdev/state/graph`) is not in the rewrite. apack's two pack validators built on it are
  switched off by the move and say so; porting the analyser is after the move.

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
- The per-input check of `core/` against the reference is core-kernel's, in `checks/core/`. No second one is written.
- A value is as deep as it is: no limit on depth in the contract, and a kernel walks a value without the stack.
- An ask made of a system that has closed ends at once, as the kind its close was.

- In a net, what `child` gives is a value of its own (`Started`) and not text. All text is a name and is resolved.
  Addresses are compared by what they hold.
- A name `resolve` refuses fails the handler or the work that used it, though it caught what was thrown.
- What is told is an address or a peer: anything else fails the handler.
- An asker's name is one open ask's, and is kept from when the asker goes until its answer can no longer leave.
- A system attached twice is told once, and parted when each join is taken back.
- A system is made for a kernel, `runtime(kernel)`; until `core/` is on `master` the package's is the reference.
- A component reads a whole state, and a wait ends only by the state being so.
- A clock moved by hand never goes back.
- The package is packed from each `master` commit as `legacy`'s are, under the same tag form, `pkg-<commit>`.
- Work asks a peer as it tells one, and the first system joined is asked; the kernel has no part in it.
- Timers stay one to a name; apack's keyed timers become one timer over the soonest deadline in data.
- A view that fails is the program's to say in its rows: apack's rows are its own envelope.
- apack's `calls` become a request kept in data, a `loads` entry asked from it, and an internal event its `done`
  raises: a `done` that clears its own request is refused as a circle.

## Not verified

- The Vue binding was run in a scope with no page: no component was mounted in a browser.
- Nothing of apack has run on the new package.
- `core/` passed every check that lists kernels in a scratch tree, not on a branch.
- The simulated store is written to by one process. Commits from another process are not modelled.
- The ledger reads a suite's list and a project's files with a reader of its own, not the compiler.
- The door cannot tell an instance of a class with fields alone from a table; the kernel refuses it when given.
- clean-room wrote `/tmp/tsconfig.json` during a pass and removed it; whether a file of that name was there before
  is not known.
