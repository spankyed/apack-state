// What a graph says of a load's options where something beside them may change what they hold, and what it titles a
// state whose shape is written inline: a label says only what the runtime may do, and two states whose shapes are
// written inline are never given one title. A shape that is named is its name, which states sharing it share.
//
//   node --test checks/graph/graph-labels-titles.test.mts
import { deepStrictEqual, ok } from 'node:assert'
import { run } from './cases.mts'
import { graphsIn } from './graph-helpers.mts'

/** A state whose shape is written inline, so it is titled by where it is bound. */
const S = `state<{ states: { a: {} } }>()({ initial: 'a', states: { a: {} } })`
/** What the tool titles a state whose shape it is not titled by a binding for. */
const SHAPE = '{ states: { a: {} } }'
const titlesOf = (source: string): readonly string[] => graphsIn(source).map((g) => g.title)
/** A second state bound as `d`, in a function: what makes a state bound as `d` elsewhere qualify its title. */
const ALSO_D = `export function f() { const d = ${S}; return d }`

await run([
  [
    "a getter in a load's options runs as they are frozen, so what is beside it is shown as written; one in its table is not read",
    () => {
      const [g] = graphsIn(`
type Shape = { data: { q: string }; states: { a: {} } }
const FROM: 'q'[] = ['q']
const TABLE_FROM: 'q'[] = ['q']
export const s = state<Shape>()({
  data: { q: '' },
  initial: 'a',
  loads: (load) => ({
    named: load({ from: FROM, work: async () => '', done: () => {}, get g() { return 1 } }),
    written: load({ from: ['q'], work: async () => '', done: () => {}, get g() { return 1 } }),
  }),
  states: {
    a: {
      loads: (load) => ({
        get g() {
          return load({ work: async () => '', done: () => {} })
        },
        inTable: load({ from: TABLE_FROM, work: async () => '', done: () => {} }),
      }),
    },
  },
})`)
      deepStrictEqual(g!.loads, [
        'named: work, from what FROM names',
        "written: work, from what ['q'] names",
        // A getter beside an entry in its table does not write what the entry is given: a getter that writes is outside
        // what is read.
        'inTable in a: work, from q',
      ])
    },
  ],
  [
    'inline states bound to nothing that share a title are numbered in source order, and named shapes keep their name',
    () => {
      deepStrictEqual(
        titlesOf(`declare function keep<T>(made: T): T
export const kept = keep(${S})
keep(${S})
keep(${S})
type Shape = { states: { a: {} } }
export const one = state<Shape>()({ initial: 'a', states: { a: {} } })
export const two = state<Shape>()({ initial: 'a', states: { a: {} } })`),
        [`${SHAPE} (1)`, `${SHAPE} (2)`, `${SHAPE} (3)`, 'Shape', 'Shape'],
      )
    },
  ],
  [
    'a numbered title is never one a state already has',
    () => {
      deepStrictEqual(
        titlesOf(`export const o = { 'def (1)': ${S} }
{ const def = ${S}; void def }
{ const def = ${S}; void def }`),
        ['def (1)', 'def (2)', 'def (3)'],
      )
    },
  ],
  [
    'a title qualified into one another state has is qualified again',
    () => {
      deepStrictEqual(
        titlesOf(`export function a() { const b = ${S}; return b }
export const o = { 'a.b': ${S} }
export const b = ${S}`),
        ['a.b', 'o.a.b', 'b'],
      )
    },
  ],
  [
    'a state bound through a non-null or angle-bracket assertion is titled by its binding',
    () => {
      deepStrictEqual(titlesOf(`export const nn = ${S}!`), ['nn'])
      deepStrictEqual(titlesOf(`export const ta = <ReturnType<typeof mk>>${S}\nconst mk = () => ${S}`), ['ta', 'mk'])
    },
  ],
  [
    'a shape taken from an object literal by typeof is inline through both const and let builders',
    () => {
      deepStrictEqual(
        titlesOf(`const o = { states: { a: {} } }
let b = state<typeof o>()
export const viaLet = b({ initial: 'a', states: { a: {} } })
const c = state<typeof o>()
export const viaConst = c({ initial: 'a', states: { a: {} } })`),
        ['viaLet', 'viaConst'],
      )
    },
  ],
  [
    'multiline unbound inline-shape titles are normalized onto a single line',
    () => {
      deepStrictEqual(
        titlesOf(`declare function keep<T>(made: T): T
keep(state<{
  states: {
    a: {}
  }
}>()({ initial: 'a', states: { a: {} } }))`),
        ['{ states: { a: {} } }'],
      )
    },
  ],
  [
    'each: undefined is treated as absent, and unread spreads around from and each format ? accurately',
    () => {
      const [g] = graphsIn(`
type Shape = { data: { id: number; items: Record<string, number> }; states: { a: {} } }
let later: { from?: readonly 'id'[]; each?: (d: { items: Record<string, number> }) => string[] } = {}
export const s = state<Shape>()({
  data: { id: 0, items: {} },
  initial: 'a',
  loads: (load) => ({
    absentEach: load({ each: undefined, work: async () => 1, done: () => {} }),
    spreadBeforeFrom: load({ ...later, from: ['id'], work: async () => 1, done: () => {} }),
    fromOverwritten: load({ from: ['id'], ...later, work: async () => 1, done: () => {} }),
    eachOverwritten: load({ each: (d) => Object.keys(d.items), ...later, work: async () => 1, done: () => {} }),
  }),
  states: { a: {} },
})`)
      deepStrictEqual(g!.loads, [
        'absentEach: work, once',
        'spreadBeforeFrom: work, from id, ?',
        'fromOverwritten: work, from ?',
        'eachOverwritten: work, each ?',
      ])
    },
  ],
  [
    'a field literally ending in ? still gets trailing , ? when an unread spread is present',
    () => {
      const [g] = graphsIn(`
declare const extra: Record<string, unknown>
declare const dynFrom: any
type Shape = { data: { 'ready?': number }; states: { a: {} } }
export const s = state<Shape>()({
  data: { 'ready?': 0 },
  initial: 'a',
  loads: (load) => ({
    q: load({ ...extra, from: ['ready?'], work: async () => 1, done: () => {} }),
    fromOverwritten: load({ from: ['ready?'], ...extra, work: async () => 1, done: () => {} }),
    dyn: load({ from: dynFrom, work: async () => 1, done: () => {} }),
  }),
  states: { a: {} },
})`)
      deepStrictEqual(g!.loads, [
        'q: work, from ready?, ?',
        'fromOverwritten: work, from ?',
        'dyn: work, from what dynFrom names',
      ])
      ok(
        g!.findings.some((f) => f.message === 'could not statically read from in loads.dyn'),
        JSON.stringify(g!.findings),
      )
    },
  ],
  [
    'a mapped or indexed shape is titled by its type rather than its binding name',
    () => {
      deepStrictEqual(
        titlesOf(`type Holder = { inner: { states: { a: {} } } }
export const indexed = state<Holder['inner']>()({ initial: 'a', states: { a: {} } })
let b = state<{ [K in 'states']: { a: {} } }>()
export const viaLet = b({ initial: 'a', states: { a: {} } })`),
        ["Holder['inner']", '{ states: { a: {}; }; }'],
      )
    },
  ],
  [
    'a shape inferred through a mapped type has no declaration, and is inline through a builder bound by let',
    () => {
      deepStrictEqual(
        titlesOf(`type Boxed<T> = { [K in keyof T]: { value: T[K] } }
declare function unbox<T>(boxed: Boxed<T>): T
const shape = unbox({ states: { value: { a: {} } } })
let b = state<typeof shape>()
export const inferred = b({ initial: 'a', states: { a: {} } })`),
        ['inferred'],
      )
    },
  ],
  [
    'a property key with a line break in it is not a title',
    () => {
      deepStrictEqual(titlesOf(`export const o = { 'bad\\rkey': ${S} }`), [SHAPE])
    },
  ],
  [
    'export = is not a default export, and titles nothing',
    () => {
      deepStrictEqual(titlesOf(`export = ${S}`), [SHAPE])
    },
  ],
  [
    'a namespace, a default export and a default class are each a part of a qualified title',
    () => {
      deepStrictEqual(titlesOf(`export namespace N { export function m() { const d = ${S}; return d } }\n${ALSO_D}`), [
        'N.m.d',
        'f.d',
      ])
      deepStrictEqual(titlesOf(`export default { d: ${S} }\n${ALSO_D}`), ['default.d', 'f.d'])
      deepStrictEqual(titlesOf(`export default class { m() { const d = ${S}; return d } }\n${ALSO_D}`), [
        'default.m.d',
        'f.d',
      ])
    },
  ],
  [
    'a class property and a named class expression bound to nothing are each a part of a qualified title',
    () => {
      deepStrictEqual(titlesOf(`export class C { p = { d: ${S} } }\n${ALSO_D}`), ['C.p.d', 'f.d'])
      deepStrictEqual(
        titlesOf(`declare function keep(made: unknown): void
keep(class Named { m() { const d = ${S}; return d } })
${ALSO_D}`),
        ['Named.m.d', 'f.d'],
      )
    },
  ],
])
