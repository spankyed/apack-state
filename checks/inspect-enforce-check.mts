// The inspector's live graph enforcement: what it is given to check against, where a state is after `clear()`, and
// the order a step's violations are said in.
//
//   npx vitest run checks/inspect-enforce-check.mts
import { deepStrictEqual, strictEqual, throws } from 'node:assert'
import { run, system } from './checks.mts'
import { state, type StepLog } from '../src/index.ts'
import type { StateGraph } from '../src/graph.ts'
import { createInspector } from '../src/inspect.ts'
import { defectGuard } from '../src/testing.ts'

/** A graph as `@apackdev/state/graph` reads one, with what a case says of it. */
const graphOf = (overrides: Partial<StateGraph> = {}): StateGraph => ({
  title: 'Graph',
  states: [],
  initials: {},
  moves: [],
  stays: [],
  unknown: [],
  answers: [],
  starts: [],
  follows: [],
  loads: [],
  calls: [],
  arms: [],
  unreadArms: [],
  reaches: [],
  findings: [],
  complete: true,
  text: 'Graph',
  ...overrides,
})

/** Arms `u` on `U` and `v` on `V`, as the timers it declares, and on `W` a `w` it does not declare, through a cast. */
const timed = state<
  { arms: { u: 'single'; v: 'single' }; states: { a: {} } },
  { type: 'U' } | { type: 'V' } | { type: 'W' }
>()({
  initial: 'a',
  arms: ({ single }) => ({ u: single({ after: 5 }), v: single({ after: 5 }) }),
  on: {
    U: (_, { arm }) => {
      arm('u')
    },
    V: (_, { arm }) => {
      arm('v')
    },
    W: (_, { arm }) => {
      ;(arm as (name: string) => void)('w')
    },
  },
  states: { a: {} },
})
const armOf = (
  name: string,
  within = '',
  extra: Partial<StateGraph['arms'][number]> = {},
): StateGraph['arms'][number] => ({
  name,
  in: within,
  kind: 'single',
  after: '5ms',
  whenArmed: 'restart',
  ...extra,
})

/** What the graph tool reads of `timed` where nothing it reads arms `v`. */
const timedGraph = graphOf({
  title: 'Timed',
  states: ['a'],
  initials: { '': ['a'] },
  stays: ['U', 'V'],
  arms: [armOf('u')],
})
/**
 * `def` (`timed` unless said) run as `t` under an inspector given `graph` (`timedGraph` unless said), with a clock that
 * never expires a timer, sent `send`, and what it and a guard on it said, and the timers its steps log as armed.
 */
const armedUnder = (
  send: readonly string[],
  { def = timed as unknown, graph = timedGraph }: { readonly def?: unknown; readonly graph?: StateGraph } = {},
) => {
  const said: Array<{ from: string; on: string; to: string }> = []
  const inspector = createInspector({
    graphs: { t: graph },
    onUndeclared: (one) => void said.push({ from: one.from, on: one.on, to: one.to }),
  })
  const guard = defectGuard(inspector)
  const sys = system({ side: 'backend', clock: { now: () => 0, after: () => () => {} }, ...inspector.hooks('one') })
  const h = sys.start('t', def as typeof timed)
  for (const type of send) sys.send(h, { type } as never)
  sys.stop()
  const logged = inspector.steps.flatMap((step) => step.log.handled.filter((h) => h.kind === 'arm').map((h) => h.name))
  return { said, defects: inspector.defects.map((d) => d.message), guard, logged, coverage: inspector.coverage()[0]! }
}

/** `x` and `y` each declare a timer `t` and arm it on `T`; `Y` moves to `y`. */
const twins = state<
  { states: { x: { arms: { t: 'single' } }; y: { arms: { t: 'single' } } } },
  { type: 'T' } | { type: 'Y' }
>()({
  initial: 'x',
  on: { Y: () => ({ at: 'y' }) },
  states: {
    x: {
      arms: ({ single }) => ({ t: single({ after: 5 }) }),
      on: {
        T: (_, { arm }) => {
          arm('t')
        },
      },
    },
    y: {
      arms: ({ single }) => ({ t: single({ after: 5 }) }),
      on: {
        T: (_, { arm }) => {
          arm('t')
        },
      },
    },
  },
})
const twinsGraph = (arms: Partial<StateGraph>): StateGraph =>
  graphOf({
    title: 'Twins',
    states: ['x', 'y'],
    initials: { '': ['x'] },
    moves: [{ from: 'anywhere', on: 'Y', to: ['y'] }],
    ...arms,
  })

/** `p` declares a timer `t`, which its state `c`, where it starts, arms on `T`. */
const parent = state<{ states: { p: { arms: { t: 'single' }; states: { c: {} } } } }, { type: 'T' }>()({
  initial: 'p',
  states: {
    p: {
      arms: ({ single }) => ({ t: single({ after: 5 }) }),
      initial: 'c',
      states: {
        c: {
          on: {
            T: (_, { arm }) => {
              arm('t')
            },
          },
        },
      },
    },
  },
})

/** Declares `r:s` and `r`, and arms `r` on `R`. */
const colons = state<{ arms: { 'r:s': 'single'; r: 'single' }; states: { a: {} } }, { type: 'R' }>()({
  initial: 'a',
  arms: ({ single }) => ({ 'r:s': single({ after: 5 }), r: single({ after: 5 }) }),
  on: {
    R: (_, { arm }) => {
      arm('r')
    },
  },
  states: { a: {} },
})

/** `a` declares `t`, and on `GO` arms it and moves on to `b`, which leaves `a` and so drops it. */
const leaving = state<{ states: { a: { arms: { t: 'single' } }; b: {} } }, { type: 'GO' }>()({
  initial: 'a',
  states: {
    a: {
      arms: ({ single }) => ({ t: single({ after: 5 }) }),
      on: {
        GO: (_, { arm }) => {
          arm('t')
          return { at: 'b' }
        },
      },
    },
    b: {},
  },
})

/** Declares `e`, one for each key, and `i`, ignored while armed, and arms `e` for `k` on `E` and `i` on `I`. */
const keyed = state<{ arms: { e: 'each'; i: 'single' }; states: { a: {} } }, { type: 'E' } | { type: 'I' }>()({
  initial: 'a',
  arms: ({ each, single }) => ({ e: each({ after: 5 }), i: single({ after: 5, whenArmed: 'ignore' }) }),
  on: {
    E: (_, { arm }) => {
      arm('e', 'k')
    },
    I: (_, { arm }) => {
      arm('i')
    },
  },
  states: { a: {} },
})

/** Idle until told to go; `STRAY` makes for somewhere it has no state for, which is a defect and no move. */
const mover = state<{ states: { idle: {}; busy: {} } }, { type: 'GO' } | { type: 'STRAY' }>()({
  initial: 'idle',
  on: { GO: () => ({ at: 'busy' }), STRAY: () => ({ at: 'nowhere' }) as never },
  states: { idle: {}, busy: {} },
})
const moverGraph = graphOf({
  title: 'Mover',
  states: ['idle', 'busy'],
  initials: { '': ['idle'] },
  moves: [{ from: 'idle', on: 'GO', to: ['busy'] }],
})

/** Born at `a`, and moved on to `b` by what it raises as it is entered: one step, the placement first. */
const jumpy = state<{ states: { a: {}; b: {} } }, { type: 'GO' }>()({
  initial: 'a',
  on: { GO: () => ({ at: 'b' }) },
  states: {
    a: {
      setup: ({ raise }) => {
        raise({ type: 'GO' })
      },
    },
    b: {},
  },
})

/** Started at `a`; `GO` and `GO2` move it on, and `LEAVE` moves it on and has its starter start it again. */
const kid = state<
  { states: { a: {}; b: {}; c: {} }; reports: { type: 'AGAIN' } },
  { type: 'GO' } | { type: 'GO2' } | { type: 'LEAVE' }
>()({
  initial: 'a',
  on: {
    GO: () => ({ at: 'b' }),
    GO2: () => ({ at: 'c' }),
    LEAVE: (_, { report }) => {
      report({ type: 'AGAIN' })
      return { at: 'c' }
    },
  },
  states: { a: {}, b: {}, c: {} },
})
/** Starts `kid` in `open`; `AGAIN` enters `open` again, which starts `kid` afresh, and `PUSH` has it told `GO` and `GO2` once it has. */
const restarter = state<
  { data: { pushed: boolean }; states: { open: { starts: { kid: typeof kid } } } },
  { type: 'AGAIN' } | { type: 'PUSH' }
