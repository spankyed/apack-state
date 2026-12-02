// A definition is a value: frozen as `state()(def)` builds it, so that what runs is what was written. Each check
// builds a definition, tries to change it afterwards or reads what it froze, and, where it runs, reads what came of it.
//
//   npx vitest run checks/definition-check.mts
import { deepStrictEqual, ok, strictEqual, throws } from 'node:assert'
import { rest, run, system } from './checks.mts'
import {
  forNet,
  given,
  state,
  type Clock,
  type Defect,
  type Each,
  type ViewHost,
  type ViewUpdate,
} from '../src/index.ts'

type Go = { type: 'GO' }
type Counter = { data: { n: number }; states: { a: {}; b: {} } }
const counter = () =>
  state<Counter, Go>()({
    data: { n: 0 },
    initial: 'a',
    states: {
      a: { on: { GO: (_, { data }) => ({ at: 'b', data: { n: data.n + 1 } }) } },
      b: {},
    },
  })
/** A write a check expects to be refused, made through a type that lets it compile. */
type Writable = Record<string, any>

type Asks = { GET: { args: { q: string }; answer: string; progress: number } }
type Net = {
  systems: { svc: { events: never; asks: Asks } }
  surfaces: {}
  views: { docs: { all: { args: {}; result: number } } }
}
const netState = forNet<Net>()
/** `svc`, which answers `GET` with what it was asked, after a progress, and keeps what it was asked in `asked`. */
const service = (asked: string[]) =>
  netState<{}, never, Asks>()({
    answers: {
      GET: async ({ q }, { progress }) => {
        asked.push(q)
        progress(1)
        await Promise.resolve()
        return q
      },
    },
  })

/**
 * What a table-option method does to itself through `this`: puts another method in its place, which would say it
 * ran in `hijacked`. Its entry is frozen, so the write throws, and the throw is kept in `refused`.
 */
const selfWriter = () => {
  const refused: unknown[] = []
  const hijacked: string[] = []
  const called: string[] = []
  return {
    refused,
    hijacked,
    called,
    write: (entry: unknown, name: string): void => {
      called.push(name)
      try {
        ;(entry as Writable)[name] = () => void hijacked.push(name)
      } catch (error) {
        refused.push(error)
      }
    },
    /** Every write threw a TypeError, and the kernel only ever called the methods as written. */
    held: (): void => {
      ok(called.length >= 2, `called ${called.length} times`)
      strictEqual(refused.length, called.length)
      ok(refused.every((error) => error instanceof TypeError))
      deepStrictEqual(hijacked, [])
    },
  }
}

