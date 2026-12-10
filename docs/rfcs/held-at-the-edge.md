# Held at the edge: the kernel's evidence, for the store, the data and the author

Request for comments. Written 2026-12-09. Nothing here is decided: each part is proposed for the owner to take,
change or decline. Every commit, pull request and page named is cited as it stood on that date: `master` at
`5e1a62d`, pull request 236 at `d7af705`, and 237 to 239 as stacked at `0319acd`.

**Where it came from.** Rows 1.1 and 1.5 to 1.7 of section 1 were first raised by an outside review: a
general-purpose chat assistant that read the repository and knew nothing of what this project has decided, or of
apack. Each was run again here before it was written down, and none of its recommendations is taken on its word.
That origin shapes the document in two ways. A part is proposed only as far as something that exists needs it, and
section 1 says who meets each finding today. And nothing that review cited is cited here.

**The problem.** The kernel is held by evidence: a reference it is compared with input by input, models that visit
every state of a protocol, and a ledger in which a claim nothing holds is open. What is around the kernel is not held
that way, and that is where a program written the ordinary way gets less than the kernel gives. Five cases were run
for this document. Each behaves the same on both kernels, because each is in code the two share (section 1):

- A commit that throws leaves the rows kept, the step not shown, the system open and nobody told. The next step is
  taken from the configuration before it: two sends, one counted.
- Under `transact`, which is what apack's move to this package passes, a step of two handlers is two transactions.
  On `legacy` a step was one.
- A `Map` in a state's data, changed by a handler that then throws, is changed in every snapshot read before.
- The same `Map` changed through a draft, which is the way the door gives to change data, is changed in place: every
  snapshot read before says the new value, and no reader is told anything changed.
- A handler that throws, on a system made with no options, resolves its `send` and prints nothing.

The door is growing the same way. Three open pull requests add six ways to write what can be written already, and
retire none (section 6).

**What is proposed.** One direction, in two halves: hold the edges the way the kernel is held, then hand the author
what the kernel is held with.

| Section | The change | What kind of change |
|---|---|---|
| 2 | What outranks what, when two of these documents disagree | A rule for deciding |
| 3 | A step is one operation of the store. First what apack meets, then three outcomes when a second store exists | The store port. Pull request 236 becomes a policy on one outcome |
| 4 | What a state keeps, the kernel keeps unchanged: a `Map` and a `Set` are kept values | The data contract |
| 5 | A defect is heard unless it is silenced | A default |
| 6 | The door has one way for each intent | A rule, a table, and what 237 to 239 become under it |
| 7 | The author's kit: explore and record, and explain once the inspector is across | New, built from `sim/`, the log and `@apackdev/orderings` |
| 8 | What a reader pays for a field it did not read | One fix, and one count that is a reading until apack's roots are counted |
| 9 | The paper: a new pin, the core apart from this kernel's rules, and one claim that can be demonstrated | The research direction |

**What is not proposed.** Generators, `take`, a scoped `commit`, a new kind of thing, a system started from the rows
a crash left, and `awaits` made the one way to answer by decision alone. Section 10 has each with its reason.

**The order** is section 11: the rule for the door first, since it costs nothing and three pull requests wait on it;
then the store, the data and the default, which are what a program trusts; then the kit; then the paper, which cites
what the others leave behind.

**How to read it.** Section 1 is what was found, and can be read alone. Sections 3 to 5 are contracts and are
written to be turned into claims. Section 7 is what the others make room for. Section 12 says what was run, what was
only read, and what was not verified.

## 1. What was found

Each row was run on `master` at `5e1a62d`, on the reference and on `core`, with the same result on both. The
programs are in section 12.

| | What was done | What happened |
|---|---|---|
| 1.1 | A store over SQLite whose commit throws once, after the `COMMIT` ran. One `PUT` is sent, which writes `n + 1` and changes `data.n` | The send rejects with the store's error. The row holds 1, the state shows 0, no defect and no fault is reported, and the system stays open |
| 1.2 | The same, and a second `PUT` is sent | It is taken. Its handler reads 0 and writes 1. Two sends, and the row and the state both say 1 |
| 1.3 | The same store, throwing before the `COMMIT` ran | The same as 1.1 and 1.2. The transaction is left open, and the next step's commit keeps the row |
| 1.4 | `system({ transact })`. One send whose handler raises a second event | `transact` is called twice, never nested: begin, the first handler, commit, begin, the second, commit |
| 1.5 | `data: { counts: new Map([['x', 1]]) }`. A handler runs `data.counts.set('x', 2)` and throws | A snapshot read before the send says 2. A plain field written by a handler that throws is as it was |
| 1.5b | The same data. A handler returns `{ data: (draft) => { draft.counts.set('x', 2) } }`, and its step is kept | A snapshot read before says 2, and `sys.read` gives the very same snapshot object as before: nothing was published |
| 1.5c | The same edit, which then throws | The map says the edit's value. One defect |
| 1.6 | `system()` with no options. A handler throws | `send` resolves. Nothing is printed |
| 1.7 | A Vue effect reads `state.value.data.a`. An event changes `data.b` alone | The effect runs again. `data.a` is the same object as before, and an effect that reads it through a `computed` does not run again |

