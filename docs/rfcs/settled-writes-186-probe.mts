// Probes for the durability gate of #186, beside docs/rfcs/settled-writes.md (section 4). Written against #186 at
// `d7a598f`, and passing there and at each head since, `74f12c5` the last. Each case asserts what that head does
// about one of the first five defects the RFC lists, so each passes where its defect is fixed. The four open at
// `9963156` are in settled-writes-186-stop-probe.mts, and the one open at `bc646c5` in
// settled-writes-186-asker-probe.mts. To run it, copy this file to `checks/rfc-probe-check.mts` in a checkout of
// that change:
//
//   npx vitest run --project node checks/rfc-probe-check.mts --reporter=verbose --disable-console-intercept
//
// The store is a hand-made `Transact`, and not `memory()`: the cases need a commit that fails after its unit ran, a
// wait that rejects, another writer's commit, and numbers from two epochs, each answered as the probe says.
import { deepStrictEqual, ok, strictEqual } from 'node:assert'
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
  // The newest commit in the store, which is the snapshot the next unit reads. Nothing is in it at the start.
  let last = 0
  truth.set(0, 'durable')
  return {
    truth,
    waiters,
    failNextCommit: () => (failNext = true),
    /** Another writer's commit, which no step of this system made. */
    external: (seq: number) => {
      last = seq
      truth.set(seq, 'not_yet')
    },
    host: {
      transactWithReceipt: <T,>(fn: () => T) => {
        depth++
        let value: T
        try {
          value = fn()
        } finally {
          depth--
        }
        if (depth > 0) return { value, seq: null, readSeq: last }
        if (failNext) {
          failNext = false
          writes.pending = false
          throw new Error('refused at commit, nothing appended')
        }
        const wrote = writes.pending
        writes.pending = false
        if (!wrote) return { value, seq: null, readSeq: last }
        const seq = seqs[next++]!
        truth.set(seq, 'not_yet')
        const readSeq = last
        last = seq
        return { value, seq, readSeq }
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

type Outcome = { ok: boolean; value?: number; failure?: { message: string } }
const LOST = 'was lost before reaching disk'

/** A commit lost in epoch 1 (`a2`) with one before it durable (`a1`) and one after it durable in epoch 2 (`b`). */
const acrossEpochs = async () => {
  const E1 = 2 ** 32
  const a1 = E1 + 9
  const a2 = E1 + 10
  const b = 2 * E1 + 2
  const store = fake([a1, a2, b])
  const sys = system({ side: 'backend', transact: store.host, onDefect: () => {} })
  const svc = sys.start('svc', svcDef)
  const outcomes: Outcome[] = []
  for (let i = 0; i < 3; i++) void sys.ask(svc, 'WRITE', {}).then((r) => (outcomes[i] = r as Outcome))
  await settle()
  // The sync covers a1. A recovery then loses a2 and opens epoch 2, where b is durable.
  store.truth.set(a1, 'durable')
  store.truth.set(a2, 'lost')
  store.truth.set(b, 'durable')
  for (let wait = store.waiters.shift(); wait; wait = store.waiters.shift()) {
    wait.resolve(store.truth.get(wait.seq) as 'durable' | 'lost')
    await settle()
  }
  return { store, outcomes, a2, b }
}

run([
  [
    'fixed 1: a step failing at its commit leaves an earlier not_yet commit held for its own answer',
    async () => {
      const store = fake([1, 2])
      const sys = system({ side: 'backend', transact: store.host, onDefect: () => {} })
      const svc = sys.start('svc', svcDef)
      let first: unknown
      void sys.ask(svc, 'WRITE', {}).then((r) => (first = r))
      await settle()
      store.failNextCommit()
      void sys.ask(svc, 'WRITE', {}).catch(() => {})
      await settle()
      strictEqual(store.host.durable(1), 'not_yet')
      strictEqual(first, undefined)
      store.truth.set(1, 'durable')
      store.waiters.shift()!.resolve('durable')
      await settle()
      deepStrictEqual(first, { ok: true, value: 1 })
    },
  ],
  [
    'fixed 2: a step that wrote nothing waits for the snapshot it read',
    async () => {
      const store = fake([])
      const sys = system({ side: 'backend', transact: store.host })
      const svc = sys.start('svc', svcDef)
      store.external(7)
      let got: unknown
      void sys.ask(svc, 'READ', {}).then((r) => (got = r))
      await settle()
      strictEqual(got, undefined)
      deepStrictEqual(
        store.waiters.map((w) => w.seq),
        [7],
      )
      store.truth.set(7, 'durable')
      store.waiters.shift()!.resolve('durable')
      await settle()
      deepStrictEqual(got, { ok: true, value: 0 })
    },
  ],
  [
    'fixed 3: a waitDurable the store refuses is reported as unknown, and not as a loss',
    async () => {
      const store = fake([1])
      const sys = system({ side: 'backend', transact: store.host, onDefect: () => {} })
      const svc = sys.start('svc', svcDef)
      let first: Outcome | undefined
      void sys.ask(svc, 'WRITE', {}).then((r) => (first = r as Outcome))
      await settle()
      store.waiters[0]!.reject(new Error('handle closed'))
      await settle()
      strictEqual(first!.ok, false)
      ok(first!.failure!.message.includes('unknown'), first!.failure!.message)
      ok(!first!.failure!.message.includes(LOST), first!.failure!.message)
    },
  ],
  [
    'fixed 4: a commit lost in an earlier epoch is not let out by a later epoch commit that is durable',
    async () => {
      const { store, outcomes, a2 } = await acrossEpochs()
      strictEqual(store.host.durable(a2), 'lost')
      deepStrictEqual(outcomes[0], { ok: true, value: 1 })
      strictEqual(outcomes[1]!.ok, false)
      ok(outcomes[1]!.failure!.message.includes(LOST), outcomes[1]!.failure!.message)
    },
  ],
  [
    'fixed 5: a commit that is durable is told its rows were kept when one before it was lost',
    async () => {
      const { store, outcomes, b } = await acrossEpochs()
      strictEqual(store.host.durable(b), 'durable')
      strictEqual(outcomes[2]!.ok, false)
      ok(outcomes[2]!.failure!.message.includes('rows were kept'), outcomes[2]!.failure!.message)
      ok(!outcomes[2]!.failure!.message.includes(LOST), outcomes[2]!.failure!.message)
    },
  ],
])
