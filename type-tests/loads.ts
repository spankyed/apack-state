// The reads a state loads: what can be asked, what it is asked from, and how they are reloaded.
// Compiled by `npm run typecheck`, never run: each `@ts-expect-error` is a line that must not compile, and one that
// compiled would fail the check as an unused directive.

import type * as from from '../checks/loads-check.mts'
declare const state: typeof from.state
type Reader = from.Reader
type ReaderEvent = from.ReaderEvent

// What must not compile.
state<Reader, ReaderEvent>()({
  data: { title: '', query: '', again: 0, found: null, heard: [], watched: [], labels: {}, circling: 0, problem: null, pending: '', got: null },
  initial: 'on',
  loads: (load) => ({
    // @ts-expect-error there is no such system to ask
    nobody: load('printer', 'LOOKUP', { args: () => ({ query: '' }), done: () => {} }),
    // @ts-expect-error the library answers no such ask
    nothing: load('library', 'SLEEP', { args: () => ({}), done: () => {} }),
    // @ts-expect-error a lookup is asked for a query, not an id
    wrong: load('library', 'LOOKUP', { each: 'watched', args: (id) => ({ id }), done: () => {} }),
    // @ts-expect-error a title is neither a list nor keyed, so it cannot say which to look up
    titled: load('library', 'LOOKUP', { each: 'title', args: (id) => ({ query: id }), done: () => {} }),
    // @ts-expect-error it reads the title, which it did not name
    unnamed: load('library', 'LOOKUP', { from: ['query'], args: ({ title }) => ({ query: title }), done: () => {} }),
    // @ts-expect-error what a lookup answers is a string, so it cannot be put where the list goes
    misplaced: load('library', 'LOOKUP', { from: ['query'], args: ({ query }) => ({ query }), done: (outcome) => (outcome.ok ? { data: { watched: outcome.value } } : undefined) }),
    // @ts-expect-error one for each key is read again from fields the state has, and it has no revision
    eachMissing: load('library', 'LOOKUP', { each: 'watched', from: ['revision'], args: (id) => ({ query: id }), done: () => {} }),
    // @ts-expect-error one for each key reads the title, which it did not name
    eachUnnamed: load('library', 'LOOKUP', { each: 'watched', from: ['again'], args: (id, { title }) => ({ query: `${id} ${title}` }), done: () => {} }),
    // @ts-expect-error one for each key that names no fields is given its key alone
    eachAlone: load('library', 'LOOKUP', { each: 'watched', args: (id, from) => ({ query: `${id} ${Object.keys(from).length}` }), done: () => {} }),
    // @ts-expect-error one for each key of a field is not also read again from that same field
    eachTwice: load('library', 'LOOKUP', { each: 'watched', from: ['watched'], args: (id) => ({ query: id }), done: () => {} }),
    // @ts-expect-error whether there is one read or one for each key cannot go by a value
    eachMaybe: load('library', 'LOOKUP', { each: Math.random() > 0.5 ? 'watched' : undefined, args: () => ({ query: '' }), done: () => {} }),
    eachNot: load('library', 'LOOKUP', { each: undefined, args: () => ({ query: '' }), done: () => {} }),
    // @ts-expect-error one for each key is given its key first, which is a string, and the fields it named after it
    eachKeyless: load('library', 'LOOKUP', { each: 'watched', from: ['again'], args: ({ again }) => ({ query: String(again) }), done: () => {} }),
    // @ts-expect-error one read from fields alone is not one of many, so how it ended has no key
    unkeyed: load('library', 'LOOKUP', { from: ['query'], args: ({ query }) => ({ query }), done: (_, { key }) => { void key } }),
    // Valid `concurrency` on `each` loads (both system ask and local work).
    cappedAsk: load('library', 'LOOKUP', { each: 'watched', concurrency: 2, args: (id) => ({ query: id }), done: () => {} }),
    cappedWork: load({ each: 'watched', concurrency: 2, args: (id) => ({ id }), work: ({ id }) => id, done: () => {} }),
    // @ts-expect-error single loads (without `each`) do not take `concurrency`
    singleAskCapped: load('library', 'LOOKUP', { from: ['query'], concurrency: 2, args: ({ query }) => ({ query }), done: () => {} }),
    // @ts-expect-error single local work loads (without `each`) do not take `concurrency`
    singleWorkCapped: load({ concurrency: 2, work: () => 'ok', done: () => {} }),
  }),
  states: { on: {}, off: {} },
})

