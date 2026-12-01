// The inspector's live graph enforcement: what it is given to check against, where a state is after `clear()`, and
// the order a step's violations are said in.
//
//   npx vitest run checks/inspect-enforce-check.mts
import { deepStrictEqual, strictEqual, throws } from 'node:assert'
import { run, system } from './checks.mts'
import { state, type StepLog } from '../src/index.ts'
import type { StateGraph } from '../src/graph.ts'
import { createInspector } from '../src/inspect.ts'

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
/** A committed step of `r`, as a log says it: what moved it, from where to where, in order, and where it was started. */
const stepOf = (number: number, moves: ReadonlyArray<readonly [string, string]>, started?: string[]): StepLog => ({
  number,
  status: 'committed',
  handled: moves.map(([from, at], index) => ({ kind: 'event', ref: 'r', name: `E${index}`, from, at })),
  changed: {
    r: {
      fields: [],
      moved: moves.length > 0,
      at: moves.at(-1)?.[1] ?? started!.at(-1)!,
      pending: false,
      armed: false,
      ...(started ? { started } : {}),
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
    'a placement in a step is said where it falls among the moves of that step, as far as where each move left from tells',
    () => {
      const cases: ReadonlyArray<readonly [string, StepLog[], string[]]> = [
        ['started again after a move', [stepOf(1, [['a', 'b']], ['a', 'a'])], ['start a', 'a->b', 'start a']],
        [
          'started again before a move from there',
          [
            stepOf(
              1,
              [
                ['a', 'b'],
                ['a', 'c'],
              ],
              ['a', 'a'],
            ),
          ],
          ['start a', 'a->b', 'start a', 'a->c'],
        ],
        ['started twice before a move', [stepOf(1, [['c', 'b']], ['a', 'c'])], ['start a', 'start c', 'c->b']],
        [
          'running before, and started again after a move from where the log had not seen it',
          [stepOf(1, [], ['x']), stepOf(2, [['w', 'y']], ['a'])],
          ['start x', 'w->y', 'start a'],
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
    "a state first seen in a step, neither started nor moved in it, is said to be where it is before that step's moves",
    () => {
      const said: string[] = []
      const inspector = createInspector({
        graphs: { q: graphOf({ title: 'Q', initials: { '': ['z'] } }), r: graphOf({ title: 'R', initials: {} }) },
        onUndeclared: (move) => said.push(`${move.ref} ${move.from || '(nowhere)'} -> ${move.to}`),
      })
      const hooks = inspector.hooks('one')
      hooks.log(stepOf(1, [], ['a']))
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
      inspector.hooks('one').log(stepOf(1, [['c', 'b']], ['a', 'c']))
      deepStrictEqual(inspector.coverage()[0]!.visitedStates, ['a', 'b', 'c'])
    },
  ],
])
