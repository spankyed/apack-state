// The forms the door takes and the contract does not, run through a system on every kernel: a load that asks, a
// change written as an edit of a draft, an effect, what work defers, a step on entry, and a name told or asked the
// same whether it is a state of the system or a peer of it.
//
//   node --test 'checks/**/*.test.mjs'
import { deepStrictEqual as equal, ok, throws } from 'node:assert'
import { test } from 'node:test'
import { answered, prepared, state, stateIn } from '../../door/index.ts'
import { core } from '../../core/index.ts'
import { reference } from '../../reference/index.ts'
import { runtime } from '../../runtime/index.ts'
import { edited } from '../../door/draft.ts'
import { manualClock } from '../../package/testing.ts'

const kernels = [
  ['the reference', reference],
  ['core', core],
]

const make = (t, kernel, options = {}) => {
  const defects = []
  const clock = manualClock()
  const sys = runtime(kernel)({ clock, onDefect: (defect) => void defects.push(defect.message), ...options })
  t.after(() => sys.close())
  return { sys, defects, clock }
}

/** A promise and the ways to settle it. */
const later = () => {
  let resolve
  let reject
  const promise = new Promise((yes, no) => ((resolve = yes), (reject = no)))
  return { promise, resolve, reject }
}

/** Something that is no plain value, and that a draft holds as it is. */
class Opaque {
  constructor(n) {
    this.n = n
  }
}

test('a draft is copied and settled as deep as its data is, without the stack', () => {
  let deep = { leaf: 0 }
  for (let i = 0; i < 100_000; i++) deep = { next: deep }
  let wide = []
  for (let i = 0; i < 100_000; i++) wide = [wide]
  const data = { deep, wide, n: 0 }
  const changed = edited(data, (draft) => {
    let at = draft.deep
    while (at.next !== undefined) at = at.next
    at.leaf = 1
  })
  equal(Object.keys(changed), ['deep'], 'only the field the edit reached into changed')
  let at = changed.deep
  let depth = 0
  while (at.next !== undefined) {
    at = at.next
    depth++
  }
  equal([depth, at.leaf, data.deep.next.next !== changed.deep.next.next], [100_000, 1, true])
})

test('a change of a draft is found however it was made, and wherever what changed is held', () => {
  const shared = { n: 1 }
  const both = edited({ x: shared, y: { ref: shared } }, (draft) => void (draft.x.n = 2))
  ok(both.y.ref === both.x && both.x.n === 2, 'what holds a value that changed is changed with it')
  equal(
    edited({ a: 1 }, (draft) => void (draft.b = 2)),
    { b: 2 },
    'a field the data did not have is a change',
  )
  const longer = edited({ list: [1] }, (draft) => void (draft.list.length = 3))
  equal([longer.list.length, 1 in longer.list], [3, false], 'and so is a list made longer, with holes')
  const bare = edited({ o: { k: 1 } }, (draft) => void Object.setPrototypeOf(draft.o, null))
  equal([Object.getPrototypeOf(bare.o), bare.o.k], [null, 1], 'and an object given another prototype')
  const hidden = edited({ o: { k: 1 } }, (draft) => void Object.defineProperty(draft.o, 'k', { enumerable: false }))
  equal([Object.keys(hidden.o), hidden.o.k], [[], 1], 'and a field made unlisted')
})

test('a draft holds a circle, and shares it where the edit did not touch it', () => {
  const ring = { name: 'ring' }
  ring.self = ring
  const data = { ring, other: { n: 1 } }
  equal(
    edited(data, (draft) => void (draft.other.n = 2)),
    { other: { n: 2 } },
  )
  const changed = edited(data, (draft) => void (draft.ring.name = 'changed'))
  ok(changed.ring.self === changed.ring && changed.ring !== ring && ring.name === 'ring')
})