// `args` in `loads` and `calls` accepts read-only values straight from `data`, and `loads` may omit `args` for `{}` asks.
import { forNet } from '../src/index.ts'
type BatchNet = {
  systems: { svc: { events: never; asks: { BATCH: { args: { ids: string[] }; answer: number }; PING: { args: {}; answer: string } } } }
  surfaces: {}
  views: {}
}
declare const worked: readonly 'ids'[]
declare const some: boolean
declare const untypedFrom: any
declare const heldRev: readonly 'rev'[]
declare const maybeRev: readonly 'rev'[] | undefined
// Options held in a constant of a type written out, one of them left out.
declare const heldOptions: { each: 'ids'; args: (id: string) => { ids: string[] }; done: () => void; progress?: () => void }
declare const heldOptionsFrom: { each: 'ids'; from: readonly 'rev'[]; args: (id: string, from: { readonly rev: number }) => { ids: string[] }; done: () => void; progress?: () => void }
declare const heldOptionsMaybeFrom: { each: 'ids'; from?: readonly 'rev'[]; args: (id: string, from: { readonly rev: number } | undefined) => { ids: string[] }; done: () => void }
declare const heldOptionsMaybeFromRead: { each: 'ids'; from?: readonly 'rev'[]; args: (id: string, from: { readonly rev: number }) => { ids: string[] }; done: () => void }
declare const heldOptionsUnkeyed: { from: readonly 'rev'[]; args: (from: { readonly rev: number }) => { ids: string[] }; done: () => void; progress?: () => void }
forNet<BatchNet>()<{ data: { ids: string[]; rev: number }; calls: { run: 'single'; each: 'each' } }, never>()({
  data: { ids: [], rev: 0 },
  loads: (load) => ({
    batch: load('svc', 'BATCH', { from: ['ids'], args: ({ ids }) => ({ ids }), done: () => {} }),
    pingFrom: load('svc', 'PING', { from: ['rev'], done: () => {} }),
    pingEach: load('svc', 'PING', { each: 'ids', done: () => {} }),
    // One for each key, each read again when a field it names changes: the key comes first, typed, and then those fields.
    batchEach: load('svc', 'BATCH', { each: 'ids', from: ['rev'], args: (id, { rev }) => ({ ids: [id, rev.toFixed()] }), done: (_, { key }) => { key.toUpperCase() } }),
    pingEachFrom: load('svc', 'PING', { each: 'ids', from: ['rev'], done: () => {} }),
    // @ts-expect-error `args` is required because BATCH expects `{ ids: string[] }`
    missingArgs: load('svc', 'BATCH', { from: ['ids'], done: () => {} }),
    // One for each key that says it names fields, and names none, is given its key and then none of them: an empty object.
    eachNone: load('svc', 'BATCH', { each: 'ids', from: [], args: (id, from) => ({ ids: [id, ...Object.keys(from)] }), done: () => {} }),
    // @ts-expect-error one for each key that names none of its fields has none of them to read
    eachNoneRead: load('svc', 'BATCH', { each: 'ids', from: [], args: (id, { rev }) => ({ ids: [id, String(rev)] }), done: () => {} }),
    // @ts-expect-error given its type arguments outright, one for each key is still not given the field its keys come from
    eachOutright: load<'svc', 'BATCH', 'rev' | 'ids', 'ids'>('svc', 'BATCH', { each: 'ids', from: ['rev'], args: (id, { ids }) => ({ ids: [id, ...ids] }), done: () => {} }),
    eachOutrightNamed: load<'svc', 'BATCH', 'rev' | 'ids', 'ids'>('svc', 'BATCH', { each: 'ids', from: ['rev'], args: (id, { rev }) => ({ ids: [id, rev.toFixed()] }), done: () => {} }),
    // @ts-expect-error a read has no such option, with fields named or with none
    eachMisspelt: load('svc', 'PING', { each: 'ids', from: [], dnoe: () => {}, done: () => {} }),
    // @ts-expect-error one for each key of a field is not also read again from that field, where the fields it names are worked out
    eachTwiceWorkedOut: load('svc', 'BATCH', { each: 'ids', from: worked, args: (id) => ({ ids: [id] }), done: () => {} }),
    // A `from` written as `undefined` is no `from`: one for each key is given its key alone.
    eachUndefined: load('svc', 'BATCH', { each: 'ids', from: undefined, args: (id) => ({ ids: [id] }), done: () => {} }),
    // @ts-expect-error one for each key whose `from` is `undefined` names no fields, and is given its key alone
    eachUndefinedRead: load('svc', 'BATCH', { each: 'ids', from: undefined, args: (id, from) => ({ ids: [id, ...Object.keys(from)] }), done: () => {} }),
    // A `from` that may be `undefined` gives the fields it names where it is there, and `undefined` where it is not.
    eachMaybe: load('svc', 'BATCH', { each: 'ids', from: some ? ['rev'] : undefined, args: (id, from) => ({ ids: [id, from === undefined ? '' : from.rev.toFixed()] }), done: () => {} }),
    eachMaybeAlone: load('svc', 'BATCH', { each: 'ids', from: some ? ['rev'] : undefined, args: (id) => ({ ids: [id] }), done: () => {} }),
    // @ts-expect-error one for each key whose `from` may be `undefined` may be given no fields, so they are not read unasked
    eachMaybeRead: load('svc', 'BATCH', { each: 'ids', from: some ? ['rev'] : undefined, args: (id, { rev }) => ({ ids: [id, rev.toFixed()] }), done: () => {} }),
    // @ts-expect-error fields that may not be there are not read as though they were
    eachMaybeUnasked: load('svc', 'BATCH', { each: 'ids', from: some ? ['rev'] : undefined, args: (id, from) => ({ ids: [id, from.rev.toFixed()] }), done: () => {} }),
    // The fields named are held in a constant: it is given its key and then those fields.
    eachHeld: load('svc', 'BATCH', { each: 'ids', from: heldRev, args: (id, { rev }) => ({ ids: [id, rev.toFixed()] }), done: () => {} }),
    eachMaybeHeld: load('svc', 'BATCH', { each: 'ids', from: maybeRev, args: (id, from) => ({ ids: [id, from ? from.rev.toFixed() : ''] }), done: () => {} }),
    // @ts-expect-error fields named in a constant that may be `undefined` may not be given
    eachMaybeHeldRead: load('svc', 'BATCH', { each: 'ids', from: maybeRev, args: (id, { rev }) => ({ ids: [id, rev.toFixed()] }), done: () => {} }),
    // @ts-expect-error a constant that may be `undefined` is held to the fields the state has all the same
    eachMaybeMissing: load('svc', 'BATCH', { each: 'ids', from: some ? ['revision'] : undefined, args: (id) => ({ ids: [id] }), done: () => {} }),
    // @ts-expect-error one for each key of a field is not read again from that field, where that may be `undefined` too
    eachMaybeTwice: load('svc', 'BATCH', { each: 'ids', from: some ? ['ids'] : undefined, args: (id) => ({ ids: [id] }), done: () => {} }),
    // A `from` of type `any` says nothing of there being fields, so one for each key is typed as given its key alone.
    eachUntyped: load('svc', 'BATCH', { each: 'ids', from: untypedFrom, args: (id) => ({ ids: [id] }), done: () => {} }),
    // @ts-expect-error a `from` of type `any` does not say there are fields, so none are read
    eachUntypedRead: load('svc', 'BATCH', { each: 'ids', from: untypedFrom, args: (id, { rev }) => ({ ids: [id, String(rev)] }), done: () => {} }),
    // Fields named as a tuple that cannot be written to are named all the same.
    eachFixed: load('svc', 'BATCH', { each: 'ids', from: ['rev'] as const, args: (id, { rev }) => ({ ids: [id, rev.toFixed()] }), done: () => {} }),
    // Options held in a constant are taken as they are typed, what they leave out included.
    eachOptions: load('svc', 'BATCH', heldOptions),
    eachOptionsFrom: load('svc', 'BATCH', heldOptionsFrom),
    eachOptionsMaybeFrom: load('svc', 'BATCH', heldOptionsMaybeFrom),
    // @ts-expect-error options whose `from` may be left out have an `args` that may be given no fields
    eachOptionsMaybeFromRead: load('svc', 'BATCH', heldOptionsMaybeFromRead),
    options: load('svc', 'BATCH', heldOptionsUnkeyed),
    // Given its type arguments outright, one for each key with no fields to name is given its key alone.
    eachOutrightAlone: load<'svc', 'BATCH', never, 'ids'>('svc', 'BATCH', { each: 'ids', args: (id) => ({ ids: [id] }), done: () => {} }),
    // @ts-expect-error given its type arguments outright with no fields to name, it has none to be given
    eachOutrightAloneRead: load<'svc', 'BATCH', never, 'ids'>('svc', 'BATCH', { each: 'ids', args: (id, from) => ({ ids: [id, ...Object.keys(from)] }), done: () => {} }),
    // @ts-expect-error given the fields it names outright, it is written with them: a `from` of `undefined` would be given none
    eachOutrightUndefined: load<'svc', 'BATCH', 'rev', 'ids'>('svc', 'BATCH', { each: 'ids', from: undefined, args: (id, { rev }) => ({ ids: [id, rev.toFixed()] }), done: () => {} }),
    outright: load<'svc', 'BATCH', 'ids'>('svc', 'BATCH', { from: ['ids'], args: ({ ids }) => ({ ids }), done: () => {} }),
    // One read from fields alone is given an object whatever its `from`: with none, an empty one.
    undefinedFrom: load('svc', 'BATCH', { from: undefined, args: (from) => ({ ids: Object.keys(from) }), done: () => {} }),
    noFrom: load('svc', 'BATCH', { args: (from) => ({ ids: Object.keys(from) }), done: () => {} }),
    held: load('svc', 'BATCH', { from: heldRev, args: ({ rev }) => ({ ids: [rev.toFixed()] }), done: () => {} }),
    maybe: load('svc', 'BATCH', { from: some ? ['rev'] : undefined, args: ({ rev }) => ({ ids: [rev === undefined ? '' : rev.toFixed()] }), done: () => {} }),
    // @ts-expect-error fields whose `from` may be `undefined` may each not be there
    maybeRead: load('svc', 'BATCH', { from: some ? ['rev'] : undefined, args: ({ rev }) => ({ ids: [rev.toFixed()] }), done: () => {} }),
    // Standing polling via `every` works with single, from, each, object options, and undefined, and refuses invalid values.
    pollOnce: load('svc', 'PING', { every: 1000, done: () => {} }),
    pollFrom: load('svc', 'PING', { from: ['rev'], every: 500, done: () => {} }),
    pollEach: load('svc', 'PING', { each: 'ids', every: 250, done: () => {} }),
    pollEachFrom: load('svc', 'BATCH', { each: 'ids', from: ['rev'], every: 250, args: (id, { rev }) => ({ ids: [id, rev.toFixed()] }), done: () => {} }),
    pollObj: load('svc', 'PING', { every: { ms: 1000 }, done: () => {} }),
    pollImmediate: load('svc', 'PING', { every: { ms: 1000, first: 'immediately' }, done: () => {} }),
    pollAfter: load('svc', 'PING', { every: { ms: 1000, first: 'after' }, done: () => {} }),
    pollOff: load('svc', 'PING', { every: undefined, done: () => {} }),
    // @ts-expect-error every must be a number of milliseconds or `{ ms, first? }`
    pollBadEvery: load('svc', 'PING', { every: '1000', done: () => {} }),
    // @ts-expect-error every.first must be `'immediately'` or `'after'`
    pollBadFirst: load('svc', 'PING', { every: { ms: 1000, first: 'later' }, done: () => {} }),
    // @ts-expect-error every object requires `ms`
    pollMissingMs: load('svc', 'PING', { every: { first: 'after' }, done: () => {} }),
  }),
  calls: ({ single, each }) => ({
    run: single('svc', 'BATCH', { args: (data) => ({ ids: data.ids }), done: () => {} }),
    each: each('svc', 'BATCH', { args: (_key, data) => ({ ids: data.ids }), done: () => {} }),
  }),
})

