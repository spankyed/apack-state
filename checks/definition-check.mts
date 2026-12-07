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
    'setup is called unbound, so writing through this throws and the state goes on as written',
    () => {
      const defects: Defect[] = []
      const built = state<{ data: { n: number } }, Go>()({
        data: { n: 0 },
        on: { GO: (_, { data }) => ({ data: { n: data.n + 1 } }) },
        setup: function (this: unknown) {
          ;(this as Writable).on.GO = () => ({ data: { n: 100 } })
        } as () => void,
      })
      const sys = system({ side: 'backend', onDefect: (defect) => defects.push(defect), trace: () => {} })
      const it = sys.start('c', built)
      // setup receives no `this`, so dereferencing `this.on` throws a TypeError.
      ok(
        defects.some((defect) => defect.error instanceof TypeError),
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
      Object.defineProperty(def, 'setup', { value: () => void heard.push('hidden setup'), enumerable: false })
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
        setup: ({ arm }) => {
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
    'a setup or an on inherited from Object.prototype is not taken as a declaration',
    () => {
      const heard: string[] = []
      const built = state<{ data: { n: number } }, Go>()({ data: { n: 0 } })
      const sys = system({ side: 'backend', trace: () => {} })
      let data: unknown
      const proto = Object.prototype as Writable
      Object.defineProperty(proto, 'setup', { value: () => void heard.push('setup'), configurable: true })
      Object.defineProperty(proto, 'on', { value: { GO: () => void heard.push('GO') }, configurable: true })
      try {
        const it = sys.start('c', built)
        sys.send(it, { type: 'GO' })
        data = sys.read(it).data
      } finally {
        delete proto.setup
        delete proto.on
      }
      deepStrictEqual(heard, [])
      deepStrictEqual(data, { n: 0 })
    },
  ],
  [
    'every callback, handler, table builder, and table-option hook is called unbound (this === undefined)',
    async () => {
      const receivers = new Map<string, unknown>()
      const record = (name: string, self: unknown): void => {
        receivers.set(name, self)
      }
      const unbound = <F extends (...args: any[]) => any>(name: string, fn: F): F =>
        function (this: unknown, ...args: Parameters<F>): ReturnType<F> {
          record(name, this)
          return fn(...args)
        } as F

      type ChildShape = { data: { label: string } }
      const child = state<ChildShape>()({ data: { label: given } })

      type SvcAsks = {
        FETCH: { args: { k: string }; answer: string; progress: string }
        PING: { args: { x: number }; answer: number; progress: number }
      }
      const svc = state<{}, never, SvcAsks>()({
        answers: unbound('answers.builder', (answer: any) => ({
          FETCH: unbound('answers.FETCH', (args: { k: string }, scope: { progress: (v: string) => void }) => {
            scope.progress(`p:${args.k}`)
            return `v:${args.k}`
          }),
          PING: answer('PING', {
            prepare: unbound('answers.PING.prepare', (args: { x: number }) => args.x),
            work: unbound('answers.PING.work', async (x: number, scope: { progress: (v: number) => void }) => {
              scope.progress(x + 1)
              return x * 2
            }),
            done: unbound('answers.PING.done', (out: { ok: boolean; value?: number }) => (out.ok ? out.value! : 0)),
          }),
        })),
      })

      type Net = {
        systems: { svc: { events: never; asks: SvcAsks } }
        surfaces: {}
        views: { feed: { item: { args: { q: string }; result: string } } }
      }
      const net = forNet<Net>()

      const viewHost: ViewHost = (_feature, _view, args, updated) => {
        const q = (args as { q: string }).q
        queueMicrotask(() => updated({ ok: true, value: `seen:${q}` }))
        return () => {}
      }

      const timers: Array<() => void> = []
      const clock: Clock = {
        now: () => 1000,
        after: (_ms, fn) => {
          timers.push(fn)
          return () => {}
        },
      }

      type MainShape = {
        data: { q: string; keys: string[]; n: number }
        internal: { type: 'INT' }
        starts: { one: typeof child; many: Each<typeof child> }
        calls: {
          singleNoIn: 'single'
          singleIn: { single: number }
          eachNoIn: 'each'
          eachIn: { each: number }
          ownCall: 'single'
        }
        arms: { beat: 'single'; keyed: 'each' }
        states: { active: {}; failing: {}; done: {} }
      }
      type MainEvent = { type: 'GO' } | { type: 'FAIL' } | { type: 'LEAVE' }

      const main = net<MainShape, MainEvent>()({
        data: { q: 'a', keys: ['k1'], n: 0 },
        initial: unbound('initial', () => 'active' as const),
        starts: unbound('starts.builder', (start: any) => ({
          one: start(child, { given: unbound('starts.one.given', (d: { q: string }) => ({ label: d.q })) }),
          many: start(child, {
            each: 'keys',
            given: unbound('starts.each.given', (k: string, d: { q: string }) => ({ label: `${k}:${d.q}` })),
          }),
        })),
        follows: unbound('follows.builder', (follow: any) => ({
          one: follow('feed', 'item', {
            from: ['q'],
            args: unbound('follows.one.args', ({ q }: { q: string }) => ({ q })),
            updated: unbound('follows.one.updated', () => {}),
          }),
          eachOnly: follow('feed', 'item', {
            each: 'keys',
            args: unbound('follows.eachOnly.args', (k: string) => ({ q: k })),
            updated: unbound('follows.eachOnly.updated', () => {}),
          }),
          eachFrom: follow('feed', 'item', {
            each: 'keys',
            from: ['q'],
            args: unbound('follows.eachFrom.args', (k: string, { q }: { q: string }) => ({ q: `${k}:${q}` })),
            updated: unbound('follows.eachFrom.updated', () => {}),
          }),
        })),
        loads: unbound('loads.builder', (load: any) => ({
          one: load('svc', 'FETCH', {
            from: ['q'],
            args: unbound('loads.one.args', ({ q }: { q: string }) => ({ k: q })),
            progress: unbound('loads.one.progress', () => {}),
            done: unbound('loads.one.done', () => {}),
          }),
          eachOnly: load('svc', 'FETCH', {
            each: 'keys',
            args: unbound('loads.eachOnly.args', (k: string) => ({ k })),
            done: unbound('loads.eachOnly.done', () => {}),
          }),
          eachFrom: load('svc', 'FETCH', {
            each: 'keys',
            from: ['q'],
            args: unbound('loads.eachFrom.args', (k: string, { q }: { q: string }) => ({ k: `${k}:${q}` })),
            done: unbound('loads.eachFrom.done', () => {}),
          }),
          own: load({
            from: ['q'],
            args: unbound('loads.own.args', ({ q }: { q: string }) => q),
            work: unbound('loads.own.work', (q: string) => `own:${q}`),
            done: unbound('loads.own.done', () => {}),
          }),
        })),
        calls: unbound('calls.builder', ({ single, each }: any) => ({
          singleNoIn: single('svc', 'PING', {
            args: unbound('calls.singleNoIn.args', (d: { n: number }) => ({ x: d.n })),
            progress: unbound('calls.singleNoIn.progress', () => {}),
            done: unbound('calls.singleNoIn.done', () => {}),
          }),
          singleIn: single('svc', 'PING', {
            args: unbound('calls.singleIn.args', (input: number, d: { n: number }) => ({ x: input + d.n })),
            done: unbound('calls.singleIn.done', () => {}),
          }),
          eachNoIn: each('svc', 'PING', {
            args: unbound('calls.eachNoIn.args', (k: string, d: { n: number }) => ({ x: k.length + d.n })),
            done: unbound('calls.eachNoIn.done', () => {}),
          }),
          eachIn: each('svc', 'PING', {
            args: unbound('calls.eachIn.args', (k: string, input: number, d: { n: number }) => ({
              x: k.length + input + d.n,
            })),
            done: unbound('calls.eachIn.done', () => {}),
          }),
          ownCall: single({
            args: unbound('calls.own.args', (d: { n: number }) => d.n),
            work: unbound('calls.own.work', (n: number) => n + 1),
            done: unbound('calls.own.done', () => {}),
          }),
        })),
        arms: unbound('arms.builder', ({ single, each }: any) => ({
          beat: single({ after: 10, expired: unbound('arms.beat.expired', () => {}) }),
          keyed: each({ after: 10, expired: unbound('arms.keyed.expired', () => {}) }),
        })),
        setup: unbound('setup', (scope: any) => {
          scope.onExit(unbound('onExit', () => {}))
          return unbound('setup.cleanup', () => {})
        }),
        on: {
          GO: unbound('on.GO', (_: MainEvent, scope: any) => {
            scope.raise({ type: 'INT' })
            scope.call('singleNoIn')
            scope.call('singleIn', 5)
            scope.call('eachNoIn', 'a')
            scope.call('eachIn', 'b', 7)
            scope.call('ownCall')
            scope.arm('beat')
            scope.arm('keyed', 'k')
            return {
              data: unbound('draft', (d: { n: number }) => {
                d.n += 1
              }),
            }
          }),
          FAIL: () => ({ at: 'failing' }),
          LEAVE: () => ({ at: 'done' }),
        },
        internal: {
          INT: unbound('internal.INT', () => {}),
        },
        states: {
          active: {
            run: unbound('run', async (scope: any) => {
              scope.defer(unbound('defer', () => {}))
              await scope.outside(
                unbound('outside.work', () => 'res'),
                { defer: unbound('outside.defer', () => {}) },
              )
            }),
            failed: () => {},
          },
          failing: {
            run: unbound('run.failing', () => {
              throw new Error('boom')
            }),
            failed: unbound('failed', () => ({ at: 'done' as const })),
          },
          done: {},
        },
      })

      const sys = system({ side: 'backend', clock, views: viewHost, trace: () => {} })
      sys.start('svc', svc)
      const h = sys.start('main', main)
      sys.send(h, { type: 'GO' })
      await rest()
      for (const fire of timers.splice(0)) fire()
      await rest()
      sys.send(h, { type: 'FAIL' })
      await rest()
      sys.stop(h)

      const expected = [
        'initial',
        'starts.builder',
        'starts.one.given',
        'starts.each.given',
        'follows.builder',
        'follows.one.args',
        'follows.one.updated',
        'follows.eachOnly.args',
        'follows.eachOnly.updated',
        'follows.eachFrom.args',
        'follows.eachFrom.updated',
        'loads.builder',
        'loads.one.args',
        'loads.one.progress',
        'loads.one.done',
        'loads.eachOnly.args',
        'loads.eachOnly.done',
        'loads.eachFrom.args',
        'loads.eachFrom.done',
        'loads.own.args',
        'loads.own.work',
        'loads.own.done',
        'calls.builder',
        'calls.singleNoIn.args',
        'calls.singleNoIn.progress',
        'calls.singleNoIn.done',
        'calls.singleIn.args',
        'calls.singleIn.done',
        'calls.eachNoIn.args',
        'calls.eachNoIn.done',
        'calls.eachIn.args',
        'calls.eachIn.done',
        'calls.own.args',
        'calls.own.work',
        'calls.own.done',
        'arms.builder',
        'arms.beat.expired',
        'arms.keyed.expired',
        'answers.builder',
        'answers.FETCH',
        'answers.PING.prepare',
        'answers.PING.work',
        'answers.PING.done',
        'setup',
        'setup.cleanup',
        'onExit',
        'on.GO',
        'draft',
        'internal.INT',
        'run',
        'defer',
        'outside.work',
        'outside.defer',
        'run.failing',
        'failed',
      ]
      for (const name of expected) {
        ok(receivers.has(name), `expected ${name} to run`)
        strictEqual(receivers.get(name), undefined, `expected ${name} to receive undefined as this`)
      }
    },
  ],
  [
    'forNet(resolve), scope.ask progress, and sys.ask progress are invoked unbound (this === undefined)',
    async () => {
      type Net = {
        systems: { svc: { events: never; asks: { WORK: { args: {}; answer: string; progress: number } } } }
        surfaces: {}
        views: {}
      }
      const seen = new Map<string, unknown>()
      const record = (name: string) =>
        function (this: unknown, arg: unknown) {
          seen.set(name, this)
          return arg
        }
      const resolvedNet = forNet<Net>(function (this: unknown, name: string) {
        seen.set('forNet.resolve', this)
        return `resolved/${name}`
      })
      const svc = state<{}, never, Net['systems']['svc']['asks']>()({
        answers: {
          WORK: async (_, { progress }) => {
            progress(1)
            await new Promise<void>((r) => setTimeout(r, 0))
            return 'ok'
          },
        },
      })
      const caller = resolvedNet<{ states: { idle: {}; asking: {}; done: {} } }, { type: 'GO' }>()({
        initial: 'idle',
        on: { GO: () => ({ at: 'asking' }) },
        states: {
          idle: {},
          asking: {
            async run({ ask }) {
              await ask('svc', 'WORK', {}, record('scope.ask.progress') as (updates: readonly number[]) => void)
              return { at: 'done' }
            },
            failed: () => ({ at: 'idle' }),
          },
          done: {},
        },
      })
      const sys = system({ side: 'backend' })
      const svcH = sys.start('resolved/svc', svc)
      const callerH = sys.start('caller', caller)
      sys.send(callerH, { type: 'GO' })
      await sys.ask(svcH, 'WORK', {}, record('sys.ask.progress') as (updates: readonly number[]) => void)
      await new Promise<void>((r) => setTimeout(r, 0))
      await new Promise<void>((r) => setTimeout(r, 0))
      sys.stop()

      for (const name of ['forNet.resolve', 'scope.ask.progress', 'sys.ask.progress']) {
        ok(seen.has(name), `expected ${name} to run`)
        strictEqual(seen.get(name), undefined, `expected ${name} to receive undefined as this`)
      }
    },
  ],
  [
    'two-phase answer(name, spec) validates name, spec functions, and key match eagerly at state construction time',
    () => {
      type Asks = {
        A: { args: {}; answer: number }
        B: { args: {}; answer: number }
        C: { args: {}; answer: number }
        D: { args: {}; answer: number }
      }
      const noop = () => 1
      const asyncNoop = async () => 1
      // Empty / non-string name
      throws(() => {
        state<{}, never, Asks>()({
          answers: ((answer: (name: unknown, spec: unknown) => unknown) => ({
            A: answer('', { work: asyncNoop, done: noop }),
          })) as never,
        })
      }, /non-empty ask name/)
      throws(() => {
        state<{}, never, Asks>()({
          answers: ((answer: (name: unknown, spec: unknown) => unknown) => ({
            A: answer(123, { work: asyncNoop, done: noop }),
          })) as never,
        })
      }, /non-empty ask name/)
      // Null / non-object spec
      throws(() => {
        state<{}, never, Asks>()({
          answers: ((answer: (name: unknown, spec: unknown) => unknown) => ({
            A: answer('A', null),
          })) as never,
        })
      }, /answer\('A'\) requires a \{ prepare\?, work, done \} spec/)
      throws(() => {
        state<{}, never, Asks>()({
          answers: ((answer: (name: unknown, spec: unknown) => unknown) => ({
            A: answer('A', 'bad'),
          })) as never,
        })
      }, /answer\('A'\) requires a \{ prepare\?, work, done \} spec/)
      // Invalid prepare / work / done
      throws(() => {
        state<{}, never, Asks>()({
          answers: ((answer: (name: unknown, spec: unknown) => unknown) => ({
            A: answer('A', { prepare: 42, work: asyncNoop, done: noop }),
          })) as never,
        })
      }, /answer\('A'\)\.prepare must be a function/)
      throws(() => {
        state<{}, never, Asks>()({
          answers: ((answer: (name: unknown, spec: unknown) => unknown) => ({
            A: answer('A', { work: 'not-fn', done: noop }),
          })) as never,
        })
      }, /answer\('A'\)\.work must be a function/)
      throws(() => {
        state<{}, never, Asks>()({
          answers: ((answer: (name: unknown, spec: unknown) => unknown) => ({
            A: answer('A', { work: asyncNoop, done: undefined }),
          })) as never,
        })
      }, /answer\('A'\)\.done must be a function/)
      // Mismatched key vs answer(name, ...)
      throws(() => {
        state<{}, never, Asks>()({
          answers: ((answer: (name: unknown, spec: unknown) => unknown) => ({
            A: answer('B', { work: asyncNoop, done: noop }),
          })) as never,
        })
      }, /answers\.A was built with answer\('B'\), expected answer\('A'\)/)
      // Valid mixed builder: two-phase with prepare, two-phase without prepare, plain handler, undefined, and null-cast entry
      const valid = state<{}, never, Asks>()({
        answers: ((answer: (name: string, spec: object) => unknown) => ({
          A: answer('A', { prepare: () => 1, work: asyncNoop, done: noop }),
          B: () => 2,
          C: undefined,
          D: null,
        })) as never,
      })
      ok(valid.def)
    },
  ],
])
