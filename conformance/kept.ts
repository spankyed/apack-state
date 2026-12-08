// What a configuration keeps, held to what is live.
import { awaits, define, type Output } from '../contract/index.ts'
import { bench, of, only, type Case } from './bench.ts'
import { equal, ok } from './expect.ts'

export const kept: readonly Case[] = [
  // holds: step.keeps-what-is-live
  {
    name: 'a state entered and left again and again keeps no more, once left, than after it was left once',
    run: (kernel) => {
      const kid = define({ data: { n: 0 } })
      const state = define({
        initial: 'idle',
        on: { LATER: () => {} },
        states: {
          idle: { on: { GO: () => ({ at: 'busy' }) } },
          busy: {
            setup: ({ onExit, arm }) => {
              onExit(() => {})
              arm('t')
            },
            arms: { t: { after: 10, expired: () => {} } },
            starts: { kid: { state: kid } },
            run: { work: () => 0 },
            holds: { h: { acquire: () => {}, release: () => {} } },
            postpones: ['LATER'],
            on: { MORE: (_event, { onExit }) => onExit(() => {}), LEAVE: () => ({ at: 'idle' }) },
            answers: { Q: () => awaits(() => 1) },
          },
        },
      })
      const b = bench(kernel)
      b.start('s', state)
      const size = (): number => kernel.size(b.config)
      const idle = size()
      let busy = 0
      /** Enters, gives onExit twice, keeps an event, is asked, holds, and leaves, with what it left settled. */
      const cycle = (): void => {
        const entered = [...b.event('s', 'GO')]
        b.event('s', 'MORE')
        b.event('s', 'LATER')
        entered.push(...b.ask('s', 'Q', 'q'))
        const hold = only(entered, 'acquire').hold
        b.step({ kind: 'acquired', hold, outcome: { ok: true } })
        busy = size()
        const left = b.event('s', 'LEAVE')
        for (const release of of(left, 'release'))
          b.step({ kind: 'released', hold: release.hold, outcome: { ok: true } })
        for (const launch of of(entered, 'launch') as Extract<Output, { kind: 'launch' }>[]) b.settle(launch.work)
      }
      cycle()
      const once = size()
      ok(busy > once && kernel.idle(b.config), 'what is live while the state is entered is measured, and is gone')
      for (let times = 0; times < 20; times++) cycle()
      equal(size(), once, 'twenty times more keeps no more than once')
      equal(once, idle, 'and no more than before it was entered')
    },
  },
]
