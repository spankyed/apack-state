// What a program imports, used as a program uses it: a Vue component's reading of a state, and what a test uses.
//
//   node --test 'checks/**/*.test.mjs'
import { deepStrictEqual as equal, ok, throws } from 'node:assert'
import { test } from 'node:test'
import { createApp, effectScope, nextTick, ref, watchEffect } from 'vue'
import { defined, isRefusal, state, system, within } from '../../package/index.ts'
import { connect, defectGuard, manualClock, waitFor } from '../../package/testing.ts'
import { vueBinding } from '../../package/vue.ts'

const counter = state()({
  data: { n: 0 },
  on: { INC: (_event, { data }) => ({ data: { n: data.n + 1 } }) },
})
const list = state()({
  data: { keys: ['a'] },
  starts: (start) => ({ item: start({ from: ['keys'], each: (data) => data.keys, state: counter }) }),
  on: { KEYS: (event) => ({ data: { keys: event.keys } }) },
})

/** A system, an app it is provided to, and a way to run a component's setup in a scope that can be stopped. */
const mounted = (t, resolve) => {
  const sys = system({ clock: manualClock() })
  t.after(() => sys.close())
  const { provide, useState } = vueBinding(resolve)
  const app = createApp({ render: () => null })
  provide(app, sys)
  const setup = (run) => {
    const scope = effectScope()
    return { scope, got: scope.run(() => app.runWithContext(run)) }
  }
  return { sys, app, useState, setup }
}

test('a component reads a state by name, is told when a step that changed it leaves, and sends it events', async (t) => {
  const { sys, useState, setup } = mounted(t, (name) => `pack/${name}`)
  const handle = sys.start('pack/counter', counter)
  sys.start('pack/other', counter)
  const seen = []
  const { scope, got } = setup(() => {
    const bound = useState('counter')
    watchEffect(() => void seen.push(bound.state.value.data.n), { flush: 'sync' })
    return bound
  })
  equal(seen, [0], 'it reads what the state shows, by the name it resolved')
  // Another component reading the same, with nothing of its own watching
  const quiet = setup(() => useState('counter')).got
  got.send({ type: 'INC' })
  await sys.settled()
  equal(seen, [0, 1], 'and again when a step that changed it has left')
  sys.send(sys.at('pack/other'), { type: 'INC' })
  await sys.settled()
  equal(seen, [0, 1], 'a step of another state tells it nothing')

  await sys.stop(handle)
  equal([got.state.value.data.n, quiet.state.value.data.n], [1, 1], 'through a stop it keeps the last it read')
  sys.start('pack/counter', counter)
  await sys.settled()
  equal(got.state.value.data.n, 0, 'until the state runs there again')

  scope.stop()
  sys.send(sys.at('pack/counter'), { type: 'INC' })
  await sys.settled()
  equal(seen.at(-1), 0, 'a component that is gone is told no more')
})

test('a component follows a state another started, by a handle that may change', async (t) => {
  const { sys, useState, setup } = mounted(t)
  sys.start('list', list)
  const key = ref('a')
  const { got } = setup(() => {
    const top = useState('list')
    return { top, item: useState(() => top.child('item', key.value, counter)) }
  })
  equal(got.item.state.value?.data.n, 0, 'it reads the state at the address its starter gives')
  got.item.send({ type: 'INC' })
  await sys.settled()
  equal(got.item.state.value?.data.n, 1, 'and sends it events')

  key.value = 'b/c'
  await nextTick()
  equal(got.item.state.value, undefined, 'one that does not run reads as nothing')
  got.top.send({ type: 'KEYS', keys: ['a', 'b/c'] })
  await sys.settled()
  equal(got.item.state.value?.data.n, 0, 'and as what it is once it runs, under a key written as an address is')
  equal(sys.read(sys.at('list/item/b%2Fc'))?.data.n, 0, 'which is where the kernel started it')
  key.value = 'b/c'
  got.item.send({ type: 'INC' })
  await sys.settled()
  equal(
    [sys.read(sys.at('list/item/b%2Fc'))?.data.n, sys.read(sys.at('list/item/a'))?.data.n, got.item.child('x').ref],
    [1, 1, 'list/item/b%2Fc/x'],
    'what it sends, and the addresses it gives, are of the state it follows now',
  )
  key.value = 'a'
  equal(got.item.state.value?.data.n, 1, 'and the handle it is given next is the one it reads, at once')
})

