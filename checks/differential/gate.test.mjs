// The kernel's gate against the reference's: sequences of what a gate is told, drawn from a seed, with every output,
// whether it holds a step, and whether it gave back the gate it was given compared after each one. A step's
// configuration and outputs are compared by identity, since a gate hands on what it was given.
//
//   node --test 'checks/differential/gate.test.mjs'
//
// A failure names its seed. `SEED=<n> SEQUENCES=1 node --test checks/differential/gate.test.mjs` runs that one again.
import { deepStrictEqual, ok } from 'node:assert'
import { test } from 'node:test'
import { core } from '../../core/index.ts'
import { reference } from '../../reference/index.ts'

const SEQUENCES = Number(process.env.SEQUENCES ?? 20000)
const FIRST = Number(process.env.SEED ?? 1)
const LENGTH = 40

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

const ASKERS = ['q1', 'q2', 'q3', 'q4']
const answer = (to) => ({ kind: 'answer', to, outcome: { ok: true, value: to } })

/** A step that committed: a configuration that is nobody else's, and outputs that answer some askers. */
// holds: gate.in-commit-order
const committed = (rng, commit) => {
  const outputs = []
  for (let count = rng.below(4); count > 0; count--) {
    outputs.push(rng.chance(0.7) ? answer(rng.pick(ASKERS)) : { kind: 'abort', id: rng.below(9) })
  }
  const input = { kind: 'committed', commit, config: { of: commit }, outputs }
  if (rng.chance(0.4)) input.asked = rng.pick(ASKERS)
  return input
}

/** Counts what the sequences reached, for `STATS=1`. */
const tally = (seen, outputs) => {
  for (const output of outputs) {
    const key =
      output.kind === 'dropped' ? `dropped, ${output.answers[0]?.outcome.failure.kind ?? 'nobody'}` : output.kind
    seen.set(key, (seen.get(key) ?? 0) + 1)
  }
}

const sequence = (seed, seen) => {
  const rng = seeded(seed)
  // holds: gate.nothing-leaves-above-the-watermark
  // holds: gate.absent-without-a-watermark
  const setup = { watermark: rng.chance(0.85) }
  const sides = [reference.gate, core.gate].map((gate) => ({ gate, config: gate.create(setup) }))
  let commit = 0
  let held = 0

  for (let index = 0; index < LENGTH; index++) {
    const roll = rng.next()
    // How far the store says it got: mostly near the last commit, now and then behind what it said before
    const near = () => commit - 6 + rng.below(8)
    let input
    if (roll < 0.6) {
      // holds: gate.read-only-step-waits-for-what-it-read
      // A step that wrote nothing has the number its snapshot was read at, which a step before it may have too
      if (rng.chance(0.8)) commit++
      // And now and then a number below the last, which a host does not give and the contract does not exclude: a
      // step waits for every step committed before it to leave, whatever number it has
      input = committed(rng, rng.chance(0.1) ? commit - 1 - rng.below(3) : commit)
    } else if (roll < 0.94) input = { kind: 'durable', upTo: near() }
    // holds: gate.loss-is-reported
    // holds: answer.lost-commit-says-so
    else if (roll < 0.97) input = { kind: 'lost', durable: near(), why: 'the disk was pulled' }
    // holds: gate.stop-keeps-what-is-durable
    else input = { kind: 'stop', durable: near(), why: 'the app is closing' }
    const where = `seed ${seed}, input ${index}: ${JSON.stringify(input)}`

    const [theirs, ours] = sides.map((side) => {
      const before = side.config
      const stepped = side.gate.step(before, input)
      side.config = stepped.gate
      return { ...stepped, before }
    })
    deepStrictEqual(ours.outputs, theirs.outputs, `the outputs differ: ${where}`)
    for (const [at, output] of ours.outputs.entries()) {
      if (output.kind !== 'go') continue
      const said = theirs.outputs[at]
      ok(output.config === said.config && output.outputs === said.outputs, `a step that left is a copy: ${where}`)
    }
    ok(core.gate.idle(ours.gate) === reference.gate.idle(theirs.gate), `whether it holds a step differs: ${where}`)
    ok(
      (ours.gate === ours.before) === (theirs.gate === theirs.before),
      `one gave back the gate it was given and the other did not: ${where}`,
    )
    // The gate a step was given is as it was: the same input on it gives the same again
    if (rng.chance(0.2)) {
      deepStrictEqual(core.gate.step(ours.before, input).outputs, ours.outputs, `a gate was written to: ${where}`)
    }
    if (!core.gate.idle(ours.gate)) held++
    if (seen !== undefined) tally(seen, theirs.outputs)
  }
  return held
}

test(`the kernel's gate and the reference's agree over ${SEQUENCES} sequences drawn from a seed`, () => {
  ok(SEQUENCES >= 1)
  let held = 0
  const seen = process.env.STATS === undefined ? undefined : new Map()
  for (let seed = FIRST; seed < FIRST + SEQUENCES; seed++) held += sequence(seed, seen)
  if (seen !== undefined)
    console.log(
      [...seen]
        .sort()
        .map(([key, count]) => `${count}\t${key}`)
        .join('\n'),
    )
  // A gate that never holds a step compares little: after a fair share of what it is told, it must hold one
  ok(held > SEQUENCES * (LENGTH / 8), `a step was held after only ${held} of ${SEQUENCES * LENGTH} inputs`)
})

test('a gate holding many steps lets each go without the others being copied', () => {
  // What a step costs to join and to leave is read from the gate itself, not from a clock: each gate made along
  // the way still holds what it held, and the last holds nothing
  let gate = core.gate.create({ watermark: true })
  const earlier = []
  const n = 5000
  for (let commit = 1; commit <= n; commit++) {
    gate = core.gate.step(gate, { kind: 'committed', commit, config: { of: commit }, outputs: [] }).gate
    if (commit % 1000 === 0) earlier.push([gate, commit])
  }
  ok(!core.gate.idle(gate))
  let left = 0
  for (let upTo = 1; upTo <= n; upTo++) {
    const stepped = core.gate.step(gate, { kind: 'durable', upTo })
    deepStrictEqual(
      stepped.outputs.map((output) => [output.kind, output.commit]),
      [['go', upTo]],
    )
    gate = stepped.gate
    left++
  }
  ok(left === n && core.gate.idle(gate))
  for (const [was, commit] of earlier) {
    const all = core.gate.step(was, { kind: 'durable', upTo: n }).outputs
    ok(all.length === commit && all[0].commit === 1, `the gate as it was at ${commit} holds its ${commit} steps yet`)
  }
})
