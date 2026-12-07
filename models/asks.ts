// Asks, each ended once whatever its asker, its work and its answering state do, and what a state keeps for later.
import { define, type AnyEvent } from '../contract/index.ts'
import { equal, ok } from '../conformance/expect.ts'
import { before, event, every, kind, when, type Model } from './kit.ts'

const id = (said: AnyEvent): string => String((said as unknown as { id: unknown }).id)

/** An ask whose answer waits for work, with its asker leaving and its answering state left at any moment. */
export const ends: Model['run'] = async (kernel) => {
  const waited = await every(kernel, {}, (w, schedule) => {
    let done = 0
    const state = define({
      initial: 'a',
      states: {
        a: {
          answers: { SAVE: { work: () => 'wrote', done: () => (done++, 'saved') } },
          on: { LEAVE: () => ({ at: 'b' }) },
        },
        b: {},
      },
    })
    w.start('s', state)
    schedule.does(
      'asker',
      ['asks', () => w.ask('s', 'SAVE', 'me')],
      ['leaves', () => w.send({ kind: 'asker-gone', from: 'me' })],
    )
    schedule.does('user', ['leaves the state', () => w.event('s', 'LEAVE')])
    w.always(() => {
      ok((w.ends.get('me')?.length ?? 0) <= 1, 'an ask is never ended twice')
      const gone = when(w, kind('asker-gone'))
      for (const flight of w.works.values()) {
        if (gone >= 0 && !flight.ended) ok(flight.signal.aborted, 'an asker that leaves aborts the work of its ask')
      }
    })
    return () => {
      const [asked, gone, left, settled] = [
        when(w, kind('ask')),
        when(w, kind('asker-gone')),
        when(w, event('LEAVE')),
        when(w, kind('settled')),
      ]
      const took = before(asked, left)
      equal(w.works.size, took ? 1 : 0, 'its work is launched only where the state that answers was active')
      equal(
        done,
        took && before(settled, left) ? 1 : 0,
        'done runs once where the work settled while that state was active, asker or no asker',
      )
      // It ends when its done has run, when its state is left, or at once where nothing answers
      const ended = !took ? asked : before(settled, left) ? settled : left
      equal(
        w.ends.get('me')?.length ?? 0,
        before(gone, ended) ? 0 : 1,
        'and it ends once, or with nothing sent where its asker had left',
      )
      ok(w.idle(), 'nothing is owed at rest')
    }
  })
  const nested = await every(kernel, {}, (w, schedule) => {
    const state = define({ run: { work: (_input, { ask }) => void ask('t', 'GET', undefined) } })
    const other = define({ answers: { GET: { work: () => 'got', done: () => 'answer' } } })
    w.start('t', other)
    w.start('s', state)
    schedule.does('user', ['stops the one that asked', () => w.send({ kind: 'stop', ref: 's' })])
    w.always(() => {
      for (const [from, outcomes] of w.ends) ok(outcomes.length <= 1, `${from} is never ended twice`)
    })
    return () => {
      for (const from of w.asked)
        equal(w.ends.get(from)?.length, 1, `${from} ended once, answered or given up with its work`)
      ok(w.idle(), 'nothing is owed at rest')
    }
  })
  return waited + nested
}

/** Events and an ask that arrive while a state postpones them, with the path moving on under the same parent. */
export const kept: Model['run'] = (kernel) =>
  every(kernel, {}, (w, schedule) => {
    const seen: string[] = []
    const state = define({
      data: { n: 0 },
      initial: 'p',
      states: {
        p: {
          // A handler above the state that postpones: the postponement wins
          on: { E: (said) => void seen.push(`above ${id(said)}`) },
          initial: 'busy',
          states: {
            busy: {
              postpones: ['E', 'ASK'],
              on: {
                DATA: () => ({ data: { n: 1 } }),
                // What the move itself raises arrived after everything that was kept
                DONE: (_event, { raise }) => (raise({ type: 'E', id: 'raised' } as AnyEvent), { at: 'p.free' }),
              },
            },
            free: {
              on: { E: (said) => void seen.push(id(said)) },
              answers: { ASK: () => (seen.push('ask'), 'yes') },
            },
          },
        },
      },
    })
    w.start('s', state)
    schedule.does(
      'sender',
      ['sends one', () => w.event('s', { type: 'E', id: 'one' } as AnyEvent)],
      ['sends two', () => w.event('s', { type: 'E', id: 'two' } as AnyEvent)],
    )
    schedule.does('asker', ['asks', () => w.ask('s', 'ASK', 'me')])
    schedule.does('user', ['changes data', () => w.event('s', 'DATA')], ['is done', () => w.event('s', 'DONE')])
    w.always(() => {
      if (w.ahead('s')?.at === 'p.busy')
        equal(seen, [], 'nothing kept is handled while the state that postpones is active')
    })
    return () => {
      const came = w.took.flatMap(({ input }) =>
        input.kind === 'ask'
          ? ['ask']
          : input.kind !== 'event'
            ? []
            : input.event.type === 'E'
              ? [id(input.event)]
              : input.event.type === 'DONE'
                ? ['raised']
                : [],
      )
      equal(seen, came, 'each is handled once, in the order it came, the kept before what came after')
      const done = when(w, event('DONE'))
      const earlier = w.took.slice(0, done).filter(({ input }) => input.kind === 'ask' || event('E')(input))
      equal(
        w.of('trace').filter(({ about }) => about === 'kept').length,
        earlier.length,
        'each is kept once: a change to data alone looks at nothing kept again',
      )
      equal(w.ends.get('me'), [{ ok: true, value: 'yes' }], 'and the ask is answered once')
    }
  })

/** The same, with the parent of the state that postpones left instead. */
export const ended: Model['run'] = (kernel) =>
  every(kernel, {}, (w, schedule) => {
    const seen: string[] = []
    const state = define({
      initial: 'p',
      states: {
        p: { initial: 'busy', states: { busy: { postpones: ['E', 'ASK'] } }, on: { OUT: () => ({ at: 'q' }) } },
        q: { on: { E: (said) => void seen.push(id(said)) } },
      },
    })
    w.start('s', state)
    schedule.does(
      'sender',
      ['sends one', () => w.event('s', { type: 'E', id: 'one' } as AnyEvent)],
      ['sends two', () => w.event('s', { type: 'E', id: 'two' } as AnyEvent)],
    )
    schedule.does('asker', ['asks', () => w.ask('s', 'ASK', 'me')])
    schedule.does('user', ['leaves the parent', () => w.event('s', 'OUT')])
    return () => {
      const out = when(w, event('OUT'))
      const late = w.took.flatMap(({ input }, at) =>
        input.kind === 'event' && input.event.type === 'E' && at > out ? [id(input.event)] : [],
      )
      equal(seen, late, 'an event kept is never handled, and one that comes after is')
      equal(
        w.of('trace').filter((trace) => trace.about === 'dropped').length,
        2 - late.length,
        'each event kept is dropped, and said to be',
      )
      const answers = w.ends.get('me') ?? []
      equal(
        answers.map((outcome) => (outcome.ok ? 'answered' : outcome.failure.kind)),
        ['unavailable'],
        'and the ask ends once as unavailable, kept or not, since nothing answers it',
      )
    }
  })
