// The store conformance kit (`checkStore`) run against `sim/`'s store, `checks/real/sqlite-store.mjs`, negative
// broken stores, and the firing case for apack's wiring today (`transact` syncing later without a watermark).
//
//   node --test checks/package/store-conformance.test.mjs
import { deepStrictEqual as equal, ok, rejects } from 'node:assert'
import { test } from 'node:test'
import { everyOrder } from '@apackdev/orderings'
import { core } from '../../core/index.ts'
import { state } from '../../door/index.ts'
import { checkStore } from '../../package/testing.ts'
import { reference } from '../../reference/index.ts'
import { runtime } from '../../runtime/index.ts'
import { sim, simTransact } from '../../sim/index.ts'
import { sqliteStore } from '../real/sqlite-store.mjs'

/** A deterministic manual schedule that holds every queued task until explicitly flushed or dropped. */
const manualSchedule = () => {
  const queued = []
  return {
    queued,
    schedule: {
      later: (lane, run) => void queued.push({ lane, run }),
      clock: { now: () => 0, after: () => () => {} },
    },
  }
}

test('checkStore passes all 7 cases on sim store with watermark: true (0 skipped)', async () => {
  const results = await checkStore({
    create: () => {
      const { schedule } = manualSchedule()
      const s = sim(schedule, { watermark: true })
      return {
        store: s.store,
        put: s.store.put,
        get: s.store.get,
        sync: () => s.store.sync(),
        crash: () => s.store.crash().durable,
        crashBetweenHandlers: () => s.store.failNext({ kind: 'crash-between-handlers', after: 1 }),
        loseTail: () => s.store.loseTail(),
      }
    },
  })
  equal(results.length, 7)
  equal(
    results.filter((r) => r.status === 'skipped'),
    [],
    'all 7 cases ran and passed on sim watermark store',
  )
})

test('checkStore passes on sim store set to durable on return (watermark: false)', async () => {
  const results = await checkStore({
    create: () => {
      const { schedule } = manualSchedule()
      const s = sim(schedule, { watermark: false })
      return {
        store: s.store,
        put: s.store.put,
        get: s.store.get,
        crash: () => s.store.crash().durable,
        crashBetweenHandlers: () => s.store.failNext({ kind: 'crash-between-handlers', after: 1 }),
      }
    },
  })
  equal(results.length, 7)
  equal(
    results.filter((r) => r.status === 'passed').length,
    6,
    'all 6 non-tail-loss cases passed on durable-on-return sim store',
  )
  equal(
    results.filter((r) => r.status === 'skipped').map((r) => r.name),
    ['tail loss closes the system, writes no step on top of the lost commit, and lets nothing of the lost step leave'],
  )
})

test('checkStore runs all non-crash cases on real SQLite WAL store (sqlite-store.mjs)', async () => {
  const results = await checkStore({
    create: () => {
      const store = sqliteStore({ checkpointAfter: 2 })
      return {
        store,
        put: store.put,
        get: store.get,
        close: store.close,
      }
    },
  })
  equal(results.length, 7)
  equal(results.filter((r) => r.status === 'passed').length, 4, 'all 4 non-crash cases passed on real SQLite store')
  equal(results.filter((r) => r.status === 'skipped').length, 3, 'the 3 crash/tail-loss cases cleanly reported skipped')
})

