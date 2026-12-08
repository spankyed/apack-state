// A two-phase answer is the state's it was built for, and a refusal is an `Error`. Each refusal is under the
// `@ts-expect-error` that fails the build if it compiles. Nothing here runs.
import { given, isRefusal, type Refusal } from '../contract/index.ts'
import { state, type Work } from '../door/index.ts'

type Counter = { data: { count: number }; states: { open: {}; closed: { given: { reason: string } } } }
type CounterEvent = { type: 'CLOSE' }
type CounterAsks = { READ: { args: {}; answer: number } }
type Labelled = { data: { label: string } }
const define = state<Counter, CounterEvent, CounterAsks>()
const counter = { data: { count: 0 }, initial: 'open' } as const

// holds: answer.two-phase-is-its-states
export const twoPhase = [
  define({
    ...counter,
    states: {
      open: {
        answers: (answer) => {
          const entry = answer('READ', { work: async () => 1, done: (outcome) => (outcome.ok ? outcome.value : 0) })
          state<Labelled, never, CounterAsks>()({
            data: { label: 'x' },
            // @ts-expect-error an entry built for one state is no entry of a state of another shape
            answers: () => ({ READ: entry }),
          })
          define({
            ...counter,
            states: {
              open: {},
              // @ts-expect-error nor of another state of the same root, whose data its steps were not written for
              closed: { data: { reason: given }, answers: () => ({ READ: entry }) },
            },
          })
          define({
            ...counter,
            states: {
              // @ts-expect-error a table written as it is takes steps, and a two-phase entry only through the builder
              open: { answers: { READ: entry } },
              closed: { data: { reason: given } },
            },
          })
          return { READ: entry }
        },
      },
      closed: { data: { reason: given } },
    },
  }),
  // What the builder made for a state goes in that state's table, beside a step
  define({
    ...counter,
    states: {
      open: {
        answers: (answer) => ({
          READ: answer('READ', { work: async () => 1, done: (outcome) => (outcome.ok ? outcome.value : 0) }),
        }),
      },
      closed: { data: { reason: given }, answers: (_answer) => ({ READ: (_args, { data }) => data.reason.length }) },
    },
  }),
]

// An entry built for one shape is no entry of a shape it extends, nor of one that takes or raises other events
type Wide = { data: { count: number; extra: string } }
type Narrow = { data: { count: number } }
type ReadAsk = { READ: { args: {}; answer: number } }

// holds: answer.two-phase-is-its-states
export const twoPhaseApart = [
  state<Wide, never, ReadAsk>()({
    data: { count: 0, extra: '' },
    answers: (answer) => {
      const entry = answer('READ', { work: async () => 1, done: (outcome) => (outcome.ok ? outcome.value : 0) })
      state<Narrow, never, ReadAsk>()({
        data: { count: 0 },
        // @ts-expect-error built for a shape that extends this one
        answers: () => ({ READ: entry }),
      })
      return { READ: entry }
    },
  }),
  state<Narrow, { type: 'A' }, ReadAsk>()({
    data: { count: 0 },
    answers: (answer) => {
      const entry = answer('READ', { work: async () => 1, done: (outcome) => (outcome.ok ? outcome.value : 0) })
      state<Narrow, { type: 'B' }, ReadAsk>()({
        data: { count: 0 },
        // @ts-expect-error built for a state that takes other events
        answers: () => ({ READ: entry }),
      })
      state<Narrow, { type: 'A' }, ReadAsk, { type: 'INNER' }>()({
        data: { count: 0 },
        // @ts-expect-error or raises other ones
        answers: () => ({ READ: entry }),
      })
      return { READ: entry }
    },
  }),
]

// What `isRefusal` takes is an `Error`, so it narrows what was caught to one, and leaves what it does not take as it was
declare const caught: unknown
declare const failed: Error
declare const errOrText: Error | string
declare const either: TypeError | RangeError

// holds: answer.refusal-is-an-error
export const refusals = [
  () => {
    if (!isRefusal(caught)) return undefined
    const error: Error = caught
    const refusal: Refusal = caught
    return [error.message, refusal.kind, refusal.data]
  },
  () => {
    if (isRefusal(caught)) return undefined
    // @ts-expect-error what is not a refusal is still what it was before, which is not known to be an `Error`
    const error: Error = caught
    return error
  },
  () => {
    if (isRefusal(failed)) return undefined
    // @ts-expect-error an `Error` that is no refusal is still an `Error`, and not nothing
    const impossible: never = failed
    const message: string = failed.message
    return [impossible, message]
  },
  () => {
    if (isRefusal(errOrText)) return undefined
    // @ts-expect-error what is not a refusal may still be an `Error`, so the `Error` stays in the union
    const text: string = errOrText
    const kept: Error | string = errOrText
    return [text, kept]
  },
  () => {
    if (isRefusal(errOrText)) return undefined
    // @ts-expect-error and so does the text
    const error: Error = errOrText
    return error
  },
  () => {
    if (isRefusal(either)) return undefined
    // @ts-expect-error a union of `Error`s is kept as it was, not narrowed to nothing
    const impossible: never = either
    const kept: TypeError | RangeError = either
    return [impossible, kept]
  },
]

// Work that declares no progress is handed none, so it is called with what it may stop on and ask alone
declare const scope: Parameters<Work<string, number, unknown>>[1]
const ping: Work<string, number> = (id) => id.length
const counting: Work<string, number, number> = (id, { progress }) => (progress(1), id.length)

// holds: work.no-progress-unneeded
export const progressless = [
  ping('u1', { signal: scope.signal, ask: scope.ask }),
  // @ts-expect-error work that declares progress is handed somewhere to report it
  counting('u1', { signal: scope.signal, ask: scope.ask }),
  counting('u1', { signal: scope.signal, ask: scope.ask, progress: () => {} }),
  state<{ data: { id: string } }>()({
    data: { id: '' },
    loads: (load) => ({
      plain: load({
        work: (_input, { progress }) => {
          // @ts-expect-error there is no progress to report, so nothing is called
          progress(1)
          // @ts-expect-error and what stands for it is nothing, not a value of every type
          const leaked: string = progress
          return leaked
        },
        done: () => {},
      }),
      none: load({
        work: (_input, { progress }) => {
          const none: undefined = progress
          return none
        },
        done: () => {},
      }),
    }),
    run: (run) =>
      run({
        work: (_input, { progress }) => {
          // @ts-expect-error nor in a run
          progress(1)
          // @ts-expect-error nor is it anything a run could use
          const leaked: string = progress
          return leaked
        },
      }),
  }),
]
