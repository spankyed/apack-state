// Typed `given<T>()`, `InferShape<T>`, named-key `state.of` / `net.stateOf`, and plain terminology aliases
// (`Snapshot`, `Causation`, `AbortSignal`). Nothing here runs.
import {
  defineNet,
  given,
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

// 1. Typed `given<T>()` + `InferShape<T>` — no duplicate `type Shape` or separate `given` block
const rootData = {
  id: given<string>(),
  selectedId: given<string | null>(),
  count: 0,
  tags: [] as readonly string[],
}
const activeData = {
  startedAt: given<number>(),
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

// System start enforces `given<T>()` fields extracted by `InferShape`
const sys = system()
const handle = sys.start('c', counter, { id: 'doc-1', selectedId: null })
// @ts-expect-error missing required given fields
sys.start('c2', counter)
// @ts-expect-error wrong type for given field `id`
sys.start('c3', counter, { id: 123, selectedId: null })

// Explicit `Shape` also accepts typed `given<T>()` and rejects mismatched `T`
export const explicitMismatch = state<{ given: { id: string } }>()({
  data: {
    // @ts-expect-error given<number>() does not match Shape['given']['id']: string
    id: given<number>(),
  },
})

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
  data: { id: given<string>(), count: 0 },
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
