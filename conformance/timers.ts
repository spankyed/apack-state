// Timers: each belongs to the state that set it, and is set and taken back with the handler that wrote it.
import { define, type AnyEvent, type Output } from '../contract/index.ts'
import { bench, logOf, of, only, type Case } from './bench.ts'
import { equal, ok } from './expect.ts'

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
          SET: (_event, { arm }) => arm('t'),
          ORDER: (_event, { arm, disarm }) => {
            disarm('t')
            arm('u')
            arm('t')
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
      const set = only(b.event('s', 'SET'), 'timer')
      const ordered = b.event('s', 'ORDER').filter((output) => output.kind === 'timer' || output.kind === 'untimer')
      equal(
        ordered.map((output) => output.kind),
        ['untimer', 'timer', 'timer'],
        'the outputs are in the order the handler took back and set',
      )
      const [u, t] = of(ordered, 'timer')
      equal(
        [only(ordered, 'untimer').timer, u?.after, t?.after],
        [set.timer, 7, 5],
        'the one taken back is the one set before',
      )

      const thrown = b.event('s', 'THROW')
      equal([of(thrown, 'timer'), of(thrown, 'untimer')], [[], []], 'a handler that throws sets and takes back nothing')
      b.step({ kind: 'expired', timer: u?.timer as number })
      equal(fired, ['u'], 'so the timer it took back is still set')
    },
  },

  // holds: timer.taken-back-with-its-handler
  // holds: step.withdraws-what-it-ends
  {
    name: 'a timer its own step sets and takes back is neither set nor taken back, and one set before is taken back',
    run: (kernel) => {
      const fired: string[] = []
      const expired = (name: string) => () => void fired.push(name)
      const state = define({
        initial: 'a',
        on: { BACK: () => ({ at: 'a' }) },
        arms: { t: { after: 5, expired: expired('t') }, k: { each: true, after: 3, expired: expired('k') } },
        states: {
          a: {
            arms: { inner: { after: 2, expired: expired('inner') } },
            on: {
              OFF: (_event, { arm, raise }) => (arm('t'), arm('k', undefined, 'x'), raise({ type: 'DISARM' })),
              AGAIN: (_event, { arm }) => (arm('t'), arm('t', 7)),
              LEAVE: (_event, { arm, raise }) => (arm('inner'), raise({ type: 'AWAY' })),
              GO: () => ({ at: 'b' }),
              DROP: (_event, { disarm }) => disarm('t'),
            },
            internal: {
              DISARM: (_event, { disarm }) => (disarm('t'), disarm('k')),
              AWAY: () => ({ at: 'b' }),
            },
          },
          b: {
            arms: { set: { after: 4, expired: expired('set') } },
            setup: ({ arm, raise }) => (arm('set'), raise({ type: 'AWAY' })),
            internal: { AWAY: () => ({ at: 'c' }) },
          },
          c: {},
        },
      })
      const b = bench(kernel)
      b.start('s', state)
      const timers = (outputs: readonly Output[]): string[] =>
        outputs.flatMap((output) =>
          output.kind === 'timer' ? [`timer ${output.after}`] : output.kind === 'untimer' ? ['untimer'] : [],
        )
      equal(timers(b.event('s', 'OFF')), [], 'set and taken back by a handler its step raised: neither is sent')
      equal(timers(b.event('s', 'LEAVE')), [], 'set and its state left in one step: neither is sent')
      b.event('s', 'BACK')
      equal(timers(b.event('s', 'GO')), [], 'set as its state is entered, and left in that step: neither is sent')
      b.event('s', 'BACK')
      ok(kernel.idle(b.config) && b.read('s')?.armed['t'] === false, 'and nothing of them is left')
      const again = b.event('s', 'AGAIN')
      equal(timers(again), ['timer 7'], 'set again in its step: only the last is set')
      equal(
        of(b.event('s', 'DROP'), 'untimer'),
        [{ kind: 'untimer', timer: only(again, 'timer').timer }],
        'and one set before is taken back',
      )
      equal(fired, [], 'and none of them expires')

      const polled = define({
        data: { on: true },
        loads: {
          read: {
            from: ['on'],
            args: (data) => data['on'] || null,
            every: 5,
            work: () => {},
            done: (_outcome, { raise }) => raise({ type: 'OFF' }),
          },
        },
        internal: { OFF: () => ({ data: { on: false } }) },
      })
      const p = bench(kernel)
      const read = only(p.start('p', polled), 'launch').work
      equal(timers(p.settle(read)), [], 'a read asked again later, and no longer asked for in that step: neither')
      ok(kernel.idle(p.config), 'and nothing is left of it')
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
