// A read or a write of a state's own: work given to `load`, `single`, `each` or `many` where a system and an ask go.
// It is read and given up as an ask is, starts as the step that asked for it commits, and what it gives or throws
// reaches `done` as an outcome.
//
// No check here waits for a while: where a check holds the work open, it waits for the work to have started.
//
//   npx vitest run own-work
import { deepStrictEqual, ok, strictEqual } from 'node:assert'
import { forNet, type StepLog } from '../src/index.ts'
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
  ],
  async (tally) => {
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