// `reload(name, key?)` on standing loads declared in `Shape['loads']`.
forNet<BatchNet>()<
  {
    data: { ids: string[]; rev: number }
    loads: { status: 'single'; item: 'each' }
    states: {
      child: { loads: { local: 'single' } }
      siblingA: { loads: { shared: 'single' } }
      siblingB: { loads: { shared: 'each' } }
    }
  },
  { type: 'GO' }
>()({
  data: { ids: [], rev: 0 },
  initial: 'child',
  on: {
    GO: (_, { reload }) => {
      reload('status')
      reload('item', 'k1')
      reload('item')
      // @ts-expect-error a single load takes no key when reloaded
      reload('status', 'extra')
      // @ts-expect-error an each load's key must be a string
      reload('item', 123)
      // @ts-expect-error there is no such load declared here
      reload('missing')
      // @ts-expect-error a load declared on a child state cannot be reloaded from its enclosing state
      reload('local')
      const mixed: 'status' | 'item' = Math.random() > 0.5 ? 'status' : 'item'
      reload(mixed)
      // @ts-expect-error a union including a single load cannot pass a key
      reload(mixed, 'k1')
    },
  },
  loads: (load) => ({
    status: load('svc', 'PING', { from: ['rev'], done: () => {} }),
    item: load('svc', 'PING', { each: 'ids', done: () => {} }),
  }),
  states: {
    child: {
      on: {
        GO: (_, { reload }) => {
          reload('status')
          reload('item', 'k1')
          reload('item')
          reload('local')
          // @ts-expect-error a sibling state's load cannot be reloaded here
          reload('shared')
        },
      },
      loads: (load) => ({
        local: load({ work: () => 'ok', done: () => {} }),
      }),
    },
    siblingA: {
      on: {
        GO: (_, { reload }) => {
          reload('shared')
          // @ts-expect-error shared is a single load in siblingA
          reload('shared', 'k1')
        },
      },
      loads: (load) => ({
        shared: load('svc', 'PING', { done: () => {} }),
      }),
    },
    siblingB: {
      on: {
        GO: (_, { reload }) => {
          reload('shared')
          reload('shared', 'k1')
        },
      },
      loads: (load) => ({
        shared: load({ each: 'ids', args: (id) => id, work: (id) => id, done: () => {} }),
      }),
    },
  },
})

