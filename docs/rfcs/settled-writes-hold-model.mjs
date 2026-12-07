// A model of one launch rule, checked over every interleaving it can reach. Beside docs/rfcs/settled-writes.md
// (section 11.3, "A state that holds the work under its parent"). It imports nothing:
//
//   node docs/rfcs/settled-writes-hold-model.mjs
//
// What is modelled: one parent with a mode (active | paused) and keyed work under it. A step commits a new
// configuration and a list of outputs. Outputs leave in commit order once the durable sequence D has passed their
// commit (the gate). The process may crash at any moment: commits past D are lost, and so is everything in memory.
//
// What is checked, all stated over what the outside can see:
//   OBS     no work is launched between a "paused" notice and the next "resumed" notice
//   ONCE    no work is launched while it is already in flight
//   OWED    when every commit is durable and the mode is active, every piece of wanted work is in flight
//   NOTHING when every commit is durable, nothing is in flight that the configuration does not ask for
//
// Rules under test (node hold-model.mjs prints each):
//   reconcile   launch = wanted, not held after the step, not already started. Decided when outputs are worked out.
//   recheck     the same, and a launch is read again as it leaves the gate: dropped and un-started if held by then.
//   no-hold     mutant: the hold is not consulted.
//   re-emit     mutant: a resume launches everything wanted, started or not.
//   no-unstart  mutant: recheck, but a dropped launch stays marked as started.

const KEYS = ['a', 'b']
const MAX_AHEAD = 4 // commits allowed ahead of D

const RULES = {
  reconcile: { hold: true, reemit: false, recheck: false, unstart: false },
  recheck: { hold: true, reemit: false, recheck: true, unstart: true },
  'no-hold': { hold: false, reemit: false, recheck: false, unstart: false },
  're-emit': { hold: true, reemit: true, recheck: false, unstart: false },
  'no-unstart': { hold: true, reemit: false, recheck: true, unstart: false },
}

const start = () => ({
  durable: { paused: false, wanted: [] }, // the configuration at D
  ahead: [], // commits past D, each { cfg, out }
  started: [], // the kernel's memory: launches it has decided and that have not ended
  world: [], // work in flight outside
  mode: 'active', // what the notices that have left say
})
const latest = (s) => (s.ahead.length ? s.ahead[s.ahead.length - 1].cfg : s.durable)
const has = (xs, x) => xs.includes(x)
const without = (xs, x) => xs.filter((y) => y !== x)
const withIt = (xs, x) => (has(xs, x) ? xs : [...xs, x].sort())
const key = (s) => JSON.stringify(s)

/** The launches a step says, by the rule: the one place a hold is consulted in `reconcile`. */
const launches = (rule, cfg, started, resumed) => {
  const out = []
  let next = started
  for (const k of cfg.wanted) {
    if (rule.hold && cfg.paused) continue
    if (has(next, k) && !(rule.reemit && resumed)) continue
    out.push(`launch ${k}`)
    next = withIt(next, k)
  }
  return { out, started: next }
}

const commit = (rule, s, change) => {
  const before = latest(s)
  let cfg = { paused: before.paused, wanted: [...before.wanted] }
  let started = s.started
  let world = s.world
  const out = []
  let resumed = false
  switch (change.kind) {
    case 'ask':
      cfg.wanted = withIt(cfg.wanted, change.k)
      break
    case 'unwant':
      cfg.wanted = without(cfg.wanted, change.k)
      if (has(started, change.k)) out.push(`cancel ${change.k}`)
      started = without(started, change.k)
      break
    case 'finish': // the work ended outside, and its `done` is this step
      cfg.wanted = without(cfg.wanted, change.k)
      started = without(started, change.k)
      world = without(world, change.k)
      break
    case 'pause':
      cfg.paused = true
      out.push('paused')
      break
    case 'resume':
      cfg.paused = false
      resumed = true
      out.push('resumed')
      break
  }
  const said = launches(rule, cfg, started, resumed)
  return { ...s, ahead: [...s.ahead, { cfg, out: [...out, ...said.out] }], started: said.started, world }
}

