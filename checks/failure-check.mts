// What happens when code that is not the kernel's throws. A state's work that fails goes where the state says. A
// handler that throws changes nothing. And none of it stops the kernel, which goes on taking what comes next.
//
//   npx vitest run failure
import { deepStrictEqual, ok, strictEqual, throws } from 'node:assert'
import { connect, reached, rest, run, system } from './checks.mts'
import { system as unlimited } from '../src/index.ts'
import { given, forNet, type Defect, type Each, type StepLog } from '../src/index.ts'
import { nextTurn } from '../src/turn.ts'

type SlowAsks = { WAIT: { args: { turns: number }; answer: string }; BREAK: { args: {}; answer: string } }
type App = {
  systems: { slow: { events: never; asks: SlowAsks } }
  surfaces: {}
  views: { threads: { detail: { args: { id: string }; result: string } } }
}
export const state = forNet<App>()

const turns = (count: number): Promise<void> =>
  new Promise((resolve) => {
    let left = count
    const tick = (): void => {
      if (left-- <= 0) resolve()
      else nextTurn(tick)
    }
    tick()
  })

/** Called when the backend begins to answer WAIT. */
let began = (): void => {}
/** The backend beginning to answer WAIT: from then, whoever asked it is mid-ask. */
const waitBegins = (): Promise<void> =>
  reached(
    new Promise<void>((resolve) => {
      began = resolve
    }),
  )
const slow = state<{}, never, SlowAsks>()({
  answers: {
    WAIT: async ({ turns: count }) => {
      began()
      await turns(count)
      return 'done'
    },
    BREAK: async () => {
      await turns(2)
      throw new Error('the answer broke')
    },
  },
})

type How = 'later' | 'at once' | 'while asking' | 'in failed too' | 'not at all'
export type PanelEvent =
  | { type: 'START'; how: How }
  | { type: 'SET_UP' }
  | { type: 'LEAVE' }
  | { type: 'COUNT' }
  | { type: 'BREAK' }
  | { type: 'SPIN' }
export type Panel = {
  data: { count: number; problem: string | null }
  states: {
    idle: {}
    working: { data: { how: How } }
    /** Its work only sets things up, and so it need not say where it goes. */
    ready: {}
  }
}

const panel = (released: string[]) =>
  state<Panel, PanelEvent>()({
    data: { count: 0, problem: null },
    initial: 'idle',
    on: {
      START: ({ how }) => ({ at: 'working', data: { how, problem: null } }),
      SET_UP: () => ({ at: 'ready' }),
      LEAVE: () => ({ at: 'idle' }),
      COUNT: (_, { data }) => ({ data: { count: data.count + 1 } }),
      // Tells itself to count, and then throws: it is not made, so it has told itself nothing.
      BREAK: (_, { raise }) => {
        raise({ type: 'COUNT' })
        throw new Error('the handler broke')
      },
      // Counts, and tells itself to do it again, without end.
      SPIN: (_, { data, raise }) => {
        raise({ type: 'SPIN' })
        return { data: { count: data.count + 1 } }
      },
    },
    states: {
      idle: {},
      working: {
        data: { how: given },
        run({ data, ask, onExit }) {
          onExit(() => {
            released.push('first')
          })
          onExit(() => {
            throw new Error('the release broke')
          })
          onExit(() => {
            released.push('last')
          })
          if (data.how === 'at once') throw new Error('broke at once')
          return (async () => {
            if (data.how === 'while asking') await ask('slow', 'WAIT', { turns: 30 })
            await turns(4)
            if (data.how !== 'not at all') throw new Error(`broke ${data.how}`)
            return { at: 'idle' as const }
          })()
        },
        failed: (error, { data }) => {
          if (data.how === 'in failed too') throw new Error('failed broke as well')
          return { at: 'idle', data: { problem: error instanceof Error ? error.message : String(error) } }
        },
      },
      ready: {
        run() {
          throw new Error('could not set up')
        },
      },
    },
  })

const wired = () => {
  const released: string[] = []
  const traced: string[] = []
  const backendTraced: string[] = []
  const backend = system({
    side: 'backend',
    trace: (line) => {
      if (/failed|DEFECT/.test(line)) backendTraced.push(line)
    },
  })
  const theSlow = backend.start('slow', slow)
  const window = system({
    side: 'window',
    trace: (line) => {
      if (/failed|DEFECT/.test(line)) traced.push(line)
    },
  })
  connect(window, backend)
  const handle = window.start('panel', panel(released))
  const value = () => window.read(handle)
  return {
    released,
    traced,
    backendTraced,
    askBreak: () => backend.ask(theSlow, 'BREAK', {}),
    send: (event: PanelEvent): void => window.send(handle, event),
    at: (): string => value().at,
    problem: (): string | null => value().data.problem,
    count: (): number => value().data.count,
    stop: (): void => {
      window.stop()
      backend.stop()
    },
  }
}

// ── a state whose declarations throw until it has an id ─────────────────────────────────────────────────────────────

