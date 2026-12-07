# apack-state: the design on one page

This is the design as it stands, with no history. How it got here, what was tried first and what is not built are in
[the plan](plan.md). Everything shown here runs: the kernel is [`src/`](../src/), and [files.md](files.md) says what each file is.

## A state

There is one primitive, a **state**. A state has its own data, and is at exactly one of the states inside it. What you
read is where it is and the data there:

```ts
{ at: 'thread.sending', data: { titles, threadId, text } }
```

Data exists only while the state that declares it is the case. `threadId` is there while the state is somewhere inside
`thread`, and reading it anywhere else does not compile.

## What a state declares

Its shape is a type. Its definition has the same keys at every depth, and is a value: frozen as `state()(def)` builds
it, with every plain object and array it reaches and the tables its builders make, so that what runs is what was
written. Its keys are read as its own, and nothing it inherits is a declaration.

| Key | What it says |
|---|---|
| `data` | Its own fields and their starting values. `given` marks one that whoever enters it has to give |
| `initial`, `states` | The states inside it, and which it is at when entered: a child state name, or a pure synchronous `(data) => name` function choosing from the entering/merged data at that level. `initial(data)` receives the data as the state will hold it, its plain objects and arrays copied and deeply frozen where `freeze` looks (an object's enumerable keys and an array's items, what a getter there returns included), while class instances (`Date`, `Map`, `Set`, custom classes) stored in `data`, and what is held under a symbol, a key not enumerated or an array's key that is not an item, are not cloned or frozen (same rule as `data` across the kernel, so mutating them is the caller's responsibility). When entering a compound state chain (`outer` → `inner`), every `initial(data)` along the chain is resolved up front against the entering data before any state is exited or any `setup`/`run` executes, so a throwing or invalid nested `initial` rolls back the entire start or move atomically. `initial(data)` is not called when a move names a child state directly (e.g. `{ at: 'outer.b' }`), and any child state it can pick cannot declare `given` fields — because `initial(data)` returns only a child name and cannot supply `given` values, those fields must be defaulted in `data` or belong to an ancestor |
| `on` | The events others may send it. A handler is synchronous and returns what happens next: `{ at, data }` |
| `internal` | The events it raises, which nothing else may send it |
| `answers` | The asks it answers. A handler returns the answer (or `answered(answer)` when its static type is ambiguous to the graph analyser), or `answered(answer, next)` to change something as it answers, and refuses by throwing `scope.refuse(...)` (`isRefusal(error)` identifies refusal errors in a shared `try/catch`). Accepts a builder `(answer) => ({ ... })` for two-phase `answer(name, { prepare?, work, done })` handlers separating off-transaction `work` from a fresh synchronous committing `done` step |
| `setup` | Synchronous, state-scoped setup hook held while the state is active (subscriptions, resource acquisition, cleanup registration, timer arming, and communication), without blocking `idle()`. Returning a cleanup registers it with `onExit` |
| `run`, `failed` | Work it does while it is the case, and where it goes if that work fails. Only a synchronous throw inside `run` rolls back its `transact` writes and sayings (`unsay`); whatever `run` returns (sync or async) is applied via `apply()` (moves at their turn against the data then, with any draft edit and `initial(data)` running once; refused returns report a `Defect` and leave data/caller objects untouched while keeping what `run` already wrote and said) |
| `starts` | Other states it runs |
| `follows` | Views of the database it keeps up to date |
| `loads` | Reads it is loading |
| `calls` | Writes it calls on demand |
| `arms` | Timers it arms on demand |

A handler returns the part of what is read that changes, under the names it is read by: `at` read is where the state
is and `at` returned is where it will be, as `data` read is its fields and `data` returned is what they will be. So
what a handler returns is a value and not a command.

## Standing things follow the data

`starts`, `follows` and `loads` are all **standing**: while the data says so, they go on. You never start, follow or
read by hand. A state declares each and says which fields of its data it depends on, and the kernel keeps what is
live matching the data, looking again only when one of those fields changes.

Each entry depends on the data in one of two ways:

- **`from: ['id']`**: there is one, and it reads these fields. It is asked again when one of them changes.
- **`each: 'titles'`**: there is one for each key of this field, or each item of a list. A key that appears starts
  one, and a key that goes stops it.

