// The asks a state calls. These are writes: one is fired once, because a handler called `call`. Nothing in the data
// stands for it, so nothing in the data has to be taken out when it finishes. Which are pending is the kernel's to
// keep, and is read beside the data.
//
//   npx vitest run calls
import { deepStrictEqual, ok, strictEqual, throws } from 'node:assert'
import { effect } from '@vue/reactivity'
import { connect, reached, rest, run, system } from './checks.mts'
import { mirror } from '../src/mirror.ts'
import { commit, git, type CommitEvent } from '../examples/commit.mts'
import { explore, sample, type Schedule } from '@apackdev/orderings'
import { forNet, type PortOutcome, type StepLog } from '../src/index.ts'
import { nextTurn } from '../src/turn.ts'
import { waitFor } from '../src/testing.ts'

const turns = (count: number): Promise<void> =>
  new Promise((resolve) => {
    let left = count
    const tick = (): void => {
      if (left-- <= 0) resolve()
      else nextTurn(tick)
    }
    tick()
  })
const dict = (entries: Record<string, true> = {}): Record<string, true> => Object.assign(Object.create(null), entries)

type WorkerAsks = {
  /** Runs a job. The one called `flaky` is refused the first time it is run. */
  RUN: { args: { id: string }; progress: string; answer: string; refuses: 'busy' }
  /** Saves what it is given, and answers with what it saved. */
  SAVE: { args: { text: string }; answer: string }
}
type App = { systems: { worker: { events: never; asks: WorkerAsks } }; surfaces: {}; views: {} }
export const state = forNet<App>()

/** What the worker was asked and what it was told to give up, in order. */
const worker = (did: string[]) => {
  const tried = new Set<string>()
  return state<{}, never, WorkerAsks>()({
    answers: {
      RUN: async ({ id }, { progress, refuse, signal }) => {
        did.push(`run ${id}`)
        signal.addEventListener('abort', () => {
          did.push(`gave up ${id}`)
        })
        progress(`${id} began`)
        await turns(3)
        if (id === 'flaky' && !tried.has(id)) {
          tried.add(id)
          throw refuse('busy', 'Not this time')
        }
        progress(`${id} ended`)
        return `${id} done`
      },
      SAVE: async ({ text }, { signal }) => {
        did.push(`save ${text}`)
        signal.addEventListener('abort', () => {
          did.push(`gave up saving ${text}`)
        })
        await turns(3)
        return text
      },
    },
  })
}

export type JobsEvent =
  | { type: 'ADD'; id: string }
  | { type: 'DROP'; id: string }
  | { type: 'TYPE'; text: string }
  | { type: 'SAVE' }
  | { type: 'TYPE_AND_SAVE'; text: string }
  | { type: 'STOP_SAVING' }
  | { type: 'BREAK'; id: string }
  | { type: 'TURN'; on: boolean }
export type Jobs = {
  data: {
    text: string
    saved: string | null
    done: string[]
    heard: string[]
    tries: Record<string, number>
    problem: string | null
  }
  states: {
    on: { calls: { run: 'each'; save: 'single' } }
    off: {}
  }
}

const jobs = state<Jobs, JobsEvent>()({
  data: { text: '', saved: null, done: [], heard: [], tries: {}, problem: null },
  initial: 'on',

  on: {
    TYPE: ({ text }) => ({ data: { text } }),
    TURN: ({ on }) => ({ at: on ? 'on' : 'off' }),
  },

  states: {
    on: {
      calls: ({ single, each }) => ({
        run: each('worker', 'RUN', {
          args: (id) => ({ id }),
          progress: (updates) => ({
            data: (d) => {
              d.heard.push(updates.join('+'))
            },
          }),
          done: (outcome, { key, data, call }) => {
            if (outcome.ok)
              return {
                data: (d) => {
                  d.done.push(outcome.value)
                },
              }
            // Refused as busy, it is called again, once.
            const tries = (data.tries[key] ?? 0) + 1
            if (outcome.failure.kind === 'busy' && tries < 2) {
              call('run', key)
              return {
                data: (d) => {
                  d.tries[key] = tries
                },
              }
            }
            return { data: { problem: `${key}: ${outcome.failure.message}` } }
          },
        }),

        // What it saves is the text as it is when the save is called.
        save: single('worker', 'SAVE', {
          args: (data) => ({ text: data.text }),
          done: (outcome) =>
            outcome.ok ? { data: { saved: outcome.value } } : { data: { problem: outcome.failure.message } },
        }),
      }),

      on: {
        ADD: ({ id }, { call }) => {
          call('run', id)
        },
        DROP: ({ id }, { cancel }) => {
          cancel('run', id)
        },
        SAVE: (_, { call }) => {
          call('save')
        },
        // The text is changed and saved in one handler: what is saved is the text it was changed to.
        TYPE_AND_SAVE: ({ text }, { call }) => {
          call('save')
          return { data: { text } }
        },
        STOP_SAVING: (_, { cancel }) => {
          cancel('save')
        },
        // Calls one, and then throws.
        BREAK: ({ id }, { call }) => {
          call('run', id)
          throw new Error('the handler broke')
        },
      },
    },
    off: {},
  },
})

const wired = () => {
  const did: string[] = []
  const defects: string[] = []
  const sys = system({
    side: 'backend',
    trace: (line) => {
      if (line.startsWith('DEFECT')) defects.push(line)
    },
  })
  sys.start('worker', worker(did))
  const it = sys.start('jobs', jobs)
  const steps: Array<{ pending: boolean; moved: boolean; data: boolean }> = []
  sys.subscribe((_, fields, changes) => {
    const mine = changes.jobs
    if (mine) steps.push({ pending: mine.pending, moved: mine.moved, data: (fields.jobs ?? []).length > 0 })
  })
  return {
    sys,
    it,
    did,
    defects,
    steps,
    send: (event: JobsEvent): void => sys.send(it, event),
    now: () => sys.read(it).data,
    pending: () => sys.read(it).pending,
  }
}

