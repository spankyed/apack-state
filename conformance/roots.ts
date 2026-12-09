// Roots: what is told or asked as a state an input started reaches one, and never a state another started.
import { define, type AnyEvent, type Data, type Def, type Root } from '../contract/index.ts'
import { answersTo, bench, logOf, of, only, type Case } from './bench.ts'
import { equal, ok } from './expect.ts'

/** Counts what it is told, and answers how many. */
const counter: Def = define({
  data: { n: 0 },
  on: { SEE: (_event, { data }) => ({ data: { n: (data['n'] as number) + 1 } }) },
  answers: { COUNT: (_args, { data }) => data['n'] },
})

/** Tells whom its event names, as a root or by its address as the event says. */
const teller: Def = define({
  on: {
    TELL: (event, { tell }) => {
      const { to, root } = event as unknown as Data & { to: string; root: boolean }
      tell(root ? ({ root: to } satisfies Root) : to, { type: 'SEE' })
    },
  },
})

const countAt = (read: { data: Data } | undefined): unknown => read?.data['n']

export const roots: readonly Case[] = [
  // holds: handle.root-is-a-root
  {
    name: 'what is told a root reaches a state an input started there, and one another started there is not it',
    run: (kernel) => {
      const b = bench(kernel)
      b.start('p', define({ starts: { kid: { state: counter } } }))
      b.start('r', counter)
      b.start('t', teller)
      const told = (to: string, root: boolean) => b.event('t', { type: 'TELL', to, root } as AnyEvent)

      const reached = told('r', true)
      equal(
        [countAt(b.read('r')), of(reached, 'defect')],
        [1, []],
        'a root that runs there takes what is told it as a root',
      )

      // The clean-room program: a net name `p/kid` resolves as a root, and the state at `p/kid` is p's child
      const refused = told('p/kid', true)
      equal(
        logOf(refused)?.handled.map((handled) => `${handled.ref} ${handled.outcome}`),
        ['t ok'],
        'the teller’s handler has done nothing wrong',
      )
      const defect = only(refused, 'defect')
      equal(countAt(b.read('p/kid')), 0, 'the child that runs at that address is told nothing')
      ok(
        defect.message.includes('p/kid was told SEE as a state an input started, and p started it'),
        'a defect says whom it was told, as what, and who started the state that runs there',
      )
      equal(defect.ref, 'p/kid', 'and names the address')

      const byAddress = told('p/kid', false)
      equal(
        [countAt(b.read('p/kid')), of(byAddress, 'defect')],
        [1, []],
        'told by its address, the child takes it as it always has',
      )

      const nowhere = told('q', true)
      equal(
        [of(nowhere, 'defect'), of(nowhere, 'trace').map((trace) => trace.about)],
        [[], ['ignored']],
        'where nothing runs, what is told a root is ignored as what is told an address is',
      )

      b.stop('r')
      const left = told('r', true)
      equal(
        of(left, 'trace').map((trace) => trace.about),
        ['ignored'],
        'and what is told a root that has stopped is ignored too',
      )
    },
  },

  // holds: handle.root-is-a-root
  {
    name: 'what is asked as a root is answered by a state an input started there, and never by one another started',
    run: (kernel) => {
      const b = bench(kernel)
      b.start('p', define({ starts: { kid: { state: counter } } }))
      b.start('r', counter)
      const ask = (to: string, from: string, root: boolean) =>
        b.step({ kind: 'ask', to, name: 'COUNT', from, args: undefined, ...(root ? { root: true as const } : {}) })

      equal(answersTo(ask('r', 'a', true), 'a'), [{ ok: true, value: 0 }], 'a root that runs there answers it')

      const refused = answersTo(ask('p/kid', 'b', true), 'b')
      equal(
        refused.map((outcome) => (outcome.ok ? 'ok' : outcome.failure.kind)),
        ['unavailable'],
        'the child that runs at that address does not answer it: it is unavailable',
      )
      ok(
        !refused[0]!.ok &&
          refused[0]!.failure.message === 'p/kid was asked COUNT as a state an input started, and p started it',
        'and the refusal says whom it was asked, as what, and who started the state that runs there',
      )
      equal(
        answersTo(ask('p/kid', 'c', false), 'c'),
        [{ ok: true, value: 0 }],
        'asked by its address, the child answers it as it always has',
      )
      equal(
        answersTo(ask('q', 'd', true), 'd').map((outcome) => (outcome.ok ? 'ok' : outcome.failure.kind)),
        ['unavailable'],
        'where nothing runs, what is asked as a root is unavailable, as what is asked of an address is',
      )

      const malformed = b.step({ kind: 'ask', to: 'r', name: 'COUNT', from: 'e', root: 'yes' } as never)
      equal(
        [answersTo(malformed, 'e'), of(malformed, 'defect').length],
        [[], 1],
        'an ask that says it is a root in any other way than true is no ask: a defect, and nobody answers',
      )
    },
  },

  // holds: answer.forward
  // holds: handle.root-is-a-root
  {
    name: 'an answer forwarded to a root asks it as one, frozen',
    run: (kernel) => {
      const b = bench(kernel)
      b.start('s', define({ answers: { GET: (_args, { forward }) => forward({ root: 'p/kid' }) } }))
      const launch = only(b.ask('s', 'GET', 'a', 1), 'launch')
      const to: unknown = (launch.input as { to: unknown }).to
      equal(to, { root: 'p/kid' }, 'its work asks the root by the address the handler named')
      equal(Object.isFrozen(to), true, 'whom it asks is frozen, as a peer is')
    },
  },
]
