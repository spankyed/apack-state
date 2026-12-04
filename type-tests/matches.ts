// Contract matching (`Matches<T, C>`): sound bidirectional contract checks with pinpoint compiler diagnostics.
// Compiled by `npm run typecheck`, never run: each `@ts-expect-error` is a line that must not compile, and one that
// compiled would fail the check as an unused directive.

import {
  given,
  state,
  type AnyState,
  type Each,
  type Matches,
  type State,
  type StateContract,
} from '../src/index.ts'

type Check<T extends true> = T
type Exact<Actual, Expected> = [Actual] extends [Expected]
  ? [Expected] extends [Actual]
    ? true
    : ['expected', Expected, 'got', Actual]
  : ['expected', Expected, 'got', Actual]

type HostEvent = { type: 'SEND_STATE' } | { type: 'PACK_CHANGED'; packId: string }
type ChildReport = { type: 'CHILD_READY'; from: string }
type EachChildReport = { type: 'ITEM_DONE'; from: string }
type SiblingReportA = { type: 'SIBLING_A'; value: number }
type SiblingReportB = { type: 'SIBLING_B'; label: string }
type PingEvent = { type: 'PING'; seq: number } | { type: 'RESET' }
type CounterAsks = {
  READ: { args: {}; answer: number }
  ADD: { args: { by: number }; answer: number }
  SAVE: { args: { name: string }; answer: void; refuses: 'conflict' | 'invalid'; progress: number }
}

const singleChild = state<{ reports: ChildReport }>()({})
const keyedChild = state<{ reports: EachChildReport }>()({})
const siblingA = state<{ reports: SiblingReportA }>()({})
const siblingB = state<{ reports: SiblingReportB }>()({})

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

// Two states with different shapes matching the same contract (valid union).
const matchUnionA = state<{ data: { a: number } }, PingEvent, { READ: { args: {}; answer: number } }>()({
  data: { a: 1 },
})
const matchUnionB = state<{ data: { b: string } }, PingEvent, { READ: { args: {}; answer: number } }>()({
  data: { b: 'x' },
})

// Two states that each only satisfy half of the contract (invalid union).
const onlyAState = state<{}, { type: 'A' }>()({})
const onlyBState = state<{}, { type: 'B' }>()({})

// Sibling substates sharing the same start name (`worker`) with different child reports.
type SiblingStartShape = {
  data: { ids: readonly string[] }
  states: {
    first: { starts: { worker: typeof siblingA } }
    second: { starts: { worker: typeof siblingB } }
    third: { starts: { worker: Each<typeof keyedChild> } }
  }
}
const siblingStartState = state<SiblingStartShape, PingEvent | SiblingReportA | SiblingReportB | EachChildReport>()({
  data: { ids: [] },
  initial: 'first',
  states: {
    first: { starts: () => ({ worker: siblingA }) },
    second: { starts: () => ({ worker: siblingB }) },
    third: { starts: (start) => ({ worker: start(keyedChild, { each: 'ids', given: () => ({}) }) }) },
  },
})

// Child state with both `reports` and root `given`.
const givenChild = state<{ data: { userId: string }; reports: ChildReport }, { type: 'GO' }>()({
  data: { userId: given },
})

// Valid matches: exact events/asks, allow-listed events, event/allow overlap, started children's reports,
// sibling same-named starts, matching unions, empty contracts, refuses normalization, and opt-in reports/given.
export type _okContractShape = Check<
  { events: PingEvent; asks: CounterAsks; allow: HostEvent; reports: ChildReport; given: never } extends StateContract
    ? true
    : false
>
export type _okFull = Check<Matches<typeof fullState, { events: PingEvent; asks: CounterAsks; allow: HostEvent }>>
export type _okEventAllowOverlap = Check<
  Matches<typeof fullState, { events: PingEvent; asks: CounterAsks; allow: HostEvent | PingEvent }>
>
export type _okEmpty = Check<Matches<typeof emptyState, {}>>
export type _okExplicitNever = Check<Matches<typeof emptyState, { events: never; asks: {}; given: never; reports: never }>>
export type _okMatchingUnion = Check<
  Matches<typeof matchUnionA | typeof matchUnionB, { events: PingEvent; asks: { READ: { args: {}; answer: number } } }>
>
export type _okSiblingStarts = Check<Matches<typeof siblingStartState, { events: PingEvent }>>
export type _okRefusesNormalized = Check<
  Matches<
    typeof fullState,
    {
      events: PingEvent
      allow: HostEvent
      asks: {
        READ: { args: {}; answer: number }
        ADD: { args: { by: number }; answer: number }
        SAVE: { args: { name: string }; answer: void; refuses: { conflict: {}; invalid: {} }; progress: number }
      }
    }
  >
