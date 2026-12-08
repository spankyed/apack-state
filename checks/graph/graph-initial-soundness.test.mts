// What the graph tool says where a value is not what its type says, which is outside what it is held to be complete
// for: each source is read by the analyser and run by the reference kernel. The graph names every state the kernel
// went to, or says it cannot read where it goes.
//
//   node --test checks/graph/graph-initial-soundness.test.mts
import { deepStrictEqual, fail, ok, strictEqual } from 'node:assert'
import { createRequire } from 'node:module'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import ts from 'typescript-6'
import type { Def } from '../../contract/index.ts'
import type { StateGraph } from '../../graph/index.ts'
import { analyseGraphs } from './analyser.mts'
import { run } from './cases.mts'
import { door, drive, root, tsconfig as fixtures } from './graph-helpers.mts'

/** What the analyser read, and where the kernel went. */
type Read = { readonly graph: StateGraph; readonly went: string }

/**
 * Where the kernel puts a state, or what it says when it cannot: the state it starts at, or after it is sent `GO`.
 */
const wentTo = (def: unknown, send: boolean): string => {
  const kernel = drive()
  kernel.step({ kind: 'start', ref: 'g', state: def as Def })
  if (kernel.at('g') === undefined) return `(refused: ${kernel.defects.join('; ')})`
  if (send) kernel.step({ kind: 'event', to: 'g', event: { type: 'GO' } })
  return kernel.at('g') ?? '(stopped)'
}

/**
 * What holds of a value other than its type says: a complete graph names where the kernel went (`names`), or says it
 * cannot read it.
 */
const namedOrUnread = ({ graph, went }: Read, names: readonly string[] | 'any' | undefined): void => {
  if (!graph.complete || names === 'any' || names?.includes(went)) return
  fail(`complete, reads ${String(names)}, and the kernel went to ${went}`)
}

/**
 * The state `g` a source exports, as the analyser reads it (strictly, under the tsconfig `tsconfig` writes in the
 * directory it is read in) and as the kernel runs it.
 */
const readAndRun = async (
  source: string,
  send: boolean,
  beside: Record<string, string> = {},
  tsconfig: (work: string) => string = () => fixtures,
): Promise<Read> => {
  const work = mkdtempSync(join(tmpdir(), 'apack-graph-initial-'))
  try {
    const file = join(work, 'states.ts')
    for (const [name, text] of Object.entries(beside)) writeFileSync(join(work, name), text)
    writeFileSync(file, `import { state } from '${door}'\n${source}`)
    const graphs = analyseGraphs([file], { tsconfig: tsconfig(work), strict: true }).get(file) ?? []
    strictEqual(graphs.length, 1, 'the source declares one state')
    const { g } = (await import(pathToFileURL(file).href)) as { g: unknown }
    return { graph: graphs[0]!, went: wentTo(g, send) }
  } finally {
    rmSync(work, { recursive: true, force: true })
  }
}

const DATA = `type S = { data: { k: 'x' | 'y'; i: 0 | 1; f: boolean; mode: 'a' | 'b' }; states: { a: {}; b: {}; c: {} } }
const D = { k: 'x', i: 0, f: false, mode: 'a' } as S['data']
`
/** What is written beside a state's `initial`: above it, its data, and the files beside its own. */
type Around = { readonly before?: string; readonly data?: string; readonly beside?: Record<string, string> }
/** A state whose `initial` is `initial`. */
const initialOf = (initial: string, { before = '', data = '{ ...D }' }: Around = {}): string =>
  `${before}\n${DATA}export const g = state<S>()({ data: ${data}, initial: ${initial}, states: { a: {}, b: {}, c: {} } })`
/** A state that starts at `a` and goes where `handler` says when sent `GO`, with `before` written above it. */
const handlerOf = (handler: string, before = ''): string =>
  `${before}\n${DATA}export const g = state<S, { type: 'GO' }>()({ data: { ...D }, initial: 'a', on: { GO: ${handler} }, states: { a: {}, b: {}, c: {} } })`