test('a draft copies what a kernel reads into and holds the rest as it is', () => {
  const at = new Date(0)
  const map = new Map([[1, 2]])
  const bare = Object.create(null)
  bare.n = 1
  const list = [1, 2, 3]
  delete list[1]
  list.length = 4
  const hidden = { shown: 1 }
  Object.defineProperty(hidden, 'kept', { value: 2, enumerable: false, writable: true, configurable: true })
  const data = { at, map, bare, list, hidden }
  const changed = edited(data, (draft) => {
    ok(draft.at === at && draft.map === map, 'what is opaque is the very value')
    ok(draft.bare !== bare && Object.getPrototypeOf(draft.bare) === null, 'a bare object is copied as one')
    draft.bare.n = 2
    draft.list.push(5)
    draft.hidden.shown = 3
  })
  equal(Object.keys(changed).sort(), ['bare', 'hidden', 'list'])
  equal([1 in changed.list, 3 in changed.list, changed.list.length], [false, false, 5], 'a hole stays a hole')
  equal(
    [changed.hidden.kept, Object.keys(changed.hidden)],
    [2, ['shown']],
    'and a key that is not listed stays unlisted',
  )
  throws(
    () =>
      edited(
        {
          get x() {
            return 1
          },
        },
        () => {},
      ),
    /through a getter/,
  )
  throws(() => edited({ x: 1 }, (draft) => draft), /gives nothing back/)
  throws(() => edited({ x: 1 }, (draft) => void delete draft.x), /removed x/)
})

