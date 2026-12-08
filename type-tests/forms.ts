// The forms the door takes beside the contract's, and what each is refused, each refusal under the
// `@ts-expect-error` that fails the build if it compiles: a step on entry, an effect, what work defers, a change
// written as an edit of a draft, a load that asks, and a state another started, reached by the name and key it was
// started under. Nothing here runs.
import { given } from '../contract/index.ts'
import { state, stateIn, type Each, type State } from '../door/index.ts'
import type { ChildOf, HandleOf, System } from '../runtime/index.ts'
import type { BoundTo } from '../package/vue.ts'

type E = { type: 'GO' } | { type: 'TAKE' }

// ---- A step on entry ----
// holds: door.entered-steps

type Loading = {
  data: { ready: boolean; count: number }
  initial: 'loading'
  states: { loading: {}; shown: { given: { since: number } }; empty: {} }
}
export const entering = [
  state<Loading, E>()({
    data: { ready: false, count: 0 },
    initial: 'loading',
    states: {
      loading: {
        // A state entered moves on from what it was entered with, and changes its fields as it does
        entered: ({ data }) =>
          data.ready ? { at: 'shown', data: { since: data.count } } : { at: 'empty', data: { count: data.count + 1 } },
      },
      shown: { data: { since: given }, entered: ({ data }) => ({ data: (draft) => void (draft.since += data.count) }) },
      empty: {},
    },
  }),
  state<Loading, E>()({
    data: { ready: false, count: 0 },
    initial: 'loading',
    states: {
      // @ts-expect-error a move on entry is to a state the shape has
      loading: { entered: () => ({ at: 'gone' }) },
      shown: { data: { since: given } },
      empty: {},
    },
  }),
  state<Loading, E>()({
    data: { ready: false, count: 0 },
    initial: 'loading',
    states: {
      // @ts-expect-error a move into a state whose fields must be given gives them
      loading: { entered: () => ({ at: 'shown' }) },
      shown: { data: { since: given } },
      empty: {},
    },
  }),
  state<Loading, E>()({
    data: { ready: false, count: 0 },
    initial: 'loading',
    states: {
      // @ts-expect-error setup moves nowhere: a step that moves as its state is entered is `entered`
      loading: { setup: () => ({ at: 'empty' }) },
      shown: { data: { since: given } },
      empty: {},
    },
  }),
]

// ---- An effect ----
// holds: door.effect-held

type Watching = { data: { topic: string; seen: number } }
type Seen = { type: 'SEEN'; n: number }
export const effects = [
  state<Watching, E, {}, Seen>()({
    data: { topic: 't', seen: 0 },
    internal: { SEEN: (event) => ({ data: { seen: event.n } }) },
    effect: ({ data, signal, raise, onExit, defer }) => {
      const topic: string = data.topic
      const aborted: boolean = signal.aborted
      raise({ type: 'SEEN', n: topic.length + Number(aborted) })
      onExit(() => {})
      const takeBack: () => void = defer(() => {})
      takeBack()
      // What lets go of it may finish later
      return async () => {}
    },
  }),
  state<Watching, E, {}, Seen>()({ data: { topic: 't', seen: 0 }, effect: () => undefined }),
  state<Watching, E, {}, Seen>()({
    data: { topic: 't', seen: 0 },
    // @ts-expect-error an effect raises an event of its state's own
    effect: ({ raise }) => void raise({ type: 'NOPE' }),
  }),
  state<Watching, E, {}, Seen>()({
    data: { topic: 't', seen: 0 },
    // @ts-expect-error an effect gives what lets go of it or nothing, and no value
    effect: () => 5,
  }),
  state<Watching, E, {}, Seen>()({
    data: { topic: 't', seen: 0 },
    // @ts-expect-error nor is it a promise: it sets up at once, and what it learns later it raises
    effect: async () => {},
  }),
  state<Watching, E, {}, Seen>()({
    data: { topic: 't', seen: 0 },
    // @ts-expect-error an effect changes no field: what it raises does
    effect: () => ({ data: { seen: 1 } }),
  }),
  state<Watching, E, {}, Seen>()({
    data: { topic: 't', seen: 0 },
    // @ts-expect-error a step has no signal: it is over before anything could abort it
    setup: ({ signal }) => void signal,
  }),
  state<Watching, E, {}, Seen>()({
    data: { topic: 't', seen: 0 },
    on: {
      // @ts-expect-error nor does it defer: what is undone as a state is left is an effect's
      GO: (_event, { defer }) => void defer(() => {}),
    },
  }),
]