What is followed or loaded may say both: **`each: 'openDiffs', from: ['revision']`** is one for each key, every one
of them asked again when a field in `from` changes, the one before for that key stopped. A key that appears or goes
still starts or stops its own alone. `args` is given the key, and then the fields named: the key alone where there
is no `from`, and the key and an empty object where it is `from: []`. A `from` of `undefined` is no `from`, and one
that may be `undefined` types the fields as perhaps `undefined` too. An `args` that throws is reported once for the
values it threw for, and what it had live goes on as it was. A `load` may also pass **`every`** (finite milliseconds
`>= 1`, or `{ ms, first?: 'immediately' | 'after' }`), read once, when the state starts, and polled on as it was
then for the state's life: every key of an `each`, however late it comes, and every state inside, however late it is
entered, waits and polls by the `ms` and `first` read then, and nothing written to `every` afterwards changes that.
It is standing polling: once a read settles, the next read is
scheduled after `ms` on `clock` without overlapping in-flight work, keeping `idle()` true while waiting between polls,
and cancelling on `from` changes, removed `each` keys, state exit, or system stop. With `first: 'after'`, entering the
state or adding a new `each` key waits `ms` before the first poll (no `args` call or request is made until then, and
leaving or removing the key before `ms` cancels it with zero requests), while any `from` change cancels the waiting
timer and loads immediately for the new inputs. If `args` returns nothing or throws (either on a `from` change or on a
poll tick), further polling pauses for those values — reporting one defect on a throw while letting any read already
under way finish — until a named field changes, `reload` is called, its key goes and comes back, or the state is
re-entered. A named field
changed by what the load itself led to is a circle and asks nothing, but it still lets go of the values `args` threw
for: polling goes on as it was before the throw, the next poll `ms` after.

To refresh a standing `load` imperatively without adding a counter field to `data` and `from`, declare its cardinality
on `Shape.loads` (`'single'` or `'each'`) and call **`reload(name, key?)`** from a handler: it aborts any in-flight
request or waiting `every` poll timer, re-evaluates `args` against current `data`, and starts a fresh load immediately
(or stays idle if `args` returns nothing). For an `each` load, pass `key` to reload that active key alone (no-op if
inactive) or omit `key` to reload every currently active key.

So changing data is how they start and stop (and `reload` refreshes a standing load on demand):

| To do this | Do this |
|---|---|
| Open a thread's state | Add its id to `titles` |
| Follow another thread's detail | Set `id` |
| Read the status again | `reload('status')` |
| Read every open diff again | `reload('diff')` (or `reload('diff', path)` for one open diff) |

## A write is called once

A write is not standing. Nothing in the data stands for it: it is fired once, because a handler called `call`. The
kernel sends it when the step commits, and keeps the record of which are in flight. A component reads that record
beside `at` and `data`, as `pending`.

| To do this | Say this |
|---|---|
| Stage a file | `call('stage', path)` |
| Push | `call('push')` |
| Stop a push | `cancel('push')` |

