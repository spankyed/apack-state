// Write conflicts from another process: a unit's tracked reads (present keys, absent keys, and scanned ranges) are
// checked against commits by other processes at the unit's first write, and a refused unit stays poisoned for every
// later write and its commit. The kernel knows only `transact` and stops the system as `lost` on any conflict.
//
//   npx vitest run write-conflict
import { deepStrictEqual, ok, strictEqual, throws } from 'node:assert'
import { explore, sample, type Schedule } from '@apackdev/orderings'
import { answered, forNet, given, type StepLog } from '../src/index.ts'
import { reached, rest, run, system } from './checks.mts'
import { memory, WRITE_CONFLICT, type MemoryRows } from './store.mts'

type AuditNet = {
  systems: { svc: { events: SvcEvents; asks: SvcAsks } }
  surfaces: { ui: { events: { type: 'SAVED'; id: string } } }
  views: {}
  peers: { audit: { events: { type: 'WROTE'; id: string } } }
}
type SvcAsks = {
  RENAME: { args: { id: string; topic: string }; answer: { id: string }; progress: string }
  CATCH_NESTED: { args: { id: string; topic: string }; answer: { caught: boolean; laterRefused: boolean } }
  CREATE_ABSENT: { args: { id: string; topic: string }; answer: { id: string } }
  INSERT_SCANNED: { args: { from: string; to: string; id: string; topic: string }; answer: { count: number } }
  HOLD: { args: { id: string }; answer: string }
}
type SvcEvents = { type: 'START_RUN'; id: string; topic: string } | { type: 'PING' }

type SvcState = {
  data: { count: number; problem: string | null }
  states: {
    idle: {}
    updating: { data: { id: string; topic: string } }
    errored: {}
  }
}

const state = forNet<AuditNet>()

/** Repository commands: each is a unit of its own and joins the step's transaction when called inside one. */
const repo = (
  store: MemoryRows,
  hooks: { beforeRead?: () => void; between?: () => void; onRead?: (row: unknown) => void },
) => ({
  rename: (id: string, topic: string): void =>
    store.transact(() => {
      hooks.beforeRead?.()
      const row = store.get('thread', id)
      hooks.onRead?.(row)
      hooks.between?.()
      store.put('thread', id, { topic })
    }),
  createIfAbsent: (id: string, topic: string): void =>
    store.transact(() => {
      hooks.beforeRead?.()
      if (store.get('thread', id) !== undefined) return
      hooks.between?.()
      store.put('thread', id, { topic })
    }),
  insertAfterScan: (from: string, to: string, id: string, topic: string): number =>
    store.transact(() => {
      hooks.beforeRead?.()
      const existing = store.scan('thread', from, to)
      hooks.between?.()
      store.put('thread', id, { topic })
      return existing.length
    }),
})

interface HarnessOptions {
  readonly beforeRead?: () => void
  readonly between?: () => void
  readonly onRead?: (row: unknown) => void
  readonly later?: Schedule['later']
  readonly onFailedWrite?: (error: unknown) => void
  readonly hold?: () => Promise<string>
}