>
export type _okChildReportsAndGiven = Check<
  Matches<typeof givenChild, { events: { type: 'GO' }; reports: ChildReport; given: 'userId' }>
>
export type _okChildOptInOmitted = Check<Matches<typeof givenChild, { events: { type: 'GO' } }>>

// ── What must not compile (+ exact pinpoint diagnostics) ────────────────────────────────────────────────────────────

// Non-State values, `never`, `any`, and `unknown`.
// @ts-expect-error non-State object is refused
export type _notAState = Check<Matches<{ not: 'state' }, {}>>
export type _msgNotAState = Check<Exact<Matches<{ not: 'state' }, {}>, 'value is not a State'>>

// @ts-expect-error `never` is not a State
export type _neverState = Check<Matches<never, {}>>
export type _msgNeverState = Check<Exact<Matches<never, {}>, 'value is not a State'>>

// @ts-expect-error `any` is not a State
export type _anyState = Check<Matches<any, {}>>
export type _msgAnyState = Check<Exact<Matches<any, {}>, 'value is not a State'>>

// @ts-expect-error `unknown` is not a State
export type _unknownState = Check<Matches<unknown, {}>>
export type _msgUnknownState = Check<Exact<Matches<unknown, {}>, 'value is not a State'>>

// Soundness: `AnyState`, `State` with `any` parameters, and untyped contract fields.
// @ts-expect-error `AnyState` must not silently satisfy contracts
export type _untypedAnyState = Check<Matches<AnyState, { events: PingEvent; asks: CounterAsks }>>
export type _msgUntypedAnyState = Check<
  Exact<Matches<AnyState, { events: PingEvent; asks: CounterAsks }>, 'state is untyped (AnyState or any events/asks)'>
>

// @ts-expect-error `State` with `any` events must fail
export type _anyEventsState = Check<Matches<State<{}, any, CounterAsks>, { events: PingEvent; asks: CounterAsks }>>
export type _msgAnyEventsState = Check<
  Exact<
    Matches<State<{}, any, CounterAsks>, { events: PingEvent; asks: CounterAsks }>,
    'state is untyped (AnyState or any events/asks)'
  >
>

// @ts-expect-error `State` with `any` asks must fail
export type _anyAsksState = Check<Matches<State<{}, PingEvent, any>, { events: PingEvent; asks: CounterAsks }>>
export type _msgAnyAsksState = Check<
  Exact<
    Matches<State<{}, PingEvent, any>, { events: PingEvent; asks: CounterAsks }>,
    'state is untyped (AnyState or any events/asks)'
  >
>

// @ts-expect-error `State` with `any` shape must fail
export type _anyShapeState = Check<Matches<State<any, PingEvent, CounterAsks>, { events: PingEvent; asks: CounterAsks }>>

// @ts-expect-error `State` with `any` given must fail
export type _anyGivenState = Check<Matches<State<{}, PingEvent, CounterAsks, any>, { events: PingEvent; asks: CounterAsks }>>

// @ts-expect-error contract with `any` events must fail
export type _anyContractEvents = Check<Matches<typeof emptyState, { events: any }>>
export type _msgAnyContractEvents = Check<Exact<Matches<typeof emptyState, { events: any }>, 'contract is untyped (any)'>>

// @ts-expect-error contract with `any` asks must fail
export type _anyContractAsks = Check<Matches<typeof emptyState, { asks: any }>>

// @ts-expect-error contract with `any` allow must fail
export type _anyContractAllow = Check<Matches<typeof emptyState, { allow: any }>>

// @ts-expect-error `never` contract must fail
export type _neverContract = Check<Matches<typeof emptyState, never>>
export type _msgNeverContract = Check<Exact<Matches<typeof emptyState, never>, 'contract is untyped (never)'>>

// @ts-expect-error `AnyState` started child must not silently allow arbitrary extra events
export type _anyStartedChild = Check<Matches<State<{ starts: { c: AnyState } }, { type: 'SNEAKY' }, {}>, {}>>
export type _msgAnyStartedChild = Check<
  Exact<
    Matches<State<{ starts: { c: AnyState } }, { type: 'SNEAKY' }, {}>, {}>,
    'state accepts unexpected event "SNEAKY"'
  >
>

// Soundness: non-matching union of `State`s must fail.
// @ts-expect-error union of states where neither satisfies the full contract must fail
export type _splitUnion = Check<Matches<typeof onlyAState | typeof onlyBState, { events: { type: 'A' } | { type: 'B' } }>>
export type _msgSplitUnion = Check<
  Exact<
    Matches<typeof onlyAState | typeof onlyBState, { events: { type: 'A' } | { type: 'B' } }>,
    'state is missing contract event "B"' | 'state is missing contract event "A"'
  >
