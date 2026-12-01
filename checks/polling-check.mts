// What a polling load does once `args` has thrown for its values and they are let go again, and what it asks of the
// clock it polls on. Each check drives a running state on a clock it fires by hand and reads what came of it.
//
//   npx vitest run checks/polling-check.mts
import { deepStrictEqual, strictEqual } from 'node:assert'
import { run as runChecks, system } from './checks.mts'
import { forNet, type Clock, type StepLog } from '../src/index.ts'
import { nextTurn } from '../src/turn.ts'

/**
 * Waits out what was set going: an answer held back keeps a system from coming to rest, so what these checks wait for
 * is the turns it takes, as `loads-check.mts` does.
 */
const settled = (count = 40): Promise<void> =>
  new Promise((resolve) => {
    let left = count
    const tick = (): void => {
      if (left-- <= 0) resolve()
      else nextTurn(tick)
    }
    tick()
  })

/**
 * A clock whose timers fire when a check says. A timer is cancelled at most once, and only while it waits: `misused`
 * counts those cancelled again, or after they fired.
 */
const handClock = () => {
  const timers: Array<{ run: () => void; fired: boolean; cancels: number }> = []
  const clock: Clock = {
    now: () => 0,
    after: (_ms, run) => {
      const timer = { run, fired: false, cancels: 0 }
      timers.push(timer)
      return () => {
        timer.cancels++
      }
    },
  }
  const isWaiting = (timer: (typeof timers)[number]): boolean => !timer.fired && timer.cancels === 0
  return {
    clock,
    /** Fires every timer that is waiting. */
    fire: (): void => {
      for (const timer of timers.filter(isWaiting)) {
        timer.fired = true
        timer.run()
      }
    },
    waiting: (): number => timers.filter(isWaiting).length,
    misused: (): number => timers.filter((timer) => timer.cancels > 1 || (timer.fired && timer.cancels > 0)).length,
  }
}

type Asks = { GET: { args: { q: string }; answer: string }; OTHER: { args: { x: number }; answer: string } }
type Net = { systems: { svc: { events: never; asks: Asks } }; surfaces: {}; views: {} }
const netState = forNet<Net>()

/**
 * `item` polls `GET` for `q`, and its `args` throws for `'bad'` and while `failing` is set. What it delivers counts `x`
 * up (`x`), which has `other` ask for `x`, and what `other` delivers is written to `q`: `q` changing is then a circle
 * through `item`, refused where it closes. Or it writes `q` itself (`q`), a circle of one. `GET` answers at once unless
 * `holding` is set, when it answers on `answerHeld`, and `OTHER` answers on `answerOther`.
 */
const circled = (writes: 'x' | 'q', options: { holding?: boolean; log?: (step: StepLog) => void } = {}) => {
  const hand = handClock()
  const asked: string[] = []
  const held: Array<() => void> = []
  const others: Array<() => void> = []
  const flags = { holding: options.holding ?? false, failing: false }
  const sys = system<Net>({ side: 'backend', clock: hand.clock, onDefect: () => {}, log: options.log })
  sys.start(
    'svc',
    netState<{}, never, Asks>()({
      answers: {
        GET: ({ q }) => {
          asked.push(q)
          return flags.holding ? new Promise<string>((resolve) => held.push(() => resolve(q))) : q
        },
        OTHER: ({ x }) => {
          asked.push(`O${x}`)
          return new Promise<string>((resolve) => others.push(() => resolve('c')))
        },
      },
    }),
  )
  const h = sys.start(
    'r',
    netState<{ data: { q: string; x: number } }, { type: 'SET'; q: string }>()({
      data: { q: 'a', x: 0 },
      on: { SET: ({ q }) => ({ data: { q } }) },
      loads: (load) => ({
        item: load('svc', 'GET', {
          from: ['q'],
          every: 100,
          args: ({ q }) => {
            if (q.startsWith('bad') || flags.failing) throw new Error('no')
            return { q }
          },
          done: (_, { data }) => (writes === 'x' ? { data: { x: data.x + 1 } } : { data: { q: 'c' } }),
        }),
        other: load('svc', 'OTHER', {
          from: ['x'],
          args: ({ x }) => (x > 0 ? { x } : null),
          done: (outcome) => (outcome.ok ? { data: { q: outcome.value } } : undefined),
        }),
      }),
    }),
  )
  return {
    ...hand,
    sys,
    h,
    asked,
    flags,
    answerHeld: (): void => {
      for (const answer of held.splice(0)) answer()
    },
    answerOther: (): void => {
      for (const answer of others.splice(0)) answer()
    },
  }
}

