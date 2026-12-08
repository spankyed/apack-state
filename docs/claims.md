# Claims

Everything the kernel says of itself that could be false, and what holds each so far. Written by
`npm run claims:update` from `tools/claims.mjs` and the `// holds:` lines in the tree, and held to them by
`npm run check`. Do not edit it.

A claim is held, for one kind of evidence, by a file of that kind that names it: over an entry of the list the
kind’s suite exports where it has a suite, and in a file the kind’s project names where it has a project.
`npm run gate -- <stage>` lists what a stage still needs.

## Stages

| Stage | Is | Needs | Held |
|---|---|---|---|
| 1 | The contract and the reference | 84 | 84 |
| 2 | Exemplars and the typed door | 14 | 14 |
| 3 | Models | 24 | 24 |
| 4 | The kernel and the simulated host | 90 | 90 |
| 5 | The runtime | 10 | 10 |
| 6 | apack moves | 0 | 0 |

## Kinds of evidence

| Kind | Is | Lives in |
|---|---|---|
| conformance | A case of the suite every kernel is run against, the reference first | `conformance/` |
| types | A program that must not compile, or must | `type-tests/` |
| exemplar | Something apack needs, written the way apack would write it | `exemplars/` |
| model | A small system on a model host, run under every order its parts can land in | `models/` |
| differential | The host on simulated ports under every order, and the kernel held to the reference on programs drawn from a seed | `checks/differential/` |
| real | The runtime on a real store, clock or transport | `checks/real/` |

## A step

| Claim | Says | From | Evidence |
|---|---|---|---|
| `step.input-frozen` | What an input hands a handler, an event, an ask’s arguments, what a start gives, what work gave or reported and how an acquire or a release ended, and what a handler raises or tells, is frozen through before anything sees it, so no handler makes the input it was given another input. Freezing reaches plain objects and arrays through every own key, listed or not, text or symbol, and calls no getter. A plain value that reads a key through a getter, at any depth, is not one value and is taken nowhere: a definition holding one is not defined, a change holding one is refused, an event, an ask or a start holding one is a defect that runs no handler, the ask answered that it failed, and work that ended with one has failed, while an acquire or a release that does not say it failed is taken to have gone well, whatever else it says, so that what may be held is released. A value that says a key is a field and reads it through a getter is found once it is frozen, when it can no longer say so. What is not taken is left as it was, none of it frozen. An input’s own fields are each read once and through no getter, and an input that reads one through a getter is a defect and nothing else. Any other value is opaque: never frozen, never read, and its owner’s to keep unchanged. | review of pull request 192 | conformance, by stage 1: `conformance/edges.ts`, `conformance/step.ts`<br>differential, by stage 4: `checks/differential/kernel.test.mjs` |
| `step.function` | A step is a function of the configuration and one input: given the same two, it gives the same new configuration and the same list of outputs, and it never throws, whatever it is handed: what is no input, one that is not a plain object, is of no kind or does not say what its kind must, is a defect and gives back the configuration it was given, and work that ended without saying how has failed. That is for inputs and data that are plain values, and for values that are not plain as long as their owner keeps them unchanged. | settled-writes RFC §11 rule 1 | conformance, by stage 1: `conformance/edges.ts`, `conformance/step.ts`<br>differential, by stage 4: `checks/differential/kernel.test.mjs` |
| `step.nothing-outside` | While a step is worked out nothing outside the kernel happens: no work is launched, nothing is sent or answered, no timer is set and nothing is acquired. Each of those is an output. | settled-writes RFC §11 rule 1 | conformance, by stage 1: `conformance/step.ts`<br>differential, by stage 4: `checks/differential/kernel.test.mjs` |
| `step.takes-only-its-input` | A step reads no clock, makes no identifier from outside and draws no random number. The time is in its input, and every identifier it makes follows from the configuration. | settled-writes RFC §11.2 rule 1; docs/design.md, What a step takes from outside | conformance, by stage 1: `conformance/step.ts`<br>differential, by stage 4: `checks/differential/kernel.test.mjs` |
| `step.whole-or-none` | A handler that throws, or returns a change that is refused, leaves nothing of itself: not its change to data, not the rows it wrote, not what it said. What other handlers of the same step did is kept. | legacy guarantees, Atomicity and delivery; paper §5.1 | conformance, by stage 1: `conformance/edges.ts`, `conformance/step.ts`<br>differential, by stage 4: `checks/differential/kernel.test.mjs` |
| `step.stale-takes-none` | A delivery that belongs to something its state no longer holds takes no step: no handler runs, nothing is logged and no step number is used. It is judged when its turn comes, not when it arrives. | legacy guarantees, Atomicity and delivery; paper §5.1 | conformance, by stage 1: `conformance/step.ts`<br>model, by stage 3: `models/index.ts`<br>differential, by stage 4: `checks/differential/kernel.test.mjs` |
| `step.runaway-halts` | A step that would run more handlers than its budget is reported as a defect, once, and ends as halted: what it had accepted is committed, the rest of what it had to handle is dropped, and later inputs are still taken. What it has to handle is its own queue and each update of a batch of progress. | legacy guarantees, Atomicity and delivery; paper §5.3 | conformance, by stage 1: `conformance/progress.ts`, `conformance/step.ts`<br>differential, by stage 4: `checks/differential/kernel.test.mjs` |
| `step.replays-on-conflict` | A step whose commit is refused for a write conflict is run again from the same configuration and input, and nothing of the refused run is observed. | settled-writes RFC §11.1 | proposed: Follows from the three rules; nobody has decided it is in the first build. |

