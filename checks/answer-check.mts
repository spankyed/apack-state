// An ask that changes something as it answers: `answered(answer, next)`. The answer and the change are one thing.
// Whoever asked is never told of a change that was not made, and never sees the answer ahead of the change.
//
//   npx vitest run answer
import { deepStrictEqual, ok, strictEqual } from 'node:assert'
import { explore, type Schedule } from '@apackdev/orderings'
import { rest, run, system } from './checks.mts'
import { answered, Cancelled, given, forNet, isRefusal, type StepLog, type WorkFailure } from '../src/index.ts'
import { createInspector } from '../src/inspect.ts'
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

      // A plain async answer that rejects after its answering state left must not burn a spurious post-exit step.
      let rejectLater!: (err: Error) => void
      const logs: StepLog[] = []
      const sys2 = system({ side: 'backend', log: (l) => logs.push(l) })
      const svc = sys2.start(
        'svc',
        state<{ states: { open: {}; closed: {} } }, { type: 'CLOSE' }, { FAIL_LATER: { args: {}; answer: string } }>()({
          initial: 'open',
          states: {
            open: {
              on: { CLOSE: () => ({ at: 'closed' }) },
              answers: {
                FAIL_LATER: () =>
                  new Promise<string>((_res, rej) => {
                    rejectLater = rej
                  }),
              },
            },
            closed: {},
          },
        }),
      )
      const pending = sys2.ask(svc, 'FAIL_LATER', {})
      sys2.send(svc, { type: 'CLOSE' })
      const out = await pending
      strictEqual(!out.ok && out.failure.kind, 'abandoned')
      const stepsBeforeReject = logs.length
      rejectLater(new Error('late boom'))
      await rest()
      strictEqual(logs.length, stepsBeforeReject)
      sys2.stop()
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
  [
    'two-phase answer runs work off-transaction and done inside host.transact with tell, broadcast, progress, and single inspector edge',
    async () => {
      type Net = {
        systems: {}
        surfaces: { packs: { events: { type: 'INSTALLED'; id: string } } }
        views: {}
        peers: { bus: { events: { type: 'PACK_STARTED'; id: string } } }
      }
      type Asks = {
        INSTALL: { args: { slug: string }; answer: { slug: string; id: string }; progress: string }
        PING: { args: {}; answer: string }
      }
      const inspector = createInspector()
      let txDepth = 0
      const observed: string[] = []
      const busEvents: unknown[] = []
      const progressSeen: string[] = []
      const sys = system<Net>({
        side: 'backend',
        ...inspector.hooks('backend'),
        transact: (fn) => {
          txDepth++
          try {
            return fn()
          } finally {
            txDepth--
          }
        },
      })
      sys.peer('bus', (ev) => busEvents.push(ev))
      let savedProgress!: (u: string) => void
      const svc = forNet<Net>()<{ data: { installed: string[] } }, never, Asks>()({
        data: { installed: [] },
        answers: (answer) => ({
          PING: () => 'pong',
          INSTALL: answer('INSTALL', {
            work: async ({ slug }, { progress }) => {
              savedProgress = progress
              observed.push(`work:tx=${txDepth}`)
              progress(`downloading:${slug}`)
              await new Promise<void>((resolve) => nextTurn(resolve))
              return { id: `pack-${slug}` }
            },
            done: (outcome, { data, tell, broadcast, args }) => {
              observed.push(`done:tx=${txDepth}`)
              ok(outcome.ok)
              tell({ peer: 'bus' }, { type: 'PACK_STARTED', id: outcome.value.id })
              broadcast('packs', { type: 'INSTALLED', id: outcome.value.id })
              return answered(
                { slug: args.slug, id: outcome.value.id },
                { data: { installed: [...data.installed, outcome.value.id] } },
              )
            },
          }),
        }),
      })
      const h = sys.start('svc', svc)
      deepStrictEqual(await sys.ask(h, 'PING', {}), { ok: true, value: 'pong' })
      const out = await sys.ask(h, 'INSTALL', { slug: 'git' }, (u) => progressSeen.push(...u))
      deepStrictEqual(out, { ok: true, value: { slug: 'git', id: 'pack-git' } })
      deepStrictEqual(observed, ['work:tx=0', 'done:tx=2'])
      deepStrictEqual(sys.read(h).data.installed, ['pack-git'])
      deepStrictEqual(busEvents, [{ type: 'PACK_STARTED', id: 'pack-git' }])
      deepStrictEqual(progressSeen, ['downloading:git'])
      // Late progress after settlement is ignored, and progress works when caller passes no `hears` callback —
      // without opening any extra transactions or empty progress StepLogs.
      savedProgress('after-done')
      await rest()
      deepStrictEqual(progressSeen, ['downloading:git'])
      strictEqual(
        inspector.steps.some((s) => s.log.sent.some((m) => m.kind === 'progress')),
        false,
      )
      deepStrictEqual(await sys.ask(h, 'INSTALL', { slug: 'bare' }), {
        ok: true,
        value: { slug: 'bare', id: 'pack-bare' },
      })
      deepStrictEqual(inspector.defects, [])
      // Exactly one causal `answer` edge per ask (no duplicate `since` + `opId` edge) and zero leaked in-flight asks.
      const answerEdges = inspector.edges.filter((e) => e.kind === 'answer' && e.name === 'INSTALL')
      strictEqual(answerEdges.length, 2)
      ok(answerEdges[0]!.opId !== undefined)
      deepStrictEqual(inspector.inFlight(), [])
      await rest()
      strictEqual(sys.idle(), true)
      sys.stop()
    },
  ],
  [
    'two-phase prepare receives frozen args, snapshot, and step-stamped now, and refuses before launching work',
    async () => {
      type Asks = {
        RUN: { args: { nested: { id: string } }; answer: string; refuses: 'busy' }
      }
      let workCalls = 0
      const seen: Array<{ blocked: string; now: number; frozen: boolean }> = []
      const sys = system({ side: 'backend', clock: { now: () => 42, after: () => () => {} } })
      const svc = state<{ data: { blocked: string } }, never, Asks>()({
        data: { blocked: 'locked' },
        answers: (answer) => ({
          RUN: answer('RUN', {
            prepare: (args, { data, snapshot, now, refuse }) => {
              seen.push({
                blocked: snapshot.data.blocked,
                now,
                frozen: Object.isFrozen(args) && Object.isFrozen(args.nested),
              })
              if (args.nested.id === data.blocked) throw refuse('busy', 'id is locked')
              return `${args.nested.id}@${now}`
            },
            work: async (input) => {
              workCalls++
              return input
            },
            done: (outcome, { args }) => {
              strictEqual(Object.isFrozen(args), true)
              strictEqual(Object.isFrozen(args.nested), true)
              return `${outcome.ok ? outcome.value : 'err'}:${args.nested.id}`
            },
          }),
        }),
      })
      const h = sys.start('svc', svc)
      const locked = await sys.ask(h, 'RUN', { nested: { id: 'locked' } })
      strictEqual(!locked.ok && locked.failure.kind, 'busy')
      strictEqual(workCalls, 0)
      const callerArg = { nested: { id: 'a' } }
      const pending = sys.ask(h, 'RUN', callerArg)
      // Mutating the caller's object does not leak into done, and caller's own object stays unfrozen.
      callerArg.nested.id = 'mutated'
      deepStrictEqual(await pending, { ok: true, value: 'a@42:a' })
      strictEqual(Object.isFrozen(callerArg), false)
      deepStrictEqual(seen, [
        { blocked: 'locked', now: 42, frozen: true },
        { blocked: 'locked', now: 42, frozen: true },
      ])
      sys.stop()
    },
  ],
  [
    'two-phase prepare throws when reading now without a clock and rejects async prepare or done with defects',
    async () => {
      type Asks = {
        NO_CLOCK: { args: {}; answer: number }
        ASYNC_PREP: { args: {}; answer: string }
        ASYNC_DONE: { args: {}; answer: string }
      }
      const defects: string[] = []
      const sys = system({ side: 'backend', onDefect: (d) => defects.push(d.message) })
      const svc = state<{}, never, Asks>()({
        answers: (answer) => ({
          NO_CLOCK: answer('NO_CLOCK', {
            prepare: (_, { now }) => now,
            work: async (n) => n,
            done: (o) => (o.ok ? o.value : 0),
          }),
          ASYNC_PREP: answer('ASYNC_PREP', {
            prepare: (async () => {
              throw new Error('async prep boom')
            }) as unknown as () => string,
            work: async () => 'never',
            done: () => 'never',
          }),
          ASYNC_DONE: answer('ASYNC_DONE', {
            work: async () => 'ok',
            done: (async () => {
              throw new Error('async done boom')
            }) as unknown as () => string,
          }),
        }),
      })
      const h = sys.start('svc', svc)
      const noClock = await sys.ask(h, 'NO_CLOCK', {})
      strictEqual(!noClock.ok && noClock.failure.kind, 'failed')
      const badPrep = await sys.ask(h, 'ASYNC_PREP', {})
      strictEqual(!badPrep.ok && badPrep.failure.kind, 'failed')
      const badDone = await sys.ask(h, 'ASYNC_DONE', {})
      strictEqual(!badDone.ok && badDone.failure.kind, 'failed')
      ok(defects.some((m) => m.includes('prepare returned a Promise')))
      ok(defects.some((m) => m.includes('done returned a Promise')))
      await rest()
      sys.stop()
    },
  ],
  [
    'two-phase done handles sync and async work failures and rolls back refusals, throws, and failed changes atomically',
    async () => {
      type Net = { systems: {}; surfaces: {}; views: {}; peers: { audit: { events: { type: 'LOG'; id: string } } } }
      type Asks = {
        RUN: {
          args: { mode: 'sync-throw' | 'async-reject' | 'done-refuse' | 'done-throw' | 'bad-change' }
          answer: string
          refuses: 'bad'
        }
      }
      const peerSeen: unknown[] = []
      const traces: string[] = []
      const sys = system<Net>({ side: 'backend', trace: (line) => traces.push(line) })
      sys.peer('audit', (ev) => peerSeen.push(ev))
      const svc = forNet<Net>()<{ data: { n: number } }, never, Asks>()({
        data: { n: 0 },
        answers: (answer) => ({
          RUN: answer('RUN', {
            work: ({ mode }) => {
              if (mode === 'sync-throw') throw new Error('sync boom')
              if (mode === 'async-reject') return Promise.reject(new Error('async boom'))
              return Promise.resolve(mode)
            },
            done: (outcome, { tell, refuse }) => {
              tell({ peer: 'audit' }, { type: 'LOG', id: 'attempt' })
              if (!outcome.ok) {
                strictEqual(outcome.failure.kind, 'failed')
                throw refuse('bad', outcome.failure.message)
              }
              if (outcome.value === 'done-refuse') throw refuse('bad', 'rejected in done')
              if (outcome.value === 'done-throw') throw new Error('unexpected crash')
              if (outcome.value === 'bad-change') return answered('ok', { at: 'nonexistent' } as never)
              return 'ok'
            },
          }),
        }),
      })
      const h = sys.start('svc', svc)
      const syncFail = await sys.ask(h, 'RUN', { mode: 'sync-throw' })
      strictEqual(!syncFail.ok && syncFail.failure.kind, 'bad')
      strictEqual(!syncFail.ok && syncFail.failure.message, 'sync boom')
      const asyncFail = await sys.ask(h, 'RUN', { mode: 'async-reject' })
      strictEqual(!asyncFail.ok && asyncFail.failure.kind, 'bad')
      strictEqual(!asyncFail.ok && asyncFail.failure.message, 'async boom')
      traces.length = 0
      const doneRefuse = await sys.ask(h, 'RUN', { mode: 'done-refuse' })
      strictEqual(!doneRefuse.ok && doneRefuse.failure.kind, 'bad')
      strictEqual(
        traces.some((t) => t.includes('failed answering')),
        false,
      )
      const doneThrow = await sys.ask(h, 'RUN', { mode: 'done-throw' })
      strictEqual(!doneThrow.ok && doneThrow.failure.kind, 'failed')
      strictEqual(
        traces.some((t) => t.includes('failed answering RUN in done: unexpected crash')),
        true,
      )
      const badChange = await sys.ask(h, 'RUN', { mode: 'bad-change' })
      strictEqual(!badChange.ok && badChange.failure.kind, 'failed')
      // Every failed/refused/bad-change done rolled back its peer tell!
      deepStrictEqual(peerSeen, [])
      sys.stop()
    },
  ],
  [
    'two-phase port cancel aborts work signal and drops answer immediately, while still settling done once work ends',
    async () => {
      type Asks = { SLOW: { args: {}; answer: string; progress: string } }
      const inspector = createInspector()
      let sendProgress!: (u: string) => void
      let release!: () => void
      let workSignal: AbortSignal | undefined
      let doneCalls = 0
      let portDoneCount = 0
      const progressSeen: unknown[] = []
      const sys = system({ side: 'backend', ...inspector.hooks('backend') })
      const svc = state<{}, never, Asks>()({
        answers: (answer) => ({
          SLOW: answer('SLOW', {
            work: (_, { signal, progress }) => {
              workSignal = signal
              sendProgress = progress
              return new Promise<string>((resolve) => {
                release = () => resolve('late')
              })
            },
            done: () => {
              doneCalls++
              return 'done'
            },
          }),
        }),
      })
      sys.start('svc', svc)
      let portOutcome: { ok: boolean; failure?: { kind: string; message: string } } | undefined
      const cancelPort = sys.port.ask(
        'svc',
        'SLOW',
        {},
        (u) => progressSeen.push(u),
        (o) => {
          portDoneCount++
          portOutcome = o as typeof portOutcome
        },
        { origin: { from: 'window', step: 1 } },
      )
      ok(workSignal)
      strictEqual(workSignal.aborted, false)
      strictEqual(sys.idle(), false)
      cancelPort({ origin: { from: 'window', step: 2 } })
      strictEqual(workSignal.aborted, true)
      // Caller receives abandoned immediately, while `sys.idle()` stays `false` because `done` is still owed!
      strictEqual(portDoneCount, 1)
      strictEqual(portOutcome?.ok, false)
      strictEqual(portOutcome?.failure?.kind, 'abandoned')
      strictEqual(portOutcome?.failure?.message, 'Whoever asked has gone')
      strictEqual(sys.idle(), false)
      // Late progress after caller cancel is ignored.
      sendProgress('too-late')
      deepStrictEqual(progressSeen, [])
      // Once `work` finishes, `done` still runs (answering state is alive), clears inspector inFlight, and records cancel origin.
      release()
      await rest()
      strictEqual(doneCalls, 1)
      strictEqual(portDoneCount, 1)
      strictEqual(sys.idle(), true)
      deepStrictEqual(inspector.inFlight(), [])
      ok(
        inspector.steps.some((s) =>
          s.log.handled.some(
            (h) => h.kind === 'answer' && h.cancelled === true && h.origin?.from === 'window' && h.origin.step === 2,
          ),
        ),
      )
      sys.stop()
    },
  ],
  [
    'two-phase answer cancels on state exit without burning an empty step',
    async () => {
      type Asks = { SLOW: { args: {}; answer: string } }
      let release!: () => void
      let doneCalls = 0
      const logs: Array<{ number: number; handled: readonly unknown[] }> = []
      const sys = system({ side: 'backend', log: (l) => logs.push({ number: l.number, handled: l.handled }) })
      const svc = state<{ states: { open: {}; closed: {} } }, { type: 'CLOSE' }, Asks>()({
        initial: 'open',
        states: {
          open: {
            on: { CLOSE: () => ({ at: 'closed' }) },
            answers: (answer) => ({
              SLOW: answer('SLOW', {
                work: () =>
                  new Promise<string>((resolve) => {
                    release = () => resolve('ok')
                  }),
                done: () => {
                  doneCalls++
                  return 'ok'
                },
              }),
            }),
          },
          closed: {},
        },
      })
      const h = sys.start('svc', svc)
      const asked = sys.ask(h, 'SLOW', {})
      const stepsBeforeClose = logs.length
      sys.send(h, { type: 'CLOSE' })
      // Only the single CLOSE step ran (no extra `answer` step queued by cancelAsk on state exit).
      strictEqual(logs.length, stepsBeforeClose + 1)
      const out = await asked
      strictEqual(!out.ok && out.failure.kind, 'abandoned')
      const stepsBeforeRelease = logs.length
      release()
      await rest()
      strictEqual(doneCalls, 0)
      strictEqual(logs.length, stepsBeforeRelease)
      sys.stop()
    },
  ],
  [
    'two-phase answer turns away queued answer-done on host.limit and clears active.questions',
    async () => {
      type Asks = { SLOW: { args: {}; answer: string } }
      let releaseLimited!: () => void
      const limitedLogs: Array<{ sent: readonly { kind: string }[] }> = []
      const limited = system({ side: 'backend', limit: 2, log: (l) => limitedLogs.push({ sent: l.sent }) })
      const lh = limited.start(
        'svc',
        state<{}, never, Asks>()({
          answers: (answer) => ({
            SLOW: answer('SLOW', {
              work: () =>
                new Promise<string>((resolve) => {
                  releaseLimited = () => resolve('ok')
                }),
              done: () => 'ok',
            }),
          }),
        }),
      )
      const limitedAsk = limited.ask(lh, 'SLOW', {})
      releaseLimited()
      const limitedOut = await limitedAsk
      strictEqual(!limitedOut.ok && limitedOut.failure.kind, 'unavailable')
      limited.stop()
      // Because turnAway removed the question from active.questions, stop emits no bogus `abandoned` sent entry.
      strictEqual(
        limitedLogs.some((l) => l.sent.some((s) => s.kind === 'abandoned')),
        false,
      )
    },
  ],
  [
    'two-phase answer skips launching work when the answering state exits later in the same arriving step',
    async () => {
      type Asks = { FAST: { args: {}; answer: string } }
      let workCalls = 0
      let doneCalls = 0
      const sys = system({ side: 'backend' })
      const svc = sys.start(
        'svc',
        state<{ states: { open: {}; closed: {} } }, { type: 'CLOSE' }, Asks>()({
          initial: 'open',
          states: {
            open: {
              on: { CLOSE: () => ({ at: 'closed' }) },
              answers: (answer) => ({
                FAST: answer('FAST', {
                  work: async () => {
                    workCalls++
                    return 'v'
                  },
                  done: () => {
                    doneCalls++
                    return 'v'
                  },
                }),
              }),
            },
            closed: {},
          },
        }),
      )
      sys.start(
        'driver',
        state<{}>()({
          run: async ({ ask, tell }) => {
            const p = ask(svc, 'FAST', {})
            tell(svc, { type: 'CLOSE' })
            await p
          },
          failed: () => {},
        }),
      )
      await rest()
      strictEqual(workCalls, 0)
      strictEqual(doneCalls, 0)
      sys.stop()
    },
  ],
  [
    'two-phase answer skips stale answer-done without burning a step when state exits during progress handover',
    async () => {
      type Asks = { FAST: { args: {}; answer: string; progress: string } }
      let workCalls = 0
      let doneCalls = 0
      const logs: Array<{ handled: readonly unknown[]; sent: readonly unknown[] }> = []
      const sys = system({ side: 'backend', log: (l) => logs.push({ handled: l.handled, sent: l.sent }) })
      const svc = sys.start(
        'svc',
        state<{ states: { open: {}; closed: {} } }, { type: 'CLOSE' }, Asks>()({
          initial: 'open',
          states: {
            open: {
              on: { CLOSE: () => ({ at: 'closed' }) },
              answers: (answer) => ({
                FAST: answer('FAST', {
                  work: async (_, { progress }) => {
                    workCalls++
                    progress('tick')
                    return 'v'
                  },
                  done: () => {
                    doneCalls++
                    return 'v'
                  },
                }),
              }),
            },
            closed: {},
          },
        }),
      )
      const out = await sys.ask(svc, 'FAST', {}, () => {
        sys.send(svc, { type: 'CLOSE' })
      })
      strictEqual(!out.ok && out.failure.kind, 'abandoned')
      strictEqual(workCalls, 1)
      strictEqual(doneCalls, 0)
      strictEqual(logs.length, 3)
      ok(logs.every((l) => l.handled.length > 0 || l.sent.length > 0))
      sys.stop()
    },
  ],
  [
    'two-phase answer cancels cleanly inside case answer-done when port caller aborts during progress handover',
    async () => {
      type Asks = {
        FAST: { args: {}; answer: string; progress: string }
        HOLD: { args: {}; answer: string }
      }
      const inspector = createInspector()
      const frameQueue: Array<() => void> = []
      let releaseFast!: () => void
      let releaseHold!: () => void
      let doneCalls = 0
      const sys = system({
        side: 'backend',
        frame: (fn) => frameQueue.push(fn),
        ...inspector.hooks('backend'),
      })
      const svc = sys.start(
        'svc',
        state<{}, never, Asks>()({
          answers: (answer) => ({
            FAST: answer('FAST', {
              work: async (_, { progress }) => {
                progress('tick')
                await new Promise<void>((r) => {
                  releaseFast = r
                })
                return 'v'
              },
              done: () => {
                doneCalls++
                return 'v'
              },
            }),
            HOLD: answer('HOLD', {
              work: () =>
                new Promise<string>((resolve) => {
                  releaseHold = () => resolve('held')
                }),
              done: () => {
                doneCalls++
                return 'held'
              },
            }),
          }),
        }),
      )
      let portOutcome: { ok: boolean; failure?: { kind: string; message: string } } | undefined
      const cancelPort = sys.port.ask(
        'svc',
        'HOLD',
        {},
        () => {},
        (o) => {
          portOutcome = o as typeof portOutcome
        },
        { origin: { from: 'window', step: 1 } },
      )
      const fastAsk = sys.ask(svc, 'FAST', {}, () => {
        cancelPort({ origin: { from: 'window', step: 2 } })
      })
      releaseHold()
      await new Promise<void>((r) => nextTurn(r))
      releaseFast()
      await fastAsk
      for (const fn of frameQueue.splice(0)) fn()
      await rest()
      // Both FAST and HOLD settle `done` because the answering state stayed alive; HOLD's answer is dropped as abandoned.
      strictEqual(doneCalls, 2)
      strictEqual(portOutcome?.ok, false)
      strictEqual(portOutcome?.failure?.kind, 'abandoned')
      strictEqual(portOutcome?.failure?.message, 'Whoever asked has gone')
      ok(
        inspector.steps.some((s) =>
          s.log.handled.some(
            (h) =>
              h.kind === 'answer' &&
              h.name === 'HOLD' &&
              h.cancelled === true &&
              h.origin?.from === 'window' &&
              h.origin.step === 2,
          ),
        ),
      )
      deepStrictEqual(inspector.inFlight(), [])
      sys.stop()
    },
  ],
  [
    'two-phase done supports single-arg answered(v), rootSignal, afterTransact, and rejects custom thenables in prepare and done',
    async () => {
      type Asks = {
        RAW: { args: {}; answer: unknown }
        RAW_PREP: { args: { k: string }; answer: unknown }
        VOID_PREP: { args: {}; answer: number }
        THEN_PREP: { args: {}; answer: number }
        THEN_DONE: { args: {}; answer: number }
      }
      const defects: string[] = []
      let notifications = 0
      let afterTxCalls = 0
      let sawRootSignal = false
      const thenKey = 'th' + 'en'
      const makeThenable = (v: number) =>
        Object.fromEntries([[thenKey, (res: (x: number) => void) => res(v)]]) as unknown as number
      const svc = state<{ data: { n: number } }, never, Asks>()({
        data: { n: 5 },
        answers: (answer) => ({
          RAW: answer('RAW', {
            work: async () => ({ raw: 1 }) as unknown,
            done: (out, { rootSignal }) => {
              sawRootSignal = !rootSignal.aborted
              return answered(out.ok ? out.value : null)
            },
          }),
          RAW_PREP: answer('RAW_PREP', {
            prepare: (args, { data }) => `${args.k}:${data.n}`,
            work: async (s) => ({ s }) as unknown,
            done: (out) => answered(out.ok ? out.value : null),
          }),
          VOID_PREP: answer('VOID_PREP', {
            prepare: () => undefined,
            work: async () => 7,
            done: (out) => (out.ok ? out.value : 0),
          }),
          THEN_PREP: answer('THEN_PREP', {
            prepare: () => makeThenable(1),
            work: async (v) => v,
            done: (out) => (out.ok ? out.value : 0),
          }),
          THEN_DONE: answer('THEN_DONE', {
            work: async () => 1,
            done: () => makeThenable(2),
          }),
        }),
      })
      const steps: StepLog[] = []
      const sys = system({
        side: 'backend',
        onDefect: (d) => defects.push(d.message),
        afterTransact: () => {
          afterTxCalls++
        },
        log: (entry) => steps.push(entry),
      })
      const h = sys.start('svc', svc)
      sys.subscribe(() => {
        notifications++
      })
      const beforeTx = afterTxCalls
      const r1 = await sys.ask(h, 'RAW', {})
      const r2 = await sys.ask(h, 'RAW_PREP', { k: 'a' })
      const r3 = await sys.ask(h, 'VOID_PREP', {})
      strictEqual(r1.ok, true)
      deepStrictEqual(r1.value, { raw: 1 })
      strictEqual(r2.ok, true)
      deepStrictEqual(r2.value, { s: 'a:5' })
      strictEqual(r3.ok, true)
      strictEqual(r3.value, 7)
      strictEqual(sawRootSignal, true)
      strictEqual(notifications, 0)
      ok(afterTxCalls >= beforeTx + 3)
      ok(steps.slice(1).every((s) => Object.keys(s.changed).length === 0))

      const tp = await sys.ask(h, 'THEN_PREP', {})
      strictEqual(tp.ok, false)
      const td = await sys.ask(h, 'THEN_DONE', {})
      strictEqual(td.ok, false)
      ok(defects.some((m) => m.includes('prepare returned a Promise')))
      ok(defects.some((m) => m.includes('done returned a Promise')))
      sys.stop()
    },
  ],
  [
    'sys.stop() with second-started local caller in-flight on two-phase ask causes no re-entrant handOver or spurious post-stop step',
    async () => {
      type Net = {
        systems: { svc: { events: never; asks: { SLOW: { args: {}; answer: string; progress: string } } } }
        surfaces: {}
        views: {}
      }
      let inTx = false
      let txCount = 0
      let reentrantProgress = false
      const frameQueue: Array<() => void> = []
      const logged: StepLog[] = []
      const sys = system<Net>({
        side: 'backend',
        frame: (fn) => frameQueue.push(fn),
        transact: (fn) => {
          txCount++
          inTx = true
          try {
            return fn()
          } finally {
            inTx = false
          }
        },
        log: (s) => logged.push(s),
      })
      const emitters: Array<(v: string) => void> = []
      const svc = forNet<Net>()<{}, never, { SLOW: { args: {}; answer: string; progress: string } }>()({
        answers: (answer) => ({
          SLOW: answer('SLOW', {
            work: async (_args, { progress }) => {
              emitters.push(progress)
              return await new Promise<string>(() => {})
            },
            done: () => 'never',
          }),
        }),
      })
      const caller = forNet<Net>()<{ states: { asking: {} } }, never>()({
        initial: 'asking',
        states: {
          asking: {
            run: async ({ ask }) => {
              await ask('svc', 'SLOW', {}, () => {
                if (inTx) reentrantProgress = true
              })
            },
            failed: () => {},
          },
        },
      })
      // Start svc FIRST, then caller SECOND so sys.stop() ends caller before svc!
      const svcH = sys.start('svc', svc)
      sys.start('caller', caller)
      const extAsk = sys.ask(svcH, 'SLOW', {}, () => {
        if (inTx) reentrantProgress = true
      })
      await new Promise<void>((r) => nextTurn(r))
      // Buffer progress via host.frame right before sys.stop(): because extAsk's signal is not aborted when caller
      // ends, a re-entrant handOver() inside host.transact would flush extAsk's progress and set reentrantProgress!
      for (const emit of emitters) emit('pending-before-stop')
      const txBeforeStop = txCount
      const stepsBeforeStop = logged.length
      sys.stop()
      await extAsk
      for (const flushFrame of frameQueue.splice(0)) flushFrame()
      await new Promise<void>((r) => nextTurn(r))
      strictEqual(reentrantProgress, false)
      // Exactly 1 stop step/transaction — NO spurious extra answer step after sys.stop()!
      strictEqual(txCount - txBeforeStop, 1)
      strictEqual(logged.length - stepsBeforeStop, 1)
      strictEqual(sys.idle(), true)
    },
  ],
  [
    'two-phase work progress streams 100 ticks with zero extra transactions, stays under host.limit, and isolates throwing progress callbacks',
    async () => {
      type Asks = {
        STREAM: { args: { ticks: number }; answer: number; progress: number }
      }
      let txDepth = 0
      let outerTx = 0
      const defects: string[] = []
      const sys = system({
        side: 'backend',
        limit: 10,
        transact: (fn) => {
          txDepth++
          if (txDepth === 1) outerTx++
          try {
            return fn()
          } finally {
            txDepth--
          }
        },
        onDefect: (d) => defects.push(d.message),
      })
      const svc = sys.start(
        'svc',
        state<{}, never, Asks>()({
          answers: (answer) => ({
            STREAM: answer('STREAM', {
              work: async ({ ticks }, { progress }) => {
                for (let i = 0; i < ticks; i++) progress(i)
                return ticks
              },
              done: (out) => (out.ok ? out.value : 0),
            }),
          }),
        }),
      )
      const txBefore = outerTx
      const heard: number[] = []
      const r1 = await sys.ask(svc, 'STREAM', { ticks: 100 }, (u) => heard.push(...u))
      strictEqual(r1.ok && r1.value, 100)
      strictEqual(heard.length, 100)
      // Exactly 2 steps (ask arrive + answer-done) — 100 progress ticks opened ZERO transactions!
      strictEqual(outerTx - txBefore, 2)
      // Also with no `hears` callback: zero transactions burned and zero defects.
      const r2 = await sys.ask(svc, 'STREAM', { ticks: 100 })
      strictEqual(r2.ok && r2.value, 100)
      strictEqual(outerTx - txBefore, 4)
      // Throwing port progress callback is isolated as a Defect with ref attribution.
      const portOut = await new Promise<unknown>((resolve) => {
        sys.port.ask(
          'svc',
          'STREAM',
          { ticks: 1 },
          () => {
            throw new Error('progress boom')
          },
          (o) => resolve(o),
        )
      })
      deepStrictEqual(portOut, { ok: true, value: 1 })
      ok(defects.some((m) => m.includes('what hears progress threw: progress boom')))
      await rest()
      strictEqual(sys.idle(), true)
      sys.stop()
    },
  ],
  [
    'two-phase arriving step lost() settles ask with #184 unknown-outcome failed refusal and never launches work',
    async () => {
      type Asks = { SLOW: { args: {}; answer: string } }
      const failSecondOuter = (why: string) => {
        let depth = 0
        let outer = 0
        return <T,>(fn: () => T): T => {
          depth++
          if (depth === 1) outer++
          try {
            const out = fn()
            if (depth === 1 && outer === 2) throw new Error(why)
            return out
          } finally {
            depth--
          }
        }
      }
      let workCalls = 0
      const logs: StepLog[] = []
      const sys = system({
        side: 'backend',
        log: (l) => logs.push(l),
        onDefect: () => {},
        transact: failSecondOuter('disk io error'),
      })
      const svc = sys.start(
        'svc',
        state<{}, never, Asks>()({
          answers: (answer) => ({
            SLOW: answer('SLOW', {
              prepare: () => 'prepared',
              work: async () => {
                workCalls++
                return 'never'
              },
              done: () => 'never',
            }),
          }),
        }),
      )
      const out = await sys.ask(svc, 'SLOW', {})
      strictEqual(workCalls, 0)
      strictEqual(!out.ok && out.failure.kind, 'failed')
      ok(!out.ok && out.failure.message.includes('whether its rows were kept is unknown'))
      const lostEntry = logs.find((l) => l.status === 'lost')
      ok(lostEntry && lostEntry.sent.some((s) => s.kind === 'answer' && s.outcome === 'failed'))
      // Same lost path with no `log` callback configured: no secondary defect from logging.
      const noLogDefects: string[] = []
      const noLogSys = system({
        side: 'backend',
        onDefect: (d) => noLogDefects.push(d.message),
        transact: failSecondOuter('boom-no-log'),
      })
      const noLogSvc = noLogSys.start(
        'svc',
        state<{}, never, Asks>()({
          answers: (answer) => ({
            SLOW: answer('SLOW', { work: async () => 'never', done: () => 'never' }),
          }),
        }),
      )
      const noLogOut = await noLogSys.ask(noLogSvc, 'SLOW', {})
      strictEqual(!noLogOut.ok && noLogOut.failure.kind, 'failed')
      strictEqual(noLogDefects.length, 1)
    },
  ],
  [
    'two-phase same-step answering-state exit skips cancelAsk so commit flush never invokes handOver',
    async () => {
      type Asks = { SLOW: { args: {}; answer: string; progress: string } }
      type SameStepNet = { systems: {}; surfaces: {}; views: {}; peers: { mark: { events: { type: 'BETWEEN' } } } }
      const frameQueue: Array<() => void> = []
      const sys = system<SameStepNet>({ side: 'backend', frame: (fn) => frameQueue.push(fn) })
      let inFlush = false
      let handOverInFlush = false
      let emitPeer!: (v: string) => void
      sys.peer('mark', () => {
        inFlush = false
      })
      const peerSvc = sys.start(
        'peer',
        forNet<SameStepNet>()<{}, never, Asks>()({
          answers: (answer) => ({
            SLOW: answer('SLOW', {
              work: async (_, { progress }) => {
                emitPeer = progress
                return await new Promise<string>(() => {})
              },
              done: () => 'never',
            }),
          }),
        }),
      )
      const closingSvc = sys.start(
        'closing',
        forNet<SameStepNet>()<{ states: { open: {}; closed: {} } }, { type: 'CLOSE' }, Asks>()({
          initial: 'open',
          states: {
            open: {
              on: {
                CLOSE: (_event, { tell }) => {
                  emitPeer('buffered-during-close')
                  inFlush = true
                  tell({ peer: 'mark' }, { type: 'BETWEEN' })
                  return { at: 'closed' }
                },
              },
              answers: (answer) => ({ SLOW: answer('SLOW', { work: async () => 'never', done: () => 'never' }) }),
            },
            closed: {},
          },
        }),
      )
      const peerAsk = sys.ask(peerSvc, 'SLOW', {}, () => {
        if (inFlush) handOverInFlush = true
      })
      await new Promise<void>((r) => nextTurn(r))
      sys.start(
        'd',
        forNet<SameStepNet>()<{}>()({
          run: async ({ ask, tell }) => {
            const p = ask(closingSvc, 'SLOW', {})
            tell(closingSvc, { type: 'CLOSE' })
            await p
          },
          failed: () => {},
        }),
      )
      strictEqual(handOverInFlush, false)
      sys.stop()
      await peerAsk
    },
  ],
  [
    'two-phase port cancel after host.limit settles abandoned and turns away answer-done without defect',
    async () => {
      type Asks = { SLOW: { args: {}; answer: string } }
      const logs: StepLog[] = []
      const defects: string[] = []
      let release!: () => void
      const sys = system({
        side: 'backend',
        limit: 2,
        log: (l) => logs.push(l),
        onDefect: (d) => defects.push(d.message),
      })
      sys.start(
        'svc',
        state<{}, never, Asks>()({
          answers: (answer) => ({
            SLOW: answer('SLOW', {
              work: () =>
                new Promise<string>((resolve) => {
                  release = () => resolve('late')
                }),
              done: () => 'never',
            }),
          }),
        }),
      )
      let outcome: unknown
      const cancelPort = sys.port.ask(
        'svc',
        'SLOW',
        {},
        () => {},
        (o) => {
          outcome = o
        },
      )
      await new Promise<void>((r) => nextTurn(r))
      // Step 1 = start, Step 2 = ask arrive (limit: 2 reached!).
      cancelPort()
      strictEqual((outcome as { ok: boolean }).ok, false)
      strictEqual((outcome as { failure: { kind: string } }).failure.kind, 'abandoned')
      release()
      await new Promise<void>((r) => nextTurn(r))
      sys.stop()
      strictEqual(
        logs.some((l) => l.sent.some((s) => s.kind === 'abandoned')),
        false,
      )
      strictEqual(
        defects.some((m) => m.includes('unsettled')),
        false,
      )
    },
  ],
  [
    'two-phase same-step caller exit skips work and runs done with Cancelled',
    async () => {
      type Asks = { SLOW: { args: {}; answer: string } }
      let workCalls = 0
      let doneCalls = 0
      let failure: { kind: string; message: string; error: unknown } | undefined
      const sys = system({ side: 'backend' })
      const liveSvc = sys.start(
        'svc',
        state<{}, never, Asks>()({
          answers: (answer) => ({
            SLOW: answer('SLOW', {
              prepare: () => 'prepped',
              work: async () => {
                workCalls++
                return 'never'
              },
              done: (out) => {
                doneCalls++
                if (!out.ok) failure = out.failure
                return 'settled'
              },
            }),
          }),
        }),
      )
      sys.start(
        'caller',
        state<{ states: { open: {}; left: {} } }, { type: 'LEAVE' }>()({
          initial: 'open',
          states: {
            open: {
              run: async ({ ask, raise }) => {
                const p = ask(liveSvc, 'SLOW', {})
                raise({ type: 'LEAVE' })
                await p
              },
              failed: () => {},
              on: { LEAVE: () => ({ at: 'left' }) },
            },
            left: {},
          },
        }),
      )
      await new Promise<void>((r) => nextTurn(r))
      strictEqual(workCalls, 0)
      strictEqual(doneCalls, 1)
      strictEqual(failure?.kind, 'failed')
      strictEqual(failure?.message, 'SLOW was cancelled before it finished')
      ok(failure?.error instanceof Cancelled)
      strictEqual(sys.idle(), true)
      sys.stop()
    },
  ],
  [
    'two-phase same-step answering-state exit followed by lost() settles abandoned once with no duplicate sent entry',
    async () => {
      type Asks = { SLOW: { args: {}; answer: string } }
      const logs: StepLog[] = []
      let depth = 0
      let outer = 0
      let workCalls = 0
      const sys = system({
        side: 'backend',
        log: (l) => logs.push(l),
        onDefect: () => {},
        transact: (fn) => {
          depth++
          if (depth === 1) outer++
          try {
            const out = fn()
            if (depth === 1 && outer === 2) throw new Error('disk io error after exit')
            return out
          } finally {
            depth--
          }
        },
      })
      const svc = sys.start(
        'svc',
        state<{ states: { open: {}; closed: {} } }, { type: 'CLOSE' }, Asks>()({
          initial: 'open',
          states: {
            open: {
              on: { CLOSE: () => ({ at: 'closed' }) },
              answers: (answer) => ({
                SLOW: answer('SLOW', {
                  work: async () => {
                    workCalls++
                    return 'never'
                  },
                  done: () => 'never',
                }),
              }),
            },
            closed: {},
          },
        }),
      )
      let endCount = 0
      let outcome: unknown
      sys.start(
        'driver',
        state<{}>()({
          run: async ({ ask, tell }) => {
            const p = ask(svc, 'SLOW', {})
            tell(svc, { type: 'CLOSE' })
            outcome = await p
            endCount++
          },
          failed: () => {},
        }),
      )
      await new Promise<void>((r) => nextTurn(r))
      strictEqual(workCalls, 0)
      strictEqual(endCount, 1)
      strictEqual((outcome as { ok: boolean }).ok, false)
      strictEqual((outcome as { failure: { kind: string } }).failure.kind, 'abandoned')
      const lostEntry = logs.find((l) => l.status === 'lost')
      ok(lostEntry)
      const askSent = lostEntry.sent.filter((s) => s.kind === 'answer' || s.kind === 'abandoned')
      strictEqual(askSent.length, 1)
      strictEqual(askSent[0]!.kind, 'abandoned')
    },
  ],
  [
    'kept refusals via answered(refuse(...), next?) commit rows/broadcasts/data while thrown and bare returned refusals roll back, and refused next rolls back everything',
    async () => {
      type Net = {
        systems: {}
        surfaces: { ui: { events: { type: 'NOTE'; tag: string } } }
        views: {}
      }
      type Refusals = { refused: {}; busy: { readonly by: string } }
      type Asks = {
        SYNC: {
          args: { mode: 'throw' | 'bare' | 'keep' | 'keep-data' | 'keep-bad-next' }
          answer: unknown
          refuses: Refusals
        }
        ASYNC: { args: { mode: 'throw' | 'bare' | 'keep' | 'keep-data' }; answer: unknown; refuses: Refusals }
        TWO: {
          args: {
            mode:
              | 'prep-throw'
              | 'prep-bare'
              | 'prep-keep'
              | 'prep-keep-next'
              | 'done-throw'
              | 'done-bare'
              | 'done-keep'
              | 'done-keep-data'
              | 'done-keep-bad-next'
          }
          answer: unknown
          refuses: Refusals
        }
      }
      let committedRows: string[] = []
      let workingRows = [...committedRows]
      const broadcasts: string[] = []
      const defects: string[] = []
      const sys = system<Net>({
        side: 'backend',
        onDefect: (d) => defects.push(d.message),
        transact: (fn) => {
          const snap = [...workingRows]
          try {
            const r = fn()
            committedRows = [...workingRows]
            return r
          } catch (e) {
            workingRows = snap
            throw e
          }
        },
      })
      sys.attach({
        tell: (_to, ev) => broadcasts.push((ev as { tag: string }).tag),
        ask: () => () => {},
        follow: () => ({ stop: () => {}, [Symbol.dispose]: () => {} }),
      })
      let workCalls = 0
      const svc = sys.start(
        'svc',
        forNet<Net>()<{ data: { n: number }; states: { open: {}; locked: { data: { req: string } } } }, never, Asks>()({
          data: { n: 0 },
          initial: 'open',
          states: {
            open: {
              answers: (answer) => ({
                SYNC: ({ mode }, { data, broadcast, refuse }) => {
                  workingRows.push(`sync:${mode}`)
                  broadcast('ui', { type: 'NOTE', tag: `sync:${mode}` })
                  if (mode === 'throw') throw refuse('refused', 'thrown')
                  if (mode === 'bare') return refuse('refused', 'bare')
                  if (mode === 'keep') return answered(refuse('busy', 'kept', { by: 'sync' }))
                  if (mode === 'keep-data') return answered(refuse('refused', 'kept-data'), { data: { n: data.n + 1 } })
                  return answered(refuse('refused', 'bad-next'), { at: 'locked' } as never)
                },
                ASYNC: async ({ mode }, { broadcast, refuse }) => {
                  await Promise.resolve()
                  if (mode === 'throw') throw refuse('refused', 'async-thrown')
                  if (mode === 'bare') return refuse('refused', 'async-bare')
                  if (mode === 'keep') {
                    broadcast('ui', { type: 'NOTE', tag: 'async:keep' })
                    return answered(refuse('busy', 'async-kept', { by: 'async' }))
                  }
                  return answered(refuse('refused', 'async-kept-data'), {
                    data: (d: { n: number }) => {
                      d.n += 10
                    },
                  })
                },
                TWO: answer('TWO', {
                  prepare: ({ mode }, { broadcast, refuse }) => {
                    workingRows.push(`prep:${mode}`)
                    broadcast('ui', { type: 'NOTE', tag: `prep:${mode}` })
                    if (mode === 'prep-throw') throw refuse('refused', 'prep-thrown')
                    if (mode === 'prep-bare') return refuse('refused', 'prep-bare')
                    if (mode === 'prep-keep') return answered(refuse('busy', 'prep-kept', { by: 'prep' }))
                    if (mode === 'prep-keep-next')
                      return answered(refuse('refused', 'prep-bad'), { data: { n: 99 } }) as never
                    return mode
                  },
                  work: async (mode) => {
                    workCalls++
                    return mode
                  },
                  done: (out, { data, broadcast, refuse }) => {
                    const mode = out.ok ? out.value : 'err'
                    workingRows.push(`done:${mode}`)
                    broadcast('ui', { type: 'NOTE', tag: `done:${mode}` })
                    if (mode === 'done-throw') throw refuse('refused', 'done-thrown')
                    if (mode === 'done-bare') return refuse('refused', 'done-bare')
                    if (mode === 'done-keep') return answered(refuse('busy', 'done-kept', { by: 'done' }))
                    if (mode === 'done-keep-data')
                      return answered(refuse('refused', 'done-kept-data'), { data: { n: data.n + 5 } })
                    return answered(refuse('refused', 'done-bad-next'), { at: 'locked' } as never)
                  },
                }),
              }),
            },
            locked: { data: { req: given } },
          },
        }),
      )

      // Sync: throw & bare roll back rows and broadcasts; keep & keep-data commit them; bad next rolls back all.
      const rows = (): readonly string[] => committedRows
      const bcs = (): readonly string[] => broadcasts
      const sThrow = await sys.ask(svc, 'SYNC', { mode: 'throw' })
      strictEqual(!sThrow.ok && sThrow.failure.kind, 'refused')
      deepStrictEqual(rows(), [])
      deepStrictEqual(bcs(), [])

      const sBare = await sys.ask(svc, 'SYNC', { mode: 'bare' })
      strictEqual(!sBare.ok && sBare.failure.kind, 'refused')
      deepStrictEqual(rows(), [])
      deepStrictEqual(bcs(), [])

      const sKeep = await sys.ask(svc, 'SYNC', { mode: 'keep' })
      strictEqual(!sKeep.ok && sKeep.failure.kind, 'busy')
      strictEqual(!sKeep.ok && sKeep.failure.kind === 'busy' && sKeep.failure.by, 'sync')
      deepStrictEqual(rows(), ['sync:keep'])
      deepStrictEqual(bcs(), ['sync:keep'])

      const sKeepData = await sys.ask(svc, 'SYNC', { mode: 'keep-data' })
      strictEqual(!sKeepData.ok && sKeepData.failure.kind, 'refused')
      strictEqual(sys.read(svc).data.n, 1)
      deepStrictEqual(rows(), ['sync:keep', 'sync:keep-data'])
      deepStrictEqual(bcs(), ['sync:keep', 'sync:keep-data'])

      const sBadNext = await sys.ask(svc, 'SYNC', { mode: 'keep-bad-next' })
      strictEqual(!sBadNext.ok && sBadNext.failure.kind, 'failed')
      strictEqual(sys.read(svc).data.n, 1)
      deepStrictEqual(rows(), ['sync:keep', 'sync:keep-data'])
      deepStrictEqual(bcs(), ['sync:keep', 'sync:keep-data'])

      // Async answers: bare rolls back, keep & keep-data commit.
      const aThrow = await sys.ask(svc, 'ASYNC', { mode: 'throw' })
      strictEqual(!aThrow.ok && aThrow.failure.kind, 'refused')
      const aBare = await sys.ask(svc, 'ASYNC', { mode: 'bare' })
      strictEqual(!aBare.ok && aBare.failure.kind, 'refused')
      const aKeep = await sys.ask(svc, 'ASYNC', { mode: 'keep' })
      strictEqual(!aKeep.ok && aKeep.failure.kind, 'busy')
      const aKeepData = await sys.ask(svc, 'ASYNC', { mode: 'keep-data' })
      strictEqual(!aKeepData.ok && aKeepData.failure.kind, 'refused')
      strictEqual(sys.read(svc).data.n, 11)

      // Two-phase prepare: throw & bare roll back and skip work; keep commits Step 1 and skips work; keep-next defects & rolls back.
      const rowsBeforePrep = [...rows()]
      const bcBeforePrep = [...bcs()]
      const pThrow = await sys.ask(svc, 'TWO', { mode: 'prep-throw' })
      strictEqual(!pThrow.ok && pThrow.failure.kind, 'refused')
      const pBare = await sys.ask(svc, 'TWO', { mode: 'prep-bare' })
      strictEqual(!pBare.ok && pBare.failure.kind, 'refused')
      strictEqual(workCalls, 0)
      deepStrictEqual(rows(), rowsBeforePrep)
      deepStrictEqual(bcs(), bcBeforePrep)

      const pKeepNext = await sys.ask(svc, 'TWO', { mode: 'prep-keep-next' })
      strictEqual(!pKeepNext.ok && pKeepNext.failure.kind, 'failed')
      strictEqual(workCalls, 0)
      deepStrictEqual(rows(), rowsBeforePrep)
      ok(defects.some((m) => m.includes('prepare cannot return a state change with a refusal')))

      const pKeep = await sys.ask(svc, 'TWO', { mode: 'prep-keep' })
      strictEqual(!pKeep.ok && pKeep.failure.kind, 'busy')
      strictEqual(workCalls, 0)
      deepStrictEqual(rows(), [...rowsBeforePrep, 'prep:prep-keep'])
      deepStrictEqual(bcs(), [...bcBeforePrep, 'prep:prep-keep'])

      // Two-phase done: throw & bare roll back done's step; keep & keep-data commit; bad-next rolls back done's step.
      const dThrow = await sys.ask(svc, 'TWO', { mode: 'done-throw' })
      strictEqual(!dThrow.ok && dThrow.failure.kind, 'refused')
      strictEqual(rows().includes('done:done-throw'), false)
      strictEqual(bcs().includes('done:done-throw'), false)

      const dBare = await sys.ask(svc, 'TWO', { mode: 'done-bare' })
      strictEqual(!dBare.ok && dBare.failure.kind, 'refused')
      strictEqual(rows().includes('done:done-bare'), false)

      const dKeep = await sys.ask(svc, 'TWO', { mode: 'done-keep' })
      strictEqual(!dKeep.ok && dKeep.failure.kind, 'busy')
      ok(rows().includes('done:done-keep'))
      ok(bcs().includes('done:done-keep'))

      const dKeepData = await sys.ask(svc, 'TWO', { mode: 'done-keep-data' })
      strictEqual(!dKeepData.ok && dKeepData.failure.kind, 'refused')
      strictEqual(sys.read(svc).data.n, 16)
      ok(rows().includes('done:done-keep-data'))

      const dBadNext = await sys.ask(svc, 'TWO', { mode: 'done-keep-bad-next' })
      strictEqual(!dBadNext.ok && dBadNext.failure.kind, 'failed')
      strictEqual(rows().includes('done:done-keep-bad-next'), false)
      strictEqual(bcs().includes('done:done-keep-bad-next'), false)
      strictEqual(sys.read(svc).data.n, 16)

      sys.stop()
      strictEqual(
        defects.some((m) => m.includes('unsettled')),
        false,
      )
    },
  ],
  [
    'two-phase prepare full EventScope, WorkScope.ask surviving caller disconnect (and on calls own-work), and unsettled-write Defect on state exit',
    async () => {
      type BusAsks = { STOP_PACK: { args: { packId: string }; answer: { stopped: string } } }
      type PackAsks = { DISABLE: { args: { packId: string }; answer: { disabled: string } } }
      type Net = {
        systems: { bus: { events: never; asks: BusAsks }; packs: { events: never; asks: PackAsks } }
        surfaces: { packs: { events: { type: 'ENABLED'; enabled: boolean } | { type: 'DEACTIVATED'; packId: string } } }
        views: {}
      }
      const events: unknown[] = []
      const defects: Array<{ message: string; ref?: string }> = []
      const busSignals: AbortSignal[] = []
      let releaseBus!: () => void
      const sys = system<Net>({
        side: 'backend',
        onDefect: (d) => defects.push({ message: d.message, ref: d.ref }),
      })
      sys.attach({
        tell: (_to, ev) => events.push(ev),
        ask: () => () => {},
        follow: () => ({ stop: () => {}, [Symbol.dispose]: () => {} }),
      })
      sys.start(
        'bus',
        forNet<Net>()<{}, never, BusAsks>()({
          answers: {
            STOP_PACK: async ({ packId }, { signal, outside }) => {
              busSignals.push(signal)
              await outside(
                () =>
                  new Promise<void>((resolve) => {
                    releaseBus = resolve
                  }),
              )
              return { stopped: packId }
            },
          },
        }),
      )
      const packs = sys.start(
        'packs',
        forNet<Net>()<
          { states: { open: {}; closed: {} }; calls: { bgPing: { single: string } } },
          { type: 'CLOSE' | 'PING' | 'CANCEL_PING' },
          PackAsks
        >()({
          initial: 'open',
          calls: ({ single }) => ({
            bgPing: single({
              work: async (packId, { ask }) => {
                const res = await ask('bus', 'STOP_PACK', { packId })
                return res.ok ? res.value.stopped : 'failed'
              },
              done: (out, { broadcast }) => {
                if (out.ok) broadcast('packs', { type: 'DEACTIVATED', packId: `call:${out.value}` })
              },
            }),
          }),
          states: {
            open: {
              on: {
                CLOSE: () => ({ at: 'closed' }),
                PING: (_, { call }) => {
                  call('bgPing', 'p-call')
                },
                CANCEL_PING: (_, { cancel }) => {
                  cancel('bgPing')
                },
              },
              answers: (answer) => ({
                DISABLE: answer('DISABLE', {
                  prepare: ({ packId }, { broadcast }) => {
                    broadcast('packs', { type: 'ENABLED', enabled: false })
                    return { packId }
                  },
                  work: async ({ packId }, { ask }) => {
                    const res = await ask('bus', 'STOP_PACK', { packId })
                    if (!res.ok) throw new Error(res.failure.message)
                    return res.value.stopped
                  },
                  done: (out, { broadcast }) => {
                    const id = out.ok ? out.value : 'failed'
                    broadcast('packs', { type: 'DEACTIVATED', packId: id })
                    return { disabled: id }
                  },
                }),
              }),
            },
            closed: {},
          },
        }),
      )
      // 1. Caller disconnects while work is awaiting `ask('bus', 'STOP_PACK')`:
      // `prepare` broadcast already sent; `work`'s `ask` survives caller disconnect and `done` still settles!
      let portOut: unknown
      const cancelPort = sys.port.ask(
        'packs',
        'DISABLE',
        { packId: 'p1' },
        () => {},
        (o) => {
          portOut = o
        },
      )
      deepStrictEqual(events, [{ type: 'ENABLED', enabled: false }])
      cancelPort()
      strictEqual((portOut as { failure: { kind: string } }).failure.kind, 'abandoned')
      strictEqual(sys.idle(), false)
      releaseBus()
      await rest()
      deepStrictEqual(events, [
        { type: 'ENABLED', enabled: false },
        { type: 'DEACTIVATED', packId: 'p1' },
      ])
      strictEqual(sys.idle(), true)
      strictEqual(defects.length, 0)

      // 2. Own-work `calls` also has `WorkScope.ask` and cancels its ask when the call is cancelled:
      sys.send(packs, { type: 'PING' })
      releaseBus()
      await rest()
      ok(events.some((e) => (e as { packId?: string }).packId === 'call:p-call'))
      sys.send(packs, { type: 'PING' })
      const cancelledCallSignal = busSignals.at(-1)!
      strictEqual(cancelledCallSignal.aborted, false)
      sys.send(packs, { type: 'CANCEL_PING' })
      strictEqual(cancelledCallSignal.aborted, true)

      // 3. State exits while a two-phase write is unsettled -> emits Defect naming the ref and write, and aborts work's ask!
      const p2 = sys.ask(packs, 'DISABLE', { packId: 'p2' })
      const p2BusSignal = busSignals.at(-1)!
      strictEqual(p2BusSignal.aborted, false)
      sys.send(packs, { type: 'CLOSE' })
      strictEqual(p2BusSignal.aborted, true)
      const p2Out = await p2
      strictEqual(!p2Out.ok && p2Out.failure.kind, 'abandoned')
      ok(defects.some((d) => d.ref === 'packs' && d.message.includes('DISABLE') && d.message.includes('unsettled')))

      // 5. `port.ask` cancelled inside a `lost` step while two-phase `work` is in flight:
      // `abandonCaller`'s `{ anyway: true, lost: end }` ensures the port callback still settles instead of hanging.
      let failCallerExitCommit = false
      let lostCallerDepth = 0
      let portCancelledInLostStep = false
      const lostCallerSys = system({
        side: 'backend',
        onDefect: () => {},
        transact: (fn) => {
          lostCallerDepth++
          try {
            const out = fn()
            if (lostCallerDepth === 1 && failCallerExitCommit) throw new Error('disk lost on caller cancel')
            return out
          } finally {
            lostCallerDepth--
          }
        },
      })
      lostCallerSys.start(
        'target',
        state<{}, never, { SLOW: { args: {}; answer: string } }>()({
          answers: (answer) => ({
            SLOW: answer('SLOW', {
              work: () => new Promise<string>(() => {}),
              done: () => 'never',
            }),
          }),
        }),
      )
      const cancelLostPort = lostCallerSys.port.ask(
        'target',
        'SLOW',
        {},
        () => {},
        () => {
          portCancelledInLostStep = true
        },
      )
      const triggerCancel = lostCallerSys.start(
        'trigger',
        state<{}, { type: 'CANCEL' }>()({
          on: {
            CANCEL: () => {
              cancelLostPort()
            },
          },
        }),
      )
      await new Promise<void>((r) => nextTurn(r))
      failCallerExitCommit = true
      lostCallerSys.send(triggerCancel, { type: 'CANCEL' })
      await new Promise<void>((r) => nextTurn(r))
      strictEqual(portCancelledInLostStep, true)

      // 4. `done` itself moving to `closed` does NOT emit an unsettled-write Defect!
      const moveDefects: string[] = []
      const moveSys = system({ side: 'backend', onDefect: (d) => moveDefects.push(d.message) })
      const moveSvc = moveSys.start(
        'svc',
        state<{ states: { open: {}; closed: {} } }, never, { FINISH: { args: {}; answer: string } }>()({
          initial: 'open',
          states: {
            open: {
              answers: (answer) => ({
                FINISH: answer('FINISH', {
                  prepare: () => 'ok',
                  work: async (v) => v,
                  done: (out) => answered(out.ok ? out.value : 'err', { at: 'closed' }),
                }),
              }),
            },
            closed: {},
          },
        }),
      )
      const moveOut = await moveSys.ask(moveSvc, 'FINISH', {})
      strictEqual(moveOut.ok && moveOut.value, 'ok')
      strictEqual(moveSys.read(moveSvc).at, 'closed')
      deepStrictEqual(moveDefects, [])
      moveSys.stop()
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

/** Model property 1: every committed two-phase write settles in `done` at most once and exactly once while active, whatever the asker does. */
const racingTwoPhase = (schedule: Schedule): (() => void) => {
  type Asks = {
    ADD: { args: { after: string }; answer: number }
    HOLD: { args: { after: string }; answer: number }
  }
  let closedAt = false
  let doneAfterClose = 0
  let totalSettled = 0
  const settledIds = new Map<string, number>()
  const defects: string[] = []
  const sys = system({
    side: 'backend',
    later: schedule.later,
    onDefect: (d) => defects.push(d.message),
  })
  const it = sys.start(
    'counter',
    state<{ data: { count: number }; states: { open: {}; closed: {} } }, { type: 'CLOSE' }, Asks>()({
      data: { count: 0 },
      initial: 'open',
      states: {
        open: {
          on: {
            CLOSE: () => {
              closedAt = true
              return { at: 'closed' }
            },
          },
          answers: (answer) => ({
            ADD: answer('ADD', {
              prepare: ({ after }) => after,
              work: async (after) => {
                await schedule.work(after, null)
                return 1
              },
              done: (_out, { args, data }) => {
                if (closedAt) doneAfterClose++
                settledIds.set(args.after, (settledIds.get(args.after) ?? 0) + 1)
                totalSettled++
                const next = data.count + 1
                return answered(next, { data: { count: next } })
              },
            }),
            HOLD: answer('HOLD', {
              prepare: ({ after }) => after,
              work: async (after) => {
                await schedule.work(after, null)
                return 1
              },
              done: (_out, { args, data }) => {
                if (closedAt) doneAfterClose++
                settledIds.set(args.after, (settledIds.get(args.after) ?? 0) + 1)
                totalSettled++
                const next = data.count + 1
                return answered(next, { data: { count: next } })
              },
            }),
          }),
        },
        closed: {},
      },
    }),
  )
  const outcomes: Array<{ ok: boolean }> = []
  for (const each of ['one', 'two'])
    void sys.ask(it, 'ADD', { after: each }).then((outcome) => {
      outcomes.push(outcome)
    })
  const cancelOutcomes: Array<{ ok: boolean }> = []
  let cancelled = false
  const cancelHold = sys.port.ask(
    'counter',
    'HOLD',
    { after: 'hold' },
    () => {},
    (o) => {
      cancelOutcomes.push(o)
    },
  )
  schedule.does('canceller', [
    'cancel',
    () => {
      cancelled = true
      cancelHold()
    },
  ])
  schedule.does('the user', [
    'closes',
    () => {
      sys.send(it, { type: 'CLOSE' })
    },
  ])
  return () => {
    strictEqual(outcomes.length, 2)
    strictEqual(cancelOutcomes.length, 1)
    strictEqual(doneAfterClose, 0)
    // Every committed write settled at most once, and every unsettled write when closing reported a Defect.
    for (const count of settledIds.values()) strictEqual(count, 1)
    const unsettledCount = 3 - totalSettled
    strictEqual(defects.filter((m) => m.includes('unsettled')).length, unsettledCount)
    strictEqual(cancelled, true)
    strictEqual(sys.read(it).data.count, totalSettled)
    strictEqual(sys.idle(), true)
  }
}

/** Model property 2: thrown refusal leaves no row and no broadcast; returned `answered(refuse(...))` leaves both. */
const racingRefusals = (schedule: Schedule): (() => void) => {
  type Net = {
    systems: {}
    surfaces: { ui: { events: { type: 'SENT'; id: string } } }
    views: {}
  }
  type Asks = {
    OP: { args: { id: string; mode: 'throw' | 'keep' }; answer: string; refuses: { refused: {} } }
  }
  let committedRows: string[] = []
  let workingRows: string[] = []
  const sent: string[] = []
  const sys = system<Net>({
    side: 'backend',
    later: schedule.later,
    transact: (fn) => {
      const snap = [...workingRows]
      try {
        const r = fn()
        committedRows = [...workingRows]
        return r
      } catch (e) {
        workingRows = snap
        throw e
      }
    },
  })
  sys.attach({
    tell: (_to, ev) => sent.push((ev as { id: string }).id),
    ask: () => () => {},
    follow: () => ({ stop: () => {}, [Symbol.dispose]: () => {} }),
  })
  const svc = sys.start(
    'svc',
    forNet<Net>()<{}, never, Asks>()({
      answers: (answer) => ({
        OP: answer('OP', {
          work: async ({ id, mode }) => {
            await schedule.work(id, null)
            return { id, mode }
          },
          done: (out, { broadcast, refuse }) => {
            const { id, mode } = out.ok ? out.value : { id: 'err', mode: 'throw' as const }
            workingRows.push(id)
            broadcast('ui', { type: 'SENT', id })
            if (mode === 'throw') throw refuse('refused', 'undone')
            return answered(refuse('refused', 'kept'))
          },
        }),
      }),
    }),
  )
  const outcomes: Array<{ id: string; mode: 'throw' | 'keep'; ok: boolean; kind?: string }> = []
  for (const [id, mode] of [
    ['t1', 'throw'],
    ['k1', 'keep'],
    ['k2', 'keep'],
  ] as const) {
    void sys.ask(svc, 'OP', { id, mode }).then((o) => {
      outcomes.push({ id, mode, ok: o.ok, ...(!o.ok ? { kind: o.failure.kind } : {}) })
    })
  }
  return () => {
    strictEqual(outcomes.length, 3)
    for (const o of outcomes) {
      strictEqual(o.ok, false)
      strictEqual(o.kind, 'refused')
    }
    strictEqual(committedRows.includes('t1'), false)
    strictEqual(sent.includes('t1'), false)
    deepStrictEqual([...committedRows].sort(), ['k1', 'k2'])
    deepStrictEqual([...sent].sort(), ['k1', 'k2'])
    strictEqual(sys.idle(), true)
  }
}

await run(checks, async (tally) => {
  await tally.every(
    'under every ordering of three such asks and a close, the count is exactly the answers that said they added',
    () => explore(racing),
  )
  await tally.every(
    'under every ordering of concurrent two-phase asks, caller cancel, and close, every write settles at most once while active, unsettled exits emit defects, and sys.idle() is true',
    () => explore(racingTwoPhase),
  )
  await tally.every(
    'under every ordering of thrown vs returned kept refusals, thrown leaves no row or broadcast and returned leaves both',
    () => explore(racingRefusals),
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
