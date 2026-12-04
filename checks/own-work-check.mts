// A read or a write of a state's own: work given to `load`, `single`, `each` or `many` where a system and an ask go.
// It is read and given up as an ask is, starts as the step that asked for it commits, and what it gives or throws
// reaches `done` as an outcome.
//
// No check here waits for a while: where a check holds the work open, it waits for the work to have started.
//
//   npx vitest run own-work
import { deepStrictEqual, ok, strictEqual } from 'node:assert'
import { forNet, type StepLog, type WorkScope } from '../src/index.ts'
import { createInspector } from '../src/inspect.ts'
import { explore, onSchedule } from '../src/testing.ts'
import { rest, run, system } from './checks.mts'

const state = forNet()

/** A piece of work a check holds: it knows each time it was started, with what and the signal it was given, and the check ends it. */
const held = <A, T>() => {
  const started: Array<{ args: A; signal: AbortSignal; end: (value: T) => void; fail: (error: unknown) => void }> = []
  const waiting: Array<() => void> = []
  const work = (args: A, { signal }: { signal: AbortSignal }): Promise<T> =>
    new Promise<T>((end, fail) => {
      started.push({ args, signal, end, fail })
      for (const wake of waiting.splice(0)) wake()
    })
  /** Once the work has been started `count` times. */
  const startedAt = async (count: number): Promise<void> => {
    while (started.length < count)
      await new Promise<void>((wake) => {
        waiting.push(wake)
      })
  }
  return { work, started, startedAt }
}

type Reading = {
  data: { id: string; found: string | null; failure: string | null; error: unknown }
  states: { open: {}; shut: {} }
}
type ReadingEvent = { type: 'SELECT'; id: string } | { type: 'SHUT' }

const reading = (work: (id: string, scope: { signal: AbortSignal }) => string | PromiseLike<string>) =>
  state<Reading, ReadingEvent>()({
    data: { id: 'a', found: null, failure: null, error: null },
    initial: 'open',
    states: {
      open: {
        on: { SELECT: ({ id }) => ({ data: { id } }), SHUT: () => ({ at: 'shut' }) },
        loads: (load) => ({
          found: load({
            from: ['id'],
            args: ({ id }) => id,
            work,
            done: (outcome) =>
              outcome.ok
                ? { data: { found: outcome.value, failure: null } }
                : {
                    data: {
                      failure: `${outcome.failure.kind}: ${outcome.failure.message}`,
                      error: outcome.failure.error,
                    },
                  },
          }),
        }),
      },
      shut: {},
    },
  })

