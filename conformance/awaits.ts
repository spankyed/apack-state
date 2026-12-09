// An answer that waits for work as one function, and an answer that is another's.
import {
  answered,
  awaits,
  define,
  type AnswerScope,
  type Outcome,
  type Output,
  type WorkScope,
} from '../contract/index.ts'
import { answersTo, bench, logOf, of, only, type Case } from './bench.ts'
import { equal } from './expect.ts'

/** What a case's ask gives: nothing here waits for it, and the kernel never reads it. */
const unanswered = undefined as unknown as PromiseLike<Outcome>

/**
 * What the runtime does with a launch: calls its work with its input, here with a scope whose ask is `ask` and whose
 * progress is `progress`.
 */
const call = (
  launch: Extract<Output, { kind: 'launch' }>,
  ask?: WorkScope['ask'],
  progress?: WorkScope['progress'],
): unknown =>
  launch.fn(launch.input, {
    signal: { aborted: false },
    progress: progress ?? (() => {}),
    ask: ask ?? (() => unanswered),
    defect: () => {},
  })

export const awaiting: readonly Case[] = [
  // holds: answer.awaits
  {
    name: 'an answer that awaits work is answered by what it gives, through then or failed, in phases',
    run: (kernel) => {
      const state = define({
        data: { n: 0 },
        initial: 'on',
        states: {
          on: {
            answers: {
              PLAIN: (args) => awaits(() => `worked ${String(args)}`),
              THEN: (args, { data }) =>
                awaits(
                  () => args,
                  (value, { data: now }) =>
                    answered(`${String(value)} ${String(data['n'])}`, { data: { n: (now['n'] as number) + 1 } }),
                ),
              FAILS: () => awaits(() => 0),
              CAUGHT: () =>
                awaits(
                  () => 0,
                  undefined,
                  (failure, { refuse }) => refuse('nope', `caught ${failure.message}`),
                ),
              CHAIN: (_args, scope: AnswerScope) =>
                scope.awaits(
                  () => 1,
                  (one) =>
                    awaits(
                      () => 2,
                      (two) => [one, two],
                    ),
                ),
              MOVES: () =>
                answered(
                  awaits(() => 0),
                  { data: { n: 7 } },
                ),
              LEAVES: () =>
                answered(
                  awaits(() => 0),
                  { at: 'off' },
                ),
              TWO: { prepare: () => awaits(() => 'prepared'), work: () => 0, done: () => 'never' },
              DONE: {
                work: () => 'first',
                done: (outcome) =>
                  awaits(
                    () => 0,
                    () => outcome,
                  ),
              },
            },
          },
          off: {},
        },
      })
      const b = bench(kernel)
      b.start('s', state)
      /** Asks, settles each launch in turn with what it gives here, and gives every answer the asker was sent. */
      const through = (name: string, ...outcomes: { ok: boolean; value?: unknown; message?: string }[]): Outcome[] => {
        let out = b.ask('s', name, name, 'x')
        for (const outcome of outcomes) {
          const launch = only(out, 'launch')
          if (outcome.ok && !('value' in outcome)) outcome.value = call(launch)
          out = b.settle(
            launch.work,
            outcome.ok
              ? { ok: true, value: outcome.value }
              : { ok: false, failure: { kind: 'failed', message: outcome.message ?? '' } },
          )
          if (outcome !== outcomes.at(-1))
            equal(answersTo(out, name), [], `${name}: nothing is answered while more is awaited`)
        }
        return answersTo(out, name)
      }
      equal(
        through('PLAIN', { ok: true }),
        [{ ok: true, value: 'worked x' }],
        'without then, the answer is what the work gave',
      )
      equal(through('THEN', { ok: true }), [{ ok: true, value: 'x 0' }], 'then is given the value, and answers')
      equal(b.read('s')?.data['n'], 1, 'with a change beside its answer, made in its own step')
      equal(
        through('FAILS', { ok: false, message: 'broke' }),
        [{ ok: false, failure: { kind: 'failed', message: 'broke' } }],
        'without failed, work that failed ends the ask failed',
      )
      equal(
        through('CAUGHT', { ok: false, message: 'broke' }),
        [{ ok: false, failure: { kind: 'nope', message: 'caught broke' } }],
        'failed is given the failure, and answers',
      )
      equal(
        through('CHAIN', { ok: true }, { ok: true }),
        [{ ok: true, value: [1, 2] }],
        'then may await again, as a chain',
      )
      const moves = b.ask('s', 'MOVES', 'm', undefined)
      equal(
        [of(moves, 'launch').length, b.read('s')?.data['n']],
        [1, 7],
        'beside a change, the change is made and the work launched',
      )
      const leaves = b.ask('s', 'LEAVES', 'l', undefined)
      equal(
        [answersTo(leaves, 'l')[0]?.ok, of(leaves, 'launch').length, b.read('s')?.at],
        [false, 0, 'on'],
        'and a change beside it that leaves the answering state is refused',
      )
      equal(
        through('TWO', { ok: true }),
        [{ ok: true, value: 'prepared' }],
        'a prepare may await, in place of its work',
      )
      equal(
        through('DONE', { ok: true, value: 'first' }, { ok: true }),
        [{ ok: true, value: { ok: true, value: 'first' } }],
        'and a done may await',
      )

      const refused = (make: () => unknown): string => {
        try {
          make()
          return 'made'
        } catch (error) {
          return error instanceof TypeError ? 'TypeError' : 'another error'
        }
      }
      const fn = (): number => 0
      equal(
        [
          refused(() => awaits(5 as never)),
          refused(() => awaits(undefined as never)),
          refused(() => awaits(fn, 5 as never)),
          refused(() => awaits(fn, undefined, 'no' as never)),
          refused(() => awaits(fn, undefined, undefined)),
          refused(() => awaits(fn, fn, fn)),
        ],
        ['TypeError', 'TypeError', 'TypeError', 'TypeError', 'made', 'made'],
        'work is a function, and then and failed are functions where they are given',
      )

      const launched = b.ask('s', 'PLAIN', 'p', 'y')
      const launch = only(launched, 'launch')
      equal(call(launch), 'worked y', 'its work is called by the runtime with the work’s scope')
      b.step({ kind: 'progress', work: launch.work, updates: ['half'] })
      equal(
        of(b.all, 'progress').at(-1),
        { kind: 'progress', to: 'p', updates: ['half'] },
        'its progress goes to the asker',
      )
      const stopped = b.stop('s')
      equal(
        [answersTo(stopped, 'p')[0]?.ok, (answersTo(stopped, 'p')[0] as { failure?: { kind: string } })?.failure?.kind],
        [false, 'abandoned'],
        'leaving the state ends what is still awaited abandoned',
      )
    },
  },

  // holds: answer.forward
  {
    name: 'an answer forwarded asks the same of another and answers with its outcome, refusals and their kinds kept',
    run: (kernel) => {
      const state = define({
        answers: {
          GET: (_args, { forward }) => forward('other'),
          PEER: (_args, { forward }) => forward({ peer: 'far' }),
          WRONG: (_args, { forward }) => forward(5 as never),
        },
      })
      const b = bench(kernel)
      b.start('s', state)
      const out = b.ask('s', 'GET', 'a', { id: 1 })
      const launch = only(out, 'launch')
      const asked: unknown[] = []
      call(launch, (to, name, args) => {
        asked.push(to, name, args)
        return unanswered
      })
      equal(asked, ['other', 'GET', { id: 1 }], 'its work asks the same name with the same args')
      equal(
        answersTo(b.settle(launch.work, { ok: true, value: { ok: true, value: 7 } }), 'a'),
        [{ ok: true, value: 7 }],
        'and its answer is the other’s',
      )
      const peer = only(b.ask('s', 'PEER', 'b', 2), 'launch')
      const told: unknown[] = []
      call(peer, (to) => (told.push(to), unanswered))
      equal(told, [{ peer: 'far' }], 'a peer is asked as one')
      equal(Object.isFrozen((peer.input as { to: unknown }).to), true, 'whom it asks is frozen, as what it tells is')
      equal(
        answersTo(
          b.settle(peer.work, {
            ok: true,
            value: { ok: false, failure: { kind: 'busy', message: 'later', retry: 3 } },
          }),
          'b',
        ),
        [{ ok: false, failure: { kind: 'busy', message: 'later', retry: 3 } }],
        'a refusal is this one’s, of the kind it was refused as, with what it carries',
      )
      const wrong = b.ask('s', 'WRONG', 'c', undefined)
      equal(
        [answersTo(wrong, 'c')[0]?.ok, of(wrong, 'launch').length, logOf(wrong)?.handled[0]?.outcome],
        [false, 0, 'threw'],
        'what is neither an address, a peer nor a root is refused',
      )
    },
  },

  // holds: answer.forward-progress
  {
    name: 'what is reported to an ask that was forwarded is reported to whoever asked it, in order',
    run: (kernel) => {
      const state = define({
        answers: {
          GET: (_args, { forward }) => forward('other'),
          PEER: (_args, { forward }) => forward({ peer: 'far' }),
        },
      })
      const b = bench(kernel)
      b.start('s', state)
      for (const [name, asker] of [
        ['GET', 'a'],
        ['PEER', 'b'],
      ] as const) {
        const launch = only(b.ask('s', name, asker, 1), 'launch')
        const reported: unknown[] = []
        let other: ((updates: readonly unknown[]) => void) | undefined
        call(
          launch,
          (_to, _name, _args, progress) => {
            other = progress
            return unanswered
          },
          (update) => void reported.push(update),
        )
        other?.(['a quarter', 'half'])
        other?.(['most'])
        equal(reported, ['a quarter', 'half', 'most'], `${name}: its work reports what the other reports, in order`)
        for (const update of reported) b.step({ kind: 'progress', work: launch.work, updates: [update] })
        equal(
          of(b.all, 'progress').filter((output) => output.to === asker),
          reported.map((update) => ({ kind: 'progress', to: asker, updates: [update] })),
          `${name}: and each reaches whoever asked this one`,
        )
      }
    },
  },
]