Three more were read in the source and not run:

- `runtime/index.ts:571` copies the keys of every root ever begun, and scans them, for each address a step changed.
  Line 590 scans every root begun or pending for a send to an address where nothing runs.
- `host/index.ts:849` scans every open ask each time the store says it is durable further.
- `README.md` says the paper names the three rules. The paper does not state them: they are section 11 of the
  settled writes RFC and the head of [design.md](../design.md).

**What each means.**

- **1.1 to 1.3 are the paper's own case, and `legacy` kept it.** The paper's step protocol says a failed commit
  discards the publication and fails or stops by policy, and that an adapter must tell a definite abort from an
  outcome it cannot know ([the paper](../paper/state-system-programming.md), sections 5.2 and 5.4). `legacy` logged
  such a step `lost`, with a reason of `pre-commit` or `unknown`, and stopped. On `master` the claim
  `gate.loss-is-reported` holds a loss the store *tells* through `watch`. Nothing holds a commit that *throws*. The
  host calls `store.committed()` after the step and before it installs the configuration (`host/index.ts:874`), and
  nothing is around the call.
- **1.4 is as documented, and is not what the paper draws.** `Options.transact` says it "runs a handler as one
  unit". Figure 1 of the paper is one commit decision for several owners. A program that passes `transact` gets that
  decision once for each handler, so a crash between two handlers of one step keeps the first one's rows alone.
- **1.5 is as claimed, and is the easiest claim to break.** `step.input-frozen` ends: any other value is opaque,
  never frozen, and its owner's to keep unchanged. `Read` types a `Map` with `set`, and `type-tests/read.ts` holds
  that it compiles. So the ordinary way to write it is the way that breaks rollback.
- **1.5b and 1.5c are not as anyone would mean them.** design.md says a draft's fields are typed writable at every
  depth, "maps, sets and dates whole", and that what is not plain "is held as the very value". Together those say
  `draft.counts.set` compiles and writes into the map every earlier snapshot holds. The door then compares fields by
  identity, finds the same map, and gives the kernel no change. So the one sanctioned way to edit data changes
  history, publishes nothing, and is not undone when the edit fails. This was found by running it, after the outside
  review's lighter version of the point was about to be set aside.
- **1.6 is as documented.** `send` settles once its step has left, whatever its handler did, and `onDefect` is
  optional. A reader takes an awaited call that resolved as one that worked.
- **1.7 is locality lost at the binding, not in the kernel.** The kernel shares every part a step did not touch.
  `package/vue.ts` holds a whole snapshot in one box for each address, where `legacy`'s `mirror.ts` held a state's
  data a field at a time.

None of these is a defect of the step. That is the finding: the kernel is where the evidence was spent, and these
are all outside it.

**Who meets each today.** A finding with nobody to meet it is real and can wait, which is the standard pull request
236 was held to.

| Finding | Who meets it today |
|---|---|
| 1.1 to 1.3, a commit that throws | Nobody. apack passes `transact`, whose commit is a count that cannot throw. The SQLite store of the checks alone |
| 1.4, a step that is several transactions | apack, as its move is written |
| 1.5 to 1.5c, a map changed in place | Whatever of apack holds a `Map` or a `Set`: two files by a text search, which is a floor |
| 1.6, a defect nobody hears | Not apack, which passes `onDefect`. A test, and any new program |
| 1.7, a reader told of a field it did not read | Every window of apack |
| The scan of every root ever begun | Unknown. It grows with the roots a system has begun, and apack's were not counted |

## 2. What outranks what

Five things say what this package is. When two disagree, the one higher in this list is right and the lower one
is changed:

1. **A failing input.** A program that runs and shows otherwise outranks every sentence below.
2. **The paper's core**, its sections 3 to 6: who owns data, what a step publishes together, what a result is
   checked against when it lands, what exists because data says so, and that each way of failing is a named outcome.
3. **The ledger**, `tools/claims.mjs`. A claim is how the core is said of this kernel, and what holds it.
4. **[design.md](../design.md)**, which is how the claims are kept.
5. **The door**, which is how a program says what design.md lets it say.

