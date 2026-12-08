// The forms the door takes beside the contract's, and what each is refused, each refusal under the
// `@ts-expect-error` that fails the build if it compiles: a step on entry, an effect, what work defers, a change
// written as an edit of a draft, a load that asks, and a state another started, reached by the name and key it was
// started under. Nothing here runs.
import { given } from '../contract/index.ts'
import { state, stateIn, type Each, type Started, type State, type Typed } from '../door/index.ts'
import type { Refused } from '../door/shadow.ts'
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
      // @ts-expect-error a state has no setup: what it does as it is entered is its `entered`
      loading: { setup: () => undefined },
      shown: { data: { since: given } },
      empty: {},
    },
  }),
  state<Loading, E>()({
    data: { ready: false, count: 0 },
    initial: 'loading',
    states: {
      // @ts-expect-error an entered gives no function: what is undone as the state is left is its effect's
      loading: { entered: () => () => {} },
      shown: { data: { since: given } },
      empty: {},
    },
  }),
  state<Loading, E>()({
    data: { ready: false, count: 0 },
    initial: 'loading',
    states: {
      // @ts-expect-error nor where it gives one on one path alone
      loading: { entered: ({ data }) => (data.ready ? undefined : () => {}) },
      shown: { data: { since: given } },
      empty: {},
    },
  }),
  stateIn<{ here: {}; peers: {}; views: Record<never, never> }>()<{ data: { n: number } }>()({
    data: { n: 0 },
    // @ts-expect-error nor in a net
    entered: () => () => {},
  }),
]
// Where what it gives is `any`, the compiler cannot tell, and it is refused as the step runs
declare const unread: any
export const enteringUnread = state<Loading, E>()({
  data: { ready: false, count: 0 },
  initial: 'loading',
  states: {
    loading: { entered: () => unread },
    shown: { data: { since: given } },
    empty: {},
  },
})
// holds: door.entered-steps
// Each refusal says why, as what the compiler says of it
type Refusal<T> = T extends Refused<infer W> ? W : 'none'
const watching = state<{ data: { n: number } }, E>()
type SetupRefused = Refusal<NonNullable<Typed<Loading, '', Loading, E, {}, never>['setup']>>
type EnteredRefused = Refusal<
  Parameters<typeof watching<{ data: { n: number }; entered: () => () => void }>>[0]['entered']
>
export const enteringSaid = [
  (): SetupRefused =>
    'a state has no setup: what it does as it is entered is its entered, and what it holds outside its effect',
  (): EnteredRefused => 'an entered gives no function: what is undone as the state is left is given by its effect',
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
    // @ts-expect-error what is undone is a function
    effect: ({ onExit }) => void onExit(1),
  }),
  state<Watching, E, {}, Seen>()({
    data: { topic: 't', seen: 0 },
    // @ts-expect-error an effect changes no field: what it raises does
    effect: () => ({ data: { seen: 1 } }),
  }),
  state<Watching, E, {}, Seen>()({
    data: { topic: 't', seen: 0 },
    // @ts-expect-error a step has no signal: it is over before anything could abort it
    entered: ({ signal }) => void signal,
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
        // Work reports what its outcome cannot carry
        work: (_input: undefined, { defer, defect }) => {
          defer(() => defect(new Error('could not unlock')))
          return 1
        },
        done: () => {},
      }),
    }),
  }),
  state<Watching, E>()({
    data: { topic: 't', seen: 0 },
    on: {
      // @ts-expect-error a step has no defect: what goes wrong in it fails it
      GO: (_event, { defect }) => void defect(new Error('no')),
    },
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
type Counting = { data: { count: number; next: () => number } }
export const drafts = [
  // A field that is a function is held as it is, so a draft calls it
  state<Counting, E>()({
    data: { count: 0, next: () => 1 },
    on: { GO: () => ({ data: (draft) => void (draft.count = draft.next()) }) },
  }),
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
      kids: start({ each: 'ids', args: (key) => ({ id: key }), state: kid }),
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
      kids: start({ each: 'ids', args: (key) => ({ id: key }), state: kid }),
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
      kids: start({ each: 'ids', args: (key) => ({ id: key }), state: kid }),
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
      kids: start({ each: 'ids', args: (key) => ({ id: key }), state: kid }),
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
      kids: start({ each: 'ids', args: (key) => ({ id: key }), state: kid }),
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
      kids: start({ each: 'ids', args: (key) => ({ id: key }), state: kid }),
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
      kids: start({ each: 'ids', args: (key) => ({ id: key }), state: kid }),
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
      kids: start({ each: 'ids', args: (key) => ({ id: key }), state: kid }),
      // @ts-expect-error and one where it does not
      one: start({ each: 'ids', args: (key) => ({ id: key }), state: kid }),
    }),
    states: { closed: {}, open: { starts: (start) => ({ helper: start({ state: helper }) }) } },
  }),
]

