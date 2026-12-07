// A definition that says what it can reach, on the reference: every name a handler tells, every name its work asks
// and every feature it follows is the name `resolve` gives, wherever in the definition the handler is.
//
//   node --test 'checks/**/*.test.mjs'
import { deepStrictEqual as equal, throws } from 'node:assert'
import { test } from 'node:test'
import { bench, logOf, of, only } from '../../conformance/bench.ts'
import { state, stateIn } from '../../door/index.ts'
import { reference } from '../../reference/index.ts'

const kernels = [['the reference', reference]]
const OK = { ok: true }

for (const [name, kernel] of kernels) {
  test(`${name}: a handler of every kind tells, asks and follows by the name it was resolved to`, () => {
    const resolved = []
    const define = stateIn((bare) => (resolved.push(bare), `pack/${bare}`))()
    /** What every handler does: tells a state by its bare name where it is, and a peer the same. */
    const says = (where) => (scope) => {
      scope.tell('log', { type: 'FROM', where })
      scope.tell({ peer: 'window' }, { type: 'FROM', where })
    }
    const at =
      (where, place) =>
      (...given) =>
        void says(where)(given[place])
    const asked = []
    const work = async (_input, { ask }) => void asked.push(await ask('log', 'COUNT', undefined))
    const kid = state()({ data: { told: 0 }, on: { ANY: (_e, { data }) => ({ data: { told: data.told + 1 } }) } })
    const all = define({
      data: { n: 0 },
      setup: at('setup', 0),
      on: {
        GO: at('on', 1),
        RAISE: (_event, { raise }) => raise({ type: 'INNER' }),
        ARM: (_event, { arm }) => arm('t'),
        KID: (_event, { tell, child }) => tell(child('kid'), { type: 'ANY' }),
        IN: () => ({ at: 'in' }),
      },
      internal: { INNER: at('internal', 1) },
      answers: (answer) => ({
        NOW: (_args, scope) => (says('answer')(scope), 'now'),
        SLOW: answer('SLOW', {
          prepare: (_args, scope) => (says('prepare')(scope), 1),
          work,
          done: at('answer done', 1),
        }),
      }),
      arms: { t: { after: 1, expired: at('expired', 0) } },
      holds: (hold) => ({
        h: hold({ acquire: () => 1, release: () => {}, acquired: at('acquired', 0) }),
        bad: hold({ acquire: () => 1, release: () => {}, failed: at('failed', 1) }),
      }),
      run: (run) => run({ work, progress: at('run progress', 1), done: at('run done', 1) }),
      follows: (follow) => ({ rows: follow({ feature: 'notes', view: 'all', updated: at('updated', 1) }) }),
      loads: (load) => ({ page: load({ work, progress: at('load progress', 1), done: at('load done', 1) }) }),
      starts: (start) => ({ kid: start({ state: kid }) }),
      initial: 'out',
      states: {
        out: {},
        in: { setup: at('inner setup', 0), write: (write) => write({ work, done: at('write done', 1) }) },
      },
    })
    const log = state()({
      data: { from: [] },
      on: { FROM: (event, { data }) => ({ data: { from: [...data.from, event.where] } }) },
      answers: { COUNT: (_args, { data }) => data.from.length },
    })

    const b = bench(kernel)
    b.start('pack/log', log)
    const started = b.start('pack/all', all)
    equal(only(started, 'follow').feature, 'pack/notes', 'the feature it follows is the one it resolved to')
    const [run, page] = of(started, 'launch')
    const [held, bad] = of(started, 'acquire').map((acquire) => acquire.hold)
    b.event('pack/all', 'GO')
    b.event('pack/all', 'RAISE')
    b.step({ kind: 'expired', timer: only(b.event('pack/all', 'ARM'), 'timer').timer })
    b.ask('pack/all', 'NOW', 'me')
    const slow = only(b.ask('pack/all', 'SLOW', 'you'), 'launch')
    b.settle(slow.work)
    b.step({ kind: 'acquired', hold: held, outcome: OK })
    b.step({ kind: 'acquired', hold: bad, outcome: { ok: false, failure: { kind: 'failed', message: 'no' } } })
    for (const launch of [run, page]) {
      b.step({ kind: 'progress', work: launch.work, updates: [1] })
      b.settle(launch.work)
    }
    b.step({ kind: 'view', follow: only(started, 'follow').follow, rows: [] })
    b.settle(only(b.event('pack/all', 'IN'), 'launch').work)
    b.event('pack/all', 'KID')

    const every = [
      'setup',
      'on',
      'internal',
      'expired',
      'answer',
      'prepare',
      'answer done',
      'acquired',
      'failed',
      'run progress',
      'run done',
      'load progress',
      'load done',
      'updated',
      'inner setup',
      'write done',
    ]
    equal(b.read('pack/log')?.data.from, every, 'each told the state the name resolves to, from where it is')
    equal(
      of(b.all, 'send').map((send) => [send.peer, send.event.where]),
      every.map((where) => ['pack/window', where]),
      'and the peer the name resolves to',
    )
    equal(b.read('pack/all/kid')?.data.told, 1, 'an address `child` gave is told as it is')
    equal(new Set(resolved), new Set(['log', 'window', 'notes']), 'and is not handed to resolve')

    // What work asks is asked of the name it resolves to
    const asks = []
    const scope = { signal: { aborted: false }, progress: () => {}, ask: async (to, ask) => (asks.push([to, ask]), OK) }
    return Promise.all([run, page, slow].map((launch) => launch.fn(launch.input, scope))).then(() => {
      equal(asks, Array(3).fill(['pack/log', 'COUNT']), 'by its own work, a read’s and an answer’s')
      equal(asked, [OK, OK, OK], 'and is given how the ask ended')
    })
  })

  test(`${name}: a scope handed on by a spread has every member, in a handler and in work`, async () => {
    const define = stateIn((bare) => `pack/${bare}`)()
    const helper = (scope) => scope.tell({ peer: 'window' }, { type: 'FROM', n: scope.data.n })
    const seen = []
    const spread = define({
      data: { n: 1 },
      on: { GO: (_event, scope) => helper({ ...scope, extra: 1 }) },
      // Work with no `done`, which asks
      run: (run) =>
        run({
          work: async (_input, scope) => {
            const all = { ...scope }
            seen.push(typeof all.signal, typeof all.progress)
            await all.ask('log', 'X', undefined)
          },
        }),
    })
    const b = bench(kernel)
    const launch = only(b.start('pack/s', spread), 'launch')
    equal(only(b.event('pack/s', 'GO'), 'send'), { kind: 'send', peer: 'pack/window', event: { type: 'FROM', n: 1 } })
    const asks = []
    await launch.fn(launch.input, { signal: {}, progress: () => {}, ask: async (to) => void asks.push(to) })
    equal([seen, asks], [['object', 'function'], ['pack/log']], 'work is handed all it was given, and asks by the name')
  })

  test(`${name}: a name that resolve refuses fails its handler, though the handler caught it`, () => {
    const refusing = (bare) => {
      if (bare === 'nobody') throw new Error('no feature nobody')
      return `pack/${bare}`
    }
    const state = stateIn(refusing)()({
      data: { n: 0 },
      on: {
        GO: (event, { tell, data }) => {
          try {
            if (event.peer) tell({ peer: 'nobody' }, { type: 'X' })
            else tell('nobody', { type: 'X' })
          } catch {
            // Caught, and it has failed all the same
          }
          tell({ peer: 'window' }, { type: 'X' })
          return { data: { n: data.n + 1 } }
        },
        FINE: (_event, { data }) => ({ data: { n: data.n + 1 } }),
      },
    })
    const b = bench(kernel)
    b.start('pack/s', state)
    for (const peer of [false, true]) {
      const refused = b.event('pack/s', { type: 'GO', peer })
      equal(
        [logOf(refused)?.handled.map((handled) => handled.outcome), of(refused, 'send'), b.read('pack/s')?.data.n],
        [['threw'], [], 0],
        'the handler has failed, and nothing it did is kept',
      )
      equal(of(refused, 'defect').length, 1, 'with one defect, which says what resolve said')
    }
    b.event('pack/s', 'FINE')
    equal(b.read('pack/s')?.data.n, 1, 'and the handler after it is not failed by it')
  })

  test(`${name}: an address a state was given by child is told as it is from any handler of it`, () => {
    const resolved = []
    const kid = state()({ data: { told: 0 }, on: { ANY: (_e, { data }) => ({ data: { told: data.told + 1 } }) } })
    const keeper = stateIn((bare) => (resolved.push(bare), `pack/${bare}`))()({
      data: { kid: null, keys: ['a/b'] },
      starts: (start) => ({ kid: start({ state: kid }), each: start({ each: (data) => data.keys, state: kid }) }),
      on: {
        KEEP: (_event, { child }) => ({ data: { kid: [child('kid'), child('each', 'a/b')] } }),
        TELL: (_event, { tell, data }) => data.kid.forEach((address) => tell(address, { type: 'ANY' })),
        // A name that only begins as the address does is a name
        NEAR: (_event, { tell }) => tell('pack/pother', { type: 'ANY' }),
      },
    })
    const b = bench(kernel)
    b.start('pack/p', keeper)
    b.start('pack/pack/pother', kid)
    b.event('pack/p', 'KEEP')
    b.event('pack/p', 'TELL')
    b.event('pack/p', 'TELL')
    equal(
      [b.read('pack/p/kid')?.data.told, b.read('pack/p/each/a%2Fb')?.data.told, resolved],
      [2, 2, []],
      'each is told, in a handler that did not ask for it, and resolve is handed neither',
    )
    b.event('pack/p', 'NEAR')
    equal([b.read('pack/pack/pother')?.data.told, resolved], [1, ['pack/pother']], 'what is not under it is a name')
  })

  test(`${name}: a feature that is no text is refused as it is by a state with no net`, () => {
    const follows = (make) =>
      make({ follows: (follow) => ({ r: follow({ feature: 7, view: 'all', updated: () => {} }) }) })
    const started = (def) => of(bench(kernel).start('pack/s', def), 'defect').map((defect) => defect.message)
    let plain
    let named
    try {
      plain = started(follows(state()))
    } catch (error) {
      plain = error.message
    }
    try {
      named = started(follows(stateIn((bare) => `pack/${bare}`)()))
    } catch (error) {
      named = error.message
    }
    equal(named, plain, 'what it is told is what the other is told')
    throws(() => equal(plain, []), 'and it is told something')
  })

  test(`${name}: a definition given no resolve tells the names it wrote`, () => {
    const plain = stateIn()()({ on: { GO: (_event, { tell }) => tell({ peer: 'window' }, { type: 'HI' }) } })
    const b = bench(kernel)
    b.start('s', plain)
    equal(only(b.event('s', 'GO'), 'send').peer, 'window', 'as it wrote it')
  })
}
