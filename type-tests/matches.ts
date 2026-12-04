// Contract matching (`Matches<T, C>`): bidirectional, tuple-wrapped event and ask checks for a `State`.
// Compiled by `npm run typecheck`, never run: each `@ts-expect-error` is a line that must not compile, and one that
// compiled would fail the check as an unused directive.

import { state, type Each, type Matches } from '../src/index.ts'

type Check<T extends true> = T

type HostEvent = { type: 'SEND_STATE' } | { type: 'PACK_CHANGED'; packId: string }
type ChildReport = { type: 'CHILD_READY'; from: string }
type EachChildReport = { type: 'ITEM_DONE'; from: string }
type PingEvent = { type: 'PING' } | { type: 'RESET' }
type CounterAsks = {
  READ: { args: {}; answer: number }
  ADD: { args: { by: number }; answer: number }
}

const singleChild = state<{ reports: ChildReport }>()({})
const keyedChild = state<{ reports: EachChildReport }>()({})

type FullShape = {
  data: { keys: readonly string[] }
  starts: {
    one: typeof singleChild
    many: Each<typeof keyedChild>
  }
}

const fullState = state<FullShape, PingEvent | HostEvent | ChildReport | EachChildReport, CounterAsks>()({
  data: { keys: [] },
  starts: (start) => ({
    one: singleChild,
    many: start(keyedChild, { each: 'keys', given: () => ({}) }),
  }),
})

const emptyState = state<{}>()({})

// Valid matches: exact events/asks, allow-listed events, started children's reports, and empty contracts.
export type _okFull = Check<Matches<typeof fullState, { events: PingEvent; asks: CounterAsks; allow: HostEvent }>>
export type _okEmpty = Check<Matches<typeof emptyState, {}>>
export type _okExplicitNever = Check<Matches<typeof emptyState, { events: never; asks: {} }>>

// What must not compile:

// @ts-expect-error missing required incoming event in the state
export type _missingEvent = Check<Matches<typeof fullState, { events: PingEvent | { type: 'MISSING' }; asks: CounterAsks; allow: HostEvent }>>

// @ts-expect-error extra unallowed event accepted by the state
export type _extraEvent = Check<Matches<typeof fullState, { events: PingEvent; asks: CounterAsks }>>

// @ts-expect-error asks mismatch (missing ask on contract)
export type _extraAsk = Check<Matches<typeof fullState, { events: PingEvent; asks: { READ: { args: {}; answer: number } }; allow: HostEvent }>>

// @ts-expect-error asks mismatch (wrong answer type)
export type _wrongAskAnswer = Check<Matches<typeof fullState, { events: PingEvent; asks: { READ: { args: {}; answer: string }; ADD: { args: { by: number }; answer: number } }; allow: HostEvent }>>

// @ts-expect-error non-State values, `never`, `any`, and `unknown` are all refused
export type _notAState = Check<Matches<{ not: 'state' }, {}>>

// @ts-expect-error `never` is not a State (tuple-wrapped check does not collapse)
export type _neverState = Check<Matches<never, {}>>

// @ts-expect-error `any` is not a State
export type _anyState = Check<Matches<any, {}>>

// @ts-expect-error `unknown` is not a State
export type _unknownState = Check<Matches<unknown, {}>>
