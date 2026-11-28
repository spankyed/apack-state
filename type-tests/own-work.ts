// A read or a write of a state's own: work given where a system and an ask go, typed by what it takes and gives.
// Compiled by `npm run typecheck`, never run: each `@ts-expect-error` is a line that must not compile, and one that
// compiled would fail the check as an unused directive.

import { forNet } from '../src/index.ts'
type Asks = { FIND: { args: { id: string }; answer: string } }
type Net = { systems: { finder: { events: never; asks: Asks } }; surfaces: {}; views: {} }
const state = forNet<Net>()
declare const client: { exists(id: string, signal: AbortSignal): Promise<boolean>; packs(): Promise<{ id: string }[]> }
// What it gives is the outcome's value, what it takes is what `args` makes, and a call's input and key are in scope.
export const own = state<{ data: { id: string; exists: boolean | null; packs: Record<string, true>; error: string | null }; calls: { save: { single: { text: string } }; open: 'each' } }>()({
  data: { id: 'x', exists: null, packs: {}, error: null },
  loads: (load) => ({
    exists: load((id: string, { signal }) => client.exists(id, signal), {
      from: ['id'], args: ({ id }) => id,
      done: (outcome) => (outcome.ok ? { data: { exists: outcome.value } } : { data: { error: outcome.failure.message } }),
    }),
    packs: load(() => client.packs(), { from: [], done: (outcome) => (outcome.ok ? { data: { packs: Object.fromEntries(outcome.value.map((p) => [p.id, true as const])) } } : undefined) }),
    each: load((key: string) => key.length, { each: 'packs', args: (key) => key, done: (outcome, { key }) => { const n: number = outcome.ok ? outcome.value : -1; void n; void key } }),
  }),
  calls: ({ single, each }) => ({
    save: single(async ({ text }: { text: string }) => text.length, { done: (outcome, { input }) => { const n: number = outcome.ok ? outcome.value : 0; void n; void input.text } }),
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