>

// Event mismatches: missing, unexpected, payload drift (contract event and allowed event).
// @ts-expect-error missing required incoming event in the state
export type _missingEvent = Check<Matches<typeof fullState, { events: PingEvent | { type: 'MISSING' }; asks: CounterAsks; allow: HostEvent }>>
export type _msgMissingEvent = Check<
  Exact<
    Matches<typeof fullState, { events: PingEvent | { type: 'MISSING' }; asks: CounterAsks; allow: HostEvent }>,
    'state is missing contract event "MISSING"'
  >
>

// @ts-expect-error extra unallowed event accepted by the state
export type _extraEvent = Check<Matches<typeof fullState, { events: PingEvent; asks: CounterAsks }>>
export type _msgExtraEvent = Check<
  Exact<
    Matches<typeof fullState, { events: PingEvent; asks: CounterAsks }>,
    'state accepts unexpected event "SEND_STATE"' | 'state accepts unexpected event "PACK_CHANGED"'
  >
>

// @ts-expect-error event payload drift on existing event type
export type _badEventPayload = Check<Matches<typeof fullState, { events: { type: 'PING'; seq: string } | { type: 'RESET' }; asks: CounterAsks; allow: HostEvent }>>
export type _msgBadEventPayload = Check<
  Exact<
    Matches<typeof fullState, { events: { type: 'PING'; seq: string } | { type: 'RESET' }; asks: CounterAsks; allow: HostEvent }>,
    'state event "PING" payload does not match the contract'
  >
>

// @ts-expect-error allowed-only event payload drift
export type _badAllowPayload = Check<Matches<typeof fullState, { events: PingEvent; asks: CounterAsks; allow: { type: 'SEND_STATE' } | { type: 'PACK_CHANGED'; packId: number } }>>
export type _msgBadAllowPayload = Check<
  Exact<
    Matches<
      typeof fullState,
      { events: PingEvent; asks: CounterAsks; allow: { type: 'SEND_STATE' } | { type: 'PACK_CHANGED'; packId: number } }
    >,
    'state event "PACK_CHANGED" payload does not match the contract'
  >
>

// @ts-expect-error allowed-only event with extra required field on state must fail (bidirectional check)
export type _extraFieldOnAllowEvent = Check<Matches<State<{}, { type: 'SEND_STATE'; bogus: number }, {}>, { allow: HostEvent }>>
export type _msgExtraFieldOnAllowEvent = Check<
  Exact<
    Matches<State<{}, { type: 'SEND_STATE'; bogus: number }, {}>, { allow: HostEvent }>,
    'state event "SEND_STATE" payload does not match the contract'
  >
>

// Ask mismatches: missing, extra, args, answer, refuses, progress, and `any` ask field smuggling.
// @ts-expect-error missing contract ask on state
export type _missingAsk = Check<Matches<typeof emptyState, { asks: { PING: { args: {}; answer: void } } }>>
export type _msgMissingAsk = Check<
  Exact<Matches<typeof emptyState, { asks: { PING: { args: {}; answer: void } } }>, 'state is missing contract ask "PING"'>
>

// @ts-expect-error extra ask answered by state
export type _extraAsk = Check<Matches<typeof fullState, { events: PingEvent; asks: { READ: { args: {}; answer: number }; SAVE: CounterAsks['SAVE'] }; allow: HostEvent }>>
export type _msgExtraAsk = Check<
  Exact<
    Matches<
      typeof fullState,
      { events: PingEvent; asks: { READ: { args: {}; answer: number }; SAVE: CounterAsks['SAVE'] }; allow: HostEvent }
    >,
    'state answers unexpected ask "ADD"'
  >
>

// @ts-expect-error ask args mismatch
export type _wrongAskArgs = Check<Matches<typeof fullState, { events: PingEvent; asks: { READ: CounterAsks['READ']; ADD: { args: { by: string }; answer: number }; SAVE: CounterAsks['SAVE'] }; allow: HostEvent }>>
export type _msgWrongAskArgs = Check<
  Exact<
    Matches<
      typeof fullState,
      {
        events: PingEvent
        asks: { READ: CounterAsks['READ']; ADD: { args: { by: string }; answer: number }; SAVE: CounterAsks['SAVE'] }
        allow: HostEvent
      }
    >,
    'state ask "ADD" args do not match the contract'
  >
>

