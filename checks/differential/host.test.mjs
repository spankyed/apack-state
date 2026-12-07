// What only a host can hold, on the simulated host: the driver a runtime is, over a store, a clock and calls a
// schedule runs, under every order their parts can land in. Each test is run with every kernel there is.
//
//   node --test 'checks/**/*.test.mjs'
import { deepStrictEqual as equal, ok } from 'node:assert'
import { test } from 'node:test'
import { everyOrder } from '@apackdev/orderings'
import { define } from '../../contract/index.ts'
import { host } from '../../host/index.ts'
import { reference } from '../../reference/index.ts'
import { sim } from '../../sim/index.ts'

const kernels = [['the reference', reference]]

/** A clock that counts what it was asked for: every timer set, and each one that ran or was taken back. */
const counting = (clock) => {
  const timers = { set: 0, ran: 0, back: 0 }
  return {
    timers,
    clock: {
      now: clock.now,
      after: (ms, run) => {
        timers.set += 1
        let over = false
        const cancel = clock.after(ms, () => {
          if (over) return
          over = true
          timers.ran += 1
          run()
        })
        return () => {
          if (over) return
          over = true
          timers.back += 1
          cancel()
        }
      },
    },
  }
}

/**
 * A system that has something of every kind outside: a thing held, a timer set, work of an ask in flight, and a
 * view followed. It is closed at any point, by a stop or by its store losing a commit.
 */
const outside = (kernel, { loses }) =>
  everyOrder((schedule) => {
    const s = sim(schedule, { watermark: true, ...(loses === undefined ? {} : { loses }) })
    const { clock, timers } = counting(s.clock)
    const did = []
    const views = { followed: 0, stopped: 0 }
    const ends = new Map()
    const stepped = []
    let closedAt
    const h = host({
      kernel,
      store: s.store,
      clock,
      calls: s.calls,
      outside: {
        view: () => {
          views.followed += 1
          let stopped = false
          return () => {
            ok(!stopped, 'a view is stopped once')
            stopped = true
            views.stopped += 1
          }
        },
      },
      watch: {
        stepped: ({ input }) => {
          stepped.push(input.kind)
          if (closedAt !== undefined && h.closed()) closedAt.after.push(input.kind)
        },
        ended: (to, outcome) => void ends.set(to, [...(ends.get(to) ?? []), outcome]),
      },
    })
    const state = define({
      data: { n: 0 },
      holds: {
        h: { acquire: () => (did.push('acquire'), 'held'), release: (what) => void did.push(`release ${what}`) },
      },
      arms: { t: { after: 5, expired: () => {} } },
      follows: { rows: { feature: 'f', view: 'v', updated: () => {} } },
      on: {
        ARM: (_event, { arm }) => arm('t'),
        PUT: (_event, { data }) => (s.store.put('n', data.n + 1), { data: { n: data.n + 1 } }),
      },
      answers: {
        SAVE: {
          work: (input) => input,
          done: (outcome, { data }) => (s.store.put('saved', data.n), outcome.ok ? outcome.value : 'failed'),
        },
        GET: (_args, { data }) => data.n,
      },
    })
    h.start('s', state)
    const asks = []
    const ask = (name, from) => void asks.push({ from, asking: h.ask('s', name, from, { from }) })
    schedule.does('user', ['arms', () => h.send('s', { type: 'ARM' })], ['puts', () => h.send('s', { type: 'PUT' })])
    schedule.does('asker', ['saves', () => ask('SAVE', 'one')], ['reads', () => ask('GET', 'two')])
    if (loses === undefined) {
      schedule.does('system', [
        'stops',
        () => {
          h.close('it was stopped')
          // The close is done now, or once the outputs that are leaving have left: either way before this lane goes on
        },
      ])
    }
    const settled = new Map()
    return async () => {
      for (const { from, asking } of asks) settled.set(from, await asking.outcome)
      ok(h.closed(), 'the gate closed')
      for (const [id, flown] of s.works) {
        ok(h.signal(id) === undefined || h.signal(id).aborted, `the signal of work ${id} is aborted`)
        ok(flown.ended || h.signal(id)?.aborted, `work ${id} still on its way was aborted`)
      }
      for (const [id, kept] of s.holds) {
        ok(!kept.owed, `nothing of hold ${id} is on its way at rest`)
        ok(h.signal(id) === undefined || h.signal(id).aborted, `the signal of hold ${id} is aborted`)
      }
      const acquired = did.filter((what) => what === 'acquire').length
      equal(
        did.filter((what) => what === 'release held').length,
        acquired,
        'what was acquired is released once, with what its acquire gave, and nothing else is',
      )
      ok(acquired <= 1 && did.length === acquired * 2, `it is acquired at most once: ${did.join(', ')}`)
      if (acquired === 1) equal(did, ['acquire', 'release held'], 'and released after its acquire')
      equal(timers.ran + timers.back, timers.set, 'every timer that was set expired or was taken back')
      equal(views.stopped, views.followed, 'every view that was followed is stopped')
      const kind = loses === undefined ? 'unconfirmed' : 'lost'
      for (const { from } of asks) {
        const outcome = settled.get(from)
        const told = ends.get(from) ?? []
        ok(told.length <= 1, `${from} is ended once, and was ended ${told.length} times`)
        if (told.length === 1) equal(outcome, told[0], `${from} is told how it ended`)
        // One that was not answered before the gate closed is ended by the host, as the kind the close was
        if (!outcome.ok && outcome.failure.kind !== 'unavailable') {
          equal(outcome.failure.kind, kind, `${from} ends as ${kind}: ${outcome.failure.message}`)
        }
      }
      equal(asks.length, 2, 'both asks were made, and both have ended')
    }
  })

for (const [name, kernel] of kernels) {
  // holds: gate.closed-gives-back
  // holds: gate.closed-ends-asks
  test(`${name}: a stop gives back all that is outside and ends every ask, whenever it comes`, async (t) => {
    const orders = await outside(kernel, {})
    ok(orders > 1, `it ran ${orders} order`)
    t.diagnostic(`${orders} orders`)
  })

  // holds: gate.closed-gives-back
  // holds: gate.closed-ends-asks
  for (const loses of [1, 2]) {
    test(`${name}: a store that loses commit ${loses} halts the gate, which gives back and ends the same`, async (t) => {
      const orders = await outside(kernel, { loses })
      ok(orders > 1, `it ran ${orders} order`)
      t.diagnostic(`${orders} orders`)
    })
  }
}
