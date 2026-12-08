// What an author is handed of data cannot be written, at any depth, and what was read can be handed on as it is. Each
// refusal is under the `@ts-expect-error` that fails the build if it compiles. Nothing here runs.
import { given } from '../contract/index.ts'
import { answered, state, stateIn, type Read } from '../door/index.ts'
import type { Handle, System } from '../runtime/index.ts'
import { vueBinding } from '../package/vue.ts'

type Book = { title: string; tags: string[] }
type Shelf = {
  data: { items: string[]; count: number; byId: Record<string, string[]>; books: Book[] }
  states: { open: {}; shut: {} }
}
type ShelfEvent =
  | { type: 'ASSIGN' }
  | { type: 'PUSH' }
  | { type: 'SORT' }
  | { type: 'KEYED' }
  | { type: 'DEEP' }
  | { type: 'FURTHER_IN' }
const shelfData: Shelf['data'] = { items: [], count: 0, byId: {}, books: [] }
const shelf = { data: shelfData, initial: 'open', states: { open: {}, shut: {} } } as const

// holds: data.read-only-through
export const handled = [
  state<Shelf, ShelfEvent>()({
    ...shelf,
    on: {
      // @ts-expect-error a field is changed by returning a change
      ASSIGN: (_event, { data }) => void (data.count = 1),
      // @ts-expect-error a list a field holds is not changed in place
      PUSH: (_event, { data }) => void data.items.push('pushed'),
      // @ts-expect-error nor sorted in place
      SORT: (_event, { data }) => void data.items.sort(),
      // @ts-expect-error nor is an entry of a table a field holds assigned
      KEYED: (_event, { data }) => void (data.byId['a'] = []),
      DEEP: (_event, { data }) => {
        const book = data.books[0]
        // @ts-expect-error nor a field of an object, however far in
        if (book !== undefined) book.title = 'renamed'
      },
      // A list further in than a field is typed as it was declared, and is frozen when it runs
      FURTHER_IN: (_event, { data }) => void data.byId['a']?.push('further in'),
    },
  }),
  state<Shelf, ShelfEvent>()({
    ...shelf,
    states: {
      shut: {},
      // A state's handlers are handed the same, whichever state on the path declares them
      // @ts-expect-error at any depth of the path
      open: { on: { PUSH: (_event, { data }) => void data.items.push('pushed') } },
    },
  }),
]

// What an exit, `onExit`, `read`, `snapshot` and what an answer awaits are handed cannot be written either, and what
// was read is an answer as it is
type Lists = { LIST: { args: {}; answer: string[] } }

// holds: data.read-only-through
export const leaving = [
  state<Shelf, ShelfEvent>()({
    ...shelf,
    // @ts-expect-error an exit is handed data it cannot change in place
    exit: ({ data }) => void data.items.push('pushed'),
  }),
  state<Shelf, ShelfEvent>()({
    ...shelf,
    on: {
      // @ts-expect-error nor is what a handler gives `onExit`
      ASSIGN: (_event, { onExit }) => onExit(({ data }) => void (data.count = 1)),
      // @ts-expect-error nor is a handler's snapshot
      PUSH: (_event, { snapshot }) => void snapshot.data.items.push('pushed'),
      SORT: (_event, { read }) => {
        const shown = read('s')
        // @ts-expect-error nor where what it reads of a running state is
        if (shown !== undefined) shown.at = 'moved'
      },
    },
  }),
  state<Shelf, ShelfEvent, Lists>()({
    ...shelf,
    answers: {
      LIST: (_args, { awaits }) =>
        awaits(
          () => 1,
          (_value, { data }) => {
            // @ts-expect-error nor is what makes an answer of what work gave
            data.items.push('pushed')
            return data.items
          },
        ),
    },
  }),
  state<Shelf, ShelfEvent, Lists>()({
    ...shelf,
    answers: {
      // What was read answers as it is, whether work gives it or a step makes it of what work gave
      LIST: (_args, { data, awaits }) =>
        awaits(
          () => data.items,
          (items) => items,
          (_failure, { data }) => data.items,
        ),
    },
  }),
]

// What `initial` is given, what each `args` is given, and so what work is given from data, cannot be written either
type Feed = { data: { id: string | null; tags: string[]; box: { n: number } }; states: { live: {}; detail: {} } }
const feedData: Feed['data'] = { id: null, tags: [], box: { n: 0 } }
const feed = { data: feedData, states: { live: {}, detail: {} } } as const