const makeHarness = (options: HarnessOptions = {}) => {
  const lane = { label: 'watch' }
  const store = memory(options.later ? (fn) => options.later!(lane, fn) : undefined)
  const logs: StepLog[] = []
  const audit: Array<{ type: 'WROTE'; id: string }> = []
  const broadcasts: Array<{ surface: string; event: unknown }> = []
  const defects: string[] = []
  const sys = system<AuditNet>({
    side: 'backend',
    transact: store.transact,
    log: (step) => logs.push(step),
    onDefect: (d) => defects.push(d.message),
  })
  sys.peer('audit', (event) => {
    audit.push(event)
  })
  sys.attach({
    tell: (to, event) => {
      broadcasts.push({ surface: to, event })
    },
    ask: () => () => {},
    follow: () => ({ stop: () => {} }),
  })
  const commands = repo(store, options)
  const def = state<SvcState, SvcEvents, SvcAsks>()({
    data: { count: 0, problem: null },
    initial: 'idle',
    on: {
      START_RUN: ({ id, topic }) => ({ at: 'updating', data: { id, topic } }),
      PING: (_, { data }) => ({ data: { count: data.count + 1 } }),
    },
    answers: {
      RENAME: ({ id, topic }, { data, progress, tell, broadcast }) => {
        progress(`renaming ${id}`)
        commands.rename(id, topic)
        tell({ peer: 'audit' }, { type: 'WROTE', id })
        broadcast('ui', { type: 'SAVED', id })
        return answered({ id }, { data: { count: data.count + 1 } })
      },
      CATCH_NESTED: ({ id, topic }, { data, tell, broadcast }) => {
        store.get('thread', id)
        options.between?.()
        let caught = false
        try {
          store.transact(() => {
            store.put('thread', id, { topic })
          })
        } catch (error) {
          caught = error instanceof Error && error.message === WRITE_CONFLICT
        }
        let laterRefused = false
        try {
          store.put('thread', `${id}-later`, { topic: 'after-catch' })
        } catch (error) {
          laterRefused = error instanceof Error && error.message === WRITE_CONFLICT
        }
        tell({ peer: 'audit' }, { type: 'WROTE', id })
        broadcast('ui', { type: 'SAVED', id })
        return answered({ caught, laterRefused }, { data: { count: data.count + 1 } })
      },
      CREATE_ABSENT: ({ id, topic }, { data, tell }) => {
        commands.createIfAbsent(id, topic)
        tell({ peer: 'audit' }, { type: 'WROTE', id })
        return answered({ id }, { data: { count: data.count + 1 } })
      },
      INSERT_SCANNED: ({ from, to, id, topic }, { data, tell }) => {
        const count = commands.insertAfterScan(from, to, id, topic)
        tell({ peer: 'audit' }, { type: 'WROTE', id })
        return answered({ count }, { data: { count: data.count + 1 } })
      },
      HOLD: async ({ id }) => (options.hold ? options.hold() : id),
    },
    states: {
      idle: {},
      updating: {
        data: { id: given, topic: given },
        run({ data, tell, broadcast }) {
          commands.rename(data.id, data.topic)
          tell({ peer: 'audit' }, { type: 'WROTE', id: data.id })
          broadcast('ui', { type: 'SAVED', id: data.id })
          return { at: 'idle' as const, data: { count: data.count + 1 } }
        },
        failed(error, { data, tell }) {
          try {
            store.put('thread', `${data.id}-fallback`, { topic: 'fallback' })
          } catch (writeError) {
            options.onFailedWrite?.(writeError)
          }
          tell({ peer: 'audit' }, { type: 'WROTE', id: `${data.id}-failed` })
          return { at: 'errored', data: { problem: error instanceof Error ? error.message : String(error) } }
        },
      },
      errored: {},
    },
  })
  const seed = (id: string, topic: string): void => {
    store.transact(() => {
      store.put('thread', id, { topic })
    })
  }
  const handle = sys.start('svc', def)
  return { store, sys, handle, logs, audit, broadcasts, defects, seed }
}

const assertStoppedWithOtherRow = async (
  h: ReturnType<typeof makeHarness>,
  id: string,
  expectedTopic: string,
): Promise<void> => {
  strictEqual(h.sys.read(h.handle), undefined)
  strictEqual(h.logs.at(-1)?.status, 'lost')
  deepStrictEqual(h.audit, [])
  deepStrictEqual(h.broadcasts, [])
  deepStrictEqual(h.store.get('thread', id), { topic: expectedTopic })
  const after = await h.sys.ask(h.handle, 'RENAME', { id, topic: 'after-stop' })
  ok(!after.ok && after.failure.kind === 'unavailable' && /stopped/.test(after.failure.message))
  strictEqual(h.store.writing, false)
}

