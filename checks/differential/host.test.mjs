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
 * A system with something outside, which `has` names: a thing held, a timer set, the work of an ask in flight, or a
 * view followed. It is closed at any point: by a stop, or by its store losing the commit `loses`. It gives what
 * must hold at rest, which gives what there was outside.
 */
const outside =
  (kernel, { loses, has }) =>
  (schedule) => {
    const s = sim(schedule, { watermark: true, ...(loses === undefined ? {} : { loses }) })
    const { clock, timers } = counting(s.clock)
    const did = []
    const views = { followed: 0, stopped: 0 }
    const ends = new Map()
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
      watch: { ended: (to, outcome) => void ends.set(to, [...(ends.get(to) ?? []), outcome]) },
    })
    const held = {
      h: { acquire: () => (did.push('acquire'), 'held'), release: (what) => void did.push(`release ${what}`) },
    }
    const state = define({
      data: { n: 0 },
      ...(has === 'held' ? { holds: held } : {}),
      arms: { t: { after: 5, expired: () => {} } },
      ...(has === 'view' ? { follows: { rows: { feature: 'f', view: 'v', updated: () => {} } } } : {}),
      on: {
        ARM: (_event, { arm }) => arm('t'),
        PUT: (_event, { data }) => (s.store.put('n', data.n + 1), { data: { n: data.n + 1 } }),
      },
      answers: {
        SAVE: {
          work: (input) => input,
          done: (outcome, { data }) => (s.store.put('saved', data.n), outcome.ok ? outcome.value : 'failed'),
        },
      },
    })
    h.start('s', state)
    const asks = []
    const ask = (name, from) => void asks.push({ from, asking: h.ask('s', name, from, { from }) })
    const puts = ['puts', () => h.send('s', { type: 'PUT' })]
    if (has === 'timer') schedule.does('user', ['arms', () => h.send('s', { type: 'ARM' })], puts)
    else if (has === 'work') {
      schedule.does('asker', ['saves', () => ask('SAVE', 'one')])
      // With a loss, a put is what is lost, so that the ask is one no step that was dropped had answered
      if (loses !== undefined) schedule.does('user', puts)
    } else schedule.does('user', puts)
    if (loses === undefined) schedule.does('system', ['stops', () => h.close('it was stopped')])
    return async () => {
      const settled = new Map()
      for (const { from, asking } of asks) settled.set(from, await asking.outcome)
      ok(h.closed(), 'the gate closed')
      for (const [id, flown] of s.works) {
        ok(flown.ended, `work ${id} has ended at rest`)
        ok(h.signal(id) === undefined || h.signal(id).aborted, `the signal of work ${id} is aborted`)
      }
      for (const [id, kept] of s.holds) {
        ok(!kept.owed, `nothing of hold ${id} is on its way at rest`)
        ok(h.signal(id) === undefined || h.signal(id).aborted, `the signal of hold ${id} is aborted`)
      }
      const acquired = did.filter((what) => what === 'acquire').length
      equal(
        did,
        acquired === 0 ? [] : ['acquire', 'release held'],
        'what was acquired is released, once, with what it gave',
      )
      equal(timers.ran + timers.back, timers.set, 'every timer that was set expired or was taken back')
      equal(views.stopped, views.followed, 'every view that was followed is stopped, once')
      const kind = loses === undefined ? 'unconfirmed' : 'lost'
      let byHost = 0
      for (const { from } of asks) {
        const outcome = settled.get(from)
        const told = ends.get(from) ?? []
        equal(told, [outcome], `${from} is ended once, and told how`)
        // One that no answer that left had ended is ended by the host, as the kind the close was
        if (!outcome.ok) {
          equal(outcome.failure.kind, kind, `${from} ends as ${kind}: ${outcome.failure.message}`)
          if (outcome.failure.message.startsWith('the system')) byHost += 1
        }
      }
      return { held: acquired, timer: timers.back, view: views.followed, work: byHost }
    }
  }