const checks: Array<[string, () => Promise<void>]> = [
  [
    'one is called for each key it is told to, and is pending for that key until it finishes',
    async () => {
      const { send, now, pending, did } = wired()
      send({ type: 'ADD', id: 'a' })
      send({ type: 'ADD', id: 'b' })
      deepStrictEqual(pending(), { run: dict({ a: true, b: true }), save: false })
      await rest()
      deepStrictEqual(pending(), { run: dict(), save: false })
      deepStrictEqual({ done: [...now().done].sort(), did }, { done: ['a done', 'b done'], did: ['run a', 'run b'] })
    },
  ],
  [
    'a reader of whether one is pending runs for that one, and not for another or for the data',
    async () => {
      const { sys, it, send } = wired()
      const held = mirror(sys, it)
      const runs = { a: 0, b: 0, save: 0, done: 0 }
      effect(() => {
        runs.a++
        void held.value.pending.run.a
      })
      effect(() => {
        runs.b++
        void held.value.pending.run.b
      })
      effect(() => {
        runs.save++
        void held.value.pending.save
      })
      effect(() => {
        runs.done++
        void held.value.data.done
      })
      const since = { ...runs }
      const ran = (): string[] => {
        const names = (Object.keys(runs) as Array<keyof typeof runs>).filter((name) => runs[name] !== since[name])
        Object.assign(since, runs)
        return names
      }
      send({ type: 'ADD', id: 'a' })
      deepStrictEqual(ran(), ['a'])
      strictEqual(held.value.pending.run.a, true)
      send({ type: 'SAVE' })
      deepStrictEqual(ran(), ['save'])
      send({ type: 'ADD', id: 'b' })
      deepStrictEqual(ran(), ['b'])
      await rest()
      // Each finished: its reader ran again, and so did the reader of what the runs left in the data.
      deepStrictEqual(ran(), ['a', 'b', 'save', 'done'])
      strictEqual(held.value.pending.run.a, undefined)
      held.stop()
    },
  ],
  [
    'what is pending is not data: calling one changes none of it',
    async () => {
      const { send, now, steps } = wired()
      const before = now()
      steps.length = 0
      send({ type: 'ADD', id: 'a' })
      deepStrictEqual(steps, [{ pending: true, moved: false, data: false }])
      deepStrictEqual(now(), before)
      await rest()
    },
  ],
  [
    'one that is pending is the same one: it is not called twice',
    async () => {
      const { send, did } = wired()
      send({ type: 'ADD', id: 'a' })
      send({ type: 'ADD', id: 'a' })
      send({ type: 'SAVE' })
      send({ type: 'SAVE' })
      await rest()
      deepStrictEqual(did.sort(), ['run a', 'save '])
    },
  ],
  [
    'once it has finished it can be called again',
    async () => {
      const { send, did } = wired()
      send({ type: 'ADD', id: 'a' })
      await rest()
      send({ type: 'ADD', id: 'a' })
      await rest()
      deepStrictEqual(did, ['run a', 'run a'])
    },
  ],
  [
    'cancelling one tells the one answering, and done is not called',
    async () => {
      const { send, now, pending, did } = wired()
      send({ type: 'ADD', id: 'a' })
      send({ type: 'DROP', id: 'a' })
      deepStrictEqual(pending().run, dict())
      await rest()
      deepStrictEqual(did, ['run a', 'gave up a'])
      deepStrictEqual({ done: now().done, problem: now().problem }, { done: [], problem: null })
    },
  ],
  [
    'done may call it again',
    async () => {
      const { send, now, pending, did } = wired()
      send({ type: 'ADD', id: 'flaky' })
      await rest()
      deepStrictEqual(
        did.filter((line) => line.startsWith('run')),
        ['run flaky', 'run flaky'],
      )
      deepStrictEqual(
        { done: now().done, pending: pending().run, problem: now().problem },
        { done: ['flaky done'], pending: dict(), problem: null },
      )
    },
  ],
  [
    'what one says before it finishes is delivered to progress, as a list',
    async () => {
      const { send, now } = wired()
      send({ type: 'ADD', id: 'a' })
      await rest()
      deepStrictEqual(now().heard, ['a began', 'a ended'])
    },
  ],
  [
    'it is called when the step commits, with the data as the handler left it',
    async () => {
      const { send, now, did } = wired()
      send({ type: 'TYPE', text: 'before' })
      send({ type: 'TYPE_AND_SAVE', text: 'after' })
      await rest()
      deepStrictEqual({ did, saved: now().saved }, { did: ['save after'], saved: 'after' })
    },
  ],
  [
    'one at a time is pending or it is not',
    async () => {
      const { send, pending, did } = wired()
      send({ type: 'SAVE' })
      strictEqual(pending().save, true)
      send({ type: 'STOP_SAVING' })
      strictEqual(pending().save, false)
      await rest()
      deepStrictEqual(did, ['save ', 'gave up saving '])
    },
  ],
  [
    'leaving the state cancels what it had pending, and entering it again calls nothing',
    async () => {
      const { send, now, pending, did, steps } = wired()
      send({ type: 'ADD', id: 'a' })
      steps.length = 0
      send({ type: 'TURN', on: false })
      deepStrictEqual(pending(), { run: dict(), save: false })
      // Whoever reads what is pending is told that it changed.
      deepStrictEqual(
        steps.map((step) => step.pending),
        [true],
      )
      send({ type: 'TURN', on: true })
      await rest()
      // A write was called once. It is not called again by the state being the case again, as a load would be.
      deepStrictEqual({ did, done: now().done }, { did: ['run a', 'gave up a'], done: [] })
    },
  ],
  [
    'a handler that throws has said nothing: what it called is not called',
    async () => {
      const { send, now, pending, did, defects } = wired()
      send({ type: 'BREAK', id: 'a' })
      await rest()
      strictEqual(defects.length, 1)
      deepStrictEqual(
        { did, done: now().done, pending: pending() },
        { did: [], done: [], pending: { run: dict(), save: false } },
      )
    },
  ],
  [
    'typed calls initialize pending shapes and support omitted args and bare each calls',
    async () => {
      const { sys, h, gated, stop } = makeTypedCallsFixture()
      deepStrictEqual(sys.read(h).pending, {
        ping: false,
        pingMany: 0,
        bareEach: dict(),
        commit: false,
        hunk: dict(),
        upload: 0,
        uploadMapped: 0,
      })
      sys.send(h, { type: 'PING' })
      sys.send(h, { type: 'PING_MANY' })
      sys.send(h, { type: 'PING_MANY' })
      sys.send(h, { type: 'BARE_EACH', key: 'k.txt' })
      strictEqual(sys.read(h).pending.ping, true)
      strictEqual(sys.read(h).pending.pingMany, 2)
      deepStrictEqual(sys.read(h).pending.bareEach, dict({ 'k.txt': true }))
      gated.get('upload:v1/k.txt')!()
      await rest()
      strictEqual(sys.read(h).pending.ping, false)
      strictEqual(sys.read(h).pending.pingMany, 0)
      deepStrictEqual(sys.read(h).pending.bareEach, dict())
      deepStrictEqual(
        sys
          .read(h)
          .data.log.filter((l) => l.startsWith('ping'))
          .sort(),
        ['ping:pong', 'pingMany:pong', 'pingMany:pong'],
      )
      ok(sys.read(h).data.log.includes('bare:k.txt:uploaded:v1/k.txt'))
      stop()
    },
  ],

  [
    'typed single and each calls dedup in-flight work, freeze scope.input, isolate mirror reactivity, and hide payloads in StepLog',
    async () => {
      const { sys, h, held, gated, logs, stop } = makeTypedCallsFixture()
      const seen = { upload: 0, commit: 0 }
      effect(() => {
        seen.upload++
        void held.value.pending.upload
      })
      effect(() => {
        seen.commit++
        void held.value.pending.commit
      })
      const baseline = { ...seen }
      const SECRET = 'SECRET_PAYLOAD_NEVER_IN_LOG'
      sys.send(h, { type: 'COMMIT', message: SECRET, amend: true })
      sys.send(h, { type: 'COMMIT', message: 'second-deduped' })
      strictEqual(held.value.pending.commit, true)
      strictEqual(seen.commit, baseline.commit + 1)
      strictEqual(seen.upload, baseline.upload)
      gated.get(`commit:${SECRET}:true`)!()
      await rest()
      strictEqual(held.value.pending.commit, false)
      ok(sys.read(h).data.log.includes(`commit-p:${SECRET}:preparing`))
      ok(sys.read(h).data.log.includes(`commit-d:${SECRET}:committed:${SECRET}`))

      sys.send(h, { type: 'HUNK', path: 'a.ts', hunk: 2 })
      sys.send(h, { type: 'HUNK', path: 'a.ts', hunk: 99 })
      deepStrictEqual(sys.read(h).pending.hunk, dict({ 'a.ts': true }))
      gated.get('hunk:a.ts#2')!()
      await rest()
      deepStrictEqual(sys.read(h).pending.hunk, dict())
      ok(sys.read(h).data.log.includes('hunk-p:a.ts#2:staging-2'))
      ok(sys.read(h).data.log.includes('hunk-d:a.ts#2:staged:a.ts#2'))
      ok(sys.read(h).data.frozenInput.length >= 3 && sys.read(h).data.frozenInput.every(Boolean))
      strictEqual(JSON.stringify(logs).includes(SECRET), false)
      stop()
    },
  ],

  [
    'typed many calls run concurrently with pending count, frozen input, and no synthetic keys in StepLog',
    async () => {
      const { sys, h, held, gated, logs, stop } = makeTypedCallsFixture()
      sys.send(h, { type: 'UPLOAD', file: 'one.png' })
      strictEqual(held.value.pending.upload, 1)
      sys.send(h, { type: 'UPLOAD', file: 'two.png' })
      strictEqual(held.value.pending.upload, 2)
      sys.send(h, { type: 'UPLOAD_MAPPED', name: 'doc.md' })
      strictEqual(sys.read(h).pending.uploadMapped, 1)
      gated.get('upload:one.png')!()
      await reached(waitFor(sys, h, (panelNow) => panelNow.data.log.includes('upload-d:one.png:uploaded:one.png')))
      strictEqual(held.value.pending.upload, 1)
      gated.get('upload:two.png')!()
      gated.get('upload:v1/doc.md')!()
      await rest()
      strictEqual(held.value.pending.upload, 0)
      strictEqual(sys.read(h).pending.uploadMapped, 0)
      ok(sys.read(h).data.log.includes('upload-d:one.png:uploaded:one.png'))
      ok(sys.read(h).data.log.includes('upload-d:two.png:uploaded:two.png'))
      ok(sys.read(h).data.log.includes('mapped-d:doc.md:uploaded:v1/doc.md'))
      ok(sys.read(h).data.frozenInput.length >= 2 && sys.read(h).data.frozenInput.every(Boolean))
      const uploadCalls = logs.flatMap((s) => s.handled).filter((e) => e.kind === 'call' && e.name === 'upload')
      ok(uploadCalls.length >= 2 && uploadCalls.every((e) => e.key === undefined))
      stop()
    },
  ],

  [
    'cancel() on a many call aborts all in-flight calls and is silent when none are pending',
    async () => {
      const { sys, h, gated, aborted, stop } = makeTypedCallsFixture()
      let notified = 0
      const stopSub = sys.subscribe(() => {
        notified++
      })
      sys.send(h, { type: 'CANCEL_UPLOADS' })
      strictEqual(notified, 0)
      strictEqual(sys.read(h).pending.upload, 0)
      stopSub()
      sys.send(h, { type: 'UPLOAD', file: 'c1.png' })
      sys.send(h, { type: 'UPLOAD', file: 'c2.png' })
      sys.send(h, { type: 'UPLOAD_MAPPED', name: 'keep.md' })
      strictEqual(sys.read(h).pending.upload, 2)
      strictEqual(sys.read(h).pending.uploadMapped, 1)
      sys.send(h, { type: 'CANCEL_UPLOADS' })
      strictEqual(sys.read(h).pending.upload, 0)
      strictEqual(sys.read(h).pending.uploadMapped, 1)
      gated.get('upload:v1/keep.md')!()
      await rest()
      deepStrictEqual(aborted.sort(), ['upload:c1.png', 'upload:c2.png'])
      ok(!sys.read(h).data.log.some((l) => l.includes('upload-d:c1.png') || l.includes('upload-d:c2.png')))
      ok(sys.read(h).data.log.includes('mapped-d:keep.md:uploaded:v1/keep.md'))
      stop()
    },
  ],

  [
    'cancel() on an each call without a key aborts all active keys, is silent when none are pending, and leaves other calls untouched',
    async () => {
      const { sys, svcState, gated, aborted, stop } = makeTypedCallsFixture()
      const keyed = svcState<
        {
          data: { log: string[] }
          calls: {
            diff: { each: { file: string } }
            keep: { single: { file: string } }
          }
        },
        | { type: 'LOAD_DIFF'; key: string; file: string }
        | { type: 'LOAD_KEEP'; file: string }
        | { type: 'CANCEL_ALL_DIFFS' }
      >()({
        data: { log: [] },
        calls: ({ single, each }) => ({
          diff: each('svc', 'UPLOAD', {
            args: (_key, input) => ({ file: input.file }),
            done: (outcome, { key }) => ({
              data: (d) => {
                d.log.push(`diff:${key}:${outcome.ok ? outcome.value : outcome.failure.kind}`)
              },
            }),
          }),
          keep: single('svc', 'UPLOAD', {
            args: (input) => ({ file: input.file }),
            done: (outcome) => ({
              data: (d) => {
                d.log.push(`keep:${outcome.ok ? outcome.value : outcome.failure.kind}`)
              },
            }),
          }),
        }),
        on: {
          LOAD_DIFF: ({ key, file }, { call }) => {
            call('diff', key, { file })
          },
          LOAD_KEEP: ({ file }, { call }) => {
            call('keep', { file })
          },
          CANCEL_ALL_DIFFS: (_, { cancel }) => {
            cancel('diff')
          },
        },
      })
      const h = sys.start('keyed', keyed)
      let notified = 0
      const stopSub = sys.subscribe(() => {
        notified++
      })
      sys.send(h, { type: 'CANCEL_ALL_DIFFS' })
      strictEqual(notified, 0)
      deepStrictEqual(sys.read(h).pending.diff, dict())
      stopSub()

      sys.send(h, { type: 'LOAD_DIFF', key: 'a', file: 'a.ts' })
      sys.send(h, { type: 'LOAD_DIFF', key: 'b', file: 'b.ts' })
      sys.send(h, { type: 'LOAD_KEEP', file: 'keep.ts' })
      deepStrictEqual(sys.read(h).pending.diff, dict({ a: true, b: true }))
      strictEqual(sys.read(h).pending.keep, true)

      sys.send(h, { type: 'CANCEL_ALL_DIFFS' })
      deepStrictEqual(sys.read(h).pending.diff, dict())
      strictEqual(sys.read(h).pending.keep, true)

      gated.get('upload:keep.ts')!()
      await rest()
      deepStrictEqual(aborted.sort(), ['upload:a.ts', 'upload:b.ts'])
      deepStrictEqual(sys.read(h).data.log, ['keep:uploaded:keep.ts'])
      stop()
    },
  ],

  [
    'leaving a state cancels in-flight many calls and resets their pending count to zero',
    async () => {
      const { sys, h, aborted, stop } = makeTypedCallsFixture()
      sys.send(h, { type: 'UPLOAD', file: 'leave.png' })
      strictEqual(sys.read(h).pending.upload, 1)
      sys.send(h, { type: 'LEAVE' })
      strictEqual(sys.read(h).pending.upload, 0)
      await rest()
      ok(aborted.includes('upload:leave.png'))
      stop()
    },
  ],

  [
    'throwing in call progress or done reports descriptive defects',
    async () => {
      const { sys, svcState, gated, defects, stop } = makeTypedCallsFixture()
      const badCall = svcState<{ calls: { boom: { single: { file: string } } } }, { type: 'GO' }>()({
        calls: ({ single }) => ({
          boom: single('svc', 'UPLOAD', {
            progress: () => {
              throw new Error('bad-progress')
            },
            done: () => {
              throw new Error('bad-done')
            },
          }),
        }),
        on: {
          GO: (_, { call }) => {
            call('boom', { file: 'boom.png' })
          },
        },
      })
      const bh = sys.start('badCall', badCall)
      sys.send(bh, { type: 'GO' })
      gated.get('upload:boom.png')!()
      await rest()
      ok(
        defects.some((m) => m.includes('badCall threw in boom progress') && m.includes('bad-progress')),
        defects.join(' | '),
      )
      ok(
        defects.some((m) => m.includes('badCall threw in boom done') && m.includes('bad-done')),
        defects.join(' | '),
      )
      stop()
    },
  ],

  [
    'conflicting call kinds across states fail fast on start, matching kinds succeed, and untyped each calls without a string key report a defect',
    async () => {
      const sys = system({ side: 'backend' })

      // Same kind across sibling states is allowed and runs normally.
      const sameKind = state<{ states: { a: { calls: { save: 'single' } }; b: { calls: { save: 'single' } } } }>()({
        initial: 'a',
        states: {
          a: {
            calls: ({ single }) => ({
              save: single('worker', 'SAVE', { args: () => ({ text: 'a' }), done: () => {} }),
            }),
          },
          b: {
            calls: ({ single }) => ({
              save: single('worker', 'SAVE', { args: () => ({ text: 'b' }), done: () => {} }),
            }),
          },
        },
      })
      const okHandle = sys.start('same-kind', sameKind)
      deepStrictEqual(sys.read(okHandle).pending, { save: false })

      // Conflicting kinds across nested states fail fast at start() before anything runs.
      const conflicting = {
        def: {
          initial: 'a',
          states: {
            a: {
              calls: ({ single }: { single: Function }) => ({
                save: single('worker', 'SAVE', { args: () => ({ text: '' }), done: () => {} }),
              }),
            },
            outer: {
              initial: 'inner',
              states: {
                inner: {
                  calls: ({ each }: { each: Function }) => ({
                    save: each('worker', 'RUN', { args: (id: string) => ({ id }), done: () => {} }),
                  }),
                },
              },
            },
          },
        },
      }
      throws(() => sys.start('bad-calls', conflicting as never), {
        message: 'bad-calls declares call save with conflicting kinds (single and each)',
      })

      const directShadow = {
        def: {
          initial: 'a',
          calls: ({ single }: { single: Function }) => ({
            save: single('worker', 'SAVE', { args: () => ({ text: '' }), done: () => {} }),
          }),
          states: {
            a: {
              calls: ({ single }: { single: Function }) => ({
                save: single('worker', 'SAVE', { args: () => ({ text: '' }), done: () => {} }),
              }),
            },
          },
        },
      }
      throws(() => sys.start('direct-call', directShadow as never), {
        message: 'direct-call declares call save again at a, shadowing an enclosing state',
      })
      strictEqual('direct-call' in sys.snapshot(), false)

      const deepShadow = {
        def: {
          initial: 'mid',
          calls: ({ single }: { single: Function }) => ({
            save: single('worker', 'SAVE', { args: () => ({ text: '' }), done: () => {} }),
          }),
          states: {
            mid: {
              initial: 'leaf',
              states: {
                leaf: {
                  calls: ({ single }: { single: Function }) => ({
                    save: single('worker', 'SAVE', { args: () => ({ text: '' }), done: () => {} }),
                  }),
                },
              },
            },
          },
        },
      }
      throws(() => sys.start('deep-call', deepShadow as never), {
        message: 'deep-call declares call save again at mid.leaf, shadowing an enclosing state',
      })
      strictEqual('deep-call' in sys.snapshot(), false)

      const midShadow = {
        def: {
          initial: 'mid',
          states: {
            mid: {
              initial: 'leaf',
              calls: ({ single }: { single: Function }) => ({
                save: single('worker', 'SAVE', { args: () => ({ text: '' }), done: () => {} }),
              }),
              states: {
                leaf: {
                  calls: ({ single }: { single: Function }) => ({
                    save: single('worker', 'SAVE', { args: () => ({ text: '' }), done: () => {} }),
                  }),
                },
              },
            },
          },
        },
      }
      throws(() => sys.start('mid-call', midShadow as never), {
        message: 'mid-call declares call save again at mid.leaf, shadowing an enclosing state',
      })

      // `calls` (`pending`) and `arms` (`armed`) are separate namespaces, so a child timer may share an enclosing call's name.
      const crossNamespace = state<{ calls: { save: 'single' }; states: { a: { arms: { save: 'single' } } } }>()({
        calls: ({ single }) => ({ save: single('worker', 'SAVE', { args: () => ({ text: '' }), done: () => {} }) }),
        initial: 'a',
        states: { a: { arms: ({ single }) => ({ save: single({ after: 100 }) }) } },
      })
      const crossHandle = sys.start('cross', crossNamespace)
      deepStrictEqual(sys.read(crossHandle).pending, { save: false })
      deepStrictEqual(sys.read(crossHandle).armed, { save: false })

      // Untyped call on an `each` entry without a string key reports a defect and does not corrupt `pending`.
      const defects: Array<{ message: string; ref?: string }> = []
      const guarded = system({ side: 'backend', onDefect: (d) => defects.push({ message: d.message, ref: d.ref }) })
      const did: string[] = []
      guarded.start('worker', worker(did))
      const m = state<{ calls: { run: 'each' } }, { type: 'MISSING' } | { type: 'NUM' }>()({
        calls: ({ each }) => ({ run: each('worker', 'RUN', { args: (id) => ({ id }), done: () => {} }) }),
        on: {
          MISSING: (_, { call }) => {
            ;(call as (n: string) => void)('run')
          },
          NUM: (_, { call }) => {
            ;(call as (n: string, k: unknown) => void)('run', 42)
          },
        },
      })
      const mh = guarded.start('m', m)
      guarded.send(mh, { type: 'MISSING' })
      guarded.send(mh, { type: 'NUM' })
      deepStrictEqual(defects, [
        { message: 'm cannot call run without a string key', ref: 'm' },
        { message: 'm cannot call run without a string key', ref: 'm' },
      ])
      deepStrictEqual(guarded.read(mh).pending, { run: dict() })
      deepStrictEqual(did, [])
      guarded.stop()
      sys.stop()
    },
  ],
]