## Handlers

| Claim | Says | From | Evidence |
|---|---|---|---|
| `handler.synchronous` | A handler is synchronous and is one step. An `async` function where a handler goes does not compile. | settled-writes RFC §2.6 rule 1 | types, by stage 2: `type-tests/door.ts` |
| `handler.innermost-first` | Of the states on the active path that handle an event or an ask, the innermost handles it. | paper §4.2 | conformance, by stage 1: `conformance/handlers.ts`<br>differential, by stage 4: `checks/differential/kernel.test.mjs` |
| `handler.later-failure-keeps-earlier` | A handler that fails does not undo an earlier handler of the same step that told it something. | paper §5.1 | conformance, by stage 1: `conformance/handlers.ts`<br>differential, by stage 4: `checks/differential/kernel.test.mjs` |
| `handler.said-in-order` | What a handler raises, and what it tells states of its own system, is handled in the same step, after the handler returns and in the order it was said. What it says is an event, a plain object whose `type` is text, and whom it tells is a state by its address, which is text, or a peer as `{ peer }` whose name is text; a handler that says what is none, or tells what is neither, has failed, and nothing it did is kept. Whatever a handler’s scope refuses to do fails the handler, whether or not the handler catches what was thrown. | paper §5.2; legacy docs/api.md, Handler & work scopes | conformance, by stage 1: `conformance/edges.ts`, `conformance/handlers.ts`<br>differential, by stage 4: `checks/differential/kernel.test.mjs` |
| `handler.internal-is-inside-only` | An event a state declares as internal is handled when that state raises it, and ignored when it comes from outside. | legacy docs/api.md, Def keys | conformance, by stage 1: `conformance/handlers.ts`<br>differential, by stage 4: `checks/differential/kernel.test.mjs` |
| `handler.scope-ends-with-it` | What a handler was given to raise, tell, set timers and refuse with throws once the handler has returned, and does nothing. It is dead before the change the handler returned is made, so nothing that change calls can use it. | docs/design.md, A step | conformance, by stage 1: `conformance/edges.ts`, `conformance/handlers.ts`<br>differential, by stage 4: `checks/differential/kernel.test.mjs` |
| `handler.returns-a-change` | What a handler returns is a change, `{ at?, data? }`, or nothing. Anything else is refused and nothing the handler did is kept: another key, a path that is not text, data that is not a plain table of fields, a field no state on the path declares, and what could be awaited, an object or a function whose `then` is a function, as a change, an answer or what `prepare` gives. The fields of a change are the ones its data lists as its own. | docs/design.md, A step | conformance, by stage 1: `conformance/edges.ts`, `conformance/handlers.ts`<br>differential, by stage 4: `checks/differential/kernel.test.mjs` |

## Moving

| Claim | Says | From | Evidence |
|---|---|---|---|
| `path.leaves-then-enters` | A move leaves the states its new path does not share, innermost first, then enters the rest, outermost first, on to the state each one with states starts in. Naming a state the path is in or under leaves and enters it again, and a move to no state, or to the root, is refused. | paper §4.2; legacy docs/api.md, Def keys | conformance, by stage 1: `conformance/path.ts`<br>differential, by stage 4: `checks/differential/kernel.test.mjs` |
| `path.enters-in-order` | Entering a state acquires what it holds, launches its write and then its standing work, and runs its setup, in that order. Leaving it takes back its timers, drops its work, releases what it holds and ends what was kept under it. | docs/design.md, A step | conformance, by stage 1: `conformance/path.ts`<br>differential, by stage 4: `checks/differential/kernel.test.mjs` |

## Data and definitions

| Claim | Says | From | Evidence |
|---|---|---|---|
| `data.goes-with-its-state` | A field belongs to the state that declares it: it starts as declared each time the state is entered, is gone when the state is left, and is read only by handlers of that state and of the states inside it. | paper §4.1 | conformance, by stage 1: `conformance/path.ts`<br>differential, by stage 4: `checks/differential/kernel.test.mjs` |
| `data.given-is-given` | A state is not entered, nor started, while a field it marks as given has not been given: the change is refused. | legacy docs/api.md, Defining states | conformance, by stage 1: `conformance/path.ts`<br>differential, by stage 4: `checks/differential/kernel.test.mjs` |
| `data.definition-checked` | A definition is not started, and that is a defect, where a state declares a field that a state above it declares or one named `__proto__`, has states and no state to start in, has a state whose name is empty or holds a dot, declares a write under a state that declares one, postpones what is not a list of names, declares work, a hold, an answer, a handler, a timer or an invariant without the functions it is called by, declares a table that is not one, a timer for what is not a time to wait, or is given what is not a table of fields. A start of one is a step that says it was refused, and nothing throws. | legacy docs/api.md, Defining states | conformance, by stage 1: `conformance/edges.ts`, `conformance/path.ts`, `conformance/reconcile.ts`<br>differential, by stage 4: `checks/differential/kernel.test.mjs` |
| `data.names-shared-alike` | A state declares no call, read or timer whose name a state above it declares, and no call named as a read of its own: calls and reads are shown under one `pending`, and timers apart under `armed`, so a call and a timer may share a name. States that share a name declare it alike: a call of one kind, a read that is one or one for each key, a timer that is one or one for each key. A definition that does otherwise is not started, and a reader of a name sees the declaration of the state that is active. | review of the calls parity design | conformance, by stage 1: `conformance/calls.ts`<br>differential, by stage 4: `checks/differential/kernel.test.mjs` |
| `data.names-checked-by-door` | The door refuses at the declaration what the kernel would not start: a call, read or timer whose name a state above declares, and a name states declare in more than one way, each refused on the state that declares it. | legacy type-tests, calls.ts, arms.ts and loads.ts | types, by stage 2: `type-tests/calls.ts` |
| `data.frozen` | Every plain object and array in a state’s data is frozen through, from before anything sees it, whether or not its top was frozen already. What a handler returns as data is the kernel’s from then on: it is frozen whether or not the change is made, and a change that is refused is never made. | legacy guarantees, Cycle and deadlock boundaries | conformance, by stage 1: `conformance/data.ts`, `conformance/edges.ts`<br>differential, by stage 4: `checks/differential/kernel.test.mjs` |
| `data.follows-the-path` | The fields a handler may read and write are those of the states on its active path, and a move that leaves a required field ungiven does not compile. | paper §4.1 | types, by stage 2: `type-tests/door.ts` |
| `data.definition-frozen` | A definition is frozen through as it is built, and a write to it afterwards throws. A table that freezing does not settle is not defined: one that is not a plain object, and one that reads a field through a getter, in its tables or anywhere in its data, and one `define` throws for is left as it was. A kernel starts only what `define` built. | legacy guarantees, Cycle and deadlock boundaries | conformance, by stage 1: `conformance/data.ts`, `conformance/edges.ts`<br>differential, by stage 4: `checks/differential/kernel.test.mjs` |
| `data.own-keys-only` | Only a definition’s own enumerable keys are declarations, and every map keyed by a name from outside has no prototype. | legacy guarantees, Cycle and deadlock boundaries | conformance, by stage 1: `conformance/data.ts`<br>differential, by stage 4: `checks/differential/kernel.test.mjs` |

