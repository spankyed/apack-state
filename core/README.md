# core

The kernel: [the contract](../contract/index.ts) as a pure function over plain data that is never written to. It
does what [the reference](../reference/index.ts) does, output for output, and differs only in what a step costs.
It was written from the contract, the design, the claims, the cases and the reference, and from no other kernel.

| File | Holds |
|---|---|
| `index.ts` | The configuration, the step, and the five functions of a kernel |
| `definition.ts` | A definition read into the tables a step looks names up in |
| `map.ts` | The map every index is: a hash trie that shares what it does not change |

## What each structure costs

`n` is how many states run, `d` how deep one state's path is, `f` how many fields are declared on that path. A map
lookup or change walks at most seven nodes of at most 32 slots, and then, where `c` keys have the same hash, a
balanced tree of those `c` in the order of the keys, at most `1.45 log2(c + 2)` deep. That is `log n` below. An
address and an asker's token are whatever a host passes, so they can be chosen to hash alike; what that costs is
the log of how many do, never their count.

| Structure | Is | Costs |
|---|---|---|
| The configuration | Fourteen bindings, frozen | A step copies the bindings, not what they hold |
| `running` | A map from address to running state | `log n` to read or change one state |
| A running state | Its path as levels, its data as one flat record, what a reader is given | `d` to change a level |
| A level | One entry of a state: its timers, holds, work in flight, write, and what was kept under it | By what it owns |
| `work`, `holds`, `timers` | Maps from the number an output named to its entry, which holds its depth | `log n` |
| `askers` | A map from an asker's token to its work in flight and what is kept for it | `log n`, then what it is owed |
| `gone`, `stopping` | Runs that were stopped and are still owed, and the stops waiting for them | `log n` |
| `busy` | A count of work not settled and holds being acquired or released | Nothing: `idle` reads it |
| A definition | A tree of nodes, each with tables chained to its parent's | Its size, once for each `start` |

## What each input costs

| Input | Costs |
|---|---|
| `read`, `idle` | `log n`, and nothing |
| `snapshot` | `n` |
| `start` | The size of the definition, to check it and read it, then what entering its path costs |
| An event or an ask | Its size, to freeze it through. `log n` to find the state, one table lookup to find what takes it |
| A handler | Its scope: nothing for the innermost state, the fields above it for an outer one |
| A change to data | `f`: the record is copied, and the size of the values handed in, which are frozen through. `d + log n` to put the state back |
| A move | What the states left own and the states entered declare, `f`, and the size of what is given |
| `settled`, `expired`, `acquired`, `reported`, `released` | `log n` to find the entry, `d` to cross it off its level |
| A kept event or ask | `log` of what its parent keeps, which `limits.keep` bounds |
| What was kept becoming due | What is kept under that run, sorted |
| `asker-gone` | What that asker is owed, sorted: no other asker is looked at |
| `stop` of one state | What it owns. A stop finishing is found by a count, not by looking |
| `stop` of all | `n log n`: every state is stopped, newest first |
| A handler that fails | Nothing to undo the configuration: the bindings it began with are put back |
| Ending a step | Its outputs and the fields it changed |

Nothing costs by how much is running besides `snapshot` and a stop of everything, which touch everything.

## Why it is shaped so

- **Entries know their depth.** A state at a depth stays there for as long as that entry of it lasts, so work, a
  hold or a timer coming back finds its level without searching the path, and its handler without searching the
  definition: the entry holds the function to run.
- **An entry being in a map is what makes a delivery current.** Leaving a state takes its timers out and marks its
  work dropped, so a stale delivery finds nothing or finds it dropped, and takes no step.
- **Tables are chained, not copied.** A state's table of handlers holds its own and has its parent's as prototype.
  The innermost declaration wins, as the contract says, and a name from outside finds nothing inherited from the
  language, since every chain ends at no prototype.
- **Order is kept where it is read, not where it is stored.** The maps are unordered. Where the contract fixes an
  order (work aborted oldest first, what was kept handled oldest first, holds released in the order they came to be
  held) the few entries concerned are sorted by the number that orders them.
- **What is due again goes on a stack.** What was kept is handled before anything queued, so it is pushed where the
  next item is taken from, and nothing queued is moved to make room.
- **Only what comes in is frozen.** What a step is handed is walked and frozen through, whether or not its top is
  frozen. What the configuration holds was frozen through when it came, so a move does not walk the fields it keeps.
- **Rows are not here.** A handler runs inside the unit it is given, and the kernel never sees a row.

## What holds it

`checks/core/conformance.test.mjs` runs every case of `conformance/` and every exemplar on it.
`checks/core/differential.test.mjs` steps it beside the reference over sequences drawn from a seed, and compares
every output, every readable state, the rows, and whether anything is in flight, after each input.