// ── what a call delivers once it is no longer the one pending ───────────────────────────────────────────────────────

type CrewEvent =
  | { type: 'ADD'; id: string }
  | { type: 'DROP'; id: string }
  | { type: 'NOTE'; note: string }
  | { type: 'TURN'; on: boolean }
type Crew = {
  data: { note: string; done: string[]; heard: string[] }
  states: { on: { calls: { run: 'each' } }; off: {} }
}
/** Runs a job for each id it is told. A job that says it runs instead of another has that one cancelled. */
const crew = state<Crew, CrewEvent>()({
  data: { note: '', done: [], heard: [] },
  initial: 'on',
  on: {
    NOTE: ({ note }) => ({ data: { note } }),
    TURN: ({ on }) => ({ at: on ? 'on' : 'off' }),
  },
  states: {
    on: {
      calls: ({ each }) => ({
        run: each('worker', 'RUN', {
          args: (id) => ({ id }),
          progress: (updates, { cancel }) => {
            for (const update of updates)
              if (update.startsWith('instead of ')) cancel('run', update.slice('instead of '.length))
            return {
              data: (d) => {
                d.heard.push(...updates)
              },
            }
          },
          done: (outcome, { key }) => ({
            data: (d) => {
              d.done.push(`${key}: ${outcome.ok ? outcome.value : outcome.failure.kind}`)
            },
          }),
        }),
      }),
      on: {
        ADD: ({ id }, { call }) => {
          call('run', id)
        },
        DROP: ({ id }, { cancel }) => {
          cancel('run', id)
        },
      },
    },
    off: {},
  },
})
/**
 * A window whose backend is this check's: each ask across is kept, to be heard from when the check says, and is
 * heard from whether or not it was given up. Its frames are the check's to run too.
 */
