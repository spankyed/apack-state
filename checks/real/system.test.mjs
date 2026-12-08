// The runtime on a real store, a real clock and real promises: what a host holds, held of the system a program is
// given. Nothing here is scheduled by a check: a commit is durable when SQLite's checkpoint says, a timer expires
// when the clock says, and work lands when its promise does.
//
//   node --test 'checks/**/*.test.mjs'
import { deepStrictEqual as equal, ok } from 'node:assert'
import { test } from 'node:test'
import { setTimeout as sleep } from 'node:timers/promises'
import { state } from '../../door/index.ts'
import { core } from '../../core/index.ts'
import { reference } from '../../reference/index.ts'
import { runtime } from '../../runtime/index.ts'
import { clock, sqliteStore } from './sqlite-store.mjs'

const kernels = [
  ['the reference', reference],
  ['core', core],
]

/** A system on a store of its own, closed with the test. */
const on = (t, kernel, options = {}) => {
  const store = sqliteStore()
  const defects = []
  const sys = runtime(kernel)({ clock, store, onDefect: (defect) => void defects.push(defect.message), ...options })
  t.after(() => {
    sys.close()
    store.close()
  })
  return { sys, store, defects }
}

const counter = (store) =>
  state()({
    data: { n: 0 },
    on: {
      PUT: (_event, { data, tell }) => {
        const n = data.n + 1
        store.put('n', n)
        tell({ peer: 'window' }, { type: 'CHANGED', n })
        return { data: { n } }
      },
    },
    answers: { GET: (_args, { data }) => data.n },
  })