/** D passes the first `n` commits ahead of it, and what they said leaves in order. */
const durable = (rule, s, n, fail) => {
  let { durable: cfgD, started, world, mode } = s
  const now = latest(s)
  for (const entry of s.ahead.slice(0, n)) {
    for (const o of entry.out) {
      const [what, k] = o.split(' ')
      if (what === 'paused') mode = 'paused'
      else if (what === 'resumed') mode = 'active'
      else if (what === 'cancel') world = without(world, k)
      else {
        if (rule.recheck && now.paused) {
          if (rule.unstart) started = without(started, k)
          continue
        }
        if (mode === 'paused') fail('OBS', `launch ${k} after the paused notice`)
        if (has(world, k)) fail('ONCE', `launch ${k} while it is in flight`)
        world = withIt(world, k)
      }
    }
    cfgD = entry.cfg
  }
  return { durable: cfgD, ahead: s.ahead.slice(n), started, world, mode }
}

/** The process ends. What is past D is lost, and a start reconciles the durable configuration. */
const crash = (rule, s, fail) => {
  const cfg = s.durable
  let world = []
  const said = launches(rule, cfg, [], false)
  for (const o of said.out) {
    const k = o.split(' ')[1]
    if (s.mode === 'paused') fail('OBS', `launch ${k} at a start that found the parent paused`)
    world = withIt(world, k)
  }
  return { durable: cfg, ahead: [], started: said.started, world, mode: s.mode }
}

const atRest = (s, fail) => {
  if (s.ahead.length) return
  for (const k of s.world) if (!has(s.durable.wanted, k)) fail('NOTHING', `${k} is in flight and not asked for`)
  if (!s.durable.paused)
    for (const k of s.durable.wanted) if (!has(s.world, k)) fail('OWED', `${k} is asked for, not held and not launched`)
}

const moves = (s) => {
  const out = []
  const cfg = latest(s)
  if (s.ahead.length < MAX_AHEAD) {
    for (const k of KEYS) {
      // One life of a key at a time: the kernel tells a second asking of `k` from the first by a generation, which
      // this model does not carry, so `k` is asked again or finished only once nothing said about it is still ahead.
      const settled = !s.ahead.some((entry) => entry.out.some((o) => o.endsWith(` ${k}`)))
      if (!has(cfg.wanted, k)) {
        if (settled) out.push({ kind: 'ask', k })
      } else out.push({ kind: 'unwant', k })
      if (settled && has(s.world, k) && has(s.started, k) && has(cfg.wanted, k)) out.push({ kind: 'finish', k })
    }
    out.push({ kind: cfg.paused ? 'resume' : 'pause' })
  }
  for (let n = 1; n <= s.ahead.length; n++) out.push({ kind: 'durable', n })
  out.push({ kind: 'crash' })
  return out
}

const explore = (name) => {
  const rule = RULES[name]
  const seen = new Map([[key(start()), null]])
  const queue = [start()]
  const failures = new Map()
  let edges = 0
  while (queue.length) {
    const s = queue.shift()
    for (const m of moves(s)) {
      edges++
      let broke
      const fail = (prop, why) => {
        broke ??= { prop, why }
      }
      const next =
        m.kind === 'durable'
          ? durable(rule, s, m.n, fail)
          : m.kind === 'crash'
            ? crash(rule, s, fail)
            : commit(rule, s, m)
      if (!broke) atRest(next, fail)
      if (broke) {
        if (!failures.has(broke.prop)) {
          const path = [m]
          for (let k = key(s); seen.get(k); k = seen.get(k).from) path.unshift(seen.get(k).move)
          failures.set(broke.prop, { why: broke.why, path })
        }
        continue
      }
      const k = key(next)
      if (seen.has(k)) continue
      seen.set(k, { from: key(s), move: m })
      queue.push(next)
    }
  }
  return { name, states: seen.size, edges, failures }
}

const say = (m) => (m.kind === 'durable' ? `durable+${m.n}` : m.k ? `${m.kind} ${m.k}` : m.kind)
for (const name of Object.keys(RULES)) {
  const r = explore(name)
  console.log(`${name}: ${r.states} states, ${r.edges} moves, ${r.failures.size ? 'FAILS' : 'holds'}`)
  for (const [prop, f] of r.failures) console.log(`  ${prop}: ${f.why}\n    ${f.path.map(say).join(', ')}`)
}
