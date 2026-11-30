// The causal inspector's coverage against graphs the graph tool reads from source: what began a move is named in a
// log by its kind and in a graph by a phrase, and coverage is only right while the two agree. So the states of
// `graphs/moved.mts`, which move for each reason a state can, are run, and every move the tool reads from their types
// has to be the move coverage saw. Needs Node: the graph tool reads files.
//
//   npx vitest run inspect-graph
import { deepStrictEqual } from 'node:assert'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { rest, run, system } from './checks.mts'
import { analyseGraphs } from '../src/graph.ts'
import { createInspector } from '../src/inspect.ts'
import type { Clock, ViewHost } from '../src/index.ts'
import { instant, instantFailed, rootInstant } from './graphs/birth-step.mts'
import { breaking, calling, resting, sent, shifting, slow, viewing } from './graphs/moved.mts'
import { live as soundnessLive } from './graphs/soundness.mts'

const here = dirname(fileURLToPath(import.meta.url))
const tsconfig = join(here, '..', 'tsconfig.json')
const file = join(here, 'graphs', 'moved.mts')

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
      deepStrictEqual(covered.rootInstant!.observedMoves, [{ from: '', on: '(its work ends)', to: 'done' }])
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
])
