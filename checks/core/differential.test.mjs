// The kernel against the reference, on inputs no case was written for: sequences drawn from a seed over a few small
// definitions, with every output, every readable state and whether anything is in flight compared after each input.
// Functions are compared by identity.
//
//   node --test 'checks/core/differential.test.mjs'
//
// A failure names its seed. `SEED=<n> SEQUENCES=1 node --test checks/core/differential.test.mjs` runs that one again.
import { deepStrictEqual, ok } from 'node:assert'
import { test } from 'node:test'
import { answered, define, given, prepared } from '../../contract/index.ts'
import { core } from '../../core/index.ts'
import { reference } from '../../reference/index.ts'

const SEQUENCES = Number(process.env.SEQUENCES ?? 12000)
const FIRST = Number(process.env.SEED ?? 1)
const LENGTH = 48

// ---- A seed ----

const seeded = (seed) => {
  let a = seed >>> 0
  const next = () => {
    a = (a + 0x6d2b79f5) >>> 0
    let t = a
    t = Math.imul(t ^ (t >>> 15), t | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
  const below = (n) => Math.floor(next() * n)
  return { next, below, pick: (list) => list[below(list.length)], chance: (p) => next() < p }
}

// ---- Rows, one store for each kernel, with the unit that takes back what a failed handler wrote ----

const store = () => {
  let held = new Map()
  return {
    put: (key, value) => void held.set(key, value),
    all: () => Object.fromEntries(held),
    copy: () => {
      const other = store()
      for (const [key, value] of held) other.put(key, value)
      return other
    },
    unit: (run) => {
      const before = new Map(held)
      try {
        return run()
      } catch (error) {
        held = before
        throw error
      }
    },
  }
}

/** The store the handlers write to: whichever kernel is being stepped. */
let rows = store()
/** A scope a handler kept past its return, and what is tried with it later: that kernel's, like its rows. */
let stashed

/** Uses a scope that was kept, from where a move calls: its handler has returned, so the scope is dead. */
const late = () => {
  if (stashed === undefined) return
  const { scope, how } = stashed
  stashed = undefined
  if (how === 'raise') scope.raise({ type: 'GO' })
  else if (how === 'tell') scope.tell('s', { type: 'GO' })
  else if (how === 'arm') scope.arm('t1')
  else if (how === 'disarm') scope.disarm('t1')
  else scope.refuse?.('late', 'a refusal made after its handler returned')
}

// ---- Definitions whose handlers do what their event, their ask or their data tells them ----

/** Does what a program says with the scope, and gives the change it carries. A handler has no state of its own. */
const run = (program, scope) => {
  if (program === null || typeof program !== 'object') return undefined
  for (const [op, a, b] of program.ops ?? []) {
    // A handler that catches what its scope threw goes on, and has failed all the same
    if (op === 'caught') {
      try {
        run({ ops: [a] }, scope)
      } catch {
        continue
      }
    } else if (op === 'raise') scope.raise(a)
    else if (op === 'tell') scope.tell(a, b)
    else if (op === 'arm') scope.arm(a, b)
    else if (op === 'disarm') scope.disarm(a)
    else if (op === 'put') rows.put(a, `${scope.ref}@${scope.at}:${b}:${scope.now}:${Object.keys(scope.data)}`)
    else if (op === 'poke') program.bag.n++
    else if (op === 'pokeData' && typeof scope.data.n === 'object') (scope.data.n[SYM] ?? scope.data.n).deep.push(1)
    else if (op === 'stash') stashed = { scope, how: a }
    else if (op === 'throw') throw new Error(a)
    else if (op === 'refuse') throw scope.refuse('declined', a, { why: b })
    else if (op === 'reads' && a === 'raise') scope.raise({ type: 'GO', held: unsoundOf(b) })
    else if (op === 'reads' && a === 'tell') scope.tell('s', { type: 'GO', held: unsoundOf(b) })
    // A change whose data reads a field through a getter, made here: one that came in an input was not taken
    else if (op === 'reads') return { ...program.next, data: { ...program.next?.data, n: unsoundOf(b) } }
  }
  return program.next
}

const on = (event, scope) => run(event.program, scope)

/** Ends an ask the way `how` says, with `next` the change the program carried. */
const end = (how, value, next, scope, extra) => {
  if (how === 'answered') return answered(value, next)
  if (how === 'declined') return answered(scope.refuse('declined', 'kept', { value }), next)
  if (how === 'refusal') return scope.refuse('declined', 'returned')
  if (how === 'thenable') return extra
  return value
}

const answerer = (args, scope) => end(args?.how, args?.value, run(args?.program, scope), scope, args?.thenable)

const work = (input) => input
const twoPhase = {
  prepare: (args, scope) => {
    const next = run(args?.program, scope)
    if (args?.how === 'prepared') return prepared(args.value, next)
    return end(args?.how, args?.value, next, scope, args?.thenable)
  },
  work,
  done: (outcome, scope) => {
    const told = outcome.ok ? outcome.value : outcome.failure.error
    const promised = (value) => value === thenable || value === callable
    const value = promised(told?.value) ? told.value : [told?.value, promised(scope.args?.value)]
    return end(told?.how, value, run(told?.program, scope), scope, told?.thenable)
  },
}
const noPrepare = { work, done: twoPhase.done }

const done = (outcome, scope) => run(outcome.ok ? outcome.value?.program : outcome.failure.error?.program, scope)
const progress = (update, scope) => run(update?.program, scope)
const args = (data) => {
  late()
  if (data.bad === true) throw new Error('the args were asked to throw')
  // What the state may read is part of what it launches with
  return { n: data.n, sees: Object.keys(data).join(',') }
}
const acquire = () => {}
const release = () => {}
const hold = {
  args,
  acquire,
  release,
  acquired: (scope) => run(scope.data.plan?.acquired, scope),
  failed: (failure, scope) => run(failure.error?.program, scope),
}
const bare = { acquire, release }
const expired = (scope) => run(scope.data.plan?.expired, scope)
const setup = (scope) => void run(scope.data.plan?.setup, scope)
const invariant = (value) => {
  if (value.data.inv === 'throw') throw new Error('the invariant was asked to throw')
  return value.data.inv
}

const tree = define({
  data: { n: 0, first: 'a', plan: null, inv: true, bad: false },
  initial: (data) => {
    late()
    // What was given is frozen before anything reads it, a state's own start included
    if (data.bad === true && typeof data.n === 'object') data.n.deep.push(1)
    return data.first
  },
  setup,
  on: { GO: on, PING: on },
  internal: { TICK: on, GO: on },
  answers: { GET: answerer, SLOW: twoPhase },
  postpones: ['ROOTKEEP'],
  arms: { t1: { after: 5, expired }, t2: { whenArmed: 'ignore', expired } },
  invariants: { inv: invariant },
  states: {
    a: {
      data: { ax: 1 },
      initial: 'x',
      postpones: ['KEEPME', 'SLOW'],
      on: { PING: on },
      holds: { h1: hold, h2: bare },
      // Work on a state whose child postpones an ask: what the work asks is kept under the state the work is on
      run: { args, work, done, progress },
      states: {
        x: { on: { GO: on }, run: { args, work, done, progress } },
        y: {
          data: { yy: 0 },
          postpones: ['GO', 'SLOW'],
          answers: { GET: answerer, QUICK: noPrepare },
          arms: { t1: { after: 1, expired } },
          on: { KEEPME: on },
          invariants: { low: (value) => (value.data.yy > 5 ? 'yy is over five' : true) },
        },
      },
    },
    b: {
      data: { must: given },
      write: { args, work, done, progress },
      on: { PING: on },
      // An answer with work on the state of a write: which of the two settles first decides which move is made
      answers: { GET: answerer, QUICK: noPrepare },
    },
    c: {
      initial: 'w',
      setup,
      states: {
        w: { run: { work }, holds: { h: bare }, postpones: ['PING'] },
        v: { setup, internal: { TICK: on }, arms: { t3: { expired } }, answers: { SLOW: noPrepare } },
      },
    },
  },
})

const flat = define({
  data: { n: 0, plan: null, inv: true, bad: false },
  on: { GO: on, PING: on, TICK: on },
  answers: { GET: answerer, SLOW: twoPhase, QUICK: noPrepare },
  postpones: ['KEEPME'],
  arms: { t1: { after: 2, expired }, t2: { after: 9, whenArmed: 'ignore', expired } },
  holds: { h1: hold },
  run: { args, work, progress },
  invariants: { inv: invariant },
})

const writer = define({
  data: { n: 0, plan: null, bad: false },
  initial: 'idle',
  setup,
  states: {
    idle: { on: { GO: on, PING: on }, answers: { GET: answerer } },
    busy: {
      data: { must: 0 },
      write: { args, work, done, progress },
      postpones: ['GO', 'GET', 'SLOW'],
      on: { PING: on },
      answers: { QUICK: twoPhase },
      holds: { h1: hold },
    },
    after: { answers: { SLOW: twoPhase, GET: answerer }, on: { GO: on }, internal: { TICK: on } },
  },
})

/** What `define` makes of a definition, or nothing where it refuses to build it. */
const built = (def) => {
  try {
    return define(def)
  } catch {
    return undefined
  }
}

// Definitions that must not start, each for a reason of its own
const broken = [
  { on: { GO: on } },
  Object.freeze({ on: Object.freeze({ GO: on }) }),
  ...[
    { write: null },
    { run: null },
    { run: 5 },
    { initial: 'a', states: { a: null } },
    { initial: 'a', states: { a: 5 } },
    { initial: 'a', states: null },
    { holds: [] },
    { holds: { h: null } },
    { on: 5 },
    { data: 5 },
    { answers: { GET: null } },
    { arms: { t1: null } },
    { arms: { t1: { expired, after: 'soon' } } },
    { arms: { t1: { expired, after: -1 } } },
    { arms: { t1: { expired, whenArmed: 'never' } } },
    { invariants: { inv: 5 } },
    { invariants: [] },
    { run: { work, progress: 1 } },
    { write: { work, done, progress: 'no' } },
    { initial: 'a', states: { a: { initial: 'b', states: { b: { internal: [] } } } } },
  ]
    .map(built)
    .filter((def) => def !== undefined),
  define({ data: { n: 0 }, initial: 'a', states: { a: { data: { n: 1 } } } }),
  define({ initial: 'nope', states: { a: {} } }),
  define({ states: { a: {} } }),
  define({ initial: 'a', states: { a: {}, 'b.c': {} } }),
  define({ data: { must: given }, initial: 'a', states: { a: {} } }),
  define({
    write: { work, done },
    initial: 'a',
    states: { a: { initial: 'b', states: { b: { write: { work, done } } } } },
  }),
  define({ run: { done } }),
  define({ write: { work } }),
  define({ initial: 'a', states: { a: { holds: { h: { acquire } } } } }),
  define({ holds: { h: { acquire, release, failed: 1 } } }),
  define({ answers: { GET: { work } } }),
  define({ answers: { GET: { work, done, prepare: 1 } } }),
  define({ initial: 'a', states: { a: { on: { GO: 1 } } } }),
  define({ internal: { GO: null } }),
  define({ arms: { t1: { after: 1 } } }),
  define({ setup: 1 }),
  define({ postpones: 'GO' }),
  define({ initial: 'a', states: { a: { postpones: ['GO', 1] } } }),
]

// What a change may name on each definition: the paths it has, and the fields declared on the way to each
const ROOT = ['n', 'plan', 'inv', 'bad']
const SHAPES = new Map([
  [
    tree,
    {
      fields: [...ROOT, 'first', 'ax', 'yy'],
      paths: [
        ['a', [...ROOT, 'first', 'ax']],
        ['a.x', [...ROOT, 'first', 'ax']],
        ['a.y', [...ROOT, 'first', 'ax', 'yy']],
        ['a.y', [...ROOT, 'first', 'ax', 'yy']],
        ['b', [...ROOT, 'first', 'must'], 'must'],
        ['b', [...ROOT, 'first', 'must'], 'must'],
        ['c', [...ROOT, 'first']],
        ['c.w', [...ROOT, 'first']],
        ['c.v', [...ROOT, 'first']],
      ],
      starts: [undefined, {}, { first: 'b', must: 1 }, { first: 'c' }, { first: 'a', n: 2 }],
    },
  ],
  [flat, { fields: ROOT, paths: [], starts: [undefined, {}, { n: 3 }] }],
  [
    writer,
    {
      fields: ['n', 'plan', 'bad', 'must'],
      paths: [
        ['idle', ['n', 'plan', 'bad']],
        ['busy', ['n', 'plan', 'bad', 'must']],
        ['busy', ['n', 'plan', 'bad', 'must']],
        ['after', ['n', 'plan', 'bad']],
      ],
      starts: [undefined, {}, { n: 1 }],
    },
  ],
])

const DEFS = [tree, tree, flat, writer]
const REFS = ['s', '1', '__proto__']
const ASKERS = ['q1', 'q2', 'q3']
const TYPES = ['GO', 'GO', 'GO', 'PING', 'PING', 'TICK', 'KEEPME', 'ROOTKEEP', 'WHAT', 'toString']
const NAMES = ['GET', 'GET', 'SLOW', 'SLOW', 'QUICK', 'KEEPME', 'WHAT', 'constructor']
const PATHS = ['a', 'a.x', 'a.y', 'b', 'c', 'c.w', 'c.v', 'idle', 'busy', 'after', 'nope', 'a.nope', '']
const FIELDS = ['n', 'first', 'plan', 'inv', 'bad', 'ax', 'yy', 'must', 'zzz']
const TIMERS = ['t1', 't1', 't1', 't2', 't2', 't3', 'nope']
const WAITS = [undefined, undefined, 3, 3, 0, 7, -1, Number.NaN]
const HOWS = [undefined, undefined, 'answered', 'declined', 'refusal', 'prepared', 'prepared', 'thenable']
const LATE = ['raise', 'tell', 'arm', 'disarm', 'refuse']
// What a handler that was not synchronous would return
const thenable = Promise.resolve()
// And a record with a field named `then` that holds data, which nothing could await: a value like any other
const THEN = ['th', 'en'].join('')
const plan = (value) => ({ first: 'a', [THEN]: value })
// A function that could be awaited is a promise as much as an object that could
const callable = Object.assign(() => {}, { [THEN]: (resolve) => resolve(1) })
// A key that is no text, and values a kernel neither reads nor freezes. Nothing here changes them
const SYM = Symbol('under a symbol')
class Box {}
const OPAQUE = [new Map([['k', 1]]), new Date(0), new Box()]
/** The values made that are not one value. A kernel takes none, and leaves each as it was: none is ever frozen. */
let unsound = []
/** A plain value that reads a key through a getter, at its top or below it: not one value, and taken nowhere. */
const reads = (deep) => {
  const top = Object.defineProperty({ first: 1 }, 'second', { get: () => 2, enumerable: !deep })
  const value = deep ? { deep: [0, { under: top }] } : top
  unsound.push(value)
  return value
}
/**
 * A value made to lie: it says a key is a field the first time it is looked at, and reads it through a getter
 * after. Once frozen it can no longer say so, which is when a kernel finds it, so it is left partly frozen.
 */
const liar = () => {
  let looks = 0
  const told = { value: 1, writable: true, enumerable: true, configurable: true }
  const target = Object.defineProperty({ first: 1 }, 'second', { get: () => 2, enumerable: true, configurable: true })
  return new Proxy(target, {
    getOwnPropertyDescriptor: (held, key) =>
      key === 'second' && looks++ === 0 ? told : Reflect.getOwnPropertyDescriptor(held, key),
  })
}
/** What is not one value, made where it is used: `how` is whether it lies, or else how deep its getter is. */
const unsoundOf = (how) => (how === 'lies' ? liar() : reads(how))
/** A change's data with a field that is not listed, which is no field of it. */
const unlisted = () => Object.defineProperty({}, 'n', { value: 5, enumerable: false })

// ---- What a sequence is drawn from ----

const drawValue = (rng, field, depth, shape) => {
  if (field === 'first') return rng.pick(['a', 'a', 'b', 'c', 'c', 'nope', 7])
  if (field === 'inv') return rng.pick([true, true, true, true, false, 'said no', 'throw'])
  if (field === 'bad') return rng.chance(0.2)
  if (field === 'plan') {
    if (rng.chance(0.2)) return null
    const [setup, expired, acquired] = [0, 1, 2].map(() => drawProgram(rng, depth, shape))
    return { setup, expired, acquired }
  }
  if (rng.chance(0.03)) return given
  if (rng.chance(0.1)) return Object.freeze({ deep: [rng.below(3)] })
  if (rng.chance(0.04)) return { [SYM]: { deep: [rng.below(3)] } }
  if (rng.chance(0.03)) return rng.pick(OPAQUE)
  return rng.pick([0, 1, 7, 9, 'text', { deep: [rng.below(3)] }])
}

/** A change: mostly one the definition at hand could take, now and then one no definition could. */
const drawNext = (rng, depth, shape) => {
  const roll = rng.next()
  if (roll < 0.3) return undefined
  if (roll < 0.33) {
    const odd = [7, null, [1], { nope: 1 }, { at: 3 }, { data: 4 }, thenable, { at: 'a', data: [] }, plan(1)]
    const data = [{ data: null }, { data: new Map([['n', 1]]) }, { data: thenable }, { data: unlisted() }]
    return rng.pick([...odd, ...data, callable, { at: 'a', data: unlisted() }, { data: { n: plan(null) } }])
  }
  const next = {}
  const wild = shape === undefined || rng.chance(0.12)
  const data = (fields, needed) => {
    next.data = {}
    for (let count = rng.below(3); count > 0; count--) {
      const field = rng.pick(fields)
      next.data[field] = drawValue(rng, field, depth, shape)
    }
    if (needed !== undefined && rng.chance(0.9)) next.data[needed] = rng.below(5)
  }
  if (wild) {
    if (rng.chance(0.55)) next.at = rng.pick(PATHS)
    if (rng.chance(0.7)) data(FIELDS)
  } else if (shape.paths.length > 0 && rng.chance(0.55)) {
    const [at, fields, needed] = rng.pick(shape.paths)
    next.at = at
    if (needed !== undefined || rng.chance(0.6)) data(fields, needed)
  } else data(rng.chance(0.85) ? shape.fields.slice(0, 3) : shape.fields)
  return next
}

const drawEvent = (rng, depth, shape) => {
  if (rng.chance(0.02)) return rng.pick([null, {}, { type: 3 }])
  return { type: rng.pick(TYPES), program: drawProgram(rng, depth - 1, shape) }
}

/** Something a scope may refuse to do, for a handler that catches what that throws. */
const drawMisuse = (rng) => {
  const event = rng.chance(0.5) ? {} : drawEvent(rng, 1, undefined)
  return rng.pick([
    ['raise', event],
    ['tell', rng.pick(REFS), event],
    ['arm', rng.pick(TIMERS), rng.pick(WAITS)],
    ['disarm', rng.pick(TIMERS)],
    ['throw', 'caught by the handler'],
  ])
}

function drawProgram(rng, depth, shape) {
  if (depth <= 0 || rng.chance(0.15)) return undefined
  const ops = []
  for (let count = rng.below(4); count > 0; count--) {
    const roll = rng.next()
    if (roll < 0.25) ops.push(['raise', drawEvent(rng, depth, shape)])
    else if (roll < 0.4) {
      ops.push(['tell', rng.chance(0.2) ? { peer: 'window' } : rng.pick(REFS), drawEvent(rng, depth, undefined)])
    } else if (roll < 0.64) ops.push(['arm', rng.pick(TIMERS), rng.pick(WAITS)])
    else if (roll < 0.76) ops.push(['disarm', rng.pick(TIMERS)])
    else if (roll < 0.95) ops.push(['put', `row ${rng.below(4)}`, rng.below(9)])
    else if (roll < 0.97) ops.push(['throw', 'the handler was asked to throw'])
    else if (roll < 0.98) ops.push(['refuse', 'the handler was asked to refuse', rng.below(3)])
    else if (roll < 0.985) ops.push([rng.chance(0.5) ? 'poke' : 'pokeData'])
    else if (roll < 0.993) ops.push(['stash', rng.pick(LATE)])
    else if (roll < 0.996) {
      // One misuse or two, since the first that was refused is what the handler failed with
      for (let misuses = 1 + rng.below(2); misuses > 0; misuses--) ops.push(['caught', drawMisuse(rng)])
    } else ops.push(['reads', rng.pick(['data', 'data', 'raise', 'tell']), rng.pick([true, false, 'lies'])])
  }
  // Now and then frozen at its top and not below, as a careless caller would hand it over
  const program = { ops, next: drawNext(rng, depth, shape), bag: { n: 0 } }
  return rng.chance(0.1) ? Object.freeze(program) : program
}

const drawTold = (rng, shape) => ({
  program: drawProgram(rng, 2, shape),
  how: rng.pick(HOWS),
  value: rng.chance(0.06) ? rng.pick([thenable, callable]) : rng.pick([1, 'two', { three: 3 }, plan('b'), plan(null)]),
  thenable,
})

const failed = (rng, shape) => ({
  ok: false,
  failure: { kind: 'failed', message: 'it broke', ...(rng.chance(0.6) ? { error: drawTold(rng, shape) } : {}) },
})

const drawStart = (rng, flight, ref, state) => {
  const shape = SHAPES.get(state)
  const start = { kind: 'start', ref, state }
  const give = shape === undefined || rng.chance(0.15) ? undefined : rng.pick(shape.starts)
  if (rng.chance(0.03)) start.given = rng.pick([null, 5, [1], new Map([['n', 1]]), unlisted()])
  else if (give !== undefined) start.given = give
  else if (rng.chance(0.3)) {
    start.given = {}
    for (let count = rng.below(3); count > 0; count--) {
      const field = rng.pick(FIELDS)
      start.given[field] = drawValue(rng, field, 2, shape)
    }
  }
  if (shape !== undefined && !flight.shapes.has(ref)) flight.shapes.set(ref, shape)
  return start
}

/** One input, drawn from what the outputs so far say is on its way, and now and then from what is not. */
const drawInput = (rng, flight, index) => {
  const some = (list, used) => {
    if (rng.chance(0.05) || list.length === 0)
      return used.length > 0 && rng.chance(0.7) ? rng.pick(used) : rng.below(60)
    const [id] = list.splice(rng.below(list.length), 1)
    used.push(id)
    return id
  }
  // Mostly the two addresses a sequence starts something at
  const ref = () => (rng.chance(0.9) ? REFS[rng.below(2)] : rng.pick(REFS))
  // What comes back belongs to one address or the other, and which is not known here
  const either = () => flight.shapes.get(REFS[rng.below(2)])
  const event = () => {
    const to = ref()
    return { kind: 'event', to, event: drawEvent(rng, 3, flight.shapes.get(to)) }
  }
  if (index < 2) return drawStart(rng, flight, REFS[index], rng.pick(DEFS))
  const roll = rng.next()
  // Something that comes back is drawn where something is on its way, and now and then where nothing is
  const nothing = (list) => list.length === 0 && rng.chance(0.85)
  if (roll < 0.3) return event()
  if (roll < 0.44) {
    const to = ref()
    const ask = {
      kind: 'ask',
      to,
      name: rng.pick(NAMES),
      from: rng.pick(ASKERS),
      args: drawTold(rng, flight.shapes.get(to)),
    }
    // Now and then work asks: mostly work that is on its way, and often the last launched, which is likely the
    // work of an answer, so that asks nest under the asks that work answers
    if (rng.chance(0.4)) {
      const last = flight.work[flight.work.length - 1]
      const known = rng.chance(0.6) ? last : rng.pick(flight.work)
      ask.by = known !== undefined && rng.chance(0.9) ? known : rng.below(60)
      if (rng.chance(0.7)) ask.name = rng.pick(['SLOW', 'SLOW', 'QUICK'])
    }
    return ask
  }
  if (roll < 0.5) {
    const work = flight.work.length > 0 && rng.chance(0.9) ? rng.pick(flight.work) : rng.below(60)
    const updates = []
    for (let count = rng.below(5); count > 0; count--) updates.push(drawTold(rng, either()))
    return { kind: 'progress', work, updates: rng.chance(0.2) ? Object.freeze(updates) : updates }
  }
  if (roll < 0.62) {
    if (nothing(flight.work)) return event()
    const outcome = rng.chance(0.75) ? { ok: true, value: drawTold(rng, either()) } : failed(rng, either())
    return { kind: 'settled', work: some(flight.work, flight.used), outcome }
  }
  if (roll < 0.68)
    return nothing(flight.timers) ? event() : { kind: 'expired', timer: some(flight.timers, flight.used) }
  if (roll < 0.76) {
    if (nothing(flight.acquiring)) return event()
    const hold = some(flight.acquiring, flight.used)
    const outcome = rng.chance(0.7) ? { ok: true } : failed(rng, either())
    if (outcome.ok) flight.held.push(hold)
    return { kind: 'acquired', hold, outcome }
  }
  if (roll < 0.8) {
    const from = rng.chance(0.5) ? flight.held : flight.acquiring
    const hold = from.length > 0 && rng.chance(0.9) ? rng.pick(from) : rng.below(60)
    return { kind: 'reported', hold, event: drawEvent(rng, 2, either()) }
  }
  if (roll < 0.86) {
    if (nothing(flight.releasing)) return event()
    const outcome = rng.chance(0.8) ? { ok: true } : failed(rng, undefined)
    return { kind: 'released', hold: some(flight.releasing, flight.used), outcome }
  }
  if (roll < 0.92) {
    const to = rng.pick(REFS)
    flight.shapes.delete(to)
    return drawStart(rng, flight, to, rng.chance(0.12) ? rng.pick(broken) : rng.pick(DEFS))
  }
  if (roll < 0.96) {
    if (rng.chance(0.25)) {
      flight.shapes.clear()
      return { kind: 'stop' }
    }
    const to = rng.pick(REFS)
    flight.shapes.delete(to)
    return { kind: 'stop', ref: to }
  }
  return { kind: 'asker-gone', from: rng.pick(ASKERS) }
}

/**
 * Puts a value that is not one value somewhere in what an input carries: at its top where `top`, or under it. No
 * handler is to see such an input: an event, an ask or a start is not taken, and work that ended with one failed.
 */
const spoil = (input, top, bad) => {
  if (input.kind === 'event' || input.kind === 'reported') {
    if (input.event === null || typeof input.event !== 'object') return input
    return { ...input, event: { ...input.event, held: bad } }
  }
  if (input.kind === 'ask') return { ...input, args: top ? bad : { ...input.args, held: bad } }
  if (input.kind === 'start') return { ...input, given: top ? bad : { n: 1, held: [bad] } }
  if (input.kind === 'progress') return { ...input, updates: [...input.updates, bad] }
  if (input.kind === 'settled' || input.kind === 'acquired' || input.kind === 'released') {
    return { ...input, outcome: top ? { ok: true, value: bad } : { ...input.outcome, held: bad } }
  }
  return input
}

/** What is no input: nothing a kernel could read, or an input that reads one of its own fields through a getter. */
const unreadable = (rng, input) => {
  if (rng.chance(0.3)) {
    // The last cannot even be looked at: asking what it is throws
    const hidden = new Proxy({}, { getPrototypeOf: () => void raise('it was not to be looked at') })
    return rng.pick([null, 5, 'stop', [input], new Map(), Object.assign(new Box(), input), () => input, hidden])
  }
  const field = rng.pick(['kind', 'at', 'event', 'outcome', 'more'])
  return Object.defineProperty({ ...input }, field, { get: () => 'stop', enumerable: rng.chance(0.8) })
}
const raise = (message) => {
  throw new Error(message)
}

// How something ended, said badly: not at all, not whether it went well, or that it failed and not how
const ENDED = [
  undefined,
  null,
  7,
  {},
  { ok: 'yes' },
  { ok: 1, value: 2 },
  { ok: false },
  { ok: false, failure: null },
  { ok: false, failure: { kind: 'failed' } },
  { ok: false, failure: { kind: 1, message: 'it broke' } },
  { ok: false, failure: new Map() },
  { ok: true },
  [true],
  // What is no table says nothing, whatever fields it has
  Object.assign([], { ok: true, value: 1 }),
  Object.assign(new Box(), { ok: false, failure: { kind: 'failed', message: 'it broke' } }),
]
// What a field that must be text or a number may hold instead
const WRONG = [undefined, null, 7, 'x', {}, [], true]

/** An input of no kind, or one that does not say what its kind must. */
const malformed = (rng, input) => {
  const roll = rng.next()
  if (roll < 0.2) return { ...input, kind: rng.pick(['nope', 7, undefined, 'toString', 'constructor', null]) }
  if (roll < 0.5 && 'outcome' in input) return { ...input, outcome: rng.pick(ENDED) }
  const fields = Object.keys(input).filter((field) => field !== 'at' && field !== 'kind')
  if (fields.length === 0) return { ...input, ref: rng.pick(WRONG) }
  const field = rng.pick(fields)
  const other = { ...input, [field]: rng.pick(WRONG) }
  if (rng.chance(0.3)) delete other[field]
  return other
}

const drawLimits = (rng) => {
  const roll = rng.next()
  if (roll < 0.45) return {}
  if (roll < 0.6) return { limits: { asks: 1 + rng.below(3) } }
  if (roll < 0.76) return { limits: { budget: 1 + rng.below(6), asks: 1 + rng.below(4) } }
  if (roll < 0.9) return { limits: { keep: rng.below(3) } }
  if (roll < 0.96) return { limits: { steps: 8 + rng.below(30) } }
  return { limits: { budget: 2 + rng.below(4), keep: 1, steps: 12 + rng.below(30) } }
}

// ---- Stepping two kernels side by side ----

const note = (flight, outputs) => {
  for (const output of outputs) {
    if (output.kind === 'launch') flight.work.push(output.work)
    else if (output.kind === 'acquire') flight.acquiring.push(output.hold)
    else if (output.kind === 'release') flight.releasing.push(output.hold)
    else if (output.kind === 'timer') flight.timers.push(output.timer)
    else if (output.kind === 'untimer') flight.timers = flight.timers.filter((timer) => timer !== output.timer)
  }
}

const show = (input) =>
  JSON.stringify(input, (_, value) =>
    typeof value === 'function' ? '[function]' : typeof value === 'symbol' ? String(value) : value,
  )

/** Counts what the sequences reached, for `STATS=1`: each kind of output, each handler by how it ended. */
const tally = (seen, outputs) => {
  const count = (key) => seen.set(key, (seen.get(key) ?? 0) + 1)
  for (const output of outputs) {
    count(output.kind === 'trace' ? `trace ${output.about}` : output.kind)
    if (output.kind === 'trace' && output.line.includes('no longer holds')) count('trace dropped: a kept report')
    if (output.kind === 'trace' && output.line.includes('said was dropped')) count('trace dropped: the rest of a batch')
    if (output.kind === 'answer' && !output.outcome.ok && output.outcome.failure.message.includes('has ended'))
      count('answer abandoned: the work that asked ended')
    if (output.kind === 'answer') count(`answer ${output.outcome.ok ? 'ok' : output.outcome.failure.kind}`)
    if (output.kind === 'answer' && output.outcome.ok && JSON.stringify(output.outcome.value)?.includes(`"${THEN}"`))
      count('answer ok, with a field named then')
    if (output.kind === 'launch' && JSON.stringify(output.input)?.includes(`"${THEN}"`))
      count('launch, with a field named then')
    if (output.kind === 'defect')
      count(
        `defect: ${output.message
          .replace(/^\S+: /, '')
          .split(' ')
          .slice(0, 5)
          .join(' ')}`,
      )
    // And why a handler failed, which is where a refusal says what it refused
    if (output.kind === 'defect' && output.message.includes('was kept: '))
      count(`why: ${output.message.split('was kept: ')[1].slice(0, 56)}`)
    if (output.kind !== 'log') continue
    count(`step ${output.step.status}`)
    for (const { kind, outcome } of output.step.handled) count(`handled ${kind} ${outcome}`)
  }
}

/**
 * The unit a side's handlers run in. A kernel sees for itself whether a handler threw, so one that takes back its
 * rows and says nothing, and one that throws by itself after a handler that did not, are units like any other.
 */
const unitOf = (side, mode, every) => {
  if (mode === 'none') return undefined
  if (mode === 'rows') return side.rows.unit
  if (mode === 'swallows') {
    return (run) => {
      try {
        return side.rows.unit(run)
      } catch {
        return undefined
      }
    }
  }
  return (run) =>
    side.rows.unit(() => {
      const got = run()
      if (++side.calls % every === 0) throw new Error('the unit threw by itself')
      return got
    })
}
const UNITS = ['none', 'rows', 'rows', 'rows', 'rows', 'rows', 'swallows', 'swallows', 'throws']

const sequence = (seed, seen) => {
  const rng = seeded(seed)
  const setup = drawLimits(rng)
  const mode = rng.pick(UNITS)
  const every = 2 + rng.below(6)
  const sides = [reference, core].map((kernel) => ({
    kernel,
    config: kernel.create(setup),
    rows: store(),
    calls: 0,
    stashed: undefined,
  }))
  const flight = { work: [], acquiring: [], held: [], releasing: [], timers: [], used: [], shapes: new Map() }
  let now = 0
  let steps = 0

  for (let index = 0; index < LENGTH; index++) {
    now += rng.chance(0.1) ? -rng.below(4) : rng.below(3)
    // Now and then a time that is no time, which gives the step the time of the one before
    const at = rng.chance(0.03) ? rng.pick([Number.NaN, undefined, '5', Number.POSITIVE_INFINITY, -1 / 0]) : now
    const drawn = { ...drawInput(rng, flight, index), at }
    unsound = []
    const odd = rng.next()
    const top = rng.chance(0.5)
    // A value made to lie is used up by the first look at it, so each kernel is handed one of its own
    const lies = odd >= 0.02 && odd < 0.028 ? () => spoil(drawn, top, liar()) : undefined
    const input =
      odd < 0.02
        ? spoil(drawn, top, reads(rng.chance(0.5)))
        : lies !== undefined
          ? lies()
          : odd < 0.038
            ? unreadable(rng, drawn)
            : odd < 0.06
              ? malformed(rng, drawn)
              : drawn
    const where = `seed ${seed}, input ${index}: ${show(input)}`
    const [ours, theirs] = [sides[1], sides[0]].map((side) => {
      rows = side.rows
      stashed = side.stashed
      const before = side.config
      const [calls, kept] = [side.calls, side.stashed]
      try {
        const stepped = side.kernel.step(before, lies?.() ?? input, unitOf(side, mode, every))
        side.config = stepped.config
        return { ...stepped, before, calls, kept }
      } catch (error) {
        return { threw: String(error) }
      } finally {
        side.stashed = stashed
        // What was not taken is left as it was, whichever kernel did not take it
        ok(!unsound.some(Object.isFrozen), `what was not taken was frozen: ${where}`)
      }
    })
    // A step throws for nothing it is handed
    ok(ours.threw === undefined, `the kernel threw out of a step (${ours.threw}): ${where}`)
    ok(theirs.threw === undefined, `the reference threw out of a step (${theirs.threw}): ${where}`)

    deepStrictEqual(ours.outputs, theirs.outputs, `the outputs differ: ${where}`)
    deepStrictEqual(core.snapshot(ours.config), reference.snapshot(theirs.config), `the states differ: ${where}`)
    for (const ref of REFS) {
      deepStrictEqual(core.read(ours.config, ref), reference.read(theirs.config, ref), `${ref} differs: ${where}`)
    }
    ok(core.idle(ours.config) === reference.idle(theirs.config), `whether anything is in flight differs: ${where}`)
    deepStrictEqual(sides[1].rows.all(), sides[0].rows.all(), `the rows differ: ${where}`)
    // An input that changes nothing gives back the configuration it was given, and no other does
    ok(
      (theirs.config === theirs.before) === (ours.config === ours.before),
      `one gave back the configuration it was given and the other did not: ${where}`,
    )

    // The configuration a step was given is as it was: the same input on it gives the same again
    if (rng.chance(0.12)) {
      const replay = { rows: store(), calls: ours.calls }
      rows = replay.rows
      stashed = ours.kept
      const again = core.step(ours.before, lies?.() ?? input, unitOf(replay, mode, every))
      deepStrictEqual(again.outputs, ours.outputs, `a configuration was written to: ${where}`)
      deepStrictEqual(
        core.snapshot(again.config),
        core.snapshot(ours.config),
        `a configuration was written to: ${where}`,
      )
    }

    note(flight, theirs.outputs)
    if (theirs.outputs.some((output) => output.kind === 'log')) steps++
    if (seen !== undefined) tally(seen, theirs.outputs)
  }
  return steps
}

test(`the kernel and the reference agree over ${SEQUENCES} sequences drawn from a seed`, () => {
  ok(SEQUENCES >= 1)
  let steps = 0
  const seen = process.env.STATS === undefined ? undefined : new Map()
  for (let seed = FIRST; seed < FIRST + SEQUENCES; seed++) steps += sequence(seed, seen)
  if (seen !== undefined)
    console.log(
      [...seen]
        .sort()
        .map(([key, count]) => `${count}\t${key}`)
        .join('\n'),
    )
  // A sequence that takes no step compares nothing: most inputs here must be steps
  ok(steps > SEQUENCES * (LENGTH / 3), `only ${steps} steps were taken in ${SEQUENCES * LENGTH} inputs`)
})

test('a limit that is no count is refused by both, in the same words', () => {
  const said = (kernel, limits) => {
    try {
      kernel.create({ limits })
      return 'made'
    } catch (error) {
      return `${error.constructor.name}: ${error.message}`
    }
  }
  const odd = [0, 1, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, '3', null, undefined, 2 ** 53]
  let refused = 0
  for (const name of ['budget', 'keep', 'steps', 'asks']) {
    for (const limit of odd) {
      const ours = said(core, { [name]: limit })
      ok(ours === said(reference, { [name]: limit }), `${name}: ${String(limit)} is ${ours} to the kernel`)
      if (ours !== 'made') refused++
    }
  }
  // Some of these are counts and some are not: a list that refused none, or all, would compare nothing
  ok(refused > 8 && refused < 4 * odd.length - 8, `${refused} were refused`)
})
