// What only a host can hold, on the simulated host: the driver a runtime is, over a store, a clock and calls a
// schedule runs, under every order their parts can land in. Each test is run with every kernel there is.
//
//   node --test 'checks/**/*.test.mjs'
import { deepStrictEqual as equal, ok } from 'node:assert'
import { test } from 'node:test'
import { everyOrder } from '@apackdev/orderings'
import { answered, define } from '../../contract/index.ts'
import { host } from '../../host/index.ts'
import { core } from '../../core/index.ts'
import { reference } from '../../reference/index.ts'
import { sim } from '../../sim/index.ts'

const kernels = [
  ['the reference', reference],
  ['core', core],
]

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
      // b's steps write, and leave only once its store is durable past them
      const two = sim(schedule, { watermark: true })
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
          on: { TOLD: (event) => (two.store.put('got', event.secret), { data: { got: event.secret } }) },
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

  // holds: publish.rows-before-messages
  test(`${name}: a window is sent a step’s rows before its message, whenever the store confirms`, async (t) => {
    const orders = await everyOrder((schedule) => {
      const s = sim(schedule, { watermark: true })
      const window = []
      const h = host({
        kernel,
        store: s.store,
        clock: s.clock,
        calls: s.calls,
        outside: { peer: (_peer, event) => void window.push(['message', event.n]) },
      })
      h.subscribe((refs) => {
        if (refs.includes('s')) window.push(['rows', h.read('s')?.data.n ?? 0])
      })
      const state = define({
        data: { n: 0 },
        on: {
          PUT: (_event, { data, tell }) => {
            s.store.put('n', data.n + 1)
            tell({ peer: 'window' }, { type: 'CHANGED', n: data.n + 1 })
            return { data: { n: data.n + 1 } }
          },
        },
      })
      h.start('s', state)
      schedule.does('user', ['puts', () => h.send('s', { type: 'PUT' })], ['puts', () => h.send('s', { type: 'PUT' })])
      schedule.does('other', ['puts', () => h.send('s', { type: 'PUT' })])
      return () => {
        const messages = window.filter(([what]) => what === 'message').map(([, n]) => n)
        equal(messages, [1, 2, 3], 'every message was sent, in the order of its steps')
        let rows = 0
        for (const [what, n] of window) {
          if (what === 'rows') rows = Math.max(rows, n)
          else ok(rows >= n, `message ${n} was sent when the window had been sent rows only to ${rows}`)
        }
      }
    })
    ok(orders > 1, `it ran ${orders} orders`)
    t.diagnostic(`${orders} orders`)
  })

  for (const loses of [undefined, 2]) {
    const store = loses === undefined ? 'a store that confirms late' : 'a store that loses a commit'
    // holds: gate.readers-see-what-left
    // holds: publish.coherent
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

  // holds: gate.closed-gives-back
  test(`${name}: a system closed while a stop is under way ends the stop, and gives back what it held once`, async (t) => {
    const orders = await everyOrder((schedule) => {
      const s = sim(schedule, { watermark: true })
      const did = []
      let out = 0
      const h = host({
        kernel,
        store: s.store,
        clock: s.clock,
        // What is called and has not yet landed
        calls: (what, id, job, landed) => ((out += 1), s.calls(what, id, job, (how) => ((out -= 1), landed(how)))),
      })
      h.start(
        's',
        define({
          holds: { h: { acquire: () => (did.push('acquire'), 'held'), release: () => void did.push('release') } },
          run: { work: () => 'ran' },
        }),
      )
      let stopped
      let atRest
      schedule.does(
        'user',
        ['stops the state', () => void h.stop('s').then((gaveUp) => (stopped = gaveUp))],
        ['closes', () => h.close('closed')],
        ['waits', () => void h.settled().then(() => (atRest = out))],
      )
      return async () => {
        await h.settled()
        await new Promise((resolve) => setImmediate(resolve))
        ok(stopped !== undefined, 'the stop has ended, though the system closed under it')
        equal(atRest, 0, 'the system was settled only once nothing it called was still to land')
        const acquired = did.filter((what) => what === 'acquire').length
        equal(did.filter((what) => what === 'release').length, acquired, 'what was acquired is released, once')
      }
    })
    ok(orders > 1, `it ran ${orders} order`)
    t.diagnostic(`${orders} orders`)
  })

  // holds: gate.closed-ends-asks
  test(`${name}: an asker that has gone aborts its work, and what work asks of a closed system ends at once`, async (t) => {
    let gone = 0
    let asked = 0
    const orders = await everyOrder((schedule) => {
      const s = sim(schedule)
      const h = host({ kernel, store: s.store, clock: s.clock, calls: s.calls })
      const signals = []
      let asks
      h.start(
        's',
        define({
          answers: {
            SLOW: {
              work: (_input, { signal, ask }) => (signals.push(signal), (asks = ask), 'done'),
              done: () => 'done',
            },
            NOW: () => 'now',
          },
        }),
      )
      const asking = h.ask('s', 'SLOW', undefined, { from: 'me' })
      let twice
      try {
        h.ask('s', 'NOW', undefined, { from: 'me' })
      } catch (error) {
        twice = error.message
      }
      schedule.does('asker', ['goes', () => asking.gone()])
      schedule.does('system', ['closes', () => h.close('closed')])
      return async () => {
        const outcome = await asking.outcome
        await h.settled()
        await new Promise((resolve) => setImmediate(resolve))
        equal(twice, "me has an ask open, and a name is one open ask's", 'a second ask under a name is refused')
        // In some orders its work has landed and answered before the asker goes or the system closes
        if (!outcome.ok) {
          ok(
            signals.every((signal) => signal.aborted),
            'the work of an ask whose asker went, or whose system closed, is told to stop',
          )
        }
        if (asks !== undefined) {
          asked += 1
          const late = await asks('s', 'NOW', undefined)
          equal([late.ok, late.failure?.kind], [false, 'unconfirmed'], 'what work asks after the close ends as it was')
        }
        if (outcome.failure?.kind === 'gone') gone += 1
      }
    })
    ok(gone > 0 && asked > 0, `in ${gone} orders the asker went first, and in ${asked} its work asked after the close`)
    ok(orders > 1, `it ran ${orders} order`)
    t.diagnostic(`${orders} orders`)
  })

  // holds: publish.reads-are-stable
  test(`${name}: an unchanged state reads as the same value, and a snapshot lists its states by name`, () => {
    const store = {
      watermark: false,
      unit: (run) => run(),
      committed: () => 0,
      durable: () => 0,
      watch: () => () => {},
    }
    const h = host({ kernel, store, clock: { now: () => 0, after: () => () => {} } })
    const counts = define({
      data: { n: 0 },
      initial: 'low',
      states: { low: { on: { UP: () => ({ at: 'high' }) } }, high: {} },
      arms: { t: { after: 5, expired: () => {} }, k: { each: true, after: 5, expired: () => {} } },
      on: {
        ADD: (_event, { data }) => ({ data: { n: data.n + 1 } }),
        SAME: () => {},
        ARM: (_event, { arm }) => arm('t'),
        KEY: (_event, { arm }) => arm('k', undefined, 'a'),
        SWAP: (_event, { arm, disarm }) => {
          disarm('k', 'a')
          arm('k', undefined, 'b')
        },
      },
    })
    const names = ['zeta', 'alpha', 'pack/m10', 'pack/m9', 'b', '10', '2', 'ä', 'Z', '4294967295', '4294967294', '01']
    for (const ref of names) h.start(ref, counts)
    equal(
      Object.keys(h.snapshot()),
      ['2', '10', '4294967294', '01', '4294967295', 'Z', 'alpha', 'b', 'pack/m10', 'pack/m9', 'zeta', 'ä'],
      'array indices first and in their order, then the rest in code-unit order',
    )
    const before = h.read('alpha')
    ok(before === h.read('alpha') && before === h.snapshot().alpha, 'read twice, and listed, it is one value')
    h.send('b', { type: 'ADD' })
    h.send('alpha', { type: 'SAME' })
    ok(before === h.read('alpha'), 'and still that value once another state has changed and it has not')
    h.send('alpha', { type: 'UP' })
    const moved = h.read('alpha')
    ok(moved !== before && moved === h.read('alpha'), 'a state that moved reads as another value, the same each time')
    equal([before.at, moved.at, moved.data.n], ['low', 'high', 0], 'at where it went')
    h.send('alpha', { type: 'ADD' })
    const added = h.read('alpha')
    ok(added !== moved && added.data !== moved.data, 'and one whose data changed as another again')
    equal([moved.data.n, added.data.n, added === h.snapshot().alpha], [0, 1, true])
    h.send('alpha', { type: 'ARM' })
    const armed = h.read('alpha')
    ok(armed !== added && armed.data === added.data, 'and one whose timer was set, its data as it was, as another')
    equal(
      [added.armed.t, armed.armed.t, armed === h.read('alpha') && armed === h.snapshot().alpha],
      [false, true, true],
    )
    h.send('alpha', { type: 'KEY' })
    const keyed = h.read('alpha')
    ok(keyed !== armed && keyed === h.read('alpha'), 'a timer set for a key reads as another value, the same each time')
    h.send('alpha', { type: 'SAME' })
    ok(keyed === h.read('alpha'), 'and still once a step has changed nothing of it')
    h.send('alpha', { type: 'SWAP' })
    const swapped = h.read('alpha')
    equal(
      [swapped !== keyed, { ...keyed.armed.k }, { ...swapped.armed.k }],
      [true, { a: true }, { b: true }],
      'one whose keys are others, as many as before, reads as another value',
    )
  })

  // holds: publish.reads-are-stable
  test(`${name}: a state that moves reads as another value though its kernel keeps its data`, () => {
    // A kernel may hand out one data object for as long as the fields hold what they did, a move included
    const kept = new Map()
    const keeping = (value) => {
      if (value === undefined) return undefined
      const key = JSON.stringify(value.data)
      if (!kept.has(key)) kept.set(key, value.data)
      return Object.freeze({ ...value, data: kept.get(key) })
    }
    const keeps = {
      ...kernel,
      read: (config, ref) => keeping(kernel.read(config, ref)),
      snapshot: (config) =>
        Object.fromEntries(Object.entries(kernel.snapshot(config)).map(([ref, value]) => [ref, keeping(value)])),
    }
    const store = {
      watermark: false,
      unit: (run) => run(),
      committed: () => 0,
      durable: () => 0,
      watch: () => () => {},
    }
    const h = host({ kernel: keeps, store, clock: { now: () => 0, after: () => () => {} } })
    const moves = define({
      data: { n: 0 },
      initial: 'low',
      states: { low: { on: { UP: () => ({ at: 'high' }) } }, high: { on: { DOWN: () => ({ at: 'low' }) } } },
    })
    h.start('s', moves)
    const low = h.read('s')
    h.send('s', { type: 'UP' })
    const high = h.read('s')
    ok(high.data === low.data, 'the kernel kept the data through the move')
    ok(high !== low && high.at === 'high', 'and the state that moved reads as another value')
    ok(high === h.read('s') && high === h.snapshot().s, 'the same each time it is read or listed')
    h.send('s', { type: 'DOWN' })
    const back = h.read('s')
    ok(back !== high && back.at === 'low' && back === h.read('s'), 'and back where it was, another again')
    // Two states the kernel hands one data object are still two values, each kept for its own state
    h.start('t', moves)
    h.send('t', { type: 'UP' })
    const there = h.read('t')
    ok(there.data === back.data && there.at === 'high', 'the kernel hands both states one data object')
    ok(h.read('s') === back && h.read('t') === there && h.read('s') === back, 'and each reads as its own value')
    equal([h.snapshot().s === back, h.snapshot().t === there], [true, true], 'as it does when listed')
    // A state started again from another definition, at the same place and with the same data object
    h.start('u', define({ calls: { a: { kind: 'single', work: () => {} } } }))
    const one = h.read('u')
    h.stop('u')
    h.start('u', define({ calls: { a: { kind: 'single', work: () => {} }, b: { kind: 'single', work: () => {} } } }))
    const two = h.read('u')
    ok(two.data === one.data && two.at === one.at, 'the kernel hands the second the first one’s data object')
    equal([two !== one, Object.keys(two.pending)], [true, ['a', 'b']], 'and it reads as another value, with its names')
    // The same names, one each way: a call for each key shows a table, and one for no key does not
    const keyed = define({ calls: { a: { kind: 'each', work: () => {} } } })
    const single = define({ calls: { a: { kind: 'single', work: () => {} } } })
    h.start('v', keyed)
    const byKey = h.read('v')
    h.stop('v')
    h.start('v', single)
    const byNone = h.read('v')
    h.stop('v')
    h.start('v', keyed)
    const again = h.read('v')
    equal(
      [byNone !== byKey, byNone.pending.a, again !== byNone, { ...again.pending.a }],
      [true, false, true, {}],
      'and so does one whose name is declared another way',
    )
  })

  test(`${name}: an ask handed in to a host that has stopped holds no name`, async () => {
    const store = {
      watermark: false,
      unit: (run) => run(),
      committed: () => 0,
      durable: () => 0,
      watch: () => () => {},
    }
    const h = host({ kernel, store, clock: { now: () => 0, after: () => () => {} } })
    h.start('s', define({ answers: { NOW: () => 'now' } }))
    h.close('closed')
    h.input({ kind: 'ask', to: 's', name: 'NOW', args: undefined, from: 'x' })
    h.input({ kind: 'ask', to: 's', name: 'NOW', args: undefined, from: 'x' })
    const late = await h.ask('s', 'NOW', undefined, { from: 'x' }).outcome
    equal(
      [late.ok, late.failure?.kind, late.failure?.message],
      [false, 'unconfirmed', 'the system has stopped'],
      'an ask under that name ends as any does of a host that has stopped',
    )
  })

  test(`${name}: a name the host makes for an ask is one no open ask has`, async (t) => {
    const orders = await everyOrder((schedule) => {
      const s = sim(schedule)
      let launched
      const h = host({
        kernel,
        store: s.store,
        clock: s.clock,
        calls: s.calls,
        watch: {
          stepped: ({ outputs }) => void (launched ??= outputs.find((output) => output.kind === 'launch')?.work),
        },
      })
      h.start(
        's',
        define({
          answers: {
            WAIT: { work: () => 'waited', done: (outcome) => outcome.ok && outcome.value },
            INNER: {
              work: async (_input, { ask }) => (await ask('s', 'NOW', undefined)).value,
              done: (outcome) => outcome.ok && outcome.value,
            },
            NOW: () => 'now',
          },
        }),
      )
      // Askers that chose the names the host would make next, and hold them open
      const first = h.ask('s', 'WAIT', undefined, { from: 'ask 1' })
      const unnamed = h.ask('s', 'NOW')
      const inner = h.ask('s', 'INNER', undefined, { from: 'inner' })
      const held = h.ask('s', 'WAIT', undefined, { from: `work ${launched + 1} ask 1` })
      return async () => {
        const outcomes = await Promise.all([first, unnamed, inner, held].map((asking) => asking.outcome))
        equal(
          outcomes.map((outcome) => outcome.ok && outcome.value),
          ['waited', 'now', 'now', 'waited'],
          'each ask ends with its own answer: the one given no name, and the one its work made',
        )
      }
    })
    ok(orders > 1, `it ran ${orders} order`)
    t.diagnostic(`${orders} orders`)
  })

  test(`${name}: a name whose asker has gone is that ask’s until its answer can no longer leave`, async () => {
    /** A store that is durable when the check says, or as it commits. */
    const manual = (watermark) => {
      let commit = 0
      let dirty = false
      let durable = 0
      const watchers = new Set()
      return {
        store: {
          watermark,
          unit: (run) => ((dirty = true), run()),
          committed: () => (dirty ? ((dirty = false), ++commit) : commit),
          durable: () => (watermark ? durable : commit),
          watch: (told) => (watchers.add(told), () => watchers.delete(told)),
        },
        flush: (upTo = commit) => {
          durable = upTo
          for (const told of watchers) told.durable(durable)
        },
      }
    }
    const echo = define({
      data: { n: 0 },
      answers: {
        NOW: (args, { data }) => answered(args, { data: { n: data.n + 1 } }),
        WAIT: { work: () => new Promise(() => {}), done: () => 'never' },
      },
    })
    const clock = { now: () => 0, after: () => () => {} }
    const value = async (asking) => {
      const outcome = await asking.outcome
      return outcome.ok ? outcome.value : outcome.failure.kind
    }
    const refusal = (run) => {
      try {
        run()
        return 'taken'
      } catch (error) {
        return error.message
      }
    }
    const held = 'x gave up an ask whose answer may yet leave, and a name is that ask’s until it cannot'.replace(
      '’',
      "'",
    )

    const { store, flush } = manual(true)
    const ended = []
    const h = host({ kernel, store, clock, watch: { ended: (to) => void ended.push(to) } })
    h.start('s', echo)
    flush()
    // Its step has committed, and its answer waits for the store, behind an earlier one
    const before = h.ask('s', 'NOW', 'before', { from: 'before' })
    const upTo = store.committed()
    const old = h.ask('s', 'NOW', 'old', { from: 'x' })
    old.gone()
    equal(await value(old), 'gone', 'an ask whose asker has gone ends as gone')
    equal(
      refusal(() => h.ask('s', 'NOW', 'new', { from: 'x' })),
      held,
      'its name is not given again while its answer is held',
    )
    // A name nothing asked under is kept by nobody, whoever says its asker went
    h.input({ kind: 'asker-gone', from: 'q' })
    const never = h.ask('s', 'NOW', 'never asked', { from: 'q' })
    // and one whose ask has no answer to leave is kept as long, since the kernel may not have been told yet
    const idle = h.ask('s', 'WAIT', undefined, { from: 'w' })
    idle.gone()
    flush(upTo)
    equal(await value(before), 'before', 'the store is durable to the step before')
    equal(
      [refusal(() => h.ask('s', 'NOW', 'new', { from: 'x' })), refusal(() => h.ask('s', 'NOW', 'new', { from: 'w' }))],
      [held, held.replace('x', 'w')],
      'and each name is kept, as what was given up after it is not durable',
    )
    // The store is durable to the step that told the kernel the last asker had gone, and no further
    flush()
    const free = h.ask('s', 'NOW', 'free', { from: 'w' })
    // An asker that names nothing is given a name no ask has, open or given up
    const first = h.ask('s', 'NOW', 'first', { from: 'ask 1' })
    const unnamed = h.ask('s', 'NOW', 'unnamed', { progress: () => {} })
    flush()
    equal(
      [await value(first), await value(unnamed), await value(never)],
      ['first', 'unnamed', 'never asked'],
      'each ends with its own answer',
    )
    equal(await value(free), 'free', 'and the name with no answer to leave was given again as the store caught up')
    const again = h.ask('s', 'NOW', 'new', { from: 'x' })
    flush()
    equal(await value(again), 'new', 'once it has left the name is given again, and ends with its own answer')
    equal(ended.filter((to) => to === 'x').length, 2, 'the answer that was given up left, to nobody')

    // Where nothing is held, the name is free as its asker goes: on a store that is durable to its last commit
    const waits = h.ask('s', 'WAIT', undefined, { from: 'x' })
    flush()
    waits.gone()
    equal(await value(waits), 'gone')
    const after = h.ask('s', 'NOW', 'after', { from: 'x' })
    flush()
    equal(await value(after), 'after', 'a name whose ask had no answer to leave is given again at once')
    // and on one that holds nothing back
    const plain = manual(false)
    const g = host({ kernel, store: plain.store, clock })
    g.start('s', echo)
    g.ask('s', 'WAIT', undefined, { from: 'x' }).gone()
    equal(await value(g.ask('s', 'NOW', 'next', { from: 'x' })), 'next', 'as on a store that holds nothing back')

    // An asker that goes while outputs leave is told to the kernel after them, and its name is kept from when it went
    const late = manual(true)
    const during = []
    let goes
    const k = host({
      kernel,
      store: late.store,
      clock,
      watch: {
        ended: (to) => {
          if (to !== 'after' || during.length > 0) return
          // Its answer has left, with one after it, and the kernel is still to be told its asker went
          during.push(refusal(() => k.ask('s', 'NOW', 'during', { from: 'x' })))
        },
      },
    })
    k.start('s', echo)
    late.flush()
    k.subscribe(() => goes?.())
    k.ask('s', 'NOW', 'earlier', { from: 'earlier' })
    const went = k.ask('s', 'NOW', 'went', { from: 'x' })
    k.ask('s', 'NOW', 'after', { from: 'after' })
    goes = () => (went.gone(), (goes = undefined))
    late.flush()
    equal([await value(went), during], ['gone', [held]], 'so an ask under it is refused though its answer has left')
    const next = k.ask('s', 'NOW', 'next', { from: 'x' })
    late.flush()
    equal(await value(next), 'next', 'and once the kernel was told, the name is given again and ends with its own')
    // What is handed in as an input is held to the names as an ask is
    const holder = k.ask('s', 'WAIT', undefined, { from: 'h' })
    equal(
      refusal(() => k.input({ kind: 'ask', to: 's', name: 'NOW', args: 'raw', from: 'h' })),
      'h has an ask, and a name is one ask’s until its answer can no longer leave'.replace('’', "'"),
      'an ask handed in under a name that has one is refused',
    )
    k.input({ kind: 'asker-gone', from: 'h' })
    equal(await value(holder), 'gone', 'and an asker said to have gone has its ask end as gone, whoever said it')
    late.flush()
    // One closed before the kernel was told keeps no name
    const last = k.ask('s', 'NOW', 'last', { from: 'x' })
    goes = () => (k.close(), last.gone(), (goes = undefined))
    late.flush()
    equal(
      [await value(last), await value(k.ask('s', 'NOW', 'closed', { from: 'x' }))],
      ['gone', 'unconfirmed'],
      'a system closed as an asker went ends an ask under its name as it ends any',
    )

    // Inputs handed in while outputs leave wait their turn, and are held to the names from when they are handed in
    let turn
    g.subscribe(() => turn?.())
    const got = {}
    turn = () => {
      turn = undefined
      // An asker said to have gone under a name nothing asked under gives up no ask made after it
      g.input({ kind: 'asker-gone', from: 'm' })
      got.mine = g.ask('s', 'NOW', 'mine', { from: 'm' })
      g.input({ kind: 'ask', to: 's', name: 'NOW', args: 'raw', from: 'r' })
      got.second = refusal(() => g.input({ kind: 'ask', to: 's', name: 'NOW', args: 'again', from: 'r' }))
      got.asked = refusal(() => g.ask('s', 'NOW', 'asked', { from: 'r' }))
    }
    await value(g.ask('s', 'NOW', 'turn'))
    const taken = 'r has an ask, and a name is one ask’s until its answer can no longer leave'.replace('’', "'")
    equal(
      [await value(got.mine), got.second, got.asked],
      ['mine', taken, 'r has an ask open, and a name is one open ask’s'.replace('’', "'")],
      'an ask ends with its own answer, and a name an input claimed is refused to a second input and to an ask',
    )

    // A system closed while a name is kept ends the ask that is open
    h.ask('s', 'WAIT', undefined, { from: 'y' }).gone()
    const open = h.ask('s', 'NOW', 'open', { from: 'z' })
    h.close('the check closed it')
    equal(await value(open), 'unconfirmed', 'as its close ends any')
    g.close()
  })

  test(`${name}: work that was dropped asks no peer, and an ask given up as it is made is given up once it can be`, async () => {
    const store = {
      watermark: false,
      unit: (run) => run(),
      committed: () => 0,
      durable: () => 0,
      watch: () => () => {},
    }
    const clock = { now: () => 0, after: () => () => {} }
    const tick = () => new Promise((resolve) => setImmediate(resolve))
    const asked = []
    const went = []
    const ends = []
    let closes
    const h = host({
      kernel,
      store,
      clock,
      outside: {
        ask: (_peer, name) => {
          asked.push(name)
          // The system is closed by what is asked, before the host has a way to say the asker has gone
          closes?.()
          return () => void went.push(name)
        },
      },
    })
    let dropped
    h.start(
      's',
      define({
        answers: {
          LATE: {
            work: async (_input, { ask, signal }) => {
              await new Promise((resolve) => (dropped = () => signal.aborted && resolve()))
              ends.push(await ask({ peer: 'far' }, 'LATE', undefined))
            },
            done: () => 'never',
          },
          CLOSED: {
            work: async (_input, { ask }) => {
              // Once it has waited it asks outside any step, so what closes the system as it is asked closes it then
              await Promise.resolve()
              ends.push(await ask({ peer: 'far' }, 'CLOSED', undefined))
            },
            done: () => 'never',
          },
        },
      }),
    )
    const asking = h.ask('s', 'LATE')
    await tick()
    asking.gone()
    await tick()
    dropped()
    await tick()
    equal([asked, ends.map((end) => end.failure?.kind)], [[], ['abandoned']], 'work that was dropped asks nobody')
    closes = () => h.close('closed')
    void h.ask('s', 'CLOSED')
    await tick()
    await tick()
    equal([asked, went], [['CLOSED'], ['CLOSED']], 'an ask given up while it was being made is given up, once')
    equal(ends[1]?.failure?.kind, 'unconfirmed', 'and ends as its system did')
    // What listens to a signal runs once its work is no longer live, and work that has ended has no signal left
    const heard = []
    const fired = []
    const lone = []
    let waits
    const listens = host({ kernel, store, clock, outside: { ask: (_peer, name) => (heard.push(name), () => {}) } })
    listens.start(
      's',
      define({
        holds: {
          kept: {
            acquire: (_input, { signal }) => void signal.addEventListener('abort', () => fired.push('hold')),
            release: () => {},
          },
        },
        answers: {
          HANG: {
            work: (_input, { ask, signal }) => {
              signal.addEventListener(
                'abort',
                () => void ask({ peer: 'far' }, 'CANCEL', undefined).then((end) => lone.push(end)),
              )
              return new Promise(() => {})
            },
            done: () => 'never',
          },
          QUICK: {
            work: (n, { signal }) => (signal.addEventListener('abort', () => fired.push(n)), n),
            done: (outcome) => outcome.value,
          },
          WAITS: {
            work: async (_input, { ask }) => {
              await new Promise((resolve) => (waits = resolve))
              lone.push(await ask({ peer: 'far' }, 'AFTER', undefined))
            },
            done: () => 'never',
          },
        },
      }),
    )
    const hangs = listens.ask('s', 'HANG')
    equal((await listens.ask('s', 'QUICK', 1).outcome).value, 1)
    await tick()
    hangs.gone()
    await tick()
    equal([heard, lone.map((end) => end.failure?.kind)], [[], ['abandoned']], 'a listener of dropped work asks nobody')
    void listens.ask('s', 'WAITS')
    await tick()
    listens.close('closed')
    equal(fired, [], 'and work that ended and what was acquired are told nothing as their system closes')
    waits()
    await tick()
    equal(
      [heard, lone[1]?.failure?.kind],
      [[], 'unconfirmed'],
      'work that asks once its system has closed ends as it did',
    )
    // A host given no way to ask a peer
    const alone = host({ kernel, store, clock })
    const said = []
    alone.start(
      's',
      define({
        answers: {
          FAR: { work: (_input, { ask }) => ask({ peer: 'far' }, 'GET', undefined), done: (outcome) => outcome.value },
        },
      }),
    )
    said.push(await alone.ask('s', 'FAR').outcome)
    equal(said[0].value?.failure?.kind, 'unavailable', 'has no peer that answers: one that is asked is unavailable')
  })

  // holds: work.asks-a-peer
  test(`${name}: what work asks of a peer ends once, and is given up once where the peer had not answered`, async (t) => {
    const tally = { answered: 0, gaveUp: 0, late: 0 }
    const orders = await everyOrder((schedule) => {
      const s = sim(schedule)
      const asked = []
      const went = []
      const ends = []
      // What the peer answered, once it had been asked: each answer is the count of them
      const said = []
      let told
      const h = host({
        kernel,
        store: s.store,
        clock: s.clock,
        calls: s.calls,
        name: 'here',
        outside: {
          ask: (peer, name, args, done, tie) => {
            asked.push([peer, name, args, tie])
            told = done
            return () => void went.push(name)
          },
        },
      })
      h.start(
        's',
        define({
          answers: {
            FAR: {
              work: async (_input, { ask }) => {
                const end = await ask({ peer: 'far' }, 'GET', 1)
                ends.push(end)
                return end
              },
              done: (outcome) => outcome.ok && outcome.value,
            },
          },
        }),
      )
      const asking = h.ask('s', 'FAR')
      schedule.does(
        'peer',
        ['answers', () => told?.({ ok: true, value: said.push('far') })],
        ['answers again', () => told?.({ ok: true, value: said.push('twice') })],
      )
      schedule.does('asker', ['goes', () => asking.gone()])
      schedule.does('system', ['closes', () => h.close('closed')])
      return async () => {
        await asking.outcome
        await h.settled()
        await new Promise((resolve) => setImmediate(resolve))
        ok(asked.length <= 1 && ends.length <= 1 && went.length <= 1, 'it is asked, ends and is given up at most once')
        if (asked.length === 0) {
          tally.late += 1
          equal(went, [], 'what was never asked is never given up')
          return
        }
        const [[peer, name, args, tie]] = asked
        equal([peer, name, args], ['far', 'GET', 1], 'the peer is asked by its name, with the ask and its arguments')
        equal(
          [tie.system, typeof tie.step, Object.isFrozen(tie)],
          ['here', 'number', true],
          'and the step that launched',
        )
        equal(ends.length, 1, 'the ask has ended, whoever ended it')
        if (ends[0].ok) {
          tally.answered += 1
          equal([ends[0].value, went], [1, []], 'by the peer’s first answer, and it is not given up')
        } else {
          tally.gaveUp += 1
          equal(went, ['GET'], 'or it is given up, once, and no answer after is heard')
        }
      }
    })
    ok(
      tally.answered > 0 && tally.gaveUp > 0,
      `the peer answered in ${tally.answered} orders, and was left in ${tally.gaveUp}`,
    )
    t.diagnostic(`${orders} orders, ${tally.late} in which the work never asked`)
  })

  test(`${name}: an asker that has gone, of a system that goes on, aborts the work of its ask`, async (t) => {
    let went = 0
    const orders = await everyOrder((schedule) => {
      const s = sim(schedule)
      const h = host({ kernel, store: s.store, clock: s.clock, calls: s.calls })
      const signals = []
      h.start(
        's',
        define({ answers: { SLOW: { work: (_input, { signal }) => void signals.push(signal), done: () => 'done' } } }),
      )
      const asking = h.ask('s', 'SLOW')
      schedule.does('asker', ['goes', () => asking.gone()])
      return async () => {
        const outcome = await asking.outcome
        await h.settled()
        ok(!h.closed(), 'the system goes on')
        if (outcome.ok) return
        equal(outcome.failure.kind, 'gone', 'the ask ends as one whose asker went')
        for (const [id] of s.works) ok(h.signal(id) === undefined || h.signal(id).aborted, 'its work is told to stop')
        if (signals.some((signal) => signal.aborted)) went += 1
      }
    })
    ok(orders > 1 && went > 0, `it ran ${orders} orders, and in ${went} the work had begun and was told to stop`)
    t.diagnostic(`${orders} orders`)
  })

  for (const drops of ['the system closes', 'its asker goes']) {
    // holds: work.dropped-is-awaited
    test(`${name}: work still running when ${drops} keeps its aborted signal until it lands`, async () => {
      const running = []
      const calls = (_what, id, job, landed) => {
        running.push({ id, landed })
        void job()
      }
      const store = {
        watermark: false,
        unit: (run) => run(),
        committed: () => 0,
        durable: () => 0,
        watch: () => () => {},
      }
      const h = host({ kernel, store, clock: { now: () => 0, after: () => () => {} }, calls })
      h.start('s', define({ answers: { SLOW: { work: () => new Promise(() => {}), done: () => 'done' } } }))
      const asking = h.ask('s', 'SLOW')
      const turns = async () => {
        for (let turn = 0; turn < 4; turn += 1) await new Promise((next) => setImmediate(next))
      }
      await turns()
      equal(running.length, 1, 'the work was launched')
      const [{ id, landed }] = running
      ok(h.signal(id) !== undefined && !h.signal(id).aborted, 'its signal is live while it runs')
      if (drops === 'the system closes') h.close('it was stopped')
      else asking.gone()
      await turns()
      ok(h.signal(id)?.aborted === true, 'dropping it aborts its signal, which it keeps since it has not ended')
      landed({ ok: true, value: 1 })
      await turns()
      equal(h.signal(id), undefined, 'and once it lands it has none')
      equal((await asking.outcome).ok, false, 'what it gave after it was dropped answers nothing')
    })
  }

  for (const drops of ['the system closes', 'its asker goes']) {
    // holds: work.reports-a-defect
    test(`${name}: work that has been dropped when ${drops} still reports what its outcome cannot carry`, async () => {
      const defects = []
      const store = {
        watermark: false,
        unit: (run) => run(),
        committed: () => 0,
        durable: () => 0,
        watch: () => () => {},
      }
      const h = host({
        kernel,
        store,
        clock: { now: () => 0, after: () => () => {} },
        outside: { defect: (defect) => void defects.push(defect) },
      })
      h.start(
        's',
        define({
          answers: {
            SLOW: {
              work: (_input, { signal, defect }) => {
                defect(new Error('half done'))
                signal.addEventListener('abort', () => defect(new Error('could not unlock')))
                return new Promise(() => {})
              },
              done: () => 'done',
            },
          },
        }),
      )
      const asking = h.ask('s', 'SLOW')
      const turns = async () => {
        for (let turn = 0; turn < 4; turn += 1) await new Promise((next) => setImmediate(next))
      }
      await turns()
      equal(
        defects.map(({ message, ref }) => [ref, message]),
        [['s', 'the work of s failed outside its outcome: half done']],
        'work that runs reports one as a defect of its state',
      )
      if (drops === 'the system closes') h.close('it was stopped')
      else asking.gone()
      await turns()
      equal(
        defects.map(({ message, ref }) => [ref, message]),
        [
          ['s', 'the work of s failed outside its outcome: half done'],
          ['s', 'the work of s failed outside its outcome: could not unlock'],
        ],
        'and once it is dropped, what it reports still reaches the host as a defect of its state',
      )
      ok(
        defects.every((defect) => defect.error instanceof Error),
        'with what it threw',
      )
    })
  }

  // holds: reconcile.follows-data
  test(`${name}: rows a view hands as it is followed reach the state, and one they end is stopped`, async (t) => {
    const orders = await everyOrder((schedule) => {
      const s = sim(schedule)
      const got = []
      const stops = []
      let later
      const h = host({
        kernel,
        store: s.store,
        clock: s.clock,
        calls: s.calls,
        outside: {
          view: (feature, _view, _args, rows) => {
            rows([`${feature} now`])
            later = () => rows([`${feature} later`])
            return () => void stops.push(feature)
          },
        },
      })
      const follows = (feature, updated) => define({ follows: { rows: { feature, view: 'v', updated } } })
      h.start(
        'e',
        define({
          initial: 'in',
          states: {
            in: { follows: { rows: { feature: 'ended', view: 'v', updated: () => ({ at: 'out' }) } } },
            out: {},
          },
        }),
      )
      equal(stops, ['ended'], 'a view whose first rows end it is stopped, though it had not yet said how')
      stops.length = 0
      h.start(
        's',
        follows('kept', (rows) => void got.push(...rows)),
      )
      schedule.does('view', ['has more', () => later()])
      return async () => {
        await h.settled()
        equal(got, ['kept now', 'kept later'], 'what it was handed as it followed, and what it was handed after')
        equal(stops, [], 'and it is followed still')
        await h.stop()
        equal(stops, ['kept'], 'until its state stops, when it is stopped once')
      }
    })
    ok(orders >= 1, `it ran ${orders} order`)
    t.diagnostic(`${orders} orders`)
  })
}