// ---- What work defers ----
// holds: door.work-defers

export const deferring = [
  state<Watching, E>()({
    data: { topic: 't', seen: 0 },
    loads: (load) => ({
      seen: load({
        work: (_input: undefined, { defer }) => {
          const takeBack: () => void = defer(() => {})
          takeBack()
          defer(async () => {})
          return 1
        },
        done: (outcome) => (outcome.ok ? { data: { seen: outcome.value } } : undefined),
      }),
    }),
  }),
  state<Watching, E>()({
    data: { topic: 't', seen: 0 },
    loads: (load) => ({
      seen: load({
        // @ts-expect-error what work defers is a function to run as it ends
        work: (_input: undefined, { defer }) => (defer('later'), 1),
        done: () => {},
      }),
    }),
  }),
]

// ---- A change written as an edit of a draft ----
// holds: door.draft-edits

type Picking = {
  data: { items: readonly string[]; picked: string[]; byId: { readonly [id: string]: { status: string } } }
  initial: 'idle'
  states: { idle: {}; open: { data: { since: number } }; asking: { given: { why: string } } }
}
const picking = { items: [], picked: [], byId: {} }
export const drafts = [
  state<Picking, E>()({
    data: picking,
    initial: 'idle',
    states: {
      idle: {
        on: {
          // A draft is written to at any depth, and what it reads is read as a copy, so may be assigned
          TAKE: (_event, { data }) => ({
            data: (draft) => {
              draft.picked.push(...data.items)
              draft.picked = [...data.items]
              const run = draft.byId['a']
              if (run !== undefined) run.status = 'done'
            },
          }),
          // and a move into a state that needs nothing given may edit the fields it moves from
          GO: () => ({ at: 'open', data: (draft) => void draft.picked.pop() }),
        },
      },
      open: { data: { since: 0 } },
      asking: { data: { why: given } },
    },
  }),
  state<Picking, E>()({
    data: picking,
    initial: 'idle',
    states: {
      idle: {
        on: {
          TAKE: (_event, { data }) => ({
            data: (draft) => {
              // @ts-expect-error a draft's field is typed writable, and what is read is not
              draft.picked = data.items
            },
          }),
        },
      },
      open: { data: { since: 0 } },
      asking: { data: { why: given } },
    },
  }),
  state<Picking, E>()({
    data: picking,
    initial: 'idle',
    states: {
      idle: {
        on: {
          // @ts-expect-error an edit gives nothing back: it changes its draft
          TAKE: () => ({ data: (draft) => draft.picked.push('a') }),
        },
      },
      open: { data: { since: 0 } },
      asking: { data: { why: given } },
    },
  }),
  state<Picking, E>()({
    data: picking,
    initial: 'idle',
    states: {
      idle: {
        on: {
          // @ts-expect-error nor is it a promise
          TAKE: () => ({ data: async (draft) => void draft.picked.pop() }),
        },
      },
      open: { data: { since: 0 } },
      asking: { data: { why: given } },
    },
  }),
  state<Picking, E>()({
    data: picking,
    initial: 'idle',
    states: {
      idle: {
        on: {
          TAKE: () => ({
            data: (draft) => {
              // @ts-expect-error what is written into a draft is what its field holds
              draft.picked.push(1)
            },
          }),
        },
      },
      open: { data: { since: 0 } },
      asking: { data: { why: given } },
    },
  }),
  state<Picking, E>()({
    data: picking,
    initial: 'idle',
    states: {
      idle: {
        on: {
          TAKE: () => ({
            data: (draft) => {
              // @ts-expect-error a draft holds the fields of the state handling it, and none of a state it is not in
              draft.since = 1
            },
          }),
        },
      },
      open: { data: { since: 0 } },
      asking: { data: { why: given } },
    },
  }),
  state<Picking, E>()({
    data: picking,
    initial: 'idle',
    states: {
      idle: {
        on: {
          // @ts-expect-error a move into a state whose fields must be given gives them as fields, not as an edit
          TAKE: () => ({ at: 'asking', data: (draft) => void draft.picked.pop() }),
        },
      },
      open: { data: { since: 0 } },
      asking: { data: { why: given } },
    },
  }),
]