/**
 * The kernel starts `g` other than at `a`, which is all its types say, and the graph names where, cannot say, or is
 * says it cannot (`namedOrUnread`). Where what `initial` gives is no state's name, the kernel refuses to start `g`, saying so;
 * a refusal for anything else (`initial` throwing) never reached where it starts, and fails.
 */
const startsAsRead = async (source: string, beside?: Record<string, string>): Promise<void> => {
  const read = await readAndRun(source, false, beside)
  ok(read.went !== 'a', `the kernel starts at ${read.went}, which the types do not say`)
  if (read.went.startsWith('(refused'))
    ok(
      /^\(refused: g: the handler of start start returned a change that was refused, and nothing it did was kept: g starts in .+, which is not one of its states\)$/.test(
        read.went,
      ),
      read.went,
    )
  else namedOrUnread(read, read.graph.initials[''])
}
const startsWhereRead = (initial: string, around: Around = {}): Promise<void> =>
  startsAsRead(initialOf(initial, around), around.beside)

/** The kernel goes on `GO` where the types do not say, and the graph names it or cannot say. */
const movesWhereRead = async (handler: string, before = ''): Promise<void> => {
  const read = await readAndRun(handlerOf(handler, before), true)
  strictEqual(read.went, 'c', 'the kernel goes where the types do not say')
  namedOrUnread(read, movesOn(read.graph))
}
/** Where a graph says `GO` moves to. */
const movesOn = (graph: StateGraph): string[] => graph.moves.filter((m) => m.on === 'GO').flatMap((m) => m.to)

/** The nodes of a source, as TypeScript parses it. */
const nodesIn = (text: string): number => {
  let count = 0
  const visit = (node: ts.Node): void => {
    count++
    ts.forEachChild(node, visit)
  }
  visit(ts.createSourceFile('states.ts', text, ts.ScriptTarget.Latest, true))
  return count
}

/**
 * A tsconfig, as the one here, beside a `typescript` that counts what it is asked, and throws past `budget`: each
 * node whose children are walked, and each question put to the checker of a program it makes. The analyser loads the
 * `typescript` of its tsconfig's directory, and reads a file with nothing else.
 */
const askedAtMost =
  (budget: number) =>
  (work: string): string => {
    const dir = join(work, 'node_modules', 'typescript')
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: 'typescript', main: 'index.cjs' }))
    const real = JSON.stringify(createRequire(import.meta.url).resolve('typescript-6'))
    writeFileSync(
      join(dir, 'index.cjs'),
      `const real = require(${real})
let asked = 0
const ask = () => {
  if (++asked > ${budget}) throw new Error('asked more than ${budget} times')
}
const forEachChild = (...args) => {
  ask()
  return real.forEachChild(...args)
}
const counted = (checker) =>
  new Proxy(checker, {
    get: (target, key) => {
      const value = target[key]
      return typeof value === 'function' ? (...args) => (ask(), value.apply(target, args)) : value
    },
  })
const createProgram = (...args) => {
  const program = real.createProgram(...args)
  const checker = counted(program.getTypeChecker())
  program.getTypeChecker = () => checker
  return program
}
const mine = { forEachChild, createProgram }
module.exports = new Proxy(real, { get: (target, key) => (key in mine ? mine[key] : target[key]) })
`,
    )
    const types = join(root, 'node_modules', '@types')
    writeFileSync(
      join(work, 'tsconfig.json'),
      JSON.stringify({ extends: fixtures, compilerOptions: { typeRoots: [types] } }),
    )
    return join(work, 'tsconfig.json')
  }
/**
 * How many times over the analyser may ask of each node of a file: a reading that asks again of a helper for each way
 * that leads to it is far past it, one that reads each once well within it.
 */
const ASKS_PER_NODE = 10
/** Deep enough that a reading that goes down each way twice asks of more than a million. */
const DEEP = 24

/**
 * A state that goes where `handler` says when sent `GO`, with `before` written above it: the kernel goes to `went`, and
 * the graph is complete and names it.
 */