const atCrew = (host: { limit?: number } = {}) => {
  const asked: Array<{ says(update: string): void; ends(value: string): void }> = []
  const logs: StepLog[] = []
  const defects: string[] = []
  const frames: Array<() => void> = []
  let logged = (): void => {}
  const sys = system({
    side: 'window',
    ...host,
    frame: (run) => {
      frames.push(run)
    },
    log: (step) => {
      logs.push(step)
      logged()
    },
    onDefect: (defect) => {
      defects.push(defect.message)
    },
  })
  sys.attach({
    tell: () => {},
    follow: () => ({ stop: () => {} }),
    ask: (_to, _name, _args, says, ends: (outcome: PortOutcome) => void) => {
      asked.push({ says, ends: (value) => ends({ ok: true, value }) })
      return () => {}
    },
  })
  const it = sys.start('crew', crew)
  return {
    sys,
    asked,
    defects,
    send: (event: CrewEvent): void => sys.send(it, event),
    now: () => sys.read(it).data,
    pending: () => sys.read(it).pending,
    frame: (): void => {
      for (const run of frames.splice(0)) run()
    },
    /** The next step this window takes: what a check waits for while a call is still pending, and so nothing is at rest. */
    step: (): Promise<void> =>
      reached(
        new Promise<void>((resolve) => {
          logged = resolve
        }),
      ),
    steps: (): string[] =>
      logs.map((step) =>
        step.handled
          .map((one) => {
            const label = one.kind === 'start' ? one.at : one.name
            return `${one.kind} ${label}${one.key === undefined ? '' : `/${one.key}`}`
          })
          .join(', '),
      ),
    numbers: (): number[] => logs.map((step) => step.number),
    changed: (): boolean[] => logs.map((step) => step.changed.crew?.pending ?? false),
  }
}
/**
 * A call heard from while it is pending, after it was cancelled, after it was cancelled and called again, behind the
 * step that cancels it, and behind the step that leaves its state.
 */