// ---- A state another started ----
// holds: door.children-typed

type Ready = { type: 'READY'; id: string }
type KidShape = { data: { n: number }; given: { id: string }; reports: Ready }
type KidEvents = { type: 'INC' }
const kid = state<KidShape, KidEvents, { COUNT: { args: undefined; answer: number } }>()({
  data: { n: 0, id: given },
  answers: { COUNT: (_args, { data }) => data.n },
})
const helper = state<{ data: { tag: string } }, { type: 'POKE' }>()({ data: { tag: '' } })
type ParentShape = {
  data: { ids: readonly string[] }
  initial: 'closed'
  starts: { kids: Each<typeof kid>; one: typeof kid }
  states: { closed: {}; open: { starts: { helper: typeof helper } } }
}
export const children = [
  state<ParentShape, E, {}, Ready>()({
    data: { ids: [] },
    initial: 'closed',
    starts: (start) => ({
      kids: start({ each: (data) => data.ids, args: (_data, key) => ({ id: key }), state: kid }),
      one: start({ args: () => ({ id: 'one' }), state: kid }),
    }),
    on: {
      GO: (_event, { child }) => {
        const many: string = child('kids', 'a')
        const one: string = child('one')
        void [many, one]
      },
    },
    states: {
      closed: {},
      open: {
        starts: (start) => ({ helper: start({ state: helper }) }),
        // A start declared on this state or one above it is reached from here
        on: { TAKE: (_event, { child }) => void [child('helper'), child('kids', 'a'), child('one')] },
      },
    },
  }),
  state<ParentShape, E, {}, Ready>()({
    data: { ids: [] },
    initial: 'closed',
    starts: (start) => ({
      kids: start({ each: (data) => data.ids, args: (_data, key) => ({ id: key }), state: kid }),
      one: start({ args: () => ({ id: 'one' }), state: kid }),
    }),
    on: {
      // @ts-expect-error a state started for each key is reached by its key
      GO: (_event, { child }) => void child('kids'),
    },
    states: { closed: {}, open: { starts: (start) => ({ helper: start({ state: helper }) }) } },
  }),
  state<ParentShape, E, {}, Ready>()({
    data: { ids: [] },
    initial: 'closed',
    starts: (start) => ({
      kids: start({ each: (data) => data.ids, args: (_data, key) => ({ id: key }), state: kid }),
      one: start({ args: () => ({ id: 'one' }), state: kid }),
    }),
    on: {
      // @ts-expect-error a state started once has no key
      GO: (_event, { child }) => void child('one', 'a'),
    },
    states: { closed: {}, open: { starts: (start) => ({ helper: start({ state: helper }) }) } },
  }),
  state<ParentShape, E, {}, Ready>()({
    data: { ids: [] },
    initial: 'closed',
    starts: (start) => ({
      kids: start({ each: (data) => data.ids, args: (_data, key) => ({ id: key }), state: kid }),
      one: start({ args: () => ({ id: 'one' }), state: kid }),
    }),
    on: {
      // @ts-expect-error a name nothing starts
      GO: (_event, { child }) => void child('nobody'),
    },
    states: { closed: {}, open: { starts: (start) => ({ helper: start({ state: helper }) }) } },
  }),
  state<ParentShape, E, {}, Ready>()({
    data: { ids: [] },
    initial: 'closed',
    starts: (start) => ({
      kids: start({ each: (data) => data.ids, args: (_data, key) => ({ id: key }), state: kid }),
      one: start({ args: () => ({ id: 'one' }), state: kid }),
    }),
    on: {
      // @ts-expect-error a start declared on a state inside this one is not reached from here
      GO: (_event, { child }) => void child('helper'),
    },
    states: { closed: {}, open: { starts: (start) => ({ helper: start({ state: helper }) }) } },
  }),
  state<ParentShape, E, {}, Ready>()({
    data: { ids: [] },
    initial: 'closed',
    starts: (start) => ({
      kids: start({ each: (data) => data.ids, args: (_data, key) => ({ id: key }), state: kid }),
      one: start({ args: () => ({ id: 'one' }), state: kid }),
    }),
    states: {
      // @ts-expect-error nor from a state beside it
      closed: { on: { GO: (_event, { child }) => void child('helper') } },
      open: { starts: (start) => ({ helper: start({ state: helper }) }) },
    },
  }),
  // @ts-expect-error a shape that says what a state starts has it define them
  state<ParentShape, E, {}, Ready>()({
    data: { ids: [] },
    initial: 'closed',
    states: { closed: {}, open: { starts: (start) => ({ helper: start({ state: helper }) }) } },
  }),
  state<ParentShape, E, {}, Ready>()({
    data: { ids: [] },
    initial: 'closed',
    starts: (start) => ({
      kids: start({ each: (data) => data.ids, args: (_data, key) => ({ id: key }), state: kid }),
      // @ts-expect-error each of them, as the state the shape says
      one: start({ state: helper }),
    }),
    states: { closed: {}, open: { starts: (start) => ({ helper: start({ state: helper }) }) } },
  }),
  state<ParentShape, E, {}, Ready>()({
    data: { ids: [] },
    initial: 'closed',
    starts: (start) => ({
      // @ts-expect-error one for each key where the shape says so
      kids: start({ args: () => ({ id: 'a' }), state: kid }),
      one: start({ args: () => ({ id: 'one' }), state: kid }),
    }),
    states: { closed: {}, open: { starts: (start) => ({ helper: start({ state: helper }) }) } },
  }),
  state<ParentShape, E, {}, Ready>()({
    data: { ids: [] },
    initial: 'closed',
    starts: (start) => ({
      kids: start({ each: (data) => data.ids, args: (_data, key) => ({ id: key }), state: kid }),
      // @ts-expect-error and one where it does not
      one: start({ each: (data) => data.ids, args: (_data, key) => ({ id: key }), state: kid }),
    }),
    states: { closed: {}, open: { starts: (start) => ({ helper: start({ state: helper }) }) } },
  }),
]

