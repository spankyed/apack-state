// What a state does as it is left, and where an answer that awaits work goes once that work settles: an `exit`, and
// what a handler gives `onExit`, reach whom they tell and arm nothing, since setting a timer there is refused; and an
// answer's `awaits` moves where its `then` and its `failed` move, however the answer is written.
//
//   node --test checks/graph/graph-leaving-awaiting.test.mts
import { deepStrictEqual, ok, strictEqual } from 'node:assert'
import type { StateGraph } from '../../graph/index.ts'
import { run } from './cases.mts'
import { dead, graphsIn, messages, typeErrorsIn } from './graph-helpers.mts'

const leaving = `
type Net = {
  here: { svc: { events: { type: 'PING' }; asks: {} } }
  peers: { audit: { events: { type: 'LOG' } } }
  views: {}
}
type Shape = { arms: { late: 'single'; later: 'single' }; states: { a: {}; b: {} } }
export const left = stateIn<Net>({ peers: { audit: true } })<Shape, { type: 'GO' }>()({
  initial: 'a',
  arms: ({ single }) => ({ late: single({ after: 5, expired: () => {} }), later: single({ after: 5, expired: () => {} }) }),
  states: {
    a: {
      exit: ({ tell, arm }) => {
        tell({ peer: 'audit' }, { type: 'LOG' })
        arm('late')
        return undefined
      },
      on: {
        GO: (_, { onExit }) => {
          onExit(({ tell, arm }) => {
            tell('svc', { type: 'PING' })
            arm('later')
            return undefined
          })
          return { at: 'b' }
        },
      },
    },
    b: {},
  },
})
`

const awaitingOf = (answers: string): string => `
type Asks = { X: { args: {}; answer: string }; L: { args: {}; answer: string } }
type Net = { here: { svc: { events: never; asks: Asks } }; peers: {}; views: {} }
const early: boolean = new Date(0).getTime() === 0
type Shape = { states: { idle: {}; x: {}; y: {}; z: {} } }
export const asked = stateIn<Net>()<Shape, never, Asks>()({
  initial: 'idle',
  ${answers},
  states: { idle: {}, x: {}, y: {}, z: {} },
})
`
/** The graph of the last state a source declares, which compiles. */
const only = (source: string): StateGraph => {
  deepStrictEqual(typeErrorsIn(source), [], source)
  const graphs = graphsIn(source)
  ok(graphs.length, source)
  return graphs.at(-1)!
}
const movesOf = (graph: StateGraph): string[] =>
  graph.moves.map(({ on, to }) => `${on} → ${[...to].sort().join(' | ')}`)

run([
  // holds: graph.reaches
  // holds: graph.dead-is-said
  [
    'an exit, and what a handler gives onExit, reach whom they tell and arm nothing',
    () => {
      const graph = only(leaving)
      strictEqual(graph.complete, true, messages(graph).join('; '))
      ok(graph.reaches.includes("tell { peer: 'audit' }"), graph.reaches.join(', '))
      ok(graph.reaches.includes("tell 'svc'"), graph.reaches.join(', '))
      deepStrictEqual(
        (graph.edges ?? [])
          .filter((edge) => edge.kind === 'tell')
          .map((edge) => `${edge.target} from ${edge.fromState}`),
        ['audit from a', 'svc from a'],
      )
      deepStrictEqual(dead(messages(graph)).sort(), ['nothing arms late', 'nothing arms later'])
    },
  ],
  // holds: graph.complete-names-every-move
  [
    'an answer that awaits work moves where what runs once it settles moves, however the answer is written',
    () => {
      const programs: ReadonlyArray<readonly [string, readonly string[]]> = [
        [
          `answers: {
    X: (_, { awaits }) =>
      awaits(
        async () => 1,
        (value) => answered(\`\${value}\`, { at: 'x' }),
        () => answered('failed', { at: 'y' }),
      ),
  }`,
          ['X (answering) → x | y'],
        ],
        [
          `answers: {
    X: (_, { awaits }) => answered(awaits(async () => 'one', () => answered('two', { at: 'x' } as const)), { at: 'y' }),
  }`,
          ['X (answering) → x | y'],
        ],
        [
          `answers: {
    X: (_, { awaits }) =>
      awaits(
        async () => 1,
        (_value, { awaits: more }) => more(async () => 'two', () => answered('three', { at: 'z' } as const)),
      ),
  }`,
          ['X (answering) → z'],
        ],
        [
          `answers: (answer) => ({
    L: answer('L', {
      work: async () => 1,
      done: (_outcome, { awaits }) => awaits(async () => 'more', () => answered('done', { at: 'z' } as const)),
    }),
  })`,
          ['L (answering) → z'],
        ],
        [
          `answers: {
    X: (_, { awaits }) => {
      const settled = (value: number) => answered(\`\${value}\`, { at: 'y' } as const)
      return awaits(async () => 1, settled)
    },
  }`,
          ['X (answering) → y'],
        ],
        [`answers: { X: (_, { forward }) => forward('svc') }`, []],
      ]
      for (const [answers, moves] of programs) {
        const graph = only(awaitingOf(answers))
        strictEqual(graph.complete, true, `${answers}: ${messages(graph).join('; ')}`)
        deepStrictEqual(movesOf(graph), moves, answers)
      }
    },
  ],
  // holds: graph.complete-names-every-move
  // holds: graph.unread-is-said
  [
    'an answer that awaits work whose then and failed are not written where it is returned is not read',
    () => {
      const graph = only(
        awaitingOf(`answers: {
    X: (_, { awaits }) => {
      let waiting = awaits(async () => 1, () => answered('one', { at: 'x' }))
      if (early) waiting = awaits(async () => 2, () => answered('two', { at: 'y' }))
      return waiting
    },
  }`),
      )
      strictEqual(graph.complete, false)
      ok(
        graph.findings.some(
          (each) =>
            each.kind === 'uncertain' && each.message.includes('awaits work whose then and failed are not written'),
        ),
        messages(graph).join('; '),
      )
    },
  ],
  // holds: graph.reaches
  [
    'a forward asks whom it is given the ask it answers, a state, a peer or a child',
    () => {
      const graph = only(`
type Ask = { args: {}; answer: string }
type Net = {
  here: { svc: { events: never; asks: { X: Ask } } }
  peers: { far: { events: never; asks: { Y: Ask; W: Ask } } }
  views: {}
}
const inNet = stateIn<Net>({ peers: { far: true } })
const kid = inNet<{}, never, { Z: Ask }>()({ answers: { Z: () => 'kid' } })
export const asked = inNet<{}, never, { X: Ask; Y: Ask; Z: Ask; W: Ask }>()({
  starts: (start) => ({ kid: start({ state: kid }) }),
  answers: {
    X: (_, { forward }) => forward('svc'),
    Y: (_, { forward }) => forward({ peer: 'far' }),
    Z: (_, { forward, child }) => forward(child('kid')),
    W: (_, { forward }) => forward('far'),
  },
})
`)
      strictEqual(graph.complete, true, messages(graph).join('; '))
      deepStrictEqual(
        graph.reaches.filter((each) => each.startsWith('forward')),
        ["forward 'svc'", "forward { peer: 'far' }", "forward its 'kid'", "forward 'far'"],
      )
      deepStrictEqual(
        (graph.edges ?? [])
          .filter((edge) => edge.kind === 'ask')
          .map((edge) => `${edge.name} → ${edge.target} (${edge.targetKind})`),
        ['X → svc (system)', 'Y → far (peer)', 'W → far (peer)'],
      )
    },
  ],
])
