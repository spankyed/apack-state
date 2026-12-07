// The gate: what a step asked for leaves once the store is durable past the step's commit, in commit order, and a
// step whose commit is lost or never confirmed leaves nothing but the failure of its asks.
import type { GateConfig, GateInput, GateOutput, Kernel, Output } from '../contract/index.ts'
import type { Case } from './bench.ts'
import { equal, ok } from './expect.ts'

const work = (): void => {}
const launch = (id: number): Output => ({ kind: 'launch', work: id, ref: 's', fn: work, input: id })
const answer = (to: string): Output => ({ kind: 'answer', to, outcome: { ok: true, value: to } })
const publish: Output = { kind: 'publish', changed: ['s'] }

interface GateBench {
  config: GateConfig
  readonly tell: (input: GateInput) => readonly GateOutput[]
  readonly committed: (commit: number, outputs: readonly Output[], asked?: string) => readonly GateOutput[]
  readonly idle: () => boolean
}

const gateBench = (kernel: Kernel, watermark = true): GateBench => {
  const b: GateBench = {
    config: kernel.gate.create({ watermark }),
    tell: (input) => {
      const stepped = kernel.gate.step(b.config, input)
      b.config = stepped.gate
      return stepped.outputs
    },
    committed: (commit, outputs, asked) =>
      b.tell(
        asked === undefined ? { kind: 'committed', commit, outputs } : { kind: 'committed', commit, outputs, asked },
      ),
    idle: () => kernel.gate.idle(b.config),
  }
  return b
}

const go = (commit: number, outputs: readonly Output[]): GateOutput => ({ kind: 'go', commit, outputs })
/** The commits let go, in order. */
const went = (outputs: readonly GateOutput[]): number[] =>
  outputs.flatMap((output) => (output.kind === 'go' ? [output.commit] : []))
const dropped = (outputs: readonly GateOutput[]): Extract<GateOutput, { kind: 'dropped' }>[] =>
  outputs.filter((output): output is Extract<GateOutput, { kind: 'dropped' }> => output.kind === 'dropped')

