// Probes for the four defects that docs/rfcs/settled-writes.md (section 4) lists in the durability gate of #186.
// Each case asserts the behaviour the RFC calls a defect, so a case that passes has reproduced it, and one that
// fails after a fix is the fix showing. Written against #186 at `3f858a2`. To run it, copy this file to
// `checks/rfc-probe-check.mts` in a checkout of that change:
//
//   npx vitest run --project node checks/rfc-probe-check.mts --reporter=verbose --disable-console-intercept
//
// The store is a hand-made `Transact`, and not `memory()`: the cases need a commit that fails after its unit ran, a
// wait that rejects, and numbers from two epochs, each answered as the probe says.
import { deepStrictEqual, strictEqual } from 'node:assert'
import { answered, state, type Defect } from '../src/index.ts'
import { nextTurn } from '../src/turn.ts'
import { run, system } from './checks.mts'

const settle = async (n = 6) => {
  for (let i = 0; i < n; i++) await new Promise<void>((resolve) => nextTurn(resolve))
}

type Answer = 'durable' | 'not_yet' | 'lost'
const fake = (seqs: number[]) => {
  const truth = new Map<number, Answer>()
  const waiters: Array<{ seq: number; resolve: (a: 'durable' | 'lost') => void; reject: (e: unknown) => void }> = []
  let failNext = false
  let next = 0
  let depth = 0
  return {
    truth,
    waiters,
    failNextCommit: () => (failNext = true),
    host: {
      transactWithReceipt: <T,>(fn: () => T) => {
        depth++
        let value: T
        try {
          value = fn()
        } finally {
          depth--
        }
        if (depth > 0) return { value, seq: null }
        if (failNext) {
          failNext = false
          writes.pending = false
          throw new Error('refused at commit, nothing appended')
        }
        const wrote = writes.pending
        writes.pending = false
        if (!wrote) return { value, seq: null }
        const seq = seqs[next++]!
        truth.set(seq, 'not_yet')
        return { value, seq }
      },
      durable: (seq: number): Answer => truth.get(seq) ?? 'not_yet',
      waitDurable: (seq: number) =>
        new Promise<'durable' | 'lost'>((resolve, reject) => waiters.push({ seq, resolve, reject })),
    },
  }
}
const writes = { pending: false }

const svcDef = state<
  { data: { n: number } },
  never,
  { WRITE: { args: {}; answer: number }; READ: { args: {}; answer: number } }
>()({
  data: { n: 0 },
  answers: {
    WRITE: (_, { data }) => {
      writes.pending = true
      return answered(data.n + 1, { data: { n: data.n + 1 } })
    },
    READ: (_, { data }) => data.n,
  },
})

run([
  [
    'defect 1: a step failing before its commit has an earlier not_yet commit reported lost',
    async () => {
      const store = fake([1, 2])
      const defects: Defect[] = []
      const sys = system({ side: 'backend', transact: store.host, onDefect: (d: Defect) => defects.push(d) })
      const svc = sys.start('svc', svcDef)
      let first: unknown
      void sys.ask(svc, 'WRITE', {}).then((r) => (first = r))
      await settle()
      strictEqual(first, undefined)
      strictEqual(store.host.durable(1), 'not_yet')
      store.failNextCommit()
      void sys.ask(svc, 'WRITE', {}).catch(() => {})
      await settle()
      // The store never said seq 1 was lost, and the next sync would make it durable.
      strictEqual(store.host.durable(1), 'not_yet')
      console.log('D1 first ask outcome:', JSON.stringify(first))
      console.log('D1 defects:', JSON.stringify(defects.map((d) => d.message)))
      strictEqual((first as { ok: boolean }).ok, false)
    },
  ],
  [
    'defect 2: a step that wrote nothing is let out at once, whatever the snapshot it read',
    async () => {
      const store = fake([])
      const sys = system({ side: 'backend', transact: store.host })
      const svc = sys.start('svc', svcDef)
      // Another writer's commit is in the store and not durable; the kernel has no way to learn of it.
      deepStrictEqual(await sys.ask(svc, 'READ', {}), { ok: true, value: 0 })
      strictEqual(store.waiters.length, 0)
    },
  ],
  [
    'defect 3: a waitDurable the store refuses is reported as a loss',
    async () => {
      const store = fake([1])
      const defects: Defect[] = []
      const sys = system({ side: 'backend', transact: store.host, onDefect: (d: Defect) => defects.push(d) })
      const svc = sys.start('svc', svcDef)
      let first: unknown
      void sys.ask(svc, 'WRITE', {}).then((r) => (first = r))
      await settle()
      store.waiters[0]!.reject(new Error('handle closed'))
      await settle()
      strictEqual(store.host.durable(1), 'not_yet')
      console.log('D3 first ask outcome:', JSON.stringify(first))
      console.log('D3 defects:', JSON.stringify(defects.map((d) => d.message)))
      strictEqual((first as { ok: boolean }).ok, false)
    },
  ],
  [
    'defect 4: a commit lost in an earlier epoch is let out once a later epoch commit is durable',
    async () => {
      const E1 = 2 ** 32
      const E2 = 2 * 2 ** 32
      const a1 = E1 + 9
      const a2 = E1 + 10
      const b = E2 + 2
      const store = fake([a1, a2, b])
      const sys = system({ side: 'backend', transact: store.host })
      const svc = sys.start('svc', svcDef)
      const outcomes: unknown[] = []
      for (let i = 0; i < 3; i++) void sys.ask(svc, 'WRITE', {}).then((r) => (outcomes[i] = r))
      await settle()
      // One wait is out, for the first commit alone or for the tail.
      console.log(
        'D4 waits asked for:',
        store.waiters.map((w) => w.seq - E1),
      )
      // The sync covers a1. A recovery then loses a2 and opens epoch 2, where b is durable.
      store.truth.set(a1, 'durable')
      const firstWait = store.waiters.shift()!
      if (firstWait.seq === a1) {
        firstWait.resolve('durable')
        await settle()
        store.truth.set(b, 'durable')
        const next = store.waiters.shift()!
        console.log('D4 second wait is for b:', next.seq === b)
        // The store would answer a2 as lost if asked.
        store.truth.set(a2, 'lost')
        next.resolve('durable')
      } else {
        store.truth.set(b, 'durable')
        store.truth.set(a2, 'lost')
        firstWait.resolve('durable')
      }
      await settle()
      console.log('D4 outcomes:', JSON.stringify(outcomes))
      strictEqual(store.host.durable(a2), 'lost')
      deepStrictEqual(outcomes[1], { ok: true, value: 2 })
    },
  ],
])