// holds: data.read-only-through
export const given_ = [
  state<Feed>()({
    ...feed,
    initial: (data) => {
      // @ts-expect-error data passed to initial cannot be assigned
      data.id = null
      // @ts-expect-error and a list it holds is not changed in place
      data.tags.push('x')
      return 'live'
    },
  }),
  state<Feed>()({
    ...feed,
    initial: 'live',
    // @ts-expect-error what is read is what work is given, and work cannot change a list from data in place
    run: (run) => run({ args: (data) => data.tags, work: (tags) => tags.push('x') }),
  }),
  state<Feed>()({
    ...feed,
    initial: 'live',
    loads: (load) => ({
      // @ts-expect-error nor a load's work, given the list a field holds
      tags: load({ from: ['tags'], args: ({ tags }) => tags, work: (tags) => tags.push('x'), done: () => {} }),
    }),
  }),
  state<Feed>()({
    ...feed,
    initial: 'live',
    loads: (load) => ({
      // @ts-expect-error nor a field of an object from data
      box: load({ from: ['box'], args: ({ box }) => box, work: (box) => void (box.n = 1), done: () => {} }),
    }),
  }),
  state<Feed>()({
    ...feed,
    initial: 'live',
    loads: (load) => ({
      // What is copied is the work's own to change
      copied: load({ from: ['tags'], args: ({ tags }) => [...tags], work: (tags) => tags.push('x'), done: () => {} }),
      read: load({ from: ['tags'], args: ({ tags }) => tags, work: (tags) => tags.length, done: () => {} }),
    }),
  }),
  state<Feed>()({
    ...feed,
    initial: 'live',
    holds: (hold) => ({
      // @ts-expect-error and nor is what acquiring is given
      w: hold({ args: (data) => data.tags, acquire: (tags) => tags.push('x'), release: () => {} }),
    }),
  }),
]

// What is read can be handed on as it is: raised, told, reported, given back as a change, answered, reported as
// progress, sent and started with. None of these is a write, so none asks for a copy.
type Picks = { data: { items: string[]; picked: string[] }; progress: string[]; reports: Taken }
type Taken = { type: 'TAKEN'; items: string[] }
type Take = { type: 'TAKE'; items: string[] } | { type: 'PASS_ON' }
type Listing = { LIST: { args: {}; answer: string[]; progress: string[] }; NOW: { args: {}; answer: string[] } }

// holds: data.read-only-through
export const handedOn = [
  state<Picks, Take, Listing, Taken>()({
    data: { items: [], picked: [] },
    on: {
      TAKE: ({ items }) => ({ data: { picked: items } }),
      PASS_ON: (_event, { data, raise, report }) => {
        raise({ type: 'TAKE', items: data.items })
        raise({ type: 'TAKEN', items: data.items })
        report({ type: 'TAKEN', items: data.items })
        return { data: { picked: data.items } }
      },
    },
    answers: (answer) => ({
      NOW: (_args, { data }) => data.items,
      LIST: answer('LIST', {
        prepare: (_args, { data }) => data.items,
        work: (items, { progress }) => (progress(items), items),
        done: (outcome, { data }) => (outcome.ok ? outcome.value : data.items),
      }),
    }),
    run: (run) => run({ args: (data) => data.items, work: (items, { progress }) => progress(items) }),
  }),
]

// What a reader is shown of a running state cannot be written, and is sent on as it is
declare const sys: System
const shelved = state<Shelf, { type: 'KEEP'; items: string[] }>()({ ...shelf })
const handle = sys.start('shelf', shelved)
const shown = sys.read(handle)

type Owned = { id: string & { readonly book: true }; title: string; tags: string[] }
declare const owned: Read<{ open: Owned; byId: Record<string, Owned> }>
const takes = (_book: Owned, _id: Owned['id']): void => {}

// holds: data.read-only-through
export const shownAs = [
  // @ts-expect-error what is read from a state cannot be assigned
  () => shown !== undefined && (shown.data.count = 1),
  // @ts-expect-error and a list it holds cannot be changed in place
  () => shown?.data.items.sort(),
  () => shown !== undefined && sys.send(handle, { type: 'KEEP', items: shown.data.items }),
  // What is read is handed on as its declared type wherever that asks only for an object, and an id stays its kind
  () => takes(owned.open, owned.open.id),
  () => owned.byId['a'] !== undefined && takes(owned.byId['a'], owned.byId['a'].id),
]

const { useState } = vueBinding<{ shelf: typeof shelved }>()
const bound = useState('shelf')
export const component = [
  // @ts-expect-error nor what a component is shown
  () => bound.state.value.data.items.push('x'),
  () => bound.send({ type: 'KEEP', items: bound.state.value.data.items }),
]

// A state that starts another gives it what it read
type Kid = { given: { ids: string[] } }
const kid = state<Kid>()({ data: { ids: given } })
export const starting = [
  state<{ data: { ids: string[] } }>()({
    data: { ids: [] },
    starts: (start) => ({ kid: start({ from: ['ids'], args: ({ ids }) => ({ ids }), state: kid }) }),
  }),
  sys.start('kid', kid, { ids: shown?.data.items ?? [] }),
]