## What is observed

| Claim | Says | From | Evidence |
|---|---|---|---|
| `publish.coherent` | Whoever reads the system sees the configuration before a step or after it, never a mixture, and every read made while one notification is handled is of one revision. | paper §5.2, §6 | conformance, by stage 1: `conformance/observed.ts`<br>model, by stage 3: `models/index.ts`<br>differential, by stage 4: `checks/differential/host.test.mjs`, `checks/differential/kernel.test.mjs` |
| `publish.reentry-waits` | An input sent while a step’s outputs are leaving is queued and taken as a later step. | legacy guarantees, Atomicity and delivery | model, by stage 3: `models/index.ts`<br>differential, by stage 4: `checks/differential/host.test.mjs`<br>real, by stage 5: `checks/real/system.test.mjs` |
| `publish.reads-are-stable` | A state whose place, data and what it has in flight no step changed reads as the same value, from a read and from a snapshot alike, and one that changed reads as another. A snapshot lists its states by name, whatever order they were started in: the names that are array indices, whole numbers below 4294967295 written with no leading zero, first and in their order, and the rest in code-unit order. That is the order an object keeps its keys in once they are entered in code-unit order. Both are so whichever kernel runs them. | review of pull request 211 | differential, by stage 4: `checks/differential/host.test.mjs`<br>real, by stage 5: `checks/real/system.test.mjs` |
| `publish.in-flight` | A reader sees, by name, every call and read a state’s definition declares, in any of its states, under `pending`, and every timer under `armed`: whether a single call, a read with no `each` or a timer has one in flight, the keys that have for one for each key, and how many a `many` call has, those waiting for a slot included. One whose state is not active has nothing in flight. A step that changes only what is in flight names the state as changed, and work that settles with no handler to run is shown to readers in a step that logs nothing. | legacy docs/api.md, Value | conformance, by stage 1: `conformance/calls.ts`<br>differential, by stage 4: `checks/differential/kernel.test.mjs` |
| `publish.in-flight-typed` | What a reader is shown in flight is typed by the shape: `boolean` for a single call, a read that is one and a timer that is one, the keys for one for each key, and a number for a `many` call, read-only. A shape that names no call or read has no `pending`, and one that names no timer no `armed`. An invariant reads them typed the same way. | legacy type-tests, calls.ts and arms.ts | types, by stage 2: `type-tests/calls.ts` |
| `publish.rows-before-messages` | A window is not sent a step’s message before it has been sent the rows of the views that step changed. | legacy guarantees, Atomicity and delivery | conformance, by stage 1: `conformance/reconcile.ts`<br>model, by stage 3: `models/index.ts`<br>differential, by stage 4: `checks/differential/host.test.mjs`<br>real, by stage 5: `checks/real/system.test.mjs` |

## Work

