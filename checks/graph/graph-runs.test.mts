// What a run of a function the analyser reads where it is written can do, read from how it is written: a handler, an
// answer and what it awaits once that settles, a `setup`, an `exit`, what a handler gives `onExit` and a function
// `initial`. A `return` no run ends at makes no move, a statement no run reaches tells and arms nothing, and a branch
// a condition's type decides is not taken is not read. Each handler is run on the kernel as well, which goes where the
// graph says.
//
//   node --test checks/graph/graph-runs.test.mts
import { deepStrictEqual, ok, strictEqual } from 'node:assert'
import type { StateGraph } from '../../graph/index.ts'
import { run } from './cases.mts'
import { dead, graphsIn, messages, ranUnder, typeErrorsIn, verdictOf } from './graph-helpers.mts'

/** What a program declares beside the state: conditions each way, and what never returns. */
const BESIDE = `
const early: boolean = new Date(0).getTime() === 0
const yes = true as const
const n: number = Number(early)
const one = 1 as const
const nought = 0n
const loose: {} = n
const obj: object = {}
const sometimes: { yes: true } | undefined = early ? undefined : { yes: true }
const fail = (): never => {
  throw new Error('failed')
}
const touch = (): void => {}
const maybe: { go(x: unknown): void; stop(): never } | undefined = early ? undefined : { go() {}, stop: fail }
const go = () => {
  return { at: 'b' } as const
  return { at: 'c' } as const
}
const wide = (): { at: 'b' } | { at: 'c' } => ({ at: 'b' })
function settle() {
  return answered('a', { at: 'x' } as const)
  return answered('b', { at: 'y' } as const)
}
`
/** A state whose `GO` is the body given, from `a`, which may move to `b` and `c`. */
const handled = (body: string, written = 'GO: () => {'): string => `${BESIDE}
type Shape = { states: { a: {}; b: {}; c: {} } }
export const s = state<Shape, { type: 'GO' }>()({
  initial: 'a',
  states: {
    a: {
      on: {
        ${written}
${body}
        },
      },
    },
    b: {},
    c: {},
  },
})
`
/** A state that answers `X` by awaiting work, whose `then` is the body given. */
const awaiting = (then: string, failed = 'undefined'): string => `${BESIDE}
type Asks = { X: { args: {}; answer: string } }
type Net = { here: { svc: { events: never; asks: Asks } }; peers: {}; views: {} }
type Shape = { states: { idle: {}; x: {}; y: {} } }
export const asked = stateIn<Net>()<Shape, never, Asks>()({
  initial: 'idle',
  answers: {
    X: (_, { awaits }) =>
      awaits(
        async () => 1,
        () => {
${then}
        },
        ${failed},
      ),
  },
  states: { idle: {}, x: {}, y: {} },
})
`
/** The graph of the one state a source declares, which compiles. */
const only = (source: string): StateGraph => {
  deepStrictEqual(typeErrorsIn(source), [], source)
  const graphs = graphsIn(source)
  strictEqual(graphs.length, 1, source)
  return graphs[0]!
}
const moves = (graph: StateGraph): string[] => graph.moves.map(({ on, to }) => `${on} → ${to.join(' | ')}`)
/** A handler's graph, held to what the kernel does when it is sent `GO`: it goes where the graph says. */
const ranHandler = async (source: string): Promise<StateGraph> => {
  const graph = only(source)
  const ran = await ranUnder(source)
  strictEqual(verdictOf(ran), 'named', `${source}\nthe kernel went to ${ran.went}`)
  return graph
}

