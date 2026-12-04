// What a synchronous `run`'s change is checked against and when it is made, above all when it moves to a state whose
// `initial` is a function of the data, and what that `initial` is given. Each check drives a running state and reads
// what came of it.
//
//   npx vitest run checks/initial-data-check.mts
import { deepStrictEqual, ok, strictEqual } from 'node:assert'
import { rest, run as runChecks, system } from './checks.mts'
import { memory } from './store.mts'
import { forNet, given, type Defect, type StepLog } from '../src/index.ts'

type Net = { systems: { peer: { events: { type: 'PING' }; asks: {} } }; surfaces: {}; views: {} }
const netState = forNet<Net>()

const peer = netState<{ data: { got: number } }, { type: 'PING' }>()({
  data: { got: 0 },
  on: { PING: () => ({ data: { got: 1 } }) },
})

type Shape = {
  data: { n: number }
  internal: { type: 'BUMP' }
  states: { idle: {}; p: {}; fn: { states: { x: {} } }; static: { states: { x: { data: { g: number } } } } }
}
type Target = 'fn' | 'static' | 'none'

/**
 * A `run` that raises, tells, writes a row and moves to `target`: `fn` refuses through its function `initial`, `static`
 * through a static one (the state it starts at needs a field it is not given), and `none` is no state at all.
 */
const refusedRun = (target: Target, store: ReturnType<typeof memory>) =>
  (({
    raise,
    tell,
  }: {
    raise: (event: { type: 'BUMP' }) => void
    tell: (to: 'peer', event: { type: 'PING' }) => void
  }) => {
    raise({ type: 'BUMP' })
    tell('peer', { type: 'PING' })
    store.put('thread', 't', { by: 'run' })
    return { at: target as never }
  }) as never
const targets = {
  fn: {
    initial: () => {
      throw new Error('never here')
    },
    states: { x: {} },
  },
  // The compiler refuses `given` here; one typed as a value is refused where the move is made.
  static: { initial: 'x' as const, states: { x: { data: { g: given as unknown as number } } } },
}
const bump = { BUMP: (_: unknown, { data }: { data: { n: number } }) => ({ data: { n: data.n + 1 } }) }

/**
 * The `run` is the state's own, run as it starts at no state inside it: what the compiler refuses, as a state with
 * states says which it starts at, and the kernel runs as it is written.
 */
const refusedAtStart = (target: Target, store: ReturnType<typeof memory>) =>
  netState<Shape>()({
    data: { n: 0 },
    run: refusedRun(target, store),
    failed: () => {},
    internal: bump,
    states: { idle: {}, p: {}, ...targets },
  } as never)
/** The `run` is `p`'s, run as `GO` moves there. */
const refusedOnMove = (target: Target, store: ReturnType<typeof memory>, async = false) => {
  const run = refusedRun(target, store) as (scope: never) => object
  return netState<Shape, { type: 'GO' }>()({
    data: { n: 0 },
    initial: 'idle',
    on: { GO: () => ({ at: 'p' }) },
    internal: bump,
    states: {
      idle: {},
      p: { run: (async ? async (scope: never) => run(scope) : run) as never, failed: () => {} },
      ...targets,
    },
  })
}

/**
 * A `run` that writes a row, broadcasts, tells `peer` and moves to `fn`, whose `initial` throws: it raises nothing and
 * tells only another state, so nothing waits to be handled for its own state before its move's turn.
 */
const quietRun = (store: ReturnType<typeof memory>) =>
  (({
    broadcast,
    tell,
  }: {
    broadcast: (to: string, event: { type: 'HI' }) => void
    tell: (to: 'peer', event: { type: 'PING' }) => void
  }) => {
    store.put('thread', 't', { by: 'run' })
    broadcast('pane', { type: 'HI' })
    tell('peer', { type: 'PING' })
    return { at: 'fn' as never }
  }) as never
const quietAtStart = (store: ReturnType<typeof memory>) =>
  netState<Shape>()({
    data: { n: 0 },
    run: quietRun(store),
    failed: () => {},
    states: { idle: {}, p: {}, ...targets },
  } as never)
