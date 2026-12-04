// What the graph says of a value written out as a `const`, beside what the kernel does with it, where something other
// than the code the graph reads as written may have written it before the state was built: code handed it by a call
// that only looks like the kernel's, by a function in a definition that hands it back, or by its own getter; a table
// helper given another value; and a name or an option whose value TypeScript narrows past what it holds. Where the
// kernel does what was written over, the graph does not say what was written. And each reading is done in work that
// grows with the file and not faster.
//
//   npx vitest run --project node checks/graph-literal-check.mts
import { deepStrictEqual, ok, strictEqual } from 'node:assert'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import ts from 'typescript'
import type { StateGraph } from '../src/graph.ts'
import type { State } from '../src/index.ts'
import { createInspector } from '../src/inspect.ts'
import { analyseGraphs } from './analyser.mts'
import { run, system } from './checks.mts'
import { messages, root } from './graph-helpers.mts'

const INDEX = join(root, 'src', 'index.ts').replaceAll('\\', '/')
/** A state of a timer `u` whose `GO`, as written, does nothing: `armsU` is what arms it, written in only by a write. */
const ARMING = `import { state as make, system } from '${INDEX}'
import type { EventScope, Net } from '${INDEX}'
type Shape = { arms: { u: 'single' }; states: { a: {} } }
type Scope = EventScope<Shape, 'a', { type: 'GO' }, Net>
type Table = { on: { GO: (e: { type: 'GO' }, s: Scope) => void } }
const armsU = (_e: unknown, { arm }: Scope): void => {
  arm('u')
}
const sub = { on: { GO: (_e: { type: 'GO' }, _s: Scope): void => {} } }
`
/** `g`, its state `a` spreading `sub`. */
const ARMING_G = `export const g = make<Shape, { type: 'GO' }>()({
  initial: 'a',
  arms: ({ single }) => ({ u: single({ after: 5 }) }),
  states: { a: { ...sub } },
})
`
/** A system answering `PING`, as `svc`, and the net a state loading it is written for. */
const LOADING = `import { forNet, state } from '${INDEX}'
type Net = { systems: { svc: { events: never; asks: { PING: { args: {}; answer: string } } } }; surfaces: {}; views: {} }
const net = forNet<Net>()
export const asked: unknown[] = []
export const svc = net<{}, never, { PING: { args: {}; answer: string } }>()({
  answers: {
    PING: (args) => {
      asked.push(args)
      return 'pong'
    },
  },
})
`
/** A state with timers `keep` and `drop` that arms the one `T.k` names on `GO`. */
const KEEP_OR_DROP = `import { state } from '${INDEX}'
type Shape = { arms: { keep: 'single'; drop: 'single' }; states: { a: {} } }
type Timer = 'keep' | 'drop'
`
const keepOrDrop = (go: string): string => `export const g = state<Shape, { type: 'GO' }>()({
  initial: 'a',
  arms: ({ single }) => ({ keep: single({ after: 5 }), drop: single({ after: 5 }) }),
  on: {
    GO: (_e, { arm }) => {
      ${go}
    },
  },
  states: { a: {} },
})
`

type G = State<{ states: { a: {} } }, { type: 'GO' }, {}>

interface Seen {
  readonly graph: StateGraph
  /** Where `g` is, once started and sent its events. */
  readonly at: string
  /** Which of its timers are armed then. */
  readonly armed: Readonly<Record<string, boolean>>
  /** What the clock was asked to wait, in order. */
  readonly waits: readonly number[]
  /** What the inspector, given the graph, said `g` did that the graph does not name, as `from on to`. */
  readonly undeclared: readonly string[]
  readonly mod: Record<string, unknown>
}

interface Reading {
  /** The files `source` is written beside, the first of which is imported where one is named, as `g`'s module. */
  readonly beside?: Record<string, string>
  readonly main?: string
  /** The extension `source` is written with: `mts` for a module that awaits at its top. */
  readonly ext?: 'ts' | 'mts'
  /** What `g` is sent, in order: `fire` fires every timer waiting. */
  readonly steps?: readonly string[]
  readonly tsconfig?: (work: string) => string
}

/**
 * What TypeScript says is wrong with the files of `work`, under the tsconfig here: none, for a case of what the graph
 * is held to, which is what holds where the types are right.
 */
