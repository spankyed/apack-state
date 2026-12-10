# Direction: a small language on a kernel that explains itself

Request for comments. Written 2026-12-09 against `master` at `5e1a62d` and `legacy` at `6928877`. Nothing here is
decided. Every finding below names what was run or read to find it (section 12).

**The answer.** Keep the kernel. Make its defaults trustworthy, make what is written on it smaller, and then build
the one thing only this kernel can build: a runtime that records a session exactly and says why it did what it did.
Let the paper claim what that makes demonstrable, and nothing more.

| # | Commitment | Section |
|---|---|---|
| 1 | **Trust before reach.** A commit has three outcomes, the data a state holds cannot change behind its back, and a defect is loud by default. The first of these is a regression from `legacy` and from what the paper demonstrated | 4 |
| 2 | **One way to say each thing.** Every key and export sits in one cell of a small grid, a tool holds the list, and a new spelling has to replace one or name an exemplar that needs it | 5 |
| 3 | **Cost follows the change.** A component that reads one field is not run for another, and an edit does not walk data it did not touch | 6 |
| 4 | **The runtime explains itself.** A recorder that replays a session step for step on both kernels, `why` answered from the configuration and the log, and the reference run beside `core/` in development | 7 |
| 5 | **The paper splits the model from this library**, re-pins its evidence to `master`, and evaluates on apack's move with its measures written down before the move | 8 |

What is not built, and what would bring each back, is section 9. The order is section 10. What only the owner can
decide is section 11.

## 1. Where this comes from

**`legacy`** let a handler be ordinary `async` JavaScript. That was easy to write and read, and it was wrong in a
way no convention fixed: a handler resumed after its state had gone, a write was given the contract of a read (37
places in apack work around it, settled writes section 1), and what a state held outside was acquired in `setup` and
let go in `onExit`, outside any step. It also got four things right that `master` has not kept: read-only collection
types, a Vue mirror that tracks a state a field at a time, a manual written for a program's author (`docs/api.md`),
and a lost commit that stops the system.

**`master`** took the settled writes RFC's section 11 to its end: a step is a function, everything outside is
declared and reconciled, work is a function. What that bought is real. Two kernels, `reference/` and `core/`, held to
each other input by input; a host written once over ports and run under every ordering by `sim/`; a gate that lets
nothing leave before the store says it is durable; claims that are held by marks a tool finds. Nothing in this RFC
proposes undoing any of it.

What it cost, by lines of source at `5e1a62d`:

| Layer | Lines | Is |
|---|---|---|
| `core/` | 4,661 | The kernel |
| `reference/` | 3,392 | The contract as the simplest program |
| `door/` | 3,923 | What a program writes; `door/index.ts` alone is 2,771, nearly all types |
| `graph/` | 9,869 | The static analyser: more than the kernel and the door together |
| `type-tests/` | 13,736 | Programs that must or must not compile |
| `checks/` | 37,487 | What runs everything |

And it has no consumer. apack installs `legacy`. The open pull requests #237 to #239 add about six spellings and
remove none, and #236 builds an item the design lists as "Not in the first build". A rewrite that grows while nothing
runs on it is the oldest failure in this field (section 2, rows 1 and 12).

### What an outside review said, checked

A review of `master` was pasted into this work. Each of its findings that this RFC builds on was checked:

| Finding | Checked | Result |
|---|---|---|
| A commit that throws leaves the host running on a state the store may not hold | Probe (a) | **Confirmed, and worse than stated.** `store.committed()` is called after `kernel.step` and before the host installs the step (`host/index.ts:874`). A throw there reaches the caller of `send` raw. No defect, no `lost`, the system stays open and takes the next input. Where the commit's rows were in fact kept, the next increment is computed from the old value and one increment is lost without a trace. `legacy` stops the system as `lost` here, and the paper's Table 2 and Table 4 record that as demonstrated |
| A handler can change a `Map` that an earlier snapshot shares, and failing does not undo it | Probe (b) | Confirmed: the old snapshot reads the new value, one defect, no publication |
| (Not in the review) The door's own draft edit does the same on the success path | Probe (d) | **Confirmed, and it tears a snapshot.** `draft.counts.set('x', 2); draft.n = 1` leaves an earlier snapshot with `n` at `0` and `counts.x` at `2`: one revision holding half of the next. The draft types a map writable and holds the very value (`door/draft.ts`, design "A change may be an edit of a draft") |
| `system()` with no `onDefect` hides a throwing handler | Probe (c) | Confirmed: `send` resolves, nothing is printed |
| The Vue binding reruns a reader of `a` when only `b` changed | Read `package/vue.ts:45-78` | Confirmed: one `shallowRef` per address holds the whole snapshot. `legacy`'s `src/mirror.ts` held a field at a time |
| A nested edit walks the whole data | Read `door/draft.ts:318` on | Confirmed: past two fast paths, finalising is one pass from the root over everything reachable, to keep shared and cyclic plain data right |
| Routing a changed address scans every root ever begun | Read `runtime/index.ts:569-584` | Confirmed, and small today: it is a scan of the roots for each changed address, and apack runs tens of roots. Measure before acting (section 6) |
| A "development host" is needed for loud defects | Not adopted | The package's `system` already gives a real clock where none is given. It can give a default `onDefect` the same way (section 4.3) |
| A new "document workspace" milestone | Not adopted | The repository already has the instrument: exemplars are what apack does today. The paper's workspace becomes one more exemplar (section 8) |

## 2. The mistakes this is written against

Each is a mistake with a long record. Each has an instance in this repository's own history, and each gets a guard
that a check can hold.

| # | The mistake, and where it is known from | Here | The guard |
|---|---|---|---|
| 1 | **The second system.** The rewrite that carries every idea the first could not (Brooks, *The Mythical Man-Month*, 1975) | An analyser larger than the kernel; spellings added in every round | The vocabulary ledger (5.2) and the consumer gate (10) |
| 2 | **More than one way to say a thing.** "There should be one, and preferably only one, obvious way to do it" (PEP 20), against Redux's competing async middlewares and Vue's two component APIs | #237 keeps `stateIn` beside `defineNet`; #238 keeps `run`, `write`, `effect` and the named `answer` beside their replacements; #239 adds aliases "for compatibility" with no one to be compatible with | One cell, one spelling (5.1) |
| 3 | **Taking a failed commit for an undone one.** A connection that drops during `COMMIT` cannot say whether the rows were kept; CockroachDB names this an *ambiguous result* | The host's `committed()` read, which the repo's own SQLite adapter uses to `COMMIT` | Three outcomes, and an unknown one halts (4.1) |
| 4 | **Retrying what has already acted.** At-least-once delivery of effects that are not idempotent | #236 replays a step onto rows an earlier handler left in the open transaction, applying one event's writes twice (review of #236, probe `p236`) | Replay lives inside a store operation that owns the whole step's rollback (4.1, 9) |
| 5 | **Immutability defeated by an alias.** Redux's state mutated in place; Immer freezes what it produces, and Redux Toolkit checks for mutation in development, because of it | Maps and sets in data are writable through every scope and through the draft | A plain data profile, read-only types for the rest, and a draft that copies (4.2) |
| 6 | **Failure that is quiet by default.** Node only warned of an unhandled rejection until version 15 made it fatal | `system()` with no sink | A default sink, and a test that fails on a defect it did not expect (4.3) |
| 7 | **Coarse reactivity.** A digest or a whole tree run again for any change, then memoisation everywhere to win it back | One box per address in the Vue binding | A box per field, as `legacy` had (6.1) |
| 8 | **Types too clever to read.** Errors nobody can act on, and an editor that stalls | `ArgsRefused` threads a record of refused names through `State`, starts, nets and widening, for one rule about asks that take nothing | Measure the compiler on the exemplars; try a bound at the declaration first (5.4) |
| 9 | **Sugar that hides control flow.** Cancellation lost across an `await`; sagas that are hard to test; durable workflows that fail when replay meets code that changed | Generator work and a scoped `commit`, declined; phases, deferred with a census that found no caller | Keep them out until the kernel owns every resumption (9) |
| 10 | **A model that drifts from its code.** Statechart diagrams kept beside the machines they describe | The graph analyser reads JavaScript control flow | The analyser reads and never requires: no program is reshaped to suit it (5.4) |
| 11 | **Documentation for the people who built it.** Research systems that were right and never used | The README and design teach the kernel's construction | A manual made of exemplars, each a page that compiles (10, step 4) |
| 12 | **A rewrite with no user.** Netscape's rewrite (Spolsky, "Things You Should Never Do", 2000) | `master` runs nothing of apack's | Every addition names an exemplar that needs it; apack's move is the evaluation (8, 10) |
| 13 | **Measuring the kernel and calling it the app.** | The cost model in `core/README.md` is the kernel's | End-to-end workloads through `system` and the binding (6.4) |
| 14 | **Verification theatre.** A suite that mirrors the code, a ledger that counts marks | The claims and mutation gates are strong; the defaults in 4 were outside every claim | A claim for each default, with a failing input written first (4) |
| 15 | **Claiming novelty.** | The paper is careful already | Keep it so (8) |