const quietOnMove = (store: ReturnType<typeof memory>) =>
  netState<Shape, { type: 'GO' }>()({
    data: { n: 0 },
    initial: 'idle',
    on: { GO: () => ({ at: 'p' }) },
    internal: bump,
    states: { idle: {}, p: { run: quietRun(store), failed: () => {} }, ...targets },
  })

type Readying = {
  data: { ready: boolean }
  internal: { type: 'READY' }
  states: { idle: {}; p: {}; q: { states: { yes: {} } } }
}
/**
 * `GO` moves to `p`, whose `run` tells, writes a row and moves to `q`, whose function `initial` refuses unless `ready`
 * is set: it throws, or names a state `q` does not have. `READY` sets it, raised before the move's turn by the `run`
 * itself, by `p`'s `listen` as `p` is entered, or by the handler of `GO` that moves there.
 */
const readying = (
  by: 'run' | 'listen' | 'mover',
  refuses: 'throwing' | 'naming no state',
  async: boolean,
  store: ReturnType<typeof memory>,
  calls: { n: number },
) => {
  type Scope = { raise: (event: { type: 'READY' }) => void; tell: (to: 'peer', event: { type: 'PING' }) => void }
  const body = ({ raise, tell }: Scope) => {
    if (by === 'run') raise({ type: 'READY' })
    tell('peer', { type: 'PING' })
    store.put('thread', 't', { by: 'run' })
    return { at: 'q' as const }
  }
  return netState<Readying, { type: 'GO' }>()({
    data: { ready: false },
    initial: 'idle',
    on: {
      GO: (_: unknown, { raise }: Pick<Scope, 'raise'>) => {
        if (by === 'mover') raise({ type: 'READY' })
        return { at: 'p' as const }
      },
    },
    internal: { READY: () => ({ data: { ready: true } }) },
    states: {
      idle: {},
      p: {
        ...(by === 'listen' ? { listen: ({ raise }: Scope) => void raise({ type: 'READY' }) } : {}),
        run: (async ? async (scope: Scope) => body(scope) : body) as never,
        failed: () => {},
      },
      q: {
        initial: (data: { ready: boolean }) => {
          calls.n++
          if (data.ready) return 'yes'
          if (refuses === 'throwing') throw new Error('not ready')
          return 'none'
        },
        states: { yes: {} },
      },
    },
  } as never)
}

type Counted = { x: number; c: number }
/**
 * `run` returns `change` where states are entered after the one it is in: the state itself starts at `p`, which starts
 * at `child`, whose own `run` sets `x`. The `run` is the state's own (`root`) or `p`'s.
 */
const afterChild = (where: 'root' | 'p', change: () => object, async: boolean) => {
  const run = (async ? async () => change() : () => change()) as never
  return netState<{ data: Counted; states: { p: { states: { child: {} } }; q: {} } }>()({
    data: { x: 0, c: 0 },
    initial: 'p',
    ...(where === 'root' ? { run, failed: () => {} } : {}),
    states: {
      p: {
        initial: 'child',
        ...(where === 'p' ? { run, failed: () => {} } : {}),
        states: { child: { run: () => ({ data: { x: 1 } }) } },
      },
      q: {},
    },
  })
}

/**
 * The `run` is the state's own and states are entered after it, as the state starts at `idle`: what no data decides
 * is checked as it returns, and the move it returns is to `target`, or to `p` with data that is no object.
 */
const refusedBeforeChild = (target: 'static' | 'none' | 'not an object', store: ReturnType<typeof memory>) =>
  netState<Shape>()({
    data: { n: 0 },
    initial: 'idle',
    run: ((scope: Parameters<ReturnType<typeof refusedRun>>[0]) => {
      const made = (refusedRun(target === 'not an object' ? 'none' : target, store) as (s: unknown) => object)(scope)
      return target === 'not an object' ? { at: 'p', data: 5 } : made
    }) as never,
    failed: () => {},
    internal: bump,
    states: { idle: {}, p: {}, ...targets },
  } as never)

/** Whoever asks it `PEEK` is answered, and the refusal its scope makes is kept here, as a value code can hold. */
let held: Error | undefined
const peeking = forNet()<{}, never, { PEEK: { args: {}; answer: 'ok'; refuses: { no: {} } } }>()({
  answers: {
    PEEK: (_, { refuse }) => {
      held = refuse('no', 'held back')
      return 'ok' as const
    },
  },
})

