// What a state's invariants are given and give, each refusal under the `@ts-expect-error` that fails the build if it
// compiles. Nothing here runs.
import { state, type Seen } from '../door/index.ts'

const counted = state<{ data: { n: number } }>()

// holds: data.invariants-observe
export const invariants = [
  counted({
    data: { n: 0 },
    invariants: {
      held: ({ at }) => at === '',
      reasoned: ({ at, data }) => (Object.keys(data).length > 0 ? true : `nothing in ${at}`),
    },
  }),
  counted({
    data: { n: 0 },
    invariants: {
      // @ts-expect-error an invariant is given what was committed, and no scope to act in
      scoped: (_value: { readonly at: string }, _scope: unknown) => true,
    },
  }),
  counted({
    data: { n: 0 },
    invariants: {
      // @ts-expect-error it says whether it holds, or why not, and nothing else
      counted: ({ data }) => Object.keys(data).length,
    },
  }),
]

// An invariant reads the value of its run while its state is active: where it is, a path at or inside that state,
// and the fields of the states on that path, frozen through
type Checkout = {
  data: { items: { price: number }[]; total: number }
  states: {
    editing: {}
    ready: { data: { confirmed: boolean } }
    nested: { states: { a: { data: { aVal: number } }; b: { data: { bVal: string } } } }
  }
}
const data: Checkout['data'] = { items: [], total: 0 }
const states = {
  editing: {},
  ready: { data: { confirmed: false } },
  nested: { initial: 'a', states: { a: { data: { aVal: 1 } }, b: { data: { bVal: 'x' } } } },
} as const
const define = state<Checkout>()

// holds: data.invariant-typed
export const typed = [
  define({
    data,
    initial: 'editing',
    invariants: {
      'total matches items': ({ data }) => data.total === data.items.reduce((sum, item) => sum + item.price, 0),
      'a reason is text': ({ at, data }) => (data.total >= 0 ? true : `negative total in ${at}`),
      // The root is at any state with none inside it, and reads the fields of the one it is at once it knows
      'at a leaf': ({ at }) => at === 'editing' || at === 'ready' || at === 'nested.a' || at === 'nested.b',
      'narrowed by where it is': (value) => value.at !== 'ready' || value.data.confirmed || value.data.total === 0,
    },
    states: {
      ...states,
      ready: {
        data: { confirmed: false },
        invariants: {
          'ready sees its own and its ancestors’ fields': ({ at, data }) => {
            const path: 'ready' = at
            return path === 'ready' && (data.confirmed || data.items.length === 0)
          },
        },
      },
      nested: {
        ...states.nested,
        invariants: {
          'a compound state is at one of its children': ({ at }) => {
            const path: 'nested.a' | 'nested.b' = at
            return path === 'nested.a' || path === 'nested.b'
          },
          'and reads the child’s fields once it knows which': (value) =>
            value.at === 'nested.a' ? value.data.aVal >= 0 : value.data.bVal.length >= 0,
        },
      },
    },
  }),
  define({
    data,
    initial: 'editing',
    states: {
      ...states,
      ready: {
        data: { confirmed: false },
        invariants: {
          // @ts-expect-error a state is at itself while it is active, and at no other
          elsewhere: ({ at }) => at === 'editing',
        },
      },
    },
  }),
  define({
    data,
    initial: 'editing',
    states: {
      ...states,
      editing: {
        invariants: {
          // @ts-expect-error and reads no field of a state off its path
          off: ({ data }) => data.confirmed,
        },
      },
    },
  }),
  define({
    data,
    initial: 'editing',
    states: {
      ...states,
      nested: {
        ...states.nested,
        invariants: {
          // @ts-expect-error a compound state reads a child's field only once it knows it is there
          child: ({ data }) => data.aVal > 0,
        },
      },
    },
  }),
  define({
    data,
    initial: 'editing',
    invariants: {
      // @ts-expect-error what an invariant reads is frozen through: a list it holds is not changed in place
      pushes: ({ data }) => data.items.push({ price: 1 }) > 0,
    },
    states,
  }),
  define({
    data,
    initial: 'editing',
    invariants: {
      // @ts-expect-error nor is a field of an object it holds assigned
      assigns: ({ data }) => data.items[0] === undefined || (data.items[0].price = 1) > 0,
    },
    states,
  }),
  define({
    data,
    initial: 'editing',
    invariants: {
      // @ts-expect-error an invariant takes the value alone, and no scope
      scoped: (_value, _scope: object) => true,
    },
    states,
  }),
  define({
    data,
    initial: 'editing',
    invariants: {
      // @ts-expect-error and gives whether it holds, or why not as text
      counted: ({ data }) => data.total,
    },
    states,
  }),
]

// Where a state is active is a state with none inside it, never one that has states of its own
type Nested = { data: {}; initial: 'a'; states: { a: { initial: 'b'; states: { b: {} } } } }
// holds: data.invariant-typed
export const leaves = [
  (): Seen<Nested, ''>['at'] => 'a.b',
  // @ts-expect-error a state with states inside it is never where an active state is
  (): Seen<Nested, ''>['at'] => 'a',
]
