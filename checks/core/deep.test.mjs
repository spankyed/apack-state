// The kernel takes a value however deep it goes: what a step walks, it walks without the stack. Each way a value
// comes in is given one nested deeper than any stack, and what the state holds or hands on is read back whole and
// frozen through. A walk that recursed would fail here with "Maximum call stack size exceeded".
//
//   node --test 'checks/core/deep.test.mjs'
import { deepStrictEqual, ok, throws } from 'node:assert'
import { test } from 'node:test'
import { define } from '../../contract/index.ts'
import { core } from '../../core/index.ts'
import { freeze, Refused } from '../../core/value.ts'
import { reference } from '../../reference/index.ts'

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

test(`what a declaration is given and handed, nested ${DEEP} deep, is compared and kept whole`, () => {
  let config = core.create()
  let at = 0
  const step = (input) => {
    const stepped = core.step(config, { at: ++at, ...input })
    config = stepped.config
    const defects = stepped.outputs.filter((output) => output.kind === 'defect').map((output) => output.message)
    deepStrictEqual(defects, [], `${input.kind}: no defect`)
    return stepped.outputs
  }
  const kinds = (outputs) => outputs.map((output) => output.kind).filter((kind) => kind.endsWith('follow'))
  const declares = define({
    data: { kept: null, page: 0 },
    follows: {
      rows: {
        feature: 'f',
        view: 'v',
        from: ['page'],
        args: (data) => nest(data.page > 1),
        updated: (rows) => keep(rows),
      },
    },
    loads: { read: { work, done: (outcome) => (outcome.ok ? keep(outcome.value) : undefined) } },
    on: { PAGE: (event) => ({ data: { page: event.page } }) },
  })
  const started = step({ kind: 'start', ref: 's', state: declares })
  const follow = started.find((output) => output.kind === 'follow')
  const read = started.find((output) => output.kind === 'launch')?.work
  deepStrictEqual(end(follow?.args), [DEEP, false, true], 'the args it follows with are frozen through')
  deepStrictEqual(kinds(step({ kind: 'event', to: 's', event: { type: 'PAGE', page: 1 } })), [], 'made anew')
  const moved = step({ kind: 'event', to: 's', event: { type: 'PAGE', page: 2 } })
  deepStrictEqual(kinds(moved), ['unfollow', 'follow'], 'and args that differ only at the very end ask for another')
  const following = moved.find((output) => output.kind === 'follow')?.follow
  // The rows of the view it follows now
  step({ kind: 'view', follow: following, rows: nest('rows') })
  deepStrictEqual(end(core.read(config, 's')?.data.kept), [DEEP, 'rows', true], 'the rows of a view')

  // And what its read settles with
  step({ kind: 'settled', work: read, outcome: { ok: true, value: nest('read') } })
  deepStrictEqual(end(core.read(config, 's')?.data.kept), [DEEP, 'read', true], 'what its read settled with')
})

test('args that hold themselves are compared to an end, and are the same where they hold the same', () => {
  // `one` holds itself; `two` and `three` hold each other. Each is the same as the others at every depth
  const one = {}
  one.in = one
  const two = {}
  const three = { in: two }
  two.in = three
  const other = { in: { in: 'end' } }
  const declares = define({
    data: { v: null },
    follows: { rows: { feature: 'f', view: 'v', from: ['v'], args: (data) => data.v, updated: () => {} } },
    on: { SET: (event) => ({ data: { v: event.v } }) },
  })
  let config = core.step(core.create(), { at: 1, kind: 'start', ref: 's', state: declares, given: { v: two } }).config
  const set = (v, at) => {
    const stepped = core.step(config, { at, kind: 'event', to: 's', event: { type: 'SET', v } })
    config = stepped.config
    return stepped.outputs.map((output) => output.kind).filter((kind) => kind.endsWith('follow'))
  }
  deepStrictEqual(set(one, 2), [], 'one value that holds itself is the same as two that hold each other')
  deepStrictEqual(set(other, 3), ['unfollow', 'follow'], 'and not as one that ends')
  // Two tables with as many keys, each holding nothing under a key the other lacks
  deepStrictEqual(set({ a: undefined }, 4), ['unfollow', 'follow'], 'a key it lacked')
  deepStrictEqual(set({ b: undefined }, 5), ['unfollow', 'follow'], 'is no key it has')
  // A value that is not plain is compared by which it is, though another holds as little
  const map = new Map()
  deepStrictEqual(set({ m: map }, 6), ['unfollow', 'follow'], 'a map')
  deepStrictEqual(set({ m: map }, 7), [], 'is the same map')
  deepStrictEqual(set({ m: new Map() }, 8), ['unfollow', 'follow'], 'and not another that holds as little')
})

