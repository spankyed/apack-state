// A definition is a value: frozen as `state()(def)` builds it, so that what runs is what was written. Each check
// builds a definition, tries to change it afterwards or reads what it froze, and, where it runs, reads what came of it.
//
//   npx vitest run checks/definition-check.mts
import { deepStrictEqual, ok, strictEqual, throws } from 'node:assert'
import { run, system } from './checks.mts'
import { state, type Defect } from '../src/index.ts'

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
