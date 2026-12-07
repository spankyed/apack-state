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

**A conformance or exemplar mark counts only over an entry of the list its suite exports.** The mark sits above the
case, an object whose first property is `name` and a quoted string, and that very object has to be an entry of the
list the suite's index exports: `cases` of `conformance/index.ts`, `exemplars` of `exemplars/index.ts`. It is one when
it is written in that list, or in an array the list spreads, wherever that array is declared. A mark over anything
else fails `npm run check` and holds nothing: over a case in a file the index does not import, over one left out of
the list, or over an object that only has the name of a case that runs. The list is read as it is written, so one
built by a call or a loop has no entry a mark can be over.

**A types mark counts only in a file its project names.** That is what `files`, `include` and `exclude` of
`type-tests/tsconfig.json` say, so a mark in a file nothing compiles fails `npm run check` and holds nothing, and so
does every types mark while there is no such config.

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
