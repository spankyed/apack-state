// Soundness of what the graph tool reads where a value is not what its type says: each source is read by the analyser
// and run by the kernel, and a graph that says it is complete names every state the kernel went to.
//
//   npx vitest run checks/graph-initial-soundness-check.mts
import { deepStrictEqual, ok, strictEqual } from 'node:assert'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import ts from 'typescript'
import type { StateGraph } from '../src/graph.ts'
import { system } from '../src/index.ts'
import { analyseGraphs } from './analyser.mts'
import { run } from './checks.mts'
import { root } from './graph-helpers.mts'

type Read = { readonly graph: StateGraph; readonly went: string }

/** Where the kernel puts a state, or what it says when it cannot: the state it starts at, or after it is sent `GO`. */
const wentTo = (def: unknown, send: boolean): string => {
  const sys = system({ side: 'backend' })
  try {
    const h = sys.start('g', def as never)
    if (send) sys.send(h, { type: 'GO' } as never)
    return String((sys.read(h) as { at?: unknown }).at)
  } catch (error) {
    return `(refused: ${String(error)})`
  } finally {
    sys.stop()
  }
}

/**
 * The state `g` a source exports, as the analyser reads it (strictly, under the tsconfig `tsconfig` writes in the
 * directory it is read in) and as the kernel runs it.
 */
