// The durability gate: a store that says how far it is durable, late, in any order against the steps that commit.
import { define, prepared, type Def, type Kernel } from '../contract/index.ts'
import { equal, ok } from '../conformance/expect.ts'
import { every, type Model } from './kit.ts'
import type { World } from './world.ts'

/** A state whose PUT writes a row and tells a peer, with an ask that reads and one that is refused. */
const counter = (w: World): Def =>
  define({
    data: { n: 0 },
    on: {
      PUT: (_event, { data, tell }) => {
        const n = (data['n'] as number) + 1
        w.put('n', n)
        tell({ peer: 'window' }, { type: 'PUT' })
        return { data: { n } }
      },
    },
    answers: {
      GET: (_args, { data }) => data['n'],
      NO: (_args, { refuse }) => {
        throw refuse('no', 'it is refused')
      },
    },
  })

/** Everything a step made, as it was, for the steps that `left` says. */
const outputsOf = (w: World, left: (commit: number, at: number) => boolean): unknown[] =>
  w.took.flatMap(({ outputs, commit }, at) => (left(commit, at) ? [...outputs] : []))

export const watermark: Model['run'] = (kernel) =>
  every(kernel, { watermark: true }, (w, schedule) => {
    w.start('s', counter(w))
    schedule.does('user', ['puts', () => w.event('s', 'PUT')], ['puts again', () => w.event('s', 'PUT')])
    schedule.does(
      'asker',
      ['reads', () => w.ask('s', 'GET', 'reader')],
      ['is refused', () => w.ask('s', 'NO', 'refused')],
    )
    let last = 0
    w.leaving(({ commit, durable }) => {
      ok(commit <= durable, `an output of commit ${commit} left while the store was durable to ${durable}`)
      ok(commit >= last, 'and none left ahead of a step that committed before it')
      last = commit
    })
    w.always(() => {
      const shown = w.read('s')?.data['n'] as number | undefined
      ok(shown === undefined || shown <= w.durable(), 'a reader is shown no step the store is not durable past')
      for (const outcomes of w.ends.values()) ok(outcomes.length <= 1, 'an ask is never ended twice')
      equal(
        w.left.map(({ output }) => output),
        outputsOf(w, (commit) => commit <= w.durable()),
        'every step the store is durable past has left, and no other',
      )
    })
    return () => {
      equal(w.commit(), 2, 'each put is a commit, and a step that wrote nothing is none')
      equal(
        w.left.map(({ output }) => output),
        outputsOf(w, () => true),
        'at rest every step has left, whole, as it was, in the order the steps were taken',
      )
      const read = w.took.find(({ input }) => input.kind === 'ask' && input.name === 'GET')
      equal(w.ends.get('reader'), [{ ok: true, value: read?.commit }], 'the read answers what it read')
      equal(w.ends.get('refused')?.[0]?.ok, false, 'and the refusal answers no')
      ok(w.idle(), 'nothing is held at rest')
    }
  })

export const loss: Model['run'] = (kernel) =>
  every(kernel, { watermark: true, loses: 2 }, (w, schedule) => {
    const state = define({
      answers: {
        SAVE: {
          prepare: (args) => (w.put(String(args), true), prepared(args)),
          work: (input) => input,
          done: () => 'saved',
        },
      },
    })
    w.start('s', state)
    schedule.does('first asker', ['asks', () => w.ask('s', 'SAVE', 'one', 'one')])
    schedule.does('second asker', ['asks', () => w.ask('s', 'SAVE', 'two', 'two')])
    w.leaving(({ commit }) => ok(commit < 2, 'nothing of the lost commit, or of a step after it, leaves'))
    w.always(() => {
      for (const outcomes of w.ends.values()) ok(outcomes.length <= 1, 'an ask is never ended twice')
    })
    return () => {
      const lost = w.took.find(({ input, commit }) => input.kind === 'ask' && commit === 2)
      const from = lost?.input.kind === 'ask' ? lost.input.from : ''
      const [outcome] = w.ends.get(from) ?? []
      ok(outcome !== undefined && !outcome.ok, 'the ask whose commit was lost ends, as no')
      equal(outcome.failure.kind, 'lost', 'with a failure of its own kind')
      ok(w.defects.includes(outcome.failure.message), 'that says what the defect says, as the gate ended it')
      ok(!/nothing (was )?changed/.test(outcome.failure.message), 'whose words do not say nothing changed')
      ok(w.works.size <= 1, 'and its work is never launched')
      equal([...w.works.values()].filter((flight) => flight.ran).length, w.works.size, 'while what did leave ran')
      ok(w.closed() && w.defects.length >= 1, 'the loss is a defect, and the system stops')
      equal(
        w.left.map(({ output }) => output),
        outputsOf(w, (commit) => commit < 2),
        'every step the store kept has left, whole, and no other',
      )
      for (const asker of w.asked) equal(w.ends.get(asker)?.length, 1, `${asker} ended once`)
    }
  })

/** A stop under every order, with a store that is durable as far as it said or, flushed, as far as it was given. */
const stopping = (kernel: Kernel, flushes: boolean): Promise<number> =>
  every(kernel, { watermark: true, flushes }, (w, schedule) => {
    let durable = -1
    let taken = -1
    w.start('s', counter(w))
    schedule.does('user', ['puts', () => w.event('s', 'PUT')], ['asks', () => w.ask('s', 'GET', 'reader')])
    schedule.does('host', [
      'stops',
      () => {
        durable = flushes ? w.commit() : w.durable()
        taken = w.took.length
        w.close('the system is stopping')
      },
    ])
    w.always(() => {
      for (const outcomes of w.ends.values()) ok(outcomes.length <= 1, 'an ask is never ended twice')
    })
    return () => {
      const kept = (commit: number, at: number): boolean => at < taken && commit <= durable
      equal(
        w.left.map(({ output }) => output),
        outputsOf(w, kept),
        'every step that was durable when it stopped has left, whole and as it was, and no other',
      )
      const rest = w.took.filter(({ commit }, at) => at < taken && commit > durable)
      equal(
        w.dropped.map(({ commit, why }) => [commit, why.includes('the system is stopping')]),
        rest.map(({ commit }) => [commit, true]),
        'and each of the rest is dropped, with why',
      )
      if (flushes) equal(w.dropped, [], 'so a store that kept all it was given drops nothing')
      for (const { input } of rest) {
        if (input.kind !== 'ask') continue
        const [outcome] = w.ends.get(input.from) ?? []
        ok(outcome !== undefined && !outcome.ok, 'an ask of a step that was dropped ends as no')
        equal(outcome.failure.kind, 'unconfirmed', 'as unconfirmed, which a stop is and a loss is not')
        ok(outcome.failure.message.includes('the system is stopping'), 'and it says why')
      }
      for (const asker of w.asked) equal(w.ends.get(asker)?.length, 1, `${asker} ended once`)
    }
  })

export const stop: Model['run'] = async (kernel) => (await stopping(kernel, false)) + (await stopping(kernel, true))