// @ts-expect-error ask answer mismatch
export type _wrongAskAnswer = Check<Matches<typeof fullState, { events: PingEvent; asks: { READ: { args: {}; answer: string }; ADD: CounterAsks['ADD']; SAVE: CounterAsks['SAVE'] }; allow: HostEvent }>>
export type _msgWrongAskAnswer = Check<
  Exact<
    Matches<
      typeof fullState,
      {
        events: PingEvent
        asks: { READ: { args: {}; answer: string }; ADD: CounterAsks['ADD']; SAVE: CounterAsks['SAVE'] }
        allow: HostEvent
      }
    >,
    'state ask "READ" answer does not match the contract'
  >
>

// @ts-expect-error ask refuses mismatch
export type _wrongAskRefuses = Check<Matches<typeof fullState, { events: PingEvent; asks: { READ: CounterAsks['READ']; ADD: CounterAsks['ADD']; SAVE: { args: { name: string }; answer: void; refuses: 'conflict'; progress: number } }; allow: HostEvent }>>
export type _msgWrongAskRefuses = Check<
  Exact<
    Matches<
      typeof fullState,
      {
        events: PingEvent
        asks: {
          READ: CounterAsks['READ']
          ADD: CounterAsks['ADD']
          SAVE: { args: { name: string }; answer: void; refuses: 'conflict'; progress: number }
        }
        allow: HostEvent
      }
    >,
    'state ask "SAVE" refuses do not match the contract'
  >
>

// @ts-expect-error ask progress mismatch
export type _wrongAskProgress = Check<Matches<typeof fullState, { events: PingEvent; asks: { READ: CounterAsks['READ']; ADD: CounterAsks['ADD']; SAVE: { args: { name: string }; answer: void; refuses: 'conflict' | 'invalid'; progress: string } }; allow: HostEvent }>>
export type _msgWrongAskProgress = Check<
  Exact<
    Matches<
      typeof fullState,
      {
        events: PingEvent
        asks: {
          READ: CounterAsks['READ']
          ADD: CounterAsks['ADD']
          SAVE: { args: { name: string }; answer: void; refuses: 'conflict' | 'invalid'; progress: string }
        }
        allow: HostEvent
      }
    >,
    'state ask "SAVE" progress does not match the contract'
  >
>

// @ts-expect-error ask args `any` must not match typed args
export type _anyAskArgs = Check<Matches<State<{}, never, { ADD: { args: any; answer: number } }>, { asks: { ADD: { args: { by: number }; answer: number } } }>>
export type _msgAnyAskArgs = Check<
  Exact<
    Matches<State<{}, never, { ADD: { args: any; answer: number } }>, { asks: { ADD: { args: { by: number }; answer: number } } }>,
    'state ask "ADD" args do not match the contract'
  >
>

// Opt-in `reports` mismatches.
// @ts-expect-error missing contract report
export type _missingReport = Check<Matches<typeof emptyState, { reports: ChildReport }>>
export type _msgMissingReport = Check<
  Exact<Matches<typeof emptyState, { reports: ChildReport }>, 'state is missing contract report "CHILD_READY"'>
>

// @ts-expect-error unexpected report when contract expects `reports: never`
export type _extraReport = Check<Matches<typeof givenChild, { events: { type: 'GO' }; reports: never }>>
export type _msgExtraReport = Check<
  Exact<Matches<typeof givenChild, { events: { type: 'GO' }; reports: never }>, 'state declares unexpected report "CHILD_READY"'>
>

// @ts-expect-error report payload drift
export type _badReportPayload = Check<Matches<typeof givenChild, { events: { type: 'GO' }; reports: { type: 'CHILD_READY'; from: number } }>>
export type _msgBadReportPayload = Check<
  Exact<
    Matches<typeof givenChild, { events: { type: 'GO' }; reports: { type: 'CHILD_READY'; from: number } }>,
    'state report "CHILD_READY" payload does not match the contract'
  >
>

// Opt-in `given` mismatches.
// @ts-expect-error state requires unexpected given field when contract specifies `given: never`
export type _extraGiven = Check<Matches<typeof givenChild, { events: { type: 'GO' }; given: never }>>
export type _msgExtraGiven = Check<
  Exact<Matches<typeof givenChild, { events: { type: 'GO' }; given: never }>, 'state requires unexpected given field "userId"'>
>

// @ts-expect-error state is missing contract given field
export type _missingGiven = Check<Matches<typeof givenChild, { events: { type: 'GO' }; given: 'userId' | 'orgId' }>>
export type _msgMissingGiven = Check<
  Exact<
    Matches<typeof givenChild, { events: { type: 'GO' }; given: 'userId' | 'orgId' }>,
    'state is missing contract given field "orgId"'
  >
>