// Firing case (Row 15): apack's wiring today (`system({ transact })` over a transact that syncs later without a
// watermark) MUST fail the crash check and name the output that left ahead of its rows.
test('firing case: checkStore fails on built-in store over simTransact syncing later without a watermark, and passes when durable on return', async () => {
  await rejects(
    () =>
      checkStore({
        create: () => {
          const { schedule } = manualSchedule()
          const t = simTransact(schedule)
          return {
            transact: t.transact,
            put: t.put,
            get: t.get,
            sync: t.sync,
            crash: () => t.crash().durable,
            crashBetweenHandlers: () => t.crashBetweenHandlers(1),
          }
        },
      }),
    (error) => {
      ok(error instanceof Error)
      ok(
        error.message.includes('SAVED(k2) left ahead of its rows') &&
          error.message.includes('k2 is missing after crash'),
        `expected firing message naming SAVED(k2) ahead of its rows, got: ${error.message}`,
      )
      return true
    },
  )

  // Contrast: the same wiring passes when simTransact is durable on return
  const passed = await checkStore({
    create: () => {
      const { schedule } = manualSchedule()
      const t = simTransact(schedule, { durableOnReturn: true })
      return {
        transact: t.transact,
        put: t.put,
        get: t.get,
        sync: t.sync,
        crash: () => t.crash().durable,
        crashBetweenHandlers: () => t.crashBetweenHandlers(1),
      }
    },
  })
  equal(
    passed.filter((r) => r.status === 'passed').length,
    5,
    'durable-on-return transact passes all 5 transact-applicable cases including both crash checks',
  )
})

for (const [name, kernel] of [
  ['the reference', reference],
  ['core', core],
]) {
  test(`${name}: exhaustive schedule crash check fires on runtime built-in store over simTransact syncing later, and passes when durable on return`, async () => {
    const run = (durableOnReturn) =>
      everyOrder((schedule) => {
        const s = sim(schedule)
        const t = simTransact(schedule, { durableOnReturn })
        const peerSent = []
        const sys = runtime(kernel)({
          clock: s.clock,
          calls: s.calls,
          transact: t.transact,
        })
        sys.peer('out', (event) => void peerSent.push(event))
        const h = sys.start(
          's',
          state()({
            data: { n: 0 },
            on: {
              PUT: (_e, { data, tell }) => {
                const n = data.n + 1
                t.put(`k${n}`, n)
                tell({ peer: 'out' }, { type: 'PUT', n })
                return { data: { n } }
              },
            },
          }),
        )
        schedule.does(
          'caller',
          ['put 1', () => void sys.send(h, { type: 'PUT' }).catch(() => {})],
          ['put 2', () => void sys.send(h, { type: 'PUT' }).catch(() => {})],
        )
        let sentBeforeCrash = []
        let recovered
        schedule.does('crash', [
          'crashes',
          () => {
            sentBeforeCrash = peerSent.slice()
            recovered = t.crash()
            sys.close()
          },
        ])
        return () => {
          ok(recovered !== undefined)
          for (const ev of sentBeforeCrash) {
            const key = `k${ev.n}`
            ok(
              recovered.rows.get(key) === ev.n,
              `output PUT(${ev.n}) left ahead of its row ${key} (recovered durable ${recovered.durable})`,
            )
          }
        }
      })

    await rejects(
      () => run(false),
      /output PUT\(\d+\) left ahead of its row k\d+/,
      'exhaustive schedule crash check must fail on lagging transact without a watermark',
    )
    const passed = await run(true)
    ok(passed >= 3, `durable-on-return simTransact passed all ${passed} orderings`)
  })
}

test('checkStore catches a store whose durable() or watch durable() goes backwards', async () => {
  // 1. store.durable() goes backwards on read
  await rejects(
    () =>
      checkStore({
        create: () => {
          const { schedule } = manualSchedule()
          const s = sim(schedule, { watermark: false })
          let reads = 0
          return {
            store: {
              ...s.store,
              durable: () => {
                reads += 1
                const cur = s.store.durable()
                return reads >= 4 ? 0 : cur
              },
            },
            put: s.store.put,
            get: s.store.get,
          }
        },
      }),
    /durable\(\) went back/,
  )

  // 2. watch durable(upTo) regresses
  await rejects(
    () =>
      checkStore({
        create: () => {
          const { schedule } = manualSchedule()
          const s = sim(schedule, { watermark: true })
          let told
          return {
            store: {
              ...s.store,
              watch: (t) => {
                told = t
                return s.store.watch(t)
              },
            },
            put: s.store.put,
            get: s.store.get,
            sync: () => {
              s.store.sync()
              if (s.store.durableCount() >= 2) told?.durable(1)
            },
          }
        },
      }),
    /watch durable\(1\) went back below 2/,
  )
})