for (const [name, kernel] of kernels) {
  // ---- A load that asks ----

  test(`${name}: a load that asks hands done how the ask ended, and asks again when what it asks with changes`, async (t) => {
    const { sys, defects } = make(t, kernel)
    const files = state()({
      data: { asked: [] },
      answers: (answer) => ({
        READ: answer('READ', {
          prepare: (args, { refuse }) => {
            if (args.path === 'gone') throw refuse('missing', 'no such file', { path: args.path })
            return args
          },
          work: async (args, { progress }) => {
            progress({ read: 1 })
            progress({ read: 2 })
            return `text of ${args.path}`
          },
          done: (outcome) => (outcome.ok ? outcome.value : undefined),
        }),
      }),
    })
    const reader = state()({
      data: { path: 'a', ended: [], heard: [] },
      on: { OPEN: (event) => ({ data: { path: event.path } }) },
      loads: (load) => ({
        text: load('files', 'READ', {
          from: ['path'],
          args: (data) => ({ path: data.path }),
          progress: (update, { data }) => ({ data: { heard: [...data.heard, update.read] } }),
          done: (ended, { data }) => ({ data: { ended: [...data.ended, ended] } }),
        }),
      }),
    })
    sys.start('files', files)
    const r = sys.start('reader', reader)
    await sys.settled()
    equal(
      sys.read(r).data.ended,
      [{ ok: true, value: 'text of a' }],
      'done is handed the ask’s answer, as the ask ended and not as work that gave it',
    )
    equal(sys.read(r).data.heard, [1, 2], 'and progress is handed what the answer reported, in order, before done')

    sys.send(r, { type: 'OPEN', path: 'gone' })
    await sys.settled()
    equal(
      sys.read(r).data.ended.at(-1),
      { ok: false, failure: { kind: 'missing', message: 'no such file', path: 'gone' } },
      'a refusal reaches done as the ask’s, with its kind and what it carries',
    )
    equal(defects, [], 'with no defect')
  })

  test(`${name}: a load that asks for each key asks with each, and is handed its key`, async (t) => {
    const { sys } = make(t, kernel)
    const echo = state()({ answers: { ECHO: (args) => `${args.of}!` } })
    const many = state()({
      data: { keys: ['x', 'y'], got: {} },
      loads: (load) => ({
        each: load('echo', 'ECHO', {
          each: (data) => data.keys,
          args: (_data, key) => ({ of: key }),
          done: (ended, { data, key }) => ({ data: { got: { ...data.got, [key]: ended.ok ? ended.value : null } } }),
        }),
      }),
    })
    sys.start('echo', echo)
    const m = sys.start('many', many)
    await sys.settled()
    equal(sys.read(m).data.got, { x: 'x!', y: 'y!' })
  })

  test(`${name}: a load whose name resolve refuses is handed a failed ask, and an ask nobody answers its kind`, async (t) => {
    const { sys, defects } = make(t, kernel)
    const refusing = (bare) => {
      if (bare === 'nobody') throw new Error('no feature is called nobody')
      return bare
    }
    const loads = stateIn({ resolve: refusing })()({
      data: { ended: {} },
      loads: (load) => ({
        refused: load('nobody', 'READ', {
          done: (ended, { data }) => ({ data: { ended: { ...data.ended, refused: ended } } }),
        }),
        absent: load('absent', 'READ', {
          done: (ended, { data }) => ({
            data: { ended: { ...data.ended, absent: ended.ok ? 'ok' : ended.failure.kind } },
          }),
        }),
      }),
    })
    const s = sys.start('s', loads)
    await sys.settled()
    const { refused, absent } = sys.read(s).data.ended
    equal(
      [refused.ok, refused.failure.kind, refused.failure.message, absent],
      [false, 'failed', 'no feature is called nobody', 'unavailable'],
      'what resolve said is how the ask failed, and a name nothing runs under is unavailable',
    )
    equal(defects, [], 'and neither is a defect: done had it')
  })

  test(`${name}: a load that asks a peer asks the system joined, by its name or as a peer`, async (t) => {
    const window = make(t, kernel)
    const backend = make(t, kernel)
    backend.sys.start(
      'brain',
      state()({
        answers: (answer) => ({
          SURFACE: answer('SURFACE', {
            work: (args, { progress }) => (progress(1), { for: args.surface }),
            done: (outcome) => outcome.value,
          }),
        }),
      }),
    )
    window.sys.attach(backend.sys.port)
    const surface = stateIn({ peers: { brain: true } })()({
      data: { named: null, asPeer: null, heard: [] },
      loads: (load) => ({
        named: load('brain', 'SURFACE', {
          args: () => ({ surface: 'notes' }),
          progress: (update, { data }) => ({ data: { heard: [...data.heard, update] } }),
          done: (ended) => ({ data: { named: ended } }),
        }),
        asPeer: load({ peer: 'brain' }, 'SURFACE', {
          args: () => ({ surface: 'logs' }),
          done: (ended) => ({ data: { asPeer: ended } }),
        }),
      }),
    })
    const s = window.sys.start('notes', surface)
    await window.sys.settled()
    await backend.sys.settled()
    await window.sys.settled()
    equal(window.sys.read(s).data, {
      named: { ok: true, value: { for: 'notes' } },
      asPeer: { ok: true, value: { for: 'logs' } },
      heard: [1],
    })
  })

  test(`${name}: a load that asks and is dropped hands done nothing`, async (t) => {
    const { sys, defects } = make(t, kernel)
    const gate = later()
    const asked = []
    const slow = state()({
      answers: (answer) => ({
        WAIT: answer('WAIT', {
          work: (_input, { signal }) => (asked.push(signal), gate.promise),
          done: (outcome) => outcome.value,
        }),
      }),
    })
    const loader = state()({
      data: { ended: [] },
      initial: 'on',
      states: {
        on: {
          on: { OFF: () => ({ at: 'off' }) },
          loads: (load) => ({
            w: load('slow', 'WAIT', { done: (ended, { data }) => ({ data: { ended: [...data.ended, ended] } }) }),
          }),
        },
        off: {},
      },
    })
    sys.start('slow', slow)
    const l = sys.start('l', loader)
    await new Promise((resolve) => setTimeout(resolve, 0))
    equal(asked.length, 1, 'the load asked')
    sys.send(l, { type: 'OFF' })
    gate.resolve('late')
    await sys.settled()
    equal([sys.read(l).at, sys.read(l).data.ended], ['off', []], 'done never ran for the load that was dropped')
    equal(defects, [])
  })

  // ---- A change written as an edit of a draft ----

  test(`${name}: a draft's edit is the change, sharing what it did not touch and holding what is opaque as it is`, async (t) => {
    const { sys, defects } = make(t, kernel)
    const opaque = new Opaque(1)
    const runs = state()({
      data: {
        runs: { a: { status: 'running', steps: [1, 2] }, b: { status: 'running', steps: [3] } },
        other: { kept: [1] },
        handle: opaque,
        n: 0,
      },
      on: {
        FINISH: (event) => ({
          data: (draft) => {
            draft.runs[event.id].status = 'done'
            draft.runs[event.id].steps.push(9)
            draft.n += 1
          },
        }),
        NOTHING: () => ({ data: () => {} }),
        TOUCH: () => ({ data: (draft) => void (draft.handle.n = 2) }),
      },
    })
    const s = sys.start('runs', runs)
    await sys.settled()
    const before = sys.read(s).data
    sys.send(s, { type: 'FINISH', id: 'a' })
    await sys.settled()
    const after = sys.read(s).data
    equal(after.runs.a, { status: 'done', steps: [1, 2, 9] }, 'what was edited in place is changed')
    equal(after.n, 1)
    ok(after.runs.b === before.runs.b, 'a part the edit did not touch is the very value it was')
    ok(after.other === before.other, 'and so is a field it did not touch')
    ok(after.handle === opaque, 'what is opaque is held as it is, never copied')
    ok(Object.isFrozen(after.runs.a.steps), 'what the edit made is frozen once it is the state’s')
    ok(Object.isFrozen(before.runs.a.steps) && before.runs.a.steps.length === 2, 'and what was read is unchanged')

    sys.send(s, { type: 'NOTHING' })
    await sys.settled()
    ok(sys.read(s).data.runs === after.runs, 'an edit that changes nothing changes nothing')
    sys.send(s, { type: 'TOUCH' })
    await sys.settled()
    ok(
      sys.read(s).data.handle === opaque && opaque.n === 2,
      'an opaque value changed in place is the program’s to keep',
    )
    equal(defects, [])
  })

  test(`${name}: an edit that gives something back or removes a field fails its handler, which changes nothing`, async (t) => {
    const { sys, defects } = make(t, kernel)
    const s = sys.start(
      's',
      state()({
        data: { list: [1], n: 0 },
        on: {
          GIVES: () => ({ data: (draft) => draft.list.push(2) }),
          REMOVES: () => ({ data: (draft) => void delete draft.n }),
          LATER: () => ({ data: async (draft) => void (draft.n = 5) }),
          SETS: () => ({ data: { n: 7 } }),
        },
      }),
    )
    for (const type of ['GIVES', 'REMOVES', 'LATER']) sys.send(s, { type })
    await sys.settled()
    equal(sys.read(s).data, { list: [1], n: 0 }, 'none of them changed anything')
    equal(defects.length, 3, defects.join('; '))
    ok(/gives nothing back/.test(defects[0]) && /removed n/.test(defects[1]) && /gives nothing back/.test(defects[2]))
    sys.send(s, { type: 'SETS' })
    await sys.settled()
    equal(sys.read(s).data.n, 7, 'and a change of fields is a change as before')
  })

  test(`${name}: an edit in a move keeps what is on the path moved to and leaves what is left with its state`, async (t) => {
    const { sys, defects } = make(t, kernel)
    const s = sys.start(
      's',
      state()({
        data: { total: 0 },
        initial: 'a',
        states: {
          a: {
            data: { mine: 0 },
            on: {
              GO: () => ({
                at: 'b',
                data: (draft) => {
                  draft.total += 1
                  draft.mine += 1
                },
              }),
            },
          },
          b: { data: { theirs: 0 } },
        },
      }),
    )
    sys.send(s, { type: 'GO' })
    await sys.settled()
    equal(sys.read(s), { at: 'b', data: { total: 1, theirs: 0 } })
    equal(defects, [], 'the field of the state it left is no field it sets')
  })

  test(`${name}: an edit is the change in every handler that gives one, an answer's and a prepare's included`, async (t) => {
    const views = (_feature, _view, _args, rows) => (rows(['row']), () => {})
    const { sys, clock, defects } = make(t, kernel, { views })
    const add = (key) => (draft) => void draft.seen.push(key)
    const s = sys.start(
      's',
      state()({
        data: { seen: [] },
        holds: (hold) => ({
          h: hold({ acquire: () => 'held', release: () => {}, acquired: () => ({ data: add('acquired') }) }),
        }),
        follows: (follow) => ({
          f: follow({ feature: 'f', view: 'v', updated: () => ({ data: add('updated') }) }),
        }),
        initial: 'writing',
        states: {
          writing: {
            write: (write) => write({ work: () => 'x', done: () => ({ at: 'written', data: add('write') }) }),
          },
          written: {},
        },
        arms: { tick: { after: 1, expired: () => ({ data: add('expired') }) } },
        on: { GO: (_event, { arm }) => (arm('tick'), { data: add('on') }), INNER: () => {} },
        internal: { RAISED: () => ({ data: add('internal') }) },
        setup: ({ raise }) => void raise({ type: 'RAISED' }),
        answers: (answer) => ({
          NOW: () => answered(1, { data: add('answered') }),
          SLOW: answer('SLOW', {
            prepare: () => prepared(2, { data: add('prepared') }),
            work: (input) => input,
            done: (outcome) => answered(outcome.value, { data: add('done') }),
          }),
        }),
        loads: (load) => ({ l: load({ work: () => 'w', done: () => ({ data: add('load') }) }) }),
        run: (run) => run({ work: () => 'r', done: () => ({ data: add('run') }) }),
      }),
    )
    await sys.settled()
    sys.send(s, { type: 'GO' })
    await sys.settled()
    clock.advance(1)
    equal((await sys.ask(s, 'NOW', undefined).outcome).value, 1)
    equal((await sys.ask(s, 'SLOW', undefined).outcome).value, 2)
    await sys.settled()
    equal(
      [...sys.read(s).data.seen].sort(),
      ['acquired', 'answered', 'done', 'expired', 'internal', 'load', 'on', 'prepared', 'run', 'updated', 'write'],
      'each handler’s edit was made',
    )
    equal(defects, [])
  })

  test(`${name}: a draft of deep data shares what it did not touch`, async (t) => {
    const { sys, defects } = make(t, kernel)
    let deep = { leaf: 0 }
    for (let i = 0; i < 1_000; i++) deep = { next: deep }
    const s = sys.start(
      's',
      state()({
        data: { deep, n: 0 },
        on: { GO: () => ({ data: (draft) => void (draft.n = 1) }) },
      }),
    )
    sys.send(s, { type: 'GO' })
    await sys.settled()
    const after = sys.read(s).data
    equal(after.n, 1)
    ok(after.deep === deep, 'the deep field it did not touch is the very value it was')
    equal(defects, [])
  })

  // ---- An effect ----

  test(`${name}: an effect runs once the entering step has left, raises to its state, and is undone last first`, async (t) => {
    const { sys, defects } = make(t, kernel)
    const did = []
    let push
    const s = sys.start(
      's',
      state()({
        data: { seen: [], root: 'r' },
        initial: 'open',
        on: { CLOSE: () => ({ at: 'closed' }) },
        states: {
          open: {
            data: { tag: 'o' },
            effect: ({ data, raise, onExit, defer, signal }) => {
              did.push(['effect', data.root, data.tag])
              push = (what) => raise({ type: 'CHANGED', what })
              onExit(() => did.push('onExit', signal.aborted))
              const takeBack = defer(() => did.push('never'))
              defer(() => did.push('defer'))
              takeBack()
              return () => did.push('returned')
            },
            on: { CHANGED: (event, { data }) => ({ data: { seen: [...data.seen, event.what] } }) },
          },
          closed: {},
        },
      }),
    )
    await sys.settled()
    equal(did, [['effect', 'r', 'o']], 'it runs with the data the state was entered with')
    push('a')
    push('b')
    await sys.settled()
    equal(sys.read(s).data.seen, ['a', 'b'], 'what it raises is handled by the state, in order')
    sys.send(s, { type: 'CLOSE' })
    await sys.settled()
    equal(
      did.slice(1),
      ['returned', 'defer', 'onExit', true],
      'leaving undoes it, what it gave first and the rest last first',
    )
    push('c')
    await sys.settled()
    equal(sys.read(s).data.seen, ['a', 'b'], 'and what it raises after reaches nothing')
    equal(defects, [])
  })

  test(`${name}: an effect that throws has what it set up undone, and is a defect`, async (t) => {
    const { sys, defects } = make(t, kernel)
    const did = []
    sys.start(
      's',
      state()({
        effect: ({ onExit }) => {
          onExit(() => did.push('undone'))
          throw new Error('could not subscribe')
        },
      }),
    )
    await sys.settled()
    equal(did, ['undone'])
    equal(defects.length, 1)
    ok(/could not subscribe/.test(defects[0]), defects[0])
  })

  test(`${name}: an effect that gives what is no function is a defect, and a hold under its name is refused`, async (t) => {
    const { sys, defects } = make(t, kernel)
    sys.start('s', state()({ effect: () => 5 }))
    await sys.settled()
    equal(defects.length, 1)
    ok(/gives what lets go of it/.test(defects[0]), defects[0])
    throws(
      () =>
        state()({
          effect: () => undefined,
          holds: (hold) => ({ '@apackdev/state/effect': hold({ acquire: () => 1, release: () => {} }) }),
        }),
      /which is the name of its effect/,
    )
  })

  test(`${name}: a cleanup of an effect that throws is a defect, once every other has run`, async (t) => {
    const { sys, defects } = make(t, kernel)
    const did = []
    const s = sys.start(
      's',
      state()({
        initial: 'on',
        on: { OFF: () => ({ at: 'off' }) },
        states: {
          on: {
            effect: ({ onExit }) => {
              onExit(() => did.push('first set up'))
              onExit(() => {
                throw new Error('could not unsubscribe')
              })
              onExit(() => {
                throw new Error('could not close')
              })
            },
          },
          off: {},
        },
      }),
    )
    await sys.settled()
    sys.send(s, { type: 'OFF' })
    await sys.settled()
    equal([sys.read(s).at, did], ['off', ['first set up']])
    equal(defects.length, 1, defects.join('; '))
    ok(/could not close/.test(defects[0]), `the first to throw is the one said: ${defects[0]}`)
  })

  // ---- What work defers ----

  test(`${name}: what work defers runs last first when it ends, and when it is dropped, before it ends`, async (t) => {
    const { sys, defects } = make(t, kernel)
    const did = []
    const gate = later()
    const s = sys.start(
      's',
      state()({
        data: { done: null },
        initial: 'a',
        on: { LEAVE: () => ({ at: 'b' }) },
        states: {
          a: {
            loads: (load) => ({
              quick: load({
                work: (_input, { defer }) => {
                  defer(() => did.push('quick 1'))
                  const back = defer(() => did.push('taken back'))
                  defer(() => did.push('quick 2'))
                  back()
                  return 'q'
                },
                done: (outcome) => ({ data: { done: outcome.value } }),
              }),
              slow: load({
                work: async (_input, { defer }) => {
                  defer(() => did.push('slow'))
                  await gate.promise
                  did.push('slow ended')
                },
                done: () => {},
              }),
            }),
          },
          b: {},
        },
      }),
    )
    await new Promise((resolve) => setTimeout(resolve, 0))
    equal(did, ['quick 2', 'quick 1'], 'what ended ran its deferred, last first, and nothing it took back')
    sys.send(s, { type: 'LEAVE' })
    await new Promise((resolve) => setTimeout(resolve, 0))
    equal(did.at(-1), 'slow', 'work that is dropped runs what it deferred as it is told to stop')
    gate.resolve()
    await sys.settled()
    equal(did.slice(2), ['slow', 'slow ended'], 'and not again when it ends')
    equal(defects, [])
  })

  test(`${name}: a deferred cleanup that throws fails the work, once every other has run`, async (t) => {
    const { sys, defects } = make(t, kernel)
    const did = []
    const s = sys.start(
      's',
      state()({
        data: { failure: null },
        run: (run) =>
          run({
            work: (_input, { defer }) => {
              defer(() => did.push('first'))
              defer(() => {
                throw new Error('could not let go')
              })
              return 'value'
            },
            done: (outcome) => ({ data: { failure: outcome.ok ? null : outcome.failure.message } }),
          }),
      }),
    )
    await sys.settled()
    equal([sys.read(s).data.failure, did], ['could not let go', ['first']])
    equal(defects, [])
  })

  test(`${name}: work that throws or rejects runs what it deferred, and the first cleanup to throw is its failure`, async (t) => {
    const { sys, defects } = make(t, kernel)
    const did = []
    const failing = (load, name, work) =>
      load({ work, done: (outcome) => ({ data: { [name]: outcome.ok ? 'ok' : outcome.failure.message } }) })
    const s = sys.start(
      's',
      state()({
        data: { sync: null, async: null, both: null },
        loads: (load) => ({
          sync: failing(load, 'sync', (_input, { defer }) => {
            defer(() => did.push('sync'))
            throw new Error('threw')
          }),
          async: failing(load, 'async', async (_input, { defer }) => {
            defer(() => did.push('async'))
            await Promise.resolve()
            throw new Error('rejected')
          }),
          both: failing(load, 'both', (_input, { defer }) => {
            defer(() => {
              throw new Error('second to run')
            })
            defer(() => {
              throw new Error('first to run')
            })
            return 1
          }),
        }),
      }),
    )
    await sys.settled()
    equal(sys.read(s).data, { sync: 'threw', async: 'rejected', both: 'first to run' })
    equal([...did].sort(), ['async', 'sync'])
    equal(defects, [])
  })

  test(`${name}: the work of an answer, a write and a load each defer, and what they defer runs as each ends`, async (t) => {
    const { sys, defects } = make(t, kernel)
    const did = []
    const deferring =
      (what) =>
      (input, { defer }) => (defer(() => did.push(what)), input)
    const s = sys.start(
      's',
      state()({
        initial: 'writing',
        states: {
          writing: { write: (write) => write({ work: deferring('write'), done: () => ({ at: 'written' }) }) },
          written: {},
        },
        loads: (load) => ({ l: load({ work: deferring('load'), done: () => {} }) }),
        answers: (answer) => ({
          SLOW: answer('SLOW', { work: deferring('answer'), done: (outcome) => outcome.value }),
        }),
      }),
    )
    equal((await sys.ask(s, 'SLOW', 'x').outcome).value, 'x')
    await sys.settled()
    equal([...did].sort(), ['answer', 'load', 'write'])
    equal(defects, [])
  })

  test(`${name}: a cleanup that throws as its work is dropped is a defect, once every other has run`, async (t) => {
    const { sys, defects } = make(t, kernel)
    const did = []
    const gate = later()
    const s = sys.start(
      's',
      state()({
        initial: 'on',
        on: { OFF: () => ({ at: 'off' }) },
        states: {
          on: {
            run: (run) =>
              run({
                work: async (_input, { defer }) => {
                  defer(() => did.push('first deferred'))
                  defer(() => {
                    throw new Error('could not unlock')
                  })
                  await gate.promise
                },
                done: () => {},
              }),
          },
          off: {},
        },
      }),
    )
    await new Promise((resolve) => setTimeout(resolve, 0))
    sys.send(s, { type: 'OFF' })
    await new Promise((resolve) => setTimeout(resolve, 0))
    equal(did, ['first deferred'])
    equal(defects.length, 1, defects.join('; '))
    ok(/the work of s failed outside its outcome: could not unlock/.test(defects[0]), defects[0])
    gate.resolve()
    await sys.settled()
    equal(defects.length, 1, 'and it is reported once, not again as the work ends')
  })

  test(`${name}: what work defers once it was dropped runs at once`, async (t) => {
    const { sys } = make(t, kernel)
    const did = []
    let deferLater
    const gate = later()
    const s = sys.start(
      's',
      state()({
        initial: 'on',
        on: { OFF: () => ({ at: 'off' }) },
        states: {
          on: {
            run: (run) =>
              run({
                work: async (_input, { defer }) => {
                  deferLater = defer
                  await gate.promise
                },
                done: () => {},
              }),
          },
          off: {},
        },
      }),
    )
    await new Promise((resolve) => setTimeout(resolve, 0))
    sys.send(s, { type: 'OFF' })
    await new Promise((resolve) => setTimeout(resolve, 0))
    const takeBack = deferLater(() => did.push('late'))
    takeBack()
    equal(did, ['late'], 'it ran as it was deferred, and taking it back after does nothing')
    gate.resolve()
    await sys.settled()
    equal(did, ['late'], 'and it ran once')
  })

  // ---- A step on entry ----

  test(`${name}: entered runs as a step once the entering step has handled what it had, and may move`, async (t) => {
    const { sys, defects } = make(t, kernel)
    const order = []
    const s = sys.start(
      's',
      state()({
        data: { ready: false, count: 0 },
        initial: 'loading',
        on: { AGAIN: () => ({ at: 'loading' }) },
        states: {
          loading: {
            setup: () => void order.push('setup'),
            entered: ({ data }) => (
              order.push('entered'),
              { at: data.ready ? 'shown' : 'empty', data: { count: data.count + 1 } }
            ),
          },
          shown: {},
          empty: { entered: () => (order.push('empty entered'), undefined) },
        },
      }),
    )
    await sys.settled()
    equal(sys.read(s), { at: 'empty', data: { ready: false, count: 1 } }, 'what it gave is the change')
    equal(order, ['setup', 'entered', 'empty entered'], 'after setup, and each state entered runs its own')
    sys.send(s, { type: 'AGAIN' })
    await sys.settled()
    equal(sys.read(s).data.count, 2, 'entering again runs it again')
    sys.send(s, { type: '@apackdev/state/entered loading' })
    await sys.settled()
    equal(sys.read(s).data.count, 2, 'what is sent from outside under its event is not it')
    equal(defects, [])
  })

  test(`${name}: entered does not run for a state left before its turn came`, async (t) => {
    const { sys } = make(t, kernel)
    const ran = []
    const s = sys.start(
      's',
      state()({
        initial: 'a',
        on: { GO: (_event, { raise }) => (raise({ type: 'AWAY' }), { at: 'b' }), AWAY: () => ({ at: 'c' }) },
        states: { a: {}, b: { entered: () => void ran.push('b') }, c: {} },
      }),
    )
    sys.send(s, { type: 'GO' })
    await sys.settled()
    equal([sys.read(s).at, ran], ['c', []])
  })

  // ---- A name told and asked alike ----

  test(`${name}: in a net a peer is told and asked by its name, resolved, and a state of the system by its own`, async (t) => {
    const window = make(t, kernel)
    const backend = make(t, kernel)
    backend.sys.start('pack/brain', state()({ answers: { COUNT: () => 3 } }))
    window.sys.attach(backend.sys.port)
    const heard = []
    window.sys.peer('pack/shell', (event) => void heard.push(event.type))
    const local = window.sys.start(
      'pack/log',
      state()({ data: { n: 0 }, on: { LINE: (_e, { data }) => ({ data: { n: data.n + 1 } }) } }),
    )
    const s = window.sys.start(
      'pack/notes',
      stateIn({ resolve: (bare) => `pack/${bare}`, peers: { shell: true, brain: true } })()({
        data: { counted: null },
        on: { GO: (_event, { tell }) => (tell('shell', { type: 'HELLO' }), tell('log', { type: 'LINE' })) },
        loads: (load) => ({
          n: load({
            work: (_input, { ask }) => ask('brain', 'COUNT', undefined),
            done: (outcome) => ({ data: { counted: outcome.value } }),
          }),
        }),
      }),
    )
    window.sys.send(s, { type: 'GO' })
    await window.sys.settled()
    await backend.sys.settled()
    await window.sys.settled()
    equal(heard, ['HELLO'], 'a peer’s name is the peer, resolved')
    equal(window.sys.read(local).data.n, 1, 'and a state’s name is the state')
    equal(window.sys.read(s).data.counted, { ok: true, value: 3 }, 'and work asks a peer by its name')
  })

  test(`${name}: a name a net is given as a peer is one only where it is listed as true`, async (t) => {
    const { sys, defects } = make(t, kernel)
    const notes = sys.start(
      'notes',
      state()({ data: { saved: 0 }, on: { SAVE: (_e, { data }) => ({ data: { saved: data.saved + 1 } }) } }),
    )
    const s = sys.start(
      'page',
      stateIn({ peers: { notes: undefined, shell: false, log: 1 } })()({
        data: {},
        on: { GO: (_e, { tell }) => void tell('notes', { type: 'SAVE' }) },
      }),
    )
    sys.send(s, { type: 'GO' })
    await sys.settled()
    equal(sys.read(notes).data.saved, 1, 'what is told by a name listed as anything but true reaches the state')
    equal(defects, [])
  })

  test(`${name}: a system runs no name as both a state of its own and a peer`, (t) => {
    const { sys } = make(t, kernel)
    const notes = state()({ data: {} })
    // What a definition is given may be wider than the compiler saw, as a value made elsewhere is
    const wider = { window: true, notes: true }
    const page = stateIn({ peers: wider })()({ data: {} })
    sys.start('notes', notes)
    throws(() => sys.start('page', page), /page says notes is a peer, and notes is a state of this system/)
    equal(sys.read({ ref: 'page' }), undefined, 'and the definition that names it is not started')
    throws(() => sys.peer('notes', () => {}), /notes is a state of this system/, 'nor is a peer named for it')

    const other = make(t, kernel).sys
    other.start('page', page)
    throws(() => other.start('notes', notes), /page says notes is a peer/, 'a state named after a running one’s peer')
    other.peer('shell', () => {})
    throws(() => other.start('shell', notes), /shell is a peer of this system/, 'or after a peer of the system')
    other.stop({ ref: 'page' })
    other.start('notes', notes)
    ok(other.read({ ref: 'notes' }) !== undefined, 'and once the state that named it is gone, the name is free')

    const third = make(t, kernel).sys
    third.start('pack/log', notes)
    const resolved = stateIn({ resolve: (bare) => `pack/${bare}`, peers: { log: true } })()({ data: {} })
    throws(
      () => third.start('pack/page', resolved),
      /pack\/page says pack\/log is a peer/,
      'a peer is the name resolved',
    )
  })

  // ---- A state another started, by the state that started it ----

  test(`${name}: a system reaches a state another started by its starter, its name and its key`, async (t) => {
    const { sys } = make(t, kernel)
    const kid = state()({ data: { n: 0 }, on: { INC: (_e, { data }) => ({ data: { n: data.n + 1 } }) } })
    const parent = sys.start(
      'p',
      state()({
        data: { keys: ['a/b'] },
        starts: (start) => ({ one: start({ state: kid }), many: start({ each: (data) => data.keys, state: kid }) }),
      }),
    )
    await sys.settled()
    const [one, many] = [sys.child(parent, 'one'), sys.child(parent, 'many', 'a/b')]
    equal([one.ref, many.ref], ['p/one', 'p/many/a%2Fb'])
    sys.send(many, { type: 'INC' })
    await sys.settled()
    equal(sys.read(many).data.n, 1)
  })
}
