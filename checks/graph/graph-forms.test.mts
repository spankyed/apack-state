// The forms the door writes as the contract's (`door/forms.ts`), as the graph reads them: `entered`, a step on entry
// whose moves are the state's; an `effect`, which runs outside any step and moves nothing; a change that is an edit of
// a draft; a load that asks; what `child` gives, as an address; and a name a net says is a peer.
//
//   node --test checks/graph/graph-forms.test.mts
import { deepStrictEqual, strictEqual } from 'node:assert'
import { composeGraphs, type StateGraph } from '../../graph/index.ts'
import { run } from './cases.mts'
import { door, graphsIn, messages, typeErrorsIn } from './graph-helpers.mts'

/** The graphs of a source that compiles: each form is read as the door types it. */
const compiled = (source: string): readonly StateGraph[] => {
  deepStrictEqual(typeErrorsIn(source), [], source)
  return graphsIn(source)
}
/** What each edge of a graph reaches, as a line. */
const edges = (graph: StateGraph): string[] =>
  graph.edges.map((edge) => `${edge.kind} ${edge.targetKind ?? ''} ${edge.target ?? '?'} ${edge.name ?? ''}`.trim())

run([
  // holds: graph.complete-names-every-move
  [
    '`entered` moves and arms as a handler does, once its state is entered, under its own label; one that moves nowhere changes the data only, and a change that is an edit of a draft is read as the change it is, alone or beside where it moves',
    () => {
      const [g] = compiled(`
type S = { data: { n: number }; arms: { soon: 'single' }; states: { idle: {}; next: {}; last: {}; edited: {}; dead: {} } }
export const g = state<S, { type: 'EDIT' } | { type: 'BUMP' }>()({
  data: { n: 0 },
  initial: 'idle',
  arms: ({ single }) => ({ soon: single({ after: 5, expired: () => undefined }) }),
  on: {
    EDIT: () => ({ at: 'edited', data: (draft) => void (draft.n += 1) }),
    BUMP: () => ({ data: (draft) => { draft.n += 1 } }),
  },
  states: {
    idle: { entered: ({ data }) => (data.n > 0 ? { at: 'next' } : undefined) },
    next: { entered: () => ({ at: 'last', data: (draft) => void (draft.n = 0) }) },
    last: {
      entered: ({ arm }) => {
        arm('soon')
        return { data: (draft) => void (draft.n += 1) }
      },
    },
    edited: {},
    dead: {},
  },
})`)
      strictEqual(g!.complete, true)
      deepStrictEqual(g!.moves, [
        { from: 'anywhere', on: 'EDIT', to: ['edited'] },
        { from: 'idle', on: 'entered', to: ['next'] },
        { from: 'next', on: 'entered', to: ['last'] },
      ])
      deepStrictEqual(g!.stays, ['BUMP', 'entered in last'])
      deepStrictEqual(messages(g!), ['dead is never entered'])
      strictEqual(g!.text.includes('  next\n    entered → last\n'), true, g!.text)
    },
  ],
  // holds: graph.reaches
  [
    "an `effect` runs outside any step and moves nothing: what it raises is the state's own, and what it raises the state handles, wherever its handler moves",
    () => {
      const [g] = compiled(`
type S = { states: { watching: {}; seen: {} } }
export const g = state<S, never, {}, { type: 'TICK' }>()({
  initial: 'watching',
  internal: { TICK: () => ({ at: 'seen' }) },
  states: {
    watching: {
      effect: ({ raise, onExit, defer }) => {
        raise({ type: 'TICK' })
        onExit(() => void 0)
        defer(() => void 0)
        return () => void 0
      },
    },
    seen: {
      effect: ({ data: _data }) => () => void 0,
    },
  },
})`)
      strictEqual(g!.complete, true)
      deepStrictEqual(g!.selfEvents, ['TICK'])
      deepStrictEqual(g!.moves, [{ from: 'anywhere', on: 'TICK', to: ['seen'] }])
      deepStrictEqual(messages(g!), [])
    },
  ],
  // holds: graph.reaches
  [
    'whom an `effect` tells is reached, and what it reports is reported, as a handler of its state does',
    () => {
      const [g] = compiled(`
type S = { reports: { type: 'DONE' }; states: { watching: {} } }
export const g = state<S>()({
  initial: 'watching',
  states: {
    watching: {
      effect: ({ tell, report }) => {
        tell('svc', { type: 'PING' })
        report({ type: 'DONE' })
      },
    },
  },
})`)
      strictEqual(g!.complete, true)
      deepStrictEqual(g!.reaches, ["tell 'svc'"])
      deepStrictEqual(g!.reportedEvents, ['DONE'])
      deepStrictEqual(messages(g!), [])
    },
  ],
  // holds: graph.complete-names-every-move
  [
    "a `setup`, which the door refuses, is the contract's, which an `entered` is, and is read as the `entered` it is",
    () => {
      const [g] = graphsIn(`
type S = { states: { a: {}; b: {} } }
export const g = state<S>()({
  initial: 'a',
  states: { a: { setup: () => ({ at: 'b' }) }, b: {} },
})`)
      deepStrictEqual(g!.moves, [{ from: 'a', on: 'entered', to: ['b'] }])
      deepStrictEqual(messages(g!), [])
    },
  ],
  // holds: graph.reaches
  [
    'an `entered` is handed its scope as a handler is: what it arms is armed however the scope is named or typed',
    () => {
      const [g] = compiled(`
type S = { arms: { soon: 'single' }; states: { a: {}; b: {} } }
export const g = state<S>()({
  initial: 'a',
  arms: ({ single }) => ({ soon: single({ after: 5, expired: () => ({ at: 'b' }) }) }),
  states: { a: { entered: (scope: any) => void scope.arm('soon') }, b: {} },
})`)
      strictEqual(g!.complete, true)
      deepStrictEqual(g!.reaches, ["arm 'soon'"])
      deepStrictEqual(g!.moves, [{ from: 'anywhere', on: 'soon (expired)', to: ['b'] }])
      deepStrictEqual(messages(g!), [])
    },
  ],
  // holds: graph.builders-read
  [
    'a load that asks is an ask of whom it names, however often it asks again and however many keys it reads at once, and what its `done` enters is a move',
    () => {
      const [, g] = compiled(`
type Net = {
  here: { files: { events: never; asks: { READ: { args: { path: string }; answer: string } } } }
  peers: { shell: { events: never; asks: { PEEK: { args: undefined; answer: number } } } }
  views: {}
}
export const files = stateIn<Net>({ peers: { shell: true } })<{}, never, Net['here']['files']['asks']>()({
  answers: { READ: () => '' },
})
type S = {
  data: { path: string; ids: readonly string[] }
  loads: { text: 'single'; many: 'each'; peeked: 'single' }
  states: { idle: {}; read: {}; all: {}; peeked: {} }
}
export const g = stateIn<Net>({ peers: { shell: true } })<S>()({
  data: { path: '', ids: [] },
  initial: 'idle',
  loads: (load) => ({
    text: load('files', 'READ', {
      from: ['path'],
      every: 1000,
      args: (data) => ({ path: data.path }),
      done: (ended) => (ended.ok ? { at: 'read' } : undefined),
    }),
    many: load('files', 'READ', {
      each: 'ids',
      every: { ms: 10, first: 'after' },
      concurrency: 2,
      args: (key) => ({ path: key }),
      done: () => ({ at: 'all' }),
    }),
    peeked: load('shell', 'PEEK', { done: (ended) => (ended.ok ? { at: 'peeked' } : undefined) }),
  }),
  states: { idle: {}, read: {}, all: {}, peeked: {} },
})`)
      strictEqual(g!.complete, true)
      deepStrictEqual(g!.moves, [
        { from: 'anywhere', on: 'text (done)', to: ['read'] },
        { from: 'anywhere', on: 'many (done)', to: ['all'] },
        { from: 'anywhere', on: 'peeked (done)', to: ['peeked'] },
      ])
      deepStrictEqual(edges(g!), ['load system files READ', 'load system files READ', 'load peer shell PEEK'])
      deepStrictEqual(g!.loads, [
        'text: files READ, from path',
        'many: files READ, each ids',
        'peeked: shell PEEK, once',
      ])
      deepStrictEqual(messages(g!), [])
    },
  ],
  // holds: graph.reaches
  [
    'what `child` gives is the address of a state this one started: a tell and a forward to it reach that state, and a read of it reaches nothing',
    () => {
      const graphs = compiled(`
import type { Each } from '${door}'
type Kid = { data: {}; given: { id: string } }
type KidAsks = { HOW: { args: undefined; answer: number } }
export const kid = state<Kid, { type: 'INC' }, KidAsks>()({
  data: { id: given },
  on: { INC: () => {} },
  answers: { HOW: () => 1 },
})
type S = {
  data: { ids: readonly string[]; n: number }
  starts: { kids: Each<typeof kid>; one: typeof kid }
}
export const g = state<S, { type: 'GO' }, KidAsks>()({
  data: { ids: [], n: 0 },
  starts: (start) => ({
    kids: start({ each: 'ids', args: (key) => ({ id: key }), state: kid }),
    one: start({ args: () => ({ id: 'one' }), state: kid }),
  }),
  on: {
    GO: (_, { tell, child, read }) => {
      tell(child('kids', 'a'), { type: 'INC' })
      void read(child('one'))
    },
  },
  answers: { HOW: (_, { forward, child }) => forward(child('one')) },
})`)
      const g = graphs[1]!
      deepStrictEqual(g.reaches, ["tell its 'kids'", "forward its 'one'"])
      deepStrictEqual(edges(g), [])
      deepStrictEqual(messages(g), [])
    },
  ],
  // holds: graph.peers-resolve
  [
    'a name a net says is a peer is told and asked as a peer, bare as by `{ peer }`, and composed it reaches the state of its name on the other side',
    () => {
      const graphs = compiled(`
type BackendNet = {
  here: { store: { events: { type: 'PUT' } } }
  peers: { notes: { events: { type: 'NOTIFIED' } }; other: { events: { type: 'X' } } }
  views: {}
}
type WindowNet = { here: {}; peers: { notes: { events: { type: 'SAVE' } } }; views: {} }
export const backend = stateIn<BackendNet>({ peers: { notes: true, other: true } })<{}, { type: 'SAVE' } | { type: 'GO' }>()({
  on: {
    SAVE: () => {},
    GO: (_, { tell }) => {
      tell('notes', { type: 'NOTIFIED' })
      tell({ peer: 'other' }, { type: 'X' })
      tell('store', { type: 'PUT' })
    },
  },
})
export const window = stateIn<WindowNet>({ peers: { notes: true } })<{}, { type: 'NOTIFIED' } | { type: 'CLICK' }>()({
  on: { NOTIFIED: () => {}, CLICK: (_, { tell }) => void tell('notes', { type: 'SAVE' }) },
})`)
      deepStrictEqual(edges(graphs[0]!), ['tell peer notes NOTIFIED', 'tell peer other X', 'tell system store PUT'])
      deepStrictEqual(edges(graphs[1]!), ['tell peer notes SAVE'])
      const composed = composeGraphs(graphs, { wiring: { notes: 'backend', 'surface:notes': 'window' } })
      deepStrictEqual(
        composed.links.map((link) => [link.from, link.to, link.edge.name]),
        [
          ['notes', 'surface:notes', 'NOTIFIED'],
          ['surface:notes', 'notes', 'SAVE'],
        ],
      )
      // A net whose `peers` may be left out names its peers all the same.
      const [optional] = compiled(`
type Net = { here: {}; peers?: { audit: { events: { type: 'LOG' }; asks: {} } }; views: {} }
export const g = stateIn<Net>({ peers: { audit: true } })<{}, { type: 'GO' }>()({
  on: { GO: (_e, { tell }) => { tell('audit', { type: 'LOG' }) } },
})`)
      deepStrictEqual(edges(optional!), ['tell peer audit LOG'])
    },
  ],
])