await run(
  [
    [
      '1. conflict on a read row ends the step as lost and keeps the other process row',
      async () => {
        let inject: (() => void) | undefined
        const h = makeHarness({ between: () => inject?.() })
        h.seed('a', 'initial')
        inject = () => {
          h.store.otherProcess((w) => w.put('thread', 'a', { topic: 'from-other' }))
        }
        const heard: unknown[] = []
        const outcome = await h.sys.ask(h.handle, 'RENAME', { id: 'a', topic: 'from-step' }, (u) => heard.push(...u))
        ok(!outcome.ok && outcome.failure.kind === 'failed', JSON.stringify(outcome))
        deepStrictEqual(heard, [])
        await assertStoppedWithOtherRow(h, 'a', 'from-other')
      },
    ],
    [
      '1b. conflict when another process commits inside the unit before its first read',
      async () => {
        let inject: (() => void) | undefined
        const seen: unknown[] = []
        const h = makeHarness({
          beforeRead: () => inject?.(),
          onRead: (row) => seen.push(row),
        })
        h.seed('a', 'initial')
        inject = () => {
          h.store.otherProcess((w) => w.put('thread', 'a', { topic: 'from-other' }))
        }
        const heard: unknown[] = []
        const outcome = await h.sys.ask(h.handle, 'RENAME', { id: 'a', topic: 'from-step' }, (u) => heard.push(...u))
        ok(!outcome.ok && outcome.failure.kind === 'failed', JSON.stringify(outcome))
        deepStrictEqual(seen, [{ topic: 'initial' }])
        deepStrictEqual(heard, [])
        await assertStoppedWithOtherRow(h, 'a', 'from-other')
      },
    ],
    [
      '2a. conflict caught inside a nested transact still poisons the unit and ends the step as lost',
      async () => {
        let inject: (() => void) | undefined
        const h = makeHarness({ between: () => inject?.() })
        h.seed('a', 'initial')
        inject = () => {
          h.store.otherProcess((w) => w.put('thread', 'a', { topic: 'from-other' }))
        }
        const outcome = await h.sys.ask(h.handle, 'CATCH_NESTED', { id: 'a', topic: 'from-step' })
        ok(!outcome.ok && outcome.failure.kind === 'failed', JSON.stringify(outcome))
        strictEqual(h.store.get('thread', 'a-later'), undefined)
        await assertStoppedWithOtherRow(h, 'a', 'from-other')
      },
    ],
    [
      '2b. conflict inside a run that declares failed never commits failed and ends the step as lost',
      async () => {
        let inject: (() => void) | undefined
        const failedWrites: unknown[] = []
        const h = makeHarness({
          between: () => inject?.(),
          onFailedWrite: (e) => failedWrites.push(e),
        })
        h.seed('a', 'initial')
        const seenAt: Array<string | undefined> = []
        h.sys.subscribe(() => seenAt.push(h.sys.read(h.handle)?.at))
        inject = () => {
          h.store.otherProcess((w) => w.put('thread', 'a', { topic: 'from-other' }))
        }
        h.sys.send(h.handle, { type: 'START_RUN', id: 'a', topic: 'from-run' })
        await rest()
        strictEqual(failedWrites.length, 1)
        ok(failedWrites[0] instanceof Error && failedWrites[0].message === WRITE_CONFLICT)
        deepStrictEqual(seenAt, [undefined])
        strictEqual(h.store.get('thread', 'a-fallback'), undefined)
        await assertStoppedWithOtherRow(h, 'a', 'from-other')
      },
    ],
    [
      '3. no false positive: another process committing an unread row lets the step commit both rows',
      async () => {
        let inject: (() => void) | undefined
        const h = makeHarness({ between: () => inject?.() })
        h.seed('a', 'initial')
        inject = () => {
          h.store.otherProcess((w) => w.put('thread', 'unread', { topic: 'from-other' }))
        }
        const outcome = await h.sys.ask(h.handle, 'RENAME', { id: 'a', topic: 'from-step' })
        ok(outcome.ok, JSON.stringify(outcome))
        strictEqual(h.logs.at(-1)?.status, 'committed')
        deepStrictEqual(h.store.get('thread', 'a'), { topic: 'from-step' })
        deepStrictEqual(h.store.get('thread', 'unread'), { topic: 'from-other' })
        deepStrictEqual(h.audit, [{ type: 'WROTE', id: 'a' }])
        deepStrictEqual(h.broadcasts, [{ surface: 'ui', event: { type: 'SAVED', id: 'a' } }])
      },
    ],
    [
      '4a. conflict when the step read a key as absent and another process inserted it',
      async () => {
        let inject: (() => void) | undefined
        const h = makeHarness({ between: () => inject?.() })
        inject = () => {
          h.store.otherProcess((w) => w.put('thread', 'x', { topic: 'inserted-other' }))
        }
        const outcome = await h.sys.ask(h.handle, 'CREATE_ABSENT', { id: 'x', topic: 'from-step' })
        ok(!outcome.ok && outcome.failure.kind === 'failed', JSON.stringify(outcome))
        await assertStoppedWithOtherRow(h, 'x', 'inserted-other')
      },
    ],
    [
      '4b. conflict when the step scanned a range and another process inserted inside it',
      async () => {
        let inject: (() => void) | undefined
        const h = makeHarness({ between: () => inject?.() })
        h.seed('a', 'first')
        inject = () => {
          h.store.otherProcess((w) => w.put('thread', 'b', { topic: 'in-range' }))
        }
        const outcome = await h.sys.ask(h.handle, 'INSERT_SCANNED', {
          from: 'a',
          to: 'c',
          id: 'c',
          topic: 'from-step',
        })
        ok(!outcome.ok && outcome.failure.kind === 'failed', JSON.stringify(outcome))
        strictEqual(h.store.get('thread', 'c'), undefined)
        await assertStoppedWithOtherRow(h, 'b', 'in-range')
      },
    ],
    [
      '4c. inserting outside a scanned range does not conflict',
      async () => {
        let inject: (() => void) | undefined
        const h = makeHarness({ between: () => inject?.() })
        h.seed('a', 'first')
        inject = () => {
          h.store.otherProcess((w) => w.put('thread', 'z', { topic: 'out-of-range' }))
        }
        const outcome = await h.sys.ask(h.handle, 'INSERT_SCANNED', {
          from: 'a',
          to: 'c',
          id: 'c',
          topic: 'from-step',
        })
        ok(outcome.ok && outcome.value.count === 1, JSON.stringify(outcome))
        deepStrictEqual(h.store.get('thread', 'c'), { topic: 'from-step' })
        deepStrictEqual(h.store.get('thread', 'z'), { topic: 'out-of-range' })
      },
    ],
    [
      '6a. conflict in setupNow on start ends the start step as lost and stops the system',
      async () => {
        const store = memory()
        store.transact(() => store.put('thread', 'cfg', { topic: 'initial' }))
        const logs: StepLog[] = []
        const audit: unknown[] = []
        const sys = system<AuditNet>({ side: 'backend', transact: store.transact, log: (s) => logs.push(s) })
        sys.peer('audit', (e) => audit.push(e))
        const boot = state<{ data: { ready: boolean } }>()({
          data: { ready: false },
          setup({ tell }) {
            store.get('thread', 'cfg')
            store.otherProcess((w) => w.put('thread', 'cfg', { topic: 'from-other' }))
            tell({ peer: 'audit' }, { type: 'WROTE', id: 'cfg' })
            store.put('thread', 'cfg', { topic: 'from-setup' })
          },
        })
        const handle = sys.start('svc', boot)
        await rest()
        strictEqual(sys.read(handle), undefined)
        strictEqual(logs.at(-1)?.status, 'lost')
        deepStrictEqual(audit, [])
        deepStrictEqual(store.get('thread', 'cfg'), { topic: 'from-other' })
        throws(() => sys.start('second', state<{}>()({})), /stopped/)
      },
    ],
    [
      '6b. conflict in runNow on start never commits failed, ends as lost, and stops the system',
      async () => {
        const store = memory()
        store.transact(() => store.put('thread', 'cfg', { topic: 'initial' }))
        const logs: StepLog[] = []
        const seenAt: Array<string | undefined> = []
        const sys = system<AuditNet>({ side: 'backend', transact: store.transact, log: (s) => logs.push(s) })
        const boot = state<{ states: { boot: {}; errored: {} } }>()({
          initial: 'boot',
          states: {
            boot: {
              run() {
                store.get('thread', 'cfg')
                store.otherProcess((w) => w.put('thread', 'cfg', { topic: 'from-other' }))
                store.put('thread', 'cfg', { topic: 'from-run' })
              },
              failed: () => ({ at: 'errored' }),
            },
            errored: {},
          },
        })
        sys.subscribe(() => seenAt.push((sys.snapshot().svc as { at?: string } | undefined)?.at))
        const handle = sys.start('svc', boot)
        await rest()
        strictEqual(sys.read(handle), undefined)
        deepStrictEqual(seenAt, [undefined])
        strictEqual(logs.at(-1)?.status, 'lost')
        deepStrictEqual(store.get('thread', 'cfg'), { topic: 'from-other' })
        throws(() => sys.start('second', state<{}>()({})), /stopped/)
      },
    ],
    [
      '6c. conflict in cleanup work at stop ends the stop step as lost and stops sibling states too',
      async () => {
        const store = memory()
        store.transact(() => store.put('thread', 'a', { topic: 'initial' }))
        const logs: StepLog[] = []
        const sys = system<AuditNet>({ side: 'backend', transact: store.transact, log: (s) => logs.push(s) })
        const stopping = state<{}>()({
          setup({ onExit }) {
            onExit(() => {
              store.get('thread', 'a')
              store.otherProcess((w) => w.put('thread', 'a', { topic: 'from-other' }))
              store.put('thread', 'a', { topic: 'from-stop' })
            })
          },
        })
        const sibling = state<{}, never, Pick<SvcAsks, 'HOLD'>>()({
          answers: { HOLD: () => new Promise<string>(() => {}) },
        })
        const first = sys.start('first', stopping)
        const second = sys.start('second', sibling)
        const pendingAsk = sys.ask(second, 'HOLD', { id: 'h1' })
        sys.stop(first)
        const settled = await reached(pendingAsk)
        ok(!settled.ok && settled.failure.kind === 'abandoned', JSON.stringify(settled))
        strictEqual(sys.read(first), undefined)
        strictEqual(sys.read(second), undefined)
        strictEqual(logs.at(-1)?.status, 'lost')
        deepStrictEqual(store.get('thread', 'a'), { topic: 'from-other' })
        throws(() => sys.start('third', state<{}>()({})), /stopped/)
      },
    ],
  ],
  async (tally) => {
    const seenPositions = new Set<'before' | 'between' | 'after'>()
    await tally.every(
      '5a. every position of the other commit (before the step begins, between read and write, after commit)',
      () =>
        explore((schedule) => {
          let armed = false
          let committed = false
          let position: 'before' | 'between' | 'after' | undefined
          const commitOther = (at: 'before' | 'between' | 'after'): void => {
            committed = true
            position = at
            h.store.otherProcess((w) => w.put('thread', 'a', { topic: 'from-other' }))
          }
          const h = makeHarness({
            later: schedule.later,
            between: () => {
              if (armed && !committed) commitOther('between')
            },
          })
          h.seed('a', 'initial')
          let result: { ok: boolean; kind?: string } | undefined
          schedule.does('app', [
            'rename a',
            () => {
              void h.sys.ask(h.handle, 'RENAME', { id: 'a', topic: 'from-step' }).then((o) => {
                result = o.ok ? { ok: true } : { ok: false, kind: o.failure.kind }
              })
            },
          ])
          schedule.does(
            'other process',
            [
              'arm other write',
              () => {
                armed = true
              },
            ],
            [
              'other commits a',
              () => {
                if (!committed) commitOther(result ? 'after' : 'before')
              },
            ],
          )
          return () => {
            ok(position !== undefined && result !== undefined)
            seenPositions.add(position)
            if (position === 'between') {
              deepStrictEqual(result, { ok: false, kind: 'failed' })
              strictEqual(h.sys.read(h.handle), undefined)
              strictEqual(h.logs.at(-1)?.status, 'lost')
              deepStrictEqual(h.audit, [])
              deepStrictEqual(h.store.get('thread', 'a'), { topic: 'from-other' })
            } else {
              deepStrictEqual(result, { ok: true })
              strictEqual(h.sys.read(h.handle)?.data.count, 1)
              deepStrictEqual(h.audit, [{ type: 'WROTE', id: 'a' }])
              deepStrictEqual(h.store.get('thread', 'a'), {
                topic: position === 'before' ? 'from-step' : 'from-other',
              })
            }
          }
        }),
    )
    await tally.check('5a covered all three positions of the other commit', () => {
      deepStrictEqual([...seenPositions].sort(), ['after', 'before', 'between'])
    })

    const SEED = 20261204
    await tally.every(
      `5b. seeded interleaving with concurrent asks and other-process commits (seed ${SEED})`,
      async () => {
        const found = await sample(
          (schedule) => {
            let armed = false
            let otherDone = false
            let conflictDuring: 'rename' | 'create' | undefined
            const commitOther = (during?: 'rename' | 'create'): void => {
              otherDone = true
              conflictDuring = during
              h.store.otherProcess((w) => {
                w.put('thread', 'a', { topic: 'from-other' })
                w.put('thread', 'b', { topic: 'other-unread' })
              })
            }
            let currentOp: 'rename' | 'create' | undefined
            const h = makeHarness({
              later: schedule.later,
              between: () => {
                if (armed && !otherDone) commitOther(currentOp)
              },
            })
            h.seed('a', 'initial')
            let renameOutcome: { ok: boolean; kind?: string } | undefined
            let absentOutcome: { ok: boolean; kind?: string } | undefined
            schedule.does('window 1', [
              'rename a',
              () => {
                currentOp = 'rename'
                const pending = h.sys.ask(h.handle, 'RENAME', { id: 'a', topic: 'from-step' })
                currentOp = undefined
                void pending.then((o) => {
                  renameOutcome = o.ok ? { ok: true } : { ok: false, kind: o.failure.kind }
                })
              },
            ])
            schedule.does('window 2', [
              'create c',
              () => {
                currentOp = 'create'
                const pending = h.sys.ask(h.handle, 'CREATE_ABSENT', { id: 'c', topic: 'created-c' })
                currentOp = undefined
                void pending.then((o) => {
                  absentOutcome = o.ok ? { ok: true } : { ok: false, kind: o.failure.kind }
                })
              },
            ])
            schedule.does(
              'other process',
              [
                'arm other write',
                () => {
                  armed = true
                },
              ],
              [
                'other commits a and b',
                () => {
                  if (!otherDone) commitOther()
                },
              ],
            )
            return () => {
              ok(renameOutcome !== undefined && absentOutcome !== undefined)
              deepStrictEqual(h.store.get('thread', 'b'), { topic: 'other-unread' })
              if (conflictDuring === 'rename') {
                deepStrictEqual(renameOutcome, { ok: false, kind: 'failed' })
                strictEqual(h.sys.read(h.handle), undefined)
                deepStrictEqual(h.store.get('thread', 'a'), { topic: 'from-other' })
                ok(!h.audit.some((e) => e.id === 'a'))
              } else {
                deepStrictEqual(renameOutcome, { ok: true })
                deepStrictEqual(absentOutcome, { ok: true })
                deepStrictEqual(h.store.get('thread', 'c'), { topic: 'created-c' })
                strictEqual(h.sys.read(h.handle)?.data.count, 2)
              }
            }
          },
          { seed: SEED, runs: 200 },
        )
        if (found.failure) {
          throw new Error(`seed ${SEED}: ${String(found.failure.error)}`)
        }
        return found
      },
      'sampled',
    )
  },
)
