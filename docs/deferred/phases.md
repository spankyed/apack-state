# Declared work with several phases

Status: deferred, 2026-12-07. Sketched, not designed. This records an API for an operation that is more than one piece
of work with a step between each, why it is not built with [settled writes](../rfcs/settled-writes.md), the census of
apack's terminal that found no caller for it, and the trigger that brings it back. It is left out of
[the plan](../plan.md) on purpose: deferred until a call site asks for it, not declined on principle.

## Background

A two-phase answer is a step, then work, then a step:

```ts
SAVE: answer('SAVE', {
  prepare: (args, scope) => …,   // a step: synchronous, reads and changes data, decides what the work is given
  work: (input, { signal }) => …, // outside: cannot see or change the state
  done: (outcome, scope) => …,   // a step: synchronous, applies what the work gave, answers
})
```

The kernel starts `work` when `prepare`'s step has committed, and runs `done` as a step of its own when the work has
ended. `calls` and `loads` have the same two halves.

Some operations want a second piece of work after `done`, and a third step after that. apack's terminal wrote that as
one `async` function that calls into its own state between its awaits, through a helper of its own (`dispatchStep`,
section 1 of the RFC). The RFC first proposed to make that helper official, as `raise` on the work's scope, and then
proposed this in its place.

## The API

Declared work may list more than one phase. Each is a `work` and a `done`:

```ts
RESTART: answer('RESTART', {
  prepare: …,                              // step A: mark the terminal exited
  phases: [
    { work: endOldAndOpenNew, done: … },   // work 1, then step B: mark it live
    { work: keepSession, done: … },        // work 2, then step C: write the row, answer
  ],
})
```

- `{ prepare?, work, done }` is the case of one phase, and stays as it is.
- A `done` that is not the last returns what the next `work` is given, with any change to the state. That work is
  started when the step has committed, as every launch is.
- Any `done` may end the operation early by answering. The last one must answer.
- Every `done` is a step like any other. It reads `data` as it is then, since other events have had steps of their
  own while the work ran.
- `work` is given a value and gives one back. It has no way to reach its state.
- The whole of it is one piece of settled work: once `prepare` has committed it is owed every `done` while its state
  is active, whoever asked, and a drain waits for the last one.
- `calls` take the same list. `loads` do not: a standing read that is dropped has no second phase to owe.

The spelling above is a sketch. How a `done` that is not the last says "this is for the next work" and not "this is
the answer" is not designed.

## What it would hold

- No work is started from a step that was undone. The terminal's helper calls back before its step commits, so its
  work can go on from a step that then fails.
- The operation's phase is in `data` at every commit, where a snapshot shows it and a start from rows finds it. No
  function spans two phases, so there is no local variable to keep it in.
- Each `work` can be run and checked alone.

As properties, for the change that builds it:

- the work of a phase is launched only from the commit of the step before it, and is given only what that step
  returned;
- an operation's phase is in the committed configuration whenever one of its works is in flight.

## Why it is deferred

**No call site needs it.** The terminal is the only place in apack that asks its own state from inside work, at 12
call sites in seven operations (read at `monorepo@1b6afd4107`,
`packages/default-setup/src/features/code/be/features/terminal.ts`):

| Operation | Sites | What it is | Becomes |
|---|---|---|---|
| Create a terminal | `ALLOCATE_OPENING` :1354, `COMMIT_CREATED` :1390 | A step, the session opened, a step | One phase |
| Close a terminal | `BEGIN_CLOSE` :1431 | A step, the session ended, and a removal where the session's exit will not bring one | One phase |
| Resize, asked | `PLAN_RESIZE` :1477, `FINISH_RESIZE` :371 | A step that plans, the session resized, a step that accepts the size if no later resize was planned | One phase |
| A client stops fitting | `PLAN_RESIZE` :822, then the same `FINISH_RESIZE` | The same, started by a call | One phase |
| A client is forgotten | `COLLECT_CLIENT_FITS` :770, then a resize for each terminal | One step that plans every terminal, then the resize above once for each | A step that makes one call for each terminal, each one phase |
| Restore at start | `ALLOCATE_OPENING` :397 and :488 | For each stored row, a step, a session taken up or opened, a step | A read whose `done` makes one call for each row, each one phase |
| Restart a terminal | `BEGIN_RESTART` :570, `ATTACH_RESTARTED` :616, `COMMIT_RESTARTED` :650 | Three steps and two works | States |

Six of the seven begin their `work` by asking for a step. That step is `prepare`, or the handler that makes the call,
written in the wrong place: a two-phase answer could not take it while `prepare` could not write, which section 2.3 of
the RFC changes. None of the six has a second piece of work.

Restart is the only one that does, and it is not a line. `ATTACH_RESTARTED` asks whether the terminal was closed
while the new session was opening. Each terminal's record carries a `state.kind` of `live`, `exited` or `closing`,
which is a path kept by hand. The work branches on whether a session was taken up again or opened, and keeps the
session only for some. A second `RESTART_TERMINAL` for the same terminal is joined to the first through a map of
promises on the runtime. By the rule in section 2.5 of the RFC that is states: a terminal that is a state of its own,
with `restarting` a place in it where a close and a second restart each mean what that place says.

The internal handlers of the nine events were read for three of them (`ATTACH_RESTARTED`, `BEGIN_CLOSE`,
`FINISH_RESIZE`), and the rest by their call sites.

**It is a second way to say a sequence.** The library's own way is a path. A list of phases is a small machine inside
an answer, and it leaves unused the idea that a state's active path "determines its available fields, handlers and
work scopes" ([state-system-programming.md](../paper/state-system-programming.md), section 3). That is a reason to
want a caller before building it, and not a reason against it for a real line.

## Until then

- A line of one step, work and one step is a two-phase answer or a call.
- A line whose second work may be cut by a drain is a chain: one call's `done` makes the next call. A call made
  while its owner drains is dropped and traced, so this is for work that a start does again, as the terminal's
  restore is.
- Anything with one of the three signs of section 2.5 is states.
- apack's restart keeps its two `dispatchStep` calls, inside the `work` of a two-phase answer whose `prepare` is
  `BEGIN_RESTART`, until the terminal is states. They reach the state through the runtime's own `dispatch`, which no
  change in the RFC takes away, and they are the one place left where work reaches its state.

## Trigger that brings it back

An operation that is a straight line of two or more pieces of work, through which its state takes the same events in
the same way, that has an asker waiting for the end or must not be cut by a drain, and that is not better written as
states. One such site is enough to design the spelling; the census above found none.