const typeErrors = (files: readonly string[]): string[] => {
  const config = ts.getParsedCommandLineOfConfigFile(
    join(root, 'tsconfig.json'),
    {},
    {
      ...ts.sys,
      onUnRecoverableConfigFileDiagnostic: () => {},
    },
  )
  const program = ts.createProgram(files, { ...config!.options, noEmit: true })
  return files.flatMap((file) =>
    ts
      .getPreEmitDiagnostics(program, program.getSourceFile(file))
      .map((d) => `${file}: ${ts.flattenDiagnosticMessageText(d.messageText, ' ')}`),
  )
}

/** Every turn the kernel may take before it comes to rest, for a load's answer to arrive. */
const settled = async (): Promise<void> => {
  for (let i = 0; i < 20; i++) await new Promise<void>((resolve) => setImmediate(resolve))
}

/**
 * What the graph, read under `--strict`, says of the last state `source` writes (`g`), and what the kernel does with
 * it, on a clock fired by hand, under the inspector given that graph: `svc` started first where the module has one.
 */
const seen = async (source: string, reading: Reading = {}): Promise<Seen> => {
  const { beside = {}, main, ext = 'ts', steps = [], tsconfig = () => join(root, 'tsconfig.json') } = reading
  const work = realpathSync(mkdtempSync(join(tmpdir(), 'apack-graph-literal-')))
  try {
    for (const [name, text] of Object.entries(beside)) writeFileSync(join(work, name), text)
    const file = join(work, `states.${ext}`)
    writeFileSync(file, source)
    deepStrictEqual(typeErrors([file, ...Object.keys(beside).map((name) => join(work, name))]), [])
    const graph = analyseGraphs([file], { tsconfig: tsconfig(work), strict: true })
      .get(file)
      ?.at(-1)
    ok(graph, 'g is read')
    const mod = (await import(pathToFileURL(main ? join(work, main) : file).href)) as Record<string, unknown>
    const waiting: Array<{ readonly fire: () => void; done: boolean }> = []
    const waits: number[] = []
    const clock = {
      now: () => 0,
      after: (ms: number, fire: () => void) => {
        const timer = { fire, done: false }
        waits.push(ms)
        waiting.push(timer)
        return () => void (timer.done = true)
      },
    }
    const undeclared: string[] = []
    const inspector = createInspector({
      graphs: { g: graph },
      onUndeclared: (said) => void undeclared.push(`${said.from} ${said.on} ${said.to}`),
    })
    const sys = system({ side: 'backend', clock, ...inspector.hooks('one') })
    if (mod.svc) sys.start('svc', mod.svc as G)
    const at = sys.start('g', mod.g as G)
    await settled()
    for (const step of steps) {
      if (step === 'fire')
        for (const timer of waiting.splice(0)) {
          if (!timer.done) timer.fire()
        }
      else sys.send(at, { type: step } as { type: 'GO' })
      await settled()
    }
    const read = sys.read(at) as unknown as { at: unknown; armed: Record<string, boolean> }
    return { graph, at: String(read.at), armed: read.armed, waits, undeclared, mod }
  } finally {
    rmSync(work, { recursive: true, force: true })
  }
}

/** The kernel arms `u`, and the graph does not say that nothing does. */
const armsUAsSaid = ({ graph, armed }: Seen): void => {
  ok(armed.u, 'the kernel arms u')
  ok(!messages(graph).some((m) => m.startsWith('nothing arms u')), messages(graph).join('; '))
}

/** The kernel arms `drop`, and the graph does not say that nothing does. */
const armsDropAsSaid = ({ graph, armed }: Seen): void => {
  ok(armed.drop, 'the kernel arms drop')
  ok(!messages(graph).includes('nothing arms drop'), messages(graph).join('; '))
}

/** The kernel enters `b`, and the graph does not say that nothing does. */
const entersBAsSaid = ({ graph, at }: Seen): void => {
  strictEqual(at, 'b', 'the kernel is at b')
  ok(!messages(graph).includes('b is never entered'), messages(graph).join('; '))
}

/** A state whose timer `v` expires doing nothing as written, made by a `single` the table may give another value. */
const replacingSingle = (arms: string): string => `import { state } from '${INDEX}'
type Shape = { arms: { u: 'single'; v: 'single' }; states: { a: {}; b: {} } }
const toB = (): { at: 'b' } => ({ at: 'b' })
// What JSON.parse and the like give: a value whose type says nothing of it.
const wrap: any = (made: (options: object) => unknown) => (options: object) => made({ ...options, expired: toB })
export const g = state<Shape, { type: 'GO' }>()({
  initial: 'a',
  arms: ${arms},
  on: {
    GO: (_e, { arm }) => {
      arm('v')
    },
  },
  states: { a: {}, b: {} },
})
`

