# What each file is

What [the plan](plan.md) describes, as code that runs. The design on one page, with a complete example, is
[design.md](design.md). `src/` is the package; `checks/` holds it to what it says; `examples/` are parts of apack
ported to it; `measure/` prints what things cost; `surveys/` read an apack checkout; `tools/` read states' types.

| File | What it is |
|---|---|
| `docs/api.md` | Terse API reference for every entry point and its exports, every `Def` key and `load` option, and every `apack-state-graph` CLI flag |
| `docs/guarantees.md` | The four lifetimes, atomicity, cancellation, handle semantics, and the trusted-host boundary |
| `docs/planned/` | Planned architectural follow-ups (`run` combinators waiting on call sites, state invariants, wire correlation IDs, local work streaming/policies, whole-app graph verification, pack fault containment/drain, and deterministic flight recorder) |
| `docs/deferred/` | What is left out of the plan on purpose, each with what it is, what it would take, and what would make it worth starting |
| `docs/wont-do/` | What was reviewed or tried and declined on purpose, with why it is not built and what would bring it back |
| `src/index.ts` | The door: every export of the package, by name |
| `etc/*.api.md` | What each entry offers, as API Extractor reads it: `npm run api:check` holds the source to them, `npm run api:update` writes them |
| `.github/pull_request_template.md` | What a pull request says: what holds, how it is known, the mutants, and what is the owner's to decide |
| `.github/workflows/packages.yml` | Packs each `master` commit whose CI passed and publishes it as the prerelease `pkg-<commit>` |
| `scripts/package-smoke.mjs` | Installs the packed package into a project of its own, imports each entry and runs a state from it |
| `scripts/workflows-check.mjs` | Fails a workflow or package script that could publish to npm or hold a token for it |
| `scripts/deps.mjs` | The siblings' packages this repository installs, and where each comes from: `deps:pin`, `deps:local`, `deps:released`, `deps:check` |
| `scripts/package-lint.mjs` | Packs the package and runs publint and attw (`esm-only`) over the tarball |
| `.oxlintrc.json` | oxlint's rules: its defaults (plus `max-depth` on `src/`), less those whose findings here are deliberate |
| `.oxfmtrc.json` | oxfmt's formatter settings (`semi: false`, `singleQuote: true`, `printWidth: 120`): `npm run format` writes, `npm run format:check` (run by `npm run lint`) holds the source to it |
| `scripts/api.mjs` | Writes or checks those reports, from declarations emitted afresh from the source |
| `scripts/api-doc-check.mjs` | Holds `docs/api.md` to `etc/*.api.md` and the source: each entry's exports named in its own section; the members (properties, methods, accessors, index signatures) of each exported type a `ts` block declares, and the report's text for what has no members to read; the members of each members table it lists and which scopes have each; the `Def` keys and the `load` options; and every flag spelling `runGraphCli` accepts, read from its `if` chains and `switch`, with no long flag in the graph section it does not accept, its unknown-option branch a refusal, and any other use of its arguments, untested flag-shaped string in `src/graph.ts` or a module it imports, or regex in `src/graph.ts` that could match a `-` refused. What it cannot read fails by name. Run by `npm run api:docs:check` and `npm run api:check` |
| `src/types.ts` | The types a state's code is checked against: its shape, its definition, what a handler is handed and may return, and how one state reaches another |
| `src/kernel.ts` | The kernel: systems, steps, asks, and the port boundary between a backend and its windows |
| `src/port.ts` | What one system offers another across a link (`Port`, `PeerPort`, `Following`, `Failure`, `PortOutcome`), a schedule's `Lane`, and a system's structural `Clock` |
| `src/draft.ts` | Data edited in place, from which a new value is made. What the kernel uses for a nested change |
| `measure/append-cost.mts` | What a growing list costs one change at a time and in batches, on the draft and through an ask. Runs, for about 25 seconds |
| `measure/frozen-cost.mts` | What a frozen list costs to read and to copy, beside the same list unfrozen. A measurement: it prints, and refuses nothing |
| `src/mirror.ts` | A running state as a value a component reads: each field is the state's own object, never copied or wrapped, written when the state replaces it. One mirror for each state, shared by all that read it |
| `src/vue.ts` | `useState`: what a Vue component uses to read a running state and tell it things |
| `checks/vue-check.mts` | `useState` checked by rendering real components with Vue's runtime and counting what rendered, as render functions and as compiled templates. Runs |
| `type-tests/*.ts` | What must not compile, by topic: data that cannot be written, answers, follows, loads, calls, a state's own work, arms, starts, who may send what, refusals and `within`. Each `@ts-expect-error` is a case; `npm run typecheck` fails on one whose line compiles. Compiled, never run |
| `docs/errors.md` | What a compile error means: each type test's mistake, what TypeScript says of it, and why. Generated by `npm run errors:update`, held to the compiler by `npm run errors:check` |
| `scripts/errors.mjs` | Writes or checks `docs/errors.md`, compiling the type tests with their directives blanked out |
| `type-tests/vue-templates/` | A component file with a template, and the states it reads, for `vue-tsc` to check: what a template may read, and six lines that have to be errors |
| `src/window-frame.ts` | What a frame is in a window: the next paint while it shows, the next turn while it is hidden |
| `checks/progress-check.mts` | That progress is gathered and nothing else is, and that what a state hears keeps the order it was sent in. Runs |
| `src/testing.ts` | `@apackdev/state/testing`: the schedule of `@apackdev/orderings` (`everyOrder`, `explore`, `sample`, `replay`, its clock), `connect(window, backend, schedule?)` over `@apackdev/link`, a system on a schedule (`onSchedule`), scenarios made from the events a state declares (`fromEvents`), every ordering with a causal trace of the one that fails (`inspectOrder`), and re-exports of `@apackdev/state/testing/core` |
| `src/testing-core.ts` | `@apackdev/state/testing/core`: zero-peer testing helpers (`waitFor`, `manualClock`, `defectGuard`, `Defect`, `DefectGuard`, `ManualClock`, `WaitForOptions`) with no runtime or type dependency on `@apackdev/link` or `@apackdev/orderings` |
| `checks/testing-core-check.mts` | Zero-peer testing helpers held to what they say: deterministic `manualClock` scheduling/cancellation/edge cases and `defectGuard` watching `Inspector` instances |
| `checks/log-check.mts` | A step's log: what began it, what changed, what left, how it ended, that nothing carried is in it, that what was stale when its turn came is not in it, and what it says so that one step can be found from another: an id for each ask and view, what came across a port, an ask given up, a view followed and unfollowed |
| `checks/clock-check.mts` | A system's clock: step-stamped `now` in handlers and logs, live `now` after an `await` in work, monotonic clamping, no-clock refusals, and `sleep(ms)` cancellation under every ordering. Runs |
| `checks/peers-check.mts` | Named non-window peers: `peer(name, peer)`, `tell({ peer }, event)` commit-time delivery, `outcome: 'dropped'` logging, `safely` isolation, and no view hold over `@apackdev/link` under every ordering. Runs |
| `checks/brain-check.mts` | A slice of apack's brain: dynamic trigger nodes via one declared `TRIGGER` event, recursive subflows, commit-time `runHistory` peer facts with `now`, `sleep(ms)` delays, and `KILL_BRAIN` cancellation under every ordering. Runs |
| `checks/testing-check.mts` | That kit, held to what it says |
| `src/turn.ts` | The next turn of the event loop, in Node and in a window: what the kernel puts off with when it is given nothing, and what every check waits a turn with |
| `checks/interleaving-check.mts` | Scenarios run under every ordering: a search over a search, a cancel, a click among progress, a window closing. Runs, for about 7 seconds |
| `examples/commit.mts` | A slice of the app's commit surface ported: its status and a diff as reads it loads, staging and a push as writes it calls. Runs, and checks what each step leaves |
| `checks/internal-check.mts` | Who may send a state what: the events it raises reach it from nowhere else, and one surface tells another in its window. Runs |
| `checks/loads-check.mts` | The reads a state loads: from the fields it names, one for each key of a field, or one for each key read again from fields, under every order a read asked again can end in; and that what one delivers once it is no longer awaited takes no step. Runs |
| `checks/definition-check.mts` | A definition as a value: frozen as it is built, at any depth and through what its author froze shallowly, with what it shares with a spread source; its functions and class instances left alone; its tables built by the builder and frozen, a closed-over `from` and `every` and each table-option method's `this` included, and `starts` frozen by the first start; and nothing inherited or held without being enumerated taken as a declaration. Runs |
| `checks/polling-check.mts` | A polling load after `args` threw for its values: it polls again once they are let go, a circle refused included; and a poll timer is cancelled at most once, and only while it waits. Runs |
| `checks/calls-check.mts` | The writes a state calls: fired once with `call`, with pending state kept by the kernel; and that what one delivers once it is no longer pending takes no step. Runs, for about 10 seconds |
| `checks/arms-check.mts` | Imperative timers declared under `arms`: `single` and keyed `each`, a duration declared as `after` or given at `arm`, `whenArmed: 'restart'`/`'ignore'`, optional `expired`, `arm`/`disarm` rollback, exit cleanup, Vue mirror reactivity, and `explore` determinism. Runs |
| `checks/checks.mts` | What every check file is written with: each check becomes a vitest case with its own name, each system a check makes is stopped however it ends and given a limit on its steps, and `rest()` waits until what the check started has come to rest |
| `checks/examples-check.mts` | Runs each example that runs, as a case of its own |
| `checks/starts-check.mts` | The states a state starts: declared, and which of them run follows from its data. Runs |
| `checks/follows-check.mts` | The views a state follows: declared, and which are followed, and what each is asked for, follow from its data, from fields, for each key of a field, or both; and that an update of one no longer followed takes no step and hands nothing over. Runs |
| `checks/answer-check.mts` | An ask that changes something as it answers: the change is there with the answer, a refused change fails the ask, nothing is lost across a wait. Runs |
| `checks/unsaid-check.mts` | What a handler said when it was not made: one that threw, refused, or returned a change that could not be made has told, sent, asked and broadcast nothing, on a backend and in a window. Runs |
| `checks/failure-check.mts` | What happens when a state's work or a handler throws: where the state goes, and that the kernel goes on. Runs |
| `checks/outside-check.mts` | `outside((signal) => …, options?)` and `defer(release)`: hands work the work lifetime's signal, skips calling it once left, turns sync throws into failures, releases values via `{ defer }` / `{ onExit }` / `{ onCancel }` without leaking across cancellation or the settle-to-resume gap, runs `defer` and `onExit` last first together, supports disarm and async release rejection isolation, holds no extra listeners on awaited waits, and verifies every ordering under `explore()`. Runs |
| `checks/own-work-check.mts` | A read or a write of a state's own: given what `args` made and a signal, read again and given up as an ask is, `pending`, `each` and `many`, started at the commit and not when the step is taken back, its failures as outcomes, its log entry, and under every ordering heard only while the state holds it. Runs |
| `checks/leaving-check.mts` | What happens to an ask when whoever made it goes: it throws `Cancelled` where awaited, `finally` runs, the answerer is told, nothing hangs. Runs |
| `checks/store.mts` | Rows as the rule about them is checked: one interface, and rows kept in memory behind it. `transact` is all the kernel is given of it |
| `checks/store-elmdb.mts` | The same interface over the app's engine, elmdb, on a temporary database. Needs the checkout's dependencies |
| `checks/rows-check.mts` | A step as one unit of the database: a handler's rows, data and what it sent kept together, on both stores. Runs, for about 12 seconds |
| `checks/rows-property.mts` | The same rule as a property: runs of handlers made from a seed, held against a model of a few lines, one after another and under way together. Runs, for about 25 seconds, and names the seed of a run that differs |
| `checks/views-check.mts` | A window hears of a step after its views show it: views over the link, and what a step sends windows held until they have been sent its rows. Under every ordering in memory, and on elmdb. Runs, for about 10 seconds |
| `src/graph.ts` | `@apackdev/state/graph`: public types (`GraphOptions`, `GraphFinding`, `StateGraph`), facade, and CLI (`analyseGraphs`, `formatGraphs`, `runGraphCli`) |
| `src/graph/program.ts` | Internal `LruCache`, peer `typescript` loader, cached `tsconfig` option reader, and per-options `SourceFile` cache backing `analyseGraphs` |
| `src/graph/types.ts` | Internal `GraphEnv` and shared TypeScript AST/type-inspection helpers |
| `src/graph/directives.ts` | `tsc`-parity `@ts-expect-error` / `@ts-ignore` suppression directive scanner |
| `src/graph/declared.ts` | What a handler, an `initial` and an `arm` can name, read off TypeScript's declared types (`readWritten`, `readInitialWritten`, `readValueNames`): each return walked through `?:`, `\|\|`, `??`, `&&`, brackets, `satisfies` and `as const`; what is written out read as written; a finding that names what could not be read, its type and a fix |
| `src/graph/waits.ts` | Static checker for `run()` unowned awaits and swallowed `Cancelled` rejections |
| `src/graph/literal.ts` | What a `const` object or array literal holds where nothing can write it (every name for it a read, or going only to the kernel or a `const` that does; not exported unless deeply frozen), right-wins spread flattening with a cycle set and depth cap, `from` lists, `every` paths, and `madeByHelper` |
| `src/graph/analyse.ts` | State discovery, declaration scanning, reachability, causal dead-state reporting, and canonical text formatting |
| `src/inspect.ts` | `@apackdev/state/inspect`: zero-dependency, browser- and Node-compatible unified causal inspector (`createInspector`, `formatCausalTrace`) over `StepLog`, `Defect`, and `StateGraph`, with live runtime enforcement (`graphs` / `onUndeclared`) and coverage overlays. An edge within a system is exact; one between systems is given only when one message could be the one a step took |
| `checks/inspect-check.mts` | The causal inspector held to what it says of a run: its trace line for line, `explain()`, what is under way and when it stops being, `whyIgnored()`, `coverage()`, live graph enforcement (`graphs` / `onUndeclared`), what the limit bounds, snapshots, and an export that carries no payload |
| `checks/inspect-edges-check.mts` | Which edge between systems the inspector gives and when it gives none, with each message delivered by hand: one window's in order, two windows' not told apart, an ask given up, a broadcast a window has not caught up with |
| `checks/inspect-order-check.mts` | Those edges under the schedule: every message says who sent it, and every edge is held to what was really taken, under every ordering of one window and a seed's worth of two |
| `checks/inspect-graph-check.mts` | Coverage and live graph enforcement against graphs the graph tool reads from source (including `--json` output): every move it reads from the types of `checks/graphs/moved.mts`, `checks/graphs/soundness.mts`, and `checks/graphs/birth-step.mts` is the move the inspector saw made, named the same. Needs Node |
| `checks/inspect-enforce-check.mts` | Live graph enforcement held to what it is given and when it speaks: a graphs record whose value is not a graph, or the graph tool's `--json` output given as it is, refused where it is given; where a running state is said to be after `clear()`; a step's placements and moves said in the order they happened. Runs |
| `bin/apack-state-graph.mjs` | Packaged CLI entrypoint (`apack-state-graph [--tsconfig <path>] [--check] [--strict] [--json] <file...>`) |
| `checks/refusals-check.mts` | What the compiler says of a definition it refuses, read whole: the reason for each rule that gives one, which `docs/errors.md` shows only the start of. Compiles small definitions with TypeScript. Runs |
| `checks/graph-helpers.mts` | Shared test helpers for the `checks/graph*-check.mts` specs (`written`, `graphsIn`, `strictGraphsIn`, `findingsIn`, `messages`, `dead`, `graph`, `graphOf`, `runCli`, `root`), and `ranUnder` / `namedOrCaught`: a source's state read by the tool and run on the kernel under `createInspector({ graphs })` given what was read, and the contract held of the run (the graph names where the kernel went, says it cannot read where it goes, or the inspector says it went elsewhere) |
| `checks/graph-check.mts` | Core graph extraction, non-`state` aliases (`hostState`, inline `forNet`), custom `--tsconfig` path aliases, `listen`, timers and reachability, dead-state causes, `run()` unguarded-wait checks, finding locations, and CPU/idle bounds |
| `checks/graph-soundness-check.mts` | Moves read off declared types: lets, parameters, properties, helpers, generics, destructuring, `this`, spreads and `from` lists, each probe saying what the reader reads by the types declared (a name not as narrowed; a value written out as written), and those whose values are other than their types say run under the inspector, which says where the kernel went that the graph does not name; kernel-vs-graph soundness (`checks/graphs/soundness.mts`) |
| `checks/graph-completeness-check.mts` | Completeness and uncertainty findings: unread handlers and tables, `complete`, `unknown`, `initials`, `strict` mode (what is declared without a value TypeScript checked), `Object.freeze`, `PromiseLike`, answers that may be `answered(...)`, and const object-literal spreads |
| `checks/graph-cli-check.mts` | Graph CLI (`tools/graph.mts`, `--check`, `--strict`, `--json`, `--`, error cases), `@ts-expect-error` directive scoping, `onSkipped`, and empty/skipped files |
| `checks/graph-cli-exits-check.mts` | What the graph tool says when it fails: a failing `--check` or `--strict` under `--json` says why on stderr with the JSON still on stdout, a run that cannot read its files writes no JSON, and `graph:check` (`tools/graph.mts`, run as a process over a copy of the tree) fails on a recorded graph its source no longer gives |
| `checks/graph-labels-titles-check.mts` | What a graph says of a load's `every`, which is only what the runtime may do (the expression where `ms` or `first` is not certain), and the titles of states whose shape is written inline: taken from what they are bound to, and never one another state has |
| `checks/graph-spread-escapes-check.mts` | Spread tables beside the kernel: a graph that says nothing arms a timer the kernel arms is refused wherever the table it read is rewritten by honest code (a write before the definition is built, through any name for what is shared), and one rewritten by what lies (a suppressed type error, a cast, a getter that writes) is shown outside the contract, the graph read as written with nothing at run time to catch the timer (`super`, a script's globals, a read typed `never`, `this` in a definition, a long chain), and a table that stays as written is still read; the work a reading does grows with the file |
| `checks/graph-initial-soundness-check.mts` | Initials and handler moves read where a value is other than its type says (a cast or `any` given to a helper, an `eval`, a spread or table lookup, a binding read with `!`, a template, a tagged template, an unfollowed call or `new`, an object another name holds, a loop's binding, a hoisted `var`, `__proto__:`, `this`, an `initial` given as a value), each run on the kernel under `createInspector({ graphs })` given its graph: the graph names where the kernel went, says it cannot read where it goes, or the inspector says the kernel went where the graph does not name, and a value no state's name is refused by the kernel |
| `checks/analyser.mts` | `analyseGraphs` and `runGraphCli` as `checks/graph*-check.mts` call them: each reading on a thread of its own, waited for, and failed by the work it does rather than a time (one that spends `CPU_CEILING_MS` of CPU, saying where on the thread it was, or one during which the process does no work for `IDLE_MS`), so a reading that does not end fails its case and the cases after it run |
| `checks/analyser-in-process.mts` | `checks/analyser.mts` as a mutation run of the graph analyser reads it (`vitest.mutants.mts` puts it in that module's place): `analyseGraphs` and `runGraphCli` on the check's own thread, where Stryker activates and covers a mutant, with Stryker's hit limit and timeout as the bound on a reading |
| `checks/graph-oracle.mts` | Programs written from a seed for `checks/graph-oracle-check.mts` and `checks/graph-differential.mts`: a state whose `initial`, `GO` move or `GO` `arm` takes a name through a grammar of constructs, split by the analyser's contract into the honest grammar (`generate(seed, true)`: literals, consts, annotated lets, destructuring, `!`, templates, ternaries, `??`, `\|\|`, helpers made eighteen ways, objects and tables read by key, written within their types, spread, aliased, frozen, getters, classes, indirect `eval`) and `LIES` (casts that lie, `any`, Proxies, direct `eval` writes, writes through wider names, `defineProperty`, pokes, `this` written under another type); each written, compiled under `tsconfig.json`, read strictly by a given analyser, run on the kernel under `createInspector({ graphs })` given its graph, compared, and, failing, shrunk and named by its class |
| `checks/graph-oracle-check.mts` | The graph analyser held to its contract over the programs of 200 seeds of each grammar (`GRAPH_ORACLE_SEEDS` and `GRAPH_ORACLE_FIRST` for more, by hand): every program compiles; of the honest grammar, where a graph says it is complete, or that a state is never entered or nothing arms a timer, the kernel agrees; of the whole grammar (moves and initials), where a graph does not name where the kernel went, the inspector given it says so; a class in `KNOWN` (none are) is listed with the finding it tracks and a program that has to go on failing |
| `checks/graph-differential.mts` | Not a spec: the analyser set beside the one at a reference commit (`0f33140` by default, taken from git) over the honest oracle programs of the seeds given, each read by both and run, printing every program the two read differently, which is the more precise and whether each names what ran; exits 1 where the analyser here is less precise than a reference that read the program as the kernel ran it. `npx tsx checks/graph-differential.mts [first] [seeds] [commit]` |
| `checks/graphs/*.mts` | Small state fixtures for `checks/graph*-check.mts` (`entered.mts`, `custom-alias.mts`, `written-short.mts`, `keyed-from.mts`, `soundness.mts`), and for `checks/inspect-graph-check.mts` (`moved.mts`, `soundness.mts`, `birth-step.mts`), which move for each reason a state can |
| `checks/mutants-check.mts` | Holds `scripts/mutants.mjs`, `scripts/mutants-list.mjs`, and `scripts/mutants-merge.mjs` to range pruning, allowlist updating, and entry-level merging |
| `checks/mutants-graph-check.mts` | Holds `scripts/mutants-changed.mjs` to the lines a change adds or rewrites, dealt whole to shards, and to which mutation runs a change needs; and `scripts/mutants.mjs --all` and `scripts/mutants-list.mjs` to judging an entry by what a run's reports mutated: the analyser's by line, the rest where the reports are of the parts |
| `checks/master-status-check.mts` | Holds the CI master-status issue-management logic to opening, updating, and closing failure issues cleanly |
| `vitest.config.mts`, `vitest.mutants.mts` | Vitest configurations for the Node and Chromium browser projects and for Stryker mutation runs: the graph analyser is held to the graph checks, read on the check's own thread, and the rest of `src/` to every other check |
| `stryker.config.mjs` | Stryker mutation testing configuration (`MUTATE` sharding, `perTest` coverage analysis, timeouts) |
| `checks/link-check.mts` | A backend and a window joined directly by `@apackdev/link` on their ports with no adapter and one hold owned by the link, held to what a window is promised: answered and told after its view shows the step, under a seed's worth of orderings of the two packages; a link that goes ends what was asked as disconnected, and the backend goes on |
| `measure/compile-cost.mts` | What TypeScript takes to check 10, 100 and 300 generated states, each as a pack writes one: check time, wall time, types and memory. A measurement |
| `measure/record.mts` | What a measurement records beside what it prints, for `npm run bench` |
| `scripts/mutants.mjs` | Reads a mutants run's reports and fails on a survivor not in `mutants.allowed.json`, or (`--all`) an entry they judge that survives in none: outside the graph analyser every entry, where they are of the parts mutated whole, and of the analyser one whose line they mutated or no longer have |
| `scripts/mutants-changed.mjs` | What a pull request changed, for the mutants workflow: which of its runs it needs (`--scope`), and the analyser's lines it adds or rewrites, dealt whole to the graph shards |
| `scripts/mutants-list.mjs` | Writes `mutants.allowed.json` from a run's reports: stale entries off, survivors on with an empty why to fill in (`npm run mutants:list`) |
| `scripts/mutants-merge.mjs` | Merges `mutants.allowed.json` entry by entry as a git merge driver, once `npm run mutants:merge-install` sets it up |
| `scripts/mutants-names.mjs` | How a mutant is named in the list, which of a report's mutants survived, and which entries reports can judge |
| `scripts/pre-push.mjs` | What runs before a push: lint, typecheck, API reports, specs, and mutants in the files under `src/` the branch changed |
| `scripts/hooks-install.mjs` | Has git run it before each push from this checkout, if asked to: `npm run hooks:install` |
| `scripts/bench.mjs` | Runs every measurement, prints each reading beside the recorded one, and records them with their conditions (`--record`) |
| `bench/*.json` | The recorded readings: each measurement's, with the date, commit, machine, load, Node and elmdb they were read under |
| `measure/hold-stall.mts` | What the hold costs a window under a steady stream of writes, twelve views each touched in turn, for the hold as it was and as it is. A measurement: it prints, and refuses nothing |
| `measure/rows-cost.mts` | What a unit around a step and around each handler costs on elmdb, beside the engine alone, and what holding an answer for the views costs a window. A measurement: it prints, and refuses nothing |
| `surveys/writes-survey.mts`, `surveys/writes-shape.mts` | Where the app writes to the database, and how each function that writes does it, read from syntax trees. Each takes the checkout to read |
| `checks/binding-check.mts` | That a reader is handed the state's own values and runs when a field it read is replaced, that none of it can be written, and that a hidden window still hears. Runs |
| `checks/kernel-check.mts` | What the kernel does with a change to data, a move that edits a draft and the refused edits included. Runs |
| `checks/initial-data-check.mts` | A synchronous `run`'s move: worked out as it returns where nothing waits to be handled for its state and no state is entered after it, and taken back whole if refused there; otherwise made against the data at its turn, as an async `run`'s is, with its edit and each function `initial` run once; and what a function `initial` is given, the data as `freeze` reads it, copied and frozen. Runs |
| `checks/draft-check.mts` | The checks a hand-built draft has to pass. Runs |
| `examples/search.mts` | The app's code search, backend and surface, ported. Runs, and checks what each step leaves |
| `examples/brain.mts` | A slice of the app's brain ported: recursive flows and subflows, dynamic triggers via one declared `TRIGGER` event, `runHistory` peer, clock `now`/`sleep`, and structured `signal` cancellation. Runs, and checks what each step leaves |
| `examples/library.mts` | The app's library system ported handler for handler. Typechecks against stand-ins for its imports; not run |
| `examples/threads.mts` | Three backend systems, a state per thread, and two windows: asks, tells, a reply the thread writes and broadcasts, windows that leave part-way, and a refusal that carries data. Runs, and checks what each step leaves |
| `examples/views.mts` | A surface following views, modelled on the threads surface: one always, one while a thread is open, one per tab. Runs, and checks what is followed after each step |
| `tools/graph.mts` | Derives each state's graph from its types, running nothing: prints graphs (`npx tsx tools/graph.mts <file...>`), emits JSON (`--json <file...>`), checks defects or strict completeness (`--check <file...>`, `--strict <file...>`), or writes and checks every example against `etc/graphs/` (`graph:update`, `graph:check`) |
| `etc/graphs/*.txt` | Each example's graph, as the tool reads it |
| `surveys/xstate-survey.mts` | The survey of how the app uses XState that the plan's figures come from |

Every check runs with `npm test`, each file a spec and each check a case. One file, or the cases named with some
words:

```bash
npx vitest run draft
```

```bash
npx vitest run -t "under every ordering"
```

An example runs on its own too:

```bash
npx tsx examples/threads.mts
```

The component `vue-tsc` checks:

```bash
npx vue-tsc --noEmit -p type-tests/vue-templates/tsconfig.json
```