// In a net, the address `child` gives is told and asked as the state it is
type Pack = {
  here: { parent: { events: E } }
  peers: Record<never, never>
  views: Record<never, never>
}
export const netted = [
  stateIn<Pack>()<ParentShape, E, {}, Ready>()({
    data: { ids: [] },
    initial: 'closed',
    starts: (start) => ({
      kids: start({ each: (data) => data.ids, args: (_data, key) => ({ id: key }), state: kid }),
      one: start({ args: () => ({ id: 'one' }), state: kid }),
    }),
    on: {
      GO: (_event, { child, tell }) => {
        tell(child('kids', 'a'), { type: 'INC' })
        // @ts-expect-error an event the state it started does not take
        tell(child('one'), { type: 'POKE' })
      },
    },
    states: { closed: {}, open: { starts: (start) => ({ helper: start({ state: helper }) }) } },
  }),
]

// A system reaches a state another started the same way, by the handle of the one that started it
declare const sys: System
declare const parentHandle: HandleOf<State<ParentShape, E, {}>>
export const fromOutside = [
  sys.read(sys.child(parentHandle, 'kids', 'a'))?.data.n satisfies number | undefined,
  sys.send(sys.child(parentHandle, 'one'), { type: 'INC' }),
  // @ts-expect-error a state started for each key is reached by its key
  sys.child(parentHandle, 'kids'),
  // @ts-expect-error a name the state does not start
  sys.child(parentHandle, 'nobody'),
  // @ts-expect-error an event the state it started does not take
  sys.send(sys.child(parentHandle, 'one'), { type: 'POKE' }),
]

