// Postponement: what a state keeps, when it is handled, and how it ends.
import { define, type Output } from '../contract/index.ts'
import { answersTo, bench, logOf, of, rows, type Case } from './bench.ts'
import { equal, ok } from './expect.ts'

export const postpone: readonly Case[] = [
  // holds: postpone.keeps
  {
    name: 'while a state that postpones a name is active it is kept unhandled, whatever an outer state handles',
    run: (kernel) => {
      const ran: string[] = []
      const state = define({
        initial: 'ready',
        on: { X: () => void ran.push('X'), WAIT: () => ({ at: 'waiting' }) },
        answers: { Q: () => 'root' },
        states: { ready: {}, waiting: { postpones: ['X', 'Q'] } },
      })
      const b = bench(kernel)
      b.start('s', state)
      b.event('s', 'X')
      equal(
        answersTo(b.ask('s', 'Q', 'before'), 'before'),
        [{ ok: true, value: 'root' }],
        'the outer state answers while nothing postpones',
      )
      equal(ran, ['X'], 'and handles')

      b.event('s', 'WAIT')
      b.event('s', 'X')
      const asked = b.ask('s', 'Q', 'during')
      equal(ran, ['X'], 'the outer handler does not run while the inner state postpones')
      equal(of(asked, 'answer'), [], 'and the ask is not answered')
    },
  },

  // holds: postpone.handled-in-order
  {
    name: 'what was kept is handled when the path changes, in the order it arrived and before what came after',
    run: (kernel) => {
      const ran: string[] = []
      const state = define({
        data: { n: 0 },
        initial: 'waiting',
        on: { A: () => void ran.push('A'), B: () => void ran.push('B'), LATER: () => void ran.push('LATER') },
        answers: {
          Q: () => {
            ran.push('Q')
            return 'q'
          },
        },
        states: {
          waiting: {
            postpones: ['A', 'B', 'Q'],
            on: {
              DATA: () => ({ data: { n: 1 } }),
              GO: (_event, { raise }) => {
                raise({ type: 'LATER' })
                return { at: 'ready' }
              },
            },
          },
          ready: {},
        },
      })
      const b = bench(kernel)
      b.start('s', state)
      b.event('s', 'A')
      b.ask('s', 'Q', 'q')
      b.event('s', 'B')

      b.event('s', 'DATA')
      equal(b.read('s')?.data, { n: 1 }, 'a change to data is made')
      equal(ran, [], 'and handles nothing that was kept')

      const out = b.event('s', 'GO')
      equal(
        ran,
        ['A', 'Q', 'B', 'LATER'],
        'a change of path handles what was kept in the order it arrived, before what the step raised',
      )
      equal(answersTo(out, 'q'), [{ ok: true, value: 'q' }], 'and the kept ask is answered')
      equal(
        logOf(out)?.handled.map((handled) => handled.name),
        ['GO', 'A', 'Q', 'B', 'LATER'],
        'in the step that changed the path',
      )
      b.event('s', 'A')
      equal(ran, ['A', 'Q', 'B', 'LATER', 'A'], 'and what arrives after is handled after')
    },
  },

  // holds: postpone.ends-with-the-parent
  {
    name: 'what a state keeps is handled under the same parent, and ends when that parent is left',
    run: (kernel) => {
      const ran: string[] = []
      const state = define({
        initial: 'p',
        on: { OUT: () => ({ at: 'other' }), X: () => void ran.push('X') },
        answers: { Q: () => 'root' },
        states: {
          p: {
            initial: 'first',
            states: {
              first: { postpones: ['X', 'Q'], on: { NEXT: () => ({ at: 'p.again' }) } },
              again: { postpones: ['X', 'Q'], on: { NEXT: () => ({ at: 'p.ready' }) } },
              ready: {},
            },
          },
          other: { on: { BACK: () => ({ at: 'p.ready' }) } },
        },
      })

      const under = bench(kernel)
      under.start('s', state)
      under.event('s', 'X')
      under.ask('s', 'Q', 'q')
      const again = under.event('s', 'NEXT')
      equal([ran, of(again, 'answer')], [[], []], 'a state that postpones it again keeps it')
      const ready = under.event('s', 'NEXT')
      equal(ran, ['X'], 'moving to a state under the same parent that does not postpone it handles the event')
      equal(answersTo(ready, 'q'), [{ ok: true, value: 'root' }], 'and the ask')

      ran.length = 0
      const left = bench(kernel)
      left.start('s', state)
      left.event('s', 'X')
      left.ask('s', 'Q', 'q')
      const out = left.event('s', 'OUT')
      const [outcome] = answersTo(out, 'q')
      ok(
        outcome !== undefined && !outcome.ok && outcome.failure.kind === 'unavailable',
        'leaving the parent ends a kept ask as unavailable',
      )
      ok(
        of(out, 'trace').some((trace) => trace.about === 'dropped'),
        'and drops a kept event, which is traced',
      )
      left.event('s', 'BACK')
      equal(ran, [], 'so coming back handles nothing')
      equal(answersTo(left.all, 'q').length, 1, 'and answers nothing again')
    },
  },

  // holds: postpone.is-not-a-step
  {
    name: 'postponing takes no step and writes nothing, and a system that only keeps something is idle',
    run: (kernel) => {
      const store = rows()
      const state = define({
        initial: 'waiting',
        on: { X: () => void store.put('x', 1), PING: () => {} },
        answers: { Q: () => 1 },
        states: { waiting: { postpones: ['X', 'Q'] } },
      })
      const b = bench(kernel, { unit: store.unit })
      const number = logOf(b.start('s', state))?.number as number
      const before = kernel.snapshot(b.config)

      for (const out of [b.event('s', 'X'), b.ask('s', 'Q', 'q')]) {
        equal(logOf(out), undefined, 'nothing is logged')
        equal(of(out, 'publish'), [], 'readers are shown nothing')
      }
      equal(store.all(), {}, 'no row is written')
      equal(kernel.snapshot(b.config), before, 'no state changed')
      ok(kernel.idle(b.config), 'the system is idle while it keeps them')
      equal(logOf(b.event('s', 'PING'))?.number, number + 1, 'and no step number was used')
    },
  },

  // holds: postpone.bounded
  {
    name: 'past the bound on what is kept an ask ends as unavailable and an event is dropped, each a defect',
    run: (kernel) => {
      const ran: string[] = []
      const state = define({
        initial: 'waiting',
        on: { X: () => void ran.push('X') },
        answers: { Q: () => 'q' },
        states: { waiting: { postpones: ['X', 'Q'], on: { GO: () => ({ at: 'ready' }) } }, ready: {} },
      })
      const b = bench(kernel, { limits: { keep: 2 } })
      b.start('s', state)
      equal(of(b.event('s', 'X'), 'defect'), [], 'the first is kept')
      equal(of(b.event('s', 'X'), 'defect'), [], 'and the second')

      equal(of(b.event('s', 'X'), 'defect').length, 1, 'an event past the bound is a defect')
      const asked = b.ask('s', 'Q', 'q')
      const [outcome] = answersTo(asked, 'q')
      ok(
        outcome !== undefined && !outcome.ok && outcome.failure.kind === 'unavailable',
        'an ask past the bound ends as unavailable',
      )
      equal(of(asked, 'defect').length, 1, 'and is a defect')

      b.event('s', 'GO')
      equal(ran, ['X', 'X'], 'only what was kept is handled, so the event past the bound was dropped')
    },
  },

  // holds: postpone.keeps
  {
    name: 'what a state keeps is not looked at again while its path stays, whatever else is handled or moves',
    run: (kernel) => {
      const ran: string[] = []
      const keeper = define({ data: { n: 0 }, postpones: ['LATER'], on: { SET: () => ({ data: { n: 1 } }) } })
      const mover = define({
        initial: 'a',
        on: { GO: () => ({ at: 'b' }), LATER: () => void ran.push('LATER') },
        states: { a: {}, b: {} },
      })
      const b = bench(kernel)
      b.start('keeper', keeper)
      b.start('mover', mover)
      const kept = (out: readonly Output[]): number => of(out, 'trace').filter((trace) => trace.about === 'kept').length
      equal(kept(b.event('keeper', 'LATER')), 1, 'it is kept')
      equal(kept(b.event('keeper', 'SET')), 0, 'and not kept again when its state handles something else')
      equal(kept(b.event('mover', 'GO')), 0, 'or when another state moves')
      equal(ran, [], 'which is not handed what it did not keep')
      const dropped = of(b.stop('keeper'), 'trace').filter((trace) => trace.about === 'dropped')
      equal(dropped.length, 1, 'it is still kept, once, when its state stops')
    },
  },

  // holds: postpone.bounded
  {
    name: 'the bound is on what is kept under one parent, so what one keeps takes no room from another',
    run: (kernel) => {
      const state = define({ postpones: ['LATER'] })
      const b = bench(kernel, { limits: { keep: 1 } })
      b.start('one', state)
      b.start('two', state)
      equal(of(b.event('one', 'LATER'), 'defect'), [], 'one keeps what it may')
      equal(of(b.event('two', 'LATER'), 'defect'), [], 'and so does another')
      equal(of(b.event('one', 'LATER'), 'defect').length, 1, 'and each is held to its own bound')
    },
  },
]
