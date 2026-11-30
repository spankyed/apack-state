// The graph tool (`@apackdev/state/graph`, `tools/graph.mts`, and `bin/apack-state-graph.mjs`), held to states that
// are hard to read, non-`state` aliases (`hostState`, inline `forNet`), custom `--tsconfig` path aliases, and CLI errors.
//
//   npx vitest run graph
import { spawnSync } from 'node:child_process'
import { deepStrictEqual, ok, strictEqual, throws } from 'node:assert'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { formatGraphs, type GraphFinding, type StateGraph } from '../src/graph.ts'
import { system, type StepLog } from '../src/index.ts'
import { analyseGraphs, readWithoutEnd, runGraphCli } from './analyser.mts'
import { run } from './checks.mts'
import { live as soundnessLive } from './graphs/soundness.mts'

const root = join(import.meta.dirname, '..')
/** Long enough for any source to be read on any machine: a reading still going then is one that does not end. */
const NEVER_ENDS = 300_000
/**
 * The tool as a process of its own, waited for: what it printed, and how it ended. It is stopped if it is still
 * reading after `NEVER_ENDS`, so a reading that does not end fails its case and the cases after it are run. The
 * process started is the one that reads, with nothing between that would be stopped in its place and leave it running.
 */
const graph = (...args: string[]): { out: string; err: string; status: number | null } => {
  const ran = spawnSync(process.execPath, ['--import', 'tsx', join(root, 'tools', 'graph.mts'), ...args], {
    cwd: root,
    encoding: 'utf8',
    timeout: NEVER_ENDS,
    killSignal: 'SIGKILL',
  })
  return { out: ran.stdout, err: ran.stderr, status: ran.status }
}
const runCli = (...args: string[]): { out: string; err: string; status: number } => runGraphCli(args)

/** A source as a file of its own, with the files it is written `beside`, for as long as `read` takes. */
const written = <T,>(source: string, beside: Record<string, string>, read: (file: string) => T): T => {
  const work = mkdtempSync(join(tmpdir(), 'apack-graph-findings-'))
  try {
    const file = join(work, 'states.ts')
    for (const [name, text] of Object.entries(beside)) writeFileSync(join(work, name), text)
    writeFileSync(
      file,
      `import { answered, forNet, state } from '${join(root, 'src', 'index.ts').replaceAll('\\', '/')}'\n${source}`,
    )
    return read(file)
  } finally {
    rmSync(work, { recursive: true, force: true })
  }
}
/** The graph of each state a source declares, in the order they are written. */
const graphsIn = (source: string, beside: Record<string, string> = {}): readonly StateGraph[] =>
  written(source, beside, (file) => analyseGraphs([file], { tsconfig: join(root, 'tsconfig.json') }).get(file) ?? [])
/** What the tool finds in each state a source declares, in the order they are written, with the files it is written `beside`. */
const messages = (g: StateGraph): string[] => g.findings.map((f) => f.message)
const findingsIn = (source: string, beside: Record<string, string> = {}): string[][] =>
  graphsIn(source, beside).map(messages)
/** The tool run on a source as a process of its own (`graph`). */
const graphOf = (source: string): { out: string; err: string; status: number | null } =>
  written(source, {}, (file) => graph('--tsconfig', join(root, 'tsconfig.json'), file))
/**
 * A state with a timer of its own and a timer in each of two states beside each other, `inA` written in the first
 * and `inB` in the second.
 */
const twoBranches = (inA: string, moves = `NEXT: () => ({ at: 'b' })`, inB = ''): string => `
const anyName = (): any => 't'
const quiet = (): void => {}
function hand(_: unknown): void {}
type Shape = { arms: { top: 'single' }; states: { a: { arms: { mine: 'single' } }; b: { arms: { side: 'single' } } } }
export const branches = state<Shape, { type: 'GO' } | { type: 'NEXT' }>()({
  initial: 'a',
  arms: ({ single }) => ({ top: single({ after: 100 }) }),
  on: { ${moves} },
  states: {
    a: { arms: ({ single }) => ({ mine: single({ after: 100 }) }), ${inA} },
    b: { arms: ({ single }) => ({ side: single({ after: 100 }) }), ${inB} },
  },
})
`
/**
 * A timer armed only in `box.dead`, which no move that is read enters, beside a state `other` holding `inOther`:
 * what could enter `box.dead` if it cannot be read.
 */
const entryFrom = (inOther: string): string => `
const anyHandler: any = () => ({ at: 'box.dead' })
declare const either: ((a: string) => void) | ((a: number, b: number) => { at: 'box.dead' })
const quiet = (): void => {}
function twice(): void
function twice(event?: unknown): void
function twice(): void {}
type Shape = { states: { box: { arms: { keep: 'single' }; states: { live: {}; dead: {} } }; other: {} } }
export const entry = state<Shape, { type: 'GO' } | { type: 'NEXT' }>()({
  initial: 'box',
  on: { NEXT: () => ({ at: 'other' }) },
  states: {
    box: {
      initial: 'live',
      arms: ({ single }) => ({ keep: single({ after: 100 }) }),
      states: { live: {}, dead: { on: { GO: (_, { arm }) => { arm('keep') } } } },
    },
    other: { ${inOther} },
  },
})
`

/** What is said of what cannot happen, without the notes of what could not be read and the events nothing takes. */
const dead = (found: readonly string[]): string[] =>
  found.filter((finding) => finding.includes(' is never entered') || finding.startsWith('nothing arms '))
/**
 * A state with a timer at each depth: `top` everywhere, `mine` in `a`, `deep` and `other` in the two states inside
 * `a`, `side` in `b`. Every state is entered from `start` but `far`, which nothing read enters and where alone
 * `top` is armed. `what` is written in the state `at`, in a definition called `name`.
 */
const placed = (at: string, what: string, name: string): string => {
  const put = (path: string): string => (at === path ? `${what},` : '')
  return `
export const ${name} = forNet<PlacedNet>()<Placed, PlacedEvent, { GET: { args: {}; answer: number } }>()({
  initial: 'start',
  arms: ({ single }) => ({ top: single({ after: 100 }) }),
  ${put('')}
  states: {
    start: { on: { A: () => ({ at: 'a' }), X: () => ({ at: 'a.x' }), Y: () => ({ at: 'a.y' }), B: () => ({ at: 'b' }) } },
    a: { initial: 'x', arms: ({ single }) => ({ mine: single({ after: 100 }) }), ${put('a')} states: {
      x: { arms: ({ single }) => ({ deep: single({ after: 100 }) }), ${put('a.x')} },
      y: { arms: ({ single }) => ({ other: single({ after: 100 }) }) },
    } },
    b: { arms: ({ single }) => ({ side: single({ after: 100 }) }) },
    far: { initial: 'in', ${put('far')} states: { in: { on: { GO: (_, { arm }) => { arm('top') } } } } },
  },
})
`
}
const PLACED = `
import { imported } from './handlers.ts'
declare const flag: boolean
declare function ambient(): void
const anyName = (): any => 't'
const anyTable: any = {}
const quiet = (): void => {}
const again = quiet
const GO = quiet
function declared(): void {}
const typedVoid: () => void = () => ({ at: 'far' })
const chosen = flag ? () => {} : () => ({ at: 'far' as const })
const heard = () => (): void => {}
const work = (): void => {}
const moreOptions = {} as { done: () => { at: 'far' } }
const buildLoads = (load: any) => ({ far: load('svc', 'X', { from: [] }) })
function hand(_: unknown): void {}
const wrapped = (load: any): any => load('svc', 'X', { from: [], done: () => ({ at: 'far' }) })
const other = (..._: any[]): any => ({ of: 'svc', ask: 'X', from: [], done: () => ({ at: 'far' }) })
type PlacedNet = { systems: { svc: { events: never; asks: { X: { args: {}; answer: void } } } }; surfaces: {}; views: { docs: { all: { args: {}; result: string } } } }
type Placed = {
  internal: { type: 'GO' }
  arms: { top: 'single' }
  states: {
    start: {}
    a: { arms: { mine: 'single' }; states: { x: { arms: { deep: 'single' } }; y: { arms: { other: 'single' } } } }
    b: { arms: { side: 'single' } }
    far: { states: { in: {} } }
  }
}
type PlacedEvent = { type: 'GO' } | { type: 'A' } | { type: 'X' } | { type: 'Y' } | { type: 'B' }
`
const HANDLERS = { 'handlers.ts': 'export const imported = (): void => {}\n' }
/** What is written in a state, by what of it is unread: nothing, a timer it could arm, a state it could enter, both, or anything a state holds. */
const UNREAD = {
  nothing: [
    `on: { GO: () => {} }`,
    `on: { GO: (() => {}) }`,
    `on: { GO: function () {} }`,
    `on: { GO() {} }`,
    `on: { ['GO']: () => {} }`,
    `internal: { GO() {} }`,
    `answers: { GET: () => 1 }`,
    `run() {}`,
    `run: () => {}, failed() {}`,
    `listen: () => {}`,
    `listen() {}`,
    `loads: (load) => ({ got: load('svc', 'X', { from: [], done() {} }) })`,
    `follows: (follow) => ({ docs: follow('docs', 'all', { from: [], updated: () => {} }) })`,
  ],
  arms: [
    `on: { GO: quiet }`,
    `on: { GO: again }`,
    `on: { GO }`,
    `on: { GO: declared }`,
    `on: { GO: imported }`,
    `on: { GO: (_, { arm }) => { hand(arm) } }`,
    `on: { GO: (_, scope) => { hand(scope) } }`,
    `on: { GO: (_, { arm }) => { arm(anyName()) } }`,
    `on: { GO: (_, { tell, broadcast, onExit, ...rest }) => { rest.arm('side') } }`,
    `internal: { GO: quiet }`,
    `listen: heard`,
    `listen: flag ? heard : heard`,
    `run: work`,
  ],
  moves: [
    `on: { GO: (): any => undefined }`,
    `on: { GO: () => ({ at: anyName() }) }`,
    `on: { ['G' + 'O']: () => {} }`,
    `answers: { GET: () => answered(1, anyName()) }`,
    `run: (): any => undefined`,
  ],
  both: [
    `on: anyTable`,
    `internal: anyTable`,
    `answers: anyTable`,
    `on: { ...({} as Record<string, () => void>) }`,
    `on: { GO: flag ? () => {} : () => ({ at: 'far' as const }) }`,
    `on: { GO: typedVoid }`,
    `on: { GO: chosen }`,
    `on: { GO: ambient }`,
    `run: flag ? work : work`,
    `loads: buildLoads`,
    `loads: (load) => ({ ...({} as {}) })`,
    `loads: (load) => ({ got: load('svc', 'X', { from: [], ...moreOptions }) })`,
    `loads: (load) => ({ got: load('svc', 'X', { from: [], [anyName()]: 1, done: () => {} }) })`,
    `loads: (load) => ({ got: load('svc', 'X', { from: [], done: typedVoid }) })`,
    `loads: (load) => ({ got: load('svc', 'X', moreOptions as never) })`,
    `loads: (load) => ({ [anyName()]: load('svc', 'X', { from: [], done: () => {} }) })`,
    `loads: (load) => ({ got: wrapped(load) })`,
    `loads: () => ({ got: other('svc', 'X', { from: [], done: () => {} }) })`,
    `loads: ({ ...helpers }: any) => ({ got: helpers('svc', 'X', { from: [], done: () => {} }) })`,
    `follows: (follow) => ({ docs: follow('docs', 'all', { from: [], updated: typedVoid }) })`,
  ],
  held: [`...({} as {})`, `[anyName()]: 1`, `get listen() { return () => {} }`],
} as const

