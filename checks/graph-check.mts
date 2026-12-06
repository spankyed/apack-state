// Core static graph extraction, states, moves, tables, reachability, timers, work waits, aliases, and bounds.
//
//   npx vitest run checks/graph-check.mts
import { deepStrictEqual, ok, strictEqual, throws } from 'node:assert'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { formatGraphs } from '../src/graph.ts'
import { graphText } from '../src/graph/text.ts'
import { analyseGraphs, readWithoutEnd } from './analyser.mts'
import { run } from './checks.mts'
import { dead, findingsIn, graphsIn, messages, root, runCli } from './graph-helpers.mts'

await run([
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
        err: 'Name a file to print its graphs, or give [--tsconfig <path>] [--check] [--strict] [--json] [--compose] [--closed] [--unused] <file...>.\n',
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
    'inspects setup at root and in substates, recording reaches with findings: none',
    () => {
      const work = mkdtempSync(join(tmpdir(), 'apack-graph-setup-'))
      try {
        const stateIndex = join(root, 'src', 'index.ts').replaceAll('\\', '/')
        const file = join(work, 'setup.ts')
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
  setup({ tell, broadcast }) {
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
      setup: (scope) => {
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
        // `unused`, which nothing arms, is not among what the state arms: its finding says so.
        deepStrictEqual(g.arms, [
          { name: 'pulse', in: '', kind: 'single', after: '300ms', whenArmed: 'restart' },
          { name: 'timeout', in: '', kind: 'single', after: '5000ms', whenArmed: 'restart' },
          { name: 'backoff', in: '', kind: 'single', after: 'ms at arm', whenArmed: 'ignore' },
          { name: 'flash', in: '', kind: 'each', after: '200ms', whenArmed: 'restart' },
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
        ok(g.text.split('\n').includes('  arms pulse: 300ms, single'), g.text)
        ok(g.text.split('\n').includes('  arms backoff: ms at arm, single, ignored while armed'), g.text)
        ok(g.text.split('\n').includes('  arms flash: 200ms, each'), g.text)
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
        // A timer nothing arms is not among what the state arms: its finding says so.
        deepStrictEqual(graphs[0]!.arms, [
          { name: 'bare', in: '', kind: 'single', after: 'ms at arm', whenArmed: 'restart' },
        ])
        deepStrictEqual(messages(graphs[0]!), ['nothing arms dead'])
        deepStrictEqual(graphs[1]!.arms, [
          { name: 'inParens', in: '', kind: 'single', after: '100ms', whenArmed: 'restart' },
          { name: 'twice', in: '', kind: 'each', after: 'ms at arm', whenArmed: 'ignore' },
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
          { name: 'quiet', in: '', kind: 'single', after: '100ms', whenArmed: 'ignore' },
          { name: 'loud', in: '', kind: 'single', after: '100ms', whenArmed: 'restart' },
          { name: 'maybeQuiet', in: '', kind: 'single', after: '100ms', whenArmed: 'restart' },
          { name: 'later', in: '', kind: 'single', after: 'ms at arm', whenArmed: 'restart' },
          { name: 'laterShort', in: '', kind: 'each', after: 'ms at arm', whenArmed: 'restart' },
          { name: 'laterVoid', in: '', kind: 'single', after: 'ms at arm', whenArmed: 'restart' },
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
          [[{ name: 'held', in: '', kind: 'single', after: 'after', whenArmed: 'restart' }]],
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
        deepStrictEqual(graphs[6]!.arms, [
          { name: 'pulse', in: 'active', kind: 'single', after: '100ms', whenArmed: 'restart' },
        ])
        ok(graphs[6]!.text.split('\n').includes('    arms pulse: 100ms, single'), graphs[6]!.text)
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
export const bySetup = state<Three, never>()({
  initial: 'live', arms: ({ single }) => ({ t: single({ after: 100 }) }),
  states: { live: {}, dead: { setup: ({ arm }) => { arm('t') } }, beyond: {} },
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
  states: { live: { setup: () => {}, failed: (_, { arm }) => { arm('t'); return { at: 'beyond' } } }, beyond: {} },
})
export const bySetup = state<{ arms: { t: 'single' } }, never>()({ arms: ({ single }) => ({ t: single({ after: 100 }) }), setup: ({ arm }) => { arm('t') } })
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
          [
            'could not statically read (its work fails) in live',
            'beyond may be entered by (its work fails) in live, which could not be read',
          ],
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
      deepStrictEqual(starts('some'), [
        'p.y.z2 is never entered',
        q,
        'could not statically read initial in p: some is any; give it a type that names the state names',
      ])
      // Entered only at a state inside it, it is not entered at what it starts at.
      deepStrictEqual(starts('none'), [
        'p.x is never entered',
        'p.y is never entered, so nothing enters p.y.z, p.y.z2',
        q,
      ])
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
        [['one: work, from id', 'each: work, each ids'], ['save: work, single'], []],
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
            `declare const extra: Record<string, never>`,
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
        // What a return could not be read as is said where the value is, with what to do about it.
        deepStrictEqual(second!.findings, [
          {
            kind: 'uncertain',
            message:
              'spread in definition could not be statically read: extra is not an object literal written out, or a const one nothing writes; spread one, or write its entries out',
            file,
            line: 23,
            column: 3,
          },
          {
            kind: 'uncertain',
            message: 'could not statically read moves of GO: anyAt is any; give it a type that names the state names',
            file,
            line: 25,
            column: 22,
          },
          {
            kind: 'uncertain',
            message: 'orphan may be entered by GO, definition, which could not be read',
            file,
            line: 27,
            column: 23,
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
        `const sig = scope.signal; await client.all(); if (sig.aborted) return; note('y')`,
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
        [`const save = (_: unknown): void => {}; await client.all(); save(rootSignal)`, 'save(rootSignal)'],
        [`const save = (_: unknown): void => {}; await client.all(); save(scope.rootSignal)`, 'save(scope.rootSignal)'],
        [`await client.all(); if (rootSignal.aborted) return; note('y')`, `note('y')`],
        [`await client.all(); if (scope.rootSignal.aborted) return; note('y')`, `note('y')`],
        [`await client.all(); rootSignal.throwIfAborted(); note('y')`, `rootSignal.throwIfAborted()`],
        [`const rs = scope.rootSignal; await client.all(); if (rs.aborted) return; note('y')`, `note('y')`],
        [`const rs = rootSignal; await client.all(); rs.throwIfAborted(); note('y')`, `rs.throwIfAborted()`],
        [`const c = new AbortController(); await client.all(); if (c.signal.aborted) return; note('y')`, `note('y')`],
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
    'program and tsconfig caches invalidate when package.json types change or an extended tsconfig appears',
    () => {
      const work = mkdtempSync(join(tmpdir(), 'apack-graph-cache-'))
      try {
        const stateIndex = join(root, 'src', 'index.ts').replaceAll('\\', '/')
        const pkgDir = join(work, 'node_modules', 'demo-pkg')
        mkdirSync(pkgDir, { recursive: true })
        writeFileSync(join(pkgDir, 'a.d.ts'), `export declare const next: { at: 'a' }\n`)
        writeFileSync(join(pkgDir, 'b.d.ts'), `export declare const next: { at: 'b' }\n`)
        writeFileSync(join(pkgDir, 'package.json'), JSON.stringify({ name: 'demo-pkg', types: './a.d.ts' }))
        writeFileSync(
          join(work, 'tsconfig.json'),
          JSON.stringify({ extends: './base', compilerOptions: { module: 'NodeNext', moduleResolution: 'NodeNext' } }),
        )
        const file = join(work, 'states.ts')
        writeFileSync(
          file,
          `import { state } from '${stateIndex}'\nimport { next } from 'demo-pkg'\nexport const s = state<{ states: { a: {}; b: {} } }, { type: 'GO' }>()({ initial: 'a', on: { GO: () => next }, states: { a: {}, b: {} } })\n`,
        )
        const read = () => analyseGraphs([file], { tsconfig: join(work, 'tsconfig.json') }).get(file)![0]!
        deepStrictEqual(read().moves, [{ from: 'anywhere', on: 'GO', to: ['a'] }])

        // Updating package.json "types" while a.d.ts still exists must not reuse a stale module resolution.
        writeFileSync(join(pkgDir, 'package.json'), JSON.stringify({ name: 'demo-pkg', types: './b.d.ts' }))
        deepStrictEqual(read().moves, [{ from: 'anywhere', on: 'GO', to: ['b'] }])

        // Creating a previously missing extended tsconfig must invalidate cached tsconfig options.
        writeFileSync(join(work, 'alias.ts'), `export const target = { at: 'a' as const }\n`)
        writeFileSync(
          join(work, 'alias-state.ts'),
          `import { state } from '${stateIndex}'\nimport { target } from '@alias'\nexport const s = state<{ states: { a: {}; b: {} } }, { type: 'GO' }>()({ initial: 'a', on: { GO: () => target }, states: { a: {}, b: {} } })\n`,
        )
        const readAlias = () =>
          analyseGraphs([join(work, 'alias-state.ts')], { tsconfig: join(work, 'tsconfig.json') }).get(
            join(work, 'alias-state.ts'),
          )![0]!
        strictEqual(readAlias().complete, false)
        writeFileSync(
          join(work, 'base.json'),
          JSON.stringify({ compilerOptions: { paths: { '@alias': ['./alias.ts'] } } }),
        )
        deepStrictEqual(readAlias().moves, [{ from: 'anywhere', on: 'GO', to: ['a'] }])
        strictEqual(readAlias().complete, true)
      } finally {
        rmSync(work, { recursive: true, force: true })
      }
    },
  ],
  [
    'getter-written arms, loads, and follows options print their property name on one line',
    () => {
      const [g] = graphsIn(`
type Net = {
  systems: { svc: { events: never; asks: { GET: { args: { n: number }; answer: number } } } }
  surfaces: {}
  views: { docs: { item: { args: { id: string }; result: string } } }
}
const net = forNet<Net>()
type Shape = { data: { n: number; ids: Record<string, true> }; arms: { pulse: 'single' } }
export const s = net<Shape, never>()({
  data: { n: 0, ids: {} },
  arms: ({ single }) => ({
    pulse: single({
      get after() {
        return 300
      },
    }),
  }),
  loads: (load) => ({
    got: load('svc', 'GET', {
      get from() {
        return ['n'] as const
      },
      args: (d) => ({ n: d.n }),
      done: () => {},
    }),
  }),
  follows: (follow) => ({
    items: follow('docs', 'item', {
      get each() {
        return 'ids' as const
      },
      args: (id) => ({ id }),
      updated: () => {},
    }),
  }),
})`)
      deepStrictEqual(g!.arms, [{ name: 'pulse', in: '', kind: 'single', after: 'after', whenArmed: 'restart' }])
      deepStrictEqual(g!.loads, ['got: svc GET, from what from names'])
      deepStrictEqual(g!.follows, ['items: docs item, each each'])
      for (const line of [...g!.arms.map((a) => a.after), ...g!.loads, ...g!.follows]) ok(!line.includes('\n'), line)
    },
  ],
  [
    'unwraps cast, satisfies, frozen, and immutable const array literals in from labels',
    () => {
      const beside = {
        'frozen-keys.ts': `export const frozenExport = Object.freeze(['q'] as const)\n`,
      }
      const [g] = graphsIn(
        `
import { frozenExport } from './frozen-keys.ts'
type Net = {
  systems: { svc: { events: never; asks: { GET: { args: { q: string; r?: string }; answer: string } } } }
  surfaces: {}
  views: {}
}
const net = forNet<Net>()
type Shape = { data: { q: string; r: string } }
const localKeys = ['q'] as const
const extra = ['r'] as const
const frozenLocal = Object.freeze(['q'] as 'q'[])
export const s = net<Shape, never>()({
  data: { q: '', r: '' },
  loads: (load) => ({
    castOne: load('svc', 'GET', { from: ['q'] as 'q'[], args: (d) => ({ q: d.q }), done: () => {} }),
    castTwo: load('svc', 'GET', { from: ['q', 'r'] as ('q' | 'r')[], args: (d) => ({ q: d.q, r: d.r }), done: () => {} }),
    sat: load('svc', 'GET', { from: ['q'] as const satisfies readonly ('q')[], args: (d) => ({ q: d.q }), done: () => {} }),
    angle: load('svc', 'GET', { from: <'q'[]>['q'], args: (d) => ({ q: d.q }), done: () => {} }),
    empty: load('svc', 'GET', { from: [] as ('q')[], args: () => ({ q: '' }), done: () => {} }),
    viaConst: load('svc', 'GET', { from: localKeys, args: (d) => ({ q: d.q }), done: () => {} }),
    viaFrozenExport: load('svc', 'GET', { from: frozenExport, args: (d) => ({ q: d.q }), done: () => {} }),
    viaFrozenLocal: load('svc', 'GET', { from: frozenLocal, args: (d) => ({ q: d.q }), done: () => {} }),
    viaSpread: load('svc', 'GET', { from: [...localKeys, ...extra], args: (d) => ({ q: d.q, r: d.r }), done: () => {} }),
  }),
})`,
        beside,
      )
      strictEqual(g!.complete, true, messages(g!).join('; '))
      deepStrictEqual(g!.findings, [])
      deepStrictEqual(g!.loads, [
        'castOne: svc GET, from q',
        'castTwo: svc GET, from q, r',
        'sat: svc GET, from q',
        'angle: svc GET, from q',
        'empty: svc GET, once',
        'viaConst: svc GET, from q',
        'viaFrozenExport: svc GET, from q',
        'viaFrozenLocal: svc GET, from q',
        'viaSpread: svc GET, from q, r',
      ])
    },
  ],
  [
    'follows local const load template spreads inside exported factory functions',
    () => {
      const [fnFactory, arrowFactory] = graphsIn(`
type Net = {
  systems: { svc: { events: never; asks: { GET: { args: [string, string]; answer: string } } } }
  surfaces: {}
  views: {}
}
const net = forNet<Net>()
type Shape = { data: { q: string }; states: { a: {}; b: {} } }
export function make(param: string) {
  const template = {
    from: ['q'] as 'q'[],
    args: (d: { q: string }): [string, string] => [param, d.q],
    done: () => undefined,
  }
  return net<Shape, { type: 'NEXT' }>()({
    data: { q: '' },
    initial: 'a',
    on: { NEXT: () => ({ at: 'b' }) },
    states: {
      a: { loads: (load) => ({ got: load('svc', 'GET', { ...template }) }) },
      b: { loads: (load) => ({ got: load('svc', 'GET', { ...template }) }) },
    },
  })
}
export const makeArrow = (param: string) => {
  const template = {
    from: ['q'] as const,
    args: (d: { q: string }): [string, string] => [param, d.q],
    done: () => undefined,
  }
  const built = net<Shape, { type: 'NEXT' }>()({
    data: { q: '' },
    initial: 'a',
    on: { NEXT: () => ({ at: 'b' }) },
    states: {
      a: { loads: (load) => ({ got: load('svc', 'GET', { ...template }) }) },
      b: { loads: (load) => ({ got: load('svc', 'GET', { ...template }) }) },
    },
  })
  return built
}`)
      for (const g of [fnFactory!, arrowFactory!]) {
        strictEqual(g.complete, true, messages(g).join('; '))
        deepStrictEqual(g.findings, [])
        deepStrictEqual(g.loads, ['got in a: svc GET, from q', 'got in b: svc GET, from q'])
      }
    },
  ],
  [
    'function initial marks all returned branches live, keeps unreachable siblings dead, and stays complete',
    () => {
      const [g] = graphsIn(`
type Feed = {
  data: { id: string | null; mode: 'x' | 'y' }
  states: {
    around: { states: { x: {}; y: {}; z: {} } }
    live: {}
    orphan: {}
  }
}
export const feed = state<Feed>()({
  data: { id: null, mode: 'x' },
  initial: (d) => (d.id ? 'around' : 'live'),
  states: {
    around: {
      initial: ({ mode }) => mode,
      states: { x: {}, y: {}, z: {} },
    },
    live: {},
    orphan: {},
  },
})`)
      strictEqual(g!.complete, true)
      deepStrictEqual(g!.initials, { '': ['around', 'live'], around: ['x', 'y'] })
      deepStrictEqual(
        g!.findings.map((f) => [f.kind, f.message]),
        [
          ['defect', 'around.z is never entered'],
          ['defect', 'orphan is never entered'],
        ],
      )
    },
  ],
  [
    'function initial written as method, const arrow, or calling a local helper is statically read',
    () => {
      const graphs = graphsIn(`
type S = { data: { flag: boolean }; states: { a: {}; b: {}; c: {} } }
const pickConst = (d: { readonly flag: boolean }) => (d.flag ? 'a' : 'b')
function pickHelper(flag: boolean) { return flag ? 'a' : 'b' }
export const byMethod = state<S>()({
  data: { flag: false },
  initial(d) { return d.flag ? 'a' : 'b' },
  states: { a: {}, b: {}, c: {} },
})
export const byConst = state<S>()({
  data: { flag: false },
  initial: pickConst,
  states: { a: {}, b: {}, c: {} },
})
export const byHelper = state<S>()({
  data: { flag: false },
  initial: (d) => pickHelper(d.flag),
  states: { a: {}, b: {}, c: {} },
})`)
      for (const g of graphs) {
        strictEqual(g.complete, true, g.title)
        deepStrictEqual(g.initials, { '': ['a', 'b'] })
        deepStrictEqual(
          g.findings.map((f) => f.message),
          ['c is never entered'],
        )
      }
    },
  ],
  [
    'loads with every resolve literal constants, keep non-literal expressions, format object options, and omit undefined',
    () => {
      const [g] = graphsIn(`
type Net = {
  systems: { svc: { events: never; asks: { PING: { args: {}; answer: string }; GET: { args: { id: string }; answer: string } } } }
  surfaces: {}
  views: {}
}
const net = forNet<Net>()
const POLL = 1000
const poll: number = 1000
const POLL_CFG = { ms: 2000, first: 'after' } as const
const pollCfg: { ms: number; first: 'after' } = { ms: 2000, first: 'after' }
type Shape = { data: { rev: number; ids: string[] } }
export const s = net<Shape, never>()({
  data: { rev: 0, ids: [] },
  loads: (load) => ({
    once: load('svc', 'PING', { every: 5000, done: () => {} }),
    emptyFrom: load('svc', 'PING', { from: [], every: 500, done: () => {} }),
    fromField: load('svc', 'PING', { from: ['rev'], every: POLL, done: () => {} }),
    nonLiteral: load('svc', 'PING', { every: poll, done: () => {} }),
    objDefault: load('svc', 'PING', { every: { ms: 500 }, done: () => {} }),
    objImmediate: load('svc', 'PING', { every: { ms: POLL, first: 'immediately' }, done: () => {} }),
    objAfter: load('svc', 'PING', { every: { ms: POLL, first: 'after' }, done: () => {} }),
    objAfterDynamic: load('svc', 'PING', { every: { ms: poll, first: 'after' }, done: () => {} }),
    constObj: load('svc', 'PING', { every: POLL_CFG, done: () => {} }),
    typedObj: load('svc', 'PING', { every: pollCfg, done: () => {} }),
    perKey: load('svc', 'GET', { each: 'ids', args: (id) => ({ id }), every: POLL, done: () => {} }),
    perKeyFrom: load('svc', 'GET', { each: 'ids', from: ['rev'], args: (id) => ({ id }), every: { ms: 750, first: 'after' }, done: () => {} }),
    local: load({ work: () => 1, every: 250, done: () => {} }),
    notPolling: load('svc', 'PING', { every: undefined, done: () => {} }),
  }),
})`)
      deepStrictEqual(g!.loads, [
        'once: svc PING, every 5000ms',
        'emptyFrom: svc PING, every 500ms',
        'fromField: svc PING, from rev, every 1000ms',
        'nonLiteral: svc PING, every poll',
        'objDefault: svc PING, every 500ms',
        'objImmediate: svc PING, every 1000ms',
        'objAfter: svc PING, every 1000ms, first after',
        'objAfterDynamic: svc PING, every poll, first after',
        'constObj: svc PING, every 2000ms, first after',
        'typedObj: svc PING, every 2000ms, first after',
        'perKey: svc GET, each ids, every 1000ms',
        'perKeyFrom: svc GET, each ids, from rev, every 750ms, first after',
        'local: work, every 250ms',
        'notPolling: svc PING, once',
      ])
      deepStrictEqual(g!.findings, [])
    },
  ],
  [
    'loads with shorthand every and ms/first properties resolve literal constants',
    () => {
      const [g] = graphsIn(`
type Net = {
  systems: { svc: { events: never; asks: { PING: { args: {}; answer: string } } } }
  surfaces: {}
  views: {}
}
const net = forNet<Net>()
const every = 1000
const ms = 500
const first = 'after'
export const s = net<{}, never>()({
  loads: (load) => ({
    shorthandEvery: load('svc', 'PING', { every, done: () => {} }),
    shorthandObj: load('svc', 'PING', { every: { ms, first }, done: () => {} }),
  }),
})`)
      deepStrictEqual(g!.loads, [
        'shorthandEvery: svc PING, every 1000ms',
        'shorthandObj: svc PING, every 500ms, first after',
      ])
      deepStrictEqual(g!.findings, [])
    },
  ],
  [
    'loads with union-annotated shorthand every and first preserve control-flow narrowing',
    () => {
      const [g] = graphsIn(`
type Net = {
  systems: { svc: { events: never; asks: { PING: { args: {}; answer: string } } } }
  surfaces: {}
  views: {}
}
const net = forNet<Net>()
const first: 'after' | 'immediately' = 'after'
let every: 1000 | 2000 = 1000
export const s = net<{}, never>()({
  loads: (load) => ({
    narrowedEvery: load('svc', 'PING', { every, done: () => {} }),
    narrowedFirst: load('svc', 'PING', { every: { ms: 500, first }, done: () => {} }),
  }),
})`)
      deepStrictEqual(g!.loads, [
        'narrowedEvery: svc PING, every 1000ms',
        'narrowedFirst: svc PING, every 500ms, first after',
      ])
      deepStrictEqual(g!.findings, [])
    },
  ],
  [
    'follows every options through const spread templates in exported factories',
    () => {
      const [objEvery, constEvery] = graphsIn(`
type Net = {
  systems: { svc: { events: never; asks: { GET: { args: [string, string]; answer: string } } } }
  surfaces: {}
  views: {}
}
const net = forNet<Net>()
const POLL = 1000
type Shape = { data: { q: string }; states: { a: {}; b: {} } }
export function makeObj(param: string) {
  const tpl = {
    from: ['q'] as 'q'[],
    every: { ms: 1000, first: 'after' as const },
    args: (d: { q: string }): [string, string] => [param, d.q],
    done: () => undefined,
  }
  return net<Shape, { type: 'NEXT' }>()({
    data: { q: '' },
    initial: 'a',
    on: { NEXT: () => ({ at: 'b' }) },
    states: {
      a: { loads: (load) => ({ got: load('svc', 'GET', { ...tpl }) }) },
      b: { loads: (load) => ({ got: load('svc', 'GET', { ...tpl }) }) },
    },
  })
}
export function makeConst(param: string) {
  const tpl = {
    from: ['q'] as const,
    every: POLL,
    args: (d: { q: string }): [string, string] => [param, d.q],
    done: () => undefined,
  }
  return net<Shape, { type: 'NEXT' }>()({
    data: { q: '' },
    initial: 'a',
    on: { NEXT: () => ({ at: 'b' }) },
    states: {
      a: { loads: (load) => ({ got: load('svc', 'GET', { ...tpl }) }) },
      b: { loads: (load) => ({ got: load('svc', 'GET', { ...tpl }) }) },
    },
  })
}`)
      strictEqual(objEvery!.complete, true, messages(objEvery!).join('; '))
      deepStrictEqual(objEvery!.findings, [])
      deepStrictEqual(objEvery!.loads, [
        'got in a: svc GET, from q, every 1000ms, first after',
        'got in b: svc GET, from q, every 1000ms, first after',
      ])
      strictEqual(constEvery!.complete, true, messages(constEvery!).join('; '))
      deepStrictEqual(constEvery!.findings, [])
      deepStrictEqual(constEvery!.loads, [
        'got in a: svc GET, from q, every 1000ms',
        'got in b: svc GET, from q, every 1000ms',
      ])
    },
  ],
  [
    'follows spreads inside every object literals and spread overrides on own work',
    () => {
      const [g] = graphsIn(`
type Net = {
  systems: { svc: { events: never; asks: { PING: { args: {}; answer: string } } } }
  surfaces: {}
  views: {}
}
const net = forNet<Net>()
type Shape = { data: { q: string } }
const pollBase = { ms: 1000 } as const
const ownTpl = { from: ['q'] as const, every: { ...pollBase, first: 'after' as const } }
export const s = net<Shape, never>()({
  data: { q: '' },
  loads: (load) => ({
    spreadEvery: load('svc', 'PING', { every: { ...pollBase, first: 'after' }, done: () => {} }),
    ownSpread: load({ ...ownTpl, work: (d) => d.q, done: () => {} }),
    cleared: load({ ...ownTpl, every: undefined, work: (d) => d.q, done: () => {} }),
  }),
})`)
      strictEqual(g!.complete, true, messages(g!).join('; '))
      deepStrictEqual(g!.findings, [])
      deepStrictEqual(g!.loads, [
        'spreadEvery: svc PING, every 1000ms, first after',
        'ownSpread: work, from q, every 1000ms, first after',
        'cleared: work, from q',
      ])
    },
  ],
  [
    'function initial passing data to a helper that reads properties stays complete',
    () => {
      const graphs = graphsIn(`
type S = { data: { mode: 'a' | 'b' }; states: { a: {}; b: {}; c: {} } }
const pick = (x: { mode: 'a' | 'b' }) => x.mode
const wrap = (y: { mode: 'a' | 'b' }) => pick(y)
const pickDestruct = ({ mode }: { mode: 'a' | 'b' }) => mode
export const directHelper = state<S>()({
  data: { mode: 'a' },
  initial: (d) => pick(d),
  states: { a: {}, b: {}, c: {} },
})
export const chainedHelper = state<S>()({
  data: { mode: 'a' },
  initial: (d) => wrap(d),
  states: { a: {}, b: {}, c: {} },
})
export const destructuredHelper = state<S>()({
  data: { mode: 'a' },
  initial: (d) => pickDestruct(d),
  states: { a: {}, b: {}, c: {} },
})`)
      for (const g of graphs) {
        strictEqual(g.complete, true, g.title)
        deepStrictEqual(g.initials, { '': ['a', 'b'] }, g.title)
        deepStrictEqual(
          g.findings.map((f) => f.message),
          ['c is never entered'],
          g.title,
        )
      }
    },
  ],
  [
    'function initial with nullish coalescing or logical OR fallback stays complete and marks both branches live',
    () => {
      const [byNullish, byOr] = graphsIn(`
type Feed = {
  data: { id: 'around' | null; alt: 'around' | '' | null }
  states: { around: {}; live: {}; orphan: {} }
}
export const feedNullish = state<Feed>()({
  data: { id: null, alt: null },
  initial: (d) => d.id ?? 'live',
  states: { around: {}, live: {}, orphan: {} },
})
export const feedOr = state<Feed>()({
  data: { id: null, alt: null },
  initial: (d) => d.alt || 'live',
  states: { around: {}, live: {}, orphan: {} },
})`)
      for (const g of [byNullish!, byOr!]) {
        strictEqual(g.complete, true, g.title)
        deepStrictEqual(g.initials, { '': ['around', 'live'] })
        deepStrictEqual(
          g.findings.map((f) => [f.kind, f.message]),
          [['defect', 'orphan is never entered']],
        )
      }
    },
  ],
  [
    'function initial with optional-chain or record nullish fallback and reused alias in helper branches stays complete',
    () => {
      const [optNullish, recNullish, helperOptNullish, aliasBranches] = graphsIn(`
type D = {
  flag: boolean
  mode: 'a' | 'b'
  nested?: { mode: 'a' }
  rec: Record<string, 'a'>
}
type S = { data: D; states: { a: {}; b: {}; c: {} } }
const base: D = { flag: false, mode: 'a', rec: {} }
const pick = (x: D) => x.mode
const pickOpt = (x: D) => x.nested?.mode
export const sOptNullish = state<S>()({
  data: base,
  initial: (d) => d.nested?.mode ?? 'b',
  states: { a: {}, b: {}, c: {} },
})
export const sRecNullish = state<S>()({
  data: base,
  initial: (d) => d.rec['missing'] ?? 'b',
  states: { a: {}, b: {}, c: {} },
})
export const sHelperOptNullish = state<S>()({
  data: base,
  initial: (d) => pickOpt(d) ?? 'b',
  states: { a: {}, b: {}, c: {} },
})
export const sAliasBranches = state<S>()({
  data: base,
  initial: (d) => {
    const alias = d
    return pick(d.flag ? alias : alias)
  },
  states: { a: {}, b: {}, c: {} },
})`)
      for (const [label, g] of [
        ['optNullish', optNullish!],
        ['recNullish', recNullish!],
        ['helperOptNullish', helperOptNullish!],
        ['aliasBranches', aliasBranches!],
      ] as const) {
        strictEqual(g.complete, true, label)
        deepStrictEqual(g.initials, { '': ['a', 'b'] }, label)
        deepStrictEqual(
          g.findings.map((f) => [f.kind, f.message]),
          [['defect', 'c is never entered']],
          label,
        )
      }
    },
  ],
  [
    'graph.text prints data-dependent initial choices for root, compound, nested compound, and unknown initials',
    () => {
      const [nested, unknownInit] = graphsIn(`
declare const openChoice: string
type Flow = {
  data: { id: string | null; flag: boolean; step: 'one' | 'two' }
  states: {
    idle: {}
    outer: {
      states: {
        a: { states: { one: {}; two: {} } }
        b: { states: { x: {} } }
      }
    }
  }
}
export const flow = state<Flow>()({
  data: { id: null, flag: false, step: 'one' },
  initial: (d) => (d.id ? 'outer' : 'idle'),
  states: {
    idle: {},
    outer: {
      initial: (d) => (d.flag ? 'a' : 'b'),
      states: {
        a: {
          initial: ({ step }) => step,
          states: { one: {}, two: {} },
        },
        b: {
          initial: 'x',
          states: { x: {} },
        },
      },
    },
  },
})
type UnknownInit = { data: {}; states: { a: {}; b: {} } }
export const dyn = state<UnknownInit>()({
  data: {},
  // A cast is what the value is said to be, and is read as that; \`any\` says nothing of which state it is.
  initial: () => openChoice as any,
  states: { a: {}, b: {} },
})`)
      const lines = nested!.text.split('\n')
      // Each compound state's initial is written first under it, a static one as well as one worked out from data.
      ok(lines.includes('  initial → outer | idle'), nested!.text)
      ok(lines.includes('    initial → outer.a | outer.b'), nested!.text)
      ok(lines.includes('      initial → outer.a.one | outer.a.two'), nested!.text)
      ok(lines.includes('      initial → outer.b.x'), nested!.text)
      ok(unknownInit!.text.split('\n').includes('  initial → ?'), unknownInit!.text)
    },
  ],
  [
    'function initial keeps destructured params, provably truthy && LHS, and optional mid-chain dynamic lookups complete',
    () => {
      const [destrMode, destrOpt, litAnd, paramAnd, optMidTable] = graphsIn(`
type D = {
  mode: 'a' | 'b'
  nested?: { mode: 'a' }
  k: 'x' | 'y'
}
type S = { data: D; states: { a: {}; b: {}; c: {} } }
const base: D = { mode: 'a', k: 'x' }
const table: Record<string, { p: 'a' } | undefined> = { x: { p: 'a' } }
export const sDestrMode = state<S>()({
  data: base,
  initial: ({ mode }) => mode,
  states: { a: {}, b: {}, c: {} },
})
export const sDestrOpt = state<S>()({
  data: base,
  initial: ({ nested }) => nested?.mode ?? 'b',
  states: { a: {}, b: {}, c: {} },
})
export const sLitAnd = state<S>()({
  data: base,
  initial: () => 'nonempty' && 'b',
  states: { a: {}, b: {}, c: {} },
})
export const sParamAnd = state<S>()({
  data: base,
  initial: (d) => d.mode && 'b',
  states: { a: {}, b: {}, c: {} },
})
export const sOptMidTable = state<S>()({
  data: base,
  initial: (d) => table[d.k]?.p ?? 'b',
  states: { a: {}, b: {}, c: {} },
})`)
      for (const [label, g] of [
        ['destrMode', destrMode!],
        ['destrOpt', destrOpt!],
        ['optMidTable', optMidTable!],
      ] as const) {
        strictEqual(g.complete, true, label)
        deepStrictEqual(g.initials, { '': ['a', 'b'] }, label)
        deepStrictEqual(
          g.findings.map((f) => [f.kind, f.message]),
          [['defect', 'c is never entered']],
          label,
        )
      }
      for (const [label, g] of [
        ['litAnd', litAnd!],
        ['paramAnd', paramAnd!],
      ] as const) {
        strictEqual(g.complete, true, label)
        deepStrictEqual(g.initials, { '': ['b'] }, label)
        deepStrictEqual(
          g.findings.map((f) => [f.kind, f.message]),
          [
            ['defect', 'a is never entered'],
            ['defect', 'c is never entered'],
          ],
          label,
        )
      }
    },
  ],
  [
    'derives titles for inline shape type literals from enclosing bindings, exports, properties, and factory functions',
    () => {
      const gs = graphsIn(`
type MyShape = { states: { a: {}; b: {} } }
type Box<T> = { data: { value: T } }
const named = state<MyShape>()({ initial: 'a', states: { a: {}, b: {} } })
const genericNamed = state<Box<number>>()({ data: { value: 1 } })
const counter = state<{ states: { a: {}; b: {} } }>()({ initial: 'a', states: { a: {}, b: {} } })
export const exportedDef = state<{ states: { a: {}; b: {} } }>()({ initial: 'a', states: { a: {}, b: {} } })
export function makeWidget() {
  return state<{ states: { a: {}; b: {} } }>()({ initial: 'a', states: { a: {}, b: {} } })
}
const makeArrow = () => state<{ states: { a: {}; b: {} } }>()({ initial: 'a', states: { a: {}, b: {} } })
export const wrapped = (state<{ states: { a: {}; b: {} } }>()({ initial: 'a', states: { a: {}, b: {} } }) as const)
const bag = {
  myDef: state<{ states: { a: {}; b: {} } }>()({ initial: 'a', states: { a: {}, b: {} } }),
  'str-def': state<{ states: { a: {}; b: {} } }>()({ initial: 'a', states: { a: {}, b: {} } }),
}
class Holder {
  propDef = state<{ states: { a: {}; b: {} } }>()({ initial: 'a', states: { a: {}, b: {} } })
}
void [named, genericNamed, counter, makeArrow, bag, Holder]
export default state<{ states: { a: {}; b: {} } }>()({ initial: 'a', states: { a: {}, b: {} } })`)
      deepStrictEqual(
        gs.map((g) => g.title),
        [
          'MyShape',
          'Box<number>',
          'counter',
          'exportedDef',
          'makeWidget',
          'makeArrow',
          'wrapped',
          'myDef',
          'str-def',
          'propDef',
          'default',
        ],
      )
    },
  ],
  [
    'falls back cleanly for bare inline shapes and handles parenthesized, satisfies, method, and anonymous non-const builders',
    () => {
      const gs = graphsIn(`
interface IfaceShape { states: { a: {} } }
type AliasShape = { states: { a: {} } }
state<{ states: { a: {} } }>()({ initial: 'a', states: { a: {} } })
const parenShape = state<({ states: { a: {} } })>()({ initial: 'a', states: { a: {} } })
export const satisfiesDef = state<{ states: { a: {} } }>()({ initial: 'a', states: { a: {} } }) satisfies object
let anonBuilder = state<{ states: { a: {} } }>()
export const fromLet = anonBuilder({ initial: 'a', states: { a: {} } })
let ifaceBuilder = state<IfaceShape>()
export const fromIface = ifaceBuilder({ initial: 'a', states: { a: {} } })
let aliasBuilder = state<AliasShape>()
export const fromAlias = aliasBuilder({ initial: 'a', states: { a: {} } })
const methodHost = {
  makeMethod() {
    return state<{ states: { a: {} } }>()({ initial: 'a', states: { a: {} } })
  },
  get getterDef() {
    return state<{ states: { a: {} } }>()({ initial: 'a', states: { a: {} } })
  },
}
const fnExpr = function () {
  return state<{ states: { a: {} } }>()({ initial: 'a', states: { a: {} } })
}
void function namedOnly() {
  return state<{ states: { a: {} } }>()({ initial: 'a', states: { a: {} } })
}
const dynamicKey = 'k'
const computedBag = {
  [dynamicKey]: state<{ states: { a: {} } }>()({ initial: 'a', states: { a: {} } }),
}
void [parenShape, methodHost, fnExpr, computedBag]
export default function () {
  return state<{ states: { a: {} } }>()({ initial: 'a', states: { a: {} } })
}`)
      deepStrictEqual(
        gs.map((g) => g.title),
        [
          '{ states: { a: {} } } (1)',
          'parenShape',
          'satisfiesDef',
          'fromLet',
          'IfaceShape',
          'AliasShape',
          'makeMethod',
          'getterDef',
          'fnExpr',
          'namedOnly',
          '{ states: { a: {} } } (2)',
          'default',
        ],
      )
    },
  ],
  [
    'disambiguates colliding inline-derived titles by enclosing scope and keeps matching text headers',
    () => {
      const gs = graphsIn(`
export function makeA() {
  const def = state<{ states: { a: {} } }>()({ initial: 'a', states: { a: {} } })
  return def
}
export function makeB() {
  const def = state<{ states: { a: {} } }>()({ initial: 'a', states: { a: {} } })
  return def
}
class MyClass {
  makeC() {
    const def = state<{ states: { a: {} } }>()({ initial: 'a', states: { a: {} } })
    return def
  }
}
const makeD = () => {
  const def = state<{ states: { a: {} } }>()({ initial: 'a', states: { a: {} } })
  return def
}
const bag = {
  makeE: {
    def: state<{ states: { a: {} } }>()({ initial: 'a', states: { a: {} } }),
  },
}
void [MyClass, makeD, bag]`)
      deepStrictEqual(
        gs.map((g) => g.title),
        ['makeA.def', 'makeB.def', 'MyClass.makeC.def', 'makeD.def', 'bag.makeE.def'],
      )
      deepStrictEqual(
        gs.map((g) => g.text.split('\n')[0]),
        ['makeA.def', 'makeB.def', 'MyClass.makeC.def', 'makeD.def', 'bag.makeE.def'],
      )
    },
  ],
  [
    'disambiguates colliding inline-derived titles in anonymous blocks with deterministic numeric suffixes',
    () => {
      const gs = graphsIn(`
{
  const def = state<{ states: { a: {} } }>()({ initial: 'a', states: { a: {} } })
  void def
}
{
  const def = state<{ states: { a: {} } }>()({ initial: 'a', states: { a: {} } })
  void def
}
export function make() {
  {
    const inner = state<{ states: { a: {} } }>()({ initial: 'a', states: { a: {} } })
    void inner
  }
  {
    const inner = state<{ states: { a: {} } }>()({ initial: 'a', states: { a: {} } })
    void inner
  }
}`)
      deepStrictEqual(
        gs.map((g) => g.title),
        ['def (1)', 'def (2)', 'make.inner (1)', 'make.inner (2)'],
      )
      deepStrictEqual(
        gs.map((g) => g.text.split('\n')[0]),
        ['def (1)', 'def (2)', 'make.inner (1)', 'make.inner (2)'],
      )
    },
  ],
  [
    'keeps unique factory-local inline titles short and rejects blank or multiline string literal property keys',
    () => {
      const gs = graphsIn(`
export function makeOnly() {
  const def = state<{ states: { a: {} } }>()({ initial: 'a', states: { a: {} } })
  return def
}
const bag = {
  '   ': state<{ states: { a: {} } }>()({ initial: 'a', states: { a: {} } }),
  'bad\\nkey': state<{ states: { a: {} } }>()({ initial: 'a', states: { a: {} } }),
}
void bag`)
      deepStrictEqual(
        gs.map((g) => g.title),
        ['def', '{ states: { a: {} } } (1)', '{ states: { a: {} } } (2)'],
      )
      strictEqual(gs[0]!.text.split('\n')[0], 'def')
    },
  ],
  [
    'graph.text is an outline: each state nested in its parent, with all it holds written under it',
    () => {
      const [graph] = graphsIn(`
declare const read: (id: string) => Promise<string>
type Shape = {
  data: { id: string }
  states: { idle: {}; busy: { arms: { late: 'single' }; states: { fetching: {}; saving: {} } }; failed: {} }
}
export const s = state<Shape, { type: 'GO' } | { type: 'BACK' } | { type: 'NOTE' }>()({
  data: { id: '' },
  initial: 'idle',
  on: { BACK: () => ({ at: 'idle' }), NOTE: () => {} },
  states: {
    idle: { on: { GO: () => ({ at: 'busy' }) } },
    busy: {
      initial: 'fetching',
      arms: ({ single }) => ({ late: single({ after: 100, expired: () => ({ at: 'failed' }) }) }),
      on: { BACK: () => ({ at: 'busy.fetching' }) },
      states: {
        fetching: {
          loads: (load) => ({ got: load({ from: ['id'], args: ({ id }) => id, work: read, done: (_, { arm }) => { arm('late'); return { at: 'busy.saving' } } }) }),
        },
        saving: { run: () => ({ at: 'idle' }), failed: () => ({ at: 'failed' }) },
      },
    },
    failed: {},
  },
})`)
      strictEqual(
        graph!.text,
        [
          'Shape',
          '  initial → idle',
          '  on BACK → idle',
          '  on NOTE: data only',
          '  idle',
          '    on GO → busy',
          '  busy',
          '    initial → busy.fetching',
          '    on BACK → busy.fetching',
          '    arms late: 100ms, single',
          '      expired → failed',
          '    fetching',
          '      loads got: work, from id',
          '        done → busy.saving',
          '    saving',
          '      run ends → idle',
          '      run fails → failed',
          '  failed',
          "  reaches: arm 'late'",
          '  findings: none',
        ].join('\n'),
      )

      // Internal handlers, entries written out of KINDS order, on/internal events shaped like `<name> (<heard>)`,
      // colliding names across kinds, starts (root + nested Each), loads progress, unarmed-timer expiry, mixed known + ?,
      // '' state, leaf with initial, stray states (multiple handlers + placed-only), and CRLF normalization.
      const [, rich, strayGraph, leafWithInit] = graphsIn(`
import type { Each } from '${join(root, 'src', 'index.ts').replaceAll('\\', '/')}'
declare const flag: boolean
declare const anyNext: () => any
declare const read: (v: number) => Promise<number>
type Child = { data: { v: number } }
const child = state<Child>()({ data: { v: 0 } })
type Net = {
  svc: { data: { v: number }; asks: { PING: { args: {}; answer: number } } }
}
const net = forNet<Net>()
type Rich = {
  data: { v: number }
  internal: { type: 'STEP' } | { type: 'got (done)' }
  starts: { ping: typeof child }
  calls: { ping: 'single' }
  arms: { drop: 'single'; pulse: 'each' }
  states: { '': {}; ready: { starts: { kid: Each<typeof child> } }; done: {} }
}
export const r = net<Rich, { type: 'GO' } | { type: 'got (done)' }, { GET: { args: {}; answer: number } }>()({
  data: { v: 0 },
  initial: '',
  arms: ({ single, each }) => ({
    drop: single({ after: 50, expired: () => ({ at: 'done' }) }),
    pulse: each({ after: 100, whenArmed: 'ignore', expired: () => ({ at: 'ready' }) }),
  }),
  calls: ({ single }) => ({ ping: single('svc', 'PING', { done: () => ({ at: 'done' }), progress: () => {} }) }),
  loads: (load) => ({
    got: load({ from: ['v'], args: ({ v }) => v, work: read, done: () => ({ at: 'done' }), progress: () => {} }),
  }),
  follows: (follow) => ({ watch: follow('svc', 'v', { updated: () => ({ at: 'done' }) }) }),
  starts: () => ({ ping: child }),
  answers: { GET: () => answered(1, { at: 'done' }) },
  internal: { STEP: () => ({ at: 'done' }), 'got (done)': () => ({ at: 'ready' }) },
  on: {
    GO: (_, { arm, disarm }) => {
      arm('pulse', 'k')
      disarm('pulse', 'k')
      if (flag) return { at: 'ready' }
      return anyNext()
    },
    'got (done)': () => ({ at: 'done' }),
  },
  states: { '': {}, ready: { starts: (start) => ({ kid: start.each(child) }) }, done: {} },
})
type Stray = { states: { a: {} } }
export const st = net<Stray, { type: 'GO' } | { type: 'BACK' }>()({
  initial: 'a',
  states: {
    a: {},
    ghost: { on: { GO: () => ({ at: 'a' as const }), BACK: () => {} } },
    ghost2: { follows: (follow) => ({ w: follow('svc', 'v', {}) }) },
  },
})
export const leaf = state<{}>()({ initial: 'a' })`)
      deepStrictEqual(rich!.starts, ['ping', 'kid (each) in ready'])
      strictEqual(
        rich!.text,
        [
          'Rich',
          "  initial → ''",
          '  internal STEP → done',
          '  internal got (done) → ready',
          '  on GO → ready | ?',
          '  on got (done) → done',
          '  drop (expired) → done',
          '  answers GET',
          '    answering → done',
          '  starts ping',
          '  follows watch: svc v, once',
          '    updated → done',
          '  loads got: work, from v',
          '    done → done',
          '    progress: data only',
          '  calls ping: svc PING, single',
          '    done → done',
          '    progress: data only',
          '  arms pulse: 100ms, each, ignored while armed',
          '    expired → ready',
          "  ''",
          '  ready',
          '    starts kid (each)',
          '  done',
          "  reaches: arm 'pulse', disarm 'pulse'",
          '  findings: nothing arms drop; could not statically read moves of GO: anyNext() is any; give it a type that names the state names it moves to',
        ].join('\n'),
      )
      strictEqual(
        strayGraph!.text,
        [
          'Stray',
          '  initial → a',
          '  a',
          '  ghost',
          '    on GO → a',
          '    on BACK: data only',
          '  ghost2',
          '    follows w: svc v, once',
          '  findings: none',
        ].join('\n'),
      )
      ok(!leafWithInit!.text.includes('initial →'), leafWithInit!.text)
      const [crlf, crlfState] = graphsIn(
        [
          'void state<{',
          '  states: { a: {} }',
          '}>()({ initial: "a", states: { a: {} } })',
          "export const crlfState = state<{ states: { 'a\\r\\nb': {} } }>()({ initial: 'a\\r\\nb', states: { 'a\\r\\nb': {} } })",
        ].join('\r\n'),
      )
      ok(crlf!.text.startsWith('{ states: { a: {} } }\n'), crlf!.text)
      ok(!crlf!.text.includes('\r'), crlf!.text)
      ok(crlfState!.text.includes('  a\nb\n'), crlfState!.text)
      ok(!crlfState!.text.includes('\r'), crlfState!.text)
    },
  ],
  [
    'on and internal handlers with the same event keep separate dynamic-note ownership',
    () => {
      const [g] = graphsIn(`
type S = { states: { a: {}; b: {} } }
declare const ext: () => { at: string }
export const s = state<S, { type: 'TICK' }>()({
  initial: 'a',
  on: { TICK: () => ({ at: 'b' as string }) },
  internal: { TICK: ext },
  states: { a: {}, b: {} },
})`)
      strictEqual(g!.complete, false)
      ok(
        g!.findings.some((f) => f.message.includes('dynamic move target in TICK (at is string)')),
        JSON.stringify(g!.findings),
      )
      const dyn = g!.findings.find((f) => f.message.includes('dynamic move target in TICK (at is string)'))!
      // Points to the surviving internal.TICK handler (line 7) rather than the overwritten on.TICK (line 6).
      strictEqual(dyn.line, 7)
    },
  ],
  [
    'answers recognizes wrapped, intersected, and extended Answered types while ignoring plain objects and fake Answered',
    () => {
      const [g] = graphsIn(`
import { answered, type Answered } from '${join(root, 'src', 'index.ts').replaceAll('\\', '/')}'
type S = { states: { a: {}; b: {}; c: {}; d: {} } }
const ANSWERED = Symbol('fake')
interface FakeSym { readonly [ANSWERED]: true; readonly answer: number; readonly next: { at: 'b' } }
type FakeRec = Record<typeof ANSWERED, true> & { readonly answer: number; readonly next: { at: 'b' } }
type LibNoBrand = Pick<Answered<number, { at: 'b' }>, 'answer' | 'next'>
type Asks = {
  RO: { args: {}; answer: number }
  INTER: { args: {}; answer: number }
  SUB: { args: {}; answer: number }
  PLAIN: { args: {}; answer: { answer: number; next: { at: 'b' } } }
  FAKE: { args: {}; answer: FakeAnswered<number, { at: 'b' }> }
  FAKE_SYM: { args: {}; answer: FakeSym }
  FAKE_REC: { args: {}; answer: FakeRec }
  LIB_NO_BRAND: { args: {}; answer: LibNoBrand }
}
interface SubAnswered extends Answered<number, { at: 'd' }> {}
interface FakeAnswered<V, X> { answer: V; next: X }
declare const ans: {
  RO: () => Readonly<Answered<number, { at: 'b' }>>
  INTER: () => Answered<number, { at: 'c' }> & { tag: true }
  SUB: () => SubAnswered
  PLAIN: () => { answer: number; next: { at: 'b' } }
  FAKE: () => FakeAnswered<number, { at: 'b' }>
  FAKE_SYM: () => FakeSym
  FAKE_REC: () => FakeRec
  LIB_NO_BRAND: () => LibNoBrand
}
export const s = state<S, never, Asks>()({
  initial: 'a',
  answers: ans,
  states: { a: {}, b: {}, c: {}, d: {} },
})
void answered`)
      deepStrictEqual(g!.moves, [
        { from: 'anywhere', on: 'RO (answering)', to: ['b'] },
        { from: 'anywhere', on: 'INTER (answering)', to: ['c'] },
        { from: 'anywhere', on: 'SUB (answering)', to: ['d'] },
      ])
    },
  ],
  [
    'arms table uses right-wins deduplication and drops overwritten entries into unreadArms on unreadable overwrite or spread',
    () => {
      const [dedup, unreadOverwrite, unreadSpread, unreadComputed, multiline, nestedUnknowns] = graphsIn(`
type S = { arms: { t: 'single'; u: 'single' }; states: { a: { arms: { sub: 'single' } }; b: { arms: { sib: 'single' } } } }
declare const bad: () => unknown
declare const more: Record<string, unknown>
declare const k: string
declare const cond: boolean
declare const optsA: { after: number }
declare const optsB: { after: number }
declare const noAfterOpts: { whenArmed?: 'ignore' }
declare const hiddenState: { loads: () => { hiddenLoad: unknown } }
export const dedup = state<S, { type: 'GO' }>()({
  initial: 'a',
  arms: ({ single }) => ({
    t: single({ after: 100 }),
    ['t']: single({ after: 200, whenArmed: 'ignore' }),
    u: single({ after: 300 }),
  }),
  loads: (load) => ({
    ...(more as Record<string, ReturnType<typeof load>>),
    t: bad() as ReturnType<typeof load>,
  }),
  on: { GO: (_e, { arm }) => { arm('t'); arm('u') } },
  states: {
    a: { arms: ({ single }) => ({ sub: single({ after: 50 }) }), on: { GO: (_e, { arm }) => { arm('sub') } } },
    b: { arms: ({ single }) => ({ sib: single({ after: 60 }) }), on: { GO: (_e, { arm }) => { arm('sib') } } },
  },
})
export const unreadOverwrite = state<S, { type: 'GO' }>()({
  initial: 'a',
  arms: ({ single }) => ({
    t: single({ after: 100 }),
    u: single({ after: 300 }),
    ['t']: bad() as ReturnType<typeof single>,
  }),
  on: { GO: (_e, { arm }) => { arm('t'); arm('u') } },
  states: {
    a: { arms: ({ single }) => ({ sub: single({ after: 50 }) }), on: { GO: (_e, { arm }) => { arm('sub') } } },
    b: {},
  },
})
export const unreadSpread = state<S, { type: 'GO' }>()({
  initial: 'a',
  arms: ({ single }) => ({
    t: single({ after: 100 }),
    u: single({ after: 300 }),
  }),
  on: { GO: (_e, { arm }) => { arm('t'); arm('u') } },
  states: {
    a: {
      arms: ({ single }) => ({
        sub: single({ after: 50 }),
        ...(more as Record<string, ReturnType<typeof single>>),
      }),
      on: { GO: (_e, { arm }) => { arm('sub') } },
    },
    b: {},
  },
})
export const unreadComputed = state<S, { type: 'GO' }>()({
  initial: 'a',
  arms: ({ single }) => ({
    t: single({ after: 100 }),
    [k]: single({ after: 200 }),
  }),
  on: { GO: (_e, { arm }) => { arm('t') } },
  states: { a: {}, b: {} },
})
export const multiline = state<S, { type: 'GO' }>()({
  initial: 'a',
  arms: ({ single }) => ({
    t: single({
      after: cond
        ? 100
        : 200,
    }),
    u: single(
      cond
        ? optsA
        : optsB,
    ),
  }),
  on: { GO: (_e, { arm }) => { arm('t'); arm('u') } },
  states: {
    a: {
      arms: ({ single }) => ({ sub: single(noAfterOpts) }),
      on: { GO: (_e, { arm }) => { arm('sub') } },
    },
    b: {},
  },
})
export const nestedUnknowns = state<S, { type: 'GO' }>()({
  initial: 'a',
  arms: ({ single }) => ({
    t: single({
      after: 10,
      get expired() {
        return () => ({ at: 'b' as const })
      },
    }),
    u: single({
      after: 20,
      expired: () => ({ at: 'b' as const }),
      ...(more as Record<string, unknown>),
    }),
  }),
  loads: (load) => ({
    getDone: load({
      work: async () => 1,
      get done() {
        return () => ({ at: 'b' as const })
      },
    }),
    overDone: load({
      work: async () => 1,
      done: () => ({ at: 'b' as const }),
      ...(more as Record<string, unknown>),
    }),
    dynDone: load({
      work: async () => 1,
      done: () => ({ at: k }),
    }),
  }),
  on: { GO: (_e, { arm }) => { arm('t'); arm('u') } },
  states: {
    a: {
      ...(hiddenState as typeof hiddenState),
      arms: ({ single }) => ({ sub: single({ after: 50 }) }),
      on: { GO: (_e, { arm }) => { arm('sub') } },
    },
    b: {
      arms: ({ single }) => ({ sib: single({ after: 60, expired: () => ({ at: 'a' }) }) }),
      on: { GO: (_e, { arm }) => { arm('sib') } },
    },
  },
})`)
      deepStrictEqual(dedup!.arms, [
        { name: 't', in: '', kind: 'single', after: '200ms', whenArmed: 'ignore' },
        { name: 'u', in: '', kind: 'single', after: '300ms', whenArmed: 'restart' },
        { name: 'sub', in: 'a', kind: 'single', after: '50ms', whenArmed: 'restart' },
        { name: 'sib', in: 'b', kind: 'single', after: '60ms', whenArmed: 'restart' },
      ])
      deepStrictEqual(dedup!.unreadArms, [])
      deepStrictEqual(unreadOverwrite!.arms, [
        { name: 'u', in: '', kind: 'single', after: '300ms', whenArmed: 'restart' },
        { name: 'sub', in: 'a', kind: 'single', after: '50ms', whenArmed: 'restart' },
      ])
      deepStrictEqual(unreadOverwrite!.unreadArms, [{ name: 't', in: '' }])
      deepStrictEqual(unreadSpread!.arms, [
        { name: 't', in: '', kind: 'single', after: '100ms', whenArmed: 'restart' },
        { name: 'u', in: '', kind: 'single', after: '300ms', whenArmed: 'restart' },
      ])
      deepStrictEqual(unreadSpread!.unreadArms, [{ name: 'sub', in: 'a' }])
      deepStrictEqual(unreadComputed!.arms, [])
      deepStrictEqual(unreadComputed!.unreadArms, [
        { name: 't', in: '' },
        { name: 'u', in: '' },
      ])
      deepStrictEqual(multiline!.arms, [
        { name: 't', in: '', kind: 'single', after: 'cond ? 100 : 200', whenArmed: 'restart' },
        { name: 'u', in: '', kind: 'single', after: 'cond ? optsA : optsB.after', whenArmed: 'restart' },
        { name: 'sub', in: 'a', kind: 'single', after: 'ms at arm', whenArmed: 'restart' },
      ])
      for (const arm of multiline!.arms) ok(!arm.after.includes('\n'), arm.after)
      ok(!multiline!.unknown.some((u) => u.on === 'u (expired)'), JSON.stringify(multiline!.unknown))
      // Verify table-tagged unknown outcomes nest under their arms/loads entries, hidden state marks only its own timers/loads.
      ok(nestedUnknowns!.text.includes('  arms t: 10ms, single\n    expired → b | ?'), nestedUnknowns!.text)
      ok(nestedUnknowns!.text.includes('  arms u: after ?, single\n    expired → b | ?'), nestedUnknowns!.text)
      ok(nestedUnknowns!.text.includes('    arms sub: 50ms, single\n      expired → ?'), nestedUnknowns!.text)
      ok(nestedUnknowns!.text.includes('  loads getDone: work, once\n    done → b | ?'), nestedUnknowns!.text)
      ok(nestedUnknowns!.text.includes('  loads overDone: work, from ?\n    done → b | ?'), nestedUnknowns!.text)
      ok(
        nestedUnknowns!.unknown.some((u) => u.from === 'a' && u.on === 'hiddenLoad (done)'),
        JSON.stringify(nestedUnknowns!.unknown),
      )
      ok(
        nestedUnknowns!.unknown.some((u) => u.from === 'a' && u.on === 'sub (expired)'),
        JSON.stringify(nestedUnknowns!.unknown),
      )
      ok(
        !nestedUnknowns!.unknown.some((u) => u.from === 'b' && u.on === 'sib (expired)'),
        JSON.stringify(nestedUnknowns!.unknown),
      )
      // Reader-noted dynamic return on dynDone must not also emit a duplicate type-level dynamic move target note.
      ok(
        !nestedUnknowns!.findings.some((f) => f.message.includes('dynamic move target in dynDone')),
        JSON.stringify(nestedUnknowns!.findings),
      )
    },
  ],
  [
    'text formatter keeps same-named loads/calls distinct, literal work-named events separate, and guards malformed/duplicate strays',
    () => {
      const [g] = graphsIn(`
type Net = {
  systems: { svc: { events: never; asks: { PING: { args: {}; answer: number } } } }
  surfaces: {}
  views: {}
}
const net = forNet<Net>()
type S = { calls: { ping: { args: {} } }; states: { a: {}; b: {}; c: {} } }
declare const sideEffect: () => void
export const s = net<S, { type: '(its work ends)' } | { type: '(its work fails)' }>()({
  initial: 'a',
  on: {
    '(its work ends)': (() => {
      void (async () => {
        await Promise.resolve()
        sideEffect()
      })
      return { at: 'b' }
    }),
    '(its work fails)': () => ({ at: 'c' }),
  },
  loads: (load) => ({
    ping: load('svc', 'PING', { args: () => ({}), done: () => ({ at: 'b' }) }),
  }),
  calls: ({ single }) => ({
    ping: single('svc', 'PING', { done: () => ({ at: 'c' }) }),
  }),
  states: { a: {}, b: {}, c: {} },
})`)
      strictEqual(
        g!.text,
        [
          'S',
          '  initial → a',
          '  on (its work ends) → b',
          '  on (its work fails) → c',
          '  loads ping: svc PING, once',
          '    done → b',
          '  calls ping: svc PING, single',
          '    done → c',
          '  a',
          '  b',
          '  c',
          '  findings: none',
        ].join('\n'),
      )
      // An async on handler literally named '(its work ends)' and an async failed handler are not scanned by waitsOf as run().
      const [asyncWorkEvent] = graphsIn(`
type S = { states: { a: {}; b: {} } }
declare const ext: () => Promise<void>
declare const effect: () => void
export const s = state<S, { type: '(its work ends)' }>()({
  initial: 'a',
  on: {
    '(its work ends)': async () => {
      await ext()
      effect()
    },
  },
  states: {
    a: {
      run: () => {},
      failed: async () => {
        await ext()
        effect()
      },
    },
    b: {},
  },
})`)
      ok(!asyncWorkEvent!.findings.some((f) => f.message.includes('awaits')), JSON.stringify(asyncWorkEvent!.findings))
      // Direct graphText guard checks: malformed labels, empty-name entry, starts entry (no HEARS), and parent+child strays.
      const direct = graphText({
        title: 'Direct',
        childrenOf: new Map([
          ['', new Set(['a'])],
          ['orphan', new Set(['child'])],
        ]),
        initialOf: new Map([['', ['a']]]),
        handled: [
          { path: '', on: 'xdone)', table: 'loads', to: new Set(['a']), unknown: false },
          { path: '', on: 'bare (doneX', table: 'loads', to: new Set(['a']), unknown: false },
          { path: '', on: ' (done)', table: 'loads', to: new Set(['a']), unknown: false },
          { path: '', on: 'bare (done)', table: 'starts', to: new Set(['a']), unknown: false },
          { path: 'orphan', on: 'GO', table: 'on', to: new Set(['a']), unknown: false },
          { path: 'orphan.child', on: 'BACK', table: 'on', to: new Set(['a']), unknown: false },
        ],
        placed: [
          { path: '', kind: 'starts', name: 'bare', detail: '' },
          { path: '', kind: 'loads', name: 'xdone', detail: 'work, once' },
          { path: '', kind: 'loads', name: 'bare', detail: 'work, once' },
          { path: '', kind: 'loads', name: '', detail: 'work, once' },
        ],
        arms: [],
        reaches: [],
        findings: [],
      })
      strictEqual(
        direct,
        [
          'Direct',
          '  initial → a',
          '  xdone) → a',
          '  bare (doneX → a',
          '  bare (done) → a',
          '  starts bare',
          '  loads xdone: work, once',
          '  loads bare: work, once',
          '  loads : work, once',
          '    done → a',
          '  a',
          '  orphan',
          '    on GO → a',
          '    child',
          '      on BACK → a',
          '  findings: none',
        ].join('\n'),
      )
    },
  ],
  [
    'property-access spread at the flattening depth cap does not poison the leaf literal cache for later shallow reads',
    () => {
      const chain = Array.from({ length: 62 }, (_, i) => `const c${i} = { ...${i === 0 ? 'leaf' : `c${i - 1}`} }`).join(
        '\n',
      )
      const [g] = graphsIn(`
type S = { states: { a: {}; b: {} } }
const box = { inner: { GO: () => ({ at: 'b' as const }) } }
const leaf = { ...box.inner }
${chain}
export const s = state<S, { type: 'GO' }>()({
  initial: 'a',
  states: {
    a: { on: { ...c61 } },
    b: { on: { ...leaf } },
  },
})`)
      strictEqual(g!.complete, false)
      deepStrictEqual(g!.unknown, [{ from: 'a', on: 'GO' }])
      ok(
        g!.findings.some((f) => f.message.includes('on in a')),
        JSON.stringify(g!.findings),
      )
      ok(!g!.findings.some((f) => f.message.includes('on in b')), JSON.stringify(g!.findings))
      ok(
        g!.moves.some((m) => m.from === 'b' && m.on === 'GO' && m.to.includes('b')),
        JSON.stringify(g!.moves),
      )
      // A shallow property-access spread caches cleanly so a diamond DAG of spreads stays linear.
      const dag = Array.from({ length: 22 }, (_, i) => {
        const prev = i === 0 ? 'leaf' : `d${i - 1}`
        return `const d${i} = { ...${prev}, ...${prev} }`
      }).join('\n')
      const [dagGraph] = graphsIn(`
type S = { states: { a: {}; b: {} } }
const box = { inner: { GO: () => ({ at: 'b' as const }) } }
const leaf = { ...box.inner }
${dag}
export const s = state<S, { type: 'GO' }>()({
  initial: 'a',
  states: { a: { on: { ...d21 } }, b: {} },
})`)
      strictEqual(dagGraph!.complete, true)
    },
  ],
  [
    'trailing unread spreads and computed keys after arms or states drop overwritten timers into unreadArms without touching unaffected scopes',
    () => {
      const [spreadAfter] = graphsIn(`
type S = {
  states: {
    b: { arms: { kept: 'single' } }
    a: { arms: { t: 'single' }; states: { sub: { arms: { inner: 'single' } } } }
  }
}
declare const override: Record<string, unknown>
export const s = state<S, { type: 'GO' }>()({
  initial: 'a',
  states: {
    b: {
      arms: ({ single }) => ({ kept: single({ after: 25 }) }),
      on: { GO: (_, { arm }) => { arm('kept') } },
    },
    a: {
      initial: 'sub',
      arms: ({ single }) => ({ t: single({ after: 100 }) }),
      on: { GO: (_, { arm }) => { arm('t'); return { at: 'b' as const } } },
      states: {
        sub: {
          arms: ({ single }) => ({ inner: single({ after: 50 }) }),
          on: { GO: (_, { arm }) => { arm('inner') } },
        },
      },
      ...(override as {}),
    },
  },
})`)
      strictEqual(spreadAfter!.complete, false)
      deepStrictEqual(spreadAfter!.arms, [
        { name: 'kept', in: 'b', kind: 'single', after: '25ms', whenArmed: 'restart' },
      ])
      deepStrictEqual(spreadAfter!.unreadArms, [
        { name: 't', in: 'a' },
        { name: 'inner', in: 'a.sub' },
      ])

      const [spreadInStates] = graphsIn(`
type S = {
  arms: { rootT: 'single' }
  states: {
    b: { arms: { bT: 'single' } }
    a: { arms: { aT: 'single' }; states: { sub: { arms: { subT: 'single' } } } }
  }
}
declare const override: Record<string, unknown>
export const s = state<S, { type: 'GO' }>()({
  initial: 'a',
  arms: ({ single }) => ({ rootT: single({ after: 200 }) }),
  on: { GO: (_, { arm }) => { arm('rootT') } },
  states: {
    b: {
      arms: ({ single }) => ({ bT: single({ after: 25 }) }),
      on: { GO: (_, { arm }) => { arm('bT') } },
    },
    a: {
      initial: 'sub',
      arms: ({ single }) => ({ aT: single({ after: 100 }) }),
      on: { GO: (_, { arm }) => { arm('aT'); return { at: 'b' as const } } },
      states: {
        sub: {
          arms: ({ single }) => ({ subT: single({ after: 50 }) }),
          on: { GO: (_, { arm }) => { arm('subT') } },
        },
        ...(override as {}),
      },
    },
  },
})`)
      strictEqual(spreadInStates!.complete, false)
      deepStrictEqual(spreadInStates!.arms, [
        { name: 'rootT', in: '', kind: 'single', after: '200ms', whenArmed: 'restart' },
        { name: 'bT', in: 'b', kind: 'single', after: '25ms', whenArmed: 'restart' },
        { name: 'aT', in: 'a', kind: 'single', after: '100ms', whenArmed: 'restart' },
      ])
      deepStrictEqual(spreadInStates!.unreadArms, [{ name: 'subT', in: 'a.sub' }])

      const [protoTrailing] = graphsIn(`
type S = {
  arms: { rootT: 'single' }
  states: { a: { arms: { subT: 'single' } } }
}
export const s = state<S, { type: 'GO' }>()({
  initial: 'a',
  arms: ({ single }) => ({ rootT: single({ after: 200 }) }),
  on: { GO: (_, { arm }) => { arm('rootT') } },
  states: {
    a: {
      arms: ({ single }) => ({ subT: single({ after: 50 }) }),
      on: { GO: (_, { arm }) => { arm('subT') } },
    },
    ...({}),
    __proto__: Object.prototype,
  },
  __proto__: Object.prototype,
})`)
      strictEqual(protoTrailing!.complete, false)
      deepStrictEqual(protoTrailing!.arms, [
        { name: 'rootT', in: '', kind: 'single', after: '200ms', whenArmed: 'restart' },
        { name: 'subT', in: 'a', kind: 'single', after: '50ms', whenArmed: 'restart' },
      ])
      deepStrictEqual(protoTrailing!.unreadArms, [])

      const [computedInArms] = graphsIn(`
type S = {
  states: {
    b: { arms: { kept: 'single' } }
    a: { arms: { t: 'single' } }
  }
}
declare const dynKey: string
export const s = state<S, { type: 'GO' }>()({
  initial: 'a',
  states: {
    b: {
      arms: ({ single }) => ({ kept: single({ after: 25 }) }),
      on: { GO: (_, { arm }) => { arm('kept') } },
    },
    a: {
      arms: ({ single }) => ({
        t: single({ after: 100 }),
        [dynKey]: single({ after: 50 }),
      }),
      on: { GO: (_, { arm }) => { arm('t'); return { at: 'b' as const } } },
    },
  },
})`)
      strictEqual(computedInArms!.complete, false)
      deepStrictEqual(computedInArms!.arms, [
        { name: 'kept', in: 'b', kind: 'single', after: '25ms', whenArmed: 'restart' },
      ])
      deepStrictEqual(computedInArms!.unreadArms, [{ name: 't', in: 'a' }])
    },
  ],
  [
    'graph scans reload calls into reaches and treats reload as a scope-guarded action in run()',
    () => {
      const [g] = graphsIn(`
export const s = state<{ loads: { status: 'single' }; states: { a: {} } }, { type: 'REFRESH' }>()({
  initial: 'a',
  loads: (load) => ({ status: load({ work: () => 'ok', done: () => {} }) }),
  on: { REFRESH: (_, { reload }) => { reload('status') } },
  states: { a: {} },
})`)
      ok(g!.reaches.includes("reload 'status'"), JSON.stringify(g!.reaches))
      deepStrictEqual(g!.findings, [])
      // Calling reload after an unowned await in run() is guarded by the kernel (like raise/call/arm), so it is not flagged.
      const [afterUnowned] = graphsIn(`
declare const ext: () => Promise<void>
export const s = state<{ loads: { status: 'single' }; states: { a: {} } }>()({
  initial: 'a',
  loads: (load) => ({ status: load({ work: () => 'ok', done: () => {} }) }),
  states: { a: { async run({ reload }) { await ext(); reload('status') }, failed: () => {} } },
})`)
      deepStrictEqual(afterUnowned!.findings, [])
      // Passing reload as a callback argument after an unowned await also speaks through the scope (SCOPE_SPEAKS.reload).
      const [passedThrough] = graphsIn(`
declare const ext: () => Promise<void>
declare const notify: (fn: (name: 'status') => void) => void
export const s = state<{ loads: { status: 'single' }; states: { a: {} } }>()({
  initial: 'a',
  loads: (load) => ({ status: load({ work: () => 'ok', done: () => {} }) }),
  states: { a: { async run({ reload }) { await ext(); notify(reload) }, failed: () => {} } },
})`)
      deepStrictEqual(passedThrough!.findings, [])
    },
  ],
  [
    'graph.txt surfaces whenPending: restart and concurrency policies on calls and loads, omitting defaults and handling dynamic or unread options',
    () => {
      const [policies, edgeCases] = graphsIn(`
declare const flag: boolean
declare const maybeIgnore: 'ignore' | undefined
declare const dynPolicy: 'restart' | 'ignore'
declare const maxJobs: number
declare const extra: Record<string, never>
declare const eachCfg: { each: 'ids' }
const CAP = 3
const followWithExtra = { each: 'ids' as const, concurrency: 2, updated: () => {} }
const extraConcurrency = { concurrency: 2 }
const extraWhenPending = { whenPending: 'restart' as const }
type Net = { systems: {}; surfaces: {}; views: { svc: { FEED: { args: {}; value: number } } } }
export const policies = forNet<Net>()<{
  data: { ids: readonly string[] }
  follows: { feed: 'each' }
  loads: { item: 'each'; singleLoad: 'single' }
  calls: {
    save: 'single'
    ignoreDefault: 'single'
    maybeIgnore: 'single'
    undefPolicy: 'single'
    singleIgnoredCap: 'single'
    syncItem: 'each'
    upload: 'many'
    manyIgnoredPolicy: 'many'
    dynPolicy: 'single'
    condPolicy: 'single'
    dynCap: 'many'
    undefCap: 'many'
  }
}>()({
  data: { ids: [] },
  follows: (follow) => ({
    feed: follow('svc', 'FEED', { ...followWithExtra }),
  }),
  loads: (load) => ({
    item: load({ each: 'ids', concurrency: 2, work: () => 'ok', done: () => {} }),
    singleLoad: load({ ...extraConcurrency, work: () => 'ok', done: () => {} }),
  }),
  calls: (call) => ({
    save: call.single({ whenPending: 'restart', work: () => 'ok', done: () => {} }),
    ignoreDefault: call.single({ whenPending: 'ignore', work: () => 'ok', done: () => {} }),
    maybeIgnore: call.single({ whenPending: maybeIgnore, work: () => 'ok', done: () => {} }),
    undefPolicy: call.single({ whenPending: undefined, work: () => 'ok', done: () => {} }),
    singleIgnoredCap: call.single({ ...extraConcurrency, work: () => 'ok', done: () => {} }),
    syncItem: call.each({ whenPending: 'restart', concurrency: CAP, work: () => 'ok', done: () => {} }),
    upload: call.many({ concurrency: 4, work: () => 'ok', done: () => {} }),
    manyIgnoredPolicy: call.many({ ...extraWhenPending, work: () => 'ok', done: () => {} }),
    dynPolicy: call.single({ whenPending: dynPolicy, work: () => 'ok', done: () => {} }),
    condPolicy: call.single({ whenPending: flag ? 'restart' : 'ignore', work: () => 'ok', done: () => {} }),
    dynCap: call.many({ concurrency: maxJobs, work: () => 'ok', done: () => {} }),
    undefCap: call.many({ concurrency: undefined, work: () => 'ok', done: () => {} }),
  }),
})
export const edgeCases = state<{
  data: { ids: readonly string[] }
  loads: {
    spreadLoad: 'each'
    spreadEachLoad: 'each'
    spreadSuppliedEach: 'each'
    spreadSuppliedEachWithFrom: 'each'
    spreadSuppliedEachAfterCap: 'each'
    spreadWithExplicitUndefEach: 'single'
  }
  calls: {
    spreadPlain: 'single'
    spreadWhenOnly: 'single'
    spreadConcOnly: 'many'
    spreadCall: 'each'
    aliasedSingle: 'single'
    aliasedEach: 'each'
    aliasedMany: 'many'
    accessorCall: 'each'
    besideGetter: 'each'
    methodCall: 'each'
  }
}>()({
  data: { ids: [] },
  loads: (load) => ({
    spreadLoad: load({ concurrency: 2, ...extra, each: 'ids', work: () => 'ok', done: () => {} }),
    spreadEachLoad: load({ each: 'ids', ...extra, concurrency: 2, work: () => 'ok', done: () => {} }),
    spreadSuppliedEach: load({ ...eachCfg, concurrency: 2, work: () => 'ok', done: () => {} }),
    spreadSuppliedEachWithFrom: load({ ...eachCfg, from: ['ids'], concurrency: 2, work: () => 'ok', done: () => {} }),
    spreadSuppliedEachAfterCap: load({ concurrency: 2, ...eachCfg, work: () => 'ok', done: () => {} }),
    spreadWithExplicitUndefEach: load({ ...extra, each: undefined, ...extraConcurrency, work: () => 'ok', done: () => {} }),
  }),
  calls: ({ single: s, each: e, many: m }) => ({
    spreadPlain: s({ ...extra, work: () => 'ok', done: () => {} }),
    spreadWhenOnly: s({ whenPending: 'restart', ...extra, work: () => 'ok', done: () => {} }),
    spreadConcOnly: m({ concurrency: 2, ...extra, work: () => 'ok', done: () => {} }),
    spreadCall: e({ whenPending: 'restart', concurrency: 2, ...extra, work: () => 'ok', done: () => {} }),
    aliasedSingle: s({ whenPending: 'restart', ...extraConcurrency, work: () => 'ok', done: () => {} }),
    aliasedEach: e({ whenPending: 'restart', concurrency: 2, work: () => 'ok', done: () => {} }),
    aliasedMany: m({ ...extraWhenPending, concurrency: 3, work: () => 'ok', done: () => {} }),
    accessorCall: e({
      get whenPending(): 'restart' { return 'restart' },
      get concurrency(): number { return 2 },
      work: () => 'ok',
      done: () => {},
    }),
    besideGetter: e({
      whenPending: 'restart',
      concurrency: 2,
      get work() { return () => 'ok' },
      done: () => {},
    }),
    methodCall: e({
      whenPending() { return 'restart' },
      concurrency() { return 2 },
      work: () => 'ok',
      done: () => {},
    }),
  }),
})`)
      deepStrictEqual(policies!.follows, ['feed: svc FEED, each ids'])
      deepStrictEqual(policies!.loads, ['item: work, each ids, concurrency 2', 'singleLoad: work, once'])
      deepStrictEqual(policies!.calls, [
        'save: work, single, restart',
        'ignoreDefault: work, single',
        'maybeIgnore: work, single',
        'undefPolicy: work, single',
        'singleIgnoredCap: work, single',
        'syncItem: work, each, restart, concurrency 3',
        'upload: work, many, concurrency 4',
        'manyIgnoredPolicy: work, many',
        'dynPolicy: work, single, whenPending dynPolicy',
        "condPolicy: work, single, whenPending flag ? 'restart' : 'ignore'",
        'dynCap: work, many, concurrency maxJobs',
        'undefCap: work, many',
      ])
      deepStrictEqual(edgeCases!.loads, [
        'spreadLoad: work, each ids, concurrency ?',
        'spreadEachLoad: work, each ?, concurrency 2',
        'spreadSuppliedEach: work, concurrency 2, ?',
        'spreadSuppliedEachWithFrom: work, from ids, concurrency 2, ?',
        'spreadSuppliedEachAfterCap: work, concurrency ?',
        'spreadWithExplicitUndefEach: work, from ?',
      ])
      deepStrictEqual(edgeCases!.calls, [
        'spreadPlain: work, single, ?',
        'spreadWhenOnly: work, single, whenPending ?',
        'spreadConcOnly: work, many, concurrency ?',
        'spreadCall: work, each, whenPending ?, concurrency ?',
        'aliasedSingle: work, single, restart',
        'aliasedEach: work, each, restart, concurrency 2',
        'aliasedMany: work, many, concurrency 3',
        'accessorCall: work, each, whenPending ?, concurrency ?',
        'besideGetter: work, each, whenPending ?, concurrency ?',
        'methodCall: work, each, whenPending ?, concurrency ?',
      ])
    },
  ],
])

function inWork(body: string): string[] {
  return findingsIn(`
declare const client: { find(id: string, signal?: AbortSignal): Promise<string>; all(): Promise<string[]> }
declare class Cancelled extends Error {}
const note = (text: string): void => { void text }
let seen = ''
const ext: { k?: number; n: number } = { n: 0 }
export const s = state<{ states: { a: {} } }>()({
  initial: 'a',
  states: { a: { async run(scope) { const { ask, sleep, outside, signal, rootSignal, onExit, defer } = scope; void ask; void sleep; void outside; void signal; void rootSignal; void onExit; void defer; void Cancelled; void seen; void ext; ${body} }, failed: () => {} } },
})`)[0]!
}
function goesOn(waited: string, to: string): string {
  return `work in a awaits ${waited} outside its scope, and goes on to ${to}: wait for it with outside((signal) => ...)`
}
function caught(to: string): string {
  return `work in a catches what a wait of its scope ends with, Cancelled among it, and goes on to ${to}: rethrow a Cancelled`
}