// Calling `reload('status')` on a state whose `Shape` omits `loads` fails with `parameter of type 'never'`.
forNet<BatchNet>()<{ data: { ids: string[] } }, { type: 'GO' }>()({
  data: { ids: [] },
  on: {
    GO: (_, { reload }) => {
      // @ts-expect-error `Shape` omits `loads`, so `reload` takes `never`; add `loads: { status: 'single' }` (or `'each'`) to `Shape`
      reload('status')
    },
  },
  loads: (load) => ({
    status: load('svc', 'PING', { done: () => {} }),
  }),
})

// Fix: declare `loads: { status: 'single' }` on `Shape` to enable `reload('status')`.
forNet<BatchNet>()<{ data: { ids: string[] }; loads: { status: 'single' } }, { type: 'GO' }>()({
  data: { ids: [] },
  on: {
    GO: (_, { reload }) => {
      reload('status')
    },
  },
  loads: (load) => ({
    status: load('svc', 'PING', { done: () => {} }),
  }),
})

// `Def.loads` must match the keys and cardinalities declared in `Shape['loads']`.
forNet<BatchNet>()<{ data: { ids: string[] }; loads: { status: 'single'; item: 'each' } }>()({
  data: { ids: [] },
  loads: (load) => ({
    // @ts-expect-error status is declared as 'single' in Shape, so it cannot use each
    status: load('svc', 'PING', { each: 'ids', done: () => {} }),
    // @ts-expect-error item is declared as 'each' in Shape, so it must declare each
    item: load('svc', 'PING', { done: () => {} }),
  }),
})