const movesReadAs = async (
  handler: string,
  before: string,
  went: string,
  tsconfig?: (work: string) => string,
): Promise<void> => {
  const read = await readAndRun(handlerOf(handler, before), true, {}, tsconfig)
  strictEqual(read.went, went)
  strictEqual(read.graph.complete, true, read.graph.findings.map((f) => f.message).join('; '))
  ok(
    read.graph.moves.some((m) => m.on === 'GO' && m.to.includes(went)),
    `reads moves to ${read.graph.moves.flatMap((m) => m.to).join(', ')}`,
  )
}
/** As `movesReadAs`, read in work that grows with the source. */
const movesReadInWork = (handler: string, before: string, went: string): Promise<void> =>
  movesReadAs(handler, before, went, askedAtMost(ASKS_PER_NODE * nodesIn(handlerOf(handler, before))))

/** Helpers each calling the next twice, `DEEP` of them, the last giving what `last` is: two ways to each, from `name0`. */
const twiceDown = (name: string, returns: string, last: string): string =>
  Array.from(
    { length: DEEP },
    (_, i) => `const ${name}${i} = (b: boolean): ${returns} => (b ? ${name}${i + 1}(b) : ${name}${i + 1}(!b))`,
  ).join('\n') + `\nconst ${name}${DEEP} = (_b: boolean): ${returns} => ${last}`

