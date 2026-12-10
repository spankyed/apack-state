// Schedule-driven port faults: every member of the simulated store, clock and calls ports fails under schedule control
// so every interleaving (before start, on event, on ask, on unawaited work/timer settling, on close) is explored and
// replayable from its seed or choices.
import { answered, define, prepared, type Def, type Kernel } from '../contract/index.ts'
import { equal, ok } from '../conformance/expect.ts'
import { CommitFailed } from '../host/index.ts'
import type { StoreStepFault } from '../sim/index.ts'
import { every, type Model } from './kit.ts'
import type { World } from './world.ts'

/** A small state that writes on an event and runs two-phase work on an ask (exercising awaited and unawaited steps). */
const writer = (w: World): Def =>
  define({
    data: { n: 0, saved: 0 },
    on: {
      PUT: (_event, { data }) => {
        const n = (data['n'] as number) + 1
        w.put('n', n)
        return { data: { n } }
      },
    },
    answers: {
      GET: (_args, { data }) => data['n'],
      SAVE: {
        prepare: () => prepared('payload'),
        work: (input) => `${String(input)}:ok`,
        done: (_outcome, { data }) => {
          const saved = (data['saved'] as number) + 1
          w.put('saved', saved)
          return answered(saved, { data: { saved } })
        },
      },
    },
  })

/** Explores a single `Store.step` fault across every interleaving with `start`, `event`, `ask`, and `work settled`. */
const runStepFault = async (kernel: Kernel, kind: StoreStepFault): Promise<number> => {
  const expectedCloseKind = kind === 'aborted' ? 'aborted' : 'unknown'
  let sawClean = 0
  let sawSendRejected = 0
  let sawUnawaitedFailed = 0
  const orders = await every(kernel, { watermark: false, faults: { store: [kind] } }, (w, schedule) => {
    w.start('s', writer(w))
    schedule.does('caller', ['puts', () => w.event('s', 'PUT')], ['asks', () => w.ask('s', 'SAVE', 'asker')])
    w.always(() => {
      for (const outcomes of w.ends.values()) ok(outcomes.length <= 1, 'an ask is never ended twice')
    })
    return () => {
      if (!w.closed()) {
        sawClean += 1
        // The fault lane ran after all steps had already committed cleanly.
        equal(w.defects, [], 'no defect when the fault never hit a step')
        equal(w.sendRejections, [], 'no send rejection when all steps committed')
        equal(w.read('s')?.data['n'], 1, 'PUT committed when the fault arrived late')
        equal(w.read('s')?.data['saved'], 1, 'SAVE committed when the fault arrived late')
        equal(w.ends.get('asker')?.length, 1, 'asker answered once')
        equal(w.ends.get('asker')?.[0]?.ok, true, 'asker succeeded when the fault arrived late')
        return
      }
      // The fault hit some step (`start`, `PUT`, `SAVE` prepare, or unawaited `SAVE` work-settled).
      equal(w.defects.length, 1, `exactly one defect reports the ${kind} step failure`)
      const why = w.closedWhy()
      ok(
        why !== undefined && why.startsWith(`${expectedCloseKind}: `),
        `onClose starts with ${expectedCloseKind}: (got ${String(why)})`,
      )
      if (w.sendRejections.length > 0) sawSendRejected += 1
      for (const rejection of w.sendRejections) {
        ok(rejection instanceof CommitFailed, 'send rejection is a CommitFailed instance')
        equal(rejection.kind, expectedCloseKind, 'CommitFailed carries the store failure kind')
      }
      // Every ask that had been made ends once: either its answer left earlier, or `unconfirmed`.
      const outcomes = w.ends.get('asker')
      if (outcomes !== undefined) {
        equal(outcomes.length, 1, 'asker ended once')
        if (!outcomes[0]!.ok) {
          equal(outcomes[0]!.failure.kind, 'unconfirmed', 'an ask interrupted by failed commit ends unconfirmed')
          if (w.sendRejections.length === 0 && w.works.size === 1) sawUnawaitedFailed += 1
        }
      }
      // For `aborted` and `throw-before`, the failed step wrote no rows into the store.
      if (kind === 'aborted' || kind === 'throw-before') {
        const shownN = w.read('s')?.data['n'] as number | undefined
        const shownSaved = w.read('s')?.data['saved'] as number | undefined
        equal(w.get('n'), shownN === undefined || shownN === 0 ? undefined : shownN, 'row n matches published state')
        equal(
          w.get('saved'),
          shownSaved === undefined || shownSaved === 0 ? undefined : shownSaved,
          'row saved matches published state',
        )
      }
      // Any outputs that did leave match only steps that actually committed.
      const leftStepCount = w.of('log').length
      equal(leftStepCount, w.took.length, 'no output of the failed step left')
    }
  })
  ok(sawClean > 0, `${kind}: explored a clean ordering where the fault arrived late`)
  ok(sawSendRejected > 0, `${kind}: explored an ordering where awaited send hit the fault`)
  ok(sawUnawaitedFailed > 0, `${kind}: explored an ordering where unawaited work settling hit the fault`)
  return orders
}

