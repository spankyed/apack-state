# An ask's answer given on a later turn

Status: will not do, 2026-11-28. Tried, and taken back. This records what it is, what trying it found, why it is not
done, what is done in its place, and what would bring it back. It is left out of [the plan](../plan.md) on purpose.

## What it is

Work waits in three ways: `ask`, `sleep` and `outside`. A state left while its work waits is `Cancelled` where it
waits. What differs is a state left just after the wait ended, before its work has gone on:

| Wait | When it is given | A state left after it ended, before its work went on |
|---|---|---|
| `outside` | On the system's next turn, by itself | `Cancelled` where it waited. The work does not go on |
| `sleep` | On the clock's own turn | Nothing is queued behind it where the clock fires each timer on its own turn, as real timers and a schedule do |
| `ask` | As the step that carries its answer commits | **The work goes on to its next wait**, and is `Cancelled` there |

An answer's step may run in a microtask, when what it waited on was a promise: a handler's promise settles, the
step runs there and then, and the asker's work is queued behind whatever else that turn had queued. A leaving among
that leaves the state first, and the work still goes on. Until its next wait, what it says through its scope does
nothing and what it returns is dropped, and what it does outside the kernel happens
([guarantees](../guarantees.md), Cancellation, `defer`, and `onExit`; `checks/outside-check.mts` holds it as it is).

Giving an answer on a later turn, as what outside work ends with is given, would make the three one rule.

## What trying it found

`ask`, `sleep` and `outside` were put through one path that gives what a wait ended with on the system's next turn.
Eleven checks that passed no longer did, for two reasons.

- **An ask taken back with its step ended as `Cancelled`.** A handler that asks and then throws has its ask taken
  back, and that ask ends as taken back: `checks/unsaid-check.mts` holds it, in nine cases, and the tenth failure
  there was a rejection none of them took. The taking back and the closing of the work's scope are in one step. An
  answer put off a turn arrives after the scope has closed, so all it can end as is `Cancelled`, and what took the
  ask back is lost.
- **Every ask became one more thing for a schedule to order.** The later turn is a lane of the schedule's, which is
  what lets a check run every order of it. An ask in work is then two steps where it was one, and "a search
  cancelled at any moment" (`checks/interleaving-check.mts`) went past the 50,000 orderings it is given and failed as
  not run whole.

## Why it is not done

- **The first is a second path, not a fix.** Keeping what a taken-back ask ends as needs the kernel to tell the wait
  of its ending as it happens, beside the turn it is otherwise given on: two ways for one wait to end, each with its
  own orderings to hold.
- **The second has no fix.** A step a schedule can order is what the guarantee is made of. Every exploration with an
  ask in its work grows, the limits go up with them, and the suite is slower for good.
- **Nothing has hit it.** It takes a leaving sent from a promise callback queued in the same turn as the answer.
  apack at `afc19f0f52` has one `ask` in a `run`, library's `edit.fetching`, and it does nothing outside the kernel
  after it.
- **An ask in work is the thing to have less of.** What a read or a write ends with reaches a handler, and a handler
  runs only while its state holds the very one it belongs to: there is no in between for `loads` and `calls` at all.
  That one `ask` in a `run` is a read, and is a `loads`.

## What is done in its place

- The limit is said where the others are ([guarantees](../guarantees.md)), and a check holds it as it is, so that it
  does not change unseen.
- Work is declared where it can be. A read is `loads`, a write is `calls`, a timer is `arms`, and what follows each is
  a handler. `loads` and `calls` also take a function of the state's own (`work`), for work that is no system's to
  answer, which leaves `run` for what is one long piece of work and takes most asks out of it
  ([nested scopes and generators](../deferred/nested-scopes-and-generators.md), What apack's work looks like).

## What would bring it back

A defect traced to work that went on after its ask was answered and its state was left, and did something outside
the kernel there. Then the two costs above are what it takes, and what a taken-back ask ends as is designed first.