const checks: ReadonlyArray<readonly [string, () => void | Promise<void>]> = [
  [
    'a synchronous run with states entered after it whose move is refused keeps what it wrote and said and reports one defect',
    async () => {
      const said = {
        static: 'a cannot enter static.x without g',
        none: 'a has no state none to go to',
        'not an object': 'a cannot change data with a non-object value',
      }
      for (const target of ['static', 'none', 'not an object'] as const) {
        const store = memory()
        const defects: Defect[] = []
        const sys = system<Net>({ side: 'backend', transact: store.transact, onDefect: (d) => defects.push(d) })
        const other = sys.start('peer', peer)
        const h = sys.start('a', refusedBeforeChild(target, store))
        await rest()
        strictEqual(sys.read(h).at, 'idle', target)
        strictEqual(sys.read(h).data.n, 1, target)
        strictEqual(sys.read(other).data.got, 1, target)
        deepStrictEqual(store.get('thread', 't'), { by: 'run' }, target)
        deepStrictEqual(
          defects.map((d) => d.message),
          [said[target]],
          target,
        )
      }
    },
  ],
  [
    "a refusal thrown by a synchronous run's edit is a defect of its state, not a failure of its run",
    async () => {
      const failures: unknown[] = []
      const defects: Defect[] = []
      const sys = system({ side: 'backend', onDefect: (d) => defects.push(d) })
      await sys.ask(sys.start('peek', peeking), 'PEEK', {})
      const h = sys.start(
        'm',
        netState<{ data: { c: number }; states: { idle: {}; p: {}; q: {} } }, { type: 'GO' }>()({
          data: { c: 0 },
          initial: 'idle',
          on: { GO: () => ({ at: 'p' }) },
          states: {
            idle: {},
            p: {
              run: () => ({
                at: 'q',
                data: () => {
                  throw held
                },
              }),
              failed: ({ error }: { error: unknown }) => void failures.push(error),
            },
            q: {},
          },
        } as never),
      )
      sys.send(h, { type: 'GO' })
      await rest()
      strictEqual(sys.read(h).at, 'p')
      deepStrictEqual(failures, [])
      deepStrictEqual(
        defects.map((d) => d.message.split(' (')[0]),
        ['m: held back'],
      )
    },
  ],
  [
    'a synchronous run whose move is refused at its turn keeps what it wrote and said, matching async run',
    async () => {
      for (const target of ['static', 'none'] as const) {
        for (const [where, made] of [
          ['start', refusedAtStart],
          ['move', refusedOnMove],
        ] as const) {
          const store = memory()
          const defects: Defect[] = []
          const sys = system<Net>({ side: 'backend', transact: store.transact, onDefect: (d) => defects.push(d) })
          const other = sys.start('peer', peer)
          const h = sys.start('a', made(target, store))
          if (where === 'move') sys.send(h, { type: 'GO' } as never)
          await rest()
          deepStrictEqual(
            sys.read(h),
            where === 'move' ? { at: 'p', data: { n: 1 } } : { data: { n: 1 } },
            `${where} ${target}`,
          )
          strictEqual(sys.read(other).data.got, 1, `${where} ${target}`)
          deepStrictEqual(store.get('thread', 't'), { by: 'run' }, `${where} ${target}`)
          strictEqual(defects.length, 1, `${where} ${target}`)
        }
      }
    },
  ],
  [
    'a synchronous run whose move an initial refuses keeps what it wrote and said, even with nothing waiting before it',
    async () => {
      for (const [where, made] of [
        ['start', quietAtStart],
        ['move', quietOnMove],
      ] as const) {
        const store = memory()
        const defects: Defect[] = []
        const logs: StepLog[] = []
        const sys = system<Net>({
          side: 'backend',
          transact: store.transact,
          onDefect: (d) => defects.push(d),
          log: (s) => logs.push(s),
        })
        const other = sys.start('peer', peer)
        const h = sys.start('a', made(store))
        if (where === 'move') sys.send(h, { type: 'GO' } as never)
        await rest()
        strictEqual(sys.read(h).at, where === 'move' ? 'p' : undefined, where)
        deepStrictEqual(store.get('thread', 't'), { by: 'run' }, where)
        strictEqual(sys.read(other).data.got, 1, where)
        strictEqual(logs.flatMap((s) => s.sent).length, 1, where)
        deepStrictEqual(
          defects.map((d) => d.message),
          ["a fn's initial threw: never here"],
          where,
        )
      }
    },
  ],
  [
    "a synchronous run whose move an initial refuses on the data at the move's turn keeps what it wrote and said, as an async run does",
    async () => {
      for (const async of [false, true]) {
        const store = memory()
        const defects: Defect[] = []
        const sys = system<Net>({ side: 'backend', transact: store.transact, onDefect: (d) => defects.push(d) })
        const other = sys.start('peer', peer)
        const h = sys.start('a', refusedOnMove('fn', store, async))
        sys.send(h, { type: 'GO' })
        await rest()
        const which = async ? 'async' : 'sync'
        deepStrictEqual(sys.read(h), { at: 'p', data: { n: 1 } }, which)
        strictEqual(sys.read(other).data.got, 1, which)
        deepStrictEqual(store.get('thread', 't'), { by: 'run' }, which)
        deepStrictEqual(
          defects.map((d) => d.message),
          ["a fn's initial threw: never here"],
          which,
        )
      }
    },
  ],
  [
    "a synchronous run whose state is left before its move's turn keeps what it wrote, and its move is not made, as an async run's is",
    async () => {
      for (const async of [false, true]) {
        const which = async ? 'async' : 'sync'
        const store = memory()
        const defects: Defect[] = []
        const sys = system({ side: 'backend', transact: store.transact, onDefect: (d) => defects.push(d) })
        const inner = () => {
          store.put('thread', 't', { by: 'run' })
          return { at: 'fn' as never }
        }
        // The state's own run moves it to `r` as it starts at `p`, whose run returns as `p` is entered after it.
        const h = sys.start(
          'a',
          netState<Shape & { states: { r: {} } }>()({
            data: { n: 0 },
            initial: 'p',
            run: () => ({ at: 'r' }),
            failed: () => {},
            states: {
              idle: {},
              p: { run: (async ? async () => inner() : inner) as never, failed: () => {} },
              r: {},
              ...targets,
            },
          } as never),
        )
        await rest()
        strictEqual(sys.read(h).at, 'r', which)
        deepStrictEqual(store.get('thread', 't'), { by: 'run' }, which)
        deepStrictEqual(defects, [], which)
      }
    },
  ],
  [
    "a synchronous run's move is made against the data what was raised before its turn leaves, as an async run's is",
    async () => {
      for (const by of ['run', 'listen', 'mover'] as const) {
        for (const refuses of ['throwing', 'naming no state'] as const) {
          for (const async of [false, true]) {
            const which = `${by} ${refuses} ${async ? 'async' : 'sync'}`
            const store = memory()
            const defects: Defect[] = []
            const calls = { n: 0 }
            const sys = system<Net>({ side: 'backend', transact: store.transact, onDefect: (d) => defects.push(d) })
            const other = sys.start('peer', peer)
            const h = sys.start('a', readying(by, refuses, async, store, calls))
            sys.send(h, { type: 'GO' })
            await rest()
            deepStrictEqual(sys.read(h), { at: 'q.yes', data: { ready: true } }, which)
            strictEqual(sys.read(other).data.got, 1, which)
            deepStrictEqual(store.get('thread', 't'), { by: 'run' }, which)
            strictEqual(calls.n, 1, which)
            deepStrictEqual(defects, [], which)
          }
        }
      }
    },
  ],
  [
    "a synchronous run with nothing waiting to be handled before its move edits for it, and asks q's initial, once",
    async () => {
      let edits = 0
      let initials = 0
      const sys = system({ side: 'backend' })
      const h = sys.start(
        'a',
        netState<{ data: { n: number }; states: { idle: {}; p: {}; q: { states: { x: {} } } } }, { type: 'GO' }>()({
          data: { n: 0 },
          initial: 'idle',
          on: { GO: () => ({ at: 'p' }) },
          states: {
            idle: {},
            p: {
              run: () => ({
                at: 'q',
                data: (d: { n: number }) => {
                  edits++
                  d.n = 1
                },
              }),
            },
            q: { initial: () => (initials++, 'x'), states: { x: {} } },
          },
        }),
      )
      sys.send(h, { type: 'GO' })
      await rest()
      deepStrictEqual(sys.read(h), { at: 'q.x', data: { n: 1 } })
      deepStrictEqual([edits, initials], [1, 1])
    },
  ],
  [
    'a synchronous run edits for its move once, against the data what it raised leaves, as an async run does',
    async () => {
      for (const async of [false, true]) {
        const which = async ? 'async' : 'sync'
        let edits = 0
        const edit = (d: { n: number }): void => {
          edits++
          if (d.n !== 1) throw new Error(`n is ${d.n}`)
          d.n += 10
        }
        const body = ({ raise }: { raise: (event: { type: 'BUMP' }) => void }) => {
          raise({ type: 'BUMP' })
          return { at: 'q' as const, data: edit }
        }
        const defects: Defect[] = []
        const sys = system({ side: 'backend', onDefect: (d) => defects.push(d) })
        const h = sys.start(
          'a',
          netState<
            { data: { n: number }; internal: { type: 'BUMP' }; states: { idle: {}; p: {}; q: {} } },
            { type: 'GO' }
          >()({
            data: { n: 0 },
            initial: 'idle',
            on: { GO: () => ({ at: 'p' }) },
            internal: bump,
            states: {
              idle: {},
              p: { run: (async ? async (s: never) => body(s) : body) as never, failed: () => {} },
              q: {},
            },
          }),
        )
        sys.send(h, { type: 'GO' })
        await rest()
        deepStrictEqual(sys.read(h), { at: 'q', data: { n: 11 } }, which)
        strictEqual(edits, 1, which)
        deepStrictEqual(defects, [], which)
      }
    },
  ],
  [
    'a synchronous run edits for its move against the data the states entered after it leave, as an async run does',
    async () => {
      const edit = (d: Counted): void => {
        if (d.x !== 1) throw new Error('x is not set yet')
        d.c = 1
      }
      for (const where of ['root', 'p'] as const) {
        for (const async of [false, true]) {
          const defects: Defect[] = []
          const sys = system({ side: 'backend', onDefect: (d) => defects.push(d) })
          const h = sys.start(
            'm',
            afterChild(where, () => ({ at: 'q', data: edit }), async),
          )
          await rest()
          deepStrictEqual(sys.read(h), { at: 'q', data: { x: 1, c: 1 } }, `${where} ${async ? 'async' : 'sync'}`)
          deepStrictEqual(defects, [], `${where} ${async ? 'async' : 'sync'}`)
        }
      }
    },
  ],
  [
    'a synchronous run edits for its move once when the states entered after it change the data',
    async () => {
      for (const where of ['root', 'p'] as const) {
        for (const async of [false, true]) {
          let edits = 0
          const edit = (d: Counted): void => {
            edits++
            d.c += 1
          }
          const sys = system({ side: 'backend' })
          const h = sys.start(
            'm',
            afterChild(where, () => ({ at: 'q', data: edit }), async),
          )
          await rest()
          deepStrictEqual(sys.read(h), { at: 'q', data: { x: 1, c: 1 } }, `${where} ${async ? 'async' : 'sync'}`)
          strictEqual(edits, 1, `${where} ${async ? 'async' : 'sync'}`)
        }
      }
    },
  ],
  [
    'a synchronous run that returns no move has no result of its own to handle',
    async () => {
      for (const returns of ['nothing', 'a change'] as const) {
        const logs: StepLog[] = []
        const sys = system({ side: 'backend', log: (s) => logs.push(s) })
        const h = sys.start(
          's',
          netState<{ data: { n: number } }>()({
            data: { n: 0 },
            run: () => (returns === 'nothing' ? undefined : { data: { n: 1 } }),
          }),
        )
        await rest()
        strictEqual(sys.read(h).data.n, returns === 'nothing' ? 0 : 1, returns)
        deepStrictEqual(
          logs.flatMap((s) => s.handled),
          [],
          returns,
        )
      }
    },
  ],
  [
    "a move with an edit enters its states with their own data, whatever the edit's function is called",
    async () => {
      const sys = system({ side: 'backend' })
      const h = sys.start(
        'a',
        netState<
          { data: { n: number }; states: { idle: {}; q: { data: { name: string; length: number } } } },
          { type: 'GO' }
        >()({
          data: { n: 0 },
          initial: 'idle',
          on: {
            GO: () => ({
              at: 'q',
              data: function bump(d: { n: number }) {
                d.n = 1
              },
            }),
          },
          states: { idle: {}, q: { data: { name: 'declared', length: 7 } } },
        }),
      )
      sys.send(h, { type: 'GO' })
      await rest()
      deepStrictEqual(sys.read(h), { at: 'q', data: { n: 1, name: 'declared', length: 7 } })
    },
  ],
  [
    'a synchronous run on an enclosing state can move inside a child being entered with given data, while missing given data elsewhere is still refused',
    async () => {
      type OuterShape = {
        data: { n: number }
        internal: { type: 'BUMP' }
        states: {
          idle: {}
          outer: {
            states: {
              p: { data: { g: number }; states: { sub1: {}; sub2: {} } }
              other: { data: { g: number }; states: { sub: {} } }
            }
          }
        }
      }
      const make = (
        target: 'outer.p.sub2' | 'outer.other' | 'outer.other.sub' | 'outer.p',
        async: boolean,
        store?: ReturnType<typeof memory>,
      ) => {
        const move = ({
          raise,
          tell,
        }: {
          raise: (event: { type: 'BUMP' }) => void
          tell: (to: 'peer', event: { type: 'PING' }) => void
        }) => {
          if (store) {
            raise({ type: 'BUMP' })
            tell('peer', { type: 'PING' })
            store.put('thread', 't', { by: 'run' })
          }
          return { at: target as never }
        }
        return netState<OuterShape, { type: 'GO'; g: number }>()({
          data: { n: 0 },
          initial: 'idle',
          on: { GO: ({ g }: { g: number }) => ({ at: 'outer.p', data: { g } }) },
          internal: bump,
          states: {
            idle: {},
            outer: {
              initial: 'p' as never,
              run: (async ? async (s: never) => move(s) : (s: never) => move(s)) as never,
              failed: () => {},
              states: {
                p: { data: { g: given }, initial: 'sub1', states: { sub1: {}, sub2: {} } },
                other: { data: { g: given }, initial: 'sub', states: { sub: {} } },
              },
            },
          },
        } as never)
      }

      for (const async of [false, true]) {
        const defects: Defect[] = []
        const sys = system<Net>({ side: 'backend', onDefect: (d) => defects.push(d) })
        const h = sys.start('m', make('outer.p.sub2', async))
        sys.send(h, { type: 'GO', g: 42 })
        await rest()
        deepStrictEqual(sys.read(h), { at: 'outer.p.sub2', data: { n: 0, g: 42 } }, async ? 'async' : 'sync')
        deepStrictEqual(defects, [], async ? 'async' : 'sync')
      }

      for (const [target, expected] of [
        ['outer.other', 'm cannot enter outer.other without g'],
        ['outer.other.sub', 'm cannot enter outer.other without g'],
        ['outer.p', 'm cannot enter outer.p without g'],
      ] as const) {
        for (const async of [false, true]) {
          const which = `${target} ${async ? 'async' : 'sync'}`
          const store = memory()
          const defects: Defect[] = []
          const sys = system<Net>({ side: 'backend', transact: store.transact, onDefect: (d) => defects.push(d) })
          const other = sys.start('peer', peer)
          const h = sys.start('m', make(target, async, store))
          sys.send(h, { type: 'GO', g: 42 })
          await rest()
          deepStrictEqual(sys.read(h), { at: 'outer.p.sub1', data: { n: 1, g: 42 } }, which)
          strictEqual(sys.read(other).data.got, 1, which)
          deepStrictEqual(store.get('thread', 't'), { by: 'run' }, which)
          deepStrictEqual(
            defects.map((d) => d.message),
            [expected],
            which,
          )
        }
      }
    },
  ],
]

