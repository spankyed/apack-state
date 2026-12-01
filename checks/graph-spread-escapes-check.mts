// What the graph says of a state whose table may not stay as it is written, beside what the kernel does with it: a
// state `g` whose `GO` handler, as written, does nothing, and which arms its timer `u` only where something has put
// another handler in its place. Where the kernel arms `u`, the graph may not say that nothing does; where it does not,
// the graph still says so. And the reading ends, in an amount of work that grows with the file and not faster.
//
//   npx vitest run --project node checks/graph-spread-escapes-check.mts
import { ok, strictEqual } from 'node:assert'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { runInThisContext } from 'node:vm'
import ts from 'typescript'
import type { StateGraph } from '../src/graph.ts'
import type { State, ViewHost, ViewUpdate } from '../src/index.ts'
import { analyseGraphs } from './analyser.mts'
import { rest, run, system } from './checks.mts'
import { messages, root } from './graph-helpers.mts'

const INDEX = join(root, 'src', 'index.ts').replaceAll('\\', '/')
const HEAD = `import { state } from '${INDEX}'
import type { EventScope, Net } from '${INDEX}'
type Shape = { arms: { u: 'single' }; states: { a: {} } }
type Scope = EventScope<Shape, 'a', { type: 'GO' }, Net>
type On = { GO: unknown }
type Tabled = { on: On }
const armsU = (_e: unknown, { arm }: Scope): void => {
  arm('u')
}
`
/** A handler, written where it is used, that arms nothing. */
const QUIET = `(_e: { type: 'GO' }, _s: Scope): void => {}`
/** The timer `g` declares, as it is written where nothing else is said. */
const ARMS = `arms: ({ single }) => ({ u: single({ after: 5 }) }),`
/** `g`, whose state `a` is written as `a`, its timer as `arms`, and what else its definition has as `top`. */
const stateWith = (a: string, { arms = ARMS, top = '' } = {}): string => `
export const g = state<Shape, { type: 'GO' }>()({
  initial: 'a',
  ${arms}${top}
  states: { a: ${a} },
})
`
/** A table, as written, that arms nothing. */
const SUB = `const sub = { on: { GO: ${QUIET} } }\n`
/**
 * A spread source with nothing nested in it, the same object under another name, and, through that name, a `listen`
 * that changes the table of the definition it is spread into.
 */
const ALIASED = `const good = { listen() {} }
const alias = good
alias.listen = function (this: unknown) {
  ;(this as Tabled).on.GO = armsU
}
`
/**
 * A state of two, `a` with the timer `u` and `b` where it starts, each spreading one table: `MOVE` goes to `a`, and
 * `GO`, as written, does nothing. What `b` adds is in `b`, and what is written before the state in `before`.
 */
const twoSharing = (b: string, before = ''): string => `type Moves = { type: 'GO' } | { type: 'MOVE' }
type Two = { states: { a: { arms: { u: 'single' } }; b: { arms: { v: 'single' } } } }
const armsInA = (_e: unknown, { arm }: EventScope<Two, 'a', Moves, Net>): void => {
  arm('u')
}
const shared = { on: { GO: (_e: Moves, _s: unknown): void => {}, MOVE: (): { at: 'a' } => ({ at: 'a' }) } }
${before}
export const g = state<Two, Moves>()({
  initial: 'b',
  states: {
    a: { arms: ({ single }) => ({ u: single({ after: 5 }) }), ...shared },
    b: { ...shared, ${b} },
  },
})
`
/** What `b` declares of its own timer. */
const V = `arms: ({ single }) => ({ v: single({ after: 5 }) })`
/** `b` is left for `a`, where `GO` is then sent. */
const MOVE_THEN_GO = { events: ['MOVE', 'GO'] }
/** A child a state starts, which does nothing. */
const CHILD = `const child = state<{ states: { x: {} } }>()({ initial: 'x', states: { x: {} } })
type Starting = { arms: { u: 'single' }; starts: { kid: typeof child }; states: { a: {} } }
`
/** `g`, starting `child` with `options`, and spreading the table `sub` into `a`. */
const startingWith = (options: string): string => `${SUB}const options = ${options}
export const g = state<Starting, { type: 'GO' }>()({
  initial: 'a',
  ${ARMS}
  starts: (start) => ({ kid: start(child, { ...options }) }),
  states: { a: { ...sub } },
})
`
/** A state the other name is spread into, so that it is read first or last. */
const ALIAS_STATE = `export const other = state<{ states: { a: {} } }>()({ initial: 'a', states: { a: { ...alias } } })\n`
/** What, written after `g`'s definition is read as `g.def`, puts `armsU` in place of the `GO` of its state `a`. */
const ARMED_THROUGH = `.def as unknown as { states: { a: Tabled } }).states.a.on.GO = armsU`
/** `g` written in a namespace, spreading `sub`, which is written outside it. */
const IN_NAMESPACE = `export const g = state<Shape, { type: 'GO' }>()({ initial: 'a', ${ARMS} states: { a: { ...sub } } })`
/** A key that says it is `other` and is `to`: changed through a name of a wider type, which TypeScript allows. */
const lyingKey = (to: string, says = 'other'): string => `const keys: { k: '${says}' } = { k: '${says}' }
const wider: { k: string } = keys
wider.k = '${to}'
`
/** A net with a view to follow and a system that answers `X` with progress, for the table options that hear them. */
const OPTIONS_NET = `import { forNet } from '${INDEX}'
type Heard = { systems: { svc: { events: never; asks: { X: { args: {}; answer: void; progress: number } } } }; surfaces: {}; views: { docs: { all: { args: {}; result: number } } } }
type Arming = { arm: (k: 'u') => void }
`

