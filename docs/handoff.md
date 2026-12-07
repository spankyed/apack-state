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
| 191 | The claims ledger, the design, one check command | In review. CI passed |
| 192 | The contract, the reference, the first cases | In review. Stacked on 191 |
| 193 | The typed door, three exemplars, what is held reporting | In review. Stacked on 192 |
| gate | The durability gate: contract, reference, cases | Opened on 193. 47 of 47 mutants fail a case |
| core | `core/` for the contract as of 193 | Being written |

## What is left of stage 1

Reconciling declarations (`starts`, `follows`, `loads`), a drain, progress and an ask made by work, the depth of
asks, views and what a window is sent first, a stop of one top-level state, callbacks the host gave, and what ties
two systems' logs together. `npm run gate -- 1` lists each.

## Not verified

- CI runs only for a pull request into `master`, so 192, 193 and the gate have run `npm run check` locally only.
