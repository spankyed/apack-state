// The forms the door writes as the contract's (`door/forms.ts`), as the graph reads them: `entered`, a step on entry
// whose moves are the state's; an `effect`, which runs outside any step and moves nothing; a change that is an edit of
// a draft; a load that asks; what `child` gives, as an address; a name a net says is a peer; and a call that works
// out whom it asks.
//
//   node --test checks/graph/graph-forms.test.mts
import { deepStrictEqual, ok, strictEqual } from 'node:assert'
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
  peers: { shell: { events: never; asks: { PEEK: { answer: number } } } }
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
type KidAsks = { HOW: { answer: number } }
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
  // holds: graph.reaches
  [
    'a call that works out whom it asks asks each target its function may give: a state this one starts, a peer chosen from the data, and a name of the net; one that may give any text is uncertain',
    () => {
      const source = (to: string) => `
import type { Each, State } from '${door}'
type Asks = { SAVE: { args: {}; answer: boolean } }
declare const tab: State<{ data: {} }, never, Asks>
declare const pane: State<{ data: {} }, never, Asks>
type Remote = { events: never; asks: Asks }
type Net = { here: { store: Remote; cache: Remote }; peers: { github: Remote; gitlab: Remote }; views: {} }
type S = {
  data: { open: readonly string[]; remote: 'github' | 'gitlab'; which: 'store' | 'cache'; name: string; pane: boolean }
  starts: { tab: Each<typeof tab>; pane: typeof pane }
  calls: { save: 'each' }
}
export const g = stateIn<Net>({ peers: { github: true, gitlab: true } })<S, { type: 'SAVE'; key: string }>()({
  data: { open: [], remote: 'github', which: 'store', name: '', pane: false },
  starts: (start) => ({ tab: start({ each: 'open', state: tab }), pane: start({ state: pane }) }),
  calls: ({ each }) => ({ save: each(${to}, 'SAVE', { done: () => {} }) }),
  on: { SAVE: ({ key }, { call }) => void call('save', key) },
})`
      const read = (to: string): StateGraph => {
        const [g] = compiled(source(to))
        return g!
      }
      const children = read(`(from) => (from.data.pane ? from.child('pane') : from.child('tab', from.key))`)
      deepStrictEqual(edges(children), ['call child pane SAVE', 'call child tab SAVE'])
      deepStrictEqual(messages(children), [])
      strictEqual(children.complete, true)
      const chosen = read(`(from) => ({ peer: from.data.remote })`)
      deepStrictEqual(edges(chosen), ['call peer github SAVE', 'call peer gitlab SAVE'])
      deepStrictEqual(messages(chosen), [])
      const named = read(`(from) => from.data.which`)
      deepStrictEqual(edges(named), ['call system store SAVE', 'call system cache SAVE'])
      // A state this one starts is its own, and no state of the system the set must hold, nor one wired by its name
      const [other] = compiled(`export const other = state<{}, { type: 'SAVE' }>()({ on: { SAVE: () => undefined } })`)
      const composed = composeGraphs([children, other!], { closed: true, wiring: { app: 'g', tab: other!.title } })
      deepStrictEqual([composed.findings, composed.links], [[], []])
      // What two of its forms give is one target, asked once
      deepStrictEqual(edges(read(`(from) => (from.data.pane ? 'github' : { peer: 'github' as const })`)), [
        'call peer github SAVE',
      ])
      // One that may give any text, which the door refuses in a net, says no target, and that it could not say
      const [unread] = graphsIn(source(`(from) => from.data.name`))
      deepStrictEqual(edges(unread!), ['call system ? SAVE'])
      deepStrictEqual(messages(unread!), ['dynamic target in calls.save (from) => from.data.name'])
      strictEqual(unread!.complete, false)
      // Each signature of a function is read, and what any of them gives is asked
      const overloaded = (gives: string): StateGraph =>
        graphsIn(
          source(`pick`).replace(
            'export const g',
            `declare const pick: { (from: unknown): 'store'; (from: unknown, more: 1): ${gives} }\nexport const g`,
          ),
        )[0]!
      deepStrictEqual(edges(overloaded(`'cache'`)), ['call system store SAVE', 'call system cache SAVE'])
      // A peer that may be text other than a name is not read, though some of what it may be is a name
      const partly = graphsIn(source(`(from) => ({ peer: from.data.name as 'github' | \`x\${string}\` })`))
      deepStrictEqual(edges(partly[0]!), ['call system ? SAVE'])
      // What only looks like a child, carrying a brand of another module's, is not one
      const lookalike = graphsIn(
        source(`() => fake`).replace(
          'export const g',
          `declare const STARTED: unique symbol\ndeclare const fake: { readonly [STARTED]: { readonly name: 'tab' } }\nexport const g`,
        ),
      )
      deepStrictEqual(edges(lookalike[0]!), ['call system ? SAVE'])
      // And one that gives nothing at all says no target
      const nothing = graphsIn(source(`(): never => { throw new Error('no one') }`))
      deepStrictEqual([edges(nothing[0]!), messages(nothing[0]!).length], [['call system ? SAVE'], 1])
    },
  ],
  [
    'unified work, shorthand holds, and key-less two-phase answers produce complete graphs with exact moves and edges',
    () => {
      const [g] = compiled(`
type Net = {
  here: { log: { events: { type: 'LINE' } } }
  peers: { git: { events: { type: 'SYNC' }; asks: { STATUS: { answer: string } } } }
  views: {}
}
type S = { data: { n: number }; states: { idle: {}; working: {}; done: {} }; initial: 'idle' }
type E = { type: 'GO' } | { type: 'TICK' }
type A = { SAVE: { args: { text: string }; answer: number }; PING: { answer: string } }
export const g = stateIn<Net>({ peers: { git: true } })<S, E, A>()({
  data: { n: 0 },
  initial: 'idle',
  on: {
    GO: () => ({ at: 'working' }),
    TICK: () => undefined,
  },
  answers: (answer) => ({
    SAVE: answer({
      prepare: (args) => args.text.length,
      work: async (n, { ask }) => {
        await ask('git', 'STATUS')
        return n
      },
      done: (outcome) => answered(outcome.ok ? outcome.value : 0, { at: 'done' }),
    }),
    PING: answer({
      work: async () => 'pong',
      done: (outcome) => (outcome.ok ? outcome.value : ''),
    }),
  }),
  states: {
    idle: {},
    working: {
      holds: (hold) => ({
        watcher: hold(({ raise, tell }) => {
          raise({ type: 'TICK' })
          tell('log', { type: 'LINE' })
          tell('git', { type: 'SYNC' })
          return () => {}
        }),
      }),
      work: (work) =>
        work({
          cancel: 'settle',
          run: async (data, { ask }) => {
            await ask('git', 'STATUS')
            return data.n
          },
          done: () => ({ at: 'done' }),
        }),
    },
    done: {},
  },
})`)
      strictEqual(g!.complete, true)
      deepStrictEqual(messages(g!), [])
      deepStrictEqual(g!.answers, ['SAVE', 'PING'])
      ok(
        g!.moves.some((m) => m.from === 'working' && m.on === 'work (done)' && m.to.includes('done')),
        'work (done) move to done is read',
      )
      ok(
        g!.moves.some((m) => m.on === 'SAVE (answering)' && m.to.includes('done')),
        'key-less answer done move to done is read',
      )
      ok(edges(g!).includes('tell system log LINE'), 'shorthand hold local tell read')
      ok(edges(g!).includes('tell peer git SYNC'), 'shorthand hold peer tell read')
      ok(edges(g!).includes('ask peer git STATUS'), 'work and key-less answer ask read')
      ok(g!.text.includes('work: settle'), `expected work: settle in graph text, got:\n${g!.text}`)
    },
  ],
])
