// The package as a consumer gets it: the tarball installed into two projects of their own. The first has none of
// the optional peers, imports `@apackdev/state` and `@apackdev/state/testing`, runs a state on a system and compiles
// a consumer against the packed declarations with `skipLibCheck: false`, writing its own. The second has `vue`, and
// does the same for `@apackdev/state/vue`. What it made is removed either way.
//
//   node tools/package-smoke.mjs [tarball]   (without one, packs this checkout: `prepack` builds dist/ first)
import { execFileSync } from 'node:child_process'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'

// npm's own script, run by this Node, so that no shell reads a path
const npmCli = process.env.npm_execpath?.endsWith('.js')
  ? process.env.npm_execpath
  : path.join(path.dirname(process.execPath), '..', 'lib', 'node_modules', 'npm', 'bin', 'npm-cli.js')
const root = path.resolve(import.meta.dirname, '..')
const manifest = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'))
const tsc = path.join(root, 'node_modules', 'typescript', 'bin', 'tsc')
const node = (args, cwd) =>
  execFileSync(process.execPath, args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'inherit'] })
const npm = (args, cwd) => node([npmCli, ...args], cwd)

const RUNS = `
import { state, system } from '@apackdev/state'
import { defectGuard, manualClock, waitFor } from '@apackdev/state/testing'
const guard = defectGuard()
const clock = manualClock()
const sys = system({ clock, onDefect: guard.onDefect })
const counter = state()({
  data: { n: 0 },
  arms: { later: { after: 10, expired: (_scope) => ({ data: { n: 100 } }) } },
  on: { ADD: (_event, { data, arm }) => (arm('later'), { data: { n: data.n + 1 } }) },
})
const handle = sys.start('counter', counter)
sys.send(handle, { type: 'ADD' })
if ((await waitFor(sys, handle, (shown) => shown.data.n === 1)).data.n !== 1) throw new Error('it did not count')
clock.advance(10)
if ((await waitFor(sys, handle, (shown) => shown.data.n === 100)).data.n !== 100) throw new Error('no timer ran')
guard.check()
sys.close()
`
const TYPES = `
import {
  defineNet,
  given,
  givenOf,
  state,
  stateIn,
  system,
  type AbortSignal,
  type Asks,
  type Causation,
  type DefinedNet,
  type Handle,
  type HoldScope,
  type InferShape,
  type Snapshot,
  type Started,
  type State,
} from '@apackdev/state'
import { manualClock, waitFor } from '@apackdev/state/testing'
type Net = { here: { log: { events: { type: 'LINE'; line: string }; asks: { PING: { answer: string } } } }; peers: {}; views: {} }
export const appNet: DefinedNet<Net> = defineNet<Net>()
const logData = { id: givenOf<string>(), n: 0 }
export const bareGivenCheck: symbol = given
type LogShape = InferShape<{ data: typeof logData }>
export const logOf = state.of<{ shape: LogShape; events: { type: 'INC' } }>()({
  data: logData,
  on: { INC: (_ev, { data }) => ({ data: { n: data.n + 1 } }) },
})
export type LogSnap = Snapshot<LogShape>
export type LogCause = Causation
export type LogSignal = AbortSignal
export const logFromNet = appNet.define('log')<{ data: { n: number } }>()({
  data: { n: 0 },
  on: { LINE: (_event, { data }) => ({ data: { n: data.n + 1 } }) },
  holds: (hold) => ({
    watch: hold((scope: HoldScope<unknown, '', { type: 'LINE'; line: string }, never>) => {
      void scope.signal.aborted
      return () => {}
    }),
  }),
  work: (work) => work({ run: async (data) => data.n, done: () => undefined }),
  answers: (answer) => ({
    PING: answer({ work: async () => 'pong', done: (o) => (o.ok ? o.value : '') }),
  }),
})
const sysFromNet = system(appNet, { clock: manualClock() })
void sysFromNet.start('log', logFromNet)
const counter = state<{ data: { n: number } }, { type: 'ADD' }>()({
  data: { n: 0 },
  on: { ADD: (_event, { data }) => ({ data: { n: data.n + 1 } }) },
})
export const told = stateIn<Net>()<{ data: { kid: Started | null } }, { type: 'GO' }>()({
  data: { kid: null },
  on: { GO: (_event, { tell }) => tell('log', { type: 'LINE', line: '' }) },
})
const sys = system({ clock: manualClock() })
const handle: Handle<{ data: { n: number } }, { type: 'ADD' }> = sys.start('counter', counter)
sys.send(handle, { type: 'ADD' })
// @ts-expect-error an event the state does not take
sys.send(handle, { type: 'NOPE' })
export const n: Promise<number> = waitFor(sys, handle, (shown) => shown.data.n === 1).then((shown) => shown.data.n)
// What a function generic over what it makes returns is written in its declarations by names the package exports
export const made = <A extends Asks>() => state<{}, never, A>()({})
export const parentOf = <A extends Asks>(kid: State<{}, never, A>) =>
  state()({ starts: (start) => ({ kid: start({ state: kid }) }) })
`
const VUE = `
import { createApp, effectScope, nextTick, ref } from 'vue'
import { state, system } from '@apackdev/state'
import { manualClock } from '@apackdev/state/testing'
import { vueBinding } from '@apackdev/state/vue'
import { useRouteSync } from '@apackdev/state/vue-router'
const sys = system({ clock: manualClock() })
const counter = state()({ data: { n: 0 }, on: { ADD: (_event, { data }) => ({ data: { n: data.n + 1 } }), SET: (event) => ({ data: { n: event.n } }) } })
sys.start('counter', counter)
const app = createApp({ render: () => null })
const binding = vueBinding()
binding.provide(app, sys)
const scope = effectScope()
const bound = scope.run(() => app.runWithContext(() => binding.useState('counter')))
const currentRoute = ref({ n: 0 })
const router = {
  currentRoute,
  push: async (n) => { currentRoute.value = { n } },
  replace: async (n) => { currentRoute.value = { n } },
}
scope.run(() => useRouteSync(router, bound, {
  readRoute: (r) => r.n,
  readState: (v) => v.data.n,
  toEvent: (n) => ({ type: 'SET', n }),
  toLocation: (n) => n,
}))
bound.send({ type: 'ADD' })
await nextTick()
await sys.settled()
if (bound.state.value.data.n !== 1 || currentRoute.value.n !== 1) throw new Error('a component did not read or sync what it sent')
scope.stop()
sys.close()
`
const VUE_TYPES = `
import { vueBinding } from '@apackdev/state/vue'
import { useRouteSync, type RouteSyncRouter } from '@apackdev/state/vue-router'
import { state } from '@apackdev/state'
const counter = state<{ data: { n: number } }, { type: 'ADD' } | { type: 'SET'; n: number }>()({
  data: { n: 0 },
  on: {
    ADD: (_event, { data }) => ({ data: { n: data.n + 1 } }),
    SET: (event) => ({ data: { n: event.n } }),
  },
})
const { useState } = vueBinding<{ counter: typeof counter }>()
export const read = (): number => useState('counter').state.value.data.n
// @ts-expect-error a name the window does not run
export const none = () => useState('nobody')
export const sync = (router: RouteSyncRouter<{ readonly n: number }, { n: number }>) =>
  useRouteSync(router, useState('counter'), {
    readRoute: (r) => r.n,
    readState: (v) => v.data.n,
    toEvent: (n) => ({ type: 'SET', n }),
    toLocation: (n) => ({ n }),
  })
`
const TSCONFIG = {
  compilerOptions: {
    module: 'nodenext',
    target: 'es2022',
    strict: true,
    declaration: true,
    emitDeclarationOnly: true,
    outDir: 'declared',
    skipLibCheck: false,
    types: [],
  },
  include: ['*.ts'],
}