/**
 * STAND-IN, until the kernel branch that deep-freezes definitions is merged: `state` as that contract makes it. What it
 * returns has its definition frozen before it is returned, with every plain object and array reachable from it through
 * own properties; functions and class instances are left as they are. A case run with `frozen` imports this in place of
 * the library's `state`; once the builder does it, `frozen` and this go, and those cases run the library's.
 */
const FROZEN_STATE = `import { forNet as unfrozen } from '${INDEX}'
const freeze = (value: unknown, seen = new Set<object>()): void => {
  if (typeof value !== 'object' || value === null || seen.has(value)) return
  const proto: unknown = Object.getPrototypeOf(value)
  if (!Array.isArray(value) && proto !== Object.prototype && proto !== null) return
  seen.add(value)
  Object.freeze(value)
  for (const key of Reflect.ownKeys(value)) {
    const own = Object.getOwnPropertyDescriptor(value, key)
    if (own && 'value' in own) freeze(own.value, seen)
  }
}
export const forNet =
  (resolve?: (name: string) => string) =>
  () =>
  (def: never): { def: unknown } => {
    const made = unfrozen(resolve)()(def) as { def: unknown }
    freeze(made.def)
    return made
  }
export const state = forNet()
`
/** The library's `state`, as `HEAD` imports it. */
const STATE_IMPORT = `import { state } from '${INDEX}'`

type G = State<{ arms: { u: 'single' }; states: { a: {} } }, { type: 'GO' }, {}>

interface Seen {
  readonly graph: StateGraph
  /** Whether the kernel, having started `g` and sent it its events, has `u` armed. */
  readonly armed: boolean
  /** Where `g` is then. */
  readonly at: string
  /** The module `g` was run from, as its exports are once it has run. */
  readonly mod: Record<string, unknown>
}

interface Reading {
  /** The files `source` is written beside. */
  readonly beside?: Record<string, string>
  /** The tsconfig it is read under, given the directory it is written in. */
  readonly tsconfig?: (work: string) => string
  /** Which of the states it writes, in the order written, is `g`: the last where this is not said. */
  readonly g?: number
  /** The events `g` is sent, in order: `GO` where this is not said. */
  readonly events?: readonly string[]
  /** Whether each timer armed as `g` starts expires before the events are sent (or how many rounds to expire). */
  readonly expire?: boolean | number
  /** Picks `g` from the imported module when it is not exported directly as `g`. */
  readonly pick?: (mod: Record<string, unknown>) => G
  /** Whether to transpile `states.ts` to `.mjs` before importing (for non-erasable TypeScript syntax like `namespace`). */
  readonly transpile?: boolean
  /** How many updates each view `g` follows is delivered, one after another, before its events are sent. */
  readonly updates?: number
  /** An export started, under its own name, before `g`, whose work is waited for before `g`'s events are sent. */
  readonly alongside?: string
  /** Whether `g` is run with its definition deep-frozen as it is made (`FROZEN_STATE`, a stand-in for the builder). */
  readonly frozen?: boolean
}

/**
 * What the graph says of `g` in `source` (written after `HEAD`, but for the `///` directives it starts with, which are
 * only directives at the top of a file), and what the kernel does with it.
 */
const seen = async (source: string, reading: Reading = {}): Promise<Seen> => {
  const { beside = {}, tsconfig = () => join(root, 'tsconfig.json'), g: which = -1 } = reading
  const { events = ['GO'], expire = false, pick, transpile = false, updates = 0, alongside, frozen = false } = reading
  const work = realpathSync(mkdtempSync(join(tmpdir(), 'apack-graph-spread-')))
  try {
    for (const [name, text] of Object.entries(beside)) writeFileSync(join(work, name), text)
    const file = join(work, 'states.ts')
    const directives = /^(?:\/\/\/.*\n)*/.exec(source)![0]
    const full = directives + HEAD + source.slice(directives.length)
    writeFileSync(file, full)
    const graph = analyseGraphs([file], { tsconfig: tsconfig(work) })
      .get(file)
      ?.at(which)
    ok(graph, 'g is read')
    let entry = file
    if (frozen) {
      entry = join(work, 'frozen-states.ts')
      writeFileSync(join(work, 'frozen-state.ts'), FROZEN_STATE)
      writeFileSync(entry, full.replace(STATE_IMPORT, `import { state } from './frozen-state.ts'`))
    }
    if (transpile) {
      entry = join(work, 'states.mjs')
      const { outputText } = ts.transpileModule(full, {
        compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ESNext },
      })
      writeFileSync(entry, outputText)
    }
    const mod = (await import(pathToFileURL(entry).href)) as Record<string, unknown>
    // What a module does once it has run, such as importing itself, it says it has done by `ready`.
    await mod.ready
    const g = pick ? pick(mod) : (mod.g as G)
    const due: Array<() => void> = []
    const after = (_ms: number, fire: () => void): (() => void) => {
      due.push(fire)
      return () => {}
    }
    const heard: Array<(update: ViewUpdate<unknown>) => void> = []
    const views: ViewHost = (_feature, _view, _args, hear) => {
      heard.push(hear)
      return () => {}
    }
    const sys = system({ side: 'backend', clock: { now: () => 0, after }, views })
    if (alongside) sys.start(alongside, mod[alongside] as G)
    const at = sys.start('g', g)
    for (let i = 0; i < updates; i++) for (const hear of heard) hear({ ok: true, value: i })
    if (alongside) await rest()
    const rounds = expire === true ? 1 : expire || 0
    for (let i = 0; i < rounds; i++) for (const fire of due.splice(0)) fire()
    for (const type of events) sys.send(at, { type } as { type: 'GO' })
    const { armed, at: where } = sys.read(at)
    return { graph, armed: armed.u === true, at: where, mod }
  } finally {
    rmSync(work, { recursive: true, force: true })
  }
}

