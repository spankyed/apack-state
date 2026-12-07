# apack-state

`README.md` says what this branch is. This is what to know before changing it.

## Two branches, two kernels

- **`master`** is the kernel being built. A pull request for it targets `master`.
- **`legacy`** is the kernel apack installs. It takes fixes for defects and nothing else, and a pull request for it
  targets `legacy`. Each `pkg-<commit>` release is packed from a `legacy` commit
  (`.github/workflows/packages.yml`, which runs from here because a `workflow_run` trigger is read from the default
  branch).

Never merge one into the other.

## The clean room

**Do not read `legacy`'s `src/kernel.ts` while working on `master`**: not in a worktree, not with `git show`, not
from an installed package. Nothing checks this; it is kept by whoever works here. The kernel is written from the
claims, the reference and the models.

What may be read from `legacy`: its documents (`docs/guarantees.md`, `docs/api.md`, `docs/rfcs/`), which are
rewritten here as claims and never copied, and how its kernel behaves, by running it.

What is brought across from `legacy` and not rewritten (the graph analyser, the inspector, the Vue binding, the
testing kit, the type tests) arrives in a commit of its own that names the `legacy` commit it came from.

## Who writes what

Whoever writes the kernel does not write or edit the reference, the models or the checks that hold it to them.

## Claims

Everything the kernel says of itself that could be false is a claim in `tools/claims.mjs`. What holds a claim is
never written down: it is a `// holds: <id>` line in a file of the kind of evidence the claim needs, found by
`tools/ledger.mjs`. So a claim is not called held when nothing holds it, and deleting the mark reopens it.

**A conformance or exemplar mark counts only over a case its suite runs.** The mark sits above the case, an object
whose first property is `name` and a quoted string, and a case of that name has to be in the list the suite's index
exports: `cases` of `conformance/index.ts`, `exemplars` of `exemplars/index.ts`. A mark over anything else, over a
case in a file the index does not import, or over one left out of the list fails `npm run check` and holds nothing.

- **A new guarantee is a claim first**, with where it is from and what evidence it needs by which stage.
- **A claim that turns out false is withdrawn with why, never deleted.**
- **`docs/claims.md` is generated.** Run `npm run claims:update` after changing the ledger or a mark.
- **`docs/design.md` is what the kernel is**, and its Open section is what nobody has decided.

## Commands

```bash
npm run check             # everything a change must pass, and all CI runs
npm run gate -- <stage>   # what a stage's gate still needs; exits 1 while anything is open
npm run claims:update     # write docs/claims.md from the ledger and the tree
```

The tooling under `tools/` has no dependency, so nothing is installed to run it.