/** Where `args` threw: what is asked once `other`'s answer lets those values go and the next poll is fired. */
const pollsAgain = async (it: ReturnType<typeof circled>): Promise<void> => {
  it.answerOther()
  await settled()
  strictEqual(it.sys.read(it.h).data.q, 'c')
  it.fire()
  await settled()
  deepStrictEqual(it.asked, ['a', 'O1', 'c', 'O2'])
  strictEqual(it.waiting(), 1)
}

const checks: ReadonlyArray<readonly [string, () => void | Promise<void>]> = [
  [
    'a load whose args threw while its poll waited polls again once those values are let go',
    async () => {
      const it = circled('x')
      await settled()
      strictEqual(it.waiting(), 1)
      it.sys.send(it.h, { type: 'SET', q: 'bad' })
      await settled()
      strictEqual(it.waiting(), 0)
      await pollsAgain(it)
    },
  ],
  [
    'a load whose args threw a second time while its poll was stopped polls again once those values are let go',
    async () => {
      const it = circled('x')
      await settled()
      strictEqual(it.waiting(), 1)
      it.sys.send(it.h, { type: 'SET', q: 'bad1' })
      await settled()
      strictEqual(it.waiting(), 0)
      it.sys.send(it.h, { type: 'SET', q: 'bad2' })
      await settled()
      strictEqual(it.waiting(), 0)
      await pollsAgain(it)
    },
  ],
  [
    'a poll armed again as the values args threw for are let go is led to by the step that let them go',
    async () => {
      const steps: StepLog[] = []
      const it = circled('x', { log: (step) => steps.push(step) })
      await settled()
      it.sys.send(it.h, { type: 'SET', q: 'bad' })
      await settled()
      it.answerOther()
      await settled()
      const letGo = steps.find((step) =>
        step.handled.some((handled) => handled.kind === 'done' && handled.name === 'other'),
      )
      it.fire()
      await settled()
      const polled = steps.find((step) => step.handled.some((handled) => handled.kind === 'poll'))
      strictEqual(polled?.handled[0]?.since, letGo?.number)
    },
  ],
  [
    'a load whose args threw while it was reading polls again once those values are let go',
    async () => {
      const it = circled('x', { holding: true })
      await settled()
      deepStrictEqual(it.asked, ['a'])
      it.sys.send(it.h, { type: 'SET', q: 'bad' })
      it.flags.holding = false
      it.answerHeld()
      await settled()
      strictEqual(it.waiting(), 0)
      await pollsAgain(it)
    },
  ],
  [
    'a load whose args threw on a poll tick polls again once those values are let go',
    async () => {
      const it = circled('x')
      await settled()
      it.flags.failing = true
      it.fire()
      await settled()
      it.flags.failing = false
      strictEqual(it.waiting(), 0)
      deepStrictEqual(it.asked, ['a', 'O1'])
      await pollsAgain(it)
    },
  ],
  [
    'a load whose args threw with a poll that had fired still queued polls again once those values are let go',
    async () => {
      let late: (() => void) | undefined
      const it = circled('x', {
        log: (step) => {
          if (late && step.handled.some((handled) => handled.kind === 'done')) {
            const now = late
            late = undefined
            now()
          }
        },
      })
      // The values change to ones `args` throws for, and the poll fires behind that: it is taken after it.
      late = () => {
        it.sys.send(it.h, { type: 'SET', q: 'bad' })
        it.fire()
      }
      await settled()
      strictEqual(it.waiting(), 0)
      deepStrictEqual(it.asked, ['a', 'O1'])
      await pollsAgain(it)
    },
  ],
  [
    'a load whose args threw while it was reading, let go before the read ends, polls once after it',
    async () => {
      const it = circled('q', { holding: true })
      await settled()
      deepStrictEqual(it.asked, ['a'])
      it.sys.send(it.h, { type: 'SET', q: 'bad' })
      it.flags.holding = false
      it.answerHeld()
      await settled()
      strictEqual(it.sys.read(it.h).data.q, 'c')
      strictEqual(it.waiting(), 1)
      it.fire()
      await settled()
      deepStrictEqual(it.asked, ['a', 'c'])
    },
  ],
]