// What reaches the states another started, and what a window is given of a state, are types of their own
// holds: door.package-types
declare const childOf: ChildOf<ParentShape>
declare const bound: BoundTo<typeof kid>
export const named = [
  childOf('kids', 'a'),
  // @ts-expect-error a state started once has no key
  childOf('one', 'a'),
  bound.send({ type: 'INC' }),
  bound.state.value.data.n satisfies number,
  // @ts-expect-error an event the state does not take
  bound.send({ type: 'POKE' }),
]

// ---- A load that asks, and a name told the same whether it is a state of the system or a peer of it ----
// holds: door.load-asks
// holds: door.names-one-way

type Files = {
  here: {
    files: {
      events: never
      asks: {
        READ: { args: { path: string }; answer: string; refuses: 'missing'; progress: { read: number } }
        LIST: { args: undefined; answer: readonly string[] }
      }
    }
    log: { events: { type: 'LINE'; line: string } }
  }
  peers: {
    shell: { events: { type: 'OPENED'; path: string } }
    brain: { events: never; asks: { SURFACE: { args: { surface: string }; answer: { rows: number } } } }
  }
  views: Record<never, never>
}
type Reader = { data: { path: string; text: string; rows: number; read: number } }
const peers = { shell: true, brain: true } as const
const reader = stateIn<Files>({ resolve: (name) => `pack/${name}`, peers })<
  Reader,
  E,
  { OPEN: { args: undefined; answer: string } }