/**
 * Two asks, each delivered as a client of its own, and an event delivered as none, on a store that confirms late.
 * Each handler says what it was run inside. The second asker goes once it has asked, so its work's settling is
 * all that is left of it.
 */
const delivering = (kernel, schedule) => {
  const s = sim(schedule, { watermark: true })
  let inside
  const read = []
  const h = host({
    kernel,
    store: s.store,
    clock: s.clock,
    calls: s.calls,
    deliver: (delivery, run) => {
      const was = inside
      inside = delivery
      try {
        return run()
      } finally {
        inside = was
      }
    },
  })
  h.start(
    's',
    define({
      on: { PUT: () => void read.push(['put', inside]) },
      answers: {
        SAVE: {
          prepare: (args) => (read.push([`prepare ${args}`, inside]), args === 'one' && s.store.put(args, 1), args),
          work: (input) => input,
          done: (outcome, { args }) => (read.push([`done ${args}`, inside]), outcome.ok && outcome.value),
        },
      },
    }),
  )
  const asks = {}
  schedule.does('one', ['asks', () => (asks.one = h.ask('s', 'SAVE', 'one', { delivery: 'client one' }))])
  schedule.does(
    'two',
    ['asks', () => (asks.two = h.ask('s', 'SAVE', 'two', { delivery: 'client two' }))],
    ['goes', () => asks.two.gone()],
  )
  schedule.does('user', ['puts', () => h.send('s', { type: 'PUT' })])
  return async () => {
    const outcomes = await Promise.all([asks.one.outcome, asks.two.outcome])
    await h.settled()
    return { read, outcomes, inside }
  }
}