/** A state that moves to `q` with `o` set to the value an event brings, `q` starting where `pick` says. */
const picking = (pick: (data: { o: unknown }) => 'yes' | 'no') =>
  netState<
    { data: { o: unknown }; states: { idle: {}; q: { states: { yes: {}; no: {} } } } },
    { type: 'SET'; o: unknown }
  >()({
    data: { o: null },
    initial: 'idle',
    on: { SET: ({ o }) => ({ at: 'q', data: { o } }) },
    states: { idle: {}, q: { initial: pick, states: { yes: {}, no: {} } } },
  })

/** What `initial` saw of `o`, and what the state holds in `o` once it has moved. */
const seenAndHeld = async (value: unknown, read: (o: unknown) => unknown): Promise<[unknown, unknown]> => {
  let seen: unknown
  const sys = system({ side: 'backend' })
  const h = sys.start(
    'a',
    picking((d) => ((seen = read(d.o)), 'yes')),
  )
  sys.send(h, { type: 'SET', o: value })
  await rest()
  strictEqual(sys.read(h).at, 'q.yes')
  return [seen, read(sys.read(h).data.o)]
}

/** A value holding `inner` behind a getter: an object's enumerable key `g`, and an array's item `0`. */
const gettersOf: ReadonlyArray<readonly [string, (inner: object) => unknown]> = [
  [
    'g',
    (inner) => ({
      get g() {
        return inner
      },
    }),
  ],
  [
    '0',
    (inner) => {
      const items: unknown[] = []
      Object.defineProperty(items, 0, { get: () => inner, enumerable: true, configurable: true })
      return items
    },
  ],
]

