// Unified causal inspector (`@apackdev/state/inspect`): multi-system causal stitching, explain(), inFlight(),
// whyIgnored(), static-vs-runtime graph coverage(), live subscribe(), snapshot capture, formatting, and JSON export.
//
//   npx vitest run inspect
import { deepStrictEqual, ok, strictEqual, throws } from 'node:assert'
import { connect, rest, run, system } from './checks.mts'
import { forNet, given, state, type Clock, type Defect, type Port, type StepLog, type ViewHost } from '../src/index.ts'
import type { StateGraph } from '../src/graph.ts'
import { createInspector, formatCausalTrace, type Inspector, type InspectorUpdate } from '../src/inspect.ts'
import { defectGuard } from '../src/testing.ts'
import { nextTurn } from '../src/turn.ts'

const MARK = 'SECRET-PAYLOAD-91a2'

/** What the kernel keeps by name has no prototype, so that no name is one it already has. */
const bare = <T extends object>(entries: T): T => Object.assign(Object.create(null) as T, entries)

type WorkAsks = {
  SAVE: { args: { text: string }; progress: string; answer: string }
  HOLD: { args: {}; answer: string }
}
type AppNet = {
  systems: {
    svc: { events: { type: 'PING' } | { type: 'THROW' } | { type: 'ONLY_BUSY' }; asks: WorkAsks }
  }
  surfaces: {
    panel: {
      events:
        | { type: 'NOTED'; text: string }
        | { type: 'SEND'; text: string }
        | { type: 'TELL_SVC' }
        | { type: 'START_HOLD' }
    }
  }
  views: {
    docs: { count: { args: {}; result: number } }
  }
  peers: {
    audit: { events: { type: 'LOG'; text: string } }
    missing: { events: { type: 'LOG'; text: string } }
  }
}

const app = forNet<AppNet>()

const makeSvc = (holdGate: () => Promise<void>) =>
  app<
    {
      data: { pings: number }
      states: { idle: {}; busy: {} }
      internal: { type: 'SECRET' }
    },
    { type: 'PING' } | { type: 'THROW' } | { type: 'ONLY_BUSY' },
    WorkAsks
  >()({
    data: { pings: 0 },
    initial: 'idle',
    internal: { SECRET: () => {} },
    on: {
      PING: (_, { data, tell }) => {
        tell({ peer: 'audit' }, { type: 'LOG', text: MARK })
        tell({ peer: 'missing' }, { type: 'LOG', text: MARK })
        return { data: { pings: data.pings + 1 } }
      },
      THROW: () => {
        throw new Error('svc-exploded')
      },
    },
    states: {
      idle: {},
      busy: { on: { ONLY_BUSY: () => {} } },
    },
    answers: {
      SAVE: async ({ text }, { progress, broadcast }) => {
        progress(`saving:${text}`)
        broadcast('panel', { type: 'NOTED', text })
        await Promise.resolve()
        return `saved:${text}`
      },
      HOLD: async () => {
        await holdGate()
        return 'released'
      },
    },
  })

const panel = app<
  {
    data: { saved: string; noted: string; count: number }
    states: { idle: {}; saving: { data: { text: string } }; done: {} }
    calls: { save: { single: { text: string } }; hold: 'single' }
  },
  AppNet['surfaces']['panel']['events']
>()({
  data: { saved: '', noted: '', count: 0 },
  initial: 'idle',
  follows: (follow) => ({
    docsCount: follow('docs', 'count', { updated: (u) => (u.ok ? { data: { count: u.value } } : undefined) }),
  }),
  calls: ({ single }) => ({
    save: single('svc', 'SAVE', {
      args: ({ text }) => ({ text }),
      progress: () => undefined,
      done: (o) => (o.ok ? { at: 'done', data: { saved: o.value } } : { at: 'idle' }),
    }),
    hold: single('svc', 'HOLD', { done: () => undefined }),
  }),
  on: {
    SEND: ({ text }, { call }) => {
      call('save', { text })
      return { at: 'saving', data: { text } }
    },
    NOTED: ({ text }) => ({ data: { noted: text } }),
    TELL_SVC: (_, { tell }) => {
      tell('svc', { type: 'PING' })
    },
    START_HOLD: (_, { call }) => {
      call('hold')
    },
  },
  states: {
    idle: {},
    saving: { data: { text: given } },
    done: {},
  },
})

const samplePanelGraph: StateGraph = {
  title: 'Panel',
  states: ['idle', 'saving', 'done'],
  initials: { '': ['idle'] },
  moves: [
    { from: 'anywhere', on: 'SEND', to: ['saving'] },
    { from: 'anywhere', on: 'save (done)', to: ['done', 'idle'] },
  ],
  stays: ['NOTED'],
  unknown: [],
  answers: [],
  starts: [],
  follows: ['docsCount: docs count, from nothing: once'],
  loads: [],
  calls: ['save: svc SAVE, one at a time'],
  arms: [],
  unreadArms: [],
  reaches: ["tell 'svc'"],
  findings: [],
  complete: true,
  text: 'Panel',
}

type DeskAsks = { HOLD: { args: {}; answer: string }; NOW: { args: {}; answer: string } }
type DeskEvent = { type: 'PING' } | { type: 'POKE' } | { type: 'PAT' } | { type: 'SHOUT' }
type PaneEvent =
  | { type: 'START' }
  | { type: 'STOP' }
  | { type: 'BOTH' }
  | { type: 'NOW' }
  | { type: 'SAY'; what: 'PING' | 'POKE' | 'PAT' }
  | { type: 'NOTE' }
type DeskNet = {
  systems: { desk: { events: DeskEvent; asks: DeskAsks } }
  surfaces: { pane: { events: PaneEvent }; boss: { events: { type: 'GO' } } }
  views: { docs: { count: { args: {}; result: number } } }
}
const desks = forNet<DeskNet>()
/** Answers a hold when its gate opens, whether or not whoever asked is still there, and anything else at once. */
const desk = (gate: () => Promise<void>) =>
  desks<{ data: { pings: number } }, DeskEvent, DeskAsks>()({
    data: { pings: 0 },
    on: {
      PING: (_, { data }) => ({ data: { pings: data.pings + 1 } }),
      POKE: () => {},
      PAT: () => {},
      SHOUT: (_, { broadcast }) => {
        broadcast('pane', { type: 'NOTE' })
      },
    },
    answers: {
      HOLD: async () => {
        await gate()
        return 'held'
      },
      NOW: () => 'now',
    },
  })
/** Asks the desk to hold, gives that up, asks it something it answers at once, tells it, and counts the notes it is sent. */
const pane = desks<{ data: { got: string; notes: number }; calls: { hold: 'single'; now: 'single' } }, PaneEvent>()({
  data: { got: '', notes: 0 },
  calls: ({ single }) => ({
    hold: single('desk', 'HOLD', { done: (outcome) => (outcome.ok ? { data: { got: outcome.value } } : undefined) }),
    now: single('desk', 'NOW', { done: (outcome) => (outcome.ok ? { data: { got: outcome.value } } : undefined) }),
  }),
  on: {
    START: (_, { call }) => {
      call('hold')
    },
    STOP: (_, { cancel }) => {
      cancel('hold')
    },
    BOTH: (_, { call, cancel }) => {
      call('hold')
      cancel('hold')
    },
    NOW: (_, { call }) => {
      call('now')
    },
    SAY: ({ what }, { tell }) => {
      tell('desk', { type: what })
    },
    NOTE: (_, { data }) => ({ data: { notes: data.notes + 1 } }),
  },
})
/** Has the pane in its window ask the desk to hold. */
const boss = desks<{ states: { on: {}; off: {} } }, { type: 'GO' }>()({
  initial: 'on',
  on: {
    GO: (_, { tell }) => {
      tell({ surface: 'pane' }, { type: 'START' })
    },
  },
  states: { on: {}, off: {} },
})
/** Moves to where it is told, which may be where it is. */
const mover = desks<{ states: { idle: {}; busy: {} } }, { type: 'TO'; at: 'idle' | 'busy' }>()({
  initial: 'idle',
  on: { TO: ({ at }) => ({ at }) },
  states: { idle: {}, busy: {} },
})
const moverGraph: StateGraph = {
  title: 'Mover',
  states: ['idle', 'busy'],
  initials: { '': ['idle'] },
  moves: [
    { from: 'idle', on: 'TO', to: ['idle', 'busy'] },
    { from: 'busy', on: 'TO', to: ['idle'] },
  ],
  stays: [],
  unknown: [],
  answers: [],
  starts: [],
  follows: [],
  loads: [],
  calls: [],
  arms: [],
  unreadArms: [],
  reaches: [],
  findings: [],
  complete: true,
  text: 'Mover',
}
/** Follows how many docs there are. */
const counting = desks<{ data: { count: number } }, never>()({
  data: { count: 0 },
  follows: (follow) => ({
    docs: follow('docs', 'count', { updated: (update) => (update.ok ? { data: { count: update.value } } : undefined) }),
  }),
})
const oneDoc: ViewHost = (_feature, _view, _args, updated) => {
  updated({ ok: true, value: 1 })
  return () => {}
}
/** A gate that is opened by hand. */
const gated = (): { gate: () => Promise<void>; open: () => void } => {
  let open!: () => void
  const waiting = new Promise<void>((resolve) => {
    open = resolve
  })
  return { gate: () => waiting, open }
}
/** A few turns, for what cannot come to rest while an ask is held. */
const turns = async (): Promise<void> => {
  for (let turn = 0; turn < 20; turn++)
    await new Promise<void>((resolve) => {
      nextTurn(resolve)
    })
}
/** A window and a backend, joined, both inspected: the desk on the backend and a pane in the window. */
const joined = (inspector: Inspector, gate: () => Promise<void> = () => Promise.resolve(), window = 'window') => {
  const backend = system({ side: 'backend', ...inspector.hooks('backend') })
  const made = backend.start('desk', desk(gate))
  const win = system({ side: 'window', ...inspector.hooks(window) })
  const link = connect(win, backend)
  return { backend, made, win, link, handle: win.start('pane', pane) }
}
/** A synthetic `StateGraph` with defaults for coverage cases. */
const graphOf = (overrides: Partial<StateGraph> = {}): StateGraph => ({
  title: 'Graph',
  states: [],
  initials: {},
  moves: [],
  stays: [],
  unknown: [],
  answers: [],
  starts: [],
  follows: [],
  loads: [],
  calls: [],
  arms: [],
  unreadArms: [],
  reaches: [],
  findings: [],
  complete: true,
  text: 'Graph',
  ...overrides,
})
/** Feeds one synthetic committed (or lost) move step into an inspector hook. */
const stepOf = (
  hooks: ReturnType<Inspector['hooks']>,
  number: number,
  on: string,
  at: string,
  options?: { ref?: string; status?: StepLog['status']; kind?: 'event' | 'result' | 'failure' },
): void => {
  const ref = options?.ref ?? 's'
  const kind = options?.kind ?? 'event'
  hooks.log({
    number,
    status: options?.status ?? 'committed',
    handled: on || kind !== 'event' ? [{ kind, ref, name: on, at }] : [],
    changed: { [ref]: { fields: [], moved: true, at, pending: false, armed: false } },
    sent: [],
  })
}