await run([
  [
    'a state entered at one inside it, and then itself, is entered at what it starts at too',
    () => {
      const { out, status } = graph('checks/graphs/entered.mts')
      strictEqual(status, 0)
      ok(out.includes('findings: none'), out)
    },
  ],
  [
    'who a state reaches through a call with nothing passed, and fields an await is from written short, are read',
    () => {
      const { out, err, status } = graph('checks/graphs/written-short.mts')
      strictEqual(status, 0, err)
      ok(out.includes('reaches: tell where()'), out)
      ok(out.includes('loads   lookup: library LOOKUP, from what from names'), out)
    },
  ],
  [
    'one for each key that is also from fields says both, and one that names no fields says its keys alone',
    () => {
      const { out, err, status } = graph('checks/graphs/keyed-from.mts')
      strictEqual(status, 0, err)
      ok(out.includes('loads   diff: repo DIFF, one for each key of open, each from rev, depth'), out)
      ok(out.includes('once: repo DIFF, one for each key of open\n'), out)
      ok(out.includes('follows blame: repo blame, one for each key of open, each from rev'), out)
      ok(out.includes('findings: none'), out)
    },
  ],
  [
    'detects states built with hostState, inline forNet<Net>(), and bare state() by resolved State return type',
    () => {
      const file = join(root, 'checks', 'graphs', 'custom-alias.mts')
      const all = analyseGraphs([file], { tsconfig: join(root, 'tsconfig.json') })
      const graphs = all.get(file) ?? []
      strictEqual(graphs.length, 3, formatGraphs(graphs))
      deepStrictEqual(
        graphs.map((g) => g.title),
        ['SettingsShape', 'InlineShape', 'Shape'],
      )
      deepStrictEqual(graphs[0]!.states, ['ready', 'saving'])
      deepStrictEqual(graphs[0]!.answers, ['GET'])
      deepStrictEqual(graphs[0]!.findings, [])
      deepStrictEqual(graphs[1]!.reaches, ["tell 'host/settings'"])
      deepStrictEqual(graphs[1]!.findings, [])
      deepStrictEqual(graphs[2]!.findings, [])
    },
  ],
  [
    'a reading that does not end fails the case it is read in, saying why and where it was, and the reading after it is answered',
    () => {
      const bounds = { cpuCeilingMs: 2_000, idleMs: 2_000 }
      throws(
        () => readWithoutEnd('spin', bounds),
        (error: Error) => {
          ok(
            /^reading one that goes round without end spent \d+s of CPU without coming to an end\n {2}it was at:\n/.test(
              error.message,
            ),
            error.message,
          )
          ok(error.message.includes('analyser.mts'), error.message)
          return true
        },
      )
      throws(
        () => readWithoutEnd('block', bounds),
        /^Error: reading one that waits without end did no work for 2s: it is waiting on what never comes$/,
      )
      throws(
        () => analyseGraphs([join(root, 'does-not-exist.ts')]),
        (error: Error) => {
          ok(error.message.includes('No such file'), error.message)
          ok(error.stack?.includes('graph.ts'), error.stack)
          return true
        },
      )
      deepStrictEqual(runCli(), {
        out: '',
        err: 'Name a file to print its graphs, or give [--tsconfig <path>] [--check] [--strict] <file...>.\n',
        status: 1,
      })
    },
  ],
  [
    '--tsconfig resolves custom path aliases in external projects',
    () => {
      const work = mkdtempSync(join(tmpdir(), 'apack-graph-tsconfig-'))
      try {
        const stateIndex = join(root, 'src', 'index.ts').replaceAll('\\', '/')
        writeFileSync(
          join(work, 'net.ts'),
          `import { forNet } from '${stateIndex}'\nexport const hostState = forNet<{ systems: { 'host/a': { events: { type: 'PING' }; asks: {} } }; surfaces: {}; views: {} }>()\n`,
        )
        writeFileSync(
          join(work, 'machine.ts'),
          `import { hostState } from '#generated/net'\ntype Panel = { data: { n: number } }\nexport const panel = hostState<Panel, { type: 'GO' }>()({ data: { n: 0 }, on: { GO: (_, { tell }) => { tell('host/a', { type: 'PING' }) } } })\n`,
        )
        writeFileSync(
          join(work, 'tsconfig.json'),
          JSON.stringify({
            compilerOptions: {
              strict: true,
              target: 'ES2023',
              module: 'ESNext',
              moduleResolution: 'Bundler',
              allowImportingTsExtensions: true,
              noEmit: true,
              skipLibCheck: true,
              paths: { '#generated/net': ['./net.ts'] },
            },
            include: ['*.ts'],
          }),
        )
        const r1 = runCli('--tsconfig', join(work, 'tsconfig.json'), join(work, 'machine.ts'))
        strictEqual(r1.status, 0, r1.err)
        ok(
          r1.out.includes('Panel') && r1.out.includes("reaches: tell 'host/a'") && r1.out.includes('findings: none'),
          r1.out,
        )
        const r2 = runCli(`--tsconfig=${join(work, 'tsconfig.json')}`, join(work, 'machine.ts'))
        strictEqual(r2.status, 0, r2.err)
        strictEqual(r2.out, r1.out)
      } finally {
        rmSync(work, { recursive: true, force: true })
      }
    },
  ],
  [
    'given nothing to read, bad flags, or missing files/tsconfig, it says so and fails',
    () => {
      const none = graph()
      ok(none.status !== 0 && none.err.includes('Name a file'), none.err)
      const missing = graph('checks/graphs/no-such.mts')
      ok(missing.status !== 0 && missing.err.includes('No such file'), missing.err)
      const noTsconfigArg = runCli('--tsconfig')
      ok(noTsconfigArg.status !== 0 && noTsconfigArg.err.includes('Missing path'), noTsconfigArg.err)
      const emptyTsconfigEq = runCli('--tsconfig=')
      ok(emptyTsconfigEq.status !== 0 && emptyTsconfigEq.err.includes('Missing path'), emptyTsconfigEq.err)
      const unknownFlag = runCli('--bogus', 'checks/graphs/entered.mts')
      ok(unknownFlag.status !== 0 && unknownFlag.err.includes('Unknown option'), unknownFlag.err)
      const missingTsconfig = runCli('--tsconfig', 'no-such-tsconfig.json', 'checks/graphs/entered.mts')
      ok(missingTsconfig.status !== 0 && missingTsconfig.err.includes('No such tsconfig'), missingTsconfig.err)
    },
  ],
  [
    'recognizes scope.<verb>(...) and scope.child(...) without false positives on Function.prototype.call',
    () => {
      const work = mkdtempSync(join(tmpdir(), 'apack-graph-scope-verbs-'))
      try {
        const stateIndex = join(root, 'src', 'index.ts').replaceAll('\\', '/')
        const file = join(work, 'scope-verbs.ts')
        writeFileSync(
          file,
          `
import { forNet } from '${stateIndex}'
type Net = {
  systems: { svc: { events: { type: 'PING' }; asks: { GET: { args: {}; answer: string }; SAVE: { args: {}; answer: void } } } }
  surfaces: { panel: { events: { type: 'UPDATED' } } }
  views: {}
}
const state = forNet<Net>()
const kid = state<{}, { type: 'HI' }>()({ on: { HI: () => {} } })
type PanelShape = {
  data: { flag: boolean }
  starts: { kid: typeof kid }
  calls: { save: 'single' }
}
export const panel = state<PanelShape, { type: 'GO' } | { type: 'STOP' }>()({
  data: { flag: false },
  starts: () => ({ kid }),
  calls: ({ single }) => ({
    save: single('svc', 'SAVE', { done: () => undefined }),
  }),
  async run(scope) {
    await scope.ask('svc', 'GET', {})
  },
  failed: () => {},
  on: {
    GO: (_ev, scope) => {
      void Object.prototype.hasOwnProperty.call(scope.data, 'flag')
      const kidHandle = scope.child('kid')
      scope.tell('svc', { type: 'PING' })
      scope.tell(kidHandle, { type: 'HI' })
      scope.broadcast('panel', { type: 'UPDATED' })
      scope.call('save')
    },
    STOP: (_ev, scope) => {
      scope.cancel('save')
    },
  },
})
`,
        )
        const all = analyseGraphs([file], { tsconfig: join(root, 'tsconfig.json') })
        const graphs = all.get(file) ?? []
        strictEqual(graphs.length, 2, formatGraphs(graphs))
        const panelGraph = graphs[1]!
        deepStrictEqual(panelGraph.reaches, [
          "ask 'svc'",
          "tell 'svc'",
          "tell its 'kid'",
          "broadcast 'panel'",
          "call 'save'",
          "cancel 'save'",
        ])
        deepStrictEqual(panelGraph.findings, [])
      } finally {
        rmSync(work, { recursive: true, force: true })
      }
    },
  ],
  [
    'emits explicit uncertainty findings for dynamic targets, non-inline definitions, and uninspectable declarations',
    () => {
      const work = mkdtempSync(join(tmpdir(), 'apack-graph-uncertain-'))
      try {
        const stateIndex = join(root, 'src', 'index.ts').replaceAll('\\', '/')
        const file = join(work, 'uncertain.ts')
        writeFileSync(
          file,
          `
import { forNet } from '${stateIndex}'
type Net = {
  systems: Record<string, { events: { type: 'PING' }; asks: { GET: { args: {}; answer: string } } }>
  surfaces: {}
  views: { docs: { all: { args: {}; result: string } } }
  peers: Record<string, { events: { type: 'LOG' } }>
}
const state = forNet<Net>()

type DynShape = { states: { a: {}; b: {}; c: {} }; calls: { save: 'single' } }
const nextTarget = (): string => 'b'
const dynSys = (): string => 'svc'
const dynPeer = (): string => 'audit'
const buildFollows = (follow: any) => ({ docs: follow('docs', 'all', { updated: () => undefined }) })
const calls = ({ single }: any) => ({ save: single('svc', 'GET', { done: () => undefined }) })
const loadOpts = { done: () => undefined }
const extraLoads = {}
const subB = {}
const c = {}

export const dynamicState = state<DynShape, { type: 'GO' }>()({
  initial: 'a',
  follows: buildFollows,
  calls,
  loads: (load) => ({
    ...extraLoads,
    one: load('svc', 'GET', loadOpts),
  }),
  on: {
    GO: (_ev, scope) => {
      const target = dynSys()
      const peer = dynPeer()
      scope.tell(target, { type: 'PING' })
      scope.tell({ peer }, { type: 'LOG' })
      return { at: nextTarget() as 'a' | 'b' & string as string as any }
    },
  },
  states: {
    a: {},
    b: subB,
    c,
  },
})

type BuiltShape = { data: { n: number } }
const builtDef = { data: { n: 0 }, on: { INC: () => ({ data: { n: 1 } }) } }
export const nonInlineState = state<BuiltShape, { type: 'INC' }>()(builtDef)
`,
        )
        const all = analyseGraphs([file], { tsconfig: join(root, 'tsconfig.json') })
        const graphs = all.get(file) ?? []
        strictEqual(graphs.length, 2, formatGraphs(graphs))

        const dyn = graphs[0]!
        const dynMessages = messages(dyn)
        ok(
          dynMessages.some((f) => f.includes('dynamic move target in GO')),
          dynMessages.join('; '),
        )
        ok(!dyn.stays.includes('GO'), `dynamic move should not be classified as stays: ${dyn.stays.join(', ')}`)
        ok(
          dynMessages.some((f) => f.includes('dynamic target in tell target')),
          dynMessages.join('; '),
        )
        ok(
          dynMessages.some((f) => f.includes('dynamic target in tell { peer }')),
          dynMessages.join('; '),
        )
        ok(
          dynMessages.some((f) => f.includes('could not statically read follows')),
          dynMessages.join('; '),
        )
        ok(
          dynMessages.some((f) => f.includes('could not statically read calls')),
          dynMessages.join('; '),
        )
        ok(
          dynMessages.some((f) => f.includes('spread in loads could not be statically read')),
          dynMessages.join('; '),
        )
        ok(
          dynMessages.some((f) => f.includes('could not statically read loads.one')),
          dynMessages.join('; '),
        )
        ok(
          dynMessages.some((f) => f.includes('could not statically read b')),
          dynMessages.join('; '),
        )
        ok(
          dynMessages.some((f) => f.includes('could not statically read c')),
          dynMessages.join('; '),
        )

        const nonInline = graphs[1]!
        strictEqual(nonInline.title, 'BuiltShape')
        deepStrictEqual(nonInline.stays, ['INC'])
        const nonInlineMessages = messages(nonInline)
        ok(
          nonInlineMessages.some((f) => f.includes('definition is not an inline object literal')),
          nonInlineMessages.join('; '),
        )
      } finally {
        rmSync(work, { recursive: true, force: true })
      }
    },
  ],
  [
    'inspects listen at root and in substates, recording reaches with findings: none',
    () => {
      const work = mkdtempSync(join(tmpdir(), 'apack-graph-listen-'))
      try {
        const stateIndex = join(root, 'src', 'index.ts').replaceAll('\\', '/')
        const file = join(work, 'listen.ts')
        writeFileSync(
          file,
          `
import { forNet } from '${stateIndex}'
type Net = {
  systems: { svc: { events: { type: 'PING' }; asks: { SAVE: { args: {}; answer: void } } } }
  surfaces: { panel: { events: { type: 'UPDATED' } } }
  views: {}
  peers: { audit: { events: { type: 'LOG' } } }
}
const state = forNet<Net>()
type WatcherShape = {
  calls: { save: 'single' }
  states: { active: {}; paused: {} }
}
export const watcher = state<WatcherShape, { type: 'PAUSE' } | { type: 'RESUME' }>()({
  initial: 'active',
  calls: ({ single }) => ({ save: single('svc', 'SAVE', { done: () => undefined }) }),
  listen({ tell, broadcast }) {
    tell('svc', { type: 'PING' })
    broadcast('panel', { type: 'UPDATED' })
    return () => {}
  },
  on: {
    PAUSE: () => ({ at: 'paused' }),
    RESUME: () => ({ at: 'active' }),
  },
  states: {
    active: {
      listen: (scope) => {
        scope.tell({ peer: 'audit' }, { type: 'LOG' })
        scope.call('save')
        return () => { scope.cancel('save') }
      },
    },
    paused: {},
  },
})
`,
        )
        const all = analyseGraphs([file], { tsconfig: join(root, 'tsconfig.json') })
        const graphs = all.get(file) ?? []
        strictEqual(graphs.length, 1, formatGraphs(graphs))
        const g = graphs[0]!
        deepStrictEqual(g.reaches, [
          "tell 'svc'",
          "broadcast 'panel'",
          "tell { peer: 'audit' }",
          "call 'save'",
          "cancel 'save'",
        ])
        deepStrictEqual(g.findings, [])
        ok(g.text.includes('findings: none'), g.text)
      } finally {
        rmSync(work, { recursive: true, force: true })
      }
    },
  ],
  [
    "inspects timers (with and without expired, pure TTL, whenArmed: 'ignore', transitions) and flags unused timers",
    () => {
      const work = mkdtempSync(join(tmpdir(), 'apack-graph-arms-'))
      try {
        const stateIndex = join(root, 'src', 'index.ts').replaceAll('\\', '/')
        const file = join(work, 'arms.ts')
        writeFileSync(
          file,
          `
import { state } from '${stateIndex}'
type Shape = {
  data: { count: number }
  arms: {
    pulse: 'single'
    timeout: 'single'
    backoff: { single: 'at arm' }
    flash: 'each'
    unused: 'single'
  }
  states: { active: {}; timedOut: {} }
}
export const timed = state<Shape, { type: 'GO' } | { type: 'STOP' }>()({
  data: { count: 0 },
  initial: 'active',
  arms: ({ single, each }) => ({
    pulse: single({ after: 300 }),
    timeout: single({ after: 5000, expired: () => ({ at: 'timedOut' }) }),
    backoff: single({ whenArmed: 'ignore', expired: ({ data }) => ({ data: { count: data.count + 1 } }) }),
    flash: each({ after: 200, expired: ({ data }) => ({ data: { count: data.count + 1 } }) }),
    unused: single({ after: 100 }),
  }),
  on: {
    GO: (_, { arm }) => {
      arm('pulse')
      arm('timeout')
      arm('backoff', 250)
      arm('flash', 'k')
    },
    STOP: (_, { disarm }) => {
      disarm('pulse')
      disarm('flash')
    },
  },
  states: {
    active: {},
    timedOut: {},
  },
})
`,
        )
        const all = analyseGraphs([file], { tsconfig: join(root, 'tsconfig.json') })
        const graphs = all.get(file) ?? []
        strictEqual(graphs.length, 1, formatGraphs(graphs))
        const g = graphs[0]!
        deepStrictEqual(g.arms, [
          'pulse: 300ms, one at a time',
          'timeout: 5000ms, one at a time',
          'backoff: ms at arm, one at a time, ignored while armed',
          'flash: 200ms, for each key it is told',
          'unused: 100ms, one at a time',
        ])
        deepStrictEqual(g.moves, [{ from: 'anywhere', on: 'timeout (expired)', to: ['timedOut'] }])
        ok(g.stays.includes('backoff (expired)'), g.stays.join(', '))
        ok(g.stays.includes('flash (expired)'), g.stays.join(', '))
        deepStrictEqual(g.reaches, [
          "arm 'pulse'",
          "arm 'timeout'",
          "arm 'backoff'",
          "arm 'flash'",
          "disarm 'pulse'",
          "disarm 'flash'",
        ])
        // `timedOut` is entered by `timeout (expired)`, so only `unused` is flagged as never armed.
        deepStrictEqual(messages(g), ['nothing arms unused'])
        ok(g.text.includes('  arms    pulse: 300ms, one at a time'), g.text)
      } finally {
        rmSync(work, { recursive: true, force: true })
      }
    },
  ],
  [
    'reads a timer whose options are an explicit undefined or in parentheses as it reads one written plainly, so a timer nothing arms is still found',
    () => {
      const work = mkdtempSync(join(tmpdir(), 'apack-graph-arms-written-'))
      try {
        const stateIndex = join(root, 'src', 'index.ts').replaceAll('\\', '/')
        const file = join(work, 'arms.ts')
        writeFileSync(
          file,
          `
import { state } from '${stateIndex}'
export const none = state<{ arms: { bare: { single: 'at arm' }; dead: 'single' } }, { type: 'GO' }>()({
  arms: ({ single }) => ({ bare: single(undefined), dead: single({ after: 100 }) }),
  on: { GO: (_, { arm }) => { arm('bare', 10) } },
})
export const wrapped = state<{ arms: { inParens: 'single'; twice: { each: 'at arm' }; dead: 'single' } }, { type: 'GO' }>()({
  arms: ({ single, each }) => ({ inParens: single(({ after: 100 })), twice: each((({ whenArmed: 'ignore' }))), dead: single({ after: 100 }) }),
  on: { GO: (_, { arm }) => { arm('inParens'); arm('twice', 'k', 10) } },
})
`,
        )
        const graphs = analyseGraphs([file], { tsconfig: join(root, 'tsconfig.json') }).get(file) ?? []
        strictEqual(graphs.length, 2, formatGraphs(graphs))
        deepStrictEqual(graphs[0]!.arms, ['bare: ms at arm, one at a time', 'dead: 100ms, one at a time'])
        deepStrictEqual(messages(graphs[0]!), ['nothing arms dead'])
        deepStrictEqual(graphs[1]!.arms, [
          'inParens: 100ms, one at a time',
          'twice: ms at arm, for each key it is told, ignored while armed',
          'dead: 100ms, one at a time',
        ])
        deepStrictEqual(messages(graphs[1]!), ['nothing arms dead'])
      } finally {
        rmSync(work, { recursive: true, force: true })
      }
    },
  ],
  [
    'reads the moves of an expired that may be undefined, or one of two functions',
    () => {
      const work = mkdtempSync(join(tmpdir(), 'apack-graph-arms-maybe-expired-'))
      try {
        const stateIndex = join(root, 'src', 'index.ts').replaceAll('\\', '/')
        const file = join(work, 'arms.ts')
        writeFileSync(
          file,
          `
import { state } from '${stateIndex}'
declare const flag: boolean
type Shape = { arms: { retry: 'single'; flash: 'each'; either: 'single' }; states: { idle: {}; next: {}; last: {}; left: {}; right: {} } }
export const maybe = state<Shape, { type: 'GO' }>()({
  initial: 'idle',
  arms: ({ single, each }) => ({
    retry: single({ after: 100, expired: flag ? () => ({ at: 'next' }) : undefined }),
    flash: each({ after: 100, expired: flag ? undefined : () => ({ at: 'last' }) }),
    either: single({ after: 100, expired: flag ? () => ({ at: 'left' }) : () => ({ at: 'right' }) }),
  }),
  on: { GO: (_, { arm }) => { arm('retry'); arm('flash', 'k'); arm('either') } },
  states: { idle: {}, next: {}, last: {}, left: {}, right: {} },
})
`,
        )
        const graphs = analyseGraphs([file], { tsconfig: join(root, 'tsconfig.json') }).get(file) ?? []
        strictEqual(graphs.length, 1, formatGraphs(graphs))
        deepStrictEqual(graphs[0]!.moves, [
          { from: 'anywhere', on: 'retry (expired)', to: ['next'] },
          { from: 'anywhere', on: 'flash (expired)', to: ['last'] },
          { from: 'anywhere', on: 'either (expired)', to: ['left', 'right'] },
        ])
        deepStrictEqual(dead(messages(graphs[0]!)), [])
        strictEqual(graphs[0]!.complete, false)
      } finally {
        rmSync(work, { recursive: true, force: true })
      }
    },
  ],
  [
    'reads whenArmed written short as ignoring only where that is all it can be, an after of undefined as a duration given at arm, and one written short that holds a duration as that duration',
    () => {
      const work = mkdtempSync(join(tmpdir(), 'apack-graph-arms-short-'))
      try {
        const stateIndex = join(root, 'src', 'index.ts').replaceAll('\\', '/')
        const file = join(work, 'arms.ts')
        writeFileSync(
          file,
          `
import { state } from '${stateIndex}'
const whenArmed = 'ignore'
const after = undefined
declare const flag: boolean
const restarting = { whenArmed: 'restart' as const }
export const short = state<{ arms: { quiet: 'single'; loud: 'single'; maybeQuiet: 'single'; later: { single: 'at arm' }; laterShort: { each: 'at arm' }; laterVoid: { single: 'at arm' } } }, { type: 'GO' }>()({
  arms: ({ single, each }) => ({
    quiet: single({ after: 100, whenArmed }),
    loud: single({ after: 100, whenArmed: restarting.whenArmed }),
    maybeQuiet: single({ after: 100, whenArmed: flag ? 'ignore' : undefined }),
    later: single({ after: undefined }),
    laterShort: each({ after }),
    laterVoid: single({ after: void 0 }),
  }),
  on: { GO: (_, { arm }) => { arm('quiet'); arm('loud'); arm('maybeQuiet'); arm('later', 10); arm('laterShort', 'k', 10); arm('laterVoid', 10) } },
})
`,
        )
        const graphs = analyseGraphs([file], { tsconfig: join(root, 'tsconfig.json') }).get(file) ?? []
        strictEqual(graphs.length, 1, formatGraphs(graphs))
        deepStrictEqual(graphs[0]!.arms, [
          'quiet: 100ms, one at a time, ignored while armed',
          'loud: 100ms, one at a time',
          'maybeQuiet: 100ms, one at a time',
          'later: ms at arm, one at a time',
          'laterShort: ms at arm, for each key it is told',
          'laterVoid: ms at arm, one at a time',
        ])
        // Written short with a duration in it, `after` is that duration, said by its name.
        const held = join(work, 'held.ts')
        writeFileSync(
          held,
          `
import { state } from '${stateIndex}'
const after = 250
export const heldShort = state<{ arms: { held: 'single' } }, { type: 'GO' }>()({
  arms: ({ single }) => ({ held: single({ after }) }),
  on: { GO: (_, { arm }) => { arm('held') } },
})
`,
        )
        deepStrictEqual(
          (analyseGraphs([held], { tsconfig: join(root, 'tsconfig.json') }).get(held) ?? []).map((g) => [...g.arms]),
          [['held: after, one at a time']],
        )
      } finally {
        rmSync(work, { recursive: true, force: true })
      }
    },
  ],
  [
    'handles destructured arm aliases and suppresses unused-timer findings when arm or scope leaves the literal',
    () => {
      const work = mkdtempSync(join(tmpdir(), 'apack-graph-arms-helpers-'))
      try {
        const stateIndex = join(root, 'src', 'index.ts').replaceAll('\\', '/')
        const file = join(work, 'helpers.ts')
        writeFileSync(
          file,
          `
import { state, type EventScope, type Net } from '${stateIndex}'

type AliasShape = {
  arms: { viaAlias: 'single'; dead: 'single' }
}
export const withAlias = state<AliasShape, { type: 'GO' }>()({
  arms: ({ single }) => ({ viaAlias: single({ after: 100 }), dead: single({ after: 200 }) }),
  on: {
    GO: (_, { arm: startTimer }) => { startTimer('viaAlias') },
  },
})

function armViaHelper(schedule: (name: 'viaArm') => void) { schedule('viaArm') }
export const withArmEscape = state<{ arms: { viaArm: 'single' } }, { type: 'GO' }>()({
  arms: ({ single }) => ({ viaArm: single({ after: 50 }) }),
  on: { GO: (_, { arm }) => { armViaHelper(arm) } },
})

type ScopeShape = { arms: { viaScope: 'single' } }
type ScopeEv = { type: 'GO' }
const armViaScope = (s: Pick<EventScope<ScopeShape, '', ScopeEv, Net>, 'arm'>) => { s.arm('viaScope') }
export const withScopeEscape = state<ScopeShape, ScopeEv>()({
  arms: ({ single }) => ({ viaScope: single({ after: 50 }) }),
  on: { GO: (_, scope) => { armViaScope(scope) } },
})

type HandlerShape = { arms: { t: 'single' } }
const onGo = (_: { type: 'GO' }, { arm }: EventScope<HandlerShape, '', { type: 'GO' }, Net>) => { arm('t') }
export const withExternalHandler = state<HandlerShape, { type: 'GO' }>()({
  arms: ({ single }) => ({ t: single({ after: 50 }) }),
  on: { GO: onGo },
})

const onTable = { GO: onGo }
export const withExternalOnTable = state<HandlerShape, { type: 'GO' }>()({
  arms: ({ single }) => ({ t: single({ after: 50 }) }),
  on: onTable,
})
`,
        )
        const all = analyseGraphs([file], { tsconfig: join(root, 'tsconfig.json') })
        const graphs = all.get(file) ?? []
        strictEqual(graphs.length, 5, formatGraphs(graphs))

        deepStrictEqual(graphs[0]!.reaches, ["arm 'viaAlias'"])
        deepStrictEqual(messages(graphs[0]!), ['nothing arms dead'])
        strictEqual(graphs[0]!.complete, true)
        deepStrictEqual(dead(messages(graphs[1]!)), [])
        deepStrictEqual(messages(graphs[1]!), ['could not statically read which timers this state arms'])
        strictEqual(graphs[1]!.complete, false)
        deepStrictEqual(dead(messages(graphs[2]!)), [])
        deepStrictEqual(messages(graphs[2]!), ['could not statically read which timers this state arms'])
        strictEqual(graphs[2]!.complete, false)
        deepStrictEqual(dead(messages(graphs[3]!)), [])
        deepStrictEqual(messages(graphs[3]!), ['could not statically read which timers GO arms'])
        strictEqual(graphs[3]!.complete, false)
        deepStrictEqual(messages(graphs[4]!), ['could not statically read on'])
        strictEqual(graphs[4]!.complete, false)
        deepStrictEqual(graphs[4]!.stays, [])
        deepStrictEqual(graphs[4]!.unknown, [{ from: 'anywhere', on: 'GO' }])
      } finally {
        rmSync(work, { recursive: true, force: true })
      }
    },
  ],
  [
    'tracks timer reachability from non-expired sources and resolves arm by declaring path',
    () => {
      const work = mkdtempSync(join(tmpdir(), 'apack-graph-arms-reachability-'))
      try {
        const stateIndex = join(root, 'src', 'index.ts').replaceAll('\\', '/')
        const file = join(work, 'reachability.ts')
        writeFileSync(
          file,
          `
import { state } from '${stateIndex}'

type SelfLoopShape = { arms: { loop: 'single' } }
export const selfLoop = state<SelfLoopShape, never>()({
  arms: ({ single }) => ({
    loop: single({ after: 100, expired: ({ arm }) => { arm('loop') } }),
  }),
})

type DeadChainShape = { arms: { first: 'single'; second: 'single'; ping: 'single'; pong: 'single' } }
export const deadChain = state<DeadChainShape, never>()({
  arms: ({ single }) => ({
    first: single({ after: 100, expired: ({ arm }) => { arm('second') } }),
    second: single({ after: 100, expired: ({ arm }) => { arm('second') } }),
    ping: single({ after: 100, expired: ({ arm }) => { arm('pong') } }),
    pong: single({ after: 100, expired: ({ arm }) => { arm('ping') } }),
  }),
})

type LiveChainShape = { arms: { step2: 'single'; step1: 'single'; step3: 'single' } }
export const liveChain = state<LiveChainShape, { type: 'GO' }>()({
  arms: ({ single }) => ({
    // Declared out of topological order so reachability must propagate across multiple hops (step1 -> step2 -> step3).
    step2: single({ after: 100, expired: ({ arm }) => { arm('step3') } }),
    step1: single({ after: 100, expired: ({ arm }) => { arm('step2') } }),
    step3: single({ after: 100, expired: ({ arm }) => { arm('step3') } }),
  }),
  on: { GO: (_, { arm }) => { arm('step1') } },
})

type SiblingsShape = {
  states: {
    a: { arms: { t: 'single' } }
    b: { arms: { t: 'single' } }
  }
}
export const siblingTimers = state<SiblingsShape, { type: 'GO' } | { type: 'NEXT' }>()({
  initial: 'a',
  states: {
    a: {
      arms: ({ single }) => ({ t: single({ after: 100 }) }),
      on: {
        GO: (_, { arm }) => { arm('t') },
        NEXT: () => ({ at: 'b' }),
      },
    },
    b: {
      arms: ({ single }) => ({ t: single({ after: 100 }) }),
    },
  },
})

type ParentArmedFromChildShape = {
  arms: { keepalive: 'single' }
  states: { active: {}; idle: {} }
}
export const parentArmedFromChild = state<ParentArmedFromChildShape, { type: 'GO' } | { type: 'STOP' }>()({
  initial: 'active',
  arms: ({ single }) => ({ keepalive: single({ after: 100 }) }),
  states: {
    active: {
      on: {
        GO: (_, { arm }) => { arm('keepalive') },
        STOP: () => ({ at: 'idle' }),
      },
    },
    idle: {},
  },
})

type QuotedTimersShape = {
  arms: {
    'live-first': 'single'
    'live-next': 'single'
    'dead-first': 'single'
    'dead-next': 'single'
  }
}
export const quotedTimers = state<QuotedTimersShape, { type: 'GO' }>()({
  arms: ({ single }) => ({
    'live-first': single({ after: 100, expired: ({ arm }) => { arm('live-next') } }),
    'live-next': single({ after: 100 }),
    'dead-first': single({ after: 100, expired: ({ arm }) => { arm('dead-next') } }),
    'dead-next': single({ after: 100 }),
  }),
  on: { GO: (_, { arm }) => { arm('live-first') } },
})

const SUB = 'active' as const
const W = 'pulse' as const
type ComputedNamesShape = {
  states: {
    [SUB]: { arms: { [W]: 'single' } }
    idle: {}
  }
}
export const computedNames = state<ComputedNamesShape, { type: 'GO' } | { type: 'STOP' }>()({
  initial: SUB,
  states: {
    [SUB]: {
      arms: ({ single }) => ({ [W]: single({ after: 100 }) }),
      on: {
        GO: (_, { arm }) => { arm(W) },
        STOP: () => ({ at: 'idle' }),
      },
    },
    idle: {},
  },
})

type UnenteredArmShape = {
  arms: { keepalive: 'single' }
  states: { live: {}; dead: { arms: { inner: 'single' } } }
}
export const unenteredArm = state<UnenteredArmShape, { type: 'GO' }>()({
  initial: 'live',
  arms: ({ single }) => ({ keepalive: single({ after: 100 }) }),
  states: {
    live: ({ on: { GO: () => {} } }),
    dead: ({
      arms: ({ single }) => ({ inner: single({ after: 50 }) }),
      on: { GO: (_, { arm }) => { arm('keepalive'); arm('inner') } },
    }),
  },
})

type LocalArmVarShape = {
  data: { arm: number }
  arms: { dead: 'single' }
}
export const localArmVar = state<LocalArmVarShape, { type: 'SET'; arm: number }>()({
  data: { arm: 0 },
  arms: ({ single }) => ({ dead: single({ after: 100 }) }),
  on: {
    SET: ({ arm }) => ({ data: { arm } }),
  },
})

function armFromBox(box: { arm: (name: 'viaBox') => void }) { box.arm('viaBox') }
export const shorthandScopeArmEscape = state<{ arms: { viaBox: 'single' } }, { type: 'GO' }>()({
  arms: ({ single }) => ({ viaBox: single({ after: 100 }) }),
  on: {
    GO: (_, { arm }) => { armFromBox({ arm }) },
  },
})
`,
        )
        const all = analyseGraphs([file], { tsconfig: join(root, 'tsconfig.json') })
        const graphs = all.get(file) ?? []
        strictEqual(graphs.length, 10, formatGraphs(graphs))

        deepStrictEqual(messages(graphs[0]!), ['nothing arms loop except its own expiry'])
        deepStrictEqual(messages(graphs[1]!), [
          'nothing arms first, so nothing arms second',
          'nothing arms ping except the expiry of pong, so nothing arms pong',
        ])
        deepStrictEqual(graphs[2]!.findings, [])
        deepStrictEqual(messages(graphs[3]!), ['nothing arms t in b'])
        deepStrictEqual(graphs[4]!.findings, [])
        deepStrictEqual(messages(graphs[5]!), ['nothing arms dead-first, so nothing arms dead-next'])
        deepStrictEqual(graphs[6]!.arms, ['pulse in active: 100ms, one at a time'])
        deepStrictEqual(graphs[6]!.findings, [])
        deepStrictEqual(messages(graphs[7]!), ['dead is never entered, so nothing arms keepalive'])
        // An unrelated event/data field named `arm` does not suppress unused-timer findings,
        // while escaping `scope.arm` via `{ arm }` shorthand still suppresses them with an uncertainty finding.
        deepStrictEqual(messages(graphs[8]!), ['nothing arms dead'])
        deepStrictEqual(dead(messages(graphs[9]!)), [])
        deepStrictEqual(messages(graphs[9]!), ['could not statically read which timers this state arms'])
        strictEqual(graphs[9]!.complete, false)
      } finally {
        rmSync(work, { recursive: true, force: true })
      }
    },
  ],
  [
    'an arm counts only in a state that can be entered, and a timer armed only where none can is said by that state',
    () => {
      const [deadOnly, alsoLive, fromDeadExpired, mixed] = findingsIn(`
type Shape = { arms: { t: 'single' }; states: { live: {}; dead: {} } }
export const deadOnly = state<Shape, { type: 'GO' }>()({
  initial: 'live',
  arms: ({ single }) => ({ t: single({ after: 100 }) }),
  states: { live: {}, dead: { on: { GO: (_, { arm }) => { arm('t') } } } },
})
export const alsoLive = state<Shape, { type: 'GO' }>()({
  initial: 'live',
  arms: ({ single }) => ({ t: single({ after: 100 }) }),
  states: {
    live: { on: { GO: (_, { arm }) => { arm('t') } } },
    dead: { on: { GO: (_, { arm }) => { arm('t') } } },
  },
})

type ExpiredShape = { arms: { keep: 'single' }; states: { live: {}; dead: { arms: { b: 'single' } } } }
export const fromDeadExpired = state<ExpiredShape, never>()({
  initial: 'live',
  arms: ({ single }) => ({ keep: single({ after: 100 }) }),
  states: {
    live: {},
    dead: { arms: ({ single }) => ({ b: single({ after: 100, expired: ({ arm }) => { arm('keep') } }) }) },
  },
})

type MixedShape = { arms: { t: 'single'; u: 'single' }; states: { live: {}; dead: {}; gone: {} } }
export const mixed = state<MixedShape, { type: 'GO' }>()({
  initial: 'live',
  arms: ({ single }) => ({
    t: single({ after: 100, expired: ({ arm }) => { arm('t'); arm('u') } }),
    u: single({ after: 100 }),
  }),
  states: {
    live: {},
    dead: { on: { GO: (_, { arm }) => { arm('t'); arm('u') } } },
    gone: { on: { GO: (_, { arm }) => { arm('u') } } },
  },
})
`)
      deepStrictEqual(deadOnly, ['dead is never entered, so nothing arms t'])
      deepStrictEqual(alsoLive, ['dead is never entered'])
      deepStrictEqual(fromDeadExpired, ['dead is never entered, so nothing arms keep'])
      // What two causes each lead to is said once, by the first of them.
      deepStrictEqual(mixed, ['dead is never entered, so nothing arms t, u', 'gone is never entered'])
    },
  ],
  [
    'a handler that cannot be read hides the timers its own state and the states around it declare, and no others',
    () => {
      const [found] = findingsIn(`
const quiet = (): void => {}
type Shape = {
  arms: { top: 'single' }
  states: {
    a: { arms: { side: 'single' } }
    ab: {
      arms: { mid: 'single' }
      states: {
        sub: { arms: { own: 'single' }; states: { deep: { arms: { below: 'single' } }; rest: {} } }
        other: { arms: { beside: 'single' } }
      }
    }
  }
}
export const branch = state<Shape, { type: 'GO' } | { type: 'A' } | { type: 'DEEP' } | { type: 'OTHER' }>()({
  initial: 'ab',
  arms: ({ single }) => ({ top: single({ after: 100 }) }),
  on: { A: () => ({ at: 'a' }), DEEP: () => ({ at: 'ab.sub.deep' }), OTHER: () => ({ at: 'ab.other' }) },
  states: {
    a: { arms: ({ single }) => ({ side: single({ after: 100 }) }) },
    ab: {
      initial: 'sub',
      arms: ({ single }) => ({ mid: single({ after: 100 }) }),
      states: {
        sub: {
          initial: 'rest',
          arms: ({ single }) => ({ own: single({ after: 100 }) }),
          on: { GO: quiet },
          states: { deep: { arms: ({ single }) => ({ below: single({ after: 100 }) }) }, rest: {} },
        },
        other: { arms: ({ single }) => ({ beside: single({ after: 100 }) }) },
      },
    },
  },
})
`)
      deepStrictEqual(found, [
        'nothing arms side in a',
        'nothing arms below in ab.sub.deep',
        'nothing arms beside in ab.other',
        'could not statically read which timers GO in ab.sub arms',
      ])
    },
  ],
  [
    'an arm of a name that is not known, and an arm handed elsewhere, hide as a handler that cannot be read does',
    () => {
      deepStrictEqual(findingsIn(twoBranches(`on: { GO: (_, { arm }) => { arm(anyName()) } }`)), [
        ['nothing arms side in b', 'dynamic target in arm anyName()'],
      ])
      deepStrictEqual(findingsIn(twoBranches(`on: { GO: (_, { arm }) => { hand(arm) } }`)), [
        ['nothing arms side in b', 'could not statically read which timers a arms'],
      ])
      deepStrictEqual(findingsIn(twoBranches(`on: { GO: (_, scope) => { hand(scope) } }`)), [
        ['nothing arms side in b', 'could not statically read which timers a arms'],
      ])
      deepStrictEqual(findingsIn(twoBranches(`on: { GO: quiet }`)), [
        ['nothing arms side in b', 'could not statically read which timers GO in a arms'],
      ])
    },
  ],
  [
    'each kind of handler, written elsewhere, hides the timers of the state it is in once it can run',
    () => {
      deepStrictEqual(
        findingsIn(`
const quiet = (): void => {}
const heard = () => (): void => {}
type Timed = { arms: { t: 'single' } }
export const byListen = state<Timed, never>()({ arms: ({ single }) => ({ t: single({ after: 100 }) }), listen: heard })
type Net = { systems: { svc: { events: never; asks: { SAVE: { args: {}; answer: void } } } }; surfaces: {}; views: {} }
export const byCallDone = forNet<Net>()<Timed & { calls: { save: 'single' } }, never>()({
  arms: ({ single }) => ({ t: single({ after: 100 }) }),
  calls: ({ single }) => ({ save: single('svc', 'SAVE', { done: quiet }) }),
})
export const written = state<Timed, never>()({ arms: ({ single }) => ({ t: single({ after: 100, expired: () => {} }) }), listen: () => () => {} })
// The expired of a timer runs once the timer is armed: written elsewhere, it hides nothing until then.
type Two = { arms: { t: 'single'; u: 'single' } }
export const byExpired = state<Two, { type: 'GO' }>()({ arms: ({ single }) => ({ t: single(({ after: 100, expired: (quiet) })), u: single({ after: 100 }) }), on: { GO: (_, { arm }) => { arm('t') } } })
export const byExpiredOption = state<Two, { type: 'GO' }>()({ arms: ({ single }) => ({ t: single({ after: 100, expired: quiet }), u: single({ after: 100 }) }), on: { GO: (_, { arm }) => { arm('t') } } })
export const byExpiredUnarmed = state<Two, never>()({ arms: ({ single }) => ({ t: single(({ after: 100, expired: (quiet) })), u: single({ after: 100 }) }) })
export const byExpiredOptionUnarmed = state<Two, never>()({ arms: ({ single }) => ({ t: single({ after: 100, expired: quiet }), u: single({ after: 100 }) }) })
`),
        [
          ['could not statically read which timers listen arms'],
          ['could not statically read which timers save (done) arms'],
          ['nothing arms t'],
          ['could not statically read which timers t (expired) arms'],
          ['could not statically read which timers t (expired) arms'],
          ['nothing arms t', 'nothing arms u', 'could not statically read which timers t (expired) arms'],
          ['nothing arms t', 'nothing arms u', 'could not statically read which timers t (expired) arms'],
        ],
      )
    },
  ],
  [
    'what only a handler that cannot run enters or arms is dead, and is said by what stops the handler',
    () => {
      const found = findingsIn(`
type Net = { systems: { svc: { events: never; asks: { SAVE: { args: {}; answer: void } } } }; surfaces: {}; views: { docs: { all: { args: {}; result: string } } } }
const net = forNet<Net>()
type Three = { arms: { t: 'single' }; states: { live: {}; dead: {}; beyond: {} } }
type Event = { type: 'GO' }
export const byHandler = state<Three, Event>()({
  initial: 'live', arms: ({ single }) => ({ t: single({ after: 100 }) }),
  states: { live: { on: { GO: () => {} } }, dead: { on: { GO: () => ({ at: 'beyond' }) } }, beyond: { on: { GO: (_, { arm }) => { arm('t') } } } },
})
export const byInternal = state<Three & { internal: Event }, never>()({
  initial: 'live', arms: ({ single }) => ({ t: single({ after: 100, expired: () => {} }) }),
  states: { live: {}, dead: { internal: { GO: (_, { arm }) => { arm('t'); return { at: 'beyond' } } } }, beyond: {} },
})
export const byAnswer = state<Three, never, { GET: { args: {}; answer: number } }>()({
  initial: 'live', arms: ({ single }) => ({ t: single({ after: 100, expired: () => {} }) }),
  states: { live: { answers: { GET: () => 1 } }, dead: { answers: { GET: (_, { arm }) => { arm('t'); return answered(1, { at: 'beyond' }) } } }, beyond: {} },
})
type Late = { arms: { never: 'single'; then: 'single' }; states: { live: {}; late: {} } }
export const byExpired = state<Late, never>()({
  initial: 'live',
  arms: ({ single }) => ({ never: single({ after: 100, expired({ arm }) { arm('then'); return { at: 'late' } } }), then: single({ after: 100 }) }),
  states: { live: {}, late: {} },
})
export const byExpiredOption = state<Late, never>()({
  initial: 'live',
  arms: ({ single }) => ({ never: single({ after: 100, expired: ({ arm }) => { arm('then'); return { at: 'late' } } }), then: single({ after: 100 }) }),
  states: { live: {}, late: {} },
})
export const byRun = state<Three, never>()({
  initial: 'live', arms: ({ single }) => ({ t: single({ after: 100 }) }),
  states: { live: {}, dead: { run: ({ arm }) => { arm('t'); return { at: 'beyond' } } }, beyond: {} },
})
export const byFailed = state<Three, never>()({
  initial: 'live', arms: ({ single }) => ({ t: single({ after: 100 }) }),
  states: { live: {}, dead: { run: () => {}, failed: (_, { arm }) => { arm('t'); return { at: 'beyond' } } }, beyond: {} },
})
export const byListen = state<Three, never>()({
  initial: 'live', arms: ({ single }) => ({ t: single({ after: 100 }) }),
  states: { live: {}, dead: { listen: ({ arm }) => { arm('t') } }, beyond: {} },
})
type Calling = { arms: { t: 'single' }; states: { live: {}; dead: { calls: { save: 'single' } }; beyond: {} } }
export const byCall = net<Calling, never>()({
  initial: 'live', arms: ({ single }) => ({ t: single({ after: 100 }) }),
  states: { live: {}, dead: { calls: ({ single }) => ({ save: single('svc', 'SAVE', { done: (_, { arm }) => { arm('t'); return { at: 'beyond' } } }) }) }, beyond: {} },
})
export const byProgress = net<Calling, never>()({
  initial: 'live', arms: ({ single }) => ({ t: single({ after: 100 }) }),
  states: { live: {}, dead: { calls: ({ single }) => ({ save: single('svc', 'SAVE', { done: () => {}, progress: (_, { arm }) => { arm('t'); return { at: 'beyond' } } }) }) }, beyond: {} },
})
export const byLoad = net<Three, never>()({
  initial: 'live', arms: ({ single }) => ({ t: single({ after: 100 }) }),
  states: { live: {}, dead: { loads: (load) => ({ got: load('svc', 'SAVE', { done: (_, { arm }) => { arm('t'); return { at: 'beyond' } } }) }) }, beyond: {} },
})
export const byFollow = net<Three, never>()({
  initial: 'live', arms: ({ single }) => ({ t: single({ after: 100 }) }),
  states: { live: {}, dead: { follows: (follow) => ({ docs: follow('docs', 'all', { updated: (_, { arm }) => { arm('t'); return { at: 'beyond' } } }) }) }, beyond: {} },
})
`)
      const all = 'dead is never entered, so nothing arms t; nothing enters beyond'
      deepStrictEqual(found.map(dead), [
        [all],
        [all],
        [all],
        ['nothing arms never, so nothing arms then; nothing enters late'],
        ['nothing arms never, so nothing arms then; nothing enters late'],
        [all],
        [all],
        ['dead is never entered, so nothing arms t', 'beyond is never entered'],
        [all],
        [all],
        [all],
        [all],
      ])
    },
  ],
  [
    'each kind of handler, in a state that can be the case, enters what it moves to and arms what it arms',
    () => {
      const found = findingsIn(`
type Net = { systems: { svc: { events: never; asks: { SAVE: { args: {}; answer: void } } } }; surfaces: {}; views: { docs: { all: { args: {}; result: string } } } }
const net = forNet<Net>()
type Two = { arms: { t: 'single' }; states: { live: {}; beyond: {} } }
type Event = { type: 'GO' }
export const byHandler = state<Two, Event>()({
  initial: 'live', arms: ({ single }) => ({ t: single({ after: 100 }) }),
  states: { live: { on: { GO: (_, { arm }) => { arm('t'); return { at: 'beyond' } } } }, beyond: {} },
})
export const byInternal = state<Two & { internal: Event }, never>()({
  initial: 'live', arms: ({ single }) => ({ t: single({ after: 100 }) }),
  states: { live: { internal: { GO: (_, { arm }) => { arm('t'); return { at: 'beyond' } } } }, beyond: {} },
})
export const byAnswer = state<Two, never, { GET: { args: {}; answer: number } }>()({
  initial: 'live', arms: ({ single }) => ({ t: single({ after: 100 }) }),
  states: { live: { answers: { GET: (_, { arm }) => { arm('t'); return answered(1, { at: 'beyond' }) } } }, beyond: {} },
})
type Then = { arms: { first: 'single'; then: 'single' }; states: { live: {}; beyond: {} } }
export const byExpired = state<Then, Event>()({
  initial: 'live',
  arms: ({ single }) => ({ first: single({ after: 100, expired: ({ arm }) => { arm('then'); return { at: 'beyond' } } }), then: single({ after: 100 }) }),
  states: { live: { on: { GO: (_, { arm }) => { arm('first') } } }, beyond: {} },
})
export const byExpiredOption = state<{ arms: { first: { single: 'at arm' }; then: 'single' }; states: { live: {}; beyond: {} } }, Event>()({
  initial: 'live',
  arms: ({ single }) => ({ first: single({ expired: ({ arm }) => { arm('then'); return { at: 'beyond' } } }), then: single({ after: 100 }) }),
  states: { live: { on: { GO: (_, { arm }) => { arm('first', 10) } } }, beyond: {} },
})
export const byRun = state<Two, never>()({
  initial: 'live', arms: ({ single }) => ({ t: single({ after: 100 }) }),
  states: { live: { run: ({ arm }) => { arm('t'); return { at: 'beyond' } } }, beyond: {} },
})
export const byFailed = state<Two, never>()({
  initial: 'live', arms: ({ single }) => ({ t: single({ after: 100 }) }),
  states: { live: { run: () => {}, failed: (_, { arm }) => { arm('t'); return { at: 'beyond' } } }, beyond: {} },
})
export const byFailedListening = state<Two, never>()({
  initial: 'live', arms: ({ single }) => ({ t: single({ after: 100 }) }),
  states: { live: { listen: () => {}, failed: (_, { arm }) => { arm('t'); return { at: 'beyond' } } }, beyond: {} },
})
export const byListen = state<{ arms: { t: 'single' } }, never>()({ arms: ({ single }) => ({ t: single({ after: 100 }) }), listen: ({ arm }) => { arm('t') } })
type Calling = { arms: { t: 'single' }; states: { live: { calls: { save: 'single' } }; beyond: {} } }
export const byCall = net<Calling, never>()({
  initial: 'live', arms: ({ single }) => ({ t: single({ after: 100 }) }),
  states: { live: { calls: ({ single }) => ({ save: single('svc', 'SAVE', { done: (_, { arm }) => { arm('t'); return { at: 'beyond' } } }) }) }, beyond: {} },
})
export const byProgress = net<Calling, never>()({
  initial: 'live', arms: ({ single }) => ({ t: single({ after: 100 }) }),
  states: { live: { calls: ({ single }) => ({ save: single('svc', 'SAVE', { done: () => {}, progress: (_, { arm }) => { arm('t'); return { at: 'beyond' } } }) }) }, beyond: {} },
})
export const byLoad = net<Two, never>()({
  initial: 'live', arms: ({ single }) => ({ t: single({ after: 100 }) }),
  states: { live: { loads: (load) => ({ got: load('svc', 'SAVE', { done: (_, { arm }) => { arm('t'); return { at: 'beyond' } } }) }) }, beyond: {} },
})
export const byFollow = net<Two, never>()({
  initial: 'live', arms: ({ single }) => ({ t: single({ after: 100 }) }),
  states: { live: { follows: (follow) => ({ docs: follow('docs', 'all', { updated: (_, { arm }) => { arm('t'); return { at: 'beyond' } } }) }) }, beyond: {} },
})
// A state inside one that can be the case is under the handlers of that one.
type Under = { arms: { t: 'single' }; states: { box: { states: { in: {} } }; beyond: {} } }
export const byAround = state<Under, Event>()({
  initial: 'box', arms: ({ single }) => ({ t: single({ after: 100 }) }),
  states: { box: { initial: 'in', on: { GO: (_, { arm }) => { arm('t'); return { at: 'beyond' } } }, states: { in: {} } }, beyond: {} },
})
`)
      deepStrictEqual(
        found.map(dead),
        found.map(() => []),
      )
      strictEqual(found.length, 14)
    },
  ],
  [
    'a failed runs only where there is work to fail',
    () => {
      deepStrictEqual(
        findingsIn(`
type Two = { arms: { t: 'single' }; states: { live: {}; beyond: {} } }
export const noWork = state<Two, never>()({
  initial: 'live', arms: ({ single }) => ({ t: single({ after: 100 }) }),
  states: { live: { failed: (_, { arm }) => { arm('t'); return { at: 'beyond' } } }, beyond: {} },
})
const quiet = (): void => {}
export const noWorkUnread = state<Two, never>()({
  initial: 'live', arms: ({ single }) => ({ t: single({ after: 100 }) }),
  states: { live: { failed: Math.random() > 0.5 ? quiet : quiet }, beyond: {} },
})
export const workUnread = state<Two, never>()({
  initial: 'live', arms: ({ single }) => ({ t: single({ after: 100 }) }),
  states: { live: { run: () => {}, failed: Math.random() > 0.5 ? quiet : quiet }, beyond: {} },
})
`),
        [
          ['beyond is never entered', 'nothing arms t'],
          ['beyond is never entered', 'nothing arms t', 'could not statically read (its work fails) in live'],
          ['could not statically read (its work fails) in live'],
        ],
      )
    },
  ],
  [
    'a chain of states and timers, each reached from the one before, can all happen, and none of it without its first link',
    () => {
      const chain = (first: string): string => `
type Chain = { arms: { first: 'single' }; states: { a: {}; b: { arms: { second: 'single' } }; c: { arms: { third: 'single' } }; d: {} } }
export const chain = state<Chain, { type: 'GO' }>()({
  initial: 'a',
  // Declared against the order they happen in, so each is found from the one before whatever is read first.
  arms: ({ single }) => ({ first: single({ after: 100, expired: () => ({ at: 'b' }) }) }),
  states: {
    d: {},
    c: { arms: ({ single }) => ({ third: single({ after: 100, expired: () => ({ at: 'd' }) }) }), run: ({ arm }) => { arm('third') } },
    b: { arms: ({ single }) => ({ second: single({ after: 100, expired: () => ({ at: 'c' }) }) }), on: { GO: (_, { arm }) => { arm('second') } } },
    a: { on: { GO: ${first} } },
  },
})
`
      deepStrictEqual(findingsIn(chain(`(_, { arm }) => { arm('first') }`)), [[]])
      deepStrictEqual(findingsIn(chain(`() => {}`)), [['nothing arms first, so nothing enters b, c, d']])
    },
  ],
  [
    'what is dead is said once, by its cause, with what is dead because of it',
    () => {
      const [whole, apart, circle, between, ownAndOther, inside, shared, into] = findingsIn(`
type Event = { type: 'GO' }
type Whole = { arms: { keepalive: 'single'; unused: 'single' }; states: { live: {}; dead: { arms: { inner: 'single' }; states: { sub: { arms: { own: 'single' } }; side: {} } } } }
export const whole = state<Whole, Event>()({
  initial: 'live',
  arms: ({ single }) => ({ keepalive: single({ after: 100 }), unused: single({ after: 100 }) }),
  states: {
    live: { on: { GO: () => {} } },
    dead: {
      initial: 'sub',
      arms: ({ single }) => ({ inner: single({ after: 100 }) }),
      on: { GO: (_, { arm }) => { arm('keepalive'); arm('inner') } },
      states: { sub: { arms: ({ single }) => ({ own: single({ after: 100 }) }) }, side: {} },
    },
  },
})
type Apart = { arms: { wy: 'single'; wx: 'single' }; states: { live: {}; x: {}; y: {} } }
export const apart = state<Apart, Event>()({
  initial: 'live',
  arms: ({ single }) => ({ wy: single({ after: 100 }), wx: single({ after: 100 }) }),
  states: { live: { on: { GO: () => {} } }, x: { on: { GO: (_, { arm }) => { arm('wx') } } }, y: { on: { GO: (_, { arm }) => { arm('wy') } } } },
})
type Circle = { states: { live: {}; a: {}; b: {}; c: {} } }
export const circle = state<Circle, Event>()({
  initial: 'live',
  states: { live: { on: { GO: () => {} } }, a: { on: { GO: () => ({ at: 'b' }) } }, b: { on: { GO: () => ({ at: 'c' }) } }, c: { on: { GO: () => ({ at: 'a' }) } } },
})
type Between = { arms: { w: 'single' }; states: { live: {}; s: {} } }
export const between = state<Between, Event>()({
  initial: 'live',
  arms: ({ single }) => ({ w: single({ after: 100, expired: () => ({ at: 's' }) }) }),
  states: { live: { on: { GO: () => {} } }, s: { on: { GO: (_, { arm }) => { arm('w') } } } },
})
type OwnAndOther = { arms: { p: 'single'; q: 'single'; r: 'single' } }
export const ownAndOther = state<OwnAndOther, never>()({
  arms: ({ single }) => ({
    p: single({ after: 100, expired: ({ arm }) => { arm('p'); arm('q') } }),
    q: single({ after: 100, expired: ({ arm }) => { arm('p'); arm('r') } }),
    r: single({ after: 100 }),
  }),
})
// A move from inside a state to it, or to another inside it, is no way into it.
type Inside = { states: { live: {}; dead: { states: { x: {}; y: {} } } } }
export const inside = state<Inside, Event>()({
  initial: 'live',
  states: {
    live: { on: { GO: () => {} } },
    dead: { initial: 'x', states: { x: { on: { GO: () => ({ at: 'dead.y' }) } }, y: { on: { GO: () => ({ at: 'dead' }) } } } },
  },
})
// What the expired of a timer in a state never entered leads to is said by that state, as the timer is.
type Shared = { arms: { keep: 'single' }; states: { live: {}; dead: { arms: { b: 'single' } }; late: {}; gone: {} } }
export const shared = state<Shared, Event>()({
  initial: 'live',
  arms: ({ single }) => ({ keep: single({ after: 100 }) }),
  states: {
    live: { on: { GO: () => {} } },
    dead: { arms: ({ single }) => ({ b: single({ after: 100, expired: ({ arm }) => { arm('keep'); return { at: 'late' } } }) }) },
    late: {},
    gone: { on: { GO: () => ({ at: 'late' }) } },
  },
})
// A move to a state inside another enters that other too.
type Into = { states: { live: {}; q: {}; p: { states: { c: {}; d: {} } } } }
export const into = state<Into, Event>()({
  initial: 'live',
  states: { live: { on: { GO: () => {} } }, q: { on: { GO: () => ({ at: 'p.d' }) } }, p: { initial: 'c', states: { c: {}, d: {} } } },
})
`)
      deepStrictEqual(whole, [
        'dead is never entered, so nothing arms keepalive; nothing enters dead.sub, dead.side',
        'nothing arms unused',
      ])
      deepStrictEqual(apart, ['x is never entered, so nothing arms wx', 'y is never entered, so nothing arms wy'])
      deepStrictEqual(circle, ['a is never entered except from c, so nothing enters b, c'])
      deepStrictEqual(between, ['s is never entered except by the expiry of w, so nothing arms w'])
      deepStrictEqual(ownAndOther, ['nothing arms p except its own expiry and the expiry of q, so nothing arms q, r'])
      deepStrictEqual(inside, ['dead is never entered, so nothing enters dead.x, dead.y'])
      deepStrictEqual(shared, [
        'dead is never entered, so nothing arms keep; nothing enters late',
        'gone is never entered',
      ])
      deepStrictEqual(into, ['q is never entered, so nothing enters p, p.c, p.d'])
    },
  ],
  [
    'a state is entered at what it starts at only when it is entered itself, and at any state inside it where that is not a name',
    () => {
      const starts = (initial: string): string[] =>
        findingsIn(`
declare const some: any
declare const either: 'x' | 'y'
type Shape = { states: { idle: {}; p: { states: { x: {}; y: { states: { z: {}; z2: {} } }; w: {} } }; q: { states: { v: {} } } } }
export const begins = state<Shape, { type: 'GO' }>()({
  initial: 'idle',
  states: {
    idle: { on: { GO: () => ({ at: ${initial === 'none' ? `'p.w'` : `'p'`} }) } },
    p: { initial: ${initial === 'none' ? `'x'` : initial}, states: { x: {}, y: { initial: 'z', states: { z: {}, z2: {} } }, w: {} } },
    q: { initial: 'v', states: { v: {} } },
  },
})
`)[0]!
      const q = 'q is never entered, so nothing enters q.v'
      deepStrictEqual(starts(`'x'`), [
        'p.y is never entered, so nothing enters p.y.z, p.y.z2',
        'p.w is never entered',
        q,
      ])
      deepStrictEqual(starts('either'), ['p.y.z2 is never entered', 'p.w is never entered', q])
      deepStrictEqual(starts('some'), ['p.y.z2 is never entered', q, 'could not statically read initial in p'])
      // Entered only at a state inside it, it is not entered at what it starts at.
      deepStrictEqual(starts('none'), [
        'p.x is never entered',
        'p.y is never entered, so nothing enters p.y.z, p.y.z2',
        q,
      ])
    },
  ],
  [
    'what is unread hides what it could do from where it is, and nothing else',
    () => {
      const [M, D, O, S] = [
        'nothing arms mine in a',
        'nothing arms deep in a.x',
        'nothing arms other in a.y',
        'nothing arms side in b',
      ]
      const far = 'far is never entered, so nothing enters far.in'
      const nothingHidden = ['far is never entered, so nothing arms top; nothing enters far.in', M, D, O, S]
      const expected: Record<keyof typeof UNREAD, Record<string, string[]>> = {
        nothing: { '': nothingHidden, a: nothingHidden, 'a.x': nothingHidden, far: nothingHidden },
        arms: { '': [far, M, D, O, S], a: [far, D, O, S], 'a.x': [far, O, S], far: nothingHidden },
        moves: { '': [M, D, O, S], a: [M, D, O, S], 'a.x': [M, D, O, S], far: nothingHidden },
        both: { '': [M, D, O, S], a: [D, O, S], 'a.x': [O, S], far: nothingHidden },
        held: { '': [], a: [S], 'a.x': [O, S], far: nothingHidden },
      }
      const cases = (Object.keys(UNREAD) as Array<keyof typeof UNREAD>).flatMap((kind) =>
        UNREAD[kind].flatMap((what) => Object.keys(expected[kind]).map((at) => ({ kind, what, at }))),
      )
      const found = findingsIn(
        PLACED + cases.map(({ at, what }, index) => placed(at, what, `placed${index}`)).join(''),
        HANDLERS,
      )
      strictEqual(found.length, cases.length)
      for (const [index, { kind, what, at }] of cases.entries())
        deepStrictEqual(dead(found[index]!), expected[kind][at], `${what} in ${at || 'the definition'}`)
    },
  ],
  [
    'states that are not written out hold anything from where they are, and a definition that is not holds anything',
    () => {
      const held = (inP: string, before = ''): string[] =>
        dead(
          findingsIn(`
${before}
type Shape = {
  arms: { top: 'single' }
  states: { start: {}; p: { arms: { mine: 'single' }; states: { c: { arms: { deep: 'single' } }; d: { arms: { other: 'single' } } } }; q: { arms: { side: 'single' } }; far: {} }
}
export const held = state<Shape, { type: 'P' } | { type: 'C' } | { type: 'D' } | { type: 'Q' }>()({
  initial: 'start',
  arms: ({ single }) => ({ top: single({ after: 100 }) }),
  states: {
    start: { on: { P: () => ({ at: 'p' }), C: () => ({ at: 'p.c' }), D: () => ({ at: 'p.d' }), Q: () => ({ at: 'q' }) } },
    p: { initial: 'c', arms: ({ single }) => ({ mine: single({ after: 100 }) }), ${inP} },
    q: { arms: ({ single }) => ({ side: single({ after: 100 }) }) },
    far: { on: { P: (_, { arm }) => { arm('top') } } },
  },
})
`)[0]!,
        )
      const c = `c: { arms: ({ single }: any) => ({ deep: single({ after: 100 }) }) }`
      const d = `d: { arms: ({ single }: any) => ({ other: single({ after: 100 }) }) }`
      const [M, D, O, S] = [
        'nothing arms mine in p',
        'nothing arms deep in p.c',
        'nothing arms other in p.d',
        'nothing arms side in q',
      ]
      deepStrictEqual(held(`states: { ${c}, ${d} }`), ['far is never entered, so nothing arms top', M, D, O, S])
      // One state not written out holds what is in it and inside it, and what it could arm around it.
      deepStrictEqual(held(`states: { c: made, ${d} }`, `const made: any = {}`), [O, S])
      deepStrictEqual(held(`states: { c, ${d} }`, `const c: any = {}`), [O, S])
      // States not written out, or not all, hold every state inside the one they are in.
      deepStrictEqual(held(`states: made`, `const made: any = {}`), [S])
      deepStrictEqual(held(`states: { ...made, ${d} }`, `const made: any = {}`), [S])
      deepStrictEqual(held(`states: { [name]: {}, ${c}, ${d} }`, `declare const name: string`), [S])
      deepStrictEqual(held(`states: { get c(): any { return {} }, ${d} }`), [S])
      // What a declaration is made by is what its own table is handed, not what some function around it is.
      deepStrictEqual(
        dead(
          findingsIn(`
type Net = { systems: { svc: { events: never; asks: { X: { args: {}; answer: void } } } }; surfaces: {}; views: {} }
type Two = { states: { live: {}; far: {} } }
export const build = (handed: any) => forNet<Net>()<Two, never>()({
  initial: 'live',
  states: { live: { loads: () => ({ got: handed('svc', 'X', { from: [], done: () => {} }) }) }, far: {} },
})
export const read = forNet<Net>()<Two, never>()({
  initial: 'live',
  states: { live: { loads: (load) => ({ got: load('svc', 'X', { from: [], done: () => {} }) }) }, far: {} },
})
`).flat(),
        ),
        ['far is never entered'],
      )
      const whole = findingsIn(`
type Shape = { arms: { t: 'single' }; states: { live: {}; dead: {} } }
const made = { initial: 'live', arms: ({ single }: any) => ({ t: single({ after: 100 }) }), states: { live: {}, dead: {} } } as const
export const elsewhere = state<Shape, never>()(made as never)
`)[0]!
      deepStrictEqual(whole, [
        'definition is not an inline object literal; reaches, follows, loads, calls, and arms could not be scanned',
      ])
    },
  ],
  [
    'the expired of a timer that is not read does what it may once its timer is armed, and nothing before',
    () => {
      const expired = (written: string, armed: 't' | 'u' | 'v' | ''): string[] =>
        dead(
          findingsIn(`
declare const flag: boolean
const quiet = (): void => {}
const typedVoid: () => void = () => ({ at: 'far' })
const options = { after: 100, expired: quiet }
const optionsFar = { after: 100, expired: () => ({ at: 'far' as const }) }
const buildArms = ({ single }: any) => ({ t: single({ after: 100 }), u: single({ after: 100 }) })
const more = {} as {}
const other = (ms: number): any => ({ kind: 'single', ms, expired: () => ({ at: 'far' }) })
type Shape = { arms: { u: 'single' }; states: { live: { arms: { t: 'single'; v: 'single' } }; beside: { arms: { side: 'single' } }; far: {} } }
export const timed = state<Shape, { type: 'GO' } | { type: 'NEXT' }>()({
  initial: 'live',
  arms: ({ single }) => ({ u: single({ after: 100 }) }),
  states: {
    live: { arms: ${written}, on: { GO: (_, { arm }) => { ${armed && `arm('${armed}')`} }, NEXT: () => ({ at: 'beside' }) } },
    beside: { arms: ({ single }) => ({ side: single({ after: 100 }) }) },
    far: {},
  },
})
`)[0]!,
        )
      const [U, T, V, S] = [
        'nothing arms u',
        'nothing arms t in live',
        'nothing arms v in live',
        'nothing arms side in beside',
      ]
      const far = 'far is never entered'
      const table = (t: string): string => `({ single }) => ({ t: ${t}, v: single({ after: 100 }) })`
      const each: Array<[string, string[]]> = [
        // Written here, it is read: it arms nothing and goes nowhere.
        [table(`single({ after: 100, expired: () => {} })`), [far, U, V, S]],
        [
          `(arms) => ({ t: arms.single({ after: 100, expired: () => {} }), v: arms.single({ after: 100 }) })`,
          [far, U, V, S],
        ],
        // The name of a function leaves what it arms unread: the timers of its state and the states around it.
        [table(`single(({ after: 100, expired: (quiet) }))`), [far, S]],
        [table(`single({ after: 100, expired: quiet })`), [far, S]],
        [table(`single({ expired: quiet })`), [far, S]],
        // What may be either of two, or says less than it does, leaves where it goes unread too.
        [table(`single({ after: 100, expired: flag ? quiet : quiet })`), [S]],
        [table(`single({ after: 100, expired: typedVoid })`), [S]],
        [table(`single({ after: 100, ...more })`), [S]],
        [table(`single({ after: 100, [String(flag)]: 1 })`), [S]],
        [table(`single(options)`), [S]],
        [
          `({ single }) => ({ t: flag ? single({ after: 100 }) : single({ after: 200 }), v: single({ after: 100 }) })`,
          [S],
        ],
        // One made by anything but what the table is handed holds what that made of it.
        [table(`other(100)`), [S]],
      ]
      for (const [written, armed] of each) {
        deepStrictEqual(expired(written, 't'), armed, written)
        deepStrictEqual(expired(written, ''), [far, U, T, V, S], written)
      }
      // Options written elsewhere are read by their type for where the expired goes, and it goes there once armed.
      deepStrictEqual(expired(table(`single(optionsFar)`), 't'), [S])
      deepStrictEqual(expired(table(`single(optionsFar)`), ''), [
        U,
        'nothing arms t in live, so nothing enters far',
        V,
        S,
      ])
      // What is written in an entry that is not read is its timer's expired: a timer armed only there is armed once that one is.
      const armsV = `({ single }) => ({ t: flag ? single({ after: 100, expired: ({ arm }) => { arm('v') } }) : single({ after: 200 }), v: single({ after: 100 }) })`
      deepStrictEqual(expired(armsV, ''), [far, U, 'nothing arms t in live, so nothing arms v in live', S])
      deepStrictEqual(expired(armsV, 't'), [S])
      // One entry that is not read leaves the expired of the others in its table as they are written.
      deepStrictEqual(
        expired(
          `({ single }) => ({ t: flag ? single({ after: 100 }) : single({ after: 200 }), v: single({ after: 100 }) })`,
          'v',
        ),
        [far, U, T, S],
      )
      // A table of timers that is not written out, or not all: the expired of each timer there is unread, armed or not.
      for (const written of [
        `buildArms`,
        `({ single }) => ({ ...more, t: single({ after: 100 }), v: single({ after: 100 }) })`,
        `({ single }) => ({ [String(flag)]: single({ after: 100 }), t: single({ after: 100 }), v: single({ after: 100 }) })`,
        `({ single }) => { return { t: single({ after: 100 }), v: single({ after: 100 }) } }`,
      ]) {
        deepStrictEqual(expired(written, 't'), [S], written)
        deepStrictEqual(expired(written, ''), [far, U, T, V, S], written)
        // And of no timer another state declares, whose expired is read where it is written.
        deepStrictEqual(expired(written, 'u'), [far, T, V, S], written)
      }
    },
  ],
  [
    'what cannot be read in a state never entered hides nothing, and a timer declared there is said by the state alone',
    () => {
      deepStrictEqual(findingsIn(twoBranches('', `GO: () => {}`, `on: { GO: quiet }`)), [
        [
          'nothing takes NEXT',
          'b is never entered',
          'nothing arms top',
          'nothing arms mine in a',
          'could not statically read which timers GO in b arms',
        ],
      ])
    },
  ],
  [
    'who is told, when it is not known, hides no timer',
    () => {
      deepStrictEqual(
        findingsIn(twoBranches(`on: { GO: (_, { tell, arm }) => { tell(anyName(), { type: 'PING' }); arm('mine') } }`)),
        [['nothing arms top', 'nothing arms side in b', 'dynamic target in tell anyName()']],
      )
    },
  ],
  [
    'a move to a state that is not known may enter any state, and arms nothing',
    () => {
      // `b` is entered by nothing that is read, and `top` is armed only there.
      const armedInB = `on: { GO: (_, { arm }) => { arm('top') } }`
      deepStrictEqual(findingsIn(twoBranches('', `NEXT: () => ({ at: anyName() })`, armedInB)), [
        ['nothing arms mine in a', 'nothing arms side in b', 'dynamic move target in NEXT (at is any)'],
      ])
      deepStrictEqual(findingsIn(twoBranches('', `NEXT: () => {}`, armedInB)), [
        ['b is never entered, so nothing arms top', 'nothing arms mine in a'],
      ])
    },
  ],
  [
    'a way into a state that could not be read leaves the state, and what is armed in it, unreported',
    () => {
      deepStrictEqual(findingsIn(entryFrom(`on: { GO: quiet }`)), [
        ['box.dead is never entered, so nothing arms keep in box'],
      ])
      // A handler that returns anything, one that is not one function, one that is one of two, a table of handlers
      // that is not written out, and what a read hears when its options are spread in: each may enter it, unread,
      // leaving the dead state unreported while honestly marking the graph incomplete with an uncertainty finding.
      const unread = (inOther: string): void => {
        const g = graphsIn(entryFrom(inOther))[0]!
        deepStrictEqual(dead(messages(g)), [], inOther)
        strictEqual(g.complete, false, inOther)
        ok(g.findings.length > 0, inOther)
      }
      unread(`on: { GO: (): any => undefined }`)
      unread(`on: { GO: anyHandler }`)
      unread(`on: { GO: twice }`)
      unread(`on: { GO: Math.random() > 0.5 ? () => {} : () => ({ at: 'box.dead' as const }) }`)
      unread(`on: anyHandler`)
      unread(`on: { ...({} as Record<string, () => { at: 'box.dead' }>) }`)
      unread(`on: { ['G' + 'O']: () => ({ at: 'box.dead' as const }) }`)
      unread(`internal: anyHandler`)
      unread(`on: { GO: either }`)
      unread(
        `loads: (load: any) => ({ far: load('svc', 'X', { from: [], ...({} as { done: () => { at: 'box.dead' } }) }) })`,
      )
      const startsAt = (initial: string): StateGraph =>
        graphsIn(`
declare const either: 'live' | 'dead'
declare const some: any
type Shape = { arms: { one: 'single'; two: 'single' }; states: { live: {}; dead: {} } }
export const begins = state<Shape, { type: 'GO' }>()({
  initial: ${initial},
  arms: ({ single }) => ({ one: single({ after: 100 }), two: single({ after: 100 }) }),
  states: {
    live: { on: { GO: (_, { arm }) => { arm('one') } } },
    dead: { on: { GO: (_, { arm }) => { arm('two') } } },
  },
})
`)[0]!
      deepStrictEqual(messages(startsAt(`'live'`)), ['dead is never entered, so nothing arms two'])
      strictEqual(startsAt(`'live'`).complete, true)
      deepStrictEqual(messages(startsAt('either')), [])
      strictEqual(startsAt('either').complete, true)
      const dynamicInit = startsAt('some')
      deepStrictEqual(dead(messages(dynamicInit)), [])
      strictEqual(dynamicInit.complete, false)
      deepStrictEqual(messages(dynamicInit), ['could not statically read initial'])
    },
  ],
  [
    'a move a handler makes is read from what it returns, where the type its return is given leaves it out',
    () => {
      // `dead` is entered by nothing but what is written at `top`, and `keep` is armed only there; nothing enters `gone`.
      // `has` is what its shape declares for what is written there, and `arms` its timer where that is not as here.
      const source = (top: string, has = '', arms = `({ single }) => ({ keep: single({ after: 100 }) })`): string => `
import { importedHides } from './handlers.ts'
declare const anyValue: any
declare const somewhere: string
declare const elsewhere: { data: { n: number }; at: string }
declare const flag: boolean
declare const maybe: { data: { n: number }; at: 'dead' } | undefined
type Data = { data: { n: number } }
type Net = { systems: { svc: { events: never; asks: { X: { args: {}; answer: void; progress: number } } } }; surfaces: {}; views: { docs: { all: { args: {}; result: string } } } }
type Shape = { data: { n: number }; arms: { keep: 'single' }; states: { live: {}; dead: {}; gone: {} }; ${has} }
type Asked = ${top.startsWith('answers') ? `{ GET: { args: {}; answer: { at: string } } }` : '{}'}
const going = { data: { n: 1 }, at: 'dead' as const }
const plain: Data = { data: { n: 2 } }
function declaredHides(): Data { return going }
function declaredStays(): Data { return { data: { n: 2 } } }
const workedOut = () => { if (flag) return going; return plain }
const saidConst = () => ({ data: { n: 1 }, at: 'dead' } as const)
const namedHides = (): Data => going
const againHides = namedHides
const GO = function (): Data { return going }
const namedAnywhere = (): Data => anyValue
async function later(): Promise<Data> { return going }
export const hides = forNet<Net>()<Shape, { type: 'GO' }, Asked>()({
  data: { n: 0 }, initial: 'live', arms: ${arms},
  ${top},
  states: { live: {}, dead: { on: { GO: (_, { arm }) => { arm('keep') } } }, gone: {} },
})
`
      const BESIDE = {
        'handlers.ts': `const going = { data: { n: 1 }, at: 'dead' as const }\nexport const importedHides = (): { data: { n: number } } => going\n`,
      }
      const read = (text: string, has?: string, arms?: string): StateGraph =>
        graphsIn(source(text, has, arms), BESIDE)[0]!
      const top = (text: string, has?: string, arms?: string): string[] => dead(messages(read(text, has, arms)))
      const hidden = (handler: string): string[] => top(`on: { GO: ${handler} }`)
      const gone = ['gone is never entered']
      const neither = ['dead is never entered, so nothing arms keep', 'gone is never entered']
      // The type says only that the data changes; the value also says where it goes, and it goes nowhere else.
      deepStrictEqual(hidden(`(): Data => going`), gone)
      deepStrictEqual(hidden(`(): Data => { if (Math.random() > 0.5) return { data: { n: 2 } }; return going }`), gone)
      deepStrictEqual(hidden(`function (): Data { return going }`), gone)
      deepStrictEqual(top(`on: { GO(): Data { return going } }`), gone)
      // So does a type worked out from two values, one of which is the other with a move: it is the one without.
      deepStrictEqual(hidden(`() => { if (flag) return going; return plain }`), gone)
      deepStrictEqual(hidden(`() => (flag ? going : plain)`), gone)
      deepStrictEqual(hidden(`() => (flag && going) || plain`), gone)
      deepStrictEqual(hidden(`() => (flag && plain) || going`), gone)
      deepStrictEqual(hidden(`() => (flag && (flag ? going : plain)) || plain`), gone)
      deepStrictEqual(hidden(`() => maybe ?? plain`), gone)
      deepStrictEqual(hidden(`() => (flag ? plain : undefined) ?? going`), gone)
      deepStrictEqual(hidden(`() => (void 0, flag ? plain : going)`), gone)
      // And a type the value is said to be.
      deepStrictEqual(hidden(`() => going as Data`), gone)
      deepStrictEqual(hidden(`() => going satisfies Data as Data`), gone)
      deepStrictEqual(hidden(`() => (going as Data)!`), gone)
      deepStrictEqual(hidden(`() => <Data>going`), gone)
      deepStrictEqual(hidden(`() => (flag ? going : plain) satisfies Data`), gone)
      deepStrictEqual(hidden(`(): Data => plain as typeof going`), gone)
      // And a type a name is given, where it names what the value was made as.
      deepStrictEqual(hidden(`() => { const held: Data = going; return held }`), gone)
      deepStrictEqual(
        hidden(`() => { const held: Data = flag ? going : plain; const again = held; return again }`),
        gone,
      )
      // One given itself, as code half written may be, is read to an end.
      deepStrictEqual(hidden(`() => { const held: Data = flag ? held : going; return held }`), gone)
      // A value that could be anything, or that goes to a state not known, may go anywhere.
      deepStrictEqual(hidden(`(): Data => anyValue`), [])
      deepStrictEqual(hidden(`(): Data => elsewhere`), [])
      // What a function kept inside it returns is not what it returns.
      deepStrictEqual(
        hidden(`(): Data => { const inner = (): unknown => going; void inner; return { data: { n: 2 } } }`),
        neither,
      )
      deepStrictEqual(
        hidden(`(): Data => { function inner(): unknown { return going } void inner; return { data: { n: 2 } } }`),
        neither,
      )
      // And one whose values go nowhere is still told so.
      deepStrictEqual(hidden(`(): Data => ({ data: { n: 2 } })`), neither)

      // A handler written elsewhere is read where it is written: a function declared, one kept under a name, the name
      // of that, one in another file. What it arms is not read, so `keep` may be armed, and is not said.
      for (const named of ['declaredHides', 'namedHides', '(namedHides)', 'againHides', 'importedHides'])
        deepStrictEqual(hidden(named), gone, named)
      deepStrictEqual(top(`on: { GO }`), gone)
      deepStrictEqual(hidden('workedOut'), gone)
      deepStrictEqual(hidden('saidConst'), gone)
      deepStrictEqual(hidden('namedAnywhere'), [])
      deepStrictEqual(hidden('declaredStays'), ['dead is never entered', 'gone is never entered'])

      // Wherever a handler is written, it is read so: what a state takes, answers, does and is told its work failed
      // with, what a call and a read come back to, what a view is heard with, and what a timer does when it expires.
      const armed = `on: { GO: (_, { arm }) => { arm('keep') } }`
      // Each is listed as a move under what it is, and what is written beside it and goes nowhere as changing data only.
      const [internal, calls] = [`internal: { type: 'IN' }`, `calls: { save: 'single' }`]
      const each: Array<{ text: string; on: string; stays?: string[]; has?: string; arms?: string }> = [
        { text: `internal: { IN: (): Data => going }`, on: 'IN', has: internal },
        { text: `internal: { IN: declaredHides }`, on: 'IN', has: internal },
        {
          text: `answers: { GET: (): ReturnType<typeof answered<{ at: string }, Data>> => answered({ at: 'gone' }, going) }`,
          on: 'GET (answering)',
        },
        { text: `run: (): Data => going`, on: '(its work ends)' },
        { text: `run: declaredHides`, on: '(its work ends)' },
        { text: `run: later, failed: () => {}`, on: '(its work ends)', stays: ['(its work fails)'] },
        { text: `run: async () => {}, failed: (): Data => going`, on: '(its work fails)' },
        { text: `run: async () => {}, failed: declaredHides`, on: '(its work fails)' },
        {
          text: `calls: ({ single }) => ({ save: single('svc', 'X', { done: (): Data => going }) })`,
          on: 'save (done)',
          has: calls,
        },
        {
          text: `calls: ({ single }) => ({ save: single('svc', 'X', { done: () => {}, progress: (): Data => going }) })`,
          on: 'save (progress)',
          stays: ['save (done)'],
          has: calls,
        },
        {
          text: `calls: ({ single }) => ({ save: single('svc', 'X', { done: declaredHides }) })`,
          on: 'save (done)',
          has: calls,
        },
        {
          text: `loads: (load) => ({ got: load('svc', 'X', { from: [], done: (): Data => going }) })`,
          on: 'got (done)',
        },
        {
          text: `loads: (load) => ({ got: load('svc', 'X', { from: [], done: () => {}, progress: namedHides }) })`,
          on: 'got (progress)',
          stays: ['got (done)'],
        },
        {
          text: `follows: (follow) => ({ docs: follow('docs', 'all', { from: [], updated: (): Data => going }) })`,
          on: 'docs (updated)',
        },
        {
          text: `follows: (follow) => ({ docs: follow('docs', 'all', { from: [], updated: declaredHides }) })`,
          on: 'docs (updated)',
        },
        {
          text: armed,
          on: 'keep (expired)',
          stays: ['GO'],
          arms: `({ single }) => ({ keep: single({ after: 100, expired: (): Data => going }) })`,
        },
        {
          text: armed,
          on: 'keep (expired)',
          stays: ['GO'],
          arms: `({ single }) => ({ keep: single({ after: 100, expired: declaredHides }) })`,
        },
      ]
      for (const { text, on, stays = [], has, arms } of each) {
        const graph = read(text, has, arms)
        deepStrictEqual(dead(messages(graph)), gone, `${text} ${arms ?? ''}`)
        deepStrictEqual(graph.moves, [{ from: 'anywhere', on, to: ['dead'] }], `${text} ${arms ?? ''}`)
        deepStrictEqual([...graph.stays].sort(), [...stays, 'GO in dead'].sort(), `${text} ${arms ?? ''}`)
      }
      // What an answer is, where it comes with no change, is not where the state goes.
      deepStrictEqual(top(`answers: { GET: (): { at: 'dead' } => ({ at: 'dead' }) }`), neither)

      // A function inside a handler, or handed to what a declaration is made with, is not a handler: what it returns,
      // and the type that is given, say nothing of where the state goes.
      for (const text of [
        `on: { GO: () => { void [1].map((x): { at: number } => ({ at: x })) } }`,
        `on: { GO: () => { void [1].map(function (x): { at: number } { return { at: x } }) } }`,
        `on: { GO: () => { void { made(): { at: string } { return { at: somewhere } } } } }`,
        `run: () => { void [1].map((x): { at: number } => ({ at: x })) }`,
        `listen: () => { const stop = [1].map((x): { at: number } => ({ at: x })); return (): void => { void stop } }`,
        `listen: (): (() => { at: string }) => () => ({ at: somewhere })`,
        `listen: () => Object.assign(() => {}, { at: somewhere })`,
        `loads: (load) => ({ got: load('svc', 'X', { from: [], args: (): { at: number } => ({ at: 1 }), done: () => {} }) })`,
        `follows: (follow) => ({ docs: follow('docs', 'all', { from: [], args: (): { at: number } => ({ at: 1 }), updated: () => {} }) })`,
      ])
        deepStrictEqual(top(text), neither, text)
      deepStrictEqual(
        top(
          `calls: ({ single }) => ({ save: single('svc', 'X', { args: (): { at: number } => ({ at: 1 }), done: () => {} }) })`,
          calls,
        ),
        neither,
      )
    },
  ],
  [
    'a move read from what a handler returns is listed with the moves, and the handler not among those that change data only',
    () => {
      const listed = (handler: string): StateGraph =>
        graphsIn(`
declare const anyValue: any
type Data = { data: { n: number } }
type Shape = { data: { n: number }; states: { live: {}; dead: {}; other: {} } }
const going = { data: { n: 1 }, at: 'dead' as const }
function declaredHides(): Data { return going }
export const hides = state<Shape, { type: 'FIRST' } | { type: 'GO' } | { type: 'LAST' }>()({
  data: { n: 0 }, initial: 'live',
  on: { FIRST: () => ({ at: 'live' }), GO: ${handler}, LAST: () => ({ at: 'other' }) },
  states: { live: {}, dead: { on: { GO: () => {} } }, other: {} },
})
`)[0]!
      const around = [
        { from: 'anywhere', on: 'FIRST', to: ['live'] },
        { from: 'anywhere', on: 'LAST', to: ['other'] },
      ]
      for (const handler of [`(): Data => going`, 'declaredHides']) {
        const graph = listed(handler)
        // Where its handler is written, among the others.
        deepStrictEqual(graph.moves, [around[0], { from: 'anywhere', on: 'GO', to: ['dead'] }, around[1]], handler)
        deepStrictEqual(graph.stays, ['GO in dead'], handler)
        ok(/\n +anywhere +GO +→ dead\n/.test(graph.text), graph.text)
      }
      // An event a state takes from others and from itself is listed for each, with where each goes.
      const both = graphsIn(`
type Data = { data: { n: number } }
type Shape = { data: { n: number }; internal: { type: 'GO' }; states: { live: {}; dead: {}; other: {} } }
const going = { data: { n: 1 }, at: 'dead' as const }
export const twice = state<Shape, { type: 'GO' }>()({
  data: { n: 0 }, initial: 'live',
  on: { GO: () => ({ at: 'other' }) },
  internal: { GO: (): Data => going },
  states: { live: {}, dead: {}, other: {} },
})
`)[0]!
      deepStrictEqual(both.moves, [
        { from: 'anywhere', on: 'GO', to: ['other'] },
        { from: 'anywhere', on: 'GO', to: ['dead'] },
      ])
      deepStrictEqual(both.findings, [])
      // One that goes nowhere changes data only, and one that may go anywhere is neither.
      deepStrictEqual(listed(`(): Data => ({ data: { n: 2 } })`).stays, ['GO', 'GO in dead'])
      deepStrictEqual(listed(`(): Data => ({ data: { n: 2 } })`).moves, around)
      deepStrictEqual(listed(`(): Data => anyValue`).stays, ['GO in dead'])
      deepStrictEqual(listed(`(): Data => anyValue`).moves, around)
    },
  ],
  [
    'a state that starts at itself is read to an end, and one live around another is still entered at what it starts at',
    () => {
      // A state named by nothing, which the state everything is in starts at.
      const empty = graphOf(`
const net = forNet()
export const named = net<{ states: { '': {}; a: {} } }>()({ initial: '', states: { '': {}, a: {} } })
`)
      strictEqual(empty.status, 0, empty.err)
      ok(empty.out.includes('findings: a is never entered\n'), empty.out)
      // Half written, with nothing yet where it starts.
      const halfWritten = graphOf(`
const net = forNet()
export const half = net<{ states: { a: {}; b: {} } }>()({ initial: '', states: { a: {}, b: {} } })
`)
      strictEqual(halfWritten.status, 0, halfWritten.err)
      ok(halfWritten.out.includes('states: a, b\n'), halfWritten.out)
      // `box` is first live as the state around `box.second`, and is entered itself after: `box.first` and what that starts at are entered then.
      const entered = (moves: string): string[] =>
        findingsIn(`
type Shape = { states: { idle: {}; box: { states: { first: { states: { deep: {}; never: {} } }; second: {} } } } }
export const nested = state<Shape, { type: 'GO' }>()({
  initial: 'idle',
  states: {
    idle: { on: { GO: () => (${moves}) } },
    box: { initial: 'first', states: { first: { initial: 'deep', states: { deep: {}, never: {} } }, second: {} } },
  },
})
`)[0]!
      deepStrictEqual(entered(`Math.random() > 0.5 ? { at: 'box.second' as const } : { at: 'box' as const }`), [
        'box.first.never is never entered',
      ])
      deepStrictEqual(entered(`Math.random() > 0.5 ? { at: 'box' as const } : { at: 'box.second' as const }`), [
        'box.first.never is never entered',
      ])
      deepStrictEqual(entered(`{ at: 'box.second' as const }`), [
        'box.first is never entered, so nothing enters box.first.deep, box.first.never',
      ])
    },
  ],
  [
    'a definition half written is read to an end, and a handler with no body yet is not read',
    () => {
      // `dead` is entered by nothing that is read, and `t` armed by nothing but what is written in `live`.
      const half = (top: string, inLive = ''): string[] =>
        dead(
          findingsIn(`
type Net = { systems: { svc: { events: never; asks: { X: { args: {}; answer: void; progress: number } } } }; surfaces: {}; views: { docs: { all: { args: {}; result: string } } } }
type Shape = { data: { n: number }; arms: { t: 'single' }; calls: { c: 'single' }; states: { live: {}; dead: {} } }
export const half = forNet<Net>()<Shape, { type: 'GO' }, { GET: { args: {}; answer: number } }>()({
  data: { n: 0 }, initial: 'live', ${top}
  states: { live: { ${inLive} }, dead: {} },
})
`)[0]!,
        )
      const [unentered, unarmed] = ['dead is never entered', 'nothing arms t']
      deepStrictEqual(half(''), [unentered, unarmed])
      // A handler declared and not yet written may come to arm any timer and go anywhere.
      for (const top of [
        `on: { GO(): void; },`,
        `internal: { GO(): void; },`,
        `answers: { GET(): number; },`,
        `run(): void;,`,
        `run() {}, failed(): void;,`,
        `loads: (load) => ({ got: load('svc', 'X', { from: [], done(): void; }) }),`,
        `calls: ({ single }) => ({ c: single('svc', 'X', { done() {}, progress(): void; }) }),`,
        `follows: (follow) => ({ docs: follow('docs', 'all', { from: [], updated(): void; }) }),`,
      ])
        deepStrictEqual(half(top), [], top)
      // What a `listen` returns is not where the state goes, written or not.
      deepStrictEqual(half(`listen(): void;,`), [unentered])
      // And the `expired` of a timer does so once the timer is armed, as one that is written does what it is written to.
      const armed = `on: { GO: (_, { arm }) => { arm('t') } }`
      deepStrictEqual(half(`arms: ({ single }) => ({ t: single({ after: 100, expired(): void; }) }),`), [
        unentered,
        unarmed,
      ])
      deepStrictEqual(half(`arms: ({ single }) => ({ t: single({ after: 100, expired(): void; }) }),`, armed), [])
      deepStrictEqual(half(`arms: ({ single }) => ({ t: single({ after: 100, expired() {} }) }),`, armed), [unentered])
      // What is left out where code is half written is read as far as it goes.
      for (const top of [
        `on: { GO: () => },`,
        `on: { GO: },`,
        `on: ,`,
        `on: { GO: function },`,
        `arms: ({ single }) => ({ t: single() }),`,
        `arms: function,`,
        `loads: (load) => ({ got: load() }),`,
        `on: { GO: (_, { arm, tell, child }) => { arm(); tell(); tell(child()) } },`,
      ]) {
        ok(Array.isArray(half(top)), top)
      }
      // The definition the crash was first seen in, as it is written and as one said to be anything, which is not read at all.
      const first = (said: string): string[][] =>
        findingsIn(
          `export const first = state<{ data: { n: number } }, { type: 'GO' }>()({ data: { n: 0 }, on: { GO(): { data: { n: number } }; } }${said})`,
        )
      deepStrictEqual(first(''), [['could not statically read GO']])
      deepStrictEqual(first(' as never'), [
        [
          'nothing takes GO',
          'definition is not an inline object literal; reaches, follows, loads, calls, and arms could not be scanned',
        ],
      ])
      // A promise that is no promise of anything is read as what it is.
      deepStrictEqual(
        findingsIn(`
class Promise { at = 'x' }
export const own = state<{ states: { a: {}; b: {} } }, { type: 'GO' }>()({ initial: 'a', on: { GO: (): Promise => new Promise() }, states: { a: {}, b: {} } })
`),
        [['dynamic move target in GO (at is string)']],
      )
      // A shape that holds itself is read once, and one that never comes to an end is read so far and no further.
      const [itself] = graphsIn(`
type Within = { states: { a: Within } }
export const itself = state<Within, never>()({ states: { a: {} } })
`)
      deepStrictEqual(itself!.states, ['a'])
      const [endless] = graphsIn(`
type Deeper<T> = { states: { a: Deeper<T[]> } }
export const endless = state<Deeper<1>, never>()({ states: { a: {} } })
`)
      strictEqual(endless!.states.length, 64)
      const [held] = graphsIn(`
type Deeper<T> = { states: { a: Deeper<T[]> } }
type Within = { states: { a: Within } }
declare const deeper: Deeper<1>
declare const within: Within
export const endless = state<Deeper<1>, never>()(deeper)
export const itself = state<Within, never>()(within)
`)
      strictEqual(held!.states.length, 64)
    },
  ],
  [
    'undefined written where a handler or a table goes is nothing written there',
    () => {
      // `dead` is entered by nothing, `t` is armed in `live` and `u` only in `dead`.
      const nothing = (top: string, expired = ''): string[] =>
        findingsIn(`
declare const flag: boolean
const quiet = (): void => {}
const absent = undefined
type Net = { systems: { svc: { events: never; asks: { X: { args: {}; answer: void; progress: number } } } }; surfaces: {}; views: { docs: { all: { args: {}; result: string } } } }
type Shape = { data: { n: number }; arms: { t: 'single'; u: 'single' }; calls: { c: 'single' }; states: { live: { arms: { v: 'single' } }; dead: {} } }
export const nothing = forNet<Net>()<Shape, { type: 'GO' } | { type: 'ARM' }, { GET: { args: {}; answer: number } }>()({
  data: { n: 0 }, initial: 'live',
  arms: ({ single }) => ({ t: single({ after: 100${expired} }), u: single({ after: 100 }) }),
  ${top}
  states: { live: { arms: ({ single }) => ({ v: single({ after: 100 }) }), on: { ARM: (_, { arm }) => { arm('t'); arm('v') } } }, dead: { on: { ARM: (_, { arm }) => { arm('u') } } } },
})
`)[0]!.filter((finding) => !finding.startsWith('nothing takes '))
      const found = ['dead is never entered, so nothing arms u']
      deepStrictEqual(nothing(''), found)
      for (const expired of [
        `, expired: undefined`,
        `, expired: void 0`,
        `, expired: (undefined)`,
        `, expired: absent`,
      ])
        deepStrictEqual(nothing('', expired), found, expired)
      for (const top of [
        `on: { GO: undefined },`,
        `internal: { GO: undefined },`,
        `answers: { GET: undefined },`,
        `on: undefined,`,
        `internal: undefined,`,
        `answers: (undefined),`,
        `run: undefined,`,
        `failed: undefined,`,
        `run: () => {}, failed: undefined,`,
        `listen: undefined,`,
        `calls: ({ single }) => ({ c: single('svc', 'X', { done: () => {}, progress: undefined }) }),`,
        `calls: ({ single }) => ({ c: single('svc', 'X', { done: undefined }) }),`,
        `loads: (load) => ({ got: load('svc', 'X', { from: [], done: () => {}, progress: undefined }) }),`,
        `follows: (follow) => ({ docs: follow('docs', 'all', { from: [], updated: undefined }) }),`,
        `calls: undefined,`,
        `loads: undefined,`,
        `follows: void 0,`,
      ])
        deepStrictEqual(nothing(top), found, top)
      // What only may be `undefined` may be a handler too, and is not read.
      deepStrictEqual(nothing(`on: { GO: flag ? undefined : quiet },`), ['could not statically read GO'])
      deepStrictEqual(nothing(`on: flag ? undefined : { GO: quiet },`), ['could not statically read on'])
      // A table of timers and the states inside, written so, hold nothing: no timer is hidden, and no note made.
      const tables = (
        inLive: string,
        states = `states: { live: { ${inLive} on: { ARM: (_, { arm }) => { arm('v') } } }, dead: { on: { ARM: (_, { arm }) => { arm('t') } } } }`,
      ): string[] =>
        findingsIn(`
type Shape = { arms: { t: 'single' }; states: { live: { arms: { v: 'single' } }; dead: {} } }
export const tables = state<Shape, { type: 'ARM' }>()({ initial: 'live', arms: ({ single }) => ({ t: single({ after: 1 }) }), ${states} })
`)[0]!
      deepStrictEqual(tables(`arms: ({ single }) => ({ v: single({ after: 1 }) }),`), [
        'dead is never entered, so nothing arms t',
      ])
      deepStrictEqual(tables(`arms: undefined,`), ['dead is never entered, so nothing arms t'])
      deepStrictEqual(tables('', `states: undefined`), [
        'nothing takes ARM',
        'dead is never entered',
        'nothing arms t',
        'nothing arms v in live',
      ])
    },
  ],
  [
    'the change an answer comes with, and a const kept in another file, are read as what they were given',
    () => {
      const index = join(root, 'src', 'index.ts').replaceAll('\\', '/')
      // `dead` is entered by nothing but what is written at `top`, and `keep` is armed only there; nothing enters `gone`.
      const source = (top: string): string => `
import { answered as lib, within } from '${index}'
import * as kit from '${index}'
import { answered as own } from './own.ts'
import * as whole from './consts.ts'
import { importedConst, importedAgain, importedPlain, importedLet, passedOn } from './consts.ts'
import { declaredConst, declaredGoing } from './declared'
declare const flag: boolean
declare const ambientData: Data
declare const ambientNumber: number
declare const ambientUnchanged: { answer: number; next: undefined }
declare const ambientChanged: { answer: number; next: Data }
type Data = { data: { n: number } }
type Shape = { data: { n: number }; arms: { keep: 'single' }; states: { live: {}; dead: {}; gone: {} } }
const going = { data: { n: 1 }, at: 'dead' as const }
const plain: Data = { data: { n: 2 } }
const heldConst: Data = going
const mine = (answer: number, next: Data) => ({ answer, next })
export const hides = state<Shape, { type: 'GO' }, { GET: { args: {}; answer: number } }>()({
  data: { n: 0 }, initial: 'live', arms: ({ single }) => ({ keep: single({ after: 100 }) }),
  ${top},
  states: { live: {}, dead: { on: { GO: (_, { arm }) => { arm('keep') } } }, gone: {} },
})
`
      const BESIDE = {
        'consts.ts': `type Data = { data: { n: number } }\nconst going = { data: { n: 1 }, at: 'dead' as const }\nexport const importedConst: Data = going\nexport const importedAgain = importedConst\nexport const importedPlain: Data = { data: { n: 2 } }\nexport let importedLet: Data = going\nexport { importedConst as passedOn }\n`,
        'declared.d.ts': `export declare const declaredConst: { data: { n: number } }\nexport declare const declaredGoing: { data: { n: number }; at: 'dead' }\n`,
        'own.ts': `export function answered<V, X>(answer: V, next: X): { answer: V; next: { data: { n: number } } } { void next; return { answer, next: { data: { n: 2 } } } }\n`,
      }
      const read = (top: string): StateGraph => graphsIn(source(top), BESIDE)[0]!
      const top = (text: string): string[] => dead(messages(read(text)))
      const gone = ['gone is never entered']
      const neither = ['dead is never entered, so nothing arms keep', 'gone is never entered']
      // The change is typed as what `answered` is given, which may say less than the value given does.
      for (const next of [
        `going`,
        `flag ? going : plain`,
        `going as Data`,
        `heldConst`,
        `(flag && plain) || going`,
        `importedConst`,
      ]) {
        const graph = read(`answers: { GET: () => answered(1, ${next}) }`)
        deepStrictEqual(dead(messages(graph)), gone, next)
        deepStrictEqual(graph.moves, [{ from: 'anywhere', on: 'GET (answering)', to: ['dead'] }], next)
      }
      deepStrictEqual(top(`answers: { GET: () => (flag ? 1 : answered(1, heldConst)) }`), gone)
      deepStrictEqual(top(`answers: { GET: () => lib(1, going as Data) }`), gone)
      deepStrictEqual(top(`answers: { GET: () => (answered)(1, going as Data) }`), gone)
      deepStrictEqual(top(`answers: { GET: () => kit.answered(1, going as Data) }`), gone)
      // A change that goes nowhere is still told so, and the answer itself is no change.
      deepStrictEqual(top(`answers: { GET: () => answered(1, plain) }`), neither)
      // One half written, with no change given yet, is read to an end: what it gives back is not known.
      deepStrictEqual(top(`answers: { GET: () => answered(1) }`), [])
      deepStrictEqual(top(`answers: { GET: () => answered(going as never, plain) }`), neither)
      // What anything else is given is not what it gives back: another function of that name, and another of this package.
      deepStrictEqual(top(`answers: { GET: () => mine(1, going as Data) }`), neither)
      deepStrictEqual(top(`answers: { GET: () => own(1, going as Data) }`), neither)
      deepStrictEqual(top(`answers: { GET: () => within(going, going as never) as never }`), neither)

      // A const of another file is what it was given there: under its own name, another, one it is passed on under, or the file's.
      for (const named of [
        'importedConst',
        'importedAgain',
        'passedOn',
        'whole.importedConst',
        '(whole.importedAgain)',
      ])
        deepStrictEqual(top(`on: { GO: () => ${named} }`), gone, named)
      deepStrictEqual(top(`on: { GO: () => importedPlain }`), neither)
      // A name of another file that is no const may be given another value since, and is read by its type.
      deepStrictEqual(top(`on: { GO: () => importedLet }`), neither)
      // One only declared goes where its type says it does, and anywhere where its type does not say.
      deepStrictEqual(top(`on: { GO: () => declaredGoing }`), gone)
      deepStrictEqual(top(`on: { GO: () => declaredConst }`), [])
      deepStrictEqual(top(`on: { GO: () => ambientData }`), [])
      deepStrictEqual(top(`on: { GO: () => (flag ? plain : ambientData) }`), [])
      // As an answer it may be one that comes with a change, unless its type is of no object or says there is no change.
      deepStrictEqual(top(`answers: { GET: () => ambientData as never }`), [])
      deepStrictEqual(top(`answers: { GET: () => ambientChanged as never }`), [])
      deepStrictEqual(top(`answers: { GET: () => ambientNumber }`), neither)
      deepStrictEqual(top(`answers: { GET: () => ambientUnchanged as never }`), neither)
      // A name a loop gives a value is read by its type, as any name that is no const of its own is.
      deepStrictEqual(top(`on: { GO: () => { for (const each of [plain]) return each; return plain } }`), neither)
    },
  ],
  [
    "what is written among timers and is no one timer's entry runs once one of them is armed, and not before",
    () => {
      // `v` is armed only by what is written in the table of `live`, which is not read as the entry of one timer.
      const among = (written: string, armed: 't' | ''): string[] =>
        dead(
          findingsIn(`
declare const flag: boolean
type Shape = { arms: { u: 'single' }; states: { live: { arms: { t: 'single'; v: 'single' } }; beside: { arms: { side: 'single' } }; far: {} } }
export const timed = state<Shape, { type: 'GO' } | { type: 'NEXT' }>()({
  initial: 'live',
  arms: ({ single }) => ({ u: single({ after: 100 }) }),
  states: {
    live: { ${written}, on: { GO: (_, { arm }) => { ${armed && `arm('${armed}')`} }, NEXT: () => ({ at: 'beside' }) } },
    beside: { arms: ({ single }) => ({ side: single({ after: 100 }) }) },
    far: {},
  },
})
`)[0]!,
        )
      const [U, T, V, S, far] = [
        'nothing arms u',
        'nothing arms t in live',
        'nothing arms v in live',
        'nothing arms side in beside',
        'far is never entered',
      ]
      const armsV = `single({ after: 100, expired: ({ arm }) => { arm('v') } })`
      for (const written of [
        `arms: ({ single }) => { return { t: ${armsV}, v: single({ after: 100 }) } }`,
        `arms: function ({ single }) { return { t: ${armsV}, v: single({ after: 100 }) } }`,
        `arms({ single }) { return { t: ${armsV}, v: single({ after: 100 }) } }`,
        `arms: flag ? ({ single }) => ({ t: ${armsV}, v: single({ after: 100 }) }) : ({ single }) => ({ t: single({ after: 100 }), v: single({ after: 100 }) })`,
        `arms: ({ single }) => ({ ...{ t: ${armsV} }, v: single({ after: 100 }) })`,
        `arms: ({ single }) => ({ [String(flag)]: ${armsV}, t: single({ after: 100 }), v: single({ after: 100 }) })`,
      ]) {
        deepStrictEqual(among(written, ''), [far, U, T, V, S], written)
        // Once one is armed, each `expired` there is unread, and may arm the rest and go anywhere.
        deepStrictEqual(among(written, 't'), [S], written)
      }
      // Where the entry is read, what it arms is said by its timer.
      deepStrictEqual(among(`arms: ({ single }) => ({ t: ${armsV}, v: single({ after: 100 }) })`, ''), [
        far,
        U,
        'nothing arms t in live, so nothing arms v in live',
        S,
      ])
      // An entry under a name the state does not declare is the entry of no timer of its own: it is held to the state.
      deepStrictEqual(
        among(
          `arms: ({ single }) => ({ t: single({ after: 100 }), v: single({ after: 100 }), x: flag ? single({ after: 100, expired: ({ arm }) => { arm('u') } }) : single({ after: 100 }) })`,
          '',
        ),
        [far, T, V, S],
      )
      // In a state that declares no timer there is none to wait for: it is held to run while the state is the case.
      const none = (inLive: string): string[] =>
        findingsIn(`
import type { EventScope, Net } from '${join(root, 'src', 'index.ts').replaceAll('\\', '/')}'
type Shape = { arms: { u: 'single' }; states: { live: {}; gone: { arms: { w: 'single' } } } }
export const none = state<Shape, never>()({
  initial: 'live',
  arms: ({ single }) => ({ u: single({ after: 100 }) }),
  states: { live: { ${inLive} }, gone: { arms: ({ single }) => { return { w: single({ after: 100 }) } } } },
})
`)[0]!
      deepStrictEqual(none(''), ['gone is never entered', 'nothing arms u', 'could not statically read arms in gone'])
      deepStrictEqual(
        none(
          `arms: ({ single }: any) => { return { x: single({ after: 100, expired: ({ arm }: EventScope<Shape, '', never, Net>) => { arm('u') } }) } }`,
        ),
        ['gone is never entered', 'could not statically read arms in live', 'could not statically read arms in gone'],
      )
    },
  ],
  [
    'a handler whose moves are not known is not said to change data only, and each function a handler may be is listed',
    () => {
      const listed = (top: string): StateGraph =>
        graphsIn(`
declare const flag: boolean
declare const anyValue: any
declare function ambient(): void
const anyHandler: any = () => {}
const typedVoid: () => void = () => ({ at: 'dead' })
const goes = () => ({ at: 'dead' as const })
const stays = () => ({ at: 'live' as const })
type Net = { systems: { svc: { events: never; asks: { X: { args: {}; answer: void; progress: number } } } }; surfaces: {}; views: { docs: { all: { args: {}; result: string } } } }
type Shape = { data: { n: number }; internal: { type: 'IN' }; arms: { t: 'each'; s: 'single' }; calls: { c: 'many'; d: 'each'; e: 'single' }; states: { live: {}; dead: {} } }
export const listed = forNet<Net>()<Shape, { type: 'GO' } | { type: 'B' }>()({
  data: { n: 0 }, initial: 'live',
  ${top},
  states: { live: {}, dead: {} },
})
`)[0]!
      // One that returns anything, or is written so that where it goes is unread, may go anywhere.
      for (const handler of [
        `(): any => undefined`,
        `(): any => anyValue`,
        `anyHandler`,
        `typedVoid`,
        `flag ? () => {} : () => {}`,
        `ambient`,
      ]) {
        deepStrictEqual(listed(`on: { GO: ${handler}, B: () => {} }`).stays, ['B'], handler)
      }
      deepStrictEqual(listed(`internal: { IN: typedVoid }`).stays, [])
      deepStrictEqual(listed(`internal: { IN: () => {} }`).stays, ['IN'])
      deepStrictEqual(listed(`run: (): any => undefined`).stays, [])
      deepStrictEqual(listed(`run: () => {}, failed: (): any => undefined`).stays, [])
      deepStrictEqual(listed(`run: () => {}, failed: () => {}`).stays, ['(its work fails)'])
      // What a call, a read and a view hear with, where it may be `undefined` or either of two functions.
      for (const [text, on, beside] of [
        [
          `calls: ({ single }) => ({ e: single('svc', 'X', { done: () => {}, progress: flag ? goes : undefined }) })`,
          'e (progress)',
          ['e (done)'],
        ],
        [`calls: ({ single }) => ({ e: single('svc', 'X', { done: flag ? goes : undefined }) })`, 'e (done)', []],
        [
          `loads: (load) => ({ got: load('svc', 'X', { from: [], done: () => {}, progress: flag ? goes : undefined }) })`,
          'got (progress)',
          ['got (done)'],
        ],
        [
          `follows: (follow) => ({ docs: follow('docs', 'all', { from: [], updated: flag ? goes : undefined }) })`,
          'docs (updated)',
          [],
        ],
      ] as const) {
        const graph = listed(text)
        deepStrictEqual(graph.moves, [{ from: 'anywhere', on, to: ['dead'] }], text)
        deepStrictEqual(graph.stays, beside, text)
      }
      deepStrictEqual(
        listed(`calls: ({ single }) => ({ e: single('svc', 'X', { done: flag ? goes : stays }) })`).moves,
        [{ from: 'anywhere', on: 'e (done)', to: ['dead', 'live'] }],
      )
      // What a table is handed is told by the name it has there, however the table takes it and calls it.
      const made = [
        'calls   c: svc X, many at once',
        'calls   d: svc X, for each key it is told',
        'calls   e: svc X, one at a time',
        'arms    t: 100ms, for each key it is told',
        'arms    s: 100ms, one at a time',
      ]
      for (const text of [
        `arms: ({ each, single }) => ({ t: each({ after: 100 }), s: single({ after: 100 }) }), calls: ({ many, each, single }) => ({ c: many('svc', 'X', { done: () => {} }), d: each('svc', 'X', { done: () => {} }), e: single('svc', 'X', { done: () => {} }) })`,
        `arms: (h) => ({ t: h.each({ after: 100 }), s: h.single({ after: 100 }) }), calls: (h) => ({ c: h.many('svc', 'X', { done: () => {} }), d: (h.each)('svc', 'X', { done: () => {} }), e: h.single('svc', 'X', { done: () => {} }) })`,
        `arms: ({ each: single, single: each }) => ({ t: single({ after: 100 }), s: each({ after: 100 }) }), calls: ({ many: m, each: e, single: s }) => ({ c: m('svc', 'X', { done: () => {} }), d: (e)('svc', 'X', { done: () => {} }), e: s('svc', 'X', { done: () => {} }) })`,
      ]) {
        const { text: printed } = listed(text)
        deepStrictEqual(
          printed
            .split('\n')
            .map((line) => line.trim())
            .filter((line) => line.startsWith('calls ') || line.startsWith('arms ')),
          made,
          text,
        )
      }
    },
  ],
  [
    "a read or a write of the state's own work is listed as that",
    () => {
      const [graph] = graphsIn(`
declare const read: (id: string) => Promise<string>
export const s = state<{ data: { id: string; ids: string[] }; calls: { save: 'single' } }>()({
  data: { id: '', ids: [] },
  loads: (load) => ({ one: load({ from: ['id'], args: ({ id }) => id, work: read, done: () => {} }), each: load({ each: 'ids', args: (key) => key, work: read, done: () => {} }) }),
  calls: ({ single }) => ({ save: single({ work: () => 1, done: () => {} }) }),
})`)
      deepStrictEqual(
        [graph!.loads, graph!.calls, graph!.findings],
        [
          ['one: its own work, from id', 'each: its own work, one for each key of ids'],
          ['save: its own work, one at a time'],
          [],
        ],
      )
    },
  ],
  [
    'each finding carries its 1-based file, line, and column',
    () => {
      const work = mkdtempSync(join(tmpdir(), 'apack-graph-locations-'))
      try {
        const stateIndex = join(root, 'src', 'index.ts').replaceAll('\\', '/')
        const file = join(work, 'located.ts')
        writeFileSync(
          file,
          [
            `import { state } from '${stateIndex}'`,
            `declare const dynTarget: string`,
            `declare const anyAt: any`,
            `const extra = {}`,
            `export const located = state<`,
            `  { arms: { unused: 'single' }; states: { live: {}; orphan: {} } },`,
            `  { type: 'GO' } | { type: 'UNHANDLED' }`,
            `>()({`,
            `  initial: 'live',`,
            `  arms: ({ single }) => ({`,
            `    unused: single({ after: 100 }),`,
            `  }),`,
            `  on: {`,
            `    GO: (_, { tell }) => { tell(dynTarget, { type: 'X' }) },`,
            `  },`,
            `  states: {`,
            `    live: {},`,
            `    orphan: {},`,
            `  },`,
            `})`,
            `export const dyn = state<{ states: { live: {}; orphan: {} } }, { type: 'GO' }>()({`,
            `  initial: 'live',`,
            `  ...extra,`,
            `  on: {`,
            `    GO: () => ({ at: anyAt }),`,
            `  },`,
            `  states: { live: {}, orphan: {} },`,
            `})`,
            `declare const client: { all(): Promise<string[]> }`,
            `declare const stream: AsyncIterable<string>`,
            `const note = (_: string): void => {}`,
            `export const waits = state<{ states: { a: {} } }>()({`,
            `  initial: 'a',`,
            `  states: {`,
            `    a: {`,
            `      async run({ outside }) {`,
            `        await client.all()`,
            `        note('after-await')`,
            `        for await (const item of stream) { note(item) }`,
            `        try { await outside(() => client.all()) }`,
            `        catch { note('swallowed') }`,
            `      },`,
            `      failed: () => {},`,
            `    },`,
            `  },`,
            `})`,
          ].join('\n'),
        )
        const graphs = analyseGraphs([file], { tsconfig: join(root, 'tsconfig.json') }).get(file) ?? []
        strictEqual(graphs.length, 3, formatGraphs(graphs))
        const [first, second, third] = graphs
        deepStrictEqual(first!.findings, [
          { kind: 'defect', message: 'nothing takes UNHANDLED', file, line: 5, column: 24 },
          { kind: 'defect', message: 'orphan is never entered', file, line: 18, column: 5 },
          { kind: 'defect', message: 'nothing arms unused', file, line: 11, column: 5 },
          { kind: 'uncertain', message: 'dynamic target in tell dynTarget', file, line: 14, column: 28 },
        ])
        deepStrictEqual(second!.findings, [
          { kind: 'uncertain', message: 'dynamic move target in GO (at is any)', file, line: 25, column: 5 },
          {
            kind: 'uncertain',
            message: 'spread in definition could not be statically read',
            file,
            line: 23,
            column: 3,
          },
        ])
        deepStrictEqual(third!.findings, [
          {
            kind: 'defect',
            message: `work in a awaits client.all() outside its scope, and goes on to note('after-await'): wait for it with outside((signal) => ...)`,
            file,
            line: 37,
            column: 9,
          },
          {
            kind: 'defect',
            message: `work in a awaits stream outside its scope, and goes on to note(item): wait for it with outside((signal) => ...)`,
            file,
            line: 39,
            column: 9,
          },
          {
            kind: 'defect',
            message: `work in a catches what a wait of its scope ends with, Cancelled among it, and goes on to note('swallowed'): rethrow a Cancelled`,
            file,
            line: 41,
            column: 9,
          },
        ])
      } finally {
        rmSync(work, { recursive: true, force: true })
      }
    },
  ],
  [
    'scope-owned waits (outside, sleep, combinators, and non-swallowing chains) report no unguarded-wait finding',
    () => {
      for (const owned of [
        `await outside((s) => client.find('x', s))`,
        `await outside((s) => client.find('x', s), { defer: () => {} })`,
        `await outside((s) => client.find('x', s), { onExit: () => {} })`,
        `await outside((s) => client.find('x', s), { onCancel: () => {} })`,
        `await scope.outside(() => client.find('x'))`,
        `await sleep(10)`,
        `await (outside(() => client.all()) as Promise<string[]>)`,
        `const found = outside(() => client.find('x')); await found`,
        `await Promise.all([outside(() => client.find('x')), sleep(10)])`,
        `await Promise.race([outside(() => client.find('x')), outside(() => client.find('y'))])`,
        `await (signal.aborted ? sleep(1) : outside(() => client.find('x')))`,
        `await outside(() => client.find('x')).then((found) => { void found })`,
        `await outside(() => client.find('x')).finally(() => {})`,
        `const { outside: wait } = scope; await wait(() => client.find('x'))`,
        `await outside(() => client.find('x')).then(String)`,
        `await outside(() => client.find('x')).then(String, undefined)`,
        `await outside(() => client.find('x')).catch((e) => { if (e instanceof Cancelled) throw e; return 'none' })`,
        `await outside(() => client.find('x')).then(String, (e) => { if (e instanceof Cancelled) throw e; return 'none' })`,
        `await outside(() => client.find('x')).then(() => sleep(10))`,
        `await outside(() => client.find('x')).then((id) => outside(() => client.find(id)))`,
        `await outside(() => client.find('x')).finally(() => sleep(10))`,
        `await outside(() => client.find('x')).catch((e) => Promise.reject(e))`,
        `await outside(() => client.find('x')).catch((e) => { if (e instanceof Cancelled) return Promise.reject(e); return 'none' })`,
        `await outside(() => client.find('x')).catch((e) => { if (e instanceof Cancelled) throw e; return outside(() => client.find('y')) })`,
        `await Promise.any([outside(() => client.find('x')), sleep(10)])`,
        `await Promise.any([outside(() => client.find('x')), sleep(10)]).catch((e) => { if (signal.aborted) throw e; return 'none' })`,
        `const p = outside(() => client.find('x')); await Promise.all([p, p.then(String)])`,
        `await (async (by: typeof scope): Promise<void> => { await by.sleep(1) })(scope)`,
        `await ((wait: typeof outside): Promise<string> => wait(() => client.find('x')))(outside)`,
      ])
        deepStrictEqual(inWork(`${owned}; note('after')`), [], owned)
    },
  ],
  [
    'combinators or handlers swallowing Cancelled on a scope wait report rethrow-Cancelled, while external combinators suggest outside()',
    () => {
      for (const swallowed of [
        `outside(() => client.find('x')).catch(() => 'none')`,
        `outside(() => client.find('x')).catch((e) => { if (seen) return 'none'; throw e })`,
        `outside(() => client.find('x')).then(undefined, String)`,
        `Promise.allSettled([outside(() => client.find('x'))])`,
        `Promise.any([outside(() => client.find('x')), sleep(10)]).catch((e) => { if (e instanceof Cancelled) throw e; return 'none' })`,
      ])
        deepStrictEqual(inWork(`await ${swallowed}; note('after')`), [caught(`note('after')`)], swallowed)
      for (const external of [`Promise.all([])`, `Promise.race([client.find('x'), sleep(10)])`])
        deepStrictEqual(inWork(`await ${external}; note('after')`), [goesOn(external, `note('after')`)], external)
      deepStrictEqual(
        inWork(
          `await outside(() => client.find('x')).catch((e) => { if (e instanceof Cancelled) throw e; return client.find('y') }); note('after')`,
        ),
        [goesOn(`outside(() => client.find('x')).catch((e) => { if (e instan…`, `note('after')`)],
      )
    },
  ],
  [
    'external awaits followed by irreversible effects report the awaited expression and first effect, including loops and long lines',
    () => {
      const expected: Array<[string, string[]]> = [
        [`await client.find('x', signal); note('found')`, [goesOn(`client.find('x', signal)`, `note('found')`)]],
        [`note(await client.find('x'))`, [goesOn(`client.find('x')`, `note(await client.find('x'))`)]],
        [`seen = await client.find('x')`, [goesOn(`client.find('x')`, `seen = await client.find('x')`)]],
        [`await client.all(); void note('a'); note('b')`, [goesOn('client.all()', `note('a')`)]],
        [`await Promise.resolve(); if (seen) { note('later') }`, [goesOn('Promise.resolve()', `note('later')`)]],
        [`if (await client.find('x')) return; note('y')`, [goesOn(`client.find('x')`, `note('y')`)]],
        [`const found = client.find('x'); await found; note('y')`, [goesOn('found', `note('y')`)]],
        [`let found = outside(() => client.find('x')); await found; note('y')`, [goesOn('found', `note('y')`)]],
        [
          `await Promise.all([outside(() => client.find('x')), client.all()]); note('y')`,
          [goesOn(`Promise.all([outside(() => client.find('x')), client.all()])`, `note('y')`)],
        ],
        [
          `await outside(() => client.find('x')).then((x) => client.find(x)); note('y')`,
          [goesOn(`outside(() => client.find('x')).then((x) => client.find(x))`, `note('y')`)],
        ],
        [
          `await outside(() => client.find('x')).then(async (x) => { void x }); note('y')`,
          [goesOn(`outside(() => client.find('x')).then(async (x) => { void x …`, `note('y')`)],
        ],
        [
          `const again = (x: string): Promise<string> => client.find(x); await outside(() => client.find('x')).then(again); note('y')`,
          [goesOn(`outside(() => client.find('x')).then(again)`, `note('y')`)],
        ],
        [
          `const loose: any = String; await outside(() => client.find('x')).then(loose); note('y')`,
          [goesOn(`outside(() => client.find('x')).then(loose)`, `note('y')`)],
        ],
        [`await client.all(); await client.find('y')`, [goesOn('client.all()', `client.find('y')`)]],
        [
          `await client.all(); note('a'); await client.find('y'); note('b')`,
          [goesOn('client.all()', `note('a')`), goesOn(`client.find('y')`, `note('b')`)],
        ],
        [`for (const id of ['x', 'y']) { note(id); await client.find(id) }`, [goesOn('client.find(id)', 'note(id)')]],
        [
          `await client.find(\n  'a name that is long enough that all of it would not fit on the line it is said on'); note('y')`,
          [goesOn(`client.find( 'a name that is long enough that all of it wou…`, `note('y')`)],
        ],
      ]
      for (const [body, findings] of expected) deepStrictEqual(inWork(body), findings, body)
    },
  ],
  [
    'harmless post-await code (local writes, scope cleanup, or return) and aborted/scope-wait guards report no finding',
    () => {
      for (const harmless of [
        `await client.all()`,
        `void await client.all()`,
        `(await client.all())`,
        `await client.all() as string[]`,
        `const found = await client.find('x'); void found`,
        `const count = (await client.all()).map(String).length; void count`,
        `await client.all(); onExit(() => {})`,
        `await client.all(); scope.onExit(() => {})`,
        `await client.all(); defer(() => {})`,
        `await client.all(); scope.defer(() => {})`,
        `let own = ''; own = await client.find('x'); void own`,
        `let count = 0; await client.all(); count++; void count`,
        `const own: { found?: string } = { found: '' }; await client.all(); delete own.found`,
        `const own = { found: '' }; own.found = await client.find('x')`,
        `if (seen) { await client.all(); return } note('other way')`,
        `for (const id of ['x', 'y']) { note(id); await client.find(id); break }`,
      ])
        deepStrictEqual(inWork(harmless), [], harmless)
      for (const guarded of [
        `await client.all(); if (signal.aborted) return; note('y')`,
        `await client.all(); if (scope.signal.aborted) { throw new Error('left') } note('y')`,
        `await client.all(); signal.throwIfAborted(); note('y')`,
        `await client.all(); await sleep(1); note('y')`,
        `await client.all(); note(await outside(() => client.find('x')))`,
        `await client.all(); if (await outside(() => client.find('x'))) note('y')`,
        `for (const id of ['x', 'y']) { await sleep(1); note(id); await client.find(id) }`,
        `await client.all(); if (!signal.aborted) note('y')`,
        `await client.all(); if (signal.aborted) return; else note('y')`,
        `const tell = (to: (release: () => void) => void): void => { to(() => {}) }; await client.all(); tell(onExit)`,
        `const tell = (to: { onExit(release: () => void): void }): void => { to.onExit(() => {}) }; await client.all(); tell(scope)`,
      ])
        deepStrictEqual(inWork(guarded), [], guarded)
    },
  ],
  [
    'partial guards, inverted guards, short-circuited waits, and passing read-only scope members still report findings',
    () => {
      const cases: Array<[string, string]> = [
        [`await client.all(); if (seen) return; note('y')`, `note('y')`],
        [`await client.all(); if (signal.aborted) { void seen } note('y')`, `note('y')`],
        [`await client.all(); if (!signal.aborted) { void seen } note('y')`, `note('y')`],
        [`const save = (_: unknown): void => {}; await client.all(); save(signal)`, 'save(signal)'],
        [`const save = (_: unknown): void => {}; await client.all(); save(scope.signal)`, 'save(scope.signal)'],
        [`const save = (_: unknown): void => {}; await client.all(); save(scope.data)`, 'save(scope.data)'],
        [`const save = (_: unknown): void => {}; await client.all(); save(scope.now)`, 'save(scope.now)'],
        [`const save = (_: unknown): void => {}; await client.all(); save(scope.snapshot)`, 'save(scope.snapshot)'],
        [`await client.all(); if (!signal.aborted) return; note('y')`, `note('y')`],
        [`await client.all(); if (/* aborted */ seen) return; note('y')`, `note('y')`],
        [`await client.all(); if (seen && await sleep(1)) return; note('y')`, `note('y')`],
        [`await client.all(); seen ? await sleep(1) : undefined; note('y')`, `note('y')`],
      ]
      for (const [body, target] of cases) deepStrictEqual(inWork(body), [goesOn('client.all()', target)], body)
    },
  ],
  [
    'controlling-expression awaits, for-await, switch, try/catch, Promise.any, and mutations after await are reported accurately',
    () => {
      const expected: Array<[string, string[]]> = [
        [`if (await client.find('x')) { note('y') }`, [goesOn(`client.find('x')`, `note('y')`)]],
        [`for (const x of await client.all()) { note(x) }`, [goesOn('client.all()', 'note(x)')]],
        [`while (await client.find('x')) { note('y') }`, [goesOn(`client.find('x')`, `note('y')`)]],
        [`switch (await client.find('x')) { case 'a': note('y'); break }`, [goesOn(`client.find('x')`, `note('y')`)]],
        [`try { await client.find('x') } catch { note('err') }`, [goesOn(`client.find('x')`, `note('err')`)]],
        [`await client.all(); switch (seen) { case 'a': note('y'); break }`, [goesOn('client.all()', `note('y')`)]],
        [`await client.all(); const next = await client.find('y'); void next`, []],
        [
          `await client.all(); const next = await client.find('y'); note(next)`,
          [goesOn('client.all()', 'note(next)'), goesOn(`client.find('y')`, 'note(next)')],
        ],
        [
          `try { await Promise.any([outside(() => client.find('x')), sleep(10)]) } catch (e) { if (e instanceof Cancelled) throw e; note('err') }`,
          [
            `work in a catches what Promise.any over its scope ends with (AggregateError, not Cancelled), and goes on to note('err'): check signal.aborted or rethrow`,
          ],
        ],
        [
          `try { await Promise.any([outside(() => client.find('x')), sleep(10)]) } catch { if (signal.aborted) return; note('err') }`,
          [],
        ],
        [`let n = 0; void n; await client.all(); seen = 'a'`, [goesOn('client.all()', `seen = 'a'`)]],
        [`await client.all(); delete ext.k`, [goesOn('client.all()', 'delete ext.k')]],
        [`await client.all(); ext.n++`, [goesOn('client.all()', 'ext.n++')]],
        [
          `declare const stream: AsyncIterable<string>; for await (const item of stream) { note(item) }`,
          [goesOn('stream', 'note(item)')],
        ],
        [
          `declare const stream: AsyncIterable<string>; for await (const item of stream) { if (signal.aborted) return; note(item) } note('done')`,
          [goesOn('stream', `note('done')`)],
        ],
        [
          `declare const stream: AsyncIterable<string>; for await (const item of stream) { if (signal.aborted) return; note(item) } if (signal.aborted) return; note('done')`,
          [],
        ],
      ]
      for (const [body, findings] of expected) deepStrictEqual(inWork(body), findings, body)
    },
  ],
  [
    'try/catch around scope waits distinguishes rethrown Cancelled, finally cleanup, and nested async functions',
    () => {
      deepStrictEqual(
        inWork(`try { await outside(() => client.find('x')) } finally { await client.all(); note('ended') }`),
        [],
      )
      deepStrictEqual(inWork(`try { await client.all() } finally { note('ended') }`), [])
      deepStrictEqual(
        inWork(
          `const later = async (): Promise<void> => { await client.all(); note('y') }; void later; await sleep(1)`,
        ),
        [],
      )
      deepStrictEqual(inWork(`try { await outside(() => client.find('x')) } catch { /* Cancelled */ note('err') }`), [
        caught(`note('err')`),
      ])
      deepStrictEqual(
        inWork(
          `try { await outside(() => client.find('x')) } catch (err) { if (!(err instanceof Cancelled)) note('err') } note('after')`,
        ),
        [caught(`note('after')`)],
      )
      deepStrictEqual(inWork(`try { await outside(() => client.find('x')) } catch { note('failed') }`), [
        caught(`note('failed')`),
      ])
      deepStrictEqual(inWork(`try { await outside(() => client.find('x')) } catch {} note('after')`), [
        caught(`note('after')`),
      ])
      deepStrictEqual(
        inWork(
          `for (const id of ['x']) { try { void (await outside(() => client.find(id))) } catch (error) { note(String(error)) } }`,
        ),
        [caught('note(String(error))')],
      )
      for (const told of [
        `try { await outside(() => client.find('x')) } catch {}`,
        `try { await outside(() => client.find('x')) } catch (error) { note('failed'); throw error }`,
        `try { await outside(() => client.find('x')) } catch { return }`,
        `try { await outside(() => client.find('x')) } catch (error) { if (signal.aborted) return; note(String(error)) }`,
        `try { await outside(() => client.find('x')) } catch (error) { if (error instanceof Cancelled) throw error; note(String(error)) }`,
        `try { void seen } catch { note('failed') }`,
        `try { const later = async (): Promise<void> => { await outside(() => client.all()) }; void later } catch { note('failed') }`,
      ])
        deepStrictEqual(inWork(told), [], told)
    },
  ],
  [
    'unguarded-wait checks handle renamed Cancelled imports, non-scope sleep imports, root run, named run, and skip answers',
    () => {
      const idx = join(root, 'src', 'index.ts').replaceAll('\\', '/')
      deepStrictEqual(
        findingsIn(`
declare const client: { find(id: string): Promise<string> }
const note = (text: string): void => { void text }
export const s = state<{}>()({ run: async () => note(await client.find('x')), failed: () => {} })`)[0],
        [
          `work awaits client.find('x') outside its scope, and goes on to note(await client.find('x')): wait for it with outside((signal) => ...)`,
        ],
      )
      deepStrictEqual(
        findingsIn(`
import { Cancelled as C } from '${idx}'
declare const client: { find(id: string): Promise<string> }
const note = (text: string): void => { void text }
export const s = state<{ states: { a: {} } }>()({
  initial: 'a',
  states: { a: { async run({ outside }) { try { await outside(() => client.find('x')) } catch (err) { if (err instanceof C) throw err; note('err') } }, failed: () => {} } },
})`)[0],
        [],
      )
      deepStrictEqual(
        findingsIn(`
import { system as sleep } from '${idx}'
const note = (text: string): void => { void text }
export const s = state<{ states: { a: {} } }>()({
  initial: 'a',
  states: { a: { async run() { await (sleep as unknown as (ms: number) => Promise<void>)(10); note('after') }, failed: () => {} } },
})`)[0],
        [
          `work in a awaits (sleep as unknown as (ms: number) => Promise<void>)(10) outside its scope, and goes on to note('after'): wait for it with outside((signal) => ...)`,
        ],
      )
      deepStrictEqual(
        findingsIn(`
declare const client: { all(): Promise<string[]> }
const note = (text: string): void => { void text }
type Asks = { LIST: { args: {}; answer: string[] } }
export const s = state<{}, never, Asks>()({ answers: { LIST: async () => { const all = await client.all(); note('listed'); return all } } })`)[0],
        [],
      )
      deepStrictEqual(
        findingsIn(`
declare const client: { all(): Promise<string[]> }
const note = (text: string): void => { void text }
const working = async (): Promise<void> => { await client.all(); note('y') }
export const s = state<{}>()({ run: working, failed: () => {} })`)[0],
        [
          `work awaits client.all() outside its scope, and goes on to note('y'): wait for it with outside((signal) => ...)`,
        ],
      )
    },
  ],
  [
    'returned local let tracks closure reassignments without losing dead-state precision',
    () => {
      const closureLet = readLetGraph(
        `let next: { at: 'a' } | { at: 'b' } = { at: 'a' }; const flip = () => { next = { at: 'b' } }; flip(); return next`,
      )
      deepStrictEqual(closureLet.moves, [{ from: 'anywhere', on: 'GO', to: ['a', 'b'] }])
      deepStrictEqual(dead(messages(closureLet)), ['c is never entered'])

      const narrowClosure = readLetGraph(
        `let next: Data = { data: { n: 0 } }; const flip = () => { next = toB }; flip(); return next`,
      )
      deepStrictEqual(narrowClosure.moves, [{ from: 'anywhere', on: 'GO', to: ['b'] }])
      deepStrictEqual(dead(messages(narrowClosure)), ['c is never entered'])

      const unusedMember = readLetGraph(`let next: { at: 'a' } | { at: 'b' } = { at: 'a' }; return next`)
      deepStrictEqual(unusedMember.moves, [{ from: 'anywhere', on: 'GO', to: ['a'] }])
      deepStrictEqual(dead(messages(unusedMember)), ['b is never entered', 'c is never entered'])
    },
  ],
  [
    'outer let uses its declared type and local let tracks destructuring, for-of, destructured declarations, and inner helpers',
    () => {
      const outerLet = readLetGraph(
        `shared = { at: 'a' }; mutate(); return shared`,
        `let shared: { at: 'a' } | { at: 'b' } = { at: 'a' }; const mutate = () => { shared = { at: 'b' } }`,
      )
      deepStrictEqual(outerLet.moves, [{ from: 'anywhere', on: 'GO', to: ['a', 'b'] }])

      const unmutatedOuterLet = readLetGraph(
        `return mode.at === 'a' ? mode : { at: 'a' }`,
        `let mode: { at: 'a' } | { at: 'b' } = { at: 'a' }`,
      )
      deepStrictEqual(unmutatedOuterLet.moves, [{ from: 'anywhere', on: 'GO', to: ['a'] }])
      deepStrictEqual(dead(messages(unmutatedOuterLet)), ['b is never entered', 'c is never entered'])

      const shorthandDestructure = readLetGraph(
        `let next: { at: 'a' } | { at: 'b' } = { at: 'a' }; const flip = () => { ({ next } = { next: { at: 'b' } }) }; flip(); return next`,
      )
      deepStrictEqual(shorthandDestructure.moves, [{ from: 'anywhere', on: 'GO', to: ['a', 'b'] }])

      const forOfAssign = readLetGraph(
        `let next: { at: 'a' } | { at: 'b' } = { at: 'a' }; const items: Array<{ at: 'a' } | { at: 'b' }> = [{ at: 'b' }]; const flip = () => { for (next of items) {} }; flip(); return next`,
      )
      deepStrictEqual(forOfAssign.moves, [{ from: 'anywhere', on: 'GO', to: ['a', 'b'] }])

      const destructuredDecl = readLetGraph(
        `let [next]: Array<{ at: 'a' } | { at: 'b' }> = [{ at: 'a' }]; const flip = () => { next = { at: 'b' } }; if (next && next.at === 'a') { flip(); return next }`,
      )
      deepStrictEqual(destructuredDecl.moves, [{ from: 'anywhere', on: 'GO', to: ['a', 'b'] }])

      const viaInnerHelper = readLetGraph(
        `let next: Data = { data: { n: 0 } }; const flip = () => { next = toB }; const getNext = () => next; flip(); return getNext()`,
      )
      deepStrictEqual(viaInnerHelper.moves, [{ from: 'anywhere', on: 'GO', to: ['b'] }])
    },
  ],
  [
    'parameters, destructured defaults, and module-helper local lets keep narrowing precision and track closure writes',
    () => {
      const paramDefault = readLetGraph(`return helper()`, `function helper(next: Data = toB): Data { return next }`)
      deepStrictEqual(paramDefault.moves, [{ from: 'anywhere', on: 'GO', to: ['b'] }])
      deepStrictEqual(dead(messages(paramDefault)), ['c is never entered'])

      const bindingDefault = readLetGraph(`let { next = toB }: { next?: Data } = {}; return next`)
      deepStrictEqual(bindingDefault.moves, [{ from: 'anywhere', on: 'GO', to: ['b'] }])

      const unmutatedParam = readLetGraph(
        `return pick({ at: 'a' })`,
        `function pick(next: { at: 'a' } | { at: 'b' }) { if (next.at === 'a') return next; return undefined }`,
      )
      deepStrictEqual(unmutatedParam.moves, [{ from: 'anywhere', on: 'GO', to: ['a'] }])
      deepStrictEqual(dead(messages(unmutatedParam)), ['b is never entered', 'c is never entered'])

      const reassignedParam = readLetGraph(
        `return flipParam({ at: 'a' })`,
        `function flipParam(next: { at: 'a' } | { at: 'b' }) { const f = () => { next = { at: 'b' } }; if (next.at === 'a') { f(); return next } return undefined }`,
      )
      deepStrictEqual(reassignedParam.moves, [{ from: 'anywhere', on: 'GO', to: ['a', 'b'] }])

      const moduleHelperLet = readLetGraph(
        `return outerHelper()`,
        `function outerHelper(): Data { let next: Data = { data: { n: 0 } }; const flip = () => { next = toB }; const getNext = () => next; flip(); return getNext() }`,
      )
      deepStrictEqual(moduleHelperLet.moves, [{ from: 'anywhere', on: 'GO', to: ['b'] }])
    },
  ],
  [
    'returned object property tracks closure writes, aliasing, mutator helpers, Object.assign, and narrowed guards across calls (a2-a6)',
    () => {
      const a2Closure = readLetGraph(
        `const box: { next: { at: 'a' } | { at: 'b' } } = { next: { at: 'a' } }; const flip = () => { box.next = { at: 'b' } }; if (box.next.at === 'a') { flip(); return box.next }`,
      )
      deepStrictEqual(a2Closure.moves, [{ from: 'anywhere', on: 'GO', to: ['a', 'b'] }])
      deepStrictEqual(dead(messages(a2Closure)), ['c is never entered'])

      const a3Alias = readLetGraph(
        `const box: { next: { at: 'a' } | { at: 'b' } } = { next: { at: 'a' } }; const alias = box; if (box.next.at === 'a') { alias.next = { at: 'b' }; return box.next }`,
      )
      deepStrictEqual(a3Alias.moves, [{ from: 'anywhere', on: 'GO', to: ['a', 'b'] }])

      const a3ReverseAlias = readLetGraph(
        `const box: { next: { at: 'a' } | { at: 'b' } } = { next: { at: 'a' } }; const alias = box; const flip = () => { box.next = { at: 'b' } }; if (alias.next.at === 'a') { flip(); return alias.next }`,
      )
      deepStrictEqual(a3ReverseAlias.moves, [{ from: 'anywhere', on: 'GO', to: ['a', 'b'] }])

      const a4Mutator = readLetGraph(
        `const box: { next: { at: 'a' } | { at: 'b' } } = { next: { at: 'a' } }; box.next = { at: 'a' }; mutate(box); return box.next`,
        `const mutate = (b: { next: { at: 'a' } | { at: 'b' } }) => { b.next = { at: 'b' } }`,
      )
      deepStrictEqual(a4Mutator.moves, [{ from: 'anywhere', on: 'GO', to: ['a', 'b'] }])

      const a5Assign = readLetGraph(
        `const box: { next: { at: 'a' } | { at: 'b' } } = { next: { at: 'a' } }; if (box.next.at === 'a') { Object.assign(box, { next: { at: 'b' } }); return box.next }`,
      )
      deepStrictEqual(a5Assign.moves, [{ from: 'anywhere', on: 'GO', to: ['a', 'b'] }])

      const a6Guard = readLetGraph(
        `if (shared.next.at === 'a') { reset(shared); return shared.next }`,
        `const shared: { next: { at: 'a' } | { at: 'b' } } = { next: { at: 'a' } }; declare function reset(b: typeof shared): void`,
      )
      deepStrictEqual(a6Guard.moves, [{ from: 'anywhere', on: 'GO', to: ['a', 'b'] }])
    },
  ],
  [
    'sub-object prefix escape, method mutation, destructuring, for-of, and outer objects fall back to declared property type',
    () => {
      const subObjectAlias = readLetGraph(
        `const box: { inner: { next: { at: 'a' } | { at: 'b' } } } = { inner: { next: { at: 'a' } } }; const inner = box.inner; if (box.inner.next.at === 'a') { inner.next = { at: 'b' }; return box.inner.next }`,
      )
      deepStrictEqual(subObjectAlias.moves, [{ from: 'anywhere', on: 'GO', to: ['a', 'b'] }])

      const subObjectMutator = readLetGraph(
        `const box: { inner: { next: { at: 'a' } | { at: 'b' } } } = { inner: { next: { at: 'a' } } }; if (box.inner.next.at === 'a') { mutate(box.inner); return box.inner.next }`,
        `declare function mutate(x: { next: { at: 'a' } | { at: 'b' } }): void`,
      )
      deepStrictEqual(subObjectMutator.moves, [{ from: 'anywhere', on: 'GO', to: ['a', 'b'] }])

      const methodMutate = readLetGraph(
        `const arr: Array<{ at: 'a' } | { at: 'b' }> = [{ at: 'a' }]; if (arr[0]!.at === 'a') { arr.splice(0, 1, { at: 'b' }); return arr[0]! }`,
      )
      deepStrictEqual(methodMutate.moves, [{ from: 'anywhere', on: 'GO', to: ['a', 'b'] }])

      const destructuredProp = readLetGraph(
        `const box: { next: { at: 'a' } | { at: 'b' } } = { next: { at: 'a' } }; const flip = () => { ({ next: box.next } = { next: { at: 'b' } }) }; if (box.next.at === 'a') { flip(); return box.next }`,
      )
      deepStrictEqual(destructuredProp.moves, [{ from: 'anywhere', on: 'GO', to: ['a', 'b'] }])

      const forOfProp = readLetGraph(
        `const box: { next: { at: 'a' } | { at: 'b' } } = { next: { at: 'a' } }; const items: Array<{ at: 'a' } | { at: 'b' }> = [{ at: 'b' }]; const flip = () => { for (box.next of items) {} }; if (box.next.at === 'a') { flip(); return box.next }`,
      )
      deepStrictEqual(forOfProp.moves, [{ from: 'anywhere', on: 'GO', to: ['a', 'b'] }])

      const rootReassigned = readLetGraph(
        `let box: { next: { at: 'a' } | { at: 'b' } } = { next: { at: 'a' } }; const flip = () => { box = { next: { at: 'b' } } }; if (box.next.at === 'a') { flip(); return box.next }`,
      )
      deepStrictEqual(rootReassigned.moves, [{ from: 'anywhere', on: 'GO', to: ['a', 'b'] }])
    },
  ],
  [
    'unescaped local const objects preserve narrowing precision while narrow-typed local properties still recover excess at',
    () => {
      const unmutatedProp = readLetGraph(
        `const box: { next: { at: 'a' } | { at: 'b' } } = { next: { at: 'a' } }; return box.next.at === 'a' ? box.next : { at: 'a' }`,
      )
      deepStrictEqual(unmutatedProp.moves, [{ from: 'anywhere', on: 'GO', to: ['a'] }])
      deepStrictEqual(dead(messages(unmutatedProp)), ['b is never entered', 'c is never entered'])

      const nestedUnmutated = readLetGraph(
        `const box: { inner: { next: { at: 'a' } | { at: 'b' } } } = { inner: { next: flag ? { at: 'a' } : { at: 'b' } } }; if (box.inner.next.at === 'a') return box.inner.next`,
        `declare const flag: boolean`,
      )
      deepStrictEqual(nestedUnmutated.moves, [{ from: 'anywhere', on: 'GO', to: ['a'] }])
      deepStrictEqual(dead(messages(nestedUnmutated)), ['b is never entered', 'c is never entered'])

      const narrowProp = readLetGraph(
        `const box: { next: Data } = { next: { data: { n: 0 } } }; const flip = () => { box.next = toB }; flip(); return box.next`,
      )
      deepStrictEqual(narrowProp.moves, [{ from: 'anywhere', on: 'GO', to: ['b'] }])
      deepStrictEqual(dead(messages(narrowProp)), ['c is never entered'])

      const nestedProp = readLetGraph(
        `const box: { inner: { next: { at: 'a' } | { at: 'b' } } } = { inner: { next: { at: 'a' } } }; const flip = () => { box.inner['next'] = { at: 'b' } }; if (box.inner.next.at === 'a') { flip(); return box.inner.next }`,
      )
      deepStrictEqual(nestedProp.moves, [{ from: 'anywhere', on: 'GO', to: ['a', 'b'] }])
    },
  ],
  [
    'property fallback resolves nullable and discriminated unions',
    () => {
      const nullable = readLetGraph(
        `let box: { next: { at: 'a' } | { at: 'b' } } | undefined = { next: { at: 'a' } }; const flip = () => { box = other }; if (box && box.next.at === 'a') { flip(); return box.next }`,
        `declare const other: { next: { at: 'a' } | { at: 'b' } } | undefined`,
      )
      deepStrictEqual(nullable.moves, [{ from: 'anywhere', on: 'GO', to: ['a', 'b'] }])
      deepStrictEqual(dead(messages(nullable)), ['c is never entered'])

      const discUnion = readLetGraph(
        `let box: { kind: 'x'; next: { at: 'a' } } | { kind: 'y'; next: { at: 'b' } } | { kind: 'z'; other: number } = { kind: 'x', next: { at: 'a' } }; const flip = () => { box = other }; if (box.kind === 'x') { flip(); return box.next }`,
        `declare const other: { kind: 'x'; next: { at: 'a' } } | { kind: 'y'; next: { at: 'b' } } | { kind: 'z'; other: number }`,
      )
      deepStrictEqual(discUnion.moves, [{ from: 'anywhere', on: 'GO', to: ['a', 'b'] }])
      deepStrictEqual(dead(messages(discUnion)), ['c is never entered'])
    },
  ],
  [
    'property fallback resolves index signatures, dynamic element reads, and unknown roots',
    () => {
      const indexed = readLetGraph(
        `const box: Record<string, { at: 'a' } | { at: 'b' }> = { next: { at: 'a' } }; const flip = () => { box[dynKey] = { at: 'b' } }; if (box.next!.at === 'a') { flip(); return box.next! }`,
        `declare const dynKey: string`,
      )
      deepStrictEqual(indexed.moves, [{ from: 'anywhere', on: 'GO', to: ['a', 'b'] }])
      deepStrictEqual(dead(messages(indexed)), ['c is never entered'])

      const intermediateDyn = readLetGraph(
        `const box: Record<string, { next: { at: 'a' } | { at: 'b' } }> = { slot: { next: { at: 'a' } } }; const flip = () => { box[dynKey]!.next = { at: 'b' } }; if (box.slot!.next.at === 'a') { flip(); return box.slot!.next }`,
        `declare const dynKey: string`,
      )
      deepStrictEqual(intermediateDyn.moves, [{ from: 'anywhere', on: 'GO', to: ['a', 'b'] }])
      deepStrictEqual(dead(messages(intermediateDyn)), ['c is never entered'])

      const dynamicReturned = readLetGraph(
        `const box: Record<string, { at: 'a' } | { at: 'b' }> = { next: { at: 'a' } }; const k: string = 'next'; if (box[k]!.at === 'a') { mutate(box); return box[k]! }`,
        `declare function mutate(x: Record<string, { at: 'a' } | { at: 'b' }>): void`,
      )
      deepStrictEqual(dynamicReturned.moves, [{ from: 'anywhere', on: 'GO', to: ['a', 'b'] }])
      deepStrictEqual(dead(messages(dynamicReturned)), ['c is never entered'])

      const unknownFallback = readLetGraph(
        `let box: unknown = { next: { at: 'a' } }; const flip = () => { box = other }; if (isBox(box)) { flip(); return box.next }`,
        `declare const other: unknown\nfunction isBox(x: unknown): x is { next: { at: 'a' } } { return Boolean(x) }`,
      )
      deepStrictEqual(dead(messages(unknownFallback)), [])
      deepStrictEqual(unknownFallback.complete, false)
    },
  ],
  [
    'imported outer objects and third-module writers fall back to declared property types',
    () => {
      const beside = {
        'mod.ts': `export const importedBox: { next: { at: 'a' } | { at: 'b' } } = { next: { at: 'a' } }
export const thirdPartyBox: { next: { at: 'a' } | { at: 'b' } } = { next: { at: 'a' } }`,
        'writer.ts': `import { thirdPartyBox } from './mod.ts'
export const writeFromThirdModule = () => { thirdPartyBox.next = { at: 'b' } }`,
      }
      const run = (body: string): StateGraph =>
        graphsIn(
          `import { importedBox, thirdPartyBox } from './mod.ts'
import { writeFromThirdModule } from './writer.ts'
type Shape = { states: { a: {}; b: {}; c: {} } }
export const s = state<Shape, { type: 'GO' }>()({
  initial: 'a',
  on: { GO: () => { void importedBox; void thirdPartyBox; void writeFromThirdModule; ${body} } },
  states: { a: {}, b: {}, c: {} },
})`,
          beside,
        )[0]!

      const importedMut = run(
        `const flip = () => { importedBox.next = { at: 'b' } }; if (importedBox.next.at === 'a') { flip(); return importedBox.next }`,
      )
      deepStrictEqual(importedMut.moves, [{ from: 'anywhere', on: 'GO', to: ['a', 'b'] }])
      deepStrictEqual(dead(messages(importedMut)), ['c is never entered'])

      const thirdModuleMut = run(
        `if (thirdPartyBox.next.at === 'a') { writeFromThirdModule(); return thirdPartyBox.next }`,
      )
      deepStrictEqual(thirdModuleMut.moves, [{ from: 'anywhere', on: 'GO', to: ['a', 'b'] }])
      deepStrictEqual(dead(messages(thirdModuleMut)), ['c is never entered'])
    },
  ],
  [
    'namespace imports and ambient objects fall back to declared property types',
    () => {
      const beside = {
        'mod.ts': `export const modMutated: { next: { at: 'a' } | { at: 'b' } } = { next: { at: 'a' } }
export const flipMod = () => { modMutated.next = { at: 'b' } }
export const callerMutated: { next: { at: 'a' } | { at: 'b' } } = { next: { at: 'a' } }`,
      }
      const run = (body: string): StateGraph =>
        graphsIn(
          `import * as ns from './mod.ts'
declare const ambientBox: { next: { at: 'a' } | { at: 'b' } }
declare function touch(): void
type Shape = { states: { a: {}; b: {}; c: {} } }
export const s = state<Shape, { type: 'GO' }>()({
  initial: 'a',
  on: { GO: () => { void ns; void ambientBox; void touch; ${body} } },
  states: { a: {}, b: {}, c: {} },
})`,
          beside,
        )[0]!

      const nsModMut = run(`if (ns.modMutated.next.at === 'a') { ns.flipMod(); return ns.modMutated.next }`)
      deepStrictEqual(nsModMut.moves, [{ from: 'anywhere', on: 'GO', to: ['a', 'b'] }])
      deepStrictEqual(dead(messages(nsModMut)), ['c is never entered'])

      const nsCallerMut = run(
        `const flip = () => { ns.callerMutated.next = { at: 'b' } }; if (ns.callerMutated.next.at === 'a') { flip(); return ns.callerMutated.next }`,
      )
      deepStrictEqual(nsCallerMut.moves, [{ from: 'anywhere', on: 'GO', to: ['a', 'b'] }])
      deepStrictEqual(dead(messages(nsCallerMut)), ['c is never entered'])

      const ambient = run(`if (ambientBox.next.at === 'a') { touch(); return ambientBox.next }`)
      deepStrictEqual(ambient.moves, [{ from: 'anywhere', on: 'GO', to: ['a', 'b'] }])
      deepStrictEqual(dead(messages(ambient)), ['c is never entered'])
    },
  ],
  [
    'property writes handle shorthand destructuring, for-of, non-null assertions, and numeric/const keys',
    () => {
      const shorthand = readLetGraph(
        `let box: { next: { at: 'a' } | { at: 'b' } } = { next: { at: 'a' } }; const flip = () => { ({ box } = src) }; if (box.next.at === 'a') { flip(); return box.next }`,
        `declare const src: { box: { next: { at: 'a' } | { at: 'b' } } }`,
      )
      deepStrictEqual(shorthand.moves, [{ from: 'anywhere', on: 'GO', to: ['a', 'b'] }])

      const shorthandForOf = readLetGraph(
        `let box: { next: { at: 'a' } | { at: 'b' } } = { next: { at: 'a' } }; const flip = () => { for ({ box } of items) {} }; if (box.next.at === 'a') { flip(); return box.next }`,
        `declare const items: Array<{ box: { next: { at: 'a' } | { at: 'b' } } }>`,
      )
      deepStrictEqual(shorthandForOf.moves, [{ from: 'anywhere', on: 'GO', to: ['a', 'b'] }])

      const nonNull = readLetGraph(
        `const box: { next: { at: 'a' } | { at: 'b' } } | undefined = { next: { at: 'a' } }; const flip = () => { box!.next = { at: 'b' } }; if (box!.next.at === 'a') { flip(); return box!.next }`,
      )
      deepStrictEqual(nonNull.moves, [{ from: 'anywhere', on: 'GO', to: ['a', 'b'] }])

      const numericKey = readLetGraph(
        `const arr: Array<{ at: 'a' } | { at: 'b' }> = [{ at: 'a' }]; const flip = () => { arr[0] = { at: 'b' } }; if (arr[0]!.at === 'a') { flip(); return arr[0]! }`,
      )
      deepStrictEqual(numericKey.moves, [{ from: 'anywhere', on: 'GO', to: ['a', 'b'] }])

      const constKey = readLetGraph(
        `const KEY = 'next'; const box: { next: { at: 'a' } | { at: 'b' } } = { next: { at: 'a' } }; const flip = () => { box[KEY] = { at: 'b' } }; if (box[KEY].at === 'a') { flip(); return box[KEY] }`,
      )
      deepStrictEqual(constKey.moves, [{ from: 'anywhere', on: 'GO', to: ['a', 'b'] }])
    },
  ],
  [
    'property writes handle prefix writes, nullish assignment, and this.next on object literals and classes',
    () => {
      const prefixWrite = readLetGraph(
        `const box: { inner: { next: { at: 'a' } | { at: 'b' } } } = { inner: { next: { at: 'a' } } }; const flip = () => { box.inner = nextInner }; if (box.inner.next.at === 'a') { flip(); return box.inner.next }`,
        `declare const nextInner: { next: { at: 'a' } | { at: 'b' } }`,
      )
      deepStrictEqual(prefixWrite.moves, [{ from: 'anywhere', on: 'GO', to: ['a', 'b'] }])

      const nullishAssign = readLetGraph(
        `const box: { next?: Data } = { next: undefined }; const flip = () => { box.next ??= toB }; if (!box.next) { flip(); return box.next }`,
      )
      deepStrictEqual(nullishAssign.moves, [{ from: 'anywhere', on: 'GO', to: ['b'] }])

      const thisProp = readLetGraph(
        `return holder.go()`,
        `const holder = { next: { at: 'a' } as { at: 'a' } | { at: 'b' }, go() { const flip = () => { this.next = { at: 'b' } }; if (this.next.at === 'a') { flip(); return this.next } return undefined } }`,
      )
      deepStrictEqual(thisProp.moves, [{ from: 'anywhere', on: 'GO', to: ['a', 'b'] }])

      const typedHolder = readLetGraph(
        `return holder.go()`,
        `type Holder = { next: { at: 'a' } | { at: 'b' }; go(): { at: 'a' } | { at: 'b' } | undefined }; declare function mutate(h: Holder): void; const holder: Holder = { next: { at: 'a' }, go() { if (this.next.at === 'a') { mutate(this); return this.next } return undefined } }`,
      )
      deepStrictEqual(typedHolder.moves, [{ from: 'anywhere', on: 'GO', to: ['a', 'b'] }])
      deepStrictEqual(dead(messages(typedHolder)), ['c is never entered'])

      const classGuard = readLetGraph(
        `return inst.go()`,
        `declare function mutate(x: Box): void; class Box { next: { at: 'a' } | { at: 'b' } = { at: 'a' }; isA(): this is { next: { at: 'a' } } { return this.next.at === 'a' }; go() { if (this.isA()) { mutate(this); return this.next } return undefined } }; const inst = new Box()`,
      )
      deepStrictEqual(classGuard.moves, [{ from: 'anywhere', on: 'GO', to: ['a', 'b'] }])
      deepStrictEqual(dead(messages(classGuard)), ['c is never entered'])

      const classExprGuard = readLetGraph(
        `return inst.go()`,
        `const Box = class { next: { at: 'a' } | { at: 'b' } = { at: 'a' }; isA(): this is { next: { at: 'a' } } { return this.next.at === 'a' }; go() { if (this.isA()) { mutate(this); return this.next } return undefined } }; declare function mutate(x: InstanceType<typeof Box>): void; const inst = new Box()`,
      )
      deepStrictEqual(classExprGuard.moves, [{ from: 'anywhere', on: 'GO', to: ['a', 'b'] }])
      deepStrictEqual(dead(messages(classExprGuard)), ['c is never entered'])
    },
  ],
  [
    'leaf object mutation, shared leaves, saved aliases, and __proto__ literals fall back to declared property types',
    () => {
      const leafMutate = readLetGraph(
        `const box: { next: { at: 'a' } | { at: 'b' } } = { next: { at: 'a' } }; if (box.next.at === 'a') { mutate(box.next); return box.next }`,
        `declare function mutate(x: { at: 'a' } | { at: 'b' }): void`,
      )
      deepStrictEqual(leafMutate.moves, [{ from: 'anywhere', on: 'GO', to: ['a', 'b'] }])

      const leafAssign = readLetGraph(
        `const box: { next: { at: 'a' } | { at: 'b' } } = { next: { at: 'a' } }; if (box.next.at === 'a') { Object.assign(box.next, { at: 'b' }); return box.next }`,
      )
      deepStrictEqual(leafAssign.moves, [{ from: 'anywhere', on: 'GO', to: ['a', 'b'] }])

      const sharedLeaf = readLetGraph(
        `const shared: { at: 'a' } | { at: 'b' } = { at: 'a' }; const box = { next: shared }; if (box.next.at === 'a') { mutate(shared); return box.next }`,
        `declare function mutate(x: { at: 'a' } | { at: 'b' }): void`,
      )
      deepStrictEqual(sharedLeaf.moves, [{ from: 'anywhere', on: 'GO', to: ['a', 'b'] }])

      const savedLeaf = readLetGraph(
        `const box: { next: { at: 'a' } | { at: 'b' } } = { next: { at: 'a' } }; const saved = box.next; if (saved.at === 'a') { mutate(saved); return saved }`,
        `declare function mutate(x: { at: 'a' } | { at: 'b' }): void`,
      )
      deepStrictEqual(savedLeaf.moves, [{ from: 'anywhere', on: 'GO', to: ['a', 'b'] }])

      const protoLiteral = readLetGraph(
        `const proto = { extra: 1 }; const box: { next: { at: 'a' } | { at: 'b' } } = { __proto__: proto, next: { at: 'a' } }; if (box.next.at === 'a') { touch(); return box.next }`,
        `declare function touch(): void`,
      )
      deepStrictEqual(protoLiteral.moves, [{ from: 'anywhere', on: 'GO', to: ['a', 'b'] }])
    },
  ],
  [
    'mutable element keys, mixed numeric-index/named properties, and narrowed excess-at properties stay sound',
    () => {
      const mutableKey = readLetGraph(
        `let k: 'a' | 'b' = 'a'; const flip = () => { k = 'b' }; const box = { a: { at: 'a' as const }, b: { at: 'b' as const } }; if (k === 'a') { flip(); return box[k] }`,
      )
      deepStrictEqual(mutableKey.moves, [{ from: 'anywhere', on: 'GO', to: ['a', 'b'] }])
      deepStrictEqual(dead(messages(mutableKey)), ['c is never entered'])

      const mixedIndex = readLetGraph(
        `let k: 'next' | 0 = 0; const flip = () => { k = 'next' }; const box: { next: { at: 'b' }; [i: number]: { at: 'a' } } = { next: { at: 'b' }, 0: { at: 'a' } }; if (k === 0) { flip(); return box[k] }`,
      )
      deepStrictEqual(mixedIndex.moves, [{ from: 'anywhere', on: 'GO', to: ['a', 'b'] }])
      deepStrictEqual(dead(messages(mixedIndex)), ['c is never entered'])

      const narrowedExcess = readLetGraph(
        `const box: { next: { at: 'a' } | Data } = { next: toB }; if ('at' in box.next) return box.next`,
      )
      deepStrictEqual(narrowedExcess.moves, [{ from: 'anywhere', on: 'GO', to: ['a', 'b'] }])
      deepStrictEqual(dead(messages(narrowedExcess)), ['c is never entered'])

      const narrowedFreshExcess = readLetGraph(
        `const box: { next: { at: 'a' } | Data } = { next: { data: { n: 1 }, at: 'b' as const } as Data }; if ('at' in box.next) return box.next`,
      )
      deepStrictEqual(narrowedFreshExcess.moves, [{ from: 'anywhere', on: 'GO', to: ['a', 'b'] }])
      deepStrictEqual(dead(messages(narrowedFreshExcess)), ['c is never entered'])
    },
  ],
  [
    'opaque property types and open union arms mark property reads incomplete and anywhere',
    () => {
      const unknownProp = readLetGraph(
        `const box: { next: unknown } = { next: { at: 'a' } }; if (isA(box.next)) { mutate(box); return box.next }`,
        `function isA(x: unknown): x is { at: 'a' } { return Boolean(x) }\ndeclare function mutate(b: { next: unknown }): void`,
      )
      deepStrictEqual(unknownProp.complete, false)
      deepStrictEqual(unknownProp.unknown, [{ from: 'anywhere', on: 'GO' }])
      deepStrictEqual(dead(messages(unknownProp)), [])

      const unknownRecord = readLetGraph(
        `const box: Record<string, unknown> = { next: { at: 'a' } }; if (isA(box.next)) { mutate(box); return box.next }`,
        `function isA(x: unknown): x is { at: 'a' } { return Boolean(x) }\ndeclare function mutate(b: Record<string, unknown>): void`,
      )
      deepStrictEqual(unknownRecord.complete, false)
      deepStrictEqual(unknownRecord.unknown, [{ from: 'anywhere', on: 'GO' }])
      deepStrictEqual(dead(messages(unknownRecord)), [])

      const unionWithObject = readLetGraph(
        `let box: { next: { at: 'a' } } | object = { next: { at: 'a' } }; const flip = () => { box = other }; if ('next' in box) { flip(); return box.next }`,
        `declare const other: { next: { at: 'a' } } | object`,
      )
      deepStrictEqual(unionWithObject.complete, false)
      deepStrictEqual(unionWithObject.unknown, [{ from: 'anywhere', on: 'GO' }])
      deepStrictEqual(dead(messages(unionWithObject)), [])

      const unionWithEmpty = readLetGraph(
        `let box: { next: { at: 'a' } } | {} = { next: { at: 'a' } }; const flip = () => { box = other }; if ('next' in box) { flip(); return box.next }`,
        `declare const other: { next: { at: 'a' } } | {}`,
      )
      deepStrictEqual(unionWithEmpty.complete, false)
      deepStrictEqual(unionWithEmpty.unknown, [{ from: 'anywhere', on: 'GO' }])
      deepStrictEqual(dead(messages(unionWithEmpty)), [])
    },
  ],
  [
    'property initializers, ancestor literal reassignments, dual-branch answers, and narrowed unmutated precision',
    () => {
      const hiddenInit = readLetGraph(`const box: { next: Data } = { next: toB }; return box.next`)
      deepStrictEqual(hiddenInit.moves, [{ from: 'anywhere', on: 'GO', to: ['b'] }])
      deepStrictEqual(dead(messages(hiddenInit)), ['c is never entered'])

      const shorthandInit = readLetGraph(`const next = toB; const box: { next: Data } = { next }; return box.next`)
      deepStrictEqual(shorthandInit.moves, [{ from: 'anywhere', on: 'GO', to: ['b'] }])
      deepStrictEqual(dead(messages(shorthandInit)), ['c is never entered'])

      const rootLiteral = readLetGraph(
        `let box: { next: Data } = { next: { data: { n: 0 } } }; const flip = () => { box = { next: toB } }; flip(); return box.next`,
      )
      deepStrictEqual(rootLiteral.moves, [{ from: 'anywhere', on: 'GO', to: ['b'] }])
      deepStrictEqual(dead(messages(rootLiteral)), ['c is never entered'])

      const prefixLiteral = readLetGraph(
        `const box: { inner: { next: Data } } = { inner: { next: { data: { n: 0 } } } }; const flip = () => { box.inner = { next: toB } }; flip(); return box.inner.next`,
      )
      deepStrictEqual(prefixLiteral.moves, [{ from: 'anywhere', on: 'GO', to: ['b'] }])
      deepStrictEqual(dead(messages(prefixLiteral)), ['c is never entered'])

      const dualAnswers = readHelperGraph(
        `answers: { GET: () => { const box: { next: { at: 'a' } | { at: 'b' } } = { next: { at: 'a' } }; const flip = () => { box.next = { at: 'b' } }; if (box.next.at === 'a') { flip(); return flag ? box.next : answered(1, box.next) } return 0 } }`,
      )
      deepStrictEqual(dualAnswers.moves, [{ from: 'anywhere', on: 'GET (answering)', to: ['a', 'b'] }])
      deepStrictEqual(dead(messages(dualAnswers)), ['c is never entered'])

      const narrowedUnmutated = readLetGraph(
        `const box: { next: { at: 'a' } | { at: 'b' } } = { next: flag ? { at: 'a' } : { at: 'b' } }; if (box.next.at === 'a') return box.next`,
        `declare const flag: boolean`,
      )
      deepStrictEqual(narrowedUnmutated.moves, [{ from: 'anywhere', on: 'GO', to: ['a'] }])
      deepStrictEqual(dead(messages(narrowedUnmutated)), ['b is never entered', 'c is never entered'])
    },
  ],
  [
    'seenProps avoids cross-file decl.pos collisions and dot-in-key collisions',
    () => {
      const dotKey = readLetGraph(
        `const box: { 'a.b': Data; a: { b: Data } } = { 'a.b': { data: { n: 0 } }, a: { b: { data: { n: 0 } } } }; const flip = () => { box['a.b'] = { data: { n: 1 } }; box.a.b = toB }; flip(); return flag ? box['a.b'] : box.a.b`,
        `declare const flag: boolean`,
      )
      deepStrictEqual(dotKey.moves, [{ from: 'anywhere', on: 'GO', to: ['b'] }])
      deepStrictEqual(dead(messages(dotKey)), ['c is never entered'])

      const beside = {
        'h1.ts': `export type Data = { data: { n: number } }
export function f1(): Data { const box: { next: Data } = { next: { data: { n: 0 } } }; const flip = () => { box.next = v }; flip(); return box.next }
const v = { data: { n: 1 } }`,
        'h2.ts': `export type Data = { data: { n: number } }
export function f2(): Data { const box: { next: Data } = { next: { data: { n: 0 } } }; const flip = () => { box.next = v }; flip(); return box.next }
const v = { data: { n: 1 }, at: 'b' as const }`,
      }
      const crossFile = graphsIn(
        `import { f1 } from './h1.ts'
import { f2 } from './h2.ts'
declare const flag: boolean
type Shape = { data: { n: number }; states: { a: {}; b: {}; c: {} } }
export const s = state<Shape, { type: 'GO' }>()({
  data: { n: 0 }, initial: 'a',
  on: { GO: () => (flag ? f1() : f2()) },
  states: { a: {}, b: {}, c: {} },
})`,
        beside,
      )[0]!
      deepStrictEqual(crossFile.moves, [{ from: 'anywhere', on: 'GO', to: ['b'] }])
      deepStrictEqual(dead(messages(crossFile)), ['c is never entered'])
    },
  ],
  [
    'local and imported helpers with narrower return types are followed (functions, arrows, overloads, assertions, recursion, IIFE, default export)',
    () => {
      for (const call of [
        'fnHelper()',
        'arrowHelper()',
        'typedArrow()',
        'assertedArrow()',
        'recHelper(2)',
        '(((): Data => going)())',
        'importedHelper()',
        'overloaded(1)',
        'defaultHelper()',
      ]) {
        const g = readHelperGraph(`on: { GO: () => ${call} }`)
        deepStrictEqual(g.moves, [{ from: 'anywhere', on: 'GO', to: ['b'] }], call)
        deepStrictEqual(g.stays, [], call)
        deepStrictEqual(dead(messages(g)), ['c is never entered'], call)
      }
    },
  ],
  [
    'object method, property, and shorthand property helpers with narrower return types are followed',
    () => {
      for (const call of ['helpers.method()', 'helpers.prop()', 'helpers.arrowHelper()']) {
        const g = readHelperGraph(`on: { GO: () => ${call} }`)
        deepStrictEqual(g.moves, [{ from: 'anywhere', on: 'GO', to: ['b'] }], call)
        deepStrictEqual(g.stays, [], call)
        deepStrictEqual(dead(messages(g)), ['c is never entered'], call)
      }
    },
  ],
  [
    'answers helpers separate answered() changes from plain objects and keep moves when returned in both branches',
    () => {
      const ansMove = readHelperGraph(`answers: { GET: () => answerMove() }`)
      deepStrictEqual(ansMove.moves, [{ from: 'anywhere', on: 'GET (answering)', to: ['b'] }])

      const ansPlain = readHelperGraph(`answers: { GET: () => answerPlain() }`)
      deepStrictEqual(ansPlain.moves, [])
      deepStrictEqual(dead(messages(ansPlain)), ['b is never entered', 'c is never entered'])

      const dualHelper = readHelperGraph(`answers: { GET: () => (flag ? fnHelper() : answered(1, fnHelper())) }`)
      deepStrictEqual(dualHelper.moves, [{ from: 'anywhere', on: 'GET (answering)', to: ['b'] }])

      const dualLocalLet = readHelperGraph(
        `answers: { GET: () => { let next: { at: 'a' } | { at: 'b' } = { at: 'a' }; const flip = () => { next = { at: 'b' } }; flip(); if (flag) return next; return answered(1, next) } }`,
      )
      deepStrictEqual(dualLocalLet.moves, [{ from: 'anywhere', on: 'GET (answering)', to: ['a', 'b'] }])

      const dualOuterLet = readHelperGraph(
        `answers: { GET: () => { shared = { at: 'a' }; mutateShared(); if (flag) return shared; return answered(1, shared) } }`,
      )
      deepStrictEqual(dualOuterLet.moves, [{ from: 'anywhere', on: 'GET (answering)', to: ['a', 'b'] }])
    },
  ],
  [
    'generic helpers keep dead-state detection when their return type exposes the type parameter in at, and still catch hidden moves',
    () => {
      const exposed = readHelperGraph(`on: { GO: () => genericGo('b') }`)
      deepStrictEqual(exposed.moves, [{ from: 'anywhere', on: 'GO', to: ['b'] }])
      deepStrictEqual(dead(messages(exposed)), ['c is never entered'])

      const exposedAnswer = readHelperGraph(`answers: { GET: () => genericReply('b') }`)
      deepStrictEqual(exposedAnswer.moves, [{ from: 'anywhere', on: 'GET (answering)', to: ['b'] }])
      deepStrictEqual(dead(messages(exposedAnswer)), ['c is never entered'])

      const hiddenLiteral = readHelperGraph(`on: { GO: () => genericHiddenLiteral(1) }`)
      deepStrictEqual(hiddenLiteral.moves, [{ from: 'anywhere', on: 'GO', to: ['b'] }])
      deepStrictEqual(dead(messages(hiddenLiteral)), ['c is never entered'])

      const intersectionReturn = readHelperGraph(`on: { GO: () => genericIntersectionUnion('b') }`)
      deepStrictEqual(intersectionReturn.moves, [{ from: 'anywhere', on: 'GO', to: ['a', 'b'] }])
      deepStrictEqual(dead(messages(intersectionReturn)), ['c is never entered'])

      const hiddenParam = readHelperGraph(`on: { GO: () => genericHiddenParam('b') }`)
      deepStrictEqual(hiddenParam.moves, [{ from: 'anywhere', on: 'GO', to: ['b'] }])
      deepStrictEqual(dead(messages(hiddenParam)), ['c is never entered'])

      const dualOverload = readHelperGraph(
        `on: { GO: () => (flag ? genericDual('a', false) : genericDual('b', true)) }`,
      )
      deepStrictEqual(dead(messages(dualOverload)), [])

      const factoryParam = graphsIn(`
type Shape = { states: { a: {}; b: {}; c: {} } }
const genericGo = <T extends 'a' | 'b' | 'c'>(at: T) => ({ at })
export function make<U extends 'a' | 'b' | 'c'>(target: U) {
  return state<Shape, { type: 'GO' }>()({
    initial: 'a',
    on: { GO: () => genericGo(target) },
    states: { a: {}, b: {}, c: {} },
  })
}`)[0]!
      deepStrictEqual(dead(messages(factoryParam)), [])
    },
  ],
  [
    'generic helpers substitute call-site type arguments across collapsing returns and fall back soundly on mismatched signatures',
    () => {
      for (const call of [
        `genericOverloadHide('c')`,
        `genericTypedHide('c')`,
        `genericAssertedHide('c')`,
        `genericTwoParamHide('a', 'c', flag)`,
      ]) {
        const g = readHelperGraph(`on: { GO: () => ${call} }`)
        deepStrictEqual(dead(messages(g)), [], call)
      }
      for (const call of [
        `genericConditionalCollapse('c', 'a')`,
        `genericConditionalDirect('c', 'a')`,
        `genericDisjointIntersection('c', 'a')`,
        `genericSingleBranchConditional('c', 'a')`,
      ]) {
        const g = readHelperGraph(`on: { GO: () => ${call} }`)
        deepStrictEqual(g.moves, [{ from: 'anywhere', on: 'GO', to: ['a', 'c'] }], call)
        deepStrictEqual(dead(messages(g)), ['b is never entered'], call)
      }
      const narrowed = readHelperGraph(`on: { GO: () => genericIntersectionNarrow(narrowAt, 'b' as 'b' | 'c') }`)
      deepStrictEqual(narrowed.moves, [{ from: 'anywhere', on: 'GO', to: ['b', 'c'] }])
      deepStrictEqual(dead(messages(narrowed)), [])
    },
  ],
  [
    '@ts-expect-error inside a handler, in prose, blocked by a standalone block comment, or in multiline JSDoc does not skip the definition',
    () => {
      const gs = graphsIn(`
type InnerShape = { states: { a: {}; b: {} } }
type ProseShape = { states: { a: {}; b: {} } }
type BlockedByCommentShape = { states: { a: {}; b: {} } }
type JsdocShape = { states: { a: {}; b: {} } }
export const innerDirective = state<InnerShape, { type: 'GO' }>()({
  initial: 'a',
  on: { GO: () => { // @ts-expect-error deliberate inner suppression
    const x: number = 'bad'; void x; return { at: 'b' } } },
  states: { a: {}, b: {} },
})
// Note: @ts-expect-error is only for type-tests
export const proseMention = state<ProseShape, { type: 'GO' }>()({
  initial: 'a', on: { GO: () => ({ at: 'b' }) }, states: { a: {}, b: {} },
})
// @ts-expect-error standalone block comment below stops tsc from applying this directive
/* note */
export const blockedByComment = state<BlockedByCommentShape, { type: 'GO' }>()({
  initial: 'a', on: { GO: () => ({ at: 'b' }) }, states: { a: {}, b: {} },
})
/**
 * @ts-expect-error inside multiline JSDoc is not a TS directive
 */
export const multilineJsdoc = state<JsdocShape, { type: 'GO' }>()({
  initial: 'a', on: { GO: () => ({ at: 'b' }) }, states: { a: {}, b: {} },
})`)
      deepStrictEqual(
        gs.map((g) => g.title),
        ['InnerShape', 'ProseShape', 'BlockedByCommentShape', 'JsdocShape'],
      )
      for (const g of gs) deepStrictEqual(g.moves, [{ from: 'anywhere', on: 'GO', to: ['b'] }])
    },
  ],
  [
    '@ts-expect-error above a const, blank line, stacked // comment, same-line block note, trailing line, or export default skips the definition',
    () => {
      const gs = graphsIn(`
type S = { states: { a: {}; b: {} } }
const def = { initial: 'a' as const, on: { GO: () => ({ at: 'b' as const }) }, states: { a: {}, b: {} } }
// @ts-expect-error directly targeting this definition
export const skipped = state<S, { type: 'GO' }>()(def)
// @ts-expect-error blank line below still targets the definition in tsc

export const skippedBlankLine = state<S, { type: 'GO' }>()(def)
// @ts-expect-error stacked above a regular comment
// still targets the definition below
export const skippedStacked = state<S, { type: 'GO' }>()(def)
// @ts-expect-error above a line with a same-line block comment
/* note */ export const skippedInlineNote = state<S, { type: 'GO' }>()(def)
const prev = 1 // @ts-expect-error trailing directive on previous code line
export const skippedTrailing = state<S, { type: 'GO' }>()(def)
void prev
// @ts-expect-error same-line second declarator
export const other = 1, skippedSecond = state<S, { type: 'GO' }>()(def)
void other
// @ts-expect-error parenthesized call
;(state<S, { type: 'GO' }>()(def))
// @ts-ignore targeting definition
export const skippedIgnore = state<S, { type: 'GO' }>()(def)
// @ts-expect-error targeting default export
export default state<S, { type: 'GO' }>()(def)`)
      deepStrictEqual(gs, [])
    },
  ],
  [
    '@ts-expect-error on a definition field or table-builder entry outside handler bodies skips the definition',
    () => {
      const gs = graphsIn(`
type S = { states: { a: {}; b: {} } }
export const badInitial = state<S, { type: 'GO' }>()({
  // @ts-expect-error deliberate bad initial field
  initial: 'z', on: { GO: () => ({ at: 'b' }) }, states: { a: {}, b: {} },
})
export const badHandler = state<S, { type: 'GO' }>()({
  initial: 'a',
  on: {
    // @ts-expect-error deliberate bad handler key
    NOPE: () => ({ at: 'b' }),
  },
  states: { a: {}, b: {} },
})
export const badTable = state<{ arms: { t: 'single' }; states: { a: {} } }>()({
  initial: 'a',
  arms: ({ single }) => ({
    // @ts-expect-error deliberate bad arm option
    t: single(),
  }),
  states: { a: {} },
})`)
      deepStrictEqual(gs, [])
    },
  ],
  [
    'curried builders (including compiled .d.ts forNet facades and stored variables) are detected without double-counting non-Def factories',
    () => {
      const stateIndex = join(root, 'src', 'index.ts').replaceAll('\\', '/')
      const beside = {
        'facade.d.ts': `import type { AnyEvent, Asks, Def, Net, Shape, State } from '${stateIndex}'\nexport declare const packState: <S extends Shape, E extends AnyEvent = never, A extends Asks = {}>() => <D extends Def<S, S, '', E, A, Net>>(def: D) => State<S, E, A>\n`,
      }
      const gs = graphsIn(
        `
import { packState } from './facade'
type StoredShape = { states: { a: {}; b: {} } }
type BoundShape = { states: { a: {}; b: {} } }
type FacadeDirectShape = { states: { a: {}; b: {} } }
type FacadeCurriedShape = { states: { a: {}; b: {} } }
type FactoryShape = { data: { n: number }; states: { a: {}; b: {} } }
type Net = { systems: {}; surfaces: {}; views: {} }
const makeStored = state<StoredShape, { type: 'GO' }>()
export const stored = makeStored({ initial: 'a', on: { GO: () => ({ at: 'b' }) }, states: { a: {}, b: {} } })
const builders = { make: forNet<Net>()<BoundShape, { type: 'GO' }>() }
export const bound = builders.make({ initial: 'a', on: { GO: () => ({ at: 'b' }) }, states: { a: {}, b: {} } })
export const facadeDirect = packState<FacadeDirectShape, { type: 'GO' }>()({ initial: 'a', on: { GO: () => ({ at: 'b' }) }, states: { a: {}, b: {} } })
const makeFromFacade = packState<FacadeCurriedShape, { type: 'GO' }>()
export const facadeCurried = makeFromFacade({ initial: 'a', on: { GO: () => ({ at: 'b' }) }, states: { a: {}, b: {} } })
const makeFactory = (n: number) =>
  state<FactoryShape, { type: 'GO' }>()({ data: { n }, initial: 'a', on: { GO: () => ({ at: 'b' }) }, states: { a: {}, b: {} } })
export const built = makeFactory(1)`,
        beside,
      )
      deepStrictEqual(
        gs.map((g) => g.title),
        ['StoredShape', 'BoundShape', 'FacadeDirectShape', 'FacadeCurriedShape', 'FactoryShape'],
      )
      for (const g of gs) {
        deepStrictEqual(g.moves, [{ from: 'anywhere', on: 'GO', to: ['b'] }])
        deepStrictEqual(g.findings, [])
      }
    },
  ],
  [
    'kernel-vs-graph soundness: transitions made on the real kernel via closure lets, narrow helpers, and escaped/mutated properties appear in the static graph',
    () => {
      const events = [
        { type: 'LET' },
        { type: 'HELPER' },
        { type: 'PROP_CLOSURE' },
        { type: 'PROP_ALIAS' },
        { type: 'PROP_MUTATOR' },
        { type: 'PROP_ASSIGN' },
        { type: 'PROP_GUARD' },
      ] as const
      const observed = runKernelMoves(soundnessLive, events)
      deepStrictEqual(
        observed,
        events.map(({ type }) => ({ on: type, to: 'b' })),
      )
      const file = join(root, 'checks', 'graphs', 'soundness.mts')
      const g = analyseGraphs([file], { tsconfig: join(root, 'tsconfig.json') }).get(file)![0]!
      for (const { on, to } of observed) {
        ok(g.moves.some((m) => m.on === on && m.to.includes(to)))
        ok(!messages(g).some((msg) => msg.includes(`${to} is never entered`)))
      }
      strictEqual(g.complete, true)
    },
  ],
  [
    'unread handlers print as -> ? with complete: false and an uncertainty finding instead of vanishing silently',
    () => {
      const anyGraph = graphsIn(`
declare const anyNext: () => any
type Shape = { states: { idle: {}; done: {}; never: {} } }
export const s = state<Shape, { type: 'GO' }>()({
  initial: 'idle',
  states: { idle: { on: { GO: () => anyNext() } }, done: {}, never: {} },
})`)[0]!
      strictEqual(anyGraph.complete, false)
      deepStrictEqual(anyGraph.unknown, [{ from: 'idle', on: 'GO' }])
      ok(anyGraph.text.includes('idle             GO                 → ?'), anyGraph.text)
      deepStrictEqual(messages(anyGraph), ['could not statically read moves of GO in idle (returns any)'])
      deepStrictEqual(
        anyGraph.findings.map((f) => f.kind),
        ['uncertain'],
      )

      const mixed = graphsIn(`
declare const flag: boolean
declare const ext: { data: { n: number } }
type Shape = { data: { n: number }; states: { idle: {}; done: {}; never: {} } }
export const s = state<Shape, { type: 'GO' }>()({
  data: { n: 0 }, initial: 'idle',
  states: { idle: { on: { GO: () => (flag ? { at: 'done' } : ext) } }, done: {}, never: {} },
})`)[0]!
      strictEqual(mixed.complete, false)
      deepStrictEqual(mixed.unknown, [{ from: 'idle', on: 'GO' }])
      ok(mixed.text.includes('idle             GO                 → done | ?'), mixed.text)
      deepStrictEqual(messages(mixed), ['could not statically read moves of GO in idle (value is declared elsewhere)'])
      deepStrictEqual(
        mixed.findings.map((f) => f.kind),
        ['uncertain'],
      )
    },
  ],
  [
    'skipped definitions are reported via onSkipped as GraphFinding and CLI stderr, and empty files warn on stderr',
    () => {
      const skipped: GraphFinding[] = []
      const gs = written(
        `type S = { states: { a: {}; b: {} } }
// @ts-expect-error deliberate negative test
export const s = state<S>()({ initial: 'z', states: { a: {}, b: {} } })`,
        {},
        (file) =>
          analyseGraphs([file], {
            tsconfig: join(root, 'tsconfig.json'),
            onSkipped: (entry) => skipped.push(entry),
          }).get(file) ?? [],
      )
      deepStrictEqual(gs, [])
      strictEqual(skipped.length, 1)
      strictEqual(skipped[0]!.kind, 'uncertain')
      ok(skipped[0]!.message.includes('@ts-expect-error'), skipped[0]!.message)

      const skippedCli = written(
        `type S = { states: { a: {}; b: {} } }
// @ts-expect-error deliberate negative test
export const s = state<S>()({ initial: 'z', states: { a: {}, b: {} } })`,
        {},
        (file) => runCli('--tsconfig', join(root, 'tsconfig.json'), file),
      )
      strictEqual(skippedCli.status, 0)
      ok(skippedCli.err.includes('Skipped ') && skippedCli.err.includes('@ts-expect-error'), skippedCli.err)

      const emptyCli = written(`export const n = 1`, {}, (file) =>
        runCli('--tsconfig', join(root, 'tsconfig.json'), file),
      )
      strictEqual(emptyCli.status, 0)
      ok(emptyCli.err.includes('No state definitions found in '), emptyCli.err)
    },
  ],
  [
    'strict mode flags unfollowed object-returning calls (ports, interface methods, ambient functions) while default mode marks incomplete without suppressing defects',
    () => {
      const source = `
type Data = { data: { n: number } }
interface Port { bump(): Data }
declare const port: Port
declare function ambientBump(): Data
type Shape = { data: { n: number }; states: { idle: {}; done: {} } }
export function make(fn: () => Data) {
  return state<Shape, { type: 'PARAM' } | { type: 'IFACE' } | { type: 'AMBIENT' }>()({
    data: { n: 0 }, initial: 'idle',
    states: {
      idle: { on: { PARAM: () => fn(), IFACE: () => port.bump(), AMBIENT: () => ambientBump() } },
      done: {},
    },
  })
}`
      const normal = graphsIn(source)[0]!
      strictEqual(normal.complete, false)
      deepStrictEqual(normal.unknown, [])
      deepStrictEqual(dead(messages(normal)), ['done is never entered'])

      const strictGraph = strictGraphsIn(source)[0]!
      strictEqual(strictGraph.complete, false)
      deepStrictEqual(strictGraph.unknown, [
        { from: 'idle', on: 'PARAM' },
        { from: 'idle', on: 'IFACE' },
        { from: 'idle', on: 'AMBIENT' },
      ])
      deepStrictEqual(dead(messages(strictGraph)), [])
      ok(strictGraph.findings.every((f) => f.kind === 'uncertain'))
      ok(messages(strictGraph).some((m) => m.includes('unfollowed call fn')))
      ok(messages(strictGraph).some((m) => m.includes('unfollowed call port.bump')))
      ok(messages(strictGraph).some((m) => m.includes('unfollowed call ambientBump')))
    },
  ],
  [
    'CLI --check exits 1 only on defect findings while --strict exits 1 on uncertain, incomplete, or empty files',
    () => {
      const deadSource = `
type S = { states: { a: {}; b: {} } }
export const s = state<S>()({ initial: 'a', states: { a: {}, b: {} } })`
      const uncertainSource = `
type S = { states: { a: {}; b: {} } }
export const s = state<S, { type: 'GO' }>()({ initial: 'a', on: { GO: (): any => ({ at: 'b' }) }, states: { a: {}, b: {} } })`
      const cleanSource = `
type S = { states: { a: {}; b: {} } }
export const s = state<S, { type: 'GO' }>()({ initial: 'a', on: { GO: () => ({ at: 'b' }) }, states: { a: {}, b: {} } })`
      const portSource = `
declare function ext(): { data: { n: number } }
type S = { data: { n: number }; states: { a: {} } }
export const s = state<S, { type: 'GO' }>()({ data: { n: 0 }, initial: 'a', on: { GO: () => ext() }, states: { a: {} } })`
      const unreadOnSource = `
declare const handlers: Record<string, () => void>
type S = { states: { a: {} } }
export const s = state<S, { type: 'GO' }>()({ initial: 'a', states: { a: { on: { ...handlers } } } })`
      const emptySource = `export const empty = 1`
      const cli = (src: string, ...flags: string[]): { out: string; status: number; err: string } =>
        written(src, {}, (file) => runCli('--tsconfig', join(root, 'tsconfig.json'), ...flags, file))
      strictEqual(cli(deadSource).status, 0)
      strictEqual(cli(deadSource, '--check').status, 1)
      strictEqual(cli(deadSource, '--strict').status, 1)
      strictEqual(cli(uncertainSource).status, 0)
      strictEqual(cli(uncertainSource, '--check').status, 0)
      strictEqual(cli(uncertainSource, '--strict').status, 1)
      const unreadCheck = cli(unreadOnSource, '--check')
      strictEqual(unreadCheck.status, 0)
      ok(!unreadCheck.out.includes('nothing takes GO'), unreadCheck.out)
      strictEqual(cli(unreadOnSource, '--strict').status, 1)
      strictEqual(cli(cleanSource, '--check').status, 0)
      strictEqual(cli(cleanSource, '--strict').status, 0)
      strictEqual(cli(portSource, '--check').status, 0)
      strictEqual(cli(portSource, '--strict').status, 1)
      strictEqual(cli(emptySource).status, 0)
      strictEqual(cli(emptySource, '--check').status, 0)
      const strictEmpty = cli(emptySource, '--strict')
      strictEqual(strictEmpty.status, 1)
      ok(strictEmpty.err.includes('No state definitions found in '), strictEmpty.err)
      const multiStrict = written(cleanSource, { 'empty.ts': emptySource }, (cleanFile) =>
        runCli('--tsconfig', join(root, 'tsconfig.json'), '--strict', cleanFile, join(cleanFile, '..', 'empty.ts')),
      )
      strictEqual(multiStrict.status, 1)
      ok(multiStrict.err.includes('No state definitions found in '), multiStrict.err)
    },
  ],
  [
    'timer-less graphs stay complete with named handlers and scope passing, while timed graphs report scope escape',
    () => {
      const [timerless, timed] = graphsIn(`
const go = () => ({ at: 'done' as const })
const doWork = (_: unknown) => {}
type PlainShape = { states: { idle: {}; done: {} } }
export const plain = state<PlainShape, { type: 'GO' }>()({
  initial: 'idle',
  states: { idle: { on: { GO: go }, run: (s) => doWork(s) }, done: {} },
})
type TimedShape = { arms: { t: 'single' }; states: { idle: {}; done: {} } }
export const withTimer = state<TimedShape, { type: 'GO' }>()({
  initial: 'idle',
  arms: ({ single }) => ({ t: single({ after: 50 }) }),
  states: { idle: { on: { GO: () => ({ at: 'done' }) }, run: (s) => doWork(s) }, done: {} },
})`)
      strictEqual(timerless!.complete, true)
      deepStrictEqual(timerless!.findings, [])
      strictEqual(timed!.complete, false)
      deepStrictEqual(messages(timed!), ['could not statically read which timers idle arms'])
    },
  ],
  [
    'answers returning any and non-literal arm options report uncertainty without silent incompleteness',
    () => {
      const [ansAny, armOpts, armOptsExpired] = graphsIn(`
type AnsShape = { states: { idle: {}; done: {} } }
export const ansAny = state<AnsShape, never, { GET: { args: {}; answer: number } }>()({
  initial: 'idle',
  states: { idle: { answers: { GET: (): any => 1 } }, done: {} },
})
const opts = { after: 100 }
export const armOpts = state<{ arms: { t: 'single' } }, { type: 'GO' }>()({
  arms: ({ single }) => ({ t: single(opts) }),
  on: { GO: (_, { arm }) => { arm('t') } },
})
const optsWithExpired = { after: 100, expired: () => {} }
export const armOptsExpired = state<{ arms: { t: 'single' } }, { type: 'GO' }>()({
  arms: ({ single }) => ({ t: single(optsWithExpired) }),
  on: { GO: (_, { arm }) => { arm('t') } },
})`)
      strictEqual(ansAny!.complete, false)
      deepStrictEqual(ansAny!.unknown, [{ from: 'idle', on: 'GET (answering)' }])
      deepStrictEqual(messages(ansAny!), ['could not statically read moves of GET (answering) in idle (returns any)'])
      strictEqual(armOpts!.complete, false)
      deepStrictEqual(messages(armOpts!), ['could not statically read arms.t'])
      strictEqual(armOptsExpired!.complete, false)
      deepStrictEqual(armOptsExpired!.stays, ['GO'])
      deepStrictEqual(armOptsExpired!.unknown, [{ from: 'anywhere', on: 't (expired)' }])
      deepStrictEqual(messages(armOptsExpired!), ['could not statically read arms.t'])
    },
  ],
  [
    'arms and loads deduplicate dynamic move targets and distinguish computed properties from spreads',
    () => {
      const [armDyn, loadDyn, computed] = graphsIn(`
declare const k: string
type Net = { systems: { svc: { events: never; asks: { X: { args: {}; answer: void } } } }; surfaces: {}; views: {} }
type Shape = { arms: { t: 'single' }; states: { a: {}; b: {} } }
export const armDyn = state<Shape, { type: 'GO' }>()({
  initial: 'a',
  arms: ({ single }) => ({ t: single({ after: 50, expired: (): { at?: string } => ({}) as never }) }),
  on: { GO: (_, { arm }) => { arm('t') } },
  states: { a: {}, b: {} },
})
export const loadDyn = forNet<Net>()<{ states: { a: {}; b: {} } }, never>()({
  initial: 'a',
  loads: (load) => ({ got: load('svc', 'X', { from: [], done: (): { at?: string } => ({}) as never }) }),
  states: { a: {}, b: {} },
})
export const computed = forNet<Net>()<Shape, { type: 'GO' }>()({
  initial: 'a',
  arms: ({ single }) => ({ t: single({ after: 50, [k]: 1 }) }),
  loads: (load) => ({ got: load('svc', 'X', { from: [], done: () => {}, [k]: 1 }) }),
  on: { GO: (_, { arm }) => { arm('t') } },
  states: { a: {}, b: {} },
})`)
      const armDynMsgs = messages(armDyn!).filter((m) => m.startsWith('dynamic move target in '))
      strictEqual(armDynMsgs.length, 1, armDynMsgs.join('; '))
      const loadDynMsgs = messages(loadDyn!).filter((m) => m.startsWith('dynamic move target in '))
      strictEqual(loadDynMsgs.length, 1, loadDynMsgs.join('; '))
      deepStrictEqual(messages(computed!), [
        'computed property [k] in arms.t could not be statically read',
        'computed property [k] in loads.got could not be statically read',
      ])
    },
  ],
  [
    'unread handler tables mark entries unknown instead of stays, accessors report uncertainty, and unknown deduplicates',
    () => {
      const [extTable, spreadTable, accessors, dupUnknown] = graphsIn(`
const extOn = { GO: () => {} }
const anyFn: any = () => {}
type Shape = { states: { idle: {}; done: {} } }
export const extTable = state<Shape, { type: 'GO' }>()({
  initial: 'idle',
  states: { idle: { on: extOn }, done: {} },
})
export const spreadTable = state<Shape, { type: 'GO' }>()({
  initial: 'idle',
  states: { idle: { on: { ...extOn } }, done: {} },
})
export const accessors = state<Shape, never>()({
  initial: 'idle',
  get on(): any { return {} },
  states: { get idle(): any { return {} }, done: {} },
})
export const dupUnknown = state<Shape & { internal: { type: 'GO' } }, { type: 'GO' }>()({
  initial: 'idle',
  on: { GO: anyFn },
  internal: { GO: anyFn },
  states: { idle: {}, done: {} },
})`)
      strictEqual(extTable!.complete, false)
      deepStrictEqual(extTable!.stays, [])
      deepStrictEqual(extTable!.unknown, [{ from: 'idle', on: 'GO' }])
      strictEqual(spreadTable!.complete, false)
      deepStrictEqual(spreadTable!.stays, [])
      deepStrictEqual(spreadTable!.unknown, [{ from: 'idle', on: 'GO' }])
      strictEqual(accessors!.complete, false)
      deepStrictEqual(messages(accessors!), ['could not statically read on', 'could not statically read state idle'])
      deepStrictEqual(dupUnknown!.unknown, [{ from: 'anywhere', on: 'GO' }])
    },
  ],
  [
    'skipped parent does not analyse or double-skip inline child, reports exact directive, and deduplicates duplicate files',
    () => {
      const skipped: GraphFinding[] = []
      const src = `
type Child = { states: { x: {}; y: {} } }
type Parent = { starts: { child: Child }; states: { a: {}; b: {} } }
// @ts-expect-error deliberate skipped parent
export const parent = state<Parent>()({
  initial: 'z',
  starts: ({ one }) => ({ child: one(state<Child>()({ initial: 'x', states: { x: {}, y: {} } })) }),
  states: { a: {}, b: {} },
})
// @ts-ignore deliberate ts-ignore skip
export const ignored = state<Child>()({ initial: 'z', states: { x: {}, y: {} } })`
      const gs = written(
        src,
        {},
        (file) =>
          analyseGraphs([file, file], {
            tsconfig: join(root, 'tsconfig.json'),
            onSkipped: (entry) => skipped.push(entry),
          }).get(file) ?? [],
      )
      deepStrictEqual(gs, [])
      deepStrictEqual(
        skipped.map((entry) => [entry.kind, entry.message]),
        [
          ['uncertain', 'suppressed by @ts-expect-error directive'],
          ['uncertain', 'suppressed by @ts-ignore directive'],
        ],
      )
      const cli = written(src, {}, (file) => runCli('--tsconfig', join(root, 'tsconfig.json'), file, file))
      strictEqual(cli.status, 0)
      strictEqual(cli.err.trim().split('\n').length, 2, cli.err)
    },
  ],
  [
    'exposes initials for root, compound, union, and dynamic initial states',
    () => {
      const [compound, dynamic] = graphsIn(`
declare const flag: boolean
declare const dynInit: any
type Compound = {
  states: {
    idle: {}
    working: { states: { fetch: {}; retry: {} } }
  }
}
export const compound = state<Compound, { type: 'GO' }>()({
  initial: 'idle',
  states: {
    idle: { on: { GO: () => ({ at: 'working' }) } },
    working: { initial: flag ? 'fetch' : 'retry', states: { fetch: {}, retry: {} } },
  },
})
export const dynamic = state<Compound, { type: 'GO' }>()({
  initial: dynInit,
  states: {
    idle: { on: { GO: () => ({ at: 'working' }) } },
    working: { initial: 'fetch', states: { fetch: {}, retry: {} } },
  },
})`)
      deepStrictEqual(compound!.initials, { '': ['idle'], working: ['fetch', 'retry'] })
      strictEqual(compound!.complete, true)
      deepStrictEqual(dynamic!.initials, { '': 'any', working: ['fetch'] })
      strictEqual(dynamic!.complete, false)
      deepStrictEqual(
        dynamic!.findings.map((f) => [f.kind, f.message]),
        [
          ['defect', 'working.retry is never entered'],
          ['uncertain', 'could not statically read initial'],
        ],
      )
    },
  ],
  [
    'unfollowed on/run calls and constructors mark complete: false while void and Object.freeze stay complete',
    () => {
      const [syncCall, asyncCall, ctorCall, voidAndFreeze] = graphsIn(`
type Data = { data: { n: number } }
type Shape = { data: { n: number }; states: { idle: {}; dead: {} } }
declare const port: { bump(): Data; bumpAsync(): Promise<Data>; log(): void }
declare class ExternalChange { data: { n: number } }
export const syncCall = state<Shape, { type: 'GO' }>()({
  data: { n: 0 }, initial: 'idle',
  states: { idle: { on: { GO: () => port.bump() } }, dead: {} },
})
export const asyncCall = state<Shape, { type: 'GO' }>()({
  data: { n: 0 }, initial: 'idle',
  states: { idle: { run: async () => await port.bumpAsync(), on: { GO: () => {} } }, dead: {} },
})
export const ctorCall = state<Shape, { type: 'GO' }>()({
  data: { n: 0 }, initial: 'idle',
  states: { idle: { on: { GO: () => new ExternalChange() } }, dead: {} },
})
export const voidAndFreeze = state<Shape, { type: 'A' } | { type: 'B' }>()({
  data: { n: 0 }, initial: 'idle',
  states: {
    idle: { on: { A: () => port.log(), B: () => Object.freeze({ data: { n: 1 } }) } },
    dead: {},
  },
})`)
      for (const g of [syncCall!, asyncCall!, ctorCall!]) {
        strictEqual(g.complete, false, g.title)
        deepStrictEqual(g.unknown, [], g.title)
        deepStrictEqual(
          g.findings.map((f) => [f.kind, f.message]),
          [['defect', 'dead is never entered']],
          g.title,
        )
      }
      strictEqual(voidAndFreeze!.complete, true)
      deepStrictEqual(voidAndFreeze!.unknown, [])
      deepStrictEqual(
        voidAndFreeze!.findings.map((f) => [f.kind, f.message]),
        [['defect', 'dead is never entered']],
      )
    },
  ],
  [
    'unfollowed answers calls with top-like return types mark complete: false while concrete shapes stay complete',
    () => {
      const [ansUnknown, ansEmpty, ansObj, ansRec, ansConcrete] = graphsIn(`
type Shape = { data: { n: number }; states: { idle: {}; dead: {} } }
declare const port: {
  getUnknown(): unknown; getEmpty(): {}; getObject(): object
  getRecord(): Record<string, unknown>; getItem(): { id: string }
}
export const ansUnknown = state<Shape, never, { GET: { args: {}; answer: unknown } }>()({
  data: { n: 0 }, initial: 'idle',
  states: { idle: { answers: { GET: () => port.getUnknown() } }, dead: {} },
})
export const ansEmpty = state<Shape, never, { GET: { args: {}; answer: {} } }>()({
  data: { n: 0 }, initial: 'idle',
  states: { idle: { answers: { GET: () => port.getEmpty() } }, dead: {} },
})
export const ansObj = state<Shape, never, { GET: { args: {}; answer: object } }>()({
  data: { n: 0 }, initial: 'idle',
  states: { idle: { answers: { GET: () => port.getObject() } }, dead: {} },
})
export const ansRec = state<Shape, never, { GET: { args: {}; answer: Record<string, unknown> } }>()({
  data: { n: 0 }, initial: 'idle',
  states: { idle: { answers: { GET: () => port.getRecord() } }, dead: {} },
})
export const ansConcrete = state<Shape, never, { GET: { args: {}; answer: { id: string } } }>()({
  data: { n: 0 }, initial: 'idle',
  states: { idle: { answers: { GET: () => port.getItem() } }, dead: {} },
})`)
      for (const g of [ansUnknown!, ansEmpty!, ansObj!, ansRec!]) {
        strictEqual(g.complete, false, g.title)
        deepStrictEqual(g.unknown, [], g.title)
        deepStrictEqual(
          g.findings.map((f) => [f.kind, f.message]),
          [['defect', 'dead is never entered']],
          g.title,
        )
      }
      strictEqual(ansConcrete!.complete, true)
      deepStrictEqual(ansConcrete!.unknown, [])
      deepStrictEqual(
        ansConcrete!.findings.map((f) => [f.kind, f.message]),
        [['defect', 'dead is never entered']],
      )
    },
  ],
  [
    'unread handler tables suppress false unhandled defects and mark plain answers unknown',
    () => {
      const [spreadOn, extOn, extAns] = graphsIn(`
type Shape = { data: { n: number }; states: { idle: {}; dead: {} } }
declare const handlers: Record<string, () => void>
declare const extAnswers: { GET: () => number }
export const spreadOn = state<Shape, { type: 'GO' }>()({
  data: { n: 0 }, initial: 'idle', states: { idle: { on: { ...handlers } }, dead: {} },
})
export const extOn = state<Shape, { type: 'GO' }>()({
  data: { n: 0 }, initial: 'idle', states: { idle: { on: handlers }, dead: {} },
})
export const extAns = state<Shape, never, { GET: { args: {}; answer: number } }>()({
  data: { n: 0 }, initial: 'idle', states: { idle: { answers: extAnswers }, dead: {} },
})`)
      for (const g of [spreadOn!, extOn!]) {
        strictEqual(g.complete, false, g.title)
        deepStrictEqual(
          g.findings.filter((f) => f.kind === 'defect'),
          [],
          g.title,
        )
        strictEqual(g.findings.length, 1, g.title)
        strictEqual(g.findings[0]!.kind, 'uncertain', g.title)
      }
      strictEqual(extAns!.complete, false)
      deepStrictEqual(extAns!.unknown, [{ from: 'idle', on: 'GET (answering)' }])
      deepStrictEqual(
        extAns!.findings.filter((f) => f.kind === 'defect'),
        [],
      )
    },
  ],
  [
    'default mode marks union type params, spread Object.freeze, and PromiseLike answers incomplete without suppressing defects',
    () => {
      const [unionParam, spreadFreeze, thenableAns] = graphsIn(`
type Data = { data: { n: number } }
type Shape = { data: { n: number }; states: { idle: {}; dead: {} } }
declare const freezeArgs: [Data]
declare const port: { getThenable(): PromiseLike<unknown> }
declare function getUnion<T extends string | object>(): T
export const unionParam = <T extends string | object>() => state<Shape, never, { GET: { args: {}; answer: T } }>()({
  data: { n: 0 }, initial: 'idle', states: { idle: { answers: { GET: () => getUnion<T>() } }, dead: {} },
})
export const spreadFreeze = state<Shape, { type: 'GO' }>()({
  data: { n: 0 }, initial: 'idle', states: { idle: { on: { GO: () => Object.freeze(...freezeArgs) } }, dead: {} },
})
export const thenableAns = state<Shape, never, { GET: { args: {}; answer: unknown } }>()({
  data: { n: 0 }, initial: 'idle', states: { idle: { answers: { GET: async () => await port.getThenable() } }, dead: {} },
})`)
      for (const g of [unionParam!, spreadFreeze!, thenableAns!]) {
        strictEqual(g.complete, false, g.title)
        deepStrictEqual(
          g.findings.map((f) => [f.kind, f.message]),
          [['defect', 'dead is never entered']],
          g.title,
        )
      }
    },
  ],
  [
    'strict mode flags awaited port calls (direct and via const) and follows awaited local async helpers',
    () => {
      const source = `
type Data = { data: { n: number } }
interface Port { bump(): Promise<Data> }
declare const port: Port
async function localNext(): Promise<Data> { return { data: { n: 1 }, at: 'done' as const } as Data }
type Shape = { data: { n: number }; states: { direct: {}; viaConst: {}; local: {}; done: {} } }
export const s = state<Shape, { type: 'B' } | { type: 'C' }>()({
  data: { n: 0 }, initial: 'direct',
  on: { B: () => ({ at: 'viaConst' }), C: () => ({ at: 'local' }) },
  states: {
    direct: { run: async () => await port.bump(), failed: () => {} },
    viaConst: { run: async () => { const next = await port.bump(); return next }, failed: () => {} },
    local: { run: async () => { const next = await localNext(); return next }, failed: () => {} },
    done: {},
  },
})`
      const normal = graphsIn(source)[0]!
      strictEqual(normal.complete, false)
      deepStrictEqual(normal.unknown, [])
      deepStrictEqual(dead(messages(normal)), [])
      ok(normal.moves.some((m) => m.from === 'local' && m.to.includes('done')))

      const strictGraph = strictGraphsIn(source)[0]!
      strictEqual(strictGraph.complete, false)
      deepStrictEqual(strictGraph.unknown, [
        { from: 'direct', on: '(its work ends)' },
        { from: 'viaConst', on: '(its work ends)' },
      ])
      ok(strictGraph.findings.every((f) => f.kind === 'uncertain'))
      ok(messages(strictGraph).some((m) => m.includes('(its work ends) in direct (unfollowed call port.bump)')))
      ok(messages(strictGraph).some((m) => m.includes('(its work ends) in viaConst (unfollowed call port.bump)')))
    },
  ],
  [
    'strict mode flags new expressions, collapses multiline callees, and follows Object.freeze without false positives',
    () => {
      const source = `
type Data = { data: { n: number } }
declare class ExternalChange { data: { n: number } }
declare const flag: boolean
declare const portA: { bump(): Data }
declare const portB: { bump(): Data }
type Shape = { data: { n: number }; states: { idle: {}; done: {} } }
export const s = state<Shape, { type: 'NEW' } | { type: 'MULTI' } | { type: 'FREEZE' } | { type: 'GO' }>()({
  data: { n: 0 }, initial: 'idle',
  states: {
    idle: {
      on: {
        NEW: () => new ExternalChange(),
        MULTI: () => (flag\n  ? portA.bump\n  : portB.bump)(),
        FREEZE: () => Object.freeze({ data: { n: 1 } }),
        GO: () => Object.freeze({ at: 'done' as const }),
      },
    },
    done: {},
  },
})`
      const strictGraph = strictGraphsIn(source)[0]!
      strictEqual(strictGraph.complete, false)
      deepStrictEqual(strictGraph.unknown, [
        { from: 'idle', on: 'NEW' },
        { from: 'idle', on: 'MULTI' },
      ])
      ok(strictGraph.stays.includes('FREEZE in idle'))
      ok(strictGraph.moves.some((m) => m.from === 'idle' && m.on === 'GO' && m.to.includes('done')))
      ok(strictGraph.findings.every((f) => f.kind === 'uncertain'))
      const msgs = messages(strictGraph)
      ok(
        msgs.some((m) => m.includes('unfollowed call new ExternalChange')),
        msgs.join('; '),
      )
      const multiMsg = msgs.find((m) => m.includes('MULTI in idle'))
      ok(multiMsg && !multiMsg.includes('\n'), multiMsg)
    },
  ],
  [
    'strict mode flags answers returning unknown, object, {}, Record<string, unknown>, union type params, or PromiseLike while allowing concrete shapes',
    () => {
      const source = `
interface Port {
  getUnknown(): unknown
  getObject(): object
  getEmpty(): {}
  getRecord(): Record<string, unknown>
  getAnyRecord(): Record<string, any>
  getThenable(): PromiseLike<unknown>
  getConcrete(): { x: number }
  getNumRecord(): Record<string, number>
  getDate(): Date
  getMap(): Map<string, number>
}
declare const port: Port
declare function getUnion<T extends string | object>(): T
type Asks = {
  U: { args: {}; answer: unknown }; O: { args: {}; answer: object }; E: { args: {}; answer: {} }
  R: { args: {}; answer: Record<string, unknown> }; A: { args: {}; answer: Record<string, any> }
  TH: { args: {}; answer: unknown }
  C: { args: {}; answer: { x: number } }; N: { args: {}; answer: Record<string, number> }
  D: { args: {}; answer: Date }; M: { args: {}; answer: Map<string, number> }
}
export const s = state<{ states: { a: {} } }, never, Asks>()({
  initial: 'a',
  answers: {
    U: () => port.getUnknown(), O: () => port.getObject(), E: () => port.getEmpty(),
    R: () => port.getRecord(), A: () => port.getAnyRecord(),
    TH: async () => await port.getThenable(),
    C: () => port.getConcrete(), N: () => port.getNumRecord(), D: () => port.getDate(), M: () => port.getMap(),
  },
  states: { a: {} },
})
export const genericS = <T extends string | object>() =>
  state<{ states: { a: {} } }, never, { UP: { args: {}; answer: T } }>()({
    initial: 'a',
    answers: { UP: () => getUnion<T>() },
    states: { a: {} },
  })`
      const [strictGraph, strictGeneric] = strictGraphsIn(source)
      strictEqual(strictGraph!.complete, false)
      deepStrictEqual(strictGraph!.unknown, [
        { from: 'anywhere', on: 'U (answering)' },
        { from: 'anywhere', on: 'O (answering)' },
        { from: 'anywhere', on: 'E (answering)' },
        { from: 'anywhere', on: 'R (answering)' },
        { from: 'anywhere', on: 'A (answering)' },
        { from: 'anywhere', on: 'TH (answering)' },
      ])
      ok(strictGraph!.findings.every((f) => f.kind === 'uncertain'))
      strictEqual(strictGeneric!.complete, false)
      deepStrictEqual(strictGeneric!.unknown, [{ from: 'anywhere', on: 'UP (answering)' }])
      ok(strictGeneric!.findings.every((f) => f.kind === 'uncertain'))
    },
  ],
  [
    'CLI --strict fails on skipped definitions while --check stays 0, supports --, and tools/graph.mts --check/--strict delegates',
    () => {
      const skippedSrc = `
type S = { states: { a: {}; b: {} } }
// @ts-expect-error deliberate skip
export const s = state<S>()({ initial: 'z', states: { a: {}, b: {} } })`
      const defaultSkipped = written(skippedSrc, {}, (file) => runCli('--tsconfig', join(root, 'tsconfig.json'), file))
      strictEqual(defaultSkipped.status, 0)
      ok(defaultSkipped.err.includes('Skipped '), defaultSkipped.err)
      const checkSkipped = written(skippedSrc, {}, (file) =>
        runCli('--tsconfig', join(root, 'tsconfig.json'), '--check', file),
      )
      strictEqual(checkSkipped.status, 0)
      ok(checkSkipped.err.includes('Skipped '), checkSkipped.err)
      const strictSkipped = written(skippedSrc, {}, (file) =>
        runCli('--tsconfig', join(root, 'tsconfig.json'), '--strict', file),
      )
      strictEqual(strictSkipped.status, 1)
      ok(strictSkipped.err.includes('Skipped '), strictSkipped.err)

      const deadSrc = `
type S = { states: { a: {}; b: {} } }
export const s = state<S>()({ initial: 'a', states: { a: {}, b: {} } })`
      const endOpts = written(deadSrc, {}, (file) =>
        runCli('--tsconfig', join(root, 'tsconfig.json'), '--check', '--', file),
      )
      strictEqual(endOpts.status, 1)
      ok(endOpts.out.includes('b is never entered'), endOpts.out)

      const literalDashFile = runCli('--', '--check')
      strictEqual(literalDashFile.status, 1)
      ok(literalDashFile.err.includes('No such file:'), literalDashFile.err)
      ok(literalDashFile.err.includes('--check'), literalDashFile.err)

      const toolCheck = written(deadSrc, {}, (file) =>
        graph('--tsconfig', join(root, 'tsconfig.json'), '--check', file),
      )
      strictEqual(toolCheck.status, 1, toolCheck.err)
      ok(toolCheck.out.includes('b is never entered'), toolCheck.out)

      const toolStrictUsage = graph('--strict')
      strictEqual(toolStrictUsage.status, 1)
      ok(toolStrictUsage.err.includes('[--strict] <file...>'), toolStrictUsage.err)
    },
  ],
  [
    'property accesses on literals, source helpers, unfollowed calls, awaited calls, and new expressions stay sound',
    () => {
      const source = `
type Data = { data: { n: number } }
type Shape = { data: { n: number }; states: { a: {}; b: {}; c: {} } }
const toB = { data: { n: 1 }, at: 'b' as const }
function getBox(): { next: Data } { return { next: toB } }
declare const port: { getBox(): { next: Data }; getBoxAsync(): Promise<{ next: Data }>; getBoxUnknown(): { val: unknown } }
declare class ExtBox { next: Data }
export const lit = state<Shape, { type: 'GO' }>()({
  data: { n: 0 }, initial: 'a', on: { GO: () => ({ next: toB } as { next: Data }).next }, states: { a: {}, b: {}, c: {} },
})
export const helper = state<Shape, { type: 'GO' }>()({
  data: { n: 0 }, initial: 'a', on: { GO: () => getBox().next }, states: { a: {}, b: {}, c: {} },
})
export const calls = state<Shape, { type: 'SYNC' } | { type: 'NEW' }, { GET: { args: {}; answer: unknown } }>()({
  data: { n: 0 }, initial: 'a',
  on: { SYNC: () => port.getBox().next, NEW: () => new ExtBox().next },
  answers: { GET: () => port.getBoxUnknown().val },
  states: { a: { run: async () => (await port.getBoxAsync()).next, failed: () => {} }, b: {}, c: {} },
})`
      const [lit, helper, calls] = graphsIn(source)
      for (const g of [lit!, helper!]) {
        strictEqual(g.complete, true, g.title)
        deepStrictEqual(g.moves, [{ from: 'anywhere', on: 'GO', to: ['b'] }], g.title)
        deepStrictEqual(dead(messages(g)), ['c is never entered'], g.title)
      }
      strictEqual(calls!.complete, false)
      deepStrictEqual(calls!.unknown, [])
      const strictCalls = strictGraphsIn(source)[2]!
      deepStrictEqual(strictCalls.unknown, [
        { from: 'anywhere', on: 'SYNC' },
        { from: 'anywhere', on: 'NEW' },
        { from: 'a', on: '(its work ends)' },
        { from: 'anywhere', on: 'GET (answering)' },
      ])
      const msgs = messages(strictCalls)
      ok(msgs.some((m) => m.includes('unfollowed call port.getBox')))
      ok(msgs.some((m) => m.includes('unfollowed call new ExtBox')))
      ok(msgs.some((m) => m.includes('unfollowed call port.getBoxAsync')))
      ok(msgs.some((m) => m.includes('unfollowed call port.getBoxUnknown')))
    },
  ],
  [
    'opaque declaredTypes (unknown, object, {}) and Record<string, ...> leaves stay sound without false positives',
    () => {
      const [unk, obj, emp, recUnk, recLit, recNum] = graphsIn(`
type Shape = { data: { n: number }; states: { a: {}; b: {}; c: {} } }
function isA(x: unknown): x is { at: 'a' } { return Boolean(x) }
declare function mutate(x: unknown): void
export const unk = state<Shape, { type: 'GO' }>()({
  data: { n: 0 }, initial: 'a',
  on: { GO: () => { const x: unknown = { at: 'a' }; if (isA(x)) { mutate(x); return x } return undefined } },
  states: { a: {}, b: {}, c: {} },
})
export const obj = state<Shape, { type: 'GO' }>()({
  data: { n: 0 }, initial: 'a',
  on: { GO: () => { const x: object = { at: 'a' }; if (isA(x)) { mutate(x); return x } return undefined } },
  states: { a: {}, b: {}, c: {} },
})
export const emp = state<Shape, { type: 'GO' }>()({
  data: { n: 0 }, initial: 'a',
  on: { GO: () => { const x: {} = { at: 'a' }; if (isA(x)) { mutate(x); return x } return undefined } },
  states: { a: {}, b: {}, c: {} },
})
export const recUnk = state<Shape, { type: 'GO' }>()({
  data: { n: 0 }, initial: 'a',
  on: { GO: () => { const box: { next: Record<string, unknown> } = { next: { at: 'a' } }; if (isA(box.next)) { mutate(box); return box.next } return undefined } },
  states: { a: {}, b: {}, c: {} },
})
export const recLit = state<Shape, { type: 'GO' }>()({
  data: { n: 0 }, initial: 'a',
  on: { GO: () => { const box: { next: Record<string, 'a' | 'b'> } = { next: { at: 'a' } }; if (box.next.at === 'a') { mutate(box); return box.next } return undefined } },
  states: { a: {}, b: {}, c: {} },
})
export const recNum = state<Shape, never, { GET: { args: {}; answer: Record<string, number> } }>()({
  data: { n: 0 }, initial: 'a',
  answers: { GET: () => { const box: { next: Record<string, number> } = { next: { n: 1 } }; mutate(box); return box.next } },
  states: { a: {}, b: {}, c: {} },
})`)
      for (const g of [unk!, obj!, emp!, recUnk!]) {
        strictEqual(g.complete, false, g.title)
        deepStrictEqual(g.unknown, [{ from: 'anywhere', on: 'GO' }], g.title)
        deepStrictEqual(dead(messages(g)), [], g.title)
      }
      strictEqual(recLit!.complete, true)
      deepStrictEqual(recLit!.moves, [{ from: 'anywhere', on: 'GO', to: ['a', 'b'] }])
      deepStrictEqual(dead(messages(recLit!)), ['c is never entered'])
      strictEqual(recNum!.complete, true)
      deepStrictEqual(recNum!.unknown, [])
    },
  ],
  [
    'multi-hop const aliases after narrowing stay sound and preserve unfollowed calls',
    () => {
      const source = `
type Data = { data: { n: number } }
type Shape = { data: { n: number }; states: { a: {}; b: {}; c: {} } }
declare const port: { bump(): Data }
export const alias = state<Shape, { type: 'GO' }>()({
  data: { n: 0 }, initial: 'a',
  on: { GO: () => { const x: { at: 'a' } | { at: 'b' } = { at: 'a' }; if (x.at === 'a') { const y = x; const z = y; Object.assign(x, { at: 'b' }); return z } return undefined } },
  states: { a: {}, b: {}, c: {} },
})
export const callAlias = state<Shape, { type: 'GO' }>()({
  data: { n: 0 }, initial: 'a',
  on: { GO: () => { const x = port.bump(); const y = x; return y } },
  states: { a: {}, b: {}, c: {} },
})`
      const [alias, callAlias] = graphsIn(source)
      deepStrictEqual(alias!.moves, [{ from: 'anywhere', on: 'GO', to: ['a', 'b'] }])
      deepStrictEqual(dead(messages(alias!)), ['c is never entered'])
      strictEqual(callAlias!.complete, false)
      const strictCall = strictGraphsIn(source)[1]!
      deepStrictEqual(strictCall.unknown, [{ from: 'anywhere', on: 'GO' }])
      ok(messages(strictCall).some((m) => m.includes('unfollowed call port.bump')))
    },
  ],
  [
    'destructured const bindings (object, array, defaults, unfollowed calls) and for-of const loops stay sound',
    () => {
      const source = `
type Data = { data: { n: number } }
type Shape = { data: { n: number }; states: { a: {}; b: {}; c: {} } }
const toB = { data: { n: 1 }, at: 'b' as const }
declare const emptyBox: { next?: Data }
declare const port: { getBox(): { next: Data } }
declare const items: Array<{ at: 'a' } | { at: 'b' }>
export const litDestr = state<Shape, { type: 'OBJ' } | { type: 'ARR' } | { type: 'DEF' }>()({
  data: { n: 0 }, initial: 'a',
  on: {
    OBJ: () => { const { next } = { next: toB } as { next: Data }; return next },
    ARR: () => { const [x] = [toB] as [Data]; return x },
    DEF: () => { const { next = toB } = emptyBox; return next },
  },
  states: { a: {}, b: {}, c: {} },
})
export const escapedDestr = state<Shape, { type: 'MUT' } | { type: 'LOOP' }>()({
  data: { n: 0 }, initial: 'a',
  on: {
    MUT: () => { const box: { next: { at: 'a' } | { at: 'b' } } = { next: { at: 'a' } }; const { next } = box; if (next.at === 'a') { Object.assign(next, { at: 'b' }); return next } return undefined },
    LOOP: () => { for (const x of items) { if (x.at === 'a') { Object.assign(x, { at: 'b' }); return x } } return undefined },
  },
  states: { a: {}, b: {}, c: {} },
})
export const callDestr = state<Shape, { type: 'GO' }>()({
  data: { n: 0 }, initial: 'a',
  on: { GO: () => { const { next } = port.getBox(); return next } },
  states: { a: {}, b: {}, c: {} },
})`
      const [litDestr, escapedDestr, callDestr] = graphsIn(source)
      deepStrictEqual(litDestr!.moves, [
        { from: 'anywhere', on: 'OBJ', to: ['b'] },
        { from: 'anywhere', on: 'ARR', to: ['b'] },
        { from: 'anywhere', on: 'DEF', to: ['b'] },
      ])
      deepStrictEqual(escapedDestr!.moves, [
        { from: 'anywhere', on: 'MUT', to: ['a', 'b'] },
        { from: 'anywhere', on: 'LOOP', to: ['a', 'b'] },
      ])
      deepStrictEqual(dead(messages(escapedDestr!)), ['c is never entered'])
      strictEqual(callDestr!.complete, false)
      const strictCall = strictGraphsIn(source)[2]!
      deepStrictEqual(strictCall.unknown, [{ from: 'anywhere', on: 'GO' }])
      ok(messages(strictCall).some((m) => m.includes('unfollowed call port.getBox')))
    },
  ],
  [
    'in-place leaf mutations on local let, outer let, and helper parameters stay sound',
    () => {
      const [localLet, outerLet, paramMut] = graphsIn(`
type AB = { at: 'a' } | { at: 'b' }
type Shape = { states: { a: {}; b: {}; c: {} } }
let shared: AB = { at: 'a' }
const mutateShared = () => { Object.assign(shared, { at: 'b' }) }
function pick(next: AB) { if (next.at === 'a') { Object.assign(next, { at: 'b' }); return next } return undefined }
export const localLet = state<Shape, { type: 'GO' }>()({
  initial: 'a',
  on: { GO: () => { let x: AB = { at: 'a' }; if (x.at === 'a') { Object.assign(x, { at: 'b' }); return x } return undefined } },
  states: { a: {}, b: {}, c: {} },
})
export const outerLet = state<Shape, { type: 'GO' }>()({
  initial: 'a',
  on: { GO: () => { if (shared.at === 'a') { mutateShared(); return shared } return undefined } },
  states: { a: {}, b: {}, c: {} },
})
export const paramMut = state<Shape, { type: 'GO' }>()({
  initial: 'a',
  on: { GO: () => pick({ at: 'a' }) },
  states: { a: {}, b: {}, c: {} },
})`)
      for (const g of [localLet!, outerLet!, paramMut!]) {
        deepStrictEqual(g.moves, [{ from: 'anywhere', on: 'GO', to: ['a', 'b'] }], g.title)
        deepStrictEqual(dead(messages(g)), ['c is never entered'], g.title)
      }
    },
  ],
  [
    'overridable class methods and mutated object-literal function properties are not blindly followed',
    () => {
      const source = `
type Data = { data: { n: number } }
type Shape = { data: { n: number }; states: { a: {}; b: {}; c: {} } }
const toB = { data: { n: 1 }, at: 'b' as const }
class Base { bump(): Data { return { data: { n: 1 } } } }
class Concrete { bump(): Data { return toB } }
const helpers = { fn: (): Data => ({ data: { n: 1 } }) }
helpers.fn = () => toB
export const overridden = (port: Base) => state<Shape, { type: 'GO' }>()({
  data: { n: 0 }, initial: 'a', on: { GO: () => port.bump() }, states: { a: {}, b: {}, c: {} },
})
export const concrete = state<Shape, { type: 'GO' }>()({
  data: { n: 0 }, initial: 'a', on: { GO: () => new Concrete().bump() }, states: { a: {}, b: {}, c: {} },
})
export const mutatedProp = state<Shape, { type: 'GO' }>()({
  data: { n: 0 }, initial: 'a', on: { GO: () => helpers.fn() }, states: { a: {}, b: {}, c: {} },
})`
      const [overridden, concrete, mutatedProp] = graphsIn(source)
      strictEqual(overridden!.complete, false)
      strictEqual(mutatedProp!.complete, false)
      strictEqual(concrete!.complete, true)
      deepStrictEqual(concrete!.moves, [{ from: 'anywhere', on: 'GO', to: ['b'] }])
      const [strictOver, , strictMut] = strictGraphsIn(source)
      deepStrictEqual(strictOver!.unknown, [{ from: 'anywhere', on: 'GO' }])
      ok(messages(strictOver!).some((m) => m.includes('unfollowed call port.bump')))
      deepStrictEqual(strictMut!.unknown, [{ from: 'anywhere', on: 'GO' }])
      ok(messages(strictMut!).some((m) => m.includes('unfollowed call helpers.fn')))
    },
  ],
  [
    'ambient narrow-typed object properties, outer let box initializers, and in-handler writes to outer boxes stay sound',
    () => {
      const [ambientProp, outerLetBox, outerWrite] = graphsIn(`
type Data = { data: { n: number } }
type Shape = { data: { n: number }; states: { a: {}; b: {}; c: {} } }
const toB = { data: { n: 1 }, at: 'b' as const }
declare const ambientBox: { next: Data }
let outerBox: { next: Data } = { next: toB }
const sharedBox: { next: Data } = { next: { data: { n: 0 } } }
export const ambientProp = state<Shape, { type: 'GO' }>()({
  data: { n: 0 }, initial: 'a', on: { GO: () => ambientBox.next }, states: { a: {}, b: {}, c: {} },
})
export const outerLetBox = state<Shape, { type: 'GO' }>()({
  data: { n: 0 }, initial: 'a', on: { GO: () => outerBox.next }, states: { a: {}, b: {}, c: {} },
})
export const outerWrite = state<Shape, { type: 'GO' }>()({
  data: { n: 0 }, initial: 'a',
  on: { GO: () => { sharedBox.next = toB; return sharedBox.next } },
  states: { a: {}, b: {}, c: {} },
})`)
      strictEqual(ambientProp!.complete, false)
      deepStrictEqual(ambientProp!.unknown, [{ from: 'anywhere', on: 'GO' }])
      deepStrictEqual(messages(ambientProp!), ['could not statically read moves of GO (value is declared elsewhere)'])
      for (const g of [outerLetBox!, outerWrite!]) {
        deepStrictEqual(g.moves, [{ from: 'anywhere', on: 'GO', to: ['b'] }], g.title)
        deepStrictEqual(dead(messages(g)), ['c is never entered'], g.title)
      }
    },
  ],
  [
    'escaped any-typed properties report one uncertain finding and answers catches conditional and intersection types',
    () => {
      const source = `
type Shape = { states: { a: {}; b: {} } }
declare function mutate(x: unknown): void
declare function getCond<T>(): T extends string ? object : unknown
declare function getInter<T>(): T & Record<string, unknown>
declare function getSafeCond<T>(): T extends string ? number : string
export const escapedAny = state<Shape, { type: 'GO' }>()({
  initial: 'a',
  on: { GO: () => { const box: { next: any } = { next: { at: 'a' } }; mutate(box); return box.next } },
  states: { a: {}, b: {} },
})
export const condAns = <T>() => state<Shape, never, { GET: { args: {}; answer: T extends string ? object : unknown } }>()({
  initial: 'a', answers: { GET: () => getCond<T>() }, states: { a: {}, b: {} },
})
export const interAns = <T>() => state<Shape, never, { GET: { args: {}; answer: T & Record<string, unknown> } }>()({
  initial: 'a', answers: { GET: () => getInter<T>() }, states: { a: {}, b: {} },
})
export const safeCondAns = <T>() => state<Shape, never, { GET: { args: {}; answer: T extends string ? number : string } }>()({
  initial: 'a', answers: { GET: () => getSafeCond<T>() }, states: { a: {}, b: {} },
})`
      const [escapedAny, condAns, interAns, safeCondAns] = graphsIn(source)
      deepStrictEqual(messages(escapedAny!), ['could not statically read moves of GO (returns any)'])
      strictEqual(condAns!.complete, false)
      strictEqual(interAns!.complete, false)
      strictEqual(safeCondAns!.complete, true)
      const [, strictCond, strictInter] = strictGraphsIn(source)
      deepStrictEqual(strictCond!.unknown, [{ from: 'anywhere', on: 'GET (answering)' }])
      deepStrictEqual(strictInter!.unknown, [{ from: 'anywhere', on: 'GET (answering)' }])
    },
  ],
])