for (const [name, kernel] of kernels) {
  // holds: host.delivery-wraps-its-steps
  test(`${name}: an answer reads the delivery of its ask as it prepares and as its work is done, and nothing else does`, async (t) => {
    const orders = await everyOrder((schedule) => {
      const rest = delivering(kernel, schedule)
      return async () => {
        const { read, outcomes, inside } = await rest()
        const wanted = { put: undefined, 'prepare one': 'client one', 'done one': 'client one' }
        wanted['prepare two'] = 'client two'
        wanted['done two'] = 'client two'
        equal(
          [...read].sort(([a], [b]) => (a < b ? -1 : 1)),
          Object.entries(wanted).sort(([a], [b]) => (a < b ? -1 : 1)),
          'each ran once, inside the delivery of its ask, and the event inside none',
        )
        equal(outcomes[0], { ok: true, value: 'one' }, 'the ask that stayed is answered')
        equal(inside, undefined, 'and nothing is left inside a delivery')
      }
    })
    ok(orders > 1, `it ran ${orders} order`)
    t.diagnostic(`${orders} orders`)
  })

  test(`${name}: a step is taken once, whatever the deliver it is run inside does with it`, () => {
    for (const how of ['runs it', 'throws first', 'throws after', 'runs it twice', 'never runs it', 'keeps it']) {
      let kept
      const h = host({
        kernel,
        store: { watermark: false, unit: (run) => run(), committed: () => 0, durable: () => 0, watch: () => () => {} },
        clock: { now: () => 0, after: () => () => {} },
        deliver: (_delivery, run) => {
          if (how === 'throws first') throw new Error('first')
          if (how === 'never runs it') return undefined
          if (how === 'keeps it') return void (kept = run)
          const gave = run()
          if (how === 'runs it twice') run()
          if (how === 'throws after') throw new Error('after')
          return gave
        },
      })
      let ran = 0
      h.start(
        's',
        define({
          data: { n: 0 },
          answers: { BUMP: (_args, { data }) => answered(++ran, { data: { n: data.n + 1 } }) },
        }),
      )
      const asking = h.ask('s', 'BUMP', undefined, { delivery: 'client' })
      kept?.()
      equal([ran, h.read('s')?.data.n], [1, 1], `${how}: the step was taken once`)
      equal(h.faults.length, how.startsWith('throws') ? 1 : 0, `${how}: and a throw is a fault`)
      void asking
    }
  })
}