for (const [name, kernel] of kernels) {
  for (const has of ['held', 'timer', 'work', 'view']) {
    for (const loses of [undefined, 1]) {
      const closes = loses === undefined ? 'a stop' : 'a store that loses a commit'
      // holds: gate.closed-gives-back
      // holds: gate.closed-ends-asks
      test(`${name}: ${closes} gives back a ${has} and ends every ask, whenever it comes`, async (t) => {
        let reached = 0
        const orders = await everyOrder((schedule) => {
          const rest = outside(kernel, { loses, has })(schedule)
          return async () => {
            if ((await rest())[has] > 0) reached += 1
          }
        })
        ok(orders > 1, `it ran ${orders} order`)
        // A scenario that never had the thing outside when the gate closed would hold the claim of nothing
        ok(reached > 0, `in no order was there a ${has} for the close to give back`)
        t.diagnostic(`${orders} orders, ${reached} with a ${has} the close gave back`)
      })
    }
  }
}

/**
 * A system that calls back everything a host is given, with each callback throwing when `throws`. It gives what
 * left, as the kinds of its outputs in order, and what it came to.
 */
const calling = (kernel, schedule, throws) => {
  const s = sim(schedule)
  const called = []
  const left = []
  const fail = (what) => {
    called.push(what)
    if (throws) throw new Error(`${what} threw`)
  }
  const h = host({
    kernel,
    store: s.store,
    clock: s.clock,
    calls: s.calls,
    outside: {
      peer: () => fail('peer'),
      view: (_feature, _view, _args, rows) => {
        schedule.later({ label: 'view' }, () => rows([1]))
        fail('view')
        return () => fail('unview')
      },
      defect: () => fail('defect'),
      trace: () => fail('trace'),
      log: () => fail('log'),
      fault: () => fail('fault'),
    },
    watch: { leaves: (output) => void left.push(output.kind) },
  })
  h.subscribe(() => fail('subscriber'))
  const state = define({
    data: { n: 0, rows: 0 },
    initial: 'a',
    follows: { rows: { feature: 'f', view: 'v', updated: (rows) => ({ data: { rows: rows.length } }) } },
    on: {
      PUT: (_event, { data, tell }) => (tell({ peer: 'window' }, { type: 'PUT' }), { data: { n: data.n + 1 } }),
      BAD: () => {
        throw new Error('the handler failed')
      },
    },
    answers: {
      SAVE: {
        work: (input, { progress }) => (progress('half'), input),
        done: (outcome) => outcome.ok && outcome.value,
      },
    },
    states: { a: {} },
  })
  h.start('s', state)
  const asking = h.ask('s', 'SAVE', 'asked', { progress: () => fail('progress') })
  schedule.does(
    'user',
    ['puts', () => h.send('s', { type: 'PUT' })],
    ['sends what fails', () => h.send('s', { type: 'BAD' })],
    ['sends what nothing takes', () => h.send('s', { type: 'NOPE' })],
    ['puts again', () => h.send('s', { type: 'PUT' })],
  )
  return async () => {
    const outcome = await asking.outcome
    const stopped = await h.stop()
    return { called, left, outcome, stopped, data: h.read('s')?.data, faults: h.faults.length, idle: h.idle() }
  }
}

