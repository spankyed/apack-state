// A backend and its window joined by `@apackdev/link` directly on their ports, with no adapter and one hold owned by
// the link: what the kernel promises a window it keeps when what it says crosses a link of frames, numbered and taken
// in turn. Each way the link goes is a lane of the schedule, so every ordering is of the two packages together.
//
//   npx vitest run link
import { deepStrictEqual, ok, strictEqual, throws } from 'node:assert'
import { connect, reached, rest, run, system } from './checks.mts'
import { explore, sample, type Schedule } from '@apackdev/orderings'
import {
  answered,
  forNet,
  type Each,
  type Failure,
  type Port,
  type PortSending,
  type StepLog,
  type ViewHost,
} from '../src/index.ts'
import { createInspector } from '../src/inspect.ts'
import { nextTurn } from '../src/turn.ts'
import { memory, type Rows } from './store.mts'

type ThreadAsks = { CREATE: { args: { id: string }; answer: { id: string } } }
type PanelEvents = { type: 'CREATED'; id: string }
type PanelAsks = { ADD: { args: { id: string }; answer: boolean } }
type App = {
  systems: { threads: { events: never; asks: ThreadAsks } }
  surfaces: { panel: { events: PanelEvents } }
  views: { threads: { count: { args: {}; result: number } } }
}
const state = forNet<App>()

/** The backend: a thread is a row, and making one is told to every window as well as answered. */
const threads = (store: Rows) =>
  state<{}, never, ThreadAsks>()({
    answers: {
      CREATE: ({ id }, { broadcast }) => {
        store.put('thread', id, { topic: 'made' })
        broadcast('panel', { type: 'CREATED', id })
        return { id }
      },
    },
  })

type Panel = { data: { count: number; atAnswer: number[]; atEvent: number[] } }
/** A window's surface: it follows how many threads there are, and notes that number at each answer and each telling. */
const panel = state<Panel, PanelEvents, PanelAsks>()({
  data: { count: 0, atAnswer: [], atEvent: [] },
  follows: (follow) => ({
    count: follow('threads', 'count', {
      args: () => ({}),
      updated: (update) => (update.ok ? { data: { count: update.value } } : undefined),
    }),
  }),
  on: {
    CREATED: (_, { data }) => ({ data: { atEvent: [...data.atEvent, data.count] } }),
  },
  answers: {
    ADD: async ({ id }, { ask }) => {
      const outcome = await ask('threads', 'CREATE', { id })
      return answered(outcome.ok, {
        data: (draft) => {
          draft.atAnswer.push(draft.count)
        },
      })
    },
  },
})

/** A window's state that says how its ask of the backend ended: what was made, or the kind of failure. */
const asker = state<{}, never, { MAKE: { args: { id: string }; answer: string } }>()({
  answers: {
    MAKE: async ({ id }, { ask }) => {
      const outcome = await ask('threads', 'CREATE', { id })
      return outcome.ok ? 'made' : outcome.failure.kind
    },
  },
})

/** The views a backend runs over its rows, which say when they have caught up; or, taken away, which cannot. */
const viewsOf =
  (store: Rows, held: boolean): ViewHost =>
  (_feature, _view, _args, heard) => {
    const running = store.watch(
      () => store.count('thread'),
      (value) => heard({ ok: true, value }),
    )
    return held ? running : { stop: () => running.stop() }
  }

const WINDOW = 'the window'

const made = (store: Rows, held: boolean, schedule?: Schedule) => {
  const traced: string[] = []
  const trace = (line: string): void => {
    traced.push(line)
  }
  const backend = system({
    side: 'backend',
    transact: store.transact,
    views: viewsOf(store, held),
    trace,
    ...(schedule ? { later: schedule.later } : {}),
  })
  backend.start('threads', threads(store))
  const window = system({ side: 'window', name: WINDOW, trace, ...(schedule ? { later: schedule.later } : {}) })
  const joined = connect(window, backend, schedule, WINDOW)
  const handle = window.start('panel', panel)
  return { backend, window, handle, joined, defects: () => traced.filter((line) => line.startsWith('DEFECT')) }
}

/**
 * Two threads asked for, the second once the first is answered or both at once: what the window noted at each answer
 * and each telling. The views are told in a lane of their own, so when they are, against what crosses the link, is
 * the schedule's to choose.
 */
const scenario = (held: boolean, how: 'one after the other' | 'both at once') => (schedule: Schedule) => {
  const views = { label: 'the views are told' }
  const store = memory((go) => schedule.later(views, go))
  const { window, handle, defects } = made(store, held, schedule)
  const answers: boolean[] = []
  const add = (id: string, then?: () => void) => (): void => {
    void window.ask(handle, 'ADD', { id }).then((outcome) => {
      answers.push(outcome.ok && outcome.value)
      then?.()
    })
  }
  if (how === 'both at once') schedule.does('the user', ['asks for a', add('a')], ['asks for b', add('b')])
  else schedule.does('the user', ['asks for a, and then for b', add('a', add('b'))])
  return () => {
    deepStrictEqual(answers, [true, true])
    const { count, atAnswer, atEvent } = window.read(handle).data
    strictEqual(count, 2)
    // Each thread is in the view by the time the window hears of it: with both under way the view may already show
    // the second when the window hears of the first, which is ahead and never behind.
    for (const noted of [atAnswer, atEvent])
      ok(noted.length === 2 && noted[0]! >= 1 && noted[1] === 2, `noted ${JSON.stringify({ atAnswer, atEvent })}`)
    deepStrictEqual(defects(), [])
  }
}

