// What an author is handed of data cannot be written, at any depth, and what was read can be handed on as it is. Each
// refusal is under the `@ts-expect-error` that fails the build if it compiles. Nothing here runs.
import { given } from '../contract/index.ts'
import { state, type Read } from '../door/index.ts'
import type { System } from '../runtime/index.ts'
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