| Claim | Says | From | Evidence |
|---|---|---|---|
| `work.declared` | Whatever awaits is declared work. The kernel launches it after the step that asks for it commits, and what it gives is applied in a step of its own. | settled-writes RFC §2.6 rule 2 | conformance, by stage 1: `conformance/work.ts`<br>differential, by stage 4: `checks/differential/kernel.test.mjs` |
| `work.value-in-value-out` | Work is given a value, a signal, a way to report progress and a way to ask another system, and gives a value back. Reading or changing its state from work does not compile. | settled-writes RFC §2.4, §2.6 rule 4, §11 rule 3 | types, by stage 2: `type-tests/door.ts` |
| `work.dropped-is-awaited` | Work that is dropped has its signal aborted and what it gives ignored, and is not counted as ended before its promise settles. | settled-writes RFC §2.6 | conformance, by stage 1: `conformance/progress.ts`, `conformance/work.ts`<br>model, by stage 3: `models/index.ts`<br>differential, by stage 4: `checks/differential/host.test.mjs`, `checks/differential/kernel.test.mjs` |
| `work.standing-or-settled` | Standing work, a state’s reads and its `run`, is dropped when its state is left. Settled work, an answer and a write, has its `done` run for as long as its state is active. | settled-writes RFC §2.6 rule 3 | conformance, by stage 1: `conformance/reconcile.ts`<br>model, by stage 3: `models/index.ts`<br>differential, by stage 4: `checks/differential/kernel.test.mjs` |
| `work.ask-ends-with-it` | An ask made by work is given up when the work ends or is dropped: its work is aborted, it is taken from what is kept, and it is answered as abandoned, since work that was dropped may be running yet and awaiting it. An ask by work that has already ended is answered the same way. | settled-writes RFC §2.4 | conformance, by stage 1: `conformance/progress.ts`<br>differential, by stage 4: `checks/differential/kernel.test.mjs` |
| `work.asks-a-peer` | What work asks of a peer is asked of what is outside, with the step that launched the work, and of the first system this one is joined to. It ends once: with the first answer it is told, or, where none came, given up once when the work ends, is dropped or its system closes. A peer nothing asks is unavailable. | apack: a window state asks a backend system | differential, by stage 4: `checks/differential/host.test.mjs`<br>real, by stage 5: `checks/real/system.test.mjs` |
| `work.unhandled-failure-is-a-defect` | A failure nothing was declared to handle is a defect: standing work that fails with no `done`, an acquire that fails with no `failed`, and a release that fails. It is one past the limit on steps too, where no handler runs. | docs/design.md, A step | conformance, by stage 1: `conformance/edges.ts`, `conformance/work.ts`<br>differential, by stage 4: `checks/differential/kernel.test.mjs` |
| `work.progress-in-order` | Progress from work is handed over in the order it was reported and before the work’s `done`, and progress reported after the work settled or was dropped is ignored. | legacy guarantees, Atomicity and delivery | conformance, by stage 1: `conformance/progress.ts`<br>differential, by stage 4: `checks/differential/kernel.test.mjs` |

## A write of a state’s own

| Claim | Says | From | Evidence |
|---|---|---|---|
| `write.is-a-state` | A write a state makes of its own is work declared on a state: it is launched when that state is entered, and until it has settled no move leaves the state but the one its `done` makes. A `done` that fails is reported, and the write is then over: the state is left as any other is. A stop gives the write up, and says so when it has finished. | settled-writes RFC §11.2, what is left 2 | conformance, by stage 1: `conformance/work.ts`<br>model, by stage 3: `models/index.ts`<br>differential, by stage 4: `checks/differential/kernel.test.mjs`<br>exemplar, by stage 2: `exemplars/index.ts` |
| `write.not-cancelled-for-another` | Nothing a state can write cancels a write in flight to start another. | settled-writes RFC §11.2, what is left 2 | types, by stage 2: `type-tests/door.ts` |

## Asks and answers

| Claim | Says | From | Evidence |
|---|---|---|---|
| `answer.ends-once` | Every ask ends exactly once: answered, refused, failed, abandoned because the work that made it ended, given up with nothing sent because its asker left, or unavailable because nothing takes it. | settled-writes RFC §2.7; legacy guarantees, Handle semantics | conformance, by stage 1: `conformance/asks.ts`<br>model, by stage 3: `models/index.ts`<br>differential, by stage 4: `checks/differential/kernel.test.mjs` |
| `answer.prepare-is-a-step` | An answer’s `prepare` runs in the step its ask arrives in, with all a step may do. What it writes and says is committed with that step, and one that throws or refuses launches no work. One that launches work may not leave the state that answers; one that answers at once may move as any answerer may. | settled-writes RFC §2.3 | conformance, by stage 1: `conformance/asks.ts`<br>differential, by stage 4: `checks/differential/kernel.test.mjs` |
| `answer.done-while-active` | Once `prepare` has committed, `done` runs exactly once for as long as the answering state is active, whether or not the asker is still there. An asker that leaves aborts the work’s signal and loses only the answer. | settled-writes RFC §2.1 | conformance, by stage 1: `conformance/asks.ts`<br>model, by stage 3: `models/index.ts`<br>differential, by stage 4: `checks/differential/kernel.test.mjs` |
| `answer.unsettled-exit-is-a-defect` | An answering state left after `prepare` committed and before `done` ran is reported as a defect that names the write, and `done` does not run. | settled-writes RFC §2.1 | conformance, by stage 1: `conformance/asks.ts`<br>differential, by stage 4: `checks/differential/kernel.test.mjs` |
| `answer.kept-refusal` | A refusal that is thrown takes back the step’s rows and what it said. One returned as `answered(refuse(...))` keeps them and answers no. A bare `return refuse(...)` is a thrown one. | settled-writes RFC §2.2 | conformance, by stage 1: `conformance/asks.ts`<br>differential, by stage 4: `checks/differential/kernel.test.mjs` |
| `answer.kept-refusal-with-refused-change` | A kept refusal returned beside a change that is itself refused keeps nothing: the step is taken back whole and the ask ends as failed. | legacy guarantees, Four lifetimes | conformance, by stage 1: `conformance/asks.ts`<br>differential, by stage 4: `checks/differential/kernel.test.mjs` |
| `answer.lost-commit-says-so` | An ask whose step’s commit is lost ends with a failure of its own kind, `lost`, whose words do not say nothing changed, and its work is never launched. | legacy guarantees, Atomicity and delivery; settled-writes RFC §4 | conformance, by stage 1: `conformance/gate.ts`<br>model, by stage 3: `models/index.ts`<br>differential, by stage 4: `checks/differential/gate.test.mjs` |
| `answer.depth-bounded` | A chain of asks inside one system that reaches its depth limit ends the next ask as failed and is reported as a defect that names the cycle where there is one. | legacy guarantees, Cycle and deadlock boundaries | conformance, by stage 1: `conformance/progress.ts`<br>differential, by stage 4: `checks/differential/kernel.test.mjs` |

