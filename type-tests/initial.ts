// The state a state starts in, written as a name or worked out from its data, each refusal under the
// `@ts-expect-error` that fails the build if it compiles. Nothing here runs.
import { state } from '../door/index.ts'

type Drafting = { states: { waiting: {}; editing: { data: { draft: string } } } }

// holds: data.initial-names-a-state
export const named = [
  state<Drafting>()({ initial: 'editing', states: { waiting: {}, editing: { data: { draft: '' } } } }),
  state<{ states: { outer: Drafting } }>()({
    initial: 'outer',
    states: { outer: { initial: 'editing', states: { waiting: {}, editing: { data: { draft: '' } } } } },
  }),
  state<Drafting>()({
    // @ts-expect-error a name that is no state is told the states there are
    initial: 'editting',
    states: { waiting: {}, editing: { data: { draft: '' } } },
  }),
  state<{ states: { outer: Drafting } }>()({
    initial: 'outer',
    // @ts-expect-error and so is one inside
    states: { outer: { initial: 'editting', states: { waiting: {}, editing: { data: { draft: '' } } } } },
  }),
]

type Feed = {
  data: { eventId: string | null; tags: string[] }
  states: { around: { data: { cursor: string } }; live: {} }
}
const feed = { around: { data: { cursor: '' } }, live: {} } as const

// holds: data.initial-names-a-state
export const workedOut = [
  state<Feed>()({
    data: { eventId: null, tags: [] },
    initial: (data) => (data.eventId !== null && data.tags.length > 0 ? 'around' : 'live'),
    states: feed,
  }),
  state<Feed>()({
    data: { eventId: null, tags: [] },
    // @ts-expect-error a function gives a name the state has
    initial: (data) => (data.eventId !== null ? 'around' : 'missing'),
    states: feed,
  }),
  state<Feed>()({
    data: { eventId: null, tags: [] },
    // @ts-expect-error and not any text
    initial: (data) => data.eventId ?? 'live',
    states: feed,
  }),
]

// A shape that says it starts in one of several says nothing a function could rely on: it still gives one of them
type Either = { initial: 'a' | 'b'; states: { a: {}; b: {} } }
declare const some: boolean

// holds: data.initial-names-a-state
export const eitherOne = [
  state<Either>()({ initial: 'b', states: { a: {}, b: {} } }),
  state<Either>()({ initial: () => (some ? 'a' : 'b'), states: { a: {}, b: {} } }),
  state<Either>()({
    // @ts-expect-error and no other text
    initial: () => 'zzz',
    states: { a: {}, b: {} },
  }),
]

// holds: data.not-assigned
export const notWritten = [
  state<Feed>()({
    data: { eventId: null, tags: [] },
    initial: (data) => {
      // @ts-expect-error what initial is given is read, not written
      data.eventId = null
      return 'live'
    },
    states: feed,
  }),
]

// Inside, a function is given the fields of its own state and of the states above it
type NestedFeed = {
  data: { rootFlag: boolean }
  states: {
    idle: { data: { since: number } }
    panel: { data: { focusId: string | null }; states: { focused: { data: { at: number } }; overview: {} } }
  }
}

// holds: data.initial-names-a-state
export const nested = [
  state<NestedFeed>()({
    data: { rootFlag: false },
    initial: 'idle',
    states: {
      idle: { data: { since: 0 } },
      panel: {
        data: { focusId: null },
        initial: (data) => (data.rootFlag && data.focusId !== null ? 'focused' : 'overview'),
        states: { focused: { data: { at: 0 } }, overview: {} },
      },
    },
  }),
  state<NestedFeed>()({
    data: { rootFlag: false },
    initial: 'idle',
    states: {
      idle: { data: { since: 0 } },
      panel: {
        data: { focusId: null },
        // @ts-expect-error and none of a state beside its own
        initial: (data) => (data.since > 0 ? 'focused' : 'overview'),
        states: { focused: { data: { at: 0 } }, overview: {} },
      },
    },
  }),
  state<NestedFeed>()({
    data: { rootFlag: false },
    initial: 'idle',
    states: {
      idle: { data: { since: 0 } },
      panel: {
        data: { focusId: null },
        // @ts-expect-error nor of one below it, which is not entered yet
        initial: (data) => (data.at > 0 ? 'focused' : 'overview'),
        states: { focused: { data: { at: 0 } }, overview: {} },
      },
    },
  }),
]
