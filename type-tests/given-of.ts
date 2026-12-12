// Typed `givenOf<T>()` and `InferShape<T>`: carrying required entry field types inline using the contract's own
// `given` symbol. Nothing here runs.
import { given, givenOf, state, system, type GivenField, type InferShape } from '../package/index.ts'

// 0. `given` stays the contract unique symbol (not a callable function)
export const bareGivenSymbol: symbol = given

// 1. Typed `givenOf<T>()` + `InferShape<T>` — splits given fields from initialized data, recursively across states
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

export const counter = state<CounterShape, CounterEvent, {}, CounterInternal>()({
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
void handle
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
export const explicitNarrowMismatch = state<{ given: { id: string } }>()({
  data: {
    // @ts-expect-error GivenField is invariant: givenOf<'fixed'>() does not match Shape['given']['id']: string
    id: givenOf<'fixed'>(),
  },
})

// Optional `GivenField<T>` key in `InferShape<T>`
type WithOptionalGiven = InferShape<{
  data: { readonly id: GivenField<string>; readonly note?: GivenField<string>; readonly count: number }
}>
export const optionalGiven = state<WithOptionalGiven>()({
  data: { id: givenOf<string>(), note: givenOf<string | undefined>(), count: 0 },
})
sys.start('o1', optionalGiven, { id: 'a', note: undefined })
sys.start('o2', optionalGiven, { id: 'a', note: 'hi' })
// @ts-expect-error wrong type for optional given field `note`
sys.start('o3', optionalGiven, { id: 'a', note: 42 })

// `any`-typed initialized fields stay in `data` (never misclassified as `given`), while `givenOf<any>()` stays in `given`
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const anyData = { loose: 0 as any, id: givenOf<string>(), extra: givenOf<any>() }
type AnyShape = InferShape<{ data: typeof anyData }>
export const anyState = state<AnyShape>()({ data: anyData })
sys.start('a1', anyState, { id: 'ok', extra: 1 })
// @ts-expect-error missing required `extra` (from `givenOf<any>()`)
sys.start('a2', anyState, { id: 'ok' })

// `undefined`-typed initialized fields stay in `data` (never misclassified as `given`)
const undefData = { id: givenOf<string>(), empty: undefined as undefined }
type UndefShape = InferShape<{ data: typeof undefData }>
export const undefState = state<UndefShape>()({ data: undefData })
sys.start('u1', undefState, { id: 'ok' })