// What a kernel leaves alone keeps its type: a value of a class with private members, a function, a map, a set, a
// date, a pattern, a promise and an error are neither frozen nor typed as frozen
class Conn {
  #socket = 1
  send(): number {
    return this.#socket
  }
}
type Held = {
  data: {
    conn: Conn | null
    call: () => number
    byName: Map<string, number>
    lookup: ReadonlyMap<string, number>
    names: Set<string>
    members: ReadonlySet<string>
    weak: WeakMap<object, number>
    seen: WeakSet<object>
    when: Date
    pattern: RegExp
    later: Promise<number>
    failure: Error
    point: { x: number }
  }
}
type HeldEvent = { type: 'USE' } | { type: 'WRITE' }
const use = (_conn: Conn): void => {}
const heldData: Held['data'] = {
  conn: null,
  call: () => 1,
  byName: new Map(),
  lookup: new Map(),
  names: new Set(),
  members: new Set(),
  weak: new WeakMap(),
  seen: new WeakSet(),
  when: new Date(0),
  pattern: /x/,
  later: Promise.resolve(1),
  failure: new Error('x'),
  point: { x: 0 },
}

// holds: data.read-only-through
export const opaque = [
  state<Held, HeldEvent>()({
    data: heldData,
    on: {
      USE: (_event, { data }) => {
        if (data.conn !== null) use(data.conn)
        data.byName.set('a', data.call())
        data.names.add('a')
        data.weak.set(data.point, 1)
        data.seen.add(data.point)
        data.when.setTime(0)
        data.pattern.lastIndex = 0
        data.failure.message = 'changed'
        void data.later.then((n) => n + 1)
      },
      // @ts-expect-error what is plain is still frozen beside them
      WRITE: (_event, { data }) => void (data.point.x = 1),
    },
  }),
  // Each is the type it was declared, not a table of read-only fields
  (data: Read<Held['data']>) => {
    const kept: [
      Same<typeof data.conn, Conn | null>,
      Same<typeof data.call, () => number>,
      Same<typeof data.byName, Map<string, number>>,
      Same<typeof data.lookup, ReadonlyMap<string, number>>,
      Same<typeof data.names, Set<string>>,
      Same<typeof data.members, ReadonlySet<string>>,
      Same<typeof data.weak, WeakMap<object, number>>,
      Same<typeof data.seen, WeakSet<object>>,
      Same<typeof data.when, Date>,
      Same<typeof data.pattern, RegExp>,
      Same<typeof data.later, Promise<number>>,
      Same<typeof data.failure, Error>,
    ] = [true, true, true, true, true, true, true, true, true, true, true, true]
    // @ts-expect-error where a plain object is
    const plain: Same<typeof data.point, { x: number }> = true
    return [kept, plain]
  },
]

// What is declared `unknown` or `any` is read as it was declared: neither is taken to be an object
declare const loose: Read<{ v: unknown; w: any; p: { x: number } }>
// holds: data.read-only-through
export const undeclared = [
  // @ts-expect-error a field declared unknown may hold null, so it is not taken to be an object
  () => Object.keys(loose.v),
  (): number => loose.w,
  (): string => loose.w.toFixed(2),
  // @ts-expect-error a plain field beside them stays read-only
  () => void (loose.p.x = 1),
]

// A plain object whose fields may all be left out is frozen as any other is, and a field typed `object`, which has no
// field to assign, is still taken where an object is
declare const optional: Read<{ p: { x?: number }; o: object }>
// holds: data.read-only-through
export const leftOut = [
  // @ts-expect-error a field that may be left out is not assigned either
  () => void (optional.p.x = 1),
  (): number | undefined => optional.p.x,
  (): object => optional.o,
]

/** Whether two types are one, rather than each assignable to the other. */
type Same<A, B> = (<T>() => T extends A ? 1 : 2) extends <T>() => T extends B ? 1 : 2 ? true : false

// A class whose members are all public has the type of a table of them, so the compiler cannot tell an instance of it
// from a plain object: it is typed as one, though a kernel leaves it as it is
class Open {
  x = 0
}
type OpenShape = { data: { open: Open } }
export const publicOnly = [
  state<OpenShape, { type: 'SET' }>()({
    data: { open: new Open() },
    on: {
      // @ts-expect-error its fields are typed as frozen as a plain object's are
      SET: (_event, { data }) => void (data.open.x = 1),
    },
  }),
  state<OpenShape, { type: 'PASS' }>()({
    data: { open: new Open() },
    on: { PASS: (_event, { data }) => void ((open: Open) => open)(data.open) },
  }),
]