## Postponement

| Claim | Says | From | Evidence |
|---|---|---|---|
| `postpone.keeps` | While a state that postpones a name is active, an ask or an event of that name is kept and no handler runs. A postponement on an inner state wins over a handler on an outer one. | settled-writes RFC §2.7 | conformance, by stage 1: `conformance/postpone.ts`<br>model, by stage 3: `models/index.ts`<br>differential, by stage 4: `checks/differential/kernel.test.mjs` |
| `postpone.handled-in-order` | When a step commits that changes the active path, what was kept is handled in the order it arrived and before anything that arrived after it. A change to data alone handles nothing again. | settled-writes RFC §2.7 | conformance, by stage 1: `conformance/postpone.ts`<br>model, by stage 3: `models/index.ts`<br>differential, by stage 4: `checks/differential/kernel.test.mjs` |
| `postpone.ends-with-the-parent` | What a state keeps is handled when the path moves to another state under the same parent, and ends when that parent is left: an ask as unavailable, an event dropped and traced. | settled-writes RFC §2.7 | conformance, by stage 1: `conformance/postpone.ts`<br>model, by stage 3: `models/index.ts`<br>differential, by stage 4: `checks/differential/kernel.test.mjs` |
| `postpone.is-not-a-step` | Postponing writes nothing and takes no step, and a system that only keeps something is idle. | settled-writes RFC §2.7 | conformance, by stage 1: `conformance/postpone.ts`<br>differential, by stage 4: `checks/differential/kernel.test.mjs` |
| `postpone.bounded` | How many a state keeps is bounded. Past the bound an ask ends as unavailable and an event is dropped, and either is a defect. | settled-writes RFC §2.7 | conformance, by stage 1: `conformance/postpone.ts`<br>differential, by stage 4: `checks/differential/kernel.test.mjs` |
| `postpone.names-checked` | A postponed name that is not one of the state’s events or asks does not compile. | settled-writes RFC §2.7 | types, by stage 2: `type-tests/door.ts` |

## What exists follows from data

| Claim | Says | From | Evidence |
|---|---|---|---|
| `reconcile.follows-data` | Which children run, which views are followed, which reads are under way and what is held follow from the configuration: after a step the kernel starts what the new configuration asks for and stops what it no longer does. | paper §4.2; settled-writes RFC §11 rule 2 | conformance, by stage 1: `conformance/edges.ts`, `conformance/reconcile.ts`<br>model, by stage 3: `models/index.ts`<br>differential, by stage 4: `checks/differential/host.test.mjs` |
| `reconcile.kept-identity` | Something declared under a key that is removed and restored within one step is not stopped and started again. | paper §5.1 | conformance, by stage 1: `conformance/reconcile.ts`<br>differential, by stage 4: `checks/differential/kernel.test.mjs` |
| `reconcile.args-that-throw` | Where the `args` of a declaration throws, one defect is reported, what that declaration had live goes on as it was, and `args` is not called again for the same values. | legacy guarantees, Atomicity and delivery | conformance, by stage 1: `conformance/reconcile.ts`<br>differential, by stage 4: `checks/differential/kernel.test.mjs` |
| `reconcile.loads-take-turns` | A read for each key with a `concurrency` reads that many keys at once, and the rest wait for a slot in the order they were asked for, each counting as in flight. One no longer asked for while it waits is dropped unread. A read with no `each` takes no `concurrency`, and one is a whole number at least 1. | legacy docs/api.md, Def keys | conformance, by stage 1: `conformance/calls.ts`<br>differential, by stage 4: `checks/differential/kernel.test.mjs` |
| `reconcile.loads-poll` | A read with `every` is read again that long after each read settles, with what it was asked, for as long as it is asked for: a timer of its own for each key, set as the read’s `done` runs and taken back with its state. With `first: 'after'` it waits before its first read too, and is not in flight while it does. A reload, or args that change, take its timer back and read at once. It is polled at least 1 apart, by a number. | legacy docs/api.md, Def keys | conformance, by stage 1: `conformance/calls.ts`<br>differential, by stage 4: `checks/differential/kernel.test.mjs` |
| `reconcile.reload-named-by-shape` | A handler launches again only a read its shape names on its state or one above it: one that is one with no key, and one for each key with a key or none. A name that may be either takes no key, a read whose shape does not name it is not launched again, and a read is built as the shape names it, with `concurrency` only on one for each key and `every` as a number or `{ ms, first }`. | legacy type-tests, loads.ts | types, by stage 2: `type-tests/calls.ts` |
| `reconcile.circle-refused` | A declaration whose own delivery changes the field it is asked from is refused as a circle and asks nothing. | legacy guarantees, Cycle and deadlock boundaries | conformance, by stage 1: `conformance/reconcile.ts`<br>differential, by stage 4: `checks/differential/kernel.test.mjs` |

## What a state holds