const called = async (it: ReturnType<typeof atCrew>): Promise<void> => {
  const { send, asked } = it
  send({ type: 'ADD', id: 'a' })
  asked[0]!.says('a: half')
  it.frame()
  asked[0]!.ends('a')
  await rest()
  // Cancelled, and then heard from.
  send({ type: 'ADD', id: 'b' })
  send({ type: 'DROP', id: 'b' })
  asked[1]!.says('b: half')
  it.frame()
  asked[1]!.ends('b')
  // Cancelled and called again: the first is heard from while the second is pending under its name.
  send({ type: 'ADD', id: 'c' })
  send({ type: 'DROP', id: 'c' })
  send({ type: 'ADD', id: 'c' })
  asked[2]!.says('the first c: half')
  it.frame()
  asked[2]!.ends('the first c')
  deepStrictEqual(it.pending(), { run: dict({ c: true }) })
  asked[3]!.ends('c')
  await rest()
  // In one read from the backend: d ends, and e says it runs instead of d. What e said is handed over first, and
  // cancels d, so how d ended has its turn once d is no longer pending.
  send({ type: 'ADD', id: 'd' })
  send({ type: 'ADD', id: 'e' })
  asked[4]!.ends('d')
  asked[5]!.says('instead of d')
  await it.step()
  it.frame()
  deepStrictEqual(it.pending(), { run: dict({ e: true }) })
  // The state is left, and behind that in one read comes what e said, and how it ended.
  let once = true
  const stop = it.sys.subscribe(() => {
    if (!once) return
    once = false
    send({ type: 'TURN', on: false })
    asked[5]!.says('e: half')
    asked[5]!.ends('e')
  })
  send({ type: 'NOTE', note: 'leaving' })
  stop()
  it.frame()
  // Back, a call is pending again, and is heard from.
  send({ type: 'TURN', on: true })
  send({ type: 'ADD', id: 'f' })
  asked[6]!.says('f: half')
  it.frame()
  asked[6]!.ends('f')
  await rest()
  it.frame()
}
/** Every step `called` takes: one for each event, each answer from the backend, and each delivery of a call pending. */
const CALLED_STEPS = [
  'start on',
  'event ADD, call run/a',
  'progress run/a',
  'answer RUN',
  'done run/a',
  'event ADD, call run/b',
  'event DROP, cancel run/b',
  'answer RUN',
  'event ADD, call run/c',
  'event DROP, cancel run/c',
  'event ADD, call run/c',
  'answer RUN',
  'answer RUN',
  'done run/c',
  'event ADD, call run/d',
  'event ADD, call run/e',
  'answer RUN',
  'progress run/e, cancel run/d',
  'event NOTE',
  'event TURN',
  'answer RUN',
  'event TURN',
  'event ADD, call run/f',
  'progress run/f',
  'answer RUN',
  'done run/f',
]

const staleChecks: Array<[string, () => Promise<void>]> = [
  [
    'what a call delivers once it is no longer pending takes no step, and what one pending delivers takes one',
    async () => {
      const it = atCrew()
      await called(it)
      strictEqual(it.asked.length, 7)
      deepStrictEqual(it.steps(), CALLED_STEPS)
      deepStrictEqual(
        it.numbers(),
        CALLED_STEPS.map((_, at) => at + 1),
      )
      deepStrictEqual(it.now(), {
        note: 'leaving',
        done: ['a: a', 'c: c', 'f: f'],
        heard: ['a: half', 'instead of d', 'f: half'],
      })
      deepStrictEqual(it.pending(), { run: dict() })
      // What is pending changed in each step that called, cancelled or took how one ended, and in the one that left
      // the state while e was pending: in no other.
      deepStrictEqual(
        it.changed(),
        CALLED_STEPS.map((step, at) => /call |cancel |done /.test(step) || at === CALLED_STEPS.indexOf('event TURN')),
      )
      deepStrictEqual(it.defects, [])
      strictEqual(it.sys.idle(), true)
    },
  ],
  [
    'what a call delivers once it is no longer pending counts for nothing against the limit',
    async () => {
      // Exactly as many steps as it takes: one more, and the last delivery would be turned away.
      const it = atCrew({ limit: CALLED_STEPS.length })
      await called(it)
      deepStrictEqual(it.steps(), CALLED_STEPS)
      deepStrictEqual(
        { done: it.now().done, pending: it.pending(), defects: it.defects },
        { done: ['a: a', 'c: c', 'f: f'], pending: { run: dict() }, defects: [] },
      )
      // And it was the limit: the next thing is not taken.
      it.send({ type: 'NOTE', note: 'one too many' })
      strictEqual(it.now().note, 'leaving')
      strictEqual(it.defects.length, 1)
    },
  ],
]

// ── the commit surface's writes, under every ordering ───────────────────────────────────────────────────────────────

const repository = (schedule: Schedule) => {
  const backend = system({ side: 'backend', later: schedule.later })
  const code = backend.start(
    'code',
    git((what) => schedule.work(what, null)),
  )
  const window = system({ side: 'window', later: schedule.later })
  connect(window, backend, schedule)
  const surface = window.start('commit', commit)
  return {
    send: (event: CommitEvent): void => window.send(surface, event),
    now: () => window.read(surface).data,
    pending: () => window.read(surface).pending,
    held: () => backend.read(code).data,
  }
}
const staging = (schedule: Schedule): (() => void) => {
  const it = repository(schedule)
  schedule.does(
    'the user',
    ['stages a', () => it.send({ type: 'commit.STAGE_FILE', path: 'a.ts' })],
    ['stages b', () => it.send({ type: 'commit.STAGE_FILE', path: 'b.ts' })],
  )
  return () => {
    deepStrictEqual([...it.held().staged].sort(), ['a.ts', 'b.ts'])
    deepStrictEqual(
      { pending: it.pending(), error: it.now().gitError },
      { pending: { stage: dict(), unstage: dict(), revert: 0, push: false }, error: null },
    )
    // What is shown is what the repository holds: the last read was made after the last write.
    deepStrictEqual(
      { ...it.now().gitStatus, staged: [...it.now().gitStatus!.staged].sort() },
      { staged: ['a.ts', 'b.ts'], unstaged: ['c.ts'], ahead: 2 },
    )
  }
}
const pushing = (schedule: Schedule): (() => void) => {
  const it = repository(schedule)
  schedule.does(
    'the user',
    ['pushes', () => it.send({ type: 'commit.PUSH_BRANCH' })],
    ['stops', () => it.send({ type: 'commit.STOP_PUSH' })],
  )
  return () => {
    deepStrictEqual(
      { push: it.pending().push, phase: it.now().pushPhase, error: it.now().gitError },
      { push: false, phase: null, error: null },
    )
    // It was either pushed or it was not: nothing in between is shown.
    strictEqual(it.now().gitStatus?.ahead, it.held().ahead)
  }
}