// What was read is told, asked with and followed with as it is, wherever a net names where it goes
type Reaching = {
  here: {
    notes: { events: { type: 'TAGS'; tags: string[] }; asks: { FIND: { args: { tags: string[] }; answer: number } } }
  }
  peers: {
    window: { events: { type: 'TAGS'; tags: string[] }; asks: { SHOW: { args: { tags: string[] }; answer: number } } }
  }
  views: { notes: { by: { args: { tags: string[] }; rows: number } } }
}
type MaybeReaching = {
  here: {}
  peers: {}
  views: { notes: { by: { args: { tags: string[] } | undefined; rows: number } } }
}
type Tagged = { data: { tags: string[] } }
const tagged: Tagged['data'] = { tags: [] }
const reaching = stateIn<Reaching>({ peers: { window: true } })<Tagged, { type: 'GO' }>()
declare const finder: Handle<Tagged, never, { FIND: { args: { tags: string[] }; answer: number } }>

// holds: data.read-only-through
export const reached = [
  reaching({
    data: tagged,
    on: {
      GO: (_event, { data, tell }) => {
        tell('notes', { type: 'TAGS', tags: data.tags })
        tell({ peer: 'window' }, { type: 'TAGS', tags: data.tags })
      },
    },
  }),
  reaching({
    data: tagged,
    loads: (load) => ({
      n: load({
        from: ['tags'],
        args: ({ tags }) => tags,
        work: (tags, { ask }) => ask('notes', 'FIND', { tags }),
        done: () => {},
      }),
      shown: load({
        from: ['tags'],
        args: ({ tags }) => tags,
        work: (tags, { ask }) => ask({ peer: 'window' }, 'SHOW', { tags }),
        done: () => {},
      }),
    }),
  }),
  reaching({
    data: tagged,
    follows: (follow) => ({
      by: follow({ feature: 'notes', view: 'by', from: ['tags'], args: ({ tags }) => ({ tags }), updated: () => {} }),
    }),
  }),
  stateIn<MaybeReaching>()<Tagged>()({
    data: tagged,
    follows: (follow) => ({
      by: follow({ feature: 'notes', view: 'by', from: ['tags'], args: ({ tags }) => ({ tags }), updated: () => {} }),
    }),
  }),
  () => {
    const shownTags = sys.read(finder)?.data.tags ?? []
    return sys.ask(finder, 'FIND', { tags: shownTags })
  },
]

// What `initial` reads cannot be written, whether the shape says no state to start in or one of several
declare const flat: Handle<{ data: { items: string[] } }, never>
// holds: data.read-only-through
export const initialRead = [
  state<{ data: { n: number }; states: { a: {}; b: {} } }>()({
    data: { n: 0 },
    initial: (data) => {
      // @ts-expect-error data given to initial is not assigned
      data.n = 1
      return 'a'
    },
    states: { a: {}, b: {} },
  }),
  state<{ data: { n: number }; initial: 'a' | 'b'; states: { a: {}; b: {} } }>()({
    data: { n: 0 },
    initial: (data) => {
      // @ts-expect-error where it may start in one of several too
      data.n = 1
      return 'a'
    },
    states: { a: {}, b: {} },
  }),
  // @ts-expect-error and what a reader is shown of a state with no states inside it is frozen as any other
  () => sys.read(flat)?.data.items.push('x'),
]

// A move gives the state it enters what was read as it is: a list read from data is given to a state that takes it,
// from a handler, from an answer that moves, and from the step an answer's awaited work ends in
type Moved = { data: { items: string[] }; states: { open: {}; done: { given: { snapshot: string[] } } } }
type MoveAsks = { FINISH: { args: {}; answer: 'done' }; LATER: { args: {}; answer: 'done' } }
// holds: data.read-only-through
export const movedWith = [
  state<Moved, { type: 'CLOSE' }, MoveAsks>()({
    data: { items: [] },
    initial: 'open',
    states: {
      open: {
        on: { CLOSE: (_event, { data }) => ({ at: 'done', data: { snapshot: data.items } }) },
        answers: {
          FINISH: (_args, { data }) => answered('done' as const, { at: 'done', data: { snapshot: data.items } }),
          LATER: (_args, { awaits }) =>
            awaits(
              async () => 1,
              (_value, { data }) => answered('done' as const, { at: 'done', data: { snapshot: data.items } }),
            ),
        },
      },
      done: { data: { snapshot: given } },
    },
  }),
  state<Moved, { type: 'CLOSE' }>()({
    data: { items: [] },
    initial: 'open',
    states: {
      open: {
        // @ts-expect-error and what it gives is still what the state entered takes
        on: { CLOSE: (_event, { data }) => ({ at: 'done', data: { snapshot: data.items.length } }) },
      },
      done: { data: { snapshot: given } },
    },
  }),
]
