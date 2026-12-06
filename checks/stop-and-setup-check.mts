// Per-ref `sys.stop(handle)` and state-lifetime `setup` subscriptions.
//
//   npx vitest run stop-and-setup
import { deepStrictEqual, ok, strictEqual, throws } from 'node:assert'
import { createRenderer, defineComponent, h, nextTick } from '@vue/runtime-core'
import { Cancelled, forNet, given, state, type Defect, type Each, type StepLog } from '../src/index.ts'
import { createInspector } from '../src/inspect.ts'
import { mirror } from '../src/mirror.ts'
import { defectGuard, explore, onSchedule } from '../src/testing.ts'
import { vueBinding } from '../src/vue.ts'
import { connect, rest, run, system } from './checks.mts'

interface Node {
  type: string
  text: string
  children: Node[]
  parent: Node | undefined
}
const node = (type: string, text = ''): Node => ({ type, text, children: [], parent: undefined })
const { createApp } = createRenderer<Node, Node>({
  createElement: (type) => node(type),
  createText: (text) => node('#text', text),
  createComment: (text) => node('#comment', text),
  setText: (of, text) => {
    of.text = text
  },
  setElementText: (of, text) => {
    of.children = [Object.assign(node('#text', text), { parent: of })]
  },
  insert: (child, parent, anchor) => {
    if (child.parent) child.parent.children.splice(child.parent.children.indexOf(child), 1)
    child.parent = parent
    const at = anchor ? parent.children.indexOf(anchor) : -1
    if (at < 0) parent.children.push(child)
    else parent.children.splice(at, 0, child)
  },
  remove: (child) => {
    if (child.parent) child.parent.children.splice(child.parent.children.indexOf(child), 1)
    child.parent = undefined
  },
  parentNode: (of) => of.parent ?? null,
  nextSibling: (of) => {
    const among = of.parent?.children ?? []
    return among[among.indexOf(of) + 1] ?? null
  },
  patchProp: () => {},
})
const shown = (of: Node): string =>
  of.type === '#text' ? of.text : of.type === '#comment' ? '' : of.children.map(shown).filter(Boolean).join('')

const makeEmitter = <T,>() => {
  const subs = new Set<(value: T) => void>()
  return {
    subscribe: (fn: (value: T) => void): (() => void) => {
      subs.add(fn)
      return () => {
        subs.delete(fn)
      }
    },
    emit: (value: T): void => {
      for (const fn of [...subs]) fn(value)
    },
    get size(): number {
      return subs.size
    },
  }
}