test('a component in an app given no system, or reading where no state has run, is told so', (t) => {
  const { useState, setup } = mounted(t)
  throws(
    () => setup(() => useState('nowhere')).got.state.value,
    /nowhere is read by a component, and no state has run there/,
  )
  const bare = createApp({ render: () => null })
  throws(() => bare.runWithContext(() => useState('x')), /No system was provided/)
})

test('two components reading one state share one box, and the system is listened to only while one reads', async (t) => {
  const { sys } = mounted(t)
  const listening = []
  const subscribe = sys.subscribe
  const watched = {
    ...sys,
    subscribe: (told) => (listening.push('on'), ((off) => () => (listening.push('off'), off()))(subscribe(told))),
  }
  const app = createApp({ render: () => null })
  const binding = vueBinding()
  binding.provide(app, watched)
  watched.start('s', counter)
  const mount = () => {
    const scope = effectScope()
    return { scope, bound: scope.run(() => app.runWithContext(() => binding.useState('s'))) }
  }
  const [one, two] = [mount(), mount()]
  equal(listening, ['on'], 'one subscription serves both')
  one.bound.send({ type: 'INC' })
  await sys.settled()
  equal([one.bound.state.value.data.n, two.bound.state.value.data.n], [1, 1], 'and both read the change')
  one.scope.stop()
  equal(listening, ['on'], 'which goes on while one still reads')
  // One that reads another state, and one that follows a handle that changes
  watched.start('t', counter)
  const key = ref('s')
  const other = effectScope()
  const followed = other.run(() =>
    app.runWithContext(() => [binding.useState('t'), binding.useState(() => ({ ref: key.value }))]),
  )
  key.value = 't'
  key.value = 's'
  two.scope.stop()
  equal(listening, ['on'], 'and while any state is read')
  watched.send(watched.at('t'), { type: 'INC' })
  await sys.settled()
  equal(followed[0].state.value.data.n, 1, 'whose readers are still told')
  other.stop()
  equal(listening, ['on', 'off'], 'and ends with the last reader, whatever handles it had followed')
  const again = mount()
  equal(listening, ['on', 'off', 'on'], 'a component that reads after that is listened for anew')
  again.bound.send({ type: 'INC' })
  await sys.settled()
  equal(again.bound.state.value.data.n, 2, 'and told')
  again.scope.stop()
})

test('a clock moved by hand runs each timer as it falls due, in order', () => {
  const clock = manualClock(100)
  const ran = []
  clock.after(30, () => ran.push(['c', clock.now()]))
  clock.after(10, () => (ran.push(['a', clock.now()]), clock.after(5, () => ran.push(['nested', clock.now()]))))
  clock.after(10, () => ran.push(['b', clock.now()]))
  const back = clock.after(20, () => ran.push(['taken back']))
  back()
  clock.after(-5, () => ran.push(['past', clock.now()]))
  equal(clock.pending(), 4, 'four are set')
  clock.advance(0)
  equal(ran.splice(0), [['past', 100]], 'one set for a time already past is due now')
  clock.advance(9)
  equal([ran, clock.now()], [[], 109], 'none is due before its time')
  clock.advance(11)
  equal(
    ran,
    [
      ['a', 110],
      ['b', 110],
      ['nested', 115],
    ],
    'those due run in the order due, then the order set, at their time',
  )
  clock.advance(10)
  equal([ran.at(-1), clock.now(), clock.pending()], [['c', 130], 130, 0], 'one due at the time moved to runs')
  clock.advance(90)
  equal(clock.now(), 220, 'and the clock is where it was moved to')
  for (const by of [-30, Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY]) {
    throws(() => clock.advance(by), /is not a time to move it by/, `it is not moved by ${by}`)
  }
  equal(clock.now(), 220, 'so it never goes back')
  clock.after(10, () => clock.advance(100))
  clock.advance(20)
  equal(clock.now(), 330, 'and a timer that moves it further leaves it where it moved it to')
})