Two things follow, and both answer a question that was asked of this design in review.

- **The three rules are this kernel's, not the model's.** A step that is a function, everything outside declared and
  reconciled, and work that is a value in and a value out are how this kernel keeps the core, and section 7 is what
  they buy. The paper does not require them. `README.md` is corrected to say so, or the paper states them as an
  implementation profile (section 9). Until one of those is done, a form cannot be argued for or against as "what
  the paper says" by citing a rule the paper does not have.
- **A spelling is never for or against the model.** A form is against the core when it breaks a row of the paper's
  Table 3: it lets a result land for an owner that is gone, lets a change be seen before its step is kept, or holds
  a transaction over a wait. A form that keeps every row is judged at level 5, by section 6.

## 3. A step is one operation of the store

**What is there.** The port is `unit`, which runs a handler and takes back its rows if it throws, and `committed()`,
documented as a read: "The number of its last commit." The one real store in the repository runs SQL `COMMIT` inside
it (`checks/real/sqlite-store.mjs`). The host calls it twice for each step, and a throw from either call is caught
nowhere. Pull request 236 builds replay on this port by adding three optional members, `isConflict`, `rollback` and
`retries`. With `rollback` left out, as its comment allows, one event's write is applied twice (found in review: a
count of 2 for one event, on both kernels).

### 3.1 What is taken first: what apack meets

Two changes, and neither is new behaviour. Both are what `legacy` did and what the paper's step protocol draws.

**The store runs the step.** The port gains the one member that takes a step whole, in place of being asked for a
commit before and after:

```ts
export interface Store {
  readonly watermark: boolean
  /**
   * Runs one step as one transaction. It calls `run` once, handing it the unit each handler runs in, and gives
   * what `run` gave with the number of the commit: above the one before where the step wrote, and the same where
   * it did not. A throw says the step is lost.
   */
  readonly step: <T>(run: (unit: Unit) => T) => { readonly commit: number; readonly gave: T }
  readonly durable: () => number
  readonly watch: (told: StoreTold) => () => void
}
```

**`system({ transact })` means the step again.** The step runs in one call of `transact`, and each handler in a call
nested inside. That is what the name says to anyone who has used one. It asks that the engine's transaction nests.
Whether elmdb's does was not verified here (section 12), and an engine whose does not is given through `store` with
savepoints of its own.

**A step that throws out of the store is lost, and the system stops.** No output leaves, every ask the host holds
ends `lost`, a defect names the step and the store's reason, and the system stops, by the path
`gate.loss-is-reported` already takes for a loss the store tells. This is `legacy`'s policy and the paper's Table 2.
It closes 1.1 to 1.3 as well, since the same catch is around the SQLite store's commit.

**Claims this adds**, each needing the differential and the real store: under `transact` a step is one transaction;
a step whose commit throws shows no change, lets no output leave, ends its asks `lost` and stops the system.

### 3.2 What waits for a second store: three outcomes

Stopping on every failed commit is right while a failed commit is rare and nothing can tell what it kept. A store
that can say "nothing of that was kept" lets the system go on, and one that can say "and it may be kept if run
again" is replay. Neither exists today: apack keeps one writer for its database. So this half is written down and
not built, as `step.replays-on-conflict` is.

```ts
readonly step: <T>(run: (unit: Unit) => T) => Kept<T> | Aborted

/** The step is kept. */
export interface Kept<T> {
  readonly kept: true
  readonly commit: number
  readonly gave: T
}

/** Nothing of the step is kept, and the store is as it was before. `again` says a second run may be kept. */
export interface Aborted {
  readonly kept: false
  readonly why: string
  readonly again?: boolean
}
```

| The store | The host | The system |
|---|---|---|
| Gives `Kept` | Installs the configuration, and gives the outputs and the commit to the gate | Runs |
| Gives `Aborted` | Keeps the configuration it had. No output leaves. The input's ask ends as failed, with a kind that says nothing was kept. A defect names the step and the store's reason | Runs. With `again`, the step is run once more from the same configuration and input, up to a bound, and that is the whole of replay |
| Throws | As 3.1 | Stops |

**Why the middle row may go on, where `legacy` had to stop.** The paper says `legacy` stops after a lost commit
because it "does not restore every running lifecycle structure". This kernel has nothing to restore. The
configuration in the host's hand is the one before the step (rule 1), and nothing outside the store was done while
the step ran (rule 2). An abort is a step that was not taken.

**Why a result and not a flag on an error.** A store that forgets to classify an error is then treated as the worst
case, and stops. With `isConflict` as an optional test of a thrown value, a store that forgets is treated as the
best case.