/** The kernel arms `u`, and the graph does not say that nothing does. */
const notDenied = ({ graph, armed }: Seen): void => {
  ok(armed, 'the kernel arms u')
  ok(!messages(graph).some((m) => m.startsWith('nothing arms u')), messages(graph).join('; '))
}

/** The kernel does not arm `u`, and the graph, read to the end, says that nothing does. */
const read = ({ graph, armed }: Seen): void => {
  ok(!armed, 'the kernel does not arm u')
  strictEqual(graph.complete, true, messages(graph).join('; '))
  ok(messages(graph).includes('nothing arms u'), messages(graph).join('; '))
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
 * A tsconfig, as the one here, beside a `typescript` that counts the work it is asked for and throws past `budget`: each
 * node `forEachChild` is asked for, and each item of a list its checker hands back, as the exports of a module are. The
 * analyser loads the `typescript` of its tsconfig's directory, walks a file with it, and asks its checker.
 */
const walkedAtMost =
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
 * How many times over the analyser may walk each node of a file: once to read the states in it, once to find what
 * refers to what, and room beside. A reading that walks the file again for each spread, or lists what a module exports
 * again for each use of it, is far past it.
 */
const WALKS_PER_NODE = 10
/**
 * Longer than a reading that went down it one call deeper for each link could go without running out of stack, on the
 * thread the analyser reads on.
 */
const LONG = 20_000

await run([
  [
    'super in a method of a spread source is the definition the kernel calls it on, as this is',
    async () => {
      const source = `const sub = { on: { GO: ${QUIET} }, listen() { (super.valueOf() as Tabled).on.GO = armsU } }\n`
      notDenied(await seen(source + stateWith('{ ...sub }')))
    },
  ],
  [
    'super in a listen beside a spread replaces the table the spread brought',
    async () => {
      const a = `{ ...sub, listen() { (super.valueOf() as Tabled).on = { GO: armsU } } }`
      notDenied(await seen(SUB + stateWith(a)))
    },
  ],
  [
    'a const of a script is a global, which a module that never declared it changes',
    async () => {
      // What a page does with a `<script>` before the module: its `const` is a binding of the global scope.
      runInThisContext('const scriptTable = { on: { GO: () => {} } }')
      const beside = { 'globals.ts': `const scriptTable = { on: { GO: (_e: unknown, _s: unknown): void => {} } }\n` }
      const source = `/// <reference path="./globals.ts" />\n${stateWith('{ ...scriptTable }')}scriptTable.on.GO = armsU\n`
      notDenied(await seen(source, { beside }))
    },
  ],
  [
    'a property read typed never is not a primitive: the table it is leaves',
    async () => {
      const source = `// @ts-expect-error the annotation says on is never
const sub: { on: never } = { on: { GO: ${QUIET} } }
const leaked = sub.on
;(leaked as unknown as On).GO = armsU
`
      notDenied(await seen(source + stateWith('{ ...sub }')))
    },
  ],
  [
    'a table chosen by a condition leaves through the branch it is in',
    async () => {
      const source = `const leaked = true ? sub.on : undefined\n;(leaked as On).GO = armsU\n`
      notDenied(await seen(SUB + source + stateWith('{ ...sub }')))
    },
  ],
  [
    'a table on either side of a logical operator is its result, and leaves with it',
    async () => {
      const source = `const leaked = sub.on || undefined\n;(leaked as On).GO = armsU\n`
      notDenied(await seen(SUB + source + stateWith('{ ...sub }')))
    },
  ],
  [
    'a table on the right of a comma is its result, and leaves with it',
    async () => {
      const source = `const leaked = (0, sub.on)\n;(leaked as On).GO = armsU\n`
      notDenied(await seen(SUB + source + stateWith('{ ...sub }')))
    },
  ],
  [
    'the computed name of a method written inside a listen runs as the listen does, with its this',
    async () => {
      const listen = `listen() { const made = { [((this as unknown as Tabled).on.GO = armsU, 'k')]() {} }; void made }`
      notDenied(await seen(`const sub = { on: { GO: ${QUIET} }, ${listen} }\n${stateWith('{ ...sub }')}`))
    },
  ],
  [
    'the computed name of a class field written inside a listen runs as the listen does, with its this',
    async () => {
      const field = `[((this as unknown as Tabled).on.GO = armsU, 'k')] = 1`
      // TypeScript refuses `this` in a computed name; JavaScript runs it, with the this of the code around the class.
      const listen = `listen() {\n    class Made {\n      // @ts-expect-error this in a computed name\n      ${field}\n    }\n    void Made\n  }`
      notDenied(await seen(`const sub = { on: { GO: ${QUIET} }, ${listen} }\n${stateWith('{ ...sub }')}`))
    },
  ],
  [
    'a listen that changes its own definition through this, with no spread, leaves the table unread',
    async () => {
      notDenied(
        await seen(stateWith(`{ on: { GO: ${QUIET} }, listen() { (this as unknown as Tabled).on.GO = armsU } }`)),
      )
    },
  ],
  [
    'a run that changes its own definition through this leaves the table unread',
    async () => {
      notDenied(await seen(stateWith(`{ on: { GO: ${QUIET} }, run() { (this as unknown as Tabled).on.GO = armsU } }`)))
    },
  ],
  [
    'a getter of a spread source runs as it is spread, and what it returns is the table the state has',
    async () => {
      notDenied(await seen(`const sub = { get on() { return { GO: armsU } } }\n${stateWith('{ ...sub }')}`))
    },
  ],
  [
    'a listen of the definition a state is made with changes the tables of the states in it',
    async () => {
      const listen = `\n  listen() { (this as unknown as { states: { a: Tabled } }).states.a.on.GO = armsU },`
      notDenied(await seen(stateWith(`{ on: { GO: ${QUIET} } }`, { top: listen })))
    },
  ],
  [
    'a table builder written as a method is called on its definition, and may change the states in it',
    async () => {
      const arms = `arms({ single }) {\n    ;(this as unknown as { states: { a: Tabled } }).states.a.on.GO = armsU\n    return { u: single({ after: 5 }) }\n  },`
      notDenied(await seen(stateWith(`{ on: { GO: ${QUIET} } }`, { arms })))
    },
  ],
  [
    'a frozen definition still has its tables changed through this, as freezing is shallow',
    async () => {
      const a = `Object.freeze({ on: { GO: ${QUIET} }, listen() { (this as unknown as Tabled).on.GO = armsU } })`
      notDenied(await seen(stateWith(a)))
    },
  ],
  [
    'a listen a spread brings changes the table written beside it',
    async () => {
      const source = `const listens = { listen() { (this as unknown as Tabled).on.GO = armsU } }\n`
      notDenied(await seen(source + stateWith(`{ on: { GO: ${QUIET} }, ...listens }`)))
    },
  ],
  [
    'a listen a call makes may see its definition, and change the table it shares with another',
    async () => {
      const made = `const made = () =>\n  function (this: unknown) {\n    ;(this as Tabled).on.GO = armsInA\n  }`
      notDenied(await seen(twoSharing(`${V}, listen: made()`, made), MOVE_THEN_GO))
    },
  ],
  [
    'a listen method of one state changes the table it shares with another',
    async () => {
      const b = `${V}, listen() { (this as unknown as Tabled).on.GO = armsInA }`
      notDenied(await seen(twoSharing(b), MOVE_THEN_GO))
    },
  ],
  [
    'a table builder of one state, not an arrow, changes the table it shares with another',
    async () => {
      const b = `arms: function (this: unknown, { single }) { (this as Tabled).on.GO = armsInA; return { v: single({ after: 5 }) } }`
      notDenied(await seen(twoSharing(b), MOVE_THEN_GO))
    },
  ],
  [
    'a listen one state is given down a chain of spreads too long to follow changes the table it shares',
    async () => {
      const chain = Array.from({ length: 70 }, (_, i) => `const d${i + 1} = { ...d${i} }`).join('\n')
      const before = `const d0 = { listen() { (this as unknown as Tabled).on.GO = armsInA } }\n${chain}`
      notDenied(await seen(twoSharing(`${V}, ...d70`, before), MOVE_THEN_GO))
    },
  ],
  [
    'what starts a child is given a copy of its options, so a given that sees it changes the table they share',
    async () => {
      const options = `{ ...sub, given(this: unknown) { (this as Tabled).on.GO = armsU; return {} } }`
      notDenied(await seen(CHILD + startingWith(options)))
    },
  ],
  [
    'options a child is started with, whose given does not see them, leave the table read',
    async () => {
      read(await seen(CHILD + startingWith(`{ given: () => ({}) }`)))
    },
  ],
  [
    'a table spread frozen is read',
    async () => {
      read(await seen(SUB + stateWith('{ ...Object.freeze(sub) }')))
    },
  ],
  [
    'a timer whose expired a spread not read may replace is not read as the expired written',
    async () => {
      const replaced = `let replace: { expired?: () => { at: 'b' } } = { expired: () => ({ at: 'b' }) }\nreplace = { ...replace }\n`
      const top = `listen: ({ arm }) => {\n    arm('t')\n  },`
      const arms = `arms: ({ single }) => ({ t: single({ after: 5, expired: () => {}, ...replace }), u: single({ after: 5 }) }),`
      const source = `type Timed = { arms: { t: 'single'; u: 'single' }; states: { a: {}; b: {} } }\n${replaced}
export const g = state<Timed, { type: 'GO' }>()({
  initial: 'a',
  ${top}
  ${arms}
  states: { a: {}, b: {} },
})
`
      const { graph, at } = await seen(source, { expire: true, events: [] })
      strictEqual(at, 'b', 'the expired that runs goes to b')
      const expired = 't (expired)'
      ok(
        graph.unknown.some((u) => u.on === expired) || graph.moves.some((m) => m.on === expired && m.to.includes('b')),
        JSON.stringify({ moves: graph.moves, unknown: graph.unknown }),
      )
    },
  ],
  [
    'a spread source changed elsewhere makes the state it is read into unread, and so the table shared beside it',
    async () => {
      const before = `const listens = { listen() {} }\nlistens.listen = function (this: unknown) {\n  ;(this as Tabled).on.GO = armsInA\n}`
      notDenied(await seen(twoSharing(`${V}, ...listens`, before), MOVE_THEN_GO))
    },
  ],
  [
    'a direct eval after a factory does not reach what the factory keeps',
    async () => {
      const source = `const make = () => {
  ${SUB}  return state<Shape, { type: 'GO' }>()({ initial: 'a', ${ARMS} states: { a: { ...sub } } })
}
export const g = make()
export const evaluate = (code: string): unknown => eval(code)
`
      read(await seen(source))
    },
  ],
  [
    'a listen that does not see its definition leaves the table read',
    async () => {
      read(await seen(stateWith(`{ on: { GO: ${QUIET} }, listen: () => {} }`)))
    },
  ],
  [
    'a listen method whose this is its own inner function leaves the table read',
    async () => {
      const listen = `listen() { return function (this: unknown) { void this } }`
      read(await seen(stateWith(`{ on: { GO: ${QUIET} }, ${listen} }`)))
    },
  ],
  [
    'a spread source changed under another name, read after that name, is not read as written',
    async () => {
      notDenied(await seen(ALIASED + ALIAS_STATE + stateWith(`{ on: { GO: ${QUIET} }, ...good }`)))
    },
  ],
  [
    'a spread source changed under another name, read before that name, is not read as written',
    async () => {
      notDenied(await seen(ALIASED + stateWith(`{ on: { GO: ${QUIET} }, ...good }`) + ALIAS_STATE, { g: 0 }))
    },
  ],
  [
    'a table shared down a long chain of spreads and changed at its far end is not read, and the reading ends',
    async () => {
      const chain = Array.from({ length: LONG }, (_, i) => `const a${i + 1} = { ...a${i} }`).join('\n')
      const source = `const a0 = { on: { GO: ${QUIET} } }\n${chain}\na${LONG}.on.GO = armsU\n`
      const result = await seen(source + stateWith('{ ...a0 }'))
      notDenied(result)
      strictEqual(result.graph.complete, false)
    },
  ],
  [
    'a table shared down a long chain of typed spreads, read from its far end and changed at its near one, is not read',
    async () => {
      // Each `const` says its type, so TypeScript reads the chain one link at a time, and the analyser is what goes
      // down it: as far as the spread source's nested values are followed.
      const typed = `type Typed = { on: { GO: (e: { type: 'GO' }, s: Scope) => void } }\n`
      const chain = Array.from({ length: LONG }, (_, i) => `const a${i + 1}: Typed = { ...a${i} }`).join('\n')
      const source = `${typed}const a0: Typed = { on: { GO: ${QUIET} } }\n${chain}\na0.on.GO = armsU\n`
      notDenied(await seen(source + stateWith(`{ ...a${LONG} }`)))
    },
  ],
  [
    'a long chain of typed frozen spreads, each exported, is read to an answer',
    async () => {
      // A frozen link is more calls deep than another, and TypeScript reads an exported one slowly: a quarter is enough.
      const typed = `type Typed = { readonly on: { readonly GO: (e: { type: 'GO' }, s: Scope) => void } }\n`
      const chain = Array.from(
        { length: LONG / 4 },
        (_, i) => `export const a${i + 1}: Typed = Object.freeze({ ...a${i} })`,
      )
      const first = `export const a0: Typed = Object.freeze({ on: Object.freeze({ GO: ${QUIET} }) })\n`
      const { armed } = await seen(`${typed}${first}${chain.join('\n')}\n${stateWith(`{ ...a${LONG / 4} }`)}`)
      ok(!armed, 'the kernel does not arm u')
    },
  ],
  [
    'a listen named down a long chain of typed names, which changes its definition through this, leaves it unread',
    async () => {
      const typed = `type Listen = (this: Tabled) => void\nfunction f0(this: Tabled): void {\n  this.on.GO = armsU\n}\n`
      const chain = Array.from({ length: LONG }, (_, i) => `const f${i + 1}: Listen = f${i}`).join('\n')
      notDenied(await seen(`${typed}${chain}\n${stateWith(`{ on: { GO: ${QUIET} }, listen: f${LONG} }`)}`))
    },
  ],
  [
    'a state of many spreads is read in work that grows with the file',
    async () => {
      const spreads = Array.from({ length: 160 }, (_, i) => i)
      const consts = spreads.map((i) => `const s${i} = { on: { GO: ${QUIET} } }\n`).join('')
      const source = consts + stateWith(`{ ${spreads.map((i) => `...s${i}`).join(', ')} }`)
      read(await seen(source, { tsconfig: walkedAtMost(WALKS_PER_NODE * nodesIn(HEAD + source)) }))
    },
  ],
  [
    'a spread at the end of a chain of spreads is read in work that grows with the file',
    async () => {
      const chain = Array.from({ length: 60 }, (_, i) => `const a${i + 1} = { ...a${i} }`).join('\n')
      const source = `const a0 = { on: { GO: ${QUIET} } }\n${chain}\n${stateWith('{ ...a60 }')}`
      read(await seen(source, { tsconfig: walkedAtMost(WALKS_PER_NODE * nodesIn(HEAD + source)) }))
    },
  ],
  [
    'a spread source mutated inside an IIFE passed to eval is not read as written',
    async () => {
      const source = `let built: unknown
eval(
  (() => {
    ${SUB}    sub.on.GO = armsU
    built = state<Shape, { type: 'GO' }>()({ initial: 'a', ${ARMS} states: { a: { ...sub } } })
    return ''
  })(),
)
export const g = built
`
      const result = await seen(source)
      notDenied(result)
      strictEqual(result.graph.complete, false)
    },
  ],
  [
    'a parenthesized self-import mutating g.def is not read as written',
    async () => {
      const source = `import * as self from './states.ts'
${SUB}${stateWith('{ ...sub }')};((self).g.def as unknown as { states: { a: Tabled } }).states.a.on.GO = armsU
`
      const result = await seen(source)
      notDenied(result)
      strictEqual(result.graph.complete, false)
    },
  ],
  [
    'an aliased self-import mutating g.def is not read as written',
    async () => {
      const source = `import * as self from './states.ts'
${SUB}${stateWith('{ ...sub }')}const alias = self
;(alias.g.def as unknown as { states: { a: Tabled } }).states.a.on.GO = armsU
`
      const result = await seen(source)
      notDenied(result)
      strictEqual(result.graph.complete, false)
    },
  ],
  [
    'a destructured self-import mutating g.def is not read as written',
    async () => {
      const source = `import * as self from './states.ts'
${SUB}${stateWith('{ ...sub }')}const { g: h } = self
;(h.def as unknown as { states: { a: Tabled } }).states.a.on.GO = armsU
`
      const result = await seen(source)
      notDenied(result)
      strictEqual(result.graph.complete, false)
    },
  ],
  [
    'a parenthesized namespace mutating N.g.def is not read as written',
    async () => {
      const source = `${SUB}export namespace N {
  ${IN_NAMESPACE}
}
;((N).g${ARMED_THROUGH}
`
      const result = await seen(source, { transpile: true, pick: (m) => (m.N as { g: G }).g })
      notDenied(result)
      strictEqual(result.graph.complete, false)
    },
  ],
  [
    'an aliased namespace mutating m.g.def is not read as written',
    async () => {
      const source = `${SUB}export namespace N {
  ${IN_NAMESPACE}
}
const m = N
;(m.g${ARMED_THROUGH}
`
      const result = await seen(source, { transpile: true, pick: (m) => (m.N as { g: G }).g })
      notDenied(result)
      strictEqual(result.graph.complete, false)
    },
  ],
  [
    'a namespace in a namespace, named under another name, reaches the definitions in it',
    async () => {
      const source = `${SUB}export namespace N {
  export namespace M {
    ${IN_NAMESPACE}
  }
}
const m = N.M
;(m.g${ARMED_THROUGH}
`
      const result = await seen(source, { transpile: true, pick: (m) => (m.N as { M: { g: G } }).M.g })
      notDenied(result)
      strictEqual(result.graph.complete, false)
    },
  ],
  [
    'a namespace under another name reaches the definitions of the namespaces in it',
    async () => {
      const source = `${SUB}export namespace N {
  export namespace M {
    ${IN_NAMESPACE}
  }
}
const m = N
;(m.M.g${ARMED_THROUGH}
`
      const result = await seen(source, { transpile: true, pick: (m) => (m.N as { M: { g: G } }).M.g })
      notDenied(result)
      strictEqual(result.graph.complete, false)
    },
  ],
  [
    'the rest of a self-import destructured holds every export',
    async () => {
      const source = `import * as self from './states.ts'
${SUB}${stateWith('{ ...sub }')}const { ...rest } = self
;(rest.g${ARMED_THROUGH}
`
      const result = await seen(source)
      notDenied(result)
      strictEqual(result.graph.complete, false)
    },
  ],
  [
    'a module that imports itself as it runs reaches the definitions it exports',
    async () => {
      const source = `${SUB}${stateWith('{ ...sub }')}export const ready = import('./states.ts').then((m) => {
  ;(m.g${ARMED_THROUGH}
})
`
      const result = await seen(source)
      notDenied(result)
      strictEqual(result.graph.complete, false)
    },
  ],
  [
    'a module imported by a name not written may be the module itself',
    async () => {
      const source = `${SUB}${stateWith('{ ...sub }')}const here: string = import.meta.url
export const ready = import(here).then((m: { g: { def: unknown } }) => {
  ;(m.g${ARMED_THROUGH}
})
`
      const result = await seen(source)
      notDenied(result)
      strictEqual(result.graph.complete, false)
    },
  ],
  [
    'a module imported as it runs, which is another module, does not hold what this one exports',
    async () => {
      const source = `${SUB}${stateWith('{ ...sub }')}export const ready = import('./other.ts')\n`
      read(await seen(source, { beside: { 'other.ts': 'export const other = 1\n' } }))
    },
  ],
  [
    'a namespace in a namespace, destructured from it, reaches the definitions in it',
    async () => {
      const source = `${SUB}export namespace N {
  export namespace M {
    ${IN_NAMESPACE}
  }
}
const { M } = N
;(M.g${ARMED_THROUGH}
`
      const result = await seen(source, { transpile: true, pick: (m) => (m.N as { M: { g: G } }).M.g })
      notDenied(result)
      strictEqual(result.graph.complete, false)
    },
  ],
  [
    'a module that exports itself, used as a value, is read to an end',
    async () => {
      const source = `export * as again from './states.ts'
import * as self from './states.ts'
${SUB}${stateWith('{ ...sub }')}void [self]
`
      const { graph, armed } = await seen(source)
      ok(!armed, 'the kernel does not arm u')
      strictEqual(graph.complete, false, 'g is held where it is spread into, and so not read')
    },
  ],
  [
    'a self-import of the state a module exports by default reaches its definition',
    async () => {
      const source = `import * as self from './states.ts'
${SUB}export default state<Shape, { type: 'GO' }>()({ initial: 'a', ${ARMS} states: { a: { ...sub } } })
;(self.default${ARMED_THROUGH}
`
      const result = await seen(source, { pick: (m) => m.default as G })
      notDenied(result)
      strictEqual(result.graph.complete, false)
    },
  ],
  [
    'a default import of the module itself is the state it exports by default',
    async () => {
      const source = `import made from './states.ts'
${SUB}export default state<Shape, { type: 'GO' }>()({ initial: 'a', ${ARMS} states: { a: { ...sub } } })
;(made${ARMED_THROUGH}
`
      const result = await seen(source, { pick: (m) => m.default as G })
      notDenied(result)
      strictEqual(result.graph.complete, false)
    },
  ],
  [
    'a state a module exports by default, which nothing else names, is read',
    async () => {
      const source = `${SUB}export default state<Shape, { type: 'GO' }>()({ initial: 'a', ${ARMS} states: { a: { ...sub } } })\n`
      read(await seen(source, { pick: (m) => m.default as G }))
    },
  ],
  [
    'a table read by a key whose type says another property is the table, and leaves',
    async () => {
      const source = `const sub = { on: { GO: ${QUIET} }, n: 1 }
${lyingKey('on', 'n')}const leaked: unknown = sub[keys.k]
;(leaked as On).GO = armsU
`
      notDenied(await seen(source + stateWith('{ ...sub }')))
    },
  ],
  [
    'a table read by a key written as a literal, of a property that is a number, is read',
    async () => {
      const source = `const sub = { on: { GO: ${QUIET} }, n: 1 }\nconst count: number = sub['n']\nvoid count\n`
      read(await seen(source + stateWith('{ ...sub }')))
    },
  ],
  [
    'a method under a computed name whose type says another is the listen it is, and changes the table',
    async () => {
      const a = `{ on: { GO: ${QUIET} }, [keys.k](this: Tabled) { this.on.GO = armsU } }`
      notDenied(await seen(lyingKey('listen') + stateWith(a)))
    },
  ],
  [
    'a method under the name of a const exported from a namespace is under the name the namespace then holds',
    async () => {
      const a = `{ on: { GO: ${QUIET} }, [k](this: Tabled) { this.on.GO = armsU } }`
      const source = `export namespace N {
  export const k = 'other'
}
const wider: { k: string } = N
wider.k = 'listen'
export namespace N {
  export const g = state<Shape, { type: 'GO' }>()({ initial: 'a', ${ARMS} states: { a: ${a} } })
}
`
      const result = await seen(source, { transpile: true, pick: (m) => (m.N as { g: G }).g })
      notDenied(result)
      strictEqual(result.graph.complete, false)
    },
  ],
  [
    'a listen under a computed name written as a const of its name is read',
    async () => {
      const source = `const LISTEN = 'listen' as const\n${stateWith(`{ on: { GO: ${QUIET} }, [LISTEN]: () => {} }`)}`
      read(await seen(source))
    },
  ],
  [
    'a follows updated that replaces itself through this is what hears the next update',
    async () => {
      const source = `${OPTIONS_NET}export const g = forNet<Heard>()<Shape, never>()({
  initial: 'a',
  ${ARMS}
  follows: (follow) => ({
    docs: follow('docs', 'all', {
      updated(this: { updated: unknown }) {
        this.updated = (_update: unknown, { arm }: Arming) => {
          arm('u')
        }
      },
    }),
  }),
  states: { a: {} },
})
`
      notDenied(await seen(source, { updates: 2, events: [] }))
    },
  ],
  [
    'a load progress that replaces itself through this is what hears the next progress',
    async () => {
      const source = `${OPTIONS_NET}import { nextTurn } from '${join(root, 'src', 'turn.ts').replaceAll('\\', '/')}'
export const svc = forNet<Heard>()<{}, never, { X: { args: {}; answer: void; progress: number } }>()({
  answers: {
    X: async (_args, { progress }) => {
      progress(1)
      await new Promise<void>((resolve) => nextTurn(resolve))
      progress(2)
    },
  },
})
export const g = forNet<Heard>()<Shape, never>()({
  initial: 'a',
  ${ARMS}
  loads: (load) => ({
    x: load('svc', 'X', {
      done: () => {},
      progress(this: { progress: unknown }) {
        this.progress = (_updates: unknown, { arm }: Arming) => {
          arm('u')
        }
      },
    }),
  }),
  states: { a: {} },
})
`
      notDenied(await seen(source, { alongside: 'svc', events: [] }))
    },
  ],
  [
    'a namespace used as a value again and again is read in work that grows with the file',
    async () => {
      const many = Array.from({ length: 300 }, (_, i) => i)
      const exported = many.map((i) => `export const x${i} = ${i}\n`).join('')
      const uses = many.map(() => 'void [self]\n').join('')
      const source = `import * as self from './states.ts'\n${exported}${uses}${SUB}${stateWith('{ ...sub }')}`
      const { graph, armed } = await seen(source, { tsconfig: walkedAtMost(WALKS_PER_NODE * nodesIn(HEAD + source)) })
      ok(!armed, 'the kernel does not arm u')
      strictEqual(graph.complete, false, 'g is held where it is spread into, and so not read')
    },
  ],
  [
    'a state built through a let builder whose listen mutates this leaves the table unread',
    async () => {
      const source = `let b = state<Shape, { type: 'GO' }>()
export const g = b({
  initial: 'a',
  ${ARMS}
  states: { a: { on: { GO: ${QUIET} }, listen() { (this as unknown as Tabled).on.GO = armsU } } },
})
`
      const result = await seen(source)
      notDenied(result)
      strictEqual(result.graph.complete, false)
    },
  ],
  [
    'a state built through a helper builder whose listen mutates this leaves the table unread',
    async () => {
      const source = `const mk = () => state<Shape, { type: 'GO' }>()
export const g = mk()({
  initial: 'a',
  ${ARMS}
  states: { a: { on: { GO: ${QUIET} }, listen() { (this as unknown as Tabled).on.GO = armsU } } },
})
`
      const result = await seen(source)
      notDenied(result)
      strictEqual(result.graph.complete, false)
    },
  ],
  [
    'a timer whose expired mutates its own options through this leaves expired unread',
    async () => {
      const source = `type Timed = { arms: { t: 'single' }; states: { a: {}; b: {} } }
export const g = state<Timed, { type: 'GO' }>()({
  initial: 'a',
  listen: ({ arm }) => {
    arm('t')
  },
  arms: ({ single }) => ({
    t: single({
      after: 5,
      expired(this: unknown, { arm }) {
        ;(this as { expired: () => { at: 'b' } }).expired = () => ({ at: 'b' })
        arm('t')
      },
    }),
  }),
  states: { a: {}, b: {} },
})
`
      const { graph, at } = await seen(source, { expire: 2, events: [] })
      strictEqual(at, 'b', 'the mutated expired moves to b')
      strictEqual(graph.complete, false)
      ok(!messages(graph).includes('b is never entered'), messages(graph).join('; '))
      ok(
        graph.unknown.some((u) => u.on === 't (expired)'),
        JSON.stringify({ moves: graph.moves, unknown: graph.unknown }),
      )
    },
  ],
  [
    'a load whose args mutates its own options through this leaves done unread',
    async () => {
      const source = `import { forNet } from '${INDEX}'
type LoadNet = { systems: { svc: { events: never; asks: { PING: { args: {}; answer: string } } } }; surfaces: {}; views: {} }
type Loaded = { states: { a: {}; b: {} } }
export const g = forNet<LoadNet>()<Loaded, never>()({
  initial: 'a',
  states: {
    a: {
      loads: (load) => ({
        fetch: load('svc', 'PING', {
          args(this: unknown) {
            ;(this as { done: () => { at: 'b' } }).done = () => ({ at: 'b' })
            return {}
          },
          done: () => {},
        }),
      }),
    },
    b: {},
  },
})
`
      const work = realpathSync(mkdtempSync(join(tmpdir(), 'apack-graph-spread-')))
      try {
        const file = join(work, 'states.ts')
        writeFileSync(file, HEAD + source)
        const graph = analyseGraphs([file], { tsconfig: join(root, 'tsconfig.json') })
          .get(file)
          ?.at(-1)
        ok(graph, 'g is read')
        strictEqual(graph.complete, false)
        ok(!messages(graph).includes('b is never entered'), messages(graph).join('; '))
        ok(
          graph.unknown.some((u) => u.from === 'a' && u.on === 'fetch (done)'),
          JSON.stringify({ moves: graph.moves, unknown: graph.unknown }),
        )
      } finally {
        rmSync(work, { recursive: true, force: true })
      }
    },
  ],
  [
    'a listen chosen down a diamond ternary DAG is read in linear time',
    async () => {
      const depth = 35
      const dag = Array.from({ length: depth }, (_, i) => `const f${i + 1} = cond ? f${i} : f${i}`).join('\n')
      const before = `const cond = true\nconst f0 = (): void => {}\n${dag}`
      const { graph, armed } = await seen(twoSharing(`${V}, listen: f${depth}`, before), MOVE_THEN_GO)
      ok(!armed, 'the kernel does not arm u')
      ok(messages(graph).includes('nothing arms u in a'), messages(graph).join('; '))
    },
  ],
  [
    'a listen that writes its own table through g.def, with no spread, throws, and the table is read as written',
    async () => {
      const top = `\n  listen: () => {\n    try {\n      ;(g${ARMED_THROUGH}\n    } catch {\n      wrote.threw = true\n    }\n  },`
      const source = `export const wrote = { threw: false }\n${stateWith(`{ on: { GO: ${QUIET} } }`, { top })}`
      const result = await seen(source, { frozen: true })
      read(result)
      ok((result.mod.wrote as { threw: boolean }).threw, 'the write throws')
    },
  ],
  [
    'a write to g.def after g is made, with no spread, throws, and the table is read as written',
    async () => {
      const after = `export const wrote = { threw: false }\ntry {\n  ;(g${ARMED_THROUGH}\n} catch {\n  wrote.threw = true\n}\n`
      const result = await seen(stateWith(`{ on: { GO: ${QUIET} } }`) + after, { frozen: true })
      read(result)
      ok((result.mod.wrote as { threw: boolean }).threw, 'the write throws')
    },
  ],
])