const helper = state<{ data: { title: string } }, never>()({ data: { title: given } })
type Odd = {
  data: { count: number; id: string | null; waited: string | null }
  starts: { helper: typeof helper }
  calls: { save: 'single' }
}
type OddEvent = { type: 'THROWS_A_STRING' } | { type: 'SET'; id: string } | { type: 'SAVE' }
type OddAsks = { THROWS: { args: {}; answer: string } }
const noId = (id: string | null): string => {
  if (id === null) throw new Error('no id yet')
  return id
}
const oddState = state<Odd, OddEvent, OddAsks>()({
  data: { count: 0, id: null, waited: null },
  starts: (start) => ({
    helper: start(helper, {
      given: () => {
        throw new Error('no title yet')
      },
    }),
  }),
  follows: (follow) => ({
    detail: follow('threads', 'detail', { from: ['id'], args: ({ id }) => ({ id: noId(id) }), updated: () => {} }),
  }),
  loads: (load) => ({
    wait: load('slow', 'WAIT', {
      from: ['id'],
      args: ({ id }) => ({ turns: noId(id).length }),
      done: (outcome) => ({ data: { waited: outcome.ok ? outcome.value : null } }),
    }),
  }),
  calls: ({ single }) => ({
    save: single('slow', 'WAIT', { args: (data) => ({ turns: noId(data.id).length }), done: () => {} }),
  }),
  on: {
    THROWS_A_STRING: () => ({
      data: (d) => {
        d.count++
        throw 'not an error'
      },
    }),
    SET: ({ id }) => ({ data: { id } }),
    SAVE: (_, { call }) => {
      call('save')
    },
  },
  answers: {
    THROWS: () => {
      throw 'not an error'
    },
  },
})
const brokenAtOnce = state<{ data: { n: number } }, never>()({
  data: { n: 0 },
  run() {
    throw new Error('could not start')
  },
})

const odd = () => {
  const defects: string[] = []
  const followed: object[] = []
  const sys = system({
    side: 'backend',
    views: (_, __, args) => {
      followed.push(args)
      return () => {}
    },
    trace: (line) => {
      if (line.startsWith('DEFECT')) defects.push(line)
    },
  })
  sys.start('slow', slow)
  const handle = sys.start('odd', oddState)
  return {
    sys,
    handle,
    defects,
    followed,
    send: (event: OddEvent): void => sys.send(handle, event),
    now: () => sys.read(handle),
  }
}