/** A host on a store that commits as it returns, whose `deliver` keeps what each handler was run inside. */
const delivered = (kernel) => {
  let inside
  const read = []
  const h = host({
    kernel,
    store: { watermark: false, unit: (run) => run(), committed: () => 0, durable: () => 0, watch: () => () => {} },
    clock: { now: () => 0, after: () => () => {} },
    deliver: (delivery, run) => {
      const was = inside
      inside = delivery
      try {
        return run()
      } finally {
        inside = was
      }
    },
  })
  return { h, read, said: (what) => read.push([what, inside]) }
}

for (const [name, kernel] of kernels) {
  // holds: host.delivery-wraps-its-steps
  test(`${name}: a kept ask prepares inside what released it, and its work is done inside its own delivery`, async () => {
    const { h, read, said } = delivered(kernel)
    h.start(
      's',
      define({
        initial: 'waiting',
        on: { OPEN: () => ({ at: 'open' }) },
        answers: {
          SAVE: {
            prepare: (args) => (said(`prepare ${args}`), args),
            work: (input) => input,
            done: (outcome, { args }) => (said(`done ${args}`), outcome.ok && outcome.value),
          },
        },
        states: { open: {}, waiting: { postpones: ['SAVE'] } },
      }),
    )
    const kept = h.ask('s', 'SAVE', 'kept', { delivery: 'client kept' })
    equal(read, [], 'a kept ask is not prepared')
    await h.send('s', { type: 'OPEN' })
    equal(await kept.outcome, { ok: true, value: 'kept' })
    equal(
      read,
      [
        ['prepare kept', undefined],
        ['done kept', 'client kept'],
      ],
      'it is prepared in the step the event began, delivered as nothing, and done inside its own delivery',
    )
  })

  // holds: host.delivery-wraps-its-steps
  test(`${name}: a call an answer makes is made inside its ask's delivery, and settles inside none`, async () => {
    const { h, read, said } = delivered(kernel)
    let land
    h.start(
      's',
      define({
        calls: {
          save: {
            kind: 'single',
            args: (input) => (said(`args ${input}`), input),
            work: (input) => new Promise((resolve) => (land = () => resolve(input))),
            done: (outcome) => void said(`call done ${outcome.ok && outcome.value}`),
          },
        },
        answers: { SAVE: (args, { call }) => (said(`answer ${args}`), call('save', args), args) },
      }),
    )
    equal(await h.ask('s', 'SAVE', 'one', { delivery: 'client' }).outcome, { ok: true, value: 'one' })
    land?.()
    await h.settled()
    equal(
      read,
      [
        ['answer one', 'client'],
        ['args one', 'client'],
        ['call done one', undefined],
      ],
      'its args are read in the step the ask began, and its work, which answers nothing, settles in no delivery',
    )
  })

  // holds: host.delivery-wraps-its-steps
  test(`${name}: a name asked under again is delivered as what it is asked with now`, async () => {
    const { h, read, said } = delivered(kernel)
    let land
    h.start(
      's',
      define({
        answers: {
          SAVE: {
            prepare: (args) => (said(`prepare ${args}`), args),
            work: (input) => (input === 'held' ? new Promise((resolve) => (land = resolve)) : input),
            done: (outcome, { args }) => (said(`done ${args}`), outcome.ok && outcome.value),
          },
        },
      }),
    )
    equal(await h.ask('s', 'SAVE', 'answered', { from: 'x', delivery: 'first' }).outcome, {
      ok: true,
      value: 'answered',
    })
    equal(await h.ask('s', 'SAVE', 'again', { from: 'x' }).outcome, { ok: true, value: 'again' })
    const held = h.ask('s', 'SAVE', 'held', { from: 'y', delivery: 'gone' })
    held.gone()
    equal((await held.outcome).failure?.kind, 'gone')
    land?.('late')
    await h.settled()
    equal(await h.ask('s', 'SAVE', 'after', { from: 'y' }).outcome, { ok: true, value: 'after' })
    equal(
      read.filter(([what]) => !what.endsWith('held')),
      [
        ['prepare answered', 'first'],
        ['done answered', 'first'],
        ['prepare again', undefined],
        ['done again', undefined],
        ['prepare after', undefined],
        ['done after', undefined],
      ],
      'an ask that ended, answered or given up, leaves its delivery to no later ask under its name',
    )
  })
}