await run(
  [
    // ── System.stop(handle) ────────────────────────────────────────────────────────────────────────────────────────────

    [
      'sys.stop(handle) stops one top-level state and its children LIFO while leaving siblings running',
      async () => {
        const log: string[] = []
        const grandchild = state<{ data: { id: string } }>()({
          data: { id: given },
          run({ data, onExit }) {
            log.push(`enter:gc:${data.id}`)
            onExit(() => {
              log.push(`exit:gc:${data.id}`)
            })
          },
        })
        const child = state<{ data: { id: string }; starts: { gc: typeof grandchild } }>()({
          data: { id: given },
          starts: (start) => ({ gc: start(grandchild, { given: (d) => ({ id: d.id }) }) }),
          run({ data, onExit }) {
            log.push(`enter:child:${data.id}`)
            onExit(() => {
              log.push(`exit:child:${data.id}`)
            })
          },
        })
        const parent = state<{ data: { ids: string[] }; starts: { kid: Each<typeof child> } }, { type: 'NOOP' }>()({
          data: { ids: ['a', 'b'] },
          starts: (start) => ({ kid: start(child, { each: 'ids', given: (id) => ({ id }) }) }),
          run({ onExit }) {
            log.push('enter:parent')
            onExit(() => {
              log.push('exit:parent')
            })
          },
        })
        const sibling = state<{ data: { count: number } }, { type: 'INC' }, { GET: { args: {}; answer: number } }>()({
          data: { count: 1 },
          on: { INC: (_, { data }) => ({ data: { count: data.count + 1 } }) },
          answers: { GET: (_, { data }) => data.count },
          run({ onExit }) {
            log.push('enter:sibling')
            onExit(() => {
              log.push('exit:sibling')
            })
          },
        })

        const notifications: Array<readonly string[]> = []
        const sys = system({ side: 'backend' })
        const hParent = sys.start('parent', parent)
        const hSibling = sys.start('sibling', sibling)
        sys.subscribe((changed) => {
          notifications.push(changed)
        })

        strictEqual(sys.read(hParent).data.ids.length, 2)
        strictEqual(sys.read(sys.child(hParent, 'kid', 'a'))?.data.id, 'a')
        strictEqual(sys.read(sys.child(hParent, 'kid', 'b'))?.data.id, 'b')
        ok('parent' in sys.snapshot())
        ok('parent/kid/a' in sys.snapshot())
        ok('parent/kid/a/gc' in sys.snapshot())
        ok('sibling' in sys.snapshot())

        log.length = 0
        sys.stop(hParent)

        // Stopped parent and its descendants LIFO (b then a; gc before child; children before parent release).
        deepStrictEqual(log, ['exit:gc:b', 'exit:child:b', 'exit:gc:a', 'exit:child:a', 'exit:parent'])
        strictEqual(sys.read(hParent), undefined)
        strictEqual(sys.read(sys.child(hParent, 'kid', 'a')), undefined)
        strictEqual(sys.read(sys.child(hParent, 'kid', 'b')), undefined)
        ok(!('parent' in sys.snapshot()))
        ok(!('parent/kid/a' in sys.snapshot()))
        ok(!('parent/kid/a/gc' in sys.snapshot()))
        ok('sibling' in sys.snapshot())
        strictEqual(notifications.length, 1)
        ok(notifications[0]!.includes('parent'))
        ok(notifications[0]!.includes('parent/kid/a'))
        ok(notifications[0]!.includes('parent/kid/b'))
        ok(!notifications[0]!.includes('sibling'))

        // Sibling keeps working normally.
        sys.send(hSibling, { type: 'INC' })
        strictEqual(sys.read(hSibling).data.count, 2)
        deepStrictEqual(await sys.ask(hSibling, 'GET', {}), { ok: true, value: 2 })
        strictEqual(sys.idle(), true)
      },
    ],

    [
      'sys.stop(handle) cancels run, follows, loads, calls, abandons in-flight asks, and runs releases LIFO',
      async () => {
        const events: string[] = []
        const releaseSlowAsks: Array<() => void> = []
        let releaseCallAsk!: () => void
        let viewStops = 0

        type Net = {
          systems: {
            worker: {
              events: never
              asks: { LOAD_SLOW: { args: {}; answer: string }; SAVE_SLOW: { args: {}; answer: string } }
            }
            target: { events: { type: 'FIRE' }; asks: { HOLD: { args: {}; answer: string } } }
          }
          surfaces: {}
          views: { items: { all: { args: {}; result: string[] } } }
        }
        const netState = forNet<Net>()

        const worker = netState<{}, never, Net['systems']['worker']['asks']>()({
          answers: {
            LOAD_SLOW: async (_, { signal }) => {
              signal.addEventListener('abort', () => {
                events.push('load:aborted')
              })
              await new Promise<void>((resolve) => {
                releaseSlowAsks.push(resolve)
              })
              return 'loaded'
            },
            SAVE_SLOW: async (_, { signal }) => {
              signal.addEventListener('abort', () => {
                events.push('call:aborted')
              })
              await new Promise<void>((resolve) => {
                releaseCallAsk = resolve
              })
              return 'saved'
            },
          },
        })

        const target = netState<
          { data: { seen: string[] }; calls: { save: 'single' } },
          { type: 'FIRE' },
          Net['systems']['target']['asks']
        >()({
          data: { seen: [] },
          follows: (follow) => ({
            items: follow('items', 'all', {
              updated: (u) => (u.ok ? { data: { seen: u.value } } : undefined),
            }),
          }),
          loads: (load) => ({
            slow: load('worker', 'LOAD_SLOW', {
              done: () => {
                events.push('load:done')
              },
            }),
          }),
          calls: ({ single }) => ({
            save: single('worker', 'SAVE_SLOW', {
              done: () => {
                events.push('call:done')
              },
            }),
          }),
          on: {
            FIRE: (_, { call }) => {
              call('save')
            },
          },
          answers: {
            HOLD: async (_, { signal }) => {
              await new Promise<void>((resolve) => {
                signal.addEventListener('abort', () => {
                  events.push('answer:aborted')
                  resolve()
                })
              })
              return 'never'
            },
          },
          async run({ ask, onExit, signal }) {
            onExit(() => {
              events.push('release:1')
            })
            onExit(() => {
              events.push('release:2')
            })
            signal.addEventListener('abort', () => {
              events.push('run:signal-aborted')
            })
            try {
              await ask('worker', 'LOAD_SLOW', {})
            } catch (error) {
              events.push(error instanceof Cancelled ? 'run:cancelled' : 'run:other-error')
              throw error
            }
          },
          failed: () => {
            events.push('run:failed')
          },
        })

        const sys = system({
          side: 'backend',
          views: (_f, _v, _a, updated) => {
            updated({ ok: true, value: ['v1'] })
            return () => {
              viewStops++
              events.push('view:stopped')
            }
          },
        })
        const hWorker = sys.start('worker', worker)
        const hTarget = sys.start('target', target)
        sys.send(hTarget, { type: 'FIRE' })
        const holdPromise = sys.ask(hTarget, 'HOLD', {})
        strictEqual(sys.read(hTarget).pending.save, true)
        strictEqual(sys.idle(), false)

        sys.stop(hTarget)
        const holdOutcome = await holdPromise
        deepStrictEqual(holdOutcome, {
          ok: false,
          failure: { kind: 'abandoned', message: 'It stopped before answering' },
        })
        for (const release of releaseSlowAsks) release()
        releaseCallAsk()
        await rest()

        strictEqual(viewStops, 1)
        ok(events.includes('run:signal-aborted'))
        ok(events.includes('run:cancelled'))
        ok(!events.includes('run:failed'))
        ok(events.includes('view:stopped'))
        ok(events.includes('load:aborted'))
        ok(events.includes('call:aborted'))
        ok(events.includes('answer:aborted'))
        ok(!events.includes('load:done'))
        ok(!events.includes('call:done'))
        // LIFO release ordering
        ok(events.indexOf('release:2') < events.indexOf('release:1'), events.join(', '))
        // Worker sibling still alive; system returns to idle.
        ok(sys.read(hWorker) !== undefined)
        strictEqual(sys.read(hTarget), undefined)
        strictEqual(sys.idle(), true)
      },
    ],

    [
      'sys.stop(handle) clears mirror to undefined while top-level useState retains its last snapshot and updates reactively on hot reload',
      async () => {
        const packA = state<{ data: { version: number } }, { type: 'BUMP' }>()({
          data: { version: 1 },
          on: { BUMP: (_, { data }) => ({ data: { version: data.version + 1 } }) },
        })
        const packAv2 = state<{ data: { version: number } }, { type: 'BUMP' }>()({
          data: { version: 10 },
          on: { BUMP: (_, { data }) => ({ data: { version: data.version + 1 } }) },
        })
        const packB = state<{ data: { label: string } }>()({
          data: { label: 'steady' },
        })

        const sys = system({ side: 'window' })
        const hA = sys.start('packA', packA)
        const hB = sys.start('packB', packB)

        const mA = mirror(sys, hA)
        const mB = mirror(sys, hB)
        const readMirrorA = () => mA.value as { readonly data: { readonly version: number } } | undefined
        strictEqual(readMirrorA()?.data.version, 1)
        strictEqual(mB.value.data.label, 'steady')

        const { provide, useState } = vueBinding<{ packA: typeof packA; packB: typeof packB }>()
        let rendersA = 0
        let rendersB = 0
        const ViewA = defineComponent({
          setup() {
            const { state: s } = useState('packA')
            return () => {
              rendersA++
              return h('span', `v${s.value.data.version}`)
            }
          },
        })
        const ViewB = defineComponent({
          setup() {
            const { state: s } = useState('packB')
            return () => {
              rendersB++
              return h('span', s.value.data.label)
            }
          },
        })
        const root = node('div')
        const app = createApp({ render: () => h('div', [h(ViewA), h(ViewB)]) })
        provide(app, sys)
        app.mount(root)

        strictEqual(shown(root), 'v1steady')
        strictEqual(rendersA, 1)
        strictEqual(rendersB, 1)

        // Unload packA only: mirror clears to undefined, while top-level useState retains its last committed snapshot.
        sys.stop(hA)
        await nextTick()
        strictEqual(readMirrorA(), undefined)
        strictEqual(mB.value.data.label, 'steady')
        strictEqual(shown(root), 'v1steady')
        strictEqual(rendersA, 1)
        strictEqual(rendersB, 1)

        // Hot-reload packA with v2.
        const hAv2 = sys.start('packA', packAv2)
        await nextTick()
        strictEqual(readMirrorA()?.data.version, 10)
        strictEqual(shown(root), 'v10steady')
        strictEqual(rendersA, 2)
        strictEqual(rendersB, 1)

        sys.send(hAv2, { type: 'BUMP' })
        await nextTick()
        strictEqual(shown(root), 'v11steady')
        strictEqual(rendersA, 3)
        strictEqual(rendersB, 1)

        app.unmount()
        mA.stop()
        mB.stop()
      },
    ],

    [
      'sys.stop(handle) is a safe no-op on unknown or already-stopped handles and throws synchronously on started children',
      () => {
        const defects: Defect[] = []
        const steps: StepLog[] = []
        const singleKid = state<{}>()({})
        const keyedKid = state<{ data: { id: string } }>()({ data: { id: given } })
        const parent = state<
          {
            data: { ids: string[] }
            starts: { one: typeof singleKid; many: Each<typeof keyedKid> }
          },
          { type: 'ADD'; id: string }
        >()({
          data: { ids: ['x'] },
          starts: (start) => ({
            one: singleKid,
            many: start(keyedKid, { each: 'ids', given: (id) => ({ id }) }),
          }),
          on: {
            ADD: ({ id }) => ({
              data: (d) => {
                d.ids.push(id)
              },
            }),
          },
        })

        const sys = system({
          side: 'backend',
          name: 'host',
          onDefect: (d) => defects.push(d),
          log: (s) => steps.push(s),
        })
        const hParent = sys.start('parent', parent)
        const hOne = sys.child(hParent, 'one')
        const hMany = sys.child(hParent, 'many', 'x')
        const stepsBefore = steps.length

        // Passing a child handle throws synchronously with a clear message and leaves both child and parent running.
        throws(
          () => sys.stop(hOne as never),
          /host cannot stop parent\/one: it was started by parent; change its starter's data to stop it/,
        )
        throws(
          () => sys.stop(hMany as never),
          /host cannot stop parent\/many\/x: it was started by parent; change its starter's data to stop it/,
        )
        ok(sys.read(hOne) !== undefined)
        ok(sys.read(hMany) !== undefined)
        strictEqual(steps.length, stepsBefore)

        // Unknown / not-running handle is a safe no-op (no step, no throw, no defect).
        sys.stop(sys.child(hParent, 'many', 'missing') as never)
        strictEqual(steps.length, stepsBefore)

        // Stopping parent succeeds; stopping it a second time is a safe no-op.
        sys.stop(hParent)
        const stepsAfterStop = steps.length
        strictEqual(sys.read(hParent), undefined)
        sys.stop(hParent)
        strictEqual(steps.length, stepsAfterStop)
        strictEqual(defects.length, 0)

        // Queued guard: during subscribe flush, queue spawning child 'y', stopping childY, and then adding 'after'.
        // Deferred child-stop reports a Defect rather than throwing out of pump(), so 'after' still drains cleanly.
        const hParent2 = sys.start('parent', parent)
        const hChildY = sys.child(hParent2, 'many', 'y')
        const hChildAfter = sys.child(hParent2, 'many', 'after')
        const unsub = sys.subscribe(() => {
          unsub()
          sys.send(hParent2, { type: 'ADD', id: 'y' })
          sys.stop(hChildY as never)
          sys.send(hParent2, { type: 'ADD', id: 'after' })
        })
        sys.send(hParent2, { type: 'ADD', id: 'z' })
        strictEqual(defects.length, 1)
        strictEqual(defects[0]!.ref, 'parent/many/y')
        ok(/cannot stop parent\/many\/y: it was started by parent/.test(defects[0]!.message), defects[0]!.message)
        ok(sys.read(hChildY) !== undefined)
        ok(
          sys.read(hChildAfter) !== undefined,
          'subsequent queued items must still drain after a deferred child-stop defect',
        )
        strictEqual(sys.idle(), true)

        // Queued duplicate stop(handle) during flush is a safe no-op on the second queued step.
        const unsub2 = sys.subscribe(() => {
          unsub2()
          sys.stop(hParent2)
          sys.stop(hParent2)
        })
        sys.send(hParent2, { type: 'ADD', id: 'w' })
        strictEqual(sys.read(hParent2), undefined)

        // Stopping a handle still succeeds even after host.limit is reached.
        const limited = system({ side: 'backend', limit: 1 })
        const hLim = limited.start('lim', singleKid)
        limited.stop(hLim)
        strictEqual(limited.read(hLim), undefined)
      },
    ],

    [
      'sys.stop(handle) immediately followed by sys.start(ref, next) ignores stale async settlements from old incarnation',
      async () => {
        let settleOldRun!: (value: { data: { label: string } }) => void
        const oldState = state<{ data: { label: string } }>()({
          data: { label: 'old' },
          async run() {
            return await new Promise<{ data: { label: string } }>((resolve) => {
              settleOldRun = resolve
            })
          },
          failed: () => {},
        })
        const newState = state<{ data: { label: string } }>()({
          data: { label: 'new' },
        })

        const defects: Defect[] = []
        const sys = system({ side: 'backend', onDefect: (d) => defects.push(d) })
        const h1 = sys.start('pack', oldState)
        strictEqual(sys.read(h1).data.label, 'old')

        sys.stop(h1)
        const h2 = sys.start('pack', newState)
        strictEqual(sys.read(h2).data.label, 'new')

        // Old incarnation settles after hot reload — must be ignored cleanly.
        settleOldRun({ data: { label: 'stale-overwrite' } })
        await rest()
        strictEqual(sys.read(h2).data.label, 'new')
        deepStrictEqual(defects, [])
        strictEqual(sys.idle(), true)
      },
    ],

    // ── Def.setup ─────────────────────────────────────────────────────────────────────────────────────────────────────

    [
      'setup receives external push events across turns while sys.idle() stays true and supports raise/tell/broadcast/call/cancel/report',
      async () => {
        const emitter = makeEmitter<{
          op: 'raise' | 'internal' | 'tell' | 'broadcast' | 'call' | 'cancel' | 'report'
          text: string
        }>()
        const peerEvents: string[] = []
        let releaseCall!: () => void
        let callAborted = false

        type Net = {
          systems: {
            svc: { events: { type: 'HEARD'; text: string }; asks: { WORK: { args: {}; answer: string } } }
          }
          surfaces: { panel: { events: { type: 'FLASH'; text: string } } }
          views: {}
          peers: { audit: { events: { type: 'LOG'; text: string } } }
        }
        const netState = forNet<Net>()

        const svc = netState<
          { data: { heard: string[] } },
          { type: 'HEARD'; text: string },
          Net['systems']['svc']['asks']
        >()({
          data: { heard: [] },
          on: {
            HEARD: ({ text }) => ({
              data: (d) => {
                d.heard.push(text)
              },
            }),
          },
          answers: {
            WORK: async (_, { signal }) => {
              signal.addEventListener('abort', () => {
                callAborted = true
              })
              await new Promise<void>((resolve) => {
                releaseCall = resolve
              })
              return 'ok'
            },
          },
        })

        const childMachine = netState<
          {
            data: { own: string[]; internal: string[] }
            internal: { type: 'INT'; text: string }
            reports: { type: 'REPORTED'; text: string }
            calls: { work: 'single' }
          },
          { type: 'EXT'; text: string }
        >()({
          data: { own: [], internal: [] },
          calls: ({ single }) => ({ work: single('svc', 'WORK', { done: () => undefined }) }),
          setup({ raise, tell, broadcast, call, cancel, report }) {
            return emitter.subscribe((msg) => {
              if (msg.op === 'raise') raise({ type: 'EXT', text: msg.text })
              if (msg.op === 'internal') raise({ type: 'INT', text: msg.text })
              if (msg.op === 'tell') {
                tell('svc', { type: 'HEARD', text: msg.text })
                tell({ peer: 'audit' }, { type: 'LOG', text: msg.text })
              }
              if (msg.op === 'broadcast') broadcast('panel', { type: 'FLASH', text: msg.text })
              if (msg.op === 'call') call('work')
              if (msg.op === 'cancel') cancel('work')
              if (msg.op === 'report') report({ type: 'REPORTED', text: msg.text })
            })
          },
          on: {
            EXT: ({ text }) => ({
              data: (d) => {
                d.own.push(text)
              },
            }),
          },
          internal: {
            INT: ({ text }) => ({
              data: (d) => {
                d.internal.push(text)
              },
            }),
          },
        })

        const hostParent = netState<
          {
            data: { reports: string[] }
            starts: { child: typeof childMachine }
          },
          { type: 'REPORTED'; from: string; text: string }
        >()({
          data: { reports: [] },
          starts: () => ({ child: childMachine }),
          on: {
            REPORTED: ({ from, text }) => ({
              data: (d) => {
                d.reports.push(`${from}:${text}`)
              },
            }),
          },
        })

        const panel = netState<{ data: { flashes: string[] } }, { type: 'FLASH'; text: string }>()({
          data: { flashes: [] },
          on: {
            FLASH: ({ text }) => ({
              data: (d) => {
                d.flashes.push(text)
              },
            }),
          },
        })

        const backend = system({ side: 'backend' })
        const win = system({ side: 'window' })
        connect(win, backend)
        backend.peer('audit', {
          tell: (_to, ev) => {
            peerEvents.push((ev as { text: string }).text)
          },
        })
        const hSvc = backend.start('svc', svc)
        const hParent = backend.start('parent', hostParent)
        const hPanel = win.start('panel', panel)
        const hChild = backend.child(hParent, 'child')

        // Active listener does NOT block sys.idle()!
        strictEqual(emitter.size, 1)
        strictEqual(backend.idle(), true)
        strictEqual(win.idle(), true)

        // Emit across separate turns.
        emitter.emit({ op: 'raise', text: 'one' })
        strictEqual(backend.idle(), true)
        await rest()

        emitter.emit({ op: 'internal', text: 'two' })
        emitter.emit({ op: 'tell', text: 'three' })
        emitter.emit({ op: 'broadcast', text: 'four' })
        emitter.emit({ op: 'report', text: 'five' })
        await rest()

        deepStrictEqual(backend.read(hChild)?.data.own, ['one'])
        deepStrictEqual(backend.read(hChild)?.data.internal, ['two'])
        deepStrictEqual(backend.read(hSvc).data.heard, ['three'])
        deepStrictEqual(peerEvents, ['three'])
        deepStrictEqual(win.read(hPanel).data.flashes, ['four'])
        deepStrictEqual(backend.read(hParent).data.reports, ['child:five'])
        strictEqual(backend.idle(), true)

        // call + cancel from setup
        emitter.emit({ op: 'call', text: '' })
        strictEqual(backend.read(hChild)?.pending.work, true)
        emitter.emit({ op: 'cancel', text: '' })
        strictEqual(backend.read(hChild)?.pending.work, false)
        strictEqual(callAborted, true)
        releaseCall()
        await rest()
        strictEqual(backend.idle(), true)
      },
    ],

    [
      'setup runs after data init and before run, and cleans up LIFO with onExit on transition, stop(handle), and stop()',
      () => {
        const order: string[] = []
        const emitter = makeEmitter<string>()

        const machine = state<
          {
            data: { label: string; heard: string[] }
            states: { a: {}; b: { data: { sub: string } } }
          },
          { type: 'HEAR'; value: string } | { type: 'GO_B'; sub: string } | { type: 'REENTER_A' }
        >()({
          data: { label: 'root', heard: [] },
          initial: 'a',
          setup({ data, raise, onExit }) {
            order.push(`root:setup:${data.label}`)
            onExit(() => {
              order.push('root:onExit-in-setup')
            })
            const off = emitter.subscribe((v) => raise({ type: 'HEAR', value: `root:${v}` }))
            return () => {
              off()
              order.push('root:setup-return')
            }
          },
          run({ onExit }) {
            order.push('root:run')
            onExit(() => {
              order.push('root:onExit-in-run')
            })
            // Emitting synchronously during run is observed by setup (since setup ran first).
            emitter.emit('from-run')
          },
          on: {
            HEAR: ({ value }) => ({
              data: (d) => {
                d.heard.push(value)
              },
            }),
            GO_B: ({ sub }) => ({ at: 'b', data: { sub } }),
            REENTER_A: () => ({ at: 'a' }),
          },
          states: {
            a: {
              setup({ onExit }) {
                order.push('a:setup')
                onExit(() => {
                  order.push('a:onExit-in-setup')
                })
                return () => {
                  order.push('a:setup-return')
                }
              },
              run({ onExit }) {
                order.push('a:run')
                onExit(() => {
                  order.push('a:onExit-in-run')
                })
              },
            },
            b: {
              data: { sub: given },
              setup({ data }) {
                order.push(`b:setup:${data.sub}`)
                return () => {
                  order.push('b:setup-return')
                }
              },
            },
          },
        })

        const sys = system({ side: 'backend' })
        const h = sys.start('m', machine)
        deepStrictEqual(order, ['root:setup:root', 'root:run', 'a:setup', 'a:run'])
        deepStrictEqual(sys.read(h).data.heard, ['root:from-run'])
        strictEqual(emitter.size, 1)

        // Self-transition re-enters 'a': old 'a' releases LIFO, new 'a' listens again; root stays untouched.
        order.length = 0
        sys.send(h, { type: 'REENTER_A' })
        deepStrictEqual(order, ['a:onExit-in-run', 'a:setup-return', 'a:onExit-in-setup', 'a:setup', 'a:run'])

        // Transition from 'a' to 'b': 'a' exits LIFO, 'b' enters with initialized given data; root stays active.
        order.length = 0
        sys.send(h, { type: 'GO_B', sub: 'beta' })
        deepStrictEqual(order, ['a:onExit-in-run', 'a:setup-return', 'a:onExit-in-setup', 'b:setup:beta'])
        strictEqual(emitter.size, 1)

        // sys.stop(h): innermost ('b') then root, each LIFO.
        order.length = 0
        sys.stop(h)
        deepStrictEqual(order, ['b:setup-return', 'root:onExit-in-run', 'root:setup-return', 'root:onExit-in-setup'])
        strictEqual(emitter.size, 0)

        // Also verify sys.stop() (no arg) cleans up setup.
        order.length = 0
        sys.start('m', machine)
        strictEqual(emitter.size, 1)
        order.length = 0
        sys.stop()
        deepStrictEqual(order, [
          'a:onExit-in-run',
          'a:setup-return',
          'a:onExit-in-setup',
          'root:onExit-in-run',
          'root:setup-return',
          'root:onExit-in-setup',
        ])
        strictEqual(emitter.size, 0)
      },
    ],

    [
      'late setup callback after state exit ignores sends/calls while late onExit runs immediately under exception isolation',
      async () => {
        const defects: Defect[] = []
        let strayFire!: () => void
        let strayReleaseRan = false
        const lateReleaseBoom = new Error('late release boom')

        type Net = {
          systems: { svc: { events: { type: 'PING' }; asks: { SAVE: { args: {}; answer: string } } } }
          surfaces: { panel: { events: { type: 'FLASH' } } }
          views: {}
        }
        const netState = forNet<Net>()

        const svc = netState<{ data: { pings: number } }, { type: 'PING' }, Net['systems']['svc']['asks']>()({
          data: { pings: 0 },
          on: { PING: (_, { data }) => ({ data: { pings: data.pings + 1 } }) },
          answers: { SAVE: () => 'ok' },
        })

        const child = netState<
          {
            data: { count: number }
            calls: { save: 'single' }
            reports: { type: 'PINGED' }
            states: { listening: {}; quiet: {} }
          },
          { type: 'BUMP' } | { type: 'QUIET' }
        >()({
          data: { count: 0 },
          initial: 'listening',
          calls: ({ single }) => ({ save: single('svc', 'SAVE', { done: () => undefined }) }),
          on: {
            BUMP: (_, { data }) => ({ data: { count: data.count + 1 } }),
            QUIET: () => ({ at: 'quiet' }),
          },
          states: {
            listening: {
              setup(scope) {
                strayFire = () => {
                  strictEqual(scope.signal.aborted, true)
                  scope.raise({ type: 'BUMP' })
                  scope.tell('svc', { type: 'PING' })
                  scope.broadcast('panel', { type: 'FLASH' })
                  scope.call('save')
                  scope.cancel('save')
                  scope.report({ type: 'PINGED' })
                  scope.onExit(() => {
                    strayReleaseRan = true
                  })
                  scope.onExit(() => {
                    throw lateReleaseBoom
                  })
                }
              },
            },
            quiet: {},
          },
        })

        const parent = netState<
          { data: { reports: number }; starts: { child: typeof child } },
          { type: 'PINGED'; from: string }
        >()({
          data: { reports: 0 },
          starts: () => ({ child }),
          on: { PINGED: (_, { data }) => ({ data: { reports: data.reports + 1 } }) },
        })

        const panel = netState<{ data: { flashes: number } }, { type: 'FLASH' }>()({
          data: { flashes: 0 },
          on: { FLASH: (_, { data }) => ({ data: { flashes: data.flashes + 1 } }) },
        })

        const backend = system({ side: 'backend', onDefect: (d) => defects.push(d) })
        const win = system({ side: 'window', onDefect: (d) => defects.push(d) })
        connect(win, backend)
        const hSvc = backend.start('svc', svc)
        const hParent = backend.start('parent', parent)
        const hPanel = win.start('panel', panel)
        const hChild = backend.child(hParent, 'child')

        // Leave 'listening' substate -> enter 'quiet'.
        backend.send(hChild, { type: 'QUIET' })
        strictEqual(backend.read(hChild)?.at, 'quiet')

        // Fire the stale callback from 'listening' after exit: sends/calls are ignored, late onExit runs immediately.
        strayFire()
        await rest()

        strictEqual(backend.read(hChild)?.data.count, 0)
        strictEqual(backend.read(hSvc).data.pings, 0)
        strictEqual(backend.read(hParent).data.reports, 0)
        strictEqual(win.read(hPanel).data.flashes, 0)
        strictEqual(strayReleaseRan, true)
        strictEqual(defects.length, 1)
        strictEqual(defects[0]!.ref, 'parent/child')
        strictEqual(defects[0]!.error, lateReleaseBoom)
        ok(defects[0]!.message.includes('a release of parent/child threw: late release boom'), defects[0]!.message)

        // Late onExit registered synchronously mid-setup after self-stop also runs immediately under exception isolation.
        let midListenReleaseRan = false
        const midListenBoom = new Error('mid-setup late release boom')
        const midListenLate = state<{}>()({
          setup({ onExit }) {
            backend.stop({ ref: 'midListenLate' } as never)
            onExit(() => {
              midListenReleaseRan = true
            })
            onExit(() => {
              throw midListenBoom
            })
          },
        })
        backend.start('midListenLate', midListenLate)
        strictEqual(midListenReleaseRan, true)
        strictEqual(defects.length, 2)
        strictEqual(defects[1]!.ref, 'midListenLate')
        strictEqual(defects[1]!.error, midListenBoom)
        ok(
          defects[1]!.message.includes('a release of midListenLate threw: mid-setup late release boom'),
          defects[1]!.message,
        )
      },
    ],

    [
      'throwing synchronously inside setup rolls back transact, unsay, and partial onExit releases, skips run, and routes to failed',
      async () => {
        const defects: Defect[] = []
        const unwound: string[] = []
        const peerHeard: string[] = []
        const boom = new Error('subscribe exploded')
        const partialBoom = new Error('partial release boom')
        let flakyRunExecuted = false

        // Simple in-memory transactional store with savepoint rollback.
        let committedRows: string[] = []
        const transact = <T,>(fn: () => T): T => {
          const savepoint = [...committedRows]
          try {
            return fn()
          } catch (error) {
            committedRows = savepoint
            throw error
          }
        }

        type Net = {
          systems: { other: { events: { type: 'PING' }; asks: {} } }
          surfaces: {}
          views: {}
          peers: { audit: { events: { type: 'NOTE' } } }
        }
        const netState = forNet<Net>()

        const other = netState<{ data: { pings: number } }, { type: 'PING' }>()({
          data: { pings: 0 },
          on: { PING: (_, { data }) => ({ data: { pings: data.pings + 1 } }) },
        })

        // Without `failed`: rolls back DB/sayings/partial releases, skips run(), reports Defect.
        const flaky = netState<{ data: { count: number } }, { type: 'INC' }>()({
          data: { count: 0 },
          setup({ raise, tell, onExit }) {
            committedRows.push('uncommitted-row')
            raise({ type: 'INC' })
            tell('other', { type: 'PING' })
            tell({ peer: 'audit' }, { type: 'NOTE' })
            onExit(() => {
              unwound.push('partial-1')
            })
            onExit(() => {
              throw partialBoom
            })
            onExit(() => {
              unwound.push('partial-2')
            })
            throw boom
          },
          run() {
            flakyRunExecuted = true
          },
          on: { INC: (_, { data }) => ({ data: { count: data.count + 1 } }) },
        })

        const sys = system({ side: 'backend', transact, onDefect: (d) => defects.push(d) })
        sys.peer('audit', {
          tell: () => {
            peerHeard.push('NOTE')
          },
        })
        const hOther = sys.start('other', other)
        const hFlaky = sys.start('flaky', flaky)
        await rest()

        // Everything setup wrote/said before throwing was undone, partial onExit cleanups unwound LIFO with isolation,
        // run() was skipped, and both defects (throwing partial release + unhandled failure) were reported.
        deepStrictEqual(committedRows, [])
        strictEqual(sys.read(hFlaky).data.count, 0)
        strictEqual(sys.read(hOther).data.pings, 0)
        deepStrictEqual(peerHeard, [])
        deepStrictEqual(unwound, ['partial-2', 'partial-1'])
        strictEqual(flakyRunExecuted, false)
        strictEqual(defects.length, 2)
        strictEqual(defects[0]!.ref, 'flaky')
        strictEqual(defects[0]!.error, partialBoom)
        ok(defects[0]!.message.includes('a release of flaky threw: partial release boom'), defects[0]!.message)
        strictEqual(defects[1]!.ref, 'flaky')
        strictEqual(defects[1]!.error, boom)
        ok(
          defects[1]!.message.includes('flaky says nowhere to go when its work fails, and stays as it is'),
          defects[1]!.message,
        )

        // System and state remain healthy after isolated throw.
        sys.send(hFlaky, { type: 'INC' })
        strictEqual(sys.read(hFlaky).data.count, 1)
        // Stopping later does not re-run already-unwound partial releases.
        sys.stop(hFlaky)
        deepStrictEqual(unwound, ['partial-2', 'partial-1'])

        // Throwing inside a substate's setup without `failed` skips run() and includes the substate path in the defect.
        const subBoom = new Error('sub setup boom')
        let subRunExecuted = false
        const subFlaky = state<{ states: { inner: {} } }>()({
          initial: 'inner',
          states: {
            inner: {
              setup() {
                throw subBoom
              },
              run() {
                subRunExecuted = true
              },
            },
          },
        })
        sys.start('subFlaky', subFlaky)
        strictEqual(subRunExecuted, false)
        strictEqual(defects.length, 3)
        strictEqual(defects[2]!.ref, 'subFlaky')
        strictEqual(defects[2]!.error, subBoom)
        ok(
          defects[2]!.message.includes('subFlaky in inner says nowhere to go when its work fails, and stays as it is'),
          defects[2]!.message,
        )

        // With `failed`: rolls back DB/sayings/partial releases, skips run(), invokes failed(error, scope), and transitions cleanly.
        const handledUnwound: string[] = []
        let handledRunExecuted = false
        let failedSawError: unknown
        const handledBoom = new Error('subscribe needs fallback')
        const recoverable = netState<
          {
            data: { reason: string; bumps: number }
            states: { watching: {}; recovered: {} }
          },
          { type: 'BUMP' }
        >()({
          data: { reason: '', bumps: 0 },
          initial: 'watching',
          on: { BUMP: (_, { data }) => ({ data: { bumps: data.bumps + 1 } }) },
          states: {
            watching: {
              setup({ raise, tell, onExit }) {
                committedRows.push('watching-uncommitted')
                raise({ type: 'BUMP' })
                tell('other', { type: 'PING' })
                tell({ peer: 'audit' }, { type: 'NOTE' })
                onExit(() => {
                  handledUnwound.push('h-1')
                })
                onExit(() => {
                  handledUnwound.push('h-2')
                })
                throw handledBoom
              },
              run() {
                handledRunExecuted = true
              },
              failed(error) {
                failedSawError = error
                return { at: 'recovered', data: { reason: (error as Error).message } }
              },
            },
            recovered: {},
          },
        })
        const hRec = sys.start('recoverable', recoverable)
        await rest()
        deepStrictEqual(committedRows, [])
        strictEqual(sys.read(hOther).data.pings, 0)
        deepStrictEqual(peerHeard, [])
        deepStrictEqual(handledUnwound, ['h-2', 'h-1'])
        strictEqual(handledRunExecuted, false)
        strictEqual(failedSawError, handledBoom)
        strictEqual(sys.read(hRec).at, 'recovered')
        strictEqual(sys.read(hRec).data.reason, 'subscribe needs fallback')
        strictEqual(sys.read(hRec).data.bumps, 0)
        strictEqual(defects.length, 3)
      },
    ],

    [
      'setup non-function return reports exact Defect for root and substate',
      () => {
        const defects: Defect[] = []
        const sys = system({ side: 'backend', onDefect: (d) => defects.push(d) })

        const badRoot = state<{}>()({
          setup: (() => Promise.resolve()) as unknown as () => void,
        })
        const badSub = state<{ states: { inner: {} } }>()({
          initial: 'inner',
          states: {
            inner: {
              setup: (() => ({ notAFunction: true })) as unknown as () => void,
            },
          },
        })

        sys.start('badRoot', badRoot)
        sys.start('badSub', badSub)

        strictEqual(defects.length, 2)
        strictEqual(defects[0]!.ref, 'badRoot')
        strictEqual(defects[0]!.message, "badRoot's setup returned a non-function value")
        strictEqual(defects[1]!.ref, 'badSub')
        strictEqual(defects[1]!.message, "badSub in inner's setup returned a non-function value")
      },
    ],

    [
      'setup cleanup throwing on exit is isolated as a Defect, and stopping self inside setup handles cleanup, throw, and descend',
      () => {
        const defects: Defect[] = []
        const traced: string[] = []
        const ran: string[] = []
        const cleanupBoom = new Error('unsubscribe failed')

        const brokenUnsub = state<{}>()({
          setup({ onExit }) {
            onExit(() => {
              ran.push('before')
            })
            return () => {
              throw cleanupBoom
            }
          },
        })

        const sys = system({ side: 'backend', onDefect: (d) => defects.push(d), trace: (line) => traced.push(line) })
        const h = sys.start('brokenUnsub', brokenUnsub)
        sys.stop(h)
        deepStrictEqual(ran, ['before'])
        strictEqual(defects.length, 1)
        strictEqual(defects[0]!.ref, 'brokenUnsub')
        strictEqual(defects[0]!.error, cleanupBoom)

        // Stopping self synchronously inside setup: returned cleanup runs immediately, run() does not execute,
        // and descend() does not enter initial substates.
        let selfStoppedCleanup = false
        let runExecuted = false
        let initialListenExecuted = false
        let initialRunExecuted = false
        const selfStop = state<{ states: { initialSub: {} } }>()({
          initial: 'initialSub',
          setup() {
            sys.stop({ ref: 'selfStop' } as never)
            return () => {
              selfStoppedCleanup = true
            }
          },
          run() {
            runExecuted = true
          },
          states: {
            initialSub: {
              setup() {
                initialListenExecuted = true
              },
              run() {
                initialRunExecuted = true
              },
            },
          },
        })
        sys.start('selfStop', selfStop)
        strictEqual(selfStoppedCleanup, true)
        strictEqual(runExecuted, false)
        strictEqual(initialListenExecuted, false)
        strictEqual(initialRunExecuted, false)

        // Returned cleanup throwing after synchronous self-stop inside setup is isolated with exact defect wording.
        const selfStopCleanupBoom = new Error('cleanup after self-stop')
        const selfStopThrowCleanup = state<{}>()({
          setup() {
            sys.stop({ ref: 'selfStopThrowCleanup' } as never)
            return () => {
              throw selfStopCleanupBoom
            }
          },
        })
        sys.start('selfStopThrowCleanup', selfStopThrowCleanup)
        strictEqual(defects.length, 2)
        strictEqual(defects[1]!.ref, 'selfStopThrowCleanup')
        strictEqual(defects[1]!.error, selfStopCleanupBoom)
        ok(
          defects[1]!.message.includes('a release of selfStopThrowCleanup threw: cleanup after self-stop'),
          defects[1]!.message,
        )

        // Multi-segment transition `at: 'outer.inner'` where `outer.setup` calls `sys.stop(self)` must NOT enter `inner`.
        let innerListenRan = false
        let innerRunRan = false
        const multiSeg = state<
          {
            states: { idle: {}; outer: { states: { inner: {} } } }
          },
          { type: 'GO' }
        >()({
          initial: 'idle',
          on: { GO: () => ({ at: 'outer.inner' }) },
          states: {
            idle: {},
            outer: {
              initial: 'inner',
              setup() {
                sys.stop({ ref: 'multiSeg' } as never)
              },
              states: {
                inner: {
                  setup() {
                    innerListenRan = true
                  },
                  run() {
                    innerRunRan = true
                  },
                },
              },
            },
          },
        })
        const hMulti = sys.start('multiSeg', multiSeg)
        sys.send(hMulti, { type: 'GO' })
        strictEqual(sys.read(hMulti), undefined)
        strictEqual(innerListenRan, false)
        strictEqual(innerRunRan, false)

        // Stopping self inside setup and then throwing must NOT execute registered onExit releases twice,
        // and routes through leftFailed (no failed() invocation, no extra defect).
        let releaseCount = 0
        let failedCalled = false
        const selfStopThenThrow = state<{}>()({
          setup({ onExit }) {
            onExit(() => {
              releaseCount++
            })
            sys.stop({ ref: 'selfStopThenThrow' } as never)
            throw new Error('after self-stop')
          },
          failed() {
            failedCalled = true
          },
        })
        sys.start('selfStopThenThrow', selfStopThenThrow)
        strictEqual(releaseCount, 1)
        strictEqual(failedCalled, false)
        strictEqual(defects.length, 2)
        ok(traced.some((line) => line.includes('selfStopThenThrow failed after it was left: after self-stop')))
      },
    ],
    // ── afterTransact and scope.rootSignal ─────────────────────────────────────────────────────────────────────────────
    [
      'afterTransact runs once per committed step before flush and log, and queues follow-up raise without re-entrancy',
      async () => {
        const order: string[] = []
        let txDepth = 0
        const pendingAfter: Array<() => void> = []
        let raiseCommitted: (() => void) | undefined
        let readN: (() => number) | undefined

        const sys = system({
          side: 'backend',
          transact: (fn) => {
            txDepth++
            try {
              return fn()
            } finally {
              txDepth--
              if (txDepth === 0) order.push('transact:end')
            }
          },
          log: (entry) => {
            order.push(`log:${entry.number}`)
          },
          afterTransact: () => {
            const drained = pendingAfter.splice(0)
            if (!drained.length) return
            order.push(`afterTransact:start:${readN?.()}`)
            for (const fn of drained) fn()
            order.push('afterTransact:end')
          },
        })

        const machine = state<{ data: { n: number }; internal: { type: 'COMMITTED' } }, { type: 'WRITE' }>()({
          data: { n: 0 },
          setup: ({ raise }) => {
            raiseCommitted = () => raise({ type: 'COMMITTED' })
          },
          on: {
            WRITE: (_, { data }) => {
              pendingAfter.push(() => {
                raiseCommitted?.()
              })
              return { data: { n: data.n + 1 } }
            },
          },
          internal: {
            COMMITTED: (_, { data }) => {
              order.push('handler:COMMITTED')
              return { data: { n: data.n + 10 } }
            },
          },
        })

        const h = sys.start('m', machine)
        readN = () => sys.read(h).data.n
        order.length = 0
        sys.subscribe(() => {
          order.push(`sub:${sys.read(h).data.n}`)
        })
        sys.send(h, { type: 'WRITE' })
        strictEqual(sys.read(h).data.n, 11)
        strictEqual(sys.idle(), true)
        deepStrictEqual(order, [
          'transact:end',
          'afterTransact:start:1',
          'afterTransact:end',
          'sub:1',
          'log:2',
          'handler:COMMITTED',
          'transact:end',
          'sub:11',
          'log:3',
        ])
        sys.stop()
      },
    ],
    [
      'afterTransact skips lost rollbacks and pre-body transact throws, and runs on committed sys.stop()',
      async () => {
        let afterCount = 0
        let txDepth = 0
        let failCommit = false
        let failBeforeAll = false
        const defects: Defect[] = []
        const sys = system({
          side: 'backend',
          transact: (fn) => {
            if (failBeforeAll) throw new Error('pre-all failure')
            txDepth++
            try {
              const out = fn()
              if (txDepth === 1 && failCommit) throw new Error('commit lost')
              return out
            } finally {
              txDepth--
            }
          },
          afterTransact: () => {
            afterCount++
          },
          onDefect: (d) => defects.push(d),
        })
        const machine = state<{ data: { n: number } }, { type: 'INC' }>()({
          data: { n: 0 },
          on: { INC: (_, { data }) => ({ data: { n: data.n + 1 } }) },
        })
        const h = sys.start('m', machine)
        strictEqual(afterCount, 1)
        // A throw before `all()` runs (`!handled`) aborts without running afterTransact.
        failBeforeAll = true
        throws(() => sys.send(h, { type: 'INC' }), /pre-all failure/)
        failBeforeAll = false
        strictEqual(afterCount, 1)
        // A committed stop() runs afterTransact.
        const stopSys = system({
          side: 'backend',
          afterTransact: () => {
            afterCount++
          },
        })
        stopSys.start('s', machine)
        strictEqual(afterCount, 2)
        stopSys.stop()
        strictEqual(afterCount, 3)
        // A commit-time transact throw rolls back as lost without running afterTransact.
        failCommit = true
        sys.send(h, { type: 'INC' })
        strictEqual(afterCount, 3)
        strictEqual(defects.length, 1)
      },
    ],
    [
      'afterTransact sync throws and async rejections both preserve defect.step and attach to inspector steps while keeping the system healthy',
      async () => {
        const defects: Defect[] = []
        const inspector = createInspector()
        const hooks = inspector.hooks('backend')
        let mode: 'throw' | 'reject' | 'ok' = 'throw'
        const boom = new Error('after hook failed')
        const asyncBoom = new Error('after hook rejected')
        const sys = system({
          side: 'backend',
          ...hooks,
          afterTransact: () => {
            if (mode === 'throw') {
              mode = 'reject'
              throw boom
            }
            if (mode === 'reject') {
              mode = 'ok'
              return Promise.reject(asyncBoom) as unknown as void
            }
          },
          onDefect: (d) => {
            defects.push(d)
            hooks.onDefect(d)
          },
        })
        const machine = state<{ data: { n: number } }, { type: 'INC' }>()({
          data: { n: 0 },
          on: { INC: (_, { data }) => ({ data: { n: data.n + 1 } }) },
        })
        const h = sys.start('m', machine)
        strictEqual(defects.length, 1)
        strictEqual(defects[0]!.error, boom)
        strictEqual(defects[0]!.step, 1)
        ok(defects[0]!.message.includes('afterTransact'), defects[0]!.message)
        strictEqual(inspector.steps[0]!.defects.length, 1)
        strictEqual(inspector.steps[0]!.defects[0]!.error, 'after hook failed')
        sys.send(h, { type: 'INC' })
        await rest()
        strictEqual(sys.read(h).data.n, 1)
        strictEqual(defects.length, 2)
        strictEqual(defects[1]!.error, asyncBoom)
        strictEqual(defects[1]!.step, 2)
        ok(defects[1]!.message.includes('afterTransact'), defects[1]!.message)
        strictEqual(inspector.steps[1]!.defects.length, 1)
        strictEqual(inspector.steps[1]!.defects[0]!.error, 'after hook rejected')
        sys.send(h, { type: 'INC' })
        strictEqual(sys.read(h).data.n, 2)
        strictEqual(defects.length, 2)
        sys.stop()
      },
    ],
    [
      'afterTransact fires on halted steps and safely queues sys.start() and sys.stop() without re-entrancy',
      async () => {
        const order: string[] = []
        let afterCount = 0
        let queueAction: 'start' | 'stop' | undefined
        const leaf = state<{ data: { tag: string } }>()({ data: { tag: 'spawned' } })
        const looper = state<{}, { type: 'LOOP' }>()({
          on: {
            LOOP: (_, { raise }) => {
              raise({ type: 'LOOP' })
            },
          },
        })
        const defects: Defect[] = []
        const sys = system({
          side: 'backend',
          onDefect: (d) => defects.push(d),
          afterTransact: () => {
            afterCount++
            const act = queueAction
            queueAction = undefined
            if (act === 'start') {
              order.push('after:start')
              sys.start('spawned', leaf)
            } else if (act === 'stop') {
              order.push('after:stop')
              sys.stop()
            }
          },
        })
        const h = sys.start('looper', looper)
        strictEqual(afterCount, 1)
        // Runaway step halts and still commits -> afterTransact runs.
        queueAction = 'start'
        sys.send(h, { type: 'LOOP' })
        strictEqual(defects.length, 1)
        strictEqual(afterCount, 3) // step 2 (halted) + step 3 (spawned start)
        strictEqual(sys.read({ ref: 'spawned' } as never), sys.snapshot().spawned)
        // Queueing sys.stop() inside afterTransact finishes cleanly in the next pump turn.
        queueAction = 'stop'
        const h2 = sys.start('trigger', leaf)
        void h2
        strictEqual(afterCount, 5) // step 4 (trigger start) + step 5 (stop)
        deepStrictEqual(order, ['after:start', 'after:stop'])
        deepStrictEqual(Object.keys(sys.snapshot()), [])
      },
    ],
    [
      'scope.rootSignal survives substate moves and aborts only when the running state stops (including starts children)',
      async () => {
        let setupRoot: AbortSignal | undefined
        let subSignal: AbortSignal | undefined
        let subRoot: AbortSignal | undefined
        let runRoot: AbortSignal | undefined
        let childSetupRoot: AbortSignal | undefined
        let childSubSignal: AbortSignal | undefined
        let childSubRoot: AbortSignal | undefined
        const childMachine = state<{ states: { c1: {}; c2: {} } }, { type: 'NEXT' }>()({
          initial: 'c1',
          setup: ({ rootSignal }) => {
            childSetupRoot = rootSignal
          },
          states: {
            c1: {
              run: ({ signal, rootSignal }) => {
                childSubSignal = signal
                childSubRoot = rootSignal
              },
              on: { NEXT: () => ({ at: 'c2' }) },
            },
            c2: {},
          },
        })
        const machine = state<
          { states: { a: { starts: { kid: typeof childMachine } }; b: {}; done: {} } },
          { type: 'GO' } | { type: 'STEP_CHILD' } | { type: 'FINISH' }
        >()({
          initial: 'a',
          setup: ({ signal, rootSignal }) => {
            strictEqual(rootSignal, signal)
            setupRoot = rootSignal
          },
          states: {
            a: {
              starts: () => ({ kid: childMachine }),
              run: ({ signal, rootSignal }) => {
                subSignal = signal
                runRoot = rootSignal
              },
              on: {
                STEP_CHILD: (_, { tell, child }) => {
                  tell(child('kid'), { type: 'NEXT' })
                },
                GO: (_, { rootSignal }) => {
                  subRoot = rootSignal
                  return { at: 'b' }
                },
              },
            },
            b: { on: { FINISH: () => ({ at: 'done' }) } },
            done: {},
          },
        })
        const sys = system({ side: 'backend' })
        const h = sys.start('m', machine)
        strictEqual(runRoot, setupRoot)
        strictEqual(childSubRoot, childSetupRoot)
        ok(childSetupRoot && childSetupRoot !== setupRoot)
        strictEqual(setupRoot!.aborted, false)
        strictEqual(subSignal!.aborted, false)
        strictEqual(childSetupRoot.aborted, false)
        strictEqual(childSubSignal!.aborted, false)
        // Child substate move aborts child's signal but not child's rootSignal.
        sys.send(h, { type: 'STEP_CHILD' })
        strictEqual(childSubSignal!.aborted, true)
        strictEqual(childSetupRoot.aborted, false)
        // Parent leaving state `a` stops the `starts` child (aborting child's rootSignal) while parent's rootSignal stays alive.
        sys.send(h, { type: 'GO' })
        strictEqual(subRoot, setupRoot)
        strictEqual(subSignal!.aborted, true)
        strictEqual(childSetupRoot.aborted, true)
        strictEqual(setupRoot!.aborted, false)
        sys.stop(h)
        strictEqual(setupRoot!.aborted, true)
        sys.stop()
      },
    ],
    [
      'AskScope.rootSignal stays unaborted across client disconnect and substate transitions while scope.signal aborts',
      async () => {
        let askSignal: AbortSignal | undefined
        let askRoot: AbortSignal | undefined
        let release!: () => void
        const gate = new Promise<void>((resolve) => {
          release = resolve
        })
        const service = state<{ states: { a: {}; b: {} } }, { type: 'MOVE' }, { WORK: { args: {}; answer: string } }>()(
          {
            initial: 'a',
            states: {
              a: {
                on: { MOVE: () => ({ at: 'b' }) },
                answers: {
                  WORK: async (_, { signal, rootSignal }) => {
                    askSignal = signal
                    askRoot = rootSignal
                    await gate
                    return 'done'
                  },
                },
              },
              b: {},
            },
          },
        )
        const sys = system({ side: 'backend' })
        const h = sys.start('svc', service)
        const cancelAsk = sys.port.ask(
          'svc',
          'WORK',
          {},
          () => {},
          () => {},
        )
        ok(askSignal && askRoot)
        strictEqual(askSignal.aborted, false)
        strictEqual(askRoot.aborted, false)
        cancelAsk()
        strictEqual(askSignal.aborted, true)
        strictEqual(askRoot.aborted, false)
        sys.send(h, { type: 'MOVE' })
        strictEqual(askRoot.aborted, false)
        release()
        await rest()
        strictEqual(askRoot.aborted, false)
        sys.stop()
        strictEqual(askRoot.aborted, true)
      },
    ],
  ],
  async ({ every }) => {
    await every(
      'concurrent stop(handle) and hot reload alongside a sibling produce zero defects under every ordering',
      () =>
        explore((schedule) => {
          const guard = defectGuard()
          const emitter = makeEmitter<string>()
          const sys = system({ side: 'backend', ...onSchedule(schedule, 'backend'), ...guard })

          const sibling = state<{ data: { n: number } }, { type: 'INC' }, { GET: { args: {}; answer: number } }>()({
            data: { n: 0 },
            on: { INC: (_, { data }) => ({ data: { n: data.n + 1 } }) },
            answers: { GET: (_, { data }) => data.n },
          })

          const makePack = (tag: string) =>
            state<{ data: { tag: string; heard: string[] } }, { type: 'PUSH'; v: string }>()({
              data: { tag, heard: [] },
              setup({ raise }) {
                return emitter.subscribe((v) => raise({ type: 'PUSH', v }))
              },
              on: {
                PUSH: ({ v }) => ({
                  data: (d) => {
                    d.heard.push(v)
                  },
                }),
              },
            })

          const hSibling = sys.start('sibling', sibling)
          const hPack1 = sys.start('pack', makePack('v1'))

          schedule.does(
            'reloader',
            [
              'stop pack v1',
              () => {
                sys.stop(hPack1)
              },
            ],
            [
              'start pack v2',
              () => {
                sys.start('pack', makePack('v2'))
              },
            ],
          )
          schedule.does(
            'external',
            [
              'emit e1',
              () => {
                emitter.emit('e1')
              },
            ],
            [
              'emit e2',
              () => {
                emitter.emit('e2')
              },
            ],
          )
          schedule.does(
            'sibling-user',
            [
              'inc sibling',
              () => {
                sys.send(hSibling, { type: 'INC' })
              },
            ],
            [
              'ask sibling',
              () => {
                void sys.ask(hSibling, 'GET', {})
              },
            ],
          )

          return () => {
            strictEqual(sys.read(hSibling).data.n, 1)
            strictEqual(sys.read(hPack1).data.tag, 'v2')
            strictEqual(emitter.size, 1)
            strictEqual(sys.idle(), true)
            sys.stop()
            strictEqual(emitter.size, 0)
            guard.assertNone()
          }
        }),
    )
  },
)
