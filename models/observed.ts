// What readers and windows are shown, what a state's data asks for, and a drain, in every order.
import { define, given, type AnyEvent, type Data } from '../contract/index.ts'
import { equal, ok } from '../conformance/expect.ts'
import { every, kind, owed, when, type Model } from './kit.ts'

const num = (value: unknown): number => value as number

/** Two states that change in one step, read by a reader at any moment and by a subscriber as each step leaves. */
export const coherent: Model['run'] = (kernel) =>
  every(kernel, { watermark: true }, (w, schedule) => {
    const left = define({
      data: { n: 0 },
      on: {
        BOTH: (_event, { data, tell }) => {
          const n = num(data['n']) + 1
          w.put('n', n)
          tell('r', { type: 'BUMP' })
          tell({ peer: 'window' }, { type: 'CHANGED', n } as AnyEvent)
          return { data: { n } }
        },
      },
    })
    const right = define({
      data: { n: 0 },
      on: { BUMP: (_event, { data }) => ({ data: { n: num(data['n']) + 1 } }) },
    })
    w.start('l', left)
    w.start('r', right)
    const whole = (): number => {
      const shot = w.snapshot()
      equal(shot['l']?.data['n'], shot['r']?.data['n'], 'both states are read as of one step')
      return num(shot['l']?.data['n'])
    }
    // A link to a window keeps its order: the rows of what a step changed, then what the step said
    const link = { label: 'window' }
    const window: string[] = []
    w.leaving(({ output }) => {
      if (output.kind === 'publish') {
        const n = whole()
        // A subscriber that sends while it is being shown a step still reads that one step
        w.event('l', 'NOTHING')
        equal(whole(), n, 'every read made while one step is shown is of that step')
        schedule.later(link, () => void window.push(`rows ${n}`))
      }
      if (output.kind === 'send') {
        const n = num((output.event as unknown as Data)['n'])
        schedule.later(link, () => ok(window.includes(`rows ${n}`), `the window was sent message ${n} before its rows`))
      }
    })
    schedule.does('user', ['changes both', () => w.event('l', 'BOTH')], ['again', () => w.event('l', 'BOTH')])
    schedule.does('reader', ['reads', () => void whole()], ['reads again', () => void whole()])
    w.always(() => ok(whole() <= w.durable(), 'and no reader is shown a step the store is not durable past'))
    return () => {
      equal([whole(), window], [2, ['rows 1', 'rows 2']], 'at rest both steps were shown, each once')
    }
  })

/** An input sent by whoever is told of a step, while that step's outputs are still leaving. */
export const reentry: Model['run'] = (kernel) =>
  every(kernel, {}, (w, schedule) => {
    const state = define({
      data: { n: 0 },
      on: {
        GO: (_event, { data, tell }) => {
          tell({ peer: 'first' }, { type: 'WENT' })
          tell({ peer: 'second' }, { type: 'WENT' })
          return { data: { n: num(data['n']) + 1 } }
        },
        BACK: (_event, { data }) => ({ data: { n: num(data['n']) + 10 } }),
      },
    })
    w.start('s', state)
    w.leaving(({ output }) => {
      // The first peer answers at once, while the second has not yet been told
      if (output.kind === 'send' && output.peer === 'first') w.event('s', 'BACK')
    })
    schedule.does('one', ['goes', () => w.event('s', 'GO')])
    schedule.does('other', ['goes', () => w.event('s', 'GO')])
    w.always(() => {
      const earlier = w.took.slice(0, -1).reduce((count, { outputs }) => count + outputs.length, 0)
      ok(w.left.length >= earlier, 'no step is taken before every output of the steps before it has left')
    })
    return () => {
      const order = w.took.flatMap(({ input }) => (input.kind === 'event' ? [input.event.type] : []))
      equal(order.filter((type) => type === 'BACK').length, 2, 'each answer is taken')
      equal(order[1], 'BACK', 'as the step after the one it answers, ahead of what was sent later')
      equal(w.read('s')?.data['n'], 22, 'and every step is whole')
    }
  })

