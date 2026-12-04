// `whenPending: 'ignore' | 'restart'` on `calls.single` / `calls.each` and `concurrency` caps on `loads.each`,
// `calls.each`, and `calls.many` (both system asks and local work), including rollback safety, cancellation, state
// exit, polling, start-time validation, and DPOR exploration.
//
//   npx vitest run policies
import { deepStrictEqual, strictEqual, throws } from 'node:assert'
import { rest, run, system } from './checks.mts'
import { explore, manualClock, onSchedule } from '../src/testing.ts'
import { forNet, state, type StepLog } from '../src/index.ts'
import { createInspector } from '../src/inspect.ts'

interface Deferred<T> {
  readonly promise: Promise<T>
  resolve: (value: T) => void
  reject: (error: unknown) => void
}
const deferred = <T,>(): Deferred<T> => {
  let resolve!: (value: T) => void
  let reject!: (error: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}
const flushTurns = async (): Promise<void> => {
  for (let i = 0; i < 6; i++) await Promise.resolve()
}

await run([
  [
    'whenPending: restart on calls.single (local work) aborts previous call, ignores late result, and keeps pending true without spurious change',
    async () => {
      const gates: Array<{ value: string; aborted: boolean; gate: Deferred<string> }> = []
      const logs: StepLog[] = []
      const def = state<
        { data: { saved: string[] }; calls: { save: { single: { value: string } } } },
        { type: 'SAVE'; value: string }
      >()({
        data: { saved: [] },
        calls: ({ single }) => ({
          save: single({
            whenPending: 'restart',
            work: ({ value }, { signal }) => {
              const entry = { value, aborted: false, gate: deferred<string>() }
              signal.addEventListener('abort', () => {
                entry.aborted = true
              })
              gates.push(entry)
              return entry.gate.promise
            },
            done: (outcome, { data }) => (outcome.ok ? { data: { saved: [...data.saved, outcome.value] } } : undefined),
          }),
        }),
        on: {
          SAVE: ({ value }, { call }) => {
            call('save', { value })
          },
        },
      })
      const sys = system({ side: 'backend', log: (step) => logs.push(step) })
      const handle = sys.start('doc', def)
      sys.send(handle, { type: 'SAVE', value: 'v1' })
      strictEqual(gates.length, 1)
      strictEqual(sys.read(handle).pending.save, true)
      strictEqual(logs.at(-1)!.changed.doc?.pending, true)

      // Second SAVE supersedes v1: v1 is aborted, pending stays true, changed.doc.pending is NOT spuriously true.
      sys.send(handle, { type: 'SAVE', value: 'v2' })
      strictEqual(gates.length, 2)
      strictEqual(gates[0]!.aborted, true)
      strictEqual(gates[1]!.aborted, false)
      strictEqual(sys.read(handle).pending.save, true)
      strictEqual(logs.at(-1)!.changed.doc?.pending ?? false, false)

      // Late completion of superseded v1 is dropped cleanly; v2 settles normally.
      gates[0]!.gate.resolve('v1')
      await flushTurns()
      deepStrictEqual(sys.read(handle).data.saved, [])
      strictEqual(sys.read(handle).pending.save, true)

      gates[1]!.gate.resolve('v2')
      await rest()
      deepStrictEqual(sys.read(handle).data.saved, ['v2'])
      strictEqual(sys.read(handle).pending.save, false)
    },
  ],
  [
    'whenPending: restart on calls.single and calls.each works identically for system asks and keeps default ignore intact',
    async () => {
      type SvcAsks = {
        SAVE: { args: { text: string }; answer: string }
        RUN: { args: { id: string; rev: number }; answer: string }
      }
      const net = forNet<{ systems: { svc: { events: never; asks: SvcAsks } }; surfaces: {}; views: {} }>()
      const saveGates: Array<{ text: string; aborted: boolean; gate: Deferred<string> }> = []
      const runGates: Array<{ id: string; rev: number; aborted: boolean; gate: Deferred<string> }> = []
      const svc = net<{}, never, SvcAsks>()({
        answers: {
          SAVE: ({ text }, { signal }) => {
            const entry = { text, aborted: false, gate: deferred<string>() }
            signal.addEventListener('abort', () => {
              entry.aborted = true
            })
            saveGates.push(entry)
            return entry.gate.promise
          },
          RUN: ({ id, rev }, { signal }) => {
            const entry = { id, rev, aborted: false, gate: deferred<string>() }
            signal.addEventListener('abort', () => {
              entry.aborted = true
            })
            runGates.push(entry)
            return entry.gate.promise
          },
        },
      })
      const caller = net<
        {
          data: { saves: string[]; runs: string[] }
          calls: {
            save: { single: { text: string } }
            dedupe: { single: { text: string } }
            job: { each: { rev: number } }
          }
        },
        { type: 'SAVE'; text: string } | { type: 'DEDUPE'; text: string } | { type: 'JOB'; key: string; rev: number }
      >()({
        data: { saves: [], runs: [] },
        calls: ({ single, each }) => ({
          save: single('svc', 'SAVE', {
            whenPending: 'restart',
            done: (outcome, { data }) => (outcome.ok ? { data: { saves: [...data.saves, outcome.value] } } : undefined),
          }),
          dedupe: single('svc', 'SAVE', {
            whenPending: 'ignore',
            done: (outcome, { data }) => (outcome.ok ? { data: { saves: [...data.saves, outcome.value] } } : undefined),
          }),
          job: each('svc', 'RUN', {
            whenPending: 'restart',
            args: (key, input) => ({ id: key, rev: input.rev }),
            done: (outcome, { data }) => (outcome.ok ? { data: { runs: [...data.runs, outcome.value] } } : undefined),
          }),
        }),
        on: {
          SAVE: ({ text }, { call }) => {
            call('save', { text })
          },
          DEDUPE: ({ text }, { call }) => {
            call('dedupe', { text })
          },
          JOB: ({ key, rev }, { call }) => {
            call('job', key, { rev })
          },
        },
      })
      const sys = system({ side: 'backend' })
      sys.start('svc', svc)
      const h = sys.start('caller', caller)

      // Restartable single ask supersedes previous ask.
      sys.send(h, { type: 'SAVE', text: 'a' })
      sys.send(h, { type: 'SAVE', text: 'b' })
      strictEqual(saveGates.length, 2)
      strictEqual(saveGates[0]!.aborted, true)
      saveGates[0]!.gate.resolve('a')
      saveGates[1]!.gate.resolve('b')
      await rest()
      deepStrictEqual(sys.read(h).data.saves, ['b'])

      // Explicit whenPending: 'ignore' still dedupes.
      sys.send(h, { type: 'DEDUPE', text: 'x' })
      sys.send(h, { type: 'DEDUPE', text: 'y' })
      strictEqual(saveGates.length, 3)
      strictEqual(saveGates[2]!.text, 'x')
      saveGates[2]!.gate.resolve('x')
      await rest()
      deepStrictEqual(sys.read(h).data.saves, ['b', 'x'])

      // Restartable each ask supersedes only the matching key, leaving other keys untouched.
      sys.send(h, { type: 'JOB', key: 'k1', rev: 1 })
      sys.send(h, { type: 'JOB', key: 'k2', rev: 1 })
      sys.send(h, { type: 'JOB', key: 'k1', rev: 2 })
      strictEqual(runGates.length, 3)
      strictEqual(runGates[0]!.aborted, true)
      strictEqual(runGates[1]!.aborted, false)
      strictEqual(runGates[2]!.aborted, false)
      runGates[0]!.gate.resolve('k1:1')
      runGates[1]!.gate.resolve('k2:1')
      runGates[2]!.gate.resolve('k1:2')
      await rest()
      deepStrictEqual(sys.read(h).data.runs, ['k2:1', 'k1:2'])
    },
  ],
  [
    'whenPending: restart preserves running call when event handler throws or args throws (rollback safety)',
    async () => {
      const gates: Array<{ aborted: boolean; gate: Deferred<string> }> = []
      const defects: string[] = []
      const def = state<
        { data: { saved: string[] }; calls: { save: { single: { value: string; badArgs?: boolean } } } },
        { type: 'SAVE'; value: string; badArgs?: boolean; throwHandler?: boolean }
      >()({
        data: { saved: [] },
        calls: ({ single }) => ({
          save: single({
            whenPending: 'restart',
            args: ({ value, badArgs }) => {
              if (badArgs) throw new Error('bad args')
              return { value }
            },
            work: ({ value }, { signal }) => {
              const entry = { aborted: false, gate: deferred<string>() }
              signal.addEventListener('abort', () => {
                entry.aborted = true
              })
              gates.push(entry)
              return entry.gate.promise.then(() => value)
            },
            done: (outcome, { data }) => (outcome.ok ? { data: { saved: [...data.saved, outcome.value] } } : undefined),
          }),
        }),
        on: {
          SAVE: ({ value, badArgs, throwHandler }, { call }) => {
            call('save', { value, badArgs })
            if (throwHandler) throw new Error('handler boom')
          },
        },
      })
      const sys = system({ side: 'backend', onDefect: (d) => defects.push(d.message) })
      const h = sys.start('doc', def)

      sys.send(h, { type: 'SAVE', value: 'first' })
      strictEqual(gates.length, 1)

      // 1. Throwing handler rolls back its enqueued `call`, never aborting `first`.
      sys.send(h, { type: 'SAVE', value: 'second', throwHandler: true })
      strictEqual(gates.length, 1)
      strictEqual(gates[0]!.aborted, false)

      // 2. Throwing `args` returns NOT_MADE before cancelling `first`.
      sys.send(h, { type: 'SAVE', value: 'third', badArgs: true })
      strictEqual(gates.length, 1)
      strictEqual(gates[0]!.aborted, false)
      strictEqual(defects.length, 2)

      gates[0]!.gate.resolve('ok')
      await rest()
      deepStrictEqual(sys.read(h).data.saved, ['first'])
    },
  ],
  [
    'concurrency on calls.many caps active work, runs FIFO, reflects total pending, and cancels queued items without invoking work',
    async () => {
      let active = 0
      let maxActive = 0
      const started: number[] = []
      const gates = new Map<number, Deferred<number>>()
      const inspector = createInspector()

      const def = state<
        { data: { done: number[] }; calls: { job: { many: { id: number } } } },
        { type: 'ADD'; id: number } | { type: 'CANCEL_ALL' }
      >()({
        data: { done: [] },
        calls: ({ many }) => ({
          job: many({
            concurrency: 2,
            work: ({ id }, { signal }) => {
              active++
              maxActive = Math.max(maxActive, active)
              started.push(id)
              const g = deferred<number>()
              gates.set(id, g)
              signal.addEventListener('abort', () => {
                active--
              })
              return g.promise.then((val) => {
                active--
                return val
              })
            },
            done: (outcome, { data }) => (outcome.ok ? { data: { done: [...data.done, outcome.value] } } : undefined),
          }),
        }),
        on: {
          ADD: ({ id }, { call }) => {
            call('job', { id })
          },
          CANCEL_ALL: (_, { cancel }) => {
            cancel('job')
          },
        },
      })
      const sys = system({ side: 'backend', ...inspector.hooks('backend') })
      const h = sys.start('runner', def)

      for (const id of [1, 2, 3, 4, 5]) sys.send(h, { type: 'ADD', id })
      strictEqual(sys.read(h).pending.job, 5)
      strictEqual(active, 2)
      strictEqual(maxActive, 2)
      deepStrictEqual(started, [1, 2])
      // Only the 2 active items logged `{ kind: 'work' }` so far.
      strictEqual(inspector.steps.flatMap((s) => s.log.sent).filter((s) => s.kind === 'work').length, 2)

      // Finish 1 -> 3 starts FIFO.
      gates.get(1)!.resolve(1)
      await flushTurns()
      deepStrictEqual(started, [1, 2, 3])
      strictEqual(sys.read(h).pending.job, 4)
      strictEqual(maxActive, 2)

      // Bulk cancel stops active 2 & 3 and drops queued 4 & 5 WITHOUT ever invoking work for 4 or 5!
      sys.send(h, { type: 'CANCEL_ALL' })
      await rest()
      deepStrictEqual(started, [1, 2, 3])
      strictEqual(sys.read(h).pending.job, 0)
      strictEqual(active, 0)
      deepStrictEqual(sys.read(h).data.done, [1])
      deepStrictEqual(inspector.inFlight(), [])
    },
  ],
  [
    'concurrency on calls.each handles individual queued cancel, active cancel promotion, whenPending: restart, done throwing, and state exit',
    async () => {
      const started: string[] = []
      const aborted: string[] = []
      const gates = new Map<string, Deferred<string>>()
      const defects: string[] = []

      const def = state<
        {
          data: { done: string[] }
          states: {
            on: { calls: { job: { each: { rev: number; throwDone?: boolean; leave?: boolean } } } }
            off: {}
          }
        },
        | { type: 'GO'; key: string; rev: number; throwDone?: boolean; leave?: boolean }
        | { type: 'CANCEL'; key?: string }
        | { type: 'OFF' }
      >()({
        data: { done: [] },
        initial: 'on',
        states: {
          on: {
            calls: ({ each }) => ({
              job: each({
                whenPending: 'restart',
                concurrency: 1,
                args: (key, input) => ({ tag: `${key}:${input.rev}` }),
                work: ({ tag }, { signal }) => {
                  started.push(tag)
                  const g = deferred<string>()
                  gates.set(tag, g)
                  signal.addEventListener('abort', () => aborted.push(tag))
                  return g.promise
                },
                done: (outcome, { data, input }) => {
                  if (input.throwDone) throw new Error('done boom')
                  if (input.leave) return { at: 'off' }
                  return outcome.ok ? { data: { done: [...data.done, outcome.value] } } : undefined
                },
              }),
            }),
            on: {
              GO: ({ key, rev, throwDone, leave }, { call }) => {
                call('job', key, { rev, throwDone, leave })
              },
              CANCEL: ({ key }, { cancel }) => {
                cancel('job', key)
              },
              OFF: () => ({ at: 'off' }),
            },
          },
          off: {},
        },
      })

      const sys = system({ side: 'backend', onDefect: (d) => defects.push(d.message) })
      const h = sys.start('svc', def)

      // Enqueue a:1 (active), b:1 (queued), c:1 (queued).
      sys.send(h, { type: 'GO', key: 'a', rev: 1 })
      sys.send(h, { type: 'GO', key: 'b', rev: 1 })
      sys.send(h, { type: 'GO', key: 'c', rev: 1 })
      deepStrictEqual(started, ['a:1'])
      deepStrictEqual({ ...sys.read(h).pending.job }, { a: true, b: true, c: true })

      // Cancel queued `b`: removed without invoking work; `a` still active, `c` still queued.
      sys.send(h, { type: 'CANCEL', key: 'b' })
      deepStrictEqual(started, ['a:1'])
      deepStrictEqual({ ...sys.read(h).pending.job }, { a: true, c: true })

      // Restart active `a`: aborts a:1, promotes queued c:1 FIFO, queues a:2 behind it.
      sys.send(h, { type: 'GO', key: 'a', rev: 2, throwDone: true })
      deepStrictEqual(aborted, ['a:1'])
      deepStrictEqual(started, ['a:1', 'c:1'])

      // Cancel active `c`: aborts c:1, promotes queued a:2.
      sys.send(h, { type: 'CANCEL', key: 'c' })
      deepStrictEqual(aborted, ['a:1', 'c:1'])
      deepStrictEqual(started, ['a:1', 'c:1', 'a:2'])

      // Queue d:1 (leave: true) and e:1 behind a:2. When a:2's `done` throws, its slot STILL releases so d:1 starts!
      sys.send(h, { type: 'GO', key: 'd', rev: 1, leave: true })
      sys.send(h, { type: 'GO', key: 'e', rev: 1 })
      gates.get('a:2')!.resolve('a:2')
      await flushTurns()
      strictEqual(defects.length, 1)
      deepStrictEqual(started, ['a:1', 'c:1', 'a:2', 'd:1'])

      // When d:1's `done` transitions to `off`, `e:1` MUST NOT start!
      gates.get('d:1')!.resolve('d:1')
      await rest()
      strictEqual(sys.read(h).at, 'off')
      deepStrictEqual(started, ['a:1', 'c:1', 'a:2', 'd:1'])
      deepStrictEqual({ ...sys.read(h).pending.job }, {})
    },
  ],
  [
    'restarting or cancelling a queued calls.each entry splices it out without ever invoking work',
    async () => {
      const started: string[] = []
      const gates = new Map<string, Deferred<string>>()

      const def = state<
        { data: { done: string[] }; calls: { job: { each: { rev: number } } } },
        { type: 'GO'; key: string; rev: number } | { type: 'CANCEL'; key: string }
      >()({
        data: { done: [] },
        calls: ({ each }) => ({
          job: each({
            whenPending: 'restart',
            concurrency: 1,
            args: (key, input) => ({ tag: `${key}:${input.rev}` }),
            work: ({ tag }) => {
              started.push(tag)
              const g = deferred<string>()
              gates.set(tag, g)
              return g.promise
            },
            done: (outcome, { data }) => (outcome.ok ? { data: { done: [...data.done, outcome.value] } } : undefined),
          }),
        }),
        on: {
          GO: ({ key, rev }, { call }) => {
            call('job', key, { rev })
          },
          CANCEL: ({ key }, { cancel }) => {
            cancel('job', key)
          },
        },
      })

      const sys = system({ side: 'backend' })
      const h = sys.start('svc', def)

      // a:1 active; b:1 and c:1 queued in FIFO order.
      sys.send(h, { type: 'GO', key: 'a', rev: 1 })
      sys.send(h, { type: 'GO', key: 'b', rev: 1 })
      sys.send(h, { type: 'GO', key: 'c', rev: 1 })
      deepStrictEqual(started, ['a:1'])

      // Restart queued b:1 -> b:1 is spliced out without starting, b:2 is queued behind c:1.
      sys.send(h, { type: 'GO', key: 'b', rev: 2 })
      deepStrictEqual(started, ['a:1'])
      deepStrictEqual({ ...sys.read(h).pending.job }, { a: true, b: true, c: true })

      // Finishing a:1 starts c:1 next (FIFO), then finishing c:1 starts b:2 (b:1 never ran).
      gates.get('a:1')!.resolve('a:1')
      await flushTurns()
      deepStrictEqual(started, ['a:1', 'c:1'])

      gates.get('c:1')!.resolve('c:1')
      await flushTurns()
      deepStrictEqual(started, ['a:1', 'c:1', 'b:2'])

      // Queue d:1 and e:1 behind active b:2, then cancel the first queued entry (d).
      sys.send(h, { type: 'GO', key: 'd', rev: 1 })
      sys.send(h, { type: 'GO', key: 'e', rev: 1 })
      sys.send(h, { type: 'CANCEL', key: 'd' })
      gates.get('b:2')!.resolve('b:2')
      await flushTurns()
      deepStrictEqual(started, ['a:1', 'c:1', 'b:2', 'e:1'])

      gates.get('e:1')!.resolve('e:1')
      await rest()
      deepStrictEqual(sys.read(h).data.done, ['a:1', 'c:1', 'b:2', 'e:1'])
      deepStrictEqual({ ...sys.read(h).pending.job }, {})
    },
  ],
  [
    'concurrency on loads.each caps active loads, handles key removal, from changes without stale starts, and state exit',
    async () => {
      let active = 0
      let maxActive = 0
      const started: string[] = []
      const aborted: string[] = []
      const gates = new Map<string, Deferred<string>>()

      const def = state<
        {
          data: { ids: string[]; gen: number; loaded: Record<string, string> }
          states: { on: {}; off: {} }
        },
        { type: 'SET_IDS'; ids: string[] } | { type: 'BUMP' } | { type: 'OFF' }
      >()({
        data: { ids: ['a', 'b', 'c', 'd', 'e'], gen: 1, loaded: {} },
        initial: 'on',
        states: {
          on: {
            loads: (load) => ({
              item: load({
                each: 'ids',
                from: ['gen'],
                concurrency: 2,
                args: (key, { gen }) => ({ tag: `${key}@${gen}` }),
                work: ({ tag }, { signal }) => {
                  active++
                  maxActive = Math.max(maxActive, active)
                  started.push(tag)
                  const g = deferred<string>()
                  gates.set(tag, g)
                  let finished = false
                  const finish = (): void => {
                    if (!finished) {
                      finished = true
                      active--
                    }
                  }
                  signal.addEventListener('abort', () => {
                    finish()
                    aborted.push(tag)
                  })
                  return g.promise.then((val) => {
                    finish()
                    return val
                  })
                },
                done: (outcome, { data, key }) =>
                  outcome.ok ? { data: { loaded: { ...data.loaded, [key]: outcome.value } } } : undefined,
              }),
            }),
            on: {
              SET_IDS: ({ ids }) => ({ data: { ids } }),
              BUMP: (_, { data }) => ({ data: { gen: data.gen + 1 } }),
              OFF: () => ({ at: 'off' }),
            },
          },
          off: {},
        },
      })

      const sys = system({ side: 'backend' })
      const h = sys.start('loader', def)
      deepStrictEqual(started, ['a@1', 'b@1'])
      strictEqual(maxActive, 2)

      // Remove active 'a' and queued 'c' together: 'c@1' must NOT transiently start; 'd@1' takes the freed slot!
      sys.send(h, { type: 'SET_IDS', ids: ['b', 'd', 'e'] })
      deepStrictEqual(aborted, ['a@1'])
      deepStrictEqual(started, ['a@1', 'b@1', 'd@1'])
      strictEqual(active, 2)

      // Bumping `gen` stops active b@1 & d@1 and replaces queued e@1 WITHOUT starting e@1!
      sys.send(h, { type: 'BUMP' })
      deepStrictEqual(aborted, ['a@1', 'b@1', 'd@1'])
      deepStrictEqual(started, ['a@1', 'b@1', 'd@1', 'b@2', 'd@2'])
      strictEqual(active, 2)

      // Finishing b@2 promotes queued e@2.
      gates.get('b@2')!.resolve('B2')
      await flushTurns()
      deepStrictEqual(started, ['a@1', 'b@1', 'd@1', 'b@2', 'd@2', 'e@2'])
      strictEqual(maxActive, 2)

      // Leaving `on` aborts remaining active d@2 & e@2 cleanly.
      sys.send(h, { type: 'OFF' })
      await rest()
      strictEqual(active, 0)
      deepStrictEqual(sys.read(h).data.loaded, { b: 'B2' })
    },
  ],
  [
    'start-time validation refuses invalid whenPending and concurrency values',
    () => {
      const sys = system({ side: 'backend' })
      throws(
        () =>
          sys.start(
            'badWhenPending',
            state<{ calls: { go: 'single' } }>()({
              calls: ({ single }) => ({
                go: single({
                  whenPending: 'queue' as unknown as 'ignore',
                  work: () => 'ok',
                  done: () => {},
                }),
              }),
            }),
          ),
        /whenPending 'queue': it is 'ignore' or 'restart'/,
      )
      throws(
        () =>
          sys.start(
            'manyWhenPending',
            state<{ calls: { go: 'many' } }>()({
              calls: ({ many }) => ({
                go: many({
                  ...({ whenPending: 'restart' } as object),
                  work: () => 'ok',
                  done: () => {},
                }),
              }),
            }),
          ),
        /only single and each calls take whenPending/,
      )
      throws(
        () =>
          sys.start(
            'singleConcurrency',
            state<{ calls: { go: 'single' } }>()({
              calls: ({ single }) => ({
                go: single({
                  ...({ concurrency: 2 } as object),
                  work: () => 'ok',
                  done: () => {},
                }),
              }),
            }),
          ),
        /only each and many calls take concurrency/,
      )
      for (const bad of [0, -1, 1.5, Number.NaN, Infinity, Number.MAX_SAFE_INTEGER + 1, '2' as unknown as number]) {
        throws(
          () =>
            sys.start(
              `badCall-${String(bad)}`,
              state<{ calls: { go: 'many' } }>()({
                calls: ({ many }) => ({
                  go: many({
                    concurrency: bad,
                    work: () => 'ok',
                    done: () => {},
                  }),
                }),
              }),
            ),
          /concurrency .*: it must be a whole number of at least 1/,
        )
        throws(
          () =>
            sys.start(
              `badLoad-${String(bad)}`,
              state<{ data: { ids: string[] } }>()({
                data: { ids: [] },
                loads: (load) => ({
                  go: load({
                    each: 'ids',
                    concurrency: bad,
                    work: () => 'ok',
                    done: () => {},
                  }),
                }),
              }),
            ),
          /loads go with concurrency .*: it must be a whole number of at least 1/,
        )
      }
      throws(
        () =>
          sys.start(
            'singleLoadConcurrency',
            state<{ data: { x: number } }>()({
              data: { x: 0 },
              loads: (load) => ({
                go: load({
                  ...({ concurrency: 2 } as object),
                  work: () => 'ok',
                  done: () => {},
                }),
              }),
            }),
          ),
        /loads go with concurrency without each: only each loads take concurrency/,
      )
      throws(
        () =>
          sys.start(
            'nestedSingleLoadConcurrency',
            state<{ data: { x: number }; states: { sub: {} } }>()({
              data: { x: 0 },
              initial: 'sub',
              states: {
                sub: {
                  loads: (load) => ({
                    go: load({
                      ...({ concurrency: 2 } as object),
                      work: () => 'ok',
                      done: () => {},
                    }),
                  }),
                },
              },
            }),
          ),
        /loads go at sub with concurrency without each: only each loads take concurrency/,
      )
    },
  ],
  [
    'DPOR explore verifies concurrency cap and whenPending: restart hold under every ordering',
    async () => {
      type SvcAsks = { WORK: { args: { id: number }; answer: number } }
      const net = forNet<{ systems: { svc: { events: never; asks: SvcAsks } }; surfaces: {}; views: {} }>()
      await explore((schedule) => {
        let active = 0
        let maxActive = 0
        const svc = net<{}, never, SvcAsks>()({
          answers: {
            WORK: ({ id }, { signal }) => {
              active++
              maxActive = Math.max(maxActive, active)
              return new Promise<number>((resolve, reject) => {
                const lane = { label: `work ${id}` }
                signal.addEventListener('abort', () => {
                  active--
                  reject(new Error('aborted'))
                })
                schedule.later(lane, () => {
                  if (signal.aborted) return
                  active--
                  resolve(id)
                })
              })
            },
          },
        })
        const app = net<
          {
            data: { results: number[]; latest: number | null }
            calls: { burst: { many: { id: number } }; save: { single: { id: number } } }
          },
          { type: 'BURST'; id: number } | { type: 'SAVE'; id: number }
        >()({
          data: { results: [], latest: null },
          calls: ({ many, single }) => ({
            burst: many('svc', 'WORK', {
              concurrency: 2,
              done: (outcome, { data }) =>
                outcome.ok ? { data: { results: [...data.results, outcome.value] } } : undefined,
            }),
            save: single('svc', 'WORK', {
              whenPending: 'restart',
              done: (outcome) => (outcome.ok ? { data: { latest: outcome.value } } : undefined),
            }),
          }),
          on: {
            BURST: ({ id }, { call }) => {
              call('burst', { id })
            },
            SAVE: ({ id }, { call }) => {
              call('save', { id })
            },
          },
        })
        const sys = system({ side: 'backend', ...onSchedule(schedule, 'backend') })
        sys.start('svc', svc)
        const h = sys.start('app', app)
        schedule.does(
          'burst',
          ['b1', () => sys.send(h, { type: 'BURST', id: 1 })],
          ['b2', () => sys.send(h, { type: 'BURST', id: 2 })],
          ['b3', () => sys.send(h, { type: 'BURST', id: 3 })],
        )
        schedule.does(
          'saves',
          ['s1', () => sys.send(h, { type: 'SAVE', id: 10 })],
          ['s2', () => sys.send(h, { type: 'SAVE', id: 20 })],
        )
        return () => {
          strictEqual(active, 0)
          // At most 2 `burst` + 1 `save` active simultaneously = 3 total.
          strictEqual(maxActive <= 3, true)
          deepStrictEqual([...sys.read(h).data.results].sort(), [1, 2, 3])
          strictEqual(sys.read(h).data.latest, 20)
          strictEqual(sys.read(h).pending.burst, 0)
          strictEqual(sys.read(h).pending.save, false)
        }
      })
    },
  ],
  [
    'deferred slot draining prevents transient starts across same-step fail-fast cancel, parent report stop, loads.each update, done restart, and sequential cancels',
    async () => {
      // 1. done calls cancel('job') (fail-fast) AND sequential cancels cancel('job', 'a'); cancel('job', 'b') never start queued b.
      const started1: string[] = []
      const gates1 = new Map<string, Deferred<string>>()
      const inspector1 = createInspector()
      const runner1 = state<
        { calls: { job: { each: { failFast?: boolean; restartB?: boolean; rev?: string } } } },
        { type: 'GO'; key: string; failFast?: boolean; restartB?: boolean; rev?: string } | { type: 'CANCEL_AB' }
      >()({
        calls: ({ each }) => ({
          job: each({
            whenPending: 'restart',
            concurrency: 1,
            args: (key, input) => ({ tag: `${key}:${input.rev ?? '1'}`, ...input }),
            work: ({ tag }) => {
              started1.push(tag)
              const g = deferred<string>()
              gates1.set(tag, g)
              return g.promise
            },
            done: (_outcome, { input, cancel, call }) => {
              if (input.failFast) cancel('job')
              if (input.restartB) call('job', 'b', { rev: 'r' })
            },
          }),
        }),
        on: {
          GO: ({ key, failFast, restartB, rev }, { call }) => {
            call('job', key, { failFast, restartB, rev })
          },
          CANCEL_AB: (_, { cancel }) => {
            cancel('job', 'a')
            cancel('job', 'b')
          },
        },
      })
      const sys1 = system({ side: 'backend', ...inspector1.hooks('backend') })
      const h1 = sys1.start('r1', runner1)

      // 1a. Fail-fast cancel inside done: queued b NEVER starts and emits zero work/cancelled logs.
      sys1.send(h1, { type: 'GO', key: 'a', failFast: true })
      sys1.send(h1, { type: 'GO', key: 'b' })
      strictEqual(sys1.idle(), false)
      gates1.get('a:1')!.resolve('ok')
      await rest()
      strictEqual(sys1.idle(), true)
      deepStrictEqual(started1, ['a:1'])
      strictEqual(inspector1.steps.flatMap((s) => s.log.sent).filter((s) => s.kind === 'cancelled').length, 0)

      // 1b. done restarting queued b with updated input: stale b:1 NEVER starts; fresh b:r starts directly.
      started1.length = 0
      sys1.send(h1, { type: 'GO', key: 'a', restartB: true })
      sys1.send(h1, { type: 'GO', key: 'b' })
      gates1.get('a:1')!.resolve('ok')
      await flushTurns()
      deepStrictEqual(started1, ['a:1', 'b:r'])
      gates1.get('b:r')!.resolve('ok')
      await rest()

      // 1c. Two sequential cancels in one handler (cancel a, cancel b) skip b and promote c directly.
      started1.length = 0
      sys1.send(h1, { type: 'GO', key: 'a' })
      sys1.send(h1, { type: 'GO', key: 'b' })
      sys1.send(h1, { type: 'GO', key: 'c' })
      sys1.send(h1, { type: 'CANCEL_AB' })
      deepStrictEqual(started1, ['a:1', 'c:1'])
      gates1.get('c:1')!.resolve('ok')
      await rest()

      // 2. Child's done calling report({ type: 'STOP_ME' }) stops child before queued b's local ask can execute answers[Q].
      const askedByChild: string[] = []
      type SvcNet = {
        systems: { svc: { events: never; asks: { DO: { args: { key: string }; answer: string } } } }
        surfaces: {}
        views: {}
      }
      const sNet = forNet<SvcNet>()
      const svcGates = new Map<string, Deferred<string>>()
      const svcDef = sNet<{}, never, SvcNet['systems']['svc']['asks']>()({
        answers: {
          DO: ({ key }) => {
            askedByChild.push(key)
            const g = deferred<string>()
            svcGates.set(key, g)
            return g.promise
          },
        },
      })
      const childDef = sNet<{ calls: { job: 'each' }; reports: { type: 'STOP_ME' } }, { type: 'GO'; key: string }>()({
        calls: ({ each }) => ({
          job: each('svc', 'DO', {
            concurrency: 1,
            args: (key) => ({ key }),
            done: (_outcome, { report }) => {
              report({ type: 'STOP_ME' })
            },
          }),
        }),
        on: {
          GO: ({ key }, { call }) => {
            call('job', key)
          },
        },
      })
      const parentDef = sNet<{ states: { on: { starts: { kid: typeof childDef } }; off: {} } }, { type: 'STOP_ME' }>()({
        initial: 'on',
        states: {
          on: {
            starts: () => ({ kid: childDef }),
            on: { STOP_ME: () => ({ at: 'off' }) },
          },
          off: {},
        },
      })
      const sys2 = system({ side: 'backend' })
      sys2.start('svc', svcDef)
      const ph = sys2.start('parent', parentDef)
      const kh = sys2.child(ph, 'kid')
      sys2.send(kh, { type: 'GO', key: 'a' })
      sys2.send(kh, { type: 'GO', key: 'b' })
      deepStrictEqual(askedByChild, ['a'])
      svcGates.get('a')!.resolve('done')
      await rest()
      strictEqual(sys2.read(ph).at, 'off')
      deepStrictEqual(askedByChild, ['a'])

      // 3. loads.each done updating `ids` removes queued b before it ever starts, and `every` polling + `args` returning null work under concurrency: 1.
      const loadStarts: string[] = []
      const loadGates = new Map<string, Deferred<string>>()
      const clock = manualClock()
      const loadDef = state<
        { data: { ids: string[]; skipB: boolean; polls: number }; states: { on: {}; off: {} } },
        { type: 'SKIP_B' } | { type: 'OFF' }
      >()({
        data: { ids: ['a', 'b', 'c'], skipB: false, polls: 0 },
        initial: 'on',
        states: {
          on: {
            loads: (load) => ({
              item: load({
                each: 'ids',
                from: ['skipB'],
                every: 50,
                concurrency: 1,
                args: (key, { skipB }) => (skipB && key === 'b' ? null : { key }),
                work: ({ key }) => {
                  loadStarts.push(key)
                  const g = deferred<string>()
                  loadGates.set(`${key}#${loadStarts.length}`, g)
                  return g.promise
                },
                done: (outcome, { key, data }) => {
                  if (outcome.ok && key === 'a' && data.polls === 0) {
                    return { data: { ids: ['a', 'c'], polls: 1 } }
                  }
                  return outcome.ok ? { data: { polls: data.polls + 1 } } : undefined
                },
              }),
            }),
            on: {
              SKIP_B: () => ({ data: { ids: ['a', 'b', 'c'], skipB: true } }),
              OFF: () => ({ at: 'off' }),
            },
          },
          off: {},
        },
      })
      const sys3 = system({ side: 'backend', clock })
      const lh3 = sys3.start('ld', loadDef)
      deepStrictEqual(loadStarts, ['a'])
      // When a finishes, its done removes 'b' from ids -> 'b' MUST NOT start; 'c' starts directly!
      loadGates.get('a#1')!.resolve('a')
      await flushTurns()
      deepStrictEqual(loadStarts, ['a', 'c'])
      // Finish c -> advance poll timer -> a polls again under concurrency: 1.
      loadGates.get('c#2')!.resolve('c')
      await rest()
      clock.advance(50)
      deepStrictEqual(loadStarts, ['a', 'c', 'a'])
      // Update ids=['a','b','c'] with skipB=true: b's args returns null (no slot leaked) and leaving while c is queued clears cleanly.
      sys3.send(lh3, { type: 'SKIP_B' })
      sys3.send(lh3, { type: 'OFF' })
      await rest()
      strictEqual(sys3.read(lh3).at, 'off')
      strictEqual(sys3.idle(), true)
    },
  ],
  [
    'covers duplicate queued ignore, bulk each cancel, stale progress on restart, subscriber silence on true->true restart, resolveFor rollback, and non-string/substate validation',
    async () => {
      // 1. Duplicate call on an already-queued key under whenPending: 'ignore' is ignored, and bulk cancel('job') clears active + queued.
      const started: string[] = []
      const gates = new Map<string, Deferred<string>>()
      const ignDef = state<
        { calls: { job: { each: { v: number } } } },
        { type: 'GO'; key: string; v: number } | { type: 'CANCEL_ALL' }
      >()({
        calls: ({ each }) => ({
          job: each({
            whenPending: 'ignore',
            concurrency: 1,
            args: (key, input) => ({ tag: `${key}:${input.v}` }),
            work: ({ tag }) => {
              started.push(tag)
              const g = deferred<string>()
              gates.set(tag, g)
              return g.promise
            },
            done: () => {},
          }),
        }),
        on: {
          GO: ({ key, v }, { call }) => {
            call('job', key, { v })
          },
          CANCEL_ALL: (_, { cancel }) => {
            cancel('job')
          },
        },
      })
      const sys1 = system({ side: 'backend' })
      const h1 = sys1.start('ign', ignDef)
      sys1.send(h1, { type: 'GO', key: 'a', v: 1 })
      sys1.send(h1, { type: 'GO', key: 'b', v: 1 })
      sys1.send(h1, { type: 'GO', key: 'b', v: 2 }) // ignored while queued
      gates.get('a:1')!.resolve('a')
      await flushTurns()
      deepStrictEqual(started, ['a:1', 'b:1'])
      sys1.send(h1, { type: 'GO', key: 'c', v: 1 })
      sys1.send(h1, { type: 'CANCEL_ALL' })
      await rest()
      deepStrictEqual(started, ['a:1', 'b:1'])
      strictEqual(sys1.idle(), true)

      // 2. Stale progress on whenPending: 'restart' is dropped, and subscriber sees no spurious pending change on true -> true restart.
      let emit1!: (u: string) => void
      let emit2!: (u: string) => void
      let res2!: (v: string) => void
      let count = 0
      const seenProg: string[] = []
      let subPendingChanges = 0
      const frames: Array<() => void> = []
      const progDef = state<{ calls: { save: 'single' } }, { type: 'SAVE' }>()({
        calls: ({ single }) => ({
          save: single({
            whenPending: 'restart',
            progress: (updates: readonly string[]) => {
              seenProg.push(...updates)
            },
            work: (_args, { progress }) =>
              new Promise<string>((resolve) => {
                count++
                if (count === 1) emit1 = progress
                else {
                  emit2 = progress
                  res2 = resolve
                }
              }),
            done: () => {},
          }),
        }),
        on: {
          SAVE: (_, { call }) => {
            call('save')
          },
        },
      })
      const sys2 = system({ side: 'backend', frame: (r) => frames.push(r) })
      const h2 = sys2.start('prog', progDef)
      sys2.subscribe((_refs, _fields, places) => {
        if (places.prog?.pending) subPendingChanges++
      })
      sys2.send(h2, { type: 'SAVE' })
      strictEqual(subPendingChanges, 1)
      sys2.send(h2, { type: 'SAVE' })
      // true -> true restart must NOT fire a spurious pending-changed notification.
      strictEqual(subPendingChanges, 1)
      emit1('stale')
      emit2('fresh')
      while (frames.length) frames.shift()!()
      deepStrictEqual(seenProg, ['fresh'])
      res2('ok')
      await rest()

      // 3. resolveFor failure on restartable call does not leave pending true or poison later calls.
      type RNet = {
        systems: { target: { events: never; asks: { RUN: { args: {}; answer: string } } } }
        surfaces: {}
        views: {}
      }
      let failResolve = true
      const rNet = forNet<RNet>((name) => {
        if (failResolve) throw new Error('resolve boom')
        return name
      })
      const firstGate = deferred<string>()
      const targetDef = rNet<{}, never, RNet['systems']['target']['asks']>()({
        answers: { RUN: () => firstGate.promise },
      })
      const callerDef = rNet<{ data: { done: string[] }; calls: { run: 'single' } }, { type: 'GO' }>()({
        data: { done: [] },
        calls: ({ single }) => ({
          run: single('target', 'RUN', {
            whenPending: 'restart',
            done: (outcome, { data }) => (outcome.ok ? { data: { done: [...data.done, outcome.value] } } : undefined),
          }),
        }),
        on: {
          GO: (_, { call }) => {
            call('run')
          },
        },
      })
      const rDefects: string[] = []
      const sys3 = system({ side: 'backend', onDefect: (d) => rDefects.push(d.message) })
      sys3.start('target', targetDef)
      const h3 = sys3.start('caller', callerDef)
      sys3.send(h3, { type: 'GO' })
      strictEqual(sys3.read(h3).pending.run, false)
      strictEqual(rDefects.length, 1)
      failResolve = false
      sys3.send(h3, { type: 'GO' })
      strictEqual(sys3.read(h3).pending.run, true)
      firstGate.resolve('kept')
      await rest()
      deepStrictEqual(sys3.read(h3).data.done, ['kept'])

      // 4. Start-time validation: non-string whenPending AND nested substate load concurrency error message.
      const sys4 = system({ side: 'backend' })
      throws(
        () =>
          sys4.start(
            'badNonStr',
            state<{ calls: { c: 'single' } }>()({
              calls: ({ single }) => ({
                c: single({ whenPending: 123 as never, work: () => 'ok', done: () => {} }),
              }),
            }),
          ),
        /whenPending 123: it is 'ignore' or 'restart'/,
      )
      throws(
        () =>
          sys4.start(
            'badNestedLoad',
            state<{ data: { ids: string[] }; states: { sub: {} } }>()({
              data: { ids: [] },
              initial: 'sub',
              states: {
                sub: {
                  loads: (load) => ({
                    item: load({ each: 'ids', concurrency: 0, work: () => 'ok', done: () => {} }),
                  }),
                },
              },
            }),
          ),
        /loads item at sub with concurrency 0/,
      )

      // 5. Removing an already-settled capped `loads.each` key does not double-decrement `pool.active` or breach the cap.
      const startedLoads: string[] = []
      const loadGates = new Map<string, ReturnType<typeof deferred<string>>>()
      const loadDef = state<{ data: { ids: string[] } }, { type: 'SET'; ids: string[] }>()({
        data: { ids: ['a', 'b', 'c'] },
        loads: (load) => ({
          item: load({
            each: 'ids',
            concurrency: 1,
            args: (id) => ({ id }),
            work: ({ id }) => {
              startedLoads.push(id)
              const g = deferred<string>()
              loadGates.set(id, g)
              return g.promise
            },
            done: () => {},
          }),
        }),
        on: {
          SET: ({ ids }) => ({ data: { ids } }),
        },
      })
      const sys5 = system({ side: 'backend' })
      const h5 = sys5.start('settledRemove', loadDef)
      deepStrictEqual(startedLoads, ['a'])
      // Settle 'a': releases its slot, starting 'b' while 'c' stays queued; 'a' remains cached in `at.awaiting`.
      loadGates.get('a')!.resolve('ok')
      await flushTurns()
      deepStrictEqual(startedLoads, ['a', 'b'])
      // Now remove settled 'a' while 'b' is active and 'c' is queued: must NOT start 'c' while 'b' still holds the slot.
      sys5.send(h5, { type: 'SET', ids: ['b', 'c'] })
      deepStrictEqual(startedLoads, ['a', 'b'])
      // Completing 'b' starts 'c'.
      loadGates.get('b')!.resolve('ok')
      await flushTurns()
      deepStrictEqual(startedLoads, ['a', 'b', 'c'])
      loadGates.get('c')!.resolve('ok')
      await rest()

      // 6. Pool-key isolation: two capped loads (`shared`, `otherLoad`) and two capped calls (`shared`, `otherCall`) on one state each get an independent concurrency pool.
      const poolActive: string[] = []
      const poolGates = new Map<string, ReturnType<typeof deferred<string>>>()
      const poolDef = state<
        { data: { ids: string[] }; calls: { shared: 'many'; otherCall: 'many' } },
        { type: 'FIRE' }
      >()({
        data: { ids: ['1', '2'] },
        loads: (load) => ({
          shared: load({
            each: 'ids',
            concurrency: 1,
            args: (id) => ({ id }),
            work: ({ id }) => {
              const k = `load:shared:${id}`
              poolActive.push(k)
              const g = deferred<string>()
              poolGates.set(k, g)
              return g.promise
            },
            done: () => {},
          }),
          otherLoad: load({
            each: 'ids',
            concurrency: 1,
            args: (id) => ({ id }),
            work: ({ id }) => {
              const k = `load:other:${id}`
              poolActive.push(k)
              const g = deferred<string>()
              poolGates.set(k, g)
              return g.promise
            },
            done: () => {},
          }),
        }),
        calls: ({ many }) => ({
          shared: many({
            concurrency: 1,
            work: () => {
              const k = `call:shared:${poolActive.filter((x) => x.startsWith('call:shared:')).length + 1}`
              poolActive.push(k)
              const g = deferred<string>()
              poolGates.set(k, g)
              return g.promise
            },
            done: () => {},
          }),
          otherCall: many({
            concurrency: 1,
            work: () => {
              const k = `call:other:${poolActive.filter((x) => x.startsWith('call:other:')).length + 1}`
              poolActive.push(k)
              const g = deferred<string>()
              poolGates.set(k, g)
              return g.promise
            },
            done: () => {},
          }),
        }),
        on: {
          FIRE: (_, { call }) => {
            call('shared')
            call('shared')
            call('otherCall')
            call('otherCall')
          },
        },
      })
      const sys6 = system({ side: 'backend' })
      const h6 = sys6.start('pools', poolDef)
      // Both capped loads start 1 key simultaneously (independent pools despite concurrency: 1).
      deepStrictEqual(poolActive, ['load:shared:1', 'load:other:1'])
      // Both capped calls start 1 call simultaneously alongside the active loads (even though `shared` shares the load's name).
      sys6.send(h6, { type: 'FIRE' })
      deepStrictEqual(poolActive, ['load:shared:1', 'load:other:1', 'call:shared:1', 'call:other:1'])
      sys6.stop(h6)

      // 7. RUNAWAY halt still drains dirtyPools for already-committed capped calls (no stranded pending / leaked pool).
      let runawayStarted = 0
      const runawayGate = deferred<string>()
      const runawayDef = state<
        { data: { n: number }; calls: { job: 'many' }; internal: { type: 'SPIN' } },
        { type: 'LOOP' } | { type: 'NOOP' }
      >()({
        data: { n: 0 },
        calls: ({ many }) => ({
          job: many({
            concurrency: 1,
            work: () => {
              runawayStarted++
              return runawayGate.promise
            },
            done: () => {},
          }),
        }),
        on: {
          LOOP: (_, { call, raise }) => {
            call('job')
            raise({ type: 'SPIN' })
          },
          NOOP: () => {},
        },
        internal: {
          SPIN: (_, { raise }) => {
            raise({ type: 'SPIN' })
          },
        },
      })
      const runawayDefects: string[] = []
      const sys7 = system({ side: 'backend', onDefect: (d) => runawayDefects.push(d.message) })
      const h7 = sys7.start('runaway', runawayDef)
      sys7.send(h7, { type: 'LOOP' })
      strictEqual(runawayDefects.length, 1)
      strictEqual(sys7.read(h7).pending.job, 1)
      strictEqual(runawayStarted, 1)
      runawayGate.resolve('done')
      await rest()
      strictEqual(sys7.read(h7).pending.job, 0)

      // 8. Inner host.transact throw after `call` populates dirtyPools clears dirtyPools via clearScratch() (no leak to next step).
      let throwInnerTx = false
      let txStarted = 0
      const txSys = system({
        side: 'backend',
        transact: (fn) => {
          const out = fn()
          if (throwInnerTx) {
            throwInnerTx = false
            throw new Error('inner tx crash')
          }
          return out
        },
      })
      const txDef = state<
        { calls: { job: 'many' }; internal: { type: 'SECOND' } },
        { type: 'CRASH' } | { type: 'NOOP' }
      >()({
        calls: ({ many }) => ({
          job: many({
            concurrency: 1,
            work: () => {
              txStarted++
              return 'ok'
            },
            done: () => {},
          }),
        }),
        on: {
          CRASH: (_, { call, raise }) => {
            call('job')
            raise({ type: 'SECOND' })
          },
          NOOP: () => {},
        },
        internal: {
          SECOND: () => {
            throwInnerTx = true
          },
        },
      })
      const h8 = txSys.start('txCrash', txDef)
      throws(() => txSys.send(h8, { type: 'CRASH' }), /inner tx crash/)
      strictEqual(txStarted, 0)
      txSys.send(h8, { type: 'NOOP' })
      strictEqual(txStarted, 0)
    },
  ],
])