**What it does to pull request 236.** Its substance is kept and its three optional members are not. Replay is the
`again` of an abort, and `rollback` cannot be left out, since an abort is the store's to make before it answers. It
waits with the rest of 3.2 for something that can conflict.

**A kit that holds an adapter** waits with it. `checks/real/` already runs the SQLite store through a real system on
both kernels. Exported for any store, with a failure put at each point a step has, it is what would hold a second
adapter. With one adapter in the repository and one engine in apack there is no second subject for it yet.

## 4. What a state keeps, the kernel keeps unchanged

**What is there.** A plain object or an array is frozen through and typed read-only. Everything else is opaque: held
as the very value, never frozen, typed writable in a handler's `data` and in a draft. Rows 1.5 to 1.5c are what that
allows, and 1.5b is the one that matters: the door's own way to edit data writes into a map in place and publishes
nothing.

**What is proposed.** A `Map` and a `Set` are kept values, as a plain object is.

- **A draft edits one by copying it**: `{ data: (draft) => { draft.counts.set('x', 2) } }` copies the map when it is
  first written and shares it where it is not, as a draft does for an object. The field then holds another map, so
  the change is seen, published and undone with its edit. This is the part that closes 1.5b and 1.5c, and it changes
  no line an author writes.
- **`Read` types them `ReadonlyMap` and `ReadonlySet`**, as `legacy` did. The line of 1.5 no longer compiles.
- **Kept means frozen.** Once a step is kept, a map's `set`, `delete` and `clear` and a set's `add`, `delete` and
  `clear` throw, and what it holds is frozen through. An engine cannot freeze a map's entries, so the methods are
  replaced on the value, which is how Immer freezes one. Written past the compiler, the line of 1.5 throws, so its
  handler fails and nothing is changed.
- **Every other value stays opaque**, with one sentence in the door's documentation that says so: a `Date`, a class
  instance, a function. A draft's type for one is made read-only, since a draft that writes into one has the defect
  of 1.5b. Whether an opaque value should have to be declared as one is left open, for the census below.

**The smaller change, and what it costs.** The first two points can be had without the third and without a draft
that copies: type a map read-only in `Read` and in a draft. Then 1.5 and 1.5b do not compile, and an author replaces
the field, `draft.counts = new Map(draft.counts).set('x', 2)`. That is no machinery in `door/draft.ts`, which was
rewritten and fuzzed in pull request 233, and it lengthens every edit of a map. The larger change is proposed
because a round on the door is not to lengthen a use. The census says how many uses that is.

**What it costs.** The freeze walks a map's entries as it walks an object's fields, and stops at a value already
verified frozen as it does today. A map held and never changed is walked once.

