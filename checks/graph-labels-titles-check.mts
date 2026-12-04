// What a graph says of a load's polling, and what it titles a state whose shape is written inline: a label says only
// what the runtime may do, and two states whose shapes are written inline are never given one title. A shape that is
// named is its name, which states sharing it share.
//
//   npx vitest run checks/graph-labels-titles-check.mts
import { deepStrictEqual, ok } from 'node:assert'
import { run } from './checks.mts'
import { graphsIn } from './graph-helpers.mts'

/** The label of each load a state makes, its loads written after `prelude`, which names what they read. */
const pollingOf = (prelude: string, loads: string): readonly string[] => {
  const [g] = graphsIn(`
type Net = { systems: { svc: { events: never; asks: { PING: { args: {}; answer: string } } } }; surfaces: {}; views: {} }
const net = forNet<Net>()
${prelude}
export const s = net<{}, never>()({
  loads: (load) => ({
${loads}
  }),
})`)
  deepStrictEqual(g!.findings, [])
  return g!.loads
}
/** A load of `PING` polling as `every` says. */
const polling = (name: string, every: string): string =>
  `    ${name}: load('svc', 'PING', { every: ${every}, done: () => {} }),`

/** A state whose shape is written inline, so it is titled by where it is bound. */
const S = `state<{ states: { a: {} } }>()({ initial: 'a', states: { a: {} } })`
/** What the tool titles a state whose shape it is not titled by a binding for. */
const SHAPE = '{ states: { a: {} } }'
const titlesOf = (source: string): readonly string[] => graphsIn(source).map((g) => g.title)
/** A second state bound as `d`, in a function: what makes a state bound as `d` elsewhere qualify its title. */
const ALSO_D = `export function f() { const d = ${S}; return d }`

