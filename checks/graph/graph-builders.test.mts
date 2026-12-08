// The table builders (answers, holds, write, run, starts, follows, loads) in each way one can be written: what the
// analyser reads of each way it can follow is what it reads of the arrow that is its table, and each way it cannot
// follow leaves the graph incomplete and says which builder it could not read.
//
//   node --test checks/graph/graph-builders.test.mts
import { deepStrictEqual, ok, strictEqual } from 'node:assert'
import type { StateGraph } from '../../graph/index.ts'
import { run } from './cases.mts'
import { door, graphsIn, messages } from './graph-helpers.mts'

/** Each builder, by the name of its parameter and what it makes: a table for most, a call for `write` and `run`. */
const BUILDERS = {
  answers: {
    param: 'answer',
    made: `{ NOW: () => answered(1, { at: 'done' }), LATER: answer('LATER', { work: async () => 1, done: () => answered(1, { at: 'far' }) }) }`,
  },
  holds: {
    param: 'hold',
    made: `{ lock: hold({ acquire: () => 1, release: () => undefined, acquired: () => ({ at: 'done' }), failed: () => ({ at: 'far' }) }) }`,
  },
  write: {
    param: 'write',
    made: `write({ work: async () => 1, done: (outcome) => (outcome.ok ? { at: 'done' } : { at: 'far' }) })`,
  },
  run: {
    param: 'run',
    made: `run({ work: async () => 1, done: (outcome) => (outcome.ok ? { at: 'done' } : { at: 'far' }) })`,
  },
  starts: { param: 'start', made: `{ kid: start({ state: child }) }` },
  follows: {
    param: 'follow',
    made: `{ docs: follow({ feature: 'docs', view: 'all', updated: () => ({ at: 'done' }) }) }`,
  },
  loads: {
    param: 'load',
    made: `{ got: load({ work: async () => 1, progress: (_: string) => ({ at: 'far' }), done: () => ({ at: 'done' }) }) }`,
  },
} as const
type Kind = keyof typeof BUILDERS

/** The ways a builder is written that are read as the arrow that is its table is. */
const FOLLOWED: Record<string, (kind: Kind, param: string, made: string) => string> = {
  'an arrow with a body': (kind, param, made) => `${kind}: (${param}) => { return ${made} }`,
  'an arrow with a body that declares what it makes with': (kind, param, made) =>
    `${kind}: (${param}) => {\n const unused = 1\n void unused\n return ${made} }`,
  'a method': (kind, param, made) => `${kind}(${param}) { return ${made} }`,
  'a function': (kind, param, made) => `${kind}: function (${param}) { return ${made} }`,
  'a method that returns in two places': (kind, param, made) =>
    `${kind}(${param}) {\n if (early) return ${made}\n return ${made} }`,
  'a method with a function of its own that names its own this': (kind, param, made) =>
    `${kind}(${param}) {\n function own(this: unknown): unknown { return this }\n void own\n return ${made} }`,
  'a method whose returns in functions of its own are not its own': (kind, param, made) =>
    `${kind}(${param}) {\n const other = () => { return 1 }\n void other\n return ${made} }`,
}
/** The ways a builder is written that are not read: each may make something no table written out says. */
const UNFOLLOWED: Record<string, (kind: Kind, param: string, made: string) => string> = {
  'a method that names this': (kind, param, made) => `${kind}(${param}) {\n void this\n return ${made} }`,
  'a method with an arrow of its own that names this': (kind, param, made) =>
    `${kind}(${param}) {\n const self = () => this\n void self\n return ${made} }`,
  'a function that names this': (kind, param, made) =>
    `${kind}: function (this: unknown, ${param}) {\n void this\n return ${made} }`,
  'an async arrow': (kind, param, made) => `${kind}: async (${param}) => ${made}`,
  'a generator': (kind, param, made) => `${kind}: function* (${param}) { return ${made} }`,
  'a body that returns a name': (kind, param, made) =>
    `${kind}: (${param}) => {\n const made = ${made}\n return made }`,
  'a body with a return of no value': (kind, param, made) =>
    `${kind}: (${param}) => {\n if (early) return\n return ${made} }`,
  'a body with no return': (kind, param, made) => `${kind}: (${param}) => {\n void ${made} }`,
}

