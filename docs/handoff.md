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
| 191 | The claims ledger, the design, one check command | Reviewed: 1 defect, fixed. Waiting for a second pass |
| 192 | The contract, the reference, the first cases | Reviewed: 7 defects, fixed. Waiting for a second pass |
| 193 | The typed door, three exemplars, what is held reporting | Reviewed: 6 defects, fixed. Waiting for a second pass |
| 194 | The durability gate: contract, reference, cases | Reviewed: 6 defects, fixed. Waiting for a second pass |
| core | `core/` for the contract as of 193 | Being written by core-kernel |
| work | Progress from work, asks made by work, the depth of asks | Begun, not pushed |

## What is left of stage 1

Reconciling declarations (`starts`, `follows`, `loads`), a drain, progress and an ask made by work, the depth of
asks, views and what a window is sent first, a stop of one top-level state, callbacks the host gave, and what ties
two systems' logs together. `npm run gate -- 1` lists each.

## Not verified

- CI runs only for a pull request into `master`, so 192, 193 and the gate have run `npm run check` locally only.
