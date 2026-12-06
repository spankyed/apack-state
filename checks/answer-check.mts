// An ask that changes something as it answers: `answered(answer, next)`. The answer and the change are one thing.
// Whoever asked is never told of a change that was not made, and never sees the answer ahead of the change.
//
//   npx vitest run answer
import { deepStrictEqual, ok, strictEqual } from 'node:assert'
import { explore, type Schedule } from '@apackdev/orderings'
import { rest, run, system } from './checks.mts'
import { answered, Cancelled, given, forNet, isRefusal, type WorkFailure } from '../src/index.ts'
import { nextTurn } from '../src/turn.ts'

export type CounterAsks = {
  /** Reads, and changes nothing. */
  READ: { args: {}; answer: number }
  /** Adds one, and answers with what it is then. */
  ADD: { args: {}; answer: number }
  /** Closes it, giving the reason: a move that needs data. */
  CLOSE: { args: { reason: string }; answer: 'closed' }
  /** Adds one after outside work, as an edit to a draft. */
  ADD_LATER: { args: { after: string }; answer: 'added' }
  /** Answers with a change the data has no place for. */
  ADD_ELSEWHERE: { args: {}; answer: 'added' }
}
export type CounterEvent = { type: 'REOPEN' }
export type Counter = { data: { count: number }; states: { open: {}; closed: { data: { reason: string } } } }
export const state = forNet()

/** Things kept under an id, which can be removed while something is being put there. */
type BoxAsks = {
  /** Puts text under an id once its work is done, and refuses if the id is no longer there to put it under. */
  PUT: { args: { id: string; text: string }; answer: 'put'; refuses: { gone: { id: string } } }
  /** The same, without checking where the change is made: it checks before its work, and then stores if it can. */
  PUT_CARELESSLY: { args: { id: string; text: string }; answer: 'put'; refuses: { gone: { id: string } } }
  REMOVE: { args: { id: string }; answer: 'removed' }
}
type Box = { data: { items: Record<string, string[]> } }

const box = (work: (label: string) => Promise<unknown>) =>
  state<Box, never, BoxAsks>()({
    data: { items: { a: [] } },
    answers: {
      PUT: async ({ id, text }, { data, refuse }) => {
        if (!(id in data.items)) throw refuse('gone', `There is no ${id}.`, { id })
        await work('storing')
        return answered('put' as const, {
          data: (d) => {
            const held = d.items[id]
            if (!held) throw refuse('gone', `${id} was removed meanwhile.`, { id })
            held.push(text)
          },
        })
      },
      PUT_CARELESSLY: async ({ id, text }, { data, refuse }) => {
        if (!(id in data.items)) throw refuse('gone', `There is no ${id}.`, { id })
        await work('storing')
        return answered('put' as const, {
          data: (d) => {
            d.items[id]?.push(text)
          },
        })
      },
      REMOVE: ({ id }) =>
        answered('removed' as const, {
          data: (d) => {
            delete d.items[id]
          },
        }),
    },
  })

/** A put and a remove of the same id, in whichever order the schedule takes them. */
const putAndRemove =
  (put: 'PUT' | 'PUT_CARELESSLY', seen: Set<string>) =>
  (schedule: Schedule): (() => void) => {
    const sys = system({ side: 'backend', later: schedule.later })
    const it = sys.start(
      'box',
      box((label) => schedule.work(label, null)),
    )
    let answer: { said: string; storedThen: boolean } | undefined
    void sys.ask(it, put, { id: 'a', text: 'x' }).then((outcome) => {
      answer = {
        said: outcome.ok ? outcome.value : outcome.failure.kind,
        storedThen: sys.read(it).data.items.a?.includes('x') ?? false,
      }
    })
    schedule.does('the user', [
      'removes a',
      () => {
        void sys.ask(it, 'REMOVE', { id: 'a' })
      },
    ])
    return () => {
      ok(answer, 'the put was never answered')
      seen.add(answer.said)
      // Told it was put, it was there to be seen. Otherwise it was told the id had gone, and nothing was stored.
      if (answer.said === 'put') strictEqual(answer.storedThen, true)
      else deepStrictEqual(answer, { said: 'gone', storedThen: false })
    }
  }

const turns = (count: number): Promise<void> =>
  new Promise((resolve) => {
    let left = count
    const tick = (): void => {
      if (left-- <= 0) resolve()
      else nextTurn(tick)
    }
    tick()
  })