| Claim | Says | From | Evidence |
|---|---|---|---|
| `held.declared` | What a state holds outside the kernel is declared on it as an acquire and a release. It is acquired after the step that enters the state commits, and released when the state is left. | settled-writes RFC §11.2, what is left 1 | conformance, by stage 1: `conformance/held.ts`<br>model, by stage 3: `models/index.ts`<br>differential, by stage 4: `checks/differential/kernel.test.mjs`<br>exemplar, by stage 2: `exemplars/index.ts` |
| `held.released-in-order` | Leaving a state first aborts what it was still acquiring, in the order declared, then releases what it holds, in the order each came to be held. | review of pull request 195 | conformance, by stage 1: `conformance/held.ts`<br>differential, by stage 4: `checks/differential/kernel.test.mjs` |
| `held.release-is-awaited` | A release is awaited, and whatever waits for its state to be gone waits for it. | settled-writes RFC §2.6, §11.1 | conformance, by stage 1: `conformance/held.ts`<br>model, by stage 3: `models/index.ts`<br>differential, by stage 4: `checks/differential/kernel.test.mjs` |
| `held.reports-while-held` | What a state holds reports events to it from when its acquire begins until the state is left. Each is handled as an event the state raised, and is judged when its turn comes: one reported after the state was left takes no step, and one that was kept is dropped if the state has been left by the time it is handled. | docs/design.md, What the contract has so far | conformance, by stage 1: `conformance/held.ts`<br>differential, by stage 4: `checks/differential/kernel.test.mjs` |

## Timers

| Claim | Says | From | Evidence |
|---|---|---|---|
| `timer.belongs-to-its-state` | A timer belongs to the state that declares it, whichever handler on or under that state set it. It is gone when that state is left or entered again, and an expiry for one that was taken back or set again is never handled. | legacy guarantees, Cancellation | conformance, by stage 1: `conformance/edges.ts`, `conformance/timers.ts`<br>model, by stage 3: `models/index.ts`<br>differential, by stage 4: `checks/differential/kernel.test.mjs` |
| `timer.taken-back-with-its-handler` | Setting and taking back a timer happen in the order the handler wrote them, and are undone with the handler if it throws. | legacy guarantees, Cancellation | conformance, by stage 1: `conformance/timers.ts`<br>differential, by stage 4: `checks/differential/kernel.test.mjs` |
| `timer.declared` | A handler sets only a timer its state or a state above it declares, for the time it gives or else the time declared: a number of milliseconds, not negative and not infinite. Anything else fails the handler. | legacy docs/api.md, Def keys | conformance, by stage 1: `conformance/timers.ts`<br>differential, by stage 4: `checks/differential/kernel.test.mjs` |
| `timer.keyed` | A timer declared for each key is one timer for each key it is set for, each restarted or ignored on its own when set again, and expiring with its key. Taking it back with a key takes back that one, and with none every one. A timer that is one is set and taken back with no key, and one for each key with one. | legacy docs/api.md, Def keys | conformance, by stage 1: `conformance/calls.ts`<br>differential, by stage 4: `checks/differential/kernel.test.mjs` |
| `timer.named-by-shape` | A handler sets only a timer its shape names on its state or one above it: one for each key with its key first, and with how long only where its shape says each setting says, which it then must; and takes one back with a key only where it is one for each key. What expires is given the key and a scope that sets timers. | legacy type-tests, arms.ts | types, by stage 2: `type-tests/calls.ts` |
| `timer.built-by-kind` | A state whose shape names timers defines them, and one that names none defines none. Each is built as its shape names it: `single` or `each`, with an `after` where the shape declares how long and with none where each setting says. Options that may be `undefined`, an `after` that may be, and options of type `any` declare neither. A key that is no option, a `whenArmed` other than restart or ignore, and a bare number or function do not compile, written out or held in a constant. | legacy type-tests, arms.ts | types, by stage 2: `type-tests/calls.ts` |

## Calls

| Claim | Says | From | Evidence |
|---|---|---|---|
| `call.after-the-handler` | A call is made once the handler that calls it has returned and its change is made: its `args` is given the data as the change left it, in the handler’s unit, so args that throw fail the handler; it is launched when the step leaves, and undone with a handler that fails. | legacy docs/api.md, Def keys | conformance, by stage 1: `conformance/calls.ts`<br>differential, by stage 4: `checks/differential/kernel.test.mjs` |
| `call.when-pending` | Calling a `single` call, or an `each` under a key, while one is in flight or waiting does nothing and says so in the trace, or with `whenPending: 'restart'` takes that one back and launches anew. A `many` call is launched each time it is called. A call taken back never runs its `done`. | legacy docs/api.md, Def keys | conformance, by stage 1: `conformance/calls.ts`<br>differential, by stage 4: `checks/differential/kernel.test.mjs` |
| `call.concurrency` | An `each` or `many` call with a `concurrency` runs that many at once, and the rest wait for a slot in the order called. One waiting counts as in flight. | legacy docs/api.md, Def keys | conformance, by stage 1: `conformance/calls.ts`<br>differential, by stage 4: `checks/differential/kernel.test.mjs` |
| `call.cancel` | A cancel takes back what is in flight and drops what waits, once the handler has returned, in the order written among its calls: for an `each` the key named or every key, and for a `many` every one. No `done` runs for what it took back. | legacy docs/api.md, Def keys | conformance, by stage 1: `conformance/calls.ts`<br>differential, by stage 4: `checks/differential/kernel.test.mjs` |
| `call.belongs-to-its-state` | A call belongs to the state that declares it, whichever handler on or under it called it: its `progress` and `done` run as handlers of that state while it is active, and leaving it takes back what it has in flight and drops what waits, oldest first. A call with no `done` whose work fails is a defect. | legacy guarantees, Cancellation | conformance, by stage 1: `conformance/calls.ts`<br>differential, by stage 4: `checks/differential/kernel.test.mjs` |
| `call.declared` | A handler calls only a call its state or a state above it declares, with a key where it is one for each key and with none where it is not; anything else fails the handler. A call is declared with a kind, work, functions where it has handlers, a `whenPending` only where it is no `many`, and a `concurrency` of a whole number at least 1 only where it is no `single`; a definition that declares one otherwise is not started. | legacy docs/api.md, Def keys | conformance, by stage 1: `conformance/calls.ts`<br>differential, by stage 4: `checks/differential/kernel.test.mjs` |
| `call.named-by-shape` | A handler calls only a call its shape names on its state or one above it, with what its shape says it is called with and nothing else: for one for each key its key first, then its input where the shape names one. It takes one back with a key only where it is one for each key. | legacy type-tests, calls.ts | types, by stage 2: `type-tests/calls.ts` |
| `call.built-by-kind` | A state whose shape names calls defines them, and one that names none defines none. Each is built as its shape names it, `single`, `each` or `many`, as work of the state’s own or as an ask of a state its net names: `whenPending` restarts or ignores and is not on a `many`, `concurrency` is a number and not on a `single`, and `args` is given the key, the input and the data as the kind has them and is needed where the ask does not take the input as it is. Its handlers are given the key only for one for each key, and the input, read-only, only where the shape names one; an ask’s `done` is given how the ask ended, and work with no `args` is given the input. | legacy type-tests, calls.ts and own-work.ts | types, by stage 2: `type-tests/calls.ts` |

