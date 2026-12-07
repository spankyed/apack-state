// An answer that changes something: what it may change, and that the answer is still checked.
// Compiled by `npm run typecheck`, never run: each `@ts-expect-error` is a line that must not compile, and one that
// compiled would fail the check as an unused directive.

import { answered, given, type Answered } from '../src/index.ts'
import type * as from from '../checks/answer-check.mts'
declare const state: typeof from.state
type Counter = from.Counter
type CounterAsks = from.CounterAsks
type CounterEvent = from.CounterEvent

// What must not compile.
state<Counter, CounterEvent, CounterAsks>()({
  data: { count: 0 },
  initial: 'open',
  states: {
    open: {
      answers: {
        // @ts-expect-error after a wait, data is changed by editing a draft, not by giving fields worked out before it
        ADD_LATER: async (_, { data }) => answered('added' as const, { data: { count: data.count + 1 } }),
        // @ts-expect-error a move into `closed` has to give its reason
        CLOSE: () => answered('closed' as const, { at: 'closed' }),
        // @ts-expect-error the answer is still checked: this ask answers with a number
        ADD: () => answered('one', { data: { count: 1 } }),
        // @ts-expect-error single-arg answered() still checks the answer type against the ask declaration
        READ: () => answered('not-a-number'),
      },
    },
    closed: { data: { reason: given } },
  },
})

state<Counter, CounterEvent, CounterAsks>()({
  data: { count: 0 },
  initial: 'open',
  states: {
    open: {
      answers: {
        // @ts-expect-error async single-arg answered() still checks the answer type against the ask declaration
        ADD_LATER: async () => answered(123),
      },
    },
    closed: { data: { reason: given } },
  },
})

// Single-arg `answered(answer)` is valid in both sync and async answers with no state/data change.
declare const flag: boolean
const _singleParamAnswered: Answered<number> = answered(1)
const _conditionalAnswered: Answered<number, { data: { count: number } } | undefined> = answered(
  1,
  flag ? { data: { count: 1 } } : undefined,
)
// @ts-expect-error answered() requires at least an answer argument
const _emptyAnswered = answered()
void _singleParamAnswered
void _conditionalAnswered
void _emptyAnswered
state<Counter, CounterEvent, CounterAsks>()({
  data: { count: 0 },
  initial: 'open',
  states: {
    open: {
      answers: {
        READ: (_, { data }) => answered(data.count),
        ADD: (_, { data }) => answered(data.count, flag ? { data: { count: data.count + 1 } } : undefined),
        ADD_LATER: async () => answered('added'),
      },
    },
    closed: { data: { reason: given } },
  },
})

// After an await, a move's gained data accepts read-only values straight from `data`.
import { forNet, type AsksOf, type EventsOf, type ShapeOf } from '../src/index.ts'
type ListAsks = { FINISH: { args: {}; answer: 'done' } }
const listMachine = forNet()<{ data: { items: string[] }; states: { open: {}; done: { data: { snapshot: string[] } } } }, { type: 'RESET' }, ListAsks>()({
  data: { items: [] },
  initial: 'open',
  states: {
    open: {
      answers: {
        FINISH: async (_, { data }) => answered('done' as const, { at: 'done', data: { snapshot: data.items } }),
      },
    },
    done: { data: { snapshot: given } },
  },
})

// `ShapeOf`, `EventsOf`, and `AsksOf` extract the declared type parameters from a `State`.
const _shapeCheck: ShapeOf<typeof listMachine> = { data: { items: [] }, states: { open: {}, done: { data: { snapshot: [] } } } }
const _eventCheck: EventsOf<typeof listMachine> = { type: 'RESET' }
const _asksCheck: AsksOf<typeof listMachine> = { FINISH: { args: {}, answer: 'done' } }
// @ts-expect-error `EventsOf` extracts only the declared event union, not arbitrary event types
const _wrongEvent: EventsOf<typeof listMachine> = { type: 'NOPE' }
// @ts-expect-error `AsksOf` preserves the exact ask answer type
const _wrongAsks: AsksOf<typeof listMachine> = { FINISH: { args: {}, answer: 42 } }
void _shapeCheck; void _eventCheck; void _asksCheck; void _wrongEvent; void _wrongAsks

// Two-phase `answers: (answer) => ({ ... })` infers `work` -> `done` outcome and enforces key, sync `done`, and answer types.
state<Counter, CounterEvent, CounterAsks>()({
  data: { count: 0 },
  initial: 'open',
  states: {
    open: {
      answers: (answer) => ({
        READ: (_, { data }) => data.count,
        ADD_LATER: answer('ADD_LATER', {
          prepare: (args, { data }) => ({ after: args.after, base: data.count }),
          work: async (input) => ({ nextCount: input.base + 1, tag: input.after }),
          done: (outcome, { data }) => {
            if (!outcome.ok) return 'added' as const
            const n: number = outcome.value.nextCount
            return answered('added' as const, { data: { count: data.count + n } })
          },
        }),
      }),
    },
    closed: { data: { reason: given } },
  },
})

state<Counter, CounterEvent, CounterAsks>()({
  data: { count: 0 },
  initial: 'open',
  states: {
    open: {
      // @ts-expect-error two-phase answer name must match the property key
      answers: (answer) => ({
        READ: answer('ADD', {
          work: async () => 1,
          done: () => 1,
        }),
      }),
    },
    closed: { data: { reason: given } },
  },
})

state<Counter, CounterEvent, CounterAsks>()({
  data: { count: 0 },
  initial: 'open',
  states: {
    open: {
      answers: (answer) => ({
        ADD_LATER: answer('ADD_LATER', {
          work: async () => 'ok',
          // @ts-expect-error two-phase `done` must be synchronous and return the declared answer type
          done: async () => 'added' as const,
        }),
      }),
    },
    closed: { data: { reason: given } },
  },
})