await run([
  [
    'stitches cross-system ask, answer, tell, broadcast, and follow edges, explains causal chains, and stays payload-free',
    async () => {
      const inspector = createInspector()
      const forwardedLogs: StepLog[] = []
      const forwardedDefects: Defect[] = []
      const updates: InspectorUpdate[] = []
      const unsubGood = inspector.subscribe((u) => updates.push(u))
      // Throwing subscriber is isolated and does not disrupt inspection.
      const unsubBad = inspector.subscribe(() => {
        throw new Error('listener-boom')
      })

      let releaseHold!: () => void
      const holdPromise = new Promise<void>((resolve) => {
        releaseHold = resolve
      })
      const views: ViewHost = (_feature, _view, _args, updated) => {
        updated({ ok: true, value: 42 })
        return () => {}
      }

      const backend = system({
        side: 'backend',
        views,
        ...inspector.hooks('backend', {
          log: (s) => forwardedLogs.push(s),
          onDefect: (d) => forwardedDefects.push(d),
        }),
      })
      const win = system({ side: 'window', ...inspector.hooks('window') })
      const unbindBackend = inspector.bind('backend', backend)
      const unbindWin = inspector.bind('window', win)
      connect(win, backend)

      const svcH = backend.start(
        'svc',
        makeSvc(() => holdPromise),
      )
      const panelH = win.start('panel', panel)
      await rest()

      // While panel is running, docs follow is open inFlight.
      ok(
        inspector
          .inFlight()
          .some((op) => op.kind === 'follow' && op.system === 'window' && op.to === 'docs' && op.name === 'count'),
      )

      // Send SAVE across window -> backend -> answer + broadcast -> window done.
      win.send(panelH, { type: 'SEND', text: MARK })
      win.send(panelH, { type: 'TELL_SVC' })
      await rest()

      strictEqual(win.read(panelH).at, 'done')
      strictEqual(win.read(panelH).data.saved, `saved:${MARK}`)
      strictEqual(win.read(panelH).data.noted, MARK)
      strictEqual(backend.read(svcH).data.pings, 1)

      // explain('panel', 'saved') walks backward from window done through backend SAVE to window SEND.
      const explained = inspector.explain('panel', { field: 'saved' })
      strictEqual(explained.ref, 'panel')
      strictEqual(explained.field, 'saved')
      ok(
        explained.steps.some(
          (s) => s.system === 'window' && s.log.handled.some((h) => h.kind === 'event' && h.name === 'SEND'),
        ),
        explained.text,
      )
      ok(
        explained.steps.some(
          (s) => s.system === 'backend' && s.log.handled.some((h) => h.kind === 'ask' && h.name === 'SAVE'),
        ),
        explained.text,
      )
      ok(
        explained.steps.some(
          (s) => s.system === 'window' && s.log.handled.some((h) => h.kind === 'done' && h.name === 'save'),
        ),
        explained.text,
      )
      ok(explained.edges.some((e) => e.fromSystem === 'window' && e.toSystem === 'backend' && e.kind === 'ask'))
      ok(explained.edges.some((e) => e.fromSystem === 'backend' && e.toSystem === 'window' && e.kind === 'answer'))

      // explain('svc', 'pings') walks backward from backend PING to window TELL_SVC via cross-system tell edge.
      const explainedTell = inspector.explain('svc', { field: 'pings' })
      ok(
        explainedTell.steps.some(
          (s) => s.system === 'window' && s.log.handled.some((h) => h.kind === 'event' && h.name === 'TELL_SVC'),
        ),
        explainedTell.text,
      )
      ok(explainedTell.edges.some((e) => e.kind === 'tell' && e.fromSystem === 'window' && e.toSystem === 'backend'))

      // explain('panel', 'noted') captures cross-system broadcast edge from backend to window.
      const explainedBcast = inspector.explain('panel', { field: 'noted' })
      ok(
        explainedBcast.edges.some(
          (e) => e.kind === 'broadcast' && e.fromSystem === 'backend' && e.toSystem === 'window',
        ),
      )

      // explain for unknown ref returns clean empty explanation.
      const missingExplain = inspector.explain('nobody', { field: 'x' })
      deepStrictEqual(missingExplain.steps, [])
      ok(missingExplain.text.includes('nobody.data.x'))

      // Exported trace is JSON-serializable, populated, and never leaks event/ask payloads.
      const exported = inspector.export()
      strictEqual(exported.version, 1)
      deepStrictEqual([...exported.systems].sort(), ['backend', 'window'])
      ok(exported.steps.length > 0)
      strictEqual(exported.defects.length, 0)
      ok(exported.inFlight.length > 0)
      const serialized = JSON.stringify(exported)
      strictEqual(serialized.includes(MARK), false)

      // Live snapshots read from bound systems.
      const snaps = inspector.snapshots()
      ok('backend' in snaps && 'window' in snaps)

      // Forwarded hooks and live subscribers received events; unsubscribing stops further updates.
      ok(forwardedLogs.length > 0)
      ok(updates.some((u) => u.kind === 'step'))
      strictEqual(forwardedDefects.length, 0)
      unsubGood()
      unsubBad()
      const updatesBeforeUnsub = updates.length

      // Start a held ask and verify inFlight() reports it until released.
      win.send(panelH, { type: 'START_HOLD' })
      await new Promise<void>((r) => {
        setTimeout(r, 10)
      })
      ok(inspector.inFlight().some((op) => op.kind === 'ask' && op.to === 'svc' && op.name === 'HOLD'))
      strictEqual(updates.length, updatesBeforeUnsub)
      releaseHold()
      await rest()
      strictEqual(inspector.inFlight().filter((op) => op.kind === 'ask').length, 0)

      // Stopping window unfollows docs and clears open follow from inFlight().
      win.stop()
      await rest()
      strictEqual(inspector.inFlight().length, 0)
      backend.stop()
      unbindBackend()
      unbindWin()
    },
  ],

  [
    'records whyIgnored() for ignored events, dropped/failed peers, and defects with correlated step numbers',
    async () => {
      const inspector = createInspector()
      const backend = system({ side: 'backend', ...inspector.hooks('backend') })
      backend.peer('audit', {
        tell: () => {
          throw new Error('audit-disk-full')
        },
      })
      const svcH = backend.start(
        'svc',
        makeSvc(() => Promise.resolve()),
      )

      // Ignored events (wrong substate + internal from outside + ghost ref), throwing handler, and peer failure + dropped peer.
      backend.send(svcH, { type: 'ONLY_BUSY' })
      backend.send(svcH, { type: 'SECRET' } as never)
      backend.send({ ref: 'ghost' } as never, { type: 'PING' } as never)
      backend.send(svcH, { type: 'THROW' })
      backend.send(svcH, { type: 'PING' })
      await rest()

      const allIgnored = inspector.whyIgnored()
      ok(
        allIgnored.some(
          (e) => e.kind === 'event' && e.ref === 'svc' && e.name === 'ONLY_BUSY' && e.detail.includes('ignored'),
        ),
        JSON.stringify(allIgnored),
      )
      ok(
        allIgnored.some(
          (e) => e.kind === 'event' && e.ref === 'svc' && e.name === 'SECRET' && e.detail.includes('from outside'),
        ),
        JSON.stringify(allIgnored),
      )
      ok(
        allIgnored.some((e) => e.kind === 'event' && e.ref === 'ghost' && e.name === 'PING'),
        JSON.stringify(allIgnored),
      )
      ok(
        allIgnored.some((e) => e.kind === 'peer' && e.ref === 'audit' && e.detail.includes('failed')),
        JSON.stringify(allIgnored),
      )
      ok(
        allIgnored.some((e) => e.kind === 'peer' && e.ref === 'missing' && e.detail.includes('dropped')),
        JSON.stringify(allIgnored),
      )
      ok(
        allIgnored.some((e) => e.kind === 'defect' && e.ref === 'svc' && e.detail.includes('svc-exploded')),
        JSON.stringify(allIgnored),
      )

      // Filtering whyIgnored(ref) returns only entries for that ref.
      const svcOnly = inspector.whyIgnored('svc')
      ok(svcOnly.length >= 3 && svcOnly.every((e) => e.ref === 'svc'))

      // Defect is attached directly onto its InspectedStep and rendered in format().
      const throwStep = inspector.steps.find((s) =>
        s.log.handled.some((h) => h.kind === 'event' && h.name === 'THROW'),
      )!
      strictEqual(throwStep.defects.length, 1)
      strictEqual(throwStep.defects[0]!.step, throwStep.log.number)
      strictEqual(throwStep.defects[0]!.error, 'svc-exploded')

      const formatted = inspector.format({ ref: 'svc' })
      ok(formatted.includes('⚠ DEFECT (svc):'), formatted)
      ok(formatted.includes('(ignored)'), formatted)
      // Export includes defects and ignored entries; format filters out defects for non-matching refs/systems.
      const exportedWithDefects = inspector.export()
      ok(exportedWithDefects.defects.length > 0)
      ok(exportedWithDefects.ignored.length > 0)
      strictEqual(inspector.format({ ref: 'nonexistent' }), '(no steps recorded)')
      strictEqual(inspector.format({ system: 'other' }), '(no steps recorded)')
      backend.stop()
    },
  ],

  [
    'overlays static StateGraph coverage, enforces ring-buffer limit, captures optional snapshots, and clears cleanly',
    async () => {
      const inspector = createInspector({ limit: 3, captureSnapshots: true })
      const views: ViewHost = (_f, _v, _a, updated) => {
        updated({ ok: true, value: 1 })
        return () => {}
      }
      const backend = system({ side: 'backend', views, ...inspector.hooks('backend') })
      const win = system({ side: 'window', ...inspector.hooks('window') })
      inspector.bind('backend', backend)
      inspector.bind('window', win)
      connect(win, backend)

      backend.start(
        'svc',
        makeSvc(() => Promise.resolve()),
      )
      const panelH = win.start('panel', panel)
      await rest()
      win.send(panelH, { type: 'SEND', text: 'v1' })
      await rest()

      // Ring buffer retains at most `limit` (3) steps, and snapshots were captured per step.
      strictEqual(inspector.steps.length, 3)
      ok(inspector.steps.every((s) => s.snapshot !== undefined))

      // Coverage against record map and resolver function both see visited states ('idle', 'saving', 'done') and SEND move.
      const covRecord = inspector.coverage({ panel: samplePanelGraph })
      strictEqual(covRecord.length, 1)
      deepStrictEqual(covRecord[0]!.visitedStates, ['idle', 'saving', 'done'])
      deepStrictEqual(covRecord[0]!.unvisitedStates, [])
      strictEqual(covRecord[0]!.currentAt, 'done')
      ok(covRecord[0]!.declaredMoves.some((m) => m.on === 'SEND' && m.to === 'saving' && m.hit === true))
      ok(covRecord[0]!.declaredMoves.some((m) => m.on === 'save (done)' && m.to === 'done' && m.hit === true))
      ok(covRecord[0]!.declaredMoves.some((m) => m.on === 'save (done)' && m.to === 'idle' && m.hit === false))
      ok(covRecord[0]!.observedMoves.some((m) => m.from === 'idle' && m.on === 'SEND' && m.to === 'saving'))
      ok(covRecord[0]!.observedMoves.some((m) => m.from === 'saving' && m.on === 'save (done)' && m.to === 'done'))

      const covFn = inspector.coverage((ref) => (ref === 'panel' ? samplePanelGraph : undefined))
      strictEqual(covFn.length, 1)
      strictEqual(covFn[0]!.title, 'Panel')

      // format() filters cleanly by system, last, and last=0.
      strictEqual(inspector.format({ last: 0, system: 'none' }), '(no steps recorded)')
      strictEqual(formatCausalTrace([]), '(no steps recorded)')
      const lastOne = inspector.format({ system: 'window', last: 1 })
      strictEqual(lastOne.split('\n').filter((line) => line.startsWith('window#')).length, 1, lastOne)

      // clear() resets all recorded buffers.
      inspector.clear()
      strictEqual(inspector.steps.length, 0)
      strictEqual(inspector.defects.length, 0)
      strictEqual(inspector.edges.length, 0)
      strictEqual(inspector.inFlight().length, 0)
      strictEqual(inspector.whyIgnored().length, 0)

      win.stop()
      backend.stop()
    },
  ],

  [
    'bounds defects/ignored/edges, cleans cancelled & lost inFlight ops, stitches multi-window broadcasts, and avoids local crossAnswers drift',
    async () => {
      // 1. Bounded defects, ignored, steps, and pruned edges under small limit.
      const small = createInspector({ limit: 2 })
      const b1 = system({ side: 'backend', ...small.hooks('b1') })
      const s1 = b1.start(
        'svc',
        makeSvc(() => Promise.resolve()),
      )
      for (let i = 0; i < 4; i++) {
        b1.send(s1, { type: 'ONLY_BUSY' })
        b1.send(s1, { type: 'THROW' })
      }
      await rest()
      strictEqual(small.steps.length, 2)
      strictEqual(small.defects.length, 2)
      strictEqual(small.whyIgnored().length, 2)
      const retainedSteps = new Set(small.steps.map((s) => `${s.system}#${s.log.number}`))
      ok(
        small.edges.every(
          (e) => retainedSteps.has(`${e.fromSystem}#${e.fromStep}`) && retainedSteps.has(`${e.toSystem}#${e.toStep}`),
        ),
      )
      b1.stop()

      // 2. Local backend ask must not pollute crossAnswers; caller-cancelled ask clears inFlight(); multi-window broadcast links all windows.
      const insp = createInspector()
      const views: ViewHost = (_f, _v, _a, updated) => {
        updated({ ok: true, value: 1 })
        return () => {}
      }
      let releaseHold!: () => void
      const holdGate = new Promise<void>((resolve) => {
        releaseHold = resolve
      })
      const backend = system({ side: 'backend', views, ...insp.hooks('backend') })
      const win1 = system({ side: 'window', ...insp.hooks('win1') })
      const win2 = system({ side: 'window', ...insp.hooks('win2') })
      connect(win1, backend)
      connect(win2, backend)

      const svcH = backend.start(
        'svc',
        makeSvc(() => holdGate),
      )
      const p1 = win1.start('panel', panel)
      const p2 = win2.start('panel', panel)
      await rest()

      // Local backend ask (not cross-system) must not leave a stale entry in crossAnswers.
      const localAnswer = await backend.ask(svcH, 'SAVE', { text: 'local-only' })
      strictEqual(localAnswer.ok, true)
      await rest()

      // win1 starts HOLD and stops mid-flight -> once backend unwinds, inFlight has no leaked ask from win1 or backend.
      win1.send(p1, { type: 'START_HOLD' })
      await new Promise<void>((r) => {
        setTimeout(r, 10)
      })
      ok(insp.inFlight().some((op) => op.kind === 'ask' && op.system === 'win1' && op.name === 'HOLD'))
      win1.stop()
      releaseHold()
      await rest()
      deepStrictEqual(
        insp.inFlight().filter((op) => op.kind === 'ask'),
        [],
      )

      // win2 sends SAVE -> its answer edge must link to the backend step that handled win2's SAVE (not the earlier local ask).
      const beforeWin2Steps = insp.steps.length
      win2.send(p2, { type: 'SEND', text: 'from-win2' })
      await rest()
      const explainedWin2 = insp.explain('panel', { field: 'saved' })
      const answerEdge = explainedWin2.edges.find(
        (e) => e.kind === 'answer' && e.fromSystem === 'backend' && e.toSystem === 'win2',
      )
      ok(answerEdge !== undefined, explainedWin2.text)
      const backendAnswerStep = insp.steps.find((s) => s.system === 'backend' && s.log.number === answerEdge!.fromStep)!
      ok(
        insp.steps.indexOf(backendAnswerStep) >= beforeWin2Steps,
        'win2 answer must stitch to win2 SAVE, not earlier local ask',
      )

      // Multi-window broadcast: reconnect a third window alongside win2 and verify BOTH windows get broadcast causal edges.
      const win3 = system({ side: 'window', ...insp.hooks('win3') })
      connect(win3, backend)
      win3.start('panel', panel)
      await rest()
      const bcastBaseline = insp.steps.length
      await backend.ask(svcH, 'SAVE', { text: 'to-both' })
      await rest()
      const newSteps = insp.steps.slice(bcastBaseline)
      ok(
        newSteps.some(
          (s) => s.system === 'win2' && s.causes.some((c) => c.kind === 'broadcast' && c.fromSystem === 'backend'),
        ),
      )
      ok(
        newSteps.some(
          (s) => s.system === 'win3' && s.causes.some((c) => c.kind === 'broadcast' && c.fromSystem === 'backend'),
        ),
      )

      win2.stop()
      win3.stop()
      backend.stop()

      // 3. Transaction failure (`status: 'lost'`) clears open ops for the broken system.
      const lostInsp = createInspector()
      let failCommit = false
      let depth = 0
      const flaky = system({
        side: 'backend',
        transact: (fn) => {
          depth++
          try {
            const out = fn()
            if (depth === 1 && failCommit) throw new Error('disk-full')
            return out
          } finally {
            depth--
          }
        },
        ...lostInsp.hooks('flaky'),
      })
      let releaseLostHold!: () => void
      const lostHold = new Promise<void>((resolve) => {
        releaseLostHold = resolve
      })
      const fh = flaky.start(
        'svc',
        makeSvc(() => lostHold),
      )
      const lostAsk = flaky.ask(fh, 'HOLD', {})
      await new Promise<void>((r) => {
        setTimeout(r, 10)
      })
      ok(lostInsp.inFlight().some((op) => op.system === 'flaky' && op.name === 'HOLD'))
      failCommit = true
      flaky.send(fh, { type: 'PING' })
      deepStrictEqual(lostInsp.inFlight(), [])
      releaseLostHold()
      await lostAsk
      await rest()
    },
  ],

  [
    'scopes format({ last }) defects, matches compound coverage targets without colon collision, and keeps subscribed steps immutable',
    async () => {
      // 1. format({ last }) excludes older defects outside the slice and clamps last <= 0; forward.log throw does not mutate subscribed step.
      const insp = createInspector()
      const subscribedSteps: Array<{ readonly defects: readonly unknown[] }> = []
      insp.subscribe((u) => {
        if (u.kind === 'step') subscribedSteps.push(u.step)
      })
      let throwOnLog = false
      const backend = system({
        side: 'backend',
        ...insp.hooks('backend', {
          log: () => {
            if (throwOnLog) throw new Error('forward-log-boom')
          },
        }),
      })
      const svcH = backend.start(
        'svc',
        makeSvc(() => Promise.resolve()),
      )
      backend.send(svcH, { type: 'THROW' })
      for (let i = 0; i < 4; i++) backend.send(svcH, { type: 'PING' })
      await rest()

      const recentOnly = insp.format({ last: 2 })
      ok(!recentOnly.includes('svc-exploded'), recentOnly)
      strictEqual(insp.format({ last: 0 }), '(no steps recorded)')
      strictEqual(insp.format({ last: -5 }), '(no steps recorded)')

      // Throwing in forward.log attaches the defect immutably on inspector.steps without mutating the step already emitted to subscribers.
      throwOnLog = true
      backend.send(svcH, { type: 'PING' })
      throwOnLog = false
      await rest()
      strictEqual(subscribedSteps.at(-1)!.defects.length, 0)
      ok(insp.steps.at(-1)!.defects.some((d) => d.message.includes('forward-log-boom')))
      backend.stop()

      // 2. coverage() matches compound target states (to: 'working' settling at 'working.fetching') and avoids `:` ref suffix collisions.
      const covInsp = createInspector()
      const compound = app<
        {
          states: { idle: {}; working: { initial: 'fetching'; states: { fetching: {}; saving: {} } } }
        },
        { type: 'GO' }
      >()({
        initial: 'idle',
        states: {
          idle: { on: { GO: () => ({ at: 'working' }) } },
          working: { initial: 'fetching', states: { fetching: {}, saving: {} } },
        },
      })
      const compoundGraph: StateGraph = {
        title: 'Compound',
        states: ['idle', 'working', 'working.fetching', 'working.saving'],
        initials: { '': ['idle'], working: ['fetching'] },
        moves: [{ from: 'idle', on: 'GO', to: ['working'] }],
        stays: [],
        unknown: [],
        answers: [],
        starts: [],
        follows: [],
        loads: [],
        calls: [],
        arms: [],
        unreadArms: [],
        reaches: [],
        findings: [],
        complete: true,
        text: 'Compound',
      }
      const sys = system({ side: 'backend', ...covInsp.hooks('be') })
      const plainH = sys.start('panel', compound)
      const prefixedH = sys.start('role:panel', compound)
      sys.send(prefixedH, { type: 'GO' })
      await rest()

      // `panel` is still in `idle`, while `role:panel` moved to `working.fetching`: `lastAt` must not confuse `role:panel` with `panel`.
      const beforePlainMove = covInsp.coverage({ panel: compoundGraph, 'role:panel': compoundGraph })
      const plainCov = beforePlainMove.find((c) => c.ref === 'panel')!
      const prefixedCov = beforePlainMove.find((c) => c.ref === 'role:panel')!
      strictEqual(plainCov.currentAt, 'idle')
      strictEqual(prefixedCov.currentAt, 'working.fetching')
      ok(
        prefixedCov.declaredMoves.some(
          (m) => m.from === 'idle' && m.on === 'GO' && m.to === 'working' && m.hit === true,
        ),
      )

      // Also move plain `panel` and confirm both visited states and compound target hit.
      sys.send(plainH, { type: 'GO' })
      await rest()
      const afterPlainMove = covInsp.coverage({ panel: compoundGraph })[0]!
      strictEqual(afterPlainMove.currentAt, 'working.fetching')
      ok(afterPlainMove.visitedStates.includes('working') && afterPlainMove.visitedStates.includes('working.fetching'))
      ok(afterPlainMove.declaredMoves.every((m) => m.hit === true))
      sys.stop()
    },
  ],
  [
    'a timer that expires is the trigger of the move it makes, and a step that arms or disarms one says so',
    async () => {
      const insp = createInspector()
      const due: Array<() => void> = []
      const clock: Clock = {
        now: () => 0,
        after: (_ms, run) => {
          due.push(run)
          return () => {}
        },
      }
      const timed = app<
        {
          states: { idle: {}; waiting: {}; late: {} }
          arms: { patience: 'single' }
        },
        { type: 'WAIT' }
      >()({
        initial: 'idle',
        arms: ({ single }) => ({ patience: single({ after: 50, expired: () => ({ at: 'late' }) }) }),
        on: {
          WAIT: (_, { arm }) => {
            arm('patience')
            return { at: 'waiting' }
          },
        },
        states: { idle: {}, waiting: {}, late: {} },
      })
      const timedGraph: StateGraph = {
        title: 'Timed',
        states: ['idle', 'waiting', 'late'],
        initials: { '': ['idle'] },
        moves: [
          { from: 'anywhere', on: 'WAIT', to: ['waiting'] },
          { from: 'anywhere', on: 'patience (expired)', to: ['late'] },
        ],
        stays: [],
        unknown: [],
        answers: [],
        starts: [],
        follows: [],
        loads: [],
        calls: [],
        arms: [{ name: 'patience', in: '', kind: 'single', after: '50ms', whenArmed: 'restart' }],
        unreadArms: [],
        reaches: [],
        findings: [],
        complete: true,
        text: 'Timed',
      }
      const sys = system({ side: 'backend', clock, ...insp.hooks('be') })
      const h = sys.start('timed', timed)
      sys.send(h, { type: 'WAIT' })
      await rest()
      for (const run of due.splice(0)) run()
      await rest()
      strictEqual(sys.read(h).at, 'late')

      const [cov] = insp.coverage({ timed: timedGraph })
      deepStrictEqual(cov!.observedMoves, [
        { from: 'idle', on: 'WAIT', to: 'waiting' },
        { from: 'waiting', on: 'patience (expired)', to: 'late' },
      ])
      deepStrictEqual(
        cov!.declaredMoves.map((m) => m.hit),
        [true, true],
      )

      // The step that armed the timer and the step in which it expired each say its timers changed.
      const lines = insp
        .format()
        .split('\n')
        .filter((line) => line.startsWith('  Δ timed'))
      deepStrictEqual(lines, ['  Δ timed: at=waiting, armed', '  Δ timed: at=late, armed'])
      sys.stop()
    },
  ],
  [
    'an ask its asker gave up is no longer under way, wherever that is learnt: held and answered anyway, never sent, or with only the window inspected',
    async () => {
      const inspector = createInspector()
      const held = gated()
      const { win, handle } = joined(inspector, held.gate)
      await rest()
      win.send(handle, { type: 'START' })
      await turns()
      // Under way twice: where it was made, and where it is being answered.
      deepStrictEqual(inspector.inFlight(), [
        { kind: 'ask', system: 'window', opId: 1, startedStep: 2, to: 'desk', name: 'HOLD' },
        { kind: 'ask', system: 'backend', opId: 1, startedStep: 2, to: 'desk', name: 'HOLD' },
      ])
      win.send(handle, { type: 'STOP' })
      await turns()
      deepStrictEqual(inspector.inFlight(), [
        { kind: 'ask', system: 'backend', opId: 1, startedStep: 2, to: 'desk', name: 'HOLD' },
      ])
      // The desk answers anyway. Nobody is there to take it: nothing is under way, and nothing waits for an answer.
      held.open()
      await rest()
      deepStrictEqual(inspector.inFlight(), [])
      // Made and given up in one step, it never left: it was never under way, and the next ask is not taken for it.
      win.send(handle, { type: 'BOTH' })
      deepStrictEqual(inspector.inFlight(), [])
      win.send(handle, { type: 'NOW' })
      await rest()
      const asked = inspector.steps.find(
        (step) => step.system === 'window' && step.log.sent.some((sent) => sent.kind === 'ask' && sent.name === 'NOW'),
      )!
      const taken = inspector.steps.find(
        (step) => step.system === 'backend' && step.log.handled.some((each) => each.name === 'NOW'),
      )!
      deepStrictEqual(taken.causes, [
        {
          kind: 'ask',
          fromSystem: 'window',
          fromStep: asked.log.number,
          toSystem: 'backend',
          toStep: taken.log.number,
          opId: 3,
          ref: 'desk',
          name: 'NOW',
        },
      ])
      deepStrictEqual(inspector.inFlight(), [])

      // With only the window inspected, what its own log says is all there is, and it says the ask was given up.
      const alone = createInspector()
      const other = gated()
      const backend = system({ side: 'backend' })
      backend.start('desk', desk(other.gate))
      const window = system({ side: 'window', ...alone.hooks('window') })
      connect(window, backend)
      const mine = window.start('pane', pane)
      window.send(mine, { type: 'START' })
      await turns()
      strictEqual(alone.inFlight().length, 1)
      window.send(mine, { type: 'STOP' })
      deepStrictEqual(alone.inFlight(), [])
      other.open()
      await rest()
      deepStrictEqual(alone.inFlight(), [])
    },
  ],
  [
    'a view is under way from the step that follows it until the one that says it is unfollowed: served by its own system, or left with the link',
    async () => {
      const inspector = createInspector()
      const own = system({ side: 'window', views: oneDoc, ...inspector.hooks('own') })
      const made = own.start('counting', counting)
      await rest()
      deepStrictEqual(inspector.inFlight(), [
        { kind: 'follow', system: 'own', opId: 1, startedStep: 1, to: 'docs', name: 'count' },
      ])
      // What the view delivered came of the step that followed it.
      deepStrictEqual(inspector.edges, [
        {
          kind: 'view',
          fromSystem: 'own',
          fromStep: 1,
          toSystem: 'own',
          toStep: 2,
          opId: 1,
          ref: 'counting',
          name: 'docs',
        },
      ])
      own.stop(made)
      deepStrictEqual(inspector.inFlight(), [])

      // A window that leaves its backend takes no step to stop following: the next step it logs says so.
      const backend = system({ side: 'backend', views: oneDoc })
      const window = system({ side: 'window', ...inspector.hooks('window') })
      const link = connect(window, backend)
      window.start('counting', counting)
      await rest()
      deepStrictEqual(inspector.inFlight(), [
        { kind: 'follow', system: 'window', opId: 1, startedStep: 1, to: 'docs', name: 'count' },
      ])
      link.close()
      await rest()
      window.start('pane', pane)
      deepStrictEqual(inspector.inFlight(), [])
    },
  ],
  [
    'what is done with an answer follows the step that answered it, in one system: answered at once in the step that asked, or in a step of its own',
    async () => {
      const inspector = createInspector()
      const held = gated()
      const sys = system({ side: 'backend', ...inspector.hooks('one') })
      sys.start('desk', desk(held.gate))
      const made = sys.start('pane', pane)
      sys.send(made, { type: 'NOW' })
      await rest()
      strictEqual(sys.read(made).data.got, 'now')
      // Asked and answered in step 3, and what was done with the answer is step 4.
      deepStrictEqual(inspector.edges, [
        { kind: 'done', fromSystem: 'one', fromStep: 3, toSystem: 'one', toStep: 4, opId: 1, ref: 'pane', name: 'now' },
      ])
      deepStrictEqual(inspector.inFlight(), [])
      sys.send(made, { type: 'START' })
      await turns()
      deepStrictEqual(inspector.inFlight(), [
        { kind: 'ask', system: 'one', opId: 2, startedStep: 5, to: 'desk', name: 'HOLD' },
      ])
      held.open()
      await rest()
      strictEqual(sys.read(made).data.got, 'held')
      // Asked in step 5, answered in step 6, and done with in step 7.
      deepStrictEqual(inspector.edges.slice(1), [
        {
          kind: 'answer',
          fromSystem: 'one',
          fromStep: 5,
          toSystem: 'one',
          toStep: 6,
          opId: 2,
          ref: 'desk',
          name: 'HOLD',
        },
        {
          kind: 'done',
          fromSystem: 'one',
          fromStep: 6,
          toSystem: 'one',
          toStep: 7,
          opId: 2,
          ref: 'pane',
          name: 'hold',
        },
      ])
      deepStrictEqual(inspector.inFlight(), [])
    },
  ],
  [
    "an ask is its own state's: another state that stops in the step it began in, or that began the step, does not end it",
    async () => {
      const inspector = createInspector()
      const held = gated()
      const { win } = joined(inspector, held.gate)
      const lead = win.start('boss', boss)
      await rest()
      // The boss is sent GO, tells the pane, and the pane asks: one step, begun by the boss.
      win.send(lead, { type: 'GO' })
      await turns()
      const under = [
        { kind: 'ask', system: 'window', opId: 1, startedStep: 3, to: 'desk', name: 'HOLD' },
        { kind: 'ask', system: 'backend', opId: 1, startedStep: 2, to: 'desk', name: 'HOLD' },
      ]
      deepStrictEqual(inspector.inFlight(), under)
      win.stop(lead)
      deepStrictEqual(inspector.inFlight(), under)
      held.open()
      await rest()
      deepStrictEqual(inspector.inFlight(), [])
    },
  ],
  [
    'a move to the state it is in is a move, and coverage says where each declared move was made from',
    async () => {
      const inspector = createInspector()
      const sys = system({ side: 'backend', ...inspector.hooks('one') })
      const made = sys.start('mover', mover)
      sys.send(made, { type: 'TO', at: 'idle' })
      deepStrictEqual(inspector.coverage({ mover: moverGraph }), [
        {
          title: 'Mover',
          system: 'one',
          ref: 'mover',
          declaredStates: ['idle', 'busy'],
          visitedStates: ['idle'],
          unvisitedStates: ['busy'],
          declaredMoves: [
            { from: 'idle', on: 'TO', to: 'idle', hit: true },
            { from: 'idle', on: 'TO', to: 'busy', hit: false },
            { from: 'busy', on: 'TO', to: 'idle', hit: false },
          ],
          observedMoves: [{ from: 'idle', on: 'TO', to: 'idle' }],
          undeclaredMoves: [],
          unknownMoves: [],
          defects: 0,
          currentAt: 'idle',
        },
      ])
      sys.send(made, { type: 'TO', at: 'busy' })
      sys.send(made, { type: 'TO', at: 'idle' })
      // Made again, a move is the one already seen.
      sys.send(made, { type: 'TO', at: 'idle' })
      const [after] = inspector.coverage({ mover: moverGraph })
      deepStrictEqual(
        after!.declaredMoves.map((move) => move.hit),
        [true, true, true],
      )
      deepStrictEqual(after!.observedMoves, [
        { from: 'idle', on: 'TO', to: 'idle' },
        { from: 'idle', on: 'TO', to: 'busy' },
        { from: 'busy', on: 'TO', to: 'idle' },
      ])
      deepStrictEqual(after!.unvisitedStates, [])
      // Stopped, it is nowhere, and what it visited is still what it visited.
      sys.stop(made)
      const [stopped] = inspector.coverage({ mover: moverGraph })
      strictEqual('currentAt' in stopped!, false)
      deepStrictEqual(stopped!.visitedStates, ['idle', 'busy'])
      // What is read of it is a copy: changing it changes nothing kept.
      ;(stopped!.observedMoves as unknown[]).length = 0
      strictEqual(inspector.coverage({ mover: moverGraph })[0]!.observedMoves.length, 3)
    },
  ],
  [
    'what is kept is bounded by the limit: steps, the states covered, and what is under way, while retained steps keep exact wire-origin edges',
    async () => {
      const inspector = createInspector({ limit: 2 })
      const sys = system({ side: 'window', views: oneDoc, ...inspector.hooks('one') })
      // Five states that move, each under its own name: the last two are covered.
      for (let index = 0; index < 5; index++) sys.send(sys.start(`mover/${index}`, mover), { type: 'TO', at: 'busy' })
      const seen: string[] = []
      deepStrictEqual(
        inspector
          .coverage((ref) => {
            seen.push(ref)
            return moverGraph
          })
          .map((each) => [each.ref, each.observedMoves.length]),
        [
          ['mover/3', 1],
          ['mover/4', 1],
        ],
      )
      deepStrictEqual(seen, ['mover/3', 'mover/4'])
      strictEqual(inspector.steps.length, 2)
      // Where eight states are is kept, four for each step. With five more begun, mover/0 is evicted from lastAt,
      // while mover/2..mover/9 remain: a real kernel move on mover/0 still carries exact Handled.from, whereas a
      // synthetic log without Handled.from falls back to lastAt (forgotten for mover/0, retained for mover/2).
      for (let index = 5; index < 10; index++) sys.start(`mover/${index}`, mover)
      const syntheticHooks = inspector.hooks('syn')
      for (let index = 0; index < 10; index++) stepOf(syntheticHooks, index + 1, '', 'idle', { ref: `syn/${index}` })
      stepOf(syntheticHooks, 11, 'TO', 'busy', { ref: 'syn/2' })
      deepStrictEqual(
        inspector.coverage({ 'syn/2': moverGraph }).map((each) => [each.currentAt, each.observedMoves]),
        [['busy', [{ from: 'idle', on: 'TO', to: 'busy' }]]],
      )
      stepOf(syntheticHooks, 12, 'TO', 'busy', { ref: 'syn/0' })
      deepStrictEqual(
        inspector.coverage({ 'syn/0': moverGraph }).map((each) => [each.currentAt, each.observedMoves]),
        [['busy', []]],
      )
      sys.send({ ref: 'mover/0' } as never, { type: 'TO', at: 'idle' } as never)
      deepStrictEqual(
        inspector.coverage({ 'mover/0': moverGraph }).map((each) => [each.currentAt, each.observedMoves]),
        [['idle', [{ from: 'busy', on: 'TO', to: 'idle' }]]],
      )
      sys.send({ ref: 'mover/9' } as never, { type: 'TO', at: 'busy' } as never)
      deepStrictEqual(
        inspector.coverage({ 'mover/9': moverGraph }).map((each) => [each.currentAt, each.observedMoves]),
        [['busy', [{ from: 'idle', on: 'TO', to: 'busy' }]]],
      )
      // Ten views followed: the last eight are known to be under way, four for each step kept.
      for (let index = 0; index < 10; index++) sys.start(`counting/${index}`, counting)
      deepStrictEqual(
        inspector.inFlight().map((op) => op.opId),
        [3, 4, 5, 6, 7, 8, 9, 10],
      )

      // Even when more tells arrive than `limit`, each retained step still carries its exact wire-origin causal edge.
      const edgesWith = async (limit: number): Promise<string[]> => {
        const between = createInspector({ limit })
        const { win, handle } = joined(between)
        await rest()
        for (const what of ['PING', 'POKE', 'PAT'] as const) win.send(handle, { type: 'SAY', what })
        await rest()
        return between.steps.flatMap((step) => step.causes.map((edge) => `${edge.kind} ${edge.name}`))
      }
      deepStrictEqual(await edgesWith(3), ['tell PING', 'tell POKE', 'tell PAT'])
      deepStrictEqual(await edgesWith(2), ['tell POKE', 'tell PAT'])
    },
  ],
  [
    'a limit or a count that is not a whole number is taken as the nearest that is, and what is read of the inspector is a copy',
    async () => {
      const kept = async (limit: number): Promise<number> => {
        const inspector = createInspector({ limit })
        const sys = system({ side: 'backend', ...inspector.hooks('one') })
        const made = sys.start('mover', mover)
        for (let count = 0; count < 4; count++) sys.send(made, { type: 'TO', at: 'busy' })
        return inspector.steps.length
      }
      strictEqual(await kept(Number.NaN), 1)
      strictEqual(await kept(0), 1)
      strictEqual(await kept(-3), 1)
      strictEqual(await kept(2.9), 2)
      strictEqual(await kept(3), 3)
      strictEqual(await kept(Infinity), 5)

      const inspector = createInspector()
      const sys = system({ side: 'backend', ...inspector.hooks('one') })
      const made = sys.start('mover', mover)
      for (const at of ['busy', 'idle', 'busy'] as const) sys.send(made, { type: 'TO', at })
      const headers = (text: string): string[] => text.split('\n').filter((line) => line.startsWith('one#'))
      deepStrictEqual(headers(inspector.format({ last: 2.9 })), ['one#3 [committed]', 'one#4 [committed]'])
      deepStrictEqual(headers(inspector.format({ last: Infinity })).length, 4)
      strictEqual(inspector.format({ last: Number.NaN }), '(no steps recorded)')
      // Emptying what was read empties nothing that is kept.
      sys.send({ ref: 'nobody' } as never, { type: 'TO', at: 'idle' } as never)
      const broken = system({ side: 'backend', ...inspector.hooks('two') })
      broken.send(
        broken.start(
          'thrower',
          desks<{}, { type: 'PING' }>()({
            on: {
              PING: () => {
                throw new Error('it broke')
              },
            },
          }),
        ),
        { type: 'PING' },
      )
      for (const read of [
        inspector.steps,
        inspector.defects,
        inspector.edges,
        inspector.whyIgnored(),
        inspector.inFlight(),
        inspector.export().steps,
      ])
        (read as unknown[]).length = 0
      strictEqual(inspector.steps.length, 7)
      strictEqual(inspector.defects.length, 1)
      strictEqual(inspector.whyIgnored().length, 2)
      strictEqual(inspector.export().steps.length, 7)
    },
  ],
  [
    'an ignored event is explained by why the step says it was: sent from outside what only its state raises, or taken by nothing',
    async () => {
      const inspector = createInspector()
      const sys = system({ side: 'backend', ...inspector.hooks('one') })
      const quiet = desks<{ internal: { type: 'SECRET' } }, { type: 'PING' }>()({
        internal: { SECRET: () => {} },
        on: { PING: () => {} },
      })
      sys.start('ab', quiet)
      sys.start('a', quiet)
      // One step in which `ab` and then `a` are each sent what only they raise, and then something neither takes.
      const sender = desks<{}, { type: 'GO' }>()({
        on: {
          GO: (_, { tell }) => {
            for (const type of ['SECRET', 'NOPE'])
              for (const ref of ['ab', 'a']) tell({ ref } as never, { type } as never)
          },
        },
      })
      sys.send(sys.start('sender', sender), { type: 'GO' })
      deepStrictEqual(inspector.whyIgnored(), [
        {
          seq: 4,
          system: 'one',
          step: 4,
          kind: 'event',
          ref: 'ab',
          name: 'SECRET',
          detail: 'ab was sent SECRET from outside, which only it raises: ignored',
        },
        {
          seq: 4,
          system: 'one',
          step: 4,
          kind: 'event',
          ref: 'a',
          name: 'SECRET',
          detail: 'a was sent SECRET from outside, which only it raises: ignored',
        },
        { seq: 4, system: 'one', step: 4, kind: 'event', ref: 'ab', name: 'NOPE', detail: 'ab ignored NOPE' },
        { seq: 4, system: 'one', step: 4, kind: 'event', ref: 'a', name: 'NOPE', detail: 'a ignored NOPE' },
      ])
      deepStrictEqual(
        inspector.whyIgnored('a').map((entry) => entry.name),
        ['SECRET', 'NOPE'],
      )
    },
  ],
  [
    'a ref or a system named as something every object has is asked about like any other, of a log given by hand too',
    async () => {
      const inspector = createInspector()
      const hooks = inspector.hooks('__proto__')
      // A log written by hand keeps what changed in an ordinary object.
      hooks.log({
        number: 1,
        status: 'committed',
        handled: [],
        changed: { known: { fields: ['n'], moved: false, at: '', pending: false, armed: false } },
        sent: [],
      })
      deepStrictEqual(inspector.explain('toString').steps, [])
      deepStrictEqual(inspector.explain('toString', { field: 'n' }).steps, [])
      deepStrictEqual(inspector.format({ ref: 'constructor' }), '(no steps recorded)')
      deepStrictEqual(
        inspector.explain('known', { field: 'n' }).steps.map((step) => step.log.number),
        [1],
      )
      const unbind = inspector.bind('__proto__', { snapshot: () => ({ here: true }) })
      deepStrictEqual(Object.entries(inspector.snapshots()), [['__proto__', { here: true }]])
      unbind()
    },
  ],
  [
    'two systems that each run a state under one ref are covered apart, and explained apart when asked',
    async () => {
      const inspector = createInspector()
      const flow = desks<{ states: { one: {}; two: {} } }, { type: 'GO' }>()({
        initial: 'one',
        states: { one: { on: { GO: () => ({ at: 'two' }) } }, two: {} },
      })
      const tint = desks<{ data: { n: number }; states: { red: {}; blue: {} } }, { type: 'GO' }>()({
        data: { n: 0 },
        initial: 'red',
        states: { red: { on: { GO: () => ({ at: 'blue', data: { n: 1 } }) } }, blue: {} },
      })
      const backHooks = inspector.hooks('backend')
      const back = system({ side: 'backend', ...backHooks })
      const win = system({ side: 'window', ...inspector.hooks('window') })
      const inBack = back.start('feature', flow)
      const inWin = win.start('feature', tint)
      back.send(inBack, { type: 'GO' })
      win.send(inWin, { type: 'GO' })
      const flowGraph: StateGraph = {
        title: 'Flow',
        states: ['one', 'two'],
        initials: { '': ['one'] },
        moves: [{ from: 'one', on: 'GO', to: ['two'] }],
        stays: [],
        unknown: [],
        answers: [],
        starts: [],
        follows: [],
        loads: [],
        calls: [],
        arms: [],
        unreadArms: [],
        reaches: [],
        findings: [],
        complete: true,
        text: '',
      }
      const tintGraph: StateGraph = {
        title: 'Tint',
        states: ['red', 'blue'],
        initials: { '': ['red'] },
        moves: [{ from: 'red', on: 'GO', to: ['blue'] }],
        stays: [],
        unknown: [],
        answers: [],
        starts: [],
        follows: [],
        loads: [],
        calls: [],
        arms: [],
        unreadArms: [],
        reaches: [],
        findings: [],
        complete: true,
        text: '',
      }
      const covered = inspector.coverage((_, system) => (system === 'backend' ? flowGraph : tintGraph))
      deepStrictEqual(
        covered.map((each) => [each.title, each.system, each.visitedStates, each.observedMoves, each.currentAt]),
        [
          ['Flow', 'backend', ['one', 'two'], [{ from: 'one', on: 'GO', to: 'two' }], 'two'],
          ['Tint', 'window', ['red', 'blue'], [{ from: 'red', on: 'GO', to: 'blue' }], 'blue'],
        ],
      )
      // One graph given by name is laid over each system that ran the ref: here it fits the backend's and not the window's.
      deepStrictEqual(
        inspector
          .coverage({ feature: flowGraph })
          .map((each) => [each.system, each.visitedStates, each.declaredMoves.map((move) => move.hit)]),
        [
          ['backend', ['one', 'two'], [true]],
          ['window', [], [false]],
        ],
      )
      // And one that nothing ran is given once, of no system.
      deepStrictEqual(
        inspector.coverage({ unseen: flowGraph }).map((each) => ['system' in each, each.unvisitedStates]),
        [[false, ['one', 'two']]],
      )
      // Explained without saying which, it is the one that stepped last; said, it is that one.
      deepStrictEqual(
        inspector.explain('feature').steps.map((step) => step.system),
        ['window'],
      )
      deepStrictEqual(
        inspector.explain('feature', { system: 'backend' }).steps.map((step) => [step.system, step.log.number]),
        [['backend', 2]],
      )
      deepStrictEqual(
        inspector
          .explain('feature', { system: 'window', field: 'n' })
          .steps.map((step) => [step.system, step.log.number]),
        [['window', 2]],
      )
      deepStrictEqual(inspector.explain('feature', { system: 'backend', field: 'n' }).steps, [])
      // A defect is of the system that reported it, and each state one was reported of is asked about, run or not.
      backHooks.onDefect({ message: "the backend's", ref: 'feature' })
      backHooks.onDefect({ message: 'of one never run', ref: 'ghost' })
      backHooks.onDefect({ message: 'of another', ref: 'wraith' })
      deepStrictEqual(
        inspector.coverage({ feature: flowGraph }).map((each) => [each.system, each.defects]),
        [
          ['backend', 1],
          ['window', 0],
        ],
      )
      const asked: string[] = []
      inspector.coverage((ref, system) => {
        asked.push(`${system} ${ref}`)
        return undefined
      })
      deepStrictEqual(asked, ['backend feature', 'window feature', 'backend ghost', 'backend wraith'])
    },
  ],
  [
    'a move is by what moved the state, in a step that handled more: one thing that did not, and two that each did',
    async () => {
      const inspector = createInspector()
      const sys = system({ side: 'backend', ...inspector.hooks('one') })
      const hops = desks<
        { states: { one: {}; two: {}; three: {} }; internal: { type: 'B' } | { type: 'C' } },
        { type: 'A' }
      >()({
        initial: 'one',
        on: {
          A: (_, { raise }) => {
            raise({ type: 'B' })
            raise({ type: 'C' })
          },
        },
        internal: { B: () => ({ at: 'two' }), C: () => ({ at: 'three' }) },
        states: { one: {}, two: {}, three: {} },
      })
      sys.send(sys.start('hops', hops), { type: 'A' })
      deepStrictEqual(
        inspector.steps.at(-1)!.log.handled.map((each) => [each.name, each.at]),
        [
          ['A', undefined],
          ['B', 'two'],
          ['C', 'three'],
        ],
      )
      const graph: StateGraph = {
        title: 'Hops',
        states: ['one', 'two', 'three'],
        initials: { '': ['one'] },
        moves: [
          { from: 'anywhere', on: 'A', to: ['two'] },
          { from: 'one', on: 'B', to: ['two'] },
          { from: 'two', on: 'C', to: ['three'] },
        ],
        stays: [],
        unknown: [],
        answers: [],
        starts: [],
        follows: [],
        loads: [],
        calls: [],
        arms: [],
        unreadArms: [],
        reaches: [],
        findings: [],
        complete: true,
        text: '',
      }
      const [covered] = inspector.coverage({ hops: graph })
      deepStrictEqual(covered!.observedMoves, [
        { from: 'one', on: 'B', to: 'two' },
        { from: 'two', on: 'C', to: 'three' },
      ])
      deepStrictEqual(
        covered!.declaredMoves.map((move) => [move.on, move.hit]),
        [
          ['A', false],
          ['B', true],
          ['C', true],
        ],
      )
      deepStrictEqual([covered!.visitedStates, covered!.currentAt], [['one', 'two', 'three'], 'three'])
    },
  ],
  [
    'what a step began leads back to it: a timer to the step that armed it, work to the step it began in, and what work sent later to that step',
    async () => {
      const inspector = createInspector()
      let fire!: () => void
      const clock = {
        now: () => 0,
        after: (_: number, expire: () => void) => {
          fire = expire
          return () => {}
        },
      }
      let finish!: (value: void) => void
      const timed = desks<
        {
          data: { fired: number; told: number }
          states: { idle: {}; working: {}; done: {} }
          arms: { poll: 'single' }
          internal: { type: 'TOLD' }
        },
        { type: 'START' } | { type: 'WORK' }
      >()({
        data: { fired: 0, told: 0 },
        arms: ({ single }) => ({
          poll: single({
            after: 100,
            expired: () => ({
              data: (d) => {
                d.fired++
              },
            }),
          }),
        }),
        internal: {
          TOLD: () => ({
            data: (d) => {
              d.told++
            },
          }),
        },
        initial: 'idle',
        states: {
          idle: {
            on: {
              START: (_, { arm }) => {
                arm('poll')
              },
              WORK: () => ({ at: 'working' }),
            },
          },
          working: {
            async run({ raise }) {
              await new Promise<void>((resolve) => {
                finish = resolve
              })
              raise({ type: 'TOLD' })
              return { at: 'done' }
            },
            failed: () => {},
          },
          done: {},
        },
      })
      const sys = system({ side: 'backend', clock, ...inspector.hooks('one') })
      const made = sys.start('timed', timed)
      sys.send(made, { type: 'START' })
      const armedIn = inspector.steps.at(-1)!.log.number
      sys.send(made, { type: 'WORK' })
      const beganIn = inspector.steps.at(-1)!.log.number
      fire()
      const expired = inspector.steps.at(-1)!
      deepStrictEqual(expired.causes, [
        {
          kind: 'expired',
          fromSystem: 'one',
          fromStep: armedIn,
          toSystem: 'one',
          toStep: expired.log.number,
          ref: 'timed',
          name: 'poll',
        },
      ])
      deepStrictEqual(
        inspector.explain('timed', { field: 'fired' }).steps.map((step) => step.log.number),
        [armedIn, expired.log.number],
      )
      finish()
      await rest()
      const after = inspector.steps.filter((step) => step.log.number > expired.log.number)
      deepStrictEqual(
        after.flatMap((step) => step.causes.map((edge) => [edge.kind, edge.name, edge.fromStep])),
        [
          ['event', 'TOLD', beganIn],
          ['result', 'working', beganIn],
        ],
      )
      // What a step sent and handled itself leads to nothing: it is that step.
      deepStrictEqual(inspector.steps.find((step) => step.log.number === armedIn)!.causes, [])
      deepStrictEqual(
        inspector.explain('timed', { field: 'told' }).steps.map((step) => step.log.number),
        [beganIn, after[0]!.log.number],
      )
    },
  ],
  [
    'a system hooked under a name another had is another system, recorded under a name of its own: no two steps are one name and number',
    async () => {
      const inspector = createInspector()
      const quiet = desks<{}, { type: 'PING' }>()({ on: { PING: () => {} } })
      const first = system({ side: 'backend', ...inspector.hooks('backend') })
      first.send(first.start('a', quiet), { type: 'PING' })
      first.stop()
      const secondHooks = inspector.hooks('backend')
      const second = system({ side: 'backend', ...secondHooks })
      const unbind = inspector.bind('backend', second)
      second.send(second.start('a', quiet), { type: 'PING' })
      const names = inspector.steps.map((step) => `${step.system}#${step.log.number}`)
      strictEqual(new Set(names).size, names.length)
      deepStrictEqual([...new Set(inspector.steps.map((step) => step.system))], ['backend', 'backend (2)'])
      deepStrictEqual(inspector.export().systems, ['backend', 'backend (2)'])
      secondHooks.onDefect({ message: 'of the second', step: 1 })
      deepStrictEqual(
        inspector.steps.filter((step) => step.defects.length).map((step) => step.system),
        ['backend (2)'],
      )
      deepStrictEqual(
        inspector
          .format({ system: 'backend (2)' })
          .split('\n')
          .filter((line) => !line.startsWith(' '))
          .map((line) => line.split(' [')[0]),
        ['backend (2)#1', 'backend (2)#2'],
      )
      // What it is bound by is the name it was hooked under.
      deepStrictEqual(Object.keys(inspector.snapshots()), ['backend'])
      unbind()
    },
  ],
  [
    "a defect of a step the kernel threw out of stays that step's: the next step logged is not given it",
    async () => {
      const inspector = createInspector()
      let unit = 0
      let failAt = 0
      const sys = system({
        side: 'backend',
        transact: (inner) => {
          unit++
          if (unit === failAt) throw new Error('the database went away')
          return inner()
        },
        ...inspector.hooks('one'),
      })
      const chain = desks<{ internal: { type: 'BREAK' } | { type: 'AFTER' } }, { type: 'GO' } | { type: 'PING' }>()({
        internal: {
          BREAK: () => {
            throw new Error('it broke')
          },
          AFTER: () => {},
        },
        on: {
          GO: (_, { raise }) => {
            raise({ type: 'BREAK' })
            raise({ type: 'AFTER' })
          },
          PING: () => {},
        },
      })
      const made = sys.start('chain', chain)
      // The step's units are the step, GO, BREAK and AFTER: the last is where the database goes away.
      unit = 0
      failAt = 4
      try {
        sys.send(made, { type: 'GO' })
      } catch {
        /* the kernel's own throw */
      }
      failAt = 0
      sys.send(made, { type: 'PING' })
      deepStrictEqual(
        inspector.steps.map((step) => [step.log.number, step.defects.length]),
        [
          [1, 0],
          [3, 0],
        ],
      )
      deepStrictEqual(inspector.format().split('\n'), [
        'one#1 [committed]',
        'one#3 [committed]',
        '  ◀ event chain PING',
        'one#2 ⚠ DEFECT (chain): chain threw handling BREAK, and nothing changed: it broke',
      ])
    },
  ],
  [
    'a whole run is formatted and exported as it happened: a window asks, tells and is broadcast to, and each step says what it came of',
    async () => {
      const inspector = createInspector()
      const { backend, made, win, handle } = joined(inspector)
      await rest()
      win.send(handle, { type: 'NOW' })
      await rest()
      win.send(handle, { type: 'SAY', what: 'PING' })
      await rest()
      backend.send(made, { type: 'SHOUT' })
      await rest()
      deepStrictEqual(inspector.format().split('\n'), [
        'backend#1 [committed]',
        'window#1 [committed]',
        'window#2 [committed]',
        '  ◀ event pane NOW',
        '  ◀ call pane now',
        '  Δ pane: pending',
        '  ▶ ask -> desk NOW #1',
        'backend#2 [committed]  ← window#2 (ask#1)',
        '  ◀ ask desk NOW #1 (from a window)',
        '  ▶ answer -> desk NOW #1 [ok]',
        'window#3 [committed]  ← window#2 (answer#1), backend#2 (answer#1)',
        '  ◀ answer desk NOW #1',
        '  ▶ answer -> desk NOW #1 [ok]',
        'window#4 [committed]  ← window#3 (done#1)',
        '  ◀ done pane now #1',
        '  Δ pane: fields=[got], pending',
        'window#5 [committed]',
        '  ◀ event pane SAY',
        '  ▶ tell -> desk PING',
        'backend#3 [committed]  ← window#5 (tell)',
        '  ◀ event desk PING (from a window)',
        '  Δ desk: fields=[pings]',
        'backend#4 [committed]',
        '  ◀ event desk SHOUT',
        '  ▶ broadcast -> pane NOTE',
        'window#6 [committed]  ← backend#4 (broadcast)',
        '  ◀ event pane NOTE (from the backend)',
        '  Δ pane: fields=[notes]',
      ])
      deepStrictEqual(inspector.edges, [
        {
          kind: 'ask',
          fromSystem: 'window',
          fromStep: 2,
          toSystem: 'backend',
          toStep: 2,
          opId: 1,
          ref: 'desk',
          name: 'NOW',
        },
        {
          kind: 'answer',
          fromSystem: 'window',
          fromStep: 2,
          toSystem: 'window',
          toStep: 3,
          opId: 1,
          ref: 'desk',
          name: 'NOW',
        },
        {
          kind: 'answer',
          fromSystem: 'backend',
          fromStep: 2,
          toSystem: 'window',
          toStep: 3,
          opId: 1,
          ref: 'desk',
          name: 'NOW',
        },
        {
          kind: 'done',
          fromSystem: 'window',
          fromStep: 3,
          toSystem: 'window',
          toStep: 4,
          opId: 1,
          ref: 'pane',
          name: 'now',
        },
        { kind: 'tell', fromSystem: 'window', fromStep: 5, toSystem: 'backend', toStep: 3, ref: 'desk', name: 'PING' },
        {
          kind: 'broadcast',
          fromSystem: 'backend',
          fromStep: 4,
          toSystem: 'window',
          toStep: 6,
          ref: 'pane',
          name: 'NOTE',
        },
      ])
      // What a field came of is every step back from the one that last changed it, and nothing beside.
      const why = inspector.explain('pane', { field: 'got' })
      deepStrictEqual(
        why.steps.map((step) => `${step.system}#${step.log.number}`),
        ['window#2', 'backend#2', 'window#3', 'window#4'],
      )
      deepStrictEqual(
        why.edges.map((edge) => edge.kind),
        ['done', 'answer', 'answer', 'ask'],
      )
      strictEqual(why.text, inspector.format().split('\n').slice(2, 16).join('\n'))
      deepStrictEqual({ ref: why.ref, field: why.field }, { ref: 'pane', field: 'got' })
      // Asked of a state and no field, it is from the last step that handled, changed or sent to it.
      deepStrictEqual(
        inspector.explain('desk').steps.map((step) => `${step.system}#${step.log.number}`),
        ['backend#4'],
      )
      strictEqual('field' in inspector.explain('desk'), false)
      deepStrictEqual(
        inspector.explain('pane').steps.map((step) => `${step.system}#${step.log.number}`),
        ['backend#4', 'window#6'],
      )
      deepStrictEqual(inspector.explain('nobody'), {
        ref: 'nobody',
        steps: [],
        edges: [],
        text: '(no recorded step touched nobody)',
      })
      deepStrictEqual(inspector.explain('pane', { field: 'nothing' }), {
        ref: 'pane',
        field: 'nothing',
        steps: [],
        edges: [],
        text: '(no recorded step touched pane.data.nothing)',
      })
      // By system, by state, and the last of them.
      deepStrictEqual(
        inspector
          .format({ system: 'backend', last: 2 })
          .split('\n')
          .filter((line) => !line.startsWith('  ')),
        ['backend#3 [committed]  ← window#5 (tell)', 'backend#4 [committed]'],
      )
      deepStrictEqual(
        inspector
          .format({ ref: 'desk' })
          .split('\n')
          .filter((line) => !line.startsWith('  '))
          .map((line) => line.split(' ')[0]),
        ['backend#1', 'window#2', 'backend#2', 'window#3', 'window#5', 'backend#3', 'backend#4'],
      )
      const exported = inspector.export()
      deepStrictEqual(
        { ...exported, steps: exported.steps.length },
        { version: 1, systems: ['backend', 'window'], steps: 10, defects: [], inFlight: [], ignored: [] },
      )
      const backendId = exported.steps.find((s) => s.system === 'backend')!.log.systemId!
      const windowId = exported.steps.find((s) => s.system === 'window')!.log.systemId!
      deepStrictEqual(exported.steps[3], {
        seq: 4,
        system: 'backend',
        log: {
          number: 2,
          systemId: backendId,
          handled: [
            {
              kind: 'ask',
              ref: 'desk',
              name: 'NOW',
              id: 1,
              across: 'window',
              origin: { from: windowId, step: 2, opId: 1, ref: 'desk' },
            },
          ],
          changed: bare({}),
          sent: [{ kind: 'answer', to: 'desk', name: 'NOW', id: 1, outcome: 'ok' }],
          status: 'committed',
        },
        defects: [],
        causes: [inspector.edges[0]],
      })
    },
  ],
  [
    'a broadcast carries exact wire origin in bursts, late joins, and reconnects, and stays empty from uninspected peers',
    async () => {
      const inspector = createInspector()
      const { backend, made, win, handle } = joined(inspector)
      await rest()
      const shout = (): number => {
        backend.send(made, { type: 'SHOUT' })
        return inspector.steps.at(-1)!.log.number
      }
      const noted = (window: string): string[][] =>
        inspector.steps
          .filter((step) => step.system === window && step.log.handled.some((each) => each.name === 'NOTE'))
          .map((step) => step.causes.map((edge) => `${edge.kind} ${edge.fromSystem}#${edge.fromStep}`))
      // Two before the window takes either: wire origin identifies each step exactly.
      const first = shout()
      const second = shout()
      await rest()
      deepStrictEqual(noted('window'), [[`broadcast backend#${first}`], [`broadcast backend#${second}`]])
      // Next broadcast also carries its exact origin.
      const third = shout()
      await rest()
      deepStrictEqual(noted('window'), [
        [`broadcast backend#${first}`],
        [`broadcast backend#${second}`],
        [`broadcast backend#${third}`],
      ])
      // A window hooked after those receives exact edges for subsequent broadcasts.
      const late = system({ side: 'window', ...inspector.hooks('late') })
      connect(late, backend)
      late.start('pane', pane)
      await rest()
      const fourth = shout()
      await rest()
      deepStrictEqual(noted('late'), [[`broadcast backend#${fourth}`]])
      deepStrictEqual(noted('window').at(-1), [`broadcast backend#${fourth}`])
      // A window hooked before a broadcast and joined after it still gets exact edges for everything it receives.
      const absent = system({ side: 'window', ...inspector.hooks('absent') })
      absent.start('pane', pane)
      shout()
      await rest()
      connect(absent, backend)
      const sixth = shout()
      await rest()
      const seventh = shout()
      await rest()
      deepStrictEqual(noted('absent'), [[`broadcast backend#${sixth}`], [`broadcast backend#${seventh}`]])
      strictEqual(absent.read({ ref: 'pane' } as typeof handle).data.notes, 2)
      deepStrictEqual(noted('window').at(-2), [`broadcast backend#${sixth}`])
      // The same event sent in the window is not a broadcast.
      win.send(handle, { type: 'NOTE' })
      deepStrictEqual(noted('window').at(-1), [])

      // A backend that is not inspected: what its window takes came from nothing known, then and after.
      const alone = createInspector()
      const unseen = system({ side: 'backend' })
      const other = unseen.start(
        'desk',
        desk(() => Promise.resolve()),
      )
      const window = system({ side: 'window', ...alone.hooks('window') })
      connect(window, unseen)
      window.start('pane', pane)
      unseen.send(other, { type: 'SHOUT' })
      await rest()
      deepStrictEqual(alone.edges, [])
      strictEqual(alone.steps.at(-1)!.log.handled[0]!.across, 'backend')
    },
  ],
  [
    'two windows telling a backend alike each get their exact edge, even concurrently or beyond limit',
    async () => {
      const inspector = createInspector()
      const { backend, made, win, handle } = joined(inspector, undefined, 'one')
      const two = system({ side: 'window', ...inspector.hooks('two') })
      connect(two, backend)
      const other = two.start('pane', pane)
      await rest()
      const pinged = (): string[][] =>
        inspector.steps
          .filter((step) => step.system === 'backend' && step.log.handled.some((each) => each.name === 'PING'))
          .map((step) => step.causes.map((edge) => `${edge.kind} ${edge.fromSystem}#${edge.fromStep}`))
      const say = (window: typeof win, to: typeof handle): number => {
        window.send(to, { type: 'SAY', what: 'PING' })
        return inspector.steps.at(-1)!.log.number
      }
      // Both tell before the backend takes either: wire origin identifies each sender step exactly.
      const first = say(win, handle)
      const second = say(two, other)
      await rest()
      deepStrictEqual(pinged(), [[`tell one#${first}`], [`tell two#${second}`]])
      const third = say(two, other)
      await rest()
      const fourth = say(win, handle)
      await rest()
      deepStrictEqual(pinged().slice(2), [[`tell two#${third}`], [`tell one#${fourth}`]])
      // Two from one window are in the order it told them.
      const fifth = say(win, handle)
      const sixth = say(win, handle)
      await rest()
      deepStrictEqual(pinged().slice(4), [[`tell one#${fifth}`], [`tell one#${sixth}`]])
      // Sent here, the same event is no window's.
      backend.send(made, { type: 'PING' })
      deepStrictEqual(pinged().at(-1), [])
      strictEqual(backend.read(made).data.pings, 7)

      // More waiting under one name than `limit`: retained steps still carry exact causes, and `edges` holds only those whose sender step is still retained.
      const small = createInspector({ limit: 2 })
      const few = joined(small)
      await rest()
      for (let count = 0; count < 3; count++) few.win.send(few.handle, { type: 'SAY', what: 'PING' })
      await rest()
      deepStrictEqual(
        small.steps.map((step) => step.causes.map((edge) => edge.kind)),
        [['tell'], ['tell']],
      )
      few.win.send(few.handle, { type: 'SAY', what: 'PING' })
      await rest()
      deepStrictEqual(
        small.edges.map((edge) => edge.kind),
        ['tell'],
      )
    },
  ],
  [
    'an ask given up after it left and another behind it each get their exact edge',
    async () => {
      const inspector = createInspector()
      const held = gated()
      const { win, handle } = joined(inspector, held.gate)
      await rest()
      const taken = (): string[][] =>
        inspector.steps
          .filter((step) => step.system === 'backend' && step.log.handled.some((each) => each.kind === 'ask'))
          .map((step) => step.causes.map((edge) => `${edge.kind} ${edge.fromSystem}#${edge.fromStep} #${edge.opId}`))
      win.send(handle, { type: 'START' })
      const first = inspector.steps.at(-1)!.log.number
      win.send(handle, { type: 'STOP' })
      await turns()
      deepStrictEqual(taken(), [[`ask window#${first} #1`]])
      // Asked, given up and asked again before the backend takes either: wire origin identifies both asks exactly.
      win.send(handle, { type: 'START' })
      const second = inspector.steps.at(-1)!.log.number
      win.send(handle, { type: 'STOP' })
      win.send(handle, { type: 'START' })
      const third = inspector.steps.at(-1)!.log.number
      await turns()
      deepStrictEqual(taken().slice(1), [[`ask window#${second} #2`], [`ask window#${third} #3`]])
      win.send(handle, { type: 'STOP' })
      await turns()
      win.send(handle, { type: 'START' })
      const last = inspector.steps.at(-1)!.log.number
      await turns()
      deepStrictEqual(taken().slice(3), [[`ask window#${last} #4`]])
      held.open()
      await rest()
      deepStrictEqual(inspector.inFlight(), [])
      strictEqual(win.read(handle).data.got, 'held')
    },
  ],
  [
    'an ask is answered from the step its answerer left it in, and one its link ended before it was taken is never taken for the next',
    async () => {
      const inspector = createInspector()
      const held = gated()
      const { backend, made, win, handle } = joined(inspector, held.gate)
      await rest()
      win.send(handle, { type: 'START' })
      await turns()
      // The desk stops before answering: the window's ask is answered, as abandoned, from the step it stopped in.
      backend.stop(made)
      const stopped = inspector.steps.at(-1)!
      deepStrictEqual(stopped.log.sent, [{ kind: 'abandoned', to: 'desk', name: 'HOLD', id: 1 }])
      await turns()
      const answered = inspector.steps.find(
        (step) => step.system === 'window' && step.log.handled.some((each) => each.kind === 'answer'),
      )!
      deepStrictEqual(
        answered.causes.map((edge) => `${edge.kind} ${edge.fromSystem}#${edge.fromStep}`),
        ['answer window#2', `answer backend#${stopped.log.number}`],
      )
      deepStrictEqual(inspector.inFlight(), [])
      held.open()
      await rest()

      // A link that ends with an ask on it: the ask is answered by no step, and is never taken.
      const lossy = createInspector()
      const far = system({ side: 'backend', ...lossy.hooks('backend') })
      far.start(
        'desk',
        desk(() => Promise.resolve()),
      )
      const near = system({ side: 'window', ...lossy.hooks('window') })
      let dropped = false
      const later = (run: () => void): void => {
        queueMicrotask(run)
      }
      const port: Port = {
        tell: (to, event, how) => later(() => far.port.tell(to, event, how)),
        ask: (to, name, args, progress, done, how) => {
          if (!dropped) {
            dropped = true
            later(() => done({ ok: false, failure: { kind: 'disconnected', message: 'the link ended' } }))
            return () => {}
          }
          later(() =>
            far.port.ask(
              to,
              name,
              args,
              (u, h) => later(() => progress(u, h)),
              (outcome, h) => later(() => done(outcome, h)),
              how,
            ),
          )
          return () => {}
        },
        follow: (feature, view, args, updated, failed, how) =>
          far.port.follow(feature, view, args, updated, failed, how),
      }
      near.attach(port)
      const mine = near.start('pane', pane)
      near.send(mine, { type: 'NOW' })
      await rest()
      const ended = lossy.steps.find(
        (step) => step.system === 'window' && step.log.handled.some((each) => each.kind === 'answer'),
      )!
      deepStrictEqual(
        ended.causes.map((edge) => `${edge.kind} ${edge.fromSystem}`),
        ['answer window'],
      )
      // Asked again, the second ask carries its own wire origin and gets its exact edge even though the first dropped.
      near.send(mine, { type: 'NOW' })
      const secondAskStep = lossy.steps.at(-1)!.log.number
      await rest()
      const took = lossy.steps.filter(
        (step) => step.system === 'backend' && step.log.handled.some((each) => each.kind === 'ask'),
      )
      deepStrictEqual(
        took.map((step) => step.causes.map((edge) => `${edge.kind} ${edge.fromSystem}#${edge.fromStep}`)),
        [[`ask window#${secondAskStep}`]],
      )
      strictEqual(near.read(mine).data.got, 'now')
      deepStrictEqual(lossy.inFlight(), [])
    },
  ],
  [
    "a step whose rows could not be kept stops its system: nothing of it is under way and its states are nowhere, and another system's are as they were",
    async () => {
      const inspector = createInspector()
      let failing = false
      const backend = system({ side: 'backend', views: oneDoc, ...inspector.hooks('backend') })
      backend.start(
        'desk',
        desk(() => new Promise(() => {})),
      )
      let depth = 0
      // The whole step's unit fails as it is kept: the units inside it, one for each thing handled, do not.
      const transact = <T,>(inner: () => T): T => {
        depth++
        try {
          const made = inner()
          if (failing && depth === 1) throw new Error('disk full')
          return made
        } finally {
          depth--
        }
      }
      const flaky = system({ side: 'window', transact, ...inspector.hooks('flaky') })
      const other = system({ side: 'window', views: oneDoc, ...inspector.hooks('other') })
      connect(flaky, backend)
      flaky.start('counting', counting)
      flaky.start('mover', mover)
      flaky.send(flaky.start('pane', pane), { type: 'START' })
      other.start('counting', counting)
      other.start('mover', mover)
      await turns()
      deepStrictEqual(
        inspector
          .inFlight()
          .map((op) => `${op.system} ${op.kind} ${op.name}`)
          .sort(),
        ['backend ask HOLD', 'flaky ask HOLD', 'flaky follow count', 'other follow count'],
      )
      failing = true
      flaky.send({ ref: 'mover' } as never, { type: 'TO', at: 'busy' } as never)
      strictEqual(inspector.steps.at(-1)!.log.status, 'lost')
      deepStrictEqual(
        inspector.inFlight().filter((op) => op.system !== 'backend'),
        [{ kind: 'follow', system: 'other', opId: 1, startedStep: 1, to: 'docs', name: 'count' }],
      )
      const where = (): Array<[string | undefined, string | undefined]> =>
        inspector.coverage({ mover: moverGraph }).map((each) => [each.system, each.currentAt])
      deepStrictEqual(where().sort(), [
        ['flaky', undefined],
        ['other', 'idle'],
      ])
      other.stop()
      deepStrictEqual(where().sort(), [
        ['flaky', undefined],
        ['other', undefined],
      ])
    },
  ],
  [
    'every line of a trace: a key, an event raised, one ignored, a clock, two fields, a state that stopped, and defects with and without a step',
    async () => {
      const inspector = createInspector()
      const defects: InspectorUpdate[] = []
      inspector.subscribe((update) => {
        if (update.kind === 'defect') defects.push(update)
      })
      const oneHooks = inspector.hooks('one')
      const sys = system({ side: 'backend', clock: { now: () => 7, after: () => () => {} }, ...oneHooks })
      const lines = desks<
        {
          data: { a: number; b: number }
          states: { on: {}; off: {} }
          internal: { type: 'TWICE' }
          calls: { now: 'each' }
        },
        { type: 'GO' } | { type: 'THROW' }
      >()({
        data: { a: 0, b: 0 },
        initial: 'on',
        calls: ({ each }) => ({ now: each('desk', 'NOW', { done: () => undefined }) }),
        internal: { TWICE: (_, { data }) => ({ data: { a: data.a + 1, b: data.b + 1 } }) },
        on: {
          GO: (_, { raise, call }) => {
            raise({ type: 'TWICE' })
            call('now', 'k')
          },
          THROW: () => {
            throw 'a string, thrown'
          },
        },
        states: { on: {}, off: {} },
      })
      sys.start(
        'desk',
        desk(() => Promise.resolve()),
      )
      const made = sys.start('lines', lines)
      sys.send(made, { type: 'GO' })
      await rest()
      sys.send(made, { type: 'THROW' })
      sys.send({ ref: 'nobody' } as never, { type: 'GO' } as never)
      sys.stop(made)
      // Of no state: what hears an ask's progress throws, as the step that answered it commits.
      const told = sys.start(
        'slow',
        desks<{}, never, { SLOW: { args: {}; progress: string; answer: string } }>()({
          answers: {
            SLOW: (_, { progress }) => {
              progress('half')
              return 'done'
            },
          },
        }),
      )
      await sys.ask(
        told as never,
        'SLOW' as never,
        {} as never,
        (() => {
          throw new Error('nobody listens')
        }) as never,
      )
      await rest()
      // And of no step: reported between two.
      oneHooks.onDefect({ message: 'of no step', ref: 'lines' })
      oneHooks.onDefect({ message: 'of no step or state' })
      deepStrictEqual(inspector.format().split('\n'), [
        'one#1 [committed @ 7ms]',
        'one#2 [committed @ 7ms]',
        '  ◀ start lines on',
        'one#3 [committed @ 7ms]',
        '  ◀ event lines GO',
        '  ◀ event lines TWICE (own)',
        '  ◀ call lines now [k]',
        '  ◀ ask desk NOW #1',
        '  Δ lines: fields=[a, b], pending',
        '  ▶ answer -> desk NOW #1 [ok]',
        'one#4 [committed @ 7ms]  ← one#3 (done#1)',
        '  ◀ done lines now [k] #1',
        '  Δ lines: pending',
        'one#5 [committed @ 7ms]',
        '  ◀ event lines THROW',
        '  ⚠ DEFECT (lines): lines threw handling THROW, and nothing changed: a string, thrown',
        'one#6 [committed @ 7ms]',
        '  ◀ event nobody GO (ignored)',
        'one#7 [committed @ 7ms]',
        'one#8 [committed @ 7ms]',
        'one#9 [committed @ 7ms]',
        '  ◀ ask slow SLOW #2',
        '  ▶ progress -> slow SLOW #2',
        '  ▶ answer -> slow SLOW #2 [ok]',
        '  ⚠ DEFECT: what hears progress threw: nobody listens',
        'one ⚠ DEFECT (lines): of no step',
        'one ⚠ DEFECT: of no step or state',
      ])
      deepStrictEqual(inspector.defects, [
        {
          seq: 5,
          system: 'one',
          message: 'lines threw handling THROW, and nothing changed: a string, thrown',
          ref: 'lines',
          step: 5,
          error: 'a string, thrown',
        },
        {
          seq: 10,
          system: 'one',
          message: 'what hears progress threw: nobody listens',
          step: 9,
          error: 'nobody listens',
        },
        { seq: 12, system: 'one', message: 'of no step', ref: 'lines' },
        { seq: 13, system: 'one', message: 'of no step or state' },
      ])
      deepStrictEqual(
        defects,
        inspector.defects.map((defect) => ({ kind: 'defect', defect })),
      )
      deepStrictEqual(inspector.whyIgnored(), [
        {
          seq: 5,
          system: 'one',
          step: 5,
          kind: 'defect',
          ref: 'lines',
          detail: 'lines threw handling THROW, and nothing changed: a string, thrown',
        },
        { seq: 7, system: 'one', step: 6, kind: 'event', ref: 'nobody', name: 'GO', detail: 'nobody ignored GO' },
        {
          seq: 10,
          system: 'one',
          step: 9,
          kind: 'defect',
          ref: 'one',
          detail: 'what hears progress threw: nobody listens',
        },
        { seq: 12, system: 'one', kind: 'defect', ref: 'lines', detail: 'of no step' },
        { seq: 13, system: 'one', kind: 'defect', ref: 'one', detail: 'of no step or state' },
      ])
      // Under way while it is, from when the clock said.
      const held = system({
        side: 'backend',
        clock: { now: () => 9, after: () => () => {} },
        ...inspector.hooks('two'),
      })
      void held.ask(
        held.start(
          'desk',
          desk(() => new Promise(() => {})),
        ),
        'HOLD',
        {},
      )
      deepStrictEqual(inspector.inFlight(), [
        { kind: 'ask', system: 'two', opId: 1, startedStep: 2, startedAt: 9, to: 'desk', name: 'HOLD' },
      ])
    },
  ],
  [
    "a defect is its step's, whenever it is reported: before the step is logged, twice in one step, or after, in whichever system it was",
    async () => {
      const inspector = createInspector()
      const twice = desks<{ internal: { type: 'AGAIN' } }, { type: 'PING' }>()({
        internal: {
          AGAIN: () => {
            throw new Error('and again')
          },
        },
        on: {
          PING: (_, { raise }) => {
            raise({ type: 'AGAIN' })
            raise({ type: 'AGAIN' })
          },
        },
      })
      // A log that throws is reported after its step was logged, as a defect of that step.
      let throwing = ''
      const one = system({
        side: 'backend',
        ...inspector.hooks('one', {
          log: () => {
            if (throwing === 'one') throw new Error("one's log broke")
          },
        }),
      })
      const two = system({
        side: 'backend',
        ...inspector.hooks('two', {
          log: () => {
            if (throwing === 'two') throw new Error("two's log broke")
          },
        }),
      })
      throwing = 'one'
      const made = one.start('twice', twice)
      throwing = 'two'
      two.start('twice', twice)
      throwing = ''
      // The first step of each was the one whose log threw: each has its own defect, and not the other's.
      deepStrictEqual(
        inspector.steps.map((step) => [step.system, step.log.number, step.defects.map((defect) => defect.message)]),
        [
          ['one', 1, ["the step log threw: one's log broke"]],
          ['two', 1, ["the step log threw: two's log broke"]],
        ],
      )
      // What it raises twice throws twice: two defects, both of the one step.
      one.send(made, { type: 'PING' })
      deepStrictEqual(
        inspector.steps.at(-1)!.defects.map((defect) => [defect.seq, defect.step, defect.error]),
        [
          [5, 2, 'and again'],
          [6, 2, 'and again'],
        ],
      )
      // The hooks are called by a kernel that keeps what they throw to itself: with nothing to forward to, they throw nothing.
      const bare = createInspector().hooks('bare')
      bare.onDefect({ message: 'nothing forwards this' })
    },
  ],
  [
    'what is forgotten at the limit is forgotten whole: a step, and each edge from it, while the step it led to still says what it came of',
    async () => {
      const inspector = createInspector({ limit: 3 })
      const { win, handle } = joined(inspector)
      await rest()
      win.send(handle, { type: 'NOW' })
      await rest()
      const kept = (): string[] => inspector.steps.map((step) => `${step.system}#${step.log.number}`)
      const edges = (): string[] =>
        inspector.edges.map(
          (edge) => `${edge.kind} ${edge.fromSystem}#${edge.fromStep}→${edge.toSystem}#${edge.toStep}`,
        )
      // Kept: the backend's answering, the window's taking the answer, and what it did with it. The window's asking,
      // its second step as the answering is the backend's second, is forgotten, and both edges from it.
      deepStrictEqual(kept(), ['backend#2', 'window#3', 'window#4'])
      deepStrictEqual(edges(), ['answer backend#2→window#3', 'done window#3→window#4'])
      // What the answer came of is still on its step, though one of those steps is gone: asked why, it is the steps that are kept.
      deepStrictEqual(
        inspector.steps[1]!.causes.map((edge) => `${edge.kind} ${edge.fromSystem}#${edge.fromStep}`),
        ['answer window#2', 'answer backend#2'],
      )
      deepStrictEqual(
        inspector.explain('pane', { field: 'got' }).steps.map((step) => `${step.system}#${step.log.number}`),
        ['backend#2', 'window#3', 'window#4'],
      )
      // The first step kept is found, as the last is.
      deepStrictEqual(
        inspector.explain('desk').steps.map((step) => `${step.system}#${step.log.number}`),
        ['backend#2', 'window#3'],
      )
      win.send(handle, { type: 'NOTE' })
      deepStrictEqual(kept(), ['window#3', 'window#4', 'window#5'])
      deepStrictEqual(edges(), ['done window#3→window#4'])
      // The first step kept is the last that touched the desk, and is found: what it came of is gone.
      deepStrictEqual(
        inspector.explain('desk').steps.map((step) => `${step.system}#${step.log.number}`),
        ['window#3'],
      )
      win.send(handle, { type: 'NOTE' })
      deepStrictEqual(edges(), [])
      // Nothing the inspector did threw, which a kernel would have kept to itself and said as a defect.
      deepStrictEqual(inspector.defects, [])
    },
  ],
  [
    'an edge from a step already forgotten is not kept beside the steps, whatever other step has its number or its system',
    async () => {
      const inspector = createInspector({ limit: 3 })
      const held = gated()
      const { win, handle } = joined(inspector, held.gate)
      await rest()
      // The window asks in its second step, and the backend holds the ask.
      win.send(handle, { type: 'START' })
      await turns()
      // Another system takes its second step, and the window two more: its asking is forgotten, and steps are kept
      // that share its number, and that share its system.
      const other = system({ side: 'backend', ...inspector.hooks('other') })
      win.send(handle, { type: 'NOTE' })
      other.send(other.start('mover', mover), { type: 'TO', at: 'busy' })
      win.send(handle, { type: 'NOTE' })
      deepStrictEqual(
        inspector.steps.map((step) => `${step.system}#${step.log.number}`),
        ['other#1', 'other#2', 'window#4'],
      )
      held.open()
      await rest()
      // The answer came of the window's asking, which its step still says, and of the backend's answering, which is kept.
      const answered = inspector.steps.find((step) =>
        step.log.handled.some((each) => each.kind === 'answer' && step.system === 'window'),
      )!
      deepStrictEqual(
        answered.causes.map((edge) => `${edge.kind} ${edge.fromSystem}#${edge.fromStep}`),
        ['answer window#2', 'answer backend#3'],
      )
      deepStrictEqual(
        inspector.edges.map(
          (edge) => `${edge.kind} ${edge.fromSystem}#${edge.fromStep}→${edge.toSystem}#${edge.toStep}`,
        ),
        ['answer backend#3→window#5', 'done window#5→window#6'],
      )
    },
  ],
  [
    'an ask given up where it was made, in one system, is over there, and nothing else is disturbed by it',
    async () => {
      const inspector = createInspector()
      const sys = system({ side: 'backend', ...inspector.hooks('one') })
      sys.start(
        'desk',
        desk(() => new Promise(() => {})),
      )
      const made = sys.start('pane', pane)
      sys.send(made, { type: 'START' })
      await turns()
      deepStrictEqual(
        inspector.inFlight().map((op) => op.name),
        ['HOLD'],
      )
      sys.send(made, { type: 'STOP' })
      deepStrictEqual(inspector.steps.at(-1)!.log.sent, [{ kind: 'cancelled', to: 'desk', name: 'HOLD', id: 1 }])
      deepStrictEqual(inspector.inFlight(), [])
      deepStrictEqual(inspector.defects, [])
    },
  ],
  [
    'coverage counts what a state itself did: its own defects, a move from inside a state, by the event that made it, in a step another state began',
    async () => {
      const inspector = createInspector()
      const oneHooks = inspector.hooks('one')
      const sys = system({ side: 'backend', ...oneHooks })
      type Deep = { data: { n: number }; states: { out: {}; in: { initial: 'near'; states: { near: {}; far: {} } } } }
      const deep = desks<
        Deep,
        { type: 'IN' } | { type: 'OUT' } | { type: 'LEAVE' } | { type: 'COUNT' } | { type: 'THROW' }
      >()({
        data: { n: 0 },
        initial: 'out',
        on: {
          COUNT: (_, { data }) => ({ data: { n: data.n + 1 } }),
          THROW: () => {
            throw new Error('it broke')
          },
        },
        states: {
          out: { on: { IN: () => ({ at: 'in.far' }) } },
          in: {
            initial: 'near',
            on: { OUT: () => ({ at: 'out' }), LEAVE: () => ({ at: 'out' }) },
            states: { near: {}, far: {} },
          },
        },
      })
      const deepGraph: StateGraph = {
        title: 'Deep',
        states: ['out', 'in', 'in.near', 'in.far', 'i', 'in.f'],
        initials: { '': ['out'], in: ['near', 'far'] },
        moves: [
          { from: 'out', on: 'IN', to: ['in'] },
          { from: 'in', on: 'OUT', to: ['out'] },
          { from: 'in', on: 'LEAVE', to: ['out'] },
          { from: 'in.near', on: 'OUT', to: ['out'] },
          { from: 'n', on: 'OUT', to: ['out'] },
        ],
        stays: [],
        unknown: [],
        answers: [],
        starts: [],
        follows: [],
        loads: [],
        calls: [],
        arms: [],
        unreadArms: [],
        reaches: [],
        findings: [],
        complete: true,
        text: 'Deep',
      }
      const made = sys.start('deep', deep)
      // Told by another state, in a step that state began: what moved it is what it was told.
      const sender = desks<{}, { type: 'GO' }>()({
        on: {
          GO: (_, { tell }) => {
            tell({ ref: 'deep' } as never, { type: 'IN' } as never)
          },
        },
      })
      sys.send(sys.start('sender', sender), { type: 'GO' })
      // A change to its data where it is is no move.
      sys.send(made, { type: 'COUNT' })
      sys.send(made, { type: 'OUT' })
      sys.send(made, { type: 'THROW' })
      sys.send(made, { type: 'THROW' })
      const flat = sys.start(
        'flat',
        desks<{}, { type: 'PING' }>()({
          on: {
            PING: () => {
              throw new Error('flat broke')
            },
          },
        }),
      )
      sys.send(flat, { type: 'PING' })
      deepStrictEqual(inspector.coverage({ deep: deepGraph }), [
        {
          title: 'Deep',
          system: 'one',
          ref: 'deep',
          declaredStates: ['out', 'in', 'in.near', 'in.far', 'i', 'in.f'],
          visitedStates: ['out', 'in', 'in.far'],
          unvisitedStates: ['in.near', 'i', 'in.f'],
          declaredMoves: [
            { from: 'out', on: 'IN', to: 'in', hit: true },
            { from: 'in', on: 'OUT', to: 'out', hit: true },
            { from: 'in', on: 'LEAVE', to: 'out', hit: false },
            { from: 'in.near', on: 'OUT', to: 'out', hit: false },
            { from: 'n', on: 'OUT', to: 'out', hit: false },
          ],
          observedMoves: [
            { from: 'out', on: 'IN', to: 'in.far' },
            { from: 'in.far', on: 'OUT', to: 'out' },
          ],
          undeclaredMoves: [],
          unknownMoves: [],
          defects: 2,
          currentAt: 'out',
        },
      ])
      // The same move by another event is another move.
      sys.send(made, { type: 'IN' })
      sys.send(made, { type: 'LEAVE' })
      deepStrictEqual(inspector.coverage({ deep: deepGraph })[0]!.observedMoves.slice(2), [
        { from: 'in.far', on: 'LEAVE', to: 'out' },
      ])
      // Asked by a function, it is asked of every state that ran or broke, and of nothing else.
      const asked: string[] = []
      deepStrictEqual(
        inspector
          .coverage((ref) => {
            asked.push(ref)
            return ref === 'flat' ? moverGraph : undefined
          })
          .map((each) => [each.ref, each.defects, each.visitedStates]),
        [['flat', 1, []]],
      )
      deepStrictEqual(asked, ['sender', 'flat', 'deep'])
      // A defect of no state asks of none.
      oneHooks.onDefect({ message: 'of no state' })
      asked.length = 0
      inspector.coverage((ref) => {
        asked.push(ref)
        return undefined
      })
      deepStrictEqual(asked, ['sender', 'flat', 'deep'])
    },
  ],
  [
    'a trace asked for by system, state or count holds the defects that are theirs: of that system, of that state, and from the first step shown on',
    async () => {
      const inspector = createInspector({ limit: 3 })
      const thrower = desks<{}, { type: 'PING' } | { type: 'NOTE' }>()({
        on: {
          PING: () => {
            throw new Error('it broke')
          },
          NOTE: () => {},
        },
      })
      const one = system({ side: 'backend', ...inspector.hooks('one') })
      const twoHooks = inspector.hooks('two')
      const two = system({ side: 'backend', ...twoHooks })
      const first = one.start('a', thrower)
      const second = two.start('b', thrower)
      one.send(first, { type: 'PING' })
      two.send(second, { type: 'PING' })
      two.send(second, { type: 'NOTE' })
      two.send(second, { type: 'NOTE' })
      // Kept: two's throw and its two notes. The step in which `a` threw is forgotten, and its defect is not.
      const unattached = 'one#2 ⚠ DEFECT (a): a threw handling PING, and nothing changed: it broke'
      const attached = '  ⚠ DEFECT (b): b threw handling PING, and nothing changed: it broke'
      const marks = (text: string): string[] => text.split('\n').filter((line) => line.includes('DEFECT'))
      deepStrictEqual(marks(inspector.format()), [attached])
      deepStrictEqual(marks(inspector.format({ system: 'one' })), [unattached])
      deepStrictEqual(marks(inspector.format({ ref: 'a' })), [unattached])
      deepStrictEqual(marks(inspector.format({ system: 'two' })), [attached])
      deepStrictEqual(marks(inspector.format({ ref: 'b' })), [attached])
      strictEqual(inspector.format({ system: 'one', last: 1 }), '(no steps recorded)')
      strictEqual(inspector.format({ last: 0 }), '(no steps recorded)')
      // A defect of no step, reported between the steps shown, is shown with them, and not with later ones alone.
      const hooks = twoHooks
      hooks.onDefect({ message: 'between steps' })
      two.send(second, { type: 'NOTE' })
      deepStrictEqual(marks(inspector.format({ last: 2 })), ['two ⚠ DEFECT: between steps'])
      deepStrictEqual(marks(inspector.format({ last: 1 })), [])
    },
  ],
  [
    'a system that is bound is read as it stands, and as it stood after each step if that is asked for, until it is unbound',
    async () => {
      const inspector = createInspector({ captureSnapshots: true })
      const sys = system({ side: 'backend', ...inspector.hooks('one') })
      const unbind = inspector.bind('one', sys)
      const made = sys.start('mover', mover)
      sys.send(made, { type: 'TO', at: 'busy' })
      deepStrictEqual(inspector.snapshots(), { one: bare({ mover: { at: 'busy', data: {} } }) })
      deepStrictEqual(
        inspector.steps.map((step) => step.snapshot),
        [bare({ mover: { at: 'idle', data: {} } }), bare({ mover: { at: 'busy', data: {} } })],
      )
      deepStrictEqual(inspector.export().systems, ['one'])
      // Bound again to another, the first's unbinding is no longer its to undo.
      const other = { snapshot: () => ({ other: true }) }
      inspector.bind('one', other)
      unbind()
      deepStrictEqual(inspector.snapshots(), { one: { other: true } })
      inspector.bind('one', sys)()
      deepStrictEqual(inspector.snapshots(), {})
      sys.send(made, { type: 'TO', at: 'idle' })
      strictEqual('snapshot' in inspector.steps.at(-1)!, false)
      // Unasked, no step holds one, bound or not; and a system that is only bound is one of the systems.
      const plain = createInspector()
      plain.bind('two', sys)
      const hooked = system({ side: 'backend', ...plain.hooks('three') })
      hooked.start('mover', mover)
      strictEqual('snapshot' in plain.steps[0]!, false)
      deepStrictEqual(plain.export().systems, ['two', 'three'])
    },
  ],
  [
    'an ask that has ended is forgotten, so that what is still under way is what is kept, and what is cleared mid-way is heard of no more',
    async () => {
      // One ask kept for each step: four in all, so a fifth would push the oldest out.
      const inspector = createInspector({ limit: 1 })
      const held = gated()
      const { win, handle } = joined(inspector, held.gate)
      await rest()
      win.send(handle, { type: 'START' })
      await turns()
      const under = inspector.inFlight()
      deepStrictEqual(
        under.map((op) => `${op.system} ${op.name}`),
        ['window HOLD', 'backend HOLD'],
      )
      // Five asks answered at once, each over on both sides before the next: the held one is still what is kept.
      for (let count = 0; count < 5; count++) {
        win.send(handle, { type: 'NOW' })
        await turns()
      }
      deepStrictEqual(inspector.inFlight(), under)
      // Cleared while the held ask is under way: its answer, and what is done with it, come of nothing known.
      inspector.clear()
      deepStrictEqual(
        [inspector.steps, inspector.edges, inspector.defects, inspector.inFlight(), inspector.whyIgnored()],
        [[], [], [], [], []],
      )
      held.open()
      await rest()
      strictEqual(win.read(handle).data.got, 'held')
      deepStrictEqual(
        inspector.steps.map((step) => step.seq),
        [3],
      )
      deepStrictEqual(inspector.edges, [])
      deepStrictEqual(inspector.inFlight(), [])
    },
  ],
  [
    'a peer told is not something ignored, and one that was dropped or failed is, by name',
    async () => {
      const inspector = createInspector()
      const backend = system({ side: 'backend', ...inspector.hooks('backend') })
      const heard: string[] = []
      backend.peer('audit', (event) => {
        heard.push((event as { type: string }).type)
      })
      const made = backend.start(
        'svc',
        makeSvc(() => Promise.resolve()),
      )
      backend.send(made, { type: 'PING' })
      await backend.ask(made, 'SAVE', { text: 'said' })
      await rest()
      deepStrictEqual(heard, ['LOG'])
      // The tell that was heard is not there, nor the progress the ask sent: only the peer nobody named.
      deepStrictEqual(inspector.whyIgnored(), [
        {
          seq: 2,
          system: 'backend',
          step: 2,
          kind: 'peer',
          ref: 'missing',
          name: 'LOG',
          detail: 'peer missing LOG dropped',
        },
      ])
    },
  ],
  [
    'a line the kernel traces that explains nothing is not kept in place of one that does',
    async () => {
      const inspector = createInspector({ limit: 1 })
      const sys = system({ side: 'backend', ...inspector.hooks('one') })
      sys.start('a', desks<{ internal: { type: 'SECRET' } }, never>()({ internal: { SECRET: () => {} } }))
      sys.start('mover', mover)
      // One step: `a` is sent what only it raises, and then the mover moves, which the kernel also traces.
      const sender = desks<{}, { type: 'GO' }>()({
        on: {
          GO: (_, { tell }) => {
            tell({ ref: 'a' } as never, { type: 'SECRET' } as never)
            tell({ ref: 'mover' } as never, { type: 'TO', at: 'busy' } as never)
          },
        },
      })
      sys.send(sys.start('sender', sender), { type: 'GO' })
      deepStrictEqual(
        inspector.whyIgnored().map((entry) => entry.detail),
        ['a was sent SECRET from outside, which only it raises: ignored'],
      )
    },
  ],
  [
    'what an ask says before it ends carries exact wire origin for single and coalesced multi-step progress batches without going deaf',
    async () => {
      type StreamAsks = { STREAM: { args: {}; progress: string; answer: null } }
      const streaming = forNet<{ systems: { feed: { events: never; asks: StreamAsks } }; surfaces: {}; views: {} }>()
      const inspector = createInspector()
      const frames: Array<() => void> = []
      let say!: (piece: string) => void
      let end!: (value: null) => void
      const backend = system({ side: 'backend', ...inspector.hooks('backend') })
      backend.start(
        'feed',
        streaming<{}, never, StreamAsks>()({
          answers: {
            STREAM: (_, { progress }) => {
              say = progress
              return new Promise<null>((resolve) => {
                end = resolve
              })
            },
          },
        }),
      )
      const win = system({
        side: 'window',
        frame: (run) => {
          frames.push(run)
        },
        ...inspector.hooks('window'),
      })
      connect(win, backend)
      win.start(
        'reader',
        streaming<{ data: { heard: number }; calls: { stream: 'single' } }>()({
          data: { heard: 0 },
          calls: ({ single }) => ({
            stream: single('feed', 'STREAM', {
              progress: (pieces, { data }) => ({ data: { heard: data.heard + pieces.length } }),
              done: () => {},
            }),
          }),
          run: ({ call }) => {
            call('stream')
          },
        }),
      )
      await turns()
      const frame = async (): Promise<void> => {
        await turns()
        for (const run of frames.splice(0)) run()
        await turns()
      }
      /** The step in which the backend said a piece, said in a step of its own. */
      const said = (piece: string): number => {
        say(piece)
        return inspector.steps.findLast(
          (step) => step.system === 'backend' && step.log.sent.some((sent) => sent.kind === 'progress'),
        )!.log.number
      }
      /** For each step in which the window heard something: all backend steps that contributed to the frame batch. */
      const heardFrom = (): number[][] =>
        inspector.steps
          .filter((step) => step.system === 'window' && step.log.handled.some((each) => each.kind === 'progress'))
          .map((step) => {
            const outside = step.causes.filter((edge) => edge.fromSystem !== 'window')
            ok(
              outside.every((edge) => edge.kind === 'progress' && edge.fromSystem === 'backend'),
              JSON.stringify(step.causes),
            )
            return outside.map((edge) => edge.fromStep)
          })

      // One piece, heard alone: it is from the step that said it.
      const first = said('a')
      await frame()
      deepStrictEqual(heardFrom(), [[first]])
      // Two pieces said in two steps before the window's frame: coalesced into one list, carrying exact origins for both steps.
      const second = said('b')
      const third = said('c')
      await frame()
      deepStrictEqual(heardFrom(), [[first], [second, third]])
      // Subsequent progress continues to carry exact edges without going deaf.
      const fourth = said('d')
      await frame()
      deepStrictEqual(heardFrom(), [[first], [second, third], [fourth]])
      end(null)
      await rest()
      // How it ended comes of the step that answered, and of nothing that was said before.
      const ended = inspector.steps.findLast(
        (step) => step.system === 'window' && step.log.handled.some((each) => each.kind === 'answer'),
      )!
      deepStrictEqual(
        ended.causes.filter((edge) => edge.fromSystem === 'backend').map((edge) => edge.kind),
        ['answer'],
      )
      deepStrictEqual(inspector.defects, [])
      win.stop()
      backend.stop()
    },
  ],
  [
    'what is said of an ask nobody hears with, or of one the inspector no longer knows, is given to no step, and breaks nothing',
    async () => {
      type StreamAsks = { STREAM: { args: {}; progress: string; answer: null } }
      const streaming = forNet<{ systems: { feed: { events: never; asks: StreamAsks } }; surfaces: {}; views: {} }>()
      const inspector = createInspector()
      let say!: (piece: string) => void
      let end!: (value: null) => void
      const backend = system({ side: 'backend', ...inspector.hooks('backend') })
      backend.start(
        'feed',
        streaming<{}, never, StreamAsks>()({
          answers: {
            STREAM: (_, { progress }) => {
              say = progress
              return new Promise<null>((resolve) => {
                end = resolve
              })
            },
          },
        }),
      )
      const win = system({ side: 'window', ...inspector.hooks('window') })
      connect(win, backend)
      // It hears nothing said before the end: it has no `progress`.
      win.start(
        'reader',
        streaming<{ calls: { stream: 'single' } }>()({
          calls: ({ single }) => ({ stream: single('feed', 'STREAM', { done: () => {} }) }),
          run: ({ call }) => {
            call('stream')
          },
        }),
      )
      await turns()
      say('a')
      await turns()
      end(null)
      await rest()
      const ended = inspector.steps.findLast(
        (step) => step.system === 'window' && step.log.handled.some((each) => each.kind === 'answer'),
      )!
      deepStrictEqual(
        ended.causes.filter((edge) => edge.fromSystem === 'backend').map((edge) => edge.kind),
        ['answer'],
      )
      const done = inspector.steps.findLast(
        (step) => step.system === 'window' && step.log.handled.some((each) => each.kind === 'done'),
      )!
      deepStrictEqual(
        done.causes.map((edge) => edge.kind),
        ['done'],
      )
      // Said of an ask taken before the inspector was cleared: it knows of no such ask, and takes it as nothing.
      win.start(
        'later',
        streaming<{ calls: { stream: 'single' } }>()({
          calls: ({ single }) => ({ stream: single('feed', 'STREAM', { done: () => {} }) }),
          run: ({ call }) => {
            call('stream')
          },
        }),
      )
      await turns()
      inspector.clear()
      say('b')
      await turns()
      deepStrictEqual(inspector.defects, [])
      deepStrictEqual(
        inspector.steps.some((step) => step.log.sent.some((sent) => sent.kind === 'progress')),
        true,
      )
      end(null)
      await rest()
      win.stop()
      backend.stop()
    },
  ],
  [
    'closed direct asks never evict live in-flight follows, and lost steps clear all in-flight ops including pre-step unfollows',
    async () => {
      // 1. Live follow stays in inFlight() past limit*4 direct sys.ask() calls, while >limit*4 live ops are still capped.
      const inspector = createInspector({ limit: 1 })
      let pushUpdate!: (value: number) => void
      const views: ViewHost = (_f, _v, _a, updated) => {
        pushUpdate = (value) => updated({ ok: true, value })
        return () => {}
      }
      type OpsNet = {
        systems: { svc: { events: never; asks: { NOW: { args: {}; answer: number } } } }
        surfaces: {}
        views: { feed: { live: { args: {}; result: number } } }
      }
      const opsNet = forNet<OpsNet>()
      const sys = system({ side: 'backend', views, ...inspector.hooks('backend') })
      const svcH = sys.start(
        'svc',
        opsNet<{}, never, OpsNet['systems']['svc']['asks']>()({ answers: { NOW: () => 1 } }),
      )
      sys.start(
        'watcher',
        opsNet<{ data: { n: number } }>()({
          data: { n: 0 },
          follows: (follow) => ({
            live: follow('feed', 'live', { updated: (u) => (u.ok ? { data: { n: u.value } } : undefined) }),
          }),
        }),
      )
      // 5 closed sys.ask() calls (> limit*4 = 4) must evict closed asks, NOT the open follow.
      for (let i = 0; i < 5; i++) await sys.ask(svcH, 'NOW', {})
      deepStrictEqual(
        inspector.inFlight().map((op) => `${op.kind}:${op.name}`),
        ['follow:live'],
      )
      pushUpdate(42)
      await rest()
      const viewStep = inspector.steps.at(-1)!
      deepStrictEqual(
        viewStep.causes.map((e) => e.kind),
        ['view'],
      )
      // Opening 5 simultaneous live follows under limit=1 (cap 4) still bounds open ops to 4.
      const capInsp = createInspector({ limit: 1 })
      const ch = capInsp.hooks('sys')
      for (let id = 1; id <= 5; id++) {
        ch.log({
          number: id,
          status: 'committed',
          handled: [],
          changed: {},
          sent: [{ kind: 'follow', to: 'feed', name: `v${id}`, id }],
        })
      }
      strictEqual(capInsp.inFlight().length, 4)
      // Closed op awaiting `done` is NOT evicted while ops.size <= limit*4 (exact boundary ops.size === 4).
      const keepClosed = createInspector({ limit: 1 })
      const kch = keepClosed.hooks('sys')
      kch.log({
        number: 1,
        status: 'committed',
        handled: [{ kind: 'ask', ref: 'svc', name: 'NOW', id: 1 }],
        changed: {},
        sent: [{ kind: 'answer', to: 'svc', name: 'NOW', id: 1, outcome: 'ok' }],
      })
      for (let id = 2; id <= 4; id++) {
        kch.log({
          number: id,
          status: 'committed',
          handled: [],
          changed: {},
          sent: [{ kind: 'follow', to: 'feed', name: `v${id}`, id }],
        })
      }
      kch.log({
        number: 5,
        status: 'committed',
        handled: [{ kind: 'done', ref: 'caller', name: 'now', id: 1 }],
        changed: {},
        sent: [],
      })
      deepStrictEqual(
        keepClosed.steps.at(-1)!.causes.map((e) => `${e.kind}#${e.fromStep}`),
        ['done#1'],
      )

      // 2. Pre-step outside unfollow + failing transact (status: 'lost') logs the unfollow and clears inFlight().
      const lostInsp = createInspector()
      let failNext = false
      let depth = 0
      const flaky = system({
        side: 'window',
        ...lostInsp.hooks('flaky'),
        transact: (fn) => {
          depth++
          try {
            const r = fn()
            if (depth === 1 && failNext) throw new Error('disk gone')
            return r
          } finally {
            depth--
          }
        },
      })
      const detach = flaky.attach({ tell: () => {}, ask: () => () => {}, follow: () => ({ stop: () => {} }) })
      const fh = flaky.start(
        'w',
        opsNet<{ data: { n: number } }, { type: 'BUMP' }>()({
          data: { n: 0 },
          follows: (follow) => ({
            live: follow('feed', 'live', { updated: (u) => (u.ok ? { data: { n: u.value } } : undefined) }),
          }),
          on: { BUMP: (_, { data }) => ({ data: { n: data.n + 1 } }) },
        }),
      )
      strictEqual(lostInsp.inFlight().length, 1)
      // Detach outside a step queues say({ kind: 'unfollow' }) into leaving.
      detach()
      failNext = true
      flaky.send(fh, { type: 'BUMP' })
      const lostStep = lostInsp.steps.at(-1)!
      strictEqual(lostStep.log.status, 'lost')
      strictEqual(
        lostStep.log.sent.some((s) => s.kind === 'unfollow'),
        true,
      )
      deepStrictEqual(lostInsp.inFlight(), [])
      // A lost step with un-closed ops clears only the lost system's ops and leaves other systems' ops intact.
      const lostOps = createInspector()
      const deadHooks = lostOps.hooks('dead')
      const aliveHooks = lostOps.hooks('alive')
      deadHooks.log({
        number: 1,
        status: 'committed',
        handled: [],
        changed: {},
        sent: [{ kind: 'follow', to: 'feed', name: 'a', id: 1 }],
      })
      aliveHooks.log({
        number: 1,
        status: 'committed',
        handled: [],
        changed: {},
        sent: [{ kind: 'follow', to: 'feed', name: 'b', id: 1 }],
      })
      deadHooks.log({ number: 2, status: 'lost', handled: [], changed: {}, sent: [] })
      deepStrictEqual(
        lostOps.inFlight().map((op) => `${op.system}:${op.name}`),
        ['alive:b'],
      )
      sys.stop()
    },
  ],
  [
    'buffered progress flushed by handOver during answer points to startedStep, hooks avoids collisions, bind matches exact name, format keeps unlogged defects, and coverage/pendingDefects handle edge cases',
    async () => {
      // 1. Buffered progress flushed during answer still traces back to startedStep (not answer step).
      let flushFrame!: () => void
      const progInsp = createInspector()
      type ProgAsks = { WORK: { args: {}; progress: string; answer: string } }
      const progNet = forNet<{ systems: { svc: { events: never; asks: ProgAsks } }; surfaces: {}; views: {} }>()
      let emitProgress!: (u: string) => void
      let finishAsk!: (v: string) => void
      const sys = system({
        side: 'backend',
        frame: (run) => {
          flushFrame = run
        },
        ...progInsp.hooks('backend'),
      })
      sys.start(
        'svc',
        progNet<{}, never, ProgAsks>()({
          answers: {
            WORK: (_, { progress }) => {
              emitProgress = progress
              return new Promise<string>((r) => {
                finishAsk = r
              })
            },
          },
        }),
      )
      sys.start(
        'caller',
        progNet<{ calls: { work: 'single' } }>()({
          calls: ({ single }) => ({ work: single('svc', 'WORK', { progress: () => {}, done: () => {} }) }),
          run: ({ call }) => {
            call('work')
          },
        }),
      )
      const startedStep = progInsp.steps.find((s) => s.log.handled.some((h) => h.kind === 'ask'))!.log.number
      // Progress is buffered on frame; before frame fires, ask finishes and handOver() flushes progress right after answer.
      emitProgress('chunk')
      finishAsk('done')
      await rest()
      void flushFrame
      const progStep = progInsp.steps.find((s) => s.log.handled.some((h) => h.kind === 'progress'))!
      const answerStep = progInsp.steps.find((s) => s.log.handled.some((h) => h.kind === 'answer'))!
      strictEqual(progStep.causes[0]!.fromStep, startedStep)
      ok(progStep.causes[0]!.fromStep !== answerStep.log.number)
      sys.stop()

      // 2. hooks() avoids name collision when a suffixed name was already hooked, and bind() matches exact systemName first.
      const snapInsp = createInspector({ captureSnapshots: true })
      const hPre = snapInsp.hooks('win (2)')
      const h1 = snapInsp.hooks('win')
      const h2 = snapInsp.hooks('win') // must become 'win (3)', not collide with 'win (2)'
      snapInsp.bind('win', { snapshot: () => ({ who: 'win1' }) })
      snapInsp.bind('win (2)', { snapshot: () => ({ who: 'pre' }) })
      snapInsp.bind('win (3)', { snapshot: () => ({ who: 'win3' }) })
      hPre.log({ number: 1, status: 'committed', handled: [], changed: {}, sent: [] })
      h1.log({ number: 1, status: 'committed', handled: [], changed: {}, sent: [] })
      h2.log({ number: 1, status: 'committed', handled: [], changed: {}, sent: [] })
      deepStrictEqual(
        snapInsp.steps.map((s) => [s.system, s.snapshot]),
        [
          ['win (2)', { who: 'pre' }],
          ['win', { who: 'win1' }],
          ['win (3)', { who: 'win3' }],
        ],
      )

      // 3. format() shows pre-step defects with or without `last > 0` when no steps were evicted (`last: 0` still hides them);
      // once a later step logs, `last` scopes defects to that window. Non-stringifiable defect errors do not crash errorText().
      const fmtInsp = createInspector()
      const fh = fmtInsp.hooks('sys')
      fh.onDefect({ message: 'step 1 threw out', step: 1, error: Object.create(null) })
      strictEqual(fmtInsp.defects[0]!.error, '[object Object]')
      ok(fmtInsp.format({ last: 20 }).includes('step 1 threw out'), fmtInsp.format({ last: 20 }))
      strictEqual(fmtInsp.format({ last: 0 }), '(no steps recorded)')
      fh.log({ number: 2, status: 'committed', handled: [], changed: {}, sent: [] })
      fh.onDefect({
        message: 'after step 2',
        error: {
          toString() {
            throw new Error('no string')
          },
        },
      })
      strictEqual(fmtInsp.defects[1]!.error, '[object Object]')
      fh.onDefect({
        message: 'hostile',
        error: {
          toString() {
            throw new Error('no string')
          },
          get [Symbol.toStringTag]() {
            throw new Error('no tag')
          },
        },
      })
      strictEqual(fmtInsp.defects[2]!.error, '[unprintable error]')
      ok(fmtInsp.format().includes('step 1 threw out'), fmtInsp.format())
      strictEqual(fmtInsp.format({ last: 1 }).includes('step 1 threw out'), false)
      ok(fmtInsp.format({ last: 1 }).includes('after step 2'), fmtInsp.format({ last: 1 }))

      // 4. coverage(): system named 'undefined' doesn't leak currentAt into unrun graphs; resolver fn with own props doesn't throw; plain changed obj ignores prototype keys.
      const covInsp = createInspector({ limit: 1 })
      const uh = covInsp.hooks('undefined')
      uh.log({
        number: 1,
        status: 'committed',
        handled: [{ kind: 'event', ref: 'toString', name: 'GO', at: 'busy' }],
        changed: { a: { fields: [], moved: true, at: 'idle', pending: false, armed: false } },
        sent: [],
      })
      uh.log({
        number: 2,
        status: 'committed',
        handled: [],
        changed: { b: { fields: [], moved: true, at: 'idle', pending: false, armed: false } },
        sent: [],
      })
      const dummyGraph: StateGraph = {
        title: 'a',
        states: ['idle'],
        initials: { '': ['idle'] },
        moves: [],
        stays: [],
        unknown: [],
        answers: [],
        starts: [],
        follows: [],
        loads: [],
        calls: [],
        arms: [],
        unreadArms: [],
        reaches: [],
        findings: [],
        complete: true,
        text: '',
      }
      const cov = covInsp.coverage({ a: dummyGraph })
      strictEqual(cov.length, 1)
      strictEqual('currentAt' in cov[0]!, false)
      const fnWithProps = Object.assign((_ref: string) => undefined, { extraProp: { bogus: true } })
      deepStrictEqual(covInsp.coverage(fnWithProps), [])

      // 5. pendingDefects: outside-step defects (step === undefined) do not evict a pending step defect under limit=1, and per-step pending defects are capped at limit.
      const pdInsp = createInspector({ limit: 1 })
      const pdh = pdInsp.hooks('one')
      pdh.onDefect({ message: 'keep me', step: 2 })
      pdh.onDefect({ message: 'outside defect' })
      pdh.log({ number: 2, status: 'committed', handled: [], changed: {}, sent: [] })
      deepStrictEqual(
        pdInsp.steps[0]!.defects.map((d) => d.message),
        ['keep me'],
      )
      const pdCap = createInspector({ limit: 2 })
      const pdch = pdCap.hooks('one')
      pdch.onDefect({ message: 'd1', step: 1 })
      pdch.onDefect({ message: 'd2', step: 1 })
      pdch.onDefect({ message: 'd3', step: 1 })
      pdch.log({ number: 1, status: 'committed', handled: [], changed: {}, sent: [] })
      deepStrictEqual(
        pdCap.steps[0]!.defects.map((d) => d.message),
        ['d2', 'd3'],
      )
    },
  ],
  [
    "a state's own work in loads and calls is tracked in inFlight, links done to the step that started it, and clears on cancel",
    async () => {
      const inspector = createInspector()
      let finishLoad!: (value: string) => void
      let finishCall!: (value: string) => void
      const loaded = new Promise<string>((resolve) => {
        finishLoad = resolve
      })
      const called = new Promise<string>((resolve) => {
        finishCall = resolve
      })
      let cancelledRun = 0
      const own = desks<
        { data: { loaded: string; saved: string }; calls: { save: 'single'; drop: 'single' } },
        { type: 'SAVE' } | { type: 'DROP_START' } | { type: 'DROP_STOP' } | { type: 'BOTH' }
      >()({
        data: { loaded: '', saved: '' },
        loads: (load) => ({
          fetch: load({
            work: () => loaded,
            done: (o) => (o.ok ? { data: { loaded: o.value } } : undefined),
          }),
        }),
        calls: ({ single }) => ({
          save: single({
            work: () => called,
            done: (o) => (o.ok ? { data: { saved: o.value } } : undefined),
          }),
          drop: single({
            work: (_, { signal }) =>
              new Promise<void>(() => {
                signal.addEventListener('abort', () => {
                  cancelledRun++
                })
              }),
            done: () => undefined,
          }),
        }),
        on: {
          SAVE: (_, { call }) => {
            call('save')
          },
          DROP_START: (_, { call }) => {
            call('drop')
          },
          DROP_STOP: (_, { cancel }) => {
            cancel('drop')
          },
          BOTH: (_, { call, cancel }) => {
            call('drop')
            cancel('drop')
          },
        },
      })
      const sys = system({ side: 'window', ...inspector.hooks('win') })
      const handle = sys.start('own', own)
      // Load's own work is in flight immediately after start commits.
      deepStrictEqual(inspector.inFlight(), [
        { kind: 'work', system: 'win', opId: 1, startedStep: 1, to: 'own', name: 'fetch' },
      ])
      finishLoad('ready')
      await rest()
      deepStrictEqual(inspector.inFlight(), [])
      const loadWhy = inspector.explain('own', { field: 'loaded' })
      deepStrictEqual(
        loadWhy.steps.map((s) => `${s.system}#${s.log.number}`),
        ['win#1', 'win#2'],
      )
      deepStrictEqual(loadWhy.edges, [
        {
          kind: 'done',
          fromSystem: 'win',
          fromStep: 1,
          toSystem: 'win',
          toStep: 2,
          opId: 1,
          ref: 'own',
          name: 'fetch',
        },
      ])

      // Call's own work shows in inFlight, links done back to the call step, and clears when done.
      sys.send(handle, { type: 'SAVE' })
      deepStrictEqual(inspector.inFlight(), [
        { kind: 'work', system: 'win', opId: 2, startedStep: 3, to: 'own', name: 'save' },
      ])
      finishCall('saved')
      await rest()
      deepStrictEqual(inspector.inFlight(), [])
      const saveWhy = inspector.explain('own', { field: 'saved' })
      deepStrictEqual(
        saveWhy.steps.map((s) => `${s.system}#${s.log.number}`),
        ['win#3', 'win#4'],
      )
      deepStrictEqual(saveWhy.edges, [
        { kind: 'done', fromSystem: 'win', fromStep: 3, toSystem: 'win', toStep: 4, opId: 2, ref: 'own', name: 'save' },
      ])

      // Mid-flight cancel logs `cancelled` with the same opId and clears inFlight.
      sys.send(handle, { type: 'DROP_START' })
      deepStrictEqual(inspector.inFlight(), [
        { kind: 'work', system: 'win', opId: 3, startedStep: 5, to: 'own', name: 'drop' },
      ])
      sys.send(handle, { type: 'DROP_STOP' })
      deepStrictEqual(inspector.inFlight(), [])
      strictEqual(cancelledRun, 1)
      deepStrictEqual(inspector.steps.at(-1)!.log.sent, [{ kind: 'cancelled', to: 'own', name: 'drop', id: 3 }])

      // Call + cancel in one step aborts before commit: neither `work` nor `cancelled` is logged, and inFlight stays empty.
      sys.send(handle, { type: 'BOTH' })
      deepStrictEqual(inspector.inFlight(), [])
      deepStrictEqual(inspector.steps.at(-1)!.log.sent, [])

      // Stopping after `fetch` (opId 1) and `save` (opId 2) already reached `done` must NOT log bogus `cancelled` entries.
      sys.stop(handle)
      deepStrictEqual(inspector.steps.at(-1)!.log.sent, [])
      deepStrictEqual(inspector.inFlight(), [])

      // Leaving after own work threw synchronously in commit, before its microtask `done` runs, logs `cancelled` and clears `inFlight()`.
      const syncGap = desks<{ states: { active: {}; left: {} } }, { type: 'LEAVE' }>()({
        initial: 'active',
        states: {
          active: {
            loads: (load) => ({
              syncFail: load({
                work: () => {
                  throw new Error('boom')
                },
                done: () => undefined,
              }),
            }),
            on: { LEAVE: () => ({ at: 'left' }) },
          },
          left: {},
        },
      })
      const syncHandle = sys.start('gapSync', syncGap)
      strictEqual(inspector.inFlight().length, 1)
      sys.send(syncHandle, { type: 'LEAVE' })
      await rest()
      deepStrictEqual(inspector.inFlight(), [])
      deepStrictEqual(
        inspector.steps.at(-1)!.log.sent.map((s) => `${s.kind}:${s.to}:${s.name}`),
        ['cancelled:gapSync:syncFail'],
      )

      // Leaving after own work's promise resolved, before `done` runs, also logs `cancelled` and clears `inFlight()`.
      const fast = Promise.resolve('fast')
      const asyncGap = desks<{ states: { active: {}; left: {} } }, { type: 'LEAVE' }>()({
        initial: 'active',
        states: {
          active: {
            loads: (load) => ({ fastOk: load({ work: () => fast, done: () => undefined }) }),
            on: { LEAVE: () => ({ at: 'left' }) },
          },
          left: {},
        },
      })
      const asyncHandle = sys.start('gapAsync', asyncGap)
      strictEqual(inspector.inFlight().length, 1)
      await fast
      sys.send(asyncHandle, { type: 'LEAVE' })
      await rest()
      deepStrictEqual(inspector.inFlight(), [])
      deepStrictEqual(
        inspector.steps.at(-1)!.log.sent.map((s) => `${s.kind}:${s.to}:${s.name}`),
        ['cancelled:gapAsync:fastOk'],
      )
    },
  ],
  [
    'coverage flags undeclaredMoves for missing moves, wrong trigger, wrong origin, and wrong compound initial',
    () => {
      const inspector = createInspector()
      const hooks = inspector.hooks('one')
      const graph = graphOf({
        states: ['idle', 'a', 'a.x', 'a.y', 'ax', 'd', 'd.zz', 'dx'],
        initials: { '': ['idle', 'ax'], a: ['y'], d: 'any' },
        moves: [
          { from: 'idle', on: 'GO', to: ['a'] },
          { from: 'idle', on: 'DYN', to: ['d'] },
          { from: 'a.y', on: 'BACK', to: ['idle'] },
          { from: 'a', on: 'EXIT', to: ['idle'] },
        ],
        complete: false,
      })
      stepOf(hooks, 1, '', 'idle')
      stepOf(hooks, 2, 'GO', 'a.y')
      stepOf(hooks, 3, 'BACK', 'idle')
      stepOf(hooks, 4, 'GO', 'a.x')
      stepOf(hooks, 5, 'BACK', 'idle')
      stepOf(hooks, 6, 'DYN', 'd.zz')
      stepOf(hooks, 7, '', 'idle')
      stepOf(hooks, 8, 'DYN', 'dx')
      stepOf(hooks, 9, '', 'idle')
      stepOf(hooks, 10, 'MISSING', 'a.y')
      stepOf(hooks, 11, 'EXIT', 'idle')
      stepOf(hooks, 12, '', 'ax')
      stepOf(hooks, 13, 'EXIT', 'idle')

      const [cov] = inspector.coverage({ s: graph })
      deepStrictEqual(cov!.unknownMoves, [])
      deepStrictEqual(
        cov!.declaredMoves.map((m) => m.hit),
        [true, true, true, true],
      )
      deepStrictEqual(cov!.undeclaredMoves, [
        { from: 'idle', on: 'GO', to: 'a.x' },
        { from: 'a.x', on: 'BACK', to: 'idle' },
        { from: 'idle', on: 'DYN', to: 'dx' },
        { from: 'idle', on: 'MISSING', to: 'a.y' },
        { from: 'ax', on: 'EXIT', to: 'idle' },
      ])
    },
  ],
  [
    'coverage separates unknownMoves from undeclaredMoves using graph.unknown',
    () => {
      const inspector = createInspector()
      const hooks = inspector.hooks('one')
      const graph = graphOf({
        states: ['a', 'b', 'c'],
        initials: { '': ['a'] },
        moves: [{ from: 'a', on: 'MIX', to: ['b'] }],
        unknown: [
          { from: 'a', on: 'MIX' },
          { from: 'b', on: 'DYN' },
        ],
        complete: false,
      })
      stepOf(hooks, 1, '', 'a')
      stepOf(hooks, 2, 'MIX', 'b')
      stepOf(hooks, 3, 'DYN', 'c')
      stepOf(hooks, 4, '', 'a')
      stepOf(hooks, 5, 'MIX', 'c')
      stepOf(hooks, 6, '', 'a')
      stepOf(hooks, 7, 'DYN', 'c')
      stepOf(hooks, 8, '', 'a')
      stepOf(hooks, 9, 'MIX', 'b')
      stepOf(hooks, 10, 'OTHER', 'c')

      const [cov] = inspector.coverage({ s: graph })
      deepStrictEqual(cov!.unknownMoves, [
        { from: 'b', on: 'DYN', to: 'c' },
        { from: 'a', on: 'MIX', to: 'c' },
      ])
      deepStrictEqual(cov!.undeclaredMoves, [
        { from: 'a', on: 'DYN', to: 'c' },
        { from: 'b', on: 'OTHER', to: 'c' },
      ])
    },
  ],
  [
    'coverage ignores uncommitted moves and clears lastAt on a lost step',
    () => {
      const inspector = createInspector()
      const hooks = inspector.hooks('one')
      const graph = graphOf({
        states: ['a', 'b'],
        initials: { '': ['a'] },
        moves: [{ from: 'a', on: 'GO', to: ['b'] }],
      })
      stepOf(hooks, 1, '', 'a')
      stepOf(hooks, 2, 'GO', 'b', { status: 'lost' })
      const [afterLost] = inspector.coverage({ s: graph })
      strictEqual('currentAt' in afterLost!, false)
      deepStrictEqual(afterLost!.visitedStates, ['a'])
      deepStrictEqual(afterLost!.observedMoves, [])
      deepStrictEqual(afterLost!.undeclaredMoves, [])

      // Because the lost step cleared `lastAt`, a later committed move without prior state records no bogus `from`.
      stepOf(hooks, 3, 'GO', 'b')
      deepStrictEqual(inspector.coverage({ s: graph })[0]!.observedMoves, [])
    },
  ],
  [
    'coverage matches birth-step root work only against anywhere and never records empty state',
    () => {
      const inspector = createInspector()
      const hooks = inspector.hooks('one')
      stepOf(hooks, 1, '', 'b', { kind: 'result' })
      const check = (from: string, initials: StateGraph['initials']): number =>
        inspector.coverage({
          s: graphOf({ states: ['a', 'b'], initials, moves: [{ from, on: '(its work ends)', to: ['b'] }] }),
        })[0]!.undeclaredMoves.length

      strictEqual(check('anywhere', {}), 0)
      strictEqual(check('a', { '': ['a'] }), 1)
      strictEqual(check('a', { '': ['a.x'] }), 1)
      strictEqual(check('x', { '': 'any' }), 1)
      strictEqual(check('x', {}), 1)
      strictEqual(check('', {}), 1)

      const [visited] = inspector.coverage({
        s: graphOf({ states: ['', 'a', 'b'], moves: [{ from: 'anywhere', on: '(its work ends)', to: ['b'] }] }),
      })
      deepStrictEqual(visited!.visitedStates, ['b'])

      // Synthetic empty `h.at` also never pollutes `visitedStates` with `''`.
      stepOf(hooks, 2, 'END', '', { ref: 'empty' })
      const [emptyVisited] = inspector.coverage({ empty: graphOf({ states: ['', 'a'] }) })
      deepStrictEqual(emptyVisited!.visitedStates, [])
    },
  ],
  [
    'coverage resolves nested and union initials and terminates on self-referential initials',
    () => {
      const inspector = createInspector()
      const hooks = inspector.hooks('one')
      const states = ['s', 'a', 'a.x', 'a.y', 'a.b', 'a.b.c', 'b']
      stepOf(hooks, 1, 's', 'a.b.c', { ref: 'm', kind: 'failure' })
      stepOf(hooks, 2, 's', 'a.y', { ref: 'u', kind: 'result' })

      const deep = inspector.coverage({
        m: graphOf({
          states,
          initials: { '': ['s'], a: ['b'], 'a.b': ['c'] },
          moves: [{ from: 's', on: '(its work fails)', to: ['a'] }],
        }),
      })[0]!
      deepStrictEqual(deep.undeclaredMoves, [])
      deepStrictEqual(deep.visitedStates, ['s', 'a', 'a.b', 'a.b.c'])

      const union = inspector.coverage({
        u: graphOf({
          states,
          initials: { '': ['s'], a: ['x', 'y'] },
          moves: [{ from: 's', on: '(its work ends)', to: ['a'] }],
        }),
      })[0]!
      deepStrictEqual(union.undeclaredMoves, [])

      // Terminates on self-referential `initials` maps without matching unrelated states.
      const cyclic = inspector.coverage({
        m: graphOf({
          states,
          initials: { '': ['s'], a: ['a'], b: ['c'], c: ['b'] },
          moves: [{ from: 's', on: '(its work fails)', to: ['a'] }],
        }),
      })[0]!
      deepStrictEqual(cyclic.undeclaredMoves, [{ from: 's', on: '(its work fails)', to: 'a.b.c' }])
    },
  ],
  [
    'coverage enforces static child initials beneath a dynamic parent initial',
    () => {
      const inspector = createInspector()
      const hooks = inspector.hooks('one')
      stepOf(hooks, 1, 's', 'a.b.y', { ref: 'dy', kind: 'result' })
      stepOf(hooks, 2, 's', 'a.c', { ref: 'dc', kind: 'result' })
      stepOf(hooks, 3, 's', 'a.ok', { ref: 'dok', kind: 'result' })
      stepOf(hooks, 4, 's', 'a.b.x', { ref: 'dx', kind: 'result' })
      stepOf(hooks, 5, 's', 'a.', { ref: 'dempty', kind: 'result' })

      const dynGraph = graphOf({
        states: ['s', 'a', 'a.c', 'a.ok', 'a.b', 'a.b.x', 'a.b.y'],
        initials: { '': ['s'], a: 'any', 'a.b': ['y'] },
        moves: [{ from: 's', on: '(its work ends)', to: ['a'] }],
      })
      const dynCov = Object.fromEntries(
        inspector
          .coverage({ dy: dynGraph, dc: dynGraph, dok: dynGraph, dx: dynGraph, dempty: dynGraph })
          .map((c) => [c.ref, c]),
      )
      deepStrictEqual(dynCov.dy!.undeclaredMoves, [])
      deepStrictEqual(dynCov.dc!.undeclaredMoves, [])
      deepStrictEqual(dynCov.dok!.undeclaredMoves, [])
      deepStrictEqual(dynCov.dx!.undeclaredMoves, [{ from: 's', on: '(its work ends)', to: 'a.b.x' }])
      deepStrictEqual(dynCov.dempty!.undeclaredMoves, [{ from: 's', on: '(its work ends)', to: 'a.' }])
    },
  ],
  [
    'live graph enforcement records defects, emits updates, and invokes onUndeclared on each undeclared move',
    () => {
      const seenViolations: Array<{
        system: string
        step: number
        ref: string
        title: string
        from: string
        on: string
        to: string
        stepsAtCallback: number
      }> = []
      const defectUpdates: string[] = []
      const inspector = createInspector({
        graphs: { mover: moverGraph },
        onUndeclared: (move) => {
          seenViolations.push({ ...move, stepsAtCallback: inspector.steps.length })
        },
      })
      inspector.subscribe((u) => {
        if (u.kind === 'defect') defectUpdates.push(u.defect.message)
      })
      const sys = system({ side: 'backend', ...inspector.hooks('one') })
      const handle = sys.start('mover', mover)
      sys.send(handle, { type: 'TO', at: 'busy' })
      // `moverGraph` declares busy -> idle, not busy -> busy: both repeated moves must be caught.
      sys.send(handle, { type: 'TO', at: 'busy' })
      sys.send(handle, { type: 'TO', at: 'busy' })
      sys.stop()

      deepStrictEqual(seenViolations, [
        {
          system: 'one',
          step: 3,
          ref: 'mover',
          title: 'Mover',
          from: 'busy',
          on: 'TO',
          to: 'busy',
          stepsAtCallback: 3,
        },
        {
          system: 'one',
          step: 4,
          ref: 'mover',
          title: 'Mover',
          from: 'busy',
          on: 'TO',
          to: 'busy',
          stepsAtCallback: 4,
        },
      ])
      strictEqual(inspector.defects.length, 2)
      strictEqual(inspector.defects[0]!.ref, 'mover')
      strictEqual(inspector.defects[0]!.step, 3)
      strictEqual(inspector.defects[0]!.message, 'Undeclared move on mover (Mover): busy -> busy on TO')
      ok(inspector.defects[0]!.seq > inspector.steps[2]!.seq)
      ok(inspector.defects[1]!.seq > inspector.steps[3]!.seq)
      strictEqual(inspector.steps[2]!.defects.length, 1)
      strictEqual(inspector.steps[3]!.defects.length, 1)
      deepStrictEqual(defectUpdates, [
        'Undeclared move on mover (Mover): busy -> busy on TO',
        'Undeclared move on mover (Mover): busy -> busy on TO',
      ])
      deepStrictEqual(
        inspector.whyIgnored('mover').map((e) => [e.kind, e.step, e.seq, e.detail]),
        [
          ['defect', 3, inspector.defects[0]!.seq, 'Undeclared move on mover (Mover): busy -> busy on TO'],
          ['defect', 4, inspector.defects[1]!.seq, 'Undeclared move on mover (Mover): busy -> busy on TO'],
        ],
      )
      ok(inspector.format().includes('⚠ DEFECT (mover): Undeclared move on mover (Mover): busy -> busy on TO'))
      // coverage() defaults to configured graphs and counts only kernel defects (so coverage(other) agrees with coverage()).
      const [cov] = inspector.coverage()
      strictEqual(cov!.defects, 0)
      deepStrictEqual(cov!.undeclaredMoves, [{ from: 'busy', on: 'TO', to: 'busy' }])
      const permissiveMover = graphOf({
        ...moverGraph,
        moves: [
          { from: 'idle', on: 'TO', to: ['idle', 'busy'] },
          { from: 'busy', on: 'TO', to: ['idle', 'busy'] },
        ],
      })
      const [permissiveCov] = inspector.coverage({ mover: permissiveMover })
      strictEqual(permissiveCov!.defects, 0)
      deepStrictEqual(permissiveCov!.undeclaredMoves, [])

      // Kernel defects still count identically in coverage() and coverage(other), while live-enforcement defects do not.
      const kernelHook = inspector.hooks('one-extra')
      stepOf(kernelHook, 1, '', 'idle', { ref: 'mover' })
      stepOf(kernelHook, 2, 'TO', 'busy', { ref: 'mover' })
      stepOf(kernelHook, 3, 'TO', 'busy', { ref: 'mover' })
      kernelHook.onDefect({ message: 'kernel boom', ref: 'mover' })
      const extraDefault = inspector.coverage().find((c) => c.system === 'one-extra')!
      const extraPermissive = inspector.coverage({ mover: permissiveMover }).find((c) => c.system === 'one-extra')!
      strictEqual(extraDefault.defects, 1)
      strictEqual(extraPermissive.defects, 1)
      deepStrictEqual(extraDefault.undeclaredMoves, [{ from: 'busy', on: 'TO', to: 'busy' }])
      deepStrictEqual(extraPermissive.undeclaredMoves, [])

      // clear() resets buffers while keeping live enforcement configured.
      inspector.clear()
      const hooks = inspector.hooks('two')
      stepOf(hooks, 1, '', 'idle', { ref: 'mover' })
      stepOf(hooks, 2, 'TO', 'busy', { ref: 'mover' })
      stepOf(hooks, 3, 'TO', 'busy', { ref: 'mover' })
      strictEqual(seenViolations.length, 4)
      strictEqual(seenViolations[3]!.system, 'two')
      strictEqual(inspector.defects.length, 1)
    },
  ],
  [
    'live enforcement records defects without onUndeclared, propagates throws on direct log, and formats root moves',
    () => {
      // Without onUndeclared, undeclared moves still record defects without throwing.
      const quiet = createInspector({ graphs: { Mover: moverGraph } })
      const qh = quiet.hooks('one')
      stepOf(qh, 1, '', 'idle', { ref: 'Mover' })
      stepOf(qh, 2, 'TO', 'busy', { ref: 'Mover' })
      stepOf(qh, 3, 'TO', 'busy', { ref: 'Mover' })
      strictEqual(quiet.defects.length, 1)
      strictEqual(quiet.defects[0]!.message, 'Undeclared move on Mover (Mover): busy -> busy on TO')

      // Throwing onUndeclared propagates synchronously from hooks.log after the step & defect are recorded.
      const rootGraph = graphOf({
        title: 'Rooted',
        states: ['a', 'b'],
        moves: [{ from: 'a', on: '(its work ends)', to: ['b'] }],
      })
      const failFast = createInspector({
        graphs: { Rooted: rootGraph },
        onUndeclared: (move) => {
          throw new Error(`boom:${move.from || 'root'}->${move.to}`)
        },
      })
      const fh = failFast.hooks('one')
      throws(() => stepOf(fh, 1, '', 'b', { ref: 'Rooted', kind: 'result' }), /boom:root->b/)
      strictEqual(failFast.steps.length, 1)
      strictEqual(failFast.defects[0]!.message, 'Undeclared move on Rooted (Rooted): (root) -> b on (its work ends)')

      // Wired into a real system, the kernel's safely guard isolates a throwing onUndeclared and reports it to onDefect.
      const forwarded: Defect[] = []
      const guarded = createInspector({
        graphs: { mover: moverGraph },
        onUndeclared: () => {
          throw new Error('guard-boom')
        },
      })
      const sys = system({
        side: 'backend',
        ...guarded.hooks('one', { onDefect: (d) => forwarded.push(d) }),
      })
      const h = sys.start('mover', mover)
      sys.send(h, { type: 'TO', at: 'busy' })
      sys.send(h, { type: 'TO', at: 'busy' })
      sys.stop()
      ok(forwarded.some((d) => d.message.includes('guard-boom')))
    },
  ],
  [
    'live graph enforcement skips unknown handlers, compound initials, lost steps, unmatched refs, and unconfigured inspectors',
    () => {
      const violations: unknown[] = []
      const graph = graphOf({
        title: 'Safe',
        states: ['idle', 'work', 'work.a', 'done'],
        initials: { '': ['idle'], work: ['a'] },
        moves: [{ from: 'idle', on: 'START', to: ['work'] }],
        unknown: [{ from: 'work.a', on: 'DYN' }],
      })
      const inspector = createInspector({ graphs: { s: graph }, onUndeclared: (m) => violations.push(m) })
      const hooks = inspector.hooks('one')
      stepOf(hooks, 1, '', 'idle')
      stepOf(hooks, 2, 'START', 'work.a')
      stepOf(hooks, 3, 'DYN', 'done')
      stepOf(hooks, 4, 'ILLEGAL', 'idle', { status: 'lost' })
      stepOf(hooks, 5, '', 'idle', { ref: 'other' })
      stepOf(hooks, 6, 'ANY', 'done', { ref: 'other' })
      deepStrictEqual(violations, [])
      deepStrictEqual(inspector.defects, [])

      // Unconfigured inspector: onUndeclared without graphs is a no-op and coverage() with no args returns [].
      const plainViolations: unknown[] = []
      const plain = createInspector({ onUndeclared: (m) => plainViolations.push(m) })
      const ph = plain.hooks('one')
      stepOf(ph, 1, '', 'idle')
      stepOf(ph, 2, 'GO', 'done')
      deepStrictEqual(plainViolations, [])
      deepStrictEqual(plain.coverage(), [])
    },
  ],
  [
    'graphs Record and resolver function support live enforcement, unrun coverage entries, and coverage overrides',
    () => {
      const uniqueA = graphOf({ title: 'Alpha', states: ['a', 'b'], moves: [{ from: 'a', on: 'GO', to: ['b'] }] })
      const unrunB = graphOf({ title: 'Beta', states: ['x', 'y'], moves: [] })
      const oneGraph = graphOf({ title: 'One', states: ['a', 'b'], moves: [{ from: 'a', on: 'ONE', to: ['b'] }] })
      const twoGraph = graphOf({ title: 'Two', states: ['a', 'b'], moves: [{ from: 'a', on: 'TWO', to: ['b'] }] })

      const seenViolations: string[] = []
      const inspector = createInspector({
        graphs: { Alpha: uniqueA, Beta: unrunB },
        onUndeclared: (m) => seenViolations.push(`${m.ref}:${m.on}`),
      })
      const hooks = inspector.hooks('one')
      stepOf(hooks, 1, '', 'a', { ref: 'Alpha' })
      stepOf(hooks, 2, 'BAD', 'b', { ref: 'Alpha' })
      // Unmatched refs are left unchecked with zero false positives.
      stepOf(hooks, 3, '', 'a', { ref: 'Other' })
      stepOf(hooks, 4, 'FOUR', 'b', { ref: 'Other' })

      deepStrictEqual(seenViolations, ['Alpha:BAD'])
      const defaultCov = inspector.coverage()
      deepStrictEqual(
        defaultCov.map((c) => [c.ref, c.system ?? null, c.unvisitedStates]),
        [
          ['Alpha', 'one', []],
          ['Beta', null, ['x', 'y']],
        ],
      )
      // Explicit argument to coverage() overrides options.graphs.
      const overrideCov = inspector.coverage({ Other: oneGraph })
      deepStrictEqual(
        overrideCov.map((c) => [c.ref, c.undeclaredMoves.length]),
        [['Other', 1]],
      )

      // Resolver function in options.graphs disambiguates same ref across two systems.
      const sysViolations: string[] = []
      const multi = createInspector({
        graphs: (ref, sysName) => (ref === 's' ? (sysName === 'first' ? oneGraph : twoGraph) : undefined),
        onUndeclared: (m) => sysViolations.push(`${m.system}:${m.on}`),
      })
      const h1 = multi.hooks('first')
      const h2 = multi.hooks('second')
      stepOf(h1, 1, '', 'a')
      stepOf(h1, 2, 'ONE', 'b')
      stepOf(h2, 1, '', 'a')
      stepOf(h2, 2, 'ONE', 'b')
      deepStrictEqual(sysViolations, ['second:ONE'])
    },
  ],
  [
    'throwing onUndeclared still reports remaining undeclared moves in the step, runs forward.log, and aggregates all errors',
    () => {
      const seenViolations: string[] = []
      const forwardedSteps: number[] = []
      const strictGraph = graphOf({
        title: 'Strict',
        states: ['a', 'b'],
        moves: [{ from: 'a', on: 'OK', to: ['b'] }],
      })
      const inspector = createInspector({
        graphs: { first: strictGraph, second: strictGraph },
        onUndeclared: (move) => {
          seenViolations.push(`${move.ref}:${move.on}`)
          throw new Error(`boom:${move.ref}`)
        },
      })
      let forwardThrows = false
      const hooks = inspector.hooks('one', {
        log: (step) => {
          forwardedSteps.push(step.number)
          if (forwardThrows) throw new Error('forward-boom')
        },
      })
      stepOf(hooks, 1, '', 'a', { ref: 'first' })
      stepOf(hooks, 2, '', 'a', { ref: 'second' })

      const twoMoveStep: StepLog = {
        number: 3,
        status: 'committed',
        handled: [
          { kind: 'event', ref: 'first', name: 'BAD1', at: 'b' },
          { kind: 'event', ref: 'second', name: 'BAD2', at: 'b' },
        ],
        changed: {
          first: { fields: [], moved: true, at: 'b', pending: false, armed: false },
          second: { fields: [], moved: true, at: 'b', pending: false, armed: false },
        },
        sent: [],
      }
      // First onUndeclared throws, second still runs, forward.log still runs, and all errors are aggregated.
      let caughtTwo: unknown
      try {
        hooks.log(twoMoveStep)
      } catch (err) {
        caughtTwo = err
      }
      ok(caughtTwo instanceof AggregateError)
      strictEqual(caughtTwo.message, 'Multiple inspector callbacks threw')
      deepStrictEqual(
        caughtTwo.errors.map((e: Error) => e.message),
        ['boom:first', 'boom:second'],
      )
      deepStrictEqual(seenViolations, ['first:BAD1', 'second:BAD2'])
      deepStrictEqual(forwardedSteps, [1, 2, 3])

      // When both onUndeclared and forward.log throw, forward.log still runs and all errors are included.
      forwardThrows = true
      let caughtThree: unknown
      try {
        hooks.log({ ...twoMoveStep, number: 4 })
      } catch (err) {
        caughtThree = err
      }
      ok(caughtThree instanceof AggregateError)
      strictEqual(caughtThree.message, 'Multiple inspector callbacks threw')
      deepStrictEqual(
        caughtThree.errors.map((e: Error) => e.message),
        ['boom:first', 'boom:second', 'forward-boom'],
      )
      deepStrictEqual(forwardedSteps, [1, 2, 3, 4])

      // Throwing a falsy error value is preserved and rethrown.
      const falsyInsp = createInspector({
        graphs: { s: strictGraph },
        onUndeclared: () => {
          throw ''
        },
      })
      const fh = falsyInsp.hooks('one')
      stepOf(fh, 1, '', 'a')
      let caught: unknown = Symbol('unthrown')
      try {
        stepOf(fh, 2, 'BAD', 'b')
      } catch (err) {
        caught = err
      }
      strictEqual(caught, '')
    },
  ],
  [
    'graphs Record is snapshotted into a Map so post-construction mutation and prototype keys like toString are safe',
    () => {
      const strictGraph = graphOf({
        title: 'Snap',
        states: ['a', 'b'],
        moves: [{ from: 'a', on: 'OK', to: ['b'] }],
      })
      const record: Record<string, StateGraph> = { kept: strictGraph }
      const violations: string[] = []
      const inspector = createInspector({
        graphs: record,
        onUndeclared: (move) => violations.push(`${move.ref}:${move.on}`),
      })
      // Mutate the caller's record after construction: neither resolve nor coverage() entries may drift.
      delete record.kept
      record.added = strictGraph

      const hooks = inspector.hooks('one')
      stepOf(hooks, 1, '', 'a', { ref: 'toString' })
      stepOf(hooks, 2, 'BAD', 'b', { ref: 'toString' })
      stepOf(hooks, 3, '', 'a', { ref: 'kept' })
      stepOf(hooks, 4, 'BAD', 'b', { ref: 'kept' })
      stepOf(hooks, 5, '', 'a', { ref: 'added' })
      stepOf(hooks, 6, 'BAD', 'b', { ref: 'added' })

      deepStrictEqual(violations, ['kept:BAD'])
      deepStrictEqual(
        inspector.coverage().map((c) => c.ref),
        ['kept'],
      )
    },
  ],
  [
    'surviving child of an outer compound state retains lastAt and is still checked on same-step moves',
    () => {
      type KeeperShape = { states: { a: {}; b: {}; c: {} } }
      const keeper = state<KeeperShape, { type: 'OK' } | { type: 'BAD' }>()({
        initial: 'a',
        states: {
          a: { on: { OK: () => ({ at: 'b' }) } },
          b: { on: { BAD: () => ({ at: 'c' }) } },
          c: {},
        },
      })
      type ParentShape = {
        states: {
          outer: {
            starts: { keeper: typeof keeper }
            states: { s1: {}; s2: {} }
          }
        }
      }
      const parent = state<ParentShape, { type: 'STEP' }>()({
        initial: 'outer',
        states: {
          outer: {
            starts: () => ({ keeper }),
            initial: 's1',
            states: {
              s1: {
                on: {
                  STEP: (_, { child, tell }) => {
                    tell(child('keeper'), { type: 'BAD' })
                    return { at: 'outer.s2' }
                  },
                },
              },
              s2: {},
            },
          },
        },
      })
      const keeperGraph = graphOf({
        title: 'Keeper',
        states: ['a', 'b', 'c'],
        initials: { '': ['a'] },
        moves: [{ from: 'a', on: 'OK', to: ['b'] }],
      })
      const parentGraph = graphOf({
        title: 'Parent',
        states: ['outer', 'outer.s1', 'outer.s2'],
        initials: { '': ['outer'], outer: ['s1'] },
        moves: [{ from: 'outer.s1', on: 'STEP', to: ['outer.s2'] }],
      })

      const violations: string[] = []
      const inspector = createInspector({
        graphs: {
          parent: parentGraph,
          'parent/keeper': keeperGraph,
        },
        onUndeclared: (m) => violations.push(`${m.ref}:${m.from}->${m.to} on ${m.on}`),
      })
      const sys = system({ side: 'backend', ...inspector.hooks('one') })
      const ph = sys.start('parent', parent)
      // Move parent/keeper from a -> b so its lastAt is 'b'.
      sys.send(sys.child(ph, 'keeper'), { type: 'OK' })
      // Moving parent between substates of `outer` (outer.s1 -> outer.s2) keeps parent/keeper alive in the same step.
      sys.send(ph, { type: 'STEP' })
      strictEqual(sys.read(ph).at, 'outer.s2')
      strictEqual(sys.read(sys.child(ph, 'keeper'))?.at, 'c')
      sys.stop()

      deepStrictEqual(violations, ['parent/keeper:b->c on BAD'])
      strictEqual(inspector.defects.length, 1)
      strictEqual(inspector.defects[0]!.ref, 'parent/keeper')
      const byRef = Object.fromEntries(inspector.coverage().map((c) => [c.ref, c]))
      deepStrictEqual(byRef['parent']!.observedMoves, [{ from: 'outer.s1', on: 'STEP', to: 'outer.s2' }])
      deepStrictEqual(byRef['parent']!.undeclaredMoves, [])
      deepStrictEqual(byRef['parent/keeper']!.observedMoves, [
        { from: 'a', on: 'OK', to: 'b' },
        { from: 'b', on: 'BAD', to: 'c' },
      ])
      deepStrictEqual(byRef['parent/keeper']!.undeclaredMoves, [{ from: 'b', on: 'BAD', to: 'c' }])
    },
  ],
  [
    'live enforcement validates valid root, nested, union, dynamic, and empty graph.initials without false positives',
    () => {
      const rootGraph = graphOf({ title: 'Root', states: ['idle', 'active'], initials: { '': ['idle'] } })
      const nestedGraph = graphOf({
        title: 'Nested',
        states: ['outer', 'outer.a', 'outer.b'],
        initials: { '': ['outer'], outer: ['a'] },
      })
      const unionGraph = graphOf({
        title: 'Union',
        states: ['outer', 'outer.a', 'outer.b'],
        initials: { '': ['outer'], outer: ['a', 'b'] },
      })
      const rootUnionGraph = graphOf({
        title: 'RootUnion',
        states: ['a', 'b'],
        initials: { '': ['a', 'b'] },
      })
      const dynGraph = graphOf({
        title: 'Dyn',
        states: ['idle', 'work', 'work.a', 'work.b'],
        initials: { '': 'any', work: ['a'] },
      })
      const emptyInitGraph = graphOf({ title: 'Empty', states: ['a', 'b'], initials: { '': [] } })
      const flatGraph = graphOf({ title: 'Flat', states: [], initials: {} })

      const violations: unknown[] = []
      const inspector = createInspector({
        graphs: {
          root: rootGraph,
          nested: nestedGraph,
          u1: unionGraph,
          u2: unionGraph,
          ru1: rootUnionGraph,
          ru2: rootUnionGraph,
          d1: dynGraph,
          d2: dynGraph,
          empty: emptyInitGraph,
          flat: flatGraph,
          unrun: rootGraph,
        },
        onUndeclared: (m) => violations.push(m),
      })
      const hooks = inspector.hooks('one')
      stepOf(hooks, 1, '', 'idle', { ref: 'root' })
      stepOf(hooks, 2, '', 'outer.a', { ref: 'nested' })
      stepOf(hooks, 3, '', 'outer.a', { ref: 'u1' })
      stepOf(hooks, 4, '', 'outer.b', { ref: 'u2' })
      stepOf(hooks, 5, '', 'a', { ref: 'ru1' })
      stepOf(hooks, 6, '', 'b', { ref: 'ru2' })
      stepOf(hooks, 7, '', 'idle', { ref: 'd1' })
      stepOf(hooks, 8, '', 'work.a', { ref: 'd2' })
      stepOf(hooks, 9, '', 'a', { ref: 'empty' })
      stepOf(hooks, 10, '', '', { ref: 'flat' })

      deepStrictEqual(violations, [])
      deepStrictEqual(inspector.defects, [])
      for (const cov of inspector.coverage()) {
        deepStrictEqual(cov.undeclaredMoves, [])
        deepStrictEqual(cov.observedMoves, [])
      }
    },
  ],
  [
    'live enforcement flags undeclared root, nested, and dynamic-child initial states via defects, subscribe, onUndeclared, and coverage',
    () => {
      const rootGraph = graphOf({ title: 'Root', states: ['idle', 'active'], initials: { '': ['idle'] } })
      const nestedGraph = graphOf({
        title: 'Nested',
        states: ['outer', 'outer.a', 'outer.b'],
        initials: { '': ['outer'], outer: ['a'] },
      })
      const dynGraph = graphOf({
        title: 'Dyn',
        states: ['work', 'work.a', 'work.b'],
        initials: { '': 'any', work: ['a'] },
      })
      const violations: Array<{ ref: string; from: string; on: string; to: string; title: string; step: number }> = []
      const defectEvents: string[] = []
      const inspector = createInspector({
        graphs: { root: rootGraph, nested: nestedGraph, dyn: dynGraph, dynDot: dynGraph },
        onUndeclared: (m) =>
          violations.push({ ref: m.ref, from: m.from, on: m.on, to: m.to, title: m.title, step: m.step }),
      })
      inspector.subscribe((u) => {
        if (u.kind === 'defect') defectEvents.push(u.defect.message)
      })
      const hooks = inspector.hooks('one')
      stepOf(hooks, 1, '', 'active', { ref: 'root' })
      stepOf(hooks, 2, '', 'outer.b', { ref: 'nested' })
      stepOf(hooks, 3, '', 'work.b', { ref: 'dyn' })
      stepOf(hooks, 4, '', '.bad', { ref: 'dynDot' })

      deepStrictEqual(violations, [
        { ref: 'root', from: '', on: '(start)', to: 'active', title: 'Root', step: 1 },
        { ref: 'nested', from: '', on: '(start)', to: 'outer.b', title: 'Nested', step: 2 },
        { ref: 'dyn', from: '', on: '(start)', to: 'work.b', title: 'Dyn', step: 3 },
        { ref: 'dynDot', from: '', on: '(start)', to: '.bad', title: 'Dyn', step: 4 },
      ])
      deepStrictEqual(defectEvents, [
        'Undeclared initial state on root (Root): -> active',
        'Undeclared initial state on nested (Nested): -> outer.b',
        'Undeclared initial state on dyn (Dyn): -> work.b',
        'Undeclared initial state on dynDot (Dyn): -> .bad',
      ])
      deepStrictEqual(
        inspector.defects.map((d) => [d.ref, d.step, d.message]),
        [
          ['root', 1, 'Undeclared initial state on root (Root): -> active'],
          ['nested', 2, 'Undeclared initial state on nested (Nested): -> outer.b'],
          ['dyn', 3, 'Undeclared initial state on dyn (Dyn): -> work.b'],
          ['dynDot', 4, 'Undeclared initial state on dynDot (Dyn): -> .bad'],
        ],
      )
      const byRef = Object.fromEntries(inspector.coverage().map((c) => [c.ref, c]))
      deepStrictEqual(byRef.root!.undeclaredMoves, [{ from: '', on: '(start)', to: 'active' }])
      deepStrictEqual(byRef.root!.observedMoves, [])
      strictEqual(byRef.root!.defects, 0)
      deepStrictEqual(byRef.nested!.undeclaredMoves, [{ from: '', on: '(start)', to: 'outer.b' }])
      deepStrictEqual(byRef.dyn!.undeclaredMoves, [{ from: '', on: '(start)', to: 'work.b' }])
    },
  ],
  [
    'initial placement check runs once per lifetime, skips post-clear handled updates, and checks started children',
    () => {
      const strictGraph = graphOf({
        title: 'Life',
        states: ['idle', 'active'],
        initials: { '': ['idle'] },
        moves: [{ from: 'idle', on: 'GO', to: ['active'] }],
      })
      const violations: string[] = []
      const inspector = createInspector({
        graphs: { s: strictGraph, 'p/child': strictGraph },
        onUndeclared: (m) => violations.push(`${m.ref}:${m.on}:${m.to}`),
      })
      const hooks = inspector.hooks('one')
      // Start validly in 'idle', move to 'active', then emit a data-only change in 'active': must not re-check initial.
      stepOf(hooks, 1, '', 'idle')
      stepOf(hooks, 2, 'GO', 'active')
      hooks.log({
        number: 3,
        status: 'committed',
        handled: [],
        changed: { s: { fields: ['x'], moved: false, at: 'active', pending: false, armed: false } },
        sent: [],
      })
      deepStrictEqual(violations, [])

      // Stop and restart twice at an undeclared initial: live fires twice, coverage deduplicates to once.
      stepOf(hooks, 4, '', '')
      stepOf(hooks, 5, '', 'active')
      stepOf(hooks, 6, '', '')
      stepOf(hooks, 7, '', 'active')
      deepStrictEqual(violations, ['s:(start):active', 's:(start):active'])
      deepStrictEqual(inspector.coverage().find((c) => c.ref === 's')!.undeclaredMoves, [
        { from: '', on: '(start)', to: 'active' },
      ])

      // After clear(), a data-only event handled while already in 'active' is not misclassified as an initial placement.
      inspector.clear()
      violations.length = 0
      hooks.log({
        number: 8,
        status: 'committed',
        handled: [{ kind: 'event', ref: 's', name: 'BUMP' }],
        changed: { s: { fields: ['x'], moved: false, at: 'active', pending: false, armed: false } },
        sent: [],
      })
      deepStrictEqual(violations, [])

      // Real kernel child started via `starts:` is checked on its birth step when its initial disagrees with its graph.
      const child = state<{ states: { idle: {}; active: {} } }>()({
        initial: 'active',
        states: { idle: {}, active: {} },
      })
      const parent = state<{ starts: { child: typeof child } }>()({
        starts: () => ({ child }),
      })
      const sys = system({ side: 'backend', ...inspector.hooks('two') })
      sys.start('p', parent)
      sys.stop()
      deepStrictEqual(violations, ['p/child:(start):active'])
    },
  ],
  [
    'recommended test wiring fails on undeclared moves via throwing onUndeclared and defectGuard subscription',
    () => {
      // 1. Throwing onUndeclared throws synchronously on direct hooks.log and fails defectGuard when wired into system().
      const throwInsp = createInspector({
        graphs: { mover: moverGraph },
        onUndeclared: (m) => {
          throw new Error(`Undeclared move on ${m.ref}: ${m.from} -> ${m.to} on ${m.on}`)
        },
      })
      const dh = throwInsp.hooks('direct')
      stepOf(dh, 1, '', 'idle', { ref: 'mover' })
      stepOf(dh, 2, 'TO', 'busy', { ref: 'mover' })
      throws(() => stepOf(dh, 3, 'TO', 'busy', { ref: 'mover' }), /Undeclared move on mover: busy -> busy on TO/)

      const guardFromThrow = defectGuard()
      const sys1 = system({
        side: 'backend',
        ...throwInsp.hooks('live', { onDefect: guardFromThrow.onDefect }),
      })
      const h1 = sys1.start('mover', mover)
      sys1.send(h1, { type: 'TO', at: 'busy' })
      sys1.send(h1, { type: 'TO', at: 'busy' })
      sys1.stop()
      throws(() => guardFromThrow.assertNone(), /Undeclared move on mover: busy -> busy on TO/)

      // 2. Pairing createInspector({ graphs }) with defectGuard() via inspector.subscribe fails on undeclared moves.
      const guardFromSub = defectGuard()
      const subInsp = createInspector({ graphs: { mover: moverGraph } })
      const defectKinds: string[] = []
      subInsp.subscribe((u) => {
        if (u.kind === 'defect') {
          defectKinds.push(u.defect.message)
          guardFromSub.onDefect(u.defect)
        }
      })
      const sys2 = system({ side: 'backend', ...subInsp.hooks('live') })
      const h2 = sys2.start('mover', mover)
      sys2.send(h2, { type: 'TO', at: 'busy' })
      sys2.send(h2, { type: 'TO', at: 'busy' })
      sys2.stop()
      deepStrictEqual(defectKinds, ['Undeclared move on mover (Mover): busy -> busy on TO'])
      throws(() => guardFromSub.assertNone(), /Undeclared move on mover \(Mover\): busy -> busy on TO/)
    },
  ],
  [
    'live enforcement catches undeclared initial state when step-1 run calls arm()',
    () => {
      const armedWrong = state<{
        arms: { tick: 'single' }
        states: { idle: {}; wrong: {} }
      }>()({
        initial: 'wrong',
        arms: ({ single }) => ({ tick: single({ after: 100 }) }),
        states: {
          idle: {},
          wrong: {
            run: ({ arm }) => {
              arm('tick')
            },
          },
        },
      })
      const graph = graphOf({
        title: 'Armed',
        states: ['idle', 'wrong'],
        initials: { '': ['idle'] },
        arms: [{ name: 'tick', in: '', kind: 'single', after: '100ms', whenArmed: 'restart' }],
        unreadArms: [],
      })
      const violations: Array<{ ref: string; from: string; on: string; to: string }> = []
      const defectEvents: string[] = []
      const inspector = createInspector({
        graphs: { s: graph },
        onUndeclared: (m) => violations.push({ ref: m.ref, from: m.from, on: m.on, to: m.to }),
      })
      inspector.subscribe((u) => {
        if (u.kind === 'defect') defectEvents.push(u.defect.message)
      })
      const sys = system({ side: 'backend', clock: { now: () => 0, after: () => () => {} }, ...inspector.hooks('a') })
      sys.start('s', armedWrong)
      sys.stop()

      deepStrictEqual(violations, [{ ref: 's', from: '', on: '(start)', to: 'wrong' }])
      deepStrictEqual(defectEvents, ['Undeclared initial state on s (Armed): -> wrong'])
      deepStrictEqual(
        inspector.defects.map((d) => d.message),
        ['Undeclared initial state on s (Armed): -> wrong'],
      )
      deepStrictEqual(inspector.coverage()[0]!.undeclaredMoves, [{ from: '', on: '(start)', to: 'wrong' }])
    },
  ],
  [
    'live enforcement catches undeclared initial state on synchronous step-1 move without false positives',
    () => {
      const syncWrong = state<{ states: { idle: {}; wrong: {}; done: {} } }>()({
        initial: 'wrong',
        states: {
          idle: {},
          wrong: { run: () => ({ at: 'done' }) },
          done: {},
        },
      })
      const syncChain = state<{ states: { idle: {}; mid: {}; done: {} } }>()({
        initial: 'idle',
        states: {
          idle: { run: () => ({ at: 'mid' }) },
          mid: { run: () => ({ at: 'done' }) },
          done: {},
        },
      })
      const syncRaise = state<{ internal: { type: 'GO' }; states: { idle: {}; done: {} } }>()({
        initial: 'idle',
        states: {
          idle: {
            run: ({ raise }) => {
              raise({ type: 'GO' })
            },
            internal: { GO: () => ({ at: 'done' }) },
          },
          done: {},
        },
      })
      const wrongGraph = graphOf({
        title: 'SyncWrong',
        states: ['idle', 'wrong', 'done'],
        initials: { '': ['idle'] },
        moves: [{ from: 'anywhere', on: '(its work ends)', to: ['done'] }],
      })
      const chainGraph = graphOf({
        title: 'SyncChain',
        states: ['idle', 'mid', 'done'],
        initials: { '': ['idle'] },
        moves: [
          { from: 'idle', on: '(its work ends)', to: ['mid'] },
          { from: 'mid', on: '(its work ends)', to: ['done'] },
        ],
      })
      const raiseGraph = graphOf({
        title: 'SyncRaise',
        states: ['idle', 'done'],
        initials: { '': ['idle'] },
        moves: [{ from: 'idle', on: 'GO', to: ['done'] }],
      })
      const violations: Array<{ ref: string; from: string; on: string; to: string }> = []
      const defectEvents: string[] = []
      const inspector = createInspector({
        graphs: { wrong: wrongGraph, chain: chainGraph, raised: raiseGraph },
        onUndeclared: (m) => violations.push({ ref: m.ref, from: m.from, on: m.on, to: m.to }),
      })
      inspector.subscribe((u) => {
        if (u.kind === 'defect') defectEvents.push(u.defect.message)
      })
      const sys = system({ side: 'backend', ...inspector.hooks('a') })
      sys.start('wrong', syncWrong)
      sys.start('chain', syncChain)
      sys.start('raised', syncRaise)
      sys.stop()

      deepStrictEqual(violations, [{ ref: 'wrong', from: '', on: '(start)', to: 'wrong' }])
      deepStrictEqual(defectEvents, ['Undeclared initial state on wrong (SyncWrong): -> wrong'])
      const byRef = Object.fromEntries(inspector.coverage().map((c) => [c.ref, c]))
      deepStrictEqual(byRef.wrong!.undeclaredMoves, [{ from: '', on: '(start)', to: 'wrong' }])
      deepStrictEqual(byRef.chain!.undeclaredMoves, [])
      deepStrictEqual(byRef.raised!.undeclaredMoves, [])
    },
  ],
  [
    'clear() preserves running-ref tracking while stop and lost steps reset it',
    () => {
      const box = state<{ data: { n: number }; states: { idle: {}; active: {} } }, { type: 'GO' } | { type: 'BUMP' }>()(
        {
          data: { n: 0 },
          initial: 'idle',
          states: {
            idle: { on: { GO: () => ({ at: 'active' }) } },
            active: { on: { BUMP: (_, { data }) => ({ data: { n: data.n + 1 } }) } },
          },
        },
      )
      const graph = graphOf({
        title: 'Box',
        states: ['idle', 'active'],
        initials: { '': ['idle'] },
        moves: [{ from: 'idle', on: 'GO', to: ['active'] }],
      })
      const violations: string[] = []
      const inspector = createInspector({
        graphs: { s: graph },
        onUndeclared: (m) => violations.push(`${m.system}:${m.ref}:${m.on}:${m.to}`),
      })
      const sys = system({ side: 'backend', ...inspector.hooks('live') })
      const handle = sys.start('s', box)
      sys.send(handle, { type: 'GO' })
      // clear() while running in non-initial 'active' must not flag subsequent data-only updates as births.
      inspector.clear()
      sys.send(handle, { type: 'BUMP' })
      sys.stop()
      deepStrictEqual(violations, [])

      // Stop and restart with moved: false (matching real kernel births) re-runs initial placement check;
      // a lost step resets only the lost system's running refs.
      const ha = inspector.hooks('a')
      const hb = inspector.hooks('b')
      const dataOnly = (hooks: ReturnType<Inspector['hooks']>, number: number, at: string) =>
        hooks.log({
          number,
          status: 'committed',
          handled: [],
          changed: { s: { fields: ['n'], moved: false, at, pending: false, armed: false } },
          sent: [],
        })
      dataOnly(ha, 1, 'idle')
      stepOf(ha, 2, 'GO', 'active')
      dataOnly(hb, 1, 'idle')
      stepOf(hb, 2, 'GO', 'active')
      // Post-clear unhandled data-only change in 'active' produces no false positive.
      inspector.clear()
      dataOnly(ha, 3, 'active')
      deepStrictEqual(violations, [])

      // Stopping 'a/s' and restarting with moved: false catches undeclared initial 'active'.
      dataOnly(ha, 4, '')
      dataOnly(ha, 5, 'active')
      deepStrictEqual(violations, ['a:s:(start):active'])

      // A lost step on 'a' clears 'a\0s' without clearing 'b\0s'.
      violations.length = 0
      ha.log({ number: 6, status: 'lost', handled: [], changed: {}, sent: [] })
      dataOnly(hb, 3, 'active')
      dataOnly(ha, 7, 'active')
      deepStrictEqual(violations, ['a:s:(start):active'])
    },
  ],
  [
    'live enforcement catches undeclared initial state on same-step child restart via starts:',
    () => {
      const childIdle = state<{ states: { idle: {}; wrong: {} } }>()({
        initial: 'idle',
        states: { idle: {}, wrong: {} },
      })
      const childWrong = state<{ states: { idle: {}; wrong: {} } }>()({
        initial: 'wrong',
        states: { idle: {}, wrong: {} },
      })
      const parent = state<
        {
          states: {
            a: { starts: { c: typeof childIdle } }
            b: { starts: { c: typeof childWrong } }
          }
        },
        { type: 'SWAP' }
      >()({
        initial: 'a',
        states: {
          a: {
            starts: () => ({ c: childIdle }),
            on: { SWAP: () => ({ at: 'b' }) },
          },
          b: {
            starts: () => ({ c: childWrong }),
          },
        },
      })
      const childGraph = graphOf({ title: 'Child', states: ['idle', 'wrong'], initials: { '': ['idle'] } })
      const violations: Array<{ ref: string; from: string; on: string; to: string; step: number }> = []
      const defectEvents: string[] = []
      const inspector = createInspector({
        graphs: { 'p/c': childGraph },
        onUndeclared: (m) => violations.push({ ref: m.ref, from: m.from, on: m.on, to: m.to, step: m.step }),
      })
      inspector.subscribe((u) => {
        if (u.kind === 'defect') defectEvents.push(u.defect.message)
      })
      const sys = system({ side: 'backend', ...inspector.hooks('live') })
      const h = sys.start('p', parent)
      deepStrictEqual(violations, [])

      sys.send(h, { type: 'SWAP' })
      sys.stop()

      deepStrictEqual(violations, [{ ref: 'p/c', from: '', on: '(start)', to: 'wrong', step: 2 }])
      deepStrictEqual(defectEvents, ['Undeclared initial state on p/c (Child): -> wrong'])
      deepStrictEqual(inspector.coverage()[0]!.undeclaredMoves, [{ from: '', on: '(start)', to: 'wrong' }])
    },
  ],
  [
    'first move after clear() is enforced and data-only changes after clear() do not false-positive',
    () => {
      const box = state<
        { data: { n: number }; states: { idle: {}; active: {}; bogus: {} } },
        { type: 'GO' } | { type: 'BAD' } | { type: 'BUMP' }
      >()({
        data: { n: 0 },
        initial: 'idle',
        states: {
          idle: { on: { GO: () => ({ at: 'active' }) } },
          active: {
            on: {
              BAD: () => ({ at: 'bogus' }),
              BUMP: (_, { data }) => ({ data: { n: data.n + 1 } }),
            },
          },
          bogus: {},
        },
      })
      const graph = graphOf({
        title: 'Box',
        states: ['idle', 'active', 'bogus'],
        initials: { '': ['idle'] },
        moves: [{ from: 'idle', on: 'GO', to: ['active'] }],
      })
      const violations: Array<{ ref: string; from: string; on: string; to: string }> = []
      const inspector = createInspector({
        graphs: { s: graph, d: graph },
        onUndeclared: (m) => violations.push({ ref: m.ref, from: m.from, on: m.on, to: m.to }),
      })
      const sys = system({ side: 'backend', ...inspector.hooks('live') })
      const hs = sys.start('s', box)
      const hd = sys.start('d', box)
      sys.send(hs, { type: 'GO' })
      sys.send(hd, { type: 'GO' })
      inspector.clear()

      // Immediately after clear(), coverage() reports no visited states and no currentAt.
      for (const cov of inspector.coverage()) {
        deepStrictEqual(cov.visitedStates, [])
        strictEqual('currentAt' in cov, false)
      }

      // Very first move on 's' right after clear() must be checked against its pre-clear 'active' state.
      sys.send(hs, { type: 'BAD' })
      deepStrictEqual(violations, [{ ref: 's', from: 'active', on: 'BAD', to: 'bogus' }])
      deepStrictEqual(
        inspector.defects.map((d) => d.message),
        ['Undeclared move on s (Box): active -> bogus on BAD'],
      )
      const covS = inspector.coverage().find((c) => c.ref === 's')!
      deepStrictEqual(covS.observedMoves, [{ from: 'active', on: 'BAD', to: 'bogus' }])
      deepStrictEqual(covS.undeclaredMoves, [{ from: 'active', on: 'BAD', to: 'bogus' }])

      // Data-only change on 'd' right after clear() must not false-positive as an initial placement.
      sys.send(hd, { type: 'BUMP' })
      strictEqual(violations.length, 1)
      strictEqual(inspector.defects.length, 1)
      sys.stop()
    },
  ],
  [
    'multiple callback throws aggregate into AggregateError while a single throw rethrows unchanged',
    () => {
      const catchError = (fn: () => void): unknown => {
        try {
          fn()
        } catch (error) {
          return error
        }
        return undefined
      }
      const graph = graphOf({
        title: 'Strict',
        states: ['idle', 'active', 'bogus'],
        initials: { '': ['idle'] },
        moves: [{ from: 'idle', on: 'GO', to: ['active'] }],
      })

      // 1. Only onUndeclared throws -> exact error rethrown unchanged.
      const onlyUndeclaredErr = new Error('only-undeclared')
      const insp1 = createInspector({
        graphs: { s: graph },
        onUndeclared: () => {
          throw onlyUndeclaredErr
        },
      })
      const h1 = insp1.hooks('a', { log: () => {} })
      strictEqual(
        catchError(() => stepOf(h1, 1, '', 'bogus')),
        onlyUndeclaredErr,
      )

      // 2. Only forward.log throws -> exact error rethrown unchanged.
      const onlyForwardErr = new Error('only-forward')
      const insp2 = createInspector({ graphs: { s: graph } })
      const h2 = insp2.hooks('a', {
        log: () => {
          throw onlyForwardErr
        },
      })
      strictEqual(
        catchError(() => stepOf(h2, 1, '', 'idle')),
        onlyForwardErr,
      )

      // 3. Both onUndeclared and forward.log throw -> AggregateError containing both errors in order.
      const err1 = new Error('undeclared-boom')
      const err2 = new Error('forward-boom')
      const insp3 = createInspector({
        graphs: { s: graph },
        onUndeclared: () => {
          throw err1
        },
      })
      const h3 = insp3.hooks('a', {
        log: () => {
          throw err2
        },
      })
      const agg1 = catchError(() => stepOf(h3, 1, '', 'bogus'))
      ok(agg1 instanceof AggregateError)
      strictEqual(agg1.message, 'Multiple inspector callbacks threw')
      deepStrictEqual(agg1.errors, [err1, err2])

      // 4. Two undeclared violations in a single step both throw -> AggregateError containing both.
      const errA = new Error('first-violation')
      const errB = new Error('second-violation')
      let count = 0
      const insp4 = createInspector({
        graphs: { a: graph, b: graph },
        onUndeclared: () => {
          throw count++ === 0 ? errA : errB
        },
      })
      const h4 = insp4.hooks('a')
      const agg2 = catchError(() =>
        h4.log({
          number: 1,
          status: 'committed',
          handled: [],
          changed: {
            a: { fields: [], moved: false, at: 'bogus', pending: false, armed: false },
            b: { fields: [], moved: false, at: 'bogus', pending: false, armed: false },
          },
          sent: [],
        }),
      )
      ok(agg2 instanceof AggregateError)
      strictEqual(agg2.message, 'Multiple inspector callbacks threw')
      deepStrictEqual(agg2.errors, [errA, errB])
    },
  ],
  [
    'same-step child restart clears stale descendant lastAt',
    () => {
      type ChildShape = { states: { a: {}; b: {} } }
      type BirthShape = { states: { boot: {}; done: {} } }
      const child = state<ChildShape, { type: 'GO' }>()({
        initial: 'a',
        states: { a: { on: { GO: () => ({ at: 'b' }) } }, b: {} },
      })
      const birth = state<BirthShape>()({
        initial: 'boot',
        states: { boot: { run: () => ({ at: 'done' }) }, done: {} },
      })
      type ParentShape = {
        states: { active: { starts: { child: typeof child; birth: typeof birth } } }
      }
      const parent = state<ParentShape, { type: 'RESET' }>()({
        initial: 'active',
        states: {
          active: {
            starts: () => ({ child, birth }),
            on: {
              RESET: (_, { child: childOf, tell }) => {
                tell(childOf('child'), { type: 'GO' })
                return { at: 'active' }
              },
            },
          },
        },
      })
      const childGraph = graphOf({
        title: 'Child',
        states: ['a', 'b'],
        initials: { '': ['a'] },
        moves: [{ from: 'a', on: 'GO', to: ['b'] }],
      })
      const birthGraph = graphOf({
        title: 'Birth',
        states: ['boot', 'done'],
        initials: { '': ['boot'] },
        moves: [{ from: 'boot', on: '(its work ends)', to: ['done'] }],
      })
      const parentGraph = graphOf({
        title: 'Parent',
        states: ['active'],
        initials: { '': ['active'] },
        moves: [{ from: 'active', on: 'RESET', to: ['active'] }],
      })

      const violations: string[] = []
      const inspector = createInspector({
        graphs: { parent: parentGraph, 'parent/child': childGraph, 'parent/birth': birthGraph },
        onUndeclared: (m) => violations.push(`${m.ref}:${m.from}->${m.to} on ${m.on}`),
      })
      const sys = system({ side: 'backend', ...inspector.hooks('one') })
      const ph = sys.start('parent', parent)
      // Move parent/child from a -> b so its lastAt is 'b', while parent/birth is already in 'done'.
      sys.send(sys.child(ph, 'child'), { type: 'GO' })
      // RESET re-enters active (restarting both children) and tells parent/child GO in the same step.
      sys.send(ph, { type: 'RESET' })
      sys.stop()

      deepStrictEqual(violations, [])
      deepStrictEqual(inspector.defects, [])
      deepStrictEqual(
        inspector.steps[0]!.log.handled.filter((h) => h.kind === 'start'),
        [
          { kind: 'start', ref: 'parent', at: 'active' },
          { kind: 'start', ref: 'parent/child', at: 'a' },
          { kind: 'start', ref: 'parent/birth', at: 'boot' },
        ],
      )
      // Started again once RESET was handled, and before the GO it was told.
      deepStrictEqual(
        inspector.steps[2]!.log.handled.map((h) => ({ kind: h.kind, ref: h.ref, ...(h.at ? { at: h.at } : {}) })),
        [
          { kind: 'event', ref: 'parent', at: 'active' },
          { kind: 'start', ref: 'parent/child', at: 'a' },
          { kind: 'start', ref: 'parent/birth', at: 'boot' },
          { kind: 'result', ref: 'parent/birth', at: 'done' },
          { kind: 'event', ref: 'parent/child', at: 'b' },
        ],
      )
      const byRef = Object.fromEntries(inspector.coverage().map((c) => [c.ref, c]))
      deepStrictEqual(byRef['parent/child']!.observedMoves, [{ from: 'a', on: 'GO', to: 'b' }])
      deepStrictEqual(byRef['parent/birth']!.observedMoves, [{ from: 'boot', on: '(its work ends)', to: 'done' }])
    },
  ],
  [
    'live enforcement catches undeclared initial on same-step child restart with synchronous move',
    () => {
      const okChild = state<{ states: { boot: {}; wrong: {}; done: {} } }>()({
        initial: 'boot',
        states: { boot: { run: () => ({ at: 'done' }) }, wrong: {}, done: {} },
      })
      const badChild = state<{ states: { boot: {}; wrong: {}; done: {} } }>()({
        initial: 'wrong',
        states: { boot: {}, wrong: { run: () => ({ at: 'done' }) }, done: {} },
      })
      const parent = state<
        {
          states: {
            a: { starts: { c: typeof okChild } }
            b: { starts: { c: typeof badChild } }
          }
        },
        { type: 'SWAP' }
      >()({
        initial: 'a',
        states: {
          a: { starts: () => ({ c: okChild }), on: { SWAP: () => ({ at: 'b' }) } },
          b: { starts: () => ({ c: badChild }) },
        },
      })
      const childGraph = graphOf({
        title: 'Child',
        states: ['boot', 'wrong', 'done'],
        initials: { '': ['boot'] },
        moves: [{ from: 'anywhere', on: '(its work ends)', to: ['done'] }],
      })
      const violations: Array<{ ref: string; from: string; on: string; to: string; step: number }> = []
      const inspector = createInspector({
        graphs: { 'p/c': childGraph },
        onUndeclared: (m) => violations.push({ ref: m.ref, from: m.from, on: m.on, to: m.to, step: m.step }),
      })
      const sys = system({ side: 'backend', ...inspector.hooks('live') })
      const h = sys.start('p', parent)
      deepStrictEqual(violations, [])
      sys.send(h, { type: 'SWAP' })
      sys.stop()

      deepStrictEqual(violations, [{ ref: 'p/c', from: '', on: '(start)', to: 'wrong', step: 2 }])
      deepStrictEqual(inspector.coverage()[0]!.undeclaredMoves, [{ from: '', on: '(start)', to: 'wrong' }])
    },
  ],
  [
    'live enforcement catches undeclared initial when child moves before parent restarts it in same step',
    () => {
      const child = state<{ states: { a: {}; b: {}; bad: {} }; reports: { type: 'SWAP' } }, { type: 'GO' }>()({
        initial: 'a',
        states: {
          a: {
            on: {
              GO: (_, { report }) => {
                report({ type: 'SWAP' })
                return { at: 'b' }
              },
            },
          },
          b: {},
          bad: {},
        },
      })
      const badChild = state<{ states: { a: {}; b: {}; bad: {} } }, { type: 'GO' }>()({
        initial: 'bad',
        states: { a: {}, b: {}, bad: {} },
      })
      const parent = state<
        {
          states: {
            first: { starts: { c: typeof child } }
            second: { starts: { c: typeof badChild } }
          }
        },
        { type: 'SWAP' }
      >()({
        initial: 'first',
        states: {
          first: { starts: () => ({ c: child }), on: { SWAP: () => ({ at: 'second' }) } },
          second: { starts: () => ({ c: badChild }) },
        },
      })
      const childGraph = graphOf({
        title: 'Child',
        states: ['a', 'b', 'bad'],
        initials: { '': ['a'] },
        moves: [{ from: 'a', on: 'GO', to: ['b'] }],
      })
      const violations: Array<{ ref: string; from: string; on: string; to: string; step: number }> = []
      const inspector = createInspector({
        graphs: { 'parent/c': childGraph },
        onUndeclared: (m) => violations.push({ ref: m.ref, from: m.from, on: m.on, to: m.to, step: m.step }),
      })
      const sys = system({ side: 'backend', ...inspector.hooks('live') })
      const ph = sys.start('parent', parent)
      deepStrictEqual(violations, [])

      sys.send(sys.child(ph, 'c'), { type: 'GO' })
      sys.stop()

      deepStrictEqual(violations, [{ ref: 'parent/c', from: '', on: '(start)', to: 'bad', step: 2 }])
      deepStrictEqual(
        inspector.defects.map((d) => d.message),
        ['Undeclared initial state on parent/c (Child): -> bad'],
      )
      deepStrictEqual(inspector.coverage()[0]!.undeclaredMoves, [{ from: '', on: '(start)', to: 'bad' }])
    },
  ],
  [
    'live enforcement catches move-before-restart bugs (repros 1A, 1B, 1C) without phantom moves',
    () => {
      // 1A: declared move a -> bad on GO_BAD, then parent restarts child at undeclared 'bad'.
      const child1A = state<{ states: { a: {}; bad: {} }; reports: { type: 'SWAP' } }, { type: 'GO_BAD' }>()({
        initial: 'a',
        states: {
          a: {
            on: {
              GO_BAD: (_, { report }) => {
                report({ type: 'SWAP' })
                return { at: 'bad' }
              },
            },
          },
          bad: {},
        },
      })
      const badInit = state<{ states: { a: {}; bad: {} } }, { type: 'GO_BAD' }>()({
        initial: 'bad',
        states: { a: {}, bad: {} },
      })
      const parent1A = state<
        { states: { first: { starts: { c: typeof child1A } }; second: { starts: { c: typeof badInit } } } },
        { type: 'SWAP' }
      >()({
        initial: 'first',
        states: {
          first: { starts: () => ({ c: child1A }), on: { SWAP: () => ({ at: 'second' }) } },
          second: { starts: () => ({ c: badInit }) },
        },
      })
      const graph1A = graphOf({
        title: 'C1A',
        states: ['a', 'bad'],
        initials: { '': ['a'] },
        moves: [{ from: 'a', on: 'GO_BAD', to: ['bad'] }],
      })
      const v1A: string[] = []
      const insp1A = createInspector({
        graphs: { 'p/c': graph1A },
        onUndeclared: (m) => v1A.push(`${m.from}->${m.to} on ${m.on}`),
      })
      const sys1A = system({ side: 'backend', ...insp1A.hooks('s') })
      const p1A = sys1A.start('p', parent1A)
      sys1A.send(sys1A.child(p1A, 'c'), { type: 'GO_BAD' })
      sys1A.stop()
      deepStrictEqual(v1A, ['->bad on (start)'])
      deepStrictEqual(insp1A.coverage()[0]!.undeclaredMoves, [{ from: '', on: '(start)', to: 'bad' }])

      // 1B: undeclared move a -> bad on EVIL, then parent restarts child at valid 'a'.
      const child1B = state<{ states: { a: {}; bad: {} }; reports: { type: 'RESET' } }, { type: 'EVIL' }>()({
        initial: 'a',
        states: {
          a: {
            on: {
              EVIL: (_, { report }) => {
                report({ type: 'RESET' })
                return { at: 'bad' }
              },
            },
          },
          bad: {},
        },
      })
      const parent1B = state<{ states: { active: { starts: { c: typeof child1B } } } }, { type: 'RESET' }>()({
        initial: 'active',
        states: { active: { starts: () => ({ c: child1B }), on: { RESET: () => ({ at: 'active' }) } } },
      })
      const graph1B = graphOf({ title: 'C1B', states: ['a', 'bad'], initials: { '': ['a'] } })
      const v1B: string[] = []
      const insp1B = createInspector({
        graphs: { 'p/c': graph1B },
        onUndeclared: (m) => v1B.push(`${m.from}->${m.to} on ${m.on}`),
      })
      const sys1B = system({ side: 'backend', ...insp1B.hooks('s') })
      const p1B = sys1B.start('p', parent1B)
      sys1B.send(sys1B.child(p1B, 'c'), { type: 'EVIL' })
      sys1B.stop()
      deepStrictEqual(v1B, ['a->bad on EVIL'])
      deepStrictEqual(insp1B.coverage()[0]!.undeclaredMoves, [{ from: 'a', on: 'EVIL', to: 'bad' }])

      // 1C: a -> b on GO, then parent restarts child at undeclared 'x' whose sync run moves x -> a (no phantom b -> a).
      const child1C = state<{ states: { a: {}; b: {}; x: {} }; reports: { type: 'SWAP' } }, { type: 'GO' }>()({
        initial: 'a',
        states: {
          a: {
            on: {
              GO: (_, { report }) => {
                report({ type: 'SWAP' })
                return { at: 'b' }
              },
            },
          },
          b: {},
          x: {},
        },
      })
      const syncX = state<{ states: { a: {}; b: {}; x: {} } }, { type: 'GO' }>()({
        initial: 'x',
        states: { a: {}, b: {}, x: { run: () => ({ at: 'a' }) } },
      })
      const parent1C = state<
        { states: { first: { starts: { c: typeof child1C } }; second: { starts: { c: typeof syncX } } } },
        { type: 'SWAP' }
      >()({
        initial: 'first',
        states: {
          first: { starts: () => ({ c: child1C }), on: { SWAP: () => ({ at: 'second' }) } },
          second: { starts: () => ({ c: syncX }) },
        },
      })
      const graph1C = graphOf({
        title: 'C1C',
        states: ['a', 'b', 'x'],
        initials: { '': ['a'] },
        moves: [
          { from: 'a', on: 'GO', to: ['b'] },
          { from: 'x', on: '(its work ends)', to: ['a'] },
        ],
      })
      const v1C: string[] = []
      const insp1C = createInspector({
        graphs: { 'p/c': graph1C },
        onUndeclared: (m) => v1C.push(`${m.from}->${m.to} on ${m.on}`),
      })
      const sys1C = system({ side: 'backend', ...insp1C.hooks('s') })
      const p1C = sys1C.start('p', parent1C)
      sys1C.send(sys1C.child(p1C, 'c'), { type: 'GO' })
      sys1C.stop()
      deepStrictEqual(v1C, ['->x on (start)'])
      deepStrictEqual(insp1C.coverage()[0]!.observedMoves, [
        { from: 'a', on: 'GO', to: 'b' },
        { from: 'x', on: '(its work ends)', to: 'a' },
      ])
      deepStrictEqual(insp1C.coverage()[0]!.undeclaredMoves, [{ from: '', on: '(start)', to: 'x' }])
    },
  ],
  [
    'live enforcement catches step-1 birth and restart event moves (repros 2A, 2B, 2C)',
    () => {
      // 2A: root starts at undeclared 'bad' and sync run raises JUMP moving bad -> a in step 1.
      const root2A = state<{ internal: { type: 'JUMP' }; states: { a: {}; bad: {} } }>()({
        initial: 'bad',
        states: {
          a: {},
          bad: {
            run: ({ raise }) => {
              raise({ type: 'JUMP' })
            },
            internal: { JUMP: () => ({ at: 'a' }) },
          },
        },
      })
      const graph2A = graphOf({ title: 'R2A', states: ['a', 'bad'], initials: { '': ['a'] } })
      const v2A: string[] = []
      const insp2A = createInspector({
        graphs: { s: graph2A },
        onUndeclared: (m) => v2A.push(`${m.from}->${m.to} on ${m.on}`),
      })
      const sys2A = system({ side: 'backend', ...insp2A.hooks('s') })
      sys2A.start('s', root2A)
      sys2A.stop()
      deepStrictEqual(v2A, ['->bad on (start)', 'bad->a on JUMP'])
      deepStrictEqual(insp2A.coverage()[0]!.undeclaredMoves, [
        { from: '', on: '(start)', to: 'bad' },
        { from: 'bad', on: 'JUMP', to: 'a' },
      ])

      // 2B & 2C: brand-new AND restarted child starts at undeclared 'bad', parent immediately tells GO moving bad -> a.
      const okChild = state<{ states: { a: {}; bad: {} } }, { type: 'GO' }>()({
        initial: 'a',
        states: { a: {}, bad: {} },
      })
      const badChild = state<{ states: { a: {}; bad: {} } }, { type: 'GO' }>()({
        initial: 'bad',
        states: { a: {}, bad: { on: { GO: () => ({ at: 'a' }) } } },
      })
      const parent2BC = state<
        {
          states: {
            idle: {}
            fresh: { starts: { c: typeof badChild } }
            good: { starts: { c: typeof okChild } }
          }
        },
        { type: 'START_FRESH' } | { type: 'START_GOOD' }
      >()({
        initial: 'idle',
        states: {
          idle: {
            on: {
              START_FRESH: () => ({ at: 'fresh' }),
              START_GOOD: () => ({ at: 'good' }),
            },
          },
          fresh: {
            starts: () => ({ c: badChild }),
            run: ({ child, tell }) => {
              tell(child('c'), { type: 'GO' })
            },
          },
          good: {
            starts: () => ({ c: okChild }),
            on: {
              START_FRESH: () => ({ at: 'fresh' }),
            },
          },
        },
      })
      const graph2BC = graphOf({ title: 'C2BC', states: ['a', 'bad'], initials: { '': ['a'] } })

      // 2B: brand-new child (never ran before).
      const v2B: string[] = []
      const insp2B = createInspector({
        graphs: { 'p/c': graph2BC },
        onUndeclared: (m) => v2B.push(`${m.from}->${m.to} on ${m.on}`),
      })
      const sys2B = system({ side: 'backend', ...insp2B.hooks('s') })
      const p2B = sys2B.start('p', parent2BC)
      sys2B.send(p2B, { type: 'START_FRESH' })
      sys2B.stop()
      deepStrictEqual(v2B, ['->bad on (start)', 'bad->a on GO'])
      deepStrictEqual(insp2B.coverage()[0]!.undeclaredMoves, [
        { from: '', on: '(start)', to: 'bad' },
        { from: 'bad', on: 'GO', to: 'a' },
      ])

      // 2C: restarted child (previously running in valid 'a').
      const v2C: string[] = []
      const insp2C = createInspector({
        graphs: { 'p/c': graph2BC },
        onUndeclared: (m) => v2C.push(`${m.from}->${m.to} on ${m.on}`),
      })
      const sys2C = system({ side: 'backend', ...insp2C.hooks('s') })
      const p2C = sys2C.start('p', parent2BC)
      sys2C.send(p2C, { type: 'START_GOOD' })
      deepStrictEqual(v2C, [])
      sys2C.send(p2C, { type: 'START_FRESH' })
      sys2C.stop()
      deepStrictEqual(v2C, ['->bad on (start)', 'bad->a on GO'])
      deepStrictEqual(insp2C.coverage()[0]!.undeclaredMoves, [
        { from: '', on: '(start)', to: 'bad' },
        { from: 'bad', on: 'GO', to: 'a' },
      ])
    },
  ],
  [
    'surviving child is not re-checked as initial while multi-start and same-step stop check every initial and visit it',
    () => {
      // Surviving child on shared parent state is never falsely re-checked when parent transitions.
      const kid = state<{ states: { a: {}; b: {} } }, { type: 'GO' }>()({
        initial: 'a',
        states: { a: { on: { GO: () => ({ at: 'b' }) } }, b: {} },
      })
      const host = state<{ starts: { kid: typeof kid }; states: { p1: {}; p2: {} } }, { type: 'NEXT' }>()({
        initial: 'p1',
        starts: () => ({ kid }),
        states: { p1: { on: { NEXT: () => ({ at: 'p2' }) } }, p2: {} },
      })
      const kidGraph = graphOf({
        title: 'Kid',
        states: ['a', 'b'],
        initials: { '': ['a'] },
        moves: [{ from: 'a', on: 'GO', to: ['b'] }],
      })
      const survViolations: string[] = []
      const survInsp = createInspector({
        graphs: { 'h/kid': kidGraph },
        onUndeclared: (m) => survViolations.push(`${m.from}->${m.to} on ${m.on}`),
      })
      const survSys = system({ side: 'backend', ...survInsp.hooks('s') })
      const hh = survSys.start('h', host)
      survSys.send(survSys.child(hh, 'kid'), { type: 'GO' })
      survSys.send(hh, { type: 'NEXT' })
      survSys.stop()
      deepStrictEqual(survViolations, [])

      // Multi-start + same-step stop: parent starts child at 'bad1', child reports NEXT restarting at 'bad2', then reports DONE stopping it in same step.
      const c1 = state<{ states: { a: {}; bad1: {}; bad2: {} }; reports: { type: 'NEXT' } }>()({
        initial: 'bad1',
        states: {
          a: {},
          bad1: {
            run: ({ report }) => {
              report({ type: 'NEXT' })
            },
          },
          bad2: {},
        },
      })
      const c2 = state<{ states: { a: {}; bad1: {}; bad2: {} }; reports: { type: 'DONE' } }>()({
        initial: 'bad2',
        states: {
          a: {},
          bad1: {},
          bad2: {
            run: ({ report }) => {
              report({ type: 'DONE' })
            },
          },
        },
      })
      const multi = state<
        {
          states: {
            s1: { starts: { c: typeof c1 } }
            s2: { starts: { c: typeof c2 } }
            done: {}
          }
        },
        { type: 'NEXT' } | { type: 'DONE' }
      >()({
        initial: 's1',
        states: {
          s1: { starts: () => ({ c: c1 }), on: { NEXT: () => ({ at: 's2' }) } },
          s2: { starts: () => ({ c: c2 }), on: { DONE: () => ({ at: 'done' }) } },
          done: {},
        },
      })
      const multiGraph = graphOf({ title: 'Multi', states: ['a', 'bad1', 'bad2'], initials: { '': ['a'] } })
      const multiViolations: string[] = []
      const multiInsp = createInspector({
        graphs: { 'm/c': multiGraph },
        onUndeclared: (m) => multiViolations.push(`${m.from}->${m.to} on ${m.on}`),
      })
      const multiSys = system({ side: 'backend', ...multiInsp.hooks('s') })
      multiSys.start('m', multi)
      multiSys.stop()
      // Started at bad1, and at bad2 once the NEXT it reported from there was handled.
      deepStrictEqual(
        multiInsp.steps[0]!.log.handled.filter((h) => h.ref === 'm/c' && h.kind === 'start'),
        [
          { kind: 'start', ref: 'm/c', at: 'bad1' },
          { kind: 'start', ref: 'm/c', at: 'bad2' },
        ],
      )
      deepStrictEqual(multiViolations, ['->bad1 on (start)', '->bad2 on (start)'])
      deepStrictEqual(multiInsp.coverage()[0]!.visitedStates, ['bad1', 'bad2'])
      deepStrictEqual(multiInsp.coverage()[0]!.undeclaredMoves, [
        { from: '', on: '(start)', to: 'bad1' },
        { from: '', on: '(start)', to: 'bad2' },
      ])
    },
  ],
  [
    'createInspector and coverage reject array graphs at runtime with TypeError',
    () => {
      const expected = { name: 'TypeError', message: /Record<string, StateGraph>|not an array/ }
      throws(() => createInspector({ graphs: [moverGraph] as never }), expected)
      const inspector = createInspector()
      throws(() => inspector.coverage([moverGraph] as never), expected)
    },
  ],
  [
    'live graph enforcement validates data-dependent initial(data) choices against graph.initials',
    () => {
      const dynamic = state<{
        data: { mode: 'a' | 'b' }
        states: { outer: { states: { a: {}; b: {} } } }
      }>()({
        data: { mode: given },
        initial: 'outer',
        states: {
          outer: {
            initial: (data) => data.mode,
            states: { a: {}, b: {} },
          },
        },
      })

      // Graph only declares outer -> a, so initial(data) picking 'b' (entering 'outer.b') is flagged as undeclared.
      const narrowGraph = graphOf({
        title: 'DynamicInit',
        states: ['outer', 'outer.a', 'outer.b'],
        initials: { '': ['outer'], outer: ['a'] },
      })
      const undeclared: Array<{ from: string; on: string; to: string }> = []
      const narrowInsp = createInspector({
        graphs: { target: narrowGraph },
        onUndeclared: (m) => undeclared.push({ from: m.from, on: m.on, to: m.to }),
      })
      const narrowSys = system({ side: 'backend', ...narrowInsp.hooks('s') })
      narrowSys.start('target', dynamic, { mode: 'b' })
      narrowSys.stop()
      deepStrictEqual(undeclared, [{ from: '', on: '(start)', to: 'outer.b' }])
      strictEqual(narrowInsp.defects.length, 1)
      strictEqual(narrowInsp.defects[0]!.ref, 'target')
      ok(narrowInsp.defects[0]!.message.includes('Undeclared initial state on target (DynamicInit): -> outer.b'))
      deepStrictEqual(narrowInsp.coverage()[0]!.undeclaredMoves, [{ from: '', on: '(start)', to: 'outer.b' }])

      // Graph declares both outer -> a and outer -> b, so picking either 'b' or 'a' reports zero undeclared moves or defects.
      const fullGraph = graphOf({
        title: 'DynamicInit',
        states: ['outer', 'outer.a', 'outer.b'],
        initials: { '': ['outer'], outer: ['a', 'b'] },
      })
      const allowedViolations: string[] = []
      const fullInsp = createInspector({
        graphs: { target: fullGraph },
        onUndeclared: (m) => allowedViolations.push(`${m.from}->${m.to} on ${m.on}`),
      })
      const fullSys = system({ side: 'backend', ...fullInsp.hooks('s') })
      const first = fullSys.start('target', dynamic, { mode: 'b' })
      fullSys.stop(first)
      fullSys.start('target', dynamic, { mode: 'a' })
      fullSys.stop()
      deepStrictEqual(allowedViolations, [])
      deepStrictEqual(fullInsp.defects, [])
      deepStrictEqual(fullInsp.coverage()[0]!.undeclaredMoves, [])
      deepStrictEqual(fullInsp.coverage()[0]!.visitedStates, ['outer', 'outer.a', 'outer.b'])
    },
  ],
])