for (const [name, kernel] of kernels) {
  // holds: host.callbacks-contained
  test(`${name}: a callback that throws ends no step early and keeps nothing behind it from leaving`, async (t) => {
    const every = ['peer', 'view', 'unview', 'defect', 'trace', 'log', 'subscriber', 'progress', 'fault']
    const seen = new Set()
    const orders = await everyOrder((schedule) => {
      // The same order twice, on the same schedule: one whose callbacks throw, and one whose callbacks do not
      const quiet = calling(kernel, schedule, false)
      return async () => {
        const told = await quiet()
        for (const what of told.called) seen.add(what)
        equal(told.faults, 0, 'with no callback throwing there is no fault')
        equal(told.outcome, { ok: true, value: 'asked' }, 'the ask is answered')
      }
    })
    const loud = await everyOrder((schedule) => {
      const rest = calling(kernel, schedule, true)
      return async () => {
        const told = await rest()
        equal(told.outcome, { ok: true, value: 'asked' }, 'the ask is answered all the same')
        equal(told.data, undefined, 'and the system stops when it is stopped')
        ok(told.idle, 'with nothing owed')
        const thrown = told.called.filter((what) => what !== 'fault').length
        equal(told.faults, thrown, 'every throw is a fault, kept and told')
        equal(told.called.filter((what) => what === 'fault').length, thrown, 'and one that tells of a fault may throw')
      }
    })
    equal(loud, orders, 'throwing changes no order there is to take')
    equal(
      [...seen].toSorted(),
      every.filter((what) => what !== 'fault').toSorted(),
      'every callback there is was called',
    )
    // What left, order for order, is the same whether or not the callbacks throw
    const lefts = async (throws) => {
      const all = []
      await everyOrder((schedule) => {
        const rest = calling(kernel, schedule, throws)
        return async () => void all.push((await rest()).left.join(' '))
      })
      return all
    }
    equal(await lefts(true), await lefts(false), 'and what leaves is the same, order for order')
    t.diagnostic(`${orders} orders`)
  })

  // holds: log.carries-no-payload
  test(`${name}: what ties one system’s step to another’s names the system and the step, and nothing they said`, async (t) => {
    const orders = await everyOrder((schedule) => {
      const logs = { a: [], b: [] }
      const ties = []
      const answers = []
      const one = sim(schedule)
      const two = sim(schedule)
      const b = host({
        kernel,
        name: 'b',
        store: two.store,
        clock: two.clock,
        calls: two.calls,
        outside: { log: (step, from) => void logs.b.push({ number: step.number, from }) },
      })
      const a = host({
        kernel,
        name: 'a',
        store: one.store,
        clock: one.clock,
        calls: one.calls,
        outside: {
          log: (step, from) => void logs.a.push({ number: step.number, from }),
          peer: (peer, event, tie) => {
            ties.push(tie)
            if (peer === 'b') b.send('t', event, tie)
            else answers.push(b.ask('t', 'GET', { secret: 'asked' }, { caused: tie }).outcome)
          },
        },
      })
      b.start(
        't',
        define({
          data: { got: null },
          on: { TOLD: (event) => ({ data: { got: event.secret } }) },
          answers: { GET: () => ({ secret: 'answered' }) },
        }),
      )
      a.start(
        's',
        define({
          on: {
            TELL: (_event, { tell }) => tell({ peer: 'b' }, { type: 'TOLD', secret: 'told' }),
            ASK: (_event, { tell }) => tell({ peer: 'asks b' }, { type: 'ANY' }),
          },
        }),
      )
      schedule.does(
        'user',
        ['tells', () => a.send('s', { type: 'TELL' })],
        ['asks', () => a.send('s', { type: 'ASK' })],
      )
      schedule.does('other', ['sends b its own', () => b.send('t', { type: 'TOLD', secret: 'own' })])
      return async () => {
        equal(
          (await Promise.all(answers)).map((outcome) => outcome.ok && outcome.value),
          [{ secret: 'answered' }],
          'b answers',
        )
        equal(ties.length, 2, 'a sent b an event and an ask')
        for (const tie of ties) {
          equal(Reflect.ownKeys(tie).toSorted(), ['step', 'system'], 'a tie holds a system and a step, and no more')
          equal(
            [typeof tie.system, typeof tie.step, Object.isFrozen(tie)],
            ['string', 'number', true],
            'as text and a number',
          )
          ok(!JSON.stringify(tie).includes('secret'), 'and nothing of an event, an ask’s arguments or an answer')
        }
        const sent = logs.a.filter(({ number }) => ties.some((tie) => tie.step === number))
        equal(
          ties.map(({ system }) => system),
          ['a', 'a'],
          'it names the system that sent',
        )
        equal(sent.length, 2, 'and a step that system logged')
        const caused = logs.b.filter(({ from }) => from !== undefined).map(({ from }) => from)
        equal(
          caused.toSorted((x, y) => x.step - y.step),
          ties.toSorted((x, y) => x.step - y.step),
          'b logs each step a caused with its tie',
        )
        equal(logs.b.filter(({ from }) => from === undefined).length, logs.b.length - 2, 'and its own steps with none')
        equal(
          logs.a.every(({ from }) => from === undefined),
          true,
          'as a does all of its',
        )
      }
    })
    ok(orders > 1, `it ran ${orders} order`)
    t.diagnostic(`${orders} orders`)
  })
}

