// A read or a write of a state's own: work given where a system and an ask go, typed by what it takes and gives.
// Compiled by `npm run typecheck`, never run: each `@ts-expect-error` is a line that must not compile, and one that
// compiled would fail the check as an unused directive.

import { forNet, type OwnWork, type WorkFailure, type WorkScope } from '../src/index.ts'
type Asks = { FIND: { args: { id: string }; answer: string } }
type Net = { systems: { finder: { events: never; asks: Asks } }; surfaces: {}; views: {} }
const state = forNet<Net>()
declare const client: { exists(id: string, signal: AbortSignal): Promise<boolean>; packs(): Promise<{ id: string }[]> }
const pingWork: OwnWork<string, number> = (id: string, scope: WorkScope) => { void scope.signal; return id.length }
// What it gives is the outcome's value, what it takes is what `args` makes, and a call's input and key are in scope.
export const own = state<{ data: { id: string; ids: string[]; exists: boolean | null; packs: Record<string, true>; error: WorkFailure | null }; calls: { save: { single: { text: string } }; ping: { single: string }; batch: { many: string[] }; open: 'each' } }>()({
  data: { id: 'x', ids: [], exists: null, packs: {}, error: null },
  loads: (load) => ({
    exists: load((id: string, { signal }) => client.exists(id, signal), {
      from: ['id'], args: ({ id }) => id,
      done: (outcome) => (outcome.ok ? { data: { exists: outcome.value } } : { data: { error: outcome.failure } }),
    }),
    packs: load(() => client.packs(), { from: [], done: (outcome) => (outcome.ok ? { data: { packs: Object.fromEntries(outcome.value.map((p) => [p.id, true as const])) } } : undefined) }),
    each: load((key: string) => key.length, { each: 'packs', args: (key) => key, done: (outcome, { key }) => { const n: number = outcome.ok ? outcome.value : -1; void n; void key } }),
    readonlyIds: load((ids: readonly string[]) => ids.length, { from: ['ids'], args: ({ ids }) => ids, done: () => {} }),
    copiedIds: load((ids: string[]) => ids.length, { from: ['ids'], args: ({ ids }) => [...ids], done: () => {} }),
  }),
  calls: ({ single, each, many }) => ({
    save: single(async ({ text }: { text: string }) => text.length, { done: (outcome, { input }) => { const n: number = outcome.ok ? outcome.value : 0; void n; void input.text } }),
    ping: single(pingWork, { done: () => {} }),
    batch: many((ids: readonly string[]) => ids.length, { done: () => {} }),
    open: each((key: string) => key, { args: (key) => key, done: () => {} }),
  }),
})
// An ask of a system is checked as it always was beside it.
export const typo = state<{ data: { id: string } }>()({
  data: { id: 'x' },
  // @ts-expect-error an ask nobody answers
  loads: (load) => ({ f: load('finder', 'FINDD', { from: ['id'], args: ({ id }) => ({ id }), done: () => {} }) }),
})
// What `args` makes has to be what the work takes.
export const badArgs = state<{ data: { id: string } }>()({
  data: { id: 'x' },
  // @ts-expect-error args must make what the work takes
  loads: (load) => ({ f: load((n: number) => n, { from: ['id'], args: ({ id }) => id, done: () => {} }) }),
})
// What it gives is what the outcome holds: a number is not a string.
export const badValue = state<{ data: { name: string } }>()({
  data: { name: '' },
  // @ts-expect-error the work gives a number
  loads: (load) => ({ f: load(() => 1, { from: [], done: (outcome) => (outcome.ok ? { data: { name: outcome.value } } : undefined) }) }),
})
// A write's work is called with what `args` makes of its input.
export const badInput = state<{ data: { n: number }; calls: { save: { single: { text: string } } } }>()({
  data: { n: 0 },
  // @ts-expect-error the work takes a number, and the input is not one
  calls: ({ single }) => ({ save: single((n: number) => n, { done: () => {} }) }),
})
// What the work takes is read off its parameter and not worked out from `args`: left unwritten, it is `unknown`.
declare const exists: (id: string) => Promise<boolean>
export const unwritten = state<{ data: { id: string } }>()({
  data: { id: '' },
  // @ts-expect-error the parameter is written with no type, so it is unknown and not a string
  loads: (load) => ({ e: load((id) => exists(id), { from: ['id'], args: ({ id }) => id, done: () => {} }) }),
})
// Frozen data or input arrays cannot be handed to work typed as taking a mutable array.
export const frozenLoad = state<{ data: { ids: string[] } }>()({
  data: { ids: [] },
  // @ts-expect-error readonly string[] from data is not assignable to mutable string[]
  loads: (load) => ({ bad: load((ids: string[]) => ids.push('x'), { from: ['ids'], args: ({ ids }) => ids, done: () => {} }) }),
})
export const frozenCall = state<{ data: { n: number }; calls: { batch: { single: string[] } } }>()({
  data: { n: 0 },
  // @ts-expect-error readonly string[] input cannot be omitted into mutable string[]
  calls: ({ single }) => ({ batch: single((ids: string[]) => ids.push('x'), { done: () => {} }) }),
})
