// Every program `type-tests/circle.ts` compiles or refuses is run on the reference and on `core/`: what the door
// refuses as a circle, what it cannot see and what it cannot read the value of, the kernel reports as one, keeping
// what the step changed; what the door takes, the kernel takes with no defect. So the door refuses no more than the kernel does, but for a change that sets a field
// to what it held or leaves args giving what it gave, which `same` lists. And every apack declaration whose delivery
// sets a field it is asked from, as `type-tests/circle-apack.ts` writes it, is kept, with the field as apack leaves it.
//
//   node --test 'checks/**/*.test.mjs'
import { deepStrictEqual as equal } from 'node:assert'
import { test } from 'node:test'
import { bench, logOf, of, only } from '../../conformance/bench.ts'
import { core } from '../../core/index.ts'
import { reference } from '../../reference/index.ts'
import { accepted, byValue, raised, refused, same, unseen } from '../../type-tests/circle.ts'
import { kept } from '../../type-tests/circle-apack.ts'

const kernels = [
  ['the reference', reference],
  ['core', core],
]
/** Rows of a length the field they set does not start at, so a handler that sets it from them changes it. */
const ROWS = ['r', 's']

/** What a work that ended with `value` settles as: a load that asks is handed the answer its ask came back with. */
const ended = (launch, value) => ({ ok: true, value: launch.asked === undefined ? value : { ok: true, value } })

/**
 * Hands the declaration of a case what it delivers, or what the case says it is handed, and gives back the outputs of
 * the step that ran its handler.
 */
const deliver = (b, started, delivers, handed) => {
  switch (delivers) {
    case 'rows':
      return b.step({ kind: 'view', follow: only(started, 'follow').follow, rows: handed ?? ROWS })
    case 'done': {
      const launch = only(started, 'launch')
      return b.settle(launch.work, handed ?? ended(launch, ROWS))
    }
    case 'progress':
      return b.step({ kind: 'progress', work: only(started, 'launch').work, updates: [3] })
    case 'call': {
      const launch = only(b.event('s', { type: 'NEXT', page: 2 }), 'launch')
      return b.settle(launch.work, ended(launch, 1))
    }
    case 'report':
      return started
  }
}

/** What the kernel says of a circle, naming the fix the door names. */
const CIRCLE =
  / set in the step that heard it: a circle, so what it has goes on as it was until a later step asks it for something else\. Set .+ in the done of a call instead, which a later step takes$/

/** The kind of handler each delivery runs first. */
const FIRST = { rows: 'updated', done: 'done', progress: 'progress', call: 'done', report: 'start' }

/** What the handlers the delivery ran ended as, in order, and the defects it made. */
const run = (kernel, { state, delivers, handed }) => {
  const b = bench(kernel)
  const out = deliver(b, b.start('s', state), delivers, handed)
  const handled = logOf(out)?.handled ?? []
  return { handled, defects: of(out, 'defect').map((defect) => defect.message) }
}

for (const [name, kernel] of kernels) {
  const seen = {
    refused: 'refuses',
    unseen: 'cannot see',
    raised: 'leaves to a raised event',
    byValue: 'cannot read the value of',
  }
  for (const [list, cases] of Object.entries({ refused, unseen, raised, byValue })) {
    for (const each of cases) {
      test(`${name}: what the door ${seen[list]} the kernel reports as a circle: ${each.name}`, () => {
        const { handled, defects } = run(kernel, each)
        equal(handled[0]?.kind, FIRST[each.delivers], 'the handler it is delivered to runs')
        equal(
          handled.filter((h) => h.outcome !== 'ok').map((h) => `${h.kind} ${h.name} ${h.outcome}`),
          [],
          'and what the step changed is kept',
        )
        equal(defects.length, 1, 'with one defect')
        equal(CIRCLE.test(defects[0]), true, `as a circle: ${defects[0]}`)
      })
    }
  }
  for (const [list, cases] of Object.entries({ accepted, same })) {
    for (const each of cases) {
      test(`${name}: what the door ${list === 'accepted' ? 'takes' : 'refuses though it sets nothing'} the kernel takes: ${each.name}`, () => {
        const { handled, defects } = run(kernel, each)
        equal(handled[0]?.kind, FIRST[each.delivers], 'the handler it is delivered to runs')
        equal(
          handled.filter((h) => h.outcome !== 'ok').map((h) => `${h.kind} ${h.name} ${h.outcome}`),
          [],
          'and every handler the step ran ends ok',
        )
        equal(defects, [], 'with no defect')
      })
    }
  }
}

/** The first follow a state started: the one its first key, or its only declaration, asked for. */
const firstFollow = (started) => of(started, 'follow')[0].follow

for (const [name, kernel] of kernels) {
  for (const each of kept) {
    test(`${name}: apack's ${each.place} is kept`, () => {
      const b = bench(kernel)
      const started = b.start('s', each.state)
      const out =
        each.delivers === 'rows'
          ? b.step({ kind: 'view', follow: firstFollow(started), rows: each.handed })
          : b.settle(only(started, 'launch').work, each.handed)
      const handled = logOf(out)?.handled ?? []
      equal(
        handled.map((h) => `${h.kind} ${h.outcome}`),
        [`${FIRST[each.delivers]} ok`],
        'the handler it is delivered to runs and ends ok',
      )
      equal(
        of(out, 'defect').map((defect) => defect.message),
        [],
        'with no defect',
      )
      const [field, value] = each.sets
      equal(b.read('s')?.data[field], value, `and ${field} is as apack leaves it`)
    })
  }
}