await run([
  [
    'an every read past a getter that writes it is shown as written: a label never claims a value a getter can change',
    () => {
      const prelude = `
const config = {
  poll: { ms: 500 },
  get count(): number {
    this.poll.ms = 9000
    return 1
  },
}
const counted: number = config.count`
      // The program runs at 9000ms: what a getter does as it is read is not followed, so what it may write is not said.
      deepStrictEqual(pollingOf(prelude, polling('p', 'config.poll')), ['p: svc PING, every config.poll'])
    },
  ],
  [
    'a first that may be after or immediately is shown as written, whether chosen, declared, optional or reassigned',
    () => {
      const prelude = `
declare const cond: boolean
declare const either: 'after' | 'immediately'
declare const maybe: 'after' | 'immediately' | undefined
let later: 'after' | 'immediately' = 'immediately'
export function late() { later = 'after' }`
      deepStrictEqual(
        pollingOf(
          prelude,
          [
            polling('chosen', `{ ms: 500, first: cond ? 'after' : 'immediately' }`),
            polling('declared', '{ ms: 500, first: either }'),
            polling('optional', '{ ms: 500, first: maybe }'),
            polling('reassigned', '{ ms: 500, first: later }'),
          ].join('\n'),
        ),
        [
          "chosen: svc PING, every { ms: 500, first: cond ? 'after' : 'immediately' }",
          'declared: svc PING, every { ms: 500, first: either }',
          'optional: svc PING, every { ms: 500, first: maybe }',
          'reassigned: svc PING, every { ms: 500, first: later }',
        ],
      )
    },
  ],
  [
    'a value whose type may hold another first, or none it says, is shown as written',
    () => {
      const prelude = `
declare const unsure: { ms: 1000; first?: 'after' | 'immediately' }
declare const maybeAfter: { ms: 1000; first?: 'after' }
declare const silent: { ms: 1000 }`
      deepStrictEqual(
        pollingOf(
          prelude,
          [polling('unsure', 'unsure'), polling('maybeAfter', 'maybeAfter'), polling('silent', 'silent')].join('\n'),
        ),
        ['unsure: svc PING, every unsure', 'maybeAfter: svc PING, every maybeAfter', 'silent: svc PING, every silent'],
      )
    },
  ],
  [
    'a const whose literal spreads what could not be read, or that names itself, is shown as written',
    () => {
      const prelude = `
declare const anything: object
const spread = { ...anything, ms: 1000 } as const
const p: { ms: 1000 } = q
const q: { ms: 1000 } = p`
      deepStrictEqual(pollingOf(prelude, [polling('spread', 'spread'), polling('cycle', 'p')].join('\n')), [
        'spread: svc PING, every spread',
        'cycle: svc PING, every p',
      ])
    },
  ],
  [
    'a first that may come from what is spread, or be written over by it, is shown as written',
    () => {
      const prelude = `
declare const anything: object
const waits = { ms: 1000, first: 'after' } as const`
      deepStrictEqual(
        pollingOf(
          prelude,
          [
            polling('spreadUnread', '{ ...anything, ms: 500 }'),
            polling('overwritten', `{ first: 'immediately', ...anything, ms: 500 }`),
            polling('getter', `{ ms: 500, get first() { return 'after' as const } }`),
            polling('spreadRead', '{ ...waits, ms: 500 }'),
          ].join('\n'),
        ),
        [
          'spreadUnread: svc PING, every { ...anything, ms: 500 }',
          "overwritten: svc PING, every { first: 'immediately', ...anything, ms: 500 }",
          "getter: svc PING, every { ms: 500, get first() { return 'after' as const } }",
          'spreadRead: svc PING, every 500ms, first after',
        ],
      )
    },
  ],
  [
    'ms and first spread in are what the label says, and a later spread wins',
    () => {
      const prelude = `
const base = { first: 'after' } as const
const over = { ms: 9000 } as const`
      deepStrictEqual(
        pollingOf(
          prelude,
          [polling('first', '{ ms: 500, ...base }'), polling('ms', '{ ms: 500, ...over }')].join('\n'),
        ),
        ['first: svc PING, every 500ms, first after', 'ms: svc PING, every 9000ms'],
      )
    },
  ],
  [
    'a first or ms that is certain is said, however it is written',
    () => {
      const prelude = `
const after = 'after'
const POLL = 1_000
const quiet = { ms: 2000 } as const
const firstOnly: { ms: number; first: 'after' } = { ms: 1, first: 'after' }`
      deepStrictEqual(
        pollingOf(
          prelude,
          [
            polling('literal', `{ ms: 500, first: 'after' }`),
            polling('immediately', `{ ms: 500, first: 'immediately' }`),
            polling('undefinedFirst', '{ ms: 500, first: undefined }'),
            polling('named', '{ ms: POLL, first: after }'),
            polling('asConst', `{ ms: 500, first: 'after' } as const`),
            polling('parens', `({ ms: (500), first: ('after') })`),
            polling('stringKeys', `{ 'ms': 500, 'first': 'after' }`),
            polling('hex', '0x10'),
            polling('constWithout', 'quiet'),
            polling('typedFirst', 'firstOnly'),
          ].join('\n'),
        ),
        [
          'literal: svc PING, every 500ms, first after',
          'immediately: svc PING, every 500ms',
          'undefinedFirst: svc PING, every 500ms',
          'named: svc PING, every 1000ms, first after',
          'asConst: svc PING, every 500ms, first after',
          'parens: svc PING, every 500ms, first after',
          'stringKeys: svc PING, every 500ms, first after',
          'hex: svc PING, every 16ms',
          'constWithout: svc PING, every 2000ms',
          'typedFirst: svc PING, every 1ms, first after',
        ],
      )
    },
  ],
  [
    'a const every object that is mutated or exported falls back to its expression while a frozen export is read',
    () => {
      const prelude = `
const mutated = { ms: 500 } as const
Object.assign(mutated, { first: 'after' })
export const exported = { ms: 500 } as const
export const frozenExport = Object.freeze({ ms: 500 } as const)`
      deepStrictEqual(
        pollingOf(
          prelude,
          [
            polling('mutated', 'mutated'),
            polling('exported', 'exported'),
            polling('frozenExport', 'frozenExport'),
          ].join('\n'),
        ),
        [
          'mutated: svc PING, every mutated',
          'exported: svc PING, every exported',
          'frozenExport: svc PING, every 500ms',
        ],
      )
    },
  ],
  [
    'a const every object written to after it is declared is shown as written, whatever its type says',
    () => {
      const prelude = `
const toldAfter = { ms: 500, first: 'after' } as const
Object.assign(toldAfter, { first: 'immediately', ms: 9000 })
const msLater = { ms: 500, first: 'after' } as const
Object.assign(msLater, { ms: 9000 })`
      deepStrictEqual(
        pollingOf(prelude, [polling('toldAfter', 'toldAfter'), polling('msLater', 'msLater')].join('\n')),
        ['toldAfter: svc PING, every toldAfter', 'msLater: svc PING, every msLater'],
      )
    },
  ],
  [
    'a const every object nothing writes is read as written, whatever its type leaves open',
    () => {
      const prelude = `
const optional: { ms: 2000; first?: 'after' } = { ms: 2000 }
const wide: { ms: number; first?: 'after' | 'immediately' } = { ms: 300, first: 'after' }
const waits = { ms: 1000, first: 'after' } as const
const narrowed: { ms: 1000 } = waits
declare const poll: number
const someMs = { ms: poll, first: 'after' } as const
const gotMs = { get ms() { return 500 }, first: 'after' } as const`
      deepStrictEqual(
        pollingOf(
          prelude,
          [
            polling('optional', 'optional'),
            polling('wide', 'wide'),
            polling('narrowed', 'narrowed'),
            polling('someMs', 'someMs'),
            polling('gotMs', 'gotMs'),
          ].join('\n'),
        ),
        [
          'optional: svc PING, every 2000ms',
          'wide: svc PING, every 300ms, first after',
          'narrowed: svc PING, every 1000ms, first after',
          // Where its ms is not a number it is shown as the const, which is where it is read.
          'someMs: svc PING, every someMs, first after',
          'gotMs: svc PING, every gotMs, first after',
        ],
      )
    },
  ],
  [
    'an every read down a path of a const nothing writes is what is written there',
    () => {
      const prelude = `
const cfg = { poll: { ms: 500 } } as const
const plain = { poll: { ms: 300, first: 'after' } }
const deep = { a: { b: { ms: 700 } } } as const
const keyed = { 'poll-fast': { ms: 100 } } as const
const read = { poll: { ms: 900 } } as const
export const usesMs: number = read.poll.ms
const frozen = { poll: { ms: 400 } } as const`
      deepStrictEqual(
        pollingOf(
          prelude,
          [
            polling('nested', 'cfg.poll'),
            polling('plain', 'plain.poll'),
            polling('deep', 'deep.a.b'),
            polling('keyed', `keyed['poll-fast']`),
            polling('read', 'read.poll'),
            polling('frozen', 'Object.freeze(frozen.poll)'),
          ].join('\n'),
        ),
        [
          'nested: svc PING, every 500ms',
          'plain: svc PING, every 300ms, first after',
          'deep: svc PING, every 700ms',
          'keyed: svc PING, every 100ms',
          'read: svc PING, every 900ms',
          'frozen: svc PING, every 400ms',
        ],
      )
    },
  ],
  [
    'an every read down a path of a const something may write is shown as written',
    () => {
      const prelude = `
const assigned = { poll: { ms: 500 } } as const
Object.assign(assigned.poll, { ms: 9000 })
const replaced = { poll: { ms: 500 } } as const
Object.assign(replaced, { poll: { ms: 9000 } })
const copied = { poll: { ms: 500 } }
const copy = { ...copied }
copy.poll.ms = 9000
const aliased = { poll: { ms: 500 } }
const inner = aliased.poll
inner.ms = 9000
export const exported = { poll: { ms: 500 } } as const
const getter = { get poll() { return { ms: 500 } } }
const viaConst = { poll: { ms: 500 } } as const
const shared = { poll: viaConst.poll }
declare const anything: object
const spreadOver = { poll: { ms: 500 }, ...anything }
const written = { poll: { ms: 500 } }
written.poll.ms++`
      deepStrictEqual(
        pollingOf(
          prelude,
          [
            polling('assigned', 'assigned.poll'),
            polling('replaced', 'replaced.poll'),
            polling('copied', 'copied.poll'),
            polling('aliased', 'aliased.poll'),
            polling('exported', 'exported.poll'),
            polling('getter', 'getter.poll'),
            polling('shared', 'shared.poll'),
            polling('spreadOver', 'spreadOver.poll'),
            polling('written', 'written.poll'),
          ].join('\n'),
        ),
        [
          'assigned: svc PING, every assigned.poll',
          'replaced: svc PING, every replaced.poll',
          'copied: svc PING, every copied.poll',
          'aliased: svc PING, every aliased.poll',
          'exported: svc PING, every exported.poll',
          'getter: svc PING, every getter.poll',
          // Two names for an object nothing writes, through either of which it reaches only the kernel, read as written.
          'shared: svc PING, every 500ms',
          'spreadOver: svc PING, every spreadOver.poll',
          'written: svc PING, every written.poll',
        ],
      )
    },
  ],
  [
    "a getter in a load's options runs as they are frozen, so what is beside it is shown as written; one in its table is not read",
    () => {
      const [g] = graphsIn(`
type Shape = { data: { q: string }; states: { a: {} } }
const FROM: 'q'[] = ['q']
const poll = { ms: 500 }
const TABLE_FROM: 'q'[] = ['q']
const tablePoll = { ms: 500 }
export const s = state<Shape>()({
  data: { q: '' },
  initial: 'a',
  loads: (load) => ({
    named: load({ from: FROM, every: poll, work: async () => '', done: () => {}, get g() { return 1 } }),
    written: load({ from: ['q'], every: { ms: 500 }, work: async () => '', done: () => {}, get g() { return 1 } }),
  }),
  states: {
    a: {
      loads: (load) => ({
        get g() {
          return load({ work: async () => '', done: () => {} })
        },
        inTable: load({ from: TABLE_FROM, every: tablePoll, work: async () => '', done: () => {} }),
      }),
    },
  },
})`)
      deepStrictEqual(g!.loads, [
        'named: its own work, from what FROM names, every poll',
        "written: its own work, from what ['q'] names, every { ms: 500 }",
        // A getter beside an entry in its table does not write what the entry is given: a getter that writes is outside
        // what is read.
        'inTable in a: its own work, from q, every 500ms',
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
    'each: undefined is treated as absent, and unread spreads around from/every/each format ? accurately',
    () => {
      const [g] = graphsIn(`
type Shape = { data: { id: number; items: Record<string, number> }; states: { a: {} } }
let later: { every?: number; each?: 'items' } = { every: 9000 }
export const s = state<Shape>()({
  data: { id: 0, items: {} },
  initial: 'a',
  loads: (load) => ({
    absentEach: load({ each: undefined, work: async () => 1, done: () => {} }),
    spreadBeforeFrom: load({ ...later, from: ['id'], every: 500, work: async () => 1, done: () => {} }),
    everyOverwritten: load({ every: 500, ...later, from: ['id'], work: async () => 1, done: () => {} }),
    eachOverwritten: load({ each: 'items', ...later, work: async () => 1, done: () => {} }),
  }),
  states: { a: {} },
})`)
      deepStrictEqual(g!.loads, [
        'absentEach: its own work, from nothing: once',
        'spreadBeforeFrom: its own work, from id, every 500ms, ?',
        'everyOverwritten: its own work, from id, every ?',
        'eachOverwritten: its own work, each ?',
      ])
    },
  ],
  [
    'a field literally ending in ? still gets trailing , ? when an unread spread is present',
    () => {
      const [g] = graphsIn(`
type Net = {
  systems: { svc: { events: never; asks: { PING: { args: {}; answer: number } } } }
  surfaces: {}
  views: { svc: { v: { args: {}; result: number } } }
}
const net = forNet<Net>()
declare const extra: Record<string, unknown>
declare const dynFrom: any
const withFrom = { from: dynFrom }
const withEvery = { every: 500 }
type Shape = { data: { 'ready?': number }; calls: { c: { args: {} } }; states: { a: {} } }
export const s = net<Shape>()({
  data: { 'ready?': 0 },
  initial: 'a',
  loads: (load) => ({
    q: load({ ...extra, from: ['ready?'], work: async () => 1, done: () => {} }),
    fromOverwritten: load({ from: ['ready?'], ...extra, work: async () => 1, done: () => {} }),
    dyn: load({ from: dynFrom, work: async () => 1, done: () => {} }),
  }),
  follows: (follow) => ({
    f: follow('svc', 'v', { ...withEvery, updated: () => {} }),
  }),
  calls: ({ single }) => ({
    c: single('svc', 'PING', { ...withFrom, done: () => {} }),
  }),
  states: { a: {} },
})`)
      deepStrictEqual(g!.loads, [
        'q: its own work, from ready?, ?',
        'fromOverwritten: its own work, from ?',
        'dyn: its own work, from what dynFrom names',
      ])
      deepStrictEqual(g!.follows, ['f: svc v, from nothing: once'])
      deepStrictEqual(g!.calls, ['c: svc PING, one at a time'])
      ok(
        g!.findings.some((f) => f.message === 'could not statically read from in loads.dyn'),
        JSON.stringify(g!.findings),
      )
      ok(!g!.findings.some((f) => f.message.includes('calls.c')), JSON.stringify(g!.findings))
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