/**
 * A state whose own work, and the work of an answer, each report twice as they begin and once more later, with a
 * frame a lane of its own. What is reported, every input of progress the host takes, whether it was taken in a
 * frame, and what the state and the asker were handed, are kept.
 */
const framing = (kernel, schedule, framed) => {
  const s = sim(schedule)
  const reported = { run: [], save: [] }
  const inputs = []
  /** The frame being run, counted from 1, and 0 outside one. */
  let inFrame = 0
  let frames = 0
  /** Whether a frame has been asked for and has not come, and how often one was asked for while another was. */
  let coming = false
  let again = 0
  const took = []
  const asked = []
  const h = host({
    kernel,
    store: s.store,
    clock: s.clock,
    calls: s.calls,
    ...(framed
      ? {
          frame: (run) => {
            if (coming) again += 1
            coming = true
            schedule.later({ label: 'frame' }, () => {
              coming = false
              inFrame = ++frames
              try {
                run()
              } finally {
                inFrame = 0
              }
            })
          },
        }
      : {}),
    watch: { stepped: ({ input }) => void inputs.push({ input, inFrame }) },
  })
  const work =
    (which) =>
    (input, { progress }) =>
      new Promise((resolve) => {
        const say = (update) => (reported[which].push(update), progress(update))
        say(`${which} a`)
        say(`${which} b`)
        schedule.later({ label: `${which} more` }, () => {
          say(`${which} c`)
          resolve(input)
        })
      })
  h.start(
    's',
    define({
      run: {
        work: work('run'),
        progress: (update) => void took.push(update),
        done: () => void took.push('run done'),
      },
      answers: { SAVE: { work: work('save'), done: (outcome) => outcome.ok && outcome.value } },
    }),
  )
  const asking = h.ask('s', 'SAVE', 'saved', { progress: (updates) => void asked.push(updates) })
  return async () => {
    const outcome = await asking.outcome
    await h.settled()
    return { reported, inputs, took, asked, outcome, again }
  }
}