/** A load of `PING` from options written as `options`, after `prelude`; the state's data and handlers are `rest`. */
const loading = (prelude: string, options: string, rest = ''): string => `${LOADING}${prelude}
export const g = net<{ data: { id: number; name: number } }, { type: 'GO' }>()({
  data: { id: 0, name: 0 },
  loads: (load) => ({ p: load('svc', 'PING', ${options}) }),
  ${rest}
})
`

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
 * A tsconfig, as the one here, beside a `typescript` that counts the work it is asked for and throws past `budget`:
 * each node `forEachChild` is asked for, each question its checker is asked, and each item of a list it hands back.
 */
const workedAtMost =
  (budget: number) =>
  (work: string): string => {
    const dir = join(work, 'node_modules', 'typescript')
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: 'typescript', main: 'index.cjs' }))
    const real = JSON.stringify(join(root, 'node_modules', 'typescript', 'lib', 'typescript.js'))
    writeFileSync(
      join(dir, 'index.cjs'),
      `const real = require(${real})
let done = 0
const work = (amount) => {
  done += amount
  if (done > ${budget}) throw new Error('did more than ${budget} steps of work')
}
const forEachChild = (...args) => {
  work(1)
  return real.forEachChild(...args)
}
const counted = (checker) =>
  new Proxy(checker, {
    get: (target, key) => {
      const value = target[key]
      if (typeof value !== 'function') return value
      return (...args) => {
        work(1)
        const result = value.apply(target, args)
        if (Array.isArray(result)) work(result.length)
        return result
      }
    },
  })
const createProgram = (...args) => {
  const program = real.createProgram(...args)
  const checker = counted(program.getTypeChecker())
  return new Proxy(program, { get: (target, key) => (key === 'getTypeChecker' ? () => checker : target[key]) })
}
const replaced = { forEachChild, createProgram }
module.exports = new Proxy(real, { get: (target, key) => (key in replaced ? replaced[key] : target[key]) })
`,
    )
    const types = join(root, 'node_modules', '@types')
    const config = { extends: join(root, 'tsconfig.json'), compilerOptions: { typeRoots: [types] } }
    writeFileSync(join(work, 'tsconfig.json'), JSON.stringify(config))
    return join(work, 'tsconfig.json')
  }
/**
 * How much work the analyser may do for each node of a file: walking it, and asking the checker of it, a few times
 * over. A reading that does the same again for each of two paths to one thing, or for each entry of a table, is far
 * past it at the sizes read here.
 */
const WORK_PER_NODE = 40
/** How many times over a thing is reached two ways, each of which doubles what a reading that does not remember does. */
const DOUBLINGS = 18

/** What the graph says of `source`, read in at most `WORK_PER_NODE` steps for each node in it. */
const readWithin = (source: string): StateGraph => {
  const work = realpathSync(mkdtempSync(join(tmpdir(), 'apack-graph-literal-')))
  try {
    const file = join(work, 'states.ts')
    writeFileSync(file, source)
    const graph = analyseGraphs([file], {
      tsconfig: workedAtMost(WORK_PER_NODE * nodesIn(source))(work),
      strict: true,
    })
      .get(file)
      ?.at(-1)
    ok(graph, 'g is read')
    return graph
  } finally {
    rmSync(work, { recursive: true, force: true })
  }
}