const counter = (work: (label: string) => Promise<unknown>) =>
  state<Counter, CounterEvent, CounterAsks>()({
    data: { count: 0 },
    initial: 'open',
    on: { REOPEN: () => ({ at: 'open' }) },
    answers: { READ: (_, { data }) => data.count },
    states: {
      open: {
        answers: {
          ADD: (_, { data }) => answered(data.count + 1, { data: { count: data.count + 1 } }),
          CLOSE: ({ reason }) => answered('closed' as const, { at: 'closed', data: { reason } }),
          ADD_LATER: async ({ after }) => {
            await work(after)
            return answered('added' as const, {
              data: (d) => {
                d.count++
              },
            })
          },
          // The types refuse this, which is why it is cast: the check is what the kernel does if one gets through.
          ADD_ELSEWHERE: () =>
            answered('added' as const, {
              data: ((d: { total: number }) => {
                d.total = 1
              }) as unknown as (d: { count: number }) => void,
            }),
        },
      },
      closed: { data: { reason: given } },
    },
  })

const wired = (work: (label: string) => Promise<unknown> = () => turns(4)) => {
  const traced: string[] = []
  const sys = system({
    side: 'backend',
    trace: (line) => {
      if (line.startsWith('DEFECT')) traced.push(line)
    },
  })
  const it = sys.start('counter', counter(work))
  return { sys, it, traced, now: () => sys.read(it) }
}

