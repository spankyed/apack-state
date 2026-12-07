// A read or a write of a state's own: work given where a system and an ask go, typed by what it takes and gives.
// Compiled by `npm run typecheck`, never run: each `@ts-expect-error` is a line that must not compile, and one that
// compiled would fail the check as an unused directive.

import { forNet, type OwnWork, type WorkFailure, type WorkScope } from '../src/index.ts'
type Asks = { FIND: { args: { id: string }; answer: string } }
type Net = { systems: { finder: { events: never; asks: Asks } }; surfaces: {}; views: {} }
const state = forNet<Net>()
declare const client: { exists(id: string, signal: AbortSignal): Promise<boolean>; packs(): Promise<{ id: string }[]> }
declare const workAsk: WorkScope['ask']
const pingWork: OwnWork<string, number> = (id: string, scope: WorkScope) => { void scope.signal; return id.length }
// Calling an `OwnWork<A, T>` (default `P = never`) with `{ signal, ask }` compiles without requiring `progress`.
void pingWork('u1', { signal: new AbortController().signal, ask: workAsk })
// Work sits inside options after `args`: its parameter is inferred from `args` (or `input` when `args` is omitted), preserving `readonly`.
export const own = state<{ data: { id: string; ids: string[]; box: { n: number }; exists: boolean | null; packs: Record<string, true>; error: WorkFailure | null }; calls: { save: { single: { text: string } }; ping: { single: string }; batch: { many: string[] }; open: 'each' } }>()({
  data: { id: 'x', ids: [], box: { n: 0 }, exists: null, packs: {}, error: null },
  loads: (load) => ({
    exists: load({
      from: ['id'],
      args: ({ id }) => id,
      work: (id, { signal }) => client.exists(id, signal),
      done: (outcome) => (outcome.ok ? { data: { exists: outcome.value } } : { data: { error: outcome.failure } }),
    }),
    maybeExists: load({
      from: ['id'],
      args: ({ id }) => (id ? id : null),
      work: (id, { signal }) => client.exists(id, signal),
      done: () => {},
    }),
    destructured: load({
      from: ['id', 'box'],
      args: ({ id, box }) => ({ id, n: box.n }),
      work: ({ id, n }) => `${id}:${n}`,
      done: (outcome) => { const s: string = outcome.ok ? outcome.value : ''; void s },
    }),
    packs: load({ from: [], work: () => client.packs(), done: (outcome) => (outcome.ok ? { data: { packs: Object.fromEntries(outcome.value.map((p) => [p.id, true as const])) } } : undefined) }),
    each: load({ each: 'packs', args: (key) => key, work: (key) => key.length, done: (outcome, { key }) => { const n: number = outcome.ok ? outcome.value : -1; void n; void key } }),
    readonlyIds: load({ from: ['ids'], args: ({ ids }) => ids, work: (ids) => ids.length, done: () => {} }),
    copiedIds: load({ from: ['ids'], args: ({ ids }) => [...ids], work: (ids) => ids.push('a'), done: () => {} }),
    polledWithArgs: load({ from: ['id'], every: 500, args: ({ id }) => id, work: (id) => id.length, done: () => {} }),
    polledNoArgs: load({ every: 1000, work: () => client.packs(), done: () => {} }),
    polledEach: load({ each: 'packs', every: 250, args: (key) => key, work: (key) => key.length, done: () => {} }),
    polledAfter: load({ every: { ms: 1000, first: 'after' }, work: () => client.packs(), done: () => {} }),
  }),
  calls: ({ single, each, many }) => ({
    save: single({ work: async ({ text }) => text.length, done: (outcome, { input }) => { const n: number = outcome.ok ? outcome.value : 0; void n; void input.text } }),
    ping: single({ work: pingWork, done: () => {} }),
    batch: many({ work: (ids) => ids.length, done: () => {} }),
    open: each({ args: (key) => key, work: (key) => key.length, done: () => {} }),
  }),
})
// An ask of a system is checked as it always was beside it.
export const typo = state<{ data: { id: string } }>()({
  data: { id: 'x' },
  // @ts-expect-error an ask nobody answers
  loads: (load) => ({ f: load('finder', 'FINDD', { from: ['id'], args: ({ id }) => ({ id }), done: () => {} }) }),
})
// What `args` makes has to match what `work` takes.
export const badArgs = state<{ data: { id: string } }>()({
  data: { id: 'x' },
  // @ts-expect-error args returns a string, not a number
  loads: (load) => ({ f: load({ from: ['id'], args: ({ id }) => id, work: (n: number) => n, done: () => {} }) }),
})
// What it gives is what the outcome holds: a number is not a string.
export const badValue = state<{ data: { name: string } }>()({
  data: { name: '' },
  // @ts-expect-error the work gives a number
  loads: (load) => ({ f: load({ from: [], work: () => 1, done: (outcome) => (outcome.ok ? { data: { name: outcome.value } } : undefined) }) }),
})
// A call without `args` hands the call's input directly to `work`.
export const badInput = state<{ data: { n: number }; calls: { save: { single: { text: string } } } }>()({
  data: { n: 0 },
  // @ts-expect-error the work takes a number, and the input is not one
  calls: ({ single }) => ({ save: single({ work: (n: number) => n, done: () => {} }) }),
})
// Frozen data arrays and objects cannot be mutated inside `work`.
export const frozenLoadArray = state<{ data: { ids: string[] } }>()({
  data: { ids: [] },
  // @ts-expect-error readonly string[] from data does not allow push
  loads: (load) => ({ bad: load({ from: ['ids'], args: ({ ids }) => ids, work: (ids) => ids.push('x'), done: () => {} }) }),
})
export const frozenLoadObject = state<{ data: { box: { n: number } } }>()({
  data: { box: { n: 0 } },
  // @ts-expect-error readonly object property from data cannot be assigned
  loads: (load) => ({ bad: load({ from: ['box'], args: ({ box }) => box, work: (box) => { box.n = 1 }, done: () => {} }) }),
})
export const frozenCallObject = state<{ data: { n: number }; calls: { save: { single: { text: string } } } }>()({
  data: { n: 0 },
  // @ts-expect-error readonly input property cannot be assigned
  calls: ({ single }) => ({ save: single({ work: (input) => { input.text = 'x' }, done: () => {} }) }),
})
export const frozenCallArray = state<{ data: { n: number }; calls: { batch: { single: string[] } } }>()({
  data: { n: 0 },
  // @ts-expect-error readonly string[] input does not allow push
  calls: ({ single }) => ({ batch: single({ work: (ids) => ids.push('x'), done: () => {} }) }),
})
export const badWorkEvery = state<{ data: { n: number } }>()({
  data: { n: 0 },
  // @ts-expect-error every must be a number of milliseconds on own-work loads
  loads: (load) => ({ bad: load({ every: '500', work: () => 1, done: () => {} }) }),
})