for (const [name, kernel] of kernels) {
  // holds: host.progress-once-a-frame
  test(`${name}: what work reports within a frame is one input, and what it reported before it settled comes first`, async (t) => {
    let batched = 0
    let later = 0
    const orders = await everyOrder((schedule) => {
      const rest = framing(kernel, schedule, true)
      return async () => {
        const { reported, inputs, took, asked, outcome, again } = await rest()
        equal(outcome, { ok: true, value: 'saved' }, 'the ask is answered')
        equal(again, 0, 'a frame is asked for once until it comes')
        equal(took, [...reported.run, 'run done'], 'the state took every update, in order, before its done')
        equal(asked.flat(), reported.save, 'and the asker was handed every update, in order')
        const progress = inputs.filter(({ input }) => input.kind === 'progress')
        const saves = progress.filter(({ input }) => input.updates[0].startsWith('save'))
        equal(
          asked,
          saves.map(({ input }) => input.updates),
          'the asker is handed each batch as it was one input',
        )
        for (const [at, { input, inFrame }] of inputs.entries()) {
          if (input.kind !== 'progress') continue
          ok(input.updates.length > 0, 'an input of progress hands over something')
          if (inFrame) continue
          // Taken outside a frame, it is what the work reported before it settled, and its settling is next
          const next = inputs[at + 1]?.input
          ok(
            next?.kind === 'settled' && next.work === input.work,
            'progress outside a frame is handed over as it settles',
          )
        }
        // In one frame each piece of work is one input
        const frames = new Map()
        for (const { input, inFrame } of progress) {
          if (inFrame > 0) frames.set(inFrame, [...(frames.get(inFrame) ?? []), input.work])
        }
        for (const works of frames.values()) {
          equal(works.length, new Set(works).size, 'a frame hands over one input a piece of work')
        }
        if (progress.some(({ input }) => input.updates.length > 1)) batched += 1
        if (progress.some(({ input, inFrame }) => inFrame > 1 && input.updates.some((u) => u.endsWith(' c'))))
          later += 1
      }
    })
    ok(orders > 1, `it ran ${orders} order`)
    ok(batched > 0, 'in no order was more than one update handed over as one input')
    ok(later > 0, 'in no order was what was reported after a frame handed over at a frame after it')
    t.diagnostic(`${orders} orders, ${batched} in which updates were gathered`)
  })

  // holds: host.progress-once-a-frame
  test(`${name}: what work reports once it is no longer running is handed over to nobody, frame or not`, async () => {
    for (const framed of [false, true]) {
      const frames = []
      const inputs = []
      let report
      const h = host({
        kernel,
        store: { watermark: false, unit: (run) => run(), committed: () => 0, durable: () => 0, watch: () => () => {} },
        clock: { now: () => 0, after: () => () => {} },
        ...(framed ? { frame: (run) => void frames.push(run) } : {}),
        watch: { stepped: ({ input }) => void inputs.push(input.kind) },
      })
      h.start(
        's',
        define({
          initial: 'busy',
          on: { STOP: () => ({ at: 'idle' }) },
          states: {
            busy: {
              run: {
                work: (_input, { progress }) => ((report = progress), new Promise(() => {})),
                progress: () => {},
              },
            },
            idle: {},
          },
        }),
      )
      report('before')
      for (const run of frames.splice(0)) run()
      report('gathered')
      await h.send('s', { type: 'STOP' })
      report('after')
      for (const run of frames.splice(0)) run()
      equal(
        inputs.filter((kind) => kind === 'progress').length,
        framed ? 1 : 2,
        framed
          ? 'with a frame, what came before the frame is handed over, and what was gathered for one is dropped with it'
          : 'without one, what it reported while it ran is handed over, and nothing after',
      )
    }
  })

  // holds: host.progress-once-a-frame
  test(`${name}: what work reports when a frame cannot be asked for is handed over at once`, () => {
    const inputs = []
    let report
    const h = host({
      kernel,
      store: { watermark: false, unit: (run) => run(), committed: () => 0, durable: () => 0, watch: () => () => {} },
      clock: { now: () => 0, after: () => () => {} },
      frame: () => {
        throw new Error('no frame')
      },
      watch: { stepped: ({ input }) => input.kind === 'progress' && void inputs.push(input.updates) },
    })
    h.start('s', define({ run: { work: (_input, { progress }) => ((report = progress), new Promise(() => {})) } }))
    report('a')
    report('b')
    equal(inputs, [['a'], ['b']], 'each is handed over as it is reported')
    equal(h.faults.length, 2, 'and each frame that could not be asked for is a fault')
  })

  test(`${name}: with no frame each update is an input of its own`, async () => {
    await everyOrder((schedule) => {
      const rest = framing(kernel, schedule, false)
      return async () => {
        const { reported, inputs, took } = await rest()
        const progress = inputs.filter(({ input }) => input.kind === 'progress').map(({ input }) => input.updates)
        equal(progress.flat().sort(), [...reported.run, ...reported.save].sort(), 'every update is handed over')
        ok(
          progress.every((updates) => updates.length === 1),
          'each as an input of its own',
        )
        equal(took, [...reported.run, 'run done'])
      }
    })
  })
}

