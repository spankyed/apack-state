# apack-state

**This is the `legacy` branch: the kernel apack installs today.** It takes fixes for defects and nothing else, and
its commits are what `pkg-<commit>` releases are packed from. `master` holds the kernel that replaces it, built
without this branch's source.

The state primitive [apack](https://github.com/spankyed/apack) is to be built on, in place of XState. As a
package, `@apackdev/state`.

**A system is states that reach each other by name. Each runs in steps, and a step is kept whole or not at all:
its data, the rows it wrote, and what it said.**

Status: packaged as `@apackdev/state` (`.`, `./vue`, `./testing`, `./testing/core`, `./inspect`, `./graph`, and `apack-state-graph` CLI), with zero runtime dependencies, Node and Chromium
browser specs, TypeScript 5.7+ floor checking, API Extractor reports, and mutation testing. Nothing in apack has
switched over yet; releases are installed by GitHub tarball URL (`pkg-<commit>`).

## Where to start

- [docs/design.md](docs/design.md): the design on one page, with a complete example.
- [docs/api.md](docs/api.md): terse API reference for every entry point, export, option, and CLI flag.
- [docs/guarantees.md](docs/guarantees.md): the four lifetimes, atomicity, cancellation, handle semantics, and the trusted-host boundary.
- [docs/plan.md](docs/plan.md): the longer record. Why, every rule, rows and the database, each decision and what
  it replaced, what is proven, what is not built, and the order of work.
- [docs/files.md](docs/files.md): what each file is.
- [docs/errors.md](docs/errors.md): what a compile error means, and what to write instead.
- [docs/paper/state-system-programming.md](docs/paper/state-system-programming.md) ([PDF](docs/paper/state-system-programming.pdf)): working technical report defining State System Programming (ownership, transactional steps, declarative resource lifetimes, and related work; see also [#169](https://github.com/spankyed/apack-state/issues/169)).

## Layout

| Folder | Holds |
|---|---|
| `src/` | The package: types (`types.ts`), kernel (`kernel.ts`), port/clock contracts (`port.ts`), drafts (`draft.ts`), Vue mirror and binding (`mirror.ts`, `vue.ts`), testing kit (`testing.ts`), window framing (`window-frame.ts`), and turn helper (`turn.ts`) |
| `checks/` | Vitest specs holding the kernel to what it says (run in Node and Chromium). Rows are checked in memory and on [elmdb](https://github.com/spankyed/elmdb) |
| `type-tests/` | Compile-time `@ts-expect-error` and positive type checks, including Vue templates checked with `vue-tsc` |
| `examples/` | Parts of apack ported to it: search, commit, threads, views, the brain slice, and the library system |
| `etc/` | API Extractor reports (`*.api.md`) and derived example graphs (`graphs/*.txt`) |
| `measure/` | Benchmarks (`npm run bench`, recorded in `bench/`) |
| `surveys/` | Scripts that read an apack checkout: how it uses XState, and where it writes to the database |
| `tools/` | A state's graph, derived from its types |

It works with three siblings: [elmdb](https://github.com/spankyed/elmdb) keeps the rows a step writes,
[apack-link](https://github.com/spankyed/apack-link) carries what states say between a backend and its windows, and
[apack-orderings](https://github.com/spankyed/apack-orderings) drives exhaustive interleaving schedules.

## Testing states

`@apackdev/state/testing/core` offers zero-peer testing helpers (`waitFor`, `manualClock` with synchronous `advance(ms)` and async `run(ms)`, `defectGuard`, which also watches an `Inspector` from `@apackdev/state/inspect`, and seeded deterministic `exploreState()` with live graph enforcement, coverage aggregation, and 1-minimal failing trace shrinking) with no dependency on `@apackdev/orderings` or `@apackdev/link`.
`waitFor`'s `timeout` is a finite number of milliseconds, 0 or more, and any other is refused with a `RangeError`
whichever clock schedules it; without a `clock` it is `setTimeout`, and a timeout longer than a timer holds is waited out
in full.

`@apackdev/state/testing` re-exports those helpers and adds deterministic interleaving tools for writing state checks, over the schedule of
[`@apackdev/orderings`](https://github.com/spankyed/apack-orderings) and the in-memory link of
[`@apackdev/link`](https://github.com/spankyed/apack-link), which whoever uses this entry installs beside
it (`connect(window, backend, schedule?)` joins two systems across a real link). A scenario builds systems on a
schedule and says what must hold once everything has come to rest; the schedule
chooses the order of everything put off, and runs every one:

```ts
import { system } from '@apackdev/state'
import { everyOrder, fromEvents, onSchedule } from '@apackdev/state/testing'

await everyOrder((schedule) => {
  const window = system({ side: 'window', ...onSchedule(schedule) })
  const counter = window.start('counter', counterState)
  schedule.does('one user', ['adds', () => window.send(counter, { type: 'ADD', by: 1 })])
  schedule.does('another', ['resets', () => window.send(counter, { type: 'RESET' })])
  // Waits on nothing but the schedule: `schedule.clock.sleep(60_000)` is an hour that passes when it is chosen.
  return () => { /* what holds, whichever went first */ }
})

// Runs of events the state declares, drawn from a seed, with what always holds checked after every step.
await fromEvents({
  state: counterState,
  events: { ADD: (random) => ({ type: 'ADD', by: random.int(3) }), RESET: () => ({ type: 'RESET' }) },
  always: (value) => { /* … */ },
  steps: 12, runs: 50, seed: 1,
})
```

A failure names the ordering, or the seed and the events sent, that make it again.

### Static graph analysis (`apack-state-graph`)

Derive each state's static graph from its TypeScript types without running it:

```bash
npx apack-state-graph path/to/state.ts               # print graphs
npx apack-state-graph --check path/to/state.ts       # exit 1 on any proven defect finding
npx apack-state-graph --strict path/to/state.ts      # exit 1 on any finding, incomplete graph, skipped definition, or empty file
npx apack-state-graph --json path/to/state.ts        # emit { version: 1, files: [{ file, graphs }] } JSON on stdout
```

Under `--json`, a run that reads its files writes strictly valid JSON with shape `{ version: 1, files: [{ file, graphs }] }`
to `stdout`, while warnings go to `stderr`. A run that cannot writes nothing to `stdout`, says why on `stderr`, and
exits `1`: an unknown option, a `--tsconfig` that is missing, a directory, unreadable, or invalid JSON / config, or any path named that is not there, is a directory, cannot be read,
or is not a file TypeScript reads as source (such as `.txt`, or `.js` without `allowJs`). An envelope then would read as
files read with nothing in them. A source file that declares no states is read: it is in the envelope with
`graphs: []`, with a warning on `stderr`, and fails only `--strict`. When `--check` or `--strict` fails a run that was read, `stdout` is still the JSON and `stderr` ends with a
one-line failure summary, so a CI log of exit `1` is never blank.

### Live graph enforcement in tests (`@apackdev/state/inspect`)

Pass static `StateGraph`s (as a `Record<string, StateGraph>` keyed by runtime ref, a `GraphJson` envelope emitted by
`apack-state-graph --json`, or a `(ref, system) => StateGraph | undefined` resolver) to `createInspector({ graphs })` to
check every committed move, initial placement and armed timer at runtime. A `--json` envelope automatically matches
running refs by exact title or unique case-insensitive title, refusing malformed
envelopes or ambiguous matches with a `TypeError`.

Pair `createInspector({ graphs })` directly with `defectGuard(inspector)` so both kernel defects and undeclared
transitions/arms fail the test, or let `exploreState({ state, events, graphs, tickMs })` drive `manualClock`,
`createInspector`, `defectGuard`, and `coverage()` together:

```ts
import { createInspector } from '@apackdev/state/inspect'
import { defectGuard, exploreState } from '@apackdev/state/testing/core'

const inspector = createInspector({ graphs: graphJson })
using guard = defectGuard(inspector)
using sys = system({ side: 'backend', ...inspector.hooks('backend') })

// Or explore seeded runs with automatic defect/graph enforcement, clock ticks, coverage, and 1-minimal trace shrinking
// (pass `ref` matching the graph title when `graphJson` contains multiple graphs; a single-graph envelope auto-matches):
const result = await exploreState({
  state: counterState,
  ref: 'counter',
  events: { INC: () => ({ type: 'INC' }) },
  graphs: graphJson,
  steps: 40,
  runs: 25,
  seed: 1,
})
```

## Installing it

Each commit on `legacy` whose CI passed is a prerelease, `pkg-<commit>`, holding the package as `npm pack` packs it
and its `SHA256SUMS`. It is installed by the tarball's URL, and never from npm:

```bash
npm install https://github.com/spankyed/apack-state/releases/download/pkg-<commit>/apackdev-state-0.1.0.tgz
```

## Commands

```bash
npm run typecheck
```

```bash
npm run api:check
```

```bash
npm test
```

```bash
npm run build
```

`npm test` runs every check with vitest, each file a spec and each check a case of it. `npx vitest run rows` runs
the files whose path has `rows` in it, `npx vitest run -t "<words>"` the cases named with them, and
`npm run test:watch` runs again what a change touches. `npm run bench` runs the measurements and prints each beside the reading recorded in `bench/`, with the
conditions it was read under; `npm run bench:record` records them.