**What apack holds.** A text search of apack's feature contracts and window states for a field typed `Map` or `Set`
finds two files (`features/code/fe/state.ts`, and the host's `application/fe/entity-opening.ts`). A text search
answers mentions and not uses, so this is a floor to check, not a count (section 12). The proposal is accepted on a
census that reads each field and each place it is changed.

**Claims this changes.** `step.input-frozen` is amended, not withdrawn: a `Map` and a `Set` join what is frozen
through. New, at the types and conformance: a handler or an edit that fails changes no value a reader was shown
before, and an edit that is kept is published, for every kind of value the kernel keeps.

## 5. A defect is heard unless it is silenced

- **`system()` given no `onDefect` reports each defect where the program runs**, as an error on the console, with
  the state and the handler it names. `package/index.ts` already names the timers of the place it runs for the same
  reason, and the console is named the same way. A program that wants silence writes `onDefect: () => {}`. The same
  holds for `onFault`.
- **A system made by the testing kit fails its test on a defect nobody expected.** `defectGuard` is that today for
  a test that remembers to call it. The kit's own makers take it without being asked, and a test that expects a
  defect says which.
- **`send`'s documentation says the one thing a reader gets wrong**: it settles when the step has left, and says
  nothing of what the handler did. What needs to know is an `ask`.

Nothing changes for a program that passes `onDefect`, as apack's bus does.

## 6. The door has one way for each intent

**What is there.** `CLAUDE.md` says an exemplar that is awkward to write is a finding for design.md, "not a reason
to widen the door", and design.md says of an ask that takes nothing that there is "one way to say it". Three open
pull requests go the other way:

| Pull request | Adds | Beside |
|---|---|---|
| 237 | `defineNet(...).define(name)` | `stateIn`, kept "fully supported" |
| 238 | `work: (work) => work({ run, cancel })` | `run` and `write`, both kept |
| 238 | `holds` given a function for each entry | `effect`, kept |
| 238 | `answer({...})` with no name | `answer('NAME', {...})`, kept |
| 239 | `state.of`, `net.stateOf` | `state`, `stateIn` and `defineNet` |
| 239 | `Snapshot`, `Causation`, `AbortSignal` | `Shown`, `Tie`, `Dropped`, kept "for compatibility" |

Each new spelling is another form for the graph analyser to read (237 adds about 100 lines to `graph/types.ts` for
that), another form for every check, and another choice for every author. Nothing outside this repository uses
`master`'s door yet, so nothing is kept compatible with anyone.

**Three rules.**

1. **One way for each intent.** A form that says what another says replaces it, in the same change, with the
   exemplars, the type tests, the analyser and the documents moved. Two forms stay only where they are two intents,
   and the table below says which.
2. **A form arrives with the exemplar that was awkward without it.** The change converts that exemplar and records
   the finding in design.md. A form no exemplar asked for waits for one.
3. **One word for each boundary, wherever it is printed.** An author writes `entered` and a log says `setup`. The
   door, the log, a defect's message and a refusal use the door's word.

**A table of intents in design.md**, which a check holds: every key the door takes is in exactly one row.

| Intent | The one way | What that retires |
|---|---|---|
| A state in a net | `defineNet(...).define(name)`, which takes events and asks from the net | `stateIn`, `state.of`, `net.stateOf` |
| Work a state owns, which may be dropped | `run` | Nothing |
| Work a state owns, which must settle | `write` | Nothing. The paper's section 7 gives the two different contracts, and a flag on one key hides which a reader is looking at |
| Something held while a state is active | `holds`, an entry given as a function of the scope | `effect`, if every `effect` in the exemplars is as short as a hold |
| An answer after one piece of work | Undecided between two forms: see below | The other |
| A field that must be given | `given<T>()`, with the shape inferred from `data` | The bare `given`, whose null-prototype case is a defect in 239 |
| The types a program names | One name each | The alias or the original, whichever reads worse |

**The one row left undecided, and what decides it.** An answer after work can be declared,
`answer({ prepare, work, done })`, or returned, `awaits(work, then, failed)`. The outside review proposed
making `awaits` the one way. It is shorter, and it chains, which is what the deferred note on phases asked for. It
also costs something that review did not weigh:

- **A declared `done` has a name. A `then` is a closure in the configuration.** The analyser reads a declared
  answer as it reads any table. It has to interpret a returned one. A recording can say which declared step ran. And
  the item design.md lists as not in the first build, a system started from the rows a crash left, can re-attach a
  declared `done` by its name and cannot rebuild a closure.

So this is decided by evidence and not here: `saving.ts`, `transaction.ts` and `forwarding.ts` are each written both
ways, and for each the lines an author writes, the type annotations they had to add, the compiler's message for one
planted mistake, and what the analyser reports are set side by side. If the two are then two intents, one piece of
work with named steps and a sequence that is not known ahead, the table gets two rows. If they are one, the other is
retired.

**The same proportion for the types.** That an ask which takes nothing declares no `args` is one convention. What
refuses the other spellings takes about 70 lines of design.md to state, with five limits. A refusal earns its
machinery when it points at the declaration and says the fix. Where it needs a record carried through every widening
to do that, the cheaper place to hold the convention is where the arguments are declared and where they are handed
on. This is a candidate and not a decision, and it waits for a compile that is slow or a message that misleads.

## 7. The author's kit: explore and record, then explain

This is what the rest makes room for, and it is the reason the three rules were worth their cost.

Today the rules pay the kernel's authors. The kernel is run under every order a schedule allows, compared with a
reference, and replayed from a seed. A program written on it gets none of that: it gets a door. But a program's
states are the same kind of thing as the cases the kernel is held with. Everything outside a step reaches it
through three ports, a store, a clock and the calls outside, and `sim/` already has all three driven by a schedule
of `@apackdev/orderings`. So what holds the kernel can hold a program, with no change to the program.

**7.1 Explore.** `@apackdev/state/testing` exports a way to run a program's own states on the simulated ports. A
sketch, whose names are not proposed:

```ts
import { explore } from '@apackdev/state/testing'

await explore(
  (sys) => {
    const editor = sys.start('editor', editorState, { id: 'a' })
    sys.send(editor, { type: 'OPEN' })
    sys.send(editor, { type: 'CLOSE' })
    return () => assertNoRowFor('a')
  },
  { orders: 'every', store: { watermark: true, loses: 'any', aborts: 'any' } },
)
```

- It runs the program once for each order in which its work may land, its timers may expire and its store may say
  a commit is durable, lost or aborted: every order up to a bound, or orders drawn from a seed.
- After each step it holds what the program already says must hold: each state's `invariants`, no defect nobody
  expected, and whatever the function the program returned asserts once all is settled.
- An order that fails is printed as a seed and the order, and `sim` runs one order again. The failure is a test.

It is bounded: what it visits is what it holds, and it says how much that was. That is the paper's own caution, and
the kit prints the count beside the result.

What it needs that is not there: a system a program starts states on is the runtime's, and the runtime takes a
store and a clock and not the port work is called through, which `sim/` drives on the host beneath it. So the
runtime passes that port through, or `explore` gives a program the same `start`, `send` and `ask` over the host.
Which is not designed here.

This is what "every ordering checked", the package's own description of itself, means for an author. Close during
load, a result for an owner that left, a save that lands after its document changed: these are the classes of
defect the settled writes RFC counted 37 workarounds for in apack, and each is an order. Section 13 names who has
done this for databases and for state machines, and what the nearest library for application state does in its
place. It was not found for a library an application's states are written in.

**7.2 Record.** Every input a host takes goes through one function (`take`, `host/index.ts`), which stamps it with
its time. A recorder is a tap there: each event, ask, start and stop, how each piece of work landed, each timer
that expired and each thing the store told. A step is a function, so the recording run again on either kernel gives
the same configurations in the same order.

- A session that went wrong is exported and becomes a failing test, with no scenario written by hand.
- Run on the reference, a recording is the differential on a real session, not on a drawn one.
- What work gave is a payload, so a recording is made only where it is asked for, and a field is redacted by a
  function the program gives.

This part is not new. A debugger that replays recorded messages over a pure update is what Elm has, and `legacy`
planned this as its flight recorder. What the three rules add is that it needs no instrumenting of the kernel, since
the kernel has nothing but its input, and that what work gave and what the store told are inputs like any other.

It replays from the start. Replaying from the middle needs a configuration that can be written down, which a closure
in it prevents (section 6), and is not proposed.

**7.3 Explain, once the inspector is across.** This part came from the outside review and is the least held of the
three: nothing here shows a question an author asked that the log could not answer. It is kept as a direction and
is not in the order of section 11 until the inspector `legacy` has is brought across and a question it cannot
answer is recorded. The log already says, for each handler, what raised its input (`cause`), which step launched the
work or set the timer it handles (`since`), and the tie of what arrived from another system (`origin`). An
explanation is a reading of that, given as text first:

- Why a state runs: which state started it, under which name and key, in which step.
- What an ask is waiting for: the work that answers it and the step that launched it, or the commit the store has
  yet to call durable.
- Why a result changed nothing: the step in which its owner was left.
- Why a system stopped: the store's reason, and the last step it kept.

## 8. What a reader pays for a field it did not read

**The one fix that has a reader today.** `package/vue.ts` holds a state's data a field at a time, written from the
fields a step says it changed, as `legacy`'s mirror did. Nothing changes in what a component writes. It is held by
a check that is 1.7: a reader of one field does not run again when another field changes.

**One count that is a reading.** A step that changes one root scans every root the system has ever begun
(section 1). Whether that is ever more than a few dozen keys depends on how many roots apack begins and how often
it begins new ones, which was not counted. So the count is taken and printed, by a runtime that counts what it
scans, beside 10 other roots and beside 10 000. It decides nothing until apack's number is known. If that number
grows with use, the runtime keeps an index from an address to the root that owns it, apart from the record of every
root ever begun.

**Not proposed as checks:** what the compiler instantiates for each exemplar, what a draft walks for one nested
edit, and what the host's queues cost under a backlog. None was measured, none has a program that is slow, and each
is left until one is.

## 9. The paper

**A new pin.** The paper's evidence is `legacy` at `69b8978`. The kernel on `master` is another program, and none of
the paper's reproduced traces was run on it. One row of the paper's Table 2 is known not to hold there: an outer
commit that throws is not logged `lost` and does not stop the system (section 1.1). The paper is pinned again to a
`master` commit once sections 3 to 5 are built, and Table 2 is run again through the package, on a real store.

**The core apart from the profile.** The paper gains a short section that names the three rules as what they are, an
implementation profile, with what each buys:

| Rule | What it buys, that the core does not require |
|---|---|
| A step is a function | A reference to compare with, exact replay, and exploration of a program under every order |
| Everything outside is declared and reconciled | An abort that needs nothing undone outside the store, so the system may go on |
| Work is a value in and a value out | Work that can be scheduled by a test, since it holds nothing of its state |

**One claim moved from hypothesised to demonstrable.** The paper's strongest claims for an author, less lifecycle
code and fewer defects, are hypothesised and need people to evaluate. Section 7 gives one that needs only programs:

> A step that is a function of its configuration and one input lets an application's own states be explored under
> every order of what is outside them, and replayed exactly, with no change to the application.

It is demonstrated the way the paper's section 11.3 already asks, with the comparison made a harness and not an
argument. The document workspace is written three times, as the paper says. The defects of the paper's own list are
planted in each: close during load, a duplicate request, a key removed and added again in one step, a savepoint that
fails, a commit that fails, an observer that sends. Then, for each version, what does it take to find each one
without knowing where it is? On this package it is `explore` and the program. On an actor or statechart library it
is whatever a reviewer who knows that library can build, which is the baseline's best case and is published with
it. Seeds, orders and what each run visited are published.

What this does not show stays where it is: that the model is easier to learn, that programs on it are shorter, and
that any of it carries to an application unlike apack.

**Precedent to add.** The paper's related work has the model's relatives. It does not have the relatives of how the
model is held, and section 13 lists them: simulation that owns every source of disorder, systematic testing of
state machines, and what was learned where a verified core met parts that were not. The outside review gave
readings of Syndicate, E and Argus with links. None was opened here, and no sentence of the paper is to rest on a
summary of a source that nobody on this project read.

## 10. Not proposed

- **Generators and `take`.** Declined on `legacy` for reasons that hold: a second way to write work, and a state
  hidden inside it. Nothing here reopens them.
- **A scoped `commit` inside work.** It could be made to keep every row of the paper's Table 3. It is not needed:
  `awaits` already returns to a step and chains, and a form no exemplar asked for waits (section 6, rule 2).
- **A new kind of thing.** Every part of this is a contract for what a state, a store or a test already is.
- **A system started from the rows a crash left**, and anything else that makes this a workflow engine. The paper
  puts it outside the core, and it stays in design.md's list of what is not in the first build.
- **A kit for stores, and an abort that goes on**, until a second store exists (section 3.2).
- **A gate on a duration, or on a count nothing slow stands behind** (section 8).
- **An alias kept for compatibility.** There is nobody to be compatible with.
- **`awaits` as the one way to answer, by decision.** It may be the result. It is the result of section 6's
  comparison and not of a preference.

## 11. The order, and what each step is accepted on

1. **The door's three rules are taken, and the open pull requests are read against them.** 240 merges, with its
   line on the pin corrected. 237 is accepted when it retires `stateIn`. 239's `given<T>()` and `InferShape` are
   accepted when the bare `given` is refused or made the same value, and its aliases and second builders are
   dropped. 238's answer without a name is accepted when it retires the named form, and its `work` key is not
   taken. 236 waits for step 2.
   *Accepted on:* the table of intents is in design.md and a check holds that each key is in one row.
2. **The step is the store's** (section 3.1). *Accepted on:* the program of 1.4 is one transaction with a nested one
   for each handler; the programs of 1.1 to 1.3 end with no change shown, no output, the system stopped and a defect
   that names the store's reason, on both kernels.
3. **The data contract.** *Accepted on:* the census of apack's fields; the programs of 1.5b and 1.5c publish the
   change and undo it; the program of 1.5 does not compile, and throws where it is forced to; a draft that edits a
   map shares what it did not touch.
4. **The default for a defect.** *Accepted on:* the program of 1.6 prints the defect, and a kit test that plants
   one fails.
5. **The Vue binding holds a field at a time.** *Accepted on:* the program of 1.7.
6. **The undecided row.** The three exemplars are written both ways and the row is decided.
7. **Explore, then record.** *Accepted on:* each defect class of section 9, planted in an exemplar, is found by
   `explore` from the program alone and printed as an order that fails again; a recording of an exemplar run on a
   real store replays to the same configurations on both kernels.
8. **The paper**: the new pin, the profile, and the comparison, which cites the commit that steps 2 to 7 leave.

Written down and not in the order: three outcomes, replay and the kit for stores (3.2), which wait for a second
store; explaining (7.3), which waits for the inspector; and the count of roots (section 8), which waits for apack's
number.

Steps 2 to 5 touch different layers and do not wait for each other. Of them, 2, 3 and 5 are met by apack as it is
written, and are the ones a move to this package should not go ahead of.

## 12. What was run, what was read, and what was not verified

**Run**, on `master` at `5e1a62d`, with Node's own TypeScript stripping, on the reference and on `core`:

```js
// 1.1 to 1.3: a store whose commit throws once. `base` is checks/real/sqlite-store.mjs's store.
let calls = 0, threw = false
const store = { ...base, committed: () => {
  calls += 1
  if (!threw && calls % 2 === 0) {          // the second call of a step is the one after kernel.step
    threw = true
    if (afterCommit) base.committed()       // 1.1: the COMMIT runs, then the throw. 1.3: the throw alone
    throw new Error('disk said no')
  }
  return base.committed()
} }
const sys = runtime(kernel)({ clock, store, onDefect, onFault })
const s = sys.start('c', state()({ data: { n: 0 }, on: {
  PUT: (_event, { data }) => { const n = data.n + 1; base.put('n', n); return { data: { n } } },
} }))
await sys.settled(); calls = 0
await sys.send(s, { type: 'PUT' }).catch(() => {})   // rejects: disk said no
// base.get('n') is 1, sys.read(s).data.n is 0, no defect, no fault
await sys.send(s, { type: 'PUT' })
// base.get('n') is 1, sys.read(s).data.n is 1
```

```js
// 1.4: what transact is called for
const sys = system({ transact: (run) => { log.push('begin'); try { return run() } finally { log.push('commit') } } })
// on: { EV: (_e, { data, raise }) => { raise({ type: 'INNER' }); return { data: { n: data.n + 1 } } }, INNER: ... }
// one send of EV: begin, EV, commit, begin, INNER, commit

// 1.5: a map in data
// data: { counts: new Map([['x', 1]]), n: 0 }
// on: { CHANGE: (_e, { data }) => { data.counts.set('x', 2); throw new Error('roll back') } }
const before = sys.read(h)
await sys.send(h, { type: 'CHANGE' })
// before.data.counts.get('x') is 2. The same handler writing `data.n` leaves n at 0.

// 1.5b: on: { KEPT: () => ({ data: (draft) => { draft.counts.set('x', 2) } }) }
const first = sys.read(h)
await sys.send(h, { type: 'KEPT' })
// first.data.counts.get('x') is 2, and sys.read(h) === first
// 1.5c: the same edit followed by a throw leaves the map at the edit's value, with one defect

// 1.6: system() with no options, on: { BOOM: () => { throw new Error('A real defect') } }
// await sys.send(h, { type: 'BOOM' }) resolves, and console.error and console.warn were not called

// 1.7: inside app.runWithContext, const bound = useState('ex'), data: { a: { deep: 1 }, b: 0 }
// watchEffect(() => void bound.state.value.data.a) runs twice across one event that changes b
// const a = computed(() => bound.state.value.data.a); watchEffect(() => void a.value) runs once
```

Also run, for the review this follows: `npm run check` passes all 12 steps on 236 at `d7af705` and on 239 at
`0319acd`; the double write under 236 with no `rollback`; and 239's bare `given` in a null-prototype table.

**Read and not run:** the three source findings of section 1; `legacy`'s `src/kernel.ts` for what its `transact`
covers and how it ends a lost step, and its `src/mirror.ts`; apack's move at `dec5dbd` of its worktree, for what it
passes a system (`apack-host/src/bus/app.ts:21`).

**Not verified:**

- Whether elmdb's `transact` nests, which section 3 asks of an engine given as `transact`.
- How many of apack's states hold a `Map`, a `Set`, a `Date` or a class instance. Two files is what a text search
  of typed fields found.
- What a draft walks for one nested edit beside a large value, and what the host's queues cost under a backlog.
- How many roots apack begins, and whether that grows with use, which is what section 8's count waits for.
- That the runtime can be given the port `sim/` drives work through, which `explore` needs (section 7.1).
- That no library for application state offers exploration of a program's own states. It was not found, and it was
  not searched for with any care.
- Every outside source of section 13, which is named from memory.

## 13. Outside sources

Named from memory for this document and not read again. Each is to be read, and cited as read, before the paper
names it.

- **FoundationDB's simulation** and **TigerBeetle's simulator**: a database whose every source of disorder, network,
  disk and clock, is behind a port a seed drives, so a failure is a seed. The precedent for section 7.1, for a
  database.
- **P**, and **Coyote** after it: programs written as state machines that exchange events, with every schedule of
  those events explored by a systematic tester. The closest precedent for exploring an author's own machines.
- **Jepsen**: an adapter is believed when it has been run through failures, and not when it says what it keeps.
  The precedent for section 3's kit.
- **Immer**: drafts that copy on write, and a `Map` and a `Set` frozen by replacing what changes them. The precedent
  for section 4.
- **Csmith on CompCert** (Yang, Chen, Eide and Regehr, 2011): random testing found defects in the parts of a
  verified compiler that were not verified, and none in the part that was. The precedent for section 1's finding:
  evidence spent on a core moves the defects to its edges.
- **Elm's debugger**, and **Redux DevTools** after it: recorded messages replayed over a pure update. The precedent
  for section 7.2, and the reason it is not claimed as new.
- **XState's model-based testing**: paths through a machine's own graph are generated and walked. It does not own
  the order in which what is outside the machine lands, which is what section 7.1 schedules.
