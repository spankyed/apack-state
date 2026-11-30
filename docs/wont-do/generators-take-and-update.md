# Generator-based work, `take(event)`, and `update()` in `run`

Status: will not do, 2026-11-28. Surveyed and declined. This records three additions to `run` that are not built on
purpose, why each is declined, what is done in its place, and what would bring generators back. They are left out of
[the plan](../plan.md) on purpose.

The survey of apack's work that these reasons draw from, and nested scopes (which remain deferred pending call sites),
live in [nested-scopes.md](../deferred/nested-scopes.md).

## Generator-based work (`function*` / `yield*`)

### What it is

`run` (and ask handlers) written as a generator, with `yield*` where they now say `await`. The kernel resumes the body,
so a body whose state was left is never resumed, and is ended with `return()`, which runs `finally` and no `catch`.

### Why it is not done

What a generator gives that `async` cannot is the last two rows of the ownership table in
[nested-scopes.md](../deferred/nested-scopes.md): the body is not resumed, even where it awaits a promise bare. That is
real, and it is the only thing. Against it:

- **It does not remove the wrapping.** A generator has one type for what every `yield` evaluates to, so a typed result
  needs `yield*` over a helper at each wait: `const packs = yield* outside(client.loadedPacks())`. Each outside
  promise is wrapped either way.
- **It is a second way to write work.** `run`, every ask's handler, their types, the graph analyser's reading of
  returns, and every check of work would hold for both, or apack's 16 `run` bodies and its roughly 40 `async`
  handlers would all be rewritten.
- **It changes nothing for work that is one outside call**, which is 3 of the 7 that are really work in the survey.

The one place a generator is strictly better is `catch`. `Cancelled` thrown at an `await` is caught by a `try` around
it, as pack frontends' loop has; `return()` runs no `catch`. A body that catches it and goes on meets the same
`Cancelled` at its next wait, and every scope call it makes in between does nothing, so the cost is wasted work and
not a wrong effect.

### What is done in its place

- Pure `async/await` with `scope.outside((signal) => …, options?)` and `scope.defer(release)`
  ([design.md](../design.md), [guarantees.md](../guarantees.md)), so every wait through the scope ends with `Cancelled`
  on leaving and cleans up without leaking.
- The static graph check flags bare awaits in `run` that go on to effects the kernel cannot take back
  ([the plan](../plan.md), What can happen is one analysis).

### What would bring it back

A defect in apack traced to a body that caught `Cancelled` and went on to an outside effect, or work that must be
replayed step by step, which needs the kernel to own every resumption ([durable outbox](../deferred/durable-outbox.md)).

## `take(event)` in `run`

A `run` parked on `await take('CONFIRM')` hides a state inside the work.

- **It breaks affordances** ([the plan](../plan.md), What to build around it, item 8). What can be done right now is
  read from where the state is and the recorded graph. A `CONFIRM` taken only while `run` is parked on one line is
  taken by no state the graph names, and the state's `at` says nothing of it.
- **It needs a mailbox.** What happens to a `CONFIRM` that arrives before `run` reaches the `take`, or while it waits
  on something else, is event postponement, which is deferred in
  [restore-postpone-and-timers.md](../deferred/restore-postpone-and-timers.md).

Where the events a state takes change, the state changes: waiting for a confirmation is a state of its own.

## `update()` in `run`

Changing `data` or rows partway through `run` would be a second way to change a state, one no event names. Every
change now has a name in the step log, the graph and `explore`.

- A linear pipeline that shows its phases is local `work` with `progress`
  ([local-work-streaming-and-policies.md](../planned/local-work-streaming-and-policies.md)): written top to bottom,
  its intermediate values local, one signal, and what it ends with given to `done`.
- Where `run` has to change the state partway, it raises an `internal` event it declares, and a handler makes the
  change, in a step of its own.
