// Probes for the durability gate of #186 at `9963156`, beside docs/rfcs/settled-writes.md (section 4, "#186 at
// `9963156` and at `bc646c5`"). Each case asserts one of the four defects open at that head, so each passes while its
// defect stands and fails once it is fixed: all four pass at `9963156` and fail from `bc646c5` on. To run it, copy this
// file to `checks/rfc-stop-probe-check.mts` in a checkout of that change:
//
//   npx vitest run --project node checks/rfc-stop-probe-check.mts --reporter=verbose
//
// The store is `checks/store.mts`'s `memory()`, with its durability held.
import { deepStrictEqual, ok, strictEqual } from 'node:assert'
import { answered, forNet, type Defect, type StepLog } from '../src/index.ts'
import { nextTurn } from '../src/turn.ts'
import { run, system } from './checks.mts'
import { memory } from './store.mts'

type Net = { systems: {}; surfaces: {}; views: {}; peers: { out: { events: { type: 'WROTE'; id: string } } } }
type Outcome = { ok: boolean; value?: unknown; failure?: { kind: string; message: string } }

const settle = async (n = 4) => {
  for (let i = 0; i < n; i++) await new Promise<void>((resolve) => nextTurn(resolve))
}
const counter = (store: ReturnType<typeof memory>) =>
  forNet<Net>()<
    { data: { n: number } },
    never,
    { INC: { args: { id: string }; answer: number }; PEEK: { args: {}; answer: number } }
  >()({
    data: { n: 0 },
    answers: {
      INC: ({ id }, { data }) => {
        const next = data.n + 1
        store.put('thread', id, { n: next })
        return answered(next, { data: { n: next } })
      },
      PEEK: (_, { data }) => data.n,
    },
  })

await run([
  [
    'open 1: a stop of the whole system tells the asker of a good commit that its write failed',
    async () => {
      const store = memory()
      store.holdDurability()
      const defects: Defect[] = []
      const logs: StepLog[] = []
      const sys = system<Net>({
        side: 'backend',
        transact: store.durability,
        onDefect: (defect) => defects.push(defect),
        log: (step) => logs.push(step),
      })
      const svc = sys.start('svc', counter(store))
      const wrote = sys.ask(svc, 'INC', { id: 'a' }) as Promise<Outcome>
      const read = sys.ask(svc, 'PEEK', {}) as Promise<Outcome>
      await settle()
      sys.stop()
      const told = await wrote
      strictEqual(told.ok, false)
      ok(told.failure!.message.startsWith("This step's write failed and the system stopped"))
      const toldRead = await read
      strictEqual(toldRead.ok, false)
      ok(toldRead.failure!.message.startsWith('An earlier commit failed durability and the system stopped'))
      // The start, the write, the read, and the stop.
      deepStrictEqual(
        logs.map((step) => step.status),
        ['committed', 'lost', 'lost', 'committed'],
      )
      // Nothing failed: no defect was reported, and the next sync has the row.
      deepStrictEqual([...defects], [])
      store.advanceDurable()
      deepStrictEqual(store.durableGet('thread', 'a'), { n: 1 })
    },
  ],
  [
    'open 2: a loss the store already answers is not reported as a defect by the stop that meets it',
    async () => {
      const store = memory()
      store.holdDurability()
      const defects: Defect[] = []
      const sys = system<Net>({
        side: 'backend',
        transact: store.durability,
        onDefect: (defect) => defects.push(defect),
      })
      const svc = sys.start('svc', counter(store))
      const wrote = sys.ask(svc, 'INC', { id: 'a' }) as Promise<Outcome>
      store.loseFrom(1)
      sys.stop()
      const told = await wrote
      ok(told.failure!.message.startsWith("This step's commit was lost before reaching disk"))
      await settle()
      deepStrictEqual([...defects], [])
      // The next step meets the lost commit, and only then is it reported.
      sys.start('again', counter(store))
      await settle()
      strictEqual(defects.length, 1)
      ok(defects[0]!.message.includes('was lost before reaching disk'))
    },
  ],
  [
    'open 3: a step refused at its commit answers ahead of the step before it',
    async () => {
      const store = memory()
      store.holdDurability()
      const order: string[] = []
      const sys = system<Net>({ side: 'backend', transact: store.durability, onDefect: () => {} })
      const svc = sys.start('svc', counter(store))
      void sys.ask(svc, 'INC', { id: 'a' }).then((outcome) => order.push(`first:${outcome.ok}`))
      store.failNext(new Error('write conflict'))
      void sys.ask(svc, 'INC', { id: 'b' }).then((outcome) => order.push(`second:${outcome.ok}`))
      await settle()
      deepStrictEqual(order, ['second:false'])
      store.advanceDurable()
      await settle()
      deepStrictEqual(order, ['second:false', 'first:true'])
    },
  ],
  [
    'open 4: the log has one word for a write whose outcome is unknown and for a step that wrote nothing',
    async () => {
      const store = memory()
      store.holdDurability()
      const logs: StepLog[] = []
      const sys = system<Net>({
        side: 'backend',
        transact: store.durability,
        onDefect: () => {},
        log: (step) => logs.push(step),
      })
      const svc = sys.start('svc', counter(store))
      const first = sys.ask(svc, 'INC', { id: 'a' }) as Promise<Outcome>
      const read = sys.ask(svc, 'PEEK', {}) as Promise<Outcome>
      await settle()
      // The wait is refused, so the outcome of the write is unknown and the read changed nothing.
      store.failWait(new Error('sync refused'))
      await settle()
      ok((await first).failure!.message.includes('whether its rows were kept is unknown'))
      ok((await read).failure!.message.includes('nothing in the database was changed'))
      // The askers were told two different things. The log has one word for both, and no field for which.
      deepStrictEqual(
        logs.slice(1, 3).map((step) => step.status),
        ['lost', 'lost'],
      )
      for (const step of logs.slice(1, 3))
        deepStrictEqual(
          Object.keys(step).filter((key) => /reason|why|lost/i.test(key)),
          [],
        )
    },
  ],
])
