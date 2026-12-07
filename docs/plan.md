# apack-state: one state primitive in place of XState

Status: accepted as the direction, 2026-11-22, and from 2026-11-23 built here, in a repository of its own. Nothing
in apack runs on it: what exists is the kernel in [`src/`](../src/) with its checks beside it ([files.md](files.md)),
and this record of the design it reached, what proves it, and the work it implies. Paths under `packages/` are
apack's. What moving the app onto it changes in apack's tree, and what is already done there, is apack's own plan:
`docs/plans/apack-state.md` in spankyed/apack (spankyed/apack#626). What is left out of this one on purpose is in
[deferred/](deferred/) (not built yet) and [wont-do/](wont-do/) (declined or tried and taken back).

**The design on one page, with a complete example: [design.md](design.md).** This file is
the longer record, in this order: why, the design and its rules, rows and the database, every decision with what it
replaced, what the prototype proves, what to build around it, what is not built, what it costs, and the order of
work.

## Why

apack builds every system and surface on XState and uses a small part of it: of its 49 machines, 33 have one state
or none, and 1,175 of its transitions only run a handler (read on `7a09f823e8` by `surveys/xstate-survey.mts`, which
takes a checkout). What the app needs that XState does not give, it checks by pack rules and conventions. Why the
app moves, and what XState costs it today, is apack's plan's to say.

**What is left for the kernel, now that the app's vocabulary is this design's.** On `97ee092630`, 2026-11-22, the
app's components read through `useState`, its machines make their asks by name, and a send is `tell` or
`broadcast`, all on XState (apack's plan, "What is already done here"). That took the daily cost out: the selectors,
the ids of asks, the events an answer arrived as. What XState with those helpers still cannot do is what the kernel
is for:

- data that exists only in the state that declares it, checked by the compiler. This is the smallest of them: 33 of
  the 49 machines have one state or none;
- a step: one message and everything it causes committed together, so nothing is seen half-made;
- work that has one owner and stops when its owner does, and an ask that ends where it is awaited;
- reads, views and started states that follow from the data, where a machine starts and stops each by hand;
- every ordering of a scenario run, where a spec runs the one that happened;
- the graph read off the types, with nothing run.

## The design

There is one primitive, a **state**. A state has its own data and, if it has states inside it, is at exactly one of
them. What XState calls the machine is the outermost state. Nothing is parallel: independent concerns are separate
states running side by side.

### Declared as a type

```ts
type SearchSurface = {
  data: { searchQuery: string; searchResults: SearchResult[]; searchError: string | null }
  states: {
    idle: {}
    searching: { data: { searchProgress: SearchProgress | null } }
  }
}
```

A state that starts others says so here too, under `starts`: a state, or `Each<…>` of one where there is one for each
key.

```ts
type Threads = {
  data: { titles: Record<string, string> }
  starts: { thread: Each<ThreadState> }
}
```

### Read as a value

Exactly one path is the case, so where a state is is one string, and its data is every field that exists on that path.

```ts
{ at: 'searching', data: { searchQuery: 'todo', searchResults: [], searchError: null, searchProgress: null } }
```

### Defined with the same keys at every depth

| Key | Meaning |
|---|---|
| `data` | Its own fields and their starting values. `given` marks a field whoever enters the state must supply |
| `initial` | Which state inside it it is at when entered: a child state name, or a pure synchronous `(data) => name` function choosing from the frozen data present at that level, as the state will hold it (called once per entry, a synchronous `run`'s move included; any child it can return is entered with nothing given) |
| `states` | Every state inside it. Leaving one out does not compile |
| `on` | The events others may send it. Synchronous. A handler returns what happens next |
| `internal` | The events it raises, which nothing else may send it. The same handlers |
| `answers` | The asks it answers. May be async. A handler returns the answer, `answered(answer)` to mark an answer with no change (disambiguating `unknown`/`{}`/record/generic types for static graph analysis), or `answered(answer, next)` to change something as it answers |
| `run` | What it does while it is the case. May be async. What it returns happens only if the state still is the case |
| `starts` | The states it starts, which run while it is the case |
| `follows` | The views it follows while it is the case, each with an `updated` handler for what it delivers |
| `loads` | The reads it is loading while it is the case, each with a `done` handler for how it finished |
| `calls` | The writes it calls when a handler says `call`, each with a `done` handler for how it finished |
| `arms` | The timers it arms when a handler says `arm`, each with an optional `expired` handler for when it expires |
| `failed` | Where it goes when `run` throws, given what was thrown. Synchronous. Required when `run` is async |

A handler or `run` returns the same two fields the value has: `{ at, data }`. Giving only `data` changes fields and
stays. Giving `at` goes to that path.

It returns the part of the value that changes, under the names it is read by: `at` read is where the state is and
`at` returned is where it will be, as `data` read is its fields and `data` returned is what they will be. So what a
handler returns is a value and not a command.

`data` is the fields to replace, or, for a change to something nested, a function that edits a draft in place:

```ts
THREAD_ADDED: ({ threadId, title }) => ({
  data: (d) => { d.titles[threadId] = title; d.messages[threadId] = [] },
}),
```

Nothing is mutated: a new value is made from the edits, what was not edited is the same object as before, and the
kernel learns exactly which fields changed. A draft edits fields that exist and cannot add or remove one, since which
fields exist is the states' to say.

A move may edit a draft too, when it has nothing to give the states it enters: the draft is the data where the handler
sits, edited before the move. A move that enters a state needing data gives it as fields.

Three mistakes that would otherwise do nothing and say nothing are refused, reported, and change nothing: an edit that
returns a value, an edit that is async, and an edit to a value that is not plain data. Such a value (a class instance,
a `Date`) reads as itself and can be replaced whole; editing it would change the one object every earlier value still
points at.

### Rules

1. **An event or ask goes to the innermost state that takes it**, then outward.
2. **Going somewhere ends what is no longer on the path and enters what is new.** States shared by the old and new path
   are kept with their data. The target itself is always entered afresh, so going to where it already is restarts it.
3. **Whoever enters a state gives the data of every state the move enters.** The compiler works out which those are
   from where the handler sits.
4. **Async work belongs to a state.** An event handler cannot await, and is not given `ask`: it goes to a state whose
   `run` does the work. Leaving that state aborts `signal` and discards a late result. This is what makes cancel and
   latest-wins need no code.

   **Work that awaits says where the state goes if it fails.** A `run` that returns a promise does not compile without
   `failed`, which is given what was thrown and returns what happens next, as an event's handler does. Without it a
   state whose work threw would stay where it was with nothing running, which on a surface is a screen that never
   leaves "searching". `failed` is not given a `Cancelled`: being cancelled is not failing. So it is also where to handle a
   failure without writing a `catch`, which could take a `Cancelled`. A `run` that only sets things up need not say; what it
   throws is reported and the state stays as entered.

5. **Nothing a pack's code throws stops the kernel.** A handler that throws changes nothing and is reported, and the
   state takes the next event as before; what it had said is taken back with it, so it has told nobody of a change
   that was not made ([Rows](#rows), rule 2). A release, a subscriber, or what hears progress or a view that throws is reported and the rest still run.

6. **A move that also changes data changes the data first**, so the work of the state it enters reads the data as the
   handler left it.

7. **What a state holds is a value, and it is frozen.** Every plain object and list a state holds is frozen, all
   the way down, when it becomes the state's. A handler changes data by returning a change, never by writing to what
   it was handed, and one that writes throws on that line, changes nothing and is reported. A component is handed
   these same objects ([What a component reads](#what-a-component-reads)) and cannot write to them either. It costs
   little: a step makes new objects only for what it changed, and freezing stops at what is frozen already. What
   it costs a reader is three ways of copying a list and nothing else that matters. V8 copies a frozen list by
   `slice`, `toSpliced` or `with` an element at a time: on 5,000 rows about 0.12 ms where an unfrozen list takes under
   a microsecond, and `filter` and `find` cost four and two times what they did. A spread, `map`, a loop, a read by
   index and a sort of a spread copy cost the same frozen or not, and a spread is how the draft copies
   (`measure/frozen-cost.mts`, 2026-11-21, Node 24.16.0, each figure the least of nine rounds on a machine under load). So a
   copy of what was read is written `[...list]`. What is
   not plain data is left as it is. And **what goes into a state is the state's from then on**: an object a handler
   stores is frozen where it stands, so whoever else kept it and writes to it later is the one that fails. A state
   that held something another could still change would change with no step, which is the fault; freezing puts the
   error at the write, in the other's code, with a message that names neither.

   **The types say a field at every depth, and a list where a field holds it.** What a handler is handed and what
   is read from a state are typed so that no field can be assigned, however far in, and a list a field holds cannot
   be changed in place: `data.count = 1`, `data.titles[id] = title`, `data.open.title = title`, `data.items.push(x)`
   and `data.items.sort()` do not compile. What the types leave is a list further in changed in place:
   `data.byId.a.push(x)` compiles and throws on the line that ran it. Each half goes as far as it costs nothing, and
   the two are different because TypeScript treats them differently. A read-only object is taken wherever a writable
   one is expected, so saying it at every depth asks nothing of a helper that takes the object as its type declares
   it: measured on the app, it adds no error at all (Not built). The same fact means the word does not carry across a
   call, so it refuses the write made where the value was read, which is where a handler writes. A read-only list is
   not taken where a list that may be written is expected. Said of a field's own list, that is the word carrying
   across a call. Said of every list inside an entity, it refuses the entity wherever its declared type is asked for,
   which is what a type read-only at every depth cost. The flag that would have made an object's word carry too,
   `--enforceReadonly`, was closed unmerged on 2026-03-24 (TypeScript PR 58296), and nothing here waits on it.
   Solid took the type that is read-only at every depth off its stores for what it cost (PR 3261, 2026-09-04), Redux Toolkit declined to add it,
   and Valtio ships it with a way out; Vue's `readonly()` and Effect type it deep. What is read can be handed on as
   it is, since handing on is not writing: given back as a change, sent, told, broadcast, reported, said as progress,
   given as an answer or as an ask's arguments. None asks for a copy or a cast. A draft is the one place a write is
   written, and it is typed as what may be written to, apart from what is read. That leaves one place a read value is
   not taken as it is: a list assigned to a field of a draft, `d.items = data.items`. It would be safe, and TypeScript
   cannot give a field one type to read and another to assign, so there it is copied, or given as a field of the
   change. **Freezing is the guarantee and the types are the early word.** What the types leave is a list further in
   changed in place, and a write made through a helper typed as writable. Both throw where they are tried, and what
   the engine says then is about a property and an object: `Cannot add property 1, object is not extensible`. So
   wherever the kernel reports what a handler threw, such an error is followed by what happened and what to write:
   that data is not written where it is read, and is changed by returning a change. That is the one word a write
   through a helper can be given, since nothing that reads the code sees inside the helper. The kernel knows the
   error by the engine's wording, which only adds to what is reported, and a check makes every kind of write and
   fails when one is no longer worded so. Redux Toolkit and MobX do the same: the guarantee is at run time, and its
   message is where the rule is learnt. A write made where the value was read is for a pack rule to refuse before it
   runs (Not built).

8. **A change is all of it or none, and what the compiler refuses the kernel refuses too.** The types already rule out
   adding or removing a field, giving a field no state has, moving to a state that does not exist, and entering a
   state without what it marks `given`. Code that gets past them with a cast meets the same rule when it runs, and
   the whole change is refused: nothing is changed and no state is left or entered. An edit to a draft is refused at
   the write that tried, so the report names the handler's own line. Fields that are given, and a move, are looked
   at before anything is done: the fields there will be after a move are the data of the states on the path it
   leaves the state at, which the definition says without running anything. This costs nothing where it does not
   fire, because a draft builds a new value beside the old one and never changes it: refusing is keeping the old
   one.
9. **Cleanup is registered where the resource is taken**: `onExit(release)` runs when the state ends, however it ends.
10. **An ask's answer and the change it makes are one thing.** A handler that only answers returns the answer — or
   `answered(answer)` when the answer's static type (`unknown`, `{}`, a record, or a generic `<T>`) would otherwise be
   ambiguous to static graph analysis. One that also changes something returns `answered(answer, next)`, where `next`
   is what every other handler returns:
   where to be, and what data changes. The change is made in the step the answer leaves in, so whoever asked sees
   the change when they have the answer, and is never told of a change that was not made: a change that is refused
   answers the ask `failed` and changes nothing. After an `await` the data is changed by editing a draft and not by
   giving fields, which the compiler holds: fields would be worked out from the data as it was before the wait, and a
   draft is edited against the data as it is when the change is made. If the state that was answering was left
   meanwhile, the ask is `abandoned` and nothing is changed.

   **What has to hold when the change is made is checked in the change.** A handler that waits lets other events and
   asks through while it does, so what it checked before the wait may not be so after. The change is made against the
   data as it is then, in one step, and it may refuse: an edit that throws one of the ask's refusals answers with that
   refusal and changes nothing. So the work is done holding nothing, and the check and the write are one step at the
   end.
11. **Every ask ends exactly once**: with its answer, a refusal it declares, or `failed`, `abandoned`, `unavailable` or
   `disconnected`. An ask whose asker has gone, because the state that asked was left or its system stopped, ends
   where it is awaited by throwing `Cancelled`. The code that asked unwinds as cancelled code does everywhere: its `finally`
   runs, what it held is let go, and nothing after the ask runs. The kernel takes the `Cancelled` at the top of `run` and
   says in the trace that an ask was left; it is not a failure. The answerer's `signal` aborts, and a handler that was
   itself asking unwinds the same way and answers `abandoned`.
12. **A refusal is a kind, a message, and the data that kind declares.** `refuses` names kinds alone
   (`'not-found' | 'no-access'`) or each kind with what it carries (`{ 'name-taken': { existingId: string } }`). The
   handler has to give that data to `refuse`, and an asker reads it once it has checked the kind.
13. **Work has one owner, and stops when its owner does.** A state's `run` is the state's, and stops when the state is
   left. An ask's handler is the ask's, and stops when whoever asked has gone, or when the state answering is left.
   So where work is put says how long it lasts. What is done for whoever asked, a search or checking what they sent,
   goes in the ask's handler: nobody wants it once they have gone. What has to be finished whoever is still there, a
   reply to a message that was accepted, is not the ask's: the ask starts it in a state on the answering side, and
   answers at once. There is no way to shield a handler from stopping, since that would be a second answer to the same
   question.

   **Stopping is asked for, not done.** JavaScript cannot interrupt running code. When the owner goes, the work's
   `signal` aborts, its next `ask` throws `Cancelled`, and what it sends through the kernel goes nowhere. Code that awaits
   no ask and passes `signal` to nothing runs to its end. Data is changed only by what a handler returns, at its end,
   so work that stopped part-way has changed nothing; and a handler that does reach its end has its change made even
   if whoever asked has gone, because the work was done and the data should say so. A handler that throws because its
   `signal` aborted has stopped, and is reported as that and not as a failure.
14. **What a state starts, follows and loads is declared, and which of them are live follows from its data.**
    These three are standing: each goes on for as long as the data says so. Nothing is started, followed or read
    by hand. A state declares each, and each says which fields of the data it
    depends on, in one of two ways. With `from`, there is one, and it reads the fields named: it is asked again when
    one of them changes. With `each`, there is one for each key of the field named, or each item where the field is
    a list: a key that appears starts one, and a key that goes stops it. What is followed or loaded may say both,
    `each: 'openDiffs', from: ['statusRev']`: one for each key, and every one asked again when a field in `from`
    changes, the one before for that key stopped. A key that appears or goes starts or stops its own alone, whatever
    `from` did in the same step: one that appears as a field changes is asked once, and one that goes is not asked.
    `args` is given the key and then the fields named, `(path, { statusRev }) => …`, and the key alone where it has
    no `from`. That goes by whether `from` is there and not by what is in it, in the types as in the kernel: one
    written with `from: []` is given the key and then an empty object, as a single one written with `from: []` is
    given an empty object and asked once. The type of the `from` written is what types `args`: a `from` of
    `undefined` is no `from`, so the key alone, and one that may be `undefined` gives fields that may be `undefined`,
    which is what the kernel calls it with either way. Options held in a constant are taken as they are typed,
    whichever of them that type leaves out. Whether an entry is one or one for each key is what it is, so `each` is a field's name or is not there, and one
    that may be either by a value is refused where it is written. It may return nothing for a key, as it may for one alone, and that key is
    then not read until there is something to ask for: what was read or followed for it is given up, and it is asked
    again when a field it names changes. An `args` that throws is reported, and has seen the values it threw for: it
    is not called for them again at some later look, and what it had live goes on as it was, since what it threw is
    the state's own defect and not a reason to drop what is already there. The field its keys come from is not among the fields it names: each key would
    give up and ask again whenever another came or went, so that is refused where the definition is written and
    where it starts. One refused for leading round to itself has seen the values it was refused for, and is not
    asked again for them at some later look. What a state starts is given
    its data once, so it has no `from`.

    ```ts
    starts:  (start)  => ({ thread: start(thread(inference), { each: 'titles', given: (threadId) => ({ threadId }) }) }),
    follows: (follow) => ({ detail: follow('threads', 'detail', { from: ['id'], args: ({ id }) => ({ id }), updated: (update) => … }) }),
    loads:   (load)   => ({ diff:   load('code', 'commit.GET_GIT_DIFF', { from: ['selectedGitFile'], args: ({ selectedGitFile }) => selectedGitFile, done: (outcome) => … }) }),
    ```

    Once a step has handled everything sent in it, the kernel makes what is live match. **So changing data is how
    these start and stop**, and there is nothing to forget: opening a thread is adding its title, following another
    thread's detail is setting `id`, and reading the diff of another file is selecting it. A change that starts something has what every change has: it is one step with the answer it
    came with, it can be checked and refused where it is made, and after an `await` it is made against the data as it
    is then. What is live cannot disagree with the data, because it follows from it.

    **A field is named, not worked out.** What an entry depends on is looked at again only when a field it names
    changes, which the kernel already knows, so it costs nothing while anything else changes. A single one is given
    only the fields it named, so reading one it did not name does not compile. Nothing is run to find out, so nothing
    can throw. And the graph says what depends on what: a thread for each key of `titles`, the status from `revision`.
    A set that is part of another is a field of its own.

    Each of the three is written as a function of the helper its entries are made with. That is what gives a handler
    inside an entry the types of the state it is declared in.

    A handler reaches a state that was started with `child('draft')` or `child('thread', threadId)`, typed from the
    declaration, and only from where the state that starts it is the case.

    **Which states run depends on the data a step leaves, not on the way it got there.** The match is made once, when
    the step has handled everything, and not in between. A key taken out and put back within a step is a key that
    stayed, whether one handler did both or two did one each, and its state is untouched. A key put in and taken out
    starts nothing. What is sent within the step to a state that is not running waits for the match: if the step
    starts that state, it is delivered then, so a handler can add an item and tell it something in one breath; if it
    does not, it reached nothing, as it would have at any other time.

    **From outside a handler** a started state is reached the same way, `system.child(handle, 'thread', threadId)`,
    typed from what its starter declares. That is what a component uses. Such a handle is a name: its state runs
    only while its starter is the case and its key is there, so what is read through it is nothing until then.

    **A started state is given its data once, as it starts.** The fields it marks `given` in its own data are what
    its starter has to give, from the key and the starter's data, and leaving one out does not compile. It is not
    given again when the starter's data changes: a fact is kept by one state, and whatever needs it there asks.

    **A started state tells only its starter**, with `report(event)`, as only whoever asked hears an ask's progress.
    It arrives as an event like any other, with `from` saying which one told it.

    **A view delivers to a handler**, `updated`, which returns what happens next as every handler does, so data still
    changes only by what a handler returns. With `from`, where `args` returns `null`, `undefined`, or `false`, nothing
    is followed (stopping any active view until a named field changes again).

    **An ask that is loaded is a read.** With `from`, it is asked for what `args` makes of the fields it names, and
    asked again when one of them changes, the one before cancelled. Where `args` gives nothing, nothing is asked. A
    field that only counts has it asked again. With `every` (a finite number of milliseconds `>= 1`, or
    `{ ms, first?: 'immediately' | 'after' }`; values `< 1`, `NaN`, non-finite, or invalid `first` are refused on
    start), a read polls on `clock` without overlapping: once a read settles (whether `ok`, refused, failed,
    unavailable, or even if `done` throws), and that load entry is still active after the step commits, the next read is
    scheduled via `clock.after(ms, ...)` with fresh `args` (if no `clock` was given, a defect is reported, as with
    `arms`). Passing `first: 'after'` skips the initial fetch on entry or new `each` key and waits `ms` before the first
    poll (while a `from` change cancels the waiting timer and asks immediately). Waiting between polls does not block
    `sys.idle()`, and any `from` change, removed `each` key, state exit, or `stop()` cancels pending poll timers
    cleanly. With `each`,
    one is asked for each key of a field, and what it found stays (each key polling independently when `every` is set).
    With both, each key's is asked again when a field in `from` changes, and what the one before finds is not heard:
    the app's commit surface reads a diff for each file open and all of them again when the repository changes, which
    without this is a write called by hand for each key from every handler that knows the repository changed. How one
    finishes goes to `done`, and what it says before that to `progress`, as a list at most once a frame.

    **A write is not standing, and is not declared as if it were.** The three above go on for as long as the data
    says so. A write is fired once, because a handler said so, and nothing in the data stands for it. So it is
    declared apart, under `calls`, in three cardinalities (`single`, `each`, `many`), with an optional typed input
    (`{ single: In }`, `{ each: In }`, `{ many: In }`), and fired with a verb, as a state tells or broadcasts:

    ```ts
    calls: ({ single, each, many }) => ({
      stage:  each('code', 'commit.STAGE_FILES', { args: (path) => ({ paths: [path] }), done: (outcome, { key }) => … }),
      push:   single('code', 'commit.PUBLISH_BRANCH', { progress: (updates) => …, done: (outcome) => … }),
      revert: many('code', 'commit.REVERT_FILES', { done: (outcome, { input }) => … }),
    }),
    on: {
      'commit.STAGE_FILE':   ({ path }, { call }) => { call('stage', path) },
      'commit.REVERT_FILES': ({ paths }, { call }) => { call('revert', { paths }) },
      'commit.STOP_PUSH':    (_, { cancel }) => { cancel('push') },
    },
    ```

    It is fired when the step commits, with the data as the handler left it (and its frozen `input`, if declared, which
    is also passed as `scope.input` to `progress` and `done` and never logged in `StepLog`). When an ask accepts `{}` —
    or, for `{ single: In }` / `{ many: In }`, when `Read<In>` is a plain object assignable to the ask's args — `args` may
    be omitted. For `single` and `each`, one that is already in flight (or in flight for that key) is deduplicated and not
    started twice; for `many`, every call starts a new ask tracked under a kernel-assigned monotonic id. `cancel`
    cancels the in-flight call (or all in-flight calls for `many`): the one answering is told, and `done` is not called.
    Leaving the state that declares it cancels all of its in-flight calls.

    **Which writes are in flight is the kernel's to keep**, and is read beside `at` and `data`, as `pending`:
    `pending.push` (`boolean`) for `single`, `pending.stage[path]` (`Readonly<Record<string, true>>`) for `each`, and
    `pending.revert` (`number` in-flight count) for `many`. Nothing else writes it. So the kernel
    never changes a state's data, the record has one writer, and a state that is restored reads again and does not
    write again, since what is pending is not data. There is no id for an ask, no list of what is in flight kept
    by hand, and no event for how one finished.

    **Imperative timers follow the same split under `arms`.** The words are one family: a timer is declared under
    `arms`, armed with `arm`, cleared with `disarm`, read on `armed`, and logged as `arm`, `disarm` and `expired`. A
    state declares them in `Shape.arms` (`'single'`, `'each'`, `{ single: 'at arm' }`, `{ each: 'at arm' }`) and builds them
    in `arms: ({ single, each }) => ({ ... })`, each from one labelled object: `single({ after: 100, expired, whenArmed })`.
    `after` is how long it runs (overridable per `arm`), and is left out of a timer declared `'at arm'`, whose every
    `arm` gives the duration; `whenArmed` is `'restart'` (debounce, the default) or `'ignore'` (throttle); `expired` is the
    handler for its expiring (omitted for pure-TTL flags). A misspelled option does not compile. Handlers arm and disarm them transactionally
    with `arm(name, ...)` and `disarm(name, key?)` (payload-free: domain state stays in `data`; omitting `key` on `each`
    clears every active key). Which timers are armed lives on `armed` beside `at`, `data`, and `pending` (`boolean`
    for `single`, `Readonly<Record<string, true>>` for `each`), disarms automatically when the declaring state exits, and
    never blocks `sys.idle()`.

    **A name under `calls` or `arms` stands for one thing.** `pending` and `armed` have one entry for a name,
    whichever state declares it. So a name has one kind across a definition, and a state does not declare again a
    name a state around it declares: the two could be under way at once, and the entry would say one while `cancel`
    or `disarm` ended the other. Both are refused where the definition is written and where it is started. States
    beside each other may share a name, since they are never active together. The graph reads the same rule: an `arm`
    reaches the timer its own state or the nearest state around it declares.

    **What can happen is one analysis, and what cannot is said by its cause.** A state that can be the case lets
    the handlers written in it run: its `on`, `internal` and `answers`, its `run` and `setup`, what its calls,
    reads and views come back to, and its `failed` where it has a `run` or a `setup` to fail. A handler that can
    run can enter the states it moves to, with each state around them and what the target starts at, and arm the
    timers it arms. A timer that can be armed lets its `expired` run. It begins with the state everything is in and what
    that starts at, and takes the least of what follows; whether anyone sends an event is not asked. What it never
    gets to is dead: a state never entered, a timer nothing arms. So a state entered only from a handler that cannot
    run is never entered, and a timer armed only there is not armed.

    Each dead thing is said once. A cause is one nothing dead leads to, or only what it leads to itself, and it is
    said with what is dead because of it: `dead is never entered, so nothing arms keepalive; nothing enters
    dead.sub`, `nothing arms first, so nothing arms second`, `nothing arms poll except its own expiry`. Of a circle the
    first declared speaks, with what leads back to it. What two causes each lead to is said by the first. A timer
    declared in a state never entered is not named: the state says it.

    **Work that goes on for a state that was left is said.** A state's `run` waits through its scope (`ask`, `sleep`,
    `outside`) and is ended there with its state. An `await` of anything else (including `for await`) goes on when what
    it waited for ends, whether or not the state was left. What it then says through its scope's action/wait members
    does nothing (passing read-only members like `signal`, `data`, `now`, `snapshot`, `read`, or `child` to an outside
    call still runs) and what it returns is dropped, so only what it does for its effect is done: a call whose value is
    dropped, or something outside it written to (assignment, `delete`, `++`/`--`). That is said with the first such
    thing and the fix, `work in loading awaits client.loadedPacks() outside its scope, and goes on to notify.done():
    wait for it with outside((signal) => ...)`, unless the work first unconditionally awaits a wait of its scope, is left by an `if`
    checking `signal.aborted` in the right polarity or `signal.throwIfAborted()`, or ends. A `try/catch`, `.catch(...)`,
    2-arg `.then(ok, err)`, or `Promise.allSettled([...])` over a scope wait that can swallow `Cancelled` and go on to an
    effect is said with `: rethrow a Cancelled` (a handler that checks `err instanceof Cancelled` — including aliased
    imports — or `signal.aborted` and throws or returns `Promise.reject(...)` on every cancel path is not flagged;
    `Promise.any` over scope waits rejects with `AggregateError` rather than `Cancelled`, so in a `catch` only
    `signal.aborted` or leaving guards it). What counts as the scope's own wait is one of the three waits, a call
    handed the scope or one of its waits, a `const` bound to one, a non-empty `Promise.all` / `Promise.race` /
    `Promise.any` over only scope waits, a ternary whose branches are both scope waits, or one followed by `.finally`
    or 1-arg `.then` (or `.catch` / 2-arg `.then` that rethrows on cancel) whose callbacks return no promise or return
    only scope waits / `Promise.reject(...)`. What the
    work does in a `finally` is what it does as it ends, and is not said. A function inside the work has its own
    awaits, and one the work calls is not read, so this finds what is written in the `run` and no more. An ask's
    handler is not read for it: its state is still the case when whoever asked has gone, and what it goes on to do
    then, such as telling of a write it made, is its own to do.

    Where a handler goes is read off TypeScript's declared types (`src/graph/declared.ts`). Each value a handler
    returns is read for itself, through `?:`, `||`, `??`, `&&`, brackets, `satisfies` and `as const`, at each place
    a handler is written (what a state takes and answers, its `run` and `failed`, what a call, a read and a view
    come back to, a timer's `expired`), and so is each value an `initial` gives and each name `arm` is given. A name
    is read by the type it was declared with, not the one it is narrowed to where it is read; a property by the type
    each thing it is read off declares for it (its index signature where it declares none); anything else by the
    type TypeScript gives it there, awaited. Where a value is written out, it is read as written, which says no more
    than its type and often less: a literal, an object literal's `at` (the last one written, and what a spread or a
    key worked out after it may put there, or with none of its own what `__proto__:` gives it), a `const` given a
    value here that nothing can write after (and beside its type, where something may), what a cast is given before
    what it is said to be, a property of an object literal nothing can write, and what a helper written in source
    returns (beside what its declared return type says, so a value its type leaves out is still read). A `const`
    literal is read as written only where nothing can write it (`src/graph/literal.ts`): every name for it in its
    file is a read, or goes only to the kernel (spread into a definition, given as a table's options, returned by a
    handler, though not inside an `Object.freeze` there, under a symbol, or in or under an object given a prototype,
    where it is not frozen, nor where what it is given itself is left so) or into another `const` that does, and it
    is not exported unless every object in it is frozen; any other use may hand it to code that writes it, and what
    it holds is then what its type says. A spread is read where it resolves to such a literal, and is otherwise
    unread. A type is not read as saying more than it does: a result typed `void`, one whose `at` is optional or
    only an index signature's (`at?: never` included), and one with no `at`, may carry any, so each is unknown, and
    an `at` its type requires (`at: undefined` where it stays) is read off it; what `Object.assign` makes is read
    source by source, and a merge of type parameters (`merge(a, b): A & B`) only where each says which `at`. Answers
    move only as an `answered(answer, next)`, whose `next` is read as any result is (`answered(answer)` with a single
    non-spread argument explicitly declares no move); an answer of a type
    `answered(...)` is assignable to (`unknown`, `object`, `{}`, a record, `Json`, `{ answer: string }`) is read by
    the `next` it declares, and is unknown where it declares none; one written out is no answer. A definition held
    in a name is not read where it is written, and each handler its type names, and each event, ask and timer it may
    hear, is unknown. Where a value cannot be read, the finding names it, its type and one fix (`the at of r is
    string; annotate r with the state names, or add as const where it is given one`). Under `strict: true` (or
    `--strict`), a value made, where it is written, from one declared without a value TypeScript checked (`declare`,
    a declaration file outside the default library and this package) is not relied on, and is read as unknown with a
    finding naming that declaration (`uncheckedIn`, `src/graph/declared.ts`).
    **What static graph analysis assumes and proves:** Each `GraphFinding` carries `kind: 'defect' | 'uncertain' | 'advisory'`,
    separating proven defects (dead state or timer, unhandled event or ask, unowned `await` or swallowed `Cancelled` in
    `run`), static-analysis uncertainty, and non-blocking architectural nudges (clusters of 3+ pure pass-through `on` /
    `answers` handlers on one state forwarding to the same `child(...)` slot, and single handlers cancelling 3+ distinct
    statically named calls; `src/graph/nudges.ts`); `StateGraph` also exposes structured `unknown` entries (`{ from, on }`) and
    declared `initials` per compound state (`''` for the root, or `'any'` when dynamic). `findings: none` means neither
    a defect, an uncertainty finding, nor an advisory nudge was reported — not that every path is dynamically reachable. The analysis
    over-approximates by assuming any declared event can arrive while a state is active, every `load`, `call`, and
    `run` can succeed or fail (`failed` runs in states with `run` or `setup`), any **armed** timer can expire, and data
    guards can branch either way. `complete: true` on a `StateGraph` says every move, initial, arm and start the graph
    names covers what the kernel can do as far as TypeScript's static types are right at run time. What makes one
    wrong (a cast that lies, `any`, `eval`, a Proxy that lies, a write that contradicts the type, through a wider name
    or not, a getter that writes, a `__proto__` whose value contradicts the type, and TypeScript's own holes, which `docs/design.md` lists) is
    outside what the static reading is held to; `createInspector({ graphs })` and `defectGuard`
    catch a move, a placement or an armed timer it makes that the graph does not name whenever a run goes through it
    (a graph's `arms` lists only the timers it says can be armed). The oracle (`checks/graph-oracle-check.mts`) holds
    the honest grammar to the kernel statically and the whole grammar to the inspector at run time, and lists no class
    known to fail. On the
    CLI, default mode prints graphs and exits 0; `--check` exits 1 on any `'defect'` finding (while files with only
    `'uncertain'` or `'advisory'` findings, skipped definitions, or no state definitions still exit 0); `--strict` enables `strict: true`
    and exits 1 on any blocking finding (`'defect'` or `'uncertain'`; `'advisory'` findings are non-blocking), any incomplete graph, any skipped definition (`@ts-ignore`
    / `@ts-expect-error`), or any file yielding no state definitions (default mode and `--check` warn on `stderr` and
    exit 0 for empty or skipped-only files); `--json` emits `{ version: 1, files: [{ file, graphs }] }` JSON on
    `stdout` for a run that read its files (keeping warnings and, on a failing `--check` or `--strict` exit, a
    one-line failure summary on `stderr`), and nothing on `stdout` for one that could not, which says why on `stderr`
    and exits 1: a path named that is not there, is a directory, cannot be read, or is not a file TypeScript reads as
    source under the compiler options is a run that could not, since read as a file with no states it would pass for
    one. A source file that declares no states was read, and is in the envelope with `graphs: []`.
    A state is entered at what it starts at once, however often it is entered, so a state that starts at itself is
    read to an end. One that is live only as the state around another has not been entered itself, and is entered at
    what it starts at when it is.
    What the graph cannot read is what it may do, where it is, and no rule is turned off for it. A handler not
    written in the definition may arm any timer its own state or a state around it declares, and so may an `arm` of a
    name that is not known, an `arm` or a scope handed to other code, and the rest of a scope taken apart. A handler
    that returns `any`, is not one function, is written as anything but a function or the name of one, is named by
    something whose type may say less than it returns (a `const` given a type, a function declared without its
    body), is under a name worked out, or moves to a state that is not known, may enter any state; an `initial` that
    is not one name enters each it may be. A table of handlers not written out, what a read, a view or a call hears
    with where its options are not all read, and a declaration made by anything but what its table is handed (`single`,
    `load`, `follow`), may do both. A state, or part of one, that could not be read may hold anything a state holds,
    in it and inside it, and a definition that could not be read may do anything. Each does so only once it can run:
    what is unread in a state never entered hides nothing, and the unread `expired` of a timer hides nothing until the
    timer is armed. What is written in a timer's entry that is not read is that timer's `expired` too: what it arms is
    armed once that timer is, and not because its state is the case. What is written among a state's timers and is
    the entry of no one of them (a table that is not an arrow returning its entries written out, what is spread into
    one, an entry under a name worked out) is the `expired` of one of them, whichever: it runs once any timer the
    state declares is armed. That is more than is so, and hides nothing that is not so.

    `undefined` written where a handler or a table goes is nothing written there, and leaves nothing unread. A
    method declared with no body yet is a handler not read. A handler whose moves are not known is not listed as
    changing data only. The analysis reads any file TypeScript can parse to an end: a shape that holds itself is
    read once, and one whose type never ends sixty-four states deep.

    Both are beside a state that asks from its `run`, not in place of it. A state is for something the surface is
    *in*, where what it takes changes, as `searching` is.

    **Nothing depends on itself in a circle.** This holds for a view and for an ask alike: what one delivers, or how
    one ended, may not change a field it is itself asked from. Between views, one view may lead another: a list delivers, an
    item is chosen, and a detail is asked for that item. What may not happen is that the detail's delivery changes
    what the list is asked for. It would be followed again, deliver again and lead back, each round a read of the
    database, and nothing bounds that across steps. Each followed view remembers which deliveries led to it being
    asked what it is, and where a delivery would change what one of those is asked for, or the view itself, the
    kernel refuses the following again and reports it. The handler's change to data is made; the view goes on being
    asked what it was. A circle that would have settled after a round is refused as well: that it happens to settle
    is not something to rest on. Each of many is one of these by its key. Where how one key's ended changes a field
    they are all asked from, that key's own is refused and the others are asked again, as one leading another; how
    one of those ends may then lead to neither itself nor the first, so it comes to rest within as many rounds as
    there are keys.

### Communication

| Verb | From | To | Waits |
|---|---|---|---|
| `raise(event)` | A state | Itself: an event only it raises, or one others may send it too | No |
| `tell(name, event)` | Anywhere | A backend system, by name | No |
| `tell({ surface }, event)` | A state in a window | Another surface in that window | No |
| `ask(name, ask, args, progress?)` | A state's `run`, or an ask's handler | A backend system, by name | One answer, refusal or failure |
| `progress(update)` | An ask's handler | Whoever asked, and only them, as a list at most once a frame | No |
| `broadcast(name, event)` | The backend | That surface in every window | No |
| `report(event)` | A state that was started | The state that started it, and only that one | No |

Names are typed by one declaration of what can be reached, which a pack's generated facade would supply. A state also declares the
states it starts, and reaches each through `child`: rule 14.

**Who may send a state what.** A state is declared with the events others may send it, and takes them under `on`.
The events it raises as its own work goes on, a result found or a piece arrived, are declared apart, in its
shape as `internal`, and taken under `internal`. Nothing outside a state reaches those: what is told, broadcast or
sent to it from outside is looked for under `on` alone, and one that only the state raises is ignored and
said to be. `raise` takes both, so a state may raise what others may send it. This is the app's own split of a
contract into `incoming` and `internal`.

**A write is told when losing it does not matter, and asked when it does.** There is no third way to make one. A
`tell` is heard by whatever is running to hear it, and what goes wrong in handling it is reported there and nowhere
else: that is right for word that something happened, which whoever missed it will find out another way. A write
that has to be made is asked, by something that owns the asking and awaits it, so that one made of nothing running
comes back `unavailable` and one that fails comes back saying so. "A write that matters, which nobody waits for" is
not a kind of write to provide for. It is a write whose failure goes nowhere.

On `97ee092630`, 2026-11-22, by text search outside specs, the app tells a system from code that is not a machine in
these places, and each is to be said to be one or the other as its feature is ported:

| Where | Tells | What it is |
|---|---|---|
| Flow actions that read a model's stream (`claude-code`, `codex`) | 9, each `TRIGGER_BRAIN_EVENT` to the brain | A flow's event. Losing one is a flow that does not run, so these are asks |
| Flow actions when a turn ends or is taken back | 3, each `CHECK_FOR_EXTERNAL_CHANGES` to the code system | Word that something may have changed. A tell |
| Step runtimes (`schedule`, `fire`) | 2 | To be read |
| Components (`.vue`) | 12, in 8 files | A component sends to its own state and to nothing else ([What a component reads](#what-a-component-reads)), so each goes through the surface |
| The code system's helpers (`terminal.ts`, `commit.ts`, `terminal-pool.ts`) | 6 | Part of their feature's port |

A surface is told by another surface in its window with `tell({ surface: 'detail' }, event)`, typed by the events
that surface is declared with. It is named as a surface because a feature's backend system and its surface are
called the same: a name alone is the backend system. From the backend a surface is not told but broadcast to, since
there is one of it in every window, and telling one from there is reported.

### Collections that grow

A value is replaced and never mutated, so appending to a list copies it. One change per item is then quadratic, and
streamed search results and streamed message text are where the app does exactly that. Three rules settle it:

1. **Progress arrives as a list, at most once a frame.** However fast a handler calls `progress`, whoever asked hears
   what was made since it last heard, in one call. A window's frame is `requestAnimationFrame`; elsewhere it is a turn
   of the event loop. What was gathered is handed over before the answer, so the answer is never ahead of its progress.
   **A hidden window's frame is a turn too.** A browser gives a hidden window no frames, so progress gathered for the
   next one would wait, and grow, until the window was shown. A hidden window paints nothing and has no reason to wait
   for a paint; and what was already waiting for one when the window was hidden is handed over then
   (`src/window-frame.ts`).
   **The sender gathers as well, one hop earlier.** What a backend sends a window within one turn should cross the
   socket as one frame, not one per item. In the app that is spankyed/apack#592, made at the socket under tRPC so it
   holds for every message whatever sent it; the kernel's link sits on it and has nothing of its own to add. Its one rule is that whatever reads that socket splits
   frames; the renderer and the testing client do, and a third reader would fail whenever two messages shared a turn.
   **Only progress waits, and it never waits behind anything.** Events, tells, asks and answers are handled as they
   arrive, as they always were. Whatever else arrives for a system hands over the progress gathered there first: a
   broadcast, an answer, something the user does. So progress is merged only with progress that came straight after
   it, and what a state hears, it hears in the order it was sent, whatever kind of message each was. Without this a
   broadcast sent after a piece of text was heard before it, by up to a frame.
   **What it costs.** Progress is heard up to one frame late, about 17 ms in a showing window. That is nothing for
   text and results, and wrong for something that must be acted on at once and one at a time: that is an event, not
   progress. There is no switch to turn gathering off; one would bring the quadratic cost back wherever it was used.
   A check that sends progress has to let a frame come, or send something after it, before it reads the result.
2. **One change per batch.** `(d) => { d.searchResults.push(...results) }` copies the list once for the whole batch.
   Nothing reads a state faster than a frame, so nothing is lost.
3. **A large collection belongs in a view.** State data is what a surface is working with, not a store. The kernel
   reports a field that passes 10,000 items, by name, so that it shows up as a finding and not as slowness.

Text needs nothing: the engine joins strings without copying them, and 100,000 appended pieces cost a quarter of a second.

`measure/append-cost.mts`, 2026-11-21, Node 24.16.0 through `tsx`, on a machine that was not held quiet, so the ratios are the
finding and the figures are not: appending 100,000 results one change each took 21.6 s, and 0.26 s at 100 per change.
Streamed through an ask from a backend to a window, 100,000 results arrived as 199 changes in 0.12 s, with the size
report raised once.

### What a component reads

A component is handed **the state's own values, a field at a time**. `mirror` holds each field of a state's data as
the very object the state holds, never a copy and never made reactive, and writes a field when the state replaces
it. Whatever read that field runs again.

```ts
const threads = mirror(system, handle)
threads.value.at                              // read again when it moves
threads.value.data.messages                   // read again when the state replaces `messages`
```

That is safe to hand out because the kernel freezes what a state holds, all the way down (rule 7). An object a
component reads is found by `includes`, can be cloned, is the same one when it is sent back, and throws if it is
written to. What is not plain data, a class instance or a component, is handed over as it is.

**What a reader is promised is that it runs at least when what it read changed.** It also runs for any other change
inside a field it read: two components that read different keys of one record both render when one key changes. A
render that finds nothing different costs the render and not the page. Where that is too much there are two ways to
be exact, and neither wraps a value:

- **One of many is a state of its own** (`starts`, rule 14), with a mirror of its own. A change in one card renders
  that card, however many there are.
- **`computed(() => threads.data.messages[id])`** gives the same object for as long as that list is not replaced,
  since the kernel makes a new object only for what a change touched, and a computed does not pass on a value that
  came out the same.

What a state has pending (`pending`) is the kernel's own record and holds only whether each call is in flight, so it is kept
to the key: a spinner on one file renders again for that file.

One of many is read through the handle of a state the first one starts. It reads as nothing while it is not
running, and whatever read it runs again when it starts and when it stops. Which there are is the starter's field,
read like any other:

```ts
const thread = mirror(system, system.child(handle, 'thread', threadId))
thread.value?.data.messages                   // nothing until that thread runs
```

A component does not call `mirror`. It calls `useState`:

```vue
<script setup lang="ts">
const { state: threads, send, child } = useState('threads')                  // a state the window runs, by name
const { state: thread } = useState(() => child('thread', props.threadId))   // one of many, following the prop
</script>

<template>
  <h1>{{ threads.data.titles[id] }}</h1>                    <!-- renders again when a title changes -->
  <p v-if="within(threads, 'thread')">{{ threads.data.threadId }}</p>
  <p v-if="thread">{{ thread.data.messages.length }}</p>   <!-- nothing while that thread is not running -->
  <button @click="send({ type: 'OPEN_THREAD', threadId })">Open</button>
</template>
```

`useState` gives a ref and what to send with, as an object to take apart by name. That is how Vue's own guidance
has a composable return, and how VueUse, TanStack Query and XState's binding do: a ref that a component's setup holds
by name is read in its template without `.value`. In the script it is `threads.value`, and leaving that out does not
compile.

What it is built to get right is where bindings to a renderer usually go wrong:

- **A state is mirrored once, however many components read it**, from the first reader to the last, and a state
  nobody reads is not mirrored at all. The system is listened to once. So a step costs a lookup for each state it
  changed and a write for each field it replaced, and nothing for each component. Nothing is copied, when the first
  reader arrives or after.
- **No component sees one state ahead of another.** A step tells its subscribers once, when it has committed, and
  every mirror is written then, before Vue renders anything. A component reading two states renders once for a step
  that changed both, with both as that step left them.
- **A component whose state has gone does not render with nothing.** A list renders from its starter's field, and
  Vue renders a parent before its children, so a card that was removed is taken off the page by the list and its own
  component is not run again. One that can be shown alone has to say what it shows when its state is not running:
  the type of what it reads includes nothing. A top-level state read by name (`useState(name)`) is typed as never
  nothing, so each `useState(name)` binding in `src/vue.ts` retains its own last committed snapshot when the host stops
  it synchronously before Vue unmounts its components (until a new state starts under the same ref) — synchronous
  watchers, computeds, renders, and unmount hooks never crash on `undefined`, and newly mounted callers while stopped
  never inherit another component's pre-stop snapshot.
- **A handle may follow a prop.** Given as a function, it is read again when what it reads changes, and the mirror
  is swapped before anything reads through it, the new one taken before the old one is let go.
- **Nothing is left behind.** A component that goes takes its reading with it, and the last reader of a state takes
  the mirror.
- **A component reads and sends, and does not ask.** An ask is work, and work has an owner (rule 13), which a
  component is not. What a component needs done it sends to a state, whose `run` does it.

This is the binding the app has on XState (`@apackdev/sdk`'s `useState`), with the same things promised, so a
component written against it today is not written again when the kernel under it changes.

Two things it costs, neither of which anything catches:

- **It is coarse unless asked.** What is easy to write in a template, `threads.data.titles[id]`, renders for a change
  to any title. Being exact takes knowing to reach for a computed.
- **A value kept is a value as it was.** `const items = threads.value.data.items` in a component's setup is that
  list as it stood, for good: a field is replaced, never written into. It is whole and never half-changed, and it
  does not follow.

### Following a view

Data a window shows from the database stays a view. A component reads one with `useView`, unchanged: it has nothing to
do with states. A surface that has to follow one from its machine declares it under `follows` (rule 14), which is what
`fromView` becomes:

```ts
detail: {
  data: { id: given, detail: given },

  follows: (follow) => ({
    detail: follow('threads', 'detail', {
      from: ['id'],
      args: ({ id }) => ({ id }),
      updated: (update) => (update.ok ? { data: { detail: update.value } } : { data: { problem: update.failure.message } }),
    }),
  }),
}
```

A view belongs to the state that declares it and ends when that state does. One per open tab is one for each item of
the list of open tabs: opening or closing a tab is a change to that list, and nothing else.

On `375e00a563`, 2026-11-21, by text search: `useView` has 26 call sites and `fromView` nine, eight of them in the
threads surface, which spawns and stops each view's actor itself in about a dozen places.

### Systems and steps

States run in a system. The backend is one system and each window is another, joined by a link. Within a system, one
message from outside and everything it causes among the states is one **step**: nothing leaves the system (an answer,
progress, a broadcast, word to a subscriber) until the step commits. This is what lets separate states stand in for
parallel regions: an observer never sees them disagree. The same idea is SCXML's macrostep, a Redux dispatch, a signals
batch, and this repo's own `transact` followed by `watch`.

A tell to a state in the same system is therefore handled in the step it was told in, and one that leaves the system
arrives after the commit. That is the line others draw between an event handled in the transaction that raised it and
one put in an outbox for another store: a database's triggers and its replication, a domain event and an integration
event, a Convex mutation called and one scheduled. It is drawn at the system because a system is one database with
one writer; actors that share nothing draw it at each actor, and pay for it in messages that can be lost between
them. What follows from it is said where it applies: a step is cut short after ten thousand things
([Not built](#not-built), a bound across steps), a send that leaves is written so that it shows, and a step is not
all of its handlers or none: each handler's rows and change are kept or not on their own.

What arrives from outside for something a state holds (a view's update, how a read or a write ended, its progress, a
timer's expiry) is asked one question as its turn comes, before a step opens: does the state still hold the very one
this belongs to? If it does not, because the state left, stopped following or awaiting it, cancelled or disarmed it,
or began it again under the same name, it is dropped there: no step, no log, nothing against the limit. These four
only ever arrive from outside a step, never from a handler within one, so that one place is the only place the
question is asked. It is asked of these four and of nothing else: the answer to an ask already given up, and how
work ended in a state that has since been left, are still taken in a step that does nothing.

### Rows

**A step covers what a state holds. On the backend that is the small part.** What the backend holds for good is rows
in the database, and a handler writes them as it runs, through its repository. Left outside the step, every rule
above about a change being whole would hold for a state's data and for none of its rows: a handler that writes two
rows and throws on the third leaves two, an ask refused after a write has written, and a window is told of a change
before its views show it.

**The rule, in one sentence: what a handler wrote is kept exactly when what it did was made, with the data it
changed, and nobody hears of either before both are kept, a window not before its views show them.**

#### Where the app writes

Read from each file's syntax tree on `97ee092630`, 2026-11-21, by `surveys/writes-survey.mts` and, for the second
table, `surveys/writes-shape.mts`. A call counts when it names a write the file imported from EARS, or a method of
a repository's `…Commands`:

| Where | Write calls | Files |
|---|---|---|
| A pack's repository, where its commands are defined | 136 | 8 |
| A backend system and its helpers | 155 | 20 |
| The SDK's repositories | 41 | 2 |
| A flow action | 31 | 15 |
| The SDK's content appliers and writers | 12 | 3 |
| Everything else: content writers, two step runtimes, the host's app state, the database console | 11 | 6 |

No surface writes. The host's stores (settings, secrets, the run history) write through an engine they are handed
and are not counted. Outside the repositories, 136 functions in the built-in pack write, in 192 calls:

| | Backend systems | Flow actions | Other |
|---|---|---|---|
| Functions that write | 111 | 19 | 6 |
| Of those, one write | 93 | 13 | 5 |
| Several writes | 18 | 6 | 1 |
| Several writes, all in one `transact` | 1 | 0 | 0 |
| Functions that write after an `await` | 12, in 14 writes | 7, in 13 writes | 0 |
| Functions that send a message and then write | 1 | 0 | 0 |

- **Most of it is already the shape a step wants.** 165 of the 192 writes are made before the function has waited
  for anything. One command is one unit already: a repository wraps its own in `transact`.
- **What is torn is the handler, not the command.** 25 functions make several writes and one makes them as a unit.
  `FORK_THREAD` makes five, `UPDATE_NOTE` four. Each leaves part of itself on a path that throws.
- **Only 27 writes sit next to something outside**, a file, a session, a model. That is the part no transaction
  can cover, and it is a seventh of the writes.

#### How it is joined

The kernel is given the database's `transact`, and on a backend that runs views for its windows, views that can
say when each has been handed what was kept: a `ViewHost` whose views are each a `Following` with `caughtUp`, which
on elmdb is a watch's own `Watching.caughtUp({ soon: true })`:

```ts
system({ side: 'backend', transact: engine.transact, views })
```

The engine's `transact` runs a function as one unit, kept when it returns and undone when it throws. One inside
another joins it, as a savepoint, and is undone alone when it throws. It takes the writer at the first write, and a
unit that wrote nothing commits nothing. The kernel runs a step in one `transact` and each thing the step handles in
one inside it, and a repository's command, which is a `transact` of its own, joins whichever it is called in.

#### What holds

1. **A handler writes as it does now**, with its repository's commands, and reads its own writes back. The 184
   calls to a command stay as they are.
2. **A handler that changes nothing has written nothing, and said nothing.** One that threw, refused, or returned
   a change that could not be made has its rows taken back, its commands' included, and the rows of everything
   else in the step are kept. What it said goes with its rows: what it told, raised, asked, had made or
   dropped, broadcast and reported as progress, with or without a database behind the system. An ask among it is
   ended, since nothing will now answer it. Whoever asked the handler is still told that it failed: that is the
   kernel's word and not the handler's, and so is the trace. What a handler said before it waited was said in the
   step that took it, which was made, and stands as its rows do (rule 5). A mutation that throws has scheduled
   nothing in Convex, an `update` that throws has returned no command in Elm, and a transaction rolled back has
   written nothing to its outbox. The other way is Erlang's, where a message is sent as it is sent (set
   aside 2026-11-23): there a process that crashes dies and whoever watches it is told, and here the state goes
   on, so whoever was told would have no way to learn that what it heard of was never made. A step is not refused whole: one handler in it can fail while the others stand, as with data. *Everything*
   a step handles is a handler here: an event, an ask, the change that comes with an answer, where work goes when
   it fails, what a state hears from a view or from an ask it made. Whether one was made is what handling it
   returns, so a path that does not say does not compile. The 24 torn handlers are whole without being touched.
3. **A handler's rows stand on their own.** A link is written to entities that are there: one to an entity a later
   handler in the step creates is refused where it is written, and fails its handler alone. This is the rule a
   handler's data keeps, and SQL's default: a constraint is checked at the statement that wrote the row, and
   deferring it to the commit is what a schema asks for. elmdb left this one check to a unit's commit, where a link
   to nothing lost the whole step. spankyed/elmdb#215 took the deferral out, since nothing needed it: an entity
   never needs a relation in order to be written, and against an engine without it apack's unit suites passed,
   6,514 host tests and the pack pool.
4. **A write is made in a unit.** A bare write outside one is refused, on its line, by the engine a pack is handed.
   After an `await` a handler is outside its step, and the rule it already has covers it: it only returns. What it
   returns is a change, a change is made in a step, and a change's function may write as well as edit the draft:

   ```ts
   run: async ({ data }) => {
     const session = await readSession(data.path)            // outside: a file
     return {
       data: (draft) => {                                    // a step: rows and data together
         const { id } = repository.threadCommands.create({ topic: session.topic })
         draft.imported = id
       },
     }
   }
   ```

   The 27 writes after an `await` move into what is returned, and are the only ones that move. An answer is worked
   out before its change is made, so an answer that names a row its change creates takes the id first (`newId`).
   A handler could still open a `transact` of its own after an `await` and write there. That is refused by a pack
   rule and not by handing a handler its writer: the rule keeps the 184 calls as they are, where a writer passed in
   would change every one. The rule has no allow (decided 2026-11-23): such a unit is tied to no step, so it is kept
   when the state was left during the wait, kept when what follows it throws, and nothing is held for it. What it
   was wanted for has a form inside the rule: a write after a wait is returned, and a job that writes in batches
   tells its own state an event for each. The rule is about a state's handlers and its own work; an action is
   neither ([What it does not cover](#what-it-does-not-cover)).
5. **What a handler wrote before it waited is kept.** An ask that writes a row, waits, and is then refused has kept
   the row: the write was in the step that took the ask. A row that should not outlive a refusal is written in the
   change that comes with the answer.
6. **Nothing leaves before the rows are kept.** An answer, a broadcast, progress and word to a subscriber are
   released after the unit commits. This is a Durable Object's output gate and the transactional outbox, with the
   outbox in memory.
7. **A window hears of a step after its views show it.** A window follows its backend's views over the link, so
   what a view delivers and what a step sends come down one connection, in the order they were sent. The backend
   holds what a step sends its windows until the views have been sent what the step kept. So a window answered
   "created" has the thing in its list already. Convex makes the same promise: a mutation resolves once the
   client's queries reflect it. What a step sends a state on the same backend is not held: that state reads the
   rows.
8. **A thrown outer `transact` stops the system, all of it, with the database outcome unknown.** Nothing from the kernel
   has left yet, though elmdb's own watches may already have been told if `transact` threw after committing (for
   example, elmdb v2's `NOT_DURABLE` throws after the commit is made and its change set delivered). Whoever asked in
   that step is told it failed without claiming nothing changed — whether its rows were kept is unknown, so it must not
   be retried as though refused — an ask that was waiting to be taken is told there is nothing to take it, every state
   ends, which ends the work it was doing and the asks it was answering, and an ask made after is told the same.
   Nothing is left that somebody could be waiting on, and the original error is preserved in `Defect.error`. What fails
   a `transact` is the disk (before or after commit, including `NOT_DURABLE`), a database replacement (`DATA_REPLACED`,
   which the host adopts on restart), or a write conflict from another process (`WRITE_CONFLICT`, refused and
   poisoned by the store under lazy writer acquisition). Under the premise that a system's rows are written only by
   the running app's process (held in `apack` by routing live CLI writes through the app, owed in `monorepo`), a write
   conflict is a broken invariant rather than a race to retry, so the kernel stays agnostic of database error codes
   and stops as `lost` without replaying the step ([deferred](deferred/step-replay-on-write-conflict.md)). Once elmdb
   v3 exposes commit receipts and `durable(seq)`, the planned durability output gate
   ([planned](planned/durability-gate.md)) splits `lost` back into definite pre-commit refusal vs. definite post-commit
   durability loss and makes "nothing has left yet" literally true.

#### What it costs

On elmdb, 2026-11-22, an M1 Pro under a load of 7.6, temporary databases with syncing off, the median of seven runs
(`measure/rows-cost.mts`):

| A step that | Engine alone | Through the kernel |
|---|---|---|
| writes nothing | | 6.3 µs, against 6.4 µs given no database |
| writes one row | 45 µs | 60 µs |
| has ten handlers write a row each | 206 µs, or 239 µs with each write in a unit of its own | 299 µs |
| ten rows, a step each | | 576 µs |

| A window asks its backend | Answered when the rows are kept | When its views show them: each caught up, `soon` | As it was: no watch behind |
|---|---|---|---|
| to write a row, straight after the last | 0.11 ms | 0.15 ms | 16.7 ms |
| to write a row, 20 ms after the last was answered | 0.44 ms | 0.49 ms | 0.50 ms |
| something that writes nothing | 0.05 ms | 0.05 ms | 0.05 ms |

Those three columns are 2026-11-23, an M1 Pro under a load of 6.5, elmdb at `efdfa228`, the median of seven runs
(`measure/rows-cost.mts`). Under a steady stream of writes, a row every 2 ms to each of twelve views in turn, with
a window following all twelve and asking for a row one ask after another (`measure/hold-stall.mts`, 40 asks, three
runs): answered in a median of 0.5 to 0.8 ms and at most 1.3 ms when each view has caught up, against 17 ms and at
most 35 ms when no watch is behind. Measured on an elmdb before it, spankyed/elmdb#217 had waiting for no watch to
be behind take up to 1.3 s, and three times not end within 2 s; at `efdfa228`, which also keeps the process alive
while that waits, it ends within two frames.

A step that writes nothing pays nothing, since the writer is never taken. A unit around a handler is about 3 µs
once the step has written. The commit is what costs: ten rows in ten steps are 2.8 times ten rows in one, so a
stream is written a batch to a step.

The hold asks each view a window follows whether it has caught up, `soon`, since something is blocked on it. elmdb
runs a watch again no sooner than a frame, 16 ms, after it last ran (`WATCH_SCHEDULE`), unless something is
blocked on it: then it is due after what the read costs alone. So a run of asks, each made when the one before is
answered and each writing, costs about a twentieth of a millisecond a link over not holding, where it cost a frame
a link while the hold waited for no watch to be behind.

#### What it does not cover

- **Anything outside the database.** A commit made in git, a file written, a model called, a terminal started: none
  can be undone by a transaction, and no design makes two stores change as one. Do the outside thing first, in work
  the state owns, and write the row that says it happened in the step its result arrives in. A crash between the
  two leaves the outside thing done and unrecorded, so what is recorded has to be something a later look can find
  again: the commit by its hash, the file by its path.
- **The run history**, which is a second database with its own engine, and by its contract a log that a unit of
  the app's data never undoes. One unit cannot cover both, so what is held is the order: the log is what the
  brain's kept steps said happened, and nothing else writes it or decides by it (decided 2026-11-23).
  - *The brain tells it, and it is outside the system.* Within a system a tell is handled in the same step,
    before the commit, so a state told in the backend's system would write the second database inside a unit that
    may yet not be kept. The run history is a **peer**: a name the host binds to something outside the system, as
    a window is. What a step tells a peer leaves at the commit, in the order it was told, everything one step told
    it together, and is applied there as one unit of the peer's own database. One step of the brain is then one
    unit of the log, where ending an event, ending its flow and recording a result are three commits today. This
    is the transactional outbox, kept in memory: a run does not outlive the process today, so nothing is lost by
    it that is not lost anyway, and what a crash leaves `active` is marked `stopped` as the app starts, as now.
    A run that goes on after the app starts again is expected, and it ends this: the log then has to hold every
    step of a run that is still going, which is an outbox kept on disk
    ([deferred](deferred/durable-outbox.md)).
  - *A tell that leaves the system is written so that it shows.* A surface is told as `{ surface }`, and a peer as
    `{ peer }`: `tell({ peer: 'run-history' }, …)`. A plain name is a state in this system, handled in this step.
    Two sends that look alike and arrive at different times are the oldest mistake of a call made to look local.
  - *An entry is a fact the brain stamps:* the node's id and when it happened are made by the brain, where the run
    history makes both today as it writes. Applying an entry twice then changes nothing, and the log says when a
    thing happened and not when it was written down.
  - *The brain does not read the log.* It reads it in three places today (a node's parent flow, the flow a run
    walks, a flow's event tracks: `brainQueries`, `packages/default-setup/src/features/brain/be/repository/index.ts`).
    The first two it knows as it starts the node, and the third is a window's question. The brain is not handed
    what reads the log.
  - *A window reads the log one way.* A window is sent each run node as it starts and asks for the tree again as
    well (`packages/default-setup/src/features/brain/fe/state.ts`), and two ways to the same thing can disagree. A
    view over the run history's database replaces both. It needs the view host to serve a second database, which
    is not sized.
  - *An entry that does not fit is a defect.* An end for a node the log does not hold is ignored today, and a start
    under a parent it does not hold is dropped with a warning. With the order held neither can happen, so each is
    reported.

  The log holds only what was kept because what a handler said is taken back with it ([Rows](#rows), rule 2):
  one that told the log and then threw has told it nothing. Read from apack at `eddd825c24`,
  2026-11-23: a run node is started inside the handler that spawns it (`createStepRunNode`,
  `packages/default-setup/src/features/brain/be/step-system.ts`), and one left `active` by a handler that threw
  is found only when the brain is next killed or restarted.

  What was set aside: the log in the app's database, which one unit would cover and which would put a log's
  writes in line for the one writer and wake the app's watches; writing the second database from a handler, which
  needs nothing built and writes another store inside a unit that may not be kept; an outbox kept in the app's
  database and relayed, which is for a run that outlives the process and is put off until runs do
  ([deferred](deferred/durable-outbox.md)), when a run's state belongs in the app's database and the log may be
  a projection of its changes instead; and a commit in two phases, which LMDB has no first phase for.
- **A flow action.** An action is not a state: it is work a step's state runs, outside any step of the kernel's. Its
  31 writes are each a command, which is a unit of its own, and several that belong together go in one `transact`,
  as now. An action's writes are not carried back to the brain's step (decided 2026-11-23): an action runs for as
  long as a model takes, reads what it wrote, and may write as it goes. So an action is not whole: a step killed or
  failed leaves what its action had written, and the step records only how it ended. Seven action functions write
  after an `await`, which is what an action is for, and the pack rule above is not about them. The hold needs
  nothing more for it: an action's rows are kept before its step ends, so a window told the step ended has been
  shown them.
- **What a step type's handler is handed.** A step's handler is given an actor and sends it `COMPLETE` or `ERROR`,
  and reaches another flow through `getFlowActor` (`StepRuntimeFacet`, apack's `packages/apack-sdk/src/steps/types.ts`).
  That is a pack contract naming an actor. Here a handler returns its result, throws to fail, and is handed the
  signal that aborts when its step is left, which an action's sandbox is passed in turn; a step that never
  completes waits until it is left; and killing a flow is something the brain is asked. All fourteen step types
  move with the brain.
- **Durable is later than committed.** A commit is on disk within a second (group commit). An answer released after
  a commit and before that can outlive its row through a power cut. `transact` takes `durable: true` on elmdb; a
  handler option to ask a step to wait for durability is deferred until a handler needs it ([Not built](#not-built)).
- **What a state holds is lost when the process ends; its rows are not.** After a restart a state is rebuilt from
  rows and what it was given, so anything a backend state must not lose is a row. A state that is kept is the
  exception to come ([Not built](#not-built)).
- **One writer.** LMDB takes one write transaction at a time, across processes. A step holds it from its first
  write to its end, which is one run of code with no wait in it.

#### What it is modelled on

Convex splits a mutation, which is a transaction and may not reach outside, from an action, which may and is not
one: that is a step and a state's work. A Durable Object holds its replies until its writes are stored. Akka
Persistence and Orleans make the stored thing the truth and the actor's memory a cache of it. Haskell's STM and
Mnesia forbid waiting inside a transaction, which the rule about `await` is. What each of them declines is the same
thing declined here: one transaction over two stores.

## Decisions, and what each replaced

| Decision | What was tried first, and why it was dropped |
|---|---|
| State is a plain value type | A spec type listing each state's events and targets. Every new need added a keyword to it |
| No parallel states; separate states plus steps | Child charts with prefixed events, then several independent choices in one chart. Both were parallel regions under another name |
| A value is a path and the data there | A nested `{ data, at, state: { … } }`. Reads were three hops and the nested key was confusing |
| Data is under `data`, apart from `at` | Fields beside `at`. Framework words could not be told from the user's |
| Every state inside must be defined | Optional entries. An example that left one out was unreadable |
| A synchronous `run`'s move is made at its turn, and worked out as the `run` returns too where its data cannot change before its turn: nothing waits in the step's queue for its own state as it returns, and no state is entered after its own | Working it out only at its turn, as an async `run`'s is: one refused then had already kept what the `run` raised, told and wrote, which a refused synchronous change never had. Then working it out as the `run` returns wherever no state was entered after its own: what the `run` or its `setup` raised, and whatever else waited in the step's queue for the same state, is handled before its turn and can change the data, so a move its turn would make was refused whole, and an edit or `initial` that was not refused ran twice. Deferring it whenever anything at all waited was not taken: what waits for another state cannot change this one's data, and a `run` that told another state and returned a refused change would keep what it said for nothing. Before that, only as the `run` returns: a state entered after its own (the one it starts at) could change the data first, and its edit and its `initial` then ran on data the move was not made against, unlike an async `run`'s. Wherever its data can change before its turn, a refusal there keeps what the `run` said, as an async `run`'s does: the `run`'s unit has closed by then. Only what no data decides is refused as the `run` returns, since its turn would refuse it too |
| A delivery that is stale when its turn comes takes no step | The same test made inside the step, once it was open, for a view, a read and a write, and before it only for a timer. A stale one then ran no handler but was still a step: logged as handled, numbered, and counted against a system's limit, for having done nothing. A log could not be read as what happened, and one rule was written four times, in two places |
| A load's `every` is read once, when its state starts, and polled on as it was then | Reading `ms` and `first` again at each poll and at each new `each` key, which is what there was: the value checked at the start was not the value polled on, so code that held the object changed the cadence of a running state, and a label read off the definition could only be right about a value nothing wrote to again |
| A definition is a value, frozen when it is built, its tables made by its builder and frozen with it, and its keys read as its own | Leaving it as it was written and trusting that nothing wrote to it, which is what there was. Any code holding a state could rewrite its tables while it ran — through `g.def`, through `this` in a `setup`, through an object it was spread from, through `this` in a table-option method, through a `from` list a table builder closed over, even by putting a `setup` on `Object.prototype` — and only the graph analyser stood between that and a graph that was wrong, which no static analysis can rule out in general. The kernel called table builders itself, lazily, so what they returned was never frozen. Now the definition is frozen first, walking on through what the author froze shallowly, and `follows`, `loads`, `calls` and `arms` are then built on it and frozen through, so a table builder that writes through `this` throws as the state is built; `starts` is built and frozen at the first start, as building it at construction throws for a state that starts itself (`examples/brain.mts`'s subflow), whose name is not yet bound while its own builder runs. "The table is what was written" is the kernel's guarantee, but for one window — what a `starts` builder closes over, before the first start — so the analyser reads a table as written whatever later writes through `g.def`, a namespace, an `import()` or `this`, which throw, and guards only what honest code can do before the builder freezes what it reads: a write before `state()` is called, through any name for what is shared into it (a direct `eval` and a getter that writes are outside what it is held to, and caught where they run); values that reach a `starts` entry, the window, it does not read as written |
| The graph reader is soundy: a graph that says it is complete covers what the kernel can do provided the program's values are what TypeScript's declared types say, and what lies is caught at run time by `createInspector({ graphs })` | A reader sound against every value, however it was made (`src/graph/returns.ts`, `spread.ts`, `escape.ts`: 7,305 lines). It read a value by its type only where an allowlist said it could be nothing else, and otherwise followed it through lets, parameters, properties, aliases, closures, `this`, namespaces, `eval` and getters to every write it could find. Each review and each class the soundness oracle found was another way for a value to differ from its type (a cast through a helper, a write through a wider name, a getter run as a definition is frozen, a `__proto__` on a spread), each fixed by more analysis, and the oracle's grammar is mostly such lies; the monorepo still had 23 of its 45 states read incomplete. Freezing definitions as they are built (the row above) took away the rewrites after construction that much of it guarded. Now a value is what its declared type says, a name as declared rather than narrowed, and what is written out is read as written; the reader is `src/graph/declared.ts` and `literal.ts`. The honest grammar of the oracle is held to the kernel statically and the whole grammar to the inspector at run time. CI runs a few seeds of each; the figures here were measured by hand, at 10,000 seeds (`GRAPH_ORACLE_SEEDS=10000 npx vitest run --project node checks/graph-oracle-check.mts`), on the oracle whose `caught` takes a report naming the miss and that holds self-moves: of the honest grammar, 10,000 read, none failing and none refused, 1,125 self-moves held; of the whole grammar, 2,148 read wrong, every one caught with a report naming the miss, and 11 refused, all lies. Set beside the reader it replaced over the 9,984 honest programs both read (measured by hand, on the oracle before that, with `npx tsx checks/graph-differential.mts 1 10000 origin/master`), each reads every one soundly, and the new one is nowhere less precise: of the 6,893 it reads differently, it reads 6,686 complete that the other did not, names fewer states in 2 both read complete, and in 205 both leave incomplete names fewer where it can. On the oracle as it is, over seeds 1 to 1,000, it is less precise in 9, each a handler table spread from a `const` that is written over, which both leave incomplete and the new one reads as going anywhere. Read over the monorepo's 45 states, it leaves 8.6% of handlers unknown where the other left 9.2% (all of the remaining ones one spread of a call in the code system's `answers`), and 27 of 45 graphs complete where it left 22. The inspector holds armed timers to the graph as it holds moves, so a lie about a timer's name is caught where it runs too. A result whose object type does not declare `at` is read as possibly moving, since under structural typing a value of it may carry one with no lie told, and its finding says to write the object out or give its type an `at` it must have (`at: undefined` where it stays); reading it so instead of as no move changed nothing over the examples, the monorepo's 45 states or the 9,984 honest programs |
| A complete graph is complete as far as TypeScript's static types are right at run time, and a type is not read as saying more than it does | Reading each form TypeScript's own holes reach through and refusing it: a narrowing kept past a call is kept by `let w = cur`, `id(cur)`, `` `${cur}` ``, `[cur][0]` and a destructured binding as much as by `cur`, and chasing them form by form is the list the rewrite left. TypeScript keeps such holes on purpose, so the line is drawn at its static types: what is wrong at run time is the inspector's, and the holes are named (`docs/design.md`). What was read as more than its type says is not: `void`, which a function returning anything may be given, was read as no move; an optional `at` and `at?: never`, which a value of a type that leaves `at` out may carry with any name; an answer typed `{ answer: string }`, a record or `Json`, which may be `answered(...)`; and `Object.assign` and merges of type parameters, typed as an intersection whose later source may replace `at`. `strict` follows a value through the program's code to what it is computed from, by one rule (`flowOf`), where it had looked at the root of the expression read. A definition held in a name names each handler its type has as unknown, where it had named none, so the inspector caught honest moves. The examples' graphs are unchanged; what it costs over the monorepo is in the commit that made it |
| Under `strict`, a value is checked by what it is made from where it is written | Following every value through the program (`flowOf`): each name, parameter, return and property, a property by its name alone, since what is read off an object may have been written into any. One `#token = process.env.TOKEN` or `cache[k] = readFileSync(k)` anywhere made every property read in the program unchecked, so `--strict` failed states that had nothing to do with it, and it still did not follow a function given a function type it is not written against. What is made where it is read is said exactly, and the rest is read by its type and held at run time by the inspector |
| `StateGraph.arms` and `unreadArms` are structured records (`{ name, in, kind, after, whenArmed }` and `{ name, in }`) | Formatted display strings (`'<name> in <state>: <after>, ...'`), which forced the inspector to parse strings by prefix (`startsWith('${timer}: ')`) and left timer names containing `: ` or ` in ` ambiguous. Structured records match `moves` and `unknown` with zero new exports, let `armsTimer` check exact `{ name, in }` membership (ancestor/descendant timer shadowing is already refused by types and kernel), let `coverage().undeclaredMoves` surface undeclared arms consistently with live enforcement, and keep `graph.text` rendering pure over the IR |
| `graph.text` is an outline nested as the states are (`src/graph/text.ts`) | Flat grouped sections (`states:`, padded move table, one long `changes data only` line, separate `loads`/`calls`/`arms`), which scattered one state's behaviour across five places, hid nesting and static initials, and broke column alignment on long paths. The outline places each state's `initial`, handlers, and entries (with their heard outcomes indented underneath) under that state, so changing one state diffs only lines under it; `StateGraph`'s structured fields and `--json` are unchanged |
| Every callback, handler, table builder, and table-option hook is typed `this: void` and called unbound (`this === undefined`) | Passing `def` as `this` to `setup`, `run`, and table builders (`builder.call(def, helpers)`), passing `{ of, handler }` as `this` to `on`/`internal`/`answers`, and passing frozen entry objects as `this` to `given`/`args`/`updated`/`done`/`progress`/`expired`. No legitimate state code needs a receiver, and exposing internal wrappers or frozen definition objects via `this` was an accidental contract surface; calling every callback unbound and typing `this: void` catches `this` reliance at compile time and removes every implicit receiver at runtime |
| Unified `run()` turn path: delete `PreDraft` and eager `workOut`/`cannotGo` pre-passes; only a synchronous `throw` inside `run()` rolls back `transact` + sayings | The earlier 3-branch `PreDraft` pre-pass in `enter()`, which speculated whether `top.data` could change before a synchronous `run()` move's turn, carried `resolveInitials`/`pending` flags into `cannotGo()`, and rolled back `transact` + sayings on some refused sync returns while keeping them on others (and on all async `run()` returns). Now `run()`'s synchronous body is its transaction unit (throwing rolls back `transact` + `unsay` and routes to `failed`); returned moves queue onto `inside` and route through `apply()` at their turn with `initial(data)` and draft edits running once, while sync data-only returns apply via `apply()` after `run()` returns so child/parent entry parity holds without any `PreDraft` cache |
| Rename `Def.listen` to `Def.setup` (pure semantic-preserving rename, no alias) | Keeping `listen`, which named only the most common use case (external push subscriptions) rather than the actual abstraction: a synchronous, state-scoped setup hook supporting subscriptions, resource acquisition, `onExit` cleanup registration, timer arming, and communication without blocking `idle()`. `setup` pairs cleanly with `run` while preserving their strict lifetime and scope separation (`EventScope` vs `Scope`, `onExit` vs `defer`), execution order, rollback, and failure routing |
| Record state starts directly in `StepLog.handled` (`kind: 'start'`) and delete `StepLog.changed[ref].started` and `placeBefore` | Storing starts per-ref as `changed[ref].started: { at, after }[]` left relative ordering across distinct refs sharing the same `after` unspecified and forced `src/inspect.ts` to flatten, sort, and interleave starts via `placeBefore`. Recording `{ kind: 'start', ref, at }` directly in `StepLog.handled` preserves exact chronological order across all refs and removes both the kernel's `started` scratch map and the inspector's `placeBefore` reconstruction |
| Per-state `invariants` checked on commit when `system({ invariants: true })` (and automatically in `onSchedule()` / `exploreState()`) | Final assertions in `explore()` missed transient illegal states broken in an intermediate step and repaired later. Adding an optional `invariants` map on `Def` (typed against the deeply frozen snapshot narrowed to that state, with `this: void` and no `Scope`) lets root and substate safety predicates run after every committed step that touched a state in dev/test while staying completely skipped (`invariants: false` default) in production; violations emit observational `Defect`s with `step === StepLog.number` so enabling invariants never alters control flow |
| Frame-batched `progress` on local `work` (`loads` and `calls`) | Local `work` could only report a final `done` outcome, forcing multi-step linear pipelines or streaming operations back into `run` + `outside()`. Adding `WorkScope<P = never>` (`progress?: undefined` when `P = never`, else `(this: void, update: P) => void`) and routing local `work` progress through `gather()` / `handOver()` gives local `loads` and `calls` identical per-frame batching, flush-before-`done` ordering, post-settle/post-cancel silence, and `StepLog`/`inspect` causal attribution as remote asks |
| Exact wire `origin` correlation IDs across `Port` / `@apackdev/link` and `StepLog` | Cross-system causal edges previously relied on ~150 lines of heuristic pool/shout matching in `src/inspect.ts` that blinded concurrent multi-window tells/asks, lagging broadcasts, and coalesced multi-step progress. Carrying optional payload-free `WireOrigin` (`{ from, step?, opId?, ref? }`) inside `PortSending` (structurally matching `@apackdev/link`'s `Sending`) and stamping `StepLog.systemId` + `Handled.origin`/`origins` gives 100% exact cross-system edges under arbitrary concurrency, drops, and `clear()`, with zero overhead when uninspected (`!host.log`) |
| `whenPending: 'ignore' \| 'restart'` on `calls.single`/`calls.each` and `concurrency` caps on `loads.each`/`calls.each`/`calls.many` | Latest-wins supersede previously required manual `cancel(name); call(name)` pairs and `loads.each`/`calls.many` had unbounded fan-out. Adding `whenPending` (mirroring `arms`'s `whenArmed`, computing `args`/target before stopping the prior call for rollback safety) and a shared FIFO `SlotPool` concurrency limiter (releasing slots after `done` + `unsay` so throwing `done` never leaks slots, exiting/bulk-cancelling never transiently starts queued items, and `pending` counts active + queued) handles both system asks and local `work` uniformly |
| Whole-app static graph composition (`composeGraphs` & CLI `--compose` / `--closed` / `--unused`) | Per-file `analyseGraphs()` could not see cross-system seam bugs. Extracting structured `GraphEdge`s (with `file:line:column`, `fromAsk`, and `handledRefusals`), reachable `events`/`answerHandlers`, and `askRefuses` on `StateGraph` lets `composeGraphs()` statically detect cross-system ask cycles, substate-reachability mismatches, non-exhaustive refusal switches/ifs, closed-world missing targets (`--closed`), and unused endpoints (`--unused`, suppressed on dynamic targets for zero false positives) |
| Export `isRefusal(error: unknown): boolean` over the kernel's private `Refusal` brand | Exposing the internal `Refusal` class directly (which would let callers construct untyped refusals outside `scope.refuse(...)`), forcing `answers` handlers with shared `try/catch` error wrappers to track refusals in module-level `WeakSet<Error>` hacks, returning an `error is Error` type guard (which would unsoundly narrow already-narrowed `Error` variables to `never` in the `else` branch since `Refusal` is a proper subtype of `Error`), or exporting an extra nominal `RefusalError` type when the only sanctioned action after `isRefusal(err)` is rethrowing `err` |
| Export `StateContract` and `Matches<T, C>` contract helper (with pinpoint diagnostics and union-merged `AllStarts`), and allow `cancel(name)` without `key` on `each` calls (with documented substate-scoped `calls` pattern) | Consumers like `@apackdev/sdk` had to maintain 28-line tuple-conditional checks unwrapping `AllStarts`/`Each`/`ShapeOf` by hand with opaque single-string mismatch errors, `AnyState`/union soundness holes, and `AllStarts` intersection collisions when sibling substates shared a start name; `Matches<T, C>` checks `events`, `asks` (`args`/`answer`/`refuses`/`progress`), `allow` + child `reports`, and opt-in `reports`/`given` with per-key diagnostic string literals while rejecting `AnyState`, `any` parameters/contract fields, and non-matching unions. For `calls`, real consumers had `for (const key of Object.keys(snapshot.pending.<each>)) cancel(name, key)` loops while multi-call groups intentionally left parent calls running, so `cancel(name)` omits `key` on `each` (matching `disarm(name)`, deleting from `pending` before calling `stop`) rather than adding a blunt `scope.cancelAll()`, and substate-scoped `calls` handle grouped cancellation |
| Imperative `reload(name, key?)` on `Scope`/`EventScope` for standing `loads`, typed via optional `Shape['loads']` | Refreshing a standing read with unchanged inputs previously required inventing fake `*Rev` counter fields in `data` and threading them through `from`. Adding optional `loads?: Record<string, 'single' | 'each'>` to `Shape` keeps every existing state without `Shape['loads']` 100% compatible (and adds nothing to `Value<S>`), while states opting in get compile-time checking of `Def.loads` keys/cardinalities, nested shadowing refusal (matching `data`/`calls`/`arms`), and strictly typed `reload(name, key?)` (omitting `key` on `each` reloads all active keys, matching `cancel(name)` and `disarm(name)`). `reload` queues transactionally on step commit (rolled back on throw/refusal), aborts in-flight work or waiting `every` poll timers (including `first: 'after'`), re-evaluates `args` against current `data`, logs `kind: 'reload'` in `StepLog`/`CausalEdge`, and scans into `graph.reaches` |
| Optional pre-built `GraphOptions['program']` on `analyseGraphs(files, options)` | Pack validators and build tools that pair `@apackdev/state/graph` with custom TypeScript AST checks otherwise parse the workspace into two separate `ts.Program` / `TypeChecker` instances. Accepting an optional structurally typed `program` (`{ getSourceFile, getSourceFiles, getTypeChecker, isSourceFileDefaultLibrary }`, avoiding a public `typescript` import so zero-peer consumers typecheck cleanly) skips `tsconfig` and disk readability checks, resolves raw virtual paths and symlinks in both directions, rejects cross-version `SyntaxKind` mismatches via `ts.isSourceFile`, and shares one `Program` across checks with zero new exports |
| `afterTransact()` host hook on `system(host)` and `scope.rootSignal` on `Scope` | Post-commit DB callbacks that ran synchronously inside `host.transact()` fired while the kernel still held `stepping = true`, forcing host actors to inspect internal commit flags and defer `raise()` via `queueMicrotask` (escaping DPOR schedules and racing `idle()`). Running `host.afterTransact()` once per committed step after `transact` returns and before `flush()` / `log()` — while `flushing` still queues any follow-up `raise`/`tell`/`send`/`ask` cleanly for the next step in the same pump turn and `activeStep` attaches `defect.step` if it throws — removes re-entrancy hacks without firing on `lost` rollbacks. Alongside it, `scope.rootSignal` exposes `top.root.controller.signal` on all scopes so long-lived systems (especially async `answers` handlers whose `scope.signal` also aborts on caller disconnect) have a running-state-lifetime cancellation token without closure-scoped `let active` / pending-set bookkeeping |
| Two-phase `answers: (answer) => ({ Q: answer('Q', { prepare?, work, done }) })` | Async `answers` handlers that needed off-transaction I/O (or DDL) followed by an atomic DB commit + `tell`/`broadcast` + refusal rollback previously had to escape the initial step with `await Promise.resolve()` and bounce through synthetic callback-carrying `internal` events (`commitInStep`), because `own.abort()` fires before post-`await` `answered(v, { data })` and `v` had to be computed before commit. Allowing `answers` to take a builder `(answer) => ({ ... })` (matching `loads`/`calls` with zero new top-level exports) launches `work` off-transaction after commit with `WorkScope` and runs synchronous `done(outcome, scope)` in a fresh committing `host.transact` step with live `EventScope`, `args`, and `refuse`, keeping `@apackdev/state/graph` 100% complete |
| A handler names the path to go to | `leave`, by which a state changed the state around it |
| `answers` is a table of its own | One `on` table. An ask and an event follow different rules, and nothing marked which was which |
| What a state raises is a table of its own, `internal` | One union of events and one `on` table, which is what there was. Anything that could reach a state could then tell it `FOUND` or `PIECES`, which only its own work should. And a list of which events are internal beside the one table, which says it twice and can disagree. Two tables need no list: what comes from outside is looked for in one of them, so the rule holds by where a handler is written. Effect's `Machine` has the split as public and private requests, and the app's contracts as `incoming` and `internal` |
| A surface is told as `{ surface }`, with the verb a system is told with | A verb of its own, as the app's `sendToSurface` is beside `tell`. A feature's system and its surface share a name, so the name alone cannot say which. Naming the kind of thing in the address keeps one verb for telling, and is how a role is to be named too: `tell({ role: 'brain' }, …)` |
| An ask changes data only together with its answer, as `answered(answer, next)`, and marks a no-change ambiguous answer as `answered(answer)` | An ask that could not change data at all, which was the first decision: to change data it sent its own state an event and returned the answer separately. The answer could then say "created" before the event that did the creating was handled, and still say it if that event's handler threw. The handler could not see the result of its own change. And each such ask needed an event that existed only for it, which anything could tell the state. Every system this was checked against joins the two: Erlang's `gen_statem` replies and moves in one handler, Effect's `Machine` handlers return `[reply, newState]`, and Temporal added Updates beside its read-only queries. They are safe because their handlers do not interleave; these do, at each `await`, which is why a change after one must be a draft edit. Single-arg `answered(answer)` (`Answered<V, undefined>`) extends the same helper rather than adding a second export or forcing `{ data: () => {} }` no-op stubs when read-only/proxy asks return `unknown`, `{}`, `Record<string, unknown>`, or generic `<T>`. The graph stays complete: the extractor reads `next` as it reads any handler's return, treats single-arg `answered(answer)` as no move (and does not record it in `stays`), and keeps spread/zero-arg calls unread |
| Handlers that wait let others through, and the change checks what must hold | One handler at a time, as Effect's `Machine` and Erlang's `gen_server` run them. A handler then sees the same data throughout, and a reply that streams for half a minute keeps every other window out of that system until it ends. Each of those systems has a way round it (`fork` and reply later; a worker that replies), which is interleaving again with less around it; a caller that leaves cannot stop a handler already running; and a cycle of asks is a deadlock. Here every write was already one step. What could go wrong was a decision: check, wait, then act on a check no longer true. That is a long transaction, and the answer where work is long and conflicts are rare is to hold nothing and validate at the write. Locks, which Temporal suggests for this, bring the blocking back. A declared policy per ask, one at a time under a key, is left until a port needs it |
| Where work is put says who owns it, and so when it stops | One rule for every handler. Stopping an ask's work when its asker goes is right for a search and wrong for a message being answered, and never stopping it, as Effect's `Machine` does once a handler is running, wastes the search. A flag on the ask saying it survives its asker, or a shield around part of a handler as Trio and Kotlin have, would each be a second way to say what a state's `run` already says: this work is the answerer's. The threads example had it wrong: a window that closed mid-reply aborted the reply, and the message it had sent was never stored |
| What a state starts is declared and follows from its data | `start(name, state)` called from a handler, which the prototype had. A start was then something a handler did and not part of what it returned, so after an `await`, checking and starting could not be one step; nothing stopped a started state short of its starter ending; a handle was rebuilt from the definition at every use; and a state that was restored would have had nothing it started. And naming the starts in what a handler returns, beside `at` and `data`, which makes them one step and leaves them to be remembered: a start with no stop is a leak, and what runs is kept in two places. Working it out from data is what a view layer does with a keyed list, and what Effect's `forkOne` and `forkReplace` do by hand under a key: a key that stays is theirs "only if missing", and replacing is a key that changes |
| What says which there are is a field, by name | A function from the data to the keys, which was built first: `each((data) => Object.keys(data.titles), …)`. It could throw, so there had to be a rule for what ran when it did. It had to be run again after every change, since nothing said what it read. And the graph could not say where the keys came from. Tracking what the function reads, as a signals library does, would fix the second and not the others |
| One grammar for what a state starts, follows and loads: `each` a field, or `from` fields, or for what is followed or loaded both | Three spellings of one idea, which is what there was: a helper for states, an object written out for views, and for a view followed alone a function of the data that was run again after every change and its result compared. That last was the function that naming a field had replaced for states, kept by oversight for views. Elm's `subscriptions` is this idea: what is listened to is a function of the model, and the runtime starts and stops to match |
| Each of the three is a function of the helper its entries are made with | The helpers as imports, `follow(…)` called in an object. TypeScript then has to work out the state's types backwards from where the call's result is put, and while it is doing that it cannot type a draft edit nested in a handler: `(d) => { d.tabs[key] = … }` came out untyped. Handing the helper in already typed leaves nothing to work out |
| A read that is not a state's work is loaded (`loads`), declared from the data | Spawning it and keeping the ids of what is under way, as the app does now. The commit surface declares 54 asks and invokes none from a state: 14 are reads and 40 are writes, and by how its machine spawns them 28 can be under way many at once and 26 one at a time. TanStack Query, SWR and RTK Query treat a read as a query keyed by its arguments for this reason |
| A write is fired, with `call`, and the kernel keeps `pending` | Declaring it from the data as a read is, with one for each key of a field, which was built first. The kernel then had to take the key out when the write ended, the one place it changed a state's data; the field had two writers, the handler that put a key in and the kernel that took it out; and a state restored with a key in the field would have made the write again. A write is not something that holds for as long as the data says: it is fired once. Elm keeps the two apart as subscriptions and commands, and TanStack Query as queries and mutations |
| `call` is a verb a handler calls, not a part of what it returns | Returning it beside `at` and `data`. `tell`, `raise` and `broadcast` are already one-off things a handler says, carried out when the step commits, and a write is one more. A verb that gives nothing back leaves no promise to drop, which is why an event's handler has `call` and not `ask` |
| What runs is matched once, when a step has handled everything | Matching after each thing handled, which was built first so that a state started part-way through a step would be there for what came next. It made what ran depend on the route: a key taken out and put back by one handler kept its state, and by two events in one step lost it. Holding what is sent to a state that is not running, until the match, keeps the one thing the first way was for |
| A started state is given its data once | Data that follows the starter's as it changes. That keeps one fact in two states and needs a rule for which of them may write it |
| A started state reports to its starter with one verb, into the starter's own events | A table of handlers per started state, which would have been a fourth beside `on`, `answers` and `follows` |
| What a view delivers goes to a handler | Writing it straight into a field. Data would then change by something other than what a handler returns, and the graph would not show it |
| Views may not depend on each other in a circle, refused where the circle closes | Finding it in the graph beforehand, which needs to know which fields a function reads. Refusing it when it happens stops it, where a finding only warns. Refusing only a view that changes what it is itself asked for, which was built first and left the same fault one view longer. And refusing whatever a delivery leads to being asked, which forbids a list leading a detail |
| Event handlers are synchronous | Async handlers. They bring back work nobody can see or cancel |
| What was gathered is handed over before anything else arrives | Progress waiting for its frame while other messages went straight through. A broadcast sent after a piece of text was then heard before it, a reordering that shows only under timing |
| An ask whose asker has gone throws `Cancelled` where it is awaited | Never settling it, which was tried first. A promise that never settles skips every `finally` after it, so a lock or a handle taken before the ask is held for good, and `Promise.all` over it hangs. Rejection is what `AbortSignal`, `fetch` and structured concurrency do, and code written for them is already correct here |
| `Cancelled` is an exception, raised again by every later ask from the state that was left | The other designs that exist. A third outcome that runs `finally` and skips `catch` (Bluebird 3, the withdrawn TC39 cancelable promises) is the cleanest and cannot be expressed through native `await`. A separate interruption channel (Effect, ZIO) means writing in an effect system. Dropping the computation (Rust) needs destructors. A value to check (Go's `context`) lets code run on after it should have stopped. Killing with no unwinding (Erlang) is what never settling was, and `onExit(release)` already gives its cleanup. What every exception design has had to repair is cancellation swallowed by a `catch` meant for failures (Python moved `CancelledError` out from under `Exception`; Kotlin's `runCatching`), and raising once only (asyncio, which Trio corrected). Raising again is in the kernel; the swallowing is a pack rule, under What to build around it |
| A `run` that awaits must declare `failed` | Leaving it optional, as XState's `onError` is: a forgotten one is the stuck state every XState codebase has met. And requiring it of every `run`, which would ask a line of the many that only start a child or follow a view and cannot fail later. And restarting the state as Erlang's supervisors do, which loses what a surface holds and needs a limit on restarts to not loop |
| An event handler is not given `ask` | `ask` everywhere. An event handler cannot await, so it could only start an ask and drop the promise, with nothing around it to take a `Cancelled`. That floating promise is what took a process down when a check stopped a window mid-ask. Without `ask` the mistake does not compile, and the kernel still catches an ask started in `run` and never awaited |
| A component is handed the state's own values, a field at a time | A reactive copy of the state, written to only at the places a step changed, which was built first and rendered to the key. Moving the app's components onto `useState` showed what a copy costs: a machine that drops what it is told by `includes` never matched the copies sent back, `structuredClone` refused a proxy, a component definition held in data was copied, a watch did not run when a result was replaced by an equal one, and a mirrored object sent in an event put the mirror's storage into the machine. Every one is the copy not being the state's object. And tracking the path a reader took through proxies that hand over the state's own value at the end, which only saves a value that is not an object: a list passed to a child is a proxy again. MobX, Solid's stores, Pinia and Vue's `reactive` all track that way, and each ships a way to unwrap and a list of what to watch for. Valtio hands a component a frozen snapshot with what it read tracked, which is that done soundly and is more to build; the promise above leaves room to go there, since a reader that runs less often is still one that runs when what it read changed. This is what Vue's own guide shows for an outside store, Immer or XState held in a `shallowRef`, and what the app ships |
| What a state holds is frozen | Leaving it as it is and trusting that nothing writes to it. With a copy, a component that wrote to what it read damaged the copy. With the state's own objects it damages the state: no handler ran, nobody is told, and every earlier value that shares the object changes with it. Two of the prototype's own checks were sorting a state's list in place. Immer freezes what it makes for the same reason, and Vue leaves a frozen object unwrapped |
| The types say a field read-only at every depth, and a list where a field holds it | Read-only at every depth for lists too, which is what Vue's `readonly()` and Effect type. TypeScript holds a caller to a read-only list and not to a read-only object, so a list typed read-only inside an entity refuses the entity at every helper that takes it as its type declares it: measured on the app, 125 errors in the built-in pack against 54, with no write among either (Not built). And read-only one level in only, a field and a list a field holds, which leaves `data.titles[id] = title` compiling: the commonest write there is to a record kept by id, and refusing it costs nothing, since a read-only object passes wherever a writable one is asked for. Measured, the pack and the renderer report the same errors with it as without. Solid removed the deep type from its stores, Redux Toolkit declined it, and Immer's is left off by most who use it. And no types at all, as Redux Toolkit, NgRx and Apollo have it, which gives up the one check that does carry: a list sorted or pushed to in place, the commonest write there is. Freezing is the guarantee under either |
| A field replaced by an equal value is a change | Keeping the old object where the new one is equal to it, as TanStack Query does to render less. The app shows a toast when a result is replaced, whatever it holds, so replaced has to mean changed |
| A hidden window's frame is the next turn | `requestAnimationFrame` always. A hidden window gets none, so what was gathered for it grew without bound until it was shown |
| Progress is heard as a list, once a frame | One call per update. It made a change, a notice and a copy of the growing list per item: fine at 10,000, unusable at 100,000. A persistent vector would make appends cheap, but its values are not plain arrays, which the snapshot, the wire and the templates all assume. Chunked lists stay plain but push the chunking onto every reader |
| A nested change is an edit to a draft, built here | Spreads at every level (`{ ...data.titles, [id]: title }`), which get worse with depth. Immer and Mutative were considered; a state's data is plain by rule, so most of what they handle cannot occur, the kernel wants the changed fields in its own shape, and the kernel is meant to have no dependencies. To revisit, in favour of Mutative, if the draft grows special cases |
| A change that cannot be made is refused whole, by one rule, where it is tried | Three rules, which is what there was. A stray field in an edit was found after the edit had run, and reported without the line that wrote it. The same stray field given as a field was dropped without a word and the rest taken. And a move to a state that does not exist, or without what the state needs, was made anyway and reported after. Each was a half-made change, and two of the three said nothing |
| A state is mirrored once for all its readers, and the system is listened to once | A mirror for each component, which is what `mirror` was: each made its own copy of the state and listened to every step to see whether it was its own. A hundred components reading one state copied it a hundred times, and every step asked all of them. And nothing ended a subscription, so each one stayed for good |
| `useState` gives a ref, taken apart by name | A reactive object read with no `.value` anywhere, as Pinia's stores are. A started state may not be running, and nothing is not an object; a handle that follows a prop changes which object it is. Vue's way of saying either is a ref, so refs are one shape for every case where objects would be two. And taking a store apart loses its reactivity without a word, which is what Pinia's `storeToRefs` is for; a ref read without `.value` in a script is a type error |
| A component reads and sends, and cannot ask | Giving `useState` an `ask`. An ask made from a component has no owner to stop it or to say where the state goes if it fails, which is what `run` and `failed` are for |
| No tags; `within(value, 'thread')` reads the path | Tags, as XState has them. "Somewhere inside `thread`" is a fact about the structure, so a tag for it is a second copy that can go stale, and it narrows no data. Tags are for grouping states that share no parent, and the app has no such group: on `375e00a563`, 2026-11-21, by text search, all 16 tags it declares name one state each. To revisit if a port finds a real cross-cutting group |
| A refusal may carry data, declared per kind | A kind and a message only. spankyed/apack#583 declares data per kind, and its settings refusal, which carries the store's `problems`, is the case a message alone cannot serve |
| A step is one unit of the database, which the kernel knows as its `transact` and nothing else: rows, data and what is sent are kept together, and a handler that changes nothing has written nothing and said nothing. A handler writes with its repository as now; after an `await` it returns the writes. | What a handler sent before it threw still sent, as a process that crashes has sent what it sent: a state was told of a change that was never made, and nothing told it so. Writes made as the handler runs, outside the step: a refused ask had written, and 24 of 25 handlers with several writes could leave part of them. A store of the kernel's own with marks to go back to, dropped: the engine's `transact` inside itself is that already, and a command's own unit joins it. A handler returning every write as a description, dropped: a command's result (a new id) is read by the next line in most of them, and 165 of 192 writes already sit where a step is open. |
| A link is written to entities that are there, in a unit as outside one, so a handler that links to nothing fails alone. | elmdb left a relation's ends to the unit's commit, where one that failed took the whole step and stopped the system. Asking a unit inside another for the check as it ended (spankyed/elmdb#214, `checked`), dropped: a flag every caller has to pass, for an order nothing uses. |
| Whether what was handled was made is what handling it returns, so a path that does not say does not compile. | A flag set where a handler threw or was refused, in ten places. A path that forgot it kept the rows and dropped the data, and nothing made the eleventh set it. |
| Rows that cannot be kept stop every state and answer every ask: one in the step, one being answered, one waiting, one made after. | Taking no more steps, and telling only whoever asked in the step that failed. An ask whose handler was waiting on something was never answered. |
| A write conflict from another process (`WRITE_CONFLICT`) stops the system as `lost` with no retry or step replay (2026-12-04); the kernel stays agnostic of DB error codes (`WRITE_CONFLICT` vs `DATA_REPLACED` is a host-level distinction). | Replaying a conflicted step by rolling back in-memory states, drafts, timers, pending/armed entries, and held output and re-running handlers against fresh rows. Deferred ([deferred/step-replay-on-write-conflict.md](deferred/step-replay-on-write-conflict.md)) under the premise that a system's rows are written only by the running app's process: the 2026-12-04 writer census across `monorepo` and `apack-state` found no non-CLI runtime process writing `ears-db`, and identified three live CLI row writers (`apack db exec`, `repl --write`, `script`) plus one dormant dev script (`packages/server/scripts/db/database.ts`) as owed a fix in `monorepo` to restore the single-writer-process invariant. Revisit trigger: a process other than the running app writing rows a system's steps read while the app runs. |
| A window follows its backend's views over the link, and the backend holds what a step sends windows until the views have been sent what it kept. | Views and messages on two channels, released when the rows were kept: a window could be answered "created" before its list showed the thing. A commit number on every message and a window that waits for its views to reach it, dropped: a second queue in every window, and a watermark the views would have to send whether or not they changed. |
| A handler that opens a `transact` after an `await` is refused by a pack rule. | Handing a handler its writer for the step, which closes it by construction and changes all 184 calls to a command. |

## What the prototype proves

Everything below is in this repository and runs via `npm test` (28 vitest spec files in Node, 21 in Chromium);
[files.md](files.md) has the commands. Types and kernel together are about 1,900 lines, and the draft about 180.
What runs, grouped by topic (the suite has grown since the initial prototype to cover logs, links, clocks, peers,
the brain slice, the testing kit, graphs, and mutation tooling as well):

| File | Checks | What it holds the kernel to |
|---|---|---|
| `checks/kernel-check.mts` | 21 | A change: which fields changed, each refusal, what is frozen |
| `checks/draft-check.mts` | 19 | The draft a nested change is edited in |
| `checks/answer-check.mts` | 13 | An answer and the change it comes with |
| `checks/failure-check.mts` | 13 | What a handler or a state's work throws |
| `checks/unsaid-check.mts` | 27 | What a handler said, when it was not made |
| `checks/leaving-check.mts` | 8 | An ask whose asker has gone |
| `checks/interleaving-check.mts` | 8 | Scenarios under every ordering |
| `checks/progress-check.mts` | 6 | Progress gathered, and its place among other messages |
| `checks/internal-check.mts` | 7 | Who may send a state what |
| `checks/starts-check.mts` | 15 | The states a state starts |
| `checks/follows-check.mts` | 16 | The views a state follows |
| `checks/loads-check.mts` | 13 | The reads a state loads |
| `checks/calls-check.mts` | 15 | The writes a state calls |
| `checks/binding-check.mts` | 18 | What a reader is handed |
| `checks/vue-check.mts` | 24 | Vue components, rendered and counted |
| `checks/rows-check.mts` | 48 | A step as one unit of the database, in memory and on elmdb |
| `checks/rows-property.mts` | 4 properties | The same rule over runs made from a seed, in order and under way together |
| `checks/views-check.mts` | 10 | A window hears of a step after its views show it |

Six examples sit beside them: five run and compare what each step leaves (`examples/search.mts`,
`examples/threads.mts`, `examples/views.mts`, `examples/commit.mts`, and `examples/brain.mts`), and
`examples/library.mts` typechecks against stand-ins for its imports. `vue-tsc` checks component files with templates.

- **Two real features are ported.** The code search, backend and surface (`examples/search.mts`), runs: results stream, a second
  search aborts the first on the backend, and cancel works. About 167 and 192 non-blank lines become about 39 and 77.
  The library system (`examples/library.mts`) is ported handler for handler and typechecks against stand-ins for its imports; it
  is not run. Its machine goes from 271 lines to 120, and four answer helpers and every result event go away.
- **A backend with three systems and two windows runs, and work stops with its owner** (`examples/threads.mts`, 16
  comparisons). Each thread is a state of its own that the threads system starts, at `idle` or `writing`. Checking a
  message, which asks the library for an attachment, is the ask's work: a window whose connection closes while the
  library is looking is told `disconnected`, the check stops, and nothing is written. Writing the reply is the
  thread's work: the ask is answered when the thread accepts the message, the reply is broadcast as it is written to
  every window showing that thread, and a window that sends and goes back to its list still has its message answered
  and stored. No reply is cut short by a window going. A second message while one is being answered is refused as
  busy by the thread itself, whose `writing` state answers the same ask its `idle` state accepts; accepting and
  starting to write are one step. The threads system takes no events: the two it had existed so that two asks could
  change data, and went when those asks returned `answered`.
- **Only a state raises what is its own** (`checks/internal-check.mts`, 7 checks). What a state raises is taken
  by its internal handler; the same event from outside is not taken, and that is said; what others may send a state
  it may raise too; one surface tells another in its own window with no backend there to go through; a surface
  and a backend system called the same are told apart by how each is named; and the backend telling a surface is
  reported and sends nothing. Six mistakes do not compile: sending a state from outside what only it raises,
  taking an internal event under `on` or an incoming one under `internal`, telling a surface an event it does not
  take, telling a surface there is not, and a state sending itself an event it does not declare. `examples/search.mts` runs
  on it: what its search found is the search's own to say.
- **What runs follows the data** (`checks/starts-check.mts`, 15 checks): a state started alone runs while its starter is
  the case, stops when it is left and starts anew when it is entered again; it is given its data once, as it starts;
  a key the field gains starts its state in that step, given what the data holds for it; one started part-way
  through a step is there for what comes next in that step; a key the field loses stops its state, lets go of what it
  held and abandons what it was answering; a key that stays leaves its state as it is whatever else changes; a key taken out and put back within a step is a key that
  stayed, by one handler or by two events; a key put in and taken out within a step starts nothing, and what was
  sent to it reaches nothing; which
  there are is looked at again only when that field changes; a started state reports to its starter, which hears
  which one it was; a state that is not running answers `unavailable`; a key holding a slash is reported and starts
  nothing; and stopping stops everything, the last started first. Under both orderings of two asks that add the same
  item after a wait, one is added, one is refused, and one state starts. Eight mistakes do not compile: reaching one
  of many without its key, one that is not declared, or one from outside the state that starts it; reporting what
  is not declared; leaving the starts out; naming a field that is neither keyed nor a list; giving a started state
  less than it marks `given`; and naming bare a state that has to be given something. `examples/threads.mts` runs on it: a
  thread for each title, told which it is, and the composer's draft for as long as a thread is open.
- **Reads and writes, with no ids** (`checks/loads-check.mts`, 13 checks; `checks/calls-check.mts`, 15 checks; `examples/commit.mts`, 12
  comparisons). `examples/commit.mts` is a slice of the app's commit surface: its status and the diff of the selected file as
  reads, and staging, unstaging and a push as writes. Two files staged at once are both under way and both gone when
  they end; the status is read again when the repository changes; selecting another file gives up the read of the
  first, and the backend is told; a refusal names its file; a push says how far it is, a second one while it is made
  is the same push, and a stopped one reports no failure.

  A read: asked when a field it names changes and not when another does; a field that only counts; nothing asked
  where there is nothing to ask for; only the last of two taken, the first given up; progress heard as a list; one
  for each item of a list, asked once, with what it found staying; an item taken out giving its read up; leaving the
  state giving up what it waited on, and entering it again asking afresh; how one ended not changing a field it is
  asked from. Under every ordering (553), the diff shown is of the file selected last.

  A write: one made for each key it is told to, and under way until it ends; making one changes no data; one under
  way not made twice, and made again once it has ended; giving one up telling the one answering; how one ended having
  it made again; progress heard as a list; made when the step commits, with the data as the handler left it; one at
  a time under way or not; leaving the state giving up what it was making and telling whoever reads that, and
  entering it again making nothing, where a read would be asked afresh; and a handler that throws having had nothing
  made. Under a seed's worth (3,000 each, of more than can all be run), two files staged at once are both
  staged with the status shown the last one read, and a push stopped at any moment leaves none under way and no
  failure.

  Thirteen mistakes do not compile across the two. The graph lists each read with what it depends on, each write,
  and which handler says to make which.
- **A step is one unit of the database** (`checks/rows-check.mts`, 48 checks). Every check is run twice: against rows in
  memory (`checks/store.mts`) and against elmdb through `@elmdb/ears` on a temporary database (`checks/store-elmdb.mts`), with the
  kernel given the `transact` of each and nothing else. A row and the data that counts it are kept together, and a
  subscriber told of the step can read the row. A step that writes nothing never takes the writer. A handler that
  throws after two writes leaves neither, and in the same step the handler beside it keeps its own, in one commit.
  An ask refused after it wrote has written nothing. A change that refuses, and a change the kernel will not make,
  take back their own rows and the handler's. Work that throws at once has written nothing, and so has where work
  goes when it fails, if that throws. What a state hears from a read it awaits and from a write it made, as each
  goes on and as each ends, are four handlers more: each in turn writes and then throws, and has written nothing
  while the other three wrote. A write after an `await` throws on its line, saying what to do, and the same
  write returned in the change is kept with the data. Work left before it returned writes nothing. What an ask wrote
  before it waited is kept when it is refused after. Two commands, each a unit of its own, are kept with the count
  in one commit, and a handler that refuses after they returned takes back what they wrote. Outside any step a
  command is still whole and a bare write is refused. A link to a thread written later in the step is refused where
  it is written and fails its handler alone, and so does a link to nothing. Rows that cannot be kept: the asker is
  told it failed, subscribers hear the state is gone and never the count the lost step made, an ask that was being
  answered is told it was abandoned, and one made after is told there is nothing to take it. Under all 420
  orderings of two imports, a create, a note and a handler that throws, the count a state holds is the number of
  rows kept, on each store. And on elmdb, a watch of the rows is delivered after the step that wrote them.
- **The rule as a property** (`checks/rows-property.mts`). Runs of handlers made from a seed: each writes, tells itself
  more, and ends made, thrown, refused or with a change that cannot be made, as an event, an ask, or an ask that
  waits. **One after another**, ten to a run, each run is held against a model of a few lines that knows nothing of
  the kernel and says the order as well: the rows kept, the count, whether each ask was answered as made, and that
  nobody was told of a step while it was still writing. 1,500 runs hold in memory and 150 on elmdb. Its first two
  failures were the model's, which had the events a handler raises handled before its change and depth first:
  they are handled after, in the order they were sent. **Under way together**, six to a run from two windows, each
  ask that waits waiting on work a schedule ends when it chooses: the order is then the schedule's, so the model
  follows what was handled in the order it was, and says what the rule makes of each. 200 runs under 25 orderings
  each hold in memory, and 20 under 10 on elmdb. A run that differs is reported with its seed.
- **A window hears of a step after its views show it** (`checks/views-check.mts`, 10 checks). A backend that keeps threads
  as rows, runs a view that counts them, answers an ask to make one and broadcasts that it did. A window that
  follows the view over the link notes the count each time it is answered and each time it is told. With the views
  told in a lane of their own, so that the schedule chooses when: asked for one thread after the other, the count is
  never behind under all 58 orderings, and asked for both at once, under all 8,884. Without the hold there is an
  ordering in each in which the window hears first, which is what shows the scenario can fail. On elmdb, whose
  views run on its own clock, three threads in a row are each in the view when the window is answered. What a
  state hears from a view is a handler too: one that writes and then throws has written nothing, on both stores.
  And a window that closes while its answer is held is told it was disconnected and is sent nothing after, while
  the window beside it is told and the backend goes on answering.
- **What a change to the kernel would let through.** Nineteen changes to a copy of the kernel, each taking out one
  part of the above, each fail a check: rows never undone; an event's, an ask's, a late change's, an edit's or a
  failed handler's failure counted as made; a stray field counted as made; what a view, an ask's progress or an
  ask's ending threw counted as made; a step that is not a unit; what leaves before the rows are kept; states that
  go on after rows are lost; an ask after the stop left waiting; nothing held for windows; and everything held
  released at once. Three of them passed every check until one was written for them, and two were caught by the
  property and by nothing else.
- **A check that fails says so, and does not hang** (`checks/checks.mts`). All seventeen check files run their checks
  through one runner. Every system a check makes is stopped when the check ends, however it ends, so one that fails
  part-way leaves nothing running to keep the process alive. A system in a check is given a limit on how many steps
  it will take, and says so when it reaches it; the app gives none, since an agent's loop is one thing leading to the
  next for as long as it runs.
  The graph tool's readings are synchronous, so nothing in their own turn can stop one that does not end: each is
  read on a thread of its own (`checks/analyser.mts`), which fails its case once the reading has spent `CPU_CEILING_MS`
  of CPU, saying where on the thread it was, or once the process has done no work for `IDLE_MS`. The tool run as a
  process of its own is stopped after `NEVER_ENDS`, the one clock in the checks, as a process's work cannot be read
  on every system the suite runs on.

  A check waits with `rest()`, until everything it started has come to rest, where it used to wait a number of turns
  someone had guessed was enough. The kernel says whether anything is under way in it (`idle`): work a state is
  doing, an ask being answered or waited on, something put off, something gathered. Thirty-six waits are now
  that. The counted turns that remain are of two kinds and neither is a guess at how long something takes: a check
  letting something begin before it acts, as in "search again before the first finishes", and the work a stand-in
  backend pretends to do. A kernel changed so that a read asks itself round without end used to keep the checks
  from ever finishing. It now fails one of them in a second, with "Still not at rest after 5000 turns".
- **Which views are followed follows the data** (`checks/follows-check.mts`, 16 checks; `examples/views.mts`, 13 comparisons): a view
  is followed from the moment its state is the case; what it delivers goes to its handler; a change to what it asks
  for follows it again and stops the one before, whose later deliveries are not heard; a change to anything else
  leaves it as it is; one is followed for each item of a list and stops when its item goes, each hearing with its own
  key; the list is looked at again only when it changes; a handler that throws changes nothing and is reported; a
  view declared by a state inside is followed only while that state is the case; a view whose delivery changes what
  it asks for is refused and reported; one view may lead another, two that lead each other are refused where the
  circle closes, and a change from anywhere else follows a view again as before; and stopping stops all of it. Six mistakes do not compile. `examples/views.mts`, the
  threads surface's three kinds of view, has no call that follows or stops following one.
- **An answer and its change cannot disagree** (`checks/answer-check.mts`, 13 checks with the three below): an ask that only answers changes
  nothing; one that answers with a change has made it by the time the answer is had, and subscribers hear of it in
  that step, once; an answer can come with a move that gives the entered state its data; a change that is refused
  fails the ask and changes nothing; two asks that each add one after a wait both count; and an ask whose answering
  state was left is abandoned with nothing changed. Under every ordering of three such asks and a close (24), the
  count is exactly the number of answers that said they added. Giving fields after an `await`, a move that leaves out
  what the entered state needs, and an answer of the wrong type do not compile.

  **A change may refuse** (three of those checks). A put that waits and a remove of the same id, under both
  orderings there are: a put that is answered was stored, and one that was not is told the id had gone, with the id.
  Both outcomes were run. The same put checking only before its work passes under the first ordering and is answered
  for nothing stored under the second, which exploring finds. `examples/threads.mts` had that fault: it checked the thread
  existed, wrote the reply for a while, then stored with `messages[threadId]?.push`, so a thread removed meanwhile
  lost the message and the asker was told it was sent. It refused `no-such-thread` where it stored, until
  the reply became the thread's own work: a thread now stores what it wrote in its own data.
- **The graph can be derived without running anything** (`tools/graph.mts`): states, moves, what each state answers, and
  which other states it reaches, read from handler return types by the TypeScript checker. An earlier version of it
  caught a handler dropped during a port.
- **Every ordering, not the one that happened** (`@apackdev/orderings`, `checks/interleaving-check.mts`, 8 checks). The kernel puts
  off everything through lanes: what crosses a link one way is a lane, and so are a system's frames. A lane keeps its
  order, as a socket does, and a schedule chooses between lanes. `explore` runs a scenario under every such choice,
  `sample` under a seed's worth, and a failure comes back with the choices that `replay` runs again. Run under every
  ordering there is: a second search started over a first shows only the second (6,836 orderings); a search cancelled
  at any moment has nothing arrive afterwards and lets go of what it held (60); progress, broadcasts and the answer are
  heard in the order sent wherever a click lands (23,259); work that finishes after its state was left changes
  nothing (3). Two windows on one backend, one closing at any moment, has too many to run and is sampled (5,000 from
  one seed), which the result line says. And the check that the tool finds anything: the same search with its results
  taken from a broadcast passes under the first ordering, fails at the fifth, and fails the same way on replay.
  Mutating a copy of the kernel confirms the checks: no hand-over before an arrival, a late result applied, and an ask
  that never settles each fail one.

  It found a defect on its first run that no ordering was needed for: a move that also changed outer data started the
  entered state's `run` before the data was applied, so `run` read the old value. `examples/search.mts` had it and its output
  did not show it.
- **The three examples check what they leave behind.** `examples/search.mts`, `examples/threads.mts` and `examples/views.mts` print what happened
  for reading, and after each step compare where every state is and what it holds against what it should (5, 16 and
  13 comparisons). Before this they printed and exited 0 whatever happened, which is how the defect above ran
  unseen. A search result carries the text it matched, so the comparison says which search found it; putting the
  defect back in a copy of the kernel fails `examples/search.mts` at "it searched for the second query".
- **Failing goes somewhere, and breaks nothing** (`checks/failure-check.mts`, 13 checks): work that fails later, or at once,
  goes where `failed` says with what it threw; a state left while asking has not failed and nothing is reported; work
  that fails after its state was left changes nothing and is reported; a handler that throws changes nothing and the
  next event is handled; a `failed` that throws is reported; a release that throws does not stop the others; an ask
  whose handler throws is answered `failed` and reported where it threw, which may be another process from the asker;
  a state that tells itself without end is cut short after ten thousand things, reported, and takes events
  afterwards; and an async `run` without `failed` does not compile. Before this a `run` or a handler that threw at once escaped the step
  and left the kernel refusing everything after it.
- **What was not made has said nothing** (`checks/unsaid-check.mts`, 27 checks): a handler that throws, or whose
  change cannot be made, has told no state, raised nothing and broadcast to no window, and what was said before
  and after it keeps its order; an ask whose handler throws or refuses, or whose change throws, refuses or cannot be
  made, has also reported no progress and asked nothing, the ask it made is ended so that nothing waits on it, and
  what leaves its step is its answer alone; work that fails at once and a `failed` that throws have said nothing; and
  in a window, where no database is behind the system, the backend is told nothing and an ask across the link is
  never asked. The model the rows property is held against says the same of every run (`checks/rows-property.mts`).
- **Leaving mid-ask unwinds, and nothing hangs or crashes** (`checks/leaving-check.mts`, 8 checks): a `run` awaiting an ask
  when its state is left has its `finally` run and its lock released, and nothing after the ask runs; the trace says an
  ask was left and reports no failure; an ask inside `Promise.all` ends too; the answerer's `signal` aborts, and a
  handler that was itself asking unwinds; a handler that throws because its `signal` aborted is reported as having
  stopped, not failed; an ask started and never awaited leaves no unhandled rejection; an answer
  that arrives in time is unaffected; and an event handler asking for `ask` does not compile.
- **Progress keeps its place** (`checks/progress-check.mts`, 6 checks, a backend and a window with the window's frame held
  by the check): two hundred pieces arrive as one list; a broadcast sent between two pieces is heard between them;
  something the user does while progress waits is handled after it; another ask's answer is not ahead of progress
  sent before it; a frame hands over what waits when nothing else arrives first; and stopping a window mid-ask leaves
  nothing unhandled.
- **Components render only for what they read** (`src/vue.ts`, `checks/vue-check.mts`, 24 checks). These are Vue components
  mounted with Vue's own runtime, into a tree of plain objects in place of a page, and what is counted is how often
  each rendered. Every check runs twice: with the components written as render functions, and with the same
  components written as templates and compiled by Vue's compiler, reading the state with no `.value`. One more, for
  templates: what a template sends on a click reaches the state. A change renders only the components that read that field; a change in one of many renders that
  one and neither the others nor the list, since each of many is a state of its own; one added renders the list and the new one; one removed is gone without
  its component rendering with nothing to show; fifty changes before Vue renders are one render; a component reading
  two states never sees one ahead of the other, and renders once for a step that changed both; a handle that follows
  a prop reads the other state when the prop changes, and the one it left is no longer mirrored; one that is not
  running renders as nothing and renders again when it starts. With three hundred cards a change in one still
  renders one, and there is one mirror for each state however many components read it, and none once nothing does.
  Five mistakes do not compile: a state the window does not run, an event it does not take, one of many without its
  key, reading one that may not be running without saying what if it is not, and asking.
- **A template is held to the same types** (`type-tests/vue-templates/Board.vue`, checked by `vue-tsc`). A component file written
  as the app writes one. Inside `v-if="within(board, 'open')"`, or `v-if="board.at === 'open'"`, the data of that
  state can be read; inside `v-if="card"`, or with `?.`, what a card holds can be; a `v-for` over a field and a
  `send` from a click are typed. Six lines are marked as having to be errors and are: reading the data of a state
  the board may not be at, reading a card that may not be running, a field there is not, an event the board does not
  take, an event without what it declares, and a state there is not to be inside. With the marks taken out the
  compiler names each, on its line, in a sentence: `Type '"SHUFFLE"' is not assignable to type '"ADD" | "RETITLE" |
  "OPEN" | "CLOSE"'`.
- **A reader is handed the state's own values** (`src/mirror.ts`, `checks/binding-check.mts`, 18 checks, with
  `@vue/reactivity`'s `effect` standing for a component's render). A change inside a field runs every reader of that
  field and no reader of another; a reader of one part through a computed runs only when that part was replaced; a
  move runs the reader of where the state is, and the mirror gains and loses the fields the states do. What a reader
  is handed is the state's own object, and what a change did not touch is the same object after it; an object read
  from a state is the one the state finds when it is sent back; what is read can be cloned; a value that is not plain
  data is handed over as it is and is not frozen; a field replaced by an equal value runs its reader; and nothing a
  reader is handed can be written. One of many, reached from outside by name and key: a change in one runs only that
  one's reader; one that is not running reads as nothing, and its reader runs when it starts and when it stops. A
  reader of whether one write is pending runs for that one and not for another (`checks/calls-check.mts`). The same file
  checks a window's frame: the next paint while it shows, the next turn while it is hidden, and what was waiting
  handed over once when it hides. Six changes to a copy of the kernel and the mirror each fail a check: nothing
  frozen, everything frozen, a copy handed out, an equal value not written, a field the state no longer has kept, and
  what is under way written whole.
- **Progress gathered into batches** (`measure/append-cost.mts`): the measurement above, and the search and threads examples,
  which now make one change per batch.
- **A draft** (`src/draft.ts`, 139 lines; `checks/draft-check.mts`, 19 checks) for what a hand-built one gets wrong: the old
  value untouched, what was not edited kept as the same object, an edit that changes nothing returning the very same
  value, the same place read twice being the same draft, arrays through `push`, `splice`, `sort` and `length`, keys
  added and deleted, one part of the draft assigned to another, what is not plain handed over as it is, and a draft
  kept past its handler refusing to be used, and the three refused mistakes. `checks/kernel-check.mts` holds twenty-one on
  what the kernel does with a change: subscribers told which fields of a state changed in a step and told nothing when
  a handler changed nothing, a move that edits a draft, and each refused edit reported with the data left as it was.
  A change that cannot be made is refused whole: an edit that adds or removes a field, reported with the line that
  tried; a good write before a bad one, not made; fields with a stray one among them, none taken; and a move with a
  stray field, to a state that is not there, or without what the state needs, refused before anything is left or
  entered. The three examples and the interleaving, progress and leaving checks run without one being reported.
  What a state holds is frozen all the way down, and what is not plain data is not; a handler that writes to what the
  state holds changes nothing and is reported; and an object a state is handed can no longer be written to by
  whoever kept it. A field assigned to, what a field holds assigned to, a list changed in place, and either done
  to what is read from a state do not compile; a write through a helper that takes what it is given as writable
  does compile, and still changes nothing and is reported.
- **`within` narrows by path** (`src/types.ts`, used in `examples/threads.mts`): inside `thread` the thread's id can be read,
  inside `thread.sending` the streamed text can, and a state that does not exist does not compile.
- **Mistakes that do not compile** were checked at each stage with `@ts-expect-error`: a state missing from a
  definition, entering a state without its data, reading a field of a state it is not in, an answer of the wrong type,
  an undeclared refusal, telling a state an event it does not take. Three about a refusal's data are in `examples/threads.mts`:
  refusing without the data a kind declares, giving data to a kind that declares none, and reading that data before
  the kind is checked.
- **Steps were measured against plain actor delivery** on an earlier version of the prototype: an observer saw states
  disagree twice without steps and never with them. That measurement is not in this folder.

## What to build around it

The design is the smaller half of the value. In the order they would pay:

1. **The Vue binding, in a window.** `useState` is the app's own, with the same things promised over either kernel
   ([What a component reads](#what-a-component-reads)), and it is checked by rendering, by a compiled template and
   by `vue-tsc`, and runs in a browser. What a check cannot say is what Vue's devtools would show of it, as Pinia's
   do of its stores: [deferred](deferred/vue-devtools.md).
2. **Tests that replay interleavings.** The risk in this design is ordering: a result that arrives after its state was
   left. The prototype has this, under What the prototype proves: the schedule, now `@apackdev/orderings`, a package of
   its own that apack-link's specs are run under too. What is left is its place in the
   harness, so that a pack's spec runs a scenario under every ordering the way it runs a case today, and a reduction
   that skips orderings differing only in two things that cannot affect each other, which is what would let two
   windows be run in full. This is the strongest reason to own the kernel.

   Two things to take from fast-check's scheduler, which is the nearest tool in JavaScript. **Scenarios that are
   generated.** It runs model-based tests through its scheduler: a random sequence of commands, under a random
   interleaving. A state here declares every event it takes, so what a user does can be generated from the
   declaration, where the prototype's five scenarios are written by hand. **Time as something the schedule picks.**
   When a timer is pending, "go to the next timer" is one more thing that can run next. That is how a delay enters a
   schedule, when delays exist. What the prototype already does that fast-check does not: it runs every ordering
   where fast-check samples, and it waits a turn of the event loop to know that everything has settled where
   fast-check waits fifty microtask ticks and takes the quiet for it.

   Built: `@apackdev/state/testing` has every ordering (`everyOrder`, from `@apackdev/orderings`), scenarios generated from the events a
   state declares (`fromEvents`), and a clock the schedule owns (`schedule.clock`). The reduction is not built.
3. **The graph as a recorded file.** `tools/graph.mts` is a script. As a recorded file per feature, with `:check` and
   `:update` halves like the API reports, a change to a state's graph shows in the diff. The same data gives pack rules:
   a state never entered, an event nothing takes, an ask nobody asks, and **a cycle of asks**. A answering an ask by
   asking B, while B answers by asking A, is the oldest fault of request and answer between actors: in Erlang it is the
   `gen_server` deadlock, and Orleans checks its call chains for it. Here nothing blocks, and both asks wait for good,
   since by design no ask times out. The graph already holds who each state's ask handlers ask, so a cycle is found
   without running anything. That is the whole of the checking worth having.
   Exploring the graph for a state with no way out, or an event a state does not take, was considered and left out:
   the first reports every state that is meant to be an end, and the second every event handled further up, which is
   where most handlers sit.

   Built: each example's graph is recorded in `etc/graphs/`, held to the source by `graph:check`. The pack rules and
   the check for a cycle of asks are not built.
4. **The step log.** A step is already one whole unit: its cause, the handlers that ran, the data that changed, and
   what left the system. Recorded, it gives a bug report that replays to the same state, a test made from a recording,
   and a timeline in the Logs surface that shows what one click caused across every state it reached. What crosses a
   link carries the step that sent it, so that a step on the backend names the step in the window that caused it, as
   Effect's `Machine` parents the span that handles a request to the span that sent it. The log holds which event and
   which fields changed, never what an event or an ask carried: Effect copies a request's fields into its span, and a
   payload is where a key or a document's text would be.

   Built: a system given `log` is told of each step as it ends ([design.md](design.md), "A step's log"). Recording
   one to replay, and a step on the backend naming the window's step that caused it, are not built: the second is a
   cause carried across the link, which `@apackdev/link` already carries.

   Built beside it: `@apackdev/state/inspect`, which reads the logs of several systems as one timeline, says what is
   under way, what was ignored and which declared moves were made, and gives each step the steps it came of. What
   the log had to say for that, it now says:

   - An ask and everything of it, and a view and its updates, carry one `id` in the system that logs them. An ask
     its asker gives up is said (`sent: cancelled`), since nothing else tells a reader the ask is over: a cancelled
     call left only `handled: cancel`, by the call's name, and a load left at a move left nothing.
   - A follow and its unfollow are said wherever the view is served, and an unfollow is said whether or not the
     link still holds the view.
   - What ends outside any step is said first in the next step logged. A window leaving its backend takes no step
     and opens no unit to stop following (`link-check`, "detaching a window port stops all views directly in zero
     steps"), and an ask is given up outside a step when the work that made it ends. Said late is the cost; a step
     taken to say each was the alternative, and it would take a step at the limit, open a unit as a link ends, and
     put a step between a handler's end and its answer.
   - What came through a port says so (`across`), with the side it came from. Without it a tell from a window and
     the same event sent on the backend are one line in a log, and an edge between systems is a guess.
   - What moved a state says so, and where to (`handled.at`). A step handles everything queued in it, so an event a
     state took and the event it raised in taking it are one step: `changed` says the state moved, and only the
     handled thing can say which of them moved it. Read off the first thing handled, a move was given to an event
     that made none.
   - Where a state was started in a step is recorded directly in `StepLog.handled` (`{ kind: 'start', ref, at }`)
     in exact chronological order among everything else the step handled across all refs. Without it the inspector
     had to reconstruct placement ordering against moves, and relative ordering across distinct refs started between
     the same two handled entries was lost.
   - What an earlier step led to says which (`handled.since`), where no `id` does: a timer's expiry, what a state's
     work came to, and what work or a listener sent after its step was over. It is the number of the step, kept as
     the timer is armed, the work begun, the scope made. Without it a chain of causes ended at every timer and at
     everything work did after its first wait.
   - An ignored event says why (`'internal'`, `'unhandled'`). The inspector read that from what the kernel traced,
     word for word.
   - A step the kernel threw out of keeps its number. A defect is stamped with its step as it is reported, before
     the step is known to end; the next step, given the same number, was taken for the one that reported it.

   **A state is a ref in a system.** A feature's system and its surface run under one ref, in two systems. Coverage
   is one overlay for each system that ran a ref, and `explain` is told which system where it matters. Each call of
   `hooks(name)` is one system: a second under a name is recorded as `name (2)`, since its steps count from 1 again
   and a step is told by its system and its number.

   **Between systems, an edge is given only when one message could be the one.** A log says where a message went
   and what it was called, never which. So the inspector keeps what was sent under each name and gives an edge when
   exactly one of them could be what a step took: all that is waiting is one window's (a link keeps one sender's
   order), or a window has one broadcast it has not taken. Two windows that told a backend the same thing, a burst
   of broadcasts, an ask given up with another behind it, more waiting than the limit keeps: no edge, until as many
   have been taken as were waiting. An arrival nothing sent explains (a sender that is not inspected, a port joined
   in the same turn so that the taker is logged first) turns its name off. A missing edge under-explains; a wrong
   one misleads, and `inspect-order-check` holds every edge to what was really taken, under every ordering. What
   this cannot know is a tell or a broadcast a link dropped as it closed, and which windows were joined when a
   broadcast left: a window hooked before a broadcast it was never sent is never caught up under that name, so it
   is given no edges there rather than wrong ones. Exact edges are the cause carried across the link, above.
5. **A pack rule against a promise nobody awaits.** The kernel keeps a dropped ask from taking the process down, but
   the code that dropped it also never sees its answer or its refusal. `no-floating-promises` over pack sources, as a
   pack rule beside the others, refuses it for every pack.
6. **A pack rule against a swallowed `Cancelled`.** A `catch` in `run` or in an ask's handler that can take a `Cancelled` has to
   rethrow it. One that does not lets the code carry on after its state was left. The kernel already drops what that
   code returns and raises `Cancelled` again at its next ask, so what the rule protects is a side effect outside the state,
   a file written or a process started, made by code that should have stopped. Refusals come back as values, so
   ordinary code has no reason to catch around an ask and the rule should fire rarely.
7. **The rough edges the examples showed.** The two under Not built about fields: a default that still has to be
   given, and names unique along a path.
8. **Affordances, once the graph is a recorded file.** Every state declares what it takes, so the app can answer what
   can be done right now on any surface, with each event's name and the type of its fields. An agent driving the app
   asks that instead of reading the screen, and the answer is right by construction. For this product it is the
   capability most worth having, and no state library offers it. It is last because it reads the same data the recorded
   graph holds, so it is small after item 3 and a second extractor before it.

Deliberately not built: parallel states, history states, a visual editor, and a general-purpose library for other
projects. Each would loosen the fit to this app.

## Not built

- **The rest of the commit surface.** Reads and writes are built and checked on a slice of it: five of its 54 asks,
  two reads and three writes. What the slice does not show is the other 49, and whether "a state when what the surface takes
  changes, an awaited ask otherwise" stays a clear rule across them. The asks the panel reads as under way by id
  today (a commit, a checkout, a worktree change, signing in) are the ones to try it on.
- **What is left of what a state starts and follows.** Rule 14 is built and checked on two examples. Not built: the
  brain, the bus and the shell on it, which are the app's own cases: a flow per run, a surface per pack, a system per
  registration.
- **A check for a cycle of asks.** Two systems that each answer by asking the other wait on each other without end,
  and nothing reports it. It is a pack rule over the recorded graph, under What to build around it.
- **A bound across steps.** A step is cut short after ten thousand things. Two systems that tell each other across a
  link without end are a step each, and nothing bounds that; a schedule stops a run that has not come to rest. This
  one is left as it is on purpose. A count of how many things led to this one, cut off at a limit, was considered:
  an agent's loop is one thing leading to the next for as long as it runs, and so is reading results a page at a
  time, so a limit would stop what the app is for. A circle of views is different, and is refused (rule 14), because
  what a view is asked for is declared and a circle among declarations is a mistake whatever its length.
- **A peer that is not a window.** Built: any system can name a tell-only peer with
  `peer(name, peer)` (`PeerPort = Pick<Port, 'tell'>`, matching both a full `@apackdev/link` `Port` and a
  one-method sink), declare optional `peers` on `Net`, and send to it via `tell({ peer: name }, event)`. Tells
  deliver `peer.tell(name, event)` after the step commits with no view hold (or record `outcome: 'dropped'` in
  `StepLog.sent` if no peer has the name).
- **Field names unique along a path** are enforced at compile time (`NoShadowedData`) and at runtime (`cannotBegin()`).
- **A field with a default still has to be given** when entering its state, because the types cannot see the default.
- **A state that is kept.** A flow that goes on after the app starts again is expected, so a state has to be
  able to outlive its process: where it is and its data, as they stood at its last step. It is not designed.
  What is decided is its outline:
  - *A state says it is kept; the rest are not.* A run is. A surface is not, and neither is a backend state that
    only follows its rows, which is rebuilt from them as now.
  - *It is kept in the step's unit.* Where a state is and its data are written with the rows the step wrote, so
    the three are kept together or not at all, and what the step said can be kept beside them
    ([deferred](deferred/durable-outbox.md)). Kept anywhere else, a crash leaves a state that disagrees with its
    rows.
  - *A kept state says what it does when it is brought back.* Starting its work again is right for a search and
    wrong for a message that was being sent a day ago, a model that was being called or an action half run. So
    work that was under way is not started again unasked: the state is told it was brought back and returns what
    happens next, as `failed` does for work that threw.
  - *What is kept is a stored format.* It is the state's declared data, and a change to that is a change to what
    is stored. Nothing is kept stable until a release has users; from then a kept state's data changes with a
    step that brings the stored one forward.

  Open: what brings a kept state back and in what order among those it started and those it asked; what an ask
  it was answering is told; and what its views and its calls are on the way back. The brain is ported first,
  with runs that end with the process as they do now.
- **Rows** ([Rows](#rows)): the rule is proven on elmdb. What is left:
  - *Write-conflict checks on elmdb v3.* `checks/write-conflict-check.mts` currently runs on the memory store alone
    (`checks/store-elmdb.mts` implements neither `scan` nor `otherProcess`). When `elmdb` v3's lazy writer lands,
    `checks/store-elmdb.mts` implements both and `checks/write-conflict-check.mts` runs on both stores (as
    `checks/rows-check.mts` and `checks/views-check.mts` do), so the memory model is held to the engine.
  - *A step that must be on disk before it answers.* `transact` takes `durable: true`; a handler has no way to ask
    for it yet. It is one more key on what a handler returns, and is added when a handler needs it.
  - *Restart.* Nothing here kills a system between something done outside and the row that records it. That is
    checked against the first ported feature that does both, since what is to be found again differs by feature.
  - *The brain*, whose decisions are under [What it does not cover](#what-it-does-not-cover): the run history a
    peer that is told and not written, a step type's handler returning its result, and an action keeping units of
    its own. A scripted slice in `examples/brain.mts` and `checks/brain-check.mts` exercises dynamic trigger events
    (handled through one declared `TRIGGER` event), recursive subflows (`starts`), commit-time `runHistory` peer facts
    with step-stamped `now`, `sleep(ms)` delays, failing steps, a final step stopping its siblings, and `KILL_BRAIN`
    cancellation. Left to check when porting the real brain: crash mid-step and recovery, database intent rows and
    whether a bare write at the top of a state's own work is inside a unit (the create and update steps make one), and
    real step executors / model calls.
- **Delayed transitions and history states.** History states are absent (the app uses none). Monotonic delays and
  step-stamped time are built: a system takes a structural `Clock` (`now` and `after`, matching `@apackdev/clock`'s
  `controller.clock` and `@apackdev/orderings`'s `schedule.clock` via `onSchedule(schedule)`), stamps `StepLog.now`
  and `scope.now` once per step, and offers `scope.sleep(ms)` in `run` and `answers` with cancellation on exit or
  completion. Wall-clock deadlines (`until(wallTime)`) are [deferred](deferred/wall-deadlines.md) until kept states
  arrive.
- **Outside work and work-scoped `defer`.** `scope.outside((signal) => …, options?)` in `run` and `answers` hands
  outside work the work lifetime's signal (never calling it once its owner has gone), turns synchronous throws into
  rejections at `await`, ends with `Cancelled` when its owner goes, and takes an optional cleanup lifetime (`{ defer }`,
  `{ onExit }`, or `{ onCancel }`) so acquired resources do not leak if the state is left before the work resumes.
  `scope.defer(release)` registers work-scoped cleanup that runs last first alongside `onExit` (returning a function
  that takes `release` back without running it); releases start synchronously before the next `enter`, returned
  promises are not awaited, and throwing or rejecting cleanups become `Defect`s. Nested scopes with `all`, `race` and
  `timeout` are [deferred](deferred/nested-scopes.md); work written as a generator, `take(event)`, and `update()` in
  `run` are [will not do](wont-do/generators-take-and-update.md).
- **A read or a write of the state's own.** `load`, `single`, `each` and `many` take an options object with `work` in
  place of a system and an ask, for work that is no system's to answer. It is given what `args` made (with its
  parameter inferred from `args` or the call's `input`, preserving `readonly`) and a `signal`, starts as the step that
  asked for it commits, and gives an outcome to `done` as an ask does: `ok`, or `failed` with what it threw. So outside
  work that a state reads or writes is declared, and what follows it is a handler: apack's pack frontends, entity
  opening and unreachable page wait for a client's call in a `run` and guard each `await` by hand. It has no `progress`,
  and is logged as `work` among what was sent, by name.
- **The kernel's own rough edge.** Reading a state that has ended throws.

## Costs

- **No ecosystem.** No visualizer and no community knowledge; models and people know XState.
- **Edge cases.** XState has years of fixes that a new kernel would rediscover.
- **Compile errors are deep.** A missing `failed` is reported as the whole state not being assignable, with the line
  that says so, "Property 'failed' is missing", third after two of printed types. Every rule the types hold is reported
  this way. Nobody has yet met these errors while writing a feature, and the first port is where their cost shows.
  [errors.md](errors.md) says what each one the type tests hold means. What the compiler takes over many states is
  measured (`measure/compile-cost.mts`, recorded in `bench/`): about 11 ms and 800 types a state, linear to 300
  states, where it uses about 460 MB.
- **Static analysis needs the compiler**, and is as precise as the helper types: a loosely typed helper blurs the graph.
- **A discipline XState avoids by forbidding it.** After an `await` in `run` or an ask, code should only return. The
  kernel drops what a stale task sends through it, and cannot stop a side effect that bypasses it.
- **A transaction ends at the database.** A step is whole over data, rows and what is sent, and over nothing
  outside: git, files, models and the run history keep their own time ([Rows](#rows)).
- **A check before a wait proves nothing about after it.** The change that comes with an answer can check again and
  refuse. What a handler told others or sent as progress on the strength of the earlier check has already gone, and
  no design that does not block can take that back.

## Order of work

1. **The app's code brought to this design's vocabulary on XState.** Done, in apack, and merged (apack's plan,
   "What is already done here").
2. **The kernel built here**, as `@apackdev/state`, with no dependencies at run time, from the prototype and with its
   checks: the schedule and every ordering, the refusals, what must not compile. It takes the `transact` a step is
   run in ([Rows](#rows)) as something it is given, so that it names no database. Done, with what holds it to that:
   checks as specs, run in Node and in a browser, type tests held to TypeScript 5.7, an API report, mutation testing,
   a release of each commit as `pkg-<commit>`, and a kit for packs' checks (`@apackdev/state/testing`).
3. **The kernel on a link.** Done. Each system exposes `port` (matching `@apackdev/link`'s `Port` structurally with
   no runtime dependency) and `attach(port)` (returning a detach callback), with no in-memory `connect(System)` or
   kernel-side hold. A backend's `port` passes straight to `join(link, backend.port)` with its views' `caughtUp`, and
   `@apackdev/link` owns the single per-connection hold. `@apackdev/state/testing` exports `connect(window, backend,
   schedule?)` over `@apackdev/link`'s `memoryPair`, `dial`, `listen` and `join`, so every check exercises the real
   link.
4. **What is left of the kernel itself**: [Not built](#not-built).

What the move changes in apack's tree, in order, from installing the packages to removing XState, is apack's plan:
`docs/plans/apack-state.md` in spankyed/apack. There is no bridge: the two kernels never run on one bus.

## The name

`apack-state`, and as a package `@apackdev/state`. What a pack author writes is a state and what a component reads
is one, so the package is named for it: `state<…>()({ … })`, `useState`, `@apackdev/state`. The runtime inside it,
which runs states in steps, is the kernel.