for (const [name, kernel] of kernels) {
  // holds: publish.reentry-waits
  test(`${name}: what a callback sends while a step’s outputs leave is taken once they have all left`, async (t) => {
    const orders = await everyOrder((schedule) => {
      const s = sim(schedule)
      const seen = []
      let sent = 0
      const again = () => {
        if (sent < 3) h.send('s', { type: 'PUT', by: `callback ${(sent += 1)}` })
      }
      const h = host({
        kernel,
        store: s.store,
        clock: s.clock,
        calls: s.calls,
        outside: { peer: again },
        watch: {
          stepped: ({ input, outputs }) =>
            void seen.push({ step: input.event?.by ?? input.kind, outputs: outputs.length }),
          leaves: () => void seen.push('left'),
        },
      })
      h.subscribe(again)
      const state = define({
        data: { n: 0 },
        on: {
          PUT: (_event, { data, tell }) => (tell({ peer: 'window' }, { type: 'PUT' }), { data: { n: data.n + 1 } }),
        },
      })
      h.start('s', state)
      schedule.does('user', ['puts', () => h.send('s', { type: 'PUT', by: 'user' })])
      schedule.does('other', ['puts', () => h.send('s', { type: 'PUT', by: 'other' })])
      return () => {
        equal(sent, 3, 'the callbacks sent while outputs were leaving')
        equal(h.read('s')?.data, { n: 5 }, 'and every one of them was taken')
        // Each step is followed by all of its outputs leaving, before the next step is taken
        const expected = []
        for (const entry of seen) {
          if (entry === 'left') continue
          expected.push(entry, ...Array.from({ length: entry.outputs }, () => 'left'))
        }
        equal(seen, expected, 'no step is taken while the outputs of another are leaving')
        const order = seen.filter((entry) => entry !== 'left').map(({ step }) => step)
        equal(
          order.filter((step) => step.startsWith('callback')),
          ['callback 1', 'callback 2', 'callback 3'],
          'and what was sent is taken in the order it was sent',
        )
      }
    })
    ok(orders > 1, `it ran ${orders} order`)
    t.diagnostic(`${orders} orders`)
  })

  for (const loses of [undefined, 2]) {
    const store = loses === undefined ? 'a store that confirms late' : 'a store that loses a commit'
    // holds: gate.readers-see-what-left
    test(`${name}: on ${store} a reader is given the last step that left, and none held or dropped`, async (t) => {
      let behind = 0
      const orders = await everyOrder((schedule) => {
        const s = sim(schedule, { watermark: true, ...(loses === undefined ? {} : { loses }) })
        const puts = []
        let h
        const check = () => {
          if (h === undefined) return
          const left = puts.filter((commit) => commit <= s.store.durable()).length
          equal(h.read('s')?.data.n ?? 0, left, 'a reader is given every put the store is durable past, and no other')
          equal(h.snapshot()['s']?.data.n ?? 0, left, 'and a snapshot is of the same step')
          if ((h.ahead('s')?.data.n ?? 0) > left) behind += 1
        }
        h = host({
          kernel,
          store: s.store,
          clock: s.clock,
          calls: s.calls,
          watch: {
            stepped: ({ input, commit }) => void (input.kind === 'event' && puts.push(commit)),
            after: check,
          },
        })
        const state = define({
          data: { n: 0 },
          on: { PUT: (_event, { data }) => (s.store.put('n', data.n + 1), { data: { n: data.n + 1 } }) },
        })
        h.start('s', state)
        schedule.does(
          'user',
          ['puts', () => h.send('s', { type: 'PUT' })],
          ['puts', () => h.send('s', { type: 'PUT' })],
          ['puts', () => h.send('s', { type: 'PUT' })],
        )
        return () => {
          check()
          equal(h.closed(), loses !== undefined, 'the gate closes only for a loss')
          equal(h.read('s')?.data.n, loses === undefined ? 3 : loses - 1, 'at rest a reader has all that was kept')
        }
      })
      ok(orders > 1, `it ran ${orders} order`)
      // Were the reader never behind the kernel, showing what the kernel holds would pass
      ok(behind > 0, 'in no order was a step held while a reader looked')
      t.diagnostic(`${orders} orders`)
    })
  }
}
