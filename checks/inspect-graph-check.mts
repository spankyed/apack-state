// The causal inspector's coverage against graphs the graph tool reads from source: what began a move is named in a
// log by its kind and in a graph by a phrase, and coverage is only right while the two agree. So the states of
// `graphs/moved.mts`, which move for each reason a state can, are run, and every move the tool reads from their types
// has to be the move coverage saw. Needs Node: the graph tool reads files.
//
//   npx vitest run inspect-graph
import { deepStrictEqual, strictEqual } from 'node:assert'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { rest, run, system } from './checks.mts'
import { analyseGraphs, runGraphCli, type StateGraph } from '../src/graph.ts'
import { createInspector } from '../src/inspect.ts'
import type { Clock, ViewHost } from '../src/index.ts'
import { instant, instantFailed, rootInstant } from './graphs/birth-step.mts'
import { breaking, calling, resting, sent, shifting, slow, viewing } from './graphs/moved.mts'
import { live as soundnessLive } from './graphs/soundness.mts'

const here = dirname(fileURLToPath(import.meta.url))
const tsconfig = join(here, '..', 'tsconfig.json')
const file = join(here, 'graphs', 'moved.mts')

/**
 * Each state `source` declares, as the graph tool reads it and as the kernel runs it under an inspector given what was
 * read, with a clock that never expires a timer: its graph, and what the inspector said of it, each as `from on to`,
 * sent each event `runs` lists for it. `runs` names every state, in the order the source declares them.
 */
const ranIn = async (
  source: string,
  runs: Readonly<Record<string, readonly string[]>>,
): Promise<Record<string, { readonly graph: StateGraph; readonly said: readonly string[] }>> => {
  const work = mkdtempSync(join(tmpdir(), 'apack-inspect-graph-'))
  try {
    const states = join(work, 'states.ts')
    writeFileSync(
      states,
      `import { state } from '${join(here, '..', 'src', 'index.ts').replaceAll('\\', '/')}'\n${source}`,
    )
    const graphs = analyseGraphs([states], { tsconfig }).get(states)!
    const made = (await import(pathToFileURL(states).href)) as Record<string, unknown>
    return Object.fromEntries(
      Object.entries(runs).map(([name, send], index) => {
        const graph = graphs[index]!
        const said: string[] = []
        const inspector = createInspector({
          graphs: { [name]: graph },
          onUndeclared: (one) => void said.push(`${one.from} ${one.on} ${one.to}`),
        })
        const sys = system({
          side: 'backend',
          clock: { now: () => 0, after: () => () => {} },
          ...inspector.hooks('one'),
        })
        const handle = sys.start(name, made[name] as never)
        for (const type of send) sys.send(handle, { type } as never)
        sys.stop()
        return [name, { graph, said }]
      }),
    )
  } finally {
    rmSync(work, { recursive: true, force: true })
  }
}
/**
 * Declares `t`, which `GO` arms, and `b`, which `B` moves to, declares `u`, and on `LIE` arms `u` where its type says `t`:
 * what the graph tool reads arms only `t`.
 */
const unreadSource = (arms: (timer: string) => string): string => `
type Shape = { arms: { t: 'single' }; states: { a: {}; b: { arms: { u: 'single' } } } }
type Sent = { type: 'GO' } | { type: 'B' } | { type: 'LIE' }
const lie = (): { readonly k: 't' } => JSON.parse('{"k":"u"}')
export const read = state<Shape, Sent>()({
  initial: 'a',
  arms: ${arms('t')},
  on: {
    GO: (_, { arm }) => {
      arm('t')
    },
    B: () => ({ at: 'b' }),
  },
  states: {
    a: {},
    b: {
      arms: ${arms('u')},
      on: {
        LIE: (_, { arm }) => {
          arm(lie().k)
        },
      },
    },
  },
})
`

