// Soundness of what the graph tool reads where a value is not what its type says: each source is read by the analyser
// and run by the kernel, and a graph that says it is complete names every state the kernel went to.
//
//   npx vitest run checks/graph-initial-soundness-check.mts
import { deepStrictEqual, ok, strictEqual } from 'node:assert'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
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

/** The state `g` a source exports, as the analyser reads it (strictly) and as the kernel runs it. */
const readAndRun = async (source: string, send: boolean, beside: Record<string, string> = {}): Promise<Read> => {
  const work = mkdtempSync(join(tmpdir(), 'apack-graph-initial-'))
  try {
    const file = join(work, 'states.ts')
    for (const [name, text] of Object.entries(beside)) writeFileSync(join(work, name), text)
    const kernel = join(root, 'src', 'index.ts').replaceAll('\\', '/')
    writeFileSync(file, `import { state } from '${kernel}'\n${source}`)
    const graphs = analyseGraphs([file], { tsconfig: join(root, 'tsconfig.json'), strict: true }).get(file) ?? []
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

await run([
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
      const assertSoundIncomplete = async (handler: string, before: string): Promise<void> => {
        const { graph, went } = await readAndRun(handlerOf(handler, before), true)
        strictEqual(went, 'c')
        strictEqual(graph.complete, false)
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
])