await run([
  [
    'a write to a definition after it is built throws, at any depth',
    () => {
      const built = counter()
      const def = built.def as Writable
      throws(() => {
        def.states.a.on.GO = () => ({ at: 'a' })
      }, TypeError)
      throws(() => {
        def.states.b = {}
      }, TypeError)
      throws(() => {
        def.data.n = 5
      }, TypeError)
      throws(() => {
        ;(built as Writable).def = {}
      }, TypeError)
      // And what runs is what was written.
      const sys = system({ side: 'backend' })
      const it = sys.start('c', built)
      sys.send(it, { type: 'GO' })
      deepStrictEqual(sys.read(it), { at: 'b', data: { n: 1 } })
    },
  ],
  [
    'a write to its own table from inside listen throws there, and the state goes on as written',
    () => {
      const defects: Defect[] = []
      const built = state<{ data: { n: number } }, Go>()({
        data: { n: 0 },
        on: { GO: (_, { data }) => ({ data: { n: data.n + 1 } }) },
        listen(this: Writable) {
          this.on.GO = () => ({ data: { n: 100 } })
        },
      })
      const sys = system({ side: 'backend', onDefect: (defect) => defects.push(defect), trace: () => {} })
      const it = sys.start('c', built)
      // What listen threw is its state's failure: a write to what was frozen, in strict code a TypeError.
      ok(
        defects.some((defect) => defect.error instanceof TypeError && /read.only/.test(defect.error.message)),
        JSON.stringify(defects.map((defect) => `${defect.message}: ${String(defect.error)}`)),
      )
      strictEqual((built.def as Writable).on.GO.length, 2)
      sys.send(it, { type: 'GO' })
      strictEqual(sys.read(it).data.n, 1)
    },
  ],
  [
    'an object spread into a definition is frozen with it, so a write to it later throws',
    () => {
      const GO = (_: Go, { data }: { data: { n: number } }) => ({ data: { n: data.n + 1 } })
      const shared = { data: { n: 0, limits: { most: 3 } }, on: { GO } }
      const built = state<{ data: { n: number; limits: { most: number } } }, Go>()({ ...shared })
      ok(Object.isFrozen(shared.on))
      ok(Object.isFrozen(shared.data.limits))
      throws(() => {
        ;(shared.on as Writable).GO = () => ({ data: { n: 100 } })
      }, TypeError)
      throws(() => {
        ;(shared.data.limits as Writable).most = 9
      }, TypeError)
      strictEqual((built.def as Writable).on.GO, GO)
    },
  ],
  [
    'a definition built from an object shared with another is frozen in that object too',
    () => {
      const table = { GO: (_: Go, { data }: { data: { n: number } }) => ({ data: { n: data.n + 1 } }) }
      state<{ data: { n: number } }, Go>()({ data: { n: 0 }, on: table })
      ok(Object.isFrozen(table))
      // The second definition holds the same frozen table, and runs it as written.
      const other = state<{ data: { n: number } }, Go>()({ data: { n: 10 }, on: table })
      const sys = system({ side: 'backend' })
      const it = sys.start('c', other)
      sys.send(it, { type: 'GO' })
      strictEqual(sys.read(it).data.n, 11)
    },
  ],
  [
    'what is not plain data in a definition is not frozen: its functions and class instances',
    () => {
      class Store {
        rows: string[] = []
      }
      const store = new Store()
      const when = new Date(0)
      const GO = () => {
        store.rows.push('go')
      }
      const built = state<{ data: { when: Date } }, Go>()({ data: { when }, on: { GO } })
      ok(Object.isFrozen(built.def))
      ok(!Object.isFrozen(GO))
      ok(!Object.isFrozen(store))
      ok(!Object.isFrozen(when))
      const sys = system({ side: 'backend' })
      const it = sys.start('c', built)
      sys.send(it, { type: 'GO' })
      deepStrictEqual(store.rows, ['go'])
    },
  ],
  [
    'what a definition holds without enumerating it is not frozen with it, and is not taken as a declaration',
    () => {
      const heard: string[] = []
      const on: Writable = {}
      Object.defineProperty(on, 'GO', { value: () => void heard.push('hidden GO'), enumerable: false })
      const def: Writable = { data: { n: 0 }, on }
      Object.defineProperty(def, 'listen', { value: () => void heard.push('hidden listen'), enumerable: false })
      const built = state<{ data: { n: number } }, Go>()(def as never)
      const sys = system({ side: 'backend', trace: () => {} })
      const it = sys.start('c', built)
      sys.send(it, { type: 'GO' })
      deepStrictEqual(heard, [])
    },
  ],
  [
    'a from list a loads builder closes over is frozen as the definition is built, and what it names is what is matched',
    async () => {
      const asked: string[] = []
      const fields: Array<'q'> = ['q']
      const g = netState<{ data: { q: string; m: number } }, { type: 'BUMP' }>()({
        data: { q: 'a', m: 0 },
        on: { BUMP: (_, { data }) => ({ data: { m: data.m + 1 } }) },
        loads: (load) => ({ x: load('svc', 'GET', { from: fields, args: ({ q }) => ({ q }), done: () => {} }) }),
      })
      throws(() => (fields as string[]).push('m'), TypeError)
      const sys = system<Net>({ side: 'backend' })
      sys.start('svc', service(asked))
      const it = sys.start('g', g)
      await rest()
      sys.send(it, { type: 'BUMP' })
      await rest()
      deepStrictEqual(asked, ['a'])
    },
  ],
  [
    'an every a loads builder closes over is frozen as the definition is built, and polled on as written',
    async () => {
      const every = { ms: 500, first: 'after' as const }
      const timers: number[] = []
      const clock: Clock = { now: () => 0, after: (ms) => (timers.push(ms), () => {}) }
      const g = netState<{ data: { q: string } }>()({
        data: { q: 'a' },
        loads: (load) => ({ x: load('svc', 'GET', { from: ['q'], every, args: ({ q }) => ({ q }), done: () => {} }) }),
      })
      throws(() => {
        ;(every as Writable).ms = 9000
      }, TypeError)
      const sys = system<Net>({ side: 'backend', clock })
      sys.start('svc', service([]))
      sys.start('g', g)
      deepStrictEqual(timers, [500])
    },
  ],
  [
    "a load's args, done and progress that write to their entry through this throw there, and run as written",
    async () => {
      const it = selfWriter()
      const g = netState<{ data: { q: string } }, { type: 'SET'; q: string }>()({
        data: { q: 'a' },
        on: { SET: ({ q }) => ({ data: { q } }) },
        loads: (load) => ({
          x: load('svc', 'GET', {
            from: ['q'],
            args(this: unknown, { q }: { q: string }) {
              it.write(this, 'args')
              return { q }
            },
            progress(this: unknown) {
              it.write(this, 'progress')
            },
            done(this: unknown) {
              it.write(this, 'done')
            },
          }),
        }),
      })
      const sys = system<Net>({ side: 'backend' })
      sys.start('svc', service([]))
      const h = sys.start('g', g)
      await rest()
      sys.send(h, { type: 'SET', q: 'b' })
      await rest()
      deepStrictEqual([...new Set(it.called)].sort(), ['args', 'done', 'progress'])
      it.held()
    },
  ],
  [
    "a follow's updated that writes to its entry through this throws there, and hears each update as written",
    () => {
      const it = selfWriter()
      const heard: Array<(update: ViewUpdate<unknown>) => void> = []
      const views: ViewHost = (_feature, _view, _args, hear) => {
        heard.push(hear)
        return () => {}
      }
      const g = netState<{}>()({
        follows: (follow) => ({
          docs: follow('docs', 'all', {
            updated(this: unknown) {
              it.write(this, 'updated')
            },
          }),
        }),
      })
      const sys = system<Net>({ side: 'backend', views })
      sys.start('g', g)
      for (const value of [1, 2]) for (const hear of heard) hear({ ok: true, value })
      it.held()
    },
  ],
  [
    "a timer's expired that writes to its entry through this throws there, and runs as written",
    () => {
      const it = selfWriter()
      const due: Array<() => void> = []
      const clock: Clock = { now: () => 0, after: (_ms, fire) => (due.push(fire), () => {}) }
      const g = state<{ arms: { t: 'single' } }>()({
        listen: ({ arm }) => {
          arm('t')
        },
        arms: ({ single }) => ({
          t: single({
            after: 5,
            expired(this: unknown, { arm }) {
              it.write(this, 'expired')
              arm('t')
            },
          }),
        }),
      })
      const sys = system({ side: 'backend', clock })
      sys.start('g', g)
      for (let round = 0; round < 2; round++) for (const fire of due.splice(0)) fire()
      it.held()
    },
  ],
  [
    'a starts entry is frozen by the first start, and a given that writes to it through this throws there',
    () => {
      const it = selfWriter()
      const entries: unknown[] = []
      const child = state<{ data: { id: string } }>()({ data: { id: given } })
      const g = state<{ data: { ids: string[] }; starts: { kid: Each<typeof child> } }, Go>()({
        data: { ids: ['a', 'b'] },
        starts: (start) => ({
          kid: start(child, {
            each: 'ids',
            given(this: unknown, id: string) {
              entries.push(this)
              it.write(this, 'given')
              return { id }
            },
          }),
        }),
      })
      const sys = system({ side: 'backend' })
      const h = sys.start('g', g)
      ok(entries.length > 0 && entries.every((entry) => Object.isFrozen(entry)))
      strictEqual(sys.read(sys.child(h, 'kid', 'b'))?.data.id, 'b')
      it.held()
    },
  ],
  [
    'a starts builder that throws refuses the start, as it is built then, and leaves nothing running',
    () => {
      const child = state<{}>()({})
      const g = state<{ starts: { kid: typeof child } }>()({
        starts: () => {
          throw new Error('the builder broke')
        },
      })
      const sys = system({ side: 'backend' })
      throws(() => sys.start('g', g), /the builder broke/)
      // The name is free: nothing of the refused start was left running under it.
      sys.start('g', state<{}>()({}))
      deepStrictEqual(Object.keys(sys.snapshot()), ['g'])
    },
  ],
  [
    'a starts builder of a state inside another that throws refuses the start, naming where it is',
    () => {
      const child = state<{}>()({})
      const broken = () => {
        throw new Error('the builder broke')
      }
      type Nested = { starts: { kid: typeof child } }
      const rootBroke = state<Nested>()({ starts: broken as never })
      const innerBroke = state<{ states: { a: Nested; b: Nested } }>()({
        initial: 'a',
        states: { a: { starts: () => ({}) as never }, b: { starts: broken as never } },
      })
      const deepBroke = state<{ states: { a: { states: { b: Nested } } } }>()({
        initial: 'a',
        states: { a: { initial: 'b', states: { b: { starts: broken as never } } } },
      })
      const sys = system({ side: 'backend' })
      throws(() => sys.start('root', rootBroke), { message: /could not build its starts: the builder broke/ })
      throws(() => sys.start('inner', innerBroke), { message: /could not build its starts at b: the builder broke/ })
      throws(() => sys.start('deep', deepBroke), { message: /could not build its starts at a\.b: the builder broke/ })
      deepStrictEqual(Object.keys(sys.snapshot()), [])
    },
  ],
  [
    'a starts builder is called once, however many times the state is started',
    () => {
      let built = 0
      const child = state<{}>()({})
      const g = state<{ starts: { kid: typeof child } }>()({
        starts: () => {
          built++
          return { kid: child }
        },
      })
      const sys = system({ side: 'backend' })
      sys.stop(sys.start('g', g))
      sys.stop(sys.start('g', g))
      strictEqual(built, 1)
    },
  ],
  [
    'what a state inside another closes over in its tables is frozen as the definition is built',
    () => {
      const fields: Array<'q'> = ['q']
      netState<{ data: { q: string }; states: { a: {} } }>()({
        data: { q: 'a' },
        initial: 'a',
        states: {
          a: {
            loads: (load) => ({ x: load('svc', 'GET', { from: fields, args: ({ q }) => ({ q }), done: () => {} }) }),
          },
        },
      })
      throws(() => (fields as string[]).push('m'), TypeError)
    },
  ],
  [
    'a definition that holds itself among its states is built, each part of it once',
    () => {
      const looped: Writable = { initial: 'again', states: {} }
      looped.states.again = looped
      const g = state<{ states: { again: {} } }>()(looped as never)
      ok(Object.isFrozen(g.def))
    },
  ],
  [
    'a shallowly frozen object in a definition is frozen through: its plain children are frozen too',
    () => {
      const limits = { most: 3 }
      const on = { GO: () => {} }
      const settings = Object.freeze({ limits })
      const states = Object.freeze({ a: { on } })
      state<{ data: { settings: { limits: { most: number } } }; states: { a: {} } }, Go>()({
        data: { settings },
        initial: 'a',
        states,
      })
      ok(Object.isFrozen(limits))
      ok(Object.isFrozen(states.a))
      ok(Object.isFrozen(on))
    },
  ],
  [
    'a listen or an on inherited from Object.prototype is not taken as a declaration',
    () => {
      const heard: string[] = []
      const built = state<{ data: { n: number } }, Go>()({ data: { n: 0 } })
      const sys = system({ side: 'backend', trace: () => {} })
      let data: unknown
      const proto = Object.prototype as Writable
      Object.defineProperty(proto, 'listen', { value: () => void heard.push('listen'), configurable: true })
      Object.defineProperty(proto, 'on', { value: { GO: () => void heard.push('GO') }, configurable: true })
      try {
        const it = sys.start('c', built)
        sys.send(it, { type: 'GO' })
        data = sys.read(it).data
      } finally {
        delete proto.listen
        delete proto.on
      }
      deepStrictEqual(heard, [])
      deepStrictEqual(data, { n: 0 })
    },
  ],
])
