// Timers: each belongs to the state that set it, and is set and taken back with the handler that wrote it.
import { define, type AnyEvent } from '../contract/index.ts'
import { bench, logOf, of, only, type Case } from './bench.ts'
import { equal } from './expect.ts'

export const timers: readonly Case[] = [
  // holds: timer.belongs-to-its-state
  {
    name: 'a timer goes with its state, and one taken back or set again never expires into a handler',
    run: (kernel) => {
      const fired: string[] = []
      const state = define({
        initial: 'a',
        on: { A: () => ({ at: 'a' }), B: () => ({ at: 'b' }) },
        states: {
          a: {
            setup: ({ arm }) => arm('t'),
            arms: {
              t: { after: 5, expired: () => void fired.push('t') },
              once: { after: 5, whenArmed: 'ignore', expired: () => {} },
            },
            on: { AGAIN: (_event, { arm }) => arm('t'), ONCE: (_event, { arm }) => arm('once') },
          },
          b: {},
        },
      })
      const b = bench(kernel)
      const first = only(b.start('s', state), 'timer')
      equal(first.after, 5, 'the timer is set for what it declares')

      const again = b.event('s', 'AGAIN')
      equal(of(again, 'untimer'), [{ kind: 'untimer', timer: first.timer }], 'setting it again takes the first back')
      const second = only(again, 'timer').timer
      b.step({ kind: 'expired', timer: first.timer })
      equal(fired, [], 'so the first expiring is handled by nothing')

      equal(of(b.event('s', 'B'), 'untimer'), [{ kind: 'untimer', timer: second }], 'leaving its state takes it back')
      b.step({ kind: 'expired', timer: second })
      equal(fired, [], 'and its expiry is handled by nothing')

      const third = only(b.event('s', 'A'), 'timer').timer
      const reentered = b.event('s', 'A')
      equal(of(reentered, 'untimer'), [{ kind: 'untimer', timer: third }], 'entering its state again takes it back')
      const fourth = only(reentered, 'timer').timer
      b.step({ kind: 'expired', timer: third })
      equal(fired, [], 'and the one before the entry is handled by nothing')
      b.step({ kind: 'expired', timer: fourth })
      b.step({ kind: 'expired', timer: fourth })
      equal(fired, ['t'], 'the one that is set expires into its handler, once')

      equal(of(b.event('s', 'ONCE'), 'timer').length, 1, 'a timer that ignores being set again is set')
      const ignored = b.event('s', 'ONCE')
      equal([of(ignored, 'timer'), of(ignored, 'untimer')], [[], []], 'and setting it again does nothing')
    },
  },

  // holds: timer.taken-back-with-its-handler
  {
    name: 'timers are set and taken back in the order a handler wrote, and undone with a handler that throws',
    run: (kernel) => {
      const fired: string[] = []
      const state = define({
        arms: {
          t: { after: 5, expired: () => void fired.push('t') },
          u: { after: 7, expired: () => void fired.push('u') },
        },
        on: {
          ORDER: (_event, { arm, disarm }) => {
            arm('t')
            disarm('t')
            arm('u')
          },
          THROW: (_event, { arm, disarm }) => {
            disarm('u')
            arm('t')
            throw new Error('no')
          },
        },
      })
      const b = bench(kernel)
      b.start('s', state)
      const ordered = b.event('s', 'ORDER').filter((output) => output.kind === 'timer' || output.kind === 'untimer')
      equal(
        ordered.map((output) => output.kind),
        ['timer', 'untimer', 'timer'],
        'the outputs are in the order the handler set and took back',
      )
      const [t, u] = of(ordered, 'timer')
      equal(
        [only(ordered, 'untimer').timer, t?.after, u?.after],
        [t?.timer, 5, 7],
        'the one taken back is the one first set',
      )

      const thrown = b.event('s', 'THROW')
      equal([of(thrown, 'timer'), of(thrown, 'untimer')], [[], []], 'a handler that throws sets and takes back nothing')
      b.step({ kind: 'expired', timer: u?.timer as number })
      equal(fired, ['u'], 'so the timer it took back is still set')
    },
  },

  // holds: timer.declared
  {
    name: 'a handler sets a timer its state or one above declares, for the time it gives or the one declared',
    run: (kernel) => {
      const asked = (event: AnyEvent): [string, number?] => (event as AnyEvent & { value: [string, number?] }).value
      const state = define({
        arms: { up: { after: 5, expired: () => {} }, bare: { expired: () => {} } },
        initial: 'a',
        on: { ARM: (event, { arm }) => arm(...asked(event)) },
        states: { a: { arms: { below: { after: 1, expired: () => {} } } } },
      })
      const b = bench(kernel)
      b.start('s', state)
      const arm = (...value: unknown[]): readonly ReturnType<typeof b.event>[number][] =>
        b.event('s', Object.assign({ type: 'ARM' }, { value }))
      equal(only(arm('up'), 'timer').after, 5, 'with no time given it is set for the one declared')
      equal(only(arm('up', 9), 'timer').after, 9, 'and with one given, for that')
      equal(only(arm('bare', 0), 'timer').after, 0, 'which may be no time at all')

      const wrong: Record<string, unknown[]> = {
        'no time given or declared': ['bare'],
        'a time before now': ['up', -1],
        'a time that never comes': ['up', Number.POSITIVE_INFINITY],
        'a time that is no number': ['up', Number.NaN],
        'a time that is text': ['up', '3'],
        'a timer nothing declares': ['none'],
        'a timer a state below declares': ['below'],
      }
      for (const [what, value] of Object.entries(wrong)) {
        const out = arm(...value)
        equal(
          [logOf(out)?.handled[0]?.outcome, of(out, 'timer'), of(out, 'untimer'), of(out, 'defect').length],
          ['threw', [], [], 1],
          `${what}: the handler fails and no timer is set or taken back`,
        )
      }
    },
  },
]