function makeTypedCallsFixture() {
  type SvcAsks = {
    PING: { args: {}; answer: string }
    COMMIT: { args: { message: string; amend?: boolean }; progress: string; answer: string }
    HUNK: { args: { path: string; hunk: number }; progress: string; answer: string }
    UPLOAD: { args: { file: string }; progress: string; answer: string }
  }
  type SvcNet = { systems: { svc: { events: never; asks: SvcAsks } }; surfaces: {}; views: {} }
  const svcState = forNet<SvcNet>()
  const gated = new Map<string, () => void>()
  const aborted: string[] = []
  const waitGated = (tag: string, signal: AbortSignal) =>
    new Promise<void>((resolve) => {
      gated.set(tag, resolve)
      signal.addEventListener(
        'abort',
        () => {
          aborted.push(tag)
          resolve()
        },
        { once: true },
      )
    })
  const svc = svcState<{}, never, SvcAsks>()({
    answers: {
      PING: async () => {
        await turns(1)
        return 'pong'
      },
      COMMIT: async ({ message, amend }, { progress, signal }) => {
        const tag = `commit:${message}:${Boolean(amend)}`
        progress('preparing')
        await waitGated(tag, signal)
        return `committed:${message}`
      },
      HUNK: async ({ path, hunk }, { progress, signal }) => {
        const tag = `hunk:${path}#${hunk}`
        progress(`staging-${hunk}`)
        await waitGated(tag, signal)
        return `staged:${path}#${hunk}`
      },
      UPLOAD: async ({ file }, { progress, signal }) => {
        const tag = `upload:${file}`
        progress(`uploading:${file}`)
        await waitGated(tag, signal)
        return `uploaded:${file}`
      },
    },
  })
  type PanelShape = {
    data: { prefix: string; log: string[]; frozenInput: boolean[] }
    states: {
      on: {
        calls: {
          ping: 'single'
          pingMany: 'many'
          bareEach: 'each'
          commit: { single: { message: string; amend?: boolean } }
          hunk: { each: { hunk: number } }
          upload: { many: { file: string } }
          uploadMapped: { many: { name: string } }
        }
      }
      off: {}
    }
  }
  type PanelEvent =
    | { type: 'PING' }
    | { type: 'PING_MANY' }
    | { type: 'BARE_EACH'; key: string }
    | { type: 'COMMIT'; message: string; amend?: boolean }
    | { type: 'HUNK'; path: string; hunk: number }
    | { type: 'UPLOAD'; file: string }
    | { type: 'UPLOAD_MAPPED'; name: string }
    | { type: 'CANCEL_UPLOADS' }
    | { type: 'LEAVE' }
  const pushLog = (line: string, frozen?: boolean) => ({
    data: (d: PanelShape['data']) => {
      d.log.push(line)
      if (frozen !== undefined) d.frozenInput.push(frozen)
    },
  })
  const panel = svcState<PanelShape, PanelEvent>()({
    data: { prefix: 'v1/', log: [], frozenInput: [] },
    initial: 'on',
    states: {
      on: {
        calls: ({ single, each, many }) => ({
          ping: single('svc', 'PING', { done: (o) => (o.ok ? pushLog(`ping:${o.value}`) : undefined) }),
          pingMany: many('svc', 'PING', { done: (o) => (o.ok ? pushLog(`pingMany:${o.value}`) : undefined) }),
          bareEach: each('svc', 'UPLOAD', {
            args: (key, data) => ({ file: `${data.prefix}${key}` }),
            done: (o, { key }) => (o.ok ? pushLog(`bare:${key}:${o.value}`) : undefined),
          }),
          commit: single('svc', 'COMMIT', {
            progress: (u, { input }) => pushLog(`commit-p:${input.message}:${u.join(',')}`, Object.isFrozen(input)),
            done: (o, { input }) =>
              o.ok ? pushLog(`commit-d:${input.message}:${o.value}`, Object.isFrozen(input)) : undefined,
          }),
          hunk: each('svc', 'HUNK', {
            args: (path, input) => ({ path, hunk: input.hunk }),
            progress: (u, { key, input }) =>
              pushLog(`hunk-p:${key}#${input.hunk}:${u.join(',')}`, Object.isFrozen(input)),
            done: (o, { key, input }) => (o.ok ? pushLog(`hunk-d:${key}#${input.hunk}:${o.value}`) : undefined),
          }),
          upload: many('svc', 'UPLOAD', {
            progress: (u, { input }) => pushLog(`upload-p:${input.file}:${u.join(',')}`, Object.isFrozen(input)),
            done: (o, { input }) => (o.ok ? pushLog(`upload-d:${input.file}:${o.value}`) : undefined),
          }),
          uploadMapped: many('svc', 'UPLOAD', {
            args: (input, data) => ({ file: `${data.prefix}${input.name}` }),
            done: (o, { input }) => (o.ok ? pushLog(`mapped-d:${input.name}:${o.value}`) : undefined),
          }),
        }),
        on: {
          PING: (_, { call }) => call('ping'),
          PING_MANY: (_, { call }) => call('pingMany'),
          BARE_EACH: ({ key }, { call }) => call('bareEach', key),
          COMMIT: ({ message, amend }, { call }) => call('commit', { message, amend }),
          HUNK: ({ path, hunk }, { call }) => call('hunk', path, { hunk }),
          UPLOAD: ({ file }, { call }) => call('upload', { file }),
          UPLOAD_MAPPED: ({ name }, { call }) => call('uploadMapped', { name }),
          CANCEL_UPLOADS: (_, { cancel }) => cancel('upload'),
          LEAVE: () => ({ at: 'off' }),
        },
      },
      off: {},
    },
  })
  const logs: StepLog[] = []
  const defects: string[] = []
  const sys = system({ side: 'backend', log: (step) => logs.push(step), onDefect: (d) => defects.push(d.message) })
  sys.start('svc', svc)
  const h = sys.start('panel', panel)
  const held = mirror(sys, h)
  return {
    sys,
    h,
    held,
    svcState,
    gated,
    aborted,
    logs,
    defects,
    stop: () => {
      held.stop()
      sys.stop()
    },
  }
}

