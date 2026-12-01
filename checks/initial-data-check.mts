// What a synchronous `run`'s change is checked against when it moves to a state whose `initial` is a function of the
// data, and what that `initial` is given. Each check drives a running state and reads what came of it.
//
//   npx vitest run checks/initial-data-check.mts
import { deepStrictEqual, ok, strictEqual } from 'node:assert'
import { rest, run as runChecks, system } from './checks.mts'
import { memory } from './store.mts'
import { forNet, given, type Defect } from '../src/index.ts'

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
const refusedOnMove = (target: Target, store: ReturnType<typeof memory>) =>
  netState<Shape, { type: 'GO' }>()({
    data: { n: 0 },
    initial: 'idle',
    on: { GO: () => ({ at: 'p' }) },
    internal: bump,
    states: { idle: {}, p: { run: refusedRun(target, store), failed: () => {} }, ...targets },
  })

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
    'a synchronous run with states entered after it, whose move nothing in the data can make, has written and said nothing',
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
        strictEqual(sys.read(h).data.n, 0, target)
        strictEqual(sys.read(other).data.got, 0, target)
        strictEqual(store.get('thread', 't'), undefined, target)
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
    'a synchronous run whose move an initial refuses has written and said nothing, whichever initial refuses',
    async () => {
      for (const target of ['fn', 'static', 'none'] as const) {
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
            where === 'move' ? { at: 'p', data: { n: 0 } } : { data: { n: 0 } },
            `${where} ${target}`,
          )
          strictEqual(sys.read(other).data.got, 0, `${where} ${target}`)
          strictEqual(store.get('thread', 't'), undefined, `${where} ${target}`)
          strictEqual(defects.length, 1, `${where} ${target}`)
        }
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
        const store = memory()
        const defects: Defect[] = []
        const sys = system<Net>({ side: 'backend', transact: store.transact, onDefect: (d) => defects.push(d) })
        const other = sys.start('peer', peer)
        const h = sys.start('m', make(target, false, store))
        sys.send(h, { type: 'GO', g: 42 })
        await rest()
        deepStrictEqual(sys.read(h), { at: 'outer.p.sub1', data: { n: 0, g: 42 } }, target)
        strictEqual(sys.read(other).data.got, 0, target)
        strictEqual(store.get('thread', 't'), undefined, target)
        deepStrictEqual(
          defects.map((d) => d.message),
          [expected],
          target,
        )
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
      const value = Items.from([1, 2, 3])
      delete value[0]
      delete value[1]
      const read = (o: unknown): unknown => [
        o instanceof Items,
        Array.isArray(o),
        0 in (o as unknown[]),
        1 in (o as unknown[]),
        (o as unknown[]).length,
      ]
      const [seen, held] = await seenAndHeld(value, read)
      deepStrictEqual(seen, [true, true, false, false, 3])
      deepStrictEqual(seen, held)
    },
  ],
  [
    'initial is given a getter the data holds as that getter',
    async () => {
      const value = {
        get g(): number {
          return 1
        },
      }
      const [seen, held] = await seenAndHeld(value, (o) => Object.getOwnPropertyDescriptor(o, 'g')?.get)
      strictEqual(seen, Object.getOwnPropertyDescriptor(value, 'g')!.get)
      strictEqual(held, seen)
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
      const defects: Defect[] = []
      const sys = system({ side: 'backend', onDefect: (d) => defects.push(d) })
      const value = { inner: { v: 1 } }
      const h = sys.start(
        'a',
        picking((d) => {
          ;(d.o as typeof value).inner.v = 2
          return 'yes'
        }),
      )
      sys.send(h, { type: 'SET', o: value })
      await rest()
      strictEqual(sys.read(h).at, 'idle')
      strictEqual(value.inner.v, 1)
      ok(!Object.isFrozen(value) && !Object.isFrozen(value.inner))
      strictEqual(defects.length, 1)
    },
  ],
]

await runChecks([...checks, ...given_])
