# core

The kernel: [the contract](../contract/index.ts) as a pure function over plain data that is never written to. It
does what [the reference](../reference/index.ts) does, output for output, and differs only in what a step costs.
It was written from the contract, the design, the claims, the cases and the reference, and from no other kernel.

| File | Holds |
|---|---|
| `index.ts` | The configuration, the step, and the five functions of a kernel |
| `definition.ts` | A definition, checked whole and read into the tables a step looks names up in |
| `gate.ts` | The gate: the steps that committed, let go as the store says how far it is durable |
| `value.ts` | What is plain and so read and frozen, what is opaque and left alone, and what is not one value |
| `map.ts` | The map every index is: a hash trie that shares what it does not change |

## What each structure costs

`n` is how many states run, `d` how deep one state's path is, `f` how many fields are declared on that path. A map
lookup or change walks at most seven nodes of at most 32 slots, and then, where `c` keys have the same hash, a
balanced tree of those `c` in the order of the keys, at most `1.45 log2(c + 2)` deep. That is `log n` below. An
address and an asker's token are whatever a host passes, so they can be chosen to hash alike; what that costs is
the log of how many do, never their count.

| Structure | Is | Costs |
|---|---|---|
| The configuration | Fifteen bindings, frozen | A step copies the bindings, not what they hold |
| `running` | A map from address to running state | `log n` to read or change one state |
| A running state | Its path as levels, its data as one flat record, what a reader is given | `d` to change a level |
| A level | One entry of a state: its timers, holds, work in flight, write, and what was kept under it | By what it owns |
| `work`, `holds`, `timers` | Maps from the number an output named to its entry, which holds its depth | `log n` |
| `askers` | A map from an asker's token to its work in flight and what is kept for it | `log n`, then what it is owed |
| `askedBy` | The same, from the id of work that asked: an ask made by work is under both | `log n`, then what it is owed |
| A chain | The asks a piece of work answers at the end of, each link sharing the one above | One link for each launch |
| `gone`, `stopping` | Runs that were stopped and are still owed, and the stops waiting for them | `log n` |
| `busy` | A count of work not settled and holds being acquired or released | Nothing: `idle` reads it |
| A definition | A tree of nodes, each with tables chained to its parent's | Its size, once for each `start` |
| The gate | The steps held, as a map by their place in the order they committed | `log` of how many are held |

## What each input costs

| Input | Costs |
|---|---|
| `read`, `idle` | `log n`, and nothing |
| `snapshot` | `n` |
| `start` | The size of the definition, to check it and read it, then what entering its path costs |
| An event or an ask | Its size, to read it through and freeze it. `log n` to find the state, one lookup for what takes it |
| A handler | Its scope: nothing for the innermost state, the fields above it for an outer one |
| A change to data | `f`: the record is copied. The size of the data handed back, which is frozen through. `d + log n` |
| A move | What the states left own and the states entered declare, and `f`. It freezes nothing |
| An ask made by work | `log n` to find the work. Its chain is read only where the ask is refused for its depth |
| `progress` | `log n` for an answer's. A handler for each update of a state's own, and `log n` before each |
| `settled`, `expired`, `acquired`, `reported`, `released` | `log n` to find the entry, `d` to cross it off its level |
| A kept event or ask | `log` of what its parent keeps, which `limits.keep` bounds |
| What was kept becoming due | What is kept under that run, sorted |
| `asker-gone` | What that asker is owed, sorted: no other asker is looked at |
| Work ending or being dropped | What that work asked and is owed, sorted: no other work is looked at |
| `stop` of one state | What it owns. A stop finishing is found by a count, not by looking |
| `stop` of all | `n log n`: every state is stopped, newest first |
| A handler that fails | Nothing to undo the configuration: the bindings it began with are put back |
| Ending a step | Its outputs and the fields it changed |
| The gate: a step committing | `log h`, where `h` steps are held |
| The gate: the store durable further | `log h` for each step that leaves. The first that must wait ends it |
| The gate: a loss or a stop | `h`: every step held leaves or is dropped |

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
- **A value is walked without the stack.** Reading a value through and freezing it keep what is still to walk on a
  list, in the order a walk into each field as it met it would take, so how deep a value goes is no limit on it.
- **What comes in is frozen once, where it comes in.** What a step is handed, and the data a handler hands back, is
  walked and frozen through there, whether or not its top is frozen and whether or not the change is made. A
  definition was frozen when it was defined. So a move, which only puts such values in their places, walks nothing.
  A walk before it finds a key read through a getter, at whatever depth, and the value is taken nowhere and left
  as it was: the change is refused, and the input is a defect that runs no handler, or work that failed. An
  input's own fields are read once, as it arrives, through no getter. One that is no input, of no kind or not
  saying what its kind must, is one defect and the configuration it came to: `step` throws for nothing it is handed.
- **A state is left while it is still on its path.** Work that is dropped gives up the asks it made, which may be
  kept under a state on the same path, so the path is put together again only once everything left is taken down.
- **An ask is under whoever is owed it.** Its work and where it is kept are noted under its asker and, where work
  made it, under that work. Either ending finds exactly its own, and strikes them from the other.
- **Rows are not here.** A handler runs inside the unit it is given, and the kernel never sees a row.

## What holds it

`checks/core/conformance.test.mjs` runs every case of `conformance/` and every exemplar on it.
`checks/core/differential.test.mjs` steps it beside the reference over sequences drawn from a seed, and compares
every output, every readable state, the rows, whether anything is in flight, and whether the configuration was
given back, after each input. `checks/core/gate.test.mjs` does the same for the gate, and `checks/core/map.test.mjs`
holds the map to the language's own.