const given_: ReadonlyArray<readonly [string, () => void | Promise<void>]> = [
  [
    'initial is given the keys the data will hold: symbol-keyed and not enumerable',
    async () => {
      const key = Symbol('k')
      const value: Record<string | symbol, unknown> = { [key]: 'symbol' }
      Object.defineProperty(value, 'hidden', { value: 'hidden', enumerable: false })
      const read = (o: unknown): unknown => [(o as typeof value)[key], (o as typeof value)['hidden']]
      const [seen, held] = await seenAndHeld(value, read)
      deepStrictEqual(seen, ['symbol', 'hidden'])
      deepStrictEqual(seen, held)
    },
  ],
  [
    'initial is given an array as the data will hold it: its holes and its class',
    async () => {
      class Items<T> extends Array<T> {}
      const value = Items.from([1, 2, 3, 4])
      delete value[0]
      delete value[1]
      delete value[3]
      const read = (o: unknown): unknown => [
        o instanceof Items,
        Array.isArray(o),
        0 in (o as unknown[]),
        1 in (o as unknown[]),
        (o as unknown[])[2],
        3 in (o as unknown[]),
        (o as unknown[]).length,
      ]
      const [seen, held] = await seenAndHeld(value, read)
      deepStrictEqual(seen, [true, true, false, false, 3, false, 4])
      deepStrictEqual(seen, held)
    },
  ],
  [
    'initial copies array indices via defineProperty: avoids inherited setters and preserves non-enumerable indices',
    async () => {
      let setterCalls = 0
      class Guarded<T> extends Array<T> {
        set 0(_v: T) {
          setterCalls++
        }
      }
      const sub = new Guarded<{ n: number }>()
      Object.defineProperty(sub, '0', { value: { n: 1 }, writable: true, enumerable: true, configurable: true })
      const [seenSub] = await seenAndHeld(sub, (o) => {
        const arr = o as Guarded<{ n: number }>
        return [
          arr instanceof Guarded,
          arr[0]!.n,
          Object.isFrozen(arr[0]),
          Object.prototype.propertyIsEnumerable.call(arr, '0'),
        ]
      })
      deepStrictEqual(seenSub, [true, 1, true, true])
      strictEqual(setterCalls, 0)

      const hiddenInner = { k: 2 }
      const hiddenArr: unknown[] = []
      Object.defineProperty(hiddenArr, '0', {
        value: hiddenInner,
        writable: true,
        enumerable: false,
        configurable: true,
      })
      const [seenHidden, heldHidden] = await seenAndHeld(hiddenArr, (o) => [
        Object.prototype.propertyIsEnumerable.call(o, '0'),
        Object.isFrozen((o as unknown[])[0]),
        (o as unknown[])[0],
      ])
      deepStrictEqual(seenHidden, [false, true, { k: 2 }])
      deepStrictEqual(seenHidden, heldHidden)
      strictEqual(Object.isFrozen(hiddenInner), true)
    },
  ],
  [
    'initial is given what a getter of the data returns as freeze reads it: copied and frozen',
    async () => {
      for (const [where, holding] of gettersOf) {
        const inner = { v: 1 }
        const [seen] = await seenAndHeld(holding(inner), (o) => (o as Record<string, unknown>)[where])
        ok(seen !== inner, where)
        ok(Object.isFrozen(seen), where)
        deepStrictEqual(seen, { v: 1 }, where)
      }
    },
  ],
  [
    'an initial that writes through a getter of the data it is given refuses the move, and leaves what the getter returns unfrozen',
    async () => {
      for (const [where, holding] of gettersOf) {
        const defects: Defect[] = []
        const sys = system({ side: 'backend', onDefect: (d) => defects.push(d) })
        const inner = { v: 1 }
        const h = sys.start(
          'a',
          picking((d) => {
            ;((d.o as Record<string, unknown>)[where] as typeof inner).v = 2
            return 'yes'
          }),
        )
        sys.send(h, { type: 'SET', o: holding(inner) })
        await rest()
        strictEqual(sys.read(h).at, 'idle', where)
        strictEqual(inner.v, 1, where)
        ok(!Object.isFrozen(inner), where)
        strictEqual(defects.length, 1, where)
      }
    },
  ],
  [
    'initial is given what the data holds in two places, or inside itself, as one copy',
    async () => {
      type Loop = { self?: Loop; list?: Loop[]; again?: Loop[] }
      const value: Loop = {}
      value.self = value
      value.list = [value, value]
      value.again = value.list
      const [seen] = await seenAndHeld(value, (o) => {
        const loop = o as Loop
        return [
          loop.self === loop,
          loop.list![0] === loop,
          loop.list![1] === loop,
          loop.again === loop.list,
          loop === value,
        ]
      })
      deepStrictEqual(seen, [true, true, true, true, false])
    },
  ],
  [
    'initial is given a plain object held under a symbol or a key that is not enumerated as that very object',
    async () => {
      const key = Symbol('k')
      const bySymbol = { n: 1 }
      const hidden = { n: 2 }
      const value: Record<string | symbol, unknown> = { [key]: bySymbol }
      Object.defineProperty(value, 'hidden', { value: hidden, enumerable: false })
      const [seen] = await seenAndHeld(value, (o) => [(o as typeof value)[key], (o as typeof value)['hidden']])
      strictEqual((seen as unknown[])[0], bySymbol)
      strictEqual((seen as unknown[])[1], hidden)
    },
  ],
  [
    'initial is given a value the data holds frozen already as that very value, as freeze leaves it',
    async () => {
      const value = Object.freeze({ inner: { v: 1 } })
      const [seen, held] = await seenAndHeld(value, (o) => o)
      strictEqual(seen, value)
      strictEqual(held, value)
    },
  ],
  [
    'initial is given the class instance the data will hold, not a copy of it',
    async () => {
      const value = new Map([['k', 1]])
      const [seen, held] = await seenAndHeld(value, (o) => o)
      strictEqual(seen, value)
      strictEqual(held, value)
    },
  ],
  [
    'initial is given what an array holds beside its items as the very value the data holds, as freeze leaves it',
    async () => {
      const value: unknown[] & { beside?: { n: number } } = [{ n: 0 }]
      value.beside = { n: 1 }
      const [seen, held] = await seenAndHeld(value, (o) => (o as typeof value).beside)
      strictEqual(seen, held)
      strictEqual(held, value.beside)
    },
  ],
  [
    'what initial is given is frozen, and a refused move leaves the value it was given unfrozen',
    async () => {
      for (const where of ['object', 'array'] as const) {
        const defects: Defect[] = []
        const sys = system({ side: 'backend', onDefect: (d) => defects.push(d) })
        const value = { inner: { v: 1 }, items: [1] }
        const h = sys.start(
          'a',
          picking((d) => {
            if (where === 'object') (d.o as typeof value).inner.v = 2
            else (d.o as typeof value).items[0] = 2
            return 'yes'
          }),
        )
        sys.send(h, { type: 'SET', o: value })
        await rest()
        strictEqual(sys.read(h).at, 'idle', where)
        deepStrictEqual(value, { inner: { v: 1 }, items: [1] }, where)
        ok(!Object.isFrozen(value) && !Object.isFrozen(value.inner) && !Object.isFrozen(value.items), where)
        strictEqual(defects.length, 1, where)
      }
    },
  ],
]

await runChecks([...checks, ...given_])