run([
  // holds: graph.runs-read
  [
    'a return no run of a handler ends at makes no move, and a state only it would enter is never entered',
    async () => {
      const programs: readonly (readonly [string, string, string])[] = [
        [`return { at: 'b' }\nreturn { at: 'c' }`, 'b', 'c'],
        [`try { return { at: 'b' } } finally { return { at: 'c' } }`, 'c', 'b'],
        [`if (true) return { at: 'b' }\nreturn { at: 'c' }`, 'b', 'c'],
        [`if (!false) return { at: 'b' }\nreturn { at: 'c' }`, 'b', 'c'],
        [`if (yes) return { at: 'b' }\nreturn { at: 'c' }`, 'b', 'c'],
        [`if (1) return { at: 'b' }\nreturn { at: 'c' }`, 'b', 'c'],
        [`if (0) return { at: 'c' }\nreturn { at: 'b' }`, 'b', 'c'],
        [`if (nought) return { at: 'c' }\nreturn { at: 'b' }`, 'b', 'c'],
        [`if (yes && 0) return { at: 'c' }\nreturn { at: 'b' }`, 'b', 'c'],
        [`if (n || 1) return { at: 'b' }\nreturn { at: 'c' }`, 'b', 'c'],
        [`if (yes ?? n) return { at: 'b' }\nreturn { at: 'c' }`, 'b', 'c'],
        [`if (early ? 1 : 'x') return { at: 'b' }\nreturn { at: 'c' }`, 'b', 'c'],
        [`if ((touch(), 0)) return { at: 'c' }\nreturn { at: 'b' }`, 'b', 'c'],
        [`switch (one) {\ncase 1: return { at: 'b' }\ndefault: return { at: 'c' } }`, 'b', 'c'],
        [`if (!early) {\nfail()\nreturn { at: 'c' } }\nreturn { at: 'b' }`, 'b', 'c'],
        [`if (!early) {\nvoid [fail()]\nreturn { at: 'c' } }\nreturn { at: 'b' }`, 'b', 'c'],
        [`for (;;) { if (early) return { at: 'b' } }\nreturn { at: 'c' }`, 'b', 'c'],
        [`do { if (early) return { at: 'b' } } while (true)\nreturn { at: 'c' }`, 'b', 'c'],
        [`while (0) return { at: 'c' }\nreturn { at: 'b' }`, 'b', 'c'],
        [`for (const each of []) { void each\nreturn { at: 'c' } }\nreturn { at: 'b' }`, 'b', 'c'],
        [`switch (early ? 1 : 2) {\ncase 1: return { at: 'b' }\nreturn { at: 'c' } }`, 'b', 'c'],
        [`out: { if (early) break out\nreturn { at: 'b' } }\nreturn { at: 'b' }\nreturn { at: 'c' }`, 'b', 'c'],
        [`try { return { at: 'b' } } catch { return { at: 'c' } }`, 'b', 'c'],
        [`if (obj) return { at: 'b' }\nreturn { at: 'c' }`, 'b', 'c'],
        [`if (n && 0) return { at: 'c' }\nreturn { at: 'b' }`, 'b', 'c'],
        [`if (n || {}) return { at: 'b' }\nreturn { at: 'c' }`, 'b', 'c'],
        [`if (\`x\${n}\`) return { at: 'b' }\nreturn { at: 'c' }`, 'b', 'c'],
        [`if (!early) {\nvoid (yes ? fail() : 0)\nreturn { at: 'c' } }\nreturn { at: 'b' }`, 'b', 'c'],
        [`if (!early) {\nvoid (!yes || fail())\nreturn { at: 'c' } }\nreturn { at: 'b' }`, 'b', 'c'],
        [`if (!early) return fail()\nreturn { at: 'b' }\nreturn { at: 'c' }`, 'b', 'c'],
        [`do { return { at: 'b' } } while (0)\nreturn { at: 'c' }`, 'b', 'c'],
        [`outer: do { for (;;) { continue outer } } while (0)\nreturn { at: 'b' }\nreturn { at: 'c' }`, 'b', 'c'],
        [`switch (one) {\ncase 1:\ndefault: return { at: 'b' } }\nreturn { at: 'c' }`, 'b', 'c'],
      ]
      for (const [body, to, never] of programs) {
        const graph = await ranHandler(handled(body))
        strictEqual(graph.complete, true, `${body}: ${messages(graph).join('; ')}`)
        deepStrictEqual(moves(graph), [`GO → ${to}`], body)
        deepStrictEqual(dead(messages(graph)), [`${never} is never entered`], body)
      }
    },
  ],
  // holds: graph.runs-read
  [
    'a return on a path a run may take is read: past a condition its type does not decide, in each case, round a loop and in a catch',
    async () => {
      for (const body of [
        `if (n) return { at: 'b' }\nreturn { at: 'c' }`,
        `if (early) return { at: 'b' }\nreturn { at: 'c' }`,
        `switch (early ? 1 : 2) {\ncase 1: return { at: 'b' }\ncase 2: return { at: 'c' } }`,
        `for (const each of [early]) if (each) return { at: 'b' }\nreturn { at: 'c' }`,
        `while (early) return { at: 'b' }\nreturn { at: 'c' }`,
        `try { touch() } catch { return { at: 'b' } }\nreturn { at: 'c' }`,
        `try { return { at: 'b' } } finally { if (early) return { at: 'c' } }`,
        `if (loose) return { at: 'b' }\nreturn { at: 'c' }`,
        `if (sometimes?.yes) return { at: 'b' }\nreturn { at: 'c' }`,
        `let k: boolean = true\nconst flip = () => { k = false }\nif (k) { flip()\nif (k) return { at: 'b' } }\nreturn { at: 'c' }`,
        `maybe?.go(fail())\nif (!early) return { at: 'b' }\nreturn { at: 'c' }`,
        `maybe?.stop()\nif (!early) return { at: 'b' }\nreturn { at: 'c' }`,
        `void (early ? 0 : fail())\nif (!early) return { at: 'b' }\nreturn { at: 'c' }`,
        `const { w = fail() } = { w: 1 }\nvoid w\nif (!early) return { at: 'b' }\nreturn { at: 'c' }`,
        `let u = 0\n;[u = fail()] = [1]\nvoid u\nif (!early) return { at: 'b' }\nreturn { at: 'c' }`,
        `void class { x = fail() }\nif (!early) return { at: 'b' }\nreturn { at: 'c' }`,
        `switch (early ? 1 : 2) {\ncase 1:\ndefault: touch() }\nif (!early) return { at: 'b' }\nreturn { at: 'c' }`,
        `switch (early ? 1 : 2) {\ncase 1: break\ndefault: return { at: 'b' } }\nreturn { at: 'c' }`,
      ]) {
        const graph = await ranHandler(handled(body))
        strictEqual(graph.complete, true, `${body}: ${messages(graph).join('; ')}`)
        deepStrictEqual(moves(graph), ['GO → b | c'], body)
        deepStrictEqual(dead(messages(graph)), [], body)
      }
    },
  ],
  // holds: graph.runs-read
  [
    'a handler, a helper it calls and a getter it returns, read whole where each is written, move only where a run of it returns, whatever its type allows',
    async () => {
      for (const [written, body] of [
        [`GO: (): { at: 'b' } | { at: 'c' } => {`, `return { at: 'b' }`],
        [`GO: function () {`, `return { at: 'b' } as const\nreturn { at: 'c' } as const`],
        [`GO: () => {`, `return go()`],
        [`GO: () => {`, `return wide()`],
        [`GO: () => {`, `return { get at() {\nreturn 'b' as const\nreturn 'c' as const } }`],
      ] as const) {
        const graph = await ranHandler(handled(body, written))
        strictEqual(graph.complete, true, `${written}: ${messages(graph).join('; ')}`)
        deepStrictEqual(moves(graph), ['GO → b'], written)
        deepStrictEqual(dead(messages(graph)), ['c is never entered'], written)
      }
    },
  ],
  // holds: graph.runs-read
  [
    'what an answer awaits returns only where a run of its then or its failed ends',
    () => {
      const x = `answered('a', { at: 'x' } as const)`
      const y = `answered('b', { at: 'y' } as const)`
      for (const [then, failed, to, never] of [
        [`return ${x}\nreturn ${y}`, 'undefined', 'x', 'y'],
        [`try { return ${x} } finally { return ${y} }`, 'undefined', 'y', 'x'],
        [`if (true) return ${x}\nreturn ${y}`, 'undefined', 'x', 'y'],
        [`return ${x}`, `() => {\nreturn ${x}\nreturn ${y} }`, 'x', 'y'],
        [`return ${x}`, 'settle', 'x', 'y'],
      ] as const) {
        const graph = only(awaiting(then, failed))
        strictEqual(graph.complete, true, `${then}: ${messages(graph).join('; ')}`)
        deepStrictEqual(moves(graph), [`X (answering) → ${to}`], then)
        deepStrictEqual(dead(messages(graph)), [`${never} is never entered`], then)
      }
    },
  ],
  // holds: graph.runs-read
  [
    'a statement no run reaches tells and arms nothing, in a handler, a setup, an exit and what a handler gives onExit',
    () => {
      const graph = only(`${BESIDE}
type Net = {
  here: { svc: { events: { type: 'PING' }; asks: {} } }
  peers: { audit: { events: { type: 'LOG' } }; far: { events: { type: 'LOG' } } }
  views: {}
}
type Shape = { states: { a: {}; b: {} } }
export const s = stateIn<Net>()<Shape, { type: 'GO' }>()({
  initial: 'a',
  arms: { t: { after: 5, expired: () => {} } },
  setup: ({ tell }) => {
    if (false) tell({ peer: 'far' }, { type: 'LOG' })
    while (0) tell({ peer: 'far' }, { type: 'LOG' })
    try {
      return
    } catch {
      tell({ peer: 'far' }, { type: 'LOG' })
    }
  },
  states: {
    a: {
      exit: ({ tell }) => {
        throw new Error('left')
        tell({ peer: 'far' }, { type: 'LOG' })
      },
      on: {
        GO: (_, { arm, tell, onExit }) => {
          onExit(({ tell }) => {
            return
            tell({ peer: 'far' }, { type: 'LOG' })
          })
          tell({ peer: 'audit' }, { type: 'LOG' })
          return { at: 'b' }
          arm('t')
          tell('svc', { type: 'PING' })
          function later(): void {
            tell('svc', { type: 'PING' })
          }
          void later
        },
      },
    },
    b: {},
  },
})
`)
      // What a function declared where no run reaches tells is still read: it may be called where it is named.
      deepStrictEqual(graph.edges.map((edge) => `${edge.kind} ${edge.target} from ${edge.fromState}`).sort(), [
        'tell audit from a',
        'tell svc from a',
      ])
      deepStrictEqual(dead(messages(graph)), ['nothing arms t'])
    },
  ],
  // holds: graph.runs-read
  [
    'a finally no run reaches returns nothing: one after a try that never ends and cannot throw',
    () => {
      const graph = only(handled(`try { for (;;) {} } finally { return { at: 'c' } }`))
      strictEqual(graph.complete, true, messages(graph).join('; '))
      deepStrictEqual(moves(graph), [])
      deepStrictEqual(dead(messages(graph)), ['b is never entered', 'c is never entered'])
    },
  ],
  // holds: graph.runs-read
  [
    'a name declared without a value TypeScript checked decides no condition',
    () => {
      const graph = only(
        handled(`if (sure) return { at: 'b' }\nreturn { at: 'c' }`).replace(
          'const early',
          'declare const sure: true\nconst early',
        ),
      )
      strictEqual(graph.complete, true, messages(graph).join('; '))
      deepStrictEqual(moves(graph), ['GO → b | c'])
    },
  ],
  // holds: graph.runs-read
  [
    'a function initial starts where a run of it ends',
    () => {
      const graph = only(`${BESIDE}
type Shape = { states: { a: {}; b: {}; c: {} } }
export const s = state<Shape>()({
  initial: () => {
    if (1) return 'b'
    return 'c'
  },
  states: { a: {}, b: {}, c: {} },
})
`)
      strictEqual(graph.complete, true, messages(graph).join('; '))
      deepStrictEqual(graph.initials[''], ['b'])
      ok(dead(messages(graph)).includes('c is never entered'), messages(graph).join('; '))
    },
  ],
])