>()({
  data: { pushed: false },
  initial: 'open',
  on: { PUSH: () => ({ at: 'open', data: { pushed: true } }) },
  states: {
    open: {
      starts: () => ({ kid }),
      on: { AGAIN: () => ({ at: 'open' }) },
      run: ({ tell, child, data }) => {
        if (!data.pushed) return
        tell(child('kid'), { type: 'GO' })
        tell(child('kid'), { type: 'GO2' })
      },
    },
  },
})
/** What a `restarter`'s `kid` is said to do, as onUndeclared hears it: its graph declares none of it. */
const kidPlacements = (): { inspector: ReturnType<typeof createInspector>; said: string[] } => {
  const said: string[] = []
  const graph = graphOf({ title: 'Kid', states: ['a', 'b', 'c'], initials: { '': ['z'] } })
  const inspector = createInspector({
    graphs: (ref) => (ref.endsWith('/kid') ? graph : undefined),
    onUndeclared: (move) =>
      said.push(`#${move.step} ${move.on === '(start)' ? `start ${move.to}` : `${move.from}->${move.to}`}`),
  })
  return { inspector, said }
}

/** Where `r` is said to be placed and moved, in the order onUndeclared hears it: its graph declares none of it. */
const placements = (
  overrides: Partial<StateGraph> = {},
): { hooks: ReturnType<ReturnType<typeof createInspector>['hooks']>; said: string[] } => {
  const said: string[] = []
  const graph = graphOf({ title: 'R', states: ['a', 'b', 'c', 'w', 'x', 'y'], initials: { '': ['z'] }, ...overrides })
  const inspector = createInspector({
    graphs: { r: graph },
    onUndeclared: (move) =>
      said.push(
        move.on === '(start)'
          ? `start ${move.to}`
          : move.on === '(arm)'
            ? `arm ${move.to} from ${move.from || '(nowhere)'}`
            : `${move.from}->${move.to}`,
      ),
  })
  return { hooks: inspector.hooks('one'), said }
}
/** A committed step of `r` that handled each of `handled` and changed nothing of it. */
const handledBy = (number: number, handled: StepLog['handled']): StepLog => ({
  number,
  status: 'committed',
  handled,
  changed: {},
  sent: [],
})
/**
 * A committed step of `r`, as a log says it: what moved it, from where to where, in order, and where it was started,
 * each after how many of those moves.
 */
const stepOf = (
  number: number,
  moves: ReadonlyArray<readonly [string, string]>,
  started?: ReadonlyArray<readonly [string, number]>,
  at?: string,
): StepLog => {
  const events: Array<StepLog['handled'][number]> = moves.map(([from, to], index) => ({
    kind: 'event',
    ref: 'r',
    name: `E${index}`,
    from,
    at: to,
  }))
  const handled: Array<StepLog['handled'][number]> = []
  const starts = [...(started ?? [])]
  let si = 0
  for (let i = 0; i < events.length; i++) {
    while (si < starts.length && starts[si]![1] <= i) {
      handled.push({ kind: 'start', ref: 'r', at: starts[si]![0] })
      si++
    }
    handled.push(events[i]!)
  }
  while (si < starts.length) {
    handled.push({ kind: 'start', ref: 'r', at: starts[si]![0] })
    si++
  }
  return {
    number,
    status: 'committed',
    handled,
    changed: {
      r: {
        fields: [],
        moved: moves.length > 0,
        at: at ?? moves.at(-1)?.[1] ?? started!.at(-1)![0],
        pending: false,
        armed: false,
      },
    },
    sent: [],
  }
}

/** What `apack-state-graph --json` prints, parsed: graphs by file, accepted directly by createInspector & coverage. */
const envelope = { version: 1 as const, files: [{ file: '/states.mts', graphs: [moverGraph] }] }