const checks: Array<[string, () => Promise<void>]> = [
  [
    'an ask that only answers changes nothing',
    async () => {
      const { sys, it, now } = wired()
      deepStrictEqual(await sys.ask(it, 'READ', {}), { ok: true, value: 0 })
      deepStrictEqual(now(), { at: 'open', data: { count: 0 } })
      sys.stop()
    },
  ],
  [
    'an ask that answers with a change makes it, and the change is there when the answer is',
    async () => {
      const { sys, it, now } = wired()
      const seenAtAnswer: number[] = []
      const answer = sys.ask(it, 'ADD', {}).then((outcome) => {
        seenAtAnswer.push(now().data.count)
        return outcome
      })
      deepStrictEqual(await answer, { ok: true, value: 1 })
      deepStrictEqual(seenAtAnswer, [1])
      sys.stop()
    },
  ],
  [
    'subscribers hear of the change in the step the answer leaves in, and once',
    async () => {
      const { sys, it } = wired()
      const steps: string[] = []
      sys.subscribe((changed) => {
        steps.push(`changed ${changed.join(',')}`)
      })
      void sys.ask(it, 'ADD', {}).then(() => {
        steps.push('answered')
      })
      await rest()
      deepStrictEqual(steps, ['changed counter', 'answered'])
      sys.stop()
    },
  ],
  [
    'an answer can come with a move, which gives the data the entered state needs',
    async () => {
      const { sys, it, now } = wired()
      deepStrictEqual(await sys.ask(it, 'CLOSE', { reason: 'done' }), { ok: true, value: 'closed' })
      deepStrictEqual(now(), { at: 'closed', data: { count: 0, reason: 'done' } })
      sys.stop()
    },
  ],
  [
    'a change that is refused fails the ask: nobody is told of a change that was not made',
    async () => {
      const { sys, it, now, traced } = wired()
      const outcome = await sys.ask(it, 'ADD_ELSEWHERE', {})
      strictEqual(outcome.ok, false)
      strictEqual(!outcome.ok && outcome.failure.kind, 'failed')
      ok(!outcome.ok && /refused/.test(outcome.failure.message), JSON.stringify(outcome))
      deepStrictEqual(now(), { at: 'open', data: { count: 0 } })
      strictEqual(traced.length, 1)
      sys.stop()
    },
  ],
  [
    'a change may refuse, with a refusal the ask declares and the data it carries: nothing is changed and nothing is a defect',
    async () => {
      const traced: string[] = []
      const sys = system({
        side: 'backend',
        trace: (line) => {
          if (line.startsWith('DEFECT')) traced.push(line)
        },
      })
      const it = sys.start(
        'box',
        box(() => turns(4)),
      )
      const putting = sys.ask(it, 'PUT', { id: 'a', text: 'x' })
      await sys.ask(it, 'REMOVE', { id: 'a' })
      deepStrictEqual(await putting, {
        ok: false,
        failure: { kind: 'gone', message: 'a was removed meanwhile.', id: 'a' },
      })
      deepStrictEqual(sys.read(it), { data: { items: {} } })
      deepStrictEqual(traced, [])
      sys.stop()
    },
  ],
  [
    'a change after a wait is made against the data as it is then: two at once both count',
    async () => {
      const { sys, it, now } = wired()
      const both = await Promise.all([
        sys.ask(it, 'ADD_LATER', { after: 'one' }),
        sys.ask(it, 'ADD_LATER', { after: 'two' }),
      ])
      deepStrictEqual(
        both.map((outcome) => outcome.ok),
        [true, true],
      )
      strictEqual(now().data.count, 2)
      sys.stop()
    },
  ],
  [
    'an ask whose answering state was left before it finished is abandoned, and its change is not made',
    async () => {
      const { sys, it, now } = wired()
      const later = sys.ask(it, 'ADD_LATER', { after: 'one' })
      await sys.ask(it, 'CLOSE', { reason: 'early' })
      const outcome = await later
      strictEqual(!outcome.ok && outcome.failure.kind, 'abandoned')
      await rest()
      strictEqual(now().data.count, 0)
      sys.stop()
    },
  ],
  [
    'isRefusal recognises refusal errors (including frozen) with and without data, and rejects delivered outcomes/failures, plain errors, Cancelled, boxed primitives, and spoofed objects',
    async () => {
      type ProbeAsks = {
        CHECK: { args: {}; answer: 'ok'; refuses: { empty: {}; gone: { id: string } } }
        REFUSE: { args: {}; answer: 'ok'; refuses: { gone: { id: string } } }
      }
      class CustomError extends Error {}
      const results: Record<string, boolean> = {}
      const probe = state<{}, never, ProbeAsks>()({
        answers: {
          CHECK: (_, { refuse }) => {
            results.bareRefusal = isRefusal(refuse('empty', 'nothing here'))
            results.dataRefusal = isRefusal(refuse('gone', 'missing', { id: 'a' }))
            results.frozenRefusal = isRefusal(Object.freeze(refuse('gone', 'frozen', { id: 'f' })))
            return 'ok' as const
          },
          REFUSE: (_, { refuse }) => {
            throw refuse('gone', 'missing', { id: 'a' })
          },
        },
      })
      const sys = system({ side: 'backend' })
      const it = sys.start('probe', probe)
      const okOutcome = await sys.ask(it, 'CHECK', {})
      deepStrictEqual(okOutcome, { ok: true, value: 'ok' })
      deepStrictEqual(results, { bareRefusal: true, dataRefusal: true, frozenRefusal: true })
      const refusedOutcome = await sys.ask(it, 'REFUSE', {})
      strictEqual(refusedOutcome.ok, false)
      const workFailure: WorkFailure = { kind: 'failed', message: 'work boom', error: new Error('work boom') }
      const nonRefusals: unknown[] = [
        okOutcome,
        refusedOutcome,
        !refusedOutcome.ok ? refusedOutcome.failure : undefined,
        workFailure,
        new Error('plain'),
        new TypeError('type'),
        new RangeError('range'),
        new CustomError('custom'),
        new Cancelled('ask'),
        Object.assign(new Error('spoof'), { kind: 'gone', data: { id: 'a' } }),
        { kind: 'gone', message: 'spoof', data: { id: 'a' } },
        { kind: 'empty', message: 'spoof' },
        Object.create(null),
        Object.assign(Object.create(null), { kind: 'gone', message: 'spoof', data: { id: 'a' } }),
        Object('gone'),
        Object(0),
        Object(false),
        null,
        undefined,
        '',
        'gone',
        0,
        42,
        true,
        false,
        Symbol('refusal'),
        () => {},
      ]
      for (const value of nonRefusals) strictEqual(isRefusal(value), false)
      sys.stop()
    },
  ],
  [
    'isRefusal lets sync and async try/catch wrappers in answers rethrow refusals and Cancelled intact',
    async () => {
      type WrapShape = { states: { open: {}; closed: {} } }
      type WrapEvent = { type: 'CLOSE' }
      type WrapAsks = {
        RUN_SYNC: {
          args: { mode: 'refuse' | 'throw-error' }
          answer: 'ok'
          refuses: { gone: { id: string }; io: {} }
        }
        RUN_ASYNC: {
          args: { mode: 'refuse-before-await' | 'refuse-after-await' | 'throw-error' | 'cancel' }
          answer: 'ok'
          refuses: { gone: { id: string }; io: {} }
        }
      }
      let caughtCancelled = false
      let wrappedCancelled = false
      const wrapped = state<WrapShape, WrapEvent, WrapAsks>()({
        initial: 'open',
        states: {
          open: {
            on: { CLOSE: () => ({ at: 'closed' }) },
            answers: {
              RUN_SYNC: ({ mode }, { refuse }) => {
                try {
                  if (mode === 'refuse') throw refuse('gone', 'missing sync', { id: 's-1' })
                  throw new Error('sync disk full')
                } catch (err) {
                  if (isRefusal(err)) throw err
                  throw refuse('io', `wrapped: ${err instanceof Error ? err.message : String(err)}`)
                }
              },
              RUN_ASYNC: async ({ mode }, { outside, refuse }) => {
                try {
                  if (mode === 'refuse-before-await') throw refuse('gone', 'missing before await', { id: 'b-1' })
                  if (mode === 'cancel') {
                    await outside(() => new Promise<void>(() => {}))
                  } else {
                    await turns(1)
                  }
                  if (mode === 'refuse-after-await') throw refuse('gone', 'missing after await', { id: 'a-1' })
                  throw new Error('disk full')
                } catch (err) {
                  if (isRefusal(err) || err instanceof Cancelled) {
                    if (err instanceof Cancelled) caughtCancelled = true
                    throw err
                  }
                  if (mode === 'cancel') wrappedCancelled = true
                  throw refuse('io', `wrapped: ${err instanceof Error ? err.message : String(err)}`)
                }
              },
            },
          },
          closed: {},
        },
      })
      const sys = system({ side: 'backend' })
      const it = sys.start('wrapped', wrapped)
      deepStrictEqual(await sys.ask(it, 'RUN_SYNC', { mode: 'refuse' }), {
        ok: false,
        failure: { kind: 'gone', message: 'missing sync', id: 's-1' },
      })
      deepStrictEqual(await sys.ask(it, 'RUN_SYNC', { mode: 'throw-error' }), {
        ok: false,
        failure: { kind: 'io', message: 'wrapped: sync disk full' },
      })
      deepStrictEqual(await sys.ask(it, 'RUN_ASYNC', { mode: 'refuse-before-await' }), {
        ok: false,
        failure: { kind: 'gone', message: 'missing before await', id: 'b-1' },
      })
      deepStrictEqual(await sys.ask(it, 'RUN_ASYNC', { mode: 'refuse-after-await' }), {
        ok: false,
        failure: { kind: 'gone', message: 'missing after await', id: 'a-1' },
      })
      deepStrictEqual(await sys.ask(it, 'RUN_ASYNC', { mode: 'throw-error' }), {
        ok: false,
        failure: { kind: 'io', message: 'wrapped: disk full' },
      })
      const cancelling = sys.ask(it, 'RUN_ASYNC', { mode: 'cancel' })
      await turns(1)
      sys.send(it, { type: 'CLOSE' })
      const cancelledOutcome = await cancelling
      strictEqual(!cancelledOutcome.ok && cancelledOutcome.failure.kind, 'abandoned')
      await rest()
      strictEqual(caughtCancelled, true)
      strictEqual(wrappedCancelled, false)
      sys.stop()
    },
  ],
  [
    'isRefusal inside an answered(...) draft updater rethrows refusals with zero defects while uncaught plain errors emit a defect',
    async () => {
      type DraftAsks = {
        APPLY: {
          args: { mode: 'refuse' | 'plain-error' }
          answer: 'applied'
          refuses: { gone: { id: string } }
        }
      }
      const traced: string[] = []
      const nonRefusalCaught: unknown[] = []
      const draftBox = state<{ data: { count: number } }, never, DraftAsks>()({
        data: { count: 0 },
        answers: {
          APPLY: async ({ mode }, { refuse }) => {
            await turns(1)
            return answered('applied' as const, {
              data: (d) => {
                d.count++
                try {
                  if (mode === 'refuse') throw refuse('gone', 'missing in draft', { id: 'd-1' })
                  throw new Error('draft boom')
                } catch (err) {
                  if (isRefusal(err)) throw err
                  nonRefusalCaught.push(err)
                  throw err
                }
              },
            })
          },
        },
      })
      const sys = system({
        side: 'backend',
        trace: (line) => {
          if (line.startsWith('DEFECT')) traced.push(line)
        },
      })
      const it = sys.start('draftBox', draftBox)
      deepStrictEqual(await sys.ask(it, 'APPLY', { mode: 'refuse' }), {
        ok: false,
        failure: { kind: 'gone', message: 'missing in draft', id: 'd-1' },
      })
      strictEqual(sys.read(it).data.count, 0)
      strictEqual(traced.length, 0)
      strictEqual(nonRefusalCaught.length, 0)

      const failedOutcome = await sys.ask(it, 'APPLY', { mode: 'plain-error' })
      strictEqual(failedOutcome.ok, false)
      strictEqual(!failedOutcome.ok && failedOutcome.failure.kind, 'failed')
      strictEqual(sys.read(it).data.count, 0)
      strictEqual(nonRefusalCaught.length, 1)
      strictEqual(traced.length, 1)
      ok(traced[0]?.includes('draft boom'), traced[0])
      sys.stop()
    },
  ],
  [
    'single-arg answered(answer) delivers sync and async answers without changing state or notifying subscribers',
    async () => {
      type ReadOnlyAsks = {
        SYNC: { args: {}; answer: Record<string, unknown> }
        ASYNC: { args: {}; answer: unknown }
        UNDEF: { args: {}; answer: undefined }
        EXPLICIT_UNDEF: { args: {}; answer: number }
        NESTED: { args: {}; answer: unknown }
      }
      let invariantRuns = 0
      const reader = state<{ data: { count: number } }, never, ReadOnlyAsks>()({
        data: { count: 7 },
        invariants: {
          positive: ({ data }) => {
            invariantRuns += 1
            return data.count > 0
          },
        },
        answers: {
          SYNC: () => answered({ count: 7 }),
          ASYNC: async () => {
            await new Promise<void>((resolve) => nextTurn(resolve))
            return answered({ ok: true, nested: [1, 2] })
          },
          UNDEF: () => answered(undefined),
          EXPLICIT_UNDEF: () => answered(42, undefined),
          NESTED: () => answered(answered(1, { data: { count: 99 } })),
        },
      })
      const steps: Array<{ changed: readonly string[] }> = []
      const sys = system({
        side: 'backend',
        invariants: true,
        log: (entry) => {
          steps.push({ changed: Object.keys(entry.changed) })
        },
      })
      const it = sys.start('reader', reader)
      strictEqual(invariantRuns, 1)
      steps.length = 0
      let notifications = 0
      sys.subscribe(() => {
        notifications += 1
      })
      deepStrictEqual(await sys.ask(it, 'SYNC', {}), { ok: true, value: { count: 7 } })
      deepStrictEqual(await sys.ask(it, 'ASYNC', {}), { ok: true, value: { ok: true, nested: [1, 2] } })
      deepStrictEqual(await sys.ask(it, 'UNDEF', {}), { ok: true, value: undefined })
      deepStrictEqual(await sys.ask(it, 'EXPLICIT_UNDEF', {}), { ok: true, value: 42 })
      const nestedOut = await sys.ask(it, 'NESTED', {})
      strictEqual(nestedOut.ok, true)
      deepStrictEqual(nestedOut.value, answered(1, { data: { count: 99 } }))
      strictEqual(sys.read(it).data.count, 7)
      strictEqual(notifications, 0)
      strictEqual(invariantRuns, 1)
      ok(steps.length >= 4)
      ok(steps.every((s) => s.changed.length === 0))
      sys.stop()
    },
  ],
]