for (const [name, kernel] of kernels) {
  // holds: host.send-settles-when-its-step-left
  test(`${name}: what is sent settles once the step it began has left, or will never leave`, async () => {
    const kinds = new Set()
    for (const loses of [undefined, 1]) {
      await everyOrder((schedule) => {
        const s = sim(schedule, { watermark: true, ...(loses === undefined ? {} : { loses }) })
        const h = host({ kernel, store: s.store, clock: s.clock, calls: s.calls })
        h.start(
          's',
          define({
            data: { n: 0 },
            on: { PUT: (_event, { data }) => (s.store.put('n', data.n + 1), { data: { n: data.n + 1 } }) },
          }),
        )
        const seen = []
        const sends = []
        const sent = (event) =>
          sends.push(
            h.send('s', { type: event }).then(() => seen.push([event, h.closed() ? 'closed' : h.read('s')?.data.n])),
          )
        schedule.does('user', ['puts', () => sent('PUT')], ['sends what nothing takes', () => sent('NOPE')])
        return async () => {
          await Promise.all(sends)
          const put = seen.find(([event]) => event === 'PUT')
          ok(put !== undefined, 'what was sent settled')
          if (put[1] === 'closed') kinds.add('dropped')
          else {
            equal(put[1], 1, 'once the step it began had left, so a reader is shown it')
            kinds.add('left')
          }
          equal(seen.length, 2, 'and so did what began no step')
        }
      })
    }
    equal(
      [...kinds].sort(),
      ['dropped', 'left'],
      'a step that left and a step that was dropped each settled what began it',
    )
  })

  test(`${name}: a host says it closed, once, with why, and at once to whoever asks after`, async () => {
    const s = sim({ later: () => {}, clock: { now: () => 0, after: () => () => {} } })
    const h = host({ kernel, store: s.store, clock: s.clock })
    const told = []
    h.onClose((why) => told.push(['first', why]))
    const stop = h.onClose((why) => told.push(['taken back', why]))
    stop()
    h.close('it was closed')
    h.close('again')
    h.onClose((why) => told.push(['after', why]))
    equal(told, [
      ['first', 'it was closed'],
      ['after', 'it was closed'],
    ])
    equal(await h.send('s', { type: 'PUT' }), undefined, 'and what is sent to it settles')
  })
}

for (const [name, kernel] of kernels) {
  // holds: handler.called-unbound
  test(`${name}: the host calls work, what acquires and what releases unbound, in every order`, async (t) => {
    const called = new Set()
    const orders = await everyOrder((schedule) => {
      const s = sim(schedule)
      const seen = {}
      const see = (what, gives) =>
        function () {
          seen[what] = seen[what] === 'bound' || this !== undefined ? 'bound' : 'unbound'
          return gives
        }
      const h = host({ kernel, store: s.store, clock: s.clock, calls: s.calls })
      const held = { h: { acquire: see('acquire', 1), release: see('release', undefined) } }
      // What is held is given back when the state holding it is left, or when the gate closes while it is held
      const state = define({
        run: { work: see('work', 1) },
        initial: 'open',
        states: { open: { holds: held, on: { LEAVE: () => ({ at: 'left' }) } }, left: {} },
      })
      h.start('s', state)
      schedule.does('user', ['leaves', () => h.send('s', { type: 'LEAVE' })])
      schedule.does('system', ['stops', () => h.close('it was stopped')])
      return async () => {
        for (const [what, how] of Object.entries(seen)) {
          called.add(what)
          equal(how, 'unbound', `${what} is called unbound`)
        }
      }
    })
    equal([...called].sort(), ['acquire', 'release', 'work'], 'each is called in some order')
    t.diagnostic(`${orders} orders`)
  })
}