test('checkStore catches broken nested rollback, broken mid-step crash, and broken tail loss', async () => {
  // 1. Broken nested handler rollback (does not undo handler 2 row)
  await rejects(
    () =>
      checkStore({
        create: () => {
          const rows = new Map()
          let commit = 0
          return {
            store: {
              watermark: false,
              step: (run) => {
                run((inner) => inner())
                commit += 1
                return { kind: 'committed', commit }
              },
              committed: () => commit,
              durable: () => commit,
              watch: () => () => {},
            },
            put: (k, v) => void rows.set(k, v),
            get: (k) => rows.get(k),
          }
        },
      }),
    /reverted.*roll back/,
  )

  // 2. Broken crashBetweenHandlers (leaves handler 1 row on disk)
  await rejects(
    () =>
      checkStore({
        create: () => {
          const { schedule } = manualSchedule()
          const s = sim(schedule, { watermark: true })
          return {
            store: s.store,
            put: s.store.put,
            get: s.store.get,
            sync: () => s.store.sync(),
            crashBetweenHandlers: () =>
              s.store.failNext({ kind: 'throw', when: 'after', error: new Error('mid-step leak') }),
          }
        },
      }),
    /handler 1 row h1 survived mid-step crash/,
  )

  // 3. Epoch-compare style loseTail (next step throws unknown without told.lost) passes checkStore
  const epochResults = await checkStore({
    create: () => {
      const { schedule } = manualSchedule()
      const s = sim(schedule, { watermark: true })
      let epochChanged = false
      return {
        store: {
          ...s.store,
          step: (run) => {
            if (epochChanged) throw new Error('epoch changed after recovery')
            return s.store.step(run)
          },
        },
        put: s.store.put,
        get: s.store.get,
        sync: () => s.store.sync(),
        loseTail: () => {
          s.store.crash()
          epochChanged = true
        },
      }
    },
  })
  equal(
    epochResults.find((r) => r.name.startsWith('tail loss'))?.status,
    'passed',
    'epoch-compare tail-loss recovery passes checkStore',
  )

  // 4. Broken loseTail that lets step 3 write on top of the lost commit fails checkStore
  await rejects(
    () =>
      checkStore({
        create: () => {
          const { schedule } = manualSchedule()
          const s = sim(schedule, { watermark: true })
          return {
            store: s.store,
            put: s.store.put,
            get: s.store.get,
            sync: () => s.store.sync(),
            loseTail: () => {
              // Drops k2 silently WITHOUT closing or rejecting step 3
              s.store.crash()
            },
          }
        },
      }),
    /step 3 row k3 was written on top of lost commit|system closed after tail loss/,
  )
})

test('checkStore calls every supplied callback unbound (this === undefined)', async () => {
  const seenThis = []
  await checkStore({
    create() {
      seenThis.push(['create', this])
      const { schedule } = manualSchedule()
      const s = sim(schedule, { watermark: true })
      return {
        store: s.store,
        put(k, v) {
          seenThis.push(['put', this])
          s.store.put(k, v)
        },
        get(k) {
          seenThis.push(['get', this])
          return s.store.get(k)
        },
        sync() {
          seenThis.push(['sync', this])
          s.store.sync()
        },
        crash() {
          seenThis.push(['crash', this])
          return s.store.crash().durable
        },
        crashBetweenHandlers() {
          seenThis.push(['crashBetweenHandlers', this])
          s.store.failNext({ kind: 'crash-between-handlers', after: 1 })
        },
        loseTail() {
          seenThis.push(['loseTail', this])
          s.store.loseTail()
        },
        close() {
          seenThis.push(['close', this])
        },
      }
    },
  })
  ok(seenThis.length > 0)
  for (const [fn, receiver] of seenThis) {
    equal(receiver, undefined, `checkStore called ${fn} unbound`)
  }
})