// Local `work` with `progress`: infers `P` from `WorkScope<P>` or from `progress`'s annotated `updates` parameter.
const streamWork: OwnWork<string, number, number> = async (url, { signal, progress }) => {
  void signal
  progress(url.length)
  return url.length
}
export const streamedOwn = state<{
  data: { url: string; ids: string[]; bytes: number }
  calls: {
    download: { single: { url: string } }
    fetchEach: { each: { url: string } }
    uploadMany: { many: string }
  }
}>()({
  data: { url: 'https://example.test', ids: [], bytes: 0 },
  loads: (load) => ({
    withArgs: load({
      from: ['url'],
      args: ({ url }) => url,
      work: streamWork,
      progress: (chunks, { data }) => ({ data: { bytes: data.bytes + chunks.reduce((a, b) => a + b, 0) } }),
      done: () => {},
    }),
    fromProgressParam: load({
      from: ['ids'],
      args: ({ ids }) => ids.length,
      progress: (chunks: readonly number[], { data }) => ({ data: { bytes: data.bytes + chunks.length } }),
      work: async (count, { signal, progress }) => {
        const n: number = count
        void [signal, n]
        progress(1)
        return 'ok' as const
      },
      done: (outcome) => {
        if (outcome.ok) {
          const v: 'ok' = outcome.value
          void v
        }
      },
    }),
    eachStream: load({
      each: 'ids',
      work: async (_args, { progress }: WorkScope<string>) => {
        progress('step')
        return 1
      },
      progress: (updates, { key }) => {
        const s: string = `${key}:${updates[0] ?? ''}`
        void s
      },
      done: () => {},
    }),
  }),
  calls: ({ single, each, many }) => ({
    download: single({
      work: async ({ url }, { progress }: WorkScope<number>) => {
        progress(url.length)
        return 'done'
      },
      progress: (chunks, { data, input }) => ({
        data: { bytes: data.bytes + chunks.length + input.url.length },
      }),
      done: () => {},
    }),
    fetchEach: each({
      args: (key, input) => `${key}:${input.url}`,
      work: async (tag, { progress }: WorkScope<string>) => {
        progress(tag)
        return tag.length
      },
      progress: (updates, { key, input }) => {
        const s: string = `${key}:${input.url}:${updates.length}`
        void s
      },
      done: () => {},
    }),
    uploadMany: many({
      progress: (pcts: readonly number[], { data }) => ({ data: { bytes: data.bytes + (pcts[0] ?? 0) } }),
      work: async (file, { progress }) => {
        progress(file.length)
        return true
      },
      done: () => {},
    }),
  }),
})

export const noProgressCall = state<{
  data: { n: number; ids: string[] }
  calls: { run: 'single'; runEach: 'each'; runMany: 'many' }
}>()({
  data: { n: 0, ids: [] },
  loads: (load) => ({
    plain: load({
      from: [],
      work: async (_args, { progress }) => {
        // @ts-expect-error progress is `undefined` when no `progress` handler is declared
        progress(1)
        // @ts-expect-error progress is `undefined`, not bottom-type `never`
        const leaked: string = progress
        void leaked
        return 1
      },
      done: () => {},
    }),
  }),
  calls: ({ single, each, many }) => ({
    run: single({
      work: async (_args, { progress }) => {
        // @ts-expect-error progress is `undefined` when no `progress` handler is declared
        progress(1)
        // @ts-expect-error progress is `undefined`, not bottom-type `never`
        const leaked: string = progress
        void leaked
        return 1
      },
      done: () => {},
    }),
    runEach: each({
      work: async (_args, { progress }) => {
        // @ts-expect-error progress is `undefined` when no `progress` handler is declared
        progress(1)
        return 1
      },
      done: () => {},
    }),
    runMany: many({
      work: async (_args, { progress }) => {
        // @ts-expect-error progress is `undefined` when no `progress` handler is declared
        progress(1)
        return 1
      },
      done: () => {},
    }),
  }),
})

export const badProgressPayload = state<{ data: { n: number }; calls: { run: 'single' } }>()({
  data: { n: 0 },
  calls: ({ single }) => ({
    run: single({
      progress: (updates: readonly number[]) => ({ data: { n: updates.length } }),
      work: async (_args, { progress }) => {
        // @ts-expect-error progress expects a number, not a string
        progress('bad')
        return 1
      },
      done: () => {},
    }),
  }),
})
