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
| 191 | The claims ledger, the design, one check command | Two passes: 1 then 2 defects, fixed. Waiting for a third |
| 192 | The contract, the reference, the first cases | Two passes: 7 then 6 defects, fixed. Waiting for a third |
| 193 | The typed door, three exemplars, what is held reporting | Two passes: 6 then 2 defects, fixed. Waiting for a third |
| 194 | The durability gate: contract, reference, cases | Two passes: 6 then 4 defects, fixed. Waiting for a third |
| work | Progress from work, asks made by work, the depth of asks | Open on 194, not yet reviewed |
| core | `core/` for the contract as of 193 | Being written by core-kernel |

Nothing has merged. Each merges into `master` in this order once a full pass finds nothing and CI is green.

## What is left of stage 1

12 needs are open after the work slice: reconciling declarations (`starts`, `follows`, `loads`: 5), a drain (2),
views and what a window is sent first (2), a stop of one top-level state, callbacks the host gave, and what ties two
systems' logs together. `npm run gate -- 1` lists each.

## Not verified

- CI runs only for a pull request into `master`, so 192, 193 and the gate have run `npm run check` locally only.
- The ledger reads a suite's list and a project's files with a reader of its own, not the compiler. It refuses what
  it does not read, and was run against the suites on these branches and its own fixtures only.
- core-kernel has not been told of the gate, of progress or of asks made by work beyond a note of its base moving.
