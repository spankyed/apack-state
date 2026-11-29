// Sleeping is for a state's work and an ask's handler, where a `Cancelled` can be taken.
// Compiled by `npm run typecheck`, never run: each `@ts-expect-error` is a line that must not compile, and one that
// compiled would fail the check as an unused directive.

import { forNet } from '../src/index.ts'

const state = forNet()
type Timer = { states: { idle: {}; waiting: {} } }
type TimerEvent = { type: 'START' }

// An event's handler is not given `sleep`: it is synchronous and cannot await, and a timer it only started would
// unwind with `Cancelled` on exit with nothing around it to take that.
state<Timer, TimerEvent>()({
  initial: 'idle',
  on: {
    // @ts-expect-error sleeping is for `run` and for an ask's handler
    START: (_, { sleep }) => { void sleep },
  },
  states: { idle: {}, waiting: {} },
})

// Nor `outside`, for the same reason: a wait it only started would end with nothing around it.
state<Timer, TimerEvent>()({
  initial: 'idle',
  on: {
    // @ts-expect-error waiting for outside work is for `run` and for an ask's handler
    START: (_, { outside }) => { void outside },
  },
  states: { idle: {}, waiting: {} },
})

// Nor `defer`, which is tied to `run` or an ask's handler and not an event handler.
state<Timer, TimerEvent>()({
  initial: 'idle',
  on: {
    // @ts-expect-error work-scoped deferral is for `run` and for an ask's handler
    START: (_, { defer }) => { void defer },
  },
  states: { idle: {}, waiting: {} },
})

// `outside` takes a callback `(signal) => ...`, and at most one cleanup lifetime (`defer`, `onExit`, or `onCancel`).
state<Timer, TimerEvent>()({
  initial: 'idle',
  states: {
    idle: {
      async run({ outside, defer }) {
        const disarm: () => void = defer(async () => {})
        disarm()
        const got: string = await outside((signal) => { const s: AbortSignal = signal; void s; return Promise.resolve('ok') }, { defer: (v) => { const s: string = v; void s } })
        void got
        // @ts-expect-error outside takes a callback `(signal) => ...`, not a bare promise
        await outside(Promise.resolve('bare'))
        // @ts-expect-error choose one cleanup lifetime on outside: `defer`, `onExit`, or `onCancel`
        await outside(() => Promise.resolve('both'), { defer: () => {}, onExit: () => {} })
        // @ts-expect-error outside cleanup options must name one of `defer`, `onExit`, or `onCancel`
        await outside(() => Promise.resolve('empty'), {})
      },
      failed: () => {},
    },
    waiting: {},
  },
})
