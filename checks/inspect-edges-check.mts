// Which edge between systems the causal inspector gives, and when it gives none, with each message delivered by hand:
// the windows and the backend are joined by ports that hold what crosses until the check says which goes next, so
// each case is one ordering, chosen. `inspect-order-check` runs the orderings; this says what each rule is.
//
//   npx vitest run inspect-edges
import { deepStrictEqual, strictEqual } from 'node:assert'
import { rest, run, system } from './checks.mts'
import { forNet, type System } from '../src/index.ts'
import { createInspector, type Inspector } from '../src/inspect.ts'

type Asks = { WORK: { args: {}; answer: string } }
type PaneEvent =
  | { type: 'TELL' }
  | { type: 'TELL_OTHER' }
  | { type: 'TELL_THIRD' }
  | { type: 'ASK'; key: string }
  | { type: 'DROP'; key: string }
  | { type: 'BOTH'; key: string }
  | { type: 'NOTE' }
type Net = {
  systems: { desk: { events: { type: 'PING' } | { type: 'PONG' } | { type: 'SHOUT' }; asks: Asks } }
  surfaces: { pane: { events: PaneEvent } }
  views: {}
}
const net = forNet<Net>()
const desk = net<{}, { type: 'PING' } | { type: 'PONG' } | { type: 'SHOUT' }, Asks>()({
  on: {
    PING: () => {},
    PONG: () => {},
    SHOUT: (_, { broadcast }) => {
      broadcast('pane', { type: 'NOTE' })
    },
  },
  answers: { WORK: () => 'done' },
})
/** Tells the desk, asks it for work under a key and gives that up, and takes the notes it is sent. */
const pane = net<{ data: { got: number }; calls: { work: 'each' } }, PaneEvent>()({
  data: { got: 0 },
  calls: ({ each }) => ({
    work: each('desk', 'WORK', {
      done: (outcome, { data }) => (outcome.ok ? { data: { got: data.got + 1 } } : undefined),
    }),
  }),
  on: {
    TELL: (_, { tell }) => {
      tell('desk', { type: 'PING' })
    },
    TELL_OTHER: (_, { tell }) => {
      tell('desk', { type: 'PONG' })
    },
    TELL_THIRD: (_, { tell }) => {
      tell('desk', { type: 'SHOUT' })
    },
    ASK: ({ key }, { call }) => {
      call('work', key)
    },
    DROP: ({ key }, { cancel }) => {
      cancel('work', key)
    },
    BOTH: ({ key }, { call, cancel }) => {
      call('work', key)
      cancel('work', key)
    },
    NOTE: () => {},
  },
})

/** A backend, and windows joined to it by hand: what a window sends up waits in `up`, and what comes down to it in `down`. */
const byHand = (inspector: Inspector) => {
  const backend = system({ side: 'backend', ...inspector.hooks('backend') })
  const made = backend.start('desk', desk)
  const window = (name: string, joined = true) => {
    const up: Array<() => void> = []
    const down: Array<() => void> = []
    const near: System = system({ side: 'window', ...inspector.hooks(name) })
    const join = (): void => {
      near.attach({
        tell: (to, event) => {
          up.push(() => backend.port.tell(to, event))
        },
        ask: (to, asked, args, progress, done) => {
          let leave = (): void => {}
          up.push(() => {
            leave = backend.port.ask(
              to,
              asked,
              args,
              (update) => {
                down.push(() => progress(update))
              },
              (outcome) => {
                down.push(() => done(outcome))
              },
            )
          })
          // Giving it up crosses too, behind the ask.
          return () => {
            up.push(() => leave())
          }
        },
        follow: (feature, view, args, updated, failed) => backend.port.follow(feature, view, args, updated, failed),
      })
      backend.attach({
        tell: (to, event) => {
          down.push(() => near.port.tell(to, event))
        },
        ask: () => () => {},
        follow: () => ({ stop: () => {} }),
      })
    }
    if (joined) join()
    const handle = near.start('pane', pane)
    /** Delivers the next that waits, or so many of them. */
    const deliver = (queue: Array<() => void>, count = 1): void => {
      for (let index = 0; index < count; index++) queue.shift()!()
    }
    return {
      name,
      near,
      handle,
      up,
      down,
      join,
      send: (event: PaneEvent): number => {
        near.send(handle, event)
        return inspector.steps.at(-1)!.log.number
      },
      deliver,
    }
  }
  /** What each step of a system that took something of this name came of, from another system. */
  const came = (of: string, name: string): string[][] =>
    inspector.steps
      .filter((step) => step.system === of && step.log.handled.some((each) => each.name === name && each.across))
      .map((step) =>
        step.causes
          .filter((edge) => edge.fromSystem !== of)
          .map((edge) => `${edge.kind} ${edge.fromSystem}#${edge.fromStep}`),
      )
  return { backend, made, window, came }
}