const source = (written: string): string => `
import { answered, stateIn } from '${door}'
import { child } from './child.ts'
type Asks = { NOW: { args: {}; answer: number }; LATER: { args: {}; answer: number } }
type Net = {
  here: { svc: { events: never; asks: Asks } }
  peers: {}
  views: { docs: { all: { args: undefined; rows: string } } }
}
const early: boolean = new Date(0).getTime() === 0
type Built = { states: { idle: {}; done: {}; far: {} } }
export const built = stateIn<Net>()<Built, never, Asks>()({
  initial: 'idle',
  states: {
    idle: {
      ${written},
    },
    done: {},
    far: {},
  },
})
`
const CHILD = {
  'child.ts': `import { state } from '${door}'\nexport const child = state<{ states: { x: {} } }>()({ initial: 'x', states: { x: {} } })\n`,
}
const graphOf = (written: string): StateGraph => {
  const graphs = graphsIn(source(written), CHILD)
  strictEqual(graphs.length, 1, graphs.map((each) => each.title).join(', '))
  return graphs[0]!
}
/**
 * What a graph says, without where it says it: a builder written another way is written in another place, and one
 * that returns in two places has an edge at each.
 */
const said = (graph: StateGraph): unknown => {
  const placeless = JSON.parse(
    JSON.stringify(graph, (key, value: unknown) =>
      key === 'location' || key === 'file' || key === 'line' || key === 'column' ? undefined : value,
    ),
  ) as StateGraph
  return { ...placeless, edges: [...new Set(placeless.edges?.map((edge) => JSON.stringify(edge)))] }
}
const arrow = (kind: Kind): string => `${kind}: (${BUILDERS[kind].param}) => (${BUILDERS[kind].made})`

run([
  [
    'the arrow that is its table is read whole, moves and all',
    () => {
      for (const kind of Object.keys(BUILDERS) as Kind[]) {
        const graph = graphOf(arrow(kind))
        strictEqual(graph.complete, true, `${kind}: ${messages(graph).join('; ')}`)
        if (kind === 'starts') deepStrictEqual(graph.starts, ['kid in idle'], kind)
        else
          ok(
            graph.moves.some((move) => move.from === 'idle' && move.to.includes('done')),
            `${kind}: ${JSON.stringify(graph.moves)}`,
          )
      }
    },
  ],
  // holds: graph.builders-read
  ...Object.entries(FOLLOWED).map(([form, write]): [string, () => void] => [
    `a builder written as ${form} is read as the arrow that is its table is`,
    () => {
      for (const kind of Object.keys(BUILDERS) as Kind[]) {
        const { param, made } = BUILDERS[kind]
        deepStrictEqual(said(graphOf(write(kind, param, made))), said(graphOf(arrow(kind))), kind)
      }
    },
  ]),
  // holds: graph.builders-read
  [
    'a builder that returns other tables in other places declares what each of them does',
    () => {
      const loaded = (entry: string, to: string): string =>
        `{ ${entry}: load({ work: async () => 1, done: () => ({ at: '${to}' }) }) }`
      const graph = graphOf(
        `loads(load) {\n if (early) return ${loaded('got', 'done')}\n return ${loaded('other', 'far')} }`,
      )
      strictEqual(graph.complete, true, messages(graph).join('; '))
      deepStrictEqual(graph.loads, ['got in idle: work, once', 'other in idle: work, once'])
      deepStrictEqual(
        graph.moves.map(({ on, to }) => `${on} → ${to.join(' | ')}`),
        ['got (done) → done', 'other (done) → far'],
      )
      const held = (to: string): string =>
        `{ lock: hold({ acquire: () => 1, release: () => undefined, acquired: () => ({ at: '${to}' }) }) }`
      const both = graphOf(`holds: (hold) => {\n if (early) return ${held('done')}\n return ${held('far')} }`)
      strictEqual(both.complete, true, messages(both).join('; '))
      deepStrictEqual(
        both.moves.map(({ on, to }) => `${on} → ${to.join(' | ')}`),
        ['lock (acquired) → done | far'],
      )
    },
  ],
  // holds: graph.builders-read
  ...Object.entries(UNFOLLOWED).map(([form, write]): [string, () => void] => [
    `a builder written as ${form} is not read, and the graph says so`,
    () => {
      for (const kind of Object.keys(BUILDERS) as Kind[]) {
        const { param, made } = BUILDERS[kind]
        const graph = graphOf(write(kind, param, made))
        strictEqual(graph.complete, false, kind)
        ok(
          graph.findings.some(
            (each) => each.kind === 'uncertain' && each.message.includes(`could not statically read ${kind}`),
          ),
          `${kind}: ${messages(graph).join('; ')}`,
        )
      }
    },
  ]),
])
