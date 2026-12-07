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
| 191 to 194, 196, 197, 199, 200 | Ledger, contract, reference, cases, door, exemplars, gate, progress, reconciling | Merged into `master` |
| 201 | Sixteen models, run under every order | Two passes; the second's one finding fixed. Awaiting a third |
| 204 | The reference walks a value without the stack | From the review of 198. Awaiting a first pass |
| feat/sim | The host (`host/`), simulated ports (`sim/`), the models on them, the host's own checks | On 201 |
| 195, 198, 203 | `core/`, in three slices, by core-kernel | 198: one finding, shared with the reference (204) |

Each merges into `master` once review has no open finding and CI is green: retarget it to `master`, merge `master`
into its branch, and merge when `ci-pass` is green.

## Gates

| Stage | Open |
|---|---|
| 1 to 3 | None |
| 4 | 71 on feat/sim, each a claim `core/` is to be held to the reference on, which waits for `core/` on `master` |
| 5, 6 | Not begun |

`npm run gate -- 4` lists each.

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

## Not verified

- The models and the host's checks were run on the reference only. `core/` is not yet on a branch that has them.
- `checks/core/differential.test.mjs` has not been measured with the reference's mutants, so no claim is marked as
  held by it.
- What a halted step left to begin waits for the next step, and `idle` does not count it. No runtime exists yet to
  show whether that is what a host needs.
- The simulated store is written to by one process. Commits from another process are not modelled.
- The ledger reads a suite's list and a project's files with a reader of its own, not the compiler.
- The door cannot tell an instance of a class with fields alone from a table; the kernel refuses it when given.
- clean-room wrote `/tmp/tsconfig.json` during a pass and removed it; whether a file of that name was there before
  is not known.