const whenPendingChecks: Array<[string, () => Promise<void>]> = [
  [
    "single call with whenPending: 'restart' aborts prior in-flight ask, drops stale progress and done, and skips spurious pending notice",
    async () => {
      type AskNet = {
        systems: {
          svc: { events: never; asks: { SAVE: { args: { text: string }; progress: string; answer: string } } }
        }
        surfaces: {}
        views: {}
      }
      const net = forNet<AskNet>()
      const pendingAsks: Array<{
        text: string
        signal: AbortSignal
        progress: (u: string) => void
        resolve: (v: string) => void
      }> = []
      const aborted: string[] = []
      const svc = net<{}, never, AskNet['systems']['svc']['asks']>()({
        answers: {
          SAVE: ({ text }, { progress, signal }) =>
            new Promise<string>((resolve) => {
              signal.addEventListener(
                'abort',
                () => {
                  aborted.push(text)
                },
                { once: true },
              )
              pendingAsks.push({ text, signal, progress, resolve })
            }),
        },
      })
      const editor = net<
        { data: { heard: string[]; saved: string[] }; calls: { save: { single: { text: string } } } },
        { type: 'SAVE'; text: string }
      >()({
        data: { heard: [], saved: [] },
        calls: ({ single }) => ({
          save: single('svc', 'SAVE', {
            whenPending: 'restart',
            progress: (updates, { input }) => ({
              data: (d) => {
                d.heard.push(`${input.text}:${updates.join(',')}`)
              },
            }),
            done: (outcome, { input }) =>
              outcome.ok
                ? {
                    data: (d) => {
                      d.saved.push(`${input.text}=${outcome.value}`)
                    },
                  }
                : undefined,
          }),
        }),
        on: {
          SAVE: ({ text }, { call }) => {
            call('save', { text })
          },
        },
      })

      const logs: StepLog[] = []
      const sys = system({ side: 'backend', log: (s) => logs.push(s) })
      sys.start('svc', svc)
      const h = sys.start('editor', editor)
      let subCalls = 0
      sys.subscribe(() => {
        subCalls++
      })

      sys.send(h, { type: 'SAVE', text: 'v1' })
      strictEqual(sys.read(h).pending.save, true)
      strictEqual(subCalls, 1)
      strictEqual(pendingAsks.length, 1)

      // Calling again while pending aborts v1, starts v2, and does not spuriously notify subscribers (`true -> true`).
      sys.send(h, { type: 'SAVE', text: 'v2' })
      strictEqual(sys.read(h).pending.save, true)
      strictEqual(subCalls, 1)
      deepStrictEqual(aborted, ['v1'])
      strictEqual(pendingAsks.length, 2)
      strictEqual(pendingAsks[0]!.signal.aborted, true)
      strictEqual(pendingAsks[1]!.signal.aborted, false)

      // Late progress and resolution from superseded v1 are completely discarded.
      pendingAsks[0]!.progress('stale')
      pendingAsks[0]!.resolve('old-result')
      pendingAsks[1]!.progress('fresh')
      pendingAsks[1]!.resolve('new-result')
      await rest()

      strictEqual(sys.read(h).pending.save, false)
      strictEqual(sys.idle(), true)
      deepStrictEqual(sys.read(h).data, { heard: ['v2:fresh'], saved: ['v2=new-result'] })
      const restartStep = logs.find((s) => s.sent.some((e) => e.kind === 'cancelled'))
      ok(restartStep !== undefined)
      strictEqual(restartStep.changed.editor?.pending ?? false, false)
      sys.stop()
    },
  ],

  [
    "explicit whenPending: 'ignore' on single and each keeps dedupe behavior without aborting",
    async () => {
      const { sys, svcState, gated, aborted, stop } = makeTypedCallsFixture()
      const m = svcState<
        { data: { log: string[] }; calls: { save: { single: { file: string } }; run: { each: { file: string } } } },
        { type: 'SAVE'; file: string } | { type: 'RUN'; key: string; file: string }
      >()({
        data: { log: [] },
        calls: ({ single, each }) => ({
          save: single('svc', 'UPLOAD', {
            whenPending: 'ignore',
            done: (o, { input }) => ({
              data: (d) => {
                d.log.push(`save:${input.file}:${o.ok ? o.value : o.failure.kind}`)
              },
            }),
          }),
          run: each('svc', 'UPLOAD', {
            whenPending: 'ignore',
            args: (_key, input) => ({ file: input.file }),
            done: (o, { key, input }) => ({
              data: (d) => {
                d.log.push(`run:${key}:${input.file}:${o.ok ? o.value : o.failure.kind}`)
              },
            }),
          }),
        }),
        on: {
          SAVE: ({ file }, { call }) => call('save', { file }),
          RUN: ({ key, file }, { call }) => call('run', key, { file }),
        },
      })
      const h = sys.start('ign', m)
      sys.send(h, { type: 'SAVE', file: 'a.txt' })
      sys.send(h, { type: 'SAVE', file: 'b.txt' })
      sys.send(h, { type: 'RUN', key: 'k', file: 'k1.txt' })
      sys.send(h, { type: 'RUN', key: 'k', file: 'k2.txt' })
      strictEqual(gated.has('upload:b.txt'), false)
      strictEqual(gated.has('upload:k2.txt'), false)
      gated.get('upload:a.txt')!()
      gated.get('upload:k1.txt')!()
      await rest()
      deepStrictEqual(aborted, [])
      deepStrictEqual([...sys.read(h).data.log].sort(), ['run:k:k1.txt:uploaded:k1.txt', 'save:a.txt:uploaded:a.txt'])
      stop()
    },
  ],

  [
    "each call with whenPending: 'restart' aborts and restarts only the matching key, leaving other keys untouched",
    async () => {
      const { sys, svcState, gated, aborted, stop } = makeTypedCallsFixture()
      const m = svcState<
        { data: { log: string[] }; calls: { diff: { each: { file: string } } } },
        { type: 'DIFF'; key: string; file: string }
      >()({
        data: { log: [] },
        calls: ({ each }) => ({
          diff: each('svc', 'UPLOAD', {
            whenPending: 'restart',
            args: (_key, input) => ({ file: input.file }),
            done: (o, { key, input }) => ({
              data: (d) => {
                d.log.push(`${key}:${input.file}:${o.ok ? o.value : o.failure.kind}`)
              },
            }),
          }),
        }),
        on: {
          DIFF: ({ key, file }, { call }) => call('diff', key, { file }),
        },
      })
      const h = sys.start('keyed-restart', m)
      let subCalls = 0
      sys.subscribe(() => {
        subCalls++
      })
      sys.send(h, { type: 'DIFF', key: 'a', file: 'a1.ts' })
      sys.send(h, { type: 'DIFF', key: 'b', file: 'b1.ts' })
      strictEqual(subCalls, 2)
      deepStrictEqual(sys.read(h).pending.diff, dict({ a: true, b: true }))

      // Restart key `a` only: `a1.ts` aborts, `b1.ts` continues untouched, and no spurious pending notice fires.
      sys.send(h, { type: 'DIFF', key: 'a', file: 'a2.ts' })
      strictEqual(subCalls, 2)
      deepStrictEqual(aborted, ['upload:a1.ts'])
      deepStrictEqual(sys.read(h).pending.diff, dict({ a: true, b: true }))

      gated.get('upload:a2.ts')!()
      gated.get('upload:b1.ts')!()
      await rest()
      deepStrictEqual(sys.read(h).pending.diff, dict())
      deepStrictEqual([...sys.read(h).data.log].sort(), ['a:a2.ts:uploaded:a2.ts', 'b:b1.ts:uploaded:b1.ts'])
      stop()
    },
  ],

  [
    "local own-work single and each calls with whenPending: 'restart' abort previous signal and run fresh work",
    async () => {
      const local = forNet()
      const started: Array<{ tag: string; signal: AbortSignal; end: (v: string) => void }> = []
      const hold = (tag: string, signal: AbortSignal): Promise<string> =>
        new Promise((end) => {
          started.push({ tag, signal, end })
        })
      const m = local<
        {
          data: { log: string[] }
          calls: { save: { single: { text: string } }; sync: { each: { rev: number } } }
        },
        { type: 'SAVE'; text: string } | { type: 'DOUBLE_SAVE' } | { type: 'SYNC'; key: string; rev: number }
      >()({
        data: { log: [] },
        calls: ({ single, each }) => ({
          save: single({
            whenPending: 'restart',
            work: ({ text }, { signal }) => hold(`save:${text}`, signal),
            done: (o, { input }) =>
              o.ok
                ? {
                    data: (d) => {
                      d.log.push(`save:${input.text}=${o.value}`)
                    },
                  }
                : undefined,
          }),
          sync: each({
            whenPending: 'restart',
            args: (key, { rev }) => `${key}@${rev}`,
            work: (tag, { signal }) => hold(`sync:${tag}`, signal),
            done: (o, { key, input }) =>
              o.ok
                ? {
                    data: (d) => {
                      d.log.push(`sync:${key}@${input.rev}=${o.value}`)
                    },
                  }
                : undefined,
          }),
        }),
        on: {
          SAVE: ({ text }, { call }) => call('save', { text }),
          DOUBLE_SAVE: (_, { call }) => {
            call('save', { text: 'skipped' })
            call('save', { text: 'kept' })
          },
          SYNC: ({ key, rev }, { call }) => call('sync', key, { rev }),
        },
      })
      const sys = system({ side: 'window' })
      const h = sys.start('w', m)

      // Same-step double call: first work is aborted before commit and never starts.
      sys.send(h, { type: 'DOUBLE_SAVE' })
      deepStrictEqual(
        started.map((s) => s.tag),
        ['save:kept'],
      )
      // Cross-step restart: aborts previous work's signal and starts fresh work.
      sys.send(h, { type: 'SAVE', text: 'final' })
      strictEqual(started[0]!.signal.aborted, true)
      strictEqual(started[1]!.tag, 'save:final')
      strictEqual(started[1]!.signal.aborted, false)
      started[0]!.end('stale')
      started[1]!.end('fresh')

      // Keyed own-work restart: restarts only the matching key.
      sys.send(h, { type: 'SYNC', key: 'x', rev: 1 })
      sys.send(h, { type: 'SYNC', key: 'y', rev: 1 })
      sys.send(h, { type: 'SYNC', key: 'x', rev: 2 })
      strictEqual(started[2]!.tag, 'sync:x@1')
      strictEqual(started[2]!.signal.aborted, true)
      strictEqual(started[3]!.tag, 'sync:y@1')
      strictEqual(started[3]!.signal.aborted, false)
      strictEqual(started[4]!.tag, 'sync:x@2')
      strictEqual(started[4]!.signal.aborted, false)
      started[2]!.end('stale-x')
      started[3]!.end('ok-y')
      started[4]!.end('ok-x')
      await rest()

      strictEqual(sys.idle(), true)
      strictEqual(sys.read(h).pending.save, false)
      deepStrictEqual(sys.read(h).pending.sync, dict())
      deepStrictEqual([...sys.read(h).data.log].sort(), ['save:final=fresh', 'sync:x@2=ok-x', 'sync:y@1=ok-y'])
      sys.stop()
    },
  ],

  [
    "whenPending: 'restart' leaves the previous in-flight call intact when args() or the calling handler throws",
    async () => {
      const { sys, svcState, gated, aborted, defects, stop } = makeTypedCallsFixture()
      const m = svcState<
        { data: { saved: string[] }; calls: { save: { single: { file: string } } } },
        { type: 'SAVE'; file: string } | { type: 'SAVE_AND_THROW'; file: string }
      >()({
        data: { saved: [] },
        calls: ({ single }) => ({
          save: single('svc', 'UPLOAD', {
            whenPending: 'restart',
            args: ({ file }) => {
              if (file === 'bad-args') throw new Error('args exploded')
              return { file }
            },
            done: (o) =>
              o.ok
                ? {
                    data: (d) => {
                      d.saved.push(o.value)
                    },
                  }
                : undefined,
          }),
        }),
        on: {
          SAVE: ({ file }, { call }) => call('save', { file }),
          SAVE_AND_THROW: ({ file }, { call }) => {
            call('save', { file })
            throw new Error('handler exploded')
          },
        },
      })
      const h = sys.start('atomic', m)

      sys.send(h, { type: 'SAVE', file: 'first.txt' })
      strictEqual(sys.read(h).pending.save, true)

      // Handler throwing rolls back its queued call without touching the running call.
      sys.send(h, { type: 'SAVE_AND_THROW', file: 'never.txt' })
      strictEqual(sys.read(h).pending.save, true)
      deepStrictEqual(aborted, [])

      // args() throwing reports a defect without aborting or dropping the running call.
      sys.send(h, { type: 'SAVE', file: 'bad-args' })
      strictEqual(sys.read(h).pending.save, true)
      deepStrictEqual(aborted, [])

      gated.get('upload:first.txt')!()
      await rest()
      strictEqual(sys.read(h).pending.save, false)
      deepStrictEqual(sys.read(h).data.saved, ['uploaded:first.txt'])
      ok(defects.some((d) => d.includes('handler exploded')))
      ok(defects.some((d) => d.includes('atomic could not say what to ask save for: args exploded')))
      stop()
    },
  ],

  [
    'invalid whenPending values and whenPending on many are refused at start and report a defect for started children',
    async () => {
      const defects: Array<{ message: string; ref?: string }> = []
      const sys = system({ side: 'backend', onDefect: (d) => defects.push({ message: d.message, ref: d.ref }) })
      const singleWith = (whenPending: unknown) => ({
        def: {
          calls: ({ single }: { single: Function }) => ({
            save: single('worker', 'SAVE', { whenPending, done: () => {} }),
          }),
        },
      })
      const eachWith = (whenPending: unknown) => ({
        def: {
          calls: ({ each }: { each: Function }) => ({
            run: each('worker', 'RUN', { whenPending, args: (id: string) => ({ id }), done: () => {} }),
          }),
        },
      })
      const manyWith = (whenPending: unknown) => ({
        def: {
          calls: ({ many }: { many: Function }) => ({
            up: many('worker', 'SAVE', { whenPending, done: () => {} }),
          }),
        },
      })

      throws(() => sys.start('bad-str', singleWith('reset') as never), {
        message: "bad-str declares call save with whenPending 'reset': it is 'ignore' or 'restart'",
      })
      throws(() => sys.start('bad-bool', eachWith(true) as never), {
        message: "bad-bool declares call run with whenPending true: it is 'ignore' or 'restart'",
      })
      throws(
        () =>
          sys.start('nested-null', {
            def: {
              initial: 'a',
              states: {
                a: {
                  calls: ({ single }: { single: Function }) => ({
                    save: single({ whenPending: null, work: () => 'x', done: () => {} }),
                  }),
                },
              },
            },
          } as never),
        {
          message: "nested-null declares call save with whenPending null: it is 'ignore' or 'restart'",
        },
      )
      throws(() => sys.start('many-restart', manyWith('restart') as never), {
        message: 'many-restart declares call up with whenPending: many calls always run concurrently',
      })
      throws(() => sys.start('many-ignore', manyWith('ignore') as never), {
        message: 'many-ignore declares call up with whenPending: many calls always run concurrently',
      })
      throws(
        () =>
          sys.start('many-work', {
            def: {
              calls: ({ many }: { many: Function }) => ({
                up: many({ whenPending: 'restart', work: () => 'x', done: () => {} }),
              }),
            },
          } as never),
        {
          message: 'many-work declares call up with whenPending: many calls always run concurrently',
        },
      )

      // Valid values start cleanly.
      for (const whenPending of ['ignore', 'restart', undefined]) {
        deepStrictEqual(sys.read(sys.start(`ok-s-${String(whenPending)}`, singleWith(whenPending) as never)), {
          data: {},
          pending: { save: false },
        })
        deepStrictEqual(sys.read(sys.start(`ok-e-${String(whenPending)}`, eachWith(whenPending) as never)), {
          data: {},
          pending: { run: dict() },
        })
      }
      deepStrictEqual(sys.read(sys.start('ok-m-undef', manyWith(undefined) as never)), {
        data: {},
        pending: { up: 0 },
      })

      // A child started via `starts` with an invalid `whenPending` reports a Defect and is not started.
      const parent = {
        def: {
          starts: () => ({ child: singleWith('bogus') }),
        },
      }
      sys.start('parent', parent as never)
      strictEqual('parent/child' in sys.snapshot(), false)
      deepStrictEqual(defects, [
        {
          message: "parent/child declares call save with whenPending 'bogus': it is 'ignore' or 'restart'",
          ref: 'parent/child',
        },
      ])
      sys.stop()
    },
  ],
]

await run([...checks, ...staleChecks, ...whenPendingChecks], async (tally) => {
  await tally.every(
    'two files staged at once are both staged, nothing is left under way, and the status shown is the last',
    () => sample(staging, { seed: 1, runs: 3_000 }),
    'sampled',
  )
  await tally.every(
    'a push stopped at any moment leaves no push under way and reports no failure',
    () => sample(pushing, { seed: 1, runs: 3_000 }),
    'sampled',
  )
  void explore
  void ok
})
