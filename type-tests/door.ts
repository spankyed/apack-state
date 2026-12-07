// Programs the door must refuse, each under the `@ts-expect-error` that fails the build if it compiles, beside ones
// it must take. Nothing here runs.
import { given } from '../contract/index.ts'
import { state } from '../door/index.ts'

type S = {
  data: { n: number }
  states: {
    a: { data: { c: number } }
    b: { given: { id: string }; states: { x: { given: { tag: string } } } }
  }
}
type E = { type: 'INC' } | { type: 'GO'; id: string }
type A = {
  GET: { args: { by: number }; answer: number }
  SAVE: { args: { text: string }; answer: boolean }
}
const define = state<S, E, A>()
const a = { data: { c: 0 } } as const
const b = { data: { id: given }, initial: 'x', states: { x: { data: { tag: given } } } } as const
const base = { data: { n: 0 }, initial: 'a', states: { a, b } } as const

// holds: handler.synchronous
export const synchronous = [
  define({
    ...base,
    // @ts-expect-error a handler of an event gives a change or nothing, and a promise is neither
    on: { INC: async () => {} },
  }),
  define({
    ...base,
    // @ts-expect-error a handler of an ask gives its answer, and a promise of one is not one
    answers: { GET: async () => 1 },
  }),
  define({
    ...base,
    // @ts-expect-error what a state does as it is entered is done when it returns
    setup: async () => {},
  }),
  define({
    ...base,
    answers: (answer) => ({
      SAVE: answer('SAVE', {
        work: async ({ text }) => text.length,
        // @ts-expect-error done is a step, and work is where a promise goes
        done: async () => true,
      }),
    }),
  }),
  define({
    ...base,
    on: { INC: () => {}, GO: () => ({ data: { n: 1 } }) },
    answers: (answer) => ({
      GET: ({ by }, { data }) => data.n + by,
      SAVE: answer('SAVE', {
        work: async ({ text }) => text.length,
        done: (outcome) => outcome.ok && outcome.value > 0,
      }),
    }),
  }),
]

// holds: data.follows-the-path
export const followsThePath = [
  define({
    ...base,
    // @ts-expect-error a handler reads no field of a state below its own
    on: { INC: (_event, { data }) => ({ data: { n: data.c } }) },
  }),
  define({
    ...base,
    states: {
      b,
      // @ts-expect-error a handler writes no field of a state off its path
      a: { ...a, on: { INC: () => ({ data: { id: 'other' } }) } },
    },
  }),
  define({
    ...base,
    // @ts-expect-error a move into a state gives the field it marks as given
    on: { INC: () => ({ at: 'b' }) },
  }),
  define({
    ...base,
    // @ts-expect-error and the fields of every state it enters on the way
    on: { GO: (event) => ({ at: 'b.x', data: { id: event.id } }) },
  }),
  define({
    ...base,
    // @ts-expect-error a move names a state there is
    on: { INC: () => ({ at: 'c' }) },
  }),
  define({
    ...base,
    states: {
      a,
      // @ts-expect-error a field marked as given has no value to start with
      b: { ...b, data: { id: 'x' } },
    },
  }),
  define({
    ...base,
    on: { GO: (event) => ({ at: 'b.x', data: { id: event.id, tag: 't' } }) },
    states: {
      // A state above the one entered is not entered, so its field is not given again
      b: { ...b, on: { INC: () => ({ at: 'b.x', data: { tag: 't' } }) } },
      a: { ...a, on: { INC: (_event, { data }) => ({ data: { c: data.c + data.n } }) } },
    },
  }),
]

// holds: postpone.names-checked
export const postponed = [
  define({
    ...base,
    // @ts-expect-error a postponed name is one of the state's events or asks
    postpones: ['NOPE'],
  }),
  define({ ...base, postpones: ['INC', 'SAVE'] }),
]

// holds: write.not-cancelled-for-another
export const notCancelled = [
  define({
    ...base,
    // @ts-expect-error a handler is given nothing that cancels work
    on: { INC: (_event, scope) => void scope.cancel('save') },
  }),
  define({
    ...base,
    // @ts-expect-error and nothing that starts work beside what its state declares
    on: { INC: (_event, scope) => void scope.call('save') },
  }),
  define({
    ...base,
    states: {
      b,
      a: {
        ...a,
        write: (write) =>
          write({
            work: async () => 1,
            // @ts-expect-error nor is the done of a write
            done: (_outcome, scope) => void scope.cancel('save'),
          }),
      },
    },
  }),
]

// Part of work.value-in-value-out, which is held once work is also given a way to report progress and to ask
export const workIsAFunction = [
  define({
    ...base,
    answers: (answer) => ({
      SAVE: answer('SAVE', {
        // @ts-expect-error work is given a value and a signal, and nothing of its state
        work: (_input, { data }) => data,
        done: () => true,
      }),
    }),
  }),
  define({
    ...base,
    states: {
      a,
      b: {
        ...b,
        holds: (hold) => ({
          // @ts-expect-error what acquires is work too
          watcher: hold({ args: (data) => data.id, acquire: (_id, { data }) => data, release: () => {} }),
        }),
      },
    },
  }),
  define({
    ...base,
    states: {
      a,
      b: {
        ...b,
        // What args makes is what acquire is given, and what acquire gives is what release is given
        holds: (hold) => ({
          watcher: hold({
            args: (data) => data.id,
            acquire: (id) => ({ close: () => id.length }),
            release: (watcher) => watcher.close(),
          }),
        }),
      },
    },
  }),
]