const checks: Array<[string, () => Promise<void>]> = [
  [
    'work that fails later goes where the state says, with what it threw',
    async () => {
      const it = wired()
      it.send({ type: 'START', how: 'later' })
      strictEqual(it.at(), 'working')
      await rest()
      strictEqual(it.at(), 'idle')
      strictEqual(it.problem(), 'broke later')
      it.stop()
    },
  ],
  [
    'work that fails at once goes there too, in the step that entered it',
    async () => {
      const it = wired()
      it.send({ type: 'START', how: 'at once' })
      strictEqual(it.at(), 'idle')
      strictEqual(it.problem(), 'broke at once')
      it.stop()
    },
  ],
  [
    'work that succeeds never reaches `failed`',
    async () => {
      const it = wired()
      it.send({ type: 'START', how: 'not at all' })
      await rest()
      strictEqual(it.at(), 'idle')
      strictEqual(it.problem(), null)
      deepStrictEqual(
        it.traced.filter((line) => !line.includes('release')),
        [],
      )
      it.stop()
    },
  ],
  [
    'a state left while it was asking has not failed: `failed` is not called',
    async () => {
      const it = wired()
      const midAsk = waitBegins()
      it.send({ type: 'START', how: 'while asking' })
      await midAsk
      it.send({ type: 'LEAVE' })
      await rest()
      strictEqual(it.at(), 'idle')
      strictEqual(it.problem(), null)
      deepStrictEqual(
        it.traced.filter((line) => line.includes('failed')),
        [],
      )
      it.stop()
    },
  ],
  [
    'work that fails after its state was left changes nothing, and is reported',
    async () => {
      const it = wired()
      it.send({ type: 'START', how: 'later' })
      it.send({ type: 'LEAVE' })
      await rest()
      strictEqual(it.problem(), null)
      ok(it.traced.some((line) => line.includes('failed after it was left: broke later')))
      it.stop()
    },
  ],
  [
    'a handler that throws changes nothing, and the next event is handled',
    async () => {
      const it = wired()
      it.send({ type: 'COUNT' })
      it.send({ type: 'BREAK' })
      strictEqual(it.at(), 'idle')
      ok(it.traced.some((line) => line.includes('threw handling BREAK')))
      it.send({ type: 'COUNT' })
      // Two counts of its own. The one the broken handler raised before it threw was never sent.
      strictEqual(it.count(), 2)
      it.stop()
    },
  ],
  [
    'a `failed` that throws is reported, and the state takes events as before',
    async () => {
      const it = wired()
      it.send({ type: 'START', how: 'in failed too' })
      await rest()
      strictEqual(it.at(), 'working')
      ok(it.traced.some((line) => line.includes('failed threw: failed broke as well')))
      it.send({ type: 'LEAVE' })
      strictEqual(it.at(), 'idle')
      it.stop()
    },
  ],
  [
    'work that only sets up may say nowhere to go: what it throws is reported and the state stays',
    async () => {
      const it = wired()
      it.send({ type: 'SET_UP' })
      strictEqual(it.at(), 'ready')
      ok(it.traced.some((line) => line.includes('panel in ready failed: could not set up')))
      it.send({ type: 'LEAVE' })
      strictEqual(it.at(), 'idle')
      it.stop()
    },
  ],
  [
    'an ask whose handler throws is answered `failed`, and where it threw is reported there',
    async () => {
      const it = wired()
      const outcome = await it.askBreak()
      deepStrictEqual(outcome, { ok: false, failure: { kind: 'failed', message: 'the answer broke' } })
      deepStrictEqual(it.backendTraced, ['slow failed answering BREAK: the answer broke'])
      it.stop()
    },
  ],
  [
    'a state that tells itself without end is halted and reported, and takes events afterwards',
    async () => {
      const it = wired()
      it.send({ type: 'SPIN' })
      ok(it.traced.some((line) => line.includes('a step was halted after 10000 things, at panel')))
      strictEqual(it.traced.filter((line) => line.startsWith('DEFECT')).length, 1)
      const spun = it.count()
      ok(spun >= 10_000, `it counted ${spun}`)
      it.send({ type: 'COUNT' })
      strictEqual(it.count(), spun + 1)
      it.stop()
    },
  ],
  [
    'a system given a limit takes no more steps after it, and says so once',
    async () => {
      const traced: string[] = []
      const sys = unlimited({
        side: 'backend',
        limit: 5,
        trace: (line) => {
          if (line.startsWith('DEFECT')) traced.push(line)
        },
      })
      const it = sys.start('panel', panel([]))
      for (let sent = 0; sent < 20; sent++) sys.send(it, { type: 'COUNT' })
      // Starting it was a step, so four of the twenty were taken.
      strictEqual(sys.read(it).data.count, 4)
      // An ask after it is not left waiting: it is told why it will not be taken.
      const asked = (await sys.ask(it as never, 'ANYTHING', {})) as {
        ok: false
        failure: { kind: string; message: string }
      }
      ok(
        asked.failure.kind === 'unavailable' && /every step it is allowed/.test(asked.failure.message),
        JSON.stringify(asked),
      )
      deepStrictEqual(traced, [
        'DEFECT: backend took 5 steps and takes no more: something leads to something else without end',
      ])
    },
  ],
  [
    'a stop queued behind a step the limit refuses still ends its state',
    async () => {
      const ended: string[] = []
      const kept = state<{ data: { n: number } }, { type: 'PING' }>()({
        data: { n: 0 },
        on: { PING: (_, { data }) => ({ data: { n: data.n + 1 } }) },
        run: ({ onExit }) => {
          onExit(() => {
            ended.push('kept')
          })
        },
      })
      const traced: string[] = []
      const sys = unlimited({ side: 'backend', limit: 2, trace: (line) => traced.push(line) })
      const it = sys.start('kept', kept)
      // The subscriber, told of the second and last step it may take, sends PING and then stops it: both wait for that
      // step to finish leaving, and PING, the first of them, is refused.
      let once = true
      sys.subscribe(() => {
        if (!once) return
        once = false
        sys.send(it, { type: 'PING' })
        sys.stop(it)
      })
      sys.send(it, { type: 'PING' })
      strictEqual(traced.filter((line) => line.startsWith('DEFECT')).length, 1)
      deepStrictEqual(ended, ['kept'])
      strictEqual(sys.read(it), undefined)
      strictEqual(sys.idle(), true)
    },
  ],
  [
    'a stop sent to a system that could not keep a step takes no step: its states have ended already',
    async () => {
      let failing = false
      let depth = 0
      let kept = 0
      const logs: StepLog[] = []
      const sys = unlimited({
        side: 'backend',
        trace: () => {},
        log: (step) => logs.push(step),
        // The outermost is the step: a step that is not kept is the one whose rows the disk would not take.
        transact: (fn) => {
          depth++
          try {
            const value = fn()
            if (depth === 1 && failing) throw new Error('the disk is full')
            if (depth === 1) kept++
            return value
          } finally {
            depth--
          }
        },
      })
      const it = sys.start('panel', panel([]))
      failing = true
      sys.send(it, { type: 'COUNT' })
      failing = false
      strictEqual(sys.read(it), undefined)
      const [logged, made] = [logs.length, kept]
      sys.stop()
      sys.stop(it)
      deepStrictEqual([logs.length, kept], [logged, made])
      strictEqual(sys.idle(), true)
    },
  ],
  [
    'a release that throws does not keep the others from running',
    async () => {
      const it = wired()
      it.send({ type: 'START', how: 'not at all' })
      it.send({ type: 'LEAVE' })
      deepStrictEqual(it.released, ['last', 'first'])
      ok(it.traced.some((line) => line.includes('the release broke')))
      it.stop()
    },
  ],

  [
    'a definition whose declarations throw fails where it is started, and the system goes on as it was',
    async () => {
      const defects: string[] = []
      const sys = system({
        side: 'backend',
        trace: (line) => {
          if (line.startsWith('DEFECT')) defects.push(line)
        },
      })
      // What the types would not let through: its `starts` throws as it is read.
      const declaredBadly = {
        def: {
          data: { n: 0 },
          starts: () => {
            throw new Error('declared badly')
          },
        },
      }
      throws(() => sys.start('bad', declaredBadly as never), /declared badly/)
      const fine = sys.start('fine', brokenAtOnce)
      strictEqual(sys.read(fine).data.n, 0)
      deepStrictEqual(
        defects.filter((line) => !line.includes('nowhere to go')),
        [],
      )
    },
  ],
  [
    'a failed declaration does not leak its ref into the next step log',
    async () => {
      const logs: Array<{ changed: Record<string, unknown> }> = []
      const sys = system({ side: 'backend', log: (step) => logs.push(step) })
      const declaredBadly = {
        def: {
          data: { n: 0 },
          starts: () => {
            throw new Error('declared badly')
          },
        },
      }
      throws(() => sys.start('bad', declaredBadly as never), /declared badly/)
      const fine = state<{ data: { n: number } }, never>()({ data: { n: 0 } })
      sys.start('fine', fine)
      deepStrictEqual(Object.keys(logs.at(-1)!.changed), ['fine'])
    },
  ],
  [
    'cutting a runaway step short settles every queued and held ask and leaves the system idle',
    async () => {
      const localState = forNet<{
        systems: {
          spinner: { events: { type: 'SPIN' }; asks: { PING: { args: {}; answer: string } } }
          spinAsk: {
            events: { type: 'STEP' }
            asks: { PING: { args: {}; answer: string }; FLOOD: { args: {}; answer: string } }
          }
        }
        surfaces: {}
        views: {}
      }>()
      const sys = system({ side: 'backend' })
      const spinner = localState<{ data: { n: number } }, { type: 'SPIN' }, { PING: { args: {}; answer: string } }>()({
        data: { n: 0 },
        on: {
          SPIN: (_, { data, raise }) => {
            raise({ type: 'SPIN' })
            return { data: { n: data.n + 1 } }
          },
        },
        answers: { PING: () => 'pong' },
      })
      sys.start('spinner', spinner)
      let heldOutcome: unknown
      let queuedOutcome: unknown
      const launcher = localState<{}, never, { GO: { args: {}; answer: string } }>()({
        answers: {
          GO: async (_, { ask, tell }) => {
            const p1 = ask('spinner', 'PING', {})
            const p2 = ask('ghost' as never, 'PING', {})
            tell('spinner', { type: 'SPIN' })
            ;[queuedOutcome, heldOutcome] = await Promise.all([p1, p2])
            return 'started'
          },
        },
      })
      const lh = sys.start('launcher', launcher)
      const res = await sys.ask(lh, 'GO', {})
      await rest()
      strictEqual(res.ok, true)
      strictEqual(sys.idle(), true)
      ok(queuedOutcome !== undefined)
      ok(
        heldOutcome !== undefined &&
          !(heldOutcome as { ok: boolean }).ok &&
          (heldOutcome as { failure: { kind: string } }).failure.kind === 'unavailable',
        JSON.stringify(heldOutcome),
      )

      // Also verify when the RUNAWAY boundary lands directly on an ask item AND another ask sits behind it in `inside`.
      const askOutcomes: unknown[] = []
      const spinAsk = localState<
        { data: { n: number } },
        { type: 'STEP' },
        { PING: { args: {}; answer: string }; FLOOD: { args: {}; answer: string } }
      >()({
        data: { n: 0 },
        on: { STEP: (_, { data }) => ({ data: { n: data.n + 1 } }) },
        answers: {
          PING: () => 'pong',
          FLOOD: async (_, { ask, raise }) => {
            for (let i = 0; i < 10_000; i++) raise({ type: 'STEP' })
            const [a, b] = await Promise.all([ask('spinAsk', 'PING', {}), ask('spinAsk', 'PING', {})])
            askOutcomes.push(a, b)
            return 'ok'
          },
        },
      })
      const sah = sys.start('spinAsk', spinAsk)
      await sys.ask(sah, 'FLOOD', {})
      await rest()
      strictEqual(sys.idle(), true)
      strictEqual(askOutcomes.length, 2)
      for (const outcome of askOutcomes) {
        const f = (outcome as { ok: false; failure: { kind: string; message: string } }).failure
        ok(
          !(outcome as { ok: boolean }).ok && f.kind === 'unavailable' && /halted/.test(f.message),
          JSON.stringify(outcome),
        )
      }

      // Also verify when matchStale() after RUNAWAY starts a child whose run() queues an ask: halted turns it away cleanly without a second defect.
      const prDefects: Defect[] = []
      const prSys = system({ side: 'backend', onDefect: (d) => prDefects.push(d) })
      prSys.start('spinAsk', spinAsk)
      let childAskOutcome: unknown
      const postRunawayChild = localState<{}, never>()({
        run: async ({ ask }) => {
          childAskOutcome = await ask('spinAsk', 'PING', {})
        },
        failed: () => undefined,
      })
      const postRunawayHost = localState<
        { data: { kids: string[] }; starts: { kid: Each<typeof postRunawayChild> } },
        { type: 'GO' } | { type: 'NOOP' }
      >()({
        data: { kids: [] },
        starts: (start) => ({ kid: start(postRunawayChild, { each: 'kids', given: () => ({}) }) }),
        on: {
          GO: (_, { raise }) => {
            for (let i = 0; i < 10_005; i++) raise({ type: 'NOOP' })
            return { data: { kids: ['a'] } }
          },
          NOOP: () => undefined,
        },
      })
      const prh = prSys.start('postRunaway', postRunawayHost)
      prSys.send(prh, { type: 'GO' })
      await rest()
      strictEqual(prSys.idle(), true)
      strictEqual(prDefects.length, 1)
      strictEqual(prDefects[0]!.ref, 'postRunaway')
      ok(prDefects[0]!.message.includes('postRunaway'), prDefects[0]!.message)
      ok(
        childAskOutcome !== undefined &&
          !(childAskOutcome as { ok: boolean }).ok &&
          (childAskOutcome as { failure: { kind: string; message: string } }).failure.kind === 'unavailable' &&
          /halted/.test((childAskOutcome as { failure: { message: string } }).failure.message),
        JSON.stringify(childAskOutcome),
      )
    },
  ],
  // ── what code a state declares throws, and what is thrown that is not an Error ──────────────────────────────────

  [
    'an edit that throws what is not an Error is reported with what it threw, and changes nothing',
    async () => {
      const it = odd()
      const before = it.defects.length
      it.send({ type: 'THROWS_A_STRING' })
      deepStrictEqual([it.now().data.count, it.defects.slice(before)], [0, ['DEFECT: odd: not an error']])
    },
  ],
  [
    'an ask whose handler throws what is not an Error fails, saying what it threw',
    async () => {
      const it = odd()
      deepStrictEqual(await it.sys.ask(it.handle, 'THROWS', {}), {
        ok: false,
        failure: { kind: 'failed', message: 'not an error' },
      })
    },
  ],
  [
    'work that fails in a state that says nowhere to go is reported, naming the state, and the state stays as it is',
    async () => {
      const defects: string[] = []
      const sys = system({
        side: 'backend',
        trace: (line) => {
          if (line.startsWith('DEFECT')) defects.push(line)
        },
      })
      const handle = sys.start('broken', brokenAtOnce)
      deepStrictEqual(sys.read(handle), { data: { n: 0 } })
      ok(
        defects.some((line) => line.startsWith('DEFECT: broken says nowhere to go')),
        defects.join(' / '),
      )
    },
  ],
  [
    'what a state cannot say to give a state it starts is reported, and that one is not started',
    async () => {
      const it = odd()
      ok(
        it.defects.some((line) => line.includes('could not say what to give') && line.includes('no title yet')),
        it.defects.join(' / '),
      )
      strictEqual('odd/helper' in it.sys.snapshot(), false)
    },
  ],
  [
    'what a state cannot say to ask a view, a read or a make for is reported, and nothing is asked until it can',
    async () => {
      const it = odd()
      deepStrictEqual(it.followed, [])
      ok(
        it.defects.some((line) => line.includes('could not say what to ask detail for: no id yet')),
        it.defects.join(' / '),
      )
      ok(
        it.defects.some((line) => line.includes('could not say what to ask wait for: no id yet')),
        it.defects.join(' / '),
      )
      it.send({ type: 'SAVE' })
      ok(
        it.defects.some((line) => line.includes('could not say what to ask save for: no id yet')),
        it.defects.join(' / '),
      )
      strictEqual(it.now().pending.save, false)
      it.send({ type: 'SET', id: 'a' })
      deepStrictEqual(it.followed, [{ id: 'a' }])
      await rest()
      strictEqual(it.now().data.waited, 'done')
    },
  ],
  [
    'onDefect receives structured defects with ref and original error, and a throwing onDefect listener is isolated',
    async () => {
      const boom = new Error('handler exploded')
      const defects: Defect[] = []
      const traced: string[] = []
      const s = forNet()<{ data: { n: number } }, { type: 'THROW' } | { type: 'BAD' } | { type: 'INC' }>()({
        data: { n: 0 },
        on: {
          THROW: () => {
            throw boom
          },
          BAD: () => ({ data: { nope: 1 } }) as never,
          INC: (_, { data }) => ({ data: { n: data.n + 1 } }),
        },
      })
      const sys = system({
        side: 'window',
        trace: (line) => traced.push(line),
        onDefect: (d) => {
          defects.push(d)
          if (defects.length === 1) throw new Error('onDefect itself threw')
        },
      })
      const h = sys.start('s', s)
      const badRun = forNet()<{ data: { n: number } }, never>()({
        data: { n: 0 },
        run: () => ({ at: 'nope' }) as never,
      })
      sys.start('badRun', badRun)
      const subBoom = new Error('sub boom')
      const stopSub = sys.subscribe(() => {
        throw subBoom
      })
      sys.send(h, { type: 'THROW' })
      sys.send(h, { type: 'BAD' })
      sys.send(h, { type: 'INC' })
      stopSub()
      strictEqual(sys.read(h).data.n, 1)
      strictEqual(defects.length, 4)
      // 0: badRun sync run refused transition (no error key)
      strictEqual(defects[0]!.ref, 'badRun')
      strictEqual('error' in defects[0]!, false)
      ok(defects[0]!.message.includes('badRun') && defects[0]!.message.includes('nope'))
      // 1: THROW handler error (first onDefect threw; second onwards still delivered)
      strictEqual(defects[1]!.ref, 's')
      strictEqual(defects[1]!.error, boom)
      ok(defects[1]!.message.includes('handler exploded'))
      // 2: BAD data update (no error key)
      strictEqual(defects[2]!.ref, 's')
      strictEqual('error' in defects[2]!, false)
      ok(defects[2]!.message.includes('has no field nope'))
      // 3: subscribe listener threw (no ref key, has original error)
      strictEqual('ref' in defects[3]!, false)
      strictEqual(defects[3]!.error, subBoom)
      // 4 & 5: onExit releases (normal teardown and post-abort late registration) carry `ref` and original `error`.
      const exitBoom = new Error('exit release boom')
      const lateBoom = new Error('late release boom')
      let resumeLate!: () => void
      const withExits = forNet()<{ data: { n: number } }, never>()({
        data: { n: 0 },
        run: async ({ onExit }) => {
          onExit(() => {
            throw exitBoom
          })
          await new Promise<void>((resolve) => {
            resumeLate = resolve
          })
          onExit(() => {
            throw lateBoom
          })
        },
        failed: () => {},
      })
      sys.start('withExits', withExits)
      sys.stop()
      resumeLate()
      await rest()
      strictEqual(defects.length, 6)
      strictEqual(defects[4]!.ref, 'withExits')
      strictEqual(defects[4]!.error, exitBoom)
      ok(defects[4]!.message.includes('a release of withExits') && defects[4]!.message.includes('exit release boom'))
      strictEqual(defects[5]!.ref, 'withExits')
      strictEqual(defects[5]!.error, lateBoom)
      ok(defects[5]!.message.includes('a release of withExits') && defects[5]!.message.includes('late release boom'))
      // All defects were also traced with DEFECT: prefix, and the throw inside onDefect did not recurse or crash.
      strictEqual(traced.filter((l) => l.startsWith('DEFECT:')).length, 6)
    },
  ],
  [
    'a throwing trace callback does not abort step execution, commit flush, onDefect, or later subscribers and peers',
    async () => {
      const defects: Defect[] = []
      const logs: StepLog[] = []
      const peerEvents: string[] = []
      const subSeen: number[] = []
      type Net = {
        systems: { svc: { events: { type: 'FAIL' } | { type: 'OK' }; asks: { PING: { args: {}; answer: string } } } }
        surfaces: {}
        views: {}
        peers: { first: { events: { type: 'A' } }; second: { events: { type: 'B' } } }
      }
      const netState = forNet<Net>()
      const svc = netState<
        { data: { n: number } },
        { type: 'FAIL' } | { type: 'OK' },
        { PING: { args: {}; answer: string } }
      >()({
        data: { n: 0 },
        on: {
          FAIL: () => {
            throw new Error('handler broke')
          },
          OK: (_, { data, tell }) => {
            tell({ peer: 'first' }, { type: 'A' })
            tell({ peer: 'second' }, { type: 'B' })
            return { data: { n: data.n + 1 } }
          },
        },
        answers: {
          PING: () => 'pong',
        },
      })
      const sys = system({
        side: 'backend',
        trace: () => {
          throw new Error('trace sink broke')
        },
        onDefect: (d) => {
          defects.push(d)
        },
        log: (step) => {
          logs.push(step)
        },
      })
      sys.peer('first', {
        tell: () => {
          peerEvents.push('first')
          throw new Error('first peer broke')
        },
      })
      sys.peer('second', {
        tell: () => {
          peerEvents.push('second')
        },
      })
      const h = sys.start('svc', svc)
      sys.subscribe(() => {
        throw new Error('first sub broke')
      })
      sys.subscribe(() => {
        subSeen.push(sys.read(h).data.n)
      })

      // A mid-step defect triggers trace() before onDefect(); throwing in trace() must not prevent onDefect() or break the system.
      sys.send(h, { type: 'FAIL' })
      strictEqual(sys.read(h).data.n, 0)
      ok(defects.some((d) => d.message.includes('handler broke')))

      // During commit flush, first peer and first subscriber throw (triggering defect() -> trace()); second peer, second subscriber, and log still run.
      sys.send(h, { type: 'OK' })
      strictEqual(sys.read(h).data.n, 1)
      deepStrictEqual(peerEvents, ['first', 'second'])
      deepStrictEqual(subSeen, [1])
      ok(defects.some((d) => d.message.includes('first peer broke')))
      ok(defects.some((d) => d.message.includes('first sub broke')))
      strictEqual(logs.at(-1)?.status, 'committed')

      // Subsequent asks still resolve normally.
      deepStrictEqual(await sys.ask(h, 'PING', {}), { ok: true, value: 'pong' })
    },
  ],

  [
    'local in-system ask depth cap allows finite same-ask recursion up to 63 nested hops and parallel asks',
    async () => {
      const { sys, rh, defects } = makeDepthFixture()
      deepStrictEqual(await sys.ask(rh, 'SUM', { n: 63 }), { ok: true, value: (63 * 64) / 2 })
      deepStrictEqual(await Promise.all([sys.ask(rh, 'SUM', { n: 5 }), sys.ask(rh, 'SUM', { n: 5 })]), [
        { ok: true, value: 15 },
        { ok: true, value: 15 },
      ])
      strictEqual(defects.length, 0)
    },
  ],
  [
    'exceeding local ask depth 64 on self-recursion fails fast with the self-cycle slice',
    async () => {
      const { sys, rh, defects } = makeDepthFixture()
      const selfOver = await sys.ask(rh, 'SUM', { n: 64 })
      strictEqual(selfOver.ok, false)
      if (!selfOver.ok) {
        strictEqual(selfOver.failure.kind, 'failed')
        strictEqual(selfOver.failure.message, 'Ask cycle (depth 64): rec SUM -> rec SUM')
      }
      strictEqual(defects.length, 1)
      strictEqual(defects[0]!.ref, 'rec')
      strictEqual(defects[0]!.message, 'Ask cycle (depth 64): rec SUM -> rec SUM')
    },
  ],
  [
    'entry prefix into an unbounded 2-hop ask loop extracts only the repeating cycle slice',
    async () => {
      const { sys, eh, defects, getInnerTwoHop } = makeDepthFixture()
      const twoHop = await sys.ask(eh, 'START', {})
      deepStrictEqual(twoHop, { ok: true, value: 'Ask cycle (depth 64): b PONG -> a PING -> b PONG' })
      deepStrictEqual(getInnerTwoHop(), {
        ok: false,
        failure: { kind: 'failed', message: 'Ask cycle (depth 64): b PONG -> a PING -> b PONG' },
      })
      strictEqual(defects.length, 1)
      strictEqual(defects[0]!.ref, 'a')
      strictEqual(defects[0]!.message, 'Ask cycle (depth 64): b PONG -> a PING -> b PONG')
    },
  ],
  [
    'direct unbounded self-loop ask reports the self-cycle slice',
    async () => {
      const { sys, ah, defects } = makeDepthFixture()
      deepStrictEqual(await sys.ask(ah, 'SELF', {}), { ok: true, value: 'Ask cycle (depth 64): a SELF -> a SELF' })
      strictEqual(defects.length, 1)
      strictEqual(defects[0]!.ref, 'a')
      strictEqual(defects[0]!.message, 'Ask cycle (depth 64): a SELF -> a SELF')
    },
  ],
  [
    'deep acyclic ask chain exceeding depth 64 reports trailing frames only',
    async () => {
      const acyclicDefects: Defect[] = []
      const acyclicSys = system({ side: 'backend', onDefect: (d) => acyclicDefects.push(d) })
      type ChainAsks = { CALL: { args: {}; answer: string } }
      let leafOutcome: unknown
      for (let i = 0; i <= 64; i++) {
        const nextName = i < 64 ? `s${i + 1}` : undefined
        const node = state<{}, never, ChainAsks>()({
          answers: {
            CALL: async (_, { ask }) => {
              if (!nextName) return 'leaf'
              const r = await (
                ask as (
                  to: string,
                  name: string,
                  args: object,
                ) => Promise<{ ok: true; value: string } | { ok: false; failure: { kind: string; message: string } }>
              )(nextName, 'CALL', {})
              if (!r.ok) {
                leafOutcome = r
                return r.failure.message
              }
              return r.value
            },
          },
        })
        acyclicSys.start(`s${i}`, node)
      }
      const expected = 'Ask depth exceeded (64): s60 CALL -> s61 CALL -> s62 CALL -> s63 CALL -> s64 CALL'
      deepStrictEqual(await acyclicSys.ask({ ref: 's0' } as never, 'CALL' as never, {} as never), {
        ok: true,
        value: expected,
      })
      deepStrictEqual(leafOutcome, { ok: false, failure: { kind: 'failed', message: expected } })
      strictEqual(acyclicDefects.length, 1)
      strictEqual(acyclicDefects[0]!.ref, 's63')
      strictEqual(acyclicDefects[0]!.message, expected)
    },
  ],
  [
    'cross-link ask at local depth 64 succeeds and post-abort ask at depth 64 rejects with Cancelled without defect',
    async () => {
      type BridgeNet = {
        systems: { remote: { events: never; asks: { PING: { args: {}; answer: string } } } }
        surfaces: {}
        views: {}
      }
      const bridgeState = forNet<BridgeNet>()
      const winDefects: Defect[] = []
      const be = system({ side: 'backend' })
      const win = system({ side: 'window', onDefect: (d) => winDefects.push(d) })
      connect(win, be)
      be.start(
        'remote',
        bridgeState<{}, never, BridgeNet['systems']['remote']['asks']>()({
          answers: { PING: () => 'remote-pong' },
        }),
      )
      let localHandle!: { readonly ref: string }
      let abortGate!: () => void
      const abortWait = new Promise<void>((resolve) => {
        abortGate = resolve
      })
      let postAbortError: unknown
      const localRec = bridgeState<
        {},
        never,
        { GO: { args: { n: number; mode: 'link' | 'abort' }; answer: string } }
      >()({
        answers: {
          GO: async ({ n, mode }, { ask }) => {
            if (n > 0) {
              const inner = await (
                ask as (
                  to: { readonly ref: string },
                  name: string,
                  args: object,
                ) => Promise<{ ok: true; value: string } | { ok: false; failure: { kind: string; message: string } }>
              )(localHandle, 'GO', { n: n - 1, mode })
              return inner.ok ? inner.value : inner.failure.message
            }
            if (mode === 'link') {
              const across = await ask('remote', 'PING', {})
              return across.ok ? across.value : across.failure.message
            }
            await abortWait
            try {
              await (ask as (to: { readonly ref: string }, name: string, args: object) => Promise<unknown>)(
                localHandle,
                'GO',
                { n: 0, mode },
              )
            } catch (error) {
              postAbortError = error
            }
            return 'aborted'
          },
        },
      })
      localHandle = win.start('local', localRec)
      deepStrictEqual(await win.ask(localHandle as never, 'GO' as never, { n: 63, mode: 'link' } as never), {
        ok: true,
        value: 'remote-pong',
      })
      strictEqual(winDefects.length, 0)
      const abortedAsk = win.ask(localHandle as never, 'GO' as never, { n: 63, mode: 'abort' } as never)
      win.stop()
      abortGate()
      await abortedAsk
      await rest()
      ok(postAbortError instanceof Error && postAbortError.name === 'Cancelled', String(postAbortError))
      strictEqual(winDefects.length, 0)
    },
  ],
]