test('sim store with watermark: true and syncsLater: false delivers durability notifications without deadlocking', async () => {
  const results = await checkStore({
    create: () => {
      const { schedule } = manualSchedule()
      const s = sim(schedule, { watermark: true, syncsLater: false })
      return {
        store: s.store,
        put: s.store.put,
        get: s.store.get,
        sync: () => s.store.sync(),
        crash: () => s.store.crash().durable,
        crashBetweenHandlers: () => s.store.failNext({ kind: 'crash-between-handlers', after: 1 }),
      }
    },
  })
  equal(results.filter((r) => r.status === 'passed').length, 6)
})

test('checkStore catches cross-channel durable regressions between store.durable() and watch.durable()', async () => {
  // 1. watch notifies durable(3), then store.durable() caps at 2 (regression across channels)
  await rejects(
    () =>
      checkStore({
        create: () => {
          const { schedule } = manualSchedule()
          const s = sim(schedule, { watermark: true })
          return {
            store: {
              ...s.store,
              durable: () => Math.min(s.store.durable(), 2),
            },
            put: s.store.put,
            get: s.store.get,
            sync: () => s.store.sync(),
          }
        },
      }),
    /store\.durable\(\) went back from 3 to 2/,
  )

  // 2. store.durable() reaches 2, then watch notifies durable(1)
  await rejects(
    () =>
      checkStore({
        create: () => {
          const { schedule } = manualSchedule()
          const s = sim(schedule, { watermark: false })
          let told
          return {
            store: {
              ...s.store,
              watch: (t) => {
                told = t
                return s.store.watch(t)
              },
            },
            put: s.store.put,
            get: s.store.get,
            sync: () => {
              if (s.store.durableCount() >= 2) told?.durable(1)
            },
          }
        },
      }),
    /watch durable\(1\) went back below 2/,
  )
})

test('simTransact.crashBetweenHandlers disarms after the next outer transact even when fewer handlers run', () => {
  const { schedule } = manualSchedule()
  const t = simTransact(schedule)
  t.crashBetweenHandlers(1)
  // First outer transact runs only 1 nested handler: does not crash, and disarms crashBetweenHandlers
  t.transact(() => {
    t.transact(() => {
      t.put('a', 1)
    })
  })
  equal(t.get('a'), 1)
  // Second outer transact runs 2 nested handlers: must NOT crash because the arm was for the previous outer transact
  t.transact(() => {
    t.transact(() => {
      t.put('b', 2)
    })
    t.transact(() => {
      t.put('c', 3)
    })
  })
  equal(t.get('b'), 2)
  equal(t.get('c'), 3)

  // Depth stays balanced after a mid-step crash: subsequent outer transact commits once at exit, never per nested unit
  const t2 = simTransact(schedule, { durableOnReturn: true })
  t2.transact(() => t2.transact(() => t2.put('base', 1)))
  equal(t2.count(), 1)
  t2.crashBetweenHandlers(1)
  let crashed = false
  try {
    t2.transact(() => {
      t2.transact(() => t2.put('h1', 1))
      try {
        t2.transact(() => t2.put('h2', 2))
      } catch {
        // kernel catches inner handler throw; outer transact still throws crashedMidStep
      }
    })
  } catch {
    crashed = true
  }
  ok(crashed, 'outer transact threw after crashBetweenHandlers')
  equal(t2.count(), 1)
  t2.transact(() => {
    t2.transact(() => t2.put('after1', 1))
    equal(t2.count(), 1, 'first nested handler does not commit before outer transact returns')
    t2.transact(() => t2.put('after2', 2))
    equal(t2.count(), 1, 'second nested handler does not commit before outer transact returns')
  })
  equal(t2.count(), 2, 'outer transact commits once when returning')
})