await run([
  [
    'what one window sends is taken in the order it sent it, and each is given its edge',
    () => {
      const inspector = createInspector()
      const { window, came } = byHand(inspector)
      const one = window('one')
      const first = one.send({ type: 'TELL' })
      const second = one.send({ type: 'TELL' })
      one.deliver(one.up, 2)
      deepStrictEqual(came('backend', 'PING'), [[`tell one#${first}`], [`tell one#${second}`]])
    },
  ],
  [
    'what two windows have waiting is in no order: none of it is given an edge, nor what joins it, until as many are taken as were waiting',
    () => {
      const inspector = createInspector()
      const { window, came } = byHand(inspector)
      const one = window('one')
      const two = window('two')
      one.send({ type: 'TELL' })
      two.send({ type: 'TELL' })
      // Two wait, one from each. The first taken could be either, and then one is left that cannot be told from it.
      two.deliver(two.up)
      deepStrictEqual(came('backend', 'PING'), [[]])
      // One more is told while that one waits: it waits with it, and is no more known than it is.
      one.send({ type: 'TELL' })
      one.deliver(one.up)
      one.deliver(one.up)
      deepStrictEqual(came('backend', 'PING'), [[], [], []])
      // All three were taken. The next is the only one waiting.
      const alone = two.send({ type: 'TELL' })
      two.deliver(two.up)
      deepStrictEqual(came('backend', 'PING').at(-1), [`tell two#${alone}`])
    },
  ],
  [
    'as many wait under one name as the limit, and each is given its edge; one more, and none of them is',
    () => {
      for (const [waiting, edges] of [
        [2, 2],
        [3, 0],
      ] as const) {
        const inspector = createInspector({ limit: 2 })
        const { window, came } = byHand(inspector)
        const one = window('one')
        for (let count = 0; count < waiting; count++) one.send({ type: 'TELL' })
        one.deliver(one.up, waiting)
        strictEqual(came('backend', 'PING').filter((edges) => edges.length).length, edges)
        // Once they are taken, the next alone is known again.
        const next = one.send({ type: 'TELL' })
        one.deliver(one.up)
        deepStrictEqual(came('backend', 'PING').at(-1), [`tell one#${next}`])
      }
    },
  ],
  [
    'what is taken with nothing waiting was sent by what is not inspected, and its name is given no edge again',
    () => {
      const inspector = createInspector()
      const { backend, window, came } = byHand(inspector)
      const one = window('one')
      // A port nothing inspects tells the backend what the window also tells it.
      backend.port.tell('desk', { type: 'PING' })
      one.send({ type: 'TELL' })
      one.deliver(one.up)
      one.send({ type: 'TELL' })
      one.deliver(one.up)
      deepStrictEqual(came('backend', 'PING'), [[], [], []])
    },
  ],
  [
    'an ask is given its edge and its answer the step that answered it, and of two asks waiting, giving one up leaves the other its own',
    async () => {
      const inspector = createInspector()
      const { window, came } = byHand(inspector)
      const one = window('one')
      const first = one.send({ type: 'ASK', key: 'a' })
      const second = one.send({ type: 'ASK', key: 'b' })
      // The second is given up while both wait. The first is still the oldest, and is not the one given up.
      one.send({ type: 'DROP', key: 'b' })
      one.deliver(one.up)
      deepStrictEqual(came('backend', 'WORK'), [[`ask one#${first}`]])
      // The second is taken before word that it was given up: it waits alone, and is the one.
      one.deliver(one.up)
      deepStrictEqual(came('backend', 'WORK'), [[`ask one#${first}`], [`ask one#${second}`]])
      one.deliver(one.up)
      // The first's answer is from the backend's step that took and answered it.
      const answering = inspector.steps.find(
        (step) => step.system === 'backend' && step.log.handled.some((each) => each.kind === 'ask'),
      )!
      one.deliver(one.down)
      const answered = inspector.steps.find(
        (step) => step.system === 'one' && step.log.handled.some((each) => each.kind === 'answer'),
      )!
      deepStrictEqual(answered.causes, [
        {
          kind: 'answer',
          fromSystem: 'one',
          fromStep: first,
          toSystem: 'one',
          toStep: answered.log.number,
          opId: 1,
          ref: 'desk',
          name: 'WORK',
        },
        {
          kind: 'answer',
          fromSystem: 'backend',
          fromStep: answering.log.number,
          toSystem: 'one',
          toStep: answered.log.number,
          opId: 1,
          ref: 'desk',
          name: 'WORK',
        },
      ])
      // The second was answered too, to nobody: nothing waits for it, and nothing is under way.
      one.deliver(one.down)
      await rest()
      deepStrictEqual(inspector.inFlight(), [])
      strictEqual(one.near.read(one.handle).data.got, 1)
    },
  ],
  [
    'an ask given up with another behind it may never come: neither is given an edge, whether it comes or not, and none is ever given a wrong one',
    () => {
      for (const comes of [true, false]) {
        const inspector = createInspector()
        const { window, came } = byHand(inspector)
        const one = window('one')
        one.send({ type: 'ASK', key: 'a' })
        one.send({ type: 'DROP', key: 'a' })
        one.send({ type: 'ASK', key: 'b' })
        // What waits to go up: the first ask, word that it was given up, and the second ask.
        if (comes) one.deliver(one.up, 3)
        else {
          // The first never arrives, as one does not that word of its being given up overtook: it is never taken.
          const [, gone, next] = one.up.splice(0)
          gone!()
          next!()
        }
        deepStrictEqual(came('backend', 'WORK'), comes ? [[], []] : [[]])
        one.deliver(one.down, one.down.length)
        // Where both came, as many were taken as waited, and the next alone is known. Where one never came, one is
        // still thought to be waiting, and the name is given no edge again.
        const next = one.send({ type: 'ASK', key: 'c' })
        one.deliver(one.up)
        deepStrictEqual(came('backend', 'WORK').at(-1), comes ? [`ask one#${next}`] : [])
      }
    },
  ],
  [
    'an ask made and given up in one step never left: it does not wait, and the next is not taken for it',
    () => {
      const inspector = createInspector()
      const { window, came } = byHand(inspector)
      const one = window('one')
      one.send({ type: 'BOTH', key: 'a' })
      strictEqual(one.up.length, 0)
      deepStrictEqual(inspector.inFlight(), [])
      const next = one.send({ type: 'ASK', key: 'b' })
      one.deliver(one.up)
      deepStrictEqual(came('backend', 'WORK'), [[`ask one#${next}`]])
      deepStrictEqual(inspector.defects, [])
    },
  ],
  [
    'a name nothing waits under any more takes no room from one something does',
    () => {
      // Two names are kept. Something waits under one, and under two others something is told and taken at once.
      const inspector = createInspector({ limit: 2 })
      const { window, came } = byHand(inspector)
      const one = window('one')
      const two = window('two')
      const waiting = one.send({ type: 'TELL' })
      for (const type of ['TELL_OTHER', 'TELL_THIRD'] as const) {
        two.send({ type })
        two.deliver(two.up)
      }
      // What was taken left nothing waiting, and what still waits is still known.
      one.deliver(one.up)
      deepStrictEqual(came('backend', 'PING'), [[`tell one#${waiting}`]])
    },
  ],
  [
    'a broadcast is given its edge in each window that has only it to take, and a window that is hooked again is no further behind',
    () => {
      const inspector = createInspector()
      const { backend, made, window, came } = byHand(inspector)
      const one = window('one')
      const two = window('two')
      const shout = (): number => {
        backend.send(made, { type: 'SHOUT' })
        return inspector.steps.at(-1)!.log.number
      }
      const first = shout()
      one.deliver(one.down)
      // Hooked again under its name, as a scenario does that makes its systems afresh: what it had not taken still waits for it.
      inspector.hooks('two')
      two.deliver(two.down)
      deepStrictEqual(
        [came('one', 'NOTE'), came('two', 'NOTE')],
        [[[`broadcast backend#${first}`]], [[`broadcast backend#${first}`]]],
      )
      // Two wait for one window, which takes them both: neither is known. The other took each as it came.
      const second = shout()
      two.deliver(two.down)
      const third = shout()
      two.deliver(two.down)
      one.deliver(one.down, 2)
      deepStrictEqual(came('two', 'NOTE').slice(1), [[`broadcast backend#${second}`], [`broadcast backend#${third}`]])
      deepStrictEqual(came('one', 'NOTE').slice(1), [[], []])
      // Caught up, the next is known in both.
      const fourth = shout()
      one.deliver(one.down)
      two.deliver(two.down)
      deepStrictEqual(
        [came('one', 'NOTE').at(-1), came('two', 'NOTE').at(-1)],
        [[`broadcast backend#${fourth}`], [`broadcast backend#${fourth}`]],
      )
    },
  ],
  [
    'more broadcasts than are kept, taken one at a time, are each still given the step that made them',
    () => {
      const inspector = createInspector({ limit: 2 })
      const { backend, made, window } = byHand(inspector)
      const one = window('one')
      const from: Array<number | undefined> = []
      for (let count = 0; count < 4; count++) {
        backend.send(made, { type: 'SHOUT' })
        const shouted = inspector.steps.at(-1)!.log.number
        one.deliver(one.down)
        from.push(inspector.steps.at(-1)!.causes[0]?.fromStep === shouted ? shouted : undefined)
      }
      deepStrictEqual(from.includes(undefined), false)
    },
  ],
  [
    'overflowing the pending pool map or clearing mid-flight blinds the channel so no false cross-system edge is ever emitted',
    () => {
      // 1. Tell pool map overflow past limit blinds tells (never evicting an in-flight name to falsely match a newer send).
      const overTells = createInspector({ limit: 2 })
      const t = byHand(overTells)
      const one = t.window('one')
      const two = t.window('two')
      one.send({ type: 'TELL' })
      one.send({ type: 'TELL_OTHER' })
      one.send({ type: 'TELL_THIRD' }) // 3rd distinct in-flight tell overflows limit=2
      two.send({ type: 'TELL' })
      one.deliver(one.up) // one's earlier PING arrives: must NOT get a false edge to two
      deepStrictEqual(t.came('backend', 'PING'), [[]])

      // 2. Single-window clear while a tell, ask, and broadcast are in flight: delivering them BEFORE
      // any post-clear send must produce no stale pre-clear edges, and fresh sends after recover exact edges.
      const singleClear = createInspector()
      const sc = byHand(singleClear)
      const sw = sc.window('sw')
      sw.send({ type: 'TELL' })
      sw.send({ type: 'ASK', key: 'a' })
      sc.backend.send(sc.made, { type: 'SHOUT' })
      singleClear.clear()
      // Deliver pre-clear messages while waiting === 1 (single system, single broadcast): must NOT emit stale edges.
      sw.deliver(sw.up, 2)
      sw.deliver(sw.down, 2)
      deepStrictEqual(sc.came('backend', 'PING'), [[]])
      deepStrictEqual(sc.came('backend', 'WORK'), [[]])
      deepStrictEqual(sc.came('sw', 'NOTE'), [[]])
      // Once drained, fresh post-clear messages from the same window get exact edges again.
      const scTell = sw.send({ type: 'TELL' })
      const scAsk = sw.send({ type: 'ASK', key: 'b' })
      sc.backend.send(sc.made, { type: 'SHOUT' })
      const scShout = singleClear.steps.at(-1)!.log.number
      sw.deliver(sw.up, 2)
      sw.deliver(sw.down, 2)
      deepStrictEqual(sc.came('backend', 'PING').at(-1), [`tell sw#${scTell}`])
      deepStrictEqual(sc.came('backend', 'WORK').at(-1), [`ask sw#${scAsk}`])
      deepStrictEqual(sc.came('sw', 'NOTE').at(-1), [`broadcast backend#${scShout}`])

      // 2a. Multi-window clear while a tell, ask, or broadcast is still in flight suppresses stale pre-clear edges,
      // and edges recover cleanly once the in-flight messages drain.
      const midClear = createInspector()
      const c = byHand(midClear)
      const w1 = c.window('w1')
      const w2 = c.window('w2')
      w1.send({ type: 'TELL' })
      w1.send({ type: 'ASK', key: 'a' })
      c.backend.send(c.made, { type: 'SHOUT' })
      midClear.clear()
      w2.send({ type: 'TELL' })
      w2.send({ type: 'ASK', key: 'b' })
      c.backend.send(c.made, { type: 'SHOUT' })
      w1.deliver(w1.up, 2)
      w1.deliver(w1.down)
      deepStrictEqual(c.came('backend', 'PING'), [[]])
      deepStrictEqual(c.came('backend', 'WORK'), [[]])
      deepStrictEqual(c.came('w1', 'NOTE'), [[]])
      // Drain the remaining post-clear messages (and the answer to w1's earlier ask) sent while pre-clear ones were in flight.
      w2.deliver(w2.up, 2)
      w1.deliver(w1.down, 2)
      w2.deliver(w2.down, 3)
      // Now caught up: fresh tells, asks, and broadcasts all get exact edges again.
      const nextTell = w1.send({ type: 'TELL' })
      const nextAsk = w1.send({ type: 'ASK', key: 'c' })
      c.backend.send(c.made, { type: 'SHOUT' })
      const nextShout = midClear.steps.at(-1)!.log.number
      w1.deliver(w1.up, 2)
      w1.deliver(w1.down)
      deepStrictEqual(c.came('backend', 'PING').at(-1), [`tell w1#${nextTell}`])
      deepStrictEqual(c.came('backend', 'WORK').at(-1), [`ask w1#${nextAsk}`])
      deepStrictEqual(c.came('w1', 'NOTE').at(-1), [`broadcast backend#${nextShout}`])

      // 2b. Clearing after a completed broadcast (nothing in flight) keeps broadcast edges working,
      // both for the same broadcast name and for a name first broadcast afterward.
      const cleanClear = createInspector()
      const cc = byHand(cleanClear)
      const cw = cc.window('cw')
      cw.send({ type: 'TELL' })
      cw.send({ type: 'ASK', key: 'a' })
      cc.backend.send(cc.made, { type: 'SHOUT' })
      cw.deliver(cw.up, 2)
      cw.deliver(cw.down, 2)
      cleanClear.clear()
      const tStep = cw.send({ type: 'TELL' })
      const aStep = cw.send({ type: 'ASK', key: 'b' })
      cc.backend.send(cc.made, { type: 'SHOUT' })
      const bStep = cleanClear.steps.at(-1)!.log.number
      cw.deliver(cw.up, 2)
      cw.deliver(cw.down, 2)
      deepStrictEqual(cc.came('backend', 'PING'), [[`tell cw#${tStep}`]])
      deepStrictEqual(cc.came('backend', 'WORK'), [[`ask cw#${aStep}`]])
      deepStrictEqual(cc.came('cw', 'NOTE'), [[`broadcast backend#${bStep}`]])
      // A brand-new broadcast name first sent after clear also gets its edge.
      const bHook = cleanClear.hooks('freshBackend')
      const wHook = cleanClear.hooks('freshWin')
      bHook.log({
        number: 99,
        status: 'committed',
        handled: [],
        changed: {},
        sent: [{ kind: 'broadcast', to: 'pane', name: 'FRESH' }],
      })
      wHook.log({
        number: 99,
        status: 'committed',
        handled: [{ kind: 'event', ref: 'pane', name: 'FRESH', across: 'backend' }],
        changed: {},
        sent: [],
      })
      deepStrictEqual(
        cleanClear.steps.at(-1)!.causes.map((e) => `${e.kind} ${e.fromSystem}#${e.fromStep}`),
        ['broadcast freshBackend#99'],
      )

      // 2c. A tell/ask name poisoned before clear (arrived with none waiting) stays blind after clear.
      const poisoned = createInspector()
      const pBack = poisoned.hooks('backend')
      const pWin = poisoned.hooks('win')
      pBack.log({
        number: 1,
        status: 'committed',
        handled: [{ kind: 'event', ref: 'hub', name: 'GHOST', across: 'window' }],
        changed: {},
        sent: [],
      })
      poisoned.clear()
      pWin.log({
        number: 2,
        status: 'committed',
        handled: [],
        changed: {},
        sent: [{ kind: 'tell', to: 'hub', name: 'GHOST' }],
      })
      pBack.log({
        number: 2,
        status: 'committed',
        handled: [{ kind: 'event', ref: 'hub', name: 'GHOST', across: 'window' }],
        changed: {},
        sent: [],
      })
      deepStrictEqual(poisoned.steps.at(-1)!.causes, [])

      // 3. Overflowing shouts by distinct broadcast names OR by hooked/hearing systems > limit blinds broadcasts cleanly.
      const overShouts = createInspector({ limit: 1 })
      const b1 = overShouts.hooks('backend')
      const wHooks1 = overShouts.hooks('win1')
      // Broadcast name 1, then distinct name 2 overflows shouts (limit=1); earlier A immediately gets no edge, and later C gets no edge either.
      b1.log({
        number: 1,
        status: 'committed',
        handled: [],
        changed: {},
        sent: [{ kind: 'broadcast', to: 'pane', name: 'A' }],
      })
      b1.log({
        number: 2,
        status: 'committed',
        handled: [],
        changed: {},
        sent: [{ kind: 'broadcast', to: 'pane', name: 'B' }],
      })
      wHooks1.log({
        number: 1,
        status: 'committed',
        handled: [{ kind: 'event', ref: 'pane', name: 'A', across: 'backend' }],
        changed: {},
        sent: [],
      })
      deepStrictEqual(overShouts.steps.at(-1)!.causes, [])
      b1.log({
        number: 3,
        status: 'committed',
        handled: [],
        changed: {},
        sent: [{ kind: 'broadcast', to: 'pane', name: 'C' }],
      })
      wHooks1.log({
        number: 2,
        status: 'committed',
        handled: [{ kind: 'event', ref: 'pane', name: 'C', across: 'backend' }],
        changed: {},
        sent: [],
      })
      deepStrictEqual(overShouts.steps.at(-1)!.causes, [])
      // Hooking up to exact limit systems after a broadcast keeps shouts live; exceeding limit blinds shouts for all names.
      const atLimit = createInspector({ limit: 2 })
      const bAt = atLimit.hooks('backend')
      bAt.log({
        number: 1,
        status: 'committed',
        handled: [],
        changed: {},
        sent: [{ kind: 'broadcast', to: 'pane', name: 'A' }],
      })
      const lateAt1 = atLimit.hooks('late1')
      atLimit.hooks('late2') // heard.size === 2 === limit -> must NOT blind
      bAt.log({
        number: 2,
        status: 'committed',
        handled: [],
        changed: {},
        sent: [{ kind: 'broadcast', to: 'pane', name: 'A' }],
      })
      lateAt1.log({
        number: 1,
        status: 'committed',
        handled: [{ kind: 'event', ref: 'pane', name: 'A', across: 'backend' }],
        changed: {},
        sent: [],
      })
      strictEqual(atLimit.steps.at(-1)!.causes.length, 1)
      const overHeard = createInspector({ limit: 2 })
      const bh = overHeard.hooks('backend')
      bh.log({
        number: 1,
        status: 'committed',
        handled: [],
        changed: {},
        sent: [{ kind: 'broadcast', to: 'pane', name: 'A' }],
      })
      const l1 = overHeard.hooks('late1')
      overHeard.hooks('late2')
      overHeard.hooks('late3') // heard.size becomes 3 > limit 2 -> blinds shouts (even for a new broadcast name B)
      bh.log({
        number: 2,
        status: 'committed',
        handled: [],
        changed: {},
        sent: [{ kind: 'broadcast', to: 'pane', name: 'B' }],
      })
      l1.log({
        number: 1,
        status: 'committed',
        handled: [{ kind: 'event', ref: 'pane', name: 'B', across: 'backend' }],
        changed: {},
        sent: [],
      })
      deepStrictEqual(overHeard.steps.at(-1)!.causes, [])
      // Overflowing all.heard inside hear() directly (2 windows hooked before broadcast, both hear under limit=1):
      // first window (size === 1 === limit) gets its edge; second window (size === 2 > limit) blinds shouts.
      const overHear = createInspector({ limit: 1 })
      const bh2 = overHear.hooks('backend')
      const whA = overHear.hooks('a')
      const whB = overHear.hooks('b')
      bh2.log({
        number: 1,
        status: 'committed',
        handled: [],
        changed: {},
        sent: [{ kind: 'broadcast', to: 'pane', name: 'A' }],
      })
      whA.log({
        number: 1,
        status: 'committed',
        handled: [{ kind: 'event', ref: 'pane', name: 'A', across: 'backend' }],
        changed: {},
        sent: [],
      })
      strictEqual(overHear.steps.at(-1)!.causes.length, 1)
      whB.log({
        number: 1,
        status: 'committed',
        handled: [{ kind: 'event', ref: 'pane', name: 'A', across: 'backend' }],
        changed: {},
        sent: [],
      })
      deepStrictEqual(overHear.steps.at(-1)!.causes, [])
    },
  ],
  [
    'finished local and across-link asks are evicted from ops so they cannot crowd out an answered ask still awaiting done',
    () => {
      // 1. Local finished asks (deleted on `done`): with limit=1 (ops cap 4), five finished asks after ask #1 is answered
      //    must not evict ask #1 before its `done` arrives.
      const localDone = createInspector({ limit: 1 })
      const h1 = localDone.hooks('sys')
      let step = 0
      h1.log({
        number: ++step,
        status: 'committed',
        handled: [],
        changed: {},
        sent: [{ kind: 'ask', id: 1, to: 'svc', name: 'Q' }],
      })
      h1.log({
        number: ++step,
        status: 'committed',
        handled: [{ kind: 'answer', ref: 'caller', name: 'Q', id: 1 }],
        changed: {},
        sent: [],
      })
      const answeredLocal = step
      for (let id = 2; id <= 6; id++) {
        h1.log({
          number: ++step,
          status: 'committed',
          handled: [],
          changed: {},
          sent: [{ kind: 'ask', id, to: 'svc', name: 'Q' }],
        })
        h1.log({
          number: ++step,
          status: 'committed',
          handled: [{ kind: 'answer', ref: 'caller', name: 'Q', id }],
          changed: {},
          sent: [],
        })
        h1.log({
          number: ++step,
          status: 'committed',
          handled: [{ kind: 'done', ref: 'caller', name: 'Q', id }],
          changed: {},
          sent: [],
        })
      }
      h1.log({
        number: ++step,
        status: 'committed',
        handled: [{ kind: 'done', ref: 'caller', name: 'Q', id: 1 }],
        changed: {},
        sent: [],
      })
      deepStrictEqual(
        localDone.steps.at(-1)!.causes.map((e) => `${e.kind}:${e.fromStep}:${e.opId}`),
        [`done:${answeredLocal}:1`],
      )

      // 2. Across-link asks (deleted on answer/abandoned): same-system ask #1 is answered locally (kept until `done`),
      //    then five across-link asks arrive and are answered. The across-link asks must be deleted on answer so they
      //    never evict ask #1, while ask #1 itself (not `across`) must NOT be deleted on its answer.
      const acrossDone = createInspector({ limit: 1 })
      const hb = acrossDone.hooks('backend')
      step = 0
      hb.log({
        number: ++step,
        status: 'committed',
        handled: [],
        changed: {},
        sent: [{ kind: 'ask', id: 1, to: 'svc', name: 'LOCAL' }],
      })
      hb.log({
        number: ++step,
        status: 'committed',
        handled: [{ kind: 'ask', ref: 'svc', name: 'LOCAL', id: 1 }],
        changed: {},
        sent: [{ kind: 'answer', id: 1, to: 'svc', name: 'LOCAL' }],
      })
      hb.log({
        number: ++step,
        status: 'committed',
        handled: [{ kind: 'answer', ref: 'caller', name: 'LOCAL', id: 1 }],
        changed: {},
        sent: [],
      })
      const answeredSame = step
      for (let id = 2; id <= 6; id++) {
        hb.log({
          number: ++step,
          status: 'committed',
          handled: [{ kind: 'ask', ref: 'svc', name: 'REMOTE', id, across: 'window' }],
          changed: {},
          sent: [{ kind: 'answer', id, to: 'svc', name: 'REMOTE' }],
        })
      }
      hb.log({
        number: ++step,
        status: 'committed',
        handled: [{ kind: 'done', ref: 'caller', name: 'LOCAL', id: 1 }],
        changed: {},
        sent: [],
      })
      deepStrictEqual(
        acrossDone.steps.at(-1)!.causes.map((e) => `${e.kind}:${e.fromStep}:${e.opId}`),
        [`done:${answeredSame}:1`],
      )
    },
  ],
])
