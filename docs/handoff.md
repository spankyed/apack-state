# Handoff

Where the rewrite stands. One file, rewritten as it moves; the history is in git.

## Who does what

| Session | Does |
|---|---|
| state (rfc) | The contract, the reference, the cases, the door, the exemplars, the models and the tooling |
| core-kernel | `core/`, and later `runtime/`. It has not read the old kernel |
| clean-room | Reviews every pull request, to break it. It has read the old kernel, so it writes no kernel |

## Pull requests

| | Holds | State |
|---|---|---|
| 191 | The claims ledger, the design, one check command | Merged into `master` |
| 192 | The contract, the reference, the first cases | No open finding. On `master` as its base, waiting for CI |
| 193 | The typed door, three exemplars, what is held reporting | No open finding |
| 194 | The durability gate: contract, reference, cases | No open finding |
| 196 | Progress from work, asks made by work, the depth of asks | No open finding |
| 197 | The edges the reference shared with core | Ten passes; the tenth found nothing |
| 199 | `starts`, `follows`, `loads`, a drain, states a state starts | Four passes; the fourth's one finding fixed, with a change to keys from 200's review. Awaiting a fifth |
| 200 | The typed door for `starts`, `follows`, `loads` and `report` | One pass: six findings, five fixed and one disproved in part. Awaiting a second |
| 201 | Sixteen models, run under every order | Open on 200, awaiting a first pass |
| 195 | `core/` for the contract as of 193, by core-kernel | Reviewed twice: 2 defects fixed, then 1 of its own and 16 shared |

Each merges into `master` in that order once the one below it has: retarget it to `master`, merge `master` into its
branch so that CI runs, and merge when CI is green. CI on GitHub has been waiting hours for a runner all day
(2026-12-07): runners, not the change.

## Gates

| Stage | Open |
|---|---|
| 1 | None from 199 up |
| 2 | None |
| 3 | None on the models branch |
| 4 to 6 | Not begun, but for `core/`'s first slice in 195 |

`npm run gate -- 1` lists each.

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

## Not verified

- The models were run on the reference only. `core/` is not yet on a branch that has them.
- What a halted step left to begin waits for the next step, and `idle` does not count it. No runtime exists yet to
  show whether that is what a host needs.
- CI runs only for a pull request into `master`, so everything above 191 has run `npm run check` locally only.
- The ledger reads a suite's list and a project's files with a reader of its own, not the compiler. It refuses what
  it does not read, and was run against the suites on these branches and its own fixtures only.
- core-kernel has been sent each contract change through 199 and has not yet pushed a `core/` that follows them.
- The door's types were not changed for 197: a function that could be awaited is refused by the reference only.
- The door cannot tell an instance of a class with fields alone from a table; the kernel refuses it when given.
- clean-room wrote `/tmp/tsconfig.json` during a pass and removed it; whether a file of that name was there before
  is not known.
