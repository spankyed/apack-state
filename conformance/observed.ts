// What a reader sees: the configuration before a step or after it.
import { define } from '../contract/index.ts'
import { bench, of, type Case } from './bench.ts'
import { equal, ok, throws } from './expect.ts'

export const observed: readonly Case[] = [
  // holds: publish.coherent
  {
    name: 'a configuration reads as it was before a step or as it is after, and a step shows what it changed once',
    run: (kernel) => {
      const first = define({
        data: { n: 0 },
        on: {
          GO: (_event, { tell }) => {
            tell('second', { type: 'GO' })
            return { data: { n: 1 } }
          },
          NOTHING: () => {},
        },
      })
      const second = define({ data: { n: 0 }, on: { GO: () => ({ data: { n: 1 } }) } })
      const b = bench(kernel)
      b.start('first', first)
      b.start('second', second)

      const before = b.config
      const out = b.event('first', 'GO')
      equal(
        kernel.snapshot(before),
        {
          first: { at: '', data: { n: 0 }, pending: {}, armed: {} },
          second: { at: '', data: { n: 0 }, pending: {}, armed: {} },
        },
        'the configuration before reads as before',
      )
      equal(
        kernel.snapshot(b.config),
        {
          first: { at: '', data: { n: 1 }, pending: {}, armed: {} },
          second: { at: '', data: { n: 1 }, pending: {}, armed: {} },
        },
        'the one after has all of the step',
      )
      equal(kernel.read(before, 'second')?.data, { n: 0 }, 'one state read from the one before is as it was')

      const shown = of(out, 'publish')
      equal(shown.length, 1, 'readers are shown the step once')
      equal([...(shown[0]?.changed ?? [])].sort(), ['first', 'second'], 'with every state it changed')
      ok(out[0]?.kind === 'publish', 'before anything else of the step leaves')
      equal(of(b.event('first', 'NOTHING'), 'publish'), [], 'a step that changed nothing shows nothing')

      const shownData = kernel.read(b.config, 'first')?.data as Record<string, unknown>
      ok(
        throws(() => {
          shownData['n'] = 5
        }),
        'what a reader is given cannot be written to',
      )
    },
  },

  // holds: publish.coherent
  {
    name: 'readers are shown a step before anything else it made leaves',
    run: (kernel) => {
      const state = define({
        data: { n: 0 },
        setup: ({ arm }) => arm('t'),
        arms: { t: { after: 1, expired: () => {} } },
        on: {
          GO: (_event, { tell, arm }) => {
            tell({ peer: 'p' }, { type: 'WENT' })
            arm('t')
            return { data: { n: 1 } }
          },
        },
      })
      const b = bench(kernel)
      b.start('s', state)
      equal(
        b.event('s', 'GO').map((output) => output.kind),
        ['publish', 'send', 'untimer', 'timer', 'log'],
        'then what the step made, in the order it was made, and its log',
      )
    },
  },
]
