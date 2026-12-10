// Typed `givenOf<T>()`, `InferShape<T>`, named-key `state.of` / `net.stateOf`, and plain terminology aliases
// (`Snapshot`, `Causation`, `AbortSignal`). Nothing here runs.
import {
  defineNet,
  given,
  givenOf,
  state,
  system,
  type AbortSignal,
  type Causation,
  type Dropped,
  type GivenField,
  type InferShape,
  type Shown,
  type Snapshot,
  type Tie,
} from '../package/index.ts'

// 0. `given` stays the contract unique symbol (not a callable function)
export const bareGivenSymbol: symbol = given

// 1. Typed `givenOf<T>()` + `InferShape<T>` — no duplicate `type Shape` or separate `given` block
const rootData = {
  id: givenOf<string>(),
  selectedId: givenOf<string | null>(),
  count: 0,
  tags: [] as readonly string[],
}
const activeData = {
  startedAt: givenOf<number>(),
  label: '',
}

type CounterShape = InferShape<{
  data: typeof rootData
  initial: 'idle'
  states: {
    idle: {}
    active: { data: typeof activeData }
  }
}>

type CounterEvent = { type: 'START' } | { type: 'INC' } | { type: 'STOP' }
type CounterInternal = { type: 'DONE' }

// 2. Named-key `state.of<{ shape, events, internal }>()` — zero `Record<never, never>` placeholder for omitted `asks`
export const counter = state.of<{
  shape: CounterShape
  events: CounterEvent
  internal: CounterInternal
}>()({
  data: rootData,
  initial: 'idle',
  on: {
    START: (_ev, { now }) => ({ at: 'active', data: { startedAt: now } }),
    INC: (_ev, { data, raise }) => {
      data.id satisfies string
      data.selectedId satisfies string | null
      data.count satisfies number
      raise({ type: 'DONE' })
      return { data: { count: data.count + 1 } }
    },
    STOP: () => ({ at: 'idle' }),
  },
  internal: {
    DONE: () => ({ at: 'idle' }),
  },
  states: {
    idle: {},
    active: {
      data: activeData,
      on: {
        INC: (_ev, { data }) => {
          data.startedAt satisfies number
          data.label satisfies string
          return { data: { count: data.count + 1 } }
        },
      },
    },
  },
})

// System start enforces `givenOf<T>()` fields extracted by `InferShape`
const sys = system()
const handle = sys.start('c', counter, { id: 'doc-1', selectedId: null })
// @ts-expect-error missing required given fields
sys.start('c2', counter)
// @ts-expect-error wrong type for given field `id`
sys.start('c3', counter, { id: 123, selectedId: null })

// Explicit `Shape` accepts both bare `given` and typed `givenOf<T>()`, and rejects mismatched `T`
export const explicitOk = state<{ given: { id: string; tag: string } }>()({
  data: {
    id: given,
    tag: givenOf<string>(),
  },
})
export const explicitMismatch = state<{ given: { id: string } }>()({
  data: {
    // @ts-expect-error givenOf<number>() does not match Shape['given']['id']: string
    id: givenOf<number>(),
  },
})

// Regression: InferShape extracts optional GivenField keys into `given` without leaking `GivenField` into `data`,
// and does not misclassify `undefined`-typed fields as `given`.
type OptionalGivenShape = InferShape<{
  data: {
    id?: GivenField<string>
    empty: undefined
    note?: string
    count: number
  }
}>
export const optionalGivenState = state.of<{ shape: OptionalGivenShape; events: { type: 'CHECK' } }>()({
  data: { id: given, empty: undefined, count: 0 },
  on: {
    CHECK: (_ev, { data }) => {
      const idCheck: string | undefined = data.id
      const emptyCheck: undefined = data.empty
      const noteCheck: string | undefined = data.note
      const countCheck: number = data.count
      void [idCheck, emptyCheck, noteCheck, countCheck]
      // @ts-expect-error `id` was unwrapped from GivenField<string>, not left as a symbol
      const bad: symbol = data.id
      void bad
    },
  },
})
sys.start('og-ok', optionalGivenState, { id: 'abc' })
sys.start('og-undef', optionalGivenState, { id: undefined })
// @ts-expect-error missing required given field `id` extracted from optional GivenField
sys.start('og-missing', optionalGivenState)

// `state.of` with asks only (no `events`, no `internal`, no `never` placeholders)
export const svc = state.of<{
  shape: InferShape<{ data: { n: number } }>
  asks: { GET: { answer: number } }
}>()({
  data: { n: 1 },
  answers: { GET: (_args, { data }) => data.n },
})

// `net.stateOf` inside `defineNet`
type AppNet = {
  here: { log: { events: { type: 'LINE'; text: string } } }
  peers: { git: { events: { type: 'SYNC' } } }
  views: {}
}
const appNet = defineNet<AppNet>({ peers: { git: true } })

export const netChild = appNet.stateOf<{
  shape: InferShape<{ data: { id: GivenField<string>; count: number } }>
  events: { type: 'PING' }
  internal: { type: 'FLUSH' }
}>()({
  data: { id: givenOf<string>(), count: 0 },
  on: {
    PING: (_ev, { tell, raise }) => {
      tell('log', { type: 'LINE', text: 'hi' })
      tell('git', { type: 'SYNC' })
      raise({ type: 'FLUSH' })
    },
  },
  internal: { FLUSH: () => undefined },
})

// 3. Plain terminology aliases (`Snapshot`, `Causation`, `AbortSignal`) match legacy names bidirectionally
export const readSnap = (): Snapshot<CounterShape> | undefined => sys.read(handle)
declare const shownVal: Shown<CounterShape>
export const snapFromShown: Snapshot<CounterShape> = shownVal
export const shownFromSnap: Shown<CounterShape> = snapFromShown

declare const tieVal: Tie
export const causationFromTie: Causation = tieVal
export const tieFromCausation: Tie = causationFromTie

declare const droppedVal: Dropped
export const signalFromDropped: AbortSignal = droppedVal
export const droppedFromSignal: Dropped = signalFromDropped
