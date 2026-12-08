// Work: declared, launched by an output, applied in a step of its own, and awaited when it is dropped.
import { answered, define, type Outcome } from '../contract/index.ts'
import { answersTo, bench, logOf, of, only, type Case } from './bench.ts'
import { equal, ok } from './expect.ts'

export const work: readonly Case[] = [
  // holds: work.declared
  // holds: step.withdraws-what-it-ends
  {
    name: 'the run of a state its own step enters and leaves is not launched, and one entered before is aborted',
    run: (kernel) => {
      const ran: string[] = []
      const run = (): void => void ran.push('run')
      const state = define({
        initial: 'a',
        on: { RUN: () => ({ at: 'running' }), PASS: (_event, { raise }) => (raise({ type: 'ON' }), { at: 'running' }) },
        states: {
          a: {},
          running: { run: { work: run, done: () => void ran.push('done') }, internal: { ON: () => ({ at: 'a' }) } },
        },
      })
      const b = bench(kernel)
      b.start('s', state)
      const passed = b.event('s', 'PASS')
      equal(
        [of(passed, 'launch'), of(passed, 'abort'), of(passed, 'defect'), b.read('s')?.at],
        [[], [], [], 'a'],
        'a state entered and left in one step launches its run not at all, so it never runs',
      )
      ok(kernel.idle(b.config), 'and nothing is owed for it')
      const launched = only(b.event('s', 'RUN'), 'launch')
      equal(of(b.event('s', 'PASS'), 'abort'), [{ kind: 'abort', id: launched.work }], 'one entered before is aborted')
      equal(ran, [], 'and no done runs for either')
    },
  },

  // holds: work.declared
  {
    name: 'declared work is launched by the step that asks for it, and what it gives is applied in a step of its own',
    run: (kernel) => {
      const write = (input: unknown): unknown => input
      const state = define({
        data: { path: '/a', result: null },
        initial: 'idle',
        states: {
          idle: { on: { SAVE: () => ({ at: 'saving' }) } },
          saving: {
            write: {
              args: (data) => ({ to: data['path'] }),
              work: write,
              done: (outcome) => ({ at: 'idle', data: { result: outcome.ok ? outcome.value : 'failed' } }),
            },
          },
        },
      })
      const b = bench(kernel)
      equal(of(b.start('s', state), 'launch'), [], 'nothing is launched before a state asks for it')

      const asked = b.event('s', 'SAVE')
      const launch = only(asked, 'launch')
      ok(launch.fn === write, 'the step that enters the state launches its work, as an output')
      equal(launch.input, { to: '/a' }, 'given what its args make of the data')
      equal(
        b.read('s'),
        { at: 'saving', data: { path: '/a', result: null }, pending: {}, armed: {} },
        'and nothing of the work is applied yet',
      )

      const done = b.settle(launch.work, { ok: true, value: 'written' })
      equal(logOf(done)?.number, (logOf(asked)?.number as number) + 1, 'what it gives is applied in the next step')
      equal(
        logOf(done)?.handled,
        [{ ref: 's', kind: 'done', name: 'write', outcome: 'ok', since: logOf(asked)?.number }],
        'by its done, which says the step its work was launched in',
      )
      equal(
        b.read('s'),
        { at: 'idle', data: { path: '/a', result: 'written' }, pending: {}, armed: {} },
        'which makes its change',
      )
    },
  },

  // holds: work.dropped-is-awaited
  {
    name: 'work that is dropped is aborted, what it gives is ignored, and it is not ended before it settles',
    run: (kernel) => {
      let dones = 0
      const state = define({
        initial: 'a',
        states: {
          a: { run: { work: () => {}, done: () => void dones++ }, on: { LEAVE: () => ({ at: 'b' }) } },
          b: { run: { work: () => {}, done: () => void dones++ } },
        },
      })
      const b = bench(kernel)
      const first = only(b.start('s', state), 'launch').work
      const left = b.event('s', 'LEAVE')
      equal(of(left, 'abort'), [{ kind: 'abort', id: first }], 'leaving its state aborts its signal')
      const second = only(left, 'launch').work

      const stopped = b.stop()
      equal(of(stopped, 'abort'), [{ kind: 'abort', id: second }], 'a stop aborts what is in flight')
      equal(of(stopped, 'stopped'), [], 'and has not finished')
      ok(!kernel.idle(b.config), 'the system is not idle while dropped work has not settled')

      equal(of(b.settle(first, { ok: true, value: 1 }), 'stopped'), [], 'one piece settling does not finish the stop')
      ok(!kernel.idle(b.config), 'nor make the system idle')
      equal(of(b.settle(second, { ok: true, value: 2 }), 'stopped').length, 1, 'the last piece settling does')
      ok(kernel.idle(b.config), 'and the system is idle')
      equal(dones, 0, 'what dropped work gave was ignored')
    },
  },

  // holds: write.is-a-state
  {
    name: 'an answer’s done is a move like any other beside a write, so which settles first decides',
    run: (kernel) => {
      const state = define({
        initial: 'w',
        answers: { SLOW: { work: () => {}, done: () => answered('saved', { at: 'idle' }) } },
        states: { w: { write: { work: () => {}, done: () => ({ at: 'idle' }) } }, idle: {} },
      })
      const kindOf = (outcome: Outcome | undefined): string =>
        outcome === undefined ? 'none' : outcome.ok ? 'ok' : outcome.failure.kind

      const first = bench(kernel)
      const write = only(first.start('s', state), 'launch').work
      const slow = only(first.ask('s', 'SLOW', 'asker'), 'launch').work
      const early = first.settle(slow)
      equal(
        [kindOf(answersTo(early, 'asker')[0]), of(early, 'defect').length, first.read('s')?.at],
        ['failed', 1, 'w'],
        'a done that would leave a state whose write has not settled is refused, and its ask fails',
      )
      first.settle(write)
      equal(first.read('s')?.at, 'idle', 'and the write’s done still makes its move')

      const second = bench(kernel)
      const before = only(second.start('s', state), 'launch').work
      const after = only(second.ask('s', 'SLOW', 'asker'), 'launch').work
      second.settle(before)
      equal(
        [answersTo(second.settle(after), 'asker'), second.read('s')?.at],
        [[{ ok: true, value: 'saved' }], 'idle'],
        'once the write has settled the same done is taken',
      )
    },
  },

  // holds: write.is-a-state
  {
    name: 'a write is launched when its state is entered, and the state is left only by the write’s done',
    run: (kernel) => {
      let dones = 0
      const state = define({
        data: { n: 0 },
        initial: 'idle',
        on: { RESET: () => ({ at: 'idle' }), AGAIN: () => ({ at: 'saving' }), TOUCH: () => ({ data: { n: 1 } }) },
        states: {
          idle: { on: { SAVE: () => ({ at: 'saving' }) } },
          saving: {
            on: { CANCEL: () => ({ at: 'idle' }) },
            write: {
              work: () => {},
              done: () => {
                dones++
                return { at: 'idle' }
              },
            },
          },
        },
      })
      const b = bench(kernel)
      b.start('s', state)
      const first = only(b.event('s', 'SAVE'), 'launch').work

      for (const type of ['RESET', 'CANCEL', 'AGAIN']) {
        const out = b.event('s', type)
        equal(b.read('s')?.at, 'saving', `${type} does not leave the state while its write is in flight`)
        equal(of(out, 'defect').length, 1, `${type} is refused, and reported`)
        equal([of(out, 'abort'), of(out, 'launch')], [[], []], `${type} aborts nothing and launches nothing`)
      }
      b.event('s', 'TOUCH')
      equal(
        b.read('s'),
        { at: 'saving', data: { n: 1 }, pending: {}, armed: {} },
        'a change that stays in the state is made',
      )

      b.settle(first)
      equal([b.read('s')?.at, dones], ['idle', 1], 'the write’s done leaves the state')

      const second = only(b.event('s', 'SAVE'), 'launch').work
      ok(second !== first, 'entering the state again launches a write again')
      const stopping = b.stop()
      equal(of(stopping, 'abort'), [{ kind: 'abort', id: second }], 'a stop gives the write up')
      const stopped = only(b.settle(second), 'stopped')
      equal(stopped.gaveUp.length, 1, 'and says so when it finishes')
      equal(dones, 1, 'and its done does not run')

      const failing = define({
        initial: 'saving',
        states: {
          saving: {
            on: { OUT: () => ({ at: 'idle' }) },
            write: {
              work: () => {},
              done: () => {
                throw new Error('broke')
              },
            },
          },
          idle: {},
        },
      })
      const f = bench(kernel)
      const write = only(f.start('f', failing), 'launch').work
      f.event('f', 'OUT')
      equal(f.read('f')?.at, 'saving', 'a write whose done will fail holds its state the same until it settles')
      equal(of(f.settle(write), 'defect').length, 1, 'a done that fails is reported')
      equal(f.read('f')?.at, 'saving', 'and makes no move')
      f.event('f', 'OUT')
      equal(f.read('f')?.at, 'idle', 'the write is over, so the state is left as any other is')
    },
  },

  // holds: work.unhandled-failure-is-a-defect
  {
    name: 'a failure nothing was declared to handle is a defect: standing work, an acquire, a release',
    run: (kernel) => {
      const broke = { ok: false, failure: { kind: 'failed', message: 'broke' } } as const
      const holds = { h: { acquire: () => {}, release: () => {} } }
      const state = define({
        initial: 'a',
        on: { A: () => ({ at: 'a' }), B: () => ({ at: 'b' }) },
        states: { a: { run: { work: () => {} }, holds }, b: { holds } },
      })
      const b = bench(kernel)
      const started = b.start('s', state)
      const failures = [
        b.settle(only(started, 'launch').work, broke),
        b.step({ kind: 'acquired', hold: only(started, 'acquire').hold, outcome: broke }),
      ]
      const next = only(b.event('s', 'B'), 'acquire').hold
      b.step({ kind: 'acquired', hold: next, outcome: { ok: true } })
      failures.push(b.step({ kind: 'released', hold: only(b.event('s', 'A'), 'release').hold, outcome: broke }))

      for (const [index, what] of ['standing work with no done', 'an acquire with no failed', 'a release'].entries()) {
        const out = failures[index] ?? []
        const [reported] = of(out, 'defect')
        equal([of(out, 'defect').length, logOf(out)], [1, undefined], `${what}: one defect, in no step`)
        ok(reported?.ref === 's' && reported.message.includes('broke'), `${what}: naming the state and the failure`)
      }
      equal(of(b.all, 'release').length, 1, 'and what was never acquired is not released')
    },
  },

  // Part of reconcile.args-that-throw, which is held once the declarations a state reconciles are here to hold it to
  {
    name: 'args that throw start nothing of what they are for, and are a defect',
    run: (kernel) => {
      const no = (): never => {
        throw new Error('no args')
      }
      const state = define({
        initial: 'a',
        on: { A: () => ({ at: 'a' }), B: () => ({ at: 'b' }) },
        states: {
          a: { holds: { h: { args: no, acquire: () => {}, release: () => {} } }, run: { args: no, work: () => {} } },
          b: { write: { args: no, work: () => {}, done: () => {} } },
        },
      })
      const b = bench(kernel)
      const started = b.start('s', state)
      equal([of(started, 'acquire'), of(started, 'launch')], [[], []], 'nothing is acquired or launched')
      equal(of(started, 'defect').length, 2, 'and each is a defect')
      equal(b.read('s')?.at, 'a', 'in a step that is still taken')

      const moved = b.event('s', 'B')
      equal(
        [of(moved, 'release'), of(moved, 'abort'), of(moved, 'launch')],
        [[], [], []],
        'so nothing is owed for them',
      )
      equal(of(moved, 'defect').length, 1, 'a write is the same')
      equal(b.event('s', 'A').length > 0 && b.read('s')?.at, 'a', 'and its state is left as any other')
    },
  },
]