await run([
  [
    'a helper two calls in another reach is read once, whether at is it, a property of it or of what it is passed',
    async () => {
      await movesReadInWork(`(_, { data }) => ({ at: g0(data.f) })`, twiceDown('g', `'a'`, `'a'`), 'a')
      const objects = twiceDown('o', `{ to: 'a' }`, `({ to: 'a' })`)
      await movesReadInWork(`(_, { data }) => ({ at: o0(data.f).to })`, objects, 'a')
      await movesReadInWork(
        `(_, { data }) => go(o0(data.f))`,
        `${objects}\nconst go = (p: { to: 'a' }) => ({ at: p.to })`,
        'a',
      )
    },
  ],
  [
    'a generic helper read once is read again where a call gives its type parameter another type',
    async () => {
      const PICK = `const pick = <T extends string>(t: T): T => t`
      await movesWhereRead(`(_, { data }) => ({ at: data.f ? pick('a') : (pick('c') as string as 'a') })`, PICK)
      await movesWhereRead(
        `(_, { data }) => ({ at: data.f ? pick('a') : w() })`,
        `${PICK}\nconst w = (): 'a' => pick('c') as string as 'a'`,
      )
    },
  ],
  [
    'a const two names in another reach is read once',
    async () => {
      const consts = Array.from({ length: DEEP }, (_, i) => `const x${i + 1} = f ? x${i} : x${i}`).join('\n')
      const before = `const f = Math.random() > 2\nconst x0 = 'c' as string as 'a'\n${consts}`
      await movesReadInWork(`() => ({ at: x${DEEP} })`, before, 'c')
    },
  ],
  [
    'an eval called optionally is an indirect one, which writes no binding it can see',
    async () => {
      await movesReadAs(`() => ({ at: v })`, `let v: 'a' | 'c' = 'c'\neval?.('1')`, 'c')
      await movesReadAs(`() => ({ at: v })`, `let v: 'a' | 'c' = 'c'\n;(eval)?.('1')`, 'c')
    },
  ],
  [
    'what a handler returns from inside an object goes where what is written there says',
    async () => {
      await movesWhereRead(`() => o.next`, `const o = { next: { at: 'c' as string as 'a' } }`)
      await movesWhereRead(`() => { const o = { next: { at: 'c' as string as 'a' } }; return o.next }`)
    },
  ],
  [
    'an object a handler returns goes where what it spreads says, where nothing after it says otherwise',
    async () => {
      await movesWhereRead(`() => ({ ...o })`, `const o = { at: 'c' as string as 'a' }`)
      await movesWhereRead(`() => { const o = { at: 'c' as string as 'a' }; return { ...o } }`)
      await movesWhereRead(`() => ({ ...o.next })`, `const o = { next: { at: 'c' as string as 'a' } }`)
      await movesWhereRead(`() => ({ [k]: 'c' as string as 'a' })`, `const k: string = 'at'`)
    },
  ],
  [
    'a move looked up in a table by a key from data may be any the table holds',
    async () => {
      const TABLE = `{ x: 'a', y: 'c' as string as 'a' } as const`
      await movesWhereRead(`(_, { data }) => ({ at: t[data.f ? 'x' : 'y'] })`, `const t = ${TABLE}`)
      await movesWhereRead(`(_, { data }) => { const t = ${TABLE}; return { at: t[data.f ? 'x' : 'y'] } }`)
      await movesWhereRead(
        `(_, { data }) => t[data.f ? 'x' : 'y']`,
        `const t = { x: { at: 'a' }, y: { at: 'c' as string as 'a' } } as const`,
      )
    },
  ],
  [
    'a binding read where the compiler is told it is assigned may not be, and is then undefined',
    async () => {
      await startsWhereRead(`() => { let x: 'a'; if (Math.random() > 2) x = 'a'; return x! }`)
      await startsWhereRead(`(d) => { let x: 'a'; if (d.f) x = 'a'; return t[x!] }`, {
        before: `const t = { a: 'a' } as const`,
      })
      await startsWhereRead(`() => { let x: 'a'; return x! }`)
    },
  ],
  [
    'a helper that may return nothing gives nothing to start at',
    async () => {
      await startsWhereRead(`(d) => (d.f ? 'a' : (nothing() as unknown as 'a'))`, {
        before: `const nothing = (): void => {}`,
      })
      await startsWhereRead(`(d) => (d.f ? 'a' : N)`, { before: `const N = null` })
      await startsWhereRead(`(d) => (d.f ? 'a' : nothing())`, { before: `const nothing = (): undefined => undefined` })
      await startsWhereRead(`(d) => pick(d)!`, {
        before: `const pick = (d: S['data']): 'a' | undefined => { if (!d.f) return; return 'a' }`,
      })
      await startsWhereRead(`(d) => (d.f ? 'a' : nv)`, { before: `const nv = undefined as never` })
      await startsWhereRead(`(d) => { const { ...rest } = d; return d.f ? 'a' : (rest as unknown as 'a') }`)
    },
  ],
  [
    'a helper argument left out starts where its value says, which the graph names or cannot say',
    async () => {
      await startsWhereRead(`() => pick()`, { before: `const pick = (x?: 'a') => x as 'a'` })
    },
  ],
  [
    'a helper that passes on a deeper part of its argument each time it calls itself is read to an end',
    async () => {
      // Read at the first call, `v` is `r.v`; at the call it makes of itself, `r.m.v`, then `r.m.m.v`, and on, to a
      // depth where it is another state than above it.
      const levels = Array.from({ length: 16 }, (_, i) => `type L${i} = { m: L${i + 1}; v: 'a' }`).join('\n')
      const deep = Array.from({ length: 17 }, (_, i) => `L${i}`).join(' | ')
      const data = `{ r: ${"{ v: 'a', m: ".repeat(16)}{ v: 'c', m: null as never }${' }'.repeat(16)} }`
      await startsAsRead(`${levels}
type L16 = { m: L16; v: 'c' }
type S = { data: { r: L0 }; states: { a: {}; b: {}; c: {} } }
const p = (x: ${deep}, n: number): 'a' | 'c' => (n > 0 ? p(x.m, n - 1) : x.v)
export const g = state<S>()({ data: ${data}, initial: (d) => p(d.r, 16), states: { a: {}, b: {}, c: {} } })`)
    },
  ],
  [
    'a this an initial declares is not given it, so one that reads it throws and the kernel refuses the start',
    async () => {
      // The kernel calls `initial` on its own, so it throws before it starts.
      const unbound = await readAndRun(initialOf(`function (this: { v: 'a' }) { return this.v }`), false)
      deepStrictEqual([unbound.graph.complete, unbound.graph.initials['']], [true, ['a']])
      ok(
        unbound.went.startsWith(
          "(refused: g: the handler of start start threw, and nothing it did was kept: Cannot read properties of undefined (reading 'v')",
        ),
        unbound.went,
      )
    },
  ],
  [
    'a property an object is not written with is undefined',
    async () => {
      await startsWhereRead(`() => { const t: { x: 'a'; v?: 'a' } = { x: 'a' }; return t.v! }`)
      await startsWhereRead(`() => t.v!`, { before: `const t: { x: 'a'; v?: 'a' } = { x: 'a' }` })
    },
  ],
  [
    'a recursive handler helper that walks deeper into its parameter stops cleanly without stack overflow',
    async () => {
      const node = `${"{ v: 'a', m: ".repeat(17)}null as never${' }'.repeat(17)}`
      const src = `type L = { m: L; v: 'a' }
type S = { data: { r: L }; states: { a: {}; b: {}; c: {} } }
const h = (x: L, n: number): { at: 'a' } => (n > 0 ? h(x.m, n - 1) : { at: x.v })
export const g = state<S, { type: 'GO' }>()({
  data: { r: ${node} },
  initial: 'a',
  on: { GO: (_, { data }) => h(data.r, 16) },
  states: { a: {}, b: {}, c: {} },
})`
      // What it returns is what its type says, and the helper read through itself leaves that.
      const { graph, went } = await readAndRun(src, true)
      strictEqual(went, 'a')
      strictEqual(graph.complete, true)
      deepStrictEqual(movesOn(graph), ['a'])
    },
  ],
  [
    'clean helpers receiving unmodified handler event or data keep complete graphs',
    async () => {
      const evSrc = `type Next = { at: 'a' | 'b' }
type S = { data: { next: Next }; states: { a: {}; b: {}; c: {} } }
const helper = (p: { next: Next }) => p.next
export const g = state<S, { type: 'GO'; next: Next }>()({
  data: { next: { at: 'b' } },
  initial: 'a',
  on: { GO: (e) => helper(e) },
  states: { a: {}, b: {}, c: {} },
})`
      const dataSrc = `type Next = { at: 'a' | 'b' }
type S = { data: { next: Next }; states: { a: {}; b: {}; c: {} } }
const helper2 = ({ next }: { next: Next }) => next
export const g = state<S, { type: 'GO' }>()({
  data: { next: { at: 'b' } },
  initial: 'a',
  on: { GO: (_, { data }) => helper2(data) },
  states: { a: {}, b: {}, c: {} },
})`
      const ev = await readAndRun(evSrc, false)
      strictEqual(ev.graph.complete, true)
      deepStrictEqual(ev.graph.moves, [{ from: 'anywhere', on: 'GO', to: ['a', 'b'] }])
      const dt = await readAndRun(dataSrc, true)
      strictEqual(dt.went, 'b')
      strictEqual(dt.graph.complete, true)
      deepStrictEqual(dt.graph.moves, [{ from: 'anywhere', on: 'GO', to: ['a', 'b'] }])
    },
  ],
  [
    'a spread overriding a literal property is read through',
    async () => {
      const BAD = `const bad: { next?: { at: 'a' } } = { next: { at: 'c' as string as 'a' } }`
      // Read through the spread, the graph names where the kernel goes or cannot say.
      const assertSoundIncomplete = async (handler: string, before: string): Promise<void> => {
        const read = await readAndRun(handlerOf(handler, before), true)
        strictEqual(read.went, 'c')
        namedOrUnread(read, movesOn(read.graph))
      }
      await assertSoundIncomplete(`() => { const o = { next: { at: 'a' }, ...bad }; return o.next }`, BAD)
    },
  ],
  [
    'a table made by spreading consts is read by what they were made with',
    async () => {
      await movesReadAs(
        `() => ({ at: T.x })`,
        `const BASE = { x: 'c' } as const\nconst T = { ...BASE, y: 'b' } as const`,
        'c',
      )
      const AB = `const A = { x: 'c' } as const\nconst B = { y: 'b' } as const\nconst T = { ...A, ...B } as const`
      await movesReadAs(`(_, { data }) => ({ at: T[data.k] })`, AB, 'c')
      const WHOLE = `const A = { x: { at: 'c' } } as const\nconst T = { ...A, y: { at: 'b' } } as const`
      await movesReadAs(`(_, { data }) => T[data.k]`, WHOLE, 'c')
    },
  ],
  [
    'an object a handler returns goes where a name it is written under, not known until it runs, may say',
    async () => {
      await movesWhereRead(`() => ({ at: 'a' as const, [k()]: 'c' })`, `const k = (): 'zz' => 'at' as 'zz'`)
    },
  ],
  [
    'a var is undefined until its declaration runs, wherever it is written',
    async () => {
      await startsWhereRead(`(d) => { switch (d.k) { case 'y': var x: 'a' = 'a' } return x! }`)
      await startsWhereRead(`(d) => { for (const _ of d.f ? [1] : []) { var x: 'a' = 'a' } return x! }`)
      await startsWhereRead(`(d) => { let x: 'a'; if (d.f) x = 'a'; return (x as 'a')! }`)
    },
  ],
  [
    'an object written out goes where what it inherits (__proto__:) says, where it names no at of its own',
    async () => {
      await movesWhereRead(`() => ({ __proto__: P, data: {} })`, `const P = { at: 'c' as const }`)
      await movesWhereRead(`() => ({ __proto__: { at: 'c' } }) as { at: 'a' }`)
    },
  ],
  [
    'an initial given as a value, not a function, is read where it is written, as one a function returns is',
    async () => {
      await startsWhereRead(`'c' as string as 'a'`)
    },
  ],
  [
    'the event a handler is given is frozen, so a write to it throws, the handler leaves nothing, and the graph that reads its type names where it is',
    async () => {
      const POKE = `const poke = (q: { to: string }) => { q.to = 'c' }`
      const handler = `(e) => { poke(e); return { at: e.to } }`
      const source = `${POKE}\n${DATA}export const g = state<S, { type: 'GO'; to: 'a' }>()({ data: { ...D }, initial: 'a', on: { GO: ${handler} }, states: { a: {}, b: {}, c: {} } })`
      const read = await readAndRun(source, true)
      strictEqual(read.went, 'a', 'the write threw, and the state stayed where it was')
      deepStrictEqual([read.graph.complete, movesOn(read.graph)], [true, ['a']])
    },
  ],
  [
    'a result whose type does not declare at, or leaves it optional, may carry one, with no lie told: the graph cannot say where it goes',
    async () => {
      // No cast, no any: a value with an at is a { data } under structural typing, and the kernel moves on it.
      const DATUM = `{ k: 'x', i: 0, f: false, mode: 'a' } as const`
      const HELD = `let v: { data: { k: 'x' } } = { data: { k: 'x' } }\nconst withAt = { data: ${DATUM}, at: 'c' as const }\nv = withAt`
      const read = await readAndRun(handlerOf(`() => v`, HELD), true)
      strictEqual(read.went, 'c', 'the kernel goes where the at the value carries says')
      strictEqual(read.graph.complete, false)
      deepStrictEqual(read.graph.unknown, [{ from: 'anywhere', on: 'GO' }])
      const found = read.graph.findings.map((f) => f.message)
      ok(
        found.some((m) =>
          m.includes(`which says nothing of at; annotate v with an at it must have (at: undefined where it stays)`),
        ),
        found.join('; '),
      )
      // Nor does an at its type leaves optional (`at?: never`): a value of a type that leaves at out may be given it.
      const OPTIONAL = `let v: { data: { k: 'x' }; at?: never } = { data: { k: 'x' } }\nconst withAt = { data: ${DATUM}, at: 'c' as const }\nconst loose: { data: { k: 'x' } } = withAt\nv = loose`
      const optional = await readAndRun(handlerOf(`() => v`, OPTIONAL), true)
      strictEqual(optional.went, 'c', 'the kernel goes where the at the value carries says')
      strictEqual(optional.graph.complete, false)
      deepStrictEqual(optional.graph.unknown, [{ from: 'anywhere', on: 'GO' }])
      // An at its type requires is what the graph reads: at: undefined moves nowhere.
      const NEVER = `let v: { data: { k: 'x' }; at: undefined } = { data: { k: 'x' }, at: undefined }\nv = { data: ${DATUM}, at: undefined }`
      const stays = await readAndRun(handlerOf(`() => v`, NEVER), true)
      strictEqual(stays.went, 'a')
      strictEqual(stays.graph.complete, true)
      deepStrictEqual(movesOn(stays.graph), [])
    },
  ],
])
