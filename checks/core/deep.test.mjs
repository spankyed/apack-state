// The kernel takes a value however deep it goes: what a step walks, it walks without the stack. Each way a value
// comes in is given one nested deeper than any stack, and what the state holds or hands on is read back whole and
// frozen through. A walk that recursed would fail here with "Maximum call stack size exceeded".
//
//   node --test 'checks/core/deep.test.mjs'
import { deepStrictEqual, ok } from 'node:assert'
import { test } from 'node:test'
import { define } from '../../contract/index.ts'
import { core } from '../../core/index.ts'

const DEEP = 200_000

/** A table inside a table, `DEEP` times, around `at`. Each call makes one anew. */
const nest = (at) => {
  let made = { in: at }
  for (let depth = 1; depth < DEEP; depth++) made = { in: made }
  return made
}

/** How deep a nest goes, what is at its end, and whether every table on the way is frozen, read without the stack. */
const end = (value) => {
  let [depth, under, frozen] = [0, value, true]
  while (typeof under === 'object' && under !== null && 'in' in under) {
    frozen &&= Object.isFrozen(under)
    under = under.in
    depth++
  }
  return [depth, under, frozen]
}

const work = () => {}
const keep = (value) => ({ data: { kept: value } })

const state = define({
  data: { kept: null, given: null },
  on: { KEEP: (event) => keep(event.in) },
  answers: {
    ECHO: (args) => args,
    SLOW: { work, done: (outcome) => (outcome.ok ? outcome.value : undefined), progress: (update) => keep(update) },
  },
  run: { work, done: (outcome) => (outcome.ok ? keep(outcome.value) : undefined), progress: (update) => keep(update) },
})

test(`a value nested ${DEEP} deep is taken, kept and handed on whole, in every way one comes in`, () => {
  let config = core.create()
  let at = 0
  const step = (input) => {
    const stepped = core.step(config, { at: ++at, ...input })
    config = stepped.config
    const defects = stepped.outputs.filter((output) => output.kind === 'defect').map((output) => output.message)
    deepStrictEqual(defects, [], `${input.kind}: no defect`)
    return stepped.outputs
  }
  const kept = () => end(core.read(config, 's')?.data.kept)

  // What a start gives
  const started = step({ kind: 'start', ref: 's', state, given: { given: nest('given') } })
  deepStrictEqual(end(core.read(config, 's')?.data.given), [DEEP, 'given', true], 'what a start gave')
  const run = started.find((output) => output.kind === 'launch')?.work
  ok(run !== undefined, 'its run is launched')

  // An event, and what its handler hands back
  step({ kind: 'event', to: 's', event: { type: 'KEEP', in: nest('event') } })
  deepStrictEqual(kept(), [DEEP, 'event', true], 'what an event carried')

  // An ask, and the answer it is given at once
  const answer = step({ kind: 'ask', to: 's', name: 'ECHO', from: 'q', args: nest('asked') }).find(
    (output) => output.kind === 'answer',
  )
  deepStrictEqual(end(answer?.outcome.ok ? answer.outcome.value : undefined), [DEEP, 'asked', true], 'an answer')

  // What work says it has done so far, and what it settles with
  step({ kind: 'progress', work: run, updates: [nest('progress')] })
  deepStrictEqual(kept(), [DEEP, 'progress', true], 'what work said it had done')
  step({ kind: 'settled', work: run, outcome: { ok: true, value: nest('settled') } })
  deepStrictEqual(kept(), [DEEP, 'settled', true], 'what work settled with')

  // An answer whose work settles, through its done
  const slow = step({ kind: 'ask', to: 's', name: 'SLOW', from: 'q2', args: 1 }).find(
    (output) => output.kind === 'launch',
  )?.work
  const said = step({ kind: 'progress', work: slow, updates: [nest('told')] }).find(
    (output) => output.kind === 'progress',
  )
  deepStrictEqual(end(said?.updates[0]), [DEEP, 'told', true], 'what an answer told its asker it had done')
  const done = step({ kind: 'settled', work: slow, outcome: { ok: true, value: nest('done') } }).find(
    (output) => output.kind === 'answer',
  )
  deepStrictEqual(end(done?.outcome.ok ? done.outcome.value : undefined), [DEEP, 'done', true], 'what done gave')
})

test(`a value nested ${DEEP} deep that reads a key through a getter at its end is refused, and left as it was`, () => {
  const tail = {}
  Object.defineProperty(tail, 'end', { get: () => 1, enumerable: true })
  const deep = nest(tail)
  let config = core.create()
  config = core.step(config, { at: 1, kind: 'start', ref: 's', state }).config
  const outputs = core.step(config, { at: 2, kind: 'event', to: 's', event: { type: 'KEEP', in: deep } }).outputs
  ok(
    outputs.some((output) => output.kind === 'defect' && output.message.includes('through a getter')),
    'the getter at its end is found',
  )
  deepStrictEqual(end(deep).slice(0, 2), [DEEP, tail], 'it is the value that was given')
  ok(!Object.isFrozen(deep), 'and nothing of it was frozen')
})

test('of two getters, the one a walk into each field as it meets it comes to first is the one refused', () => {
  // The getter under the first field is deeper than the one in the second: a walk a level at a time would name
  // the second, as the reference does not
  const getter = (name) => Object.defineProperty({}, name, { get: () => 1, enumerable: true })
  const value = { first: { under: getter('deeper') }, second: getter('shallower') }
  let config = core.step(core.create(), { at: 1, kind: 'start', ref: 's', state }).config
  const outputs = core.step(config, { at: 2, kind: 'event', to: 's', event: { type: 'KEEP', in: value } }).outputs
  const defect = outputs.find((output) => output.kind === 'defect')
  ok(defect?.message.includes('reads deeper through a getter'), `it names the deeper one: ${defect?.message}`)
})

test('a value that holds itself is walked once, so the getter it names is the one met first all the same', () => {
  // An ask's args are walked from their top. Under their first field they are met again, then a getter: walked
  // again from their top there, they would name the getter in their second field
  const getter = (name) => Object.defineProperty({}, name, { get: () => 1, enumerable: true })
  const args = { first: { back: undefined, under: getter('deeper') }, second: getter('shallower') }
  args.first.back = args
  let config = core.step(core.create(), { at: 1, kind: 'start', ref: 's', state }).config
  const input = { at: 2, kind: 'ask', to: 's', name: 'ECHO', from: 'q', args }
  const answer = core.step(config, input).outputs.find((output) => output.kind === 'answer')
  const message = answer?.outcome.ok === false ? answer.outcome.failure.message : ''
  ok(message.includes('reads deeper through a getter'), `it names the deeper one: ${message}`)
})