## The durability gate

| Claim | Says | From | Evidence |
|---|---|---|---|
| `gate.nothing-leaves-above-the-watermark` | With a store that says how far it is durable, nothing of a step leaves before the store is durable past that step’s commit: no work is launched, nothing is sent or answered, and no reader is shown it. | settled-writes RFC §4 | conformance, by stage 1: `conformance/gate.ts`<br>model, by stage 3: `models/index.ts`<br>differential, by stage 4: `checks/differential/gate.test.mjs`<br>real, by stage 5: `checks/real/system.test.mjs` |
| `gate.in-commit-order` | Steps are let go in the order they committed, and a step that is refused does not answer ahead of the step before it. | settled-writes RFC §4 | conformance, by stage 1: `conformance/gate.ts`<br>model, by stage 3: `models/index.ts`<br>differential, by stage 4: `checks/differential/gate.test.mjs` |
| `gate.read-only-step-waits-for-what-it-read` | A step that wrote nothing waits for the commit its snapshot was read at. | settled-writes RFC §4 | conformance, by stage 1: `conformance/gate.ts`<br>model, by stage 3: `models/index.ts`<br>differential, by stage 4: `checks/differential/gate.test.mjs` |
| `gate.loss-is-reported` | A commit the store says was lost has none of its outputs leave, has its asks end as failed with the reason, is reported as a defect, and stops the system. | settled-writes RFC §4 | conformance, by stage 1: `conformance/gate.ts`<br>model, by stage 3: `models/index.ts`<br>differential, by stage 4: `checks/differential/gate.test.mjs` |
| `gate.stop-keeps-what-is-durable` | A stop lets go every held step that is already durable, as it was, and drops the rest, each with why. | settled-writes RFC §4 | conformance, by stage 1: `conformance/gate.ts`<br>model, by stage 3: `models/index.ts`<br>differential, by stage 4: `checks/differential/gate.test.mjs` |
| `gate.readers-see-what-left` | A reader is given the configuration of the last step the gate let go, and never that of a step still held or dropped. | review of pull request 194 | conformance, by stage 1: `conformance/gate.ts`<br>differential, by stage 4: `checks/differential/host.test.mjs`<br>real, by stage 5: `checks/real/system.test.mjs` |
| `gate.closed-gives-back` | When the gate halts or is stopped, the runtime gives back what it has outside with no step: every signal is aborted, everything acquired that no release that left has given back is released once its acquire has ended, and every timer is taken back, whether or not a step that was dropped had asked for it. | review of pull request 194 | differential, by stage 4: `checks/differential/host.test.mjs`<br>real, by stage 5: `checks/real/system.test.mjs` |
| `gate.closed-ends-asks` | When the gate halts or is stopped, the runtime ends every ask it delivered that nothing has ended: as `lost` after a halt, and as `unconfirmed` after a stop. An ask has ended when an answer to it left, when a step that would have answered it was dropped, or when the runtime told the kernel its asker had gone, which ends it with nothing sent. So an ask ends once whether or not the kernel was stepped to a stop first, and whether its work was in flight or it was kept. | review of pull request 194 | differential, by stage 4: `checks/differential/host.test.mjs`<br>real, by stage 5: `checks/real/system.test.mjs` |
| `gate.loss-after-close` | A store that says it kept less than a step that left on its word needed has lost what left, and that is a defect that says so whenever it is said: by a loss, by a stop, and after the gate has closed, where it halts a gate that had only stopped. How far that reaches is the last step that left, not what the store said after the gate closed: a step that was dropped never left, and losing it loses nothing. | review of pull request 194 | conformance, by stage 1: `conformance/gate.ts` |
| `gate.absent-without-a-watermark` | With a store that only commits, a step’s outputs leave when its commit returns. | settled-writes RFC §4 | conformance, by stage 1: `conformance/gate.ts`<br>differential, by stage 4: `checks/differential/gate.test.mjs` |