for (const [name, kernel] of kernels) {
  // holds: publish.reads-are-stable
  test(`${name}: an unchanged state reads as the same value, and a snapshot lists its states by name`, async (t) => {
    const { sys, store, defects } = on(t, kernel)
    const names = ['zeta', 'alpha', 'pack/m9', '10', '2', 'Z']
    const started = Object.fromEntries(names.map((ref) => [ref, sys.start(ref, counter(store))]))
    sys.peer('window', () => {})
    await sys.settled()
    equal(Object.keys(sys.snapshot()), ['2', '10', 'Z', 'alpha', 'pack/m9', 'zeta'])
    const before = sys.read(started.alpha)
    ok(before === sys.read(started.alpha) && before === sys.snapshot().alpha, 'read twice, and listed, it is one value')
    sys.send(started.zeta, { type: 'PUT' })
    await sys.settled()
    ok(before === sys.read(started.alpha), 'and still that value once another state has changed')
    sys.send(started.alpha, { type: 'PUT' })
    await sys.settled()
    const after = sys.read(started.alpha)
    ok(after !== before && after === sys.snapshot().alpha, 'a state that changed reads as another, the same each time')
    equal([before.data.n, after.data.n, defects], [0, 1, []])
  })

  // holds: gate.nothing-leaves-above-the-watermark
  // holds: gate.readers-see-what-left
  // holds: publish.rows-before-messages
  test(`${name}: nothing of a step leaves, and no reader sees it, before the store has made it durable`, async (t) => {
    const { sys, store, defects } = on(t, kernel)
    const window = []
    let behind = 0
    sys.peer('window', (event) => {
      ok(event.n <= store.durable(), `message ${event.n} left while the store was durable to ${store.durable()}`)
      window.push(`message ${event.n}`)
    })
    const s = sys.start('s', counter(store))
    sys.subscribe((refs) => {
      if (!refs.includes('s')) return
      const n = sys.read(s)?.data.n
      if (n > 0) window.push(`rows ${n}`)
    })
    const look = () => {
      const shown = sys.read(s)?.data.n ?? 0
      ok(shown <= store.durable(), `a reader was shown put ${shown} while the store was durable to ${store.durable()}`)
      equal(sys.snapshot()['s']?.data.n ?? 0, shown, 'and a snapshot is of the same step')
      if (store.get('n') > shown) behind += 1
    }
    for (let put = 0; put < 3; put += 1) {
      sys.send(s, { type: 'PUT' })
      look()
      // Some are sent together and some after the store has caught up
      if (put === 1) await sleep(20)
      look()
    }
    const asked = sys.ask(s, 'GET', undefined)
    look()
    equal(await asked.outcome, { ok: true, value: 3 }, 'a read that read what was not yet durable waits, and answers')
    await sys.settled()
    equal(sys.read(s)?.data.n, 3, 'at rest a reader has every put')
    equal(
      window,
      ['rows 1', 'message 1', 'rows 2', 'message 2', 'rows 3', 'message 3'],
      'and the window was sent each step’s rows before its message, in the order the steps committed',
    )
    ok(behind > 0, 'a reader looked while the store held a put that had not left')
    equal(defects, [], 'with no defect')
  })

  // holds: gate.closed-gives-back
  // holds: gate.closed-ends-asks
  test(`${name}: a system that is closed gives back what it holds, aborts its work, and ends every ask`, async (t) => {
    const { sys, store, defects } = on(t, kernel)
    const did = []
    let rang = 0
    const busy = state()({
      data: {},
      holds: (hold) => ({
        thing: hold({
          acquire: () => (did.push('acquire'), 'held'),
          release: (what) => void did.push(`release ${what}`),
        }),
      }),
      arms: { soon: { after: 30, expired: () => void (rang += 1) } },
      on: { ARM: (_event, { arm }) => arm('soon') },
      answers: (answer) => ({
        SLOW: answer('SLOW', {
          work: async (_input, { signal }) => {
            did.push('work began')
            while (!signal.aborted) await sleep(2)
            did.push('work saw the abort')
          },
          done: () => 'done',
        }),
        SAVE: (args) => (store.put('saved', args), 'saved'),
      }),
    })
    const s = sys.start('s', busy)
    sys.send(s, { type: 'ARM' })
    equal(defects, [], 'it starts')
    const slow = sys.ask(s, 'SLOW', undefined)
    await sleep(10)
    // Its answer is of a commit the store has not made durable when the system is closed
    const save = sys.ask(s, 'SAVE', 1)
    sys.close('the check closed it')
    ok(sys.closed(), 'it is closed')
    const [slowed, saved] = await Promise.all([slow.outcome, save.outcome])
    equal(
      [slowed.ok, slowed.failure?.kind, saved.ok, saved.failure?.kind],
      [false, 'unconfirmed', false, 'unconfirmed'],
      'each ask ends as unconfirmed: one whose work was in flight, and one whose answer was not yet durable',
    )
    await sys.settled()
    await sleep(50)
    equal(
      did,
      ['acquire', 'work began', 'release held', 'work saw the abort'],
      'what was held is released once, and the work in flight is aborted',
    )
    equal(rang, 0, 'and the timer that was set never expires into a step')
    const late = await sys.ask(s, 'SLOW', undefined).outcome
    equal([late.ok, late.failure?.kind], [false, 'unconfirmed'], 'an ask made of it afterwards ends at once, the same')
  })

  // holds: work.signal-aborts-on-close
  test(`${name}: the signal of every kind of work is aborted when its system closes`, async (t) => {
    const { sys, defects } = on(t, kernel)
    const saw = new Set()
    /** Work that runs until its own signal says it was dropped. */
    const watching =
      (what) =>
      async (_input, { signal }) => {
        while (!signal.aborted) await sleep(2)
        saw.add(what)
      }
    const s = sys.start(
      's',
      state()({
        data: {},
        run: (run) => run({ work: watching('its own work') }),
        loads: (load) => ({ read: load({ work: watching('a read'), done: () => {} }) }),
        answers: (answer) => ({
          SLOW: answer('SLOW', { work: watching('an answer’s work'), done: () => 'done' }),
          WAITS: (_args, { awaits }) => awaits((scope) => watching('what an answer awaits')(undefined, scope)),
        }),
      }),
    )
    const asked = [sys.ask(s, 'SLOW', undefined), sys.ask(s, 'WAITS', undefined)]
    await sleep(10)
    equal(saw.size, 0, 'nothing is dropped while its state runs')
    sys.close('the check closed it')
    await Promise.all(asked.map((one) => one.outcome))
    await sys.settled()
    for (let tries = 0; saw.size < 4 && tries < 100; tries++) await sleep(5)
    equal(
      [...saw].toSorted(),
      ['a read', 'an answer’s work', 'its own work', 'what an answer awaits'],
      'each saw its own signal aborted, with nothing of the system’s beside it',
    )
    equal(defects, [], 'with no defect')
  })

  // holds: answer.forward-progress
  test(`${name}: what is reported to a forwarded ask reaches whoever asked it, from a state or a peer`, async (t) => {
    const here = on(t, kernel)
    const there = on(t, kernel)
    here.sys.attach(there.sys.port)
    /** Work that reports twice and then answers. */
    const slow = (answer, name) =>
      answer(name, {
        work: async (_input, { progress }) => {
          progress('half')
          await sleep(5)
          progress('all')
          await sleep(5)
          return 'saved'
        },
        done: (outcome) => (outcome.ok ? outcome.value : 'failed'),
      })
    const far = state()({
      data: {},
      answers: (answer) => ({ HERE: slow(answer, 'HERE'), THERE: slow(answer, 'THERE') }),
    })
    here.sys.start('far', far)
    // A name runs here or is a peer, never both
    there.sys.start('remote', far)
    const near = here.sys.start(
      'near',
      state()({
        data: {},
        answers: {
          HERE: (_args, { forward }) => forward('far'),
          THERE: (_args, { forward }) => forward({ peer: 'remote' }),
        },
      }),
    )
    for (const name of ['HERE', 'THERE']) {
      const got = []
      const outcome = await here.sys.ask(near, name, undefined, (updates) => void got.push(...updates)).outcome
      equal(
        [outcome, got],
        [{ ok: true, value: 'saved' }, ['half', 'all']],
        `${name}: each update, in order, then the answer`,
      )
    }
    equal([here.defects, there.defects], [[], []], 'with no defect')
  })

  // holds: answer.forward-progress
  test(`${name}: what a peer reports after it has answered a forwarded ask is not heard, at once or later`, async (t) => {
    const { sys, defects } = on(t, kernel)
    let later
    sys.attach({
      tell() {},
      follow: () => () => {},
      ask: (_to, _name, _args, progress, done) => {
        progress(['first'])
        done({ ok: true, value: 'v' })
        progress(['at once'])
        progress(['and again'])
        later = new Promise((settle) =>
          setTimeout(() => {
            progress(['later'])
            settle()
          }, 5),
        )
        return () => {}
      },
    })
    const near = sys.start(
      'near',
      state()({ data: {}, answers: { Q: (_args, { forward }) => forward({ peer: 'far' }) } }),
    )
    const got = []
    const outcome = await sys.ask(near, 'Q', undefined, (updates) => void got.push(...updates)).outcome
    await later
    await sys.settled()
    equal(
      [outcome, got],
      [{ ok: true, value: 'v' }, ['first']],
      'what it reported before its answer, and nothing after',
    )
    equal(defects, [], 'with no defect')
  })

  // holds: host.callbacks-contained
  // holds: publish.reentry-waits
  test(`${name}: a callback that throws ends nothing early, and what one sends waits for the step to have left`, async (t) => {
    const faults = []
    const called = new Set()
    const order = []
    const fail = (what) => {
      called.add(what)
      throw new Error(`${what} threw`)
    }
    const store = sqliteStore()
    t.after(() => store.close())
    let again = 0
    const sys = runtime(kernel)({
      clock,
      transact: (run) => run(),
      onDefect: () => fail('defect'),
      log: (step) => {
        order.push(`step ${step.number}`)
        fail('log')
      },
      trace: () => fail('trace'),
      onFault: (error) => {
        faults.push(error.message)
        fail('fault')
      },
    })
    t.after(() => sys.close())
    const s = sys.start(
      's',
      state()({
        data: { n: 0 },
        on: {
          PUT: (_event, { data, tell }) => (tell({ peer: 'window' }, { type: 'CHANGED' }), { data: { n: data.n + 1 } }),
          BAD: () => {
            throw new Error('the handler failed')
          },
        },
      }),
    )
    sys.peer('window', () => {
      order.push('told')
      if (again < 2) {
        again += 1
        const before = sys.read(s)?.data.n
        sys.send(s, { type: 'PUT' })
        equal(sys.read(s)?.data.n, before, 'what a callback sends is not taken while the step that called it leaves')
      }
      fail('peer')
    })
    sys.subscribe(() => fail('subscriber'))
    sys.send(s, { type: 'PUT' })
    sys.send(s, { type: 'BAD' })
    sys.send(s, { type: 'NOPE' })
    await sys.settled()
    equal(sys.read(s)?.data.n, 3, 'every step was taken, the two a callback sent with them')
    equal(
      [...called].sort(),
      ['defect', 'fault', 'log', 'peer', 'subscriber', 'trace'],
      'every callback was called, and threw',
    )
    ok(faults.length >= 6 && faults.every((message) => message.endsWith(' threw')), 'each throw was told as a fault')
    const told = order.flatMap((entry, at) => (entry === 'told' ? [at] : []))
    equal(told.length, 3, 'the peer was told of each put')
    equal(
      order.filter((entry) => entry.startsWith('step')),
      order.filter((entry) => entry.startsWith('step')).toSorted((a, b) => a.slice(5) - b.slice(5)),
      'and the steps are logged in the order they were taken',
    )
  })

  // holds: work.asks-a-peer
  test(`${name}: work in one system asks a state of another, is answered once that is durable, and gives up with it`, async (t) => {
    const window = runtime(kernel)({ name: 'window', clock, transact: (run) => run() })
    const { sys: backend, store, defects } = on(t, kernel)
    t.after(() => window.close())
    window.attach(backend.port)
    const dropped = []
    backend.start(
      'notes',
      state()({
        data: {},
        answers: (answer) => ({
          PUT: (args) => (store.put('n', args.n), args.n),
          SLOW: answer('SLOW', {
            work: async (_input, { signal }) => {
              while (!signal.aborted) await sleep(2)
              dropped.push('the backend’s work was told to stop')
            },
            done: () => 'never',
          }),
        }),
      }),
    )
    const seen = []
    const page = window.start(
      'page',
      state()({
        data: { put: null },
        initial: 'open',
        states: {
          open: {
            loads: (load) => ({
              put: load({
                work: async (_input, { ask }) => {
                  const put = await ask({ peer: 'notes' }, 'PUT', { n: 7 })
                  seen.push([store.get('n'), store.durable() >= store.committed()])
                  return put
                },
                done: (outcome) => ({ data: { put: outcome.ok ? outcome.value : null } }),
              }),
              slow: load({
                work: async (_input, { ask }) => void seen.push(await ask({ peer: 'notes' }, 'SLOW', undefined)),
                done: () => {},
              }),
            }),
            on: { SHUT: () => ({ at: 'shut' }) },
          },
          shut: {},
        },
      }),
    )
    while (window.read(page)?.data.put === null) await sleep(2)
    equal(window.read(page)?.data.put, { ok: true, value: 7 }, 'the other system answered')
    equal(seen, [[7, true]], 'and its answer left only once what it wrote was durable')
    window.send(page, { type: 'SHUT' })
    while (dropped.length === 0) await sleep(2)
    await sleep(10)
    equal(seen[1]?.failure?.kind, 'abandoned', 'work that is dropped has its ask end as abandoned')
    equal(dropped.length, 1, 'and the system it asked aborts what was answering it')
    equal(defects, [], 'with no defect')
  })

  // holds: work.reports-a-defect
  test(`${name}: work a state leaves reports what it could not undo, and the runtime hears it as a defect`, async (t) => {
    const { sys, defects } = on(t, kernel)
    const s = sys.start(
      'lock',
      state()({
        data: {},
        initial: 'held',
        states: {
          held: {
            run: (run) =>
              run({
                work: async (_input, { signal, defect }) => {
                  while (!signal.aborted) await sleep(2)
                  defect(new Error('could not unlock'))
                },
                done: () => {},
              }),
            on: { LET_GO: () => ({ at: 'free' }) },
          },
          free: {},
        },
      }),
    )
    await sleep(10)
    equal(defects, [], 'nothing is reported while the work runs')
    sys.send(s, { type: 'LET_GO' })
    await sys.settled()
    equal(defects.length, 1, defects.join('; '))
    ok(/the work of lock failed outside its outcome: could not unlock/.test(String(defects[0])), String(defects[0]))
  })

  // holds: log.carries-no-payload
  test(`${name}: two systems joined by their ports tie their logs by system and step, and nothing they said`, async (t) => {
    const logs = { window: [], backend: [] }
    const make = (side) =>
      runtime(kernel)({
        name: side,
        clock,
        transact: (run) => run(),
        log: (step, from) => void logs[side].push({ number: step.number, from }),
      })
    const [window, backend] = [make('window'), make('backend')]
    t.after(() => (window.close(), backend.close()))
    const carried = []
    // The transport between them: it carries what a port is handed, which is all the other side is given
    const wire = (port) => ({
      tell: (to, event, how) => (carried.push(how), port.tell(to, event, how)),
      ask: (to, name, args, progress, done, how) => (carried.push(how), port.ask(to, name, args, progress, done, how)),
      follow: port.follow,
    })
    window.attach(wire(backend.port))
    backend.start(
      'notes',
      state()({
        data: { got: null },
        on: { SAVE: (event) => ({ data: { got: event.secret } }) },
        answers: { GET: () => ({ secret: 'answered' }) },
      }),
    )
    const asks = backend.port
    const page = window.start(
      'page',
      state()({
        data: { answer: null },
        on: { GO: (_event, { tell }) => tell({ peer: 'notes' }, { type: 'SAVE', secret: 'told' }) },
        loads: (load) => ({
          got: load({
            work: () => new Promise((resolve) => asks.ask('notes', 'GET', { secret: 'asked' }, () => {}, resolve)),
            done: (outcome) => ({ data: { answer: outcome.ok ? outcome.value : null } }),
          }),
        }),
      }),
    )
    window.send(page, { type: 'GO' })
    await Promise.all([window.settled(), backend.settled()])
    await window.settled()
    equal(backend.read(backend.at('notes'))?.data.got, 'told', 'the backend was told')
    equal(window.read(page)?.data.answer?.value, { secret: 'answered' }, 'and answered the window')
    const ties = carried.filter((how) => how?.origin !== undefined).map((how) => how.origin)
    equal(ties.length, 1, 'what the window told carried the step that told it')
    for (const tie of ties) {
      equal(Reflect.ownKeys(tie).sort(), ['step', 'system'], 'a tie holds a system and a step, and no more')
      equal([tie.system, typeof tie.step, Object.isFrozen(tie)], ['window', 'number', true], 'as a name and a number')
      ok(!JSON.stringify(tie).includes('secret'), 'and nothing of an event, an ask’s arguments or an answer')
      ok(
        logs.window.some(({ number }) => number === tie.step),
        'the step it names is one the window logged',
      )
    }
    equal(
      logs.backend.filter(({ from }) => from !== undefined).map(({ from }) => from),
      ties,
      'the backend logs the step the window caused with its tie',
    )
    ok(
      logs.window.every(({ from }) => from === undefined),
      'and the window’s own steps have none',
    )
  })
}