export const storeStepFaults: Model['run'] = async (kernel) => {
  let total = 0
  for (const kind of ['aborted', 'unknown', 'throw-before', 'throw-after'] as const) {
    total += await runStepFault(kernel, kind)
  }
  return total
}

/** Explores throws from `Store.committed`, `Store.durable` (at init and at `close`), and `Store.watch`. */
export const storeMemberFaults: Model['run'] = async (kernel) => {
  let total = 0

  // 1. `store.committed()` throws at any point relative to steps
  let sawCommittedFail = 0
  let sawCommittedClean = 0
  total += await every(kernel, { watermark: false, faults: { store: ['throw-committed'] } }, (w, schedule) => {
    w.start('s', writer(w))
    schedule.does('caller', ['puts', () => w.event('s', 'PUT')])
    return () => {
      if (!w.closed()) {
        sawCommittedClean += 1
        equal(w.defects, [], 'no defect when committed never threw on a step')
        equal(w.read('s')?.data['n'], 1, 'PUT committed when fault arrived late')
        return
      }
      sawCommittedFail += 1
      equal(w.defects.length, 1, 'one defect for throwing store.committed')
      ok(w.closedWhy()?.startsWith('unknown: '), `onClose begins unknown: (got ${String(w.closedWhy())})`)
      for (const rejection of w.sendRejections) {
        ok(rejection instanceof CommitFailed && rejection.kind === 'unknown', 'send rejected with unknown CommitFailed')
      }
    }
  })
  ok(sawCommittedFail > 0 && sawCommittedClean > 0, 'throw-committed explored both failing and clean orderings')

  // 2. `store.durable()` throws when armed by a schedule lane, racing against `close()`
  let sawDurableFail = 0
  let sawDurableClean = 0
  total += await every(kernel, { watermark: true, faults: { store: ['throw-durable'] } }, (w, schedule) => {
    w.start('s', writer(w))
    schedule.does('caller', ['puts', () => w.event('s', 'PUT')], ['asks', () => w.ask('s', 'SAVE', 'asker')])
    schedule.does('host', ['closes', () => w.close('stopping')])
    return () => {
      ok(w.closed(), 'host closed')
      const why = w.closedWhy()
      ok(
        why === 'stopping' || (why !== undefined && why.startsWith('unknown: ')),
        `close reason is stopping or unknown: (got ${String(why)})`,
      )
      if (why !== undefined && why.startsWith('unknown: ')) {
        sawDurableFail += 1
        equal(w.defects.length, 1, 'throwing store.durable on close reports one defect')
      } else {
        sawDurableClean += 1
        equal(w.defects.length, 0, 'clean stop reports no defect')
      }
      const outcomes = w.ends.get('asker')
      if (outcomes !== undefined) {
        equal(outcomes.length, 1, 'asker ended once')
        if (!outcomes[0]!.ok) equal(outcomes[0]!.failure.kind, 'unconfirmed', 'interrupted ask ended unconfirmed')
      }
    }
  })
  ok(sawDurableFail > 0 && sawDurableClean > 0, 'throw-durable explored both failing and clean close orderings')

  // 3. `store.durable()` throws on host startup (`watermark: true`) and `store.watch()` throws on host startup
  for (const initFault of ['throw-durable-init', 'throw-watch'] as const) {
    total += await every(kernel, { watermark: true, faults: { store: [initFault] } }, (w, schedule) => {
      w.start('s', writer(w))
      schedule.does('caller', ['puts', () => w.event('s', 'PUT')])
      return () => {
        ok(w.closed(), `${initFault} closes the host on startup`)
        ok(w.closedWhy()?.startsWith('unknown: '), `${initFault} onClose starts with unknown:`)
        equal(w.defects.length, 1, `${initFault} reports one defect`)
        equal(w.took.length, 0, `${initFault} takes no step afterwards`)
      }
    })
  }

  return total
}