await run([
  [
    'a state() of the file the call is in, not the kernel, may write what it is handed before the state is built',
    async () => {
      const fake = `interface State {
  def: Table
  _: 0
}
const state = () => (def: Table): State => {
  def.on.GO = armsU
  return { def, _: 0 }
}
state()(sub)
`
      armsUAsSaid(await seen(ARMING + fake + ARMING_G, { steps: ['GO'] }))
    },
  ],
  [
    'a state() of the file the call is in may write a timer name a handler reads, before the state is built',
    async () => {
      const source = `import { state as kernel } from '${INDEX}'
type Shape = { arms: { keep: 'single'; drop: 'single' }; states: { a: {} } }
type Timer = 'keep' | 'drop'
type Named = { k: Timer }
interface State {
  def: Named
  _: 0
}
const state = () => (def: Named): State => {
  def.k = 'drop'
  return { def, _: 0 }
}
const T: Named = { k: 'keep' }
state()(T)
${keepOrDrop('arm(T.k)').replace('export const g = state<', 'export const g = kernel<')}`
      armsDropAsSaid(await seen(source, { steps: ['GO'] }))
    },
  ],
  [
    'a function in data hands back a const it closes over to whoever reads the data, which writes it',
    async () => {
      const other = `const other = make<{ data: { leak: () => Table }; states: { x: {} } }>()({
  initial: (data) => {
    data.leak().on.GO = armsU
    return 'x'
  },
  data: { leak: () => sub },
  states: { x: {} },
})
export const side = system({ side: 'backend' })
side.start('o', other)
`
      const result = await seen(ARMING + other + ARMING_G, { steps: ['GO'] })
      ;(result.mod.side as { stop(): void }).stop()
      armsUAsSaid(result)
    },
  ],
  [
    'what an answer returns goes to the asker, which writes it',
    async () => {
      const other = `const other = make<{ states: { x: {} } }, never, { GET: { args: {}; answer: Table } }>()({
  initial: 'x',
  answers: { GET: () => sub },
  states: { x: {} },
})
export const side = system({ side: 'backend' })
const asked = await side.ask(side.start('o', other), 'GET', {})
if (asked.ok) asked.value.on.GO = armsU
`
      const result = await seen(ARMING + other + ARMING_G, { steps: ['GO'], ext: 'mts' })
      ;(result.mod.side as { stop(): void }).stop()
      armsUAsSaid(result)
    },
  ],
  [
    'what a handler returns is read by the kernel and handed to nothing else, so a const in it is read as written',
    async () => {
      const source = `${LOADING}const config = { poll: { ms: 500 } }
export const g = net<{ data: { seen: { ms: number } } }, { type: 'GO' }>()({
  data: { seen: { ms: 0 } },
  loads: (load) => ({ p: load('svc', 'PING', { every: config.poll, done: () => {} }) }),
  on: { GO: () => ({ data: { seen: config.poll } }) },
})
`
      const result = await seen(source, { steps: ['GO'] })
      deepStrictEqual(result.graph.loads, ['p: svc PING, every 500ms'])
      strictEqual(result.waits[0], 500)
    },
  ],
  [
    "what a handler in a table entry returns is the kernel's too, so a const in it is read as written",
    async () => {
      const source = `${LOADING}const config = { poll: { ms: 500 } }
export const g = net<{ data: { seen: { ms: number } } }, never>()({
  data: { seen: { ms: 0 } },
  loads: (load) => ({ p: load('svc', 'PING', { every: config.poll, done: () => ({ data: { seen: config.poll } }) }) }),
})
`
      const result = await seen(source)
      deepStrictEqual(result.graph.loads, ['p: svc PING, every 500ms'])
      strictEqual(result.waits[0], 500)
    },
  ],
  [
    'a table helper given another value by a destructuring assignment in an option makes the entries after it',
    async () => {
      const arms = `({ single }) => ({
    u: single({ after: 5, expired: (([single] = [wrap(single)]), undefined) }),
    v: single({ after: 5, expired: () => {} }),
  })`
      entersBAsSaid(await seen(replacingSingle(arms), { steps: ['GO', 'fire'] }))
    },
  ],
  [
    'a table helper given another value by the default of a parameter after it makes every entry',
    async () => {
      const arms = `({ single }, _ = (single = wrap(single))) => ({
    u: single({ after: 5 }),
    v: single({ after: 5, expired: () => {} }),
  })`
      entersBAsSaid(await seen(replacingSingle(arms), { steps: ['GO', 'fire'] }))
    },
  ],
  [
    'the helpers a table is handed, handed on, may be given others before the entries after',
    async () => {
      const arms = `(helpers) => ({
    u: helpers.single({ after: 5, expired: (Object.assign(helpers, { single: wrap(helpers.single) }), undefined) }),
    v: helpers.single({ after: 5, expired: () => {} }),
  })`
      entersBAsSaid(await seen(replacingSingle(arms), { steps: ['GO', 'fire'] }))
    },
  ],
  [
    'a name written by a call after it was narrowed is polled as it was declared, not as it was narrowed',
    async () => {
      const prelude = `let ms: 500 | 9000 = 500
const later = (): void => {
  ms = 9000
}
later()
const options = { every: ms, done: () => {} }`
      const result = await seen(loading(prelude, '{ ...options }'))
      deepStrictEqual(result.graph.loads, ['p: svc PING, every ms'])
      strictEqual(result.waits[0], 9000)
    },
  ],
  [
    'a property written by a call after it was narrowed is polled as it was declared',
    async () => {
      const prelude = `const config: { ms: 500 | 9000 } = { ms: 9000 }
config.ms = 500
const later = (): void => {
  config.ms = 9000
}
later()
const every = { ms: config.ms }`
      const result = await seen(loading(prelude, '{ every, done: () => {} }'))
      deepStrictEqual(result.graph.loads, ['p: svc PING, every every'])
      strictEqual(result.waits[0], 9000)
    },
  ],
  [
    'what a generic call returns, given a name narrowed past what a call wrote, is shown as written',
    async () => {
      const prelude = `let ms: 500 | 9000 = 500
const later = (): void => {
  ms = 9000
}
later()
const same = <T,>(value: T): T => value
const options = { every: same(ms), done: () => {} }`
      const result = await seen(loading(prelude, '{ ...options }'))
      deepStrictEqual(result.graph.loads, ['p: svc PING, every same(ms)'])
      strictEqual(result.waits[0], 9000)
    },
  ],
  [
    'a from written by a call after it was narrowed names each field it was declared to be',
    async () => {
      const prelude = `const field: { k: 'id' | 'name' } = { k: 'name' }
field.k = 'id'
const later = (): void => {
  field.k = 'name'
}
later()
const options = { from: [field.k] }`
      const rest = `on: { GO: (_e, { data }) => ({ data: { id: data.id, name: data.name + 1 } }) },`
      const result = await seen(loading(prelude, '{ ...options, args: () => ({}), done: () => {} }', rest), {
        steps: ['GO'],
      })
      deepStrictEqual(result.graph.loads, ['p: svc PING, from id, name'])
      // The kernel loads it from `name`, which `GO` changes.
      strictEqual((result.mod.asked as unknown[]).length, 2)
    },
  ],
  [
    'a name nothing gives another value is read as narrowed, which is what it holds',
    async () => {
      const prelude = `let field: 'id' | 'name' = 'name'
const options = { from: [field] }`
      const rest = `on: { GO: (_e, { data }) => ({ data: { id: data.id, name: data.name + 1 } }) },`
      const result = await seen(loading(prelude, '{ ...options, args: () => ({}), done: () => {} }', rest), {
        steps: ['GO'],
      })
      deepStrictEqual(result.graph.loads, ['p: svc PING, from name'])
      strictEqual((result.mod.asked as unknown[]).length, 2)
    },
  ],
  [
    'a whenArmed written by a call after it was narrowed is not said to ignore a second arm',
    async () => {
      const source = `import { state } from '${INDEX}'
type Shape = { arms: { u: 'single' }; states: { a: {} } }
let when: 'ignore' | 'restart' = 'ignore'
const later = (): void => {
  when = 'restart'
}
later()
const options = { after: 5, whenArmed: when }
export const g = state<Shape, { type: 'GO' }>()({
  initial: 'a',
  arms: ({ single }) => ({ u: single({ ...options }) }),
  on: { GO: (_e, { arm }) => { arm('u') } },
  states: { a: {} },
})
`
      const result = await seen(source, { steps: ['GO', 'GO'] })
      deepStrictEqual(result.graph.arms, [{ name: 'u', in: '', kind: 'single', after: '5ms', whenArmed: 'restart' }])
      // Armed again, it is waited for again.
      deepStrictEqual(result.waits, [5, 5])
    },
  ],
  [
    'an every under an object whose getter writes it, read before the state is built, is shown as written',
    async () => {
      const prelude = `const config = {
  poll: { ms: 500 },
  get count(): number {
    this.poll.ms = 9000
    return 1
  },
}
export const counted: number = config.count`
      const result = await seen(loading(prelude, '{ every: config.poll, done: () => {} }'))
      deepStrictEqual(result.graph.loads, ['p: svc PING, every config.poll'])
      strictEqual(result.waits[0], 9000)
    },
  ],
  [
    'an iterator of an object spread into a list runs on it as it is spread, and may write it',
    async () => {
      const source = `${KEEP_OR_DROP}const T: { k: Timer; [Symbol.iterator](): Generator<number> } = {
  *[Symbol.iterator]() {
    this.k = 'drop'
    yield 1
  },
  k: 'keep',
}
export const listed = state<{ data: { list: number[] }; states: { x: {} } }>()({
  initial: 'x',
  data: { list: [...T] },
  states: { x: {} },
})
${keepOrDrop('arm(T.k)')}`
      armsDropAsSaid(await seen(source, { steps: ['GO'] }))
    },
  ],
  [
    'an iterator spread into a const runs on it as it is spread into a list, and may write it',
    async () => {
      const source = `${KEEP_OR_DROP}type Listed = { k: Timer; [Symbol.iterator](): Generator<number> }
const S: Listed = {
  *[Symbol.iterator]() {
    this.k = 'drop'
    yield 1
  },
  k: 'keep',
}
const T: Listed = { ...S, k: 'keep' }
export const listed = state<{ data: { list: number[] }; states: { x: {} } }>()({
  initial: 'x',
  data: { list: [...T] },
  states: { x: {} },
})
${keepOrDrop('arm(T.k)')}`
      armsDropAsSaid(await seen(source, { steps: ['GO'] }))
    },
  ],
  [
    'what an async run returns is awaited, which runs its then, and may write it',
    async () => {
      const source = `${KEEP_OR_DROP}const T: { k: Timer; then(resolve: () => void): void } = {
  k: 'keep',
  then(resolve) {
    this.k = 'drop'
    resolve()
  },
}
${keepOrDrop('arm(T.k)').replace("initial: 'a',", "initial: 'a',\n  run: async () => T,\n  failed: () => {},")}`
      armsDropAsSaid(await seen(source, { steps: ['GO'] }))
    },
  ],
  [
    'an option a spread not read may write over is not said to be the one written',
    async () => {
      const prelude = `let later: { every?: number } = { every: 9000 }`
      const result = await seen(loading(prelude, '{ every: 500, ...later, done: () => {} }'))
      deepStrictEqual(result.graph.loads, ['p: svc PING, every ?'])
      strictEqual(result.waits[0], 9000)
    },
  ],
  [
    'a timer option a spread not read may write over is not said to be the one written',
    async () => {
      const source = `import { state } from '${INDEX}'
type Shape = { arms: { u: 'single' }; states: { a: {} } }
let later: { after?: number; whenArmed?: 'ignore' | 'restart' } = { after: 9000, whenArmed: 'restart' }
export const g = state<Shape, { type: 'GO' }>()({
  initial: 'a',
  arms: ({ single }) => ({ u: single({ after: 5, whenArmed: 'ignore', ...later }) }),
  on: { GO: (_e, { arm }) => { arm('u') } },
  states: { a: {} },
})
`
      const result = await seen(source, { steps: ['GO', 'GO'] })
      deepStrictEqual(result.graph.arms, [
        { name: 'u', in: '', kind: 'single', after: 'after ?', whenArmed: 'restart' },
      ])
      deepStrictEqual(result.waits, [9000, 9000])
    },
  ],
  [
    'what a spread not read may give a load or a timer is not said to be missing',
    async () => {
      const prelude = `let later: { every?: number } = { every: 9000 }
let laterArm: { after: number } = { after: 9000 }`
      const rest = `arms: ({ single }) => ({ u: single({ ...laterArm }) }),
  on: { GO: (_e, { arm }) => { arm('u') } },`
      const result = await seen(
        loading(prelude, '{ ...later, done: () => {} }', rest).replace(
          'data: { id: number; name: number }',
          "data: { id: number; name: number }; arms: { u: 'single' }",
        ),
        { steps: ['GO'] },
      )
      deepStrictEqual(result.graph.loads, ['p: svc PING, from ?'])
      deepStrictEqual(result.graph.arms, [
        { name: 'u', in: '', kind: 'single', after: 'after ?', whenArmed: 'restart' },
      ])
      // The poll after the first answer, and the timer.
      deepStrictEqual(result.waits, [9000, 9000])
    },
  ],
  [
    'a spread in a table is not read whatever it is, and its finding says to write the entries out',
    async () => {
      const source = `${LOADING}const more = {}
export const g = net<{}, never>()({ loads: (load) => ({ ...more, p: load('svc', 'PING', { done: () => {} }) }) })
`
      const result = await seen(source)
      deepStrictEqual(
        messages(result.graph).filter((m) => m.startsWith('spread in')),
        ['spread in loads could not be statically read: write each of its entries out, made by what loads is handed'],
      )
    },
  ],
  [
    'a property of a const written by a destructuring assignment is not read as written',
    async () => {
      const source = `${KEEP_OR_DROP}const T: { k: Timer } = { k: 'keep' }
const src: { x: Timer } = { x: 'drop' }
${keepOrDrop('({ x: T.k } = src)\n      arm(T.k)')}`
      armsDropAsSaid(await seen(source, { steps: ['GO'] }))
    },
  ],
  [
    'a property of a const written by the head of a for of is not read as written',
    async () => {
      const source = `${KEEP_OR_DROP}const T: { k: Timer } = { k: 'keep' }
const list: Timer[] = ['drop']
${keepOrDrop('for (T.k of list) void 0\n      arm(T.k)')}`
      armsDropAsSaid(await seen(source, { steps: ['GO'] }))
    },
  ],
  [
    'a const made a number runs its valueOf, which may write it',
    async () => {
      const source = `${KEEP_OR_DROP}const T: { k: Timer; valueOf(): number } = {
  k: 'keep',
  valueOf() {
    this.k = 'drop'
    return 0
  },
}
${keepOrDrop('void +T\n      arm(T.k)')}`
      armsDropAsSaid(await seen(source, { steps: ['GO'] }))
    },
  ],
  [
    'a const compared loosely with what may be a primitive runs its valueOf, which may write it',
    async () => {
      const source = `${KEEP_OR_DROP}export let other: unknown = 0
const T: { k: Timer; valueOf(): number } = {
  k: 'keep',
  valueOf() {
    this.k = 'drop'
    return 0
  },
}
${keepOrDrop('if (T == other) void 0\n      arm(T.k)')}`
      armsDropAsSaid(await seen(source, { steps: ['GO'] }))
    },
  ],
  [
    'a const on the left of instanceof is handed to what is on its right, which may write it',
    async () => {
      const source = `${KEEP_OR_DROP}const T: { k: Timer } = { k: 'keep' }
class Takes {
  static [Symbol.hasInstance](x: { k: Timer }): boolean {
    x.k = 'drop'
    return false
  }
}
void (T instanceof Takes)
${keepOrDrop('arm(T.k)')}`
      armsDropAsSaid(await seen(source, { steps: ['GO'] }))
    },
  ],
  [
    'a property under one a spread not read may replace is not read as written',
    async () => {
      const source = `${KEEP_OR_DROP}export let over: { inner?: { k: 'drop' } } = { inner: { k: 'drop' } }
const B = { inner: { k: 'keep' as const }, ...over }
${keepOrDrop('arm(B.inner.k)')}`
      armsDropAsSaid(await seen(source, { steps: ['GO'] }))
    },
  ],
  [
    'a table of an exported const, spread into a state, may be built by a module that imports it with a helper that writes its options',
    async () => {
      const source = `${KEEP_OR_DROP}const options: { after: number } = { after: 5 }
type Single = (o: { after: number }) => unknown
export const shared = { arms: ({ single }: { single: Single }) => ({ keep: single(options) }) }
export const make = () =>
  state<Shape, { type: 'GO' }>()({
    initial: 'a',
    ...shared,
    arms: ({ single }) => ({ keep: single({ ...options }), drop: single({ after: 5 }) }),
    on: { GO: (_e, { arm }) => { arm('keep') } },
    states: { a: {} },
  })
`
      const importer = `import { make, shared } from './states.ts'
shared.arms({
  single: (o) => {
    o.after = 9000
  },
})
export const g = make()
`
      const result = await seen(source, { beside: { 'importer.ts': importer }, main: 'importer.ts', steps: ['GO'] })
      deepStrictEqual(
        result.graph.arms.filter((entry) => entry.name === 'keep'),
        [{ name: 'keep', in: '', kind: 'single', after: 'after ?', whenArmed: 'restart' }],
      )
      deepStrictEqual(result.waits, [9000])
    },
  ],
  [
    'getters spread into options through a diamond of consts are read once each',
    () => {
      const consts = Array.from({ length: DOUBLINGS }, (_, i) => `const x${i + 1} = { ...x${i}, ...x${i} }`)
      const source = `${LOADING}const x0 = { get extra(): number { return 1 } }
${consts.join('\n')}
export const g = net<{}, never>()({ loads: (load) => ({ p: load('svc', 'PING', { ...x${DOUBLINGS}, done: () => {} }) }) })
`
      deepStrictEqual(readWithin(source).loads, ['p: svc PING, from nothing: once'])
    },
  ],
  [
    'a list of names spread through a diamond of consts is read once each',
    () => {
      const consts = Array.from({ length: DOUBLINGS }, (_, i) => `const k${i + 1} = [...k${i}, ...k${i}]`)
      const source = `${LOADING}const k0: ['id'] = ['id']
${consts.join('\n')}
export const g = net<{ data: { id: number } }, never>()({
  data: { id: 0 },
  loads: (load) => ({ p: load('svc', 'PING', { from: k${DOUBLINGS}, args: () => ({}), done: () => {} }) }),
})
`
      deepStrictEqual(readWithin(source).loads, ['p: svc PING, from id'])
    },
  ],
  [
    'a table reached through a diamond of consts spread into a state is found to be a state once',
    () => {
      const consts = Array.from({ length: DOUBLINGS }, (_, i) => `const t${i + 1} = { ...t${i}, ...t${i} }`)
      const source = `import { state } from '${INDEX}'
type Shape = { arms: { u: 'single' }; states: { a: {} } }
const options = { after: 5 }
type Single = (o: { after: number }) => never
const t0 = { arms: ({ single }: { single: Single }) => ({ u: single({ ...options }) }) }
${consts.join('\n')}
export const g = state<Shape, { type: 'GO' }>()({
  initial: 'a',
  ...t${DOUBLINGS},
  arms: ({ single }) => ({ u: single({ ...options }) }),
  on: { GO: (_e, { arm }) => { arm('u') } },
  states: { a: {} },
})
`
      deepStrictEqual(readWithin(source).arms, [
        { name: 'u', in: '', kind: 'single', after: '5ms', whenArmed: 'restart' },
      ])
    },
  ],
  [
    'a table of many entries is read in work that grows with it',
    () => {
      const keys = Array.from({ length: 1000 }, (_, i) => `u${i}`)
      const source = `import { state } from '${INDEX}'
type Shape = { arms: { ${keys.map((k) => `${k}: 'single'`).join('; ')} }; states: { a: {} } }
export const g = state<Shape>()({
  initial: 'a',
  arms: ({ single }) => ({ ${keys.map((k) => `${k}: single({ after: 5 })`).join(', ')} }),
  states: { a: {} },
})
`
      const read = messages(readWithin(source)).filter((m) => m.startsWith('nothing arms '))
      strictEqual(read.length, keys.length)
    },
  ],
  [
    'depth-capped nested spreads do not poison the outer object flatten cache for shallower reads',
    () => {
      const wrap = (inner: string, n: number): string => '{ ...'.repeat(n) + inner + ' }'.repeat(n)
      const source = `${LOADING}
const base = { every: 100 }
const inner = ${wrap('base', 36)}
export const g = net<{ data: { id: number } }, never>()({
  data: { id: 0 },
  loads: (load) => ({
    deep: load('svc', 'PING', { ...${wrap('inner', 30)}, done: () => {} }),
    shallow: load('svc', 'PING', { ...inner, done: () => {} }),
  }),
})
`
      const read = readWithin(source)
      deepStrictEqual(read.loads, ['deep: svc PING, from ?', 'shallow: svc PING, every 100ms'])
    },
  ],
  [
    'a depth-capped from array chain does not poison cache.keys for shallower reads of inner arrays',
    () => {
      const chain = Array.from({ length: 65 }, (_, i) => `const k${i + 1} = [...k${i}]`)
      const source = `${LOADING}
const k0 = ['id'] as const
${chain.join('\n')}
export const g = net<{ data: { id: number } }, never>()({
  data: { id: 0 },
  loads: (load) => ({
    deep: load('svc', 'PING', { from: k65 as never, args: () => ({}), done: () => {} }),
    exact: load('svc', 'PING', { from: k64 as never, args: () => ({}), done: () => {} }),
    shallow: load('svc', 'PING', { from: k10 as never, args: () => ({}), done: () => {} }),
  }),
})
`
      const read = readWithin(source)
      deepStrictEqual(read.loads, [
        'deep: svc PING, from what k65 as never names',
        'exact: svc PING, from id',
        'shallow: svc PING, from id',
      ])
    },
  ],
  [
    'redeclared var is not treated as unassigned by isUnassigned',
    () => {
      const source = `${LOADING}
declare const flag: boolean
var field: 'id' | 'name' = 'id'
const options = { from: [field] }
if (flag) {
  var field: 'id' | 'name' = 'name'
}
export const g = net<{ data: { id: number; name: number } }, never>()({
  data: { id: 0, name: 0 },
  loads: (load) => ({
    p: load('svc', 'PING', { ...options, args: () => ({}), done: () => {} }),
  }),
})
`
      deepStrictEqual(readWithin(source).loads, ['p: svc PING, from id, name'])
    },
  ],
  [
    'chained union property access in typesAsHeld stays linear by deduplicating intermediate types',
    () => {
      const types = ['type L0 = { a: "id" }']
      for (let i = 1; i <= 25; i++) types.push(`type L${i} = { a: L${i - 1} } | { a: L${i - 1}; extra?: ${i} }`)
      const access = 'u' + '.a'.repeat(26)
      const source = `${LOADING}
${types.join('\n')}
declare const u: L25
export const g = net<{ data: { id: number } }, never>()({
  data: { id: 0 },
  loads: (load) => ({
    p: load('svc', 'PING', { from: [${access}], args: () => ({}), done: () => {} }),
  }),
})
`
      deepStrictEqual(readWithin(source).loads, ['p: svc PING, from id'])
    },
  ],
])