await run(
  [
    [
      "a read of the state's own is given what args made, and what it gives reaches done",
      async () => {
        const it = held<string, string>()
        const sys = system({ side: 'window' })
        const handle = sys.start('r', reading(it.work))
        await it.startedAt(1)
        deepStrictEqual(
          it.started.map((one) => one.args),
          ['a'],
        )
        it.started[0]!.end('found a')
        await rest()
        deepStrictEqual(
          { found: sys.read(handle).data.found, failure: sys.read(handle).data.failure },
          { found: 'found a', failure: null },
        )
      },
    ],

    [
      'it is read again when a field it reads changes: the one before is given up, and what it gives is not heard',
      async () => {
        const it = held<string, string>()
        const sys = system({ side: 'window' })
        const handle = sys.start('r', reading(it.work))
        await it.startedAt(1)
        sys.send(handle, { type: 'SELECT', id: 'b' })
        await it.startedAt(2)
        deepStrictEqual(
          it.started.map((one) => one.args),
          ['a', 'b'],
        )
        strictEqual(it.started[0]!.signal.aborted, true)
        strictEqual(it.started[1]!.signal.aborted, false)
        it.started[0]!.end('found a')
        it.started[1]!.end('found b')
        await rest()
        strictEqual(sys.read(handle).data.found, 'found b')
      },
    ],

    [
      'what it throws, or the promise it gives rejecting, reaches done as a failed outcome with what it threw',
      async () => {
        for (const [how, work] of [
          [
            'throws',
            (): string => {
              throw new Error('no such file')
            },
          ],
          ['rejects', (): Promise<string> => Promise.reject(new Error('no such file'))],
        ] as const) {
          const sys = system({ side: 'window' })
          const handle = sys.start('r', reading(work))
          await rest()
          strictEqual(sys.read(handle).data.failure, 'failed: no such file', how)
          ok(sys.read(handle).data.error instanceof Error, how)
        }
      },
    ],

    [
      'a value that is not a promise is given as it is',
      async () => {
        const sys = system({ side: 'window' })
        const handle = sys.start(
          'r',
          reading((id) => `found ${id} at once`),
        )
        await rest()
        strictEqual(sys.read(handle).data.found, 'found a at once')
      },
    ],

    [
      'a state left while its work is under way gives it up: its signal aborts, done is not called, and nothing waits on it',
      async () => {
        const it = held<string, string>()
        const sys = system({ side: 'window' })
        const handle = sys.start('r', reading(it.work))
        await it.startedAt(1)
        sys.send(handle, { type: 'SHUT' })
        await rest()
        strictEqual(it.started[0]!.signal.aborted, true)
        strictEqual(sys.idle(), true)
        // What it ends with later reaches nothing, and its failing is not a failure of the process.
        it.started[0]!.fail(new Error('aborted'))
        await rest()
        deepStrictEqual(
          { at: sys.read(handle).at, found: sys.read(handle).data.found, failure: sys.read(handle).data.failure },
          { at: 'shut', found: null, failure: null },
        )
      },
    ],

    [
      "a write of the state's own is pending while it is under way, and cancel gives it up",
      async () => {
        const it = held<{ text: string }, number>()
        const saw: string[] = []
        const writing = state<
          { data: { saved: number }; calls: { save: { single: { text: string } } } },
          { type: 'SAVE'; text: string } | { type: 'STOP' }
        >()({
          data: { saved: 0 },
          calls: ({ single }) => ({
            save: single({
              work: it.work,
              done: (outcome, { input }) => {
                saw.push(`${input.text} ${outcome.ok ? outcome.value : outcome.failure.message}`)
                return outcome.ok ? { data: { saved: outcome.value } } : undefined
              },
            }),
          }),
          on: {
            SAVE: ({ text }, { call }) => {
              call('save', { text })
            },
            STOP: (_, { cancel }) => {
              cancel('save')
            },
          },
        })
        const sys = system({ side: 'window' })
        const handle = sys.start('w', writing)
        sys.send(handle, { type: 'SAVE', text: 'one' })
        await it.startedAt(1)
        strictEqual(sys.read(handle).pending.save, true)
        // A second while one is pending is the same one.
        sys.send(handle, { type: 'SAVE', text: 'two' })
        it.started[0]!.end(3)
        await rest()
        deepStrictEqual(
          {
            pending: sys.read(handle).pending.save,
            saved: sys.read(handle).data.saved,
            saw,
            started: it.started.length,
          },
          { pending: false, saved: 3, saw: ['one 3'], started: 1 },
        )
        sys.send(handle, { type: 'SAVE', text: 'three' })
        await it.startedAt(2)
        sys.send(handle, { type: 'STOP' })
        await rest()
        strictEqual(it.started[1]!.signal.aborted, true)
        strictEqual(sys.read(handle).pending.save, false)
        it.started[1]!.end(5)
        await rest()
        deepStrictEqual({ saved: sys.read(handle).data.saved, saw }, { saved: 3, saw: ['one 3'] })
      },
    ],

    [
      'one for each key, given the key, and many at once',
      async () => {
        const opened = held<string, string>()
        const sent = held<{ to: string }, string>()
        const both = state<
          { data: { ids: string[]; seen: string[] }; calls: { send: { many: { to: string } } } },
          { type: 'SEND'; to: string }
        >()({
          data: { ids: ['x', 'y'], seen: [] },
          loads: (load) => ({
            open: load({
              each: 'ids',
              args: (key) => key,
              work: opened.work,
              done: (outcome, { key }) => ({
                data: (d) => {
                  d.seen.push(`${key}:${outcome.ok ? outcome.value : '?'}`)
                },
              }),
            }),
          }),
          calls: ({ many }) => ({
            send: many({
              work: sent.work,
              done: (outcome) => ({
                data: (d) => {
                  d.seen.push(`sent ${outcome.ok ? outcome.value : '?'}`)
                },
              }),
            }),
          }),
          on: {
            SEND: ({ to }, { call }) => {
              call('send', { to })
            },
          },
        })
        const sys = system({ side: 'window' })
        const handle = sys.start('b', both)
        await opened.startedAt(2)
        deepStrictEqual(opened.started.map((one) => one.args).sort(), ['x', 'y'])
        sys.send(handle, { type: 'SEND', to: 'p' })
        sys.send(handle, { type: 'SEND', to: 'q' })
        await sent.startedAt(2)
        strictEqual(sys.read(handle).pending.send, 2)
        for (const one of [...opened.started, ...sent.started])
          one.end(typeof one.args === 'string' ? one.args.toUpperCase() : (one.args as { to: string }).to)
        await rest()
        deepStrictEqual([...sys.read(handle).data.seen].sort(), ['sent p', 'sent q', 'x:X', 'y:Y'])
      },
    ],

    [
      'it starts as the step that asked for it commits, and not at all when that step is taken back',
      async () => {
        const it = held<{ text: string }, number>()
        const throwing = state<
          { data: { n: number }; calls: { save: { single: { text: string } } } },
          { type: 'SAVE' } | { type: 'SAVE_AND_THROW' }
        >()({
          data: { n: 0 },
          calls: ({ single }) => ({ save: single({ work: it.work, done: () => {} }) }),
          on: {
            SAVE: (_, { call }) => {
              call('save', { text: 'kept' })
              strictEqual(it.started.length, 0, 'started before the step committed')
            },
            SAVE_AND_THROW: (_, { call }) => {
              call('save', { text: 'taken back' })
              throw new Error('no')
            },
          },
        })
        const sys = system({ side: 'window', trace: () => {} })
        const handle = sys.start('t', throwing)
        sys.send(handle, { type: 'SAVE_AND_THROW' })
        await rest()
        strictEqual(it.started.length, 0)
        sys.send(handle, { type: 'SAVE' })
        await it.startedAt(1)
        deepStrictEqual(
          it.started.map((one) => one.args),
          [{ text: 'kept' }],
        )
      },
    ],

    [
      'one given up before its step commits, by a state left later in that step, is not started at all',
      async () => {
        const it = held<{ text: string }, number>()
        type Leaving = {
          data: { n: number }
          states: { open: { calls: { save: { single: { text: string } } } }; shut: {} }
        }
        const leaving = state<Leaving, { type: 'SAVE_AND_GO' } | { type: 'GO' }>()({
          data: { n: 0 },
          initial: 'open',
          states: {
            open: {
              calls: ({ single }) => ({ save: single({ work: it.work, done: () => {} }) }),
              on: {
                SAVE_AND_GO: (_, { call, raise }) => {
                  call('save', { text: 'unwanted' })
                  raise({ type: 'GO' })
                },
                GO: () => ({ at: 'shut' }),
              },
            },
            shut: {},
          },
        })
        const sys = system({ side: 'window' })
        const handle = sys.start('l', leaving)
        sys.send(handle, { type: 'SAVE_AND_GO' })
        await rest()
        deepStrictEqual({ at: sys.read(handle).at, started: it.started.length }, { at: 'shut', started: 0 })
      },
    ],

    [
      'the step it starts in says so, by name, and never what it was given',
      async () => {
        const logs: StepLog[] = []
        const sys = system({
          side: 'window',
          log: (step) => {
            logs.push(step)
          },
        })
        sys.start(
          'r',
          reading((id) => Promise.resolve(id)),
        )
        await rest()
        const sent = logs.flatMap((step) => step.sent)
        deepStrictEqual(
          sent.filter((one) => one.kind === 'work'),
          [{ kind: 'work', to: 'r', name: 'found', id: 1 }],
        )
        ok(logs.some((step) => step.handled.some((one) => one.kind === 'done' && one.name === 'found')))
      },
    ],

    [
      'work aborted before its step commits is neither started nor logged as sent',
      async () => {
        const it = held<{ text: string }, number>()
        const logs: StepLog[] = []
        const both = state<
          { data: { n: number }; calls: { save: { single: { text: string } } } },
          { type: 'CALL_AND_CANCEL' }
        >()({
          data: { n: 0 },
          calls: ({ single }) => ({ save: single({ work: it.work, done: () => {} }) }),
          on: {
            CALL_AND_CANCEL: (_, { call, cancel }) => {
              call('save', { text: 'gone' })
              cancel('save')
            },
          },
        })
        const sys = system({
          side: 'window',
          log: (step) => {
            logs.push(step)
          },
        })
        const handle = sys.start('c', both)
        sys.send(handle, { type: 'CALL_AND_CANCEL' })
        await rest()
        strictEqual(it.started.length, 0)
        deepStrictEqual(
          logs.flatMap((step) => step.sent).filter((one) => one.kind === 'work'),
          [],
        )
      },
    ],

    [
      'falsy primitive args (0 and empty string) run local loads while null, undefined, and false skip them',
      async () => {
        const seen: unknown[] = []
        const falsy = state<
          { data: { arg: number | string | null | undefined | false; got: unknown[] } },
          { type: 'SET'; arg: number | string | null | undefined | false }
        >()({
          data: { arg: 0, got: [] },
          on: { SET: ({ arg }) => ({ data: { arg } }) },
          loads: (load) => ({
            read: load({
              from: ['arg'],
              args: ({ arg }) => arg,
              work: (value) => {
                seen.push(value)
                return value
              },
              done: (outcome) =>
                outcome.ok
                  ? {
                      data: (d) => {
                        d.got.push(outcome.value)
                      },
                    }
                  : undefined,
            }),
          }),
        })
        const sys = system({ side: 'window' })
        const handle = sys.start('f', falsy)
        await rest()
        for (const arg of ['', null, 0, undefined, '', false] as const) {
          sys.send(handle, { type: 'SET', arg })
          await rest()
        }
        deepStrictEqual(seen, [0, '', 0, ''])
        deepStrictEqual(sys.read(handle).data.got, [0, '', 0, ''])
      },
    ],

    [
      'rejecting with a non-stringifiable or hostile value still settles pending and idle',
      async () => {
        const nullProto = Object.create(null) as unknown
        const badToString = {
          toString() {
            throw new Error('cannot stringify')
          },
        }
        for (const thrown of [nullProto, badToString]) {
          const sys = system({ side: 'window' })
          const handle = sys.start(
            'r',
            reading(() => Promise.reject(thrown)),
          )
          await rest()
          strictEqual(sys.idle(), true)
          strictEqual(sys.read(handle).data.failure, 'failed: [object Object]')
          strictEqual(sys.read(handle).data.error, thrown)
        }
        const hostileTag = {
          toString() {
            throw new Error('no string')
          },
          get [Symbol.toStringTag]() {
            throw new Error('no tag')
          },
        }
        const hostileError = new Error('ignored')
        Object.defineProperty(hostileError, 'message', {
          get() {
            throw new Error('no message')
          },
        })
        for (const thrown of [hostileTag, hostileError]) {
          const sys = system({ side: 'window' })
          const handle = sys.start(
            'r',
            reading(() => Promise.reject(thrown)),
          )
          await rest()
          strictEqual(sys.idle(), true)
          strictEqual(sys.read(handle).data.failure, 'failed: [unprintable error]')
          strictEqual(sys.read(handle).data.error, thrown)
        }
      },
    ],

    [
      'settling local work removes its abort listener from the signal',
      async () => {
        const removed: string[] = []
        const observe =
          (succeed: boolean) =>
          (_: unknown, { signal }: { signal: AbortSignal }): Promise<string> => {
            const orig = signal.removeEventListener.bind(signal)
            signal.removeEventListener = ((
              type: string,
              listener: EventListenerOrEventListenerObject,
              opts?: boolean | EventListenerOptions,
            ) => {
              removed.push(type)
              return orig(type, listener, opts)
            }) as typeof signal.removeEventListener
            return succeed ? Promise.resolve('ok') : Promise.reject(new Error('nope'))
          }
        const caller = state<
          { data: { last: string }; calls: { go: { single: boolean } } },
          { type: 'GO'; ok: boolean }
        >()({
          data: { last: '' },
          calls: ({ single }) => ({
            go: single({
              work: (okFlag, scope) => observe(okFlag)(okFlag, scope),
              done: (outcome) => ({ data: { last: outcome.ok ? outcome.value : outcome.failure.message } }),
            }),
          }),
          on: {
            GO: ({ ok: okFlag }, { call }) => {
              call('go', okFlag)
            },
          },
        })
        const sys = system({ side: 'window' })
        const handle = sys.start('c', caller)
        sys.send(handle, { type: 'GO', ok: true })
        await rest()
        sys.send(handle, { type: 'GO', ok: false })
        await rest()
        deepStrictEqual(removed, ['abort', 'abort'])
        strictEqual(sys.read(handle).data.last, 'nope')
      },
    ],

    [
      'calls.each and nested states support local work',
      async () => {
        const opened = held<string, string>()
        type HostShape = {
          data: { id: string; loaded: string; opened: string[] }
          states: { outer: { states: { inner: { calls: { open: 'each' } } } } }
        }
        const host = state<HostShape, { type: 'OPEN'; key: string } | { type: 'STOP'; key: string }>()({
          data: { id: 'p1', loaded: '', opened: [] },
          initial: 'outer',
          states: {
            outer: {
              initial: 'inner',
              states: {
                inner: {
                  loads: (load) => ({
                    item: load({
                      from: ['id'],
                      args: ({ id }) => id,
                      work: (id) => `got:${id}`,
                      done: (outcome) => (outcome.ok ? { data: { loaded: outcome.value } } : undefined),
                    }),
                  }),
                  calls: ({ each }) => ({
                    open: each({
                      args: (key) => key,
                      work: opened.work,
                      done: (outcome, { key }) =>
                        outcome.ok
                          ? {
                              data: (d) => {
                                d.opened.push(`${key}=${outcome.value}`)
                              },
                            }
                          : undefined,
                    }),
                  }),
                  on: {
                    OPEN: ({ key }, { call }) => {
                      call('open', key)
                    },
                    STOP: ({ key }, { cancel }) => {
                      cancel('open', key)
                    },
                  },
                },
              },
            },
          },
        })
        const sys = system({ side: 'window' })
        const handle = sys.start('h', host)
        await rest()
        strictEqual(sys.read(handle).data.loaded, 'got:p1')
        sys.send(handle, { type: 'OPEN', key: 'k1' })
        sys.send(handle, { type: 'OPEN', key: 'k2' })
        await opened.startedAt(2)
        sys.send(handle, { type: 'STOP', key: 'k2' })
        opened.started[0]!.end('v1')
        opened.started[1]!.end('v2')
        await rest()
        strictEqual(opened.started[1]!.signal.aborted, true)
        deepStrictEqual(sys.read(handle).data.opened, ['k1=v1'])
      },
    ],

    [
      'local work progress batches per frame, flushes before done (resolve or sync throw), and carries key/input',
      async () => {
        let emitCall: ((n: number) => void) | undefined
        let resolveCall: ((v: string) => void) | undefined
        let noProgressHasKey = true
        const seen: string[] = []
        const streamed = state<
          {
            data: { log: string[] }
            calls: {
              stream: { each: { tag: string } }
              throwSync: 'single'
              plain: 'single'
            }
          },
          { type: 'START'; key: string; tag: string } | { type: 'THROW' } | { type: 'PLAIN' }
        >()({
          data: { log: [] },
          calls: ({ single, each }) => ({
            stream: each({
              args: (key, input) => `${key}:${input.tag}`,
              work: (_arg, { progress }: WorkScope<number>) =>
                new Promise<string>((resolve) => {
                  emitCall = progress
                  resolveCall = resolve
                }),
              progress: (updates, { key, input }) => {
                seen.push(`p:${key}:${input.tag}:${updates.join(',')}`)
                return {
                  data: (d) => {
                    d.log.push(`p:${key}:${updates.join(',')}`)
                  },
                }
              },
              done: (outcome, { key }) => {
                seen.push(`d:${key}:${outcome.ok ? outcome.value : outcome.failure.kind}`)
                return {
                  data: (d) => {
                    d.log.push(`d:${key}:${outcome.ok ? outcome.value : outcome.failure.kind}`)
                  },
                }
              },
            }),
            throwSync: single({
              work: (_args, { progress }: WorkScope<string>) => {
                progress('before-throw')
                throw new Error('boom')
              },
              progress: (updates) => {
                seen.push(`throw-p:${updates.join(',')}`)
              },
              done: (outcome) => {
                seen.push(`throw-d:${outcome.ok ? outcome.value : outcome.failure.kind}`)
              },
            }),
            plain: single({
              work: (_args, scope) => {
                noProgressHasKey = 'progress' in scope
                return 'ok'
              },
              done: () => {},
            }),
          }),
          on: {
            START: ({ key, tag }, { call }) => {
              call('stream', key, { tag })
            },
            THROW: (_, { call }) => {
              call('throwSync')
            },
            PLAIN: (_, { call }) => {
              call('plain')
            },
          },
        })

        const sys = system({ side: 'window' })
        const h = sys.start('s', streamed)
        sys.send(h, { type: 'PLAIN' })
        await rest()
        strictEqual(noProgressHasKey, false)

        sys.send(h, { type: 'START', key: 'k1', tag: 'dl' })
        strictEqual(sys.idle(), false)
        emitCall!(1)
        emitCall!(2)
        // Flush on done even before the frame fires.
        emitCall!(3)
        resolveCall!('done')
        await rest()
        strictEqual(sys.idle(), true)
        deepStrictEqual(seen, ['p:k1:dl:1,2,3', 'd:k1:done'])

        seen.length = 0
        sys.send(h, { type: 'THROW' })
        await rest()
        deepStrictEqual(seen, ['throw-p:before-throw', 'throw-d:failed'])
      },
    ],

    [
      'local load work progress batches per frame, ignores updates after settle or exit, and links causally in inspect',
      async () => {
        let emit: ((phase: string) => void) | undefined
        let finish: ((v: string) => void) | undefined
        const phases: string[] = []
        const inspector = createInspector()
        const loader = state<
          { data: { phase: string; value: string | null }; states: { active: {}; closed: {} } },
          { type: 'CLOSE' }
        >()({
          data: { phase: 'init', value: null },
          initial: 'active',
          states: {
            active: {
              on: { CLOSE: () => ({ at: 'closed' }) },
              loads: (load) => ({
                item: load({
                  from: [],
                  work: (_args, { progress }: WorkScope<string>) =>
                    new Promise<string>((resolve) => {
                      emit = progress
                      finish = resolve
                    }),
                  progress: (updates) => {
                    phases.push(updates.join('+'))
                    return { data: { phase: updates[updates.length - 1]! } }
                  },
                  done: (outcome) => (outcome.ok ? { data: { value: outcome.value } } : { data: { phase: 'failed' } }),
                }),
              }),
            },
            closed: {},
          },
        })

        const frames: Array<() => void> = []
        const flushFrames = (): void => {
          while (frames.length) frames.shift()!()
        }
        const sys = system({
          side: 'window',
          frame: (run) => frames.push(run),
          ...inspector.hooks('window'),
        })
        const h = sys.start('loader', loader)
        emit!('p1')
        emit!('p2')
        strictEqual(frames.length, 1)
        flushFrames()
        deepStrictEqual(phases, ['p1+p2'])
        strictEqual(sys.read(h).data.phase, 'p2')

        emit!('p3')
        finish!('ready')
        await rest()
        deepStrictEqual(phases, ['p1+p2', 'p3'])
        strictEqual(sys.read(h).data.value, 'ready')

        // Stray progress emitted after settlement must be a silent no-op and schedule no frame.
        frames.length = 0
        emit!('after-settle')
        strictEqual(frames.length, 0)
        strictEqual(sys.idle(), true)
        deepStrictEqual(phases, ['p1+p2', 'p3'])
        strictEqual(sys.read(h).data.phase, 'p3')

        // Causal edges link both progress steps and done back to the step that started the local work.
        const progressEdges = inspector.edges.filter((e) => e.kind === 'progress' && e.ref === 'loader')
        const doneEdges = inspector.edges.filter((e) => e.kind === 'done' && e.ref === 'loader')
        strictEqual(progressEdges.length, 2)
        strictEqual(doneEdges.length, 1)
        strictEqual(progressEdges[0]!.fromStep, 1)
        strictEqual(progressEdges[1]!.fromStep, 1)
        strictEqual(doneEdges[0]!.fromStep, 1)

        // Closing flushes progress emitted before CLOSE in causal order; post-abort progress & late settle schedule no frame and keep idle() true.
        const frames2: Array<() => void> = []
        const sys2 = system({ side: 'window', frame: (run) => frames2.push(run) })
        phases.length = 0
        const h2 = sys2.start('loader2', loader)
        emit!('before-close')
        strictEqual(frames2.length, 1)
        sys2.send(h2, { type: 'CLOSE' })
        // Drain the already-queued (now-empty) frame from before-close and settle abort microtask, then emit after abort.
        while (frames2.length) frames2.shift()!()
        await rest()
        strictEqual(sys2.idle(), true)
        emit!('after-close')
        strictEqual(frames2.length, 0)
        strictEqual(sys2.idle(), true)
        deepStrictEqual(phases, ['before-close'])

        // Late resolution of an aborted load must NOT flush another live work's buffered frame batch.
        const abortedFinish = finish!
        let emitLive: ((n: number) => void) | undefined
        const livePhases: number[][] = []
        const peer = state<{ data: { n: number }; calls: { bg: 'single' } }, { type: 'GO' }>()({
          data: { n: 0 },
          calls: ({ single }) => ({
            bg: single({
              progress: (updates: readonly number[]) => {
                livePhases.push([...updates])
              },
              work: (_args, { progress }) =>
                new Promise<string>(() => {
                  emitLive = progress
                }),
              done: () => {},
            }),
          }),
          on: {
            GO: (_, { call }) => {
              call('bg')
            },
          },
        })
        const hPeer = sys2.start('peer', peer)
        sys2.send(hPeer, { type: 'GO' })
        emitLive!(1)
        abortedFinish('too-late')
        await Promise.resolve()
        await Promise.resolve()
        // Buffered progress on `peer` must still wait for its own frame, not be flushed by aborted `loader2`.
        deepStrictEqual(livePhases, [])
        while (frames2.length) frames2.shift()!()
        deepStrictEqual(livePhases, [[1]])
        sys2.stop()
      },
    ],
    [
      'local work progress handles exit during finish flush, async rejection flush, explicit cancel, and throwing progress',
      async () => {
        // 1. progress exiting state during finish()'s handOver() suppresses done.
        let emitExit: ((s: string) => void) | undefined
        let resolveExit: ((v: string) => void) | undefined
        const log1: string[] = []
        const exitOnProgress = state<{ states: { on: {}; off: {} } }>()({
          initial: 'on',
          states: {
            on: {
              loads: (load) => ({
                item: load({
                  from: [],
                  progress: (updates: readonly string[]) => {
                    log1.push(`p:${updates.join(',')}`)
                    return { at: 'off' }
                  },
                  work: (_args, { progress }) =>
                    new Promise<string>((resolve) => {
                      emitExit = progress
                      resolveExit = resolve
                    }),
                  done: () => {
                    log1.push('done')
                  },
                }),
              }),
            },
            off: {},
          },
        })
        const frames1: Array<() => void> = []
        const sys1 = system({ side: 'window', frame: (run) => frames1.push(run) })
        const h1 = sys1.start('exit', exitOnProgress)
        emitExit!('leave')
        resolveExit!('val')
        await rest()
        strictEqual(sys1.read(h1).at, 'off')
        deepStrictEqual(log1, ['p:leave'])

        // 2. async rejection flushes buffered progress before done, explicit cancel drops later progress, and throwing progress does not drop done.
        let emitCall: ((s: string) => void) | undefined
        let rejectCall: ((err: Error) => void) | undefined
        const log2: string[] = []
        const defects: string[] = []
        const frames2: Array<() => void> = []
        const caller = state<
          { calls: { failAsync: 'single'; cancellable: 'single'; badProgress: 'single' } },
          { type: 'FAIL' } | { type: 'START_CANCEL' } | { type: 'CANCEL' } | { type: 'BAD_P' }
        >()({
          calls: ({ single }) => ({
            failAsync: single({
              progress: (updates: readonly string[]) => {
                log2.push(`fail-p:${updates.join(',')}`)
              },
              work: (_args, { progress }) =>
                new Promise<string>((_resolve, reject) => {
                  emitCall = progress
                  rejectCall = reject
                }),
              done: (outcome) => {
                log2.push(`fail-d:${outcome.ok ? outcome.value : outcome.failure.kind}`)
              },
            }),
            cancellable: single({
              progress: (updates: readonly string[]) => {
                log2.push(`cancel-p:${updates.join(',')}`)
              },
              work: (_args, { progress }) =>
                new Promise<string>(() => {
                  emitCall = progress
                }),
              done: () => {
                log2.push('cancel-d')
              },
            }),
            badProgress: single({
              progress: (_updates: readonly string[]) => {
                throw new Error('progress boom')
              },
              work: (_args, { progress }) => {
                progress('boom')
                return 'still-ok'
              },
              done: (outcome) => {
                log2.push(`bad-d:${outcome.ok ? outcome.value : outcome.failure.kind}`)
              },
            }),
          }),
          on: {
            FAIL: (_, { call }) => {
              call('failAsync')
            },
            START_CANCEL: (_, { call }) => {
              call('cancellable')
            },
            CANCEL: (_, { cancel }) => {
              cancel('cancellable')
            },
            BAD_P: (_, { call }) => {
              call('badProgress')
            },
          },
        })
        const sys2 = system({
          side: 'window',
          frame: (run) => frames2.push(run),
          onDefect: (d) => defects.push(d.message),
        })
        const h2 = sys2.start('caller', caller)

        sys2.send(h2, { type: 'FAIL' })
        emitCall!('before-reject')
        rejectCall!(new Error('async boom'))
        await rest()
        deepStrictEqual(log2, ['fail-p:before-reject', 'fail-d:failed'])

        log2.length = 0
        frames2.length = 0
        sys2.send(h2, { type: 'START_CANCEL' })
        sys2.send(h2, { type: 'CANCEL' })
        await rest()
        strictEqual(sys2.idle(), true)
        emitCall!('after-cancel')
        strictEqual(frames2.length, 0)
        strictEqual(sys2.idle(), true)
        deepStrictEqual(log2, [])

        sys2.send(h2, { type: 'BAD_P' })
        await rest()
        strictEqual(defects.length, 1)
        deepStrictEqual(log2, ['bad-d:still-ok'])
      },
    ],
  ],
  async (tally) => {
    await tally.every('local work progress racing a leaving never arrives after exit or done under any ordering', () =>
      explore((schedule) => {
        const events: string[] = []
        const raced = state<{ data: { count: number }; states: { open: {}; shut: {} } }, { type: 'SHUT' }>()({
          data: { count: 0 },
          initial: 'open',
          states: {
            open: {
              on: { SHUT: () => ({ at: 'shut' }) },
              loads: (load) => ({
                stream: load({
                  from: [],
                  work: async (_args, { progress }: WorkScope<number>) => {
                    await schedule.work('chunk', '1')
                    progress(1)
                    return await schedule.work('finish', 'done')
                  },
                  progress: (updates) => {
                    events.push(`p:${updates.join(',')}`)
                    return {
                      data: (d) => {
                        d.count += updates.length
                      },
                    }
                  },
                  done: (outcome) => {
                    events.push(`d:${outcome.ok ? outcome.value : 'failed'}`)
                  },
                }),
              }),
            },
            shut: {},
          },
        })
        const sys = system({ side: 'window', ...onSchedule(schedule, 'the window') })
        const h = sys.start('r', raced)
        let atShut = -1
        schedule.does('the user', [
          'SHUT',
          () => {
            sys.send(h, { type: 'SHUT' })
            atShut = events.length
          },
        ])
        return () => {
          strictEqual(sys.idle(), true)
          strictEqual(sys.read(h).at, 'shut')
          strictEqual(events.length, atShut)
          const doneIdx = events.findIndex((e) => e.startsWith('d:'))
          const lastProgressIdx = events.findLastIndex((e) => e.startsWith('p:'))
          if (doneIdx !== -1) ok(lastProgressIdx < doneIdx)
        }
      }),
    )
    await tally.every(
      "work of the state's own racing a leaving, under every ordering, reaches done only while the state holds it",
      () =>
        explore((schedule) => {
          const done: string[] = []
          const raced = state<{ data: { found: string | null }; states: { open: {}; shut: {} } }, { type: 'SHUT' }>()({
            data: { found: null },
            initial: 'open',
            states: {
              open: {
                on: { SHUT: () => ({ at: 'shut' }) },
                loads: (load) => ({
                  found: load({
                    from: [],
                    work: () => schedule.work('reading', 'found'),
                    done: (outcome) => {
                      done.push(outcome.ok ? outcome.value : 'failed')
                      return outcome.ok ? { data: { found: outcome.value } } : undefined
                    },
                  }),
                }),
              },
              shut: {},
            },
          })
          const sys = system({ side: 'window', ...onSchedule(schedule, 'the window') })
          const handle = sys.start('o', raced)
          let doneAtShut = -1
          schedule.does('the user', [
            'SHUT',
            () => {
              sys.send(handle, { type: 'SHUT' })
              doneAtShut = done.length
            },
          ])
          return () => {
            strictEqual(sys.idle(), true)
            strictEqual(sys.read(handle).at, 'shut')
            ok(done.length <= 1)
            // Whatever reached done had reached it by the time the state was left.
            strictEqual(done.length, doneAtShut)
          }
        }),
    )
  },
)