// Own-work loads are also checked against `Shape['loads']` cardinality.
forNet<BatchNet>()<{ data: { ids: string[] }; loads: { status: 'single'; item: 'each' } }>()({
  data: { ids: [] },
  loads: (load) => ({
    // @ts-expect-error own-work load with each does not match 'single' in Shape
    status: load({ each: 'ids', work: () => 1, done: () => {} }),
    // @ts-expect-error own-work load without each does not match 'each' in Shape
    item: load({ work: () => 1, done: () => {} }),
  }),
})

// Omitting `loads` when `Shape['loads']` is non-empty is refused.
// @ts-expect-error loads is required when declared in Shape
forNet<BatchNet>()<{ data: { ids: string[] }; loads: { status: 'single' } }>()({
  data: { ids: [] },
})

// Own-work loads with `args`, `progress`, and `concurrency` preserve `Shape['loads']` cardinality.
forNet<BatchNet>()<{ data: { ids: string[] }; loads: { single: 'single'; keyed: 'each' } }, { type: 'GO' }>()({
  data: { ids: [] },
  on: {
    GO: (_, { reload }) => {
      reload('single')
      reload('keyed')
      reload('keyed', 'k1')
    },
  },
  loads: (load) => ({
    single: load({
      args: () => ({ n: 1 }),
      progress: (_updates: readonly number[]) => {},
      work: ({ n }, { progress }) => {
        progress(n)
        return n
      },
      done: () => {},
    }),
    keyed: load({
      each: 'ids',
      concurrency: 1,
      args: (id) => ({ id }),
      progress: (_updates: readonly string[], { key }) => {
        const _k: string = key
        void _k
      },
      work: ({ id }, { progress }) => {
        progress(id)
        return id
      },
      done: () => {},
    }),
  }),
})