for (const [name, kernel] of kernels) {
  test(`${name}: the host tells what a step changed that runs as it takes the step, and stops what it is given back`, async () => {
    let commit = 0
    const store = {
      watermark: false,
      unit: (run) => ((commit += 1), run()),
      committed: () => commit,
      durable: () => commit,
      watch: () => () => {},
    }
    const told = []
    const h = host({
      kernel,
      store,
      clock: { now: () => 0, after: () => () => {} },
      outside: { runs: (refs) => (told.push([...refs].sort()), refs.includes('s/kid/c') ? ['s'] : undefined) },
    })
    const kid = define({ data: { n: 0 }, on: { INC: (_e, { data }) => ({ data: { n: data.n + 1 } }) } })
    const state = define({
      data: { keys: ['a', 'b'], n: 0 },
      starts: { kid: { from: ['keys'], each: (data) => data.keys, state: kid } },
      on: { KEYS: (event) => ({ data: { keys: event.keys } }), PUT: (_e, { data }) => ({ data: { n: data.n + 1 } }) },
    })
    h.start('s', state)
    h.send('s', { type: 'PUT' })
    h.send('s/kid/a', { type: 'INC' })
    h.send('s', { type: 'KEYS', keys: ['a'] })
    h.send('s', { type: 'KEYS', keys: ['a', 'c'] })
    await h.settled()
    equal(
      told,
      [['s', 's/kid/a', 's/kid/b'], ['s'], ['s/kid/a'], ['s'], ['s', 's/kid/c']],
      'what began, what changed, and nothing that stopped',
    )
    equal(h.read('s'), undefined, 'and what it gave back was stopped')
    h.close('done')
  })

  // holds: step.replays-on-conflict
  test(`${name}: a step whose commit conflicts replays from the same configuration and input with nothing observed of refused runs`, async (t) => {
    const orders = await everyOrder((schedule) => {
      const s = sim(schedule, { watermark: true })
      const CONFLICT = new Error('WRITE_CONFLICT')
      let conflictsLeft = 2
      let handlerRuns = 0
      let launched = 0
      const told = []
      const defects = []
      const timestamps = []
      let externalRow = 10
      const store = {
        ...s.store,
        isConflict: (error) => error === CONFLICT,
        step: (run) => {
          const prevV = s.store.get('v')
          try {
            const result = run()
            if (conflictsLeft > 0 && s.store.get('v') !== prevV) {
              conflictsLeft -= 1
              externalRow += 5
              s.store.put('v', prevV)
              throw CONFLICT
            }
            return result
          } catch (error) {
            s.store.put('v', prevV)
            throw error
          }
        },
      }
      const h = host({
        kernel,
        store,
        clock: s.clock,
        calls: s.calls,
        outside: {
          peer: (peer, event) => void told.push([peer, event.type, event.v]),
          defect: (d) => void defects.push(d.message),
        },
      })
      h.start(
        's',
        define({
          data: { n: 0 },
          answers: {
            SAVE: (_args, { data, tell, now }) => {
              handlerRuns += 1
              timestamps.push(now)
              const v = externalRow + data.n + 1
              s.store.put('v', v)
              tell({ peer: 'window' }, { type: 'SAVED', v })
              return answered(v, { data: { n: data.n + 1 } })
            },
            WORK: {
              prepare: (args, { data }) => {
                s.store.put('v', args)
                return { next: data.n + args }
              },
              work: (input) => ((launched += 1), input.next),
              done: (outcome) => (outcome.ok ? outcome.value : -1),
            },
          },
        }),
      )
      let saved
      let worked
      schedule.does(
        'user',
        ['saves', () => void h.ask('s', 'SAVE', undefined).outcome.then((o) => (saved = o))],
        ['works', () => void h.ask('s', 'WORK', 3).outcome.then((o) => (worked = o))],
      )
      return async () => {
        await h.settled()
        equal(defects, [], 'replayed conflicts report no defect')
        equal(handlerRuns, 3, 'handler ran once per refused attempt plus the succeeding commit')
        equal(new Set(timestamps).size, 1, 'every replay receives the exact same input timestamp')
        equal(saved, { ok: true, value: 21 }, 'the succeeding replay sees the fresh external row (20 + 1)')
        equal(worked, { ok: true, value: 4 }, 'subsequent work ask sees committed state')
        equal(launched, 1, 'work launches exactly once')
        equal(told, [['window', 'SAVED', 21]], 'peer hears only the committed run, never the refused runs')
        equal(h.read('s')?.data.n, 1, 'state advanced once')
      }
    })
    ok(orders > 1, `it ran ${orders} orders`)
    t.diagnostic(`${orders} orders`)
  })

  // holds: step.replays-on-conflict
  test(`${name}: step-level transaction rolls back multi-handler conflicts atomically, preserves gate order on exhaustion, and handles fatal store throws cleanly`, async () => {
    const CONFLICT = new Error('WRITE_CONFLICT')
    let mode = 'multi-handler-conflict'
    let rollbacks = 0
    let commit = 0
    let dirty = false
    const rows = new Map()
    const inserted = []
    let staged
    let stagedInserted
    let secondAttempts = 0
    const store = {
      watermark: false,
      isConflict: (error) => error === CONFLICT,
      retries: 2,
      step: (run) => {
        staged = new Map(rows)
        stagedInserted = [...inserted]
        dirty = false
        try {
          const result = run()
          if (mode === 'always-commit' && dirty) throw CONFLICT
          if (mode === 'fatal-commit') throw new Error('DISK_IO')
          rows.clear()
          for (const [k, v] of staged) rows.set(k, v)
          inserted.length = 0
          inserted.push(...stagedInserted)
          if (dirty) commit += 1
          return result
        } catch (error) {
          rollbacks += 1
          throw error
        } finally {
          staged = undefined
          stagedInserted = undefined
          dirty = false
        }
      },
      unit: (run) => {
        const snap = new Map(staged)
        const snapIns = [...stagedInserted]
        const was = dirty
        try {
          if (mode === 'always-unit') throw CONFLICT
          return run()
        } catch (error) {
          staged = snap
          stagedInserted = snapIns
          dirty = was
          throw error
        }
      },
      committed: () => commit,
      durable: () => commit,
      watch: () => () => {},
    }
    const defects = []
    const h = host({
      kernel,
      store,
      clock: { now: () => 0, after: () => () => {} },
      outside: { defect: (d) => void defects.push(d.message) },
    })
    const writeRow = (k, v) => {
      staged.set(k, v)
      dirty = true
    }
    h.start(
      's',
      define({
        data: { n: 0 },
        on: {
          CHAIN: (_e, { raise }) => {
            stagedInserted.push('H1-INSERT')
            dirty = true
            raise({ type: 'SECOND' })
          },
        },
        internal: {
          SECOND: () => {
            secondAttempts += 1
            if (mode === 'multi-handler-conflict' && secondAttempts === 1) throw CONFLICT
            stagedInserted.push('H2-INSERT')
            dirty = true
          },
        },
        answers: {
          ADD: (args, { data }) => (
            writeRow('n', data.n + args),
            answered(data.n + args, { data: { n: data.n + args } })
          ),
          SLOW: {
            work: () => 'done',
            done: (_o, { data }) => (writeRow('done', 1), answered(data.n, { data: { n: data.n + 1 } })),
          },
        },
      }),
    )
    // 1. Multi-handler conflict rolls back BOTH handler 1 and handler 2 atomically — zero duplicate writes!
    await h.send('s', { type: 'CHAIN' })
    equal(inserted, ['H1-INSERT', 'H2-INSERT'], 'handler 1 did not double-write after handler 2 conflicted')
    equal([rollbacks, defects], [1, []])

    // 2. Exhausted commit conflict on an external ask refuses the ask, reports 1 defect, and keeps the system alive
    mode = 'ok'
    equal(await h.ask('s', 'ADD', 2).outcome, { ok: true, value: 2 })
    mode = 'always-commit'
    const failed = await h.ask('s', 'ADD', 5).outcome
    equal([failed.ok, failed.failure?.kind, h.closed()], [false, 'failed', false])
    equal(defects.length, 1)
    ok(/refused by a write conflict after 3 attempt\(s\)/.test(defects[0]), defects[0])
    equal([rows.get('n'), h.read('s')?.data.n], [2, 2], 'nothing committed on exhausted conflict')

    // System continues running cleanly once conflicts subside
    mode = 'ok'
    equal(await h.ask('s', 'ADD', 3).outcome, { ok: true, value: 5 })
    equal([rows.get('n'), h.read('s')?.data.n], [5, 5])

    // 3. Exhausted conflict on a lifecycle `settled` step shuts the system cleanly so no owed work wedges idle()
    const slow = h.ask('s', 'SLOW', undefined)
    mode = 'always-unit'
    const slowOutcome = await slow.outcome
    await h.settled()
    equal([slowOutcome.ok, slowOutcome.failure?.kind, h.closed()], [false, 'failed', true])
    ok(rollbacks >= 4, 'each conflict attempt rolled back the outer step transaction')
  })

  // holds: step.replays-on-conflict
  test(`${name}: exhausted external conflict behind an un-durable commit waits for the durability gate in strict step order`, async () => {
    const CONFLICT = new Error('WRITE_CONFLICT')
    let commitSeq = 0
    let durableSeq = 0
    let watcher
    let failStep = false
    const store = {
      watermark: true,
      isConflict: (e) => e === CONFLICT,
      retries: 1,
      step: (run) => {
        if (failStep) throw CONFLICT
        const res = run()
        commitSeq += 1
        return res
      },
      unit: (run) => run(),
      committed: () => commitSeq,
      durable: () => durableSeq,
      watch: (told) => ((watcher = told), () => {}),
    }
    const order = []
    const defects = []
    const h = host({
      kernel,
      store,
      clock: { now: () => 0, after: () => () => {} },
      calls: (_w, _id, job, landed) => landed({ ok: true, value: job() }),
      outside: { defect: (d) => void defects.push(d.message) },
    })
    h.start(
      's',
      define({
        data: { n: 0 },
        answers: {
          A1: (_a, { data }) => answered('A1-ok', { data: { n: data.n + 1 } }),
          A2: (_a, { data }) => answered('A2-ok', { data: { n: data.n + 1 } }),
        },
      }),
    )
    // Make start durable first
    durableSeq = commitSeq
    watcher.durable(durableSeq)
    await h.settled()

    const p1 = h.ask('s', 'A1', undefined).outcome.then((o) => order.push(['A1', o.ok]))
    failStep = true
    const p2 = h.ask('s', 'A2', undefined).outcome.then((o) => order.push(['A2', o.ok, o.failure?.kind]))
    await Promise.resolve()
    equal(order, [], 'A2 must NOT answer ahead of un-durable A1')
    durableSeq = commitSeq
    watcher.durable(durableSeq)
    await Promise.all([p1, p2])
    equal(
      order,
      [
        ['A1', true],
        ['A2', false, 'failed'],
      ],
      'A1 leaves before refused A2',
    )
    equal(defects.length, 1)
    h.close('done')
  })

  // holds: step.replays-on-conflict
  test(`${name}: without store.step, a multi-handler conflict refuses to double-write and shuts cleanly; fatal store errors shut cleanly`, async () => {
    const CONFLICT = new Error('WRITE_CONFLICT')
    const sqlLog = []
    let h2Attempts = 0
    const storeNoStep = {
      watermark: false,
      isConflict: (e) => e === CONFLICT,
      retries: 2,
      unit: (run) => run(),
      committed: () => sqlLog.length,
      durable: () => sqlLog.length,
      watch: () => () => {},
    }
    const defects1 = []
    const h1 = host({
      kernel,
      store: storeNoStep,
      clock: { now: () => 0, after: () => () => {} },
      outside: { defect: (d) => void defects1.push(d.message) },
    })
    h1.start(
      's',
      define({
        data: { n: 0 },
        on: {
          GO: (_e, { raise }) => {
            sqlLog.push('H1')
            raise({ type: 'SECOND' })
          },
        },
        internal: {
          SECOND: () => {
            h2Attempts += 1
            if (h2Attempts === 1) throw CONFLICT
          },
        },
      }),
    )
    await h1.send('s', { type: 'GO' })
    equal(sqlLog, ['H1'], 'handler 1 never re-ran without store.step')
    equal(h1.closed(), true, 'host shut cleanly instead of double-writing')
    ok(defects1.some((m) => m.includes('store.step')))

    // Non-conflict fatal throw in store.step shuts cleanly instead of escaping send() synchronously
    let blowUp = false
    const defects2 = []
    const h2 = host({
      kernel,
      store: {
        watermark: false,
        isConflict: (e) => e === CONFLICT,
        step: (run) => {
          if (blowUp) throw new Error('DISK_IO')
          return run()
        },
        unit: (run) => run(),
        committed: () => 0,
        durable: () => 0,
        watch: () => () => {},
      },
      clock: { now: () => 0, after: () => () => {} },
      outside: { defect: (d) => void defects2.push(d.message) },
    })
    h2.start('s', define({ data: { n: 0 }, on: { GO: () => ({ data: { n: 1 } }) } }))
    blowUp = true
    await h2.send('s', { type: 'GO' })
    equal(h2.closed(), true)
    ok(defects2.some((m) => m.includes('DISK_IO')))
  })
}
