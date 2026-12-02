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
  reaches: [],
  findings: [],
  complete: true,
  text: 'Graph',
  ...overrides,
})

/** Arms `u` on `U` and `v` on `V`, as the timers it declares. */
const timed = state<{ arms: { u: 'single'; v: 'single' }; states: { a: {} } }, { type: 'U' } | { type: 'V' }>()({
  initial: 'a',
  arms: ({ single }) => ({ u: single({ after: 5 }), v: single({ after: 5 }) }),
  on: {
    U: (_, { arm }) => {
      arm('u')
    },
    V: (_, { arm }) => {
      arm('v')
    },
  },
  states: { a: {} },
})
/** What the graph tool reads of `timed` where nothing it reads arms `v`. */
const timedGraph = graphOf({
  title: 'Timed',
  states: ['a'],
  initials: { '': ['a'] },
  stays: ['U', 'V'],
  arms: ['u: 5ms, one at a time'],
})
/** `timed` run under an inspector given `timedGraph`, sent `send`, and what it and a guard on it said. */
const armedUnder = (send: ReadonlyArray<'U' | 'V'>) => {
  const said: Array<{ from: string; on: string; to: string }> = []
  const inspector = createInspector({
    graphs: { t: timedGraph },
    onUndeclared: (one) => void said.push({ from: one.from, on: one.on, to: one.to }),
  })
  const guard = defectGuard(inspector)
  const sys = system({ side: 'backend', clock: { now: () => 0, after: () => () => {} }, ...inspector.hooks('one') })
  const h = sys.start('t', timed)
  for (const type of send) sys.send(h, { type })
  sys.stop()
  return { said, defects: inspector.defects.map((d) => d.message), guard }
}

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
      listen: ({ raise }) => {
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
const placements = (): { hooks: ReturnType<ReturnType<typeof createInspector>['hooks']>; said: string[] } => {
  const said: string[] = []
  const graph = graphOf({ title: 'R', states: ['a', 'b', 'c', 'w', 'x', 'y'], initials: { '': ['z'] } })
  const inspector = createInspector({
    graphs: { r: graph },
    onUndeclared: (move) => said.push(move.on === '(start)' ? `start ${move.to}` : `${move.from}->${move.to}`),
  })
  return { hooks: inspector.hooks('one'), said }
}
/**
 * A committed step of `r`, as a log says it: what moved it, from where to where, in order, and where it was started,
 * each after how many of those moves.
 */
const stepOf = (
  number: number,
  moves: ReadonlyArray<readonly [string, string]>,
  started?: ReadonlyArray<readonly [string, number]>,
  at?: string,
): StepLog => ({
  number,
  status: 'committed',
  handled: moves.map(([from, to], index) => ({ kind: 'event', ref: 'r', name: `E${index}`, from, at: to })),
  changed: {
    r: {
      fields: [],
      moved: moves.length > 0,
      at: at ?? moves.at(-1)?.[1] ?? started!.at(-1)![0],
      pending: false,
      armed: false,
      ...(started ? { started: started.map(([placed, after]) => ({ at: placed, after })) } : {}),
    },
  },
  sent: [],
})

/** What `apack-state-graph --json` prints, parsed: graphs by file, not by the ref a state runs under. */
const envelope = { version: 1, files: [{ file: '/states.mts', graphs: [moverGraph] }] }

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
      for (const bad of [42, true, null, 'abc'] as const) {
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
        ['states', { states: [1] }],
        ['initials', { initials: { '': 'a' } }],
        ['initials', { initials: [] }],
        ['moves', { moves: [{ from: 'idle', on: 'GO', to: 'busy' }] }],
        ['moves', { moves: [{ from: 'idle', to: ['busy'] }] }],
        ['moves', { moves: [{ from: 1, on: 'GO', to: ['busy'] }] }],
        ['unknown', { unknown: [{ on: 'GO' }] }],
        ['unknown', { unknown: [{ from: 'idle', on: 1 }] }],
        ['unknown', { unknown: {} }],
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
      // What it does not read is not asked of it.
      createInspector({ graphs: { good: { ...moverGraph, initials: { '': 'any' }, text: undefined } as never } })
    },
  ],
  [
    "the graph tool's --json output given as graphs is refused, saying to key its graphs by ref, and keyed so it is checked",
    () => {
      throws(() => createInspector({ graphs: envelope as never }), {
        name: 'TypeError',
        message: /--json.*\bref\b/s,
      })
      const said: string[] = []
      const keyed = Object.fromEntries(envelope.files.flatMap((each) => each.graphs.map((graph) => ['mover', graph])))
      const inspector = createInspector({
        graphs: keyed,
        onUndeclared: (move) => said.push(`${move.from} -> ${move.to} on ${move.on}`),
      })
      const sys = system({ side: 'backend', ...inspector.hooks('one') })
      const handle = sys.start('mover', mover)
      sys.send(handle, { type: 'GO' })
      sys.send(handle, { type: 'GO' })
      sys.stop()
      deepStrictEqual(said, ['busy -> busy on GO'])
      // The step it was made in is kept, with what it was.
      deepStrictEqual(
        inspector.steps.flatMap((step) => step.defects.map((defect) => [step.log.number, defect.message])),
        [[3, 'Undeclared move on mover (Mover): busy -> busy on GO']],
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
          { kind: 'event', ref: 'y', name: 'E1', from: 'a', at: 'b' },
        ],
        changed: {
          x: { ...still, moved: true, at: 'a', started: [{ at: 'a', after: 2 }] },
          y: { ...still, moved: true, at: 'b', started: [{ at: 'a', after: 1 }] },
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
        handled: [{ kind: 'event', ref: 'r', name: 'E0', at: 'c' }],
        changed: {
          r: { fields: [], moved: true, at: 'c', pending: false, armed: false, started: [{ at: 'b', after: 0 }] },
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
    'a graph whose arms are not a list of timers is refused where it is given',
    () => {
      throws(
        () => createInspector({ graphs: { t: { ...timedGraph, arms: undefined as never } } }),
        /arms are not a list of timers/,
      )
    },
  ],
])
