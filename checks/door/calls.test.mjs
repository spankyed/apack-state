// What the door's builders of calls and timers hand a kernel, on both kernels: a timer of each kind with and without
// options, a call's handlers given what it was called with or nothing, and a call written as an ask, whose `done` is
// given how the ask ended.
//
//   node --test 'checks/**/*.test.mjs'
import { deepStrictEqual as equal, ok } from 'node:assert'
import { test } from 'node:test'
import { bench, of, only } from '../../conformance/bench.ts'
import { state } from '../../door/index.ts'
import { host } from '../../host/index.ts'
import { core } from '../../core/index.ts'
import { reference } from '../../reference/index.ts'

/** What a reader is shown, as plain objects: it keeps its keys in tables with no prototype. */
const plain = (value) => JSON.parse(JSON.stringify(value))

const kernels = [
  ['the reference', reference],
  ['core', core],
]

for (const [name, kernel] of kernels) {
  test(`${name}: a timer built with no options, or with some, is armed by its kind`, () => {
    const timers = state()({
      arms: ({ single, each }) => ({ bare: single(), keyed: each(), slow: single({ after: 3, expired: undefined }) }),
      on: {
        GO: (_event, { arm }) => (arm('bare', 1), arm('keyed', 'x', 2), arm('slow')),
      },
    })
    const b = bench(kernel)
    b.start('s', timers)
    const out = b.event('s', 'GO')
    equal(
      [plain(b.read('s')?.armed), of(out, 'timer').map((timer) => timer.after), of(out, 'defect')],
      [{ bare: true, keyed: { x: true }, slow: true }, [1, 2, 3], []],
      'one with no key and one for each key, waiting as long as it is armed for or its options say',
    )
    const expired = b.step({ kind: 'expired', timer: of(out, 'timer')[0].timer })
    equal(
      [b.read('s')?.armed.bare, of(expired, 'defect')],
      [false, []],
      'and one whose options say nothing more of it is taken back as it expires',
    )
  })

  test(`${name}: what is no table of options, or not where the builder reads it, is handed on to the kernel, which refuses it`, () => {
    for (const [what, build] of [
      ['a timer', { arms: ({ single }) => ({ t: single(5) }) }],
      ['a call', { calls: ({ single }) => ({ c: single(5) }) }],
      ['an ask', { calls: ({ single }) => ({ c: single('svc', 'GET', 5) }) }],
      // Its own work is built from one argument and an ask from three: two are neither, whatever the first is
      ['two arguments', { calls: ({ single }) => ({ c: single({ work: () => {} }, 'GET') }) }],
    ]) {
      const b = bench(kernel)
      const out = b.start('s', state()(build))
      ok(b.read('s') === undefined && of(out, 'defect').length === 1, `${what} is not started`)
    }
  })

  test(`${name}: a call's handlers are given what it was called with, under input, or nothing`, () => {
    const seen = []
    const look = (what) => (_update, scope) => void seen.push([what, 'input' in scope, scope.input])
    const work = () => {}
    const calls = state()({
      calls: ({ single, each }) => ({
        one: single({ work, progress: look('progress'), done: look('done') }),
        keyed: each({ work, done: look('keyed done') }),
      }),
      on: {
        NONE: (_event, { call }) => call('one'),
        SOME: (_event, { call }) => call('one', { n: 1 }),
        KEYED: (_event, { call }) => call('keyed', 'k', 2),
      },
    })
    const b = bench(kernel)
    b.start('s', calls)
    for (const type of ['NONE', 'SOME', 'KEYED']) {
      const launched = only(b.event('s', type), 'launch')
      b.step({ kind: 'progress', work: launched.work, updates: ['u'] })
      b.settle(launched.work)
    }
    equal(
      seen,
      [
        ['progress', false, undefined],
        ['done', false, undefined],
        ['progress', true, { n: 1 }],
        ['done', true, { n: 1 }],
        ['keyed done', true, 2],
      ],
      'a call called with nothing is given no input, and one called with something is given it as it was called',
    )
  })

  test(`${name}: a call written as an ask asks with what it was called with, or with nothing, and is given how it ended`, () => {
    const ended = []
    const asks = state()({
      calls: ({ single }) => ({
        get: single('svc', 'GET', { done: (outcome) => void ended.push(outcome) }),
      }),
      on: {
        NONE: (_event, { call }) => call('get'),
        SOME: (_event, { call }) => call('get', { id: 1 }),
      },
    })
    const b = bench(kernel)
    b.start('s', asks)
    const bare = only(b.event('s', 'NONE'), 'launch')
    b.settle(bare.work, { ok: true, value: { ok: true, value: 5 } })
    const given = only(b.event('s', 'SOME'), 'launch')
    const failure = { kind: 'failed', message: 'no' }
    b.settle(given.work, { ok: false, failure })
    equal(
      [bare.input, given.input, ended],
      [
        {},
        { id: 1 },
        [
          { ok: true, value: 5 },
          { ok: false, failure },
        ],
      ],
      'an ask called with nothing asks with no args, and its done is given the answer, or the work’s failure as the ask’s',
    )
  })

  test(`${name}: a call written as an ask is given what the ask reports, in order, before how it ended`, async () => {
    const seen = []
    const h = host({
      kernel,
      store: { watermark: false, unit: (run) => run(), committed: () => 0, durable: () => 0, watch: () => () => {} },
      clock: { now: () => 0, after: () => () => {} },
    })
    h.start(
      'svc',
      state()({
        answers: {
          SYNC: {
            prepare: () => undefined,
            work: (_input, { progress }) => (progress(1), progress(2), 'synced'),
            done: (outcome) => outcome.ok && outcome.value,
          },
        },
      }),
    )
    h.start(
      's',
      state()({
        calls: ({ single }) => ({
          sync: single('svc', 'SYNC', {
            progress: (update) => void seen.push(update),
            done: (outcome) => void seen.push(outcome),
          }),
          quiet: single('svc', 'SYNC', { done: (outcome) => void seen.push(outcome) }),
        }),
        on: { GO: (_event, { call }) => call('sync'), QUIET: (_event, { call }) => call('quiet') },
      }),
    )
    await h.send('s', { type: 'GO' })
    await h.settled()
    await h.send('s', { type: 'QUIET' })
    await h.settled()
    equal(
      seen,
      [1, 2, { ok: true, value: 'synced' }, { ok: true, value: 'synced' }],
      'each update as its own step, and one with no step for them is given its end alone',
    )
  })
}