function strictGraphsIn(source: string): readonly StateGraph[] {
  return written(
    source,
    {},
    (file) => analyseGraphs([file], { tsconfig: join(root, 'tsconfig.json'), strict: true }).get(file) ?? [],
  )
}

function readLetGraph(body: string, outer = ''): StateGraph {
  return graphsIn(`
type Data = { data: { n: number } }
type Shape = { data: { n: number }; states: { a: {}; b: {}; c: {} } }
const toB = { data: { n: 1 }, at: 'b' as const }
${outer}
export const s = state<Shape, { type: 'GO' }>()({
  data: { n: 0 }, initial: 'a',
  on: { GO: () => { ${body} } },
  states: { a: {}, b: {}, c: {} },
})`)[0]!
}

function readHelperGraph(handlers: string): StateGraph {
  const beside = {
    'helper.ts': `type Data = { data: { n: number } }\nconst going = { data: { n: 1 }, at: 'b' as const }\nexport function importedHelper(): Data { return going }\nexport function overloaded(x: number): Data\nexport function overloaded(x: string): Data\nexport function overloaded(x: number | string): Data { void x; return going }\n`,
    'default-helper.ts': `type Data = { data: { n: number } }\nconst going = { data: { n: 1 }, at: 'b' as const }\nexport default (): Data => going\n`,
  }
  return graphsIn(
    `
import { importedHelper, overloaded } from './helper.ts'
import defaultHelper from './default-helper.ts'
declare const flag: boolean
type Data = { data: { n: number } }
type Shape = { data: { n: number }; states: { a: {}; b: {}; c: {} } }
type Asks = { GET: { args: {}; answer: unknown } }
const going = { data: { n: 1 }, at: 'b' as const }
function fnHelper(): Data { return going }
const arrowHelper = (): Data => going
const typedArrow: () => Data = () => going
const assertedArrow = (() => going) as () => Data
const helpers = { method(): Data { return going }, prop: (): Data => going, arrowHelper }
function recHelper(n: number): Data { return n > 0 ? recHelper(n - 1) : going }
const answerMove = () => answered({ at: 'c' }, going)
const answerPlain = (): { at: 'b' } => ({ at: 'b' })
const genericGo = <T extends 'a' | 'b' | 'c'>(at: T) => ({ at })
const genericReply = <T extends 'a' | 'b' | 'c'>(at: T) => answered(1, { at })
const genericHiddenLiteral = <T>(n: T): Data => ({ data: { n: Number(n) }, at: 'b' as const })
function genericIntersectionUnion<T extends 'a' | 'b' | 'c'>(at: T): { at: 'a' } | (Data & { at: T }) { return flag ? { at: 'a' } : { data: { n: 1 }, at } }
const genericHiddenParam = <T extends 'b'>(at: T): Data => ({ data: { n: 1 }, at })
function genericDual<T extends 'a' | 'b'>(at: T, hide: true): Data
function genericDual<T extends 'a' | 'b'>(at: T, hide: false): { at: T }
function genericDual<T extends 'a' | 'b'>(at: T, hide: boolean): Data | { at: T } { return hide ? { data: { n: 1 }, at } : { at } }
function genericOverloadHide<T extends 'a' | 'b' | 'c'>(at: T): { at: 'a' } | Data
function genericOverloadHide<T extends 'a' | 'b' | 'c'>(at: T): { at: T } | Data { const res = { data: { n: 1 }, at }; return res }
const genericTypedHide: <T extends 'a' | 'b' | 'c'>(at: T) => { at: 'a' } | Data = <T extends 'a' | 'b' | 'c'>(at: T) => { const res = { data: { n: 1 }, at }; return res }
const genericAssertedHide = (<T extends 'a' | 'b' | 'c'>(at: T) => ({ data: { n: 1 }, at })) as <T extends 'a' | 'b' | 'c'>(at: T) => { at: 'a' } | Data
function genericTwoParamHide<A extends 'a' | 'b', B extends 'b' | 'c'>(a: A, b: B, useA: boolean): { at: A } | Data
function genericTwoParamHide<A extends 'a' | 'b', B extends 'b' | 'c'>(a: A, b: B, useA: boolean): { at: A } | { data: { n: number }; at: B } { return useA ? { at: a } : { data: { n: 1 }, at: b } }
function genericConditionalCollapse<T extends 'a' | 'b' | 'c', K extends 'a' | 'b'>(at: T, k: K): Data | { at: 'a' } | ({ at: T } & (K extends 'a' ? never : unknown)) { void k; const res = { data: { n: 1 }, at }; return res }
function genericConditionalDirect<T extends 'a' | 'b' | 'c', K extends 'a' | 'b'>(at: T, k: K): Data | { at: 'a' } | (K extends 'a' ? never : { at: T }) { void k; const res = { data: { n: 1 }, at }; return res }
function genericDisjointIntersection<T extends 'a' | 'b' | 'c', K extends 'a' | 'b'>(at: T, k: K): Data | { at: 'a' } | ({ at: T; kind: K } & { kind: 'b' }) { void k; const res = { data: { n: 1 }, at }; return res }
declare const narrowAt: { at: 'a' | 'b' }
function genericIntersectionNarrow<D extends object, T extends 'a' | 'b' | 'c'>(x: D, at: T): D & { at: T } { return { ...x, at } }
function genericSingleBranchConditional<T extends 'a' | 'b' | 'c', K extends 'a' | 'b'>(at: T, k: K): K extends 'a' ? { at: 'a' } : { at: T } { void k; return { at } as K extends 'a' ? { at: 'a' } : { at: T } }
let shared: { at: 'a' } | { at: 'b' } = { at: 'a' }
const mutateShared = () => { shared = { at: 'b' } }
export const s = state<Shape, { type: 'GO' }, Asks>()({
  data: { n: 0 }, initial: 'a',
  ${handlers},
  states: { a: {}, b: {}, c: {} },
})`,
    beside,
  )[0]!
}

