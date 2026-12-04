// Per-state invariants (`Def.invariants`): pure predicates over the frozen committed snapshot narrowed to the state.
// Compiled by `npm run typecheck`, never run: each `@ts-expect-error` is a line that must not compile, and one that
// compiled would fail the check as an unused directive.

import { state } from '../src/index.ts'

type CheckoutShape = {
  data: { items: { price: number }[]; total: number }
  calls: { pay: 'single' }
  states: {
    editing: {}
    ready: { data: { confirmed: boolean } }
    nested: {
      states: {
        a: { data: { aVal: number } }
        b: { data: { bVal: string } }
      }
    }
  }
}

export const checkout = state<CheckoutShape>()({
  data: { items: [], total: 0 },
  initial: 'editing',
  calls: ({ single }) => ({ pay: single({ work: () => 'ok', done: () => {} }) }),
  invariants: {
    'total matches items': ({ data, pending }) => {
      const paying: boolean = pending.pay
      void paying
      return data.total === data.items.reduce((sum, item) => sum + item.price, 0)
    },
    'string reason allowed': ({ at, data }) => (data.total >= 0 ? true : `negative total in ${at}`),
  },
  states: {
    editing: {},
    ready: {
      data: { confirmed: false },
      invariants: {
        'ready sees substate data': ({ at, data }) => {
          const path: 'ready' = at
          void path
          return data.confirmed && data.items.length > 0
        },
      },
    },
    nested: {
      initial: 'a',
      invariants: {
        'compound sees child union': ({ at }) => at === 'nested.a' || at === 'nested.b',
      },
      states: {
        a: { data: { aVal: 1 } },
        b: { data: { bVal: 'x' } },
      },
    },
  },
})

export const cannotMutate = state<{ data: { items: number[] } }>()({
  data: { items: [] },
  invariants: {
    bad: ({ data }) => {
      // @ts-expect-error invariant receives deeply readonly data
      data.items.push(1)
      return true
    },
  },
})

export const noScopeArg = state<{ data: { n: number } }>()({
  data: { n: 0 },
  invariants: {
    // @ts-expect-error invariants take only the snapshot, never a Scope
    bad: (_value, _scope: object) => true,
  },
})

export const mustReturnBoolOrString = state<{ data: { n: number } }>()({
  data: { n: 0 },
  invariants: {
    // @ts-expect-error invariant must return boolean or string
    bad: ({ data }) => data.n,
  },
})

export const badThis = state<{ data: { n: number } }>()({
  data: { n: 0 },
  invariants: {
    // @ts-expect-error invariant callbacks are typed `this: void`
    bad(this: { x: number }) {
      return this.x > 0
    },
  },
})