const clockChecks: ReadonlyArray<readonly [string, () => void | Promise<void>]> = [
  [
    'a poll timer cancelled when args throws is not cancelled again when the values change',
    async () => {
      const it = circled('x')
      await settled()
      it.sys.send(it.h, { type: 'SET', q: 'bad' })
      it.sys.send(it.h, { type: 'SET', q: 'b' })
      await settled()
      strictEqual(it.misused(), 0)
    },
  ],
  [
    'a poll timer that fired is not cancelled by the poll it led to',
    async () => {
      const it = circled('x')
      await settled()
      it.fire()
      await settled()
      it.sys.send(it.h, { type: 'SET', q: 'b' })
      await settled()
      strictEqual(it.misused(), 0)
    },
  ],
  [
    'a poll timer that fired is not cancelled when args throws ahead of its poll',
    async () => {
      let late: (() => void) | undefined
      const it = circled('x', {
        log: (step) => {
          if (late && step.handled.some((handled) => handled.kind === 'done')) {
            const now = late
            late = undefined
            now()
          }
        },
      })
      late = () => {
        it.sys.send(it.h, { type: 'SET', q: 'bad' })
        it.fire()
      }
      await settled()
      strictEqual(it.misused(), 0)
    },
  ],
]

/**
 * `every` as the state's code can still change it after the state started: what it reads is `current`, through
 * getters, which no freezing stops. `watch` loads `GET` for each key of `keys`, polling on that `every`.
 */
const changingEvery = () => {
  const current: { ms: number; first: 'immediately' | 'after' } = { ms: 500, first: 'after' }
  const every = {
    get ms() {
      return current.ms
    },
    get first() {
      return current.first
    },
  }
  const asked: string[] = []
  const timers: Array<{ ms: number; run: () => void }> = []
  const clock: Clock = { now: () => 0, after: (ms, run) => (timers.push({ ms, run }), () => {}) }
  const sys = system<Net>({ side: 'backend', clock, onDefect: () => {} })
  sys.start('svc', netState<{}, never, Asks>()({ answers: { GET: ({ q }) => (asked.push(q), q), OTHER: () => '' } }))
  const h = sys.start(
    'r',
    netState<{ data: { keys: string[] } }, { type: 'KEYS'; keys: string[] }>()({
      data: { keys: ['a'] },
      on: { KEYS: ({ keys }) => ({ data: { keys } }) },
      loads: (load) => ({
        watch: load('svc', 'GET', { each: 'keys', every, args: (q) => ({ q }), done: () => {} }),
      }),
    }),
  )
  return { current, asked, timers, sys, h }
}

const everyChecks: ReadonlyArray<readonly [string, () => void | Promise<void>]> = [
  [
    'a poll keeps the every its state started with when every changes later',
    async () => {
      const it = changingEvery()
      it.current.ms = 9000
      for (let polls = 0; polls < 3; polls++) {
        const timer = it.timers.at(-1)!
        strictEqual(timer.ms, 500)
        timer.run()
        await settled()
      }
      deepStrictEqual(it.asked, ['a', 'a', 'a'])
    },
  ],
  [
    "a key that comes after every changed waits as the state's every said when it started",
    async () => {
      const it = changingEvery()
      it.current.first = 'immediately'
      it.current.ms = 9000
      it.sys.send(it.h, { type: 'KEYS', keys: ['a', 'b'] })
      await settled()
      // Neither key is asked yet: each waits out its first poll, of the 500 milliseconds the state started with.
      deepStrictEqual(it.asked, [])
      deepStrictEqual(
        it.timers.map((timer) => timer.ms),
        [500, 500],
      )
    },
  ],
]

await runChecks([...checks, ...clockChecks, ...everyChecks])
