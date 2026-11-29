# Combinators for `async run`: `race`, `all`, `timeout`, `retry`, `stream`

Status: planned, 2026-11-28. Waits on call sites: it starts when three places in apack race waits of the scope, fan
out with a bound, or put a deadline on a part of some work that then goes on, and `loads`, `calls` and `arms` say each
of them worse. apack had none when it was surveyed
([nested-scopes-and-generators.md](../deferred/nested-scopes-and-generators.md), What apack's work looks like). One
candidate for `stream` is named: brain's step, which builds a promise around a callback.

## Problem

- **A loser runs on.** A wait of the scope's that loses a `Promise.race` is ended when `run` ends, not when it lost.
  Leaving the state ends it at once, which is why a deadline is said today as a timer whose `expired` moves the state.
- **What is not the scope's wins without a check.** `Promise.race([client.find(), sleep(5000)])` stops if the state is
  left while it waits, but a plain promise that wins goes on to what follows with nothing asking whether the state is
  still the case. The graph check reports it and its fix is `outside`.
- **`Promise.any` hides the `Cancelled`.** It ends with an `AggregateError`, which a `catch` that tells a `Cancelled`
  from the rest does not recognise.
- **No bound on a fan-out.** `Promise.all` over a list starts every item at once.
- **A push source needs a promise built by hand**, settled by a callback and by the signal.

## Design

### A branch is a function given a scope of its own

```ts
type Branch<T> = (scope: BranchScope) => PromiseLike<T>
interface BranchScope {
  readonly signal: AbortSignal
  ask: WorkScope['ask']
  sleep: WorkScope['sleep']
  outside: WorkScope['outside']
}
```

- A branch is called each time its combinator starts it, and not before, so there is nothing to start twice and
  nothing to await twice. `retry` calls it again for each attempt.
- Its scope's waits end with `Cancelled` when the branch is given up (it lost the race, ran past its deadline, a
  sibling failed in `all`, or its attempt ended) as well as when the work's owner goes. A signal alone would not do
  this: an `ask` or a `sleep` made through the work's own scope inside a branch would run until `run` ends.
- A branch given up ends inside with `Cancelled`, and the combinator takes it: it never reaches the code that awaited
  the combinator. `Cancelled` stays the one way a wait ends because its owner went
  ([async-run-excellence.md](async-run-excellence.md), What this does not change).

### The combinators

| Method | Gives | What it does |
|---|---|---|
| `race({ a, b, ... })` | `{ winner, value }` | Starts each branch. The first to end decides it; every other branch is given up before the race ends |
| `all(branches, { concurrency? })` | Each branch's value | Starts up to `concurrency` at a time, the rest as slots free. The first failure gives up the rest and is thrown |
| `timeout(ms, branch)` | `{ ok: true, value }` or `{ ok: false, timedOut: true }` | Gives the branch up when `ms` passes on the clock |
| `retry(branch, { attempts, delayMs, when? })` | The value of the attempt that succeeds | Each attempt a fresh branch scope; the delay through the clock; the last failure thrown |
| `stream(source, { max, drop })` | An async iterable | `source(emit)` returns how to dispose of it; disposed when the loop ends or the owner goes; holds at most `max`, dropping by `drop` |

Each is a wait of the scope's, so the graph check reads `await race(...)` as it reads `await ask(...)`.

### What a push source is otherwise

A source whose items each change what the state shows is `listen` with `raise` of a declared event: declared, in a
step each, and no `run` at all. `stream` is for work that consumes a source as part of a longer piece of work.

## Costs

- A tree of branch scopes inside the kernel, ended in order and checked under every ordering of `explore`.
- Five more members of the work scope, each of which the graph check, the inspector's in-flight view and the type
  tests have to know.

## Verification

- A loser's `ask` and `sleep` end with `Cancelled` before the race ends, under every ordering; the caller never sees
  it.
- `all` never has more than `concurrency` started, starts the next as one ends, and gives up the rest on a failure.
- `timeout` gives its branch up at the deadline on a test clock; `retry` hands each attempt a fresh scope.
- `stream` disposes once, when the loop ends and when the owner goes, and drops as `drop` says past `max`.
- Every new kernel line killed by Stryker.

## Open questions

1. Does a branch that fails decide a `race`, as with `Promise.race`, or does the race wait for one that succeeds?
2. Does `all` take a mode that keeps going past a failure and gives each branch's outcome?
3. `timeout` over a branch that gives an `Outcome`, such as an `ask`: is its result flattened into one outcome with a
   `timedOut` kind, or nested?