test('a wait settles when the state is so, and listens no longer', async () => {
  const sys = system({ clock: manualClock() })
  const listening = new Set()
  const subscribe = sys.subscribe
  const watched = {
    ...sys,
    subscribe: (told) => {
      listening.add(told)
      const off = subscribe(told)
      return () => (listening.delete(told), off())
    },
  }
  const s = sys.start('s', counter)
  const at2 = waitFor(watched, s, (shown) => shown.data.n === 2)
  equal((await waitFor(watched, s, (shown) => shown.data.n === 0)).data.n, 0, 'one that is so already settles at once')
  equal(listening.size, 1, 'and never listened')
  sys.send(s, { type: 'INC' })
  await sys.settled()
  equal(listening.size, 1, 'one that is not yet so goes on listening')
  sys.send(s, { type: 'INC' })
  equal((await at2).data.n, 2, 'and settles when it comes to be so')
  equal(listening.size, 0, 'and listens no more')
  const gone = waitFor(watched, sys.at('nowhere'), () => true)
  sys.start('nowhere', counter)
  equal((await gone).data.n, 0, 'a state that does not run yet is waited for')
  sys.close()
})

test('a guard keeps the defects a system reports, and two systems are joined and parted', async () => {
  const guard = defectGuard()
  const teller = state()({
    data: { got: 0 },
    on: {
      TELL: (event, { tell }) => tell({ peer: event.to }, { type: 'GOT' }),
      GOT: (_e, { data }) => ({ data: { got: data.got + 1 } }),
    },
  })
  const [window, backend] = [
    system({ clock: manualClock(), onDefect: guard.onDefect }),
    system({ clock: manualClock() }),
  ]
  const near = window.start('near', teller)
  const far = backend.start('far', teller)
  guard.check()
  const part = connect(window, backend)
  window.send(near, { type: 'TELL', to: 'far' })
  await Promise.all([window.settled(), backend.settled()])
  equal(backend.read(far)?.data.got, 1, 'what the window tells a name it has no peer for reaches the backend')
  backend.send(far, { type: 'TELL', to: 'near' })
  await Promise.all([window.settled(), backend.settled()])
  equal(window.read(near)?.data.got, 1, 'and what the backend tells reaches the window the same way')
  part()
  window.send(near, { type: 'TELL', to: 'far' })
  await window.settled()
  equal([backend.read(far)?.data.got, guard.defects.length], [1, 1], 'and parted, it is a defect that reaches nobody')
  const lost = []
  const alone = system({ clock: manualClock(), onDefect: (defect) => void lost.push(defect.message) })
  const apart = alone.start('far', teller)
  const window2 = system({ clock: manualClock() })
  const near2 = window2.start('near', teller)
  connect(window2, alone)()
  alone.send(apart, { type: 'TELL', to: 'near' })
  await Promise.all([alone.settled(), window2.settled()])
  equal(
    [window2.read(near2)?.data.got, lost],
    [0, ['near was told GOT, and nothing has that name']],
    'as what the backend tells is, since both sides are parted',
  )
  alone.close()
  window2.close()
  throws(() => guard.check(), /1 defect\(s\): far was told GOT, and nothing has that name/)
  ok(guard.defects[0].message.includes('far'))
  window.close()
  backend.close()
})

test('a reader is within a state it is at or inside, and nowhere a name only begins', (t) => {
  const sys = system({ clock: manualClock() })
  t.after(() => sys.close())
  const nested = state()({
    data: {},
    initial: 'open',
    states: { open: { initial: 'idle', states: { idle: {}, busy: {} } }, opened: {} },
    on: { MOVE: (event) => ({ at: event.to }) },
    answers: { NO: (_args, { refuse }) => refuse('no', 'it says no') },
  })
  const s = sys.start('s', nested)
  const at = () => sys.read(s)
  equal(
    [within(at(), 'open'), within(at(), 'open.idle'), within(at(), 'open.busy'), within(at(), 'opened')],
    [true, true, false, false],
    'it is in the state it is at and each one that holds it',
  )
  sys.send(s, { type: 'MOVE', to: 'opened' })
  equal([within(at(), 'open'), within(at(), 'opened'), within(at(), 'ope')], [false, true, false])
  equal([isRefusal(null), isRefusal({ kind: 'no' })], [false, false], 'and what is no refusal is told apart')
  const made = state()({ data: { n: 0 } })
  equal(
    [defined(made), defined(Object.freeze({ data: { n: 0 } })), defined(null)],
    [true, false, false],
    'what the door built is told from a table that looks like it',
  )
})