A read or a write need not be a system's to answer. In place of a system and an ask, a state may give options with
`work` of its own: a function that is given what `args` made (or `{}` / the call's `input` when `args` is omitted) and
a `signal`, and gives a value or a promise of one.

```ts
loads: (load) => ({
  exists: load({
    from: ['id'],
    args: ({ id }) => id,
    work: (id, { signal }) => client.entityExists(id, signal),
    done: (outcome) => ({ data: outcome.ok ? { exists: outcome.value } : { error: outcome.failure.message } }),
  }),
}),
```

Write `work` after `args` in the options literal so TypeScript infers its parameter type from what `args` returns (or
from the call's `input` when `args` is omitted); putting `work` before `args` leaves its parameter typed as `unknown`.
When the parameter type is inferred, `readonly` is preserved on both objects and arrays read from state data (an
explicit mutable object annotation such as `(box: { n: number }) => …` still compiles—a TypeScript assignability limit
on `readonly` object properties—and throws at runtime against the frozen value). It is read again, given up, `pending`
and `each` as an ask is. It starts as the step that asked for it commits, and not at all when that step is taken back,
and what it gives or throws reaches `done` as an outcome: `ok` with its value, or a `failed` one whose `error` is what
it threw. What follows it is a handler, which runs only while the state holds the very one it belongs to, so there is
no code after an `await` to guard. Given up, its `signal` aborts; the work itself goes on if it does not listen, and
what it ends with then goes nowhere.

Keeping the two apart is what Elm does with subscriptions and commands, and TanStack Query with queries and
mutations. It matters for three reasons: the kernel never changes a state's data, one thing owns the record of what
is in flight, and restoring a state reads again but does not write again.

The same split holds for imperative timers under **`arms`**: armed on demand with `arm(name, ...)` and cleared with
`disarm(name, key?)`. A timer is `single` or keyed `each`, and is built from one labelled object,
`single({ after: 100, expired, whenArmed })`: `after` is how long it runs, which an `arm` may override, and a timer declared
`{ single: 'at arm' }` / `{ each: 'at arm' }` leaves it out and is given its duration by each `arm`; `whenArmed` says what
arming it while it is armed does, `'restart'` (a debounce, the default) or `'ignore'` (a throttle); `expired` is what its
expiring does, left out for a pure-TTL flag.
Which timers are armed lives on `armed` beside `at`, `data`, and `pending`, disarms automatically on state exit, and
never blocks `idle()`. Like `call`, an `arm` belongs to the active state instance that declared it (so exiting or
self-re-entering that state in the same step drops it); to arm a timer on state entry or self-transition, call `arm`
from that state's `setup` or `run`. A name under `calls` or `arms` is one entry of `pending` or `armed` and stands for
one thing: it has one kind across a definition, and a state does not declare again a name a state around it declares.
States beside each other may share one.

## A complete example

A slice of the app's commit surface: its status, the diff of the selected file, staging, and a push. The real one is
1,778 lines, declares 54 asks, and keeps a hand-written list of which are under way. This has no ids, no list, and no
event for how an ask ended.

```ts
type Commit = {
  data: {
    gitStatus: GitStatus | null
    revision: number                                    // counts each change to the repository
    selectedGitFile: { path: string; staged: boolean } | null
    gitDiff: string | null
    pushPhase: string | null
    gitError: string | null
  }
  calls: { stage: 'each'; push: 'single' }              // staging for each of many paths, one push at a time
}

const commit = state<Commit, CommitEvent>()({
  data: { gitStatus: null, revision: 0, selectedGitFile: null, gitDiff: null, pushPhase: null, gitError: null },

  // Reads. Each is there because the data says so.
  loads: (load) => ({
    // Loaded as the surface starts, and again whenever the repository changes.
    status: load('code', 'commit.GET_GIT_STATUS', {
      from: ['revision'],
      args: () => ({}),
      done: (outcome) => (outcome.ok ? { data: { gitStatus: outcome.value } } : { data: { gitError: outcome.failure.message } }),
    }),

    // The diff of whichever file is selected. Selecting another cancels the read of the first.
    diff: load('code', 'commit.GET_GIT_DIFF', {
      from: ['selectedGitFile'],
      args: ({ selectedGitFile }) => selectedGitFile,
      done: (outcome) => (outcome.ok ? { data: { gitDiff: outcome.value.text } } : { data: { gitError: outcome.failure.message } }),
    }),
  }),

  // Writes. Each is called when a handler says so.
  calls: ({ single, each }) => ({
    stage: each('code', 'commit.STAGE_FILES', {
      args: (path) => ({ paths: [path] }),
      done: (outcome, { key }) => (outcome.ok ? undefined : { data: { gitError: `Could not stage ${key}: ${outcome.failure.message}` } }),
    }),

    push: single('code', 'commit.PUBLISH_BRANCH', {
      args: () => ({}),
      progress: (updates) => ({ data: { pushPhase: updates.at(-1)!.phase } }),
      done: (outcome) => ({ data: { pushPhase: null, ...(outcome.ok ? {} : { gitError: outcome.failure.message }) } }),
    }),
  }),

  on: {
    'commit.STAGE_FILE':  ({ path }, { call }) => { call('stage', path) },
    'commit.VIEW_DIFF':   ({ path, staged }) => ({ data: { selectedGitFile: { path, staged }, gitDiff: null } }),
    'commit.PUSH_BRANCH': (_, { call }) => { call('push') },           // a second while one is pending is the same push
    'commit.STOP_PUSH':   (_, { cancel }) => { cancel('push'); return { data: { pushPhase: null } } },
    'REPOSITORY_CHANGED': (_, { data }) => ({ data: { revision: data.revision + 1 } }),
  },
})
```

And the component that shows it:

```vue
<script setup lang="ts">
const { state: commit, send } = useState('commit')
</script>

<template>
  <Spinner v-if="commit.pending.push" :label="commit.data.pushPhase" />
  <li v-for="file in commit.data.gitStatus?.unstaged" :key="file">
    {{ file }}
    <Spinner v-if="commit.pending.stage[file]" />
    <button v-else @click="send({ type: 'commit.STAGE_FILE', path: file })">Stage</button>
  </li>
</template>
```

Whether a write is in flight is `pending`, which the kernel keeps and the component reads. It imports nothing but the
state.

## The other two standing things, in the same grammar

```ts
// States it runs: a thread for each title, told which it is.
starts: (start) => ({
  thread: start(thread, { each: 'titles', given: (threadId) => ({ threadId }) }),
}),

// Views it follows: the detail of the open thread (or nothing when `id` is null), and one for each open tab.
follows: (follow) => ({
  detail: follow('threads', 'detail', { from: ['id'], args: ({ id }) => { if (id) return { id } }, updated: (update) => … }),
  tab:    follow('threads', 'tab',    { each: 'openTabs', args: (threadId) => ({ threadId }), updated: (update, { key }) => … }),
}),
```

In both `loads` and `follows`, `args` doubles as the conditional gate: returning `null`, `undefined`, or `false` (or
simply `if (!id) return`) aborts any in-flight load or stops the view without calling `done`/`updated`, while narrowing
the guarded value in TypeScript automatically.

## When to use which

| What it is | Use |
|---|---|
| A value fetched for some arguments | `loads`, with `from` (and `every` to poll after each read settles, or `reload(name)` to refresh on demand) |
| A value worked out by the state itself (a client's call, a file) for some arguments | `loads`, given its own work in place of a system and an ask (with optional frame-batched `progress`) |
| A value fetched for each of many things | `loads`, with `each` (`reload(name, key)` for one key, `reload(name)` for all active keys) |
| A write to fire, one at a time | `calls`, with `single`, and `call(name, input?)` (`pending.<name>: boolean`) |
| A write to fire, one per key | `calls`, with `each`, and `call(name, key, input?)` (`pending.<name>: Record<string, true>`); `cancel(name, key)` cancels one key, `cancel(name)` cancels every active key |
| A write to fire, several unkeyed at once | `calls`, with `many`, and `call(name, input?)` (`pending.<name>: number`) |
| A write done by the state itself, fired on demand | `calls`, given its own work in place of a system and an ask (with optional frame-batched `progress`) |
| A timer to arm on demand (debounce, throttle, TTL flag, retry) | `arms`, with `single` or `each`, and `arm(name, ...)` / `disarm(name, key?)` (`armed.<name>`) |
| Something the surface is *in*, where what it accepts changes | A state with `run`, like `searching` |
| One long piece of work outside the kernel, waited for step by step | `run`, waiting with `outside((signal) => ...)` so that each wait ends with the state |
| Cleanup when work ends, when a state exits, or async teardown that must finish first | `defer(release)` (work), `onExit(release)` (state), or a `closing` state whose `run` awaits teardown before moving on |
| State-lifetime setup (external push subscriptions, resource acquisition, initial `arm`/`call`/`tell`) | `setup` (synchronous state-lifetime scope, automatic `onExit` cleanup, keeps `idle()` true) |
| A thing with a life of its own, one for each id | `starts`, with `each` |
| Data from the database that keeps changing | `follows` |

**Prefer declarative declarations over imperative `setup`.** Use `starts`, `follows`, `loads` (including `every` for
polling), `calls`, and `arms` whenever a resource is driven by state data, request/response lifecycles, or timers —
they are visible to the static graph analyser, automatically re-evaluated on `from`/`each` changes, and tracked in
`pending`/`armed`/`idle()`. Use `run` for tracked, cancellable work that awaits `ask`, `sleep`, or `outside(...)` or
returns a state transition. Reserve `setup` for synchronous state-lifetime wiring that has no declarative counterpart
(attaching external push emitters/DOM listeners, acquiring synchronous resources with `onExit` cleanup, or arming an
entry timer / sending an entry notification).

A call may declare a typed input in `Shape.calls` (`{ single: In }`, `{ each: In }`, `{ many: In }`). The frozen input is
passed to `args`, `progress` (`scope.input`), and `done` (`scope.input`), and is never written to `StepLog`. When the
ask takes `{}` — or, for `{ single: In }` / `{ many: In }`, when `Read<In>` is a plain object already assignable to the
ask's args — `args` may be omitted.

**Cancelling a group of calls: scope `calls` to a substate.** When a set of imperative calls belongs to a selection or
sub-flow (for example, a selected PR's `details`, `comments`, `threads`, and `fileDiff`, while the parent still owns
`list` and `access`), declare those `calls` on a child substate (e.g. `selected`). Moving out of or re-entering that
substate cancels every call it owns automatically without disturbing sibling or ancestor calls and without manual cancel
lists. When staying in the same state to cancel every active key of an `each` call (or every instance of a `many` call),
call `cancel(name)` without a key — matching `disarm(name)`. For latest-wins supersede on a `single` or `each` call,
declare `whenPending: 'restart'` (default `'ignore'`) instead of writing manual `cancel(name); call(name)` pairs. To
bound fan-out on `loads.each`, `calls.each`, or `calls.many`, declare `concurrency: N` (whole number `>= 1`): at most
`N` invocations run simultaneously while additional keys/calls queue FIFO in memory (`pending` reflects both active and
queued calls, cancelling a queued entry drops it without invoking `work`/ask, and leaving the state clears the queue and
aborts active slots).

**Per-state `invariants`.** Any state (root or substate) may declare an `invariants` table of pure `(value) => boolean | string`
predicates over its frozen committed snapshot (narrowed to that state, with no `Scope`). When `system({ invariants: true })`
(or `onSchedule()` / `exploreState()`) is enabled, invariants run after every committed step that touched a running state,
reporting failures or throws as observational `Defect`s with `step === StepLog.number` so `inspector.explain()` and
`explore()` / `exploreState()` pinpoint transient violations immediately; with `invariants` disabled (default), they incur
zero per-step cost.

## Talking to other states

| Verb | From | To |
|---|---|---|
| `raise(event)` | A state | Itself: an event only it raises, or one others may send it |
| `tell(name, event)` | A state | A backend system. Nobody waits |
| `tell({ surface }, event)` | A state in a window | Another surface in that window |
| `tell({ peer }, event)` | A state | A non-window peer named with `sys.peer(name, peer)`. Delivered after commit with no view hold |
| `ask(name, ask, args)` | A state's `run`, or an ask's handler | A backend system. One answer comes back |
| `progress(update)` | An ask's handler | Whoever asked, and only them |
| `broadcast(name, event)` | The backend | That surface in every window |
| `report(event)` | A state that was started | The state that started it |
| `call(name, ...)` / `cancel(name, key?)` | A state | The kernel: fire a declared write (with key and/or typed input), or cancel it (or all in flight for `many`) |
| `arm(name, ...)` / `disarm(name, key?)` | A state | The kernel: arm a declared timer (with key and/or `ms`), or disarm it (or all keys of `each`) |
| `reload(name, key?)` | A state | The kernel: imperatively refresh a standing `loads` entry (`single`, one key of `each`, or all active keys when `key` is omitted) |

A component reads and sends. It does not ask.

`tell({ peer: name }, event)` calls `port.tell(name, event)`, passing the peer name as the target `to`. To reach several
systems behind one `@apackdev/link` connection, name that same port once for each (`sys.peer(name, port)`, and remove each on `link.onEnd`);
if a remote system uses a different name than the local peer, wrap `tell` at the wiring site
(`{ tell: (_, event) => port.tell('remoteName', event) }`).

A write is told when losing it does not matter, and asked when it does. There is no third way to make one.

## A step's log

A system given `log` tells it of each step once it has ended, for a timeline or a devtools panel to read:

```ts
system({ side: 'window', log: (step) => timeline.push(step) })

// { number: 12, status: 'committed',
//   handled: [{ kind: 'event', ref: 'commit', name: 'commit.PUSH_BRANCH' }, { kind: 'call', ref: 'commit', name: 'push' }],
//   changed: { commit: { fields: ['pushPhase'], moved: false, pending: true, at: 'ready' } },
//   sent: [{ kind: 'ask', to: 'code', name: 'commit.PUBLISH_BRANCH' }] }
```

- **What began it, and everything after**: each thing handled in order, as its kind (an event, an ask, a view's
  result, how a read or write finished, what a state's work found), the state, and the name it was declared or sent by.
  An event a state raised is marked `own`, and one nothing took `ignored`, with why: `internal` where it is one only
  its state raises and it was sent from outside, `unhandled` otherwise. What moved its state says where to (`at`), so
  a step that handled several things says which moved what. An event or an ask that came through the
  system's port says where from (`across: 'window'` on a backend, `across: 'backend'` in a window); one sent, raised
  or asked here says nothing. When the sender system is inspected (`log` is attached), outbound port calls also carry a
  payload-free `WireOrigin` (`{ from: systemId, step, opId?, ref? }`) inside `PortSending`, stamped onto `StepLog.systemId`
  on the sender and onto `Handled.origin` (or `Handled.origins` for multi-step coalesced `progress`) on the receiver so
  cross-system causal edges are exact under arbitrary concurrency, drops, and `clear()`. When uninspected, `origin` is
  omitted for zero wire overhead. An ask, its progress, its answer and what is done with it carry one `id`, the system's
  own, as do a state's own work and what is done with it, and a view's updates, so that what one step began is found
  in the steps it led to. Everything else an earlier
  step led to says which (`since`): a timer's expiry the step that armed it, a load's poll tick the step that
  scheduled it, what a state's work came to the step it
  began in, and what work or a listener sent once its step was over the step that began it. What came from outside
  any step, or was sent in the step that handled it, says nothing. When the system is given
  a `clock`, `now` stamps when the step began, and every handler in the step reads that same `now`.
- **What changed**: for each state that did, the fields of its data, whether it moved, where it is, and whether
  its pending calls or armed timers changed.
- **Only what was taken.** A view's update, how a read or write finished, its progress, a timer's expiry, or a load's
  poll tick that is
  stale when its turn comes (the state no longer follows, awaits, has pending or has armed the one it belongs to) takes
  no step, so no log names it and the numbers have no gap for it.
- **What was sent at the commit (`sent`)**, in order: answers, with `ok` or the failure's kind; progress; tells, peer tells (with
  `dropped` when no peer has that name, or `failed` when its `tell` threw), asks, a state's own work started,
  broadcasts; asks abandoned when their state ended, and asks or own work `cancelled`, given up by whoever made them
  while they were under way (for own work, which has no separate answer entry, this includes when its result has
  arrived but has not yet been taken). Each by kind, to whom, and name, with the `id` of the ask, own work, or view
  it is of.
- **What a state follows is said as it begins and as it ends**, wherever the view is served: `follow` and `unfollow`
  in `sent`, by one `id`, for a view of the system's own as for one across a link. An unfollow is said once, whether
  or not the link still held the view.
- **What ends outside any step takes no step to be said.** A window that leaves its backend stops following at once,
  and an ask is given up as the work that made it ends: neither is a step, so the next step logged says them first,
  before what it sent itself.
- **A step the kernel threw out of is in no log, and keeps its number.** A defect reported in it names that number
  (`Defect.step`), and the next step is given the one after.
- **How it finished (`status`)**: `committed`; `lost`, when the step's `transact` threw and the system stopped (whether
  its rows were kept is unknown); `halted`, when it ran away.
- **Never what any of it carried.** An event's fields, a call's input, an ask's arguments, an answer, progress, a refusal's message and
  data are none of them in a log. A log that throws is its own to answer for, and the system goes on.
- **Structured defects (`onDefect`) and `using` cleanup.** `system({ onDefect })` receives each kernel defect as a
  structured `{ message, ref?, error? }` record (preserving original `Error` stacks) in addition to `trace('DEFECT: …')`.
  `System`, `Connected`, and `DefectGuard` implement `[Symbol.dispose]()` so tests and callers can clean up with `using`.

## What the graph says

`apack-state-graph` (`@apackdev/state/graph`) reads each state's graph off its source without running it: its states,
where each handler can move it, what it starts at, what it arms, starts, follows, loads and calls. It reads what
TypeScript's declared types say. A handler's result is read by the type of each value it returns, a name by the type
it was declared with and not the one it is narrowed to, and what is written out (a literal, a `const` given one, an
object literal nothing writes, a helper's code) as written, which never says more than its type.

So `complete: true` means: every move, initial, arm and start the graph names covers what the kernel can do,
**as far as TypeScript's static types are right at run time**. A value whose static type is wrong at run time is
outside it, whatever made it so: a lie (a cast that lies, `any`, `eval`, a Proxy that lies, a write that contradicts
the type, through a wider name or not, a getter that writes, a `__proto__` whose value contradicts the type), or one of TypeScript's own holes,
which no lie is needed for. A write through a wider name that contradicts no type, such as of an `at` a type leaves
out, is inside it: what it may have written is not read as written, and neither is a `const` handed on where the
kernel leaves it unfrozen (under a prototype or a symbol, in an object given a prototype, or in what a handler returns
frozen already). The known holes are these:

- a narrowing kept past a call that undoes it: `if (cur === 'b') { bump(); return { at: cur } }` keeps `cur` as `'b'`
  after `bump()` sets it to `'c'`, and so does everything made from it (`let w = cur`, `id(cur)`, `` `${cur}` ``,
  `[cur][0]`, a destructured binding). Where a handler, a table or an option is itself such a name, it is read as it
  is held rather than as narrowed, so this hole reaches it only through what is made from the name;
- `in` on a union, which keeps only the members that declare the name, though a value of another may hold it, and so
  everything made from it (`const hook = 'hook' in u ? u.hook : undefined`);
- a spread, and a merge of type parameters, typed as if what is spread held nothing its type leaves out
  (`{ at: 'b', ...plain }` and `merge(toB, plain): A & B` keep `'b'` where `plain` carries another `at`);
- an `answered(...)` merged with other fields (`Object.assign(answered(1, next), { count: 1 })`) and handed on under
  a type that requires those fields, which is read as the answer it is typed as.

Each is caught where it runs instead: `createInspector({ graphs })` holds each step to the graph and `defectGuard`
fails a test on a move, a placement or an armed timer the graph does not name, whenever a test runs that path. A
graph's `arms` (`{ name, in, kind, after, whenArmed }`) and `unreadArms` (`{ name, in }`) are structured records of
the timers it says can be armed (matching `moves` and `unknown`), so the inspector checks armed timers by exact scope
and name without parsing display strings, and `coverage()` surfaces undeclared arms in `undeclaredMoves` alongside
moves and placements: one nothing can arm is said by its finding, and is not among them.

Where the code is honest but its type says too little, the graph is `complete: false`, with a finding that names the
value, its type and one fix: an unannotated `let` read as `string`, a key worked out at run time, a spread of what is
not a `const` literal, and a result whose type does not say which state it names. Such a type is not read as saying
more than it does: `void`, which a function returning anything may be given; an `at` its type leaves optional or
takes only by an index signature (`at?: never` included), which a value of a type that leaves `at` out may carry with
any name; no `at` at all; an answer of a type `answered(...)` is assignable to (`{ answer: string }`, a record, `Json`),
which may come with any move (return `answered(answer)` when it makes no change); and what `Object.assign` or a merge of type parameters makes, whose later source may
replace an `at` its type does not declare. A result says where it stays with an `at` its type requires
(`at: undefined`), or by being written out. A definition held in a name rather than written where `state()` is called
is not read where it is written: each handler its type names, and each event, ask and timer it may hear, is unknown.

`strict: true` also refuses to rely on a type no value was checked against, where the value read is made from one
declared without a value TypeScript checked (`declare`, a declaration file outside the default library and this
package): what is read off it or called on it, each operand, what a call whose code is not read is handed, what a name
is given where it is declared, and what a helper's code returns (`uncheckedIn`, `src/graph/declared.ts`). It is no
more than that. A value that gets there another way is read by its type: one assigned to a name later, written under
a property or a class's field, held by a state's data, or passed as an argument. Following those is an analysis of the
whole program, in which a value kept under one name makes every property of that name unchecked. The inspector catches
what it misses.

The analyser also emits non-blocking `advisory` findings (`src/graph/nudges.ts`) that surface in `findings`, `--json`,
and `text` without affecting `complete` or failing `--check` / `--strict`: clusters of 3 or more pure pass-through
`on` / `answers` handlers on one state forwarding to the same `child(...)` slot, and single handlers cancelling 3 or
more distinct statically named calls (suggesting a child substate so leaving or re-entering cancels the group
automatically).

## What holds, always

- **Only a handler changes data.** The kernel never does. What is in flight is its own record, beside the data.
- **What a state holds is a value, and it is frozen.** A write to it throws on the line that tried, and most do not
  compile: what is read is typed so that no field can be assigned, at any depth, and a list a
  field holds cannot be changed in place. One that runs is reported with what to write. A component is
  handed these same objects, a field at a time, and runs again at least when a field it read was replaced. To be
  exact inside a field, give each of many a state of its own, or read the part through a `computed`.
- **A definition is a value, frozen when it is built.** `state()(def)` freezes what it returns, and every plain object
  and array reached from it, by the rule data is frozen with: functions and class instances are left as they are. A
  write to it afterwards throws on the line that tried, whether it reaches it through `g.def` or through an object it
  was spread from, and freezing walks on through what the author froze shallowly. Every callback, handler, table
  builder, and table-option hook is typed `this: void` and called unbound (`this === undefined`), never on `def` or an
  entry object. The kernel never calls a table builder: `follows`, `loads`, `calls` and `arms` are built as the
  definition is, and frozen with what their entries hold; `starts` is built when a state declaring it is first
  started, and frozen then, since a state may start itself and its builder names a state that does not exist until it
  returns. That is the one window: what a `starts` builder closes over, between construction and the first start. The
  kernel reads keys as its own enumerable properties, so nothing inherited is a declaration. What the kernel runs is
  the table as written.
- **A change is all of it or none.** What the compiler refuses, the kernel refuses too, whole, where it is tried.
- **One message and everything it causes is one step.** Nothing leaves until the step commits, so nobody sees a
  half-made change, and what runs is matched to the data once, as the step ends.
- **A step is one database transaction.** A handler's rows, its data and what it sends are kept together, a handler
  that changes nothing has written nothing and said nothing, a link is written to rows that are there, and a write outside a step is
  refused. A window hears of a step after its views show it. A thrown outer `transact` stops the system as `lost`
  without claiming nothing changed (a post-commit failure such as a failed sync can leave rows committed while
  `transact` throws), and every ask is answered. Nothing outside the database is part of it: git, files and models are
  done first, and the row that records one is written in the step its result arrives in.
- **A write conflict stops the system as `lost`, with no retry.** A host's `transact` may refuse a unit because a key
  or range the step read changed in another process since the unit's snapshot began (poisoning the unit so every later
  write and its commit also refuse). That arrives as a thrown `transact`, and the kernel stops the system as `lost`
  (nothing from the kernel leaves, and it does not retry or replay;
  [deferred/step-replay-on-write-conflict.md](deferred/step-replay-on-write-conflict.md)). That holds under the premise
  that a system's rows are written only by the running app's process (kept in `apack` by routing live CLI writes through
  the running app, owed in `monorepo`), so a write conflict is a broken invariant rather than a race to retry. The
  kernel stays agnostic of database error codes and stops as `lost` on any outer `transact` throw — a write conflict
  (`WRITE_CONFLICT`), a database replacement (`DATA_REPLACED`), or a post-commit durability error (`NOT_DURABLE`, where
  the rows were committed before the throw); the raw error is preserved in `Defect.error`, and the distinction is
  host-level (for example, adopting a replacement on restart vs. reporting an unexpected external writer). Because the
  kernel also wraps `setup` and synchronous `run` on `start`, and cleanup work on `stop`, inside their step's
  `transact`, a write conflict in `setup`, in `run` (even when `failed` is declared), or in an `onExit` cleanup at
  `stop` poisons that unit, ends the start or stop step as `lost`, stops the entire system (sibling states included),
  leaves nothing sent or written, and refuses further work.
  An optional `afterTransact()` hook on `system(host)` runs once on every committed step (including without `transact`,
  and on committed `stop()` or `'halted'` steps) right after `transact` returns and `stepping` clears — before
  subscribers, outgoing deliveries, and `log` flush — while `flushing` still queues any follow-up `raise`/`tell`/`send`/`ask`/`start`/`stop`
  for the next step synchronously without re-entrancy or microtask deferral, and never runs whenever `transact` throws
  (`lost`).
- **Work has one owner and stops when its owner does.** A state's `setup` and `run` are the state's. An ask is the asker's. What a
  state starts, follows, loads or calls is that state's. Stopping a top-level state with `stop(handle)` ends that state
  and everything it started without touching sibling top-level states; `stop()` ends them all. In `@apackdev/state/vue`,
  each top-level `useState(name)` retains its own last committed snapshot in `src/vue.ts` across a synchronous stop
  (including through Vue teardown hooks) until a new state starts under the same ref, while a `Started` child handle
  still transitions to `undefined`. `setup` keeps a
  state-lifetime scope until the state exits without blocking `idle()`, cleans up automatically on exit, and ignores
  late callbacks after exit. When `run` or an ask's handler finishes (returns or throws),
  the kernel cancels any `ask`, `sleep` or `outside` it started and ignores any later calls on its scope (`raise`, `tell`,
  `progress`, etc.). Public `scope.signal` means cancellation only (the state was left, the asker left, or the system
  stopped): it does not abort on normal completion, so outside work handed `scope.signal` and not awaited is not stopped
  when `run` or an ask returns. Public `scope.rootSignal` aborts only when this running state stops (`sys.stop()`,
  `sys.stop(handle)`, or its starter stopping it) — surviving substate transitions and asking client disconnects —
  giving long-lived states an actor-lifetime cancellation token without closure-scoped active flags.
- **An answer and the change it makes are one thing.** Whoever asked is never told of a change that was not made.
- **An ask, a `sleep` or an `outside` whose owner has gone throws `Cancelled` where it is awaited**, so `finally` runs and what was held is let go.
- **Work waits through its scope.** Work the kernel did not start is waited for with `outside((signal) => …)` (an
  existing promise is `outside(() => ready)`), and then nothing after it runs for a state that was left. `outside`
  hands the callback a signal that aborts when the state is left, whoever asked goes, or the work ends, and does not
  call it at all if the owner has already gone. Pass `{ defer }` (released when the work ends or its owner leaves),
  `{ onExit }` (released when the state is left, or at once if the wait settled after its owner left), or `{ onCancel }`
  (released only if the wait was cancelled or never awaited) to release a value acquired by the wait without losing it
  if the state is left before the work resumes. `defer(release)` (work lifetime, named after TC39
  `DisposableStack.defer`; unlike TC39's, it returns a function that takes `release` back without running it) and
  `onExit(release)` (state lifetime) share one last-first stack on state exit; the kernel invokes each release synchronously before the next state's `enter`, does
  not await a returned promise, and isolates throwing and rejecting cleanups as defects. What the work ends with is given on a later
  turn, when nothing is queued between the wait ending and the work going on, so a state left after its outside work
  ended and before its work went on is `Cancelled` like any other. Awaited bare, a promise resumes the work whenever
  it settles: what the work then says through its scope does nothing, and what it does outside the kernel happens. One
  that fails with nothing having waited for it by the time its work ends is traced. The graph check says where a `run`
  awaits bare and goes on to what cannot be taken back.
- **Handlers are pure; work is not.** A handler's result depends only on its data, the event and the step's `now` (recorded in `StepLog.now`). In `run` or an ask's handler after an `await`, `now` reads the clock live and is not logged, so a decision that must be replayable belongs in the handler that receives the work's result.
- **What is no longer held is not heard from.** What a view delivers, how a read or a write ended, what it said
  before it ended, and a timer's expiry reach a handler only while the state holds the very one they belong to. One
  that was left, stopped, cancelled, disarmed or begun again by the time its turn comes takes no step at all.
- **Nothing depends on itself in a circle.** What a view delivers, or how a read ended, may not change a field it is
  itself asked from.
- **Every ordering is checked, not the one that happened.** A schedule stands in for the event loop and runs a
  scenario under every ordering its messages allow.
