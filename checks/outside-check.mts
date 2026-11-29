// `outside((signal) => …, options?)` and `defer(release)`: work the kernel did not start, waited for as an ask or a
// sleep is. It hands the work the work lifetime's signal, skips calling it once left, gives what it ends with while
// its owner is there, and ends with `Cancelled` where it is awaited once the owner has gone.
//
// No check here waits for a while. `start` runs a state's `run` as far as its first `await`, so its wait is under way
// when `start` returns; where the order of the work and a leaving is the point, every order is run.
//
//   npx vitest run outside
import { deepStrictEqual, ok, strictEqual } from 'node:assert'
import { reached, rest, run, system } from './checks.mts'
import { Cancelled, forNet } from '../src/index.ts'
import { explore, onSchedule } from '../src/testing.ts'
import { nextTurn } from '../src/turn.ts'

const state = forNet()

/** A promise and the two ways to end it. */
const held = <T,>() => {
  let resolve!: (value: T) => void
  let reject!: (error: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

type Opening = { data: { found: string | null; failure: string | null }; states: { checking: {}; shown: {}; left: {} } }
type OpeningEvent = { type: 'LEAVE' }

/** A state that waits for outside work and then does something the kernel cannot take back. */
const opening = (work: PromiseLike<string>, saw: string[]) =>
  state<Opening, OpeningEvent>()({
    data: { found: null, failure: null },
    initial: 'checking',
    states: {
      checking: {
        on: { LEAVE: () => ({ at: 'left' }) },
        async run({ outside }) {
          try {
            const found = await outside(() => work)
            saw.push(`effect ${found}`)
            return { at: 'shown', data: { found } }
          } catch (error) {
            saw.push(error instanceof Cancelled ? `Cancelled: ${error.message}` : `threw ${String(error)}`)
            throw error
          } finally {
            saw.push('finally')
          }
        },
        failed: (error) => ({ data: { failure: String(error) } }),
      },
      shown: {},
      left: {},
    },
  })

await run(
  [
    [
      'it gives what the work ends with, while the state is the case',
      async () => {
        const saw: string[] = []
        const work = held<string>()
        const sys = system({ side: 'window' })
        const handle = sys.start('o', opening(work.promise, saw))
        strictEqual(sys.read(handle).at, 'checking')
        work.resolve('thread')
        await rest()
        deepStrictEqual(
          { at: sys.read(handle).at, data: sys.read(handle).data },
          { at: 'shown', data: { found: 'thread', failure: null } },
        )
        deepStrictEqual(saw, ['effect thread', 'finally'])
      },
    ],

    [
      "what the work throws is thrown where it is awaited, and is the failure of the state's work",
      async () => {
        const saw: string[] = []
        const traces: string[] = []
        const work = held<string>()
        const sys = system({
          side: 'window',
          trace: (line) => {
            traces.push(line)
          },
        })
        const handle = sys.start('o', opening(work.promise, saw))
        work.reject(new Error('no such entity'))
        await rest()
        strictEqual(sys.read(handle).at, 'checking')
        strictEqual(sys.read(handle).data.failure, 'Error: no such entity')
        deepStrictEqual(saw, ['threw Error: no such entity', 'finally'])
        // It was waited for, so it is the work's failure and not one that came too late.
        deepStrictEqual(
          traces.filter((line) => /no longer waiting/.test(line)),
          [],
        )
      },
    ],

    [
      'a state left while it waits is given Cancelled there: finally runs, and nothing after the wait does',
      async () => {
        const saw: string[] = []
        const work = held<string>()
        const sys = system({ side: 'window' })
        const handle = sys.start('o', opening(work.promise, saw))
        sys.send(handle, { type: 'LEAVE' })
        await rest()
        deepStrictEqual(saw, ['Cancelled: waiting for outside work was cancelled before it finished', 'finally'])
        // The work is not stopped, and what it ends with later reaches nothing.
        work.resolve('thread')
        await rest()
        deepStrictEqual(saw, ['Cancelled: waiting for outside work was cancelled before it finished', 'finally'])
        deepStrictEqual(
          { at: sys.read(handle).at, data: sys.read(handle).data },
          { at: 'left', data: { found: null, failure: null } },
        )
        strictEqual(sys.idle(), true)
      },
    ],

    [
      'work that fails after its state was left fails nothing, and is said',
      async () => {
        const saw: string[] = []
        const traces: string[] = []
        const work = held<string>()
        const sys = system({
          side: 'window',
          trace: (line) => {
            traces.push(line)
          },
        })
        const handle = sys.start('o', opening(work.promise, saw))
        sys.send(handle, { type: 'LEAVE' })
        work.reject(new Error('aborted'))
        await rest()
        strictEqual(sys.read(handle).data.failure, null)
        deepStrictEqual(
          traces.filter((line) => /DEFECT|failed/.test(line)),
          ['o in checking was no longer waiting for outside work when it failed: aborted'],
        )
      },
    ],

    [
      'and a state with no states inside it is named alone when its outside work fails too late',
      async () => {
        const traces: string[] = []
        const work = held<string>()
        const whole = state<{}>()({
          async run({ outside }) {
            await outside(() => work.promise)
          },
          failed: () => {},
        })
        const sys = system({
          side: 'window',
          trace: (line) => {
            traces.push(line)
          },
        })
        const handle = sys.start('w', whole)
        sys.stop(handle)
        work.reject(new Error('aborted'))
        await rest()
        deepStrictEqual(
          traces.filter((line) => /no longer waiting/.test(line)),
          ['w was no longer waiting for outside work when it failed: aborted'],
        )
      },
    ],

    [
      'a state left after its outside work ended, and before its work went on, is Cancelled there: the work does not go on',
      async () => {
        for (const ending of ['resolve', 'reject'] as const) {
          const saw: string[] = []
          const traces: string[] = []
          const work = held<string>()
          const sys = system({
            side: 'window',
            trace: (line) => {
              traces.push(line)
            },
          })
          const handle = sys.start('o', opening(work.promise, saw))
          if (ending === 'resolve') work.resolve('thread')
          else work.reject(new Error('no such entity'))
          // A leaving sent from a promise callback queued behind the work's ending.
          await Promise.resolve().then(() => {
            sys.send(handle, { type: 'LEAVE' })
          })
          await rest()
          deepStrictEqual(saw, ['Cancelled: waiting for outside work was cancelled before it finished', 'finally'])
          deepStrictEqual(
            { at: sys.read(handle).at, data: sys.read(handle).data },
            { at: 'left', data: { found: null, failure: null } },
          )
          deepStrictEqual(
            traces.filter((line) => /outside work/.test(line)),
            ending === 'resolve'
              ? []
              : ['o in checking was no longer waiting for outside work when it failed: no such entity'],
          )
          strictEqual(sys.idle(), true)
        }
      },
    ],

    [
      'a system is not idle between outside work ending and its work going on',
      async () => {
        const saw: string[] = []
        const work = held<string>()
        const sys = system({ side: 'window' })
        sys.start('o', opening(work.promise, saw))
        work.resolve('thread')
        await Promise.resolve()
        await Promise.resolve()
        deepStrictEqual(saw, [])
        strictEqual(sys.idle(), false)
        await rest()
        deepStrictEqual(saw, ['effect thread', 'finally'])
      },
    ],

    [
      'what outside work ends with is put off in a lane of its own, named for the system, so a schedule can order it',
      async () => {
        const saw: string[] = []
        const lanes: string[] = []
        const work = held<string>()
        const sys = system({
          side: 'window',
          name: 'the shell',
          later: (lane, go) => {
            lanes.push(lane.label)
            nextTurn(go)
          },
        })
        sys.start('o', opening(work.promise, saw))
        lanes.length = 0
        work.resolve('thread')
        await rest()
        deepStrictEqual(
          lanes.filter((label) => /outside/.test(label)),
          ["the shell's outside work"],
        )
        deepStrictEqual(saw, ['effect thread', 'finally'])
      },
    ],

    [
      'work that settles after its owner has already gone puts off no turn on the host and keeps the system idle',
      async () => {
        for (const ending of ['resolve', 'reject'] as const) {
          const saw: string[] = []
          const lanes: string[] = []
          const traces: string[] = []
          const work = held<string>()
          const sys = system({
            side: 'window',
            name: 'the shell',
            trace: (line) => {
              traces.push(line)
            },
            later: (lane, go) => {
              lanes.push(lane.label)
              nextTurn(go)
            },
          })
          const handle = sys.start('o', opening(work.promise, saw))
          sys.send(handle, { type: 'LEAVE' })
          await rest()
          lanes.length = 0
          if (ending === 'resolve') work.resolve('late')
          else work.reject(new Error('late boom'))
          await Promise.resolve()
          await Promise.resolve()
          strictEqual(sys.idle(), true)
          deepStrictEqual(lanes, [])
          deepStrictEqual(
            traces.filter((line) => /outside work/.test(line)),
            ending === 'resolve'
              ? []
              : ['o in checking was no longer waiting for outside work when it failed: late boom'],
          )
        }
      },
    ],

    [
      'chaining on outside() produces a plain Promise via Symbol.species',
      async () => {
        let chainedCtor: unknown
        const work = held<string>()
        const chained = state<{}>()({
          async run({ outside }) {
            const derived = outside(() => work.promise).then((v) => v)
            chainedCtor = derived.constructor
            await derived
          },
          failed: () => {},
        })
        const sys = system({ side: 'window' })
        sys.start('c', chained)
        work.resolve('ok')
        await rest()
        strictEqual(chainedCtor, Promise)
      },
    ],

    [
      'outside work that fails, started and waited for by nothing before its work ends, is said then; one waited for later is thrown there and not said',
      async () => {
        for (const waitsLater of [false, true]) {
          const saw: string[] = []
          const traces: string[] = []
          const failing = held<string>()
          const gate = held<void>()
          const forgetful = state<{ states: { working: {}; done: {} } }>()({
            initial: 'working',
            states: {
              working: {
                async run({ outside }) {
                  const started = outside(() => failing.promise)
                  // One that ends well with nothing waiting for it is nothing to say.
                  void outside(() => Promise.resolve('kept by nobody'))
                  await outside(() => gate.promise)
                  saw.push('went on')
                  if (waitsLater) await started
                  return { at: 'done' }
                },
                failed: (error) => {
                  saw.push(`failed ${String(error)}`)
                },
              },
              done: {},
            },
          })
          // Both endings have been given once the kernel has run what it put off for each.
          const given = held<void>()
          let toGive = 2
          const sys = system({
            side: 'window',
            trace: (line) => {
              traces.push(line)
            },
            later: (lane, go) => {
              nextTurn(() => {
                go()
                if (/outside work/.test(lane.label) && --toGive === 0) given.resolve()
              })
            },
          })
          const handle = sys.start('f', forgetful)
          failing.reject(new Error('save failed'))
          await given.promise
          // While its work is under way it may yet be waited for, so nothing is said.
          deepStrictEqual(
            traces.filter((line) => /outside work/.test(line)),
            [],
          )
          gate.resolve()
          await rest()
          deepStrictEqual(saw, waitsLater ? ['went on', 'failed Error: save failed'] : ['went on'])
          strictEqual(sys.read(handle).at, waitsLater ? 'working' : 'done')
          deepStrictEqual(
            traces.filter((line) => /outside work/.test(line)),
            waitsLater ? [] : ['f in working did not wait for outside work it started, which failed: save failed'],
          )
        }
      },
    ],

    [
      'one still waiting when its work finishes is cancelled, as a sleep is',
      async () => {
        const saw: string[] = []
        const slow = held<string>()
        const racing = state<{ states: { working: {}; done: {} } }>()({
          initial: 'working',
          states: {
            working: {
              async run({ outside }) {
                outside(() => slow.promise).then(
                  (value) => {
                    saw.push(`slow ${value}`)
                  },
                  (error) => {
                    saw.push(error instanceof Cancelled ? 'slow Cancelled' : `slow ${String(error)}`)
                  },
                )
                await outside(() => Promise.resolve('fast'))
                return { at: 'done' }
              },
              failed: () => {
                saw.push('failed')
              },
            },
            done: {},
          },
        })
        const sys = system({ side: 'window' })
        const handle = sys.start('r', racing)
        await rest()
        strictEqual(sys.read(handle).at, 'done')
        deepStrictEqual(saw, ['slow Cancelled'])
        slow.resolve('late')
        await rest()
        deepStrictEqual(saw, ['slow Cancelled'])
      },
    ],

    [
      'called by work whose state was already left, it is Cancelled at once without calling work',
      async () => {
        const saw: string[] = []
        let lateCalled = 0
        const gate = held<void>()
        const late = held<string>()
        const lingering = state<{ states: { working: {}; left: {} } }, { type: 'LEAVE' }>()({
          initial: 'working',
          states: {
            working: {
              on: { LEAVE: () => ({ at: 'left' }) },
              async run({ outside }) {
                // A wait the kernel does not own: the body goes on after its state was left.
                await gate.promise
                try {
                  await outside(() => {
                    lateCalled++
                    return late.promise
                  })
                } catch (error) {
                  saw.push(error instanceof Cancelled ? 'Cancelled' : String(error))
                }
                saw.push('went on')
              },
              failed: () => {
                saw.push('failed')
              },
            },
            left: {},
          },
        })
        const sys = system({ side: 'window' })
        const handle = sys.start('l', lingering)
        sys.send(handle, { type: 'LEAVE' })
        gate.resolve()
        await rest()
        deepStrictEqual(saw, ['Cancelled', 'went on'])
        strictEqual(lateCalled, 0)
        strictEqual(sys.idle(), true)
      },
    ],

    [
      'a value that is not a promise is given as it is',
      async () => {
        const saw: string[] = []
        const sys = system({ side: 'window' })
        const handle = sys.start('o', opening('plain' as unknown as PromiseLike<string>, saw))
        await rest()
        strictEqual(sys.read(handle).data.found, 'plain')
      },
    ],

    [
      "in an ask's handler, the answering state being left ends the wait and the ask is abandoned",
      async () => {
        const saw: string[] = []
        const work = held<string>()
        type Asks = { FIND: { args: {}; answer: string } }
        const answerer = state<{ states: { open: {}; shut: {} } }, { type: 'SHUT' }, Asks>()({
          initial: 'open',
          states: {
            open: {
              on: { SHUT: () => ({ at: 'shut' }) },
              answers: {
                FIND: async (_, { outside }) => {
                  try {
                    return await outside(() => work.promise)
                  } catch (error) {
                    saw.push(error instanceof Cancelled ? 'Cancelled' : String(error))
                    throw error
                  }
                },
              },
            },
            shut: {},
          },
        })
        const sys = system({ side: 'backend' })
        const handle = sys.start('a', answerer)
        const finding = sys.ask(handle, 'FIND', {})
        sys.send(handle, { type: 'SHUT' })
        const found = await finding
        await rest()
        strictEqual(!found.ok && found.failure.kind, 'abandoned')
        deepStrictEqual(saw, ['Cancelled'])
        work.resolve('late')
        await rest()
        strictEqual(sys.idle(), true)
      },
    ],

    [
      "in an ask's handler, whoever asked going ends the wait, and the state that was answering stays where it was",
      async () => {
        const saw: string[] = []
        const work = held<string>()
        type Asks = { FIND: { args: {}; answer: string } }
        type AskerNet = { systems: { finder: { events: never; asks: Asks } }; surfaces: {}; views: {} }
        const answerer = state<{ states: { open: {} } }, never, Asks>()({
          initial: 'open',
          states: {
            open: {
              answers: {
                FIND: async (_, { outside }) => {
                  try {
                    return await outside(() => work.promise)
                  } catch (error) {
                    saw.push(error instanceof Cancelled ? 'Cancelled' : String(error))
                    throw error
                  }
                },
              },
            },
          },
        })
        const asker = forNet<AskerNet>()<{ states: { asking: {}; done: {} } }, { type: 'LEAVE' }>()({
          initial: 'asking',
          states: {
            asking: {
              on: { LEAVE: () => ({ at: 'done' }) },
              async run({ ask }) {
                await ask('finder', 'FIND', {})
              },
              failed: () => {
                saw.push('asker failed')
              },
            },
            done: {},
          },
        })
        const sys = system({ side: 'backend' })
        const answering = sys.start('finder', answerer)
        const asking = sys.start('asker', asker)
        deepStrictEqual(saw, [])
        sys.send(asking, { type: 'LEAVE' })
        await rest()
        deepStrictEqual(saw, ['Cancelled'])
        strictEqual(sys.read(answering).at, 'open')
        work.resolve('late')
        await rest()
        strictEqual(sys.idle(), true)
      },
    ],

    [
      'an ask is not given that way: one that was answered is not taken back, and its work goes on to its next wait',
      async () => {
        const saw: string[] = []
        const asked = held<void>()
        const answer = held<string>()
        const next = held<string>()
        type Asks = { FIND: { args: {}; answer: string } }
        type AskerNet = { systems: { finder: { events: never; asks: Asks } }; surfaces: {}; views: {} }
        const finder = state<{}, never, Asks>()({
          answers: {
            FIND: () => {
              asked.resolve()
              return answer.promise
            },
          },
        })
        const asker = forNet<AskerNet>()<{ states: { asking: {}; done: {}; left: {} } }, { type: 'LEAVE' }>()({
          initial: 'asking',
          states: {
            asking: {
              on: { LEAVE: () => ({ at: 'left' }) },
              async run({ ask, outside }) {
                const found = await ask('finder', 'FIND', {})
                saw.push(`went on with ${found.ok && found.value}`)
                try {
                  await outside(() => next.promise)
                } catch (error) {
                  saw.push(error instanceof Cancelled ? 'Cancelled at the next wait' : String(error))
                  throw error
                }
                return { at: 'done' }
              },
              failed: () => {
                saw.push('failed')
              },
            },
            done: {},
            left: {},
          },
        })
        const sys = system({ side: 'backend' })
        sys.start('finder', finder)
        const asking = sys.start('asker', asker)
        await asked.promise
        answer.resolve('thread')
        // A leaving sent from a promise callback queued behind the answer, and ahead of the work going on.
        await Promise.resolve().then(() => {
          sys.send(asking, { type: 'LEAVE' })
        })
        await rest()
        deepStrictEqual(saw, ['went on with thread', 'Cancelled at the next wait'])
        strictEqual(sys.read(asking).at, 'left')
      },
    ],

    [
      'a thenable that throws as it is read is the failure of the work, as one that rejects is',
      async () => {
        const saw: string[] = []
        const broken = new Proxy(
          {},
          {
            get: () => {
              throw new Error('no then')
            },
          },
        ) as PromiseLike<string>
        const sys = system({ side: 'window' })
        const handle = sys.start('o', opening(broken, saw))
        await rest()
        strictEqual(sys.read(handle).data.failure, 'Error: no then')
        deepStrictEqual(saw, ['threw Error: no then', 'finally'])
      },
    ],

    [
      'outside((signal) => ...) hands work the work lifetime signal, skips calling once left, and turns sync throws into failures',
      async () => {
        const signals: AbortSignal[] = []
        let skippedCalls = 0
        let skippedReleases = 0
        const first = held<string>()
        const second = held<void>()
        let markInB!: () => void
        const inB = reached(
          new Promise<void>((resolve) => {
            markInB = resolve
          }),
        )
        const failures: string[] = []
        const s = state<{ data: { got: string }; states: { a: {}; b: {}; left: {} } }, { type: 'LEAVE' }>()({
          data: { got: '' },
          initial: 'a',
          states: {
            a: {
              on: { LEAVE: () => ({ at: 'left' }) },
              async run({ outside }) {
                const got = await outside((signal) => {
                  signals.push(signal)
                  return first.promise
                })
                // Signal stays live while `run` is still running (e.g. for reading a `fetch` response body or listeners).
                strictEqual(signals[0]!.aborted, false)
                return { at: 'b', data: { got } }
              },
              failed: (error) => {
                failures.push(String(error))
              },
            },
            b: {
              on: { LEAVE: () => ({ at: 'left' }) },
              async run({ outside }) {
                try {
                  await outside((signal) => {
                    signals.push(signal)
                    markInB()
                    return second.promise
                  })
                } catch (error) {
                  // Calling outside((sig) => ...) after cancellation rejects without invoking the callback or cleanup.
                  let secondErr: unknown
                  try {
                    await outside(
                      () => {
                        skippedCalls++
                        return Promise.resolve('never')
                      },
                      {
                        onCancel: () => {
                          skippedReleases++
                        },
                      },
                    )
                  } catch (err) {
                    secondErr = err
                  }
                  ok(secondErr instanceof Cancelled)
                  throw error
                }
              },
              failed: (error) => {
                failures.push(String(error))
              },
            },
            left: {},
          },
        })
        const sys = system({ side: 'window' })
        const handle = sys.start('cb', s)
        strictEqual(signals.length, 1)
        strictEqual(signals[0]!.aborted, false)
        first.resolve('ok')
        await inB
        strictEqual(sys.read(handle).at, 'b')
        strictEqual(sys.read(handle).data.got, 'ok')
        // Signal handed to `a`'s work aborted once `a`'s `run` finished.
        strictEqual(signals[0]!.aborted, true)
        strictEqual(signals.length, 2)
        strictEqual(signals[1]!.aborted, false)
        sys.send(handle, { type: 'LEAVE' })
        await rest()
        strictEqual(signals[1]!.aborted, true)
        strictEqual(skippedCalls, 0)
        strictEqual(skippedReleases, 0)
        deepStrictEqual(failures, [])

        // A synchronous throw inside the callback rejects at `await`, routes to `failed`, and runs no cleanup.
        let rejectedCleanups = 0
        const throwing = state<{ data: { err: string }; states: { a: {} } }>()({
          data: { err: '' },
          initial: 'a',
          states: {
            a: {
              async run({ outside }) {
                await outside(
                  () => {
                    throw new Error('sync boom')
                  },
                  {
                    defer: () => {
                      rejectedCleanups++
                    },
                  },
                )
              },
              failed: (error) => ({ data: { err: String(error) } }),
            },
          },
        })
        const h2 = sys.start('th', throwing)
        await rest()
        strictEqual(sys.read(h2).data.err, 'Error: sync boom')
        strictEqual(rejectedCleanups, 0)

        // In an ask handler, whoever asked going aborts the signal handed to `outside`.
        let askSig!: AbortSignal
        const askGate = held<string>()
        type Asks = { FIND: { args: {}; answer: string } }
        type AskerNet = { systems: { finder: { events: never; asks: Asks } }; surfaces: {}; views: {} }
        const finder = state<{ states: { open: {} } }, never, Asks>()({
          initial: 'open',
          states: {
            open: {
              answers: {
                FIND: async (_, { outside }) =>
                  outside((sig) => {
                    askSig = sig
                    return askGate.promise
                  }),
              },
            },
          },
        })
        const asker = forNet<AskerNet>()<{ states: { asking: {}; left: {} } }, { type: 'LEAVE' }>()({
          initial: 'asking',
          states: {
            asking: {
              on: { LEAVE: () => ({ at: 'left' }) },
              async run({ ask }) {
                await ask('finder', 'FIND', {})
              },
              failed: () => {},
            },
            left: {},
          },
        })
        const bsys = system({ side: 'backend' })
        bsys.start('finder', finder)
        const asking = bsys.start('asker', asker)
        strictEqual(askSig.aborted, false)
        bsys.send(asking, { type: 'LEAVE' })
        await rest()
        strictEqual(askSig.aborted, true)
      },
    ],

    [
      'defer and onExit interleave last-first on exit, abort waits before releases, disarm cleanly, and run late defers at once',
      async () => {
        const events: string[] = []
        let onEvent = (): void => {}
        const note = (tag: string): void => {
          events.push(tag)
          onEvent()
        }
        const waitEvents = (count: number): Promise<void> =>
          reached(
            new Promise<void>((resolve) => {
              const check = (): void => {
                if (events.length >= count) resolve()
              }
              onEvent = check
              check()
            }),
          )
        const sys = system({ side: 'window' })

        // 1. Interleaved LIFO on state exit: in-flight outside signal aborts FIRST, then defer/onExit run last-first BEFORE next state's enter.
        const pendingRead = held<void>()
        const interleave = state<{ states: { a: {}; next: {} } }, { type: 'LEAVE' }>()({
          initial: 'a',
          states: {
            a: {
              on: { LEAVE: () => ({ at: 'next' }) },
              async run({ outside, defer, onExit }) {
                defer(() => {
                  note('defer-conn')
                })
                onExit(() => {
                  note('onExit-cursor')
                })
                const disarmSkipped = defer(() => {
                  note('disarmed-never')
                })
                defer(() => {
                  note('defer-top')
                  disarmSkipped()
                })
                await outside((sig) => {
                  sig.addEventListener('abort', () => {
                    note('wait-aborted')
                  })
                  return pendingRead.promise
                })
              },
              failed: () => {},
            },
            next: {
              run() {
                note('enter-next')
              },
            },
          },
        })
        const h1 = sys.start('il', interleave)
        sys.send(h1, { type: 'LEAVE' })
        await rest()
        deepStrictEqual(events, ['wait-aborted', 'defer-top', 'onExit-cursor', 'defer-conn', 'enter-next'])

        // 2. Normal `run` completion drains only `defer`s (LIFO), leaves `onExit` for later state exit, and respects early disarm.
        events.length = 0
        const workOnly = state<{ states: { a: {}; left: {} } }, { type: 'LEAVE' }>()({
          initial: 'a',
          states: {
            a: {
              on: { LEAVE: () => ({ at: 'left' }) },
              async run({ outside, defer, onExit }) {
                onExit(() => {
                  note('onExit-1')
                })
                const disarmFirst = defer(() => {
                  note('defer-1')
                })
                const disarmEarly = defer(() => {
                  note('disarmed-early')
                })
                const conn = await outside(() => Promise.resolve('wconn'), {
                  defer: (v) => {
                    note(`outside-defer:${v}`)
                  },
                })
                onExit(() => {
                  note('onExit-2')
                })
                defer(() => {
                  note('defer-2')
                  disarmFirst()
                })
                disarmEarly()
                disarmEarly() // idempotent
                note(`got:${conn}`)
              },
              failed: () => {},
            },
            left: {},
          },
        })
        const h2 = sys.start('wo', workOnly)
        await rest()
        strictEqual(sys.read(h2).at, 'a')
        // `defer-2` disarms `defer-1`; `onExit-1` and `onExit-2` remain armed for state exit.
        deepStrictEqual(events, ['got:wconn', 'defer-2', 'outside-defer:wconn'])
        sys.send(h2, { type: 'LEAVE' })
        deepStrictEqual(events, ['got:wconn', 'defer-2', 'outside-defer:wconn', 'onExit-2', 'onExit-1'])
        await rest()
        strictEqual(events.length, 5)

        // 3. In an ask handler, asker leaving drains only that handler's `defer`s and leaves the state's `onExit` armed.
        events.length = 0
        const askHold = held<string>()
        type Asks = { WORK: { args: {}; answer: string } }
        type Net = { systems: { svc: { events: never; asks: Asks } }; surfaces: {}; views: {} }
        const svc = state<{ states: { open: {}; shut: {} } }, { type: 'SHUT' }, Asks>()({
          initial: 'open',
          states: {
            open: {
              on: { SHUT: () => ({ at: 'shut' }) },
              answers: {
                WORK: async (_, { outside, defer, onExit }) => {
                  onExit(() => {
                    note('svc-onExit')
                  })
                  defer(() => {
                    note('svc-defer')
                  })
                  return outside(() => askHold.promise)
                },
              },
            },
            shut: {},
          },
        })
        const caller = forNet<Net>()<{ states: { calling: {}; left: {} } }, { type: 'LEAVE' }>()({
          initial: 'calling',
          states: {
            calling: {
              on: { LEAVE: () => ({ at: 'left' }) },
              async run({ ask }) {
                await ask('svc', 'WORK', {})
              },
              failed: () => {},
            },
            left: {},
          },
        })
        const bsys = system({ side: 'backend' })
        const hSvc = bsys.start('svc', svc)
        const hCaller = bsys.start('caller', caller)
        bsys.send(hCaller, { type: 'LEAVE' })
        await rest()
        deepStrictEqual(events, ['svc-defer'])
        bsys.send(hSvc, { type: 'SHUT' })
        deepStrictEqual(events, ['svc-defer', 'svc-onExit'])

        // 4. Late `defer()` runs immediately whether state exited OR `run` already returned, and returns a no-op disarm; concise `listen: ({ onExit }) => onExit(...)` runs its release cleanly.
        events.length = 0
        const detachedGate = held<void>()
        let savedDefer!: (fn: () => void) => () => void
        const lateDeferState = state<{ states: { a: {}; left: {} } }, { type: 'LEAVE' }>()({
          initial: 'a',
          states: {
            a: {
              on: { LEAVE: () => ({ at: 'left' }) },
              listen: ({ onExit }) =>
                onExit(() => {
                  note('concise-listen-onExit')
                }),
              run({ defer }) {
                savedDefer = defer
                void detachedGate.promise.then(() => {
                  const disarm = defer(() => {
                    note('after-return-defer')
                  })
                  disarm()
                })
              },
            },
            left: {},
          },
        })
        const hld = sys.start('ld', lateDeferState)
        await rest()
        const sawAfterReturn = waitEvents(1)
        detachedGate.resolve()
        await sawAfterReturn
        savedDefer(() => {
          note('direct-late-defer')
        })()
        sys.send(hld, { type: 'LEAVE' })
        deepStrictEqual(events, ['after-return-defer', 'direct-late-defer', 'concise-listen-onExit'])
      },
    ],

    [
      'outside cleanup lifetimes (defer, onExit, onCancel), zero leaked listeners on awaited waits, and async release defects',
      async () => {
        const events: string[] = []
        let onEvent = (): void => {}
        const note = (tag: string): void => {
          events.push(tag)
          onEvent()
        }
        const waitEvents = (count: number): Promise<void> =>
          reached(
            new Promise<void>((resolve) => {
              const check = (): void => {
                if (events.length >= count) resolve()
              }
              onEvent = check
              check()
            }),
          )
        const defects: string[] = []
        let onDefectSaw = (): void => {}
        const waitDefect = (needle: string): Promise<void> =>
          reached(
            new Promise<void>((resolve) => {
              const check = (): void => {
                if (defects.some((m) => m.includes(needle))) resolve()
              }
              onDefectSaw = check
              check()
            }),
          )
        const sys = system({
          side: 'window',
          onDefect: (d) => {
            defects.push(d.message)
            onDefectSaw()
          },
        })

        // 1. State-scoped `{ onExit }`: survives normal `run` completion, runs synchronously on exit.
        const stateScoped = state<{ states: { a: {}; left: {} } }, { type: 'LEAVE' }>()({
          initial: 'a',
          states: {
            a: {
              on: { LEAVE: () => ({ at: 'left' }) },
              async run({ outside }) {
                const pty = await outside(() => Promise.resolve('pty1'), {
                  onExit: (v) => {
                    note(`onExit:${v}`)
                  },
                })
                note(`open:${pty}`)
              },
              failed: () => {},
            },
            left: {},
          },
        })
        const hs = sys.start('scoped', stateScoped)
        await rest()
        deepStrictEqual(events, ['open:pty1'])
        sys.send(hs, { type: 'LEAVE' })
        deepStrictEqual(events, ['open:pty1', 'onExit:pty1'])

        // 2. `{ onCancel }`: runs on late cancel, settle-to-resume gap, or unawaited; NOT on normal handoff.
        events.length = 0
        const lateCb = held<string>()
        const lateState = state<{ states: { a: {}; left: {} } }, { type: 'LEAVE' }>()({
          initial: 'a',
          states: {
            a: {
              on: { LEAVE: () => ({ at: 'left' }) },
              async run({ outside }) {
                await outside(() => lateCb.promise, {
                  onCancel: (v) => {
                    note(`cb:${v}`)
                  },
                })
              },
              failed: () => {},
            },
            left: {},
          },
        })
        const h1 = sys.start('late', lateState)
        sys.send(h1, { type: 'LEAVE' })
        await rest()
        const sawLate = waitEvents(1)
        lateCb.resolve('conn1')
        await sawLate
        deepStrictEqual(events, ['cb:conn1'])

        // Settle-to-resume gap (same turn as LEAVE before later() delivers): released, never delivered.
        const gap = held<string>()
        let deliveredGap = false
        const gapState = state<{ states: { a: {}; left: {} } }, { type: 'LEAVE' }>()({
          initial: 'a',
          states: {
            a: {
              on: { LEAVE: () => ({ at: 'left' }) },
              async run({ outside }) {
                await outside(() => gap.promise, {
                  onCancel: (v) => {
                    note(`gap:${v}`)
                  },
                })
                deliveredGap = true
              },
              failed: () => {},
            },
            left: {},
          },
        })
        const h2 = sys.start('gap', gapState)
        const sawGap = waitEvents(2)
        gap.resolve('conn2')
        sys.send(h2, { type: 'LEAVE' })
        await sawGap
        await rest()
        strictEqual(deliveredGap, false)
        deepStrictEqual(events, ['cb:conn1', 'gap:conn2'])

        // Unawaited `{ onCancel }` that resolves while alive is released when `run` finishes; one awaited (either immediately or after settling) is NOT released.
        const gate = held<void>()
        let markKept!: () => void
        const sawKept = reached(
          new Promise<void>((resolve) => {
            markKept = resolve
          }),
        )
        let gotAwaited = ''
        let gotLateAwaited = ''
        const unawaitedState = state<{ states: { a: {}; left: {} } }, { type: 'LEAVE' }>()({
          initial: 'a',
          states: {
            a: {
              on: { LEAVE: () => ({ at: 'left' }) },
              async run({ outside }) {
                void outside(() => Promise.resolve('dropped'), {
                  onCancel: (v) => {
                    note(`unawaited:${v}`)
                  },
                })
                const settledFirst = outside(() => Promise.resolve('kept-later'), {
                  onCancel: (v) => {
                    note(`late-awaited:${v}`)
                  },
                })
                gotAwaited = await outside(() => Promise.resolve('kept'), {
                  onCancel: (v) => {
                    note(`awaited:${v}`)
                  },
                })
                markKept()
                await outside(() => gate.promise)
                // By now `settledFirst` has already run its `later()` turn; awaiting it marks it heard so `onCancel` must not fire.
                gotLateAwaited = await settledFirst
              },
              failed: () => {},
            },
            left: {},
          },
        })
        const hu = sys.start('unawaited', unawaitedState)
        await sawKept
        strictEqual(gotAwaited, 'kept')
        gate.resolve()
        await rest()
        strictEqual(gotLateAwaited, 'kept-later')
        sys.send(hu, { type: 'LEAVE' })
        await rest()
        deepStrictEqual(events, ['cb:conn1', 'gap:conn2', 'unawaited:dropped'])

        // 3. Awaited `{ onCancel }` and awaited rejections attach zero lingering listeners on `workSignal`.
        let added = 0
        let removed = 0
        const loopState = state<{ states: { a: {} } }>()({
          initial: 'a',
          states: {
            a: {
              async run({ outside }) {
                await outside((workSig) => {
                  const origAdd = workSig.addEventListener.bind(workSig)
                  const origRemove = workSig.removeEventListener.bind(workSig)
                  workSig.addEventListener = (...args: Parameters<AbortSignal['addEventListener']>) => {
                    added++
                    return origAdd(...args)
                  }
                  workSig.removeEventListener = (...args: Parameters<AbortSignal['removeEventListener']>) => {
                    removed++
                    return origRemove(...args)
                  }
                  return Promise.resolve('spy')
                })
                added = 0
                removed = 0
                for (let i = 0; i < 3; i++) {
                  await outside(() => Promise.resolve(i), { onCancel: () => {} })
                  await outside(() => Promise.reject(new Error(`retry-${i}`))).catch(() => {})
                }
              },
              failed: () => {},
            },
          },
        })
        sys.start('loop', loopState)
        await rest()
        strictEqual(added, 6)
        strictEqual(removed, 6)

        // 4. Both synchronous throws and rejected promises from `defer` (on return and on exit), `onExit`, and `outside` cleanup become structured Defects.
        const badReturnState = state<{ states: { a: {} } }>()({
          initial: 'a',
          states: {
            a: {
              run({ defer }) {
                defer(() => {
                  throw new Error('return defer boom')
                })
              },
            },
          },
        })
        sys.start('badret', badReturnState)
        await rest()
        ok(
          defects.some((m) => m.includes('a release of badret') && m.includes('return defer boom')),
          defects.join('; '),
        )

        const badRelease = held<string>()
        const badState = state<{ states: { a: {}; left: {} } }, { type: 'LEAVE' }>()({
          initial: 'a',
          states: {
            a: {
              on: { LEAVE: () => ({ at: 'left' }) },
              listen() {
                return () => Promise.reject(new Error('async listen cleanup boom'))
              },
              async run({ outside, defer, onExit }) {
                onExit(() => Promise.reject(new Error('async onExit boom')))
                defer(() => {
                  throw new Error('sync defer boom')
                })
                defer(() => Promise.reject(new Error('async defer boom')))
                await outside(() => badRelease.promise, {
                  onCancel: () => Promise.reject(new Error('async close failed')),
                })
              },
              failed: () => {},
            },
            left: {},
          },
        })
        const h4 = sys.start('bad', badState)
        const sawAsyncExitDefects = waitDefect('async listen cleanup boom')
        sys.send(h4, { type: 'LEAVE' })
        await sawAsyncExitDefects
        await rest()
        ok(
          defects.some((m) => m.includes('a release of bad') && m.includes('sync defer boom')),
          defects.join('; '),
        )
        ok(
          defects.some((m) => m.includes('a release of bad') && m.includes('async defer boom')),
          defects.join('; '),
        )
        ok(
          defects.some((m) => m.includes('a release of bad') && m.includes('async onExit boom')),
          defects.join('; '),
        )
        ok(
          defects.some((m) => m.includes('a release of bad') && m.includes('async listen cleanup boom')),
          defects.join('; '),
        )
        const sawOutsideDefect = waitDefect('async close failed')
        badRelease.resolve('conn4')
        await sawOutsideDefect
        ok(
          defects.some((m) => m.includes('releasing outside work of bad in a') && m.includes('async close failed')),
          defects.join('; '),
        )
      },
    ],
  ],
  async (tally) => {
    await tally.every(
      'outside work racing a leaving event under every ordering has its effect only while the state is the case',
      () =>
        explore((schedule) => {
          const effects: string[] = []
          const failed: unknown[] = []
          const raced = state<{ states: { checking: {}; shown: {}; left: {} } }, { type: 'LEAVE' }>()({
            initial: 'checking',
            states: {
              checking: {
                on: { LEAVE: () => ({ at: 'left' }) },
                async run({ outside }) {
                  const found = await outside(() => schedule.work('reading the entity', 'thread'))
                  effects.push(found)
                  return { at: 'shown' }
                },
                failed: (error) => {
                  failed.push(error)
                },
              },
              shown: { on: { LEAVE: () => ({ at: 'left' }) } },
              left: {},
            },
          })
          const sys = system({ side: 'window', ...onSchedule(schedule, 'the window') })
          const handle = sys.start('o', raced)
          let effectsAtLeaving = -1
          schedule.does('the user', [
            'LEAVE',
            () => {
              sys.send(handle, { type: 'LEAVE' })
              effectsAtLeaving = effects.length
            },
          ])
          return () => {
            deepStrictEqual(failed, [])
            strictEqual(sys.idle(), true)
            strictEqual(sys.read(handle).at, 'left')
            ok(effects.length <= 1)
            // Whatever it did, it had done by the time the state was left.
            strictEqual(effects.length, effectsAtLeaving)
          }
        }),
    )

    // Every way it can end, and each of them is one some ordering ends in.
    const endings = ['first cancelled', 'first gave,second cancelled', 'first gave,second gave']
    const ended = new Set<string>()
    await tally.every(
      'each wait ends once, with what its work gave or with Cancelled, whatever order two works and a leaving come in',
      () =>
        explore((schedule) => {
          const ends: string[] = []
          const twice = state<{ states: { working: {}; done: {}; left: {} } }, { type: 'LEAVE' }>()({
            initial: 'working',
            states: {
              working: {
                on: { LEAVE: () => ({ at: 'left' }) },
                async run({ outside }) {
                  for (const name of ['first', 'second']) {
                    await outside(() => schedule.work(`the ${name} work`, name)).then(
                      (gave) => {
                        ends.push(`${gave} gave`)
                      },
                      (error) => {
                        ends.push(`${name} ${error instanceof Cancelled ? 'cancelled' : 'failed'}`)
                        throw error
                      },
                    )
                  }
                  return { at: 'done' }
                },
                failed: () => {
                  ends.push('failed')
                },
              },
              done: { on: { LEAVE: () => ({ at: 'left' }) } },
              left: {},
            },
          })
          const sys = system({ side: 'window', ...onSchedule(schedule, 'the window') })
          const handle = sys.start('t', twice)
          schedule.does('the user', ['LEAVE', () => sys.send(handle, { type: 'LEAVE' })])
          return () => {
            strictEqual(sys.idle(), true)
            strictEqual(sys.read(handle).at, 'left')
            // A wait that gave is not heard from again when the state is left after it, and none follows one cancelled.
            ok(endings.includes(ends.join(',')), ends.join(','))
            ended.add(ends.join(','))
          }
        }).then((found) => {
          deepStrictEqual([...ended].sort(), endings)
          return found
        }),
    )

    await tally.every(
      'a resource acquired by outside((signal) => ..., { defer }) is closed exactly once under every ordering without repeating cleanup',
      () =>
        explore((schedule) => {
          let opened = 0
          let closed = 0
          let handed = 0
          const acquiring = state<{ states: { connecting: {}; open: {}; left: {} } }, { type: 'LEAVE' }>()({
            initial: 'connecting',
            states: {
              connecting: {
                on: { LEAVE: () => ({ at: 'left' }) },
                async run({ outside }) {
                  const handle = await outside(
                    (signal) => {
                      opened++
                      return schedule.work('connecting', { id: opened, aborted: () => signal.aborted })
                    },
                    {
                      defer: () => {
                        closed++
                      },
                    },
                  )
                  void handle
                  handed++
                  return { at: 'open' }
                },
                failed: () => {},
              },
              open: { on: { LEAVE: () => ({ at: 'left' }) } },
              left: {},
            },
          })
          const sys = system({ side: 'window', ...onSchedule(schedule, 'the window') })
          const h = sys.start('a', acquiring)
          schedule.does('the user', ['LEAVE', () => sys.send(h, { type: 'LEAVE' })])
          return () => {
            strictEqual(sys.idle(), true)
            strictEqual(sys.read(h).at, 'left')
            strictEqual(opened, 1)
            // Written once in `{ defer }`: closed exactly once whether connect settled before, during, or after LEAVE.
            strictEqual(closed, 1)
            ok(handed === 0 || handed === 1)
          }
        }),
    )

    await tally.every(
      'a resource acquired by outside((signal) => ..., { onExit }) stays open until state exit and closes exactly once under every ordering',
      () =>
        explore((schedule) => {
          let opened = 0
          let closed = 0
          const acquiring = state<{ states: { open: {}; left: {} } }, { type: 'LEAVE' }>()({
            initial: 'open',
            states: {
              open: {
                on: { LEAVE: () => ({ at: 'left' }) },
                async run({ outside }) {
                  await outside(
                    () => {
                      opened++
                      return schedule.work('opening pty', { id: opened })
                    },
                    {
                      onExit: () => {
                        closed++
                      },
                    },
                  )
                },
                failed: () => {},
              },
              left: {},
            },
          })
          const sys = system({ side: 'window', ...onSchedule(schedule, 'the window') })
          const h = sys.start('p', acquiring)
          schedule.does('the user', ['LEAVE', () => sys.send(h, { type: 'LEAVE' })])
          return () => {
            strictEqual(sys.idle(), true)
            strictEqual(sys.read(h).at, 'left')
            strictEqual(opened, 1)
            strictEqual(closed, 1)
          }
        }),
    )
  },
)