## Drain and stop

| Claim | Says | From | Evidence |
|---|---|---|---|
| `drain.waits-for-everything` | A drain of an owner ends only when every piece of work and every release under that owner has settled. | settled-writes RFC §5.1, §11.1 | conformance, by stage 1: `conformance/drain.ts`<br>model, by stage 3: `models/index.ts`<br>differential, by stage 4: `checks/differential/kernel.test.mjs` |
| `drain.launches-nothing` | Nothing under an owner that is draining is launched. | settled-writes RFC §5.1 | conformance, by stage 1: `conformance/drain.ts`<br>model, by stage 3: `models/index.ts`<br>differential, by stage 4: `checks/differential/kernel.test.mjs` |
| `drain.stop-is-never-refused` | A system that has taken every step its limit allows still takes a stop. | legacy guarantees, Handle semantics | conformance, by stage 1: `conformance/host.ts`, `conformance/reconcile.ts`<br>differential, by stage 4: `checks/differential/kernel.test.mjs` |

## Handles

| Claim | Says | From | Evidence |
|---|---|---|---|
| `handle.is-an-address` | A handle names a place, not one run of it: read while nothing runs there it gives nothing, an ask to it ends as unavailable, and it reaches whatever is started there next. | legacy guarantees, Handle semantics | conformance, by stage 1: `conformance/host.ts`<br>differential, by stage 4: `checks/differential/kernel.test.mjs` |
| `handle.stop-is-its-own` | Stopping a top-level state stops it and everything it started, and nothing else. | legacy guarantees, Handle semantics | conformance, by stage 1: `conformance/drain.ts`<br>differential, by stage 4: `checks/differential/kernel.test.mjs` |
| `handle.stop-leaves-in-order` | A stop leaves every state on a path, innermost first, as a move out of them would, and a stop of everything stops what was started last first. It says once that it has finished, when nothing it left is still owed, naming what it gave up. | docs/design.md, A step | conformance, by stage 1: `conformance/host.ts`<br>differential, by stage 4: `checks/differential/kernel.test.mjs` |

## The host

| Claim | Says | From | Evidence |
|---|---|---|---|
| `host.callbacks-contained` | A callback the host gave that throws, its trace, defect report, log, subscriber, peer or view host, never ends a step early and never keeps the outputs behind it from leaving. | legacy guarantees, Trusted-host boundary | differential, by stage 4: `checks/differential/host.test.mjs`<br>real, by stage 5: `checks/real/system.test.mjs` |
| `host.time-never-goes-back` | The time a step is given is never earlier than the time the step before it was given. An input whose time is no finite number is given the time of the step before it. | legacy guarantees, Trusted-host boundary | conformance, by stage 1: `conformance/edges.ts`, `conformance/host.ts`<br>differential, by stage 4: `checks/differential/kernel.test.mjs` |
| `host.limits-are-counts` | Each limit is a whole number or no limit at all: a budget and a depth of asks of at least 1, a number kept and a number of steps of at least 0. A configuration is not made with one that is not, so a step that is halted has run a handler and is logged. | docs/design.md, What a step takes from outside | conformance, by stage 1: `conformance/edges.ts`<br>differential, by stage 4: `checks/differential/kernel.test.mjs` |
| `host.step-limit` | Past the limit on steps no handler runs and nothing but a stop is a step. A start, an event and an ask are refused with no log, the first of them as a defect, and an ask ends as unavailable. What was launched before still settles, with no handler and no step, and the asker of an answer it belonged to is told unavailable. | docs/design.md, What a step takes from outside | conformance, by stage 1: `conformance/host.ts`<br>differential, by stage 4: `checks/differential/kernel.test.mjs` |
| `host.invariants-only-observe` | A state’s invariants are read from what a step committed and change nothing: one that fails or throws is a defect naming the state and the step. | legacy guarantees, Atomicity and delivery | conformance, by stage 1: `conformance/host.ts`<br>differential, by stage 4: `checks/differential/kernel.test.mjs` |

## The log

| Claim | Says | From | Evidence |
|---|---|---|---|
| `log.one-for-each-step` | Every step taken is logged once, with what began it, what changed, what left and how it ended. | legacy guarantees, Atomicity and delivery | conformance, by stage 1: `conformance/host.ts`<br>differential, by stage 4: `checks/differential/kernel.test.mjs` |
| `log.carries-no-payload` | What one system sends another to tie their logs together carries no event, no ask’s arguments and no answer. | legacy guarantees, Cycle and deadlock boundaries | differential, by stage 4: `checks/differential/host.test.mjs`<br>real, by stage 5: `checks/real/system.test.mjs` |

## Starting from rows

| Claim | Says | From | Evidence |
|---|---|---|---|
| `start.from-rows` | A system started from the rows a crash left launches again what was in flight, by the same path a drain is recovered by. | settled-writes RFC §11.1 | proposed: Follows from the three rules; nobody has decided it is in the first build. |

## Pausing

| Claim | Says | From | Evidence |
|---|---|---|---|
| `pause.holds-launches` | While a state that pauses is active nothing under its parent is launched; what is in flight settles, and what the configuration has come to ask for is started when the state is left. | settled-writes RFC §11.3 | proposed: Decided as a rule and not scheduled. |

## Schedules

| Claim | Says | From | Evidence |
|---|---|---|---|
| `schedule.owes-one-run` | A schedule that is paused owes at most one run for each trigger when it resumes. | settled-writes RFC §11.4 | proposed: Decided as a rule and not scheduled. |