await run(
  [
    [
      'across a link, a window asks, is answered, and is told, with the view showing each thread first',
      async () => {
        const store = memory()
        const { window, handle, defects } = made(store, true)
        await rest()
        for (const id of ['a', 'b', 'c']) ok((await window.ask(handle, 'ADD', { id })).ok)
        await rest()
        const { count, atAnswer, atEvent } = window.read(handle).data
        strictEqual(count, 3)
        deepStrictEqual({ atAnswer, atEvent }, { atAnswer: [1, 2, 3], atEvent: [1, 2, 3] })
        deepStrictEqual(defects(), [])
      },
    ],
    [
      'a link that goes while an ask is held ends the ask as disconnected, and the backend goes on for another window',
      async () => {
        const store = memory()
        // The views say they have caught up when this check says so, and not before: the answer is held until then.
        const waiting: Array<() => void> = []
        let held = (): void => {}
        /** The views being asked whether they have caught up, which is an answer being held until they say so. */
        const holds = (): Promise<void> =>
          reached(
            new Promise<void>((resolve) => {
              held = resolve
            }),
          )
        const views: ViewHost = (feature, view, args, heard) => {
          const running = viewsOf(store, true)(feature, view, args, heard)
          return {
            stop: () => (typeof running === 'function' ? running() : running.stop()),
            caughtUp: (then) => {
              waiting.push(then)
              held()
            },
          }
        }
        const traced: string[] = []
        const trace = (line: string): void => {
          traced.push(line)
        }
        const backend = system({ side: 'backend', transact: store.transact, views, trace })
        backend.start('threads', threads(store))
        const window = system({ side: 'window', name: WINDOW, trace })
        const joined = connect(window, backend)
        window.start('panel', panel)
        const asking = window.start('asker', asker)
        await rest()
        const first = holds()
        const asked = window.ask(asking, 'MAKE', { id: 'a' })
        await first
        strictEqual(store.count('thread'), 1)
        ok(waiting.length > 0, 'nothing was held')
        joined.close()
        // The ask of the backend ended disconnected, and the window's state was told so.
        deepStrictEqual(await reached(asked), { ok: true, value: 'disconnected' })
        // Asked again with the link gone, it is told at once, and nothing breaks.
        deepStrictEqual(await reached(window.ask(asking, 'MAKE', { id: 'b' })), { ok: true, value: 'disconnected' })
        for (const then of waiting.splice(0)) then()
        await rest()
        // The backend goes on: another window, on a link of its own, asks and is answered.
        const another = system({ side: 'window', name: WINDOW, trace })
        connect(another, backend)
        const again = another.start('asker', asker)
        await rest()
        const answered = another.ask(again, 'MAKE', { id: 'c' })
        // This window follows nothing, so no view holds its answer: it comes to rest answered.
        await rest()
        deepStrictEqual(await reached(answered), { ok: true, value: 'made' })
        await rest()
        strictEqual(store.count('thread'), 2)
        deepStrictEqual(
          traced.filter((line) => line.startsWith('DEFECT')),
          [],
        )
      },
    ],
    [
      'attach enforces one backend per window, detaches cleanly on both sides, and follow on a system without views ends unavailable',
      async () => {
        const store = memory()
        const backend = system({ side: 'backend', transact: store.transact })
        const threadsHandle = backend.start('threads', threads(store))
        const told: unknown[] = []
        const stub = (): Port => ({
          tell: (_to, event) => {
            told.push(event)
          },
          ask: (_to, _name, _args, _heard, ended) => {
            ended({ ok: true, value: { id: 'stub' } })
            return () => {}
          },
          follow: () => ({ stop: () => {} }),
        })
        const detachWindow = backend.attach(stub())
        await backend.ask(threadsHandle, 'CREATE', { id: 'one' })
        strictEqual(told.length, 1)
        detachWindow()
        await backend.ask(threadsHandle, 'CREATE', { id: 'two' })
        strictEqual(told.length, 1)

        const window = system({ side: 'window', name: WINDOW })
        const first = stub()
        const second = stub()
        const detachFirst = window.attach(first)
        throws(() => window.attach(second), /the window is already attached to a backend/)
        detachFirst()
        const detachSecond = window.attach(second)
        // Detaching the first again leaves the second attached.
        detachFirst()
        const asking = window.start('asker', asker)
        deepStrictEqual(await reached(window.ask(asking, 'MAKE', { id: 'x' })), { ok: true, value: 'made' })
        detachSecond()
        deepStrictEqual(await reached(window.ask(asking, 'MAKE', { id: 'y' })), { ok: true, value: 'disconnected' })

        // Following a view on a backend with no views reports `unavailable` via `over` and returns a callable `stop`.
        const overs: Failure[] = []
        const following = backend.port.follow(
          'threads',
          'count',
          {},
          () => {},
          (failure) => {
            overs.push(failure)
          },
        )
        following.stop()
        strictEqual(overs.length, 1)
        strictEqual(overs[0]!.kind, 'unavailable')
        ok(overs[0]!.message.includes('runs no views'))

        // `connect` closes the link it opened if `window.attach` refuses a second backend.
        const other = system({ side: 'backend', transact: store.transact })
        const joined = connect(window, backend)
        const queued: Array<() => void> = []
        throws(
          () =>
            connect(window, other, {
              later: (_lane, run) => {
                queued.push(run)
              },
            }),
          /the window is already attached to a backend/,
        )
        strictEqual(queued.length, 2, 'expected hello and close to be queued on the aborted link')
        while (queued.length) queued.shift()!()
        // `connect` also detaches the first side and closes the link if `backend.attach` throws.
        const fresh = system({ side: 'window', name: 'fresh window' })
        const secondQueued: Array<() => void> = []
        throws(
          () =>
            connect(fresh, window, {
              later: (_lane, run) => {
                secondQueued.push(run)
              },
            }),
          /the window is already attached to a backend/,
        )
        strictEqual(secondQueued.length, 2, 'expected hello and close to be queued when backend.attach throws')
        while (secondQueued.length) secondQueued.shift()!()
        const recovered = connect(fresh, backend)
        recovered.close()
        joined.close()
      },
    ],
    [
      'a remote ask whose asker leaves in the same step is never sent, and a completed ask does not call leave on stop',
      async () => {
        let asked = 0
        let left = 0
        const spy: Port = {
          tell: () => {},
          ask: (_to, _name, _args, _heard, ended) => {
            asked++
            ended({ ok: true, value: { id: 'ok' } })
            return () => {
              left++
            }
          },
          follow: () => ({ stop: () => {} }),
        }
        const window = system({ side: 'window', name: WINDOW })
        window.attach(spy)
        const sameStep = state<
          { states: { active: { calls: { create: 'single' } }; done: {} } },
          { type: 'GO' } | { type: 'LEAVE' }
        >()({
          initial: 'active',
          states: {
            active: {
              calls: ({ single }) => ({
                create: single('threads', 'CREATE', { args: () => ({ id: 'a' }), done: () => undefined }),
              }),
              on: {
                GO: (_, { call, raise }) => {
                  call('create')
                  raise({ type: 'LEAVE' })
                },
                LEAVE: () => ({ at: 'done' }),
              },
            },
            done: {},
          },
        })
        const handle = window.start('same', sameStep)
        window.send(handle, { type: 'GO' })
        await rest()
        strictEqual(window.read(handle).at, 'done')
        strictEqual(asked, 0)

        const asking = window.start('asker', asker)
        deepStrictEqual(await reached(window.ask(asking, 'MAKE', { id: 'x' })), { ok: true, value: 'made' })
        strictEqual(asked, 1)
        window.stop()
        await rest()
        strictEqual(left, 0)

        // An async completed remote ask also removes its abort listener so stopping the window does not call `leave`.
        let asyncLeft = 0
        const asyncWindow = system({ side: 'window', name: WINDOW })
        asyncWindow.attach({
          tell: () => {},
          ask: (_to, _name, _args, _heard, ended) => {
            nextTurn(() => ended({ ok: true, value: { id: 'async' } }))
            return () => {
              asyncLeft++
            }
          },
          follow: () => ({ stop: () => {} }),
        })
        const asyncAsker = asyncWindow.start('asker', asker)
        deepStrictEqual(await reached(asyncWindow.ask(asyncAsker, 'MAKE', { id: 'y' })), { ok: true, value: 'made' })
        asyncWindow.stop()
        await rest()
        strictEqual(asyncLeft, 0)

        // A custom `peer.ask` that throws synchronously settles the ask as `failed`, logs a DEFECT, and leaves the system idle.
        const traced: string[] = []
        const broken = system({
          side: 'window',
          name: WINDOW,
          trace: (line) => {
            traced.push(line)
          },
        })
        broken.attach({
          tell: () => {},
          ask: () => {
            throw new Error('ask broke')
          },
          follow: () => ({ stop: () => {} }),
        })
        const failing = broken.start('asker', asker)
        deepStrictEqual(await reached(broken.ask(failing, 'MAKE', { id: 'z' })), { ok: true, value: 'failed' })
        await rest()
        ok(broken.idle())
        strictEqual(traced.filter((line) => line.startsWith('DEFECT') && line.includes('ask broke')).length, 1)
        broken.stop()
        await rest()

        // A custom `peer.ask` that settles synchronously and then throws keeps its first answer without enqueueing a second.
        const doubleTraced: string[] = []
        const doubleSteps: StepLog[] = []
        const doubleBroken = system({
          side: 'window',
          name: WINDOW,
          trace: (line) => {
            doubleTraced.push(line)
          },
          log: (step) => {
            doubleSteps.push(step)
          },
        })
        doubleBroken.attach({
          tell: () => {},
          ask: (_to, _name, _args, _heard, ended) => {
            ended({ ok: true, value: { id: 'sync' } })
            throw new Error('ask broke after answering')
          },
          follow: () => ({ stop: () => {} }),
        })
        const doubleAsker = doubleBroken.start('asker', asker)
        deepStrictEqual(await reached(doubleBroken.ask(doubleAsker, 'MAKE', { id: 'w' })), { ok: true, value: 'made' })
        await rest()
        ok(doubleBroken.idle())
        strictEqual(
          doubleTraced.filter((line) => line.startsWith('DEFECT') && line.includes('ask broke after answering')).length,
          1,
        )
        strictEqual(
          doubleSteps
            .flatMap((step) => step.handled)
            .filter((item) => item.kind === 'answer' && item.ref === 'threads' && item.name === 'CREATE').length,
          1,
        )
        doubleBroken.stop()
        await rest()
      },
    ],
    [
      'a remote follow stopped before commit is never sent, and stopping after a throwing follow causes no defect',
      async () => {
        let followed = 0
        let stopped = 0
        const traced: string[] = []
        const spy: Port = {
          tell: () => {},
          ask: () => () => {},
          follow: () => {
            followed++
            return {
              stop: () => {
                stopped++
              },
            }
          },
        }
        const window = system({
          side: 'window',
          name: WINDOW,
          trace: (line) => {
            traced.push(line)
          },
        })
        window.attach(spy)
        const child = state<{ states: { watching: {}; gone: {} } }, { type: 'CLOSE' }>()({
          initial: 'watching',
          states: {
            watching: {
              follows: (follow) => ({
                count: follow('threads', 'count', { args: () => ({}), updated: () => undefined }),
              }),
              on: { CLOSE: () => ({ at: 'gone' }) },
            },
            gone: {},
          },
        })
        const parent = state<{ data: { kids: string[] }; starts: { child: Each<typeof child> } }, { type: 'FLASH' }>()({
          data: { kids: [] },
          starts: (start) => ({ child: start(child, { each: 'kids', given: () => ({}) }) }),
          on: {
            FLASH: (_, { child: of, tell }) => {
              tell(of('child', 'one'), { type: 'CLOSE' })
              return { data: { kids: ['one'] } }
            },
          },
        })
        const host = window.start('parent', parent)
        window.send(host, { type: 'FLASH' })
        await rest()
        strictEqual(window.read(window.child(host, 'child', 'one'))?.at, 'gone')
        strictEqual(followed, 0)
        strictEqual(stopped, 0)
        deepStrictEqual(
          traced.filter((line) => line.startsWith('DEFECT')),
          [],
        )

        // A `peer.follow` that throws at commit leaves nothing to unfollow when the window stops.
        const brokenTraced: string[] = []
        const broken = system({
          side: 'window',
          name: WINDOW,
          trace: (line) => {
            brokenTraced.push(line)
          },
        })
        broken.attach({
          tell: () => {},
          ask: () => () => {},
          follow: () => {
            throw new Error('follow broke')
          },
        })
        broken.start('panel', panel)
        await rest()
        strictEqual(brokenTraced.filter((line) => line.startsWith('DEFECT')).length, 1)
        broken.stop()
        await rest()
        strictEqual(brokenTraced.filter((line) => line.startsWith('DEFECT')).length, 1)
      },
    ],
    [
      'attaching a window port after start follows views immediately, and detach/reconnect re-follows cleanly',
      async () => {
        let follows = 0
        let stops = 0
        const callbacks: Array<{ shown: (value: unknown) => void; over: (failure: Failure) => void }> = []
        const makePort = (): Port => ({
          tell: () => {},
          ask: () => () => {},
          follow: (_f, _v, _a, shown, over) => {
            follows++
            callbacks.push({ shown, over })
            return {
              stop: () => {
                stops++
              },
            }
          },
        })
        const window = system({ side: 'window', name: WINDOW })
        // Start BEFORE attaching any port.
        const ph = window.start('panel', panel)
        await rest()
        strictEqual(follows, 0)

        // Attaching now must immediately match and follow panel's view.
        const detach1 = window.attach(makePort())
        await rest()
        strictEqual(follows, 1)
        callbacks.at(-1)!.shown({ ok: true, value: 10 })
        await rest()
        strictEqual(window.read(ph).data.count, 10)

        // Manual detach stops the old follow cleanly.
        detach1()
        strictEqual(stops, 1)

        // Re-attaching a new port follows again cleanly.
        const detach2 = window.attach(makePort())
        await rest()
        strictEqual(follows, 2)
        callbacks.at(-1)!.shown({ ok: true, value: 25 })
        await rest()
        strictEqual(window.read(ph).data.count, 25)

        // Disconnection via `over` clears the follow so a subsequent detach does NOT double-stop, and re-attach re-follows.
        callbacks.at(-1)!.over({ kind: 'disconnected', message: 'gone' })
        await rest()
        detach2()
        strictEqual(stops, 1)
        window.attach(makePort())
        await rest()
        strictEqual(follows, 3)
        window.stop()
      },
    ],
    [
      'a window attached after it started follows what it follows for each key of a field, and from a field, as one attached before would',
      async () => {
        const followed: string[] = []
        const port: Port = {
          tell: () => {},
          ask: () => () => {},
          follow: (_feature, _view, args) => {
            followed.push(JSON.stringify(args))
            return { stop: () => {} }
          },
        }
        const board = state<{ data: { open: Record<string, true>; filter: string } }>()({
          data: { open: { a: true, b: true }, filter: 'mine' },
          follows: (follow) => ({
            thread: follow('threads', 'count', {
              each: 'open',
              args: (key) => ({ thread: key }),
              updated: () => undefined,
            }),
            list: follow('threads', 'count', {
              from: ['filter'],
              args: ({ filter }) => ({ filter }),
              updated: () => undefined,
            }),
          }),
        })
        const late = system({ side: 'window', name: WINDOW })
        late.start('board', board)
        await rest()
        deepStrictEqual(followed, [])
        late.attach(port)
        await rest()
        const afterStart = [...followed].sort()
        deepStrictEqual(afterStart, ['{"filter":"mine"}', '{"thread":"a"}', '{"thread":"b"}'])
        late.stop()

        followed.length = 0
        const early = system({ side: 'window', name: WINDOW })
        early.attach(port)
        early.start('board', board)
        await rest()
        deepStrictEqual([...followed].sort(), afterStart)
        early.stop()
      },
    ],
    [
      'a window that runs its own views follows them whatever backend it is attached to: nothing is followed over the port, and detaching it stops nothing',
      async () => {
        let overPort = 0
        let stopped = 0
        const shown: Array<(update: { ok: true; value: number }) => void> = []
        const views: ViewHost = (_feature, _view, _args, updated) => {
          shown.push(updated)
          return () => {
            stopped++
          }
        }
        const port: Port = {
          tell: () => {},
          ask: () => () => {},
          follow: () => {
            overPort++
            return { stop: () => {} }
          },
        }
        const own = system({ side: 'window', name: WINDOW, views })
        const ph = own.start('panel', panel)
        await rest()
        strictEqual(shown.length, 1)

        const detach = own.attach(port)
        await rest()
        strictEqual(overPort, 0)
        strictEqual(shown.length, 1)
        detach()
        strictEqual(stopped, 0)
        // What it follows is still followed: what its own view shows after the port has gone reaches the state.
        shown[0]!({ ok: true, value: 7 })
        await rest()
        strictEqual(own.read(ph).data.count, 7)
        own.stop()
        strictEqual(stopped, 1)

        // One whose views came through the port has them stopped when the port goes, and hears no more of them.
        let portStops = 0
        const overThePort: Array<(value: unknown) => void> = []
        const through = system({ side: 'window', name: WINDOW })
        const th = through.start('panel', panel)
        const gone = through.attach({
          tell: () => {},
          ask: () => () => {},
          follow: (_feature, _view, _args, heard) => {
            overThePort.push(heard)
            return {
              stop: () => {
                portStops++
              },
            }
          },
        })
        await rest()
        overThePort[0]!({ ok: true, value: 3 })
        await rest()
        strictEqual(through.read(th).data.count, 3)
        gone()
        strictEqual(portStops, 1)
        overThePort[0]!({ ok: true, value: 9 })
        await rest()
        strictEqual(through.read(th).data.count, 3)
        through.stop()
      },
    ],
    [
      'detaching a window port stops all views directly in zero steps even at host.limit, and attach during flush defers cleanly',
      async () => {
        let follows = 0
        let stops = 0
        let txCount = 0
        const logs: StepLog[] = []
        const makePort = (): Port => ({
          tell: () => {},
          ask: () => () => {},
          follow: () => {
            follows++
            return {
              stop: () => {
                stops++
              },
            }
          },
        })
        const twoViews = state<{ data: { n: number } }, { type: 'BUMP' }>()({
          data: { n: 0 },
          follows: (follow) => ({
            a: follow('threads', 'count', { args: () => ({}), updated: () => undefined }),
            b: follow('threads', 'count', { args: () => ({}), updated: () => undefined }),
          }),
          on: { BUMP: (_, { data }) => ({ data: { n: data.n + 1 } }) },
        })
        // Window with limit: 2 (step 1 = start, step 2 = BUMP -> limit reached).
        const limited = system({
          side: 'window',
          name: WINDOW,
          limit: 2,
          transact: (fn) => {
            txCount++
            return fn()
          },
          log: (step) => {
            logs.push(step)
          },
        })
        const detach = limited.attach(makePort())
        const h = limited.start('p', twoViews)
        strictEqual(follows, 2)
        strictEqual(txCount, 1)
        strictEqual(logs.length, 1)
        limited.send(h, { type: 'BUMP' })
        const txAtLimit = txCount
        strictEqual(logs.length, 2)

        // At host.limit: detach must stop BOTH views directly without running steps or opening transact.
        detach()
        strictEqual(stops, 2)
        strictEqual(txCount, txAtLimit)
        strictEqual(logs.length, 2)

        // Re-attaching at host.limit must not bypass the step limit.
        limited.attach(makePort())
        strictEqual(follows, 2)
        strictEqual(txCount, txAtLimit)
        limited.stop()

        // Attaching a backend port from inside a subscriber during flush defers the follow step so StepLog stays in order.
        const flushLogs: StepLog[] = []
        let flushFollows = 0
        const w = system({
          side: 'window',
          name: WINDOW,
          log: (step) => {
            flushLogs.push(step)
          },
        })
        const wh = w.start('p', twoViews)
        let armed = true
        w.subscribe(() => {
          if (!armed) return
          armed = false
          w.attach({
            tell: () => {},
            ask: () => () => {},
            follow: () => {
              flushFollows++
              return { stop: () => {} }
            },
          })
        })
        w.send(wh, { type: 'BUMP' })
        strictEqual(flushFollows, 2)
        deepStrictEqual(
          flushLogs.map((s) => s.number),
          [1, 2, 3],
        )
        strictEqual(flushLogs[1]!.handled[0]?.name, 'BUMP')
        deepStrictEqual(
          flushLogs[2]!.sent.map((s) => s.kind),
          ['follow', 'follow'],
        )
        w.stop()
      },
    ],
    [
      'connect().drain() awaits peer-held and in-flight frames in both directions and returns false once closed',
      async () => {
        const store = memory()
        const waiting: Array<() => void> = []
        let onHeld: (() => void) | undefined
        const views: ViewHost = (_feature, _view, _args, emit) => {
          emit({ ok: true, value: store.count('thread') })
          return {
            stop: () => {},
            caughtUp: (then) => {
              waiting.push(then)
              onHeld?.()
            },
          }
        }
        const backend = system({ side: 'backend', transact: store.transact, views })
        backend.start('threads', threads(store))
        const window = system({ side: 'window', name: WINDOW })
        using joined = connect(window, backend)
        window.start('panel', panel)
        const asking = window.start('asker', asker)
        await rest()
        const held = new Promise<void>((resolve) => {
          onHeld = resolve
        })
        const asked = window.ask(asking, 'MAKE', { id: 'drain-1' })
        await held
        ok(waiting.length > 0, 'expected backend answer/broadcast to be held behind caughtUp')
        let resolved = false
        const drained = joined.drain().then((value) => {
          resolved = true
          return value
        })
        await new Promise<void>(nextTurn)
        strictEqual(resolved, false, 'drain() must wait for held frames behind caughtUp')
        for (const then of waiting.splice(0)) then()
        strictEqual(await drained, true)
        deepStrictEqual(await reached(asked), { ok: true, value: 'made' })

        // Closing while drain() is pending behind caughtUp resolves drain() to false immediately.
        const held2 = new Promise<void>((resolve) => {
          onHeld = resolve
        })
        void window.ask(asking, 'MAKE', { id: 'drain-2' })
        await held2
        const pendingDrain = joined.drain()
        joined.close()
        strictEqual(await pendingDrain, false)
        strictEqual(await joined.drain(), false)

        // With a manual schedule: drain() waits for in-flight window -> backend frames AND short-circuits to false
        // if closed while backend holds a frame without pumping the schedule again.
        const queued: Array<() => void> = []
        const manualSchedule: Pick<Schedule, 'later'> = {
          later: (_lane, step) => {
            queued.push(step)
          },
        }
        const pumpAll = async (): Promise<void> => {
          for (let i = 0; i < 6; i++) {
            await Promise.resolve()
            while (queued.length) queued.shift()!()
          }
        }
        const sStore = memory()
        const sWaiting: Array<() => void> = []
        const sBackend = system({
          side: 'backend',
          transact: sStore.transact,
          views: (_f, _v, _a, emit) => {
            emit({ ok: true, value: sStore.count('thread') })
            return {
              stop: () => {},
              caughtUp: (then) => {
                sWaiting.push(then)
              },
            }
          },
        })
        sBackend.start('threads', threads(sStore))
        const sWindow = system({ side: 'window', name: WINDOW })
        using sJoined = connect(sWindow, sBackend, manualSchedule)
        sWindow.start('panel', panel)
        const sAsking = sWindow.start('asker', asker)
        await pumpAll()
        for (const then of sWaiting.splice(0)) then()
        await pumpAll()

        // Queue an outbound window -> backend ask on the schedule lane; drain() must wait until the lane pumps.
        const sAsk1 = sWindow.ask(sAsking, 'MAKE', { id: 'sched-1' })
        await Promise.resolve()
        ok(queued.length > 0, 'expected window -> backend ask frame queued on manual schedule')
        let schedResolved = false
        const schedDrain = sJoined.drain().then((v) => {
          schedResolved = true
          return v
        })
        await new Promise<void>(nextTurn)
        strictEqual(schedResolved, false, 'drain() must wait for in-flight window -> backend frames on schedule')
        await pumpAll()
        for (const then of sWaiting.splice(0)) then()
        await pumpAll()
        strictEqual(await schedDrain, true)
        deepStrictEqual(await reached(sAsk1), { ok: true, value: 'made' })

        // Hold a backend frame behind caughtUp, close the link, and do NOT pump the schedule: drain() must short-circuit to false without hanging.
        void sWindow.ask(sAsking, 'MAKE', { id: 'sched-2' })
        await pumpAll()
        ok(sWaiting.length > 0, 'expected backend frame held behind caughtUp under schedule')
        sJoined.close()
        strictEqual(await sJoined.drain(), false)
        sWindow.stop()
        sBackend.stop()
      },
    ],
    [
      'port Following supports Symbol.dispose, exact arity, irrevocable cancel/unfollow teardown, and cross-system cancel edges',
      async () => {
        const stoppedHows: Array<PortSending | undefined> = []
        const stopArgCounts: number[] = []
        let viewStops = 0
        const insp = createInspector()
        const backend = system({
          side: 'backend',
          ...insp.hooks('backend'),
          views: (_feature, _view, _args, emit) => {
            emit({ ok: true, value: 1 })
            return {
              stop(...args: [PortSending?]) {
                viewStops++
                stopArgCounts.push(args.length)
                stoppedHows.push(args[0])
              },
            }
          },
        })
        // Local system.port.follow() returns Following & Disposable (works natively with `using`) and is idempotent on both live and no-views systems.
        {
          using _disposeOnly = backend.port.follow(
            'threads',
            'count',
            {},
            () => {},
            () => {},
          )
        }
        strictEqual(viewStops, 1, 'Symbol.dispose must stop host.views when stop() was not called')
        {
          using liveSub = backend.port.follow(
            'threads',
            'count',
            {},
            () => {},
            () => {},
          )
          liveSub.stop()
          strictEqual(viewStops, 2)
        }
        strictEqual(viewStops, 2, 'Symbol.dispose after stop() must not double-stop host.views')
        deepStrictEqual(
          stopArgCounts,
          [0, 0],
          'zero-arg stop/dispose must not pass explicit undefined to Following.stop',
        )
        strictEqual(stoppedHows.length, 2)
        strictEqual(stoppedHows[0], undefined)
        strictEqual(stoppedHows[1], undefined)

        // Plain `() => void` ViewHost cleanup functions never receive PortSending even when unfollowed by an inspected window.
        const plainStopArgCounts: number[] = []
        const plainBackend = system({
          side: 'backend',
          views: (_feature, _view, _args, emit) => {
            emit({ ok: true, value: 1 })
            return function (...args: unknown[]) {
              plainStopArgCounts.push(args.length)
            }
          },
        })
        const plainSub = plainBackend.port.follow(
          'threads',
          'count',
          {},
          () => {},
          () => {},
        )
        plainSub.stop({ origin: { from: 'w', step: 1 } })
        deepStrictEqual(plainStopArgCounts, [0], 'bare ViewHost cleanup function must be called with 0 arguments')
        plainBackend.stop()

        const noViews = system({ side: 'window', name: WINDOW })
        {
          using emptySub = noViews.port.follow(
            'threads',
            'count',
            {},
            () => {},
            () => {},
          )
          emptySub.stop()
        }

        // Inspected window sends exact wire origin on both `left` (cancel) and `unfollow` (stop) across @apackdev/link,
        // defers in-step `left` until after `transact` commits, and stitches a cross-system `cancel` edge in inspect.ts.
        let onSlowStart: (() => void) | undefined
        const slowStarted = new Promise<void>((resolve) => {
          onSlowStart = resolve
        })
        const slowAbortReasons: unknown[] = []
        const slowThreads = state<{}, never, ThreadAsks>()({
          answers: {
            CREATE: (_args, { outside }) =>
              outside(
                (signal) =>
                  new Promise<{ id: string }>((_resolve, reject) => {
                    onSlowStart?.()
                    signal.addEventListener(
                      'abort',
                      () => {
                        slowAbortReasons.push(signal.reason)
                        reject(new Error('aborted'))
                      },
                      { once: true },
                    )
                  }),
              ),
          },
        })
        backend.start('threads', slowThreads)
        let inTransact = false
        let leftDuringTransact = false
        const winLogs: StepLog[] = []
        const winHooks = insp.hooks('win')
        const cancelWin = system({
          side: 'window',
          name: WINDOW,
          log: (entry) => {
            winLogs.push(entry)
            winHooks.log(entry)
          },
          onDefect: winHooks.onDefect,
          transact: (run) => {
            inTransact = true
            try {
              return run()
            } finally {
              inTransact = false
            }
          },
        })
        type CallerShape = { states: { on: { calls: { make: 'single' } }; off: {} } }
        const caller = state<CallerShape, { type: 'GO' } | { type: 'STOP' }>()({
          initial: 'on',
          states: {
            on: {
              follows: (follow) => ({
                cnt: follow('threads', 'count', { args: () => ({}), updated: () => undefined }),
              }),
              calls: ({ single }) => ({
                make: single('threads', 'CREATE', { args: () => ({ id: 'slow' }), done: () => undefined }),
              }),
              on: {
                GO: (_, { call }) => {
                  call('make')
                },
                STOP: () => ({ at: 'off' }),
              },
            },
            off: {},
          },
        })
        const leftOrigins: unknown[] = []
        const unfollowOrigins: unknown[] = []
        using conn = connect(cancelWin, backend)
        conn.window.onTraffic((t) => {
          if (t.direction === 'out' && 'kind' in t && t.kind === 'left' && inTransact) leftDuringTransact = true
        })
        conn.backend.onFrame((frame, _cause, origin) => {
          if (frame.kind === 'left') leftOrigins.push(origin)
          if (frame.kind === 'unfollow') unfollowOrigins.push(origin)
        })
        const h = cancelWin.start('c', caller)
        await rest()
        cancelWin.send(h, { type: 'GO' })
        await slowStarted
        cancelWin.send(h, { type: 'STOP' })
        await rest()
        strictEqual(leftDuringTransact, false, 'in-step `left` must flush post-commit, never inside transact()')
        ok(slowAbortReasons[0] instanceof Error && slowAbortReasons[0].message === 'Whoever asked has gone')
        const followSent = winLogs.flatMap((l) => l.sent).find((s) => s.kind === 'follow')!
        const askSent = winLogs.flatMap((l) => l.sent).find((s) => s.kind === 'ask')!
        const stopLog = winLogs.find((l) => l.handled.some((item) => item.kind === 'event' && item.name === 'STOP'))!
        strictEqual(leftOrigins.length, 1)
        deepStrictEqual(leftOrigins[0], {
          from: stopLog.systemId,
          step: stopLog.number,
          opId: askSent.id,
          ref: 'threads',
        })
        strictEqual(unfollowOrigins.length, 1)
        deepStrictEqual(unfollowOrigins[0], {
          from: stopLog.systemId,
          step: stopLog.number,
          opId: followSent.id,
          ref: 'threads',
        })
        strictEqual(stoppedHows.length, 3)
        strictEqual(stopArgCounts[2], 1)
        deepStrictEqual(stoppedHows[2], { origin: unfollowOrigins[0] })

        // Inspector stitches a cross-system `cancel` edge from window's STOP step to backend's abandonment step.
        const cancelEdge = insp.edges.find(
          (e) => e.kind === 'cancel' && e.fromSystem === 'win' && e.toSystem === 'backend',
        )
        ok(cancelEdge, `expected cross-system cancel edge, got ${JSON.stringify(insp.edges)}`)
        strictEqual(cancelEdge.fromStep, stopLog.number)
        strictEqual(cancelEdge.opId, askSent.id)
        strictEqual(cancelEdge.ref, 'threads')
        strictEqual(cancelEdge.name, 'CREATE')
        const explained = insp.explain('threads', { system: 'backend' })
        ok(
          explained.steps.some((s) => s.system === 'win' && s.log.number === stopLog.number),
          'explain() must trace backend abandonment back to the cancelling window step',
        )
        ok(explained.text.includes('(cancelled)'), `expected (cancelled) in explain().text:\n${explained.text}`)
        ok(insp.format().includes('(cancelled)'), `expected (cancelled) in format():\n${insp.format()}`)
        const cancelStepLine = explained.text.split('\n').find((line) => line.includes('answer threads CREATE'))
        ok(cancelStepLine?.includes('(cancelled)'), `expected (cancelled) on answer line, got ${cancelStepLine}`)
        ok(
          !cancelStepLine?.includes('(from a window)'),
          `must not overload (from a window) on answer line: ${cancelStepLine}`,
        )

        // Cross-system `cancel` edge survives `inspector.clear()` (when `ops` was wiped while `byId` stays intact),
        // and a domain Refusal thrown after `left` arrived does NOT get misattributed as a `cancel` edge.
        let onClearSlow: (() => void) | undefined
        onSlowStart = () => onClearSlow?.()
        const clearStarted = new Promise<void>((resolve) => {
          onClearSlow = resolve
        })
        const hClear = cancelWin.start('c2', caller)
        await rest()
        cancelWin.send(hClear, { type: 'GO' })
        await clearStarted
        insp.clear()
        cancelWin.send(hClear, { type: 'STOP' })
        await rest()
        ok(
          insp.edges.some((e) => e.kind === 'cancel' && e.fromSystem === 'win' && e.toSystem === 'backend'),
          `expected post-clear cross-system cancel edge, got ${JSON.stringify(insp.edges)}`,
        )

        // Domain Refusals (both `'conflict'` and an explicit `'abandoned'` refusal) thrown after `left` arrived
        // must not be misattributed as a remote cancel edge or marked `cancelled: true`.
        for (const refusalKind of ['conflict', 'abandoned'] as const) {
          const refusalInsp = createInspector()
          let onRefusalStart: (() => void) | undefined
          const refusalStarted = new Promise<void>((resolve) => {
            onRefusalStart = resolve
          })
          const refusalBackend = system({ side: 'backend', ...refusalInsp.hooks('backend') })
          type RefusingAsks = {
            CREATE: { args: { id: string }; answer: { id: string }; refuses: 'conflict' }
          }
          refusalBackend.start(
            'threads',
            state<{}, never, RefusingAsks>()({
              answers: {
                CREATE: async (_args, { outside, refuse }) => {
                  try {
                    return await outside(
                      (signal) =>
                        new Promise<{ id: string }>((_resolve, reject) => {
                          onRefusalStart?.()
                          signal.addEventListener('abort', () => reject(new Error('aborted')), { once: true })
                        }),
                    )
                  } catch {
                    throw refuse(refusalKind as 'conflict', `domain ${refusalKind} after abort`)
                  }
                },
              },
            }),
          )
          const refusalWin = system({ side: 'window', name: WINDOW, ...refusalInsp.hooks('win') })
          using _refusalConn = connect(refusalWin, refusalBackend)
          const rh = refusalWin.start('c', caller)
          await rest()
          refusalWin.send(rh, { type: 'GO' })
          await refusalStarted
          refusalWin.send(rh, { type: 'STOP' })
          await rest()
          strictEqual(
            refusalInsp.edges.some((e) => e.kind === 'cancel' && e.fromSystem === 'win' && e.toSystem === 'backend'),
            false,
            `domain Refusal(${refusalKind}) after left must not be attributed as a cancel edge`,
          )
          strictEqual(
            refusalInsp.steps.some((s) => s.log.handled.some((h) => h.cancelled)),
            false,
            `domain Refusal(${refusalKind}) after left must not set Handled.cancelled`,
          )
          refusalWin.stop()
          refusalBackend.stop()
        }

        // `port.ask` cancel handle is strictly write-once: a second call after `gone` has aborted cannot overwrite
        // `cancelOriginOf` (neither adding an origin after a bare cancel nor replacing origin A with origin B).
        {
          const woLogs: StepLog[] = []
          let releaseWo: (() => void) | undefined
          const woBackend = system({
            side: 'backend',
            log: (step) => woLogs.push(step),
          })
          let onWoStart: (() => void) | undefined
          const woState = state<{}, never, { SLOW: { args: {}; answer: string } }>()({
            answers: {
              SLOW: async (_args, { outside }) =>
                outside(
                  (signal) =>
                    new Promise<string>((_resolve, reject) => {
                      onWoStart?.()
                      signal.addEventListener(
                        'abort',
                        () => {
                          releaseWo = () => reject(new Error('aborted'))
                        },
                        { once: true },
                      )
                    }),
                ),
            },
          })
          woBackend.start('threads', woState)

          // Case 1: bare cancel() first, then cancel({ origin: ... }) — must stay unattributed.
          const woStarted1 = new Promise<void>((resolve) => {
            onWoStart = resolve
          })
          const cancel1 = woBackend.port.ask(
            'threads',
            'SLOW',
            {},
            () => {},
            () => {},
          )
          await woStarted1
          cancel1()
          cancel1({ origin: { from: 'win', step: 99, opId: 1, ref: 'threads' } })
          releaseWo!()
          await rest()
          const ans1 = woLogs.flatMap((s) => s.handled).find((h) => h.kind === 'answer')
          ok(ans1, 'expected backend answer step after bare cancel')
          strictEqual(ans1.cancelled, undefined, 'repeat cancel({ origin }) after bare cancel() must not set cancelled')
          strictEqual(ans1.origin, undefined, 'repeat cancel({ origin }) after bare cancel() must not set origin')

          // Case 2: cancel({ origin: A }) first, then cancel({ origin: B }) — must preserve origin A.
          woLogs.length = 0
          const woStarted2 = new Promise<void>((resolve) => {
            onWoStart = resolve
          })
          const originA = { from: 'win', step: 11, opId: 2, ref: 'threads' }
          const originB = { from: 'win', step: 22, opId: 2, ref: 'threads' }
          const cancel2 = woBackend.port.ask(
            'threads',
            'SLOW',
            {},
            () => {},
            () => {},
          )
          await woStarted2
          cancel2({ origin: originA })
          cancel2({ origin: originB })
          releaseWo!()
          await rest()
          const ans2 = woLogs.flatMap((s) => s.handled).find((h) => h.kind === 'answer')
          ok(ans2, 'expected backend answer step after attributed cancel')
          strictEqual(ans2.cancelled, true)
          deepStrictEqual(ans2.origin, originA, 'repeat cancel({ origin: B }) must preserve first origin A')
          woBackend.stop()
        }

        // Cancelling a nested upstream ask outside a step — including inside a `subscribe()` callback while `flushing`
        // (and `activeStep` is still set) — sends `left` cleanly with `origin === undefined`.
        const proxy = state<{}, never, { PROXY: { args: {}; answer: string } }>()({
          answers: {
            PROXY: async (_args, { ask }) => {
              const out = await ask('threads', 'CREATE', { id: 'nested' })
              return out.ok ? out.value.id : out.failure.kind
            },
          },
        })
        const counter = state<{ data: { n: number } }, { type: 'INC' }>()({
          data: { n: 0 },
          on: { INC: (_, { data }) => ({ data: { n: data.n + 1 } }) },
        })
        cancelWin.start('proxy', proxy)
        const counterHandle = cancelWin.start('counter', counter)
        let onNestedSlow: (() => void) | undefined
        onSlowStart = () => onNestedSlow?.()
        const nestedStarted = new Promise<void>((resolve) => {
          onNestedSlow = resolve
        })
        const abortProxy = cancelWin.port.ask(
          'proxy',
          'PROXY',
          {},
          () => {},
          () => {},
        )
        await nestedStarted
        let cancelledFromSub = false
        const unsub = cancelWin.subscribe(() => {
          if (cancelledFromSub) return
          cancelledFromSub = true
          abortProxy()
        })
        cancelWin.send(counterHandle, { type: 'INC' })
        unsub()
        await rest()
        strictEqual(leftOrigins.length, 3)
        strictEqual(leftOrigins[2], undefined, 'out-of-step cancel inside subscribe() must never stamp flushing step')

        // When outer `transact` fails to commit during a state exit that cancelled an ask & view, `lost` still delivers BOTH `left` and `unfollow`.
        let failCommit = false
        let depth = 0
        const lostDefects: string[] = []
        const lostWin = system({
          side: 'window',
          name: WINDOW,
          onDefect: (d) => lostDefects.push(d.message),
          transact: (run) => {
            depth++
            try {
              const value = run()
              if (failCommit && depth === 1) throw new Error('commit failed')
              return value
            } finally {
              depth--
            }
          },
        })
        let lostLeft = 0
        let lostUnfollow = 0
        using lostConn = connect(lostWin, backend)
        lostConn.backend.onFrame((frame) => {
          if (frame.kind === 'left') lostLeft++
          if (frame.kind === 'unfollow') lostUnfollow++
        })
        let onLostSlow: (() => void) | undefined
        onSlowStart = () => onLostSlow?.()
        const lostStarted = new Promise<void>((resolve) => {
          onLostSlow = resolve
        })
        const lh = lostWin.start('c', caller)
        await rest()
        lostWin.send(lh, { type: 'GO' })
        await lostStarted
        failCommit = true
        lostWin.send(lh, { type: 'STOP' })
        await rest()
        strictEqual(lostLeft, 1, 'lost transaction must still cancel in-flight remote asks')
        strictEqual(lostUnfollow, 1, 'lost transaction must still unfollow active remote views')
        ok(lostDefects.length > 0)

        // When a handler stops a sibling state (with active remote ask + view) and then throws (`unsay()`), BOTH `left`
        // and `unfollow` still reach the backend and `inspector.inFlight()` does not leak.
        const unsayInsp = createInspector()
        const unsayWin = system({ side: 'window', name: WINDOW, ...unsayInsp.hooks('win') })
        let unsayLeft = 0
        let unsayUnfollow = 0
        using unsayConn = connect(unsayWin, backend)
        unsayConn.backend.onFrame((frame) => {
          if (frame.kind === 'left') unsayLeft++
          if (frame.kind === 'unfollow') unsayUnfollow++
        })
        let onUnsaySlow: (() => void) | undefined
        onSlowStart = () => onUnsaySlow?.()
        const unsayStarted = new Promise<void>((resolve) => {
          onUnsaySlow = resolve
        })
        const uh = unsayWin.start('c', caller)
        const stopper = state<{}, { type: 'BOOM' }>()({
          on: {
            BOOM: () => {
              unsayWin.stop(uh)
              throw new Error('handler blew up after stop')
            },
          },
        })
        const sh = unsayWin.start('stopper', stopper)
        await rest()
        unsayWin.send(uh, { type: 'GO' })
        await unsayStarted
        unsayWin.send(sh, { type: 'BOOM' })
        await rest()
        strictEqual(unsayLeft, 1, 'unsay() must not drop irrevocable remote ask cancellation')
        strictEqual(unsayUnfollow, 1, 'unsay() must not drop irrevocable remote view unfollow')
        deepStrictEqual(unsayInsp.inFlight(), [], 'unsay() must not leak unfollowed views in inspector.inFlight()')
        unsayWin.stop()

        // Uninspected window calls custom Port cancel/stop with 0 arguments (no explicit `undefined`),
        // a throwing `Following.stop()` during detach still records `unfollow` in `inspector.inFlight()`,
        // and a custom `Port.ask` that synchronously aborts the caller still invokes its cancel handle.
        const uninspLeaveArgs: number[] = []
        const uninspStopArgs: number[] = []
        const uninspWin = system({ side: 'window', name: WINDOW })
        uninspWin.attach({
          tell: () => {},
          ask: () =>
            function (...args: unknown[]) {
              uninspLeaveArgs.push(args.length)
            },
          follow: () => ({
            stop(...args: unknown[]) {
              uninspStopArgs.push(args.length)
            },
          }),
        })
        const uninspH = uninspWin.start('c', caller)
        uninspWin.send(uninspH, { type: 'GO' })
        uninspWin.send(uninspH, { type: 'STOP' })
        deepStrictEqual(uninspLeaveArgs, [0], 'uninspected cancel must call leave() with 0 args')
        deepStrictEqual(uninspStopArgs, [0], 'uninspected unfollow must call stop() with 0 args')
        uninspWin.stop()

        const detachInsp = createInspector()
        const detachWin = system({ side: 'window', name: WINDOW, ...detachInsp.hooks('win') })
        const detachPort = detachWin.attach({
          tell: () => {},
          ask: () => () => {},
          follow: () => ({
            stop: () => {
              throw new Error('stop boom on detach')
            },
          }),
        })
        const dh = detachWin.start('c', caller)
        detachPort()
        // Log one more step so outside-step `say(unfollowed)` flushes into the inspector log.
        detachWin.stop(dh)
        deepStrictEqual(detachInsp.inFlight(), [], 'throwing Following.stop on detach must not leak inFlight()')
        ok(
          detachInsp.defects.some(
            (d) => d.ref === 'c' && d.message.includes('stopping a view') && d.message.includes('stop boom'),
          ),
        )
        detachWin.stop()

        // Custom Port whose `ask()` synchronously aborts the ask before returning still calls `leave()`.
        let syncAbortLeaveCalls = 0
        let abortSyncProxy!: () => void
        const syncAbortWin = system({ side: 'window', name: WINDOW })
        syncAbortWin.attach({
          tell: () => {},
          ask: () => {
            abortSyncProxy()
            return () => {
              syncAbortLeaveCalls++
            }
          },
          follow: () => ({ stop: () => {} }),
        })
        const delayedProxy = state<{}, never, { PROXY: { args: {}; answer: string } }>()({
          answers: {
            PROXY: async (_args, { ask }) => {
              await Promise.resolve()
              const out = await ask('threads', 'CREATE', { id: 'sync-abort' })
              return out.ok ? out.value.id : out.failure.kind
            },
          },
        })
        syncAbortWin.start('proxy', delayedProxy)
        abortSyncProxy = syncAbortWin.port.ask(
          'proxy',
          'PROXY',
          {},
          () => {},
          () => {},
        )
        await rest()
        strictEqual(syncAbortLeaveCalls, 1, 'sync abort inside peer.ask() must still invoke leave()')
        syncAbortWin.stop()

        // A custom Port whose cancel handle throws outside a step reports a defect with `ref` via `safely('leaving an ask', ...)`.
        const throwDefects: Array<{ readonly message: string; readonly ref?: string }> = []
        const throwWin = system({
          side: 'window',
          name: WINDOW,
          onDefect: (d) => throwDefects.push({ message: d.message, ref: d.ref }),
        })
        let onThrowStart: (() => void) | undefined
        const throwStarted = new Promise<void>((resolve) => {
          onThrowStart = resolve
        })
        throwWin.attach({
          tell: () => {},
          ask: () => {
            onThrowStart?.()
            return () => {
              throw new Error('cancel boom')
            }
          },
          follow: () => ({ stop: () => {} }),
        })
        throwWin.start('proxy', proxy)
        const abortThrowProxy = throwWin.port.ask(
          'proxy',
          'PROXY',
          {},
          () => {},
          () => {},
        )
        await throwStarted
        abortThrowProxy()
        await rest()
        ok(
          throwDefects.some(
            (d) => d.ref === 'proxy' && d.message.includes('leaving an ask') && d.message.includes('cancel boom'),
          ),
        )
        throwWin.stop()

        cancelWin.stop()
        lostWin.stop()
        backend.stop()
      },
    ],
  ],
  async (tally) => {
    for (const how of ['one after the other', 'both at once'] as const) {
      // Two systems and a link have more orderings than a check can run each of: a seed's worth of them, as the checks
      // of two windows are. Without the hold, a failing one is found among all of them.
      await tally.every(
        `${how}: in any ordering of the kernel and the link, a window is answered and told after its view shows the thread`,
        () => sample(scenario(true, how), { seed: 1, runs: 5_000 }),
        'sampled',
      )
      await tally.check(
        `${how}: without the hold there is an ordering in which it is told first, so the hold is what the rule rests on`,
        async () => {
          const found = await explore(scenario(false, how))
          ok(found.failure, 'every ordering passed without the hold, so the scenario proves nothing')
        },
      )
    }
  },
)