>()
const text = { path: '', text: '', rows: 0, read: 0 }
export const asking = [
  reader({
    data: text,
    loads: (load) => ({
      text: load('files', 'READ', {
        from: ['path'],
        args: (data) => ({ path: data.path }),
        progress: (update, { data }) => ({ data: { read: data.read + update.read } }),
        done: (ended, { tell }) => {
          if (ended.ok) {
            const read: string = ended.value
            tell('shell', { type: 'OPENED', path: read })
            return { data: { text: read } }
          }
          const kind: 'missing' | 'failed' | 'unavailable' | 'gone' | 'lost' | 'abandoned' | 'unconfirmed' =
            ended.failure.kind
          return void kind
        },
      }),
      // An ask that takes nothing is asked with nothing
      list: load('files', 'LIST', { done: () => {} }),
      rows: load('brain', 'SURFACE', {
        args: () => ({ surface: 'notes' }),
        done: (ended) => (ended.ok ? { data: { rows: ended.value.rows } } : undefined),
      }),
      asPeer: load({ peer: 'brain' }, 'SURFACE', { args: () => ({ surface: 'notes' }), done: () => {} }),
    }),
    setup: ({ tell }) => void [tell('shell', { type: 'OPENED', path: '' }), tell('log', { type: 'LINE', line: '' })],
    answers: (answer) => ({
      OPEN: answer('OPEN', {
        prepare: (_args, { tell, data }) => (tell('shell', { type: 'OPENED', path: data.path }), data.path),
        work: (path: string) => path,
        done: (outcome, { tell }) => (tell('shell', { type: 'OPENED', path: '' }), outcome.ok ? outcome.value : ''),
      }),
    }),
  }),
  reader({
    data: text,
    // @ts-expect-error a name the net does not have
    loads: (load) => ({ text: load('nobody', 'READ', { args: () => ({ path: '' }), done: () => {} }) }),
  }),
  reader({
    data: text,
    // @ts-expect-error an ask that state does not answer
    loads: (load) => ({ text: load('files', 'WRITE', { args: () => ({ path: '' }), done: () => {} }) }),
  }),
  reader({
    data: text,
    // @ts-expect-error a state that answers nothing
    loads: (load) => ({ text: load('log', 'READ', { args: () => ({ path: '' }), done: () => {} }) }),
  }),
  reader({
    data: text,
    // @ts-expect-error what it asks with is the ask's arguments
    loads: (load) => ({ text: load('files', 'READ', { args: () => ({ path: 1 }), done: () => {} }) }),
  }),
  reader({
    data: text,
    // @ts-expect-error and an ask that takes something is asked with it
    loads: (load) => ({ text: load('files', 'READ', { done: () => {} }) }),
  }),
  reader({
    data: text,
    loads: (load) => ({
      // @ts-expect-error what done is handed is the ask's answer
      text: load('files', 'READ', {
        args: () => ({ path: '' }),
        done: (ended) => (ended.ok ? { data: { rows: ended.value } } : undefined),
      }),
    }),
  }),
  reader({
    data: text,
    loads: (load) => ({
      text: load('files', 'READ', {
        args: () => ({ path: '' }),
        // @ts-expect-error read only once it is known to be one
        done: (ended) => ({ data: { text: ended.value } }),
      }),
    }),
  }),
  reader({
    data: text,
    loads: (load) => ({
      // @ts-expect-error what progress is handed is what the ask says its answer reports
      text: load('files', 'READ', {
        args: () => ({ path: '' }),
        progress: (update) => ({ data: { read: update } }),
        done: () => {},
      }),
    }),
  }),
  reader({
    data: text,
    // @ts-expect-error a peer's ask is what the peer declares
    loads: (load) => ({ rows: load('brain', 'SURFACE', { args: () => ({ page: 1 }), done: () => {} }) }),
  }),
  reader({
    data: text,
    // @ts-expect-error a peer told by its name is told what it takes
    setup: ({ tell }) => void tell('shell', { type: 'OPENED' }),
  }),
  reader({
    data: text,
    answers: (answer) => ({
      OPEN: answer('OPEN', {
        // @ts-expect-error in an answer's prepare as anywhere
        prepare: (_args, { tell }) => (tell('shell', { type: 'CLOSED' }), ''),
        work: (path: string) => path,
        done: () => '',
      }),
    }),
  }),
  reader({
    data: text,
    answers: (answer) => ({
      OPEN: answer('OPEN', {
        work: () => '',
        // @ts-expect-error and in its done
        done: (_outcome, { tell }) => (tell('brain', { type: 'OPENED', path: '' }), ''),
      }),
    }),
  }),
]

// What a definition says it can reach names each peer of its net, and no other name
type Overlap = {
  here: { shell: { events: never } }
  peers: { shell: { events: never } }
  views: Record<never, never>
}
export const options: readonly unknown[] = [
  stateIn<Files>({ peers: { shell: true, brain: true } }),
  // @ts-expect-error a peer of the net left out is a name that would be told as a state of this system
  stateIn<Files>({ peers: { shell: true } }),
  // @ts-expect-error a name that is no peer of the net
  stateIn<Files>({ peers: { shell: true, brain: true, other: true } }),
  // @ts-expect-error a net with peers is given them
  stateIn<Files>(),
  stateIn<Pack>(),
  // @ts-expect-error a name that is both a state of the system and a peer of it is neither
  stateIn<Overlap>({ peers: { shell: true } }),
]