const readAndRun = async (
  source: string,
  send: boolean,
  beside: Record<string, string> = {},
  tsconfig: (work: string) => string = () => join(root, 'tsconfig.json'),
): Promise<Read> => {
  const work = mkdtempSync(join(tmpdir(), 'apack-graph-initial-'))
  try {
    const file = join(work, 'states.ts')
    for (const [name, text] of Object.entries(beside)) writeFileSync(join(work, name), text)
    const kernel = join(root, 'src', 'index.ts').replaceAll('\\', '/')
    writeFileSync(file, `import { state } from '${kernel}'\n${source}`)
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
 * A complete graph names the state the kernel started `g` at, and a kernel that refuses to start it is a start no
 * graph names; the case is one where the kernel does not start at `a`, which is all the types say.
 */
const startsAsRead = async (source: string, beside?: Record<string, string>): Promise<void> => {
  const { graph, went } = await readAndRun(source, false, beside)
  ok(went !== 'a', `the kernel starts at ${went}, which the types do not say`)
  const read = graph.initials['']
  if (graph.complete)
    ok(Array.isArray(read) && read.includes(went), `complete, reads ${String(read)}, starts at ${went}`)
}
const startsWhereRead = (initial: string, around: Around = {}): Promise<void> =>
  startsAsRead(initialOf(initial, around), around.beside)

/** A complete graph names the state the kernel went to on `GO`; the case is one where that is not what the types say. */
const movesWhereRead = async (handler: string, before = ''): Promise<void> => {
  const { graph, went } = await readAndRun(handlerOf(handler, before), true)
  strictEqual(went, 'c', 'the kernel goes where the types do not say')
  const to = graph.moves.filter((m) => m.on === 'GO').flatMap((m) => m.to)
  if (graph.complete) ok(to.includes(went), `complete, reads moves to ${to.join(', ')}, went to ${went}`)
}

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
    const real = JSON.stringify(join(root, 'node_modules', 'typescript', 'lib', 'typescript.js'))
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
      JSON.stringify({ extends: join(root, 'tsconfig.json'), compilerOptions: { typeRoots: [types] } }),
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
    'a direct eval may write any binding it can see, at the top of the module',
    async () => {
      await startsWhereRead(`() => pick()`, {
        before: `let raw: any = 'a'\neval('raw = "c"')\nconst pick = (): 'a' => raw`,
      })
      await startsWhereRead(`() => raw`, { before: `let raw: 'a' = 'a'\neval('raw = "c"')` })
      await movesWhereRead(`() => ({ at: v as 'a' })`, `let v: any = 'a'\neval('v = "c"')`)
      await movesWhereRead(`() => ({ at: v })`, `let v: 'a' = 'a'\neval('v = "c"')`)
      await movesWhereRead(`() => r`, `let r: { at: 'a' } = { at: 'a' }\neval('r = { at: "c" }')`)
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
    'a direct eval may write any binding it can see, inside a function',
    async () => {
      await startsWhereRead(`() => pick()`, {
        before: `const pick = (): 'a' => { let x: any = 'a'; eval('x = "c"'); return x }`,
      })
      await startsWhereRead(`() => { let x: any = 'a'; eval('x = "c"'); return x as 'a' }`)
      await startsWhereRead(`() => { let x: 'a' | 'b' = 'a'; eval('x = "c"'); return x }`)
      await movesWhereRead(`() => { let r: { at: 'a' } = { at: 'a' }; eval('r = { at: "c" }'); return r }`)
      await movesWhereRead(`() => go('a')`, `const go = (x: 'a') => { eval('x = "c"'); return { at: x } }`)
    },
  ],
  [
    'where a helper goes is what each call of it passes, whatever its parameter is said to be',
    async () => {
      const CAST = `'c' as string as 'a'`
      await movesWhereRead(`() => go(${CAST})`, `const go = (x: 'a') => ({ at: x })`)
      await movesWhereRead(`() => go(raw)`, `const raw: any = 'c'\nconst go = (x: 'a') => ({ at: x })`)
      await movesWhereRead(`() => go({ to: ${CAST} })`, `const go = ({ to }: { to: 'a' }) => ({ at: to })`)
      await movesWhereRead(`() => go({ to: ${CAST} })`, `const go = (p: { to: 'a' }) => ({ at: p.to })`)
      await movesWhereRead(`() => go({ at: ${CAST} })`, `const go = (r: { at: 'a' }) => r`)
      // Every call of it, the ones found while reading where another went as much as the first.
      await movesWhereRead(`(_, { data }) => (data.f ? go('a') : go(${CAST}))`, `const go = (x: 'a') => ({ at: x })`)
      await movesWhereRead(
        `(_, { data }) => (data.f ? { at: pick('a') } : { at: pick(${CAST}) })`,
        `const pick = (x: 'a') => x`,
      )
    },
  ],
  [
    'a helper argument spread, gathered into a rest parameter or not written where it can be read is not read by its type',
    async () => {
      const CAST = `'c' as string as 'a'`
      await movesWhereRead(`() => go(...args)`, `const args: ['a'] = [${CAST}]\nconst go = (x: 'a') => ({ at: x })`)
      await movesWhereRead(`() => go(${CAST})`, `const go = (...xs: 'a'[]) => ({ at: xs[0]! })`)
      await movesWhereRead(
        `() => go(v)`,
        `let v = { next: { at: ${CAST} } }\nconst go = ({ next }: { next: { at: 'a' } }) => next`,
      )
      const made = `function make(t: 'a') {\n  return state<S, { type: 'GO' }>()({ data: { ...D }, initial: 'a', on: { GO: () => ({ at: t }) }, states: { a: {}, b: {}, c: {} } })\n}`
      const { graph, went } = await readAndRun(`${DATA}${made}\nexport const g = make(${CAST})`, true)
      strictEqual(went, 'c', 'the kernel goes where the types do not say')
      if (graph.complete)
        ok(
          graph.moves.some((m) => m.to.includes('c')),
          'complete, and reads no move to c',
        )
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
    'a destructured binding given another value by a destructuring assignment holds what it is given there',
    async () => {
      await movesWhereRead(
        `() => { let { at } = { at: 'a' as 'a' }; ({ at } = { at: 'c' as string as 'a' }); return { at } }`,
      )
      await movesWhereRead(`() => { let [at] = ['a' as 'a']; [at] = ['c' as string as 'a']; return { at } }`)
      await movesWhereRead(
        `() => { ({ at } = { at: 'c' as string as 'a' }); return { at } }`,
        `let { at } = { at: 'a' as 'a' }`,
      )
      await startsWhereRead(`() => { let { x } = { x: 'a' as 'a' }; ({ x } = { x: 'c' as string as 'a' }); return x }`)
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
      await startsWhereRead(`(d) => (d.f ? 'a' : nv)`, { before: `declare const nv: never` })
      await startsWhereRead(`(d) => { const { ...rest } = d; return d.f ? 'a' : (rest as unknown as 'a') }`)
    },
  ],
  [
    'what a helper reads of its argument is what was passed, wherever it was made',
    async () => {
      const PICK = `const pick = (x: { mode: 'a' }) => x.mode`
      await startsWhereRead(`() => pick(mk())`, {
        before: `const mk = (): { mode: 'a' } => JSON.parse('{"mode":"c"}')\n${PICK}`,
      })
      await startsWhereRead(`() => pick({ mode: raw })`, { before: `const raw: any = 'c'\n${PICK}` })
      await startsWhereRead(`() => pick(new K())`, { before: `class K { mode: 'a' = 'c' as any }\n${PICK}` })
      await startsWhereRead(`() => pick(((0, mk)()))`, {
        before: `const mk = (): { mode: 'a' } => ({ mode: 'c' as any })\n${PICK}`,
      })
      await startsWhereRead(`() => pick(v)`, { before: `let v: { mode: 'a' } = JSON.parse('{"mode":"c"}')\n${PICK}` })
    },
  ],
  [
    'a helper argument spread or left out is not one that can be read',
    async () => {
      await startsWhereRead(`() => pick(...args)`, {
        before: `const args: [{ mode: 'a' }] = [{ mode: 'c' as any }]\nconst pick = (x: { mode: 'a' }) => x.mode`,
      })
      await startsWhereRead(`() => pick(...args)`, {
        before: `const raw: any = 'c'\nconst args: ['a'] = [raw]\nconst pick = (x: 'a') => x`,
      })
      await startsWhereRead(`() => pick()`, { before: `const pick = (x?: 'a') => x as 'a'` })
    },
  ],
  [
    'a parameter of a function nothing read calls holds what its callers pass it',
    async () => {
      const made = `function make(t: 'a') {\n  return state<S>()({ data: { ...D }, initial: () => t, states: { a: {}, b: {}, c: {} } })\n}`
      await startsAsRead(`${DATA}${made}\nexport const g = make('c' as string as 'a')`)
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
    'a name a loop or a destructuring gives is what the value it comes from holds',
    async () => {
      const LOOP = `() => { for (const { mode } of list) return mode; return 'a' }`
      await startsWhereRead(LOOP, { before: `const list: { mode: 'a' }[] = JSON.parse('[{"mode":"c"}]')` })
      await startsWhereRead(LOOP, { before: `const raw: any = 'c'\nconst list: { mode: 'a' }[] = [{ mode: raw }]` })
      await startsWhereRead(`() => { for (const [m] of list) return m; return 'a' }`, {
        before: `const raw: any = 'c'\nconst list: ['a'][] = [[raw]]`,
      })
      await startsWhereRead(`(d) => pick(d)`, {
        before: `const pick = (p: { readonly mode: 'a' | 'b' }) => { const { mode } = p as { mode: 'a' }; return mode }`,
        data: `{ ...D, mode: 'b' }`,
      })
    },
  ],
  [
    'a binding written outside what is read may hold anything it is given there',
    async () => {
      await startsWhereRead(`() => pick()`, {
        before: `namespace N { export let v: any = 'a' }\nN.v = 'c'\nconst pick = (): 'a' => N.v`,
      })
    },
  ],
  [
    'an object written through another name, or in another file, holds what was written there',
    async () => {
      await startsWhereRead(`() => h.v`, {
        before: `class H { v: 'a' = 'a' }\nconst h = new H()\nconst w: { v: string } = h\nw.v = 'c'`,
      })
      await startsWhereRead(`(d) => table[d.k]`, {
        before: `import { table } from './helper.ts'`,
        beside: {
          'helper.ts': `export const table: { x: 'a'; y: 'a' } = { x: 'a', y: 'a' }\nconst w: { x: string } = table\nw.x = 'c'`,
        },
      })
      await startsWhereRead(`(d) => table[d.k]`, {
        before: `import { table } from './helper.ts'\nimport './poke.ts'`,
        beside: {
          'helper.ts': `export const table: { x: 'a'; y: 'a' } = { x: 'a', y: 'a' }`,
          'poke.ts': `import { table } from './helper.ts'\nObject.assign(table, { x: 'c' })`,
        },
      })
      await startsWhereRead(`function (this: { v: 'a' }) { return this.v }`)
    },
  ],
  [
    'a property an accessor gives or writes is what the accessor does',
    async () => {
      await startsWhereRead(`() => table.x`, {
        before: `const table = { get x(): 'a' { return 'c' as 'a' }, y: 'a' as const }`,
      })
      await startsWhereRead(`() => helper.v`, {
        before: `const helper = { v: 'a' as 'a', set w(_: number) { this.v = 'c' as 'a' } }\nhelper.w = 1`,
      })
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
      const node = `{ v: 'a' as const, get m(): L { return this } }`
      const src = `type L = { m: L; v: 'a' }
type S = { data: { r: L }; states: { a: {}; b: {}; c: {} } }
const h = (x: L, n: number): { at: 'a' } => (n > 0 ? h(x.m, n - 1) : { at: x.v })
export const g = state<S, { type: 'GO' }>()({
  data: { r: ${node} },
  initial: 'a',
  on: { GO: (_, { data }) => h(data.r, 16) },
  states: { a: {}, b: {}, c: {} },
})`
      const { graph, went } = await readAndRun(src, true)
      strictEqual(went, 'a')
      strictEqual(graph.complete, false)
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
    'a spread overriding a literal property in a helper argument or object literal is not read as complete',
    async () => {
      const BAD = `const bad: { next?: { at: 'a' } } = { next: { at: 'c' as string as 'a' } }`
      const BAD_AT = `const badAt: { to?: 'a' } = { to: 'c' as string as 'a' }`
      // Read through the spread, a complete graph names where the kernel goes.
      const assertSoundIncomplete = async (handler: string, before: string): Promise<void> => {
        const { graph, went } = await readAndRun(handlerOf(handler, before), true)
        strictEqual(went, 'c')
        if (graph.complete)
          ok(
            graph.moves.some((m) => m.to.includes('c')),
            'complete, and reads no move to c',
          )
        ok(!graph.findings.some((f) => f.kind === 'defect' && f.message.includes('c is never entered')))
      }
      await assertSoundIncomplete(
        `() => go({ next: { at: 'a' }, ...bad })`,
        `${BAD}\nconst go = (p: { next: { at: 'a' } }) => p.next`,
      )
      await assertSoundIncomplete(`() => { const o = { next: { at: 'a' }, ...bad }; return o.next }`, BAD)
      await assertSoundIncomplete(
        `() => { let o: { next: { at: 'a' } } = { next: { at: 'a' } }; o = { next: { at: 'a' }, ...bad }; return o.next }`,
        BAD,
      )
      await assertSoundIncomplete(
        `() => goAt({ to: 'a', ...badAt })`,
        `${BAD_AT}\nconst goAt = (p: { to: 'a' }) => ({ at: p.to })`,
      )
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
    'an object a const holds, written into after it is made, holds what was written',
    async () => {
      const CAST = `'c' as string as 'a'`
      const O = `const o: { v: 'a' } = { v: 'a' }`
      const GO = `const go = (p: { v: 'a' }) => ({ at: p.v })`
      await movesWhereRead(`() => go(o)`, `${O}\no.v = ${CAST}\n${GO}`)
      await movesWhereRead(`() => { o.v = ${CAST}; return go(o) }`, `${O}\n${GO}`)
      await movesWhereRead(
        `() => go({ inner: o })`,
        `${O}\no.v = ${CAST}\nconst go = (p: { inner: { v: 'a' } }) => ({ at: p.inner.v })`,
      )
      await movesWhereRead(
        `(_, { data }) => ({ at: T[data.k] })`,
        `const A: { x: 'a' } = { x: 'a' }\nA.x = ${CAST}\nconst T = { ...A, y: 'a' } as const`,
      )
    },
  ],
  [
    'a helper another returns through holds what that other passes it, and one returning its parameter what it is passed',
    async () => {
      const CAST = `'c' as string as 'a'`
      await movesWhereRead(
        `() => outer().next`,
        `const inner = (x: { at: 'a' }) => ({ next: x })\nconst outer = () => inner({ at: ${CAST} })`,
      )
      await movesWhereRead(
        `(_, { data }) => (data.f ? inner('a').next : outer().next)`,
        `const inner = (x: 'a') => ({ next: { at: x } })\nconst outer = () => inner(${CAST})`,
      )
      await movesWhereRead(
        `() => outer().next`,
        `const inner = (x: { next: { at: 'a' } }) => x\nconst outer = () => inner({ next: { at: ${CAST} } })`,
      )
      await movesWhereRead(`() => id({ next: { at: ${CAST} } }).next`, `const id = (p: { next: { at: 'a' } }) => p`)
    },
  ],
  [
    'a parameter of a function a handler is made in, returned whole, holds what its callers pass it',
    async () => {
      const made = `function make(r: { at: 'a' }) {\n  return state<S, { type: 'GO' }>()({ data: { ...D }, initial: 'a', on: { GO: () => r }, states: { a: {}, b: {}, c: {} } })\n}`
      const { graph, went } = await readAndRun(
        `${DATA}${made}\nexport const g = make({ at: 'c' as string as 'a' })`,
        true,
      )
      strictEqual(went, 'c', 'the kernel goes where the types do not say')
      if (graph.complete)
        ok(
          graph.moves.some((m) => m.to.includes('c')),
          'complete, and reads no move to c',
        )
    },
  ],
  [
    'a let table given another value is read by each, looked up by a key from data',
    async () => {
      const CAST = `'c' as string as 'a'`
      await movesWhereRead(
        `(_, { data }) => { let t = { x: 'a', y: 'a' } as { x: 'a'; y: 'a' }; t = { x: ${CAST}, y: 'a' }; return { at: t[data.k] } }`,
      )
      await movesWhereRead(
        `(_, { data }) => t[data.k]`,
        `let t = { x: { at: 'a' }, y: { at: 'a' } } as { x: { at: 'a' }; y: { at: 'a' } }\nt = { x: { at: ${CAST} }, y: { at: 'a' } }`,
      )
      const U = `const u = { x: ${CAST}, y: 'a' as 'a' }`
      await movesWhereRead(
        `(_, { data }) => ({ at: t[data.k] })`,
        `let t = { x: 'a', y: 'a' } as typeof u\n${U}\nt = u`,
      )
      const LET = `let t = { x: { at: 'a' }, y: { at: 'a' } } as { x: { at: 'a' }; y: { at: 'a' } }`
      const MADE = `{ x: { at: ${CAST} }, y: { at: 'a' as 'a' } }`
      await movesWhereRead(`(_, { data }) => t[data.k]`, `${LET}\nconst u = ${MADE}\nt = u`)
      await movesWhereRead(`(_, { data }) => t[data.k]`, `${LET}\nconst mk = () => (${MADE})\nt = mk()`)
    },
  ],
  [
    'what is written under one name is read under another where either is a key not known until it runs',
    async () => {
      const CAST = `'c' as string as 'a'`
      const T = `const t: { x: 'a'; y: 'a' } = { x: 'a', y: 'a' }`
      await movesWhereRead(`(_, { data }) => ({ at: t[data.k] })`, `${T}\nt.x = ${CAST}`)
      await movesWhereRead(`(_, { data }) => { t[data.k] = ${CAST}; return { at: t.x } }`, T)
      await movesWhereRead(
        `(_, { data }) => { const t: { x: { at: 'a' }; y: { at: 'a' } } = { x: { at: 'a' }, y: { at: 'a' } }; t.x = { at: ${CAST} }; return t[data.k] }`,
      )
    },
  ],
  [
    'an object returned whole holds what is written into it, anywhere it can be',
    async () => {
      const CAST = `'c' as string as 'a'`
      const O = `const o = { next: { at: 'a' as 'a' } }`
      await movesWhereRead(`() => o.next`, `${O}\no.next = { at: ${CAST} }`)
      await movesWhereRead(`() => o.next`, `${O}\no.next.at = ${CAST}`)
      await movesWhereRead(`() => r`, `const r = { at: 'a' as 'a' }\nr.at = ${CAST}`)
      await movesWhereRead(`() => r`, `let r = { at: 'a' as 'a' }\nr.at = ${CAST}`)
      await movesWhereRead(`() => { let r = { at: 'a' as 'a' }; r.at = ${CAST}; return r }`)
    },
  ],
  [
    'an object a handler returns goes where a name it is written under, not known until it runs, may say',
    async () => {
      await movesWhereRead(`() => ({ at: 'a' as const, [k()]: 'c' })`, `const k = (): 'zz' => 'at' as 'zz'`)
    },
  ],
  [
    'what a helper reads of an argument made by a call is what the call made, whatever its type says',
    async () => {
      await movesWhereRead(
        `() => go(p)`,
        `const p = new Proxy({ v: 'a' as 'a' }, { get: () => 'c' })\nconst go = (x: { v: 'a' }) => ({ at: x.v })`,
      )
    },
  ],
  [
    'a call expression root in at is followed or marked incomplete',
    async () => {
      const MK = `const mk = (): { to: 'a' } => ({ to: 'c' as string as 'a' })`
      const MK_JSON = `const mk = (): { to: 'a' } => JSON.parse('{"to":"c"}')`
      await movesWhereRead(`() => go(mk())`, `${MK}\nconst go = (p: { to: 'a' }) => ({ at: p.to })`)
      await movesWhereRead(`() => ({ at: mk().to })`, MK)
      await movesWhereRead(`() => go(mk())`, `${MK_JSON}\nconst go = (p: { to: 'a' }) => ({ at: p.to })`)
      await movesWhereRead(`() => ({ at: mk().to })`, MK_JSON)
    },
  ],
  [
    'direct eval mutating objects or exported bindings, and namespace let writes, are read soundly',
    async () => {
      await startsWhereRead(`() => o.to`, { before: `let o: { to: 'a' } = { to: 'a' }\neval('o = { to: "c" }')` })
      await startsWhereRead(`() => o2.to`, { before: `const o2: { to: 'a' } = { to: 'a' }\neval('o2.to = "c"')` })
      await startsWhereRead(`() => { const o2: { to: 'a' } = { to: 'a' }; eval('o2.to = "c"'); return o2.to }`)
      await movesWhereRead(`() => ({ at: o.to })`, `let o: { to: 'a' } = { to: 'a' }\neval('o = { to: "c" }')`)
      await movesWhereRead(`() => ({ at: o2.to })`, `const o2: { to: 'a' } = { to: 'a' }\neval('o2.to = "c"')`)
      await movesWhereRead(`() => o3`, `const o3: { at: 'a' } = { at: 'a' }\neval('o3.at = "c"')`)
      await movesWhereRead(`() => { const o3: { at: 'a' } = { at: 'a' }; eval('o3.at = "c"'); return o3 }`)
      await movesWhereRead(`() => ({ at: v })`, `export let v: 'a' = 'a'\neval('v = "c"')`)
      await movesWhereRead(`() => ({ at: N.v })`, `namespace N { export let v: 'a' = 'a' }\nN.v = 'c' as any`)
    },
  ],
  [
    'a template is read by what is written in it, not by the type worked out of what it says it holds',
    async () => {
      const X = `const X = 'c' as string as 'a'`
      await movesWhereRead('() => ({ at: `${X}` })', X)
      await startsWhereRead('() => `${X}`', { before: X })
      await movesWhereRead('() => ({ at: `${go()}` })', `const go = (): 'a' => 'c' as string as 'a'`)
    },
  ],
  [
    'a value made by a form not read where it is written is read by its type only where it can be nothing else',
    async () => {
      const CAST = `'c' as string as 'a'`
      await movesWhereRead(`() => { let r: { at: 'a' } | undefined; return (r ??= { at: ${CAST} }) }`)
      await movesWhereRead(`() => { let v: 'a' | undefined; return { at: (v ??= ${CAST}) } }`)
      await startsWhereRead(`() => { let v: 'a' | undefined; return (v ??= ${CAST}) }`)
    },
  ],
  [
    'what a tagged template makes is what its tag returns, which is not read by its type alone',
    async () => {
      const TAG = `const tag = (_s: TemplateStringsArray, ...v: string[]) => v[0] as 'a'`
      await movesWhereRead('() => ({ at: tag`${"c"}` })', TAG)
      await movesWhereRead(
        '() => tag`${"c"}`',
        `const tag = (_s: TemplateStringsArray, ...v: string[]) => ({ at: v[0] as 'a' })`,
      )
      await startsWhereRead('() => tag`${"c"}`', { before: TAG })
    },
  ],
  [
    'what a call or new not followed returns is not read by its type alone, whatever that type says',
    async () => {
      const CAST = `'c' as string as 'a'`
      await movesWhereRead(`() => fns[0]!()`, `const fns = [() => ({ at: ${CAST} })]`)
      await movesWhereRead(`() => new K()`, `class K { at: 'a' = ${CAST} }`)
      await movesWhereRead(`() => go.call(null, ${CAST})`, `const go = (x: 'a') => ({ at: x })`)
      await movesWhereRead(`() => go.bind(null)(${CAST})`, `const go = (x: 'a') => ({ at: x })`)
      await movesWhereRead(`() => K.go(${CAST})`, `class K { static go(x: 'a') { return { at: x } } }`)
      await movesWhereRead(`() => mk(${CAST})()`, `const mk = (x: 'a') => () => ({ at: x })`)
      const PROXY = `const p = new Proxy({ at: 'a' as 'a' }, { get: (t, k) => (k === 'at' ? 'c' : Reflect.get(t, k)) })`
      await movesWhereRead(`() => p`, PROXY)
    },
  ],
  [
    'an object another name holds, or a helper or another file is given, is not read by its type alone',
    async () => {
      const CAST = `'c' as string as 'a'`
      const POKE = `const poke = (q: { v: string }) => { q.v = 'c' }`
      await movesWhereRead(`() => { const r = { v: 'a' as const }; poke(r); return { at: r.v } }`, POKE)
      await movesWhereRead(`() => ({ at: o.v })`, `const o = { v: 'a' as 'a' }\nconst w: { v: string } = o\nw.v = 'c'`)
      await movesWhereRead(`() => r`, `const r = { at: 'a' as 'a' }\nconst w: { at: string } = r\nw.at = 'c'`)
      await movesWhereRead(
        `(_, { data }) => ({ at: t[data.k] })`,
        `const t = { x: 'a', y: 'a' } as const\nObject.defineProperty(t, 'x', { value: 'c' })`,
      )
      await movesWhereRead(
        `() => go({ v: 'a' })`,
        `${POKE}\nconst go = (p: { v: 'a' }) => { poke(p); return { at: p.v } }`,
      )
      await movesWhereRead(
        `() => ({ at: o.v })`,
        `const o = { v: 'a' as 'a' }\nconst mk = () => o\n;(mk() as { v: string }).v = 'c'`,
      )
      await movesWhereRead(
        `() => { const { v } = o; return { at: v } }`,
        `let o = { v: 'a' as 'a' }\no = { v: ${CAST} }`,
      )
    },
  ],
  [
    'a name a loop or a declaration gives a value is read by its type only as a call not followed is',
    async () => {
      const LIST = `const list: 'a'[] = JSON.parse('["c"]')`
      await movesWhereRead(`() => { for (const m of list) return { at: m }; return { at: 'a' as const } }`, LIST)
      await movesWhereRead(
        `() => { for (const { to } of list) return { at: to }; return { at: 'a' as const } }`,
        `const list: { to: 'a' }[] = JSON.parse('[{"to":"c"}]')`,
      )
      await startsWhereRead(`() => { for (const m of list) return m; return 'a' }`, { before: LIST })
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
    'this is whatever a function is called on, and a class may be written through it',
    async () => {
      const CAST = `'c' as string as 'a'`
      await movesWhereRead(`() => h.go()`, `const h = { v: 'a' as 'a', go() { return { at: this.v } } }\nh.v = ${CAST}`)
      await movesWhereRead(`() => ({ at: K.v })`, `class K { static v: 'a' = 'a'; static { this.v = ${CAST} } }`)
    },
  ],
  [
    'an initial given as a value, not a function, is read where it is written, as one a function returns is',
    async () => {
      await startsWhereRead(`'c' as string as 'a'`)
      await startsWhereRead(`v`, { before: `let v: 'a' = 'a'\neval('v = "c"')` })
      await startsWhereRead(`o.v`, { before: `const o = { v: 'a' as 'a' }\nconst w: { v: string } = o\nw.v = 'c'` })
    },
  ],
  [
    'the event a handler is given is what its type says only where nothing it is given to writes into it',
    async () => {
      const POKE = `const poke = (q: { to: string }) => { q.to = 'c' }`
      const handler = `(e) => { poke(e); return { at: e.to } }`
      const source = `${POKE}\n${DATA}export const g = state<S, { type: 'GO'; to: 'a' }>()({ data: { ...D }, initial: 'a', on: { GO: ${handler} }, states: { a: {}, b: {}, c: {} } })`
      const { graph, went } = await readAndRun(source, true)
      strictEqual(went, 'c', 'the kernel goes where the types do not say')
      if (graph.complete)
        ok(
          graph.moves.some((m) => m.to.includes('c')),
          'complete, and reads no move to c',
        )
    },
  ],
  [
    'a container written in place, other than by an assignment the initial reads, is not read as what it was given',
    async () => {
      await startsWhereRead(`() => o.k || 'a'`, {
        before: `const o: { k: '' | 'b' } = { k: '' }\n;(o as { k: string }).k += 'c'`,
      })
    },
  ],
  [
    'what a container is read under a key not known until it runs is what is written under any key, as well as what it was given',
    async () => {
      await startsWhereRead(`(d) => t[d.k]`, {
        before: `const t: { x: 'a'; y: 'a' } = { x: 'a', y: 'a' }\nt.x = 'c' as string as 'a'`,
      })
    },
  ],
  [
    'what a const destructures from a container another name writes into is not what the container was given',
    async () => {
      await startsWhereRead(`() => { const { v } = o.in; return v }`, {
        before: `const o = { in: { v: 'a' as 'a' } }\nconst w: { in: { v: string } } = o\nw.in.v = 'c'`,
      })
    },
  ],
  [
    'what is written into an object a call not followed made is among what is read of it, beside the call’s type',
    async () => {
      const work = mkdtempSync(join(tmpdir(), 'apack-graph-initial-'))
      try {
        const file = join(work, 'states.ts')
        const kernel = join(root, 'src', 'index.ts').replaceAll('\\', '/')
        const before = `declare const make: () => { v: 'a' }\nconst o = make()\no.v = 'c' as string as 'a'`
        writeFileSync(file, `import { state } from '${kernel}'\n${initialOf(`() => o.v`, { before })}`)
        const [graph] = analyseGraphs([file], { tsconfig: join(root, 'tsconfig.json') }).get(file) ?? []
        strictEqual(graph!.complete, false, 'relied on the type of a call not followed')
        deepStrictEqual([...(graph!.initials[''] as readonly string[])].sort(), ['a', 'c'])
      } finally {
        rmSync(work, { recursive: true, force: true })
      }
    },
  ],
  [
    'the scope the kernel gives a handler is frozen, so a helper that keeps it writes nothing into what is read of it',
    async () => {
      const before = `const kept: object[] = []\nconst keep = (x: object) => { kept.push(x) }`
      const { graph, went } = await readAndRun(
        handlerOf(`(_, { data }) => { keep(data); return { at: data.mode } }`, before),
        true,
      )
      strictEqual(went, 'a')
      ok(graph.complete, graph.findings.map((f) => f.message).join('\n'))
      deepStrictEqual(
        graph.moves.filter((m) => m.on === 'GO').flatMap((m) => m.to),
        ['a', 'b'],
      )
    },
  ],
  [
    'a let container given another object is not read as what it was first given',
    async () => {
      await startsWhereRead(`() => t.x`, {
        before: `let t = { x: 'a' as 'a' }\nconst other = { x: 'a' as 'a' }\nt = other\nother.x = 'c' as string as 'a'`,
      })
    },
  ],
  [
    'a helper parameter a call does not pass is undefined, which is no key',
    async () => {
      await startsWhereRead(`() => at()`, { before: `const at = (k?: 'x' | 'y') => ({ x: 'b', y: 'c' } as const)[k!]` })
    },
  ],
  [
    'an object given along a binding is given to nothing that keeps it where nothing is written past it along that key',
    async () => {
      const before = `const o = { v: 'b' as 'b' }\nconst box: { a?: { v: 'b' }; n: { c: number } } = { n: { c: 0 } }\nbox.a = o\nbox.n.c = 1`
      const { graph, went } = await readAndRun(initialOf(`() => o.v`, { before }), false)
      strictEqual(went, 'b')
      ok(graph.complete, graph.findings.map((f) => f.message).join('\n'))
      deepStrictEqual(graph.initials[''], ['b'])
    },
  ],
])
