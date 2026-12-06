// The package as a consumer gets it: a tarball installed into two clean projects of its own. The first installs
// `@apackdev/state` with zero optional peers to verify `.`, `./inspect`, and `./testing/core` (`defectGuard`,
// `manualClock`, `waitFor`) work at runtime, under synchronous `require(esm)` (no top-level `await`), and under
// `tsc --noEmit` with `skipLibCheck: false`;
// the second installs the optional peers of `./vue` and `./testing` (pinned from this repository's manifest), imports
// every entry at run time, checks synchronous `require(esm)` on `./dist/testing.js` and `./dist/testing-core.js`, and
// runs `tsc --noEmit` against the packed `.d.ts` declarations. Removes what it made either way.
//
//   node scripts/package-smoke.mjs [tarball]   (without one, packs this checkout: `prepack` builds dist/ first)
import { execFileSync } from 'node:child_process'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'

// npm's own script, run by this Node: no shell, which on Windows would split a path at its spaces and read `^` as an
// escape, and nothing that could. `npm_execpath` is it when this runs under npm; beside Node is where npm installs it.
const npmCli = process.env.npm_execpath?.endsWith('.js')
  ? process.env.npm_execpath
  : path.join(
      path.dirname(process.execPath),
      process.platform === 'win32' ? '' : '..',
      process.platform === 'win32' ? '' : 'lib',
      'node_modules',
      'npm',
      'bin',
      'npm-cli.js',
    )
const repoRoot = path.resolve(import.meta.dirname, '..')
const tscBin = path.join(repoRoot, 'node_modules', 'typescript', 'bin', 'tsc')
const run = (args, cwd) =>
  execFileSync(process.execPath, [npmCli, ...args], { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'inherit'] })