await run([
  [
    'a graphs record whose value is not a graph is refused where it is given, naming its key',
    () => {
      const notAGraph = { mover: moverGraph, panel: { title: 'Panel' } } as never
      throws(() => createInspector({ graphs: notAGraph }), { name: 'TypeError', message: /graphs\.panel\b/ })
      throws(() => createInspector().coverage(notAGraph), { name: 'TypeError', message: /graphs\.panel\b/ })
      // A record with a `files` array but no `version` is validated by key rather than mistaken for a --json envelope.
      throws(() => createInspector({ graphs: { files: [] } as never }), {
        name: 'TypeError',
        message: /graphs\.files is not a StateGraph: it is not an object/,
      })
    },
  ],
  [
    'primitive and null graphs inputs are refused by both createInspector and coverage',
    () => {
      const expected = { name: 'TypeError', message: /graphs must be a Record<string, StateGraph>/ }
      for (const bad of [
        42,
        true,
        null,
        'abc',
        new Map([['mover', moverGraph]]),
        new Set([moverGraph]),
        new Date(),
        /re/,
        Promise.resolve(),
      ] as const) {
        throws(() => createInspector({ graphs: bad as never }), expected, String(bad))
        throws(() => createInspector().coverage(bad as never), expected, String(bad))
      }
    },
  ],
  [
    'a resolver returning a non-graph value reports a clear TypeError without losing recorded steps',
    () => {
      const badEnvelope = () => ({ version: 1, files: [] }) as never
      const inspector = createInspector({ graphs: badEnvelope })
      const hooks = inspector.hooks('one')
      throws(() => hooks.log(stepOf(1, [], [['a', 0]])), {
        name: 'TypeError',
        message: /graphs\(r, one\) is not a StateGraph:.*--json/s,
      })
      strictEqual(inspector.steps.length, 1)
      strictEqual(inspector.steps[0]!.log.number, 1)

      // Wired into a real system, the step is still kept and the defect names the bad resolver output.
      const sysInspector = createInspector({ graphs: badEnvelope })
      const sys = system({ side: 'backend', ...sysInspector.hooks('one') })
      sys.start('mover', mover)
      sys.stop()
      strictEqual(sysInspector.steps.length, 2)
      strictEqual(
        sysInspector.defects.some((d) => /graphs\(mover, one\) is not a StateGraph:.*--json/s.test(d.message)),
        true,
      )

      // Passing a bad resolver to coverage() throws TypeError directly.
      throws(() => inspector.coverage(badEnvelope), {
        name: 'TypeError',
        message: /graphs\(r, one\) is not a StateGraph:.*--json/s,
      })
    },
  ],
  [
    'a graph is refused for each part of it the inspector reads that is not what a graph holds there',
    () => {
      const broken: ReadonlyArray<readonly [string, Record<string, unknown>]> = [
        ['title', { title: Symbol('x') }],
        ['title', { title: Object.create(null) }],
        ['title', { title: undefined }],
        ['states', { states: [1] }],
        ['initials', { initials: { '': 'a' } }],
        ['initials', { initials: [] }],
        ['moves', { moves: [{ from: 'idle', on: 'GO', to: 'busy' }] }],
        ['moves', { moves: [{ from: 'idle', to: ['busy'] }] }],
        ['moves', { moves: [{ from: 1, on: 'GO', to: ['busy'] }] }],
        ['unknown', { unknown: [{ on: 'GO' }] }],
        ['unknown', { unknown: [{ from: 'idle', on: 1 }] }],
        ['unknown', { unknown: {} }],
        ['arms', { arms: [armOf('u'), null] }],
        ['arms', { arms: [{ ...armOf('u'), name: 1 }] }],
        ['arms', { arms: [{ ...armOf('u'), in: 1 }] }],
        ['arms', { arms: [{ ...armOf('u'), kind: 'many' }] }],
        ['arms', { arms: [{ ...armOf('u'), after: 5 }] }],
        ['arms', { arms: [{ ...armOf('u'), whenArmed: 'drop' }] }],
        ['arms', { arms: 'u' }],
        ['unreadArms', { unreadArms: [null] }],
        ['unreadArms', { unreadArms: [{ name: 1, in: '' }] }],
        ['unreadArms', { unreadArms: [{ name: 'u', in: 1 }] }],
        ['unreadArms', { unreadArms: undefined }],
      ]
      for (const [part, overrides] of broken) {
        const graphs = { bad: { ...moverGraph, ...overrides } } as never
        throws(() => createInspector({ graphs }), {
          name: 'TypeError',
          message: new RegExp(`graphs\\.bad .*\\b${part}\\b`),
        })
      }
      throws(() => createInspector({ graphs: { bad: null } as never }), { message: /graphs\.bad .*not an object/ })
      throws(() => createInspector({ graphs: { bad: 'Mover' } as never }), { message: /graphs\.bad .*not an object/ })
      // Sparse array holes in states/moves/arms/unreadArms/unknown are refused (not skipped by .every).
      const sparseMoves: unknown[] = []
      sparseMoves.length = 1
      throws(() => createInspector({ graphs: { bad: { ...moverGraph, moves: sparseMoves } } as never }), {
        name: 'TypeError',
        message: /graphs\.bad .*moves/,
      })
      const sparseStates: unknown[] = []
      sparseStates.length = 1
      throws(() => createInspector({ graphs: { bad: { ...moverGraph, states: sparseStates } } as never }), {
        name: 'TypeError',
        message: /graphs\.bad .*states/,
      })
      // What it does not read is not asked of it; valid `each` + `ignore` arm entries are accepted.
      createInspector({
        graphs: {
          good: {
            ...moverGraph,
            initials: { '': 'any' },
            arms: [armOf('e', '', { kind: 'each', whenArmed: 'ignore' })],
            text: undefined,
          } as never,
        },
      })
    },
  ],
  [
    "the graph tool's --json output is accepted directly, matching exact and unique case-insensitive titles without child-segment guessing",
    () => {
      const kidGraph = graphOf({
        title: 'Kid',
        states: ['a', 'b', 'c'],
        initials: { '': ['a'] },
        moves: [{ from: 'anywhere', on: 'GO', to: ['b'] }],
      })
      const flatGraph = graphOf({
        title: 'Flat',
        states: [],
        initials: {},
        moves: [],
      })
      const flat = state<{ data: { n: number } }, { type: 'INC' }>()({
        data: { n: 0 },
        on: { INC: (_, { data }) => ({ data: { n: data.n + 1 } }) },
      })
      const multiEnvelope = {
        version: 1 as const,
        files: [
          { file: '/mover.mts', graphs: [moverGraph] },
          { file: '/kid.mts', graphs: [kidGraph, flatGraph] },
        ],
      }
      const said: string[] = []
      const inspector = createInspector({
        graphs: multiEnvelope,
        onUndeclared: (move) => said.push(`${move.ref}: ${move.from} -> ${move.to} on ${move.on}`),
      })
      const sys = system({ side: 'backend', ...inspector.hooks('one') })
      // Case-insensitive match ('mover' -> 'Mover') catches undeclared move.
      const hMover = sys.start('mover', mover)
      sys.send(hMover, { type: 'GO' })
      sys.send(hMover, { type: 'GO' })
      // Exact title match ('Mover' -> 'Mover') works alongside case-insensitive matching.
      const hExact = sys.start('Mover', mover)
      sys.send(hExact, { type: 'GO' })
      // Root-only state (states: []) is recorded in seen and reported by coverage().
      const hFlat = sys.start('flat', flat)
      sys.send(hFlat, { type: 'INC' })
      // Unmatched refs and nested/keyed child refs ('parent/kid', 'threads/thread/kid') are left unchecked (no false positives).
      const hOther = sys.start('unrelated', mover)
      sys.send(hOther, { type: 'GO' })
      sys.send(hOther, { type: 'GO' })
      const hNested = sys.start('threads/thread/kid', mover)
      sys.send(hNested, { type: 'GO' })
      sys.send(hNested, { type: 'GO' })
      sys.stop()

      deepStrictEqual(said, ['mover: busy -> busy on GO'])
      deepStrictEqual(
        inspector.steps.flatMap((step) => step.defects.map((defect) => [step.log.number, defect.message])),
        [[3, 'Undeclared move on mover (Mover): busy -> busy on GO']],
      )
      const cov = inspector.coverage()
      deepStrictEqual(
        cov.map((c) => [c.ref, c.system]),
        [
          ['flat', 'one'],
          ['Mover', 'one'],
          ['mover', 'one'],
        ],
      )
      // coverage(envelope) also accepts --json envelopes directly without configured graphs.
      const plain = createInspector()
      const sys2 = system({ side: 'backend', ...plain.hooks('one') })
      sys2.send(sys2.start('mover', mover), { type: 'GO' })
      sys2.stop()
      deepStrictEqual(
        plain.coverage(envelope).map((c) => [c.ref, c.visitedStates]),
        [['mover', ['idle', 'busy']]],
      )
    },
  ],
  [
    'malformed --json envelopes and ambiguous title matches are refused with clear TypeErrors',
    () => {
      throws(() => createInspector({ graphs: { version: 2, files: [] } as never }), {
        name: 'TypeError',
        message: /unsupported --json version 2: expected 1/,
      })
      throws(() => createInspector({ graphs: { version: Object.create(null), files: [] } as never }), {
        name: 'TypeError',
        message: /unsupported --json version \[object Object\]: expected 1/,
      })
      throws(() => createInspector({ graphs: { version: 1, files: [null] } as never }), {
        name: 'TypeError',
        message: /graphs\.files\[0\] is not an object/,
      })
      throws(() => createInspector({ graphs: { version: 1, files: [{ file: 123, graphs: [] }] } as never }), {
        name: 'TypeError',
        message: /graphs\.files\[0\]\.file is not a string/,
      })
      throws(() => createInspector({ graphs: { version: 1, files: [{ file: '/a.ts', graphs: {} }] } as never }), {
        name: 'TypeError',
        message: /graphs\.files\[0\]\.graphs is not a list/,
      })
      throws(
        () =>
          createInspector({ graphs: { version: 1, files: [{ file: '/a.ts', graphs: [{ title: 'Bad' }] }] } as never }),
        {
          name: 'TypeError',
          message: /graphs\.files\[0\]\.graphs\[0\] is not a StateGraph: its states are not a list of names/,
        },
      )

      // Exact-title ambiguity refuses when that ref runs, while leaving unrelated refs alone.
      const dupExact = {
        version: 1 as const,
        files: [
          { file: '/a.ts', graphs: [moverGraph] },
          { file: '/b.ts', graphs: [moverGraph] },
        ],
      }
      const inspUnrelated = createInspector({ graphs: dupExact })
      const sysUnrelated = system({ side: 'backend', ...inspUnrelated.hooks('one') })
      sysUnrelated.start('other', mover)
      sysUnrelated.stop()
      deepStrictEqual(inspUnrelated.defects, [])
      // Exact ambiguous match reports count and title.
      throws(
        () =>
          createInspector({ graphs: dupExact })
            .hooks('one')
            .log({
              number: 1,
              status: 'committed',
              handled: [{ kind: 'start', ref: 'Mover', at: 'idle' }],
              changed: {
                Mover: {
                  fields: [],
                  moved: false,
                  at: 'idle',
                  pending: false,
                  armed: false,
                },
              },
              sent: [],
            }),
        { name: 'TypeError', message: /matches 2 graphs titled 'Mover' for ref 'Mover'/ },
      )
      // Case-insensitive ambiguity refuses clearly too.
      const dupCase = {
        version: 1 as const,
        files: [
          { file: '/a.ts', graphs: [graphOf({ ...moverGraph, title: 'Mover' })] },
          { file: '/b.ts', graphs: [graphOf({ ...moverGraph, title: 'mover' })] },
        ],
      }
      throws(
        () =>
          createInspector({ graphs: dupCase })
            .hooks('one')
            .log({
              number: 1,
              status: 'committed',
              handled: [{ kind: 'start', ref: 'MOVER', at: 'idle' }],
              changed: {
                MOVER: {
                  fields: [],
                  moved: false,
                  at: 'idle',
                  pending: false,
                  armed: false,
                },
              },
              sent: [],
            }),
        { name: 'TypeError', message: /matches 2 graphs for ref 'MOVER' \(case-insensitive 'MOVER'\)/ },
      )
    },
  ],
  [
    'a state that runs under the ref version, or files, is given its graph like any other',
    () => {
      for (const ref of ['version', 'files']) {
        const said: string[] = []
        const inspector = createInspector({
          graphs: { [ref]: moverGraph },
          onUndeclared: (move) => said.push(`${move.from} -> ${move.to} on ${move.on}`),
        })
        const sys = system({ side: 'backend', ...inspector.hooks('one') })
        const handle = sys.start(ref, mover)
        sys.send(handle, { type: 'GO' })
        sys.send(handle, { type: 'GO' })
        sys.stop()
        deepStrictEqual(said, ['busy -> busy on GO'], ref)
      }
    },
  ],
  [
    'a state first seen in a step, which handled something there without moving, is said to be where it is',
    () => {
      const said: string[] = []
      const inspector = createInspector({
        graphs: { q: graphOf({ title: 'Q', initials: { '': ['z'] } }) },
        onUndeclared: (move) => said.push(`${move.ref} ${move.from || '(nowhere)'} -> ${move.to}`),
      })
      inspector.hooks('one').log({
        number: 1,
        status: 'committed',
        handled: [{ kind: 'event', ref: 'q', name: 'E0', from: 'x' }],
        changed: { q: { fields: ['n'], moved: false, pending: false, armed: false, at: 'x' } },
        sent: [],
      })
      deepStrictEqual(said, ['q (nowhere) -> x'])
    },
  ],
  [
    "a resolver's value that is not a graph is one error naming the resolver, the ref and why, however often a step asks",
    () => {
      const inspector = createInspector({ graphs: () => ({ title: 'Jumpy' }) as never })
      const sys = system({ side: 'backend', ...inspector.hooks('one') })
      // Placed at `a` and moved on to `b` in one step: the step asks for its graph for each.
      sys.start('jumpy', jumpy)
      sys.stop()
      deepStrictEqual(
        inspector.defects.map((defect) => defect.message),
        ['the step log threw: graphs(jumpy, one) is not a StateGraph: its states are not a list of names'],
      )
      strictEqual(inspector.steps.length, 2)
    },
  ],
  [
    'a graphs record is read once, so the graph checked is the graph kept',
    () => {
      let reads = 0
      const graphs = {
        get mover() {
          return reads++ === 0 ? moverGraph : { title: 'Mover' }
        },
      }
      const said: string[] = []
      const inspector = createInspector({
        graphs: graphs as never,
        onUndeclared: (move) => said.push(`${move.from} -> ${move.to} on ${move.on}`),
      })
      const sys = system({ side: 'backend', ...inspector.hooks('one') })
      const handle = sys.start('mover', mover)
      sys.send(handle, { type: 'GO' })
      sys.send(handle, { type: 'GO' })
      sys.stop()
      deepStrictEqual(
        inspector.defects.map((defect) => defect.message),
        ['Undeclared move on mover (Mover): busy -> busy on GO'],
      )
      deepStrictEqual(said, ['busy -> busy on GO'])
    },
  ],
  [
    'a resolver for graphs is still taken as one',
    () => {
      const said: string[] = []
      const inspector = createInspector({
        graphs: (ref) => (ref === 'mover' ? moverGraph : undefined),
        onUndeclared: (move) => said.push(`${move.from} -> ${move.to} on ${move.on}`),
      })
      const sys = system({ side: 'backend', ...inspector.hooks('one') })
      const handle = sys.start('mover', mover)
      sys.send(handle, { type: 'GO' })
      sys.send(handle, { type: 'GO' })
      sys.stop()
      deepStrictEqual(said, ['busy -> busy on GO'])
    },
  ],
  [
    'after clear(), a running state that moves no more is still said to be where it is',
    () => {
      const inspector = createInspector({ graphs: { mover: moverGraph } })
      const sys = system({ side: 'backend', ...inspector.hooks('one') })
      const handle = sys.start('mover', mover)
      sys.send(handle, { type: 'GO' })
      inspector.clear()
      sys.send(handle, { type: 'STRAY' })
      const [covered] = inspector.coverage()
      strictEqual(covered!.defects, 1)
      strictEqual(covered!.currentAt, 'busy')
    },
  ],
  [
    "a state's placement is said before the move it made from there in the same step",
    () => {
      const said: string[] = []
      const graph = graphOf({ title: 'Jumpy', states: ['a', 'b'], initials: { '': ['b'] } })
      const inspector = createInspector({
        graphs: { jumpy: graph },
        onUndeclared: (move) => said.push(`${move.from || '(nowhere)'} -> ${move.to} on ${move.on}`),
      })
      const sys = system({ side: 'backend', ...inspector.hooks('one') })
      sys.start('jumpy', jumpy)
      sys.stop()
      deepStrictEqual(said, ['(nowhere) -> a on (start)', 'a -> b on GO'])
      deepStrictEqual(
        [...inspector.defects].sort((x, y) => x.seq - y.seq).map((defect) => defect.message),
        ['Undeclared initial state on jumpy (Jumpy): -> a', 'Undeclared move on jumpy (Jumpy): a -> b on GO'],
      )
    },
  ],
  [
    'a state started again in a step is said to be placed before the moves it made after',
    () => {
      const { inspector, said } = kidPlacements()
      const sys = system({ side: 'backend', ...inspector.hooks('one') })
      const handle = sys.start('p', restarter)
      // `open` is entered again, starting `kid` afresh at `a`, and then `kid` is told GO and GO2: one step.
      sys.send(handle, { type: 'PUSH' })
      sys.stop()
      deepStrictEqual(said, ['#1 start a', '#2 start a', '#2 a->b', '#2 b->c'])
    },
  ],
  [
    'a state started again in a step is said to be placed after the moves it made before, though where it was is not known',
    () => {
      const { inspector, said } = kidPlacements()
      const hooks = inspector.hooks('one')
      // Attached once `kid` is running: where it was is not known when `LEAVE` moves it and its starter starts it again.
      const sys = system({
        side: 'backend',
        onDefect: hooks.onDefect,
        log: (step) => step.number > 1 && hooks.log(step),
      })
      const handle = sys.start('p', restarter)
      sys.send(sys.child(handle, 'kid'), { type: 'LEAVE' })
      sys.stop()
      deepStrictEqual(said, ['#2 a->c', '#2 start a'])
    },
  ],
  [
    'a placement in a step is said where the log puts it among the moves of that step, whatever each move left from',
    () => {
      const cases: ReadonlyArray<readonly [string, StepLog[], string[]]> = [
        [
          'running at a, moved on and started again at a',
          [stepOf(1, [], [['a', 0]]), stepOf(2, [['a', 'b']], [['a', 1]], 'a')],
          ['start a', 'a->b', 'start a'],
        ],
        [
          'running at a, started again at a and moved on',
          [stepOf(1, [], [['a', 0]]), stepOf(2, [['a', 'b']], [['a', 0]])],
          ['start a', 'start a', 'a->b'],
        ],
        [
          'running at a, started at b and then at a before moving on from a',
          [
            stepOf(1, [], [['a', 0]]),
            stepOf(
              2,
              [['a', 'b']],
              [
                ['b', 0],
                ['a', 0],
              ],
            ),
          ],
          ['start a', 'start b', 'start a', 'a->b'],
        ],
        [
          'started between two moves from where it was started',
          [
            stepOf(
              1,
              [
                ['a', 'b'],
                ['a', 'c'],
              ],
              [
                ['a', 0],
                ['a', 1],
              ],
            ),
          ],
          ['start a', 'a->b', 'start a', 'a->c'],
        ],
        [
          'moved on, started again, and stopped',
          [stepOf(1, [], [['a', 0]]), stepOf(2, [['a', 'b']], [['a', 1]], '')],
          ['start a', 'a->b', 'start a'],
        ],
      ]
      for (const [name, steps, expected] of cases) {
        const { hooks, said } = placements()
        for (const step of steps) hooks.log(step)
        deepStrictEqual(said, expected, name)
      }
    },
  ],
  [
    'the starts of several states in a step are said where each falls among what the step handled',
    () => {
      const said: string[] = []
      const graph = graphOf({ title: 'R', states: ['a', 'b'], initials: { '': ['z'] } })
      const inspector = createInspector({
        graphs: { x: graph, y: graph },
        onUndeclared: (move) => said.push(`${move.ref} ${move.on === '(start)' ? 'start' : move.from}->${move.to}`),
      })
      const still = { fields: [], pending: false, armed: false }
      inspector.hooks('one').log({
        number: 1,
        status: 'committed',
        handled: [
          { kind: 'event', ref: 'x', name: 'E0', from: 'a', at: 'b' },
          { kind: 'start', ref: 'y', at: 'a' },
          { kind: 'event', ref: 'y', name: 'E1', from: 'a', at: 'b' },
          { kind: 'start', ref: 'x', at: 'a' },
        ],
        changed: {
          x: { ...still, moved: true, at: 'a' },
          y: { ...still, moved: true, at: 'b' },
        },
        sent: [],
      })
      deepStrictEqual(said, ['x a->b', 'y start->a', 'y a->b', 'x start->a'])
    },
  ],
  [
    'a move a log says nothing of where from left from where the state was last started',
    () => {
      const { hooks, said } = placements()
      hooks.log(stepOf(1, [], [['a', 0]]))
      hooks.log({
        number: 2,
        status: 'committed',
        handled: [
          { kind: 'start', ref: 'r', at: 'b' },
          { kind: 'event', ref: 'r', name: 'E0', at: 'c' },
        ],
        changed: {
          r: { fields: [], moved: true, at: 'c', pending: false, armed: false },
        },
        sent: [],
      })
      deepStrictEqual(said, ['start a', 'start b', 'b->c'])
    },
  ],
  [
    "a state first seen in a step, neither started nor moved in it, is said to be where it is before that step's moves",
    () => {
      const said: string[] = []
      const inspector = createInspector({
        graphs: { q: graphOf({ title: 'Q', initials: { '': ['z'] } }), r: graphOf({ title: 'R', initials: {} }) },
        onUndeclared: (move) => said.push(`${move.ref} ${move.from || '(nowhere)'} -> ${move.to}`),
      })
      const hooks = inspector.hooks('one')
      hooks.log(stepOf(1, [], [['a', 0]]))
      const still = { fields: [], moved: false, pending: false, armed: false }
      hooks.log({
        number: 2,
        status: 'committed',
        handled: [{ kind: 'event', ref: 'r', name: 'E0', from: 'a', at: 'b' }],
        changed: { r: { ...still, moved: true, at: 'b' }, q: { ...still, fields: ['n'], at: 'x' } },
        sent: [],
      })
      deepStrictEqual(said, ['q (nowhere) -> x', 'r a -> b'])
    },
  ],
  [
    'a state a step placed it in is visited, though it was moved on from another in that step',
    () => {
      const inspector = createInspector({
        graphs: { r: graphOf({ title: 'R', states: ['a', 'b', 'c'], initials: { '': ['a', 'c'] } }) },
      })
      inspector.hooks('one').log(
        stepOf(
          1,
          [['c', 'b']],
          [
            ['a', 0],
            ['c', 0],
          ],
        ),
      )
      deepStrictEqual(inspector.coverage()[0]!.visitedStates, ['a', 'b', 'c'])
    },
  ],
  [
    'a timer armed that the graph names among what the state arms is no violation',
    () => {
      const { said, defects, guard } = armedUnder(['U', 'U'])
      deepStrictEqual(said, [])
      deepStrictEqual(defects, [])
      guard.assertNone()
    },
  ],
  [
    'a timer armed that the graph does not name among what the state arms is said, as a defect a guard fails on',
    () => {
      const { said, defects, guard } = armedUnder(['U', 'V'])
      deepStrictEqual(said, [{ from: 'a', on: '(arm)', to: 'v' }])
      deepStrictEqual(defects, ['Undeclared arm on t (Timed): v'])
      throws(() => guard.assertNone(), /Undeclared arm on t \(Timed\): v/)
    },
  ],
  [
    'a graph whose arms are not structured timer records is refused where it is given',
    () => {
      throws(
        () => createInspector({ graphs: { t: { ...timedGraph, arms: undefined as never } } }),
        /arms are not each \{ name, in, kind, after, whenArmed \}/,
      )
    },
  ],
  [
    'a timer armed twice that the graph does not name is said each time, though arming it again changes nothing the log says changed, and appears once in coverage',
    () => {
      const { said, coverage } = armedUnder(['V', 'V'])
      deepStrictEqual(said, [
        { from: 'a', on: '(arm)', to: 'v' },
        { from: 'a', on: '(arm)', to: 'v' },
      ])
      deepStrictEqual(coverage.undeclaredMoves, [{ from: 'a', on: '(arm)', to: 'v' }])
    },
  ],
  [
    "a timer is held to the state it is armed in: another state's timer of that name the graph names is not it",
    () => {
      const graph = twinsGraph({ arms: [armOf('t', 'x')] })
      deepStrictEqual(armedUnder(['T'], { def: twins, graph }).said, [])
      const missed = armedUnder(['T', 'Y', 'T'], { def: twins, graph })
      deepStrictEqual(missed.said, [{ from: 'y', on: '(arm)', to: 't' }])
      deepStrictEqual(missed.coverage.undeclaredMoves, [{ from: 'y', on: '(arm)', to: 't' }])
    },
  ],
  [
    'a timer a state declares is armed in each state inside it',
    () => {
      const graph = graphOf({
        title: 'Parent',
        states: ['p', 'p.c'],
        initials: { '': ['p'], p: ['c'] },
        stays: ['p.c.T'],
        arms: [armOf('t', 'p')],
      })
      const { said, defects, coverage } = armedUnder(['T'], { def: parent, graph })
      deepStrictEqual(said, [])
      deepStrictEqual(defects, [])
      deepStrictEqual(coverage.undeclaredMoves, [])
    },
  ],
  [
    'a timer each state of a path declares is armed in the states inside it, and no other, whatever they are called',
    () => {
      const graph = graphOf({
        title: 'Nested',
        states: ['outer', 'outer.middle', 'outer.middle.inner'],
        initials: { '': ['outer'], outer: ['middle'], 'outer.middle': ['inner'] },
        arms: [armOf('wide', 'outer'), armOf('deep', 'outer.middle'), armOf('other', 'middle')],
      })
      const said: string[] = []
      const inspector = createInspector({
        graphs: { r: graph },
        onUndeclared: (one) => said.push(`${one.on} ${one.to}`),
      })
      const at = 'outer.middle.inner'
      inspector.hooks('one').log({
        number: 1,
        status: 'committed',
        handled: [
          { kind: 'start', ref: 'r', at },
          ...['wide', 'deep', 'other'].map((name) => ({ kind: 'arm' as const, ref: 'r', name })),
        ],
        changed: { r: { fields: [], moved: false, at, pending: false, armed: true } },
        sent: [],
      })
      deepStrictEqual(said, ['(arm) other'])
    },
  ],
  [
    'a timer armed in a state first seen as it arms is held to where that state is, which the step says',
    () => {
      const graph = graphOf({
        title: 'Late',
        states: ['a', 'b'],
        initials: { '': ['a'] },
        arms: [armOf('mine', 'a'), armOf('theirs', 'b')],
        moves: [{ from: 'a', on: 'GO', to: ['b'] }],
      })
      const said: string[] = []
      const inspector = createInspector({
        graphs: { r: graph },
        onUndeclared: (one) => said.push(`${one.from} ${one.on} ${one.to}`),
      })
      inspector.hooks('one').log({
        number: 7,
        status: 'committed',
        handled: ['mine', 'theirs'].map((name) => ({ kind: 'arm' as const, ref: 'r', name })),
        changed: { r: { fields: [], moved: false, at: 'a', pending: false, armed: true } },
        sent: [],
      })
      deepStrictEqual(said, ['a (arm) theirs'])
    },
  ],
  [
    "a timer whose name holds a colon or ' in ' is never confused with another timer",
    () => {
      const graph = graphOf({
        title: 'Colons',
        states: ['a'],
        initials: { '': ['a'] },
        arms: [armOf('r:s'), armOf('r in a'), armOf('r: a')],
      })
      deepStrictEqual(armedUnder(['R'], { def: colons, graph }).said, [{ from: 'a', on: '(arm)', to: 'r' }])
      const both = graphOf({ ...graph, arms: [armOf('r:s'), armOf('r')] })
      deepStrictEqual(armedUnder(['R'], { def: colons, graph: both }).said, [])
    },
  ],
  [
    'a timer whose arms entry the graph could not read is no violation where the graph says it may be armed, and is held to its state',
    () => {
      const unread = graphOf({
        ...timedGraph,
        arms: [],
        unreadArms: [
          { name: 'u', in: '' },
          { name: 'v', in: '' },
        ],
      })
      const { said, defects } = armedUnder(['U', 'V'], { graph: unread })
      deepStrictEqual(said, [])
      deepStrictEqual(defects, [])
      const graph = twinsGraph({ unreadArms: [{ name: 't', in: 'x' }] })
      deepStrictEqual(armedUnder(['T'], { def: twins, graph }).said, [])
      deepStrictEqual(armedUnder(['Y', 'T'], { def: twins, graph }).said, [{ from: 'y', on: '(arm)', to: 't' }])
    },
  ],
  [
    'a timer is said by its name, though it is one for each key',
    () => {
      const graph = graphOf({ title: 'Keyed', states: ['a'], initials: { '': ['a'] } })
      deepStrictEqual(armedUnder(['E'], { def: keyed, graph }).said, [{ from: 'a', on: '(arm)', to: 'e' }])
      const named = graphOf({ ...graph, arms: [armOf('e', '', { kind: 'each' })] })
      deepStrictEqual(armedUnder(['E'], { def: keyed, graph: named }).said, [])
    },
  ],
  [
    'an arm its state leaves in the same step is not logged and not said, since nothing was armed',
    () => {
      const graph = graphOf({
        title: 'Leaving',
        states: ['a', 'b'],
        initials: { '': ['a'] },
        moves: [{ from: 'a', on: 'GO', to: ['b'] }],
      })
      const { said, defects, logged } = armedUnder(['GO'], { def: leaving, graph })
      deepStrictEqual(said, [])
      deepStrictEqual(defects, [])
      deepStrictEqual(logged, [])
    },
  ],
  [
    'an arm of a name no state declares is not logged and not said, since nothing was armed',
    () => {
      const { said, logged } = armedUnder(['W'])
      deepStrictEqual(said, [])
      deepStrictEqual(logged, [])
    },
  ],
  [
    'an arm of a timer already armed and ignored while armed is not logged and not said again, since nothing was armed',
    () => {
      const graph = graphOf({ title: 'Keyed', states: ['a'], initials: { '': ['a'] } })
      const { said, logged } = armedUnder(['I', 'I'], { def: keyed, graph })
      deepStrictEqual(said, [{ from: 'a', on: '(arm)', to: 'i' }])
      deepStrictEqual(logged, ['i'])
    },
  ],
  [
    'an arm is said where it falls among the placements of its step, from where the state was when it was armed',
    () => {
      const { hooks, said } = placements()
      hooks.log({
        number: 1,
        status: 'committed',
        handled: [
          { kind: 'start', ref: 'r', at: 'a' },
          { kind: 'arm', ref: 'r', name: 'v' },
        ],
        changed: {
          r: { fields: [], moved: true, at: 'a', pending: false, armed: true },
        },
        sent: [],
      })
      deepStrictEqual(said, ['start a', 'arm v from a'])
    },
  ],
  [
    'an arm between two moves of a step is from where the first moved it',
    () => {
      const { hooks, said } = placements()
      hooks.log(stepOf(1, [], [['a', 0]]))
      hooks.log({
        number: 2,
        status: 'committed',
        handled: [
          { kind: 'event', ref: 'r', name: 'E0', from: 'a', at: 'b' },
          { kind: 'arm', ref: 'r', name: 'v' },
          { kind: 'event', ref: 'r', name: 'E1', from: 'b', at: 'c' },
        ],
        changed: { r: { fields: [], moved: true, at: 'c', pending: false, armed: true } },
        sent: [],
      })
      deepStrictEqual(said, ['start a', 'a->b', 'arm v from b', 'b->c'])
    },
  ],
  [
    'an arm in a step that changed nothing of its state is from where it was',
    () => {
      const { hooks, said } = placements()
      hooks.log(stepOf(1, [], [['a', 0]]))
      hooks.log(handledBy(2, [{ kind: 'arm', ref: 'r', name: 'v' }]))
      deepStrictEqual(said, ['start a', 'arm v from a'])
    },
  ],
  [
    'an arm of a state not known to be anywhere is held to every state, and said from nowhere, though the step moves it on',
    () => {
      const graph = graphOf({
        title: 'Placed',
        states: ['x', 'y'],
        initials: { '': ['x'] },
        arms: [armOf('root'), armOf('t', 'x')],
      })
      const said: string[] = []
      const inspector = createInspector({
        graphs: { r: graph },
        onUndeclared: (one) =>
          said.push(one.on === '(arm)' ? `arm ${one.to} from ${one.from || '(nowhere)'}` : `${one.from}->${one.to}`),
      })
      inspector.hooks('one').log({
        number: 1,
        status: 'committed',
        handled: [
          { kind: 'arm', ref: 'r', name: 'root' },
          { kind: 'arm', ref: 'r', name: 't' },
          { kind: 'arm', ref: 'r', name: 'v' },
          { kind: 'event', ref: 'r', name: 'E0', from: 'x', at: 'y' },
        ],
        changed: { r: { fields: [], moved: true, at: 'y', pending: false, armed: true } },
        sent: [],
      })
      deepStrictEqual(said, ['arm v from (nowhere)', 'x->y'])
      deepStrictEqual(inspector.coverage()[0]!.undeclaredMoves, [
        { from: '', on: '(arm)', to: 'v' },
        { from: 'x', on: 'E0', to: 'y' },
      ])
    },
  ],
  [
    'a graphs record reads files once and ignores inherited files when checking for a --json envelope',
    () => {
      let fileReads = 0
      const withGetter = {
        version: moverGraph,
        get files() {
          fileReads++
          return moverGraph
        },
      }
      createInspector({ graphs: withGetter as never })
      strictEqual(fileReads, 1)

      // Inherited `files: []` on prototype with own `version` is not mistaken for a --json envelope.
      const inheritedRecord = Object.assign(Object.create({ files: [] }), { version: moverGraph })
      createInspector({ graphs: inheritedRecord as never })

      const inheritedGraph = Object.assign(Object.create({ files: [] }), { ...moverGraph, version: 1 })
      const resolved = createInspector({ graphs: () => inheritedGraph as never })
      const hooks = resolved.hooks('one')
      hooks.log(stepOf(1, [], [['idle', 0]]))
      strictEqual(resolved.defects.length, 0)
    },
  ],
  [
    'a synthetic StepLog with no start entry still checks the first-seen state against graph.initials',
    () => {
      const said: string[] = []
      const inspector = createInspector({
        graphs: { q: graphOf({ title: 'Q', initials: { '': ['z'] } }) },
        onUndeclared: (move) => said.push(`${move.ref} ${move.from || '(nowhere)'} -> ${move.to}`),
      })
      inspector.hooks('one').log({
        number: 1,
        status: 'committed',
        handled: [{ kind: 'event', ref: 'q', name: 'E0', from: 'x' }],
        changed: { q: { fields: ['n'], moved: false, pending: false, armed: false, at: 'x' } },
        sent: [],
      })
      deepStrictEqual(said, ['q (nowhere) -> x'])
    },
  ],
  [
    'a disarm or an expiry of a timer the graph does not name is no violation',
    () => {
      const { hooks, said } = placements()
      hooks.log(stepOf(1, [], [['a', 0]]))
      hooks.log(
        handledBy(2, [
          { kind: 'disarm', ref: 'r', name: 'v' },
          { kind: 'expired', ref: 'r', name: 'v' },
        ]),
      )
      deepStrictEqual(said, ['start a'])
    },
  ],
  [
    'an arm made before a state stops in the same step is still checked against the state it was in',
    () => {
      const said: string[] = []
      const inspector = createInspector({
        graphs: {
          q: graphOf({
            title: 'Q',
            states: ['a', 'b'],
            initials: { '': ['a'] },
            arms: [{ name: 't', in: 'b', kind: 'single', after: '10ms', whenArmed: 'restart' }],
          }),
        },
        onUndeclared: (move) => said.push(`${move.from} ${move.on} ${move.to}`),
      })
      const hooks = inspector.hooks('one')
      hooks.log({
        number: 1,
        status: 'committed',
        handled: [{ kind: 'start', ref: 'q', at: 'a' }],
        changed: {
          q: { fields: [], moved: false, pending: false, armed: false, at: 'a' },
        },
        sent: [],
      })
      hooks.log({
        number: 2,
        status: 'committed',
        handled: [{ kind: 'arm', ref: 'q', name: 't' }],
        changed: { q: { fields: [], moved: false, pending: false, armed: false, at: '' } },
        sent: [],
      })
      deepStrictEqual(said, ['a (arm) t'])
    },
  ],
  [
    'malformed GraphJson with non-array files reports graphs.files is not a list while a record with version and files refs still works',
    () => {
      throws(
        () => createInspector({ graphs: { version: 1, files: 'not-an-array' } as never }),
        (err: unknown) => err instanceof TypeError && err.message === 'graphs.files is not a list',
      )
      const g = graphOf({ title: 'G', states: ['a'], initials: { '': ['a'] } })
      const inspector = createInspector({ graphs: { version: g, files: g } })
      deepStrictEqual(
        inspector.coverage().map((c) => c.ref),
        ['version', 'files'],
      )
      throws(
        () => createInspector({ graphs: { version: 'bad', files: g } as never }),
        (err: unknown) => err instanceof TypeError && err.message.startsWith('graphs.version is not a StateGraph'),
      )
      throws(
        () => createInspector({ graphs: { version: g, files: 'bad' } as never }),
        (err: unknown) => err instanceof TypeError && err.message.startsWith('graphs.files is not a StateGraph'),
      )
    },
  ],
  [
    'distinct refs started back-to-back in one step report violations in their exact start order in StepLog.handled',
    () => {
      const graph = graphOf({ title: 'P', states: ['a', 'z'], initials: { '': ['z'] } })
      const runOrder = (first: 'x' | 'y', second: 'x' | 'y'): string[] => {
        const said: string[] = []
        const inspector = createInspector({
          graphs: { x: graph, y: graph },
          onUndeclared: (move) => said.push(`${move.ref}->${move.to}`),
        })
        const still = { fields: [], moved: false, at: 'a', pending: false, armed: false }
        inspector.hooks('one').log({
          number: 1,
          status: 'committed',
          handled: [
            { kind: 'start', ref: first, at: 'a' },
            { kind: 'start', ref: second, at: 'a' },
          ],
          changed: { x: still, y: still },
          sent: [],
        })
        return said
      }
      deepStrictEqual(runOrder('x', 'y'), ['x->a', 'y->a'])
      deepStrictEqual(runOrder('y', 'x'), ['y->a', 'x->a'])
    },
  ],
  [
    'assertGraphsUsed verifies Record keys, catches forgotten hooks on GraphJson/resolvers, survives limit eviction, handles root-only states, and resets on clear',
    () => {
      const g = graphOf({ title: 'Notes', states: ['a'], initials: { '': ['a'] } })
      const g2 = graphOf({ title: 'Tasks', states: ['a'], initials: { '': ['a'] } })
      const gRoot = graphOf({ title: 'RootOnly', states: [], initials: {} })
      const simple = state<{ states: { a: {} } }, never>()({ initial: 'a', states: { a: {} } })
      const rootOnly = state<{ data: { n: number } }, never>()({ data: { n: 0 } })

      // No graphs, empty record, and empty GraphJson with no running refs are no-ops.
      createInspector().assertGraphsUsed()
      createInspector({ graphs: {} }).assertGraphsUsed()
      createInspector({ graphs: { version: 1, files: [] } }).assertGraphsUsed()

      // Non-empty GraphJson and resolver functions catch forgotten hooks (zero observed refs), ignoring ref-less defects.
      const zeroJson = createInspector({ graphs: { version: 1, files: [{ file: 'p.ts', graphs: [g, g2] }] } })
      zeroJson.hooks('w').onDefect({ message: 'system defect without ref' })
      throws(
        () => zeroJson.assertGraphsUsed(),
        (err: unknown) =>
          err instanceof Error &&
          err.message ===
            'No running ref matched any graph in inspector graphs (no refs observed; available graph titles: Notes, Tasks)',
      )
      const zeroFn = createInspector({ graphs: () => g })
      zeroFn.hooks('w').onDefect({ message: 'system defect without ref' })
      throws(
        () => zeroFn.assertGraphsUsed(),
        (err: unknown) =>
          err instanceof Error &&
          err.message === 'No running ref matched any graph in inspector graphs (no refs observed)',
      )

      // Single unused key with observed refs (including multi-ref) vs multiple unused keys with no observed refs.
      const single = createInspector({ graphs: { notes: g, typo: g } })
      const sys = system({ side: 'window', ...single.hooks('w') })
      sys.start('notes', simple)
      sys.start('extra', simple)
      throws(
        () => single.assertGraphsUsed(),
        (err: unknown) =>
          err instanceof Error &&
          err.message === 'Unused graph key in inspector graphs: typo (observed refs: notes, extra)',
      )

      const multi = createInspector({ graphs: { alpha: g, beta: g } })
      throws(
        () => multi.assertGraphsUsed(),
        (err: unknown) => err instanceof Error && err.message === 'Unused graph keys in inspector graphs: alpha, beta',
      )

      // Passes once every Record key is matched by a running state or defect refs; ref-less defects never pollute observed refs.
      const used = createInspector({ graphs: { live: g, brokenA: g, brokenB: g } })
      const hooks = used.hooks('w')
      const sys2 = system({ side: 'window', ...hooks })
      sys2.start('live', simple)
      hooks.onDefect({ message: 'system defect without ref' })
      throws(
        () => used.assertGraphsUsed(),
        (err: unknown) =>
          err instanceof Error &&
          err.message === 'Unused graph keys in inspector graphs: brokenA, brokenB (observed refs: live)',
      )
      hooks.onDefect({ message: 'failed to start A', ref: 'brokenA' })
      throws(
        () => used.assertGraphsUsed(),
        (err: unknown) =>
          err instanceof Error &&
          err.message === 'Unused graph key in inspector graphs: brokenB (observed refs: live, brokenA)',
      )
      hooks.onDefect({ message: 'failed to start B', ref: 'brokenB' })
      used.assertGraphsUsed()

      used.clear()
      throws(
        () => used.assertGraphsUsed(),
        (err: unknown) =>
          err instanceof Error && err.message === 'Unused graph keys in inspector graphs: live, brokenA, brokenB',
      )

      // GraphJson envelope: throws naming observed refs & available graph titles when states ran and none matched; ref-less defects never crash GraphJson fallback; clear() resets match state.
      const jsonMismatch = createInspector({
        graphs: { version: 1, files: [{ file: 'p.ts', graphs: [g, g2] }] },
      })
      const jsonHooksA = jsonMismatch.hooks('w1')
      const sysJsonA = system({ side: 'window', ...jsonHooksA })
      const sysJsonB = system({ side: 'window', ...jsonMismatch.hooks('w2') })
      jsonHooksA.onDefect({ message: 'ref-less defect alongside unmatched refs' })
      sysJsonA.start('renamed', simple)
      sysJsonB.start('renamed', simple)
      sysJsonB.start('other', simple)
      throws(
        () => jsonMismatch.assertGraphsUsed(),
        (err: unknown) =>
          err instanceof Error &&
          err.message ===
            'No running ref matched any graph in inspector graphs (observed refs: renamed, other; available graph titles: Notes, Tasks)',
      )
      sysJsonA.start('Notes', simple)
      jsonMismatch.assertGraphsUsed()
      jsonMismatch.clear()
      throws(
        () => jsonMismatch.assertGraphsUsed(),
        (err: unknown) =>
          err instanceof Error &&
          err.message ===
            'No running ref matched any graph in inspector graphs (no refs observed; available graph titles: Notes, Tasks)',
      )

      // Empty GraphJson envelope with a running state also throws (omitting the empty titles suffix).
      const emptyJson = createInspector({ graphs: { version: 1, files: [] } })
      const sysEmpty = system({ side: 'window', ...emptyJson.hooks('w') })
      sysEmpty.start('orphan', simple)
      throws(
        () => emptyJson.assertGraphsUsed(),
        (err: unknown) =>
          err instanceof Error &&
          err.message === 'No running ref matched any graph in inspector graphs (observed refs: orphan)',
      )

      // Resolver function: throws when zero (ref, system) pairs match, passes when a specific (ref, system) matches, and does not re-call resolver once matched.
      let resolveCalls = 0
      const fnMiss = createInspector({
        graphs: (ref, sysName) => {
          resolveCalls++
          return sysName === 'worker' && ref === 'notes' ? g : undefined
        },
      })
      const sysApp = system({ side: 'window', ...fnMiss.hooks('app') })
      sysApp.start('notes', simple)
      throws(
        () => fnMiss.assertGraphsUsed(),
        (err: unknown) =>
          err instanceof Error &&
          err.message === 'No running ref matched any graph in inspector graphs (observed refs: notes)',
      )
      const sysWorker = system({ side: 'window', ...fnMiss.hooks('worker') })
      sysWorker.start('notes', simple)
      const callsBeforeAssert = resolveCalls
      fnMiss.assertGraphsUsed()
      strictEqual(resolveCalls, callsBeforeAssert)
      fnMiss.clear()
      throws(
        () => fnMiss.assertGraphsUsed(),
        (err: unknown) =>
          err instanceof Error &&
          err.message === 'No running ref matched any graph in inspector graphs (no refs observed)',
      )

      // LRU eviction at `limit: 1` never causes false failures for Record, GraphJson, or resolvers:
      // covers start-then-evict, post-clear() data-only steps, root-only non-start steps, defect-only eviction,
      // ref-less defect eviction, throwing resolvers on eviction, and latch-on-fallback-match.
      const evictedRecord = createInspector({ limit: 1, graphs: { notes: g } })
      const sysEvictR = system({ side: 'window', ...evictedRecord.hooks('w') })
      sysEvictR.start('notes', simple)
      sysEvictR.start('child-1', simple)
      sysEvictR.start('child-2', simple)
      evictedRecord.assertGraphsUsed()

      // Partial Record match followed by clear() preserves original key order.
      const orderedRecord = createInspector({ graphs: { alpha: g, beta: g, gamma: g } })
      const sysOrd = system({ side: 'window', ...orderedRecord.hooks('w') })
      sysOrd.start('alpha', simple)
      orderedRecord.clear()
      throws(
        () => orderedRecord.assertGraphsUsed(),
        (err: unknown) =>
          err instanceof Error && err.message === 'Unused graph keys in inspector graphs: alpha, beta, gamma',
      )

      // Matched resolver is NOT re-invoked when evicted after matching (`matchedAnyGraph` already true).
      let evictResolveCalls = 0
      const evictedFn = createInspector({
        limit: 1,
        graphs: (ref) => {
          evictResolveCalls++
          return ref === 'notes' ? g : undefined
        },
      })
      const sysEvictF = system({ side: 'window', ...evictedFn.hooks('w') })
      sysEvictF.start('notes', simple)
      const callsAfterMatch = evictResolveCalls
      sysEvictF.start('child-1', simple)
      strictEqual(evictResolveCalls, callsAfterMatch + 1) // only for child-1's start, NOT re-probing evicted 'notes'
      evictedFn.assertGraphsUsed()

      // 1A: Post-clear() data-only event on an already-running stateful ref survives `seen` eviction (`limit: 1`).
      const statefulInc = state<{ data: { n: number }; states: { a: {} } }, { type: 'INC' }>()({
        data: { n: 0 },
        initial: 'a',
        states: { a: {} },
        on: { INC: (_, { data }) => ({ data: { n: data.n + 1 } }) },
      })
      const postClearEvict = createInspector({
        limit: 1,
        graphs: { version: 1, files: [{ file: 'p.ts', graphs: [g] }] },
      })
      const sysPostClear = system({ side: 'window', ...postClearEvict.hooks('w') })
      const hPostClear = sysPostClear.start('Notes', statefulInc)
      postClearEvict.clear()
      sysPostClear.send(hPostClear, { type: 'INC' })
      sysPostClear.start('extra', simple)
      postClearEvict.assertGraphsUsed()

      // 1B: Root-only non-start step survives `seen` eviction (`limit: 1`) and forwards `systemName`.
      const rootEvict = createInspector({
        limit: 1,
        graphs: (ref, sysName) => (ref === 'counter' && sysName === 'w' ? gRoot : undefined),
      })
      const rootEvictHooks = rootEvict.hooks('w')
      rootEvictHooks.log({
        number: 1,
        status: 'committed',
        handled: [],
        changed: { counter: { fields: ['n'], moved: false, at: '', pending: false, armed: false } },
        sent: [],
      })
      rootEvictHooks.log({
        number: 2,
        status: 'committed',
        handled: [],
        changed: { other: { fields: ['n'], moved: false, at: '', pending: false, armed: false } },
        sent: [],
      })
      rootEvict.assertGraphsUsed()

      // 1C: Defect-only ref survives `defects` eviction (`limit: 1`), forwards `systemName`, and ref-less defect eviction never passes `undefined` to resolver.
      const seenByDefectResolver: Array<string | undefined> = []
      const defectEvict = createInspector({
        limit: 1,
        graphs: (ref, sysName) => {
          seenByDefectResolver.push(ref)
          return ref === 'bad' && sysName === 'w' ? g : undefined
        },
      })
      const defectEvictHooks = defectEvict.hooks('w')
      defectEvictHooks.onDefect({ message: 'ref-less first' })
      defectEvictHooks.onDefect({ message: 'failed', ref: 'bad' })
      defectEvictHooks.onDefect({ message: 'ref-less second' })
      strictEqual(seenByDefectResolver.includes(undefined), false)
      defectEvict.assertGraphsUsed()

      // Selective-throwing resolver during defect & step eviction does not abort recording and still surfaces the error in `assertGraphsUsed()`,
      // while `clear()` resets the latched probe error.
      const throwEvict = createInspector({
        limit: 1,
        graphs: (ref) => {
          if (ref === 'x') throw new Error('resolver boom')
          return undefined
        },
      })
      const throwEvictHooks = throwEvict.hooks('w')
      throwEvictHooks.onDefect({ message: 'd1', ref: 'x' })
      throwEvictHooks.onDefect({ message: 'd2', ref: 'y' })
      strictEqual(throwEvict.defects.length, 1)
      strictEqual(throwEvict.defects[0]!.message, 'd2')
      throws(() => throwEvict.assertGraphsUsed(), /resolver boom/)
      throwEvict.clear()
      throwEvictHooks.log({
        number: 1,
        status: 'committed',
        handled: [],
        changed: { x: { fields: ['n'], moved: false, at: '', pending: false, armed: false } },
        sent: [],
      })
      throwEvictHooks.log({
        number: 2,
        status: 'committed',
        handled: [],
        changed: { y: { fields: ['n'], moved: false, at: '', pending: false, armed: false } },
        sent: [],
      })
      strictEqual(throwEvict.steps.length, 1)
      throws(() => throwEvict.assertGraphsUsed(), /resolver boom/)
      throwEvict.clear()
      throwEvictHooks.onDefect({ message: 'd3', ref: 'y' })
      throws(() => throwEvict.assertGraphsUsed(), /No running ref matched any graph.*observed refs: y/)

      // Ambiguous GraphJson title evicted at `limit: 1` still surfaces the disambiguation TypeError even if a later ref matches,
      // and multiple evicted resolver throws preserve the first error (matching non-evicted insertion order).
      const dup1 = graphOf({ title: 'Dup', states: ['a'], initials: { '': ['a'] } })
      const dup2 = graphOf({ title: 'Dup', states: ['b'], initials: { '': ['b'] } })
      const dupEvict = createInspector({
        limit: 1,
        graphs: { version: 1, files: [{ file: 'dup.ts', graphs: [dup1, dup2, g] }] },
      })
      const dupEvictHooks = dupEvict.hooks('w')
      dupEvictHooks.onDefect({ message: 'd1', ref: 'Dup' })
      dupEvictHooks.onDefect({ message: 'd2', ref: 'Notes' })
      dupEvictHooks.onDefect({ message: 'd3 without ref' })
      throws(() => dupEvict.assertGraphsUsed(), /matches 2 graphs titled 'Dup'/)

      const multiThrowEvict = createInspector({
        limit: 1,
        graphs: (ref) => {
          if (ref === 'bad1') throw new Error('first boom')
          if (ref === 'bad2') throw new Error('second boom')
          return undefined
        },
      })
      const multiThrowHooks = multiThrowEvict.hooks('w')
      multiThrowHooks.onDefect({ message: 'd1', ref: 'bad1' })
      multiThrowHooks.onDefect({ message: 'd2', ref: 'bad2' })
      multiThrowHooks.onDefect({ message: 'd3', ref: 'ok' })
      throws(() => multiThrowEvict.assertGraphsUsed(), /first boom/)

      // Ref-less defects evicting a ref-scoped defect never produce an empty `observed refs: ` string (`recentRefs`),
      // and `recentRefs` keeps the `limit` most recently observed refs in LRU order.
      const refEvictedByRefless = createInspector({
        limit: 1,
        graphs: { version: 1, files: [{ file: 'p.ts', graphs: [g] }] },
      })
      const refEvictedHooks = refEvictedByRefless.hooks('w')
      refEvictedHooks.onDefect({ message: 'd1', ref: 'orphan' })
      refEvictedHooks.onDefect({ message: 'd2 without ref' })
      throws(
        () => refEvictedByRefless.assertGraphsUsed(),
        (err: unknown) =>
          err instanceof Error &&
          err.message ===
            'No running ref matched any graph in inspector graphs (observed refs: orphan; available graph titles: Notes)',
      )

      const recentLru = createInspector({
        limit: 2,
        graphs: { version: 1, files: [{ file: 'p.ts', graphs: [g] }] },
      })
      const recentLruHooks = recentLru.hooks('w')
      recentLruHooks.onDefect({ message: 'd1', ref: 'a' })
      recentLruHooks.onDefect({ message: 'd2', ref: 'b' })
      recentLruHooks.onDefect({ message: 'd3', ref: 'a' })
      recentLruHooks.onDefect({ message: 'd4', ref: 'c' })
      throws(
        () => recentLru.assertGraphsUsed(),
        (err: unknown) =>
          err instanceof Error &&
          err.message ===
            'No running ref matched any graph in inspector graphs (observed refs: a, c; available graph titles: Notes)',
      )

      // Empty GraphJson with files: [{ file, graphs: [] }] is a no-op with 0 observed refs and throws with a defect ref.
      const emptyFilesJson = createInspector({ graphs: { version: 1, files: [{ file: 'empty.ts', graphs: [] }] } })
      emptyFilesJson.assertGraphsUsed()
      emptyFilesJson.hooks('w').onDefect({ message: 'bad', ref: 'orphan' })
      throws(
        () => emptyFilesJson.assertGraphsUsed(),
        (err: unknown) =>
          err instanceof Error &&
          err.message === 'No running ref matched any graph in inspector graphs (observed refs: orphan)',
      )

      // Untitled GraphJson graph renders `(untitled)` instead of a blank title in diagnostics.
      const untitled = graphOf({ title: '', states: ['a'], initials: { '': ['a'] } })
      const untitledJson = createInspector({
        graphs: { version: 1, files: [{ file: 'u.ts', graphs: [untitled, g] }] },
      })
      throws(
        () => untitledJson.assertGraphsUsed(),
        (err: unknown) =>
          err instanceof Error &&
          err.message ===
            'No running ref matched any graph in inspector graphs (no refs observed; available graph titles: (untitled), Notes)',
      )

      // Fallback loop deduplicates (system, ref) pairs across seen/defects and latches matchedAnyGraph on hit.
      let dedupCalls = 0
      const dedupFn = createInspector({
        graphs: (ref, sysName) => {
          dedupCalls++
          return sysName === 'w2' && ref === 'counter' ? gRoot : undefined
        },
      })
      const dedupHooks = dedupFn.hooks('w1')
      dedupHooks.log({
        number: 1,
        status: 'committed',
        handled: [],
        changed: { counter: { fields: ['n'], moved: false, at: '', pending: false, armed: false } },
        sent: [],
      })
      dedupHooks.onDefect({ message: 'd1', ref: 'counter' })
      dedupHooks.onDefect({ message: 'd2', ref: 'counter' })
      throws(() => dedupFn.assertGraphsUsed(), /observed refs: counter/)
      strictEqual(dedupCalls, 1)

      // Second system with same ref hits distinct `(w2, counter)` key, latches matchedAnyGraph, and skips future calls.
      dedupFn.hooks('w2').onDefect({ message: 'd3', ref: 'counter' })
      dedupFn.assertGraphsUsed()
      const callsAfterLatch = dedupCalls
      dedupFn.assertGraphsUsed()
      strictEqual(dedupCalls, callsAfterLatch)

      // Root-only state (at: '') matches on start AND via non-start changed steps (seen fallback).
      const rootStart = createInspector({ graphs: { counter: gRoot } })
      const sysRoot = system({ side: 'window', ...rootStart.hooks('w') })
      sysRoot.start('counter', rootOnly)
      rootStart.assertGraphsUsed()

      let rootNonStartCalls = 0
      const rootNonStart = createInspector({
        graphs: (ref) => {
          rootNonStartCalls++
          return ref === 'counter' ? gRoot : undefined
        },
      })
      rootNonStart.hooks('w').log({
        number: 1,
        status: 'committed',
        handled: [],
        changed: { counter: { fields: ['n'], moved: false, at: '', pending: false, armed: false } },
        sent: [],
      })
      rootNonStart.assertGraphsUsed()
      strictEqual(rootNonStartCalls, 1)
      rootNonStart.assertGraphsUsed()
      strictEqual(rootNonStartCalls, 1)

      // Resolver matched solely via a ref-scoped defect also passes and latches.
      let fnDefectCalls = 0
      const fnDefect = createInspector({
        graphs: (ref) => {
          fnDefectCalls++
          return ref === 'bad' ? g : undefined
        },
      })
      fnDefect.hooks('app').onDefect({ message: 'failed', ref: 'bad' })
      fnDefect.assertGraphsUsed()
      strictEqual(fnDefectCalls, 1)
      fnDefect.assertGraphsUsed()
      strictEqual(fnDefectCalls, 1)

      sys.stop()
      sys2.stop()
      sysJsonA.stop()
      sysJsonB.stop()
      sysEmpty.stop()
      sysApp.stop()
      sysWorker.stop()
      sysEvictR.stop()
      sysOrd.stop()
      sysEvictF.stop()
      sysPostClear.stop()
      sysRoot.stop()
    },
  ],
])