const work = fs.mkdtempSync(path.join(os.tmpdir(), 'apack-state-consumer-'))
try {
  let tarball = process.argv[2] && path.resolve(process.argv[2])
  if (!tarball) {
    const [packed] = JSON.parse(npm(['pack', '--json', '--pack-destination', work], root))
    tarball = path.join(work, packed.filename)
  }
  if (!fs.existsSync(tarball)) throw new Error(`No tarball at ${tarball}`)
  const consumer = (name, installs, files) => {
    const dir = path.join(work, name)
    fs.mkdirSync(dir)
    fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ name, private: true, type: 'module' }))
    fs.writeFileSync(path.join(dir, 'tsconfig.json'), JSON.stringify(TSCONFIG))
    npm(['install', '--no-audit', '--no-fund', '--no-package-lock', ...installs], dir)
    for (const [file, text] of Object.entries(files)) fs.writeFileSync(path.join(dir, file), text)
    for (const file of Object.keys(files)) if (file.endsWith('.mjs')) node([file], dir)
    node([tsc, '-p', '.'], dir)
    return dir
  }
  const bare = consumer('bare', ['--omit=peer', tarball], { 'runs.mjs': RUNS, 'types.ts': TYPES })
  if (fs.existsSync(path.join(bare, 'node_modules', 'vue'))) throw new Error('the bare consumer was given vue')
  consumer('full', [tarball, `vue@${manifest.devDependencies.vue}`], {
    'runs.mjs': RUNS,
    'vue.mjs': VUE,
    'types.ts': TYPES,
    'vue-types.ts': VUE_TYPES,
  })
  console.log(`${path.basename(tarball)}: installed, imported and compiled against, with vue and without`)
} finally {
  fs.rmSync(work, { recursive: true, force: true })
}
