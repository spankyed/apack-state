// A definition that says what it can reach, on the reference: every name a handler tells, every name its work asks
// and every feature it follows is the name `resolve` gives, wherever in the definition the handler is.
//
//   node --test 'checks/**/*.test.mjs'
import { deepStrictEqual as equal } from 'node:assert'
import { test } from 'node:test'
import { bench, of, only } from '../../conformance/bench.ts'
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

  test(`${name}: a definition given no resolve tells the names it wrote`, () => {
    const plain = stateIn()()({ on: { GO: (_event, { tell }) => tell({ peer: 'window' }, { type: 'HI' }) } })
    const b = bench(kernel)
    b.start('s', plain)
    equal(only(b.event('s', 'GO'), 'send').peer, 'window', 'as it wrote it')
  })
}