// Union load names and `reload` across `setup`, `run`, `answers`, `done`, `progress`, and `expired`.
forNet<BatchNet>()<
  {
    data: { ids: string[] }
    loads: { status: 'single'; backup: 'single'; itemA: 'each'; itemB: 'each' }
    arms: { retry: 'single' }
  },
  { type: 'UNION'; singleName: 'status' | 'backup'; eachName: 'itemA' | 'itemB' },
  { REFRESH: { args: {}; answer: void } }
>()({
  data: { ids: [] },
  setup: ({ reload }) => {
    reload('status')
    reload('itemA')
    reload('itemA', 'k1')
  },
  run: ({ reload }) => {
    reload('backup')
    reload('itemB', 'k2')
  },
  on: {
    UNION: ({ singleName, eachName }, { reload }) => {
      reload(singleName)
      reload(eachName)
      reload(eachName, 'k1')
    },
  },
  answers: {
    REFRESH: (_, { reload }) => {
      reload('status')
      reload('itemA', 'k1')
    },
  },
  arms: ({ single }) => ({
    retry: single({
      after: 100,
      expired: ({ reload }) => {
        reload('status')
        reload('itemB')
      },
    }),
  }),
  loads: (load) => ({
    status: load({
      progress: (_updates: readonly string[], { reload }) => {
        reload('backup')
      },
      work: (_, { progress }) => {
        progress('p')
        return 'ok'
      },
      done: (_, { reload }) => {
        reload('itemA', 'k1')
      },
    }),
    backup: load('svc', 'PING', { done: () => {} }),
    itemA: load('svc', 'PING', { each: 'ids', done: () => {} }),
    itemB: load('svc', 'PING', { each: 'ids', done: () => {} }),
  }),
})

// A nested state cannot shadow a load declared in an enclosing state's `Shape['loads']`.
forNet<BatchNet>()<{
  loads: { status: 'single' }
  states: { child: { loads: { status: 'single' } } }
}>()({
  initial: 'child',
  loads: (load) => ({ status: load('svc', 'PING', { done: () => {} }) }),
  states: {
    child: {
      // @ts-expect-error load 'status' is already declared by an enclosing state
      loads: (load) => ({ status: load('svc', 'PING', { done: () => {} }) }),
    },
  },
})