state<Counter, CounterEvent, CounterAsks>()({
  data: { count: 0 },
  initial: 'open',
  states: {
    open: {
      answers: (answer) => ({
        // @ts-expect-error two-phase `prepare` must be synchronous and cannot return a Promise
        ADD_LATER: answer('ADD_LATER', {
          prepare: async (args) => ({ after: args.after }),
          work: async () => 'ok',
          done: () => 'added' as const,
        }),
      }),
    },
    closed: { data: { reason: given } },
  },
})

// Two-phase `work` accepts readonly `ProgressOf` updates just like regular `AskScope.progress`.
type ReadonlyProgAsks = { STREAM: { args: { tags: string[] }; answer: void; progress: { items: string[] } } }
state<{ data: { items: string[] } }, never, ReadonlyProgAsks>()({
  data: { items: ['a'] },
  answers: (answer) => ({
    STREAM: answer('STREAM', {
      prepare: (args, { data }) => ({ items: data.items, count: args.tags.length }),
      work: async (input, { progress }) => {
        progress({ items: input.items })
      },
      done: () => undefined,
    }),
  }),
})

// Single-arg `answered(answer)` works in both two-phase overloads (with and without `prepare`).
type UnknownAsks = {
  RAW: { args: {}; answer: unknown }
  RAW_PREP: { args: { id: string }; answer: unknown }
}
state<{ data: { n: number } }, never, UnknownAsks>()({
  data: { n: 0 },
  answers: (answer) => ({
    RAW: answer('RAW', {
      work: async () => ({ ok: true }) as unknown,
      done: (out) => answered(out.ok ? out.value : null),
    }),
    RAW_PREP: answer('RAW_PREP', {
      prepare: (args, { data }) => `${args.id}:${data.n}`,
      work: async (key) => ({ key }) as unknown,
      done: (out) => answered(out.ok ? out.value : null),
    }),
  }),
})

// A TwoPhaseAnswer built for one machine/state cannot be smuggled into another machine or a plain `answers` map.
const captureTwoPhase = () => {
  let stolen!: unknown
  state<Counter, CounterEvent, CounterAsks>()({
    data: { count: 0 },
    initial: 'open',
    states: {
      open: {
        answers: (answer) => {
          const entry = answer('READ', { work: async () => 1, done: (out) => (out.ok ? out.value : 0) })
          stolen = entry
          // Check smuggling inside a sibling state / other machine directly with the exact inferred type:
          type OtherShape = { data: { label: string } }
          state<OtherShape, never, { READ: { args: {}; answer: number } }>()({
            data: { label: 'x' },
            // @ts-expect-error two-phase answer from another machine cannot be reused across incompatible state shapes
            answers: () => ({ READ: entry }),
          })
          state<Counter, CounterEvent, CounterAsks>()({
            data: { count: 0 },
            initial: 'open',
            states: {
              open: {
                answers: {
                  // @ts-expect-error plain object `answers` rejects two-phase entries; use `(answer) => ({ ... })`
                  READ: entry,
                },
              },
              closed: { data: { reason: given } },
            },
          })
          return { READ: entry }
        },
      },
      closed: { data: { reason: given } },
    },
  })
  return stolen
}
void captureTwoPhase

// Track A RFC (§§2.1-2.4): kept refusal via `answered(refuse(...), next?)`, `prepare` EventScope + kept refusal narrowing,
// and `WorkScope.ask` typed against the Net.
type BusNet = {
  systems: { bus: { events: never; asks: { STOP: { args: { id: string }; answer: boolean } } } }
  surfaces: { packs: { events: { type: 'ENABLED'; enabled: boolean } } }
  views: {}
}
type PackAsks = {
  DISABLE: { args: { id: string }; answer: { id: string }; refuses: { busy: {}; refused: {} } }
}
forNet<BusNet>()<{ data: { n: number }; states: { open: {}; closed: {} } }, never, PackAsks>()({
  data: { n: 0 },
  initial: 'open',
  states: {
    open: {
      answers: (answer) => ({
        DISABLE: answer('DISABLE', {
          prepare: ({ id }, { broadcast, refuse }) => {
            if (!id) {
              broadcast('packs', { type: 'ENABLED', enabled: false })
              return answered(refuse('busy', 'empty'))
            }
            return { id }
          },
          work: async ({ id }, { ask }) => {
            const stopped = await ask('bus', 'STOP', { id })
            return stopped.ok ? stopped.value : false
          },
          done: (out, { args, data, broadcast, refuse }) => {
            broadcast('packs', { type: 'ENABLED', enabled: false })
            if (!out.ok || !out.value) return answered(refuse('refused', 'could not stop'), { data: { n: data.n + 1 } })
            return { id: args.id }
          },
        }),
      }),
    },
    closed: {},
  },
})

// Bare returned `refuse(...)` and plain `answered(new Error(...))` are rejected at compile time.
state<{ data: { n: number } }, never, PackAsks>()({
  data: { n: 0 },
  answers: {
    // @ts-expect-error bare return refuse(...) is rejected; throw refuse(...) to roll back or return answered(refuse(...)) to keep
    DISABLE: (_args, { refuse }) => refuse('busy', 'bare'),
  },
})
state<{ data: { n: number } }, never, PackAsks>()({
  data: { n: 0 },
  answers: {
    // @ts-expect-error plain Error is not an AskRefusal and cannot be passed to answered(...)
    DISABLE: () => answered(new Error('plain')),
  },
})
