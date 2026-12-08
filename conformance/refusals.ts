// What a refusal is: an `Error` a state made with `refuse`, or with the contract's `Refusal`. A value that carries a
// refusal's mark and is no `Error` is not one, so whatever `isRefusal` takes for a refusal is an `Error`.
import { define, isRefusal, Refusal, type Outcome } from '../contract/index.ts'
import { answersTo, bench, type Case } from './bench.ts'
import { equal, ok } from './expect.ts'

/** The mark a refusal carries, as a value made to look like one would carry it. */
const MARK = Symbol.for('@apackdev/state/refusal')

const kindOf = (outcome: Outcome | undefined): string =>
  outcome === undefined ? 'nothing' : outcome.ok ? 'ok' : outcome.failure.kind

export const refusals: readonly Case[] = [
  // holds: answer.refusal-is-an-error
  {
    name: 'every value isRefusal takes for a refusal is an Error, and one that only carries the mark is answered as a value',
    run: (kernel) => {
      class Kept extends Refusal {}
      const forged = (): object => ({ [MARK]: true, kind: 'busy', message: 'no error' })
      const bare = Object.assign(Object.create(null) as object, { [MARK]: true, kind: 'busy', message: 'bare' })
      const called = Object.assign(() => 1, { [MARK]: true, kind: 'busy', message: 'a function' })
      const values: readonly unknown[] = [
        new Refusal('busy', 'a refusal'),
        new Kept('busy', 'one made by a class of its own'),
        new Error('an error'),
        forged(),
        bare,
        called,
        [MARK],
        Object.assign(new Error('an error with a field'), { kind: 'busy' }),
        null,
        undefined,
        'busy',
      ]
      const taken = values.filter((value) => isRefusal(value))
      equal(taken.length, 2, 'a refusal and one made by a class of its own are each taken, and nothing else')
      ok(
        taken.every((value) => value instanceof Error),
        'every value taken for a refusal is an Error',
      )

      const state = define({
        answers: {
          GIVES: () => forged(),
          THROWS: () => {
            throw forged()
          },
          REFUSES: (_args, { refuse }) => {
            throw refuse('busy', 'a refusal')
          },
        },
      })
      const b = bench(kernel)
      b.start('s', state)
      const outcome = (name: string): Outcome | undefined => answersTo(b.ask('s', name, name), name)[0]
      const gave = outcome('GIVES')
      equal(kindOf(gave), 'ok', 'a value that carries the mark and is no Error, given back, is the answer')
      equal(
        gave?.ok === true ? (gave.value as { readonly kind?: unknown }).kind : undefined,
        'busy',
        'and is the value given',
      )
      equal(kindOf(outcome('THROWS')), 'failed', 'thrown, it fails the answer, and is no refusal of its kind')
      equal(kindOf(outcome('REFUSES')), 'busy', 'where a refusal thrown is one of its kind')
    },
  },
]
