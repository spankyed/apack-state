# Settled writes: a contract for work that changes the world

Request for comments. Written 2026-12-06 and decided 2026-12-07. Every commit, pull request and page named here is
cited as it stood when it was read, no later than the second date.

**The problem.** Work that a state declares is a read or a write. A read's result can be dropped when nobody wants
it. A write has changed something by the time it ends: files are on disk, or gone from it. The library gives both
the contract of a read, so a write whose asker has left is never recorded by the state that started it. apack works
around that by hand in 37 places (section 1).

**What is proposed.** A write that was launched is settled: its `done` runs while its state is active, whoever has
stopped asking. Nothing here adds a top-level export or a second kind of thing. It is a contract for work a state
already declares.

| Section | The change | Where it is built |
|---|---|---|
| 2.1 | `done` runs when the asker has left, and only its answer is dropped | [#181](https://github.com/spankyed/apack-state/pull/181) at `d74a46d` |
| 2.2 | A kept refusal, `answered(refuse(...))`, keeps its step, and a thrown one undoes it | #181 at `d74a46d` |
| 2.3 | `prepare` is a step: it may write and say | #181 at `d74a46d` |
| 2.4 | `work` may ask another system | #181 at `d74a46d` |
| 2.6 | A handler is synchronous, and whatever awaits is declared work | Step 2 of section 10 |
| 2.7 | A state may postpone what it cannot take yet | Step 3 |
| 4 | Every launch waits for the durability watermark | [#186](https://github.com/spankyed/apack-state/pull/186) at `74f12c5`: no defect open |
| 5.1 | A drain waits for the work and resolves at the watermark | Step 4, for which [#182](https://github.com/spankyed/apack-state/pull/182) is read |

**What is decided.** All of it is accepted, in this order (section 10):

1. #181 merges, and then #186, which has no defect open at `74f12c5` (section 4).
2. Section 2.6 is the next change. An `async` handler no longer compiles, and this repository's own checks and
   documents move with it.
3. Postponement (section 2.7), before drain.
4. Drain, built once on the kernel as it then is. #182 is read for it and closed without merging.
5. apack moves in one change, which is its pin moving to the commit that has drain. It never pins a commit where
   both forms compile, so its typecheck lists every site and proves the move finished.

Two things are decided as not built. The declaration that would let a launch go ahead of the watermark is recorded
and not built (section 4). Nothing is built for work that asks its own state: six of the terminal's seven operations
have one piece of work and its restart is states (section 2.5), and declared work with several phases is deferred
([phases.md](../deferred/phases.md)).

Section 11 is the direction all of it is a step toward. Two rules are decided there and not scheduled: a state
that holds the work under its parent, and a paused schedule that owes one run for each trigger.

**How to read it.**

| Section | What it holds |
|---|---|
| 1 | The problem, and a census of the places in apack that work around it |
| 2 | The six changes, with apack's code before and a sketch after |
| 3 | Where a write leaves its result, and what makes each place safe |
| 4 | The durability gate: the rule, what it asks of the store, and the defects in #186 |
| 5 | What the contract asks of drain and of the run combinators |
| 6 | Three follow-ups, described and not requested |
| 7 | Nine questions the proposal raises, each answered |
| 8 | What was considered and not proposed |
| 9 | What was run, what was read, and what was not verified |
| 10 | The sequence, and the properties each change is accepted on |
| 11 | The direction: three rules, a state that holds work, a paused schedule, and a schedule's time of day |
| 12 | Outside sources |

**Terms.**

- **Step.** One input taken by a state. Its handler runs, and what it writes and says is committed together.
- **Kernel.** This library's runtime (`src/kernel.ts`), which takes steps and launches work.
- **Declared work.** What a state declares under `calls`, `loads` or a two-phase answer. The kernel launches it
  after the step's commit, and it runs outside any step. Where this document says own-work, it means the same.
- **Two-phase answer.** An `answers` handler written `{ prepare?, work, done }` (#181). `prepare` runs in the step
  the ask arrives in, `work` runs outside any step, and `done` is a later step that applies the result and answers.
- **Settled, dropped.** Work is settled when its `done` has run. It is dropped when its result is ignored and `done`
  is not called.
- **`D`, the watermark.** The newest commit the store has synced to disk. The gate (#186) holds what a step says
  and launches until `D` has passed that step's commit.
- **Frontier.** What a host gives the system so that it can ask about `D`: `durable(seq)` and `waitDurable(seq)`. A
  host with a plain `transact` has none, and the gate then does nothing.
- **Epoch.** hardwood opens a new one at each recovery. A commit number of one epoch is never compared with a
  number of another.
- **Drain.** `sys.drain(handle)`, which a host awaits before it reloads, disables or uninstalls a pack.
- **Configuration.** Every state's active path and data, with what is in flight: what a step takes and gives back
  (section 11).
- **Site.** A place in apack's source at `1b6afd4107`, named by its line. A bare number is a line of the packs
  system, `packages/apack-host/src/features/packs/be/system.ts`.
- **The door.** A package's public entry: for this library, what `src/index.ts` exports.

**Evidence.** A source review. Sections 2.1 to 2.4 are built in #181, and section 4's gate in #186. Nothing else
proposed is prototyped, and every block marked "after" is an uncompiled sketch. Section 9 lists what was run, what was
only read, and what was not verified.

| What was read | At |
|---|---|
| apack-state `master`, with its plan for run combinators | `6b5ba07` |
| #181, two-phase answers | `f41e532`, then `d74a46d` |
| #182, graceful drain | `fb5c994` |
| #186, the durability gate | `3f858a2`, `cf44e5b`, `d7a598f`, `9963156`, `bc646c5`, then `74f12c5` |
| apack's `monorepo`, on `feat/state-cutover-hardening` | `1b6afd4107` |
| [apack#736](https://github.com/spankyed/apack/pull/736), which takes routing out of apack's bus | `f5b21c2` |
| hardwood `master` | `3c7f9ff`, then `82f2845` |
| elmdb's v3 umbrella ([elmdb#299](https://github.com/spankyed/elmdb/pull/299)) with its `docs/v3/api-decisions.md` | `de4fdc36` |
| [elmdb#324](https://github.com/spankyed/elmdb/pull/324), the durability worker | `6269904e` |
| [elmdb#326](https://github.com/spankyed/elmdb/pull/326), a draft that puts elmdb's database on hardwood | `ac457560` |
| `@apackdev/clock` | `5ead3a1` |

## 1. The problem: a write is given the contract of a read

The grammar already tells the two apart. `loads` are standing reads; `calls` are "imperative writes fired via
`call(...)`" ([api.md](../api.md), `Def` keys), and `CLAUDE.md` holds them apart as a rule. The
[paper](../paper/state-system-programming.md) says the same in section 7: "Reads, writes and standing resources have
different contracts."

What they are given when they end is one contract, a read's:

- "Revoking that owner prevents obsolete results from changing state" (the paper, section 3).
- `cancel(name, key?)`: "Aborts responder; `done` is not called" ([api.md](../api.md), handler scopes).
- #181 at `f41e532`, `docs/guarantees.md`: "If the answering state exits or the caller cancels before `done` commits,
  `done` never runs."

That is right for a read: a result nobody wants is dropped and nothing is owed. It is wrong for work that has already
changed the world. Files are on disk or gone from it, and the state that asked for that is never told. The paper puts
this outside the model on purpose ("External services, files and nonparticipating databases require separate recovery
protocols", section 11.2), and apack's code lives in exactly that place.

### The consumer: 24 call sites of `commitInStep`

apack's cutover has two hand-written helpers named `commitInStep`, one in
`packages/apack-host/src/features/packs/be/system.ts` and one in
`packages/default-setup/src/features/library/be/system.ts`. Each raises an internal event that carries a `settle`
callback, and resolves a promise when that event's step has committed. The library's says why it exists: it uses
`raise` "so DB writes and `FOLDER_CHANGED` broadcasts still commit after irreversible disk I/O even if the asking
client disconnects." The packs helper aborts "only if `packsSystem` itself stops (never when an asking client
disconnects)."

There are 24 call sites, 21 in the packs system and 3 in the library. They take four shapes.

| Shape | What the site does | Sites | Count |
|---|---|---|---|
| T, terminal | One commit, then the answer, which is fixed before the commit | packs 777, 970, 979, 993; library 297, 315, 335 | 7 |
| K, kept then decided | The commit is kept; its result decides between an answer and a refusal ("installed but …") | packs 611, 677, 739, 820, 886, 1018, 1038 | 7 |
| R, notify then refuse | Commit only a broadcast (`EMIT_LIST`, `EMIT_ENABLED`), then `throw refuse` | packs 628, 634, 694, 700, 842, 910, 926, 954, 961 | 9 |
| I, intermediate | Commit, more outside work, commit again | packs 977, followed by 979 | 1 |

| Line | Handler | Internal event | Shape |
|---|---|---|---|
| 611 | `INSTALL_PACK` | `COMMIT_INSTALL` | K |
| 628 | `INSTALL_PACK`, busy | `EMIT_LIST` | R |
| 634 | `INSTALL_PACK`, error | `EMIT_LIST` | R |
| 677 | `REPLACE_PACK` | `COMMIT_INSTALL` | K |
| 694 | `REPLACE_PACK`, busy | `EMIT_LIST` | R |
| 700 | `REPLACE_PACK`, error | `EMIT_LIST` | R |
| 739 | `RESTORE_PACK` | `COMMIT_INSTALL` | K |
| 777 | `UNINSTALL_PACK` | `COMMIT_UNINSTALL` | T, after teardown |
| 820 | `UPDATE_APP_PACK` | `COMMIT_UPDATE` | K |
| 842 | `UPDATE_APP_PACK`, error | `EMIT_LIST` | R |
| 886 | `UPDATE_PACK` | `COMMIT_UPDATE` | K |
| 910 | `UPDATE_PACK`, error | `EMIT_LIST` | R |
| 926 | `TOGGLE_PACK_ENABLED`, busy | `EMIT_ENABLED` | R |
| 954 | `TOGGLE_PACK_ENABLED`, assert failed | `EMIT_ENABLED` | R |
| 961 | `TOGGLE_PACK_ENABLED`, save failed | `EMIT_ENABLED` | R |
| 970 | `TOGGLE_PACK_ENABLED`, disable, no systems | `COMMIT_DISABLE` | T, after teardown |
| 977 | `TOGGLE_PACK_ENABLED`, disable, systems | `EMIT_ENABLED` | I |
| 979 | `TOGGLE_PACK_ENABLED`, disable, systems | `COMMIT_DISABLE` | T, after teardown |
| 993 | `TOGGLE_PACK_ENABLED`, enable | `COMMIT_ENABLE` | T |
| 1018 | `DEV_RELOAD` | `COMMIT_DEV` | K |
| 1038 | `DEV_INSTALL` | `COMMIT_DEV` | K |
| library 297 | `DELETE_ITEMS` | `COMMIT_DELETE_ITEMS` | T |
| library 315 | `MOVE_ITEMS` | `COMMIT_MOVE_ITEMS` | T |
| library 335 | `UPDATE_SYMLINK_PATH` | `COMMIT_UPDATE_SYMLINK_PATH` | T |

Every one of the 24 needs its commit to run when the asker has gone. That is the helpers' stated purpose.

### What #181 covered before these changes

| Shape | #181 at `f41e532` | Why not |
|---|---|---|
| T, plain: 993, library 297, 315, 335 | Fits by shape | |
| T, after teardown: 777, 970, 979 | No | `teardownPack` sends to the bus and waits for it during the work; `work` is given `{ signal, progress }` only |
| K: 7 sites | No | A refusal in `done` takes back the step's rows and its word, and these keep the commit and answer no |
| R: 9 sites | No | The same; and 926, 954 and 961 would land in `prepare`, whose scope is read-only |
| I: 977 | No | One `done` for each ask |
| The asker gone: all 24 | No | `done` never runs once the caller has cancelled |

So #181 at `f41e532` had the right shape for 4 of the 24 and the wrong guarantee for all of them. The first four
changes below are what it needed for the other 20, and #181 at `d74a46d` builds them.

### The same helper under other names

The 24 were found by the name `commitInStep`. Looked for by what it is, an event type that carries a function, the
pattern is in five files, on 22 events. That count is read from the syntax tree of every source file under
`packages/*/src`:

| File | Events | What each carries |
|---|---|---|
| `apack-host/src/features/packs/be/system.ts` | 8 | `settle`, and `start` or `commit` on four |
| `default-setup/src/features/library/be/system.ts` | 3 | `settle` |
| `default-setup/src/features/code/be/features/terminal.ts` | 9 | `done`, and `onCommit` on one |
| `default-setup/src/features/code/be/features/commit.ts` | 1 | `settle` (`COMMIT_TRUST`) |
| `apack-host/src/bus/bus.ts` | 1 | `afterStop` (`TEARDOWN_PACK`) |

The terminal has a helper of its own, `dispatchStep`, with 12 call sites, and the commit feature raises `COMMIT_TRUST`
once. With the 24, that is 37 places where work waits for a step of its own state.

The terminal's are a fifth shape:

| Shape | What the site does | Sites |
|---|---|---|
| S, a step asked for by the work | In the middle of its work, the work has its state take a step that reads the state's data, changes it, and hands a value back | `ALLOCATE_OPENING`, `BEGIN_RESTART`, `ATTACH_RESTARTED`, `COMMIT_RESTARTED`, `BEGIN_CLOSE`, `PLAN_RESIZE`, `FINISH_RESIZE`, `COLLECT_CLIENT_FITS`, `COMMIT_CREATED` |

A restart is three of them inside one `async` body: `BEGIN_RESTART` takes the next opening number and marks the
terminal exited, the work ends the old session and opens a new one, `ATTACH_RESTARTED` finds whether the terminal was
closed meanwhile and marks it live, the work may ask the session to be kept, and `COMMIT_RESTARTED` writes the row and
broadcasts. Each step decides from data as it is then, which is why none of them can be moved to the start or the end.
Section 2.5 sorts them.

Three more things at these sites are outside the model, and they come from the same missing contract:

- **Closures in events.** `settle`, `start`, `commit` and the bus's `afterStop` are functions carried in event
  payloads. The event is named and its meaning is not in it.
- **A step boundary that is where an `await` falls.** A plain `async` answers handler runs up to its first `await`
  inside the arriving step. Seven places in the packs handlers `await Promise.resolve()` only to leave that step
  before work that must not run inside it, schema DDL at most of them.
- **An operation's state kept outside its state.** `claimPackOperation`, the `teardowns` map, `pendingCommits` and an
  `active` flag hold what is in flight, where no snapshot shows it.

## 2. Proposal: six changes

None of the six adds an export. Sections 2.1 to 2.4 change one sentence of the guarantees, how a refusal is kept,
 the type of `prepare`'s scope and one member of `WorkScope`. Section 2.6 takes two forms away, and section 2.7
adds one key to a state. Section 2.5 changes nothing: it says what the terminal's sites become, and defers the one
thing they might have asked for.

### 2.1. `done` runs whenever the answering state is still active

The asker leaving aborts `signal` and drops the answer. It does not drop `done`. Work that has not passed its point of
no return stops on the signal and `done` is given that outcome; work that has passed it finishes and `done` records
what it did.

Before, in the library:

```ts
return runDiskRefusal(refuse, async () => {
  await removeSymlinkItems(symlinkIds) // the files are gone from disk
  await commitInStep(
    (settle) => raise({ type: 'COMMIT_DELETE_ITEMS', regularIds, notifyDisk: true, settle }),
    onExit,
  )
})
```

After:

```ts
DELETE_ITEMS: answer('DELETE_ITEMS', {
  prepare: ({ ids }) => ids.filter(symlink.isSymlinkId),
  work: (symlinkIds) => removeSymlinkItems(symlinkIds),
  done: (outcome, { args, broadcast, refuse }) => {
    // Runs with the asker gone too: only the answer is dropped.
    if (!outcome.ok) throw refuse('refused', outcome.failure.message)
    repository.libraryCommands.deleteItems(args.ids.filter((id) => !symlink.isSymlinkId(id)))
    diskChanged(broadcast, null)
  },
})
```

The sentence in `guarantees.md` becomes: if the answering state exits before `done` commits, `done` never runs; if the
caller cancels, `done` runs and its answer is dropped.

A state that exits with a write in flight is the case this leaves. It is the subject of owned execution
([owned-execution.md](owned-execution.md), [#182](https://github.com/spankyed/apack-state/pull/182)) and of
[fault-containment-and-drain.md](../planned/fault-containment-and-drain.md). What this RFC asks of it is small: a
state left with a write unsettled is reported as a `Defect` naming the write, until a drain can wait for it.

### 2.2. A refusal that keeps its step

A thrown refusal takes back the step's rows and its word, as it does now. A kept refusal, returned as
`answered(refuse(...))`, keeps them and answers no. It is the rule `Transact` already has, said once more: what
returns is kept, what throws is undone. A bare `return refuse(...)` is a thrown one, so the kept form is never
written by accident (section 7, question 1).

Before, `INSTALL_PACK`:

```ts
const committed = await commitInStep<{ problem?: string }>((settle) =>
  raise({
    type: 'COMMIT_INSTALL',
    packId: result.id,
    start: (bus) => {
      activeBus = bus
      return startAccepted!()
    },
    settle,
  }),
)
if (committed.problem) throw refuse('refused', `${result.name} was installed but ${committed.problem}`)
return { packSlug, packId: result.id, packName: result.name, version: result.version }
// …and in the catch:
await commitInStep<void>((settle) => raise({ type: 'EMIT_LIST', settle }))
throw refuse('refused', errorMessage(err))
```

After:

```ts
done: (outcome, { broadcast, tell, refuse }) => {
  if (!outcome.ok) {
    emitPacksList(registry, broadcast)
    return answered(refuse('refused', outcome.failure.message)) // kept: the list is sent, the answer is no
  }
  const { id, name, version } = outcome.value
  const problem = activate(registry, id, busTarget(tell))
  emitPacksList(registry, broadcast)
  if (problem) return answered(refuse('refused', `${name} was installed but ${problem}`))
  broadcast('packs', { type: 'PACK_ACTIVATED', packId: id })
  return { packSlug, packId: id, packName: name, version }
}
```

This is all 7 K sites and all 9 R sites. It applies to a synchronous handler as it does to `done`, so 926, 954 and 961
need no outside work at all: they send what holds and return the kept refusal.

### 2.3. `prepare` is a step like any other

`prepare` is given `EventScope` with `args` and `refuse`, as `done` is. What it writes and says is committed with the
arriving step, and `work` launches after that commit, as now. A `prepare` that throws or refuses launches nothing.

Before, disabling a pack that has systems:

```ts
await commitInStep<void>((settle) => raise({ type: 'EMIT_ENABLED', packId, enabled: false, settle }))
await teardownPack(registry, packId, busTarget(tell))
await commitInStep<void>((settle) => raise({ type: 'COMMIT_DISABLE', packId, emitEnabled: false, settle }))
return { packId, enabled: false }
```

After:

```ts
prepare: ({ packId }, { broadcast }) => {
  broadcast('packs', { type: 'PACK_ENABLED_CHANGED', packId, enabled: false })
  return { packId }
},
work: ({ packId }, scope) => teardownPack(registry, packId, scope), // waits for the stop: section 2.4
done: (_outcome, { args, broadcast }) => {
  broadcast('packs', { type: 'PACK_DEACTIVATED', packId: args.packId })
  emitPacksList(registry, broadcast)
  return { packId: args.packId, enabled: false }
},
```

That is site 977, the only one of the 24 that looked as if it needed a commit in the middle of its work. With this,
none of the 24 does. Section 2.5 has the terminal's.

A read-only `prepare` also cannot write down that something is in flight. A claim taken in the state's own data, in
the step that launches the work, is what would replace `claimPackOperation`.

### 2.4. `work` may ask

`WorkScope` gains `ask`, the member `Scope` already has. Work is given no data, no `tell` and no `raise`: it is
outside code that a state owns, and asking another system is what any outside caller may do. The ask is cancelled with
the work.

Its caller in the census is the wait for a pack's systems to stop, at sites 777, 970 and 979. Each calls
`teardownPack` (`packs/runtime/lifecycle.ts`), where the wait is a closure in an event:

```ts
busActor.send({ type: 'TEARDOWN_PACK', packId, systemIds, afterStop: finished })
```

What that becomes depends on whether apack still has a bus when it moves.

**With the bus, as at `1b6afd4107`:**

```ts
work: async ({ packId, systemIds }, { ask }) => {
  await ask('host/bus', 'STOP_PACK', { packId, systemIds })
}
```

The bus is not a state: it is a queue written by hand (`createBus`, `bus/bus.ts`), reached as `{ peer: 'bus' }`, and
it answers nothing sent to it. So this asks one thing of apack: the bus answers `STOP_PACK` itself, in the queue that
already routes asks to systems (section 7, question 4).

**With no bus.** [apack#736](https://github.com/spankyed/apack/pull/736), open at `f5b21c2`, names as its next step
the pack lifecycle calling the System itself, and the bus deleted after that. Then nothing is asked of apack. The
work awaits `sys.drain(handle)` for each of the pack's systems (section 5.1), `STOP_PACK` is never written, and the
three sites are covered by section 2.1 and by drain.

Either way `WorkScope` keeps `ask`. It is what work is given besides its value (section 2.6), and the run
combinators are written over it (section 5.2).

### 2.5. The terminal's sites, and phases deferred

The terminal asks its own state from inside its work at 12 call sites, through `dispatchStep` (section 1). Two
things were considered for it: a `raise` on the work's scope, and declared work with a list of phases that the kernel
runs. Neither is built. Read one by one, the sites do not ask for either:

| Operation | Sites | What it is | Becomes |
|---|---|---|---|
| Create a terminal | `ALLOCATE_OPENING` :1354, `COMMIT_CREATED` :1390 | A wait for restore, a step, the session opened, a step | A two-phase answer, once the wait is gone |
| Close a terminal | `BEGIN_CLOSE` :1431 | A wait for restore, a step, the session ended, and a removal where the session's exit will not bring one | A two-phase answer, once the wait is gone |
| Resize, asked | `PLAN_RESIZE` :1477, `FINISH_RESIZE` :371 | A step that plans, the session resized, a step that accepts the size if no later resize was planned | A two-phase answer |
| A client stops fitting | `PLAN_RESIZE` :822, then the same `FINISH_RESIZE` | The same, started by a call | A call |
| A client is forgotten | `COLLECT_CLIENT_FITS` :770, then a resize for each terminal | One step that plans every terminal and lists the client's recordings, then the resize above once for each terminal and a close for each recording | A step that makes one call for each |
| Restore at start | `ALLOCATE_OPENING` :397 and :488 | For each stored row in turn: a step, a session taken up or, where that fails, a second step and a session opened, a step | A step that makes one call for each row, one at a time |
| Restart a terminal | `BEGIN_RESTART` :570, `ATTACH_RESTARTED` :616, `COMMIT_RESTARTED` :650 | A wait for restore, three steps and two works | States |

All nine handlers these reach were read. `ALLOCATE_OPENING` adds one to a counter and reads nothing else, so the step
before the work can take it, twice for a restored row whose session may have to be opened. `PLAN_RESIZE`,
`COLLECT_CLIENT_FITS`, `BEGIN_CLOSE` and `BEGIN_RESTART` each read, write and decide what the work is given. That is
a `prepare`, or the handler that makes the call, written in the wrong place: a two-phase answer could not take it
while `prepare` could not write, which section 2.3 changes. `COMMIT_CREATED`, `FINISH_RESIZE` and `COMMIT_RESTARTED`
each apply what the work gave and answer, which is a `done`. Only `ATTACH_RESTARTED` stands between two pieces of
work, so six of the seven operations have one.

Work also sends its state an event without waiting, through the runtime's `dispatch`, at 11 sites. Eight are the last
thing their work does, which is a `done`. One comes before its work, and two have no work between them and the step
before. And start is two works: restore, then ending the kept sessions that no terminal claimed, which reads the
terminals restore committed. That is a second state after `initializing`, and nobody asked for it.

**The wait for restore.** The terminal's work reads its state in a second way, which a count of `dispatchStep`
sites does not show.
Eight of its answers begin with `await awaitRestore(…)`, a promise the runtime opens when the state reaches `idle`,
and six of them read `scope.data` after it. Three only read and answer (`REFRESH_LIST`, `OPEN_TERMINAL_TAB`,
`REWIND_SEEK`): work that waits, and a `done` that reads. Five do a step's worth before their work. Create checks the
limit and takes an opening, close and restart run their first step, and `KEEP_TERMINAL` and `REWIND` look the
terminal up. That step cannot be `prepare`, which runs when the ask arrives, while rows are still being restored.

By the rule below that is states and not phases. The ask means "not yet" in `initializing` and "do it" in `idle`,
both of which the terminal has, and `restoreReady` is that path kept by hand as a promise. What the library lacks is
a way for an ask to wait for a state that takes it: one that no active state handles is answered `unavailable`.
Section 2.7 adds it. `initializing` postpones the eight, each is handled once the terminal is `idle`, and the step
that came after the wait is then a `prepare`.

**Phases or states.** An operation with more than one piece of work is a straight line, or it is not.

It is states, each declaring its own work, when any of these holds:

- an event means something else while it runs, as a close does in the middle of a restart;
- what it holds differs from phase to phase, so that one shape of `data` would carry fields that are optional only
  because of where the operation is;
- it branches or repeats.

The paper has the reason: a component's active path "determines its available fields, handlers and work scopes"
([state-system-programming.md](../paper/state-system-programming.md), section 3). Whoever asked is then answered
that the operation has begun, and follows the state's view to see it end.

Restart has all three. `ATTACH_RESTARTED` asks whether the terminal was closed while the new session was opening,
and `COMMIT_RESTARTED` asks again whether it is still live on that session.
Each terminal's record carries a `state.kind` of `live`, `exited` or `closing`, which is a path kept by hand. The
work branches on whether a session was taken up again or opened. A second `RESTART_TERMINAL` for the same terminal
is joined to the first through a map of promises on the runtime. So a terminal is a state of its own, with
`restarting` a place in it. That is a rewrite of the terminal, and apack's move does not wait for it: until then a
restart is a two-phase answer whose `prepare` is `BEGIN_RESTART` and whose `work` keeps its two `dispatchStep`
calls. `ATTACH_RESTARTED` stays because it stands between two works. `COMMIT_RESTARTED` is a `done` by what it does,
and stays because the work acts on what it hands back: where that step did not run or failed, the work ends the
session it opened (`terminal.ts`, lines 662 to 686). The two reach the state through the runtime's own `dispatch`,
which nothing here takes away, and they are the one place left where work waits on its own state.

A straight line of two or more works would be declared as phases, which
[phases.md](../deferred/phases.md) sketches and defers: the census above found no caller for it.

### 2.6. One way to write work that awaits

There are two ways today. Declared work (`calls`, `loads`, a two-phase answer) is launched by the kernel, and its
result is applied in a step. A continuation (a plain `async` answers handler, an `async run`) runs to its first
`await` inside the step and then goes on by itself.

A continuation already has the three parts and does not name them: what comes before the first `await` is the
`prepare`, the rest is the `work`, and what it returns is applied in a later step. Where one part ends is where an
`await` happens to fall, which is why seven handlers in the packs system write `await Promise.resolve()`. And three
things in this document cannot reach it:

- section 2.1 settles a two-phase answer whose asker has left, and says nothing of a plain `async` handler;
- a drain interrupts `run` (section 5.1);
- the gate cannot hold what runs after an `await` (section 4).

Five of the terminal's answers do not divide into those three parts: each waits, then reads its state, then works
(section 2.5). Section 2.7 takes the wait away, and they divide as the rest do.

The change proposed, in four rules:

1. **A handler is synchronous and is one step.** `on`, `internal`, `setup`, `prepare` and `done`. An `async` function
   there does not compile.
2. **Whatever awaits is declared work**, written `{ prepare?, work, done }`. The kernel launches `work` after the
   commit and applies what it gives in `done`.
3. **The key says the contract.** `loads` and `run` are standing and are dropped when their state is left or
   drained. `calls` and `answers` are settled: `done` runs while the state is active.
4. **Work does not touch state.** It is given a value and gives one back, and `done` applies it. What it may do
   besides is ask another system (section 2.4).

What is asked or called is settled unless it says otherwise, because the two mistakes do not cost the same: a read
carried to its end wastes some work, and a write that is dropped leaves a disk half changed. Being dropped early is
something a read asks for where that saves real work.

Before, `CHECK` in apack's `open-file-watcher.ts`, of which the first lines were read:

```ts
CHECK: async (_args, { data, raise, signal }) => {
  const paths = Object.keys(data.files)
  const results = await Promise.all(paths.map(async (path) => ({ path, signature: await signatureOf(path) })))
  if (signal.aborted) return
  // …acts on results
},
```

After, where the body of `done` stands for what was not read:

```ts
CHECK: answer('CHECK', {
  prepare: (_args, { data }) => Object.keys(data.files),
  work: (paths) => Promise.all(paths.map(async (path) => ({ path, signature: await signatureOf(path) }))),
  done: (outcome, { data }) => {
    // compares with data as it is now, and returns the answer with any change
  },
}),
```

The check of `signal` goes, since the kernel makes it. `work` is given what `prepare` returned and nothing else, so it
cannot act on `data` that has since changed.

**What work is given, and what goes.** Today three scopes share one base: a step's (`EventScope`), `run`'s (`Scope`)
and a plain answers handler's (`AskScope`), the last two adding `ask`, `sleep`, `outside` and `defer` for use after
an `await`. With no handler that awaits there are two: a step's, and work's, which is `signal`, `progress` and `ask`
(section 2.4).

- **`outside` goes.** It binds a promise from elsewhere to the life of a continuation. `work` is that promise, and
  the kernel started it. apack calls it 10 times, each a bare `await outside(() => …)` that becomes the body of a
  `work`; none passes `defer`, `onExit` or `onCancel`, so `OutsideOptions` goes with no user.
- **`defer` goes.** It is a `try`/`finally` in `work`, which runs in the body's own order. apack has 3, each in an
  `async run`, each undoing a start that was interrupted. Registered on a signal, such a cleanup can start while the
  body it belongs to is still unwinding.
- **`onExit` stays, in a step only.** A step runs while its state is active, so a cleanup for the state's life is
  always registered on a state that has one. Work never has it: what work acquired for the state goes to `done`,
  which registers it. apack has 8, of which 2 are `commitInStep`'s and go, and 1 is in an `async run`.
- **`sleep` goes** to `arms`, where the test clock already is. apack has 1.

What this rests on is one rule for the kernel: **work that is dropped is still awaited.** Leaving its state,
`cancel`, a drain and a stop each abort its `signal` and ignore what it gives, and none of them counts the work as
ended before its promise has settled. Then the `finally` in `work` is the cleanup, a drain that waits for work waits
for it, and nothing is registered that a drain could fail to find. Section 10 has it as a property of drain.

apack's two watcher `run`s stay under `run`, each written as work with what it now defers in a `finally`.

**Considered and not proposed in its place:** keeping the `async` spelling and having the kernel start the body
after the commit. Less is rewritten, the parts stay unnamed, and a row written before the first `await` would then
be written outside any step.

**What it costs.** [generators-take-and-update.md](../wont-do/generators-take-and-update.md) counts 16 `run` bodies
and about 40 `async` handlers in apack, and declined a second way to write work for that count. This takes a way
away and adds none, and no commit of this repository has both (section 10). It has to be held by the types: the
repository's rule against a finding that can be wrong leaves no room for a check that guesses which `await` is a
write. It is a change to the door and does not hold up #181.

What it does not settle, section 7's question 3 does.

### 2.7. A state may postpone what it cannot take yet

Something that arrives where no active state handles it has two ends today: an ask is answered `unavailable`, and an
event is ignored. Three states in two features of apack need a third, "not yet", and each built it by hand:

- **The terminal.** Eight answers await `restoreReady`, a promise the runtime opens when the state reaches `idle`
  (section 2.5). That is the path from `initializing` to `idle` kept a second time, outside the state, where the
  kernel cannot see who is waiting on it.
- **The brain's system.** `running.paused` is a state already. Its handlers for `TRIGGER_BRAIN_EVENT` and
  `HANDLE_BRAIN_EVENT` append the event to `eventQueue`, and `RESUME_BRAIN` raises each of them again
  (`brain/be/system.ts`, lines 449 to 478 at `1b6afd4107`). No window is shown the list.
- **The brain's flow system.** `TRACK_EVENT` reads a `paused` flag in `data` and appends the event to
  `pendingEvents`, and `SET_PAUSED` raises each of them again (`flow-system.ts`, lines 737 and 765).

Section 11.3 decides a rule that serves the brain's two better, a state that holds the work under its parent. It is not
scheduled, and until it is built all three are callers of this section.

The change is that a state names what it postpones:

```ts
initializing: {
  postpones: ['terminal.CREATE_TERMINAL', 'terminal.CLOSE_TERMINAL', 'terminal.REFRESH_LIST', /* … */],
  // …
},
```

- While a state that postpones a name is active, an ask or an event of that name is kept and no handler runs. A
  postponement on an inner state wins over a handler on an outer one, as an inner handler does.
- When a step commits that changes the active path, what was kept is handled, in the order it arrived and before
  anything that arrived after it. A state that postpones it again keeps it. On a path with no handler for it an ask
  ends as `unavailable` and an event is ignored, as now. A change to `data` alone handles nothing again.
- What a state keeps, it keeps for its siblings. It is handled when the path moves to another state under the same
  parent, and it ends when that parent is left: an ask as `unavailable`, an event dropped and traced. The brain's
  list is `running`'s data and is emptied whenever `running` is entered, so what was held while paused does not
  reach the next run. `RESTART_BRAIN` goes from `running.paused` to a new `running.active` in one step, so a list
  handled on any change of path would carry it there.
- A postponed ask ends exactly once, as every ask does: handled, `abandoned` when its asker leaves, or `unavailable`
  when the parent of the state keeping it is left, which a stop and a drain both do. A drain waits for none of
  them, since none has launched anything.
- Postponing writes nothing and is not a step. The trace records it beside what it ignores, and the inspector lists
  what a state is keeping. A system that only keeps something is idle; whoever asked is not, as with any ask.
- The types check each name against the state's events and asks. The graph check refuses a postponement that no
  state reachable from it handles.
- How many a state keeps is bounded. Past the bound an ask ends as `unavailable`, an event is dropped, and either is
  a `Defect`.
- Nothing kept outlives its process. No state is kept across one yet.

The spelling is a sketch. The rules are the proposal.

**This library has already said so.** [restore-postpone-and-timers.md](../deferred/restore-postpone-and-timers.md)
deferred postponement on 2026-11-25, to be started by "two or three real `apack` ports hand-rolling" a buffer and a
replay. Those are the three above. [generators-take-and-update.md](../wont-do/generators-take-and-update.md) declined
`take(event)` in a `run` because what a state takes must be read from where the state is and from the graph, and
named what an early event needs: "event postponement". The paper has the reason both rest on: the active path
"determines its available fields, handlers and work scopes".

**Why it is declared.** `gen_statem` spells it as something a handler returns as it runs. A list on the state is in
the graph and in the types, and a decision taken inside a handler is in neither. UML declares it on the state too.

**Why an ask as well.** The deferred sketch leaned towards events only, since a postponed ask holds a caller's
promise open across a change of state. That is what `await restoreReady` does today, with nothing able to end it
but the asker's own signal. Held by the kernel it has the three ends above and shows in the inspector.

**Precedent, each read in its own documentation.**

- Erlang/OTP's [`gen_statem`][gen-statem-guide] has `postpone`. A postponed event is retried after a change of state,
  the queue starting again from the oldest of them, so they are handled before newer events. A change of data retries
  nothing, and its guide says to put a value that decides which events are handled into the state. That is the
  ordering above, and it is why the brain's `paused` becomes a state.
- [UML state machines][uml-state] give a state a list of deferrable triggers. An event on it stays queued until the
  machine is in a configuration that does not defer it.
- Akka has [`Stash`][akka-stash], and the example its documentation teaches it with is an actor that stashes what
  arrives until its first state has loaded from a database: the terminal's case. Its typed form makes the capacity an
  argument and fails when it is passed, which is the bound above.

**What it takes away from apack.** In the terminal: `restoreReady`, `openRestore`, `awaitRestore` and the eight
awaits, and with them the reason create, close, restart, `KEEP_TERMINAL` and `REWIND` could not begin with a
`prepare`. In the brain's system: `eventQueue`, the two handlers that fill it and the loop that empties it. In its
flow system: `pendingEvents` and its replay, with `paused` a state.

**What it does not take away**, each read and none a caller:

- **The flow system's `pendingNextSteps`.** A step's report is handled in full while the flow is paused: its run node
  is finished, its track counted, and the flow completed if that was its last. Only starting the next step is put
  off, and the list holds the starts that are owed. Postponing the report would put off all of it. As the code
  stands the list is data that a `paused` state owns. Section 11.3 has two ways it goes: the kernel holds the launch,
  or the start becomes an event of its own that `paused` postpones.
- **The shell's `awaitingSurface`.** It keeps an open or a send for a surface whose pack has not loaded, and raises
  it again when that surface arrives. Each entry waits for a surface of its own, a later open replaces one that is
  waiting, one can be cancelled by its token, and one that no pack will provide is refused to the user. That is a
  wait for a key and not for a place in the shell's path. It would be postponement if each surface were a child
  state of the shell with a place for loading, which is not proposed.
- **Five sites in the host's pack runtime** (`dev-install.ts`, `lifecycle.ts`, `reload.ts`) keep what work sends to
  the bus until a commit, and send it then. That is what a step does for what it says (section 2.3).
- **The surfaces' `pending` and `held` fields.** Arguments carried to the next ask, the order tabs are restored in,
  a dialog waiting for a confirmation, and a view's latest result held behind the surface's own writes. None keeps
  an event to raise it again.

### What these cover

| Shape | Sites | Covered by |
|---|---|---|
| T, plain | 4 | 2.1 |
| T, after teardown | 3 | 2.1, and 2.4 or drain |
| K | 7 | 2.1 and 2.2 |
| R | 9 | 2.2, and 2.3 where it comes before the work |
| I | 1 | 2.3 |
| S | 12 call sites in the terminal | 2.3 and 2.7 for ten of them; restart's two stay until the terminal is states (2.5) |

Two K sites, 611 and 677, come after a second claim, on the pack id a manifest names, taken in the middle of the
work. It is not a step (section 7, question 5).

`COMMIT_TRUST` in the commit feature is a read, then one commit, then an answer fixed before the commit: the
`TRUST_REPOSITORY` handler reads the repository's trust, raises the event, and awaits a `settle` its step calls after
writing the `trustedRepositories` setting. As a two-phase answer the read is `work` and the write is `done`.

What goes from apack once the sites are moved: both `commitInStep` helpers, `CommitSettlement`,
`afterCommittedOperation`, `pendingCommits`, the `active` flag, the eleven internal events whose bodies move into
`done` (eight in the packs system, three in the library), the function on seven of the terminal's nine, and the seven
`await Promise.resolve()`. `dispatchStep` and `pendingSteps` stay for restart's two events until the terminal is
states (section 2.5).

## 3. A write outside the store

A two-phase answer's work can leave its result in one of three places, and what makes it safe differs for each. This
section proposes text for `guarantees.md` and no API.

| Where the result is | What makes it safe | Example |
|---|---|---|
| In the store | Build it aside and link it in `done`'s own commit, so that commit is the one moment it is seen | A large value, a loaded tree |
| Outside, and it can be listed | `done` is a reconciliation: it reads what is there and writes rows to match, and the same code runs when the system starts | Pack directories, library symlinks |
| Outside, and it cannot be listed | A row written before the work, with a key the far side can refuse a second time | A request to a service that is not ours |

**In the store.** hardwood has this shape in its door: `Db::stage` leases an extent, `fill` and `seal` are done with
no write open, and `Tx::link` puts the result in a tree inside a commit. A crash before the link leaves an extent that
is free again without any cleanup. hardwood tried the other design, a reservation written to the journal, and cut it:
"A reservation that is durable outlives its writer, and has to be found and freed by a commit" (hardwood's
`docs/not-building.md`).

**Outside, and it can be listed.** The guarantee above does not come with the pattern. An install is seen by its own
rename on disk, which no commit holds, so a crash between the rename and the commit leaves one without the other
whichever comes first. What is left is for `done` to be something that can be done again: it reads what is on disk,
with what `work` returned as a hint and never as the truth, and the system runs the same reconciliation when it
starts. Making the change visible first and recording it second means one reconciliation finds both halves. All 24
sites are of this kind.

apack's installs already work this way, and from the disk, not from rows. A pack's directory is what makes it
installed, and `installed-packs.json` beside it holds only what the directory cannot say. Before any discovery, boot
puts back a build that a replacement cut short had moved aside, restores its record and removes stale staging
(`prepareHostDataDirs`), and then builds the packs system's view from the directories. `COMMIT_INSTALL` starts the
pack and broadcasts. It writes no row that records the install. Starting the pack writes the pack's own rows in that
step (its `onInit`, its migrations, its content), and boot writes them again when they are lost, since what gates
them is lost with them. So a lost `COMMIT_INSTALL` leaves what a kept one leaves: the next boot finds the directory
and starts the pack.

After a crash of the process at any point of a replacement, boot ends with the old build whole or the new one whole.
Two edges of the repair were found, both apack's. A first install cut short between the rename and the record leaves
a whole build with no record, which for a pack the app ships reads as the user's own. And a leftover whose pid is
the booting app's own is never repaired, even when it was written before this boot: the test for that pid comes
before the test of when it was written (`parseStagingDir`, `packs/staging.ts`).

The first edge shows what "can be listed" has to mean: the listing says everything the reconciliation needs. A
directory says a build is there. It does not say that an install was under way or what the pack's record was before
it. Two fixes close the edge. The small one writes the record before the rename on a first install, since boot
already drops a record whose directory is gone (`forgetPacksExcept`). The general one writes down, before the first
rename, the directories being moved, the pack's row as it was and who is writing, and removes that file last, so a
file found at boot means the install was never answered for and recovery puts back what was there. apack chose the
general one, in place of its record-recovery file and the reading of directory names
([apack#734](https://github.com/spankyed/apack/pull/734), open).
It is a file beside the directories and not a row: the record it protects is a file, and a row and a file cannot be
made to commit together.

A pack whose start fails inside `COMMIT_INSTALL` has nothing undone by the step. The failure is caught where the
pack is started and reported as "installed but", so the step is kept, with the rows of an `onInit` that had
succeeded and of the migrations that ran before the failure.

**An answer about files is true only once the files are synced.** The gate (section 4) holds an answer until the
store has synced the step's commit, and that commit says nothing about a file. Work that writes outside the store
and answers for it syncs what it wrote, and the directory of each rename, before the step that answers. apack's
installer does not: `writeInstalledPacks` writes a temporary file and renames it with no sync of the file or its
directory, and nothing under `apack-host/src/packs` or in `replace-dir.ts` calls `fsync`. That holds through a crash
of the process and not through a loss of power, after which a pack the user was told is installed can be missing, at
its previous build, or have its record back as it was. The work is the installer's and not the gate's.

**Outside, and it cannot be listed.** This is where a row of intent is needed, written before the request leaves. No
site in apack is of this kind today. It is not the one place something is written before the work: the installer's
file above is the same idea for work whose listing leaves something out, kept on the side where its record is.

## 4. The durability gate: a launch waits for the watermark

The approved gate holds "answers, outgoing sends (windows, peers), progress, and subscriber notifications" until the
durability watermark `D` passes the step's commit, and lets steps run ahead of `D`
([durability-gate.md](../planned/durability-gate.md)). It does not name the launch of own-work. #186's code holds
it all the same: own-work is started through the queue that answers and sends leave by, so a `call`, a `load`, an
ask leaving the system and a timer being armed all wait for `D`. #181's two-phase `work` is started from that queue
too, and on a trial merge it waits (section 9). At `9963156` the gate's check has a case with a call and a load, and
its property notes what the store answers at each launch.

At `9963156` #186 holds one thing more: what `sys.read` and `sys.snapshot` answer. A step's states are published
as the step is let out, so a subscriber told of one step does not read a later step that is not yet durable. It
follows that a host does not read its own step back until that step's sync: not right after a `send`, not after a
`start` behind a commit that is not synced, and not inside `afterTransact`. What is proposed: keep it. A rule
that subscribers are told at `D` and read ahead of it would hand a subscriber states no notice it was given
describes. At `bc646c5` `docs/guarantees.md` and `docs/api.md` say it.

The rule proposed: **every launch waits for `D`. A launch may go ahead of it only where its work is declared as work
that start-up finds and does again, from the durable rows or from the disk.** That is declared on the work, and
never read off the key the work is written under.

| Work | Is it found and done again when the system starts? |
|---|---|
| A read | Yes |
| A result built aside and linked in a commit (section 3, in the store) | Yes: unlinked, it is free again |
| A change outside that can be listed, in a state that reconciles when it starts | Yes: a crash in the middle of the work leaves what a launch followed by `lost` leaves, and the reconciliation finds both. apack's installs are of this kind (section 3) |
| A change outside that cannot be listed | No: its row of intent has to be durable before the request leaves |

**Considered and not proposed:** a write's launch waits and a read's does not. That rests on something the
kernel cannot check: that a `load` is a read is its author's word, and a `load` that asks another system may make
that system write. Holding by default keeps the safe answer the one that is written without thinking, and keeps
#186's property as it states it, "Nothing with `seq > D` ever left." hardwood's design draws the same line: "A commit
is visible when its roots are published and durable when its journal record is synced", and "What is read is let out
once it is durable."

**What the wait costs.** One sync, and two when the system is busy, since a sync notes the committed number before it
starts and does not cover a commit made after that. hardwood's record for an M1 Pro, inside space already allocated,
with `F_FULLFSYNC`, is 3.03 ms at the median, 4.24 ms for nine in ten and 18.00 ms at most. A two-phase write waits
twice, before its `work` starts and before its answer leaves, and the two cannot be one sync: `done`'s commit does not
exist until the work has ended.

**The declaration is not proposed for building yet.** No site in apack is known whose work is short against one
sync. What is recorded now is the one meaning the exemption has when a call site asks for it.

**What the gate cannot hold.** Only what is started through the leaving queue waits. These do not:

- `outside(fn)`, whose `fn` is called at once;
- what an `async run` or a plain `async` answers handler does after its first `await`;
- a synchronous `setup` or `run`, which acts inside the step and before its commit;
- `host.afterTransact`, by the decision that views follow the committed head. The rows it sees are the step's;
  what `sys.read` answers inside it, in #186 at `9963156`, is what was published before the step.

So a write is held at `D` only when it is declared work: a `call`, or a two-phase answer. Each of section 1's 24
`commitInStep` sites is in a plain `async` handler today and writes with no relation to `D`. This is the third reason
behind section 2.6, after an asker leaving and a drain.

Nor does the gate answer for anything outside the store. An answer that says a file is in place waits for the sync
of a commit that does not mention the file (section 3).

**The watermark moves only when somebody syncs.** In hardwood's door at `3c7f9ff`, `durable(seq)` reads and
`wait_durable(seq)` syncs, and nothing runs in the background. Its design has syncs running back to back while
unsynced commits exist; that loop is not in the door. So a gate keeps a wait outstanding while anything is held, as
#186's does on its usual path, and never decides from `durable` alone.

### What the gate asks of the store

elmdb v3's decisions name `admin.durable(seq)` and `admin.waitDurable(seq)` for JavaScript
(elmdb's `docs/v3/api-decisions.md`, read at `de4fdc36`). Its node binding has neither yet, and what it has, the
`waitDurable` option of `transact`, waits inside the commit call on the JavaScript thread. Three requirements, agreed
across the three repositories:

1. **Every `waitDurable(seq)` settles, and no caller drives the sync.** It settles as durable, as lost, or as refused
   with the outcome unknown. The third cannot be left out: recovery itself syncs, and on a device that has failed
   nothing can answer. A refusal is never read as lost.
2. **Within one process, a waiter costs at most two syncs**, the one in flight when it asked and the next, however
   many wait. Across processes that is not asked: it needs the sync lock and the waiters on the durable number that
   hardwood's design describes, which are not built, and one app beside a short-lived `apack db exec` does not need it.
3. **The JavaScript thread never waits on a sync.** `waitDurable` gives a promise. `durable(seq)` only reads: it may
   attach again after an expiry, and it does not recover a poisoned session, since recovery syncs. On poison it
   answers `not_yet`. The gate does not use `transact`'s `waitDurable` option.

The shape agreed is one worker for each open database, off the JavaScript thread, in elmdb's `elmdb-hardwood` crate
and not in hardwood, whose door starts no thread. It is started by the first `waitDurable`, so a short-lived open
starts no thread. `waitDurable` adds a waiter; the worker syncs back to back while any waiter is ahead of the
durable number, and each sync answers every waiter it covers. A worker with a handle of its own works on hardwood
today. One thing stalls it until a fix in progress lands: a sync notes the committed number under the writer lock,
so it waits behind a unit held open, and every waiter with it.

**The receipt says what was read.** elmdb proposed, and this accepts, a receipt of
`{ value, seq: number | null, readSeq: number, durable }`. `seq` is the commit's number, and `null` when the unit
wrote nothing. `readSeq` is the number of the snapshot the unit read: the stamp of the root it read, and not the
number its reader slot holds. `durable` is answered for `seq ?? readSeq`, where elmdb's decisions had it `true`
whenever the unit wrote nothing. The gate's barrier is then `seq ?? readSeq` for every step, with no rule of its own
for a step that wrote nothing.

Five more points are settled:

- **Numbers are ordered across hardwood's epochs, and durability is not.** elmdb gives JavaScript
  `(epoch << 32) | place` (`seq_to_u64`, `crates/elmdb-hardwood/src/layout.rs` at `de4fdc36`), so a number of a later
  epoch is above every number of an earlier one. hardwood answers a number by its own epoch, and its design says of a
  number of an earlier epoch: "It is never compared with a number of another epoch." So the gate keeps no watermark
  of its own. Each entry held awaits `waitDurable` for its own number, and the queue lets out its head when the
  head's answer arrives. The fourth defect below was #186 doing otherwise.
- **`close()` syncs once more**, answers the waits that sync covers, and rejects the rest as closed, which the gate
  reads as unknown.
- **The middle answer is spelled `not_yet`**, as #186 types it.
- **`transact`'s `waitDurable` option leaves the node binding.** The blocking wait stays in Rust.
- **hardwood answers a number of an earlier epoch by where its epoch ended** (`Hold::durable` in
  `crates/kernel/src/commit.rs`, held by `crates/kernel/tests/epochs.rs`). It is there at `3c7f9ff` and at `82f2845`,
  the commit elmdb's `store.rs` names. It answers so only once that end is recorded, which is the condition on
  hardwood below.

**What elmdb has built, and what it has not** ([elmdb#324](https://github.com/spankyed/elmdb/pull/324), merged, read
at `6269904e`). In `crates/elmdb-hardwood`: the worker (`DurabilityWorker`, started on the
first wait, one sync target for a batch, one last sync on close and `Closed` for what is left), a `durable` that
answers `NotYet` for a poisoned session without recovering it, and the refusal at epoch 2^21
(`SequenceRangeExceeded`, on open and before a write commits). That closes what was open between the repositories.

None of it reaches JavaScript yet. `crates/elmdb` and `crates/elmdb-node` do not depend on `elmdb-hardwood` at that
commit, and neither the binding nor `packages/ears/src` has `admin.durable` or `admin.waitDurable`: the contract
spec asks for them through `requireMethod` in a case marked `owed`. The receipt JavaScript gets is the engine's over
LMDB, and its `readSeq` is `commit_seq - 1` on the engine's own counter (`crates/elmdb/src/db.rs`), which is the
root read only while that counter has no gaps. Over hardwood it has to be `Tx::reads_from()`, as
`docs/v3/api-decisions.md` already says it is: one less than a commit's number is no commit's number at the first
commit of an epoch.

**A condition on hardwood: a number read before a session's first write.** Requirement 1 is not met in one case,
read in hardwood at `82f2845` and not run. A recovery that finds nobody there leaves the session's epoch pending, to
begin at its first write, "since nobody holds a number from before" (hardwood's `docs/design.md`). A caller holds
one at once: `db.read` in that session answers with the committed number, which is of the epoch before.
`Hold::durable` answers a number of an earlier epoch from the epochs tree, and that tree has no end for the epoch
until the session's first write is durable, so it answers `NotYet`. No sync changes that. `Hold::sync` returns early
when the durable number has reached the committed one, and after a crash, where it does sync, the answer does not
read the number it raised. `Db::wait_durable` asks three times and answers `NotYet`. `crates/kernel/tests/epochs.rs`
begins each later epoch by hand and never asks before a first write.

For the gate that is the first step after a boot that only reads. Its barrier is its `readSeq`, the answer is
`not_yet`, and the step is held with every entry behind it, since the queue lets out its head first. Whether a later
write frees them depends on elmdb's worker asking again for a waiter it holds, which was not read. So the gate does
not run over hardwood until this holds: **`waitDurable` of the committed number, in a session that has not written,
settles as durable or as lost.** How is hardwood's to decide. Two ways were seen. A sync could begin the pending
epoch, which appends in a session that has only read, where hardwood's design has such a session append nothing. Or
a number of the epoch the session stands on could be answered by the durable number while the session's own epoch
is not begun, which writes nothing.

It is open in both repositories on 2026-12-07. elmdb's draft [elmdb#326](https://github.com/spankyed/elmdb/pull/326)
at `ac457560` waits for hardwood: its test of this case is ignored, and two of its tests open read-only to avoid a
`close()` whose sync meets the same answer. [hardwood#232](https://github.com/spankyed/hardwood/pull/232) at
`40e7d53` and [hardwood#233](https://github.com/spankyed/hardwood/pull/233) at `c0618b0`, both open, change
`Hold::durable` and leave this case as it is. hardwood#233 answers `Seq::NONE`, the number of a database with no
commit, as durable. #186 at `9963156` takes the number 0 as durable without asking the store, which does not cover
this case: the number read here is a commit's. No running apack meets the case, since nothing of the store's
contract reaches JavaScript yet.

### The defects in #186

Four were found by reading the change at `3f858a2` beside hardwood's code, and each was reproduced by a probe that
asserted it. #186 at `cf44e5b` fixed all four and had one defect of its own, the fifth below, which `d7a598f` fixes.
[settled-writes-186-probe.mts](settled-writes-186-probe.mts) is written against `d7a598f`: five cases, one for each
defect, assert what its fix does, and all pass there and at each head since, `74f12c5` the last. Its store is made by
hand, since a commit has to fail after its unit ran: a `transact` that throws before running it is taken as the kernel's
own throw.

1. **A step that fails before its commit has earlier commits reported lost.** When `transact` throws, every entry
   still held is asked `durable(seq)` once. Those that answer `not_yet` are dropped, and their askers are told the
   commit "was lost before reaching disk". Nothing lost them: a step that fails appends nothing, and a commit already
   in the journal is made durable by the next sync. The refusal is false, and an asker may do again a write that was
   kept. Only a sync or an append that fails can lose a commit. What is proposed: an entry held when a later step
   fails is settled by `waitDurable`, and let out or dropped by what that answers. Fixed at `cf44e5b`: the entry
   stays held, and is let out when its wait answers `durable`.
2. **A step that wrote nothing can let out what is not durable.** It is let out at once when nothing is held. That is
   sound only if every commit it could have read went through this system's own queue, and apack's store has another
   writer: `apack db exec` commits from its own process beside the running app. The barrier that holds is the number
   of the snapshot the step read. hardwood has it (`Db::read_tracked` returns it with what was read), and elmdb's
   receipt is to carry it as `readSeq` (above). Fixed at `cf44e5b`: `Transact`'s receipt has `readSeq`, and a step
   that wrote nothing waits for it.
3. **A wait the store refuses is reported as a loss.** `waitDurable`'s promise rejecting is settled as `'lost'`, and
   the first entry not yet durable is then taken as the first lost, so its asker and every later one are told the
   commit "was lost before reaching disk". A refused wait says the outcome is unknown, and the commit may be kept.
   What is proposed: a rejection is answered as a failed plain `transact` is today, with "whether its rows were kept
   is unknown". Fixed at `cf44e5b`, in those words.
4. **A commit lost in an earlier epoch is let out by a later one.** The kernel keeps a watermark of its own:
   `releaseUpTo` lets out every entry whose number is at or below it without asking the store, the path for a step
   that wrote nothing compares the same way, and `lostFrom` lets out what is below the lost number by
   `releaseUpTo(fromSeq - 1)`. After a recovery that comparison is false. A step commits and is held; a sync fails,
   recovery loses that commit and opens a new epoch, and a later step commits there while the first is still held
   and answered `not_yet`. #186 then waits on the newest entry, is told it is durable, raises its watermark to that
   number, and lets out the lost step's answer under it. What is proposed is above: no watermark and no arithmetic on
   a number in the kernel, each entry answered for itself and let out in the queue's order, and a head answered
   `lost` stops the system and drops what is behind it, as now. Fixed at `cf44e5b`: the watermark is gone, and the
   queue lets out its head only while `durable` answers for the head's own number. At `cf44e5b` `gateCommit` still
   took the larger of a step's number and the queue's last to pick the number to wait behind. At `9963156` it does
   not: an entry's barrier is `seq ?? readSeq`, and an entry behind another is held by the queue's order alone.
5. **A commit that is durable is reported lost when one before it was.** This was in `cf44e5b` and not in
   `3f858a2`. When the head is answered `lost`, `resolveLost` stops the system and drops every entry behind it with
   the head's reason, so each asker is told its commit "was lost before reaching disk". Within an epoch that is
   true of all of them. Across a recovery it is not: an entry that committed in the next epoch can be durable, its
   rows are kept, and an asker told otherwise may do the write again. What is proposed: on that stop, each entry
   dropped is asked `durable` for its own number and worded by the answer. `lost` keeps the words it has, `durable`
   says the rows were kept and the system stopped before the step's output left, and `not_yet` is the unknown
   outcome of the third defect. Posted on
   [#186](https://github.com/spankyed/apack-state/pull/186#issuecomment-7474185527), and fixed at `d7a598f`: the
   asker of a durable commit is told "This step's rows were kept, but an earlier commit failed durability".

### #186 at `9963156` and at `bc646c5`

A later review of `d7a598f`, not this document's, found six more defects, and `9963156` fixes them. Each was read
at that head beside its fix:

| The defect at `d7a598f` | The fix at `9963156` |
|---|---|
| A subscriber told of one step read a later step that was not durable | States are published as each step is let out (above) |
| A stop of the whole system waited behind a commit that was not synced | It lets out what is durable and drops the rest at once |
| A step refused at its commit logged, and told subscribers, ahead of the steps held before it | Its stop waits at the end of the queue |
| A `durable` that throws left the queue held for good | One guarded place asks, and a throw stops the system as an unknown outcome |
| A step that wrote nothing was told its rows were kept, and could pass a step that was not durable | Its barrier is `seq ?? readSeq`, the queue is in step order, and it has words of its own |
| Across epochs, a wait was asked for a number already durable | The wait is for the newest entry still answered `not_yet` |

The stop is what section 5.1 says of it: `stop` gives a write up, and a drain is the way that waits. Four defects
were open at `9963156`, and `bc646c5` fixes them. Each is asserted by a case of
[settled-writes-186-stop-probe.mts](settled-writes-186-stop-probe.mts), which passes at `9963156` and fails at
`bc646c5`.

1. **A stop of the whole system reports a write as failed when none failed.** An entry the stop drops is worded by
   what the store answers for it, and no wording says the system was stopped. With a commit waiting for its sync,
   its asker is told "This step's write failed and the system stopped; whether its rows were kept is unknown". The
   asker of a step behind it that wrote nothing is told "An earlier commit failed durability and the system
   stopped". Both steps are logged `lost`. Nothing failed, and the row is on disk after the next sync. What is
   proposed: an entry dropped by a stop has a reason of its own, which says the system was stopped before the
   step's commit was confirmed, and for a step that wrote nothing that it changed nothing. Fixed at `bc646c5`: the
   writer is told "The system stopped before this step's commit was confirmed durable; whether its rows were kept
   is unknown", the other that nothing was changed, and no defect is reported.
2. **A loss met during a stop is not reported.** When the store already answers `lost` as the stop runs, the asker
   is told, and no defect is reported until a later step meets the lost commit. What is proposed: the stop reports
   it as the gate does anywhere else. Fixed at `bc646c5`: the stop reports the defect.
3. **A step refused at its commit answers ahead of the step before it.** Its stop waits at the end of the queue,
   and its own askers are answered at once. The refusal is true, so nothing false is said, but it leaves ahead of
   what an earlier step said. What is proposed: its answers wait in the same entry as its stop. Fixed at
   `bc646c5`, and the fix has the defect below.
4. **The log cannot say which loss it was.** `status: 'lost'` now stands for five outcomes: refused before the
   commit, lost by the store, kept while the system stopped, nothing written, and unknown. An asker is told which.
   The log is not, and `docs/api.md` still defines `lost` as an outcome that is unknown. What is proposed: the log
   carries the reason the asker was given. Fixed at `bc646c5`: `StepLog.lostReason` is one of seven reasons, and
   `docs/api.md` defines each.

One defect was open at `bc646c5`, and it was not behind a frontier.
[settled-writes-186-asker-probe.mts](settled-writes-186-asker-probe.mts) asserts it. It passes at `bc646c5`, and
fails at `9963156` and at `74f12c5`.

- **A state whose ask is answered by a step that is lost is cancelled, and never told.** To keep a refused step's
  answers in order, the step's own answers now leave with its stop, and the stop runs after every state has been
  ended. An asker outside the system still hears the refusal. A state of the same system that asked from its `run`
  has been ended by then, so its ask throws "Cancelled: GET was cancelled before it finished" where at `9963156` it
  was answered `failed`. That is so on a plain `transact`, which is every system apack runs today, and it fails one
  case of #181 on a merge (section 9). What is proposed: where nothing is held ahead of the refused step, which is
  always so without a frontier, its answers leave before the states are ended, as before. They wait with the stop
  only when the queue holds an earlier step. Fixed at `74f12c5`: the state is answered `failed`, and its check
  has the case. Where the queue does hold an earlier step, a state of the same system that asked is still ended
  before its answer leaves, which is what keeping step order costs there.

No defect found here is open at `74f12c5`.

Two things about its check at `9963156` are closed at `bc646c5`. The property's `kill-stop` mode asserted nothing
about what an asker is told, and now asserts the stop's wording and that no defect is reported. Its `all-durable`
mode asserted an answer only where one arrived, and now ends by syncing everything and asserts each answer and that
the system is idle. It was not vacuous at `9963156`: of 285 schedules in that mode, 270 saw a send, a launch and a
subscriber's notice. That count was not taken again.

With #181, two things are to be fixed by the second to merge (section 9), seen at `bc646c5` and not probed again
at `74f12c5`. When the commit of a `prepare` is lost, its asker is not told that it was lost. When a stop drops it,
its asker is told `abandoned` while the log says `stopped-unconfirmed`.

All of this can be modelled now. The model runs against the contract (within an epoch a watermark that only moves
forward, or `lost` from one commit on; a recovery that loses a tail and opens a new epoch) on `checks/store.mts`'s
schedule-controlled frontier, and does not touch elmdb. Only the check on elmdb itself waits for v3. Section 5.1
adds one more thing that waits for `D`: a drain's resolving.

## 5. Where the contract meets drain and the run combinators

Two pieces of work outside this RFC touch the same contract. Graceful drain
([#182](https://github.com/spankyed/apack-state/pull/182)) holds it from the host's side, and the planned run
combinators ([run-combinators.md](../planned/run-combinators.md)) depend on it. This section says what the change
that builds drain has to decide, adds one entry to the gate rule of section 4, and gives text for the combinators'
plan when it is taken up.

### 5.1. Graceful drain

`sys.drain(handle)` is what a host awaits before it reloads, disables or uninstalls a pack. What it does with each
thing a state holds, from #182's `docs/api.md` and its kernel:

| What the state holds | On drain |
|---|---|
| `follows`, `loads`, `arms` | Stopped at once |
| `run` | Interrupted, and its body and cleanup waited for |
| `calls` in flight, open `answers` | Left to finish, and waited for |
| A `send`, `tell` or `ask` from outside | Turned away; an ask is answered `unavailable` |
| What the state raises itself, and what a child it started reports | Taken |
| Async `defer`, `onExit` and `outside` releases | Waited for |

That is section 1's split, reads dropped and writes settled, held at the place a state is taken down. The last row
is #182's: after section 2.6 there is no `defer` and no `outside`, and what a drain waits for is the work itself, its
`finally` included. With a drain, each way a write can be left unsettled has an answer:

| How the write is left | What settles it |
|---|---|
| Its asker leaves | Section 2.1 |
| Its pack is reloaded, disabled or uninstalled | Drain |
| The process ends | Sections 3 and 4 |

`stop` stays the one way to give a write up on purpose.

#182 is cut from `master` and #181 is not in it. Five things are decided where the two meet. Section 10 builds
them in the change that builds drain, for which #182 is read and not merged:

1. **A drain waits for the work, not for the question.** #182 counts a state as busy while it has a call
   pending, a question open, a `run` body or a load in flight, or a handler's or a release's promise that has not
   ended. Under section 2.1 a write whose asker has left has no question and is still owed its `done`. So a two-phase
   answer's work is counted from its launch until its `done` has committed, whether or not anyone still asks.
2. **A `call` made while draining is dropped, and it is traced.** #182's kernel takes the item and starts nothing
   (`if (top.owner.draining) return MADE`), does the same for `arm`, and tells nobody. What is decided adds the
   trace. An operation written as a chain, in which one call's `done` makes the next call, is cut between its
   phases. That is right for work a start does again, as the terminal's restore is, and wrong for an operation that
   must reach its end. This is question 8.
3. **`run` is interrupted.** That is a read's contract. A `run` body that writes is cut at every reload, which is
   section 2.6 seen from the host's side. Four of apack's six `async run` bodies write (section 7, question 3).
4. **A drain resolves at the watermark.** As #182 stands it resolves when the work has settled in memory. What
   the host does next, deleting the files of a pack it uninstalled or loading new code over rows the old code wrote, is
   a write outside the store that depends on those commits. By section 4's rule a drain's resolving is an output: it
   waits for `D` to pass the last commit of the states it drained, or the snapshot they read if they wrote nothing.
   #186's held entries carry a commit number and a step number and no owner, so a drain notes the number that is
   last when its states come to rest and waits for that.
5. **A drain has no deadline of its own.** A call that never ends holds it until the host's `signal` aborts. The host
   then has `stop`, which gives the write up, and what is left on disk is found by the reconciliation of section 3
   when the system starts. This is text for `guarantees.md`.

The bus's `afterStop` in section 1's census is this wait written as a callback: `TEARDOWN_PACK` carries a function to
call once the pack's systems have stopped. Awaiting `sys.drain(handle)` says the same with no function in an event.
It is awaited where the stop is already awaited: `teardownPack` wraps `afterStop` in a promise, and six sites await
that. The bus awaits it while apack has one, and the pack lifecycle does when it has none (section 2.4). Two places
cannot await it either way: where the stop is sent from inside a registry commit that is synchronous
(`replacePackRuntime`), which waits for nothing today, and where an install that was given up calls the function
with no bus at all.

### 5.2. The run combinators

The plan adds `race`, `all`, `timeout`, `retry` and `stream` to the work scope. Each branch is a function given a scope
of its own (`signal`, `ask`, `sleep`, `outside`), so a branch that is given up has its waits ended then, and not when
the work ends. It waits on call sites: "three places in apack race waits of the scope, fan out with a bound, or put a
deadline on a part of some work that then goes on."

**Its trigger has not been met.** In apack's backend feature code there is no `Promise.race`, `Promise.any` or
`Promise.allSettled`, and there are 11 `Promise.all`, every one over reads. One bounds itself by hand, in batches
(`codex/sessions.ts`), and it is in a service a state calls, not in a state's own work. One is in a state's handler
(`open-file-watcher.ts`, `CHECK`), with no bound, and with `if (signal.aborted) return` written after it.

**Most of its kernel cost is in #182's engine.** The plan's first cost is "a tree of branch scopes inside the kernel,
ended in order". #182's engine has that tree: `fork` starts a child whose ending does not end its siblings, and a parent
is closed after its children. The kernel in #182 uses the engine for the root of each `run` and never calls `fork`. What
is left is what the [owned-execution RFC](owned-execution.md) names: "Today the kernel binds an ask to the enclosing
work signal", so an `ask` or a `sleep` made in a branch has still to be bound to the branch. Section 10 closes #182
without merging it, so the tree comes with the change that builds drain if that keeps #182's engine, and with the
combinators if it does not.

Three things the contract asks of the plan:

1. **Combinators over an ask need section 2.1.** Every race lost, deadline passed and sibling failed is an asker
   leaving. Without section 2.1 that skips `done`, so `timeout(5000, (s) => s.ask(packs, 'install', args))` would leave
   a pack half installed whenever the deadline passed before `done` had committed. With section 2.1 the branch is given
   up and the answerer still settles.
2. **`retry` over a write runs it twice.** With section 2.1 the first attempt settles after its asker has gone, and
   the second attempt then runs. A retried write needs a key the answerer can refuse a second time, which is section
   3's third kind, or `retry` repeats only a failure that came before `prepare` committed. This is question 9.
3. **A branch does not ask its own state.** The plan's branch scope has no `raise`, and nothing here adds one: nothing
   is built for work that asks its own state (section 2.5). A branch can be given up between a question and its answer,
   so a step would commit and the work never learn what it answered, at every race lost.

The plan is written for `async run`. Section 2.4 gives `work` an `ask`, so a combinator may be
called wherever work runs, with one scope type for all of it. That is a change of wording in the plan.

## 6. Follow-ups, described and not requested

### 6.1. One path for own-work

#181 adds two queue items of its own, `answer-done` and `answer-cancel`, beside the `done` and `progress` that `calls`
and `loads` already deliver. A two-phase answer is a call with a question attached. Run on the calls path, it would be
keyed and deduped as a call is, and would show in `snapshot.pending`, so a `prepare` could refuse `busy` from what is
pending with no registry of claims beside the state.

### 6.2. An event's payload is data

A function in an event's payload would not compile. That is a constraint on the types `on`, `internal`, `tell`,
`raise` and `broadcast` take, and it makes the helper in section 1 unwritable. It is also what a kept state or an
outbox on disk would need first ([durable-outbox.md](../deferred/durable-outbox.md),
[one-store-for-data.md](../deferred/one-store-for-data.md)): what is written down has to be something that can be.

It comes after apack has moved its sites and the terminal is states, not before: the 22 events of section 1 would each
fail to compile on the next pin, and restart's two carry a function until then (section 2.5). And the rule has one thing
to decide first. `commit.UPDATE_BASE_DIRECTORY` and `COMMIT_TRUST` carry a `RepositoryHandle`, an object with methods
that is not a function, and the type has to say whether that is data.

### 6.3. Telling `done` what changed while it waited

#181's guarantees say that "any state invariant that could change while `work` was in flight must be re-checked
against fresh `data` in `done`." For rows, the store can answer that. hardwood's `Db::read_tracked` returns the ranges
a read touched with the commit it read, and `Snap::changed_since` says whether a range changed since a commit. The
kernel could keep what `prepare` read and give `done` one more fact: whether any of it has changed. It is told and not
refused, because by then the work has happened and still has to be settled.

It waits on elmdb v3 giving those ranges to JavaScript, which its API decisions do not yet say.

## 7. The nine questions, answered

Nine questions the proposal raises. Four needed apack read, and five needed a choice.

1. **Is a returned refusal too easy to write by accident?** Yes, as a bare `return refuse(...)`. The kept refusal is
   spelled `return answered(refuse(...), next?)`, which says on the line that the step is kept and lets it carry a
   change, and a bare returned refusal is a thrown one. #181 at `d74a46d` builds it so.
2. **Does `cancel(name)` on a call that writes still skip `done`?** Yes: `cancel` keeps its one meaning, that the
   result is not wanted. What changes is apack, which cancels calls that write.
   - The backend cancels four calls. Two are an `fs.stat` (`open-file-watcher.ts:284` and `:285`). Two are a git
     fetch (`fetchIfDue` at `commit.ts:454`, `postWriteFetch` at `pull-request.ts:255`), whose work takes no signal
     and so runs on, and whose `done` only reports.
   - The windows' states cancel 63. For 45 the work only reads. For 18 it asks a backend system that writes, and
     they sort by what follows the cancel:
     - **The same call again, 10.** In the database surface `reset` (`database/fe/state.ts:283`), `transaction`
       (`:296`, `:302`), `aiQuery` (`:321`), `export` (`:377`) and `import` (`:381`). In the library `importLibrary`
       and `exportLibrary` (`library/fe/state.ts:543`, `:549`). In notes `importNotes` and `exportNotes`
       (`notes/fe/state.ts:678`, `:684`).
     - **Another write in its place, 4.** In the commit panel a checkout cancels `createBranch`, a new branch
       cancels `checkout`, a tag push cancels `tagDelete` and a tag delete cancels `tagPush` (`commit/state.ts:889`,
       `:896`, `:913`, `:918`).
     - **Nothing, because the rows were replaced, 3.** After an import, after a reset and when another window
       replaces the data, the database surface cancels `query`, `transaction`, `flowRuns` and `flowEvents` together
       and empties what it shows (`:236`, `:259`, `:274`).
     - **Nothing, because the user stopped it, 1.** `STOP_PUSH` cancels `push` (`commit/state.ts:878`).
   - The first two kinds are right for a read and wrong for a write: the first write still happens and its `done`
     is skipped. Two leave the surface wrong. In the database surface a second `transaction` or `import` cancels the
     first and is itself refused as busy, so a row is deleted, the list is not read again, and the error shown is
     "busy" (`:296`, `:302`, `:381`). In the commit panel a tag push cancels a tag delete whose `done` is what
     reloads the list, so a deleted tag stays listed (`:913`).
   - The last two kinds are what `cancel` is for. The database's three drop results that name rows which are
     gone, and the backend runs no transaction beside an import or a reset (`database/be/system.ts:60`). The push's
     work takes the signal, and refreshes the repository's status whether or not the remote has the push
     (`code/be/features/commit.ts:987`).
   - So a call that writes is not cancelled to make room for another. It is left to finish, and the second is
     refused or waits. That is 14 sites of apack's to change, and nothing of the kernel's. `aiQuery` is the least
     of them: its ask only starts a flow and is answered at once.
3. **What does `run` become under section 2.6?** apack has 16: ten synchronous and six `async`.
   - Of the six, two start and stop a file watcher (`git-watcher-actor.ts:107` and `:206`) and keep `run`. Four write
     and move under `calls`: restoring terminals (`terminal.ts:1591`), refreshing a snapshot, which may write git's
     index (`commit.ts:347`), running a flow step (`brain/be/step-system.ts:73`), and resetting the app
     (`settings/be/system.ts:292`).
   - Of the ten, five return only a transition or data, one only broadcasts, two write rows inside their own step
     (`notes/be/system.ts:31`, `brain/be/system.ts:270`), and two open a git repository and register it
     (`code/be/system.ts:304`, `commit.ts:538`).
   - A synchronous `run` stays. Eight of the ten return a transition or data, which `setup` cannot: it returns a
     cleanup and nothing else.
   - A read that may be dropped is written under `loads`. An answer that reads is settled as any answer is.
4. **Does the bus answer asks?** No. It is not a state, and it takes three events sent to it and refuses the rest.
   While apack has a bus, what is asked of it is one ask the bus answers itself, `STOP_PACK`, in the queue that
   already routes asks to systems, and its stop is an awaited `sys.drain` on that path once drain is in (sections
   5.1 and 10). Where apack has no bus, the stop is that awaited drain and nothing is asked (section 2.4).
5. **Sites 611 and 677.** Nothing moves. The second claim is `registry.claimPackOperation(manifest.id)`, an insert
   into a set, made in the installer's `beforePlace` callback (`system.ts:597` and `:665`). `installFromDirectory`
   calls that callback without awaiting it, just before it places the directory. It is not a step and waits for
   none.
6. **How does an `internal` event say what it answers?** It does not: nothing is built for work that asks its own
   state, so no `internal` event has an answer (section 2.5).
7. **From when is a write owed its `done`?** Once `prepare` has committed. An asker that leaves before `work` has
   started skips the work, and `done` runs with an outcome that says it never ran. #181 at `d74a46d` builds it so,
   with a `Cancelled` failure.
8. **Is a call made while draining dropped?** Yes, and it is traced, never silent. An operation that must
   not be cut is one piece of settled work, which a drain waits for, or it is states (section 2.5).
9. **What may `retry` repeat?** Only what failed before `prepare` committed: `unavailable`, or turned away while
   draining. The outcome says which, so a retry never runs a write twice.

## 8. Considered and not proposed

- **A scoped `commit(fn)` inside work.** It is a change to a state that no event names, which is what
  [generators-take-and-update.md](../wont-do/generators-take-and-update.md) declined as `update()`.
- **A row of intent written by `prepare`.** Section 3 has why a row is kept for one kind of write only, and why
  apack's installer needs a file of its own and not a row.
- **Work that asks its own state.** Section 2.5 has what the sites that do it become.
- **Refusing as `not-ready` what arrives too early.** The terminal's contract already declares the kind. It hands
  the wait to every asker as a retry, which is polling, and it fails a flow that opens a terminal while the app
  starts, which waits today. Section 2.7 has what is proposed.
- **Keeping the means to answer in `data`**, and answering from a later step, as `gen_statem` allows with a stored
  `From`. It is the function in an event that section 6.2 takes away, and a path can forget to answer.
- **A new kind of thing called an effect.** What is proposed is a contract for work that `calls` and two-phase
  `answers` already declare. There is still one primitive.

## 9. What was run, what was read, and what was not verified

### Run

- #182's owned-execution check (24 cases) passes at the head it had when it was run. The whole suite was not run
  on it.
- #186 at `9963156`, `bc646c5` and `74f12c5`: the typecheck, the lint, the API check and the whole node suite pass
  (60 files, 1,607 cases at each). Its gate check is 13 cases and a property in seven modes. At `9963156` a copy of the
  property that counts what each schedule observed gave section 4's 270 of 285.
- Section 4's first five defects are probed against a store made by hand, which answers as hardwood's `Hold::durable`
  reads. The probe was run on #186 at `d7a598f`, `9963156`, `bc646c5` and `74f12c5`. The four open at `9963156` are
  probed on `checks/store.mts`'s memory store: every case passes there, and every case fails at `bc646c5`, where what
  each then does was read from a second run. At `74f12c5` every case still fails. The one open at `bc646c5` is probed on
  a plain `transact`, and was run at all three heads. No recovery was run on hardwood or on elmdb.
- #181 (`d74a46d`) was merged into #186 in a worktree, at `9963156`, `bc646c5` and `74f12c5`, and each merge then
  undone. At `9963156` it conflicts in one place, 20 lines, where an answer words a loss, and at `bc646c5` and `74f12c5`
  in two. With #186's side kept it type-checks at each. A two-phase answer was probed there: its `work` starts after the
  sync of `prepare`'s commit and its answer leaves after the sync of `done`'s, in two waits. Of #181's answer check, the
  gate check, the kernel check and the calls check, all 171 cases pass at `9963156`. At `bc646c5` 170 pass, and one of
  #181's fails for section 4's open defect: "two-phase same-step answering-state exit followed by lost() settles
  abandoned once with no duplicate sent entry". At `74f12c5` all 171 pass again. With `prepare`'s commit lost at
  `bc646c5`, the asker is told the outcome is unknown and the step's log records no answer: #181's handler for a lost
  step takes no reason. With a stop over it, the asker is told `abandoned`, since the stop's own step ends the state
  before the entry is dropped.
- A merge of #181, #182 and #186 was tried and not finished. Each pair conflicts in `src/kernel.ts`: #181 (`d74a46d`)
  with #182 in two places, and in `docs/plan.md`; #181 with #186 in one; #182 with #186 in four, counted at
  `d7a598f` and not again. #181 with #182 was resolved by hand, taking #182's pump loop with #181's test for a stale
  `answer-done`, and keeping both sides where an item is turned away. That tree type-checks, and #181's answer check,
  the kernel check and the calls check pass on it (150 cases). #182's check does not: nine cases pass and the tenth
  never returns, "sys.drain settles cleanly under host.limit (including in-flight answers) and when host.transact
  throws (lost)". Why was not traced, and the fault may be the resolution's. #186 was not merged onto it.
- The model of the hold ([settled-writes-hold-model.mjs](settled-writes-hold-model.mjs)) was run. Section 11.3 has
  what it checks and what it leaves out: it has one hold and no nesting, no drain, no timer and no two-phase answer.
- The schedule across a sleep ([settled-writes-schedule-sleep.mjs](settled-writes-schedule-sleep.mjs)) was run on the
  `TestClock` of `@apackdev/clock` at `5ead3a1`. That is the clock and not the app: apack's systems do not run on
  that clock today (section 11.5).

### Read and not run

- Sections 2.1 to 2.4 are built in #181 and were read there at `d74a46d`. Section 4's gate is built in #186 and was
  read at four heads. Sections 2.6 and 2.7 and the hold of section 11.3 are not prototyped.
- Section 4's worker, refusal and non-syncing `durable` are built in elmdb's hardwood crate (elmdb#324), read in its
  diff and not run here. `admin.durable` and `admin.waitDurable` are not in JavaScript, and the receipt's `readSeq`
  is taken from the LMDB engine's counter.
- hardwood's `durable` and `wait_durable` are in its door on `master`. They and the kernel's `Hold::durable` and
  `Hold::sync` were read at `3c7f9ff` and not run. Whether what backs them is final is not known.
- For section 4's condition on hardwood, `Hold::durable`, `Hold::recovered`, `Hold::sync`, the door's
  `wait_durable`, `crates/kernel/tests/epochs.rs` and `docs/design.md` were read at `82f2845`, and none was run. Of
  elmdb#326 the diff was searched for this case and its three places read. Of hardwood#232 and hardwood#233 only what
  each changes in `Hold::durable` was read.
- Section 3's account of apack's installs was read through at `1b6afd4107`, `replaceDir`, `preparePack` and
  `recoverStagingDirs` included, with `recordIsStale` and what a failed start leaves.
- `RESTART_BRAIN` was read: `running` handles it for both of its states and returns `{ at: 'running' }` with fresh
  data, so a restart from `running.paused` leaves `running` and enters it again in one step, without passing through
  `stopped`, and the new run starts `active`. That is the case section 2.7's rule about a parent exists for.
- The terminal's 12 call sites and the nine handlers they reach were read one by one. All are awaited, and each is
  reached from the terminal's own handlers, calls or `run`, two of them through `scope.outside`. A restart's promise is
  kept on the runtime and takes no signal, so it outlives its asker, and a second asker awaits steps it did not start.
- apack#736 was read in its description, its list of files and the first lines of `bus/routing.ts` and
  `bus/announce.ts`. Its code was not reviewed.
- The outside documentation of section 12 was read, and nothing in it was run.

### Counted by a scan, with what each scan misses

- The windows' 63 uses of `cancel` were found by searching for `cancel(` in the surfaces' `fe/**/state.ts`, which gives
  64 lines of which one is a type, and classified by the backend handler each call asks. The 18 that write were read
  again one by one, with what follows each cancel (section 7, question 2). Not read: the bodies of the note and library
  imports and exports, and of `deleteTag` and `pushTag`; whether a button is disabled while its call is pending, which
  decides whether a cancel followed by the same call can be reached; and the busy refusal's order, which is read and was
  not run.
- A scan of apack for an `async` function that reads `data` from a parameter after its first `await`, over the 655
  source files of the built-in pack, the host, the server and the renderer at `1b6afd4107`, found 11. Six are the
  terminal's answers of section 2.5. The terminal's `run` reads it between its two works. The git watcher's `run`,
  `pr.MERGE_PR` and `pr.DELETE_BRANCH` read it after their work, as a `done` would, and one is not a handler. The scan
  does not see `data` taken apart in the parameter list, or a read inside the awaited expression.
- Section 2.7's callers were looked for at `1b6afd4107` with a scan of the syntax tree for three things: a loop over a
  list that raises, sends, tells or calls each item; a field or variable named as held for later; and an `await` of
  something named for readiness. Over the built-in pack, the host, the server and the SDK it found 21 such loops, of
  which the brain's two replay a kept list and five in the host's pack runtime send what was held for a commit. Over the
  675 files of the surfaces, the host's frontend, the renderer and the UI package it found 10 loops, one of them the
  shell's, 117 names and 4 awaits, none an answer waiting on its own state. The names in state machines were read where
  they are set and used; those in components were read by name. A replay written without such a loop or such a name is
  not seen: a search by name alone misses the brain's `eventQueue`.
- Section 1's census of events that carry a function reads type literals with a `type` member. An event typed some
  other way would not be seen.
- Section 5.2's count of `Promise` combinators is a search of the text of `default-setup/src/features`,
  `apack-host/src/features` and `apack-host/src/bus`, with each line it found read. Deadlines in the services under
  those features (`codex/app-server.ts`) were seen and not read.

### Not verified

- Whether `acceptInstalledPack` sends through `tell` before the commit at the K sites.
- Whether any R broadcast could go without a window showing something stale. Nine sites exist only to send again a
  list that is held in a registry object, outside any state, where no view can follow it.
- How much of #181's kernel path the calls path would replace (section 6.1).
- `CHECK` in `open-file-watcher.ts` past its first lines. Section 2.6's "after" is a sketch of its shape and not of
  what it does.
- #186's CI at `74f12c5`, which had not finished when the head was read.
- A stop of the whole system whose own step is refused at its commit. A probe of it did not reach the case.
- Whether an ask whose handler was not made is answered ahead of held steps when its step is refused. The code at
  `bc646c5` reads so, and at `74f12c5` reads as holding it with the step's other answers. Neither was run.
- The two things the second to merge of #181 and #186 fixes, at `74f12c5`.
- Section 4's condition on hardwood, by a run. elmdb#326's ignored test asserts the case, and it was not run here.
  Nor was it read whether elmdb's worker asks again for a waiter it holds once the session's epoch has begun.
- What the app does across a real sleep. Section 11.5 takes what a bare timer does on each platform from the
  clock's own note, and none of it was measured.

## 10. Sequence and gates

Five changes in a line. Each brings its own properties, under `@apackdev/orderings`, on the memory store,
exhaustively where that is feasible and from a seed where it is not. A change is accepted when its properties hold,
and not when its cases pass.

1. **#181 merges, and then #186.** The text allows either order: a trial merge of the two conflicts in one place in
   `src/kernel.ts` (section 9). #186 has no defect of section 4 open at `74f12c5`. It goes second because the second to
   merge also words the loss of a `prepare`'s commit, which is the gate's to word. It does nothing for a store that is a
   plain `transact`, so it changes nothing in apack until elmdb v3 gives JavaScript the store's contract. At
   [elmdb#324](https://github.com/spankyed/elmdb/pull/324) it does not: `admin.durable` and `admin.waitDurable` are not
   in the binding, and `readSeq` is not yet hardwood's `Tx::reads_from()`. Before the gate runs over hardwood, hardwood
   also meets section 4's condition on a number read before a session's first write. #181's properties:
   - every write that was launched is settled exactly once while its state is active, whatever the asker does;
   - a thrown refusal leaves no row and no word of its step, and a kept one leaves both.

   #186's:
   - with a frontier, no work is launched by a step whose commit `D` has not passed, and none by a step that is lost;
   - an entry held when a later step fails is let out or dropped by what the store answers for it, and is never
     reported lost while it is not;
   - with a second writer on the store, a step that wrote nothing lets nothing out before `D` has passed the
     snapshot it read;
   - a wait the store refuses is answered as unknown, and never as lost;
   - a commit a recovery lost is never let out, whatever is durable in a later epoch;
   - a commit that is durable is never reported lost, whatever was lost before it;
   - what `sys.read` answers is never ahead of `D`;
   - a step dropped by a stop is told the system was stopped, and never that a write failed or that a commit was
     lost when neither is so;
   - a loss the gate meets is reported as a defect, at a stop as anywhere else;
   - nothing a step says leaves before what an earlier step says;
   - whoever asked in a step that is lost is told so, a state of the same system included, with a frontier or
     without one;
   - with #181, the asker of a two-phase answer whose `prepare` commit is lost is told that it was lost.
2. **Section 2.6.** The types that refuse an `async` handler and an `async run`. `outside`, `defer` and `sleep` go,
   `onExit` is left to steps, and three scopes become two. apack-state's own checks and documents move in the same
   change, so no commit has the old form beside its replacement. What holds it is the types: a definition with an
   `async` handler or an `async run` does not compile, at the floor the package supports as well.
3. **Postponement (section 2.7)**, in a change of its own, before drain so that drain is built knowing what a state
   may be keeping. Its properties:
   - what a state postpones runs no handler and takes no step while that state is active;
   - when the active path changes, what was kept is handled in the order it arrived, before anything that arrived
     after it;
   - a postponed ask ends exactly once: handled, `abandoned` when its asker leaves, or `unavailable` when the
     parent of the state keeping it is left or that state's bound is passed;
   - nothing a state kept is handled after the parent of that state has been left;
   - a definition that postpones a name no state reachable from it handles is refused.
4. **Drain, built on the kernel of step 3**, in a change of its own. #182 is read for it and is closed without
   merging. It conflicts with `master`, with #181 and with #186, a merge with #181 resolved by hand hangs one of its
   cases (section 9), and part of what it handles is an `async run`, which step 2 removes. After step 2 there is one
   kind of thing that awaits, launched by the kernel, so a drain waits on the promise the kernel started and on
   nothing wrapped around it. The five points of section 5.1 are built in it. Its properties:
   - a drain does not resolve while a write launched under it is unsettled, whether or not its asker is still there;
   - a drain does not resolve while work it interrupted, or a cleanup of that work, is still running;
   - with a frontier, a drain does not resolve before `D` has passed the last commit of what it drained;
   - a drain ends every postponed ask as `unavailable`, and waits for none of them.
5. **apack moves, in one change.** Its pin goes from where it is to the commit of step 4, with every site moved:
   the 37 of section 1 but restart's two, the `run` bodies of section 7's question 3, the `async` handlers of
   section 2.6, and the 14 cancels of question 2. What section 2 lists is deleted in it, and the terminal's sites
   move as section 2.5 sorts them. That is apack's change and not this repository's.

   apack's move of the pack lifecycle off the bus (section 2.4) is in this change or after it, and not before. Its
   plan has it waiting for #182 to be pinned, and #182 is closed without merging: the first commit with drain that
   apack may pin is step 4's. It also rewrites `teardownPack`, which sites 777, 970 and 979 call and this change
   moves, so done apart those three are written twice.

The follow-ups of section 6 come each when its trigger is met. The run combinators wait for theirs, and for
section 2.1 to be in.

A decision taken from this RFC changes `docs/plan.md` and `docs/design.md` in the change that builds it.

## 11. Where this goes: three rules

Decided as the direction. Nothing in section 10 waits for it, and nothing in section 10 has to be undone to reach
it.

1. **A step is a function.** It takes the configuration and one input, and gives back a new configuration and a list
   of outputs. No handler, `setup` or `run` reaches anything outside while it runs.
2. **Everything outside is declared on a state and reconciled by the kernel**, after the commit and, with a frontier,
   after `D`. Work is `{ args, work, done }`. Something held, a watcher or an open repository, is an acquire and a
   release. The kernel starts what the new configuration asks for, and stops and joins what it no longer does.
3. **Work is a function.** A value in, a value out. It does not reach its state and registers nothing. An operation
   of several works is states, or a line the kernel runs ([phases.md](../deferred/phases.md)).

These are the paper's own terms ([state-system-programming.md](../paper/state-system-programming.md)), taken to
their end. Its handler is "a synchronous reaction". Its existence is declared and reconciled. And it names what is
left over: "Participating writes and managed output are protected; arbitrary effects in entry code and resource
acquisition are not", and cancellation that is "weaker than that join guarantee".

Sections 11.1 and 11.2 say what the rules buy and how far section 10 goes toward them. Sections 11.3 to 11.5 are
three things found on the way: a rule for pausing, a rule for a schedule that is paused, and a defect in how a
schedule is armed. None of the three is scheduled.

### 11.1. What then needs no code of its own

- **The gate.** Outputs are a list, held until `D` has passed the commit.
- **Drain.** Reconcile the owner to nothing and await the joins. #182 adds a record for each owner, three
  collections, a count, a flag on each load and a check at each place something ends, to answer what is still held
  under an owner. In a kernel whose configuration lists what is held and by whom, that is one read of the list, and
  the run combinators ask only that the list be a tree.
- **Pause.** A state says that nothing under its parent is launched while it is active. What is in flight settles and
  its `done` runs, and what the configuration has come to ask for is started when the state is left. It is the launch
  the gate holds until `D` and a drain holds for good, held here until a resume (section 11.3).
- **Replay after a write conflict.** Run the step again.
  [step-replay-on-write-conflict.md](../deferred/step-replay-on-write-conflict.md) lists what replay would take
  today: undoing every state's `at` and `data`, undoing timers, calls and standing bookkeeping, discarding held
  output, and deciding what to do about a `setup` or a synchronous `run` that has already acted outside. All of it
  is one cost, that something outside happened while the step was still being worked out.
- **A start from rows.** The rows are the configuration, and reconciling it launches again what was in flight. A
  crash is then a drain that nobody asked for, and one path recovers both. The gate's document leaves out restarting
  from rows after a lost commit for want of this.
- **A check of every ordering.** The kernel is a transition function, which is what `@apackdev/orderings` explores
  whole. hardwood is built that way, as "a machine over a narrow seam" that "sees no system", with a reference
  beside it and a model of every protocol, and its plan records what the models found before there was code.

### 11.2. How far section 10 goes, and what is left

| Rule | What section 10 builds | What is left |
|---|---|---|
| 1 | Every handler is synchronous (section 2.6); `prepare` is a step (section 2.3); every launch is an output (section 4) | A synchronous `setup` or `run` still acts outside inside its step. Time is stamped on the step already; what else a step takes from outside, a new id among it, was not listed |
| 2 | Work is declared and launched at the commit; work that is dropped is still awaited (section 2.6) | What is held is still acquired in `setup` and released by `onExit`. A write is still fired by `call` and stopped by `cancel`, and not derived from the state being in it |
| 3 | Work is given a value and gives one back; `outside` and `defer` are gone (section 2.6) | apack's restart still reaches its state from its work until the terminal is states (section 2.5). An event's payload is data (section 6.2) |

**What is left, in the order it would be taken**, each after apack's move and none of them scheduled:

1. **What is held is declared.** An acquire and a release on a state, reconciled as `starts` and `loads` are. apack's
   two watcher `run`s and the two that open a git repository (section 7, question 3) are its first users. `setup`,
   a synchronous `run` and `onExit` are then for nothing outside.
2. **A write in flight is a state.** The work is declared on it, and the only way out of it is `done`. Cancelling a
   write to make room for another, which apack does at 14 sites (section 7, question 2), cannot then be written.
3. **The step is a function.** With the first two in, nothing in a step acts outside. What is left is whatever a step
   still takes from outside besides its input, which is to be listed then and given to it as its time is.

### 11.3. A state that holds the work under its parent

Decided, and built with or after "what is held is declared", the first thing left in section 11.2 ("`setup` is not
held" below has why). It comes from reading the brain (section 2.7), where a pause is built by hand and kept in
three kinds of place:

- the brain's own path, `running.paused`;
- a `paused` flag in every flow's `data`, set by a `SET_PAUSED` that `PAUSE_BRAIN` and `RESUME_BRAIN` tell each flow;
- a `startPaused` on each subflow's spec, copied from the brain's path as the subflow is spawned.

Beside them are three lists: the brain's `eventQueue`, and each flow's `pendingEvents` and `pendingNextSteps`.

What the brain means by a pause is one thing. Steps that are running finish and their reports are handled, no new
step is started, and nothing that arrives is lost. So `running.paused` would say it once:

```ts
paused: {
  holds: true, // no work under `running` is launched while this state is active
},
```

- While a state that holds is active, no declared work is launched under its parent: no `call`, no `load`, no `work`
  of a two-phase answer. Nothing else changes. A handler runs and writes, a state that the data asks for is started,
  a timer is armed and expires, and what a step says leaves with its commit. A flow's handler for a step's report
  adds the next step to `steps`, as it does today, and that step is a state whose work has not been launched.
- What was in flight when the hold began goes on, and its `done` runs as a step.
- When the state is left for a sibling, the work that the configuration asks for and that has not been started is
  launched, in the configuration's order. When the parent is left, there is nothing to launch.
- A drain of something held waits only for what was in flight.

**Work is held, and states are not.** What runs is matched to the data in the step that changes the data, and the
kernel has one place where what is asked for and what is happening may differ: the launch of work, which already
waits for `D` (section 4). A hold that kept a state from starting would make a second such place, and would have to
say what becomes of an event sent to a state that is asked for and is not running. Kept at the launch, a hold adds no
new kind of waiting and raises no such question. A subflow spawned during a pause is a running state that takes
events, and no step of it has had its work launched.

**`setup` is not held, and a hold is refused over one.** `setup` runs inside the step that starts its state, before
that step commits. Nothing that waits can reach it: the gate cannot (section 4), and nor can a hold. Under a hold a
state the data asks for is started, so its `setup` would run and could open a process while the brain is paused.
That is not a short window, as it is for the gate. It is the whole of what a pause promises, for as long as the
user leaves it paused. So it is closed by a refusal and not by a sentence in a guide:

- The graph check refuses `holds` on a state whose parent, or any state below that parent, declares `setup` or a
  synchronous `run`. It is the check that refuses a postponement no reachable state handles (section 2.7), asked of
  another declaration.
- Once what is held is declared (the first thing left in section 11.2), an acquire is started by the same reconciling as
  work is, and a hold covers it by the same condition. That is the whole rule in one line: **a hold covers what the
  kernel starts toward the outside by reconciling, which is work and what is held. It covers nothing a step says,
  which is a send, an answer and the arming of a timer, and nothing inside, which is a state starting.**
- So the hold is built with that change or after it. The brain's flow system registers its triggers in `setup`
  today, by calling a pack's `register`, and could not be under a hold until that is declared.

A state started under a hold then has its data, takes what is sent to it, and has reached for nothing outside.
What was acquired before the hold stays acquired, as work in flight goes on.

Precedent, read at the sources. [Elm][elm-time] has no `setup`: `init` and `update` return a model and commands, and
what is listened to is `subscriptions : Model -> Sub Msg`, a function of the model that the runtime reconciles. Its
guide's exercise for pausing a clock is to turn the subscription off in that function. React runs an Effect's setup
and cleanup itself, after the commit, and its [`<Activity>`][react-activity] is this hold for a tree of components:
while one is hidden its children keep their state and still take new props, and have no Effects until it is visible
again. It is not followed in one respect. React destroys the Effects a hidden tree already had, and a hold leaves in
place what was acquired or in flight, because a pause here lets a running step finish.

**A hold keeps no list.** After every step the kernel launches what the configuration asks for and it has not
started (rule 2). A hold adds one condition to that: and no state that holds is active over it. The condition is
read once, when the step's outputs are worked out, and what a step says then leaves in the gate's order as it always
does. What is held is therefore not kept anywhere. It is what is asked for and not started, which the snapshot can
read from the configuration. Four things follow that would each need a rule if held work were a list:

- there is nothing to bound and nothing to overflow, where what is postponed needs both (section 2.7);
- two holds over the same work need no rule: it is launched by the step after which neither covers it;
- a start from rows needs no rule: nothing is started, the rows say `paused`, and nothing is launched until a resume,
  which then launches what was in flight when the process ended, as any start does;
- work asked for and withdrawn during a hold is never launched, with nothing to remove.

**It is the condition a drain needs.** Section 5.1 has "a `call` made while draining is dropped", which #182 writes
as a test of a flag where the call is taken. That is the same question asked at the same place: may this be
launched now. The change that builds drain would write it as one function of the configuration, and a hold is then a
second term in it and not a second mechanism. They differ in what else they do. A drain turns the outside away,
stops reads and timers, and stops its owner, so what it kept from launching is never asked for again. A hold does
none of that and can be lifted.

**Which of the two a state declares.** A state postpones an input that it cannot give a meaning to yet: the terminal
before its restore has not read its stored rows, and a handler that ran then would act on a list that is not there
yet, whatever became of its work. A state holds when the handler is right now and only the work must wait. The test is
one question: would the handler be correct if it ran now and its work were kept? If so the state holds, and if not it
postpones. A pause is the second kind, which is why this replaces the brain's use of section 2.7 and not the
terminal's.

**Precedent.** Pausing has two families, and a library that offers one of them for the other's job is where the
hand-written lists come from.

- **Input waits.** Erlang's [`sys:suspend`][erlang-sys] leaves a process answering system messages and no others, and
  Akka's `Stash` keeps messages for a later behaviour. This is section 2.7.
- **Output waits.** A paused Kubernetes [`Deployment`][k8s-deployment] goes on taking updates to its specification,
  what was running before the pause "will continue its function", and resuming brings up one new set of replicas with
  all of the updates and not one for each. A suspended `CronJob` is the same shape for time (decision 1 below). This
  is a hold: input is taken, what is in flight goes on, and resuming acts on the state as it is then.
- **Against it.** Suspending a Kubernetes [`Job`][k8s-job] terminates its running Pods and stops and resets its
  deadline. That is stopping work and starting it again, which here is leaving the parent state. It is not followed on
  the deadline: work in flight under a hold goes on, so its deadline must too.

Four things a hold could have changed, and what is decided for each:

1. **A hold changes no timer.** One armed before the hold runs on, one armed under it is armed, and an expiry is a step
   like any other: its handler runs, and the work it asks for is held with the rest. Time is input, and a hold stops
   output. A deadline then keeps the meaning it was armed with. That includes the deadline of work that was in flight
   when the hold began, which goes on and must still be able to time out. And what is launched at the end of a hold is
   what the configuration asks for then, which need not be one launch for every expiry. Kubernetes'
   [`CronJob`][k8s-cronjob] has these three parts: while one is suspended its executions "remain scheduled", jobs it has
   already started are not affected, and when it is resumed a job is started for the most recent missed schedule and for
   none of the earlier ones. How many runs a paused schedule owes is section 11.4's, and it is not the kernel's to
   decide. As the code stands the schedule's timer is not held either: each expiry tells the brain, the brain queues it,
   and every one of them runs at resume.
2. **`idle()` is `true` for a system that is only holding.** Idle means that nothing more happens without input. It
   does not mean that nothing is owed. That is what it says already: an armed timer does not block it, and nor does
   something postponed (section 2.7). A caller that waits for idle and then reads, as a spec does, must not hang on
   a paused brain. What is owed is said in another place: the snapshot and the inspector list each launch that is
   held, beside what is postponed. Whoever asked for an answer whose work is held is not idle, as with any ask.
3. **The gate is not changed, and nothing is read again at it.** A launch that is held is not among what leaves
   with the commit of the step that asked for it. It leaves with the commit of the step that lifts the hold, and
   waits for `D` to pass that commit as everything that step says does. That commit is later than every commit that
   asked, so one wait covers both. A launch that a step said before a pause committed is not taken back: it leaves
   in order, ahead of anything the pausing step says, and is work that was in flight when the pause began. A resume
   that is lost launches nothing, and what a start then finds is paused. The other rule, reading the hold again as
   a launch leaves the gate, also holds in the model below, and only if a launch dropped there is also forgotten as
   started, which is one more thing to get right for no outcome that differs.
4. **An event is recorded when it arrives.** A flow takes it while paused as it does while active, so its run node
   is written then, and the work of its steps follows at resume. Nothing that was accepted is invisible. A stop or a
   quit during a pause leaves a run node that the run history marks stopped, where today the event is in a list in
   memory and leaves no record. No status is added for it. "Waiting" is a run node with no work launched under it
   while the brain's path is `paused`, which a reader works out. A status written for it would be a fourth place
   that keeps the pause.

**What it takes from apack.** With a hold, a flow does not know it is paused. The flag, `startPaused`, `SET_PAUSED` and
its fan-out go, and so do all three lists: `pendingNextSteps` because the launch is held, and `pendingEvents` and the
brain's `eventQueue` because an event is taken while paused as it is while active, and only the work it leads to waits.
Section 2.7 then has one caller in apack, the terminal. It has three for as long as this is not built.

**Short of that**, and with nothing beyond section 2.7: `paused` is a state of the flow that postpones `TRACK_EVENT`,
and the report of a step is two events, the bookkeeping and an internal "start the next step" that `paused` postpones
as well. The brain's `paused` postpones its two events. The three lists go. The flag's copies and the fan-out stay,
and an event that arrives during a pause is recorded when the brain resumes, as it is today.

As properties, for the change that would build it:

- no work is launched under the parent of a state that holds while that state is active, and every timer armed
  there expires when it would have without the hold;
- a step launches a piece of work only if, after it, the configuration asks for the work, no hold covers it and it
  has not been started; so held work is launched by the step that lifts the last hold over it, after `D` has passed
  that step's commit;
- nothing is launched between what the step that entered a holding state said and what the step that left it said,
  in the order the outside sees them, and a start that finds a holding state active launches nothing under it;
- a system whose only unfinished business is held is idle, and its snapshot lists what is held;
- a definition in which a state that holds has `setup` or a synchronous `run` at or below its parent is refused.

**A model of the rule, not the kernel.** [settled-writes-hold-model.mjs](settled-writes-hold-model.mjs) is one
parent with a mode and two pieces of keyed work, a gate that lets outputs out in commit order as `D` passes them in
steps of any size, and a crash at any moment that loses what is past `D`. It visits every state it can reach with
up to four commits ahead of `D`, and checks four things over what the outside sees: nothing is launched between a
pause's notice and the next resume's, nothing is launched while it is in flight, everything asked for is in flight
once all is durable and nothing holds, and nothing is in flight that is not asked for. The hold's rule holds over
1,623 states. So does reading the hold again at the gate, over 2,150. Three wrong rules each fail a different check:
no hold consulted, a resume that launches what is already started, and a launch dropped at the gate that stays
marked as started. The model has one hold and no nesting, no drain, no timer and no two-phase answer, and it carries
no generation for a key, so a key is asked again only once nothing said about it is still waiting.

Nothing of the hold is prototyped in the kernel, and its spelling is a sketch. Nothing about it is left undecided here.

### 11.4. A paused schedule owes at most one run for each trigger

Decided, and apack's to build. A scheduled run is keyed by its trigger and not by the expiry, so one trigger has at most
one run at a time, paused or not. An expiry that finds its trigger's last run unfinished starts nothing and writes no
run node. Under a hold the first expiry is taken, recorded when it arrives (section 11.3, decision 4) and its work held;
every later one finds that run unfinished; and a resume launches the one. The pause needs no rule of its own, and the
flow does not need to know it is paused: "unfinished" is read from the flow's own data, where a trigger's run still
counts children.

- **A schedule is a level and not a stream.** What it says is that the trigger is due. Twenty-four expiries in a
  paused night say that once, and twenty-four runs at resume would each do the work of the first.
- **It is the flow's rule, and the kernel gets none.** A hold changes no timer and counts no expiries. The kernel
  already gives the level for anything keyed: asking for a key that is already asked for changes nothing. As the
  code stands a step is keyed by a new run node for every event, which is what makes every expiry a run.
- **Only schedules.** An event from outside carries a payload and is a run of its own, each of them, as now.
- **It changes what happens without a pause too.** A schedule whose run outlasts its period skips the expiries
  that fall inside the run, where today the runs overlap. That is apack's to change, and no part of this library's
  API.

Precedent, read at the sources. [systemd][systemd-timer]: a timer whose unit is already active when it elapses leaves it
running, with "no concept of spawning new service instances", and `Persistent=` triggers the unit once on activation if
it "would have been triggered at least once" while the timer was inactive. [Temporal][temporal-schedule]: a Schedule's
overlap policy is `Skip` by default, and its `BufferOne` keeps a buffer "limited to one". Kubernetes' `CronJob` starts
one job for the most recent missed schedule (section 11.3, decision 1). Go's [`Ticker`][go-ticker] will "drop ticks to
make up for slow receivers". Two are not followed. Kubernetes lets a `CronJob`'s runs overlap by default
(`concurrencyPolicy: Allow`), and Tokio's [`Interval`][tokio-missed] by default fires every missed tick as fast as it
can until it has caught up (`Burst`), which is what the brain does today at resume. `Skip` is taken over `BufferOne`
because it needs no second slot: with nothing running at the pause the two launch the same single run.

### 11.5. A schedule names a time of day, and nothing here keeps one

Found by reading `@apackdev/clock` at `5ead3a1` for what these decisions ask of it. They ask nothing: a system takes a
clock of `now()` and `after(ms, run)` and no more, and no section of this document adds to that. The schedule is another
matter, and it is so with no pause at all.

- **What the brain does.** A cron expression gives the next time of day. The flow arms the difference between that
  and the time it is, `arm('schedule', nodeId, armDelayFor(targetAt, now))`, at three places in `flow-system.ts`
  (lines 586, 600 and 675 at `monorepo@1b6afd4107`), and the kernel passes the duration to `clock.after`.
- **What two deferred notes say of that.** This library's [wall-deadlines.md](../deferred/wall-deadlines.md) says
  that subtracting the time it is from a time of day and arming the difference "mixes wall-clock timestamps onto a
  monotonic timer", which is wrong across a sleep and a step of the wall clock. It and the clock's own
  `docs/deferred/wall-deadlines-and-sleep.md` both put off `until(wallTime)` for want of a caller. The clock's has
  "Today the app has one delayed transition", a wait of 30 seconds. The brain's schedule is that caller, and it is
  in the app today.
- **What it costs.** [settled-writes-schedule-sleep.mjs](settled-writes-schedule-sleep.mjs) runs it on the clock's
  own `TestClock`: a schedule due at 09:00 and armed at 22:00, the machine asleep from 23:00 to 08:00 and the host
  saying so with `suspend()` and `resume()`. At 09:00 it has not fired. It fires at 18:00, late by the length of
  the sleep, because a duration does not count the time asleep.
- **What the app does today is not that, and was not measured.** `createAppBus` hands the bus no clock, so every
  backend system runs on the bus's default, a bare `setTimeout` and `Date.now()` (`apack-host/src/bus/bus.ts`).
  The power events that `packages/server` wires to `suspend()` and `resume()` reach a `ClockController` that drives
  the two databases and nothing else. What a bare timer does across a sleep is the platform's: the clock's note
  has it paused on macOS and Linux, which gives the same lateness.

What closes it is in three repositories, and none of it is in this document's sequence:

1. `@apackdev/clock` builds `until(wallTime, run)` as its deferred note has it: wall entries in a heap of their
   own, checked against the same clamped time that `now()` says, and run by `resume()` when their time has passed.
2. This library lets a timer be armed at a time, which its deferred note calls `scope.until`.
3. apack hands its systems the clock it already makes, and arms a schedule at its time.

**The third is last.** With the controller's clock, `suspend()` holds a system's timers, so a schedule still armed as
a duration is late by the sleep on every platform, where today that is the platform's to decide. apack's plan deletes
the bus and its default clock with it (section 2.4), and the composition then names the clock it gives `system()`.
Until the first two are in, that is the bare one the bus has today.

Then a schedule whose time passed while the machine slept fires once on waking. Section 11.4's rule needs nothing more
to cover a sleep as it covers a pause: the flow arms only its next time, and works out the one after from the later
of that time and the time it is, so a night asleep owes one run and not one for each hour. Not designed: how a step
forward of the wall clock, with no sleep, is noticed before the next timer wakes.

## 12. Sources

Outside documentation this document cites, each read on 2026-12-07 at the address given and none of it run. Where
the text quotes one, the quotation is from the page as it stood that day.

| Source | Read for | Cited in |
|---|---|---|
| [Erlang/OTP, `gen_statem` Behaviour][gen-statem-guide] and the [`gen_statem` reference][gen-statem-ref] | `postpone`: retried after a change of state, oldest first; a change of data retries nothing | 2.7, 8 |
| [UML, State (15.3.11)][uml-state], a hosted copy of the specification's text | `deferrableTrigger`: kept until a configuration that does not defer it | 2.7 |
| [Akka, Stash][akka-stash] | Stashing until initial state has loaded; a capacity that is an argument and fails when passed | 2.7, 11.3 |
| [Erlang/OTP, `sys`][erlang-sys] | `suspend`: the process answers system messages and no others | 11.3 |
| [Kubernetes, Deployments][k8s-deployment] | Pausing a rollout: updates are taken, what ran goes on, one new set of replicas at resume | 11.3 |
| [Kubernetes, Jobs][k8s-job] | Suspending a Job: running Pods terminated, the deadline stopped and reset | 11.3 |
| [Kubernetes, CronJob][k8s-cronjob] | Suspension: executions stay scheduled, one job for the most recent missed schedule; `concurrencyPolicy` | 11.3, 11.4 |
| [Elm guide, Time][elm-time] | `subscriptions : Model -> Sub Msg`, and pausing by turning a subscription off | 11.3 |
| [React, `<Activity>`][react-activity] | Hidden children keep state and take props, and have no Effects until visible | 11.3 |
| [systemd.timer][systemd-timer] | A unit already active is left running; `Persistent=` triggers once for runs missed | 11.4 |
| [Temporal, Schedule][temporal-schedule] | Overlap policy, `Skip` by default; `BufferOne`; pausing a Schedule | 11.4 |
| [Go, `time`][go-ticker] | A `Ticker` drops ticks for a slow receiver | 11.4 |
| [Tokio, `MissedTickBehavior`][tokio-missed] | `Burst` by default: every missed tick fires until caught up | 11.4 |

[gen-statem-guide]: https://www.erlang.org/doc/system/statem.html
[gen-statem-ref]: https://www.erlang.org/doc/apps/stdlib/gen_statem.html
[uml-state]: https://site.uottawa.ca/~tcl/gradtheses/mnojoumian/ThesisFiles/FinalSpec/UML/15.3.11.html
[akka-stash]: https://doc.akka.io/libraries/akka-core/current/typed/stash.html
[erlang-sys]: https://www.erlang.org/doc/apps/stdlib/sys.html
[k8s-deployment]: https://kubernetes.io/docs/concepts/workloads/controllers/deployment/
[k8s-job]: https://kubernetes.io/docs/concepts/workloads/controllers/job/
[k8s-cronjob]: https://kubernetes.io/docs/concepts/workloads/controllers/cron-jobs/
[elm-time]: https://guide.elm-lang.org/effects/time.html
[react-activity]: https://react.dev/reference/react/Activity
[systemd-timer]: https://www.freedesktop.org/software/systemd/man/latest/systemd.timer.html
[temporal-schedule]: https://docs.temporal.io/schedule
[go-ticker]: https://pkg.go.dev/time#NewTicker
[tokio-missed]: https://docs.rs/tokio/latest/tokio/time/enum.MissedTickBehavior.html