const work = fs.mkdtempSync(path.join(os.tmpdir(), 'apack-state-consumer-'))
const bare = path.join(work, 'bare')
const full = path.join(work, 'full')
fs.mkdirSync(bare)
fs.mkdirSync(full)
try {
  let tarball = process.argv[2] && path.resolve(process.argv[2])
  if (!tarball) {
    const [packed] = JSON.parse(run(['pack', '--json', '--pack-destination', work], repoRoot))
    tarball = path.join(work, packed.filename)
  }
  if (!fs.existsSync(tarball)) throw new Error(`No tarball at ${tarball}`)

  // Phase 1: bare consumer with ZERO optional peer dependencies — proves `.` and `./testing/core` work at runtime,
  // under synchronous `require(esm)` (no top-level `await`), and under `tsc --noEmit` with `skipLibCheck: false`.
  fs.writeFileSync(
    path.join(bare, 'package.json'),
    JSON.stringify({ name: 'consumer-bare', private: true, type: 'module' }),
  )
  run(['install', '--omit=peer', '--no-audit', '--no-fund', '--no-package-lock', tarball], bare)
  const bareLoad = [
    "import { createRequire } from 'node:module'",
    "const index = await import('@apackdev/state')",
    "for (const name of ['system', 'forNet', 'state', 'given', 'answered', 'within', 'Cancelled', 'isRefusal', 'windowFrame']) if (!(name in index)) throw new Error(`@apackdev/state has no ${name}`)",
    "if (typeof index.isRefusal !== 'function' || index.isRefusal(new Error('nope'))) throw new Error('@apackdev/state isRefusal did not classify non-refusal error')",
    "const testingCore = await import('@apackdev/state/testing/core')",
    "for (const name of ['defectGuard', 'manualClock', 'waitFor']) if (typeof testingCore[name] !== 'function') throw new Error(`@apackdev/state/testing/core has no ${name}`)",
    "const syncCore = createRequire(import.meta.url)('./node_modules/@apackdev/state/dist/testing-core.js')",
    "if (typeof syncCore.waitFor !== 'function' || typeof syncCore.manualClock !== 'function' || typeof syncCore.defectGuard !== 'function') throw new Error('require(dist/testing-core.js) did not expose waitFor, manualClock, and defectGuard')",
    "const inspect = await import('@apackdev/state/inspect')",
    'const inspector = inspect.createInspector()',
    'const clock = testingCore.manualClock(100)',
    'let ticked = 0',
    'clock.after(25, () => { ticked = clock.now() })',
    'clock.advance(25)',
    "if (ticked !== 125 || clock.pending !== 0) throw new Error('manualClock did not fire timer at expected timestamp')",
    'let asyncTicks = 0',
    'const poll = () => { clock.after(10, () => { asyncTicks++; void Promise.resolve().then(() => { if (asyncTicks < 3) poll() }) }) }',
    'poll()',
    'await clock.run(30)',
    "if (asyncTicks !== 3 || clock.now() !== 155 || clock.pending !== 0) throw new Error('manualClock.run did not flush async timers')",
    'const guard = testingCore.defectGuard(inspector)',
    "const sys = index.system({ side: 'window', clock, ...inspector.hooks('window') })",
    'const counter = index.state()({ data: { count: 0 }, on: { ADD: (_, { data }) => ({ data: { count: data.count + 1 } }) } })',
    "const handle = sys.start('counter', counter)",
    'const reached = testingCore.waitFor(sys, handle, (value) => value.data.count === 1, { timeout: 50, clock })',
    "sys.send(handle, { type: 'ADD' })",
    'const finalValue = await reached',
    "if (finalValue.data.count !== 1) throw new Error('a state made from the bare installed package did not count')",
    'guard[Symbol.dispose]()',
    'sys.stop()',
  ].join('\n')
  fs.writeFileSync(path.join(bare, 'load.mjs'), bareLoad)
  execFileSync(process.execPath, ['load.mjs'], { cwd: bare, stdio: 'inherit' })

  fs.writeFileSync(
    path.join(bare, 'tsconfig.json'),
    JSON.stringify({
      compilerOptions: {
        strict: true,
        noEmit: true,
        module: 'nodenext',
        moduleResolution: 'nodenext',
        target: 'es2022',
        lib: ['es2022', 'dom'],
        skipLibCheck: false,
      },
      include: ['check.ts'],
    }),
  )
  const bareTypes = [
    "import { isRefusal, state, system, type Clock } from '@apackdev/state'",
    "import { createInspector } from '@apackdev/state/inspect'",
    "import { defectGuard, manualClock, waitFor, type Defect, type DefectGuard, type ManualClock, type WaitForOptions } from '@apackdev/state/testing/core'",
    "const counter = state<{ data: { count: number } }, { type: 'ADD' }>()({",
    '  data: { count: 0 },',
    '  on: { ADD: (_, { data }) => ({ data: { count: data.count + 1 } }) },',
    '})',
    'const checkRefusal: (err: unknown) => boolean = isRefusal',
    'const inspector = createInspector()',
    'const defects: Defect[] = []',
    'const guard: DefectGuard = defectGuard((d) => defects.push(d))',
    'const unwatch: () => void = guard.watch(inspector)',
    'const inspGuard: DefectGuard = defectGuard(inspector)',
    'const clock: ManualClock = manualClock(0)',
    'const ran: Promise<void> = clock.run(10)',
    'const asClock: Clock = clock',
    'const opts: WaitForOptions = { timeout: 10, clock: asClock }',
    "const sys = system({ side: 'window', clock, onDefect: guard.onDefect })",
    "const handle = sys.start('counter', counter)",
    'const pending: Promise<{ readonly data: { readonly count: number } }> = waitFor(sys, handle, (v) => v.data.count === 1, opts)',
    'void checkRefusal; void pending; void unwatch; void inspGuard; void ran',
  ].join('\n')
  fs.writeFileSync(path.join(bare, 'check.ts'), bareTypes)
  execFileSync(process.execPath, [tscBin, '-p', 'tsconfig.json'], { cwd: bare, stdio: 'inherit' })

  // Phase 2: full consumer with optional peers for `./vue` and `./testing`, plus consumer `.d.ts` typecheck.
  const devDeps = JSON.parse(fs.readFileSync(path.join(repoRoot, 'package.json'), 'utf8')).devDependencies
  fs.writeFileSync(
    path.join(full, 'package.json'),
    JSON.stringify({
      name: 'consumer-full',
      private: true,
      type: 'module',
      dependencies: {
        '@vue/reactivity': '^3.5.0',
        '@vue/runtime-core': '^3.5.0',
        '@apackdev/link': devDeps['@apackdev/link'],
        '@apackdev/orderings': devDeps['@apackdev/orderings'],
      },
    }),
  )
  run(['install', '--no-audit', '--no-fund', '--no-package-lock', tarball], full)
  const fullLoad = [
    "import { createRequire } from 'node:module'",
    "const index = await import('@apackdev/state')",
    "for (const name of ['system', 'forNet', 'state', 'given', 'answered', 'within', 'Cancelled', 'isRefusal', 'windowFrame']) if (!(name in index)) throw new Error(`@apackdev/state has no ${name}`)",
    "if (typeof index.isRefusal !== 'function' || index.isRefusal(new Error('nope'))) throw new Error('@apackdev/state isRefusal did not classify non-refusal error')",
    "const vue = await import('@apackdev/state/vue')",
    "if (typeof vue.vueBinding !== 'function') throw new Error('@apackdev/state/vue has no vueBinding')",
    "const vueRouter = await import('@apackdev/state/vue-router')",
    "if (typeof vueRouter.useRouteSync !== 'function') throw new Error('@apackdev/state/vue-router has no useRouteSync')",
    "const testingCore = await import('@apackdev/state/testing/core')",
    "for (const name of ['waitFor', 'manualClock', 'defectGuard']) if (typeof testingCore[name] !== 'function') throw new Error(`@apackdev/state/testing/core has no ${name}`)",
    "const testing = await import('@apackdev/state/testing')",
    "for (const name of ['explore', 'sample', 'replay', 'everyOrder', 'onSchedule', 'connect', 'fromEvents', 'inspectOrder', 'waitFor', 'manualClock', 'defectGuard']) if (typeof testing[name] !== 'function') throw new Error(`@apackdev/state/testing has no ${name}`)",
    "if (testing.waitFor !== testingCore.waitFor || testing.manualClock !== testingCore.manualClock || testing.defectGuard !== testingCore.defectGuard) throw new Error('@apackdev/state/testing did not re-export @apackdev/state/testing/core')",
    'const req = createRequire(import.meta.url)',
    "const syncTesting = req('./node_modules/@apackdev/state/dist/testing.js')",
    "const syncTestingCore = req('./node_modules/@apackdev/state/dist/testing-core.js')",
    "if (typeof syncTesting.connect !== 'function' || syncTesting.waitFor !== syncTestingCore.waitFor) throw new Error('require(dist/testing.js) failed synchronous ESM load')",
    "const graph = await import('@apackdev/state/graph')",
    "for (const name of ['analyseGraphs', 'formatGraphs', 'runGraphCli']) if (typeof graph[name] !== 'function') throw new Error(`@apackdev/state/graph has no ${name}`)",
    "const inspect = await import('@apackdev/state/inspect')",
    "for (const name of ['createInspector', 'formatCausalTrace']) if (typeof inspect[name] !== 'function') throw new Error(`@apackdev/state/inspect has no ${name}`)",
    "const sys = index.system({ side: 'window' })",
    'const counter = index.state()({ data: { count: 0 }, on: { ADD: (_, { data }) => ({ data: { count: data.count + 1 } }) } })',
    "const handle = sys.start('counter', counter)",
    "sys.send(handle, { type: 'ADD' })",
    'while (!sys.idle()) await new Promise((resolve) => setImmediate(resolve))',
    "if (sys.read(handle).data.count !== 1) throw new Error('a state made from the installed package did not count')",
    'sys.stop()',
  ].join('\n')
  fs.writeFileSync(path.join(full, 'load.mjs'), fullLoad)
  execFileSync(process.execPath, ['load.mjs'], { cwd: full, stdio: 'inherit' })

  fs.writeFileSync(
    path.join(full, 'tsconfig.json'),
    JSON.stringify({
      compilerOptions: {
        strict: true,
        noEmit: true,
        module: 'nodenext',
        moduleResolution: 'nodenext',
        target: 'es2022',
        lib: ['es2022', 'dom'],
        skipLibCheck: false,
      },
      include: ['check.ts'],
    }),
  )
  const consumerTypes = [
    "import { answered, forNet, given, isRefusal, state, system, type AsksOf, type EventsOf, type ShapeOf } from '@apackdev/state'",
    "import { vueBinding } from '@apackdev/state/vue'",
    "import { useRouteSync, type RouteSyncBound, type RouteSyncRouter, type RouteSyncSpec } from '@apackdev/state/vue-router'",
    "import { connect, defectGuard, everyOrder, manualClock, onSchedule, type Defect, type ManualClock } from '@apackdev/state/testing'",
    "import { defectGuard as coreDefectGuard, manualClock as coreManualClock, waitFor as coreWaitFor, type WaitForOptions } from '@apackdev/state/testing/core'",
    "import { analyseGraphs, formatGraphs, runGraphCli, type GraphOptions, type StateGraph } from '@apackdev/state/graph'",
    "import { createInspector, formatCausalTrace, type Inspector, type InspectedStep } from '@apackdev/state/inspect'",
    "const counter = state<{ data: { id: string; count: number } }, { type: 'ADD' }, { GET: { args: {}; answer: number } }>()({",
    '  data: { id: given, count: 0 },',
    '  on: { ADD: (_, { data }) => ({ data: { count: data.count + 1 } }) },',
    '  answers: { GET: (_, { data }) => answered(data.count, { data: { count: data.count } }) },',
    '})',
    "const _cs: ShapeOf<typeof counter> = { data: { id: '', count: 0 } }",
    "const _ce: EventsOf<typeof counter> = { type: 'ADD' }",
    'const _ca: AsksOf<typeof counter> = { GET: { args: {}, answer: 0 } }',
    'type AppNet = {',
    '  systems: { svc: { events: never; asks: { PING: { args: {}; answer: string }; SAVE: { args: { text: string }; answer: null } } } }',
    '  surfaces: {}',
    '  views: { docs: { detail: { args: { id: string }; result: string }; all: { args: {}; result: number } } }',
    '}',
    "const appState = forNet<AppNet>((name) => (name.includes('/') ? name : `app/${name}`))",
    'const panel = appState<{',
    '  data: { id: string | null; rev: number }',
    "  calls: { ping: 'single'; tag: 'each'; save: { many: { text: string } } }",
    "}, { type: 'GO'; text: string }>()({",
    '  data: { id: null, rev: 0 },',
    '  follows: (follow) => ({',
    "    detail: follow('docs', 'detail', { from: ['id'], args: ({ id }) => (id ? { id } : null), updated: () => {} }),",
    "    all: follow('docs', 'all', { from: ['rev'], updated: () => {} }),",
    '  }),',
    '  loads: (load) => ({',
    "    status: load('svc', 'PING', { from: ['rev'], done: () => {} }),",
    '  }),',
    '  calls: ({ single, each, many }) => ({',
    "    ping: single('svc', 'PING', { done: () => {} }),",
    "    tag: each('svc', 'PING', { done: (_o, { key }) => { void key } }),",
    "    save: many('svc', 'SAVE', { done: (_o, { input }) => { const _t: string = input.text; void _t } }),",
    '  }),',
    "  on: { GO: ({ text }, { call }) => { call('ping'); call('tag', 'k'); call('save', { text }) } },",
    '})',
    'const defects: Defect[] = []',
    'using guard = defectGuard((d) => defects.push(d))',
    "using backend = system({ side: 'backend', onDefect: guard.onDefect })",
    "using win = system({ side: 'window', onDefect: guard.onDefect })",
    'using link = connect(win, backend)',
    "const handle = backend.start('counter', counter, { id: 'c1' })",
    "const panelHandle = win.start('panel', panel)",
    'const _pendingCount: number = win.read(panelHandle).pending.save',
    "backend.send(handle, { type: 'ADD' })",
    "const binding = vueBinding<{ counter: typeof counter }>((name) => (name.includes('/') ? name : `app/${name}`))",
    'const _g: (files: readonly string[], options?: GraphOptions) => ReadonlyMap<string, readonly StateGraph[]> = analyseGraphs',
    'const _mc: ManualClock = manualClock(0)',
    'const _wo: WaitForOptions = { timeout: 10, clock: _mc }',
    'const _refusalCheck: (err: unknown) => boolean = isRefusal',
    'const _routeSync: typeof useRouteSync = useRouteSync',
    'type _RouteSyncTypes = [RouteSyncRouter<string>, RouteSyncBound<number, string>, RouteSyncSpec<number, string, number, { path: string }, string>]',
    'void binding; void everyOrder; void onSchedule; void link; void _pendingCount; void _g; void formatGraphs; void runGraphCli; void _cs; void _ce; void _ca; void coreDefectGuard; void coreManualClock; void coreWaitFor; void _wo; void _refusalCheck; void _routeSync; void (0 as unknown as _RouteSyncTypes)',
  ].join('\n')
  fs.writeFileSync(path.join(full, 'check.ts'), consumerTypes)
  execFileSync(process.execPath, [tscBin, '-p', 'tsconfig.json'], { cwd: full, stdio: 'inherit' })

  // Verify the packed CLI bin runs end-to-end against a real state file using `--tsconfig`.
  const binScript = path.join(full, 'node_modules', '@apackdev', 'state', 'bin', 'apack-state-graph.mjs')
  const graphOut = execFileSync(
    process.execPath,
    [
      binScript,
      '--tsconfig',
      path.join(repoRoot, 'tsconfig.json'),
      path.join(repoRoot, 'checks', 'graphs', 'custom-alias.mts'),
    ],
    { cwd: full, encoding: 'utf8' },
  )
  if (!graphOut.includes('SettingsShape') || !graphOut.includes('findings: none'))
    throw new Error(`packed apack-state-graph bin returned unexpected output:\n${graphOut}`)

  console.log('bare zero-peer install + types, all entries, require(esm), state run, graph bin, and consumer types ok')
} finally {
  fs.rmSync(work, { recursive: true, force: true })
}