## 3. The model and the library are two things

**SSP**, the paper's model, is four questions kept apart: who owns a value, when behaviour runs, what becomes visible
together, and what should exist. Its contracts are ownership, a step that publishes atomically, admission of a result
only while its owner's lifetime holds, existence derived from declarations, and failure that is stated rather than
one outcome.

**apack-state** is one way to meet them. Its three rules, two kernels, durability gate, typed door and graph are
choices, made because they make those contracts checkable. None of them is the model. The README says the three
rules are the paper's; the paper does not require them, and section 8 has the paper say which is which.

When a decision is hard, this is the order in which things decide it:

1. **What the application must be able to observe.** Which values must appear together, which results must stay
   authoritative, what may be cancelled, which failures it must tell apart. The paper's own rule: an SSP program
   gets no credit for preventing an intermediate state the application never forbade.
2. **The guarantees that are promised.** Once promised, no spelling may weaken one.
3. **The shortest safe spelling, at a measured cost.** Among designs that keep 1 and 2, the one a reader understands
   and a writer gets right, whose cost in steps, allocation, compile time and errors has been measured.
4. **The kernel's architecture, its types and its tools.** These serve the three above. "The analyser prefers this
   shape" is the weakest argument there is.

For what the paper says, evidence decides: a failing input outranks a claim's mark, and a claim that is false is
withdrawn with why.

## 4. Trust: three defaults

### 4.1. A commit has three outcomes

Today the transaction has no edges in the port. `unit` begins one lazily, inside the first handler that writes, and
`committed()`, documented as "the number of its last commit", is where a real store commits it. So the most
important moment of a step is a read that may throw, and nothing handles the throw.

Proposed, in place of `unit` and `committed`:

```ts
export interface Store {
  readonly watermark: boolean
  /** Runs one step as one transaction: each handler a unit inside it, then the commit. */
  readonly step: (run: (unit: Unit) => void) => Kept
  readonly durable: () => number
  readonly watch: (told: StoreTold) => () => void
}

export type Kept =
  /** Kept, at `commit`: the step's own commit, or for a step that wrote nothing the one it read at. */
  | { readonly kind: 'kept'; readonly commit: number }
  /** Nothing of the step was kept. `again` says running the same input again may succeed. */
  | { readonly kind: 'undone'; readonly why: unknown; readonly again?: true }
  /** The store cannot say. A throw from `step` itself is this. */
  | { readonly kind: 'unknown'; readonly why: unknown }
```

What the host does with each:

