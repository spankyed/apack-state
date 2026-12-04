// Exact cross-system causal edges in the inspector via `WireOrigin`: the windows and the backend are joined by hand
// through ports that hold what crosses (preserving `how?: PortSending`) until the check says which goes next, so each
// case tests one chosen ordering under concurrency, cancellation, drops, uninspected peers, and `clear()`.
// `inspect-order-check` explores all orderings over a real `@apackdev/link`; this checks every individual rule.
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
        tell: (to, event, how) => {
          up.push(() => backend.port.tell(to, event, how))
        },
        ask: (to, asked, args, progress, done, how) => {
          let leave = (): void => {}
          up.push(() => {
            leave = backend.port.ask(
              to,
              asked,
              args,
              (update, progressHow) => {
                down.push(() => progress(update, progressHow))
              },
              (outcome, replyHow) => {
                down.push(() => done(outcome, replyHow))
              },
              how,
            )
          })
          // Giving it up crosses too, behind the ask.
          return () => {
            up.push(() => leave())
          }
        },
        follow: (feature, view, args, updated, failed, how) =>
          backend.port.follow(feature, view, args, updated, failed, how),
      })
      backend.attach({
        tell: (to, event, how) => {
          down.push(() => near.port.tell(to, event, how))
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
    'what one window sends is taken in the order it sent it, and each is given its exact edge',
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
    'two windows telling the same event concurrently each keep their exact edge regardless of delivery order',
    () => {
      const inspector = createInspector()
      const { window, came } = byHand(inspector)
      const one = window('one')
      const two = window('two')
      const oneFirst = one.send({ type: 'TELL' })
      const twoFirst = two.send({ type: 'TELL' })
      // Deliver two before one, then interleave another from one.
      two.deliver(two.up)
      const oneSecond = one.send({ type: 'TELL' })
      one.deliver(one.up, 2)
      deepStrictEqual(came('backend', 'PING'), [
        [`tell two#${twoFirst}`],
        [`tell one#${oneFirst}`],
        [`tell one#${oneSecond}`],
      ])
    },
  ],
  [
    'more concurrent tells than limit still give every retained step its exact cause without blinding',
    () => {
      const inspector = createInspector({ limit: 2 })
      const { window, came } = byHand(inspector)
      const one = window('one')
      const s1 = one.send({ type: 'TELL' })
      const s2 = one.send({ type: 'TELL' })
      const s3 = one.send({ type: 'TELL' })
      one.deliver(one.up, 3)
      // Only the last 2 steps are retained in `steps`, and both carry their exact sender step.
      deepStrictEqual(came('backend', 'PING'), [[`tell one#${s2}`], [`tell one#${s3}`]])
      strictEqual(s1 < s2, true)
    },
  ],
  [
    'what arrives from an uninspected peer has no edge and never poisons subsequent edges from inspected windows',
    () => {
      const inspector = createInspector()
      const { backend, window, came } = byHand(inspector)
      const one = window('one')
      // A port nothing inspects tells the backend what the window also tells it.
      backend.port.tell('desk', { type: 'PING' })
      const first = one.send({ type: 'TELL' })
      one.deliver(one.up)
      const second = one.send({ type: 'TELL' })
      one.deliver(one.up)
      deepStrictEqual(came('backend', 'PING'), [[], [`tell one#${first}`], [`tell one#${second}`]])
    },
  ],
  [
    'an ask is given its edge and its answer the step that answered it, and of two asks waiting, giving one up leaves both exact',
    async () => {
      const inspector = createInspector()
      const { window, came } = byHand(inspector)
      const one = window('one')
      const first = one.send({ type: 'ASK', key: 'a' })
      const second = one.send({ type: 'ASK', key: 'b' })
      // The second is given up while both wait.
      one.send({ type: 'DROP', key: 'b' })
      one.deliver(one.up, 3)
      deepStrictEqual(came('backend', 'WORK'), [[`ask one#${first}`], [`ask one#${second}`]])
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
    'an ask given up with another behind it keeps exact edges whether the cancelled ask arrives or is dropped',
    () => {
      for (const comes of [true, false]) {
        const inspector = createInspector()
        const { window, came } = byHand(inspector)
        const one = window('one')
        const first = one.send({ type: 'ASK', key: 'a' })
        one.send({ type: 'DROP', key: 'a' })
        const second = one.send({ type: 'ASK', key: 'b' })
        if (comes) one.deliver(one.up, 3)
        else {
          const [, gone, next] = one.up.splice(0)
          gone!()
          next!()
        }
        deepStrictEqual(
          came('backend', 'WORK'),
          comes ? [[`ask one#${first}`], [`ask one#${second}`]] : [[`ask one#${second}`]],
        )
        one.deliver(one.down, one.down.length)
        const third = one.send({ type: 'ASK', key: 'c' })
        one.deliver(one.up)
        deepStrictEqual(came('backend', 'WORK').at(-1), [`ask one#${third}`])
      }
    },
  ],
  [
    'an ask made and given up in one step never left: it does not wait, and the next gets its exact edge',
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
    'a lagging window receiving multiple queued broadcasts receives exact edges for every broadcast',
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
      // Re-hooking under the same name assigns a fresh system name; existing system keeps its id mapping.
      inspector.hooks('two')
      two.deliver(two.down)
      deepStrictEqual(
        [came('one', 'NOTE'), came('two', 'NOTE')],
        [[[`broadcast backend#${first}`]], [[`broadcast backend#${first}`]]],
      )
      // Three broadcasts queue up for `one` while `two` takes them as they arrive.
      const second = shout()
      two.deliver(two.down)
      const third = shout()
      two.deliver(two.down)
      const fourth = shout()
      two.deliver(two.down)
      one.deliver(one.down, 3)
      deepStrictEqual(came('two', 'NOTE').slice(1), [
        [`broadcast backend#${second}`],
        [`broadcast backend#${third}`],
        [`broadcast backend#${fourth}`],
      ])
      deepStrictEqual(came('one', 'NOTE').slice(1), [
        [`broadcast backend#${second}`],
        [`broadcast backend#${third}`],
        [`broadcast backend#${fourth}`],
      ])
    },
  ],
  [
    'clear mid-flight leaves inspector.edges free of pre-clear steps and fresh post-clear sends get edges immediately',
    () => {
      const inspector = createInspector()
      const { backend, made, window, came } = byHand(inspector)
      const sw = window('sw')
      const preTell = sw.send({ type: 'TELL' })
      const preAsk = sw.send({ type: 'ASK', key: 'a' })
      backend.send(made, { type: 'SHOUT' })
      const preShout = inspector.steps.at(-1)!.log.number
      inspector.clear()
      sw.deliver(sw.up, 2)
      sw.deliver(sw.down, 2)
      // Retained `edges` never points to a pre-clear step that is no longer in `steps`.
      strictEqual(
        inspector.edges.some(
          (edge) =>
            (edge.fromSystem === 'sw' && (edge.fromStep === preTell || edge.fromStep === preAsk)) ||
            (edge.fromSystem === 'backend' && edge.fromStep === preShout),
        ),
        false,
      )
      // Fresh post-clear sends recover immediately in both `causes` and `edges`.
      const postTell = sw.send({ type: 'TELL' })
      const postAsk = sw.send({ type: 'ASK', key: 'b' })
      backend.send(made, { type: 'SHOUT' })
      const postShout = inspector.steps.at(-1)!.log.number
      sw.deliver(sw.up, 2)
      sw.deliver(sw.down, 2)
      deepStrictEqual(came('backend', 'PING').at(-1), [`tell sw#${postTell}`])
      deepStrictEqual(came('backend', 'WORK').at(-1), [`ask sw#${postAsk}`])
      deepStrictEqual(came('sw', 'NOTE').at(-1), [`broadcast backend#${postShout}`])
      strictEqual(
        inspector.edges.some((edge) => edge.kind === 'tell' && edge.fromSystem === 'sw' && edge.fromStep === postTell),
        true,
      )
      strictEqual(
        inspector.edges.some((edge) => edge.kind === 'ask' && edge.fromSystem === 'sw' && edge.fromStep === postAsk),
        true,
      )
      strictEqual(
        inspector.edges.some(
          (edge) => edge.kind === 'broadcast' && edge.fromSystem === 'backend' && edge.fromStep === postShout,
        ),
        true,
      )
    },
  ],
  [
    'origin without a step or from an unhooked systemId is ignored safely without throwing or emitting a false edge',
    () => {
      const inspector = createInspector()
      const hook = inspector.hooks('backend')
      hook.log({
        number: 1,
        systemId: 'sys-backend',
        status: 'committed',
        handled: [
          { kind: 'event', ref: 'desk', name: 'PING', across: 'window', origin: { from: 'unknown-peer', step: 1 } },
          { kind: 'event', ref: 'desk', name: 'PONG', across: 'window', origin: { from: 'sys-backend' } },
          { kind: 'view', ref: 'desk', name: 'FEED', id: 1, origin: { from: 'sys-backend', step: 1 } },
        ],
        changed: {},
        sent: [],
      })
      deepStrictEqual(inspector.steps[0]!.causes, [
        {
          kind: 'view',
          fromSystem: 'backend',
          fromStep: 1,
          toSystem: 'backend',
          toStep: 1,
          ref: 'desk',
          name: 'FEED',
        },
      ])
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
  [
    'wireHow omits origin when uninspected, bounds origin to 256 bytes on long refs, dedupes same-step progress origins, and tags peer tells and turned-away asks',
    async () => {
      // 1. Uninspected system (!host.log) passes `how = undefined` to port.tell and peer.tell.
      const uninspectedHows: unknown[] = []
      type SimpleNet = {
        systems: {
          [k: string]: { events: { type: 'PING' }; asks: { STREAM: { args: {}; answer: string; progress: number } } }
        }
        surfaces: {}
        views: { svc: { FEED: { args: {}; result: number } } }
        peers: { ext: { events: { type: 'EXT' } } }
      }
      const sNet = forNet<SimpleNet>()
      const senderDef = sNet<{}, { type: 'SEND'; ref: string } | { type: 'PEER' }>()({
        on: {
          SEND: ({ ref }, { tell }) => {
            tell(ref, { type: 'PING' })
          },
          PEER: (_, { tell }) => {
            tell({ peer: 'ext' }, { type: 'EXT' })
          },
        },
      })
      const uninspected = system({ side: 'window' })
      uninspected.attach({
        tell: (_to, _ev, how) => {
          uninspectedHows.push(how)
        },
        ask: () => () => {},
        follow: () => ({ stop: () => {} }),
      })
      uninspected.peer('ext', {
        tell: (_p, _ev, how) => {
          uninspectedHows.push(how)
        },
      })
      const uh = uninspected.start('u', senderDef)
      uninspected.send(uh, { type: 'SEND', ref: 'short' })
      uninspected.send(uh, { type: 'PEER' })
      deepStrictEqual(uninspectedHows, [undefined, undefined])

      // 2. Inspected system includes `ref` when <= 256 UTF-8 bytes, omits `ref` when > 256 bytes, and passes origin on peer.tell.
      const inspectedHows: Array<
        { origin?: { from: string; step?: number; opId?: number; ref?: string } } | undefined
      > = []
      const inspected = system({ side: 'window', log: () => {} })
      inspected.attach({
        tell: (_to, _ev, how) => {
          inspectedHows.push(how)
        },
        ask: () => () => {},
        follow: () => ({ stop: () => {} }),
      })
      inspected.peer('ext', {
        tell: (_p, _ev, how) => {
          inspectedHows.push(how)
        },
      })
      const ih = inspected.start('i', senderDef)
      inspected.send(ih, { type: 'SEND', ref: 'short' })
      const sysFrom = inspectedHows[0]!.origin!.from
      strictEqual(/^[0-9a-f]{12}-\d+$/.test(sysFrom), true)
      // Empty ref is omitted (link rejects empty ref strings).
      inspected.send(ih, { type: 'SEND', ref: '' })
      strictEqual(inspectedHows[1]?.origin?.ref, undefined)
      // Exact 256-byte JSON origin keeps `ref`; 257-byte JSON origin omits `ref`.
      const overheadFor = (step: number): number =>
        new TextEncoder().encode(JSON.stringify({ from: sysFrom, step, ref: '' })).byteLength
      const exact256Ref = 'r'.repeat(256 - overheadFor(4))
      const over257Ref = 'r'.repeat(257 - overheadFor(5))
      inspected.send(ih, { type: 'SEND', ref: exact256Ref })
      inspected.send(ih, { type: 'SEND', ref: over257Ref })
      inspected.send(ih, { type: 'PEER' })
      strictEqual(inspectedHows[0]?.origin?.ref, 'short')
      strictEqual(Object.hasOwn(inspectedHows[0]!.origin!, 'opId'), false)
      strictEqual(inspectedHows[2]?.origin?.ref, exact256Ref)
      strictEqual(new TextEncoder().encode(JSON.stringify(inspectedHows[2]?.origin)).byteLength, 256)
      strictEqual(inspectedHows[3]?.origin?.ref, undefined)
      strictEqual(inspectedHows[3]?.origin?.step, 5)
      strictEqual(new TextEncoder().encode(JSON.stringify(inspectedHows[3]?.origin)).byteLength <= 256, true)
      strictEqual(inspectedHows[4]?.origin?.ref, 'ext')

      // 3. Same-step progress updates dedupe via sameOrigin; distinct from/step/opId are all preserved.
      const frames: Array<() => void> = []
      const logs: Array<{
        handled: ReadonlyArray<{ kind: string; origin?: unknown; origins?: readonly unknown[] }>
      }> = []
      let emitP!: (u: number, how?: { origin?: { from: string; step?: number; opId?: number } }) => void
      let finishP!: (o: { ok: true; value: string }) => void
      let updateFollow!: (
        update: { ok: true; value: number },
        how?: { origin?: { from: string; step?: number } },
      ) => void
      let failFollow!: (
        failure: { kind: 'unavailable'; message: string },
        how?: { origin?: { from: string; step?: number } },
      ) => void
      const loadDef = sNet<{ data: { sum: number; viewFailed: boolean } }>()({
        data: { sum: 0, viewFailed: false },
        follows: (follow) => ({
          feed: follow('svc', 'FEED', {
            updated: (u) => (u.ok ? undefined : { data: { viewFailed: true } }),
          }),
        }),
        loads: (load) => ({
          stream: load('svc', 'STREAM', {
            from: [],
            progress: (updates, { data }) => ({ data: { sum: data.sum + updates.reduce((a, b) => a + b, 0) } }),
            done: () => {},
          }),
        }),
      })
      const win = system({
        side: 'window',
        frame: (r) => frames.push(r),
        log: (step) => logs.push(step),
      })
      win.attach({
        tell: () => {},
        ask: (_to, _name, _args, heard, ended) => {
          emitP = heard as typeof emitP
          finishP = ended as typeof finishP
          return () => {}
        },
        follow: (_feature, _view, _args, updated, failed) => {
          updateFollow = updated as typeof updateFollow
          failFollow = failed as typeof failFollow
          return { stop: () => {} }
        },
      })
      win.start('loader', loadDef)
      emitP(1, { origin: { from: 'be', step: 5, opId: 1 } })
      emitP(2, { origin: { from: 'be', step: 5, opId: 1 } })
      emitP(3, { origin: { from: 'be', step: 6, opId: 1 } })
      emitP(4, { origin: { from: 'be2', step: 5, opId: 1 } })
      // Repeating an earlier origin after distinct origins must still dedupe (kills `.some` -> `.every`).
      emitP(5, { origin: { from: 'be', step: 5, opId: 1 } })
      while (frames.length) frames.shift()!()
      const progHandled = logs.flatMap((l) => l.handled).find((h) => h.kind === 'progress')
      strictEqual(progHandled !== undefined && Object.hasOwn(progHandled, 'key'), false)
      deepStrictEqual(progHandled?.origins, [
        { from: 'be', step: 5, opId: 1 },
        { from: 'be', step: 6, opId: 1 },
        { from: 'be2', step: 5, opId: 1 },
      ])
      // Coalescing a progress without origin followed by one with origin initializes `origins` cleanly (and omits `origins` when length === 1).
      emitP(10)
      emitP(11, { origin: { from: 'be', step: 7, opId: 1 } })
      while (frames.length) frames.shift()!()
      const progHandledAll = logs.flatMap((l) => l.handled).filter((h) => h.kind === 'progress')
      deepStrictEqual(progHandledAll[1]?.origin, { from: 'be', step: 7, opId: 1 })
      strictEqual(Object.hasOwn(progHandledAll[1]!, 'origins'), false)
      finishP({ ok: true, value: 'ok' })
      await rest()
      const doneHandled = logs.flatMap((l) => l.handled).find((h) => h.kind === 'done')
      strictEqual(doneHandled !== undefined, true)
      strictEqual(Object.hasOwn(doneHandled!, 'key'), false)

      // 3a. Inspector safely ignores progress origins from unhooked peers (both single and multi-origin batches).
      const unhookedInsp = createInspector()
      const beHooks = unhookedInsp.hooks('backend')
      const winHooks = unhookedInsp.hooks('window')
      beHooks.log({
        number: 1,
        systemId: 'sys-be',
        handled: [],
        changed: {},
        sent: [{ kind: 'progress', to: 'svc', name: 'STREAM', id: 1 }],
        status: 'committed',
      })
      winHooks.log({
        number: 1,
        systemId: 'sys-win',
        handled: [
          { kind: 'progress', ref: 'loader', name: 'stream', id: 1, origin: { from: 'unknown-peer', step: 1 } },
        ],
        changed: {},
        sent: [],
        status: 'committed',
      })
      winHooks.log({
        number: 2,
        systemId: 'sys-win',
        handled: [
          {
            kind: 'progress',
            ref: 'loader',
            name: 'stream',
            id: 1,
            origin: { from: 'unknown-peer', step: 2 },
            origins: [
              { from: 'unknown-peer', step: 2 },
              { from: 'sys-be', step: 1, opId: 1 },
            ],
          },
        ],
        changed: {},
        sent: [],
        status: 'committed',
      })
      deepStrictEqual(unhookedInsp.steps[1]!.causes, [])
      deepStrictEqual(
        unhookedInsp.steps[2]!.causes.map((c) => `${c.kind}:${c.fromSystem}#${c.fromStep}`),
        ['progress:backend#1'],
      )

      // 3b. Follow `updated` and `failed` callbacks both propagate `how.origin` into logged `view` handled entries.
      updateFollow({ ok: true, value: 42 }, { origin: { from: 'be', step: 8 } })
      failFollow({ kind: 'unavailable', message: 'gone' }, { origin: { from: 'be', step: 9 } })
      const viewHandled = logs.flatMap((l) => l.handled).filter((h) => h.kind === 'view')
      deepStrictEqual(viewHandled[0]?.origin, { from: 'be', step: 8 })
      deepStrictEqual(viewHandled[1]?.origin, { from: 'be', step: 9 })

      // 4. lost() on transact commit failure passes wireHow origin (with opId and ref) on unavailable ask replies.
      let failTx = false
      let depth = 0
      const lostSys = system({
        side: 'backend',
        log: () => {},
        transact: (fn) => {
          depth++
          try {
            const out = fn()
            if (depth === 1 && failTx) throw new Error('tx fail')
            return out
          } finally {
            depth--
          }
        },
      })
      const svcDef = sNet<{ data: { n: number } }, never, { STREAM: { args: {}; answer: string } }>()({
        data: { n: 0 },
        answers: { STREAM: () => 'ok' },
      })
      lostSys.start('svc', svcDef)
      let lostReplyHow: { origin?: { from?: string; step?: number; opId?: number; ref?: string } } | undefined
      failTx = true
      lostSys.port.ask(
        'svc',
        'STREAM',
        {},
        () => {},
        (_outcome, how) => {
          lostReplyHow = how
        },
      )
      strictEqual(typeof lostReplyHow?.origin?.from, 'string')
      strictEqual(lostReplyHow?.origin?.step, 2)
      strictEqual(typeof lostReplyHow?.origin?.opId, 'number')
      strictEqual(lostReplyHow?.origin?.ref, 'svc')

      // 5. Stopping a state mid-answer passes wireHow origin (with opId and ref) on the abandoned ask reply.
      const abSys = system({ side: 'backend', log: () => {} })
      const slowDef = sNet<{}, never, { STREAM: { args: {}; answer: string } }>()({
        answers: {
          STREAM: async (_, { signal }) => {
            await new Promise<void>((_resolve, reject) => {
              signal.addEventListener('abort', () => reject(new Error('stopped')), { once: true })
            })
            return 'never'
          },
        },
      })
      const slowHandle = abSys.start('svc', slowDef)
      let abandonedReplyHow: { origin?: { from?: string; step?: number; opId?: number; ref?: string } } | undefined
      abSys.port.ask(
        'svc',
        'STREAM',
        {},
        () => {},
        (_outcome, how) => {
          abandonedReplyHow = how
        },
      )
      abSys.stop(slowHandle)
      strictEqual(typeof abandonedReplyHow?.origin?.from, 'string')
      strictEqual(abandonedReplyHow?.origin?.step, 3)
      strictEqual(typeof abandonedReplyHow?.origin?.opId, 'number')
      strictEqual(abandonedReplyHow?.origin?.ref, 'svc')
    },
  ],
])
