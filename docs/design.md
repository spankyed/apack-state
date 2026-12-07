# Design

What the kernel is. [claims.md](claims.md) is everything it says of itself that could be false, and what holds each.
[The paper](paper/state-system-programming.md) is the model it implements.

This was written from three documents and from no code: the paper, and on the `legacy` branch `docs/guarantees.md` and
the settled writes RFC (`docs/rfcs/settled-writes.md`, sections 2, 4, 5 and 11). Where it goes past them it says so,
under [Open](#open).

## Three rules

1. **A step is a function.** It takes the configuration and one input, and gives back a new configuration and a list
   of outputs. Nothing outside the kernel happens while it runs.
2. **Everything outside is declared on a state and reconciled by the kernel.** After a step, the kernel starts what
   the new configuration asks for, and stops and waits for what it no longer does.
3. **Work is a function.** A value in, a value out. It does not reach its state.

## The parts

| Part | Is | May see |
|---|---|---|
| The kernel | The step, reconciliation and the gate, as functions over plain data | Nothing: no promise, timer, clock, random number or store |
| The reference | The same contract as the simplest program that meets it | Nothing |
| The simulated host | A store that loses commits, a clock, a link that drops, work that settles when a seed says | The kernel's inputs and outputs |
| The runtime | The kernel driven over a real store, clock and transport | The kernel, and the host |

The kernel is compiled with no library but the language's own, so `setTimeout`, `process` and `fetch` are not there to
call, and a lint rule refuses `Promise`, `async`, `Date` and `Math.random` there, which the language's library has.
Each part is a TypeScript project of its own in one package, so an import that crosses a layer the wrong way does not
compile.

## The configuration

Plain data, and all the kernel remembers:

- **The states.** For each one running: where it is (its address and which run of that address it is), its active
  path, and its data.
- **What each state has asked for.** Children started, views followed, reads under way, work in flight, timers set
  and what is held. Each is an entry with its owner, the name it was declared under, its key where it has one, and a
  generation. The entry is what a delivery is checked against when its turn comes.
- **Asks.** Those awaiting an answer, with who asked. Those a state is keeping because it postpones them.
- **Owners that are draining.**
- **Counters.** The step number, and what the next identifier of each kind is made from.

Rows are not in it. They are the store's, and a handler reads and writes them through the host's transaction
([below](#what-a-step-takes-from-outside)).

## An input

One thing that happened, with the time it happened at. The kinds:

| From | Inputs |
|---|---|
| The host | start a state, stop one or all, drain an owner, an event, an ask, an ask given up |
| Another system | an event, an ask, an answer, an asker gone, a peer connected or gone |
| What the kernel launched | work settled, a batch of progress, an acquire or a release settled, a view's update, a timer expired |

## An output

One thing for the runtime to do, once the step that made it may leave:

- launch a piece of work, or abort one's signal;
- acquire something, or release it;
- set a timer, or take one back;
- follow a view, or stop following it;
- send another system an event, an ask, an answer, or that an ask was given up;
- answer an ask the host made;
- show readers and subscribers the new configuration;
- write the step's log, report a defect, trace a line;
- say that a drain or a stop has finished.

## A step

In the paper's words (section 5.2), with what this kernel adds:

1. **A stale delivery takes no step.** Work that settled, progress, a view's update and a timer's expiry each belong
   to one entry of the configuration. If the entry is gone, or is another generation, nothing runs.
2. **A postponed name is kept.** If an active state postpones the event or ask, it is added to what that state
   keeps, and that is not a step either.
3. **The handler runs**, the innermost on the active path. It is synchronous. It gives a change to its data, a move,
   and what it says; one that throws or is refused leaves nothing of itself.
4. **What it said to states of the same system is handled**, in order, until nothing is left or the budget is passed.
5. **Declarations are reconciled** against the data as it now is. Starting a child can queue more, so 4 and 5
   alternate until both are quiet.
6. **What was kept is handled again** where the active path changed.
7. The new configuration and the outputs are the result.

## The gate

A second function beside the step, of the same kind: it holds the outputs of steps that have committed and are not
yet durable, and lets them go in commit order.

Its inputs are a step committed (with the commit's number, or for a step that wrote nothing the number its snapshot
was read at), the store durable up to a number, a commit lost (with why), and a stop. Its outputs are the steps'
outputs, or for a step that is dropped, the failure each of its asks ends with.

With a store that only commits there is no gate, and a step's outputs leave when its commit returns.

## The runtime

A loop, and the only code that awaits:

1. Take an input and stamp it with the time.
2. Inside the store's transaction, run the step.
3. Give the step's outputs and the commit's number to the gate.
4. Do what the gate lets go. What that brings back, work settling, a timer expiring, is an input.

## What a step takes from outside

A step is a function only if this list is complete. It is drawn from the documents; **a reference that needs
something not on it is a finding**, to be added here before the kernel is written.

| Taken | How a step gets it |
|---|---|
| What happened | Its input |
| The time | Stamped on the input by the runtime, and never earlier than the input before it |
| Identifiers: of an ask, a view, a piece of work, a run of a state | Made from the configuration's counters, so none is taken from outside |
| Which system this is, where another system has to tell | Given once, when the configuration is made |
| The definitions, and how a name is resolved | Given once, when a state is started. Resolving a name must be pure |
| Limits: steps allowed, the budget of one step, how many a state may keep, how deep asks may nest | Given once, when the configuration is made |
| Rows | Read and written by handlers through the host's transaction. The kernel never sees them |

Two things follow from the last row.

- **A step is a function of the configuration, the input and the snapshot it reads.** Run again on the same three it
  gives the same result. That is what a replay after a write conflict would rest on.
- **The kernel cannot hold a handler to it.** A handler that reads a clock or draws a random number of its own is
  outside what the kernel can see. A step's scope gives it the time so that it has no need to.

Not on the list, because each arrives as an input, to the step or to the gate: what work gave, a timer's expiry, how
far the store is durable, a frame in which progress is handed over, and anything a window or another system sent.

## What goes, what stays, what is new

Against the kernel on `legacy`:

| | |
|---|---|
| **Goes** | An `async` handler, and the scopes it was given after an `await`. `outside`, `defer` and `sleep`. `call` and `cancel`. Acquiring something in `setup` and releasing it in `onExit` |
| **Stays** | `on`, `internal`, `answers`, `starts`, `follows`, `loads`, `arms`, `invariants`, and an answer written `{ prepare, work, done }` |
| **Changes** | `prepare` is a step with all a step may do. `done` runs whenever the answering state is active. A refusal is kept when it is returned as `answered(refuse(...))`. `run` is standing work, declared, with its cleanup in its own `finally` |
| **New** | `postpones` on a state. What a state holds, declared as an acquire and a release. A write of a state's own, declared on a state that is left only by its `done`. A drain of an owner |

## Open

Decided by nobody yet. The exemplars are where each is settled: an exemplar that is awkward to write is a finding
about one of these.

- **How what is held is spelled**, and whether it is one key or the existing `starts` and `follows` given a release.
- **How a write of a state's own is spelled**, and what apack's 14 sites that cancel one write to start another do
  instead: queue the second, refuse it, or fold it into the first.
- **Whether `setup` and `onExit` remain** for what a step may do, an event raised or a timer set on entry, now that
  neither is for anything outside.
- **Whether the gate is a second function**, as above, or part of the step's configuration. This document's choice is
  the former and nothing else rests on it yet.
- **Whether a frame is an input.** Progress is handed over once a frame. Either the runtime gathers a frame's
  progress into one input, as above, or the kernel is told of frames.

## Not in the first build

Three things the RFC decides as the direction and does not schedule. Each is a `proposed` claim, which needs no
evidence until somebody decides it is built:

- a step replayed after a write conflict, and a system started from the rows a crash left (RFC section 11.1);
- a state that holds the launches under its parent while it is active (section 11.3);
- a paused schedule that owes one run for each trigger (section 11.4).

What is brought across from `legacy` and not rewritten, the graph analyser, the inspector, the Vue binding and the
testing kit, brings its own claims when it arrives.