/** Three asks that each add one after work of their own, and one that closes, under every ordering. */
const racing = (schedule: Schedule): (() => void) => {
  const sys = system({ side: 'backend', later: schedule.later })
  const it = sys.start(
    'counter',
    counter((label) => schedule.work(label, null)),
  )
  const outcomes: Array<{ ok: boolean }> = []
  for (const each of ['one', 'two', 'three'])
    void sys.ask(it, 'ADD_LATER', { after: each }).then((outcome) => {
      outcomes.push(outcome)
    })
  schedule.does('the user', [
    'closes',
    () => {
      void sys.ask(it, 'CLOSE', { reason: 'enough' })
    },
  ])
  return () => {
    strictEqual(outcomes.length, 3)
    // Every ask that was told it added did, and no other did: the count is exactly the answers that said so.
    strictEqual(sys.read(it).data.count, outcomes.filter((outcome) => outcome.ok).length)
  }
}

await run(checks, async (tally) => {
  await tally.every(
    'under every ordering of three such asks and a close, the count is exactly the answers that said they added',
    () => explore(racing),
  )
  const seen = new Set<string>()
  await tally.every(
    'under every ordering of a put and a remove, a put that is answered was stored, and one that was not says the id had gone',
    () => explore(putAndRemove('PUT', seen)),
  )
  // Both ways it can go were run, or the check before proved only one of them.
  await tally.check('and both ways it can go were run', () => {
    deepStrictEqual([...seen].sort(), ['gone', 'put'])
  })
  await tally.check(
    'exploring finds the ordering in which a put that checks only before its work is answered for nothing stored',
    async () => {
      const found = await explore(putAndRemove('PUT_CARELESSLY', new Set()))
      ok(
        found.failure && String(found.failure.error).includes('true'),
        found.failure ? String(found.failure.error).split('\n')[0] : `no ordering failed in ${found.orderings}`,
      )
    },
  )
})