export const gate: readonly Case[] = [
  // holds: gate.nothing-leaves-above-the-watermark
  {
    name: 'nothing of a step leaves until the store is durable up to its commit, and then all of it does, as it was',
    run: (kernel) => {
      const b = gateBench(kernel)
      const outputs = [publish, launch(1), answer('asker')]
      const empty = b.config
      ok(b.idle(), 'a gate that was told nothing holds nothing')
      equal(b.committed(3, outputs), [], 'a step that committed leaves nothing')
      ok(!b.idle(), 'and is held')
      ok(kernel.gate.idle(empty), 'by the gate that came back, and not the one that was given')
      equal(b.tell({ kind: 'durable', upTo: 2 }), [], 'nor when the store is durable short of it')

      const before = b.config
      const first = kernel.gate.step(before, { kind: 'durable', upTo: 3 })
      equal(first.outputs, [go(3, outputs)], 'durable up to it, the step leaves with what it asked for, in order')
      equal(
        kernel.gate.step(before, { kind: 'durable', upTo: 3 }).outputs,
        first.outputs,
        'the gate it was given is as it was',
      )
      b.config = first.gate
      ok(b.idle(), 'and nothing is held')

      equal(b.tell({ kind: 'durable', upTo: 3 }), [], 'being told the same again lets nothing go twice')
      equal(b.committed(3, [publish]), [go(3, [publish])], 'a step at a commit already durable leaves as it commits')
      b.tell({ kind: 'durable', upTo: 9 })
      b.tell({ kind: 'durable', upTo: 5 })
      equal(b.committed(7, [publish]), [go(7, [publish])], 'and how far it is durable never goes back')
    },
  },

  // holds: gate.in-commit-order
  {
    name: 'steps leave in the order they committed, and none ahead of one before it',
    run: (kernel) => {
      const b = gateBench(kernel)
      b.tell({ kind: 'durable', upTo: 2 })
      b.committed(3, [launch(1)])
      equal(b.committed(2, [answer('refused')]), [], 'a step that is durable already waits behind one that is not')
      b.committed(4, [launch(2)])
      b.committed(6, [launch(3)])
      const out = b.tell({ kind: 'durable', upTo: 4 })
      equal(
        out,
        [go(3, [launch(1)]), go(2, [answer('refused')]), go(4, [launch(2)])],
        'each leaves in the order it committed, and one not yet durable stays',
      )
      ok(!b.idle(), 'which is still held')
      equal(went(b.tell({ kind: 'durable', upTo: 6 })), [6], 'until the store is durable up to it')

      const behind = gateBench(kernel)
      behind.tell({ kind: 'durable', upTo: 2 })
      behind.committed(5, [launch(1)])
      behind.committed(2, [answer('refused')])
      equal(behind.tell({ kind: 'durable', upTo: 3 }), [], 'one behind a step that is not durable stays behind it')
      equal(went(behind.tell({ kind: 'durable', upTo: 5 })), [5, 2], 'and leaves after it')
    },
  },

  // holds: gate.read-only-step-waits-for-what-it-read
  {
    name: 'a step that wrote nothing waits for the commit it read at',
    run: (kernel) => {
      const b = gateBench(kernel)
      b.tell({ kind: 'durable', upTo: 2 })
      equal(b.committed(2, [answer('early')]), [go(2, [answer('early')])], 'one that read what is durable leaves')
      equal(b.committed(3, [answer('late')]), [], 'one that read a commit not yet durable does not')
      equal(b.tell({ kind: 'durable', upTo: 3 }), [go(3, [answer('late')])], 'until that commit is')

      const fresh = gateBench(kernel)
      equal(fresh.committed(0, [answer('first')]), [], 'before the store has said anything, nothing is durable')
      equal(went(fresh.tell({ kind: 'durable', upTo: 0 })), [0], 'not the first commit either, until it says so')
    },
  },

  // holds: gate.loss-is-reported
  // holds: answer.lost-commit-says-so
  {
    name: 'a commit that is lost leaves nothing, fails its asks with why, is a defect and halts',
    run: (kernel) => {
      const b = gateBench(kernel)
      b.committed(3, [launch(1)], 'kept')
      b.committed(4, [launch(2)], 'asked')
      b.committed(5, [answer('answered'), publish, answer('asked'), answer('answered')], 'third')
      const out = b.tell({ kind: 'lost', durable: 3, why: 'the disk is full' })

      equal(out[0], go(3, [launch(1)]), 'what the store kept leaves as it was')
      equal(went(out), [3], 'and nothing of a commit that was lost does')
      const lost = dropped(out)
      equal(
        lost.map((step) => [step.commit, step.answers.map(({ to }) => to)]),
        [
          [4, ['asked']],
          [5, ['third', 'answered', 'asked']],
        ],
        'each lost step answers the ask it took and the asks it answered, each once',
      )
      for (const { why, answers } of lost) {
        ok(why.includes('the disk is full'), 'with the reason the store gave')
        for (const { outcome } of answers) {
          ok(!outcome.ok && outcome.failure.kind === 'lost', 'as failed, and lost, which does not say nothing changed')
          ok(!outcome.ok && outcome.failure.message.includes('the disk is full'), 'in words that give the reason')
        }
      }
      const [defect, halt] = out.slice(-2)
      ok(defect?.kind === 'defect' && defect.message.includes('the disk is full'), 'it is reported as a defect')
      equal(halt, { kind: 'halt' }, 'and the system is stopped, last')
      equal(out.length, 5, 'and that is all')
      ok(b.idle(), 'nothing is held after')

      const after = b.committed(6, [launch(3)], 'later')
      equal(went(after), [], 'a step committed after leaves nothing')
      equal(
        dropped(after).map((step) => step.answers.map(({ to, outcome }) => [to, !outcome.ok && outcome.failure.kind])),
        [[['later', 'lost']]],
        'and its ask fails the same way',
      )
      equal(b.tell({ kind: 'durable', upTo: 9 }), [], 'and nothing the store says after lets anything go')
      equal(b.tell({ kind: 'lost', durable: 9, why: 'again' }), [], 'nor halts it twice')

      const empty = gateBench(kernel)
      equal(
        empty.tell({ kind: 'lost', durable: 1, why: 'gone' }).map((output) => output.kind),
        ['defect', 'halt'],
        'a loss with nothing held is still a defect and a halt',
      )
    },
  },

  // holds: gate.stop-keeps-what-is-durable
  {
    name: 'a stop lets go what is durable as it was, and drops the rest with why',
    run: (kernel) => {
      const b = gateBench(kernel)
      b.committed(3, [launch(1), answer('first')])
      b.committed(4, [launch(2)], 'second')
      b.committed(5, [publish])
      const out = b.tell({ kind: 'stop', durable: 3, why: 'the app is closing' })
      equal(out[0], go(3, [launch(1), answer('first')]), 'the step that is durable leaves as it was')
      equal(went(out), [3], 'and no other')
      equal(
        dropped(out).map((step) => [step.commit, step.why.includes('the app is closing'), step.answers.length]),
        [
          [4, true, 1],
          [5, true, 0],
        ],
        'each of the rest is dropped with why, and an ask it took is answered',
      )
      const [failed] = dropped(out)[0]?.answers ?? []
      ok(
        failed !== undefined &&
          failed.to === 'second' &&
          !failed.outcome.ok &&
          failed.outcome.failure.kind === 'unconfirmed',
        'as unconfirmed: it committed and was never known to be durable',
      )
      equal(out.length, 3, 'a stop is no defect and no halt')
      ok(b.idle(), 'nothing is held after')
      equal(went(b.committed(6, [publish])), [], 'and a step committed after a stop does not leave')
      equal(b.tell({ kind: 'durable', upTo: 9 }), [], 'whatever the store says')
      equal(b.tell({ kind: 'lost', durable: 0, why: 'late' }), [], 'and a loss after a stop halts nothing')
    },
  },

  // holds: gate.absent-without-a-watermark
  {
    name: 'with a store that only commits, a step leaves as its commit returns',
    run: (kernel) => {
      const b = gateBench(kernel, false)
      equal(b.committed(7, [launch(1)]), [go(7, [launch(1)])], 'a step leaves when it commits')
      equal(b.committed(2, [publish]), [go(2, [publish])], 'whatever its number')
      ok(b.idle(), 'and nothing is ever held')
      equal(b.tell({ kind: 'durable', upTo: 9 }), [], 'being told how far it is durable does nothing')
    },
  },
]