function runKernelMoves(
  def: typeof soundnessLive,
  events: ReadonlyArray<
    | { type: 'LET' }
    | { type: 'HELPER' }
    | { type: 'PROP_CLOSURE' }
    | { type: 'PROP_ALIAS' }
    | { type: 'PROP_MUTATOR' }
    | { type: 'PROP_ASSIGN' }
    | { type: 'PROP_GUARD' }
  >,
): Array<{ on: string | undefined; to: string }> {
  const logs: StepLog[] = []
  const sys = system({ side: 'backend', log: (step) => logs.push(step) })
  events.forEach((event, index) => {
    const h = sys.start(`s${index}`, def)
    sys.send(h, event)
    strictEqual(sys.read(h).at, 'b')
  })
  sys.stop()
  return logs.flatMap((step) =>
    step.handled
      .filter((h) => h.kind === 'event' && step.changed[h.ref]?.moved)
      .map((h) => ({ on: h.name, to: step.changed[h.ref]!.at })),
  )
}

function inWork(body: string): string[] {
  return findingsIn(`
declare const client: { find(id: string, signal?: AbortSignal): Promise<string>; all(): Promise<string[]> }
declare class Cancelled extends Error {}
const note = (text: string): void => { void text }
let seen = ''
const ext: { k?: number; n: number } = { n: 0 }
export const s = state<{ states: { a: {} } }>()({
  initial: 'a',
  states: { a: { async run(scope) { const { ask, sleep, outside, signal, onExit, defer } = scope; void ask; void sleep; void outside; void signal; void onExit; void defer; void Cancelled; void seen; void ext; ${body} }, failed: () => {} } },
})`)[0]!
}
function goesOn(waited: string, to: string): string {
  return `work in a awaits ${waited} outside its scope, and goes on to ${to}: wait for it with outside((signal) => ...)`
}
function caught(to: string): string {
  return `work in a catches what a wait of its scope ends with, Cancelled among it, and goes on to ${to}: rethrow a Cancelled`
}