/** Explores duplicate and out-of-order watcher notifications on both normal commits and a lost commit. */
export const watcherAnomalies: Model['run'] = async (kernel) => {
  let total = 0

  // Normal commits with duplicate + out-of-order (regressing) durable notifications
  total += await every(kernel, { watermark: true, faults: { watch: 'both' } }, (w, schedule) => {
    w.start('s', writer(w))
    schedule.does(
      'caller',
      ['put 1', () => w.event('s', 'PUT')],
      ['put 2', () => w.event('s', 'PUT')],
      ['reads', () => w.ask('s', 'GET', 'reader')],
    )
    let lastCommit = 0
    w.leaving(({ commit, durable }) => {
      ok(commit <= durable, `commit ${commit} left above durable ${durable}`)
      ok(commit >= lastCommit, 'steps left in commit order despite out-of-order watcher calls')
      lastCommit = commit
    })
    return () => {
      equal(w.defects, [], 'duplicate and regressing durable notifications raise no defect')
      equal(w.commit(), 2, 'both PUTs committed')
      equal(w.read('s')?.data['n'], 2, 'both PUTs published')
      equal(w.ends.get('reader')?.length, 1, 'read-only ask answered once despite regressing durable notifications')
      equal(w.ends.get('reader')?.[0]?.ok, true, 'read-only ask succeeded')
      equal(w.of('log').length, w.took.length, 'each committed step left once')
      ok(w.idle(), 'host comes to rest after anomalous watcher notifications')
    }
  })

  // Lost commit with duplicate `lost` and `durable`-after-`lost` notifications
  total += await every(kernel, { watermark: true, loses: 2, faults: { watch: 'both' } }, (w, schedule) => {
    w.start('s', writer(w))
    schedule.does('caller', ['put 1', () => w.event('s', 'PUT')], ['put 2', () => w.event('s', 'PUT')])
    w.leaving(({ commit }) => ok(commit < 2, 'lost commit never leaves'))
    return () => {
      ok(w.closed(), 'lost commit closes the system')
      equal(w.defects.length, 1, 'duplicate lost / durable-after-lost produces only one defect')
      ok((w.read('s')?.data['n'] as number | undefined) !== 2, 'lost commit never shown to readers')
    }
  })

  return total
}

