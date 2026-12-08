// What a run of a function the analyser reads where it is written can do, read from how it is written: a handler, an
// answer and what it awaits once that settles, an `entered`, an `exit`, what an effect gives `onExit` and a function
// `initial`. A `return` no run ends at makes no move, a statement no run reaches tells and arms nothing, and a branch
// a condition's type decides is not taken is not read. Each handler is run on the kernel as well, which goes where the
// graph says.
//
//   node --test checks/graph/graph-runs.test.mts
import { deepStrictEqual, ok, strictEqual } from 'node:assert'
import { dirname, join } from 'node:path'
import { analyseGraphs, type StateGraph } from '../../graph/index.ts'
import { run } from './cases.mts'
import {
  dead,
  graphsIn,
  messages,
  ranUnder,
  strictGraphsIn,
  tsconfig,
  typeErrorsIn,
  verdictOf,
  written,
} from './graph-helpers.mts'

/** What a program declares beside the state: conditions each way, and what never returns. */
const BESIDE = `
const early: boolean = new Date(0).getTime() === 0
const yes = true as const
const n: number = Number(early)
const one = 1 as const
const nought = 0n
const loose: {} = n
const obj: object = {}
const no: false = false
const nil: null = null
const big: BigInt = 0n
const str: String = ''
const pick = (): boolean => early
const key = (): string => 'k'
const kx: 'x' | 'y' = early ? 'x' : 'y'
const bn: bigint = early ? -1n : 1n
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
        [`while (!early) {\nfail()\nreturn { at: 'c' } }\nreturn { at: 'b' }`, 'b', 'c'],
        [
          `switch (kx) {\ncase 'x': return { at: 'b' }\ncase 'x': return { at: 'c' }\ndefault: return { at: 'b' } }`,
          'b',
          'c',
        ],
        [
          `const k = 'x' as const\nswitch (k) {\ncase 'x': return { at: 'b' }\ncase 'x': return { at: 'c' } }\nreturn { at: 'c' }`,
          'b',
          'c',
        ],
        [`try { const o = 1\nreturn { at: 'b' } } catch { return { at: 'c' } }`, 'b', 'c'],
        [
          `try { const o = { ['k']: 1, [0]: 2, [\`t\`]: 3 }\nreturn { at: 'b' } } catch { return { at: 'c' } }`,
          'b',
          'c',
        ],
        [
          `const k = 'x' as const\nswitch (k) {\ncase 'x': return { at: 'b' }\ncase key(): return { at: 'c' } }\nreturn { at: 'c' }`,
          'b',
          'c',
        ],
        [`if (str ? void 0 : no) return { at: 'c' }\nreturn { at: 'b' }`, 'b', 'c'],
        [`for (const k in {}) { void k\nreturn { at: 'c' } }\nreturn { at: 'b' }`, 'b', 'c'],
        [`if (pick()) return { at: 'b' }\ndo {} while (fail())\nreturn { at: 'c' }`, 'b', 'c'],
        [`if (pick()) return { at: 'b' }\nwhile (fail()) { return { at: 'c' } }\nreturn { at: 'c' }`, 'b', 'c'],
        [
          `if (pick()) return { at: 'b' }\nswitch (fail()) {\ncase 1: return { at: 'c' } }\nreturn { at: 'c' }`,
          'b',
          'c',
        ],
        [`if (pick()) return { at: 'b' }\nif (fail()) return { at: 'c' }\nreturn { at: 'c' }`, 'b', 'c'],
        [
          `if (pick()) return { at: 'c' }\nswitch (kx) {\ncase fail(): return { at: 'b' } }\nreturn { at: 'c' }`,
          'c',
          'b',
        ],
        [
          `if (pick()) return { at: 'c' }\nswitch (kx) {\ndefault: return { at: 'b' }\ncase fail(): return { at: 'b' } }`,
          'c',
          'b',
        ],
        [
          `const k = 'x' as const\nif (pick()) return { at: 'b' }\nswitch (k) {\ncase null: return { at: 'c' }\ncase (fail() as 'x'): return { at: 'c' } }\nreturn { at: 'c' }`,
          'b',
          'c',
        ],
        [
          `const k = 'x' as const\nif (pick()) return { at: 'b' }\nswitch (k) {\ncase null: return { at: 'c' }\ncase (fail() as undefined): return { at: 'c' } }\nreturn { at: 'c' }`,
          'b',
          'c',
        ],
        [
          `const k = 'x' as const\nswitch (k) {\ncase 'x': return { at: 'b' }\ncase key(): return { at: 'c' }\ncase 'x': return { at: 'c' } }\nreturn { at: 'c' }`,
          'b',
          'c',
        ],
        [`if (no || nil) return { at: 'c' }\nreturn { at: 'b' }`, 'b', 'c'],
        [
          `for (const each of [early]) {\nif (!each) throw new Error('x')\nelse continue\nreturn { at: 'c' } }\nreturn { at: 'b' }`,
          'b',
          'c',
        ],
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
        `out: { if (early) break out\nreturn { at: 'b' } }\nreturn { at: 'c' }`,
        `const later = () => fail()\nvoid later\nif (!early) return { at: 'b' }\nreturn { at: 'c' }`,
        `function later() {\nfail() }\nvoid later\nif (!early) return { at: 'b' }\nreturn { at: 'c' }`,
        `if (big) return { at: 'b' }\nreturn { at: 'c' }`,
        `if (str) return { at: 'b' }\nreturn { at: 'c' }`,
        `if (no ?? true) return { at: 'b' }\nreturn { at: 'c' }`,
        `try { let o = { [key()]: 1 }\nreturn { at: 'b' } } catch { return { at: 'c' } }`,
        `try { using r = {} as Disposable\nreturn { at: 'b' } } catch { return { at: 'c' } }`,
        `try { for (let i = key(); false; ) {}\nreturn { at: 'b' } } catch { return { at: 'c' } }`,
        `x: y: do { if (pick()) continue x\nreturn { at: 'b' } } while (false)\nreturn { at: 'c' }`,
        `switch (bn) {\ncase 1n: return { at: 'b' }\ncase -1n: return { at: 'c' } }\nreturn { at: 'b' }`,
        `switch (kx) {\ncase 'x':\ncase 'x': return { at: 'b' }\ndefault: return { at: 'c' } }`,
        `switch (n) {\ncase n + 1: return { at: 'b' }\ncase n: return { at: 'c' } }\nreturn { at: 'b' }`,
        `x: y: z: do { if (pick()) continue x\nreturn { at: 'b' } } while (false)\nreturn { at: 'c' }`,
        `try { const o = { [key()]: 1 }\nreturn { at: 'b' } } catch { return { at: 'c' } }`,
        `const k = 'x' as const\nswitch (k) {\ncase key(): return { at: 'b' } }\nreturn { at: 'c' }`,
        `if (early) { try { fail() } finally { return { at: 'b' } } }\nreturn { at: 'c' }`,
        `if (pick()) return { at: 'b' }\nswitch (kx) {\ncase 'x':\ncase fail(): return { at: 'c' } }\nreturn { at: 'b' }`,
        `const k = 'x' as const\nif (pick()) return { at: 'b' }\nswitch (k) {\ncase 'x':\ncase (fail() as 'x'): return { at: 'c' } }`,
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
    'a handler not read whole where it is written, read in part or not at all, moves where its type says as well',
    () => {
      // Read in part: under strict, the code reads `b` and not what is returned off a value TypeScript never checked.
      const part = strictGraphsIn(`${BESIDE}
declare const unchecked: { at: 'c' }
type Shape = { states: { a: {}; b: {}; c: {} } }
export const s = state<Shape, { type: 'GO' }>()({
  initial: 'a',
  states: { a: { on: { GO: () => { if (early) return { at: 'b' } as const; return unchecked } } }, b: {}, c: {} },
})
`)[0]!
      strictEqual(part.complete, false)
      deepStrictEqual(moves(part), ['GO → b | c'])
      // Not read: one return of the builder makes `done` by a function written out, the other by one it is handed.
      const source = `${BESIDE}
const handed = () => (): { at: 'c' } => ({ at: 'c' })
type Shape = { states: { a: {}; b: {}; c: {} } }
export const s = state<Shape>()({
  initial: 'a',
  states: {
    a: {
      loads(load) {
        if (early) return { got: load({ work: async () => 1, done: () => ({ at: 'b' }) }) }
        return { got: load({ work: async () => 1, done: handed() }) }
      },
    },
    b: {},
    c: {},
  },
})
`
      const unread = only(source)
      strictEqual(unread.complete, false)
      deepStrictEqual(moves(unread), ['got (done) → b | c'])
      deepStrictEqual(unread.unknown, [{ from: 'a', on: 'got (done)' }])
    },
  ],
  // holds: graph.runs-read
  [
    'without strictNullChecks a name of any type may be null or undefined: only a literal is always truthy, and a ?. may stop before the call',
    () => {
      const unchecked = JSON.stringify({
        extends: tsconfig,
        compilerOptions: { strict: false, strictNullChecks: false },
        files: [],
      })
      const box = `const box: { stop(): never } = undefined as never\n`
      for (const [body, to, never] of [
        [`if (obj) return { at: 'b' }\nreturn { at: 'c' }`, ['b', 'c'], []],
        [`if (yes) return { at: 'b' }\nreturn { at: 'c' }`, ['b', 'c'], []],
        [`if (1) return { at: 'b' }\nreturn { at: 'c' }`, ['b'], ['c is never entered']],
        [`${box}box?.stop()\nif (!early) return { at: 'b' }\nreturn { at: 'c' }`, ['b', 'c'], []],
        [`${box}box.stop()\nreturn { at: 'b' }\nreturn { at: 'c' }`, [], ['b is never entered', 'c is never entered']],
      ] as const) {
        const source = handled(body)
        deepStrictEqual(typeErrorsIn(source), [], source)
        const graph = written(source, { 'tsconfig.json': unchecked }, (file) => {
          const graphs = analyseGraphs([file], { tsconfig: join(dirname(file), 'tsconfig.json') }).get(file) ?? []
          strictEqual(graphs.length, 1, body)
          return graphs[0]!
        })
        strictEqual(graph.complete, true, `${body}: ${messages(graph).join('; ')}`)
        deepStrictEqual(moves(graph), to.length ? [`GO → ${to.join(' | ')}`] : [], body)
        deepStrictEqual(dead(messages(graph)), never, body)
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
    'a statement no run reaches tells and arms nothing, in a handler, an entered, an exit and what an effect gives onExit',
    () => {
      const graph = only(`${BESIDE}
type Net = {
  here: { svc: { events: { type: 'PING' }; asks: {} } }
  peers: { audit: { events: { type: 'LOG' } }; far: { events: { type: 'LOG' } } }
  views: {}
}
type Shape = { arms: { t: 'single' }; states: { a: {}; b: {} } }
export const s = stateIn<Net>({ peers: { audit: true, far: true } })<Shape, { type: 'GO' }>()({
  initial: 'a',
  arms: ({ single }) => ({ t: single({ after: 5, expired: () => {} }) }),
  entered: ({ tell }) => {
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
      effect: ({ tell, onExit }) => {
        onExit(() => {
          return
          tell({ peer: 'far' }, { type: 'LOG' })
        })
      },
      on: {
        GO: (_, { arm, tell }) => {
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
