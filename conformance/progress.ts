// What work says while it runs: progress, handed over in order while the work flies, and asks of its own, which
// end with it and are bounded in how deep they nest.
import { define, type Outcome, type Output } from '../contract/index.ts'
import { answersTo, bench, logOf, of, only, type Bench, type Case } from './bench.ts'
import { equal } from './expect.ts'

const kindOf = (outcome: Outcome | undefined): string =>
  outcome === undefined ? 'none' : outcome.ok ? 'ok' : outcome.failure.kind

const progressed = (b: Bench, work: number, ...updates: unknown[]): readonly Output[] =>
  b.step({ kind: 'progress', work, updates })

/** An ask made by work that is in flight. */
const askBy = (b: Bench, by: number, to: string, name: string, from: string): readonly Output[] =>
  b.step({ kind: 'ask', to, name, from, args: undefined, by })

const slow = define({ answers: { PING: { work: () => {}, done: () => 'pinged' } } })

export const progress: readonly Case[] = [
  // holds: work.progress-in-order
  {
    name: 'progress is handed to the state its work belongs to, in order, in one step, and before its done',
    run: (kernel) => {
      const frozen: boolean[] = []
      const state = define({
        data: { seen: [] as unknown[] },
        initial: 'run',
        states: {
          run: {
            run: {
              work: () => {},
              progress: (update, { data }) => {
                frozen.push(Object.isFrozen(update))
                const seen = [...(data['seen'] as unknown[]), update]
                return update === 'leave' ? { at: 'idle', data: { seen } } : { data: { seen } }
              },
              done: (_outcome, { data }) => ({ data: { seen: [...(data['seen'] as unknown[]), 'done'] } }),
            },
            on: { AGAIN: () => ({ at: 'run' }) },
          },
          idle: { on: { AGAIN: () => ({ at: 'run' }) } },
        },
      })
      const b = bench(kernel)
      const first = only(b.start('s', state), 'launch').work
      const out = progressed(b, first, { n: 1 }, { n: 2 })
      equal(
        logOf(out)?.handled,
        [
          { ref: 's', kind: 'progress', name: 'run', outcome: 'ok' },
          { ref: 's', kind: 'progress', name: 'run', outcome: 'ok' },
        ],
        'each update is handed to the progress its state declares, all in one step',
      )
      equal(b.read('s')?.data['seen'], [{ n: 1 }, { n: 2 }], 'in the order they were reported')
      equal(frozen, [true, true], 'each frozen, as every input is')

      b.settle(first)
      equal(b.read('s')?.data['seen'], [{ n: 1 }, { n: 2 }, 'done'], 'and before its done')
      const late = progressed(b, first, 'late')
      equal(
        [logOf(late), b.read('s')?.data['seen']],
        [undefined, [{ n: 1 }, { n: 2 }, 'done']],
        'none after it settled',
      )

      const second = only(b.event('s', 'AGAIN'), 'launch').work
      const left = progressed(b, second, 'a', 'leave', 'b')
      equal(
        logOf(left)?.handled.length,
        2,
        'once a handler of progress drops the work, the rest of what it said is ignored',
      )
      equal(
        b.read('s'),
        { at: 'idle', data: { seen: [{ n: 1 }, { n: 2 }, 'done', 'a', 'leave'] } },
        'and changes nothing',
      )
      const dropped = progressed(b, second, 'dropped')
      equal([logOf(dropped), b.read('s')?.at], [undefined, 'idle'], 'as is what dropped work says after')
    },
  },

  // holds: work.progress-in-order
  {
    name: 'progress of an ask’s work goes to its asker in no step, and work with nobody to tell says nothing',
    run: (kernel) => {
      let ran = 0
      const state = define({
        answers: { SAVE: { work: () => {}, done: () => 'saved' } },
        initial: 'w',
        states: {
          w: { write: { work: () => {}, done: () => ({ at: 'r' }) } },
          r: { run: { work: () => {}, progress: () => void ran++ } },
        },
      })
      const b = bench(kernel, { limits: { steps: 7 } })
      const write = only(b.start('s', state), 'launch').work
      equal([progressed(b, write, 1), ran], [[], 0], 'work whose state declares no progress says nothing')

      const save = only(b.ask('s', 'SAVE', 'asker'), 'launch').work
      const told = progressed(b, save, 1, 2)
      equal(told, [{ kind: 'progress', to: 'asker', updates: [1, 2] }], 'what an ask’s work says is for its asker')
      equal(logOf(told), undefined, 'and takes no step')

      const other = only(b.ask('s', 'SAVE', 'other'), 'launch').work
      b.step({ kind: 'asker-gone', from: 'other' })
      equal(progressed(b, other, 3), [], 'an asker that left is told nothing')
      b.settle(save)
      equal(progressed(b, save, 4), [], 'nor is any once the work has settled')

      const standing = only(b.settle(write), 'launch').work
      progressed(b, standing, 'in time')
      equal(ran, 1, 'standing work’s progress runs its handler')
      equal(logOf(b.settle(other))?.number, 7, 'the last step the system is allowed is taken')
      equal([progressed(b, standing, 'past the limit'), ran], [[], 1], 'and past the limit on steps none does')
    },
  },

  // holds: work.ask-ends-with-it
  {
    name: 'an ask made by work is given up when the work ends or is dropped, and work that has ended asks nothing',
    run: (kernel) => {
      let pinged = 0
      const asking = define({
        initial: 'a',
        states: {
          a: { answers: { GO: { work: () => {}, done: () => 'went' } }, on: { LEAVE: () => ({ at: 'b' }) } },
          b: { on: { BACK: () => ({ at: 'a' }) } },
        },
      })
      const keeping = define({
        initial: 'busy',
        answers: { PING: () => void pinged++ },
        states: { busy: { postpones: ['PING'], on: { FREE: () => ({ at: 'free' }) } }, free: {} },
      })
      const b = bench(kernel)
      b.start('asks', asking)
      b.start('slow', slow)
      b.start('keeps', keeping)

      // The work ends
      const first = only(b.ask('asks', 'GO', 'x'), 'launch').work
      const nested = only(askBy(b, first, 'slow', 'PING', 'first'), 'launch').work
      askBy(b, first, 'keeps', 'PING', 'first-kept')
      const ended = b.settle(first)
      equal(
        of(ended, 'abort'),
        [{ kind: 'abort', id: nested }],
        'when work settles, the work of what it asked is aborted',
      )
      equal(
        of(ended, 'trace').filter((trace) => trace.about === 'gone').length,
        1,
        'and an ask of its that was kept ends, which is traced',
      )
      equal(kindOf(answersTo(ended, 'x')[0]), 'ok', 'in the step that answers its own asker')
      equal(of(b.settle(nested), 'answer'), [], 'what the aborted work gives then answers nobody')

      // The work is dropped
      const second = only(b.ask('asks', 'GO', 'y'), 'launch').work
      const under = only(askBy(b, second, 'slow', 'PING', 'second'), 'launch').work
      askBy(b, second, 'keeps', 'PING', 'second-kept')
      const left = b.event('asks', 'LEAVE')
      equal(
        of(left, 'abort').map((abort) => abort.id),
        [second, under],
        'when work is dropped, it is aborted and so is the work of what it asked',
      )
      equal(of(left, 'trace').filter((trace) => trace.about === 'gone').length, 1, 'and its kept ask ends')
      equal(of(b.settle(under), 'answer'), [], 'answering nobody')

      b.event('keeps', 'FREE')
      equal(pinged, 0, 'an ask that ended while kept is never handled')
      equal([...answersTo(b.all, 'first-kept'), ...answersTo(b.all, 'second-kept')], [], 'and never answered')

      // Work that has ended
      for (const [what, work] of [
        ['settled', first],
        ['dropped', second],
      ] as const) {
        const late = askBy(b, work, 'slow', 'PING', `late ${what}`)
        equal(
          [kindOf(answersTo(late, `late ${what}`)[0]), of(late, 'launch')],
          ['abandoned', []],
          `${what}: an ask by work that has ended is answered as abandoned, and nothing takes it`,
        )
      }
      b.settle(second)
      b.event('asks', 'BACK')
      const third = only(b.ask('asks', 'GO', 'z'), 'launch').work
      const kept = only(askBy(b, third, 'slow', 'PING', 'third'), 'launch').work
      const other = only(b.ask('slow', 'PING', 'outside'), 'launch').work
      equal(of(b.settle(third), 'abort'), [{ kind: 'abort', id: kept }], 'only what that work asked is given up')
      equal(kindOf(answersTo(b.settle(other), 'outside')[0]), 'ok', 'and an ask of anyone else is answered')
    },
  },

  // holds: answer.depth-bounded
  {
    name: 'asks nest as deep as the limit, and the next is failed with a defect that names the cycle where there is one',
    run: (kernel) => {
      const state = define({
        answers: { PING: { work: () => {}, done: () => {} }, PONG: { work: () => {}, done: () => {} } },
      })
      const chained = (asks: number): { b: Bench; deepest: number } => {
        const b = bench(kernel, { limits: { asks } })
        for (const ref of ['a', 'b', 'c']) b.start(ref, state)
        let work = only(b.ask('a', 'PING', 'outside'), 'launch').work
        for (let depth = 1; depth < asks; depth++) {
          work = only(
            askBy(b, work, depth % 2 === 1 ? 'b' : 'a', depth % 2 === 1 ? 'PONG' : 'PING', `n${depth}`),
            'launch',
          ).work
        }
        return { b, deepest: work }
      }

      const { b, deepest } = chained(2)
      const cycle = askBy(b, deepest, 'a', 'PING', 'cycle')
      const message = 'Ask cycle (depth 2): a PING -> b PONG -> a PING'
      equal(of(cycle, 'launch'), [], 'an ask past the limit on depth is not taken')
      equal(answersTo(cycle, 'cycle'), [{ ok: false, failure: { kind: 'failed', message } }], 'and ends as failed')
      equal(
        of(cycle, 'defect').map((defect) => defect.message),
        [message],
        'as a defect that names the cycle, from where it closes',
      )

      const straight = askBy(b, deepest, 'c', 'PING', 'straight')
      const exceeded = 'Ask depth exceeded (2): a PING -> b PONG -> c PING'
      equal(
        [of(straight, 'defect').map((defect) => defect.message), kindOf(answersTo(straight, 'straight')[0])],
        [[exceeded], 'failed'],
        'and one that closes no cycle names the chain',
      )

      const inner = chained(3)
      const tail = askBy(inner.b, inner.deepest, 'b', 'PONG', 'tail')
      equal(
        of(tail, 'defect').map((defect) => defect.message),
        ['Ask cycle (depth 3): b PONG -> a PING -> b PONG'],
        'a cycle is named from the ask it comes back to, not from the first ask',
      )

      const fresh = only(b.ask('a', 'PING', 'fresh'), 'launch').work
      equal(of(askBy(b, fresh, 'b', 'PONG', 'shallow'), 'launch').length, 1, 'depth is of one chain, not of the system')
      equal(of(b.ask('c', 'PING', 'plain'), 'defect'), [], 'and an ask nothing’s work made is at no depth')
    },
  },
]