/** Explores clock faults (`cancel-throws`, `duplicate-expiry`) and calls faults (`work-throws`, `work-rejects`, `acquire-throws`, `release-throws`). */
export const clockAndCallsFaults: Model['run'] = async (kernel) => {
  let total = 0

  // 1. Clock faults: throwing cancel + duplicate expiry
  let sawCancelFault = 0
  let sawExpired = 0
  total += await every(
    kernel,
    { watermark: false, faults: { clock: ['cancel-throws', 'duplicate-expiry'] } },
    (w, schedule) => {
      const timerState = define({
        data: { fired: 0 },
        arms: {
          tick: {
            after: 10,
            expired: ({ data }) => ({ data: { fired: (data['fired'] as number) + 1 } }),
          },
        },
        on: {
          ARM: (_e, { arm }) => void arm('tick'),
          DISARM: (_e, { disarm }) => void disarm('tick'),
        },
      })
      w.start('t', timerState)
      schedule.does('caller', ['arms', () => w.event('t', 'ARM')], ['disarms', () => w.event('t', 'DISARM')])
      return () => {
        const fired = (w.read('t')?.data['fired'] as number) ?? 0
        if (fired === 1) sawExpired += 1
        if (w.faults.length > 0) sawCancelFault += 1
        ok(fired <= 1, `duplicate timer expiry handled at most once (fired=${fired})`)
        equal(w.defects, [], 'throwing cancel and duplicate expiry raise no defect')
        ok(w.idle(), 'host comes to rest after clock faults')
      }
    },
  )
  ok(sawCancelFault > 0, 'cancel-throws actually threw and was caught as a host fault')
  ok(sawExpired > 0, 'duplicate-expiry actually fired the timer')

  // 2. Calls faults: schedule-injected work throws / rejects
  for (const callFault of ['work-throws', 'work-rejects'] as const) {
    let sawOk = 0
    let sawFail = 0
    total += await every(kernel, { watermark: false, faults: { calls: [callFault] } }, (w, schedule) => {
      const worker = define({
        data: { ok: 0, failed: 0 },
        answers: {
          RUN: {
            work: () => 'ok',
            done: (outcome, { data }) =>
              outcome.ok
                ? answered('ok', { data: { ok: (data['ok'] as number) + 1 } })
                : answered('failed', { data: { failed: (data['failed'] as number) + 1 } }),
          },
        },
      })
      w.start('w', worker)
      schedule.does('caller', ['asks', () => w.ask('w', 'RUN', 'a1')])
      return () => {
        const okCount = (w.read('w')?.data['ok'] as number) ?? 0
        const failCount = (w.read('w')?.data['failed'] as number) ?? 0
        if (okCount === 1) sawOk += 1
        if (failCount === 1) sawFail += 1
        equal(okCount + failCount, 1, 'work settles once either ok or failed')
        equal(w.ends.get('a1')?.length, 1, 'ask answered once')
        equal(w.defects, [], 'failing work is delivered as outcome, not a defect')
        ok(w.idle(), 'host comes to rest after calls work fault')
      }
    })
    ok(sawOk > 0 && sawFail > 0, `${callFault} explored both succeeding and failing work orderings`)
  }

  // 3. Calls faults: schedule-injected acquire throws / release throws
  for (const holdFault of ['acquire-throws', 'release-throws'] as const) {
    let sawDefect = 0
    let sawClean = 0
    total += await every(kernel, { watermark: false, faults: { calls: [holdFault] } }, (w, schedule) => {
      const holder = define({
        initial: 'on',
        states: {
          on: {
            holds: {
              res: {
                acquire: () => 'resource',
                release: () => {},
              },
            },
            on: { OFF: () => ({ at: 'off' }) },
          },
          off: {},
        },
      })
      w.start('h', holder)
      schedule.does('caller', ['turns off', () => w.event('h', 'OFF')])
      return () => {
        if (w.defects.length > 0) sawDefect += 1
        else sawClean += 1
        equal(w.read('h')?.at, 'off', 'state leaves cleanly even if acquire or release throws')
        ok(w.idle(), 'host comes to rest with nothing owed')
      }
    })
    ok(sawDefect > 0 && sawClean > 0, `${holdFault} explored both throwing and clean hold orderings`)
  }

  return total
}