await run([
  [
    "every move the graph tool reads from a state's types is the move coverage saw it make, named the same",
    async () => {
      // In the order the file declares them, which is the order the tool reads them in.
      const names = ['sent', 'viewing', 'slow', 'calling', 'resting', 'breaking', 'shifting']
      const read = analyseGraphs([file], { tsconfig }).get(file)!
      const graphs = Object.fromEntries(names.map((name, index) => [name, read[index]!]))

      const inspector = createInspector()
      const due: Array<() => void> = []
      const clock: Clock = {
        now: () => 0,
        after: (_ms, expire) => {
          due.push(expire)
          return () => {}
        },
      }
      const views: ViewHost = (_feature, _view, _args, updated) => {
        updated({ ok: true, value: 1 })
        return () => {}
      }
      const sys = system({ side: 'backend', clock, views, ...inspector.hooks('one') })
      sys.send(sys.start('sent', sent), { type: 'WAIT' })
      sys.start('viewing', viewing)
      sys.start('slow', slow)
      sys.send(sys.start('calling', calling), { type: 'GO' })
      sys.start('resting', resting)
      sys.start('breaking', breaking)
      const asked = sys.start('shifting', shifting)
      await sys.ask(asked, 'SHIFT', {})
      await sys.ask(asked, 'LATER', {})
      await rest()
      for (const expire of due.splice(0)) expire()
      await rest()
      sys.stop()

      const covered = Object.fromEntries(inspector.coverage(graphs).map((each) => [each.ref, each]))
      // Each declared move was made, but for work that could have failed and did not.
      deepStrictEqual(
        Object.fromEntries(
          names.map((name) => [name, covered[name]!.declaredMoves.filter((move) => !move.hit).map((move) => move.on)]),
        ),
        {
          sent: [],
          viewing: [],
          slow: [],
          calling: [],
          resting: ['(its work fails)'],
          breaking: [],
          shifting: [],
        },
      )
      // Explicit trigger verification for progress, failure, sync ask, and async answer.
      deepStrictEqual(covered.calling!.observedMoves, [
        { from: 'idle', on: 'slow (progress)', to: 'hearing' },
        { from: 'hearing', on: 'slow (done)', to: 'heard' },
      ])
      deepStrictEqual(covered.breaking!.observedMoves, [{ from: 'busy', on: '(its work fails)', to: 'upset' }])
      deepStrictEqual(covered.shifting!.observedMoves, [
        { from: 'idle', on: 'SHIFT (answering)', to: 'shifted' },
        { from: 'shifted', on: 'LATER (answering)', to: 'later' },
      ])
      // Nothing moved outside its static graph, and every state was visited.
      for (const name of names) {
        deepStrictEqual(covered[name]!.undeclaredMoves, [])
        deepStrictEqual(covered[name]!.unknownMoves, [])
        deepStrictEqual(covered[name]!.unvisitedStates, [])
      }
    },
  ],
  [
    'coverage records birth-step synchronous run and failed moves against their static graphs',
    () => {
      const birthFile = join(here, 'graphs', 'birth-step.mts')
      const names = ['instant', 'instantFailed', 'rootInstant']
      const read = analyseGraphs([birthFile], { tsconfig }).get(birthFile)!
      const graphs = Object.fromEntries(names.map((name, index) => [name, read[index]!]))

      const inspector = createInspector()
      const sys = system({ side: 'backend', ...inspector.hooks('one') })
      sys.start('instant', instant)
      sys.start('instantFailed', instantFailed)
      sys.start('rootInstant', rootInstant)
      sys.stop()

      const covered = Object.fromEntries(inspector.coverage(graphs).map((each) => [each.ref, each]))
      deepStrictEqual(covered.instant!.observedMoves, [{ from: 'boot', on: '(its work ends)', to: 'done' }])
      deepStrictEqual(covered.instant!.unvisitedStates, [])
      deepStrictEqual(covered.instantFailed!.observedMoves, [{ from: 'boot', on: '(its work fails)', to: 'upset' }])
      deepStrictEqual(covered.instantFailed!.unvisitedStates, [])
      deepStrictEqual(covered.rootInstant!.observedMoves, [{ from: 'boot', on: '(its work ends)', to: 'done' }])
      deepStrictEqual(covered.rootInstant!.unvisitedStates, [])
      for (const name of names) {
        deepStrictEqual(covered[name]!.undeclaredMoves, [])
        deepStrictEqual(covered[name]!.unknownMoves, [])
        deepStrictEqual(
          covered[name]!.declaredMoves.filter((move) => !move.hit),
          [],
        )
      }
    },
  ],
  [
    'coverage verifies soundness.mts transitions directly against its static graph',
    () => {
      const soundnessFile = join(here, 'graphs', 'soundness.mts')
      const graph = analyseGraphs([soundnessFile], { tsconfig }).get(soundnessFile)![0]!

      const events = [
        'LET',
        'HELPER',
        'PROP_CLOSURE',
        'PROP_ALIAS',
        'PROP_MUTATOR',
        'PROP_ASSIGN',
        'PROP_GUARD',
      ] as const
      // Run twice to confirm module-level state (such as `PROP_GUARD`'s box) is restored cleanly between runs.
      for (let pass = 0; pass < 2; pass++) {
        const inspector = createInspector()
        const sys = system({ side: 'backend', ...inspector.hooks('one') })
        for (const type of events) {
          const handle = sys.start('live', soundnessLive)
          sys.send(handle, { type })
          sys.stop(handle)
        }
        sys.stop()

        const [cov] = inspector.coverage({ live: graph })
        deepStrictEqual(cov!.undeclaredMoves, [])
        deepStrictEqual(cov!.unknownMoves, [])
        deepStrictEqual(cov!.unvisitedStates, [])
        deepStrictEqual(
          cov!.declaredMoves.filter((m) => m.to === 'b'),
          events.map((on) => ({ from: 'anywhere', on, to: 'b', hit: true })),
        )
        deepStrictEqual(
          cov!.observedMoves,
          events.map((on) => ({ from: 'a', on, to: 'b' })),
        )
      }
    },
  ],
  [
    'runGraphCli --json output plugs directly into createInspector({ graphs, onUndeclared }) and coverage()',
    () => {
      const soundnessFile = join(here, 'graphs', 'soundness.mts')
      let jsonOut = ''
      let errOut = ''
      const status = runGraphCli(['--tsconfig', tsconfig, '--json', soundnessFile], {
        out: (text) => {
          jsonOut += text
        },
        err: (text) => {
          errOut += text
        },
      })
      strictEqual(status, 0, errOut)
      strictEqual(errOut, '')
      const parsed = JSON.parse(jsonOut) as { version: 1; files: Array<{ file: string; graphs: StateGraph[] }> }
      strictEqual(parsed.version, 1)
      strictEqual(parsed.files.length, 1)
      strictEqual(parsed.files[0]!.file, soundnessFile)
      const graphs = Object.fromEntries(parsed.files[0]!.graphs.map((g) => [g.title, g]))

      const undeclared: unknown[] = []
      const inspector = createInspector({
        graphs,
        onUndeclared: (move) => undeclared.push(move),
      })
      const sys = system({ side: 'backend', ...inspector.hooks('one') })
      const handle = sys.start('Shape', soundnessLive)
      sys.send(handle, { type: 'LET' })
      sys.stop()

      deepStrictEqual(undeclared, [])
      deepStrictEqual(inspector.defects, [])
      const [cov] = inspector.coverage()
      strictEqual(cov!.title, 'Shape')
      strictEqual(cov!.ref, 'Shape')
      deepStrictEqual(cov!.observedMoves, [{ from: 'a', on: 'LET', to: 'b' }])
      deepStrictEqual(cov!.undeclaredMoves, [])
    },
  ],
  [
    'a timer whose arms entry the graph tool could not read is listed as unread where it may be armed, and is no violation armed there',
    async () => {
      const send = ['GO', 'B', 'LIE']
      const block = await ranIn(
        unreadSource(
          (timer) => `({ single }) => {\n    const made = { ${timer}: single({ after: 5 }) }\n    return made\n  }`,
        ),
        { read: send },
      )
      const named = await ranIn(
        unreadSource((timer) => `function armsOf({ single }) {\n    return { ${timer}: single({ after: 5 }) }\n  }`),
        { read: send },
      )
      // Where `t`'s entry is not read, its `expired` may be anything a state holds, which arms nothing in `b`.
      for (const { read } of [block, named]) {
        deepStrictEqual([read!.graph.arms, read!.graph.unreadArms], [[], [{ name: 't', in: '' }]])
        deepStrictEqual(read!.said, ['b (arm) u'])
      }
      const held = await ranIn(
        `
type Shape = { arms: { t: 'single' }; states: { a: {}; b: { arms: { u: 'single' } } } }
type Sent = { type: 'GO' } | { type: 'B' } | { type: 'LIE' }
type Armed = { arm: (name: 't' | 'u') => void }
const def = {
  initial: 'a' as const,
  arms: ({ single }: { single: (options: { after: number }) => unknown }) => ({ t: single({ after: 5 }) }),
  on: {
    GO: (_: unknown, { arm }: Armed) => {
      arm('t')
    },
    B: () => ({ at: 'b' as const }),
  },
  states: {
    a: {},
    b: {
      arms: ({ single }: { single: (options: { after: number }) => unknown }) => ({ u: single({ after: 5 }) }),
      on: {
        LIE: (_: unknown, { arm }: Armed) => {
          arm('u')
        },
      },
    },
  },
}
export const held = state<Shape, Sent>()(def as never)
`,
        { held: send },
      )
      deepStrictEqual(
        [held.held!.graph.arms, held.held!.graph.unreadArms],
        [
          [],
          [
            { name: 't', in: '' },
            { name: 'u', in: 'b' },
          ],
        ],
      )
      deepStrictEqual(
        held.held!.said.filter((one) => one.includes(' (arm) ')),
        [],
      )
    },
  ],
  [
    'a timer the graph tool reads as declared by a state is no violation armed in a state inside it',
    async () => {
      const ran = await ranIn(
        `
export const parent = state<{ states: { p: { arms: { t: 'single' }; states: { c: {} } } } }, { type: 'T' }>()({
  initial: 'p',
  states: {
    p: {
      arms: ({ single }) => ({ t: single({ after: 5 }) }),
      initial: 'c',
      states: {
        c: {
          on: {
            T: (_, { arm }) => {
              arm('t')
            },
          },
        },
      },
    },
  },
})
`,
        { parent: ['T'] },
      )
      deepStrictEqual(
        [ran.parent!.graph.arms, ran.parent!.graph.unreadArms],
        [[{ name: 't', in: 'p', kind: 'single', after: '5ms', whenArmed: 'restart' }], []],
      )
      deepStrictEqual(ran.parent!.said, [])
    },
  ],
])