// A definition starts each state its shape says, as that state, and no other
type Plain = { data: { n: number } }
type Counts = { COUNT: { args: undefined; answer: number } }
const plainKid = state<Plain, { type: 'A' }, Counts>()({
  data: { n: 0 },
  answers: { COUNT: (_args, { data }) => data.n },
})
const wider = state<Plain, { type: 'A' } | { type: 'B' }, Counts>()({
  data: { n: 0 },
  answers: { COUNT: (_args, { data }) => data.n },
})
type Ids = { readonly ids: readonly string[] }
export const exactly = [
  state<{ data: Ids; starts: { one: typeof plainKid } }>()({
    data: { ids: [] },
    starts: (start) => ({ one: start({ state: plainKid }) }),
  }),
  // Where the shape says nothing of what a state starts, it may start any
  state<{ data: Ids }>()({ data: { ids: [] }, starts: (start) => ({ any: start({ state: plainKid }) }) }),
  state<{ data: Ids; starts: { one: typeof plainKid } }>()({
    data: { ids: [] },
    // @ts-expect-error a state its shape does not say it starts
    starts: (start) => ({ one: start({ state: plainKid }), two: start({ state: plainKid }) }),
  }),
  state<{ data: Ids; initial: 'open'; states: { open: { starts: { one: typeof plainKid } } } }>()({
    data: { ids: [] },
    initial: 'open',
    states: {
      open: {
        // @ts-expect-error nor a state inside one
        starts: (start) => ({ one: start({ state: plainKid }), two: start({ state: plainKid }) }),
      },
    },
  }),
  stateIn<{ here: {}; peers: {}; views: Record<never, never> }>()<{ data: Ids; starts: { one: typeof plainKid } }>()({
    data: { ids: [] },
    // @ts-expect-error nor in a net
    starts: (start) => ({ one: start({ state: plainKid }), two: start({ state: plainKid }) }),
  }),
  state<{ data: Ids; starts: { one: typeof plainKid }; initial: 'a'; states: { a: {} } }>()({
    data: { ids: [] },
    starts: (start) => ({ one: start({ state: plainKid }) }),
    initial: 'a',
    // @ts-expect-error where any state of the shape says what it starts, one whose shape says nothing starts nothing
    states: { a: { starts: (start) => ({ two: start({ state: plainKid }) }) } },
  }),
  state<{ data: Ids; starts: { one: typeof plainKid; two: typeof plainKid } }>()({
    data: { ids: [] },
    // @ts-expect-error a state the shape says it starts is defined
    starts: (start) => ({ one: start({ state: plainKid }) }),
  }),
  state<{ data: Ids; starts: { one: typeof wider } }>()({
    data: { ids: [] },
    // @ts-expect-error a state that takes fewer events is not the state the shape says
    starts: (start) => ({ one: start({ state: plainKid }) }),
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
      kids: start({ each: 'ids', args: (key) => ({ id: key }), state: kid }),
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
  stateIn<Pack>()<{ data: { count: number } }>()({
    data: { count: 0 },
    loads: (load) => ({
      count: load({
        // What a state another started answers is what its shape says
        work: async (_input: undefined, { ask }) => {
          const ended = await ask(startedOne, 'COUNT', undefined)
          return ended.ok ? (ended.value satisfies number) : 0
        },
        done: (ended) => (ended.ok ? { data: { count: ended.value } } : undefined),
      }),
    }),
  }),
]
declare const startedOne: Started<KidShape, KidEvents, { COUNT: { args: undefined; answer: number } }>

// A system reaches a state another started the same way, by the handle of the one that started it
declare const sys: System
declare const parentHandle: HandleOf<State<ParentShape, E, {}>>
export const fromOutside = [
  sys.read(sys.child(parentHandle, 'kids', 'a'))?.data.n satisfies number | undefined,
  sys.send(sys.child(parentHandle, 'one'), { type: 'INC' }),
  // and one a state inside it starts
  sys.send(sys.child(parentHandle, 'helper'), { type: 'POKE' }),
  // @ts-expect-error a state started for each key is reached by its key
  sys.child(parentHandle, 'kids'),
  // @ts-expect-error a name the state does not start
  sys.child(parentHandle, 'nobody'),
  // @ts-expect-error an event the state it started does not take
  sys.send(sys.child(parentHandle, 'one'), { type: 'POKE' }),
  // @ts-expect-error and it is the starter's to stop, typed as it is
  sys.stop(sys.child(parentHandle, 'one')),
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
        SAVE: { args: { page: number } | undefined; answer: number }
        PEEK: { args: undefined; answer: string; progress?: { read: number } }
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
      // and one that may take something, with it or with `undefined` written
      save: load('files', 'SAVE', { args: () => ({ page: 1 }), done: () => {} }),
      saveAll: load({ work: async (_input: undefined, { ask }) => ask('files', 'SAVE', undefined), done: () => {} }),
      // Work that asks hears what the answer reports as it is worked out
      reading: load({
        work: async (_input: undefined, { ask }) =>
          ask('files', 'READ', { path: '' }, (updates) => void updates.map((update) => update.read satisfies number)),
        done: () => {},
      }),
      rows: load('brain', 'SURFACE', {
        args: () => ({ surface: 'notes' }),
        done: (ended) => (ended.ok ? { data: { rows: ended.value.rows } } : undefined),
      }),
      asPeer: load({ peer: 'brain' }, 'SURFACE', { args: () => ({ surface: 'notes' }), done: () => {} }),
    }),
    entered: ({ tell }) => void [tell('shell', { type: 'OPENED', path: '' }), tell('log', { type: 'LINE', line: '' })],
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
    // @ts-expect-error a page is a number
    loads: (load) => ({ save: load('files', 'SAVE', { args: () => ({ page: 'one' }), done: () => {} }) }),
  }),
  reader({
    data: text,
    loads: (load) => ({
      reading: load({
        // @ts-expect-error the answer reports how much is read, and nothing else
        work: async (_input: undefined, { ask }) => ask('files', 'READ', { path: '' }, (update) => update.nope),
        done: () => {},
      }),
    }),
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
    entered: ({ tell }) => void tell('shell', { type: 'OPENED' }),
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

// A load that asks is one, or one for each key, as the shape names it, and is asked again as often as it says. What
// an ask reports is its progress as `Required` reads it, so marking it optional reports it all the same
// holds: door.load-asks
type Paced = { data: Reader['data'] & { ids: readonly string[] }; loads: { one: 'single'; many: 'each' } }
const paced = stateIn<Files>({ resolve: (name) => `pack/${name}`, peers })<Paced, E>()
const pacedData = { ...text, ids: [] }
export const pacing = [
  paced({
    data: pacedData,
    loads: (load) => ({
      one: load('files', 'PEEK', {
        every: 1000,
        progress: (update) => {
          const heard: [typeof update] extends [never] ? 'nothing' : 'what was read' = 'what was read'
          void [heard, update.read satisfies number]
        },
        done: () => {},
      }),
      many: load('files', 'READ', {
        each: 'ids',
        args: (key) => ({ path: key }),
        every: { ms: 10, first: 'after' },
        concurrency: 2,
        done: () => {},
      }),
    }),
  }),
  paced({
    data: pacedData,
    loads: (load) => ({
      // @ts-expect-error one read is one at a time, and holds to no number of them
      one: load('files', 'LIST', { concurrency: 2, done: () => {} }),
      many: load('files', 'READ', { each: 'ids', args: (key) => ({ path: key }), done: () => {} }),
    }),
  }),
  paced({
    data: pacedData,
    loads: (load) => ({
      one: load('files', 'LIST', { done: () => {} }),
      // @ts-expect-error a read the shape names for each key is one for each key
      many: load('files', 'LIST', { done: () => {} }),
    }),
  }),
  paced({
    data: pacedData,
    loads: (load) => ({
      one: load('files', 'LIST', { done: () => {} }),
      // @ts-expect-error how often it is asked again is a number of milliseconds
      many: load('files', 'READ', { each: 'ids', args: (key) => ({ path: key }), every: 'often', done: () => {} }),
    }),
  }),
]

// So outside a net, where a load may ask any name, and of a peer, by its name as a peer
type Remote = {
  here: {}
  peers: { remote: { events: never; asks: { X: { args: {}; answer: number } } } }
  views: Record<never, never>
}
const pacedOutside = state<Paced, E>()
const pacedPeer = stateIn<Remote>({ peers: { remote: true } })<Paced, E>()
export const pacingElsewhere = [
  pacedOutside({
    data: pacedData,
    loads: (load) => ({
      one: load('svc', 'X', { every: 1000, done: () => {} }),
      many: load('svc', 'X', { each: 'ids', every: { ms: 10, first: 'after' }, concurrency: 2, done: () => {} }),
    }),
  }),
  pacedOutside({
    data: pacedData,
    loads: (load) => ({
      // @ts-expect-error one read is one at a time, and holds to no number of them, outside a net as in one
      one: load('svc', 'X', { every: 1000, concurrency: 2, done: () => {} }),
      many: load('svc', 'X', { each: 'ids', done: () => {} }),
    }),
  }),
  pacedPeer({
    data: pacedData,
    loads: (load) => ({
      one: load({ peer: 'remote' }, 'X', { args: () => ({}), every: 1000, done: () => {} }),
      many: load({ peer: 'remote' }, 'X', {
        each: 'ids',
        args: () => ({}),
        every: { ms: 10, first: 'after' },
        concurrency: 2,
        done: () => {},
      }),
    }),
  }),
  pacedPeer({
    data: pacedData,
    loads: (load) => ({
      // @ts-expect-error and so for a load that asks a peer
      one: load({ peer: 'remote' }, 'X', { args: () => ({}), every: 1000, concurrency: 2, done: () => {} }),
      many: load({ peer: 'remote' }, 'X', { each: 'ids', args: () => ({}), done: () => {} }),
    }),
  }),
]

// What a definition says it can reach names each peer of its net, and no other name
type Overlap = {
  here: { shell: { events: never } }
  peers: { shell: { events: never } }
  views: Record<never, never>
}
type Lone = { here: { notes: { events: { type: 'SAVE' } } }; peers: {}; views: Record<never, never> }
// @ts-expect-error `notes` is a state of the system, so it is no peer, and told by name it is the state
export const both = stateIn<Lone>({ peers: { notes: true } })<{ data: { n: number } }, { type: 'GO' }>()({
  data: { n: 0 },
  on: { GO: (_e, { tell }) => void tell('notes', { type: 'SAVE' }) },
})
export const lone = stateIn<Lone>()<{ data: { n: number } }, { type: 'GO' }>()({
  data: { n: 0 },
  on: { GO: (_e, { tell }) => void tell('notes', { type: 'SAVE' }) },
})
type WithWindow = {
  here: { notes: { events: { type: 'SAVE' } } }
  peers: { window: { events: { type: 'PING' } } }
  views: Record<never, never>
}
const windowAndNotes = { window: true, notes: true } as const
const just = { window: true } as const
export const seen: readonly unknown[] = [
  stateIn<WithWindow>({ peers: just }),
  // @ts-expect-error a value wider than a literal is held to it where the compiler sees the state it names
  stateIn<WithWindow>({ peers: windowAndNotes }),
  // @ts-expect-error a net with no peers names none, not even as undefined
  stateIn<Lone>({ peers: { notes: undefined } }),
]
export const options: readonly unknown[] = [
  stateIn<Files>({ peers: { shell: true, brain: true } }),
  // @ts-expect-error a peer of the net left out is a name that would be told as a state of this system
  stateIn<Files>({ peers: { shell: true } }),
  // @ts-expect-error a name that is no peer of the net
  stateIn<Files>({ peers: { shell: true, brain: true, other: true } }),
  // @ts-expect-error a net with peers is given them
  stateIn<Files>(),
  stateIn<Pack>(),
  stateIn<Pack>({ peers: {} }),
  // @ts-expect-error a net with no peers names none
  stateIn<{ here: {}; peers: {}; views: Record<never, never> }>({ peers: { window: true } }),
  // @ts-expect-error a name that is both a state of the system and a peer of it is neither
  stateIn<Overlap>({ peers: { shell: true } }),
]

// ---- What every callback is held to, held of these forms as well ----
// Each is called unbound, so one that declares a `this` does not compile; what it is handed of data is read-only
// through; and a load that asks is given the fields its `from` names and no other.

type Bound = { readonly a: number }
// holds: handler.called-unbound
export const formsUnbound = [
  state<Loading, E>()({
    data: { ready: false, count: 0 },
    initial: 'loading',
    states: {
      loading: {
        // @ts-expect-error a step on entry is called unbound
        entered(this: Bound) {
          return this.a > 0 ? { at: 'empty' } : undefined
        },
      },
      shown: { data: { since: given } },
      empty: {},
    },
  }),
  state<Watching, E, {}, Seen>()({
    data: { topic: 't', seen: 0 },
    // @ts-expect-error and an effect
    effect(this: Bound) {
      void this.a
      return undefined
    },
  }),
  state<Watching, E>()({
    data: { topic: 't', seen: 0 },
    on: {
      // @ts-expect-error and an edit of a draft
      GO: () => ({
        data(this: Bound, draft) {
          draft.seen = this.a
          return undefined
        },
      }),
    },
  }),
  reader({
    data: text,
    loads: (load) => ({
      // @ts-expect-error and what a load that asks makes its arguments with
      text: load('files', 'READ', {
        from: ['path'],
        args(this: Bound) {
          return { path: String(this.a) }
        },
        done: () => {},
      }),
    }),
  }),
  reader({
    data: text,
    loads: (load) => ({
      // @ts-expect-error what it hands the ask's end
      text: load('files', 'READ', {
        args: () => ({ path: '' }),
        done(this: Bound) {
          void this.a
        },
      }),
    }),
  }),
  reader({
    data: text,
    loads: (load) => ({
      // @ts-expect-error and what it hands what the answer reports
      text: load('files', 'READ', {
        args: () => ({ path: '' }),
        progress(this: Bound) {
          void this.a
        },
        done: () => {},
      }),
    }),
  }),
  state<ParentShape, E, {}, Ready>()({
    data: { ids: [] },
    initial: 'closed',
    starts: (start) => ({
      kids: start({
        each: 'ids',
        // @ts-expect-error and what a state started for each key is given
        args(this: Bound, key) {
          return { id: `${key}${this.a}` }
        },
        state: kid,
      }),
      one: start({ args: () => ({ id: 'one' }), state: kid }),
    }),
    states: { closed: {}, open: { starts: (start) => ({ helper: start({ state: helper }) }) } },
  }),
]

type Listing = { data: { tags: string[]; box: { n: number }; path: string; text: string; rows: number; read: number } }
const listing = { tags: [], box: { n: 0 }, ...text }
const lister = stateIn<Files>({ peers })<Listing, E>()
// holds: data.read-only-through
export const formsRead = [
  state<Loading, E>()({
    data: { ready: false, count: 0 },
    initial: 'loading',
    states: {
      loading: {
        entered: ({ data }) => {
          // @ts-expect-error a step on entry is handed data it cannot write
          data.count = 1
        },
      },
      shown: { data: { since: given } },
      empty: {},
    },
  }),
  lister({
    data: listing,
    // @ts-expect-error nor is an effect: a list a field holds is not changed in place
    effect: ({ data }) => void data.tags.push('t'),
  }),
  lister({
    data: listing,
    effect: ({ data }) => {
      // @ts-expect-error nor a field of an object assigned
      data.box.n = 1
      return undefined
    },
  }),
  lister({
    data: listing,
    loads: (load) => ({
      text: load('files', 'READ', {
        from: ['tags', 'path'],
        // @ts-expect-error and what a load that asks is given from its fields is as read
        args: (from) => (from.tags.push('t'), { path: from.path }),
        done: () => {},
      }),
    }),
  }),
  lister({
    data: listing,
    loads: (load) => ({
      text: load('files', 'READ', {
        args: () => ({ path: '' }),
        done: (_ended, { data }) => {
          // @ts-expect-error as is what its done is handed
          data.box.n = 1
        },
      }),
    }),
  }),
  // What was read is handed on as it is: raised from an effect
  stateIn<Files>({ peers })<Listing, E, {}, { type: 'TAGGED'; tags: string[] }>()({
    data: listing,
    internal: { TAGGED: (event) => ({ data: { tags: event.tags } }) },
    effect: ({ data, raise }) => (raise({ type: 'TAGGED', tags: data.tags }), undefined),
  }),
]

// holds: reconcile.from-narrows-args
export const formsFrom = [
  lister({
    data: listing,
    loads: (load) => ({
      text: load('files', 'READ', {
        from: ['path'],
        // @ts-expect-error a load that asks is given the fields its `from` names, and no other
        args: (from) => ({ path: from.text }),
        done: () => {},
      }),
    }),
  }),
  lister({
    data: listing,
    loads: (load) => ({
      // @ts-expect-error and none where it names none
      text: load('files', 'READ', { args: (from) => ({ path: from.path }), done: () => {} }),
    }),
  }),
  lister({
    data: listing,
    loads: (load) => ({
      // @ts-expect-error nor a field the state does not have
      text: load('files', 'READ', { from: ['nope'], args: () => ({ path: '' }), done: () => {} }),
    }),
  }),
  lister({
    data: listing,
    loads: (load) => ({
      // One for each key is given its key first, and asks again as the keys come and go
      rows: load('brain', 'SURFACE', {
        each: 'tags',
        from: ['path'],
        args: (key, from) => ({ surface: `${key}${from.path}` }),
        done: (_ended, { key }) => void (key satisfies string),
      }),
    }),
  }),
  lister({
    data: listing,
    loads: (load) => ({
      // @ts-expect-error what one is declared for each key of is a list of text or a table
      rows: load('brain', 'SURFACE', { each: 'rows', args: (key) => ({ surface: key }), done: () => {} }),
    }),
  }),
]

// A change given as fields and one given as an edit of a draft are written side by side. A read list is given as a
// field's value, since a change takes what was read; it is not assigned into a draft, whose fields are writable. A
// read object may be, as a read-only object goes wherever a writable one does, and it is frozen, so changing it in
// that same edit throws: the next edit is handed a copy.
// holds: door.draft-edits
export const givenAndEdited = [
  state<Picking, E>()({
    data: picking,
    initial: 'idle',
    states: {
      idle: {
        on: {
          GO: (_event, { data }) => ({ data: { picked: data.items } }),
          TAKE: (_event, { data }) => ({
            data: (draft) => {
              draft.picked = [...data.items]
              draft.byId = data.byId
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
          GO: (_event, { data }) => ({ data: { picked: data.items } }),
          TAKE: (_event, { data }) => ({
            data: (draft) => {
              // @ts-expect-error a read list given as a field is not assigned into a draft
              draft.picked = data.items
            },
          }),
        },
      },
      open: { data: { since: 0 } },
      asking: { data: { why: given } },
    },
  }),
]

// A load that asks takes what it asks from as the other loads do: an empty `from` gives nothing to read, options are
// spelt as declared, one for each key of a field is not also asked again from it, options held in a constant are
// taken as typed, and its type arguments may be given outright. One with no key has none to read.
declare const heldAsking: {
  each: 'tags'
  from: readonly 'path'[]
  args: (key: string, from: { readonly path: string }) => { path: string }
  done: () => void
}
// holds: door.load-asks
// holds: reconcile.from-narrows-args
export const askingFrom = [
  lister({
    data: listing,
    loads: (load) => ({
      none: load('files', 'READ', { from: [], args: () => ({ path: '' }), done: () => {} }),
      held: load('files', 'READ', heldAsking),
      outright: load<'files', 'READ', 'path', 'tags'>('files', 'READ', {
        each: 'tags',
        from: ['path'],
        args: (key, { path }) => ({ path: key + path }),
        done: (_ended, { key }) => void (key satisfies string),
      }),
      unkeyed: load('files', 'LIST', { each: undefined, done: () => {} }),
    }),
  }),
  lister({
    data: listing,
    loads: (load) => ({
      // @ts-expect-error a load that asks from no fields has none to read
      none: load('files', 'READ', { from: [], args: (from) => ({ path: from.path }), done: () => {} }),
    }),
  }),
  lister({
    data: listing,
    loads: (load) => ({
      // @ts-expect-error its options are spelt as declared
      misspelt: load('files', 'LIST', { form: ['path'], done: () => {} }),
    }),
  }),
  lister({
    data: listing,
    loads: (load) => ({
      // @ts-expect-error one for each key of a field is not also asked again from that same field
      twice: load('files', 'READ', { each: 'tags', from: ['tags'], args: (key) => ({ path: key }), done: () => {} }),
    }),
  }),
  lister({
    data: listing,
    loads: (load) => ({
      // @ts-expect-error a load that asks with no key has none to read when it is done
      unkeyed: load('files', 'LIST', { done: (_ended, { key }) => void key }),
    }),
  }),
]

// How often a load that asks is asked again is checked as an own load's is, and it is built as the kind its shape
// names, either way
// holds: door.load-asks
export const askingPaced = [
  paced({
    data: pacedData,
    loads: (load) => ({
      // @ts-expect-error when it is first asked is before or after the first wait
      one: load('files', 'LIST', { every: { ms: 10, first: 'soon' }, done: () => {} }),
      many: load('files', 'READ', { each: 'ids', args: (key) => ({ path: key }), done: () => {} }),
    }),
  }),
  paced({
    data: pacedData,
    loads: (load) => ({
      // @ts-expect-error and how long between is given
      one: load('files', 'LIST', { every: { first: 'after' }, done: () => {} }),
      many: load('files', 'READ', { each: 'ids', args: (key) => ({ path: key }), done: () => {} }),
    }),
  }),
  paced({
    data: pacedData,
    loads: (load) => ({
      // @ts-expect-error a read the shape names as one is one, not one for each key
      one: load('files', 'READ', { each: 'ids', args: (key) => ({ path: key }), done: () => {} }),
      many: load('files', 'READ', { each: 'ids', args: (key) => ({ path: key }), done: () => {} }),
    }),
  }),
]

// ---- What an effect tells and reports ----
// holds: door.effect-sends

type Announced = { type: 'ANNOUNCED'; path: string }
type Announcing = { data: { path: string }; reports: Announced }
export const effectSends = [
  // An effect tells whom a handler of its state tells, by the same names, and reports what its shape says it reports
  reader({
    data: text,
    effect: ({ tell, data }) => {
      tell('shell', { type: 'OPENED', path: data.path })
      tell({ peer: 'shell' }, { type: 'OPENED', path: data.path })
      tell('log', { type: 'LINE', line: data.text })
    },
  }),
  state<Announcing>()({
    data: { path: '' },
    effect: ({ report, data }) => void report({ type: 'ANNOUNCED', path: data.path }),
  }),
  reader({
    data: text,
    // @ts-expect-error what it tells a peer is what the peer takes
    effect: ({ tell }) => void tell('shell', { type: 'OPENED' }),
  }),
  reader({
    data: text,
    // @ts-expect-error and whom it tells is a name of its net
    effect: ({ tell }) => void tell('nobody', { type: 'LINE', line: '' }),
  }),
  state<Announcing>()({
    data: { path: '' },
    // @ts-expect-error what it reports is what its shape says it reports
    effect: ({ report }) => void report({ type: 'GONE' }),
  }),
  state<{ data: { path: string } }>()({
    data: { path: '' },
    // @ts-expect-error and one whose shape names nothing reports nothing
    effect: ({ report }) => void report({ type: 'ANNOUNCED', path: '' }),
  }),
]