function makeDepthFixture() {
  type DepthNet = {
    systems: {
      rec: { events: never; asks: { SUM: { args: { n: number }; answer: number } } }
      entry: { events: never; asks: { START: { args: {}; answer: string } } }
      a: { events: never; asks: { PING: { args: {}; answer: string }; SELF: { args: {}; answer: string } } }
      b: { events: never; asks: { PONG: { args: {}; answer: string } } }
    }
    surfaces: {}
    views: {}
  }
  const netState = forNet<DepthNet>()
  const defects: Defect[] = []
  const sys = system({ side: 'backend', onDefect: (d) => defects.push(d) })
  const rec = netState<{}, never, DepthNet['systems']['rec']['asks']>()({
    answers: {
      SUM: async ({ n }, { ask }) => {
        if (n === 0) return 0
        const inner = await ask('rec', 'SUM', { n: n - 1 })
        if (!inner.ok) throw new Error(inner.failure.message)
        return n + inner.value
      },
    },
  })
  let innerTwoHop: unknown
  const entry = netState<{}, never, DepthNet['systems']['entry']['asks']>()({
    answers: {
      START: async (_, { ask }) => {
        const r = await ask('a', 'PING', {})
        return r.ok ? r.value : r.failure.message
      },
    },
  })
  const a = netState<{}, never, DepthNet['systems']['a']['asks']>()({
    answers: {
      PING: async (_, { ask }) => {
        const r = await ask('b', 'PONG', {})
        if (!r.ok) {
          innerTwoHop = r
          return r.failure.message
        }
        return r.value
      },
      SELF: async (_, { ask }) => {
        const r = await ask('a', 'SELF', {})
        return r.ok ? r.value : r.failure.message
      },
    },
  })
  const b = netState<{}, never, DepthNet['systems']['b']['asks']>()({
    answers: {
      PONG: async (_, { ask }) => {
        const r = await ask('a', 'PING', {})
        return r.ok ? r.value : r.failure.message
      },
    },
  })
  const rh = sys.start('rec', rec)
  const eh = sys.start('entry', entry)
  const ah = sys.start('a', a)
  sys.start('b', b)
  return { sys, rh, eh, ah, defects, getInnerTwoHop: () => innerTwoHop }
}

await run(checks)