| Kept | The host |
|---|---|
| `kept` | What it does today: install, hand the gate the commit |
| `undone` | Installs nothing. The configuration is the one before, which is what the store holds, so the system goes on. A defect names the input and why. An ask the step took ends `failed`; `send` settles saying the input was not taken |
| `undone` with `again` | Runs the same input again from the same configuration, a bounded number of times, then as `undone`. This is where replay belongs (#236): the store rolled the whole step back, so the double application #236 allows cannot be written |
| `unknown` | The gate's `lost` path: nothing held leaves, the system halts and says why. This is `legacy`'s behaviour and the paper's Table 2 |

Proposed claims: `store.three-outcomes`, `host.undone-goes-on`, `host.unknown-halts`. The first cases to write, each
failing on `master` today: a sim store that throws at commit after keeping its rows; one that throws before; one that
refuses with `again`; and on `checks/real/`, SQLite with a `COMMIT` that fails.

The real SQLite adapter becomes simpler, not larger: `BEGIN`, a savepoint per handler, `COMMIT`, in one function,
with the outcome read from what SQLite said.

### 4.2. The data a state holds cannot change behind its back

The kernel freezes plain objects and arrays, and leaves a `Map`, a `Set` or a `Date` as the value it was handed,
"its owner's to keep unchanged". The door then types those as writable in every scope and in the draft, so the
owner is handed the means to break the rule and nothing that warns them. Probe (d) is the result: a torn snapshot from
code that compiles and looks idiomatic.

Proposed:

- **`Read` gives `ReadonlyMap` and `ReadonlySet`**, as `legacy` did, **and a `Date` without its setters**, which
  `legacy` did not. The design keeps private-class identity, which is what moving away from `legacy`'s `Read` was
  for; nothing here touches that.
- **The draft copies a map or a set on its first write**, as it copies a plain object, and hands the copy. Immer does
  the same with its map and set support. A `Date` in a draft is replaced, not set.
- **A claim that no accepted change can alter an earlier snapshot**, through every kind of value the door types as
  writable, with a case for each.
- **Whether a development build refuses non-plain values in `data`** is the owner's (section 11). apack's state data
  holds no map, set or date field (`monorepo@1b6afd4107`), so the stricter profile costs it nothing.

### 4.3. A defect is loud unless a program says where it goes

- **The package's `system` prints a defect where it is given no `onDefect`**, as it gives the real clock where it is
  given none. The runtime layer, compiled against no platform, keeps requiring one.
- **The testing kit fails a test on a defect it was not told to expect.** It already has a guard that keeps them;
  this makes keeping them the default.
- **`send` settles to what its step did**: whether a handler took the input, and the defects it raised. A caller
  that ignores it is unaffected. This adds no protocol for business errors: those are an ask's refusals.

## 5. One way to say each thing

### 5.1. The grid

Everything a state declares outside itself answers two questions: **when does it exist**, and **what does it owe
once it has begun**. The paper names the second ("Reads, writes and standing resources have different contracts").
The first is what reconciliation is for. Today's keys are points in that grid, and their names say neither axis:

| Exists | A read: may be dropped, its `done` may never run | A write: owed, its `done` runs while its state is active | A hold: acquired, and released when it is no longer asked for | A state |
|---|---|---|---|---|
| While its state is active | `run`; a `load` with no `from` | `write` | `holds`; `effect` | |
| While a field asks for it, for each key | `loads`; `follows` (a read that keeps delivering) | | | `starts` |
| When a handler calls it | `calls`; `arms` (a timer) | Empty by design: a write is a state entered (settled writes 11.2) | | |
| When it is asked | | `answers` | | |

What the grid says:

- **Two cells hold two spellings.** `holds` and `effect` are both a hold; `effect` is one whose value nothing reads,
  and the design's Open section asks how a held value reaches work at all. `run` and a `load` with no `from` appear to
  share a cell; the differences between them are to be listed from the design, and either written into the grid as a
  third axis or folded.
- **An empty cell can be a decision.** "When called, owed" is empty because apack's 14 call sites that cancel a write
  to start another were the defect settled writes removed.
- **A proposal that adds a spelling names its cell.** #238's `work` with `cancel: 'abort' | 'settle'` puts the column
  into a flag. That is the axis the paper says matters, written as a value, and it would leave `run` and `write` in
  place beside it.

### 5.2. The vocabulary ledger

A list in `tools/`, the same kind of thing as `tools/claims.mjs`: every value the package exports and every key a
definition may have, each with its cell or its one-line reason. `npm run check` fails on an export or key the list
does not have. Adding one is a finding in `docs/design.md` that names the exemplar that needed it, and says which
spelling it replaces or why none.

The rule the ledger holds: **a change of spelling may not lengthen any real use**. Measured on the exemplars and
`type-tests/`, before and after.

### 5.3. What this says of the open pull requests

- **#236**: after 4.1, as the `again` row. Until a second writer exists the elmdb census premise holds (one writer),
  so nothing produces a conflict to replay.
- **#237**: `defineNet` in place of `stateIn`, if it is wanted. Not beside it.
- **#238**: the key-less `answer({...})` in place of the named one. Not `work` with a `cancel` flag (5.1), and not
  shorthand holds beside `effect`.
- **#239**: `given<T>()` with `InferShape` as the only `given`, with its null-prototype defect fixed. No aliases.
  `state.of` in place of positional type arguments only if it replaces them.

### 5.4. Proportion in the types and the analyser

- **Measure the compiler.** `tsc --extendedDiagnostics` on the exemplars and on `type-tests/`: instantiations, check
  time, and the time to the first completion in an editor. Record it per pull request, as `checks/` records claims.
- **Try the cheaper rule first.** "An ask that takes nothing declares no `args`" is held today by `ArgsRefused`, a
  record of refused names threaded through `State`, starts, nets and widening (`door/index.ts:243-404`, and the
  longest paragraph of the design). A bound on the ask's declaration, `args` an object, would refuse `void` and
  `undefined` where they are written. Every ask apack declares takes an object or nothing (`monorepo@1b6afd4107`).
  Whether the bound holds everything the record holds is a question for `type-tests/`, not a conclusion.
- **Errors are tested as text.** The door already writes its refusals as sentences (`Refused<'...'>`). A refusal that
  does not name the line to change is a defect of the door.
- **The analyser reads; it never requires.** Its split of what is proven, what is uncertain and what is advice stays.
  A program is not reshaped so that the analyser can read it.

### 5.5. A return that says what it does

`answered(awaits(work, then), change)` is an answer that has not answered: it changes the state and waits. The design
calls the outer form "a refusal is kept when it is returned as `answered(refuse(...))`", and the same wrapper carries
work. A reader has to know the protocol to read a `return`. This is a finding for the door, to be settled against
apack's answers rather than designed here, with one constraint: the fix replaces a form, it does not add one.

## 6. Cost follows the change

### 6.1. A component is run for what it read

The kernel shares every field a step did not change with the value before, so `Object.is` on each field tells the
binding which changed, with no change to the contract. One box per field, as `legacy`'s mirror had, and `pending` and
`armed` a key at a time. Proposed claim: `vue.field-locality`, held by a component that reads `a` and a step that
changes `b`.

### 6.2. An edit walks what it touched

The draft's full pass exists to keep shared and cyclic plain data right. That is a promise worth its cost only if
programs share or cycle plain data. Two options, decided by a benchmark (6.4): data is a tree by profile, and
finalising walks only the copies and what they newly hold; or sharing stays, and finalising follows reverse edges
from what changed rather than walking from the root.

### 6.3. The host and the runtime

The scan of roots for each changed address, the queue's `shift` and `unshift`, and the scan of open asks at each
durable watermark are each linear in something unrelated to the change. None is shown to matter. Each gets a workload
in 6.4, and is changed when it does.

### 6.4. Workloads, end to end

Through `system` and the Vue binding, never the kernel alone, and measured as instructions as well as time:

| Workload | What should hold |
|---|---|
| One root changes beside many current and stopped roots | Cost does not grow with the others |
| One nested field changes beside a large untouched table | Cost grows with what was touched |
| A large backlog of commits becomes durable at once | Cost grows with what leaves |
| One owner is drained among many | The others' work is not scanned |
| `b` changes while a component reads `a` | The component is not run |
| The exemplars compile, and a file of them is edited in an editor | Compile time and completion latency are recorded |

## 7. The runtime explains itself

This is what the rewrite makes possible that nothing before it in this repository could do, and it is the part I
would build with a magic wand.

### 7.1. A recorder that replays exactly

A step is a function of the configuration, its input, and the rows it reads. The input carries its time. Work's
results, timers and peers' messages arrive as inputs. So a recording of the inputs, and of the rows each step read
through its unit, replays a session step for step, on `reference/` and on `core/`, with the same log and the same
snapshots.

`legacy` planned this ("Deterministic flight recorder", 2026-11-28) and could not make it exact: an `async` handler
resumed on the promise's schedule, not the kernel's. On `master` it is a store adapter that logs reads, a host hook
that logs inputs, and a function that feeds them back. What legacy's plan says of payloads holds: off by default, and
redacted before anything is exported.

### 7.2. A recording under every ordering

`sim/` already runs the host under every order `@apackdev/orderings` gives. Fed a recorded session, it answers the
question a bug report never can: does this failure depend on the order things arrived in, and which orders produce
it. A recorded defect becomes a regression case with its schedule.

### 7.3. `why`

Answered from the configuration and the step log, which already carry `cause`, `since` and `sent`:

- why is this child running: the declaration, its key, the step that began it;
- why is this ask still open: the work it waits on, the step that launched it, the commit the gate is waiting to see
  durable;
- why was this result ignored: the generation it belonged to and the step that ended it;
- why did this input take no step: stale, postponed by which state, or refused.

Text first, in a test's failure and in a defect. A picture of it only once text has shown it explains a real failure.

### 7.4. The reference as a sanitizer

In development, run each step on `core/` and on `reference/` and report any difference as a defect naming the input.
The differential checks do this over the cases; this does it over every program a developer runs. It costs a second
step in development and nothing in a build that ships.

## 8. The research direction

**What the paper becomes, as version 0.2:**

- **The model and the profile are named apart** (section 3). The three rules move to a section on this
  implementation's profile, with why it chose them.
- **The evidence is re-pinned to `master`.** Table 2, the failure outcomes, is run again, and its outer-commit row is
  true again once 4.1 is built. Until then the paper says the rewrite regressed it, which is a finding worth
  reporting, not hiding.
- **A refinement result, scoped.** The paper's section 11.3 asks for "small executable semantics" and "refinement of
  the implementation against them". `reference/` is that semantics, written to be read, and the differential holds
  `core/` to it over the conformance cases, the exemplars and the models' orderings. Within that scope it is a
  demonstrated result, and the paper can say so with the scope stated.
- **The workspace is an exemplar.** The paper's Listing 3 is written on `master`'s door, run on both kernels, and its
  trace is the paper's Figure 5.

**How it is evaluated: apack's move, with its measures written first.** The README's step 6 moves apack in one change.
That is a natural experiment the paper can use, the same application under `legacy` and `master`, if what is measured
is fixed before the move and published with it:

- lifecycle code, by the census categories the design already counts: handlers that cancel to restart (about 45,
  and 28 `whenPending: 'restart'`), `setup`s that hold something outside (about 17), states that run their own work
  (about 15), and the 37 workarounds of settled writes section 1, before and after, each classified by someone who did
  not write the move;
- defects found by orderings over the exemplars and over recordings (7.2), against those found by `legacy`'s checks;
- step latency at the median and the tail, allocation, and compile time, through the app (6.4);
- the threats, stated: one application, one author, a design shaped by that application.

**What the paper does not claim:** fewer bugs or better comprehension, until a study measures them; novelty of any
mechanism; and anything about a distributed system.

## 9. Not built, and what brings each back

| Not built | Why | What would bring it back |
|---|---|---|
| A scoped `commit(fn)` or `update()` in work | A change no event names (settled writes section 8; `legacy`'s `docs/wont-do/generators-take-and-update.md`) | Nothing new has been found |
| Work written as a generator | A second way to write work, which does not remove the wrapping at each wait (`generators-take-and-update.md`) | Its own trigger: "work that must be replayed step by step, which needs the kernel to own every resumption". 7.1 and a durable outbox would meet it. Then a sequential form lowers to phases, and each resumption is a named step in the log |
| Phases: several pieces of work in one declaration | The census of apack's terminal found no caller (`legacy`'s `docs/deferred/phases.md`) | One operation that is a straight line of two or more works, as that document states |
| Replay after a write conflict | One writer per database (`legacy`'s `docs/deferred/step-replay-on-write-conflict.md`) | A second writer; then 4.1's `again` |
| Parallel regions | One path per owner is the paper's choice (section 7) | An exemplar whose fixed concurrent branches are clearer as regions than as children |
| A visual editor for machines | A model kept beside code drifts from it (row 10) | Never as a source of truth; a view of the graph is 7.3's concern |
| Distributed transactions | Outside the paper's scope | Outside this repository |

## 10. Sequence

Each step is a pull request that a reviewer who did not write it tries to break. None begins before the one above it
has merged.

| Step | Builds | Held by |
|---|---|---|
| 0 | The vocabulary ledger (5.2). #236 to #239 wait, or are cut to replacements (5.3) | `npm run check` fails on an unlisted export |
| 1 | The store's three outcomes (4.1). The regression against `legacy` closes | The four failing cases of 4.1, on both kernels and on SQLite |
| 2 | The data profile and the draft that copies (4.2); loud defects (4.3) | A case for each kind of value the door types writable; a test that fails on an unexpected defect |
| 3 | Field locality in the binding (6.1); the workloads (6.4), and what they show is worth changing | `vue.field-locality`; the workloads recorded per pull request |
| 4 | Exemplars for every row of the census, and a manual made of them: one page each, compiled as a consumer compiles | An exemplar that is awkward to write is a finding, not a new key |
| 5 | The recorder, `why`, and the reference as a sanitizer (7) | A recorded exemplar session replays to the same log on both kernels; a recorded defect replays under `sim/` |
| 6 | The paper, version 0.2 (8), and the measures of apack's move, written down | The paper's evidence reproduced at a pinned `master` commit |
| 7 | apack moves (README step 6) | The measures of step 6, taken |

## 11. Questions only the owner can decide

1. Whether `run` folds into `loads`, or the grid gains a third axis that says why both exist (5.1).
2. Whether `effect` and `holds` stay two spellings of one cell, and how a held value reaches work (5.1, and design
   Open).
3. Whether a development build refuses a non-plain value in `data`, or types alone guard it (4.2).
4. Whether `send` settles to what its step did (4.3).
5. Whether a recording may hold payloads at all, and what redaction is required before one leaves the machine (7.1).
6. Whether #236 to #239 are closed, or cut to replacements (5.3).

## 12. What was run and read

Run, on `master` at `5e1a62d`, against the package's own `system` and `state` from source:

- **(a)** A store whose commit throws, once with its rows undone and once with them kept: the raw error reaches the
  sender, no defect, the system stays open, the next input is taken from the configuration before the throw.
- **(b)** A handler that sets a map's key and throws: an earlier snapshot reads the new value.
- **(c)** A handler that throws under `system()` with no options: `send` resolves and nothing is printed.
- **(d)** A draft that sets a map's key and a plain field: an earlier snapshot holds the new map value and the old
  field.
- The #236 probe from its review: a store with one savepoint per handler and no `rollback` applies one event's writes
  twice, on both kernels.

Read: `host/index.ts` (the store port and `take`), `checks/real/sqlite-store.mjs`, `package/vue.ts`, `door/draft.ts`,
`runtime/index.ts` (admission), [the design](../design.md), [the paper](../paper/state-system-programming.md), and on
`legacy` the settled writes RFC (sections 1, 8 and 11), `src/mirror.ts`, `docs/wont-do/generators-take-and-update.md`,
`docs/wont-do/declined-ergonomics.md`, `docs/deferred/phases.md`, `docs/deferred/step-replay-on-write-conflict.md` and
`docs/planned/deterministic-flight-recorder.md`. In apack at `monorepo@1b6afd4107`: every ask's arguments and every
state's data types, for map, set and non-object arguments.

Not verified: the cost of anything in section 6 under load, the compile-time figures of 5.4, and whether the bound in
5.4 holds all that `ArgsRefused` holds.