test('checkStore Case 5 validates the recovered commit number returned by crash()', async () => {
  await rejects(
    () =>
      checkStore({
        create: () => {
          const { schedule } = manualSchedule()
          const s = sim(schedule, { watermark: true })
          return {
            store: s.store,
            put: s.store.put,
            get: s.store.get,
            sync: () => s.store.sync(),
            crash: () => {
              s.store.crash()
              return 0 // lies: recovered durable 0 < synced commit 1
            },
          }
        },
      }),
    /recovered durable \(0\) fell below synced step 1 commit \(1\)/,
  )

  // Also catches a store that claims recovered >= commit2 while row k2 is missing
  await rejects(
    () =>
      checkStore({
        create: () => {
          const { schedule } = manualSchedule()
          const s = sim(schedule, { watermark: true })
          return {
            store: s.store,
            put: s.store.put,
            get: s.store.get,
            sync: () => s.store.sync(),
            crash: () => {
              s.store.crash() // drops row k2
              return 2 // lies: claims commit 2 survived
            },
          }
        },
      }),
    /row k2 is missing after crash despite recovered durable \(2\) >= commit2 \(2\)/,
  )
})

test('checkStore Case 6 fails immediately instead of deadlocking when a broken watermark store does not abort mid-step crash', async () => {
  await rejects(
    () =>
      checkStore({
        create: () => {
          const { schedule } = manualSchedule()
          const s = sim(schedule, { watermark: true })
          let armed = false
          return {
            store: {
              ...s.store,
              step: (run) => {
                if (!armed) return s.store.step(run)
                armed = false
                let handlers = 0
                return s.store.step((unit) =>
                  run((inner) => {
                    if (handlers >= 1) throw new Error('inner handler crash only; outer step commits!')
                    const out = unit(inner)
                    handlers += 1
                    return out
                  }),
                )
              },
            },
            put: s.store.put,
            get: s.store.get,
            sync: () => s.store.sync(),
            crashBetweenHandlers: () => {
              armed = true
            },
          }
        },
      }),
    /handler 1 row h1 survived mid-step crash|system closed after crash between handlers/,
  )
})

test('checkStore rejects cleanly with no unhandled rejection when sync is async and a step aborts', async () => {
  await rejects(
    () =>
      checkStore({
        create: () => {
          let dirty = false
          return {
            store: {
              watermark: true,
              step: (run) => {
                run((fn) => fn())
                if (dirty) {
                  dirty = false
                  return { kind: 'aborted', why: new Error('put aborted') }
                }
                return { kind: 'committed', commit: 0 }
              },
              committed: () => 0,
              durable: () => 0,
              watch: () => () => {},
            },
            put: () => {
              dirty = true
            },
            get: () => undefined,
            sync: async () => {
              await new Promise((resolve) => setTimeout(resolve, 10))
            },
          }
        },
      }),
    /aborted: put aborted/,
  )
})

test('checkStore Case 5 passes when crash() poisons the pre-crash Store handle and serves get() from recovery', async () => {
  const results = await checkStore({
    create: () => {
      const { schedule } = manualSchedule()
      const s = sim(schedule, { watermark: true })
      let dead = false
      let recovered = new Map()
      return {
        store: {
          watermark: true,
          step: (run) => {
            if (dead) throw new Error('db closed after crash')
            return s.store.step(run)
          },
          committed: () => {
            if (dead) throw new Error('db closed after crash')
            return s.store.committed()
          },
          durable: () => {
            if (dead) throw new Error('db closed after crash')
            return s.store.durable()
          },
          watch: (t) => s.store.watch(t),
        },
        put: (k, v) => {
          if (dead) throw new Error('db closed after crash')
          s.store.put(k, v)
        },
        get: (k) => (dead ? recovered.get(k) : s.store.get(k)),
        sync: () => s.store.sync(),
        crash: () => {
          const rec = s.store.crash()
          recovered = new Map(rec.rows)
          dead = true
          return rec.durable
        },
      }
    },
  })
  equal(
    results.find((r) => r.name.startsWith('crash between commit and sync'))?.status,
    'passed',
    'poisoned pre-crash Store handle passes Case 5',
  )
})