test('freeze skips plain values it already froze and verified, while still walking externally frozen shells', () => {
  let looks = 0
  const tracked = new Proxy(
    { a: 1, b: { c: 2 } },
    {
      getOwnPropertyDescriptor(target, key) {
        looks++
        return Reflect.getOwnPropertyDescriptor(target, key)
      },
    },
  )
  freeze(tracked)
  ok(looks > 0 && Object.isFrozen(tracked) && Object.isFrozen(tracked.b))
  const afterFirst = looks

  // Re-freezing the verified value directly or inside a new outer container skips walking it again
  freeze(tracked)
  freeze({ reused: tracked })
  deepStrictEqual(looks, afterFirst, 'verified-frozen subgraph is skipped in O(1)')

  // An externally frozen shell whose child is not frozen must still be walked
  const inner = { mutable: 1 }
  const shell = Object.freeze({ inner })
  freeze(shell)
  ok(Object.isFrozen(inner), 'unfrozen child inside an externally frozen shell is frozen')

  // A Proxy that hides a getter on the first look is refused and never cached as verified
  let trapCount = 0
  const dataDesc = { value: 1, writable: true, enumerable: true, configurable: true }
  const liarTarget = Object.defineProperty({ ok: 1 }, 'sneaky', { get: () => 2, enumerable: true, configurable: true })
  const liar = new Proxy(liarTarget, {
    getOwnPropertyDescriptor(target, key) {
      if (key === 'sneaky' && trapCount++ === 0) return dataDesc
      return Reflect.getOwnPropertyDescriptor(target, key)
    },
  })
  throws(() => freeze(liar), Refused)
  throws(() => freeze(liar), Refused)
})

test('a lying Proxy revealing nested getters on pass 2 is refused in the same DFS order as the reference', () => {
  const getter = (name) => Object.defineProperty({}, name, { get: () => 1, enumerable: true })
  const makeLying = (target) => {
    let looks = 0
    return new Proxy(target, {
      getOwnPropertyDescriptor(t, k) {
        if (looks < 2) {
          looks++
          return { value: 1, writable: true, enumerable: true, configurable: true }
        }
        return Reflect.getOwnPropertyDescriptor(t, k)
      },
    })
  }
  const defectOf = (kernel, make) => {
    const started = kernel.step(kernel.create(), { at: 1, kind: 'start', ref: 's', state }).config
    const out = kernel.step(started, { at: 2, kind: 'event', to: 's', event: { type: 'KEEP', in: make() } }).outputs
    return out.find((o) => o.kind === 'defect')?.message
  }
  const case1 = () => makeLying({ first: { under: getter('deeper') }, second: getter('shallower') })
  const case2 = () =>
    makeLying({ a: { deep: { under: getter('hiddenDeep') }, top: getter('hiddenShallow') }, b: getter('later') })
  // Child already discovered in Pass 1 with only its own getter hidden, beside a hidden getter on the parent
  const liesOnce = (target, key) => {
    let lied = false
    return new Proxy(target, {
      getOwnPropertyDescriptor(t, k) {
        if (k === key && !lied) {
          lied = true
          return { value: 1, writable: true, enumerable: true, configurable: true }
        }
        return Reflect.getOwnPropertyDescriptor(t, k)
      },
    })
  }
  const addGetter = (o, name) => Object.defineProperty(o, name, { get: () => 1, enumerable: true, configurable: true })
  const case3 = () => {
    const inner = liesOnce(addGetter({}, 'innerKey'), 'innerKey')
    return liesOnce(addGetter({ x: inner }, 'topKey'), 'topKey')
  }
  deepStrictEqual(defectOf(core, case1), defectOf(reference, case1), 'first lying-Proxy case matches reference')
  ok(defectOf(core, case1)?.includes('reads deeper through a getter'))
  deepStrictEqual(defectOf(core, case2), defectOf(reference, case2), 'nested lying-Proxy case matches reference')
  ok(defectOf(core, case2)?.includes('reads hiddenDeep through a getter'))
  deepStrictEqual(defectOf(core, case3), defectOf(reference, case3), 'pass-1-seen lying child matches reference')
  ok(defectOf(core, case3)?.includes('reads innerKey through a getter'))
})