/** Keys added and removed while the reads for them are on their way. */
export const follows: Model['run'] = (kernel) =>
  every(kernel, {}, (w, schedule) => {
    const loaded: string[] = []
    const keysOf = (data: Data): string[] => data['keys'] as string[]
    const state = define({
      data: { keys: [] as string[] },
      starts: {
        kid: { from: ['keys'], each: keysOf, args: (_data, key) => ({ id: key }), state: { data: { id: given } } },
      },
      follows: {
        rows: { from: ['keys'], each: keysOf, args: (_data, key) => key, feature: 'f', view: 'v', updated: () => {} },
      },
      loads: {
        read: {
          from: ['keys'],
          each: keysOf,
          args: (_data, key) => key,
          work: (input) => input,
          done: (_outcome, { key }) => void loaded.push(String(key)),
        },
      },
      on: {
        ADD: (said, { data }) => ({ data: { keys: [...keysOf(data), (said as unknown as { key: string }).key] } }),
        REMOVE: (said, { data }) => ({
          data: { keys: keysOf(data).filter((key) => key !== (said as unknown as { key: string }).key) },
        }),
      },
    })
    w.start('s', state)
    const say = (type: string, key: string) => () => w.event('s', { type, key } as AnyEvent)
    schedule.does('one', ['adds a', say('ADD', 'a')], ['removes a', say('REMOVE', 'a')])
    schedule.does('other', ['adds b', say('ADD', 'b')])
    w.always(() => {
      const keys = keysOf(w.ahead('s')?.data ?? { keys: [] })
      const followed = new Map<number, unknown>()
      for (const { output } of w.left) {
        if (output.kind === 'follow') followed.set(output.follow, output.args)
        if (output.kind === 'unfollow') followed.delete(output.follow)
      }
      equal([...followed.values()].sort(), [...keys].sort(), 'a view is followed for each key, and for no other')
      for (const key of ['a', 'b']) {
        const asked = keys.includes(key)
        equal(w.ahead(`s/kid/${key}`) !== undefined, asked, `a state runs for ${key} just when the data asks for it`)
        const reads = [...w.works.values()].filter((flight) => flight.input === key)
        const live = reads.filter((flight) => !flight.signal.aborted)
        equal(
          live.length,
          asked ? 1 : loaded.includes(key) ? live.length : 0,
          `and one read for ${key} is live just then`,
        )
        if (!asked)
          ok(
            reads.every((flight) => flight.signal.aborted || flight.ended),
            'what is no longer asked for is dropped',
          )
      }
    })
    return () => {
      equal(w.read('s')?.data['keys'], ['b'], 'at rest the data asks for b alone')
      equal(
        loaded.filter((key) => key === 'b'),
        ['b'],
        'whose read was taken once',
      )
      ok(loaded.filter((key) => key === 'a').length <= 1, 'and the read of a at most once, while it was asked for')
      ok(w.idle(), 'nothing is owed at rest')
    }
  })

/** An owner drained with work on its way and something held, while it starts another state. */
export const drain: Model['run'] = (kernel) =>
  every(kernel, {}, (w, schedule) => {
    const busy = define({ run: { work: () => 'gave' }, holds: { h: { acquire: () => 'held', release: () => {} } } })
    const draining = (): boolean => when(w, kind('drain')) >= 0 && w.of('drained').length === 0
    w.leaving(({ output }) => {
      if (output.kind === 'launch' || output.kind === 'acquire')
        ok(!draining(), 'nothing is launched under an owner that is draining')
      if (output.kind === 'drained') ok(!owed(w), 'the drain ended with something of its owner’s still on its way')
    })
    // One state of the owner's is running, with work on its way and something held, when the drain may come
    w.start('a', busy, undefined, 'pack')
    const late = define({ run: { work: () => 'gave' } })
    schedule.does('owner', ['starts b', () => w.start('b', late, undefined, 'pack')])
    schedule.does('host', ['drains', () => w.send({ kind: 'drain', owner: 'pack' })])
    w.always(() => {
      if (draining()) ok(!w.idle() || !owed(w), 'the system is not idle while the drain waits')
    })
    return () => {
      equal(w.of('drained').length, 1, 'the drain ends once')
      const drained = when(w, kind('drain'))
      const started = when(w, (input) => input.kind === 'start' && input.ref === 'b')
      const refused = w.took[started]?.outputs.some((output) => output.kind === 'defect') === true
      equal(w.ahead('a'), undefined, 'what the owner had running is stopped')
      equal(
        w.ahead('b') !== undefined,
        started > drained && !refused,
        'and what it starts runs only where the drain had ended',
      )
      equal(
        refused,
        started > drained &&
          w.took.slice(0, started).every(({ outputs }) => !outputs.some((o) => o.kind === 'drained')),
        'a start while it drains is refused',
      )
      ok(!owed(w), 'and nothing is on its way at rest')
    }
  })
