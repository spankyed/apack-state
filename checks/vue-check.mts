// `useState`, checked by rendering. These are real Vue components, mounted with Vue's own runtime into a tree of
// plain objects in place of a page, so that what is counted is what Vue did: how often each component rendered.
//
// Every check runs twice: with components written as render functions, and with the same components written as
// templates and compiled by Vue's compiler, which is how the app writes them. A template reads a state without
// `.value`, since Vue unwraps a ref that a component's setup returns by name.
//
//   npx vitest run vue
import { deepStrictEqual, ok, strictEqual, throws } from 'node:assert'
import { compile } from '@vue/compiler-dom'
import { effect, isReactive, isReadonly, isRef, isShallow, stop, watch } from '@vue/reactivity'
import * as runtime from '@vue/runtime-core'
import {
  computed,
  createRenderer,
  defineComponent,
  h,
  nextTick,
  onBeforeUnmount,
  onUnmounted,
  ref,
  type Component,
  type ComputedRef,
} from '@vue/runtime-core'
import { mirror, mirrors } from '../src/mirror.ts'
import { run, system } from './checks.mts'
import { given, forNet, type Each } from '../src/index.ts'
import { vueBinding } from '../src/vue.ts'

// ── what is rendered into ───────────────────────────────────────────────────────────────────────────────────────────

interface Node {
  type: string
  text: string
  children: Node[]
  parent: Node | undefined
  on: Record<string, (() => void) | undefined>
}
const node = (type: string, text = ''): Node => ({ type, text, children: [], parent: undefined, on: {} })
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
  // What a template listens for is kept, so that a check can do what a click would.
  patchProp: (of, key, _, next) => {
    if (key.startsWith('on')) of.on[key] = next as (() => void) | undefined
  },
})
const shown = (of: Node): string =>
  of.type === '#text'
    ? of.text
    : of.type === '#comment'
      ? ''
      : of.children
          .map(shown)
          .filter(Boolean)
          .join(of.type === 'ul' ? ' | ' : '')
const find = (of: Node, type: string): Node | undefined =>
  of.type === type ? of : of.children.map((child) => find(child, type)).find(Boolean)

/** A component from a template, compiled as Vue compiles one. `onRender` is given what the template reads from. */
const templated = (
  template: string,
  options: {
    props?: Record<string, unknown>
    components?: Record<string, Component>
    setup: (props: any) => Record<string, unknown>
  },
  onRender: (reads: any) => void,
): Component => {
  const { code } = compile(template, { mode: 'function', prefixIdentifiers: true })
  const render = new Function('Vue', code)(runtime) as (...given: unknown[]) => unknown
  return defineComponent({
    ...options,
    render(this: unknown, ...given: unknown[]) {
      onRender(given[0])
      return render.apply(this, given)
    },
  } as never) as Component
}
/** How the components are written, for the run of the checks that is under way. */
let written: 'render functions' | 'templates' = 'render functions'

// ── the states ──────────────────────────────────────────────────────────────────────────────────────────────────────

const state = forNet()
type Card = { data: { id: string; label: string; bumps: number } }
const card = state<Card, { type: 'BUMP' }>()({
  data: { id: given, label: given, bumps: 0 },
  on: { BUMP: (_, { data }) => ({ data: { bumps: data.bumps + 1 } }) },
})
type Board = {
  data: { title: string; items: Record<string, string>; told: number }
  starts: { card: Each<typeof card> }
  states: { open: {}; closed: {} }
}
type BoardEvent =
  | { type: 'ADD'; id: string; label: string }
  | { type: 'REMOVE'; id: string }
  | { type: 'BUMP'; id: string }
  | { type: 'RETITLE'; title: string }
  | { type: 'CLOSE' }
export const board = state<Board, BoardEvent>()({
  data: { title: 'Board', items: {}, told: 0 },
  initial: 'open',
  starts: (start) => ({ card: start(card, { each: 'items', given: (id, data) => ({ id, label: data.items[id]! }) }) }),
  on: {
    ADD: ({ id, label }) => ({
      data: (d) => {
        d.items[id] = label
      },
    }),
    REMOVE: ({ id }) => ({
      data: (d) => {
        delete d.items[id]
      },
    }),
    // Tells the card and counts that it did, in one step: the two numbers are never apart once it has committed.
    BUMP: ({ id }, { data, tell, child }) => {
      tell(child('card', id), { type: 'BUMP' })
      return { data: { told: data.told + 1 } }
    },
    RETITLE: ({ title }) => ({ data: { title } }),
    CLOSE: () => ({ at: 'closed' }),
  },
  states: { open: {}, closed: {} },
})

// Held whole, and read as it is used: a binding that is not one fails the case that uses it, not the loading of this file.
const binding = vueBinding<{ board: typeof board }>()

// ── the components ──────────────────────────────────────────────────────────────────────────────────────────────────

/** A board on a page: the components, how often each rendered, and what each saw. */
const mounted = (
  parts: Array<'title' | 'where' | 'list' | 'pair' | 'picked' | 'retitle'> = ['title', 'where', 'list'],
) => {
  const sys = system({ side: 'window' })
  const handle = sys.start('board', board)
  const send = (event: BoardEvent): void => sys.send(handle, event)
  send({ type: 'ADD', id: 'a', label: 'Alpha' })
  send({ type: 'ADD', id: 'b', label: 'Beta' })

  const renders: Record<string, number> = {}
  const rendered = (name: string): void => {
    renders[name] = (renders[name] ?? 0) + 1
  }
  /** Every card component that rendered while its card was not running. */
  const sawNothing: string[] = []
  /** What `Pair` saw at each render: how often the board told card a, and how often card a was bumped. */
  const pairs: Array<[number, number | undefined]> = []
  const picked = ref('a')

  const Title = defineComponent(() => {
    const it = binding.useState('board')
    return () => {
      rendered('title')
      return h('h1', it.state.value.data.title)
    }
  })
  const Where = defineComponent(() => {
    const it = binding.useState('board')
    return () => {
      rendered('where')
      return h('p', it.state.value.at)
    }
  })
  const CardView = defineComponent({
    props: { id: { type: String, required: true } },
    setup(props) {
      const it = binding.useState('board')
      // One of many, by the prop: when the prop changes, this reads the other card.
      const one = binding.useState(() => it.child('card', props.id))
      return () => {
        rendered(`card ${props.id}`)
        const now = one.state.value
        if (!now) {
          sawNothing.push(props.id)
          return h('li', 'nothing')
        }
        return h('li', `${now.data.label} ${now.data.bumps}`)
      }
    },
  })
  const List = defineComponent(() => {
    const it = binding.useState('board')
    return () => {
      rendered('list')
      return h(
        'ul',
        Object.keys(it.state.value.data.items).map((id) => h(CardView, { id, key: id })),
      )
    }
  })
  const Pair = defineComponent(() => {
    const it = binding.useState('board')
    const a = binding.useState(() => it.child('card', 'a'))
    return () => {
      rendered('pair')
      pairs.push([it.state.value.data.told, a.state.value?.data.bumps])
      return h('p', `${it.state.value.data.told}`)
    }
  })
  const Picked = defineComponent(() => () => h(CardView, { id: picked.value }))
  const functions: Record<string, Component> = { title: Title, where: Where, list: List, pair: Pair, picked: Picked }

  // The same components as templates. Each destructures what `useState` gives and returns it by name, which is what
  // `<script setup>` does, so the template reads `state.data.title` and not `state.value.data.title`.
  const CardTemplate = templated(
    '<li v-if="card">{{ card.data.label }} {{ card.data.bumps }}</li><li v-else>nothing</li>',
    {
      props: { id: { type: String, required: true } },
      setup: (props: { id: string }) => {
        const { child } = binding.useState('board')
        const { state: card } = binding.useState(() => child('card', props.id))
        return { card }
      },
    },
    (reads) => {
      rendered(`card ${reads.id}`)
      if (!reads.card) sawNothing.push(reads.id)
    },
  )
  const templates: Record<string, Component> = {
    title: templated(
      '<h1>{{ state.data.title }}</h1>',
      {
        setup: () => {
          const { state } = binding.useState('board')
          return { state }
        },
      },
      () => rendered('title'),
    ),
    where: templated(
      '<p>{{ state.at }}</p>',
      {
        setup: () => {
          const { state } = binding.useState('board')
          return { state }
        },
      },
      () => rendered('where'),
    ),
    list: templated(
      '<ul><CardView v-for="(label, id) in state.data.items" :key="id" :id="id" /></ul>',
      {
        components: { CardView: CardTemplate },
        setup: () => {
          const { state } = binding.useState('board')
          return { state }
        },
      },
      () => rendered('list'),
    ),
    pair: templated(
      '<p>{{ board.data.told }}</p>',
      {
        setup: () => {
          const { state: board, child } = binding.useState('board')
          const { state: a } = binding.useState(() => child('card', 'a'))
          return { board, a }
        },
      },
      (reads) => {
        rendered('pair')
        pairs.push([reads.board.data.told, reads.a?.data.bumps])
      },
    ),
    picked: templated(
      '<CardView :id="picked" />',
      { components: { CardView: CardTemplate }, setup: () => ({ picked }) },
      () => {},
    ),
    retitle: templated(
      `<button @click="send({ type: 'RETITLE', title: 'Clicked' })">Rename</button>`,
      {
        setup: () => {
          const { send } = binding.useState('board')
          return { send }
        },
      },
      () => rendered('retitle'),
    ),
  }
  const all = written === 'templates' ? templates : functions

  const page = node('page')
  const app = createApp(defineComponent(() => () => parts.map((part) => h(all[part]!))))
  binding.provide(app, sys)
  app.mount(page)
  const since: Record<string, number> = { ...renders }
  /** Which components rendered since this was last asked, once Vue has done what it had waiting. */
  const ran = async (): Promise<string[]> => {
    await nextTick()
    const names = Object.keys(renders)
      .filter((name) => renders[name] !== since[name])
      .sort()
    Object.assign(since, renders)
    return names
  }
  return {
    sys,
    send,
    ran,
    renders,
    page,
    picked,
    sawNothing,
    pairs,
    click: (type: string): void => find(page, type)!.on.onClick!(),
    shows: (): string => shown(page),
    unmount: (): void => app.unmount(),
    mirrored: (): number => mirrors(sys).size,
  }
}

const checks: Array<[string, () => Promise<void>]> = [
  [
    'it renders what the state holds',
    async () => {
      const it = mounted()
      strictEqual(it.shows(), 'BoardopenAlpha 0 | Beta 0')
      it.unmount()
    },
  ],
  [
    'a change renders only the components that read the place that changed',
    async () => {
      const it = mounted()
      it.send({ type: 'RETITLE', title: 'Another' })
      deepStrictEqual(await it.ran(), ['title'])
      it.send({ type: 'CLOSE' })
      deepStrictEqual(await it.ran(), ['where'])
      strictEqual(it.shows(), 'AnotherclosedAlpha 0 | Beta 0')
      it.unmount()
    },
  ],
  [
    'a change in one of many renders that one, and neither the others nor the list',
    async () => {
      const it = mounted()
      it.send({ type: 'BUMP', id: 'b' })
      deepStrictEqual(await it.ran(), ['card b'])
      strictEqual(it.shows(), 'BoardopenAlpha 0 | Beta 1')
      it.unmount()
    },
  ],
  [
    'one added renders the list and the new one, and not the ones that were there',
    async () => {
      const it = mounted()
      it.send({ type: 'ADD', id: 'c', label: 'Gamma' })
      deepStrictEqual(await it.ran(), ['card c', 'list'])
      strictEqual(it.shows(), 'BoardopenAlpha 0 | Beta 0 | Gamma 0')
      deepStrictEqual(it.sawNothing, [])
      it.unmount()
    },
  ],
  [
    'one removed is gone without its component ever rendering with nothing to show',
    async () => {
      const it = mounted()
      it.send({ type: 'REMOVE', id: 'a' })
      deepStrictEqual(await it.ran(), ['list'])
      strictEqual(it.shows(), 'BoardopenBeta 0')
      deepStrictEqual(it.sawNothing, [])
      it.unmount()
    },
  ],
  [
    'many changes before Vue renders are one render of each component they touch',
    async () => {
      const it = mounted()
      for (let bump = 0; bump < 50; bump++) it.send({ type: 'BUMP', id: 'a' })
      it.send({ type: 'RETITLE', title: 'One' })
      it.send({ type: 'RETITLE', title: 'Two' })
      const before = { ...it.renders }
      deepStrictEqual(await it.ran(), ['card a', 'title'])
      strictEqual(it.renders['card a'], before['card a']! + 1)
      strictEqual(it.renders.title, before.title! + 1)
      strictEqual(it.shows(), 'TwoopenAlpha 50 | Beta 0')
      it.unmount()
    },
  ],
  [
    'a component reading two states never sees one ahead of the other',
    async () => {
      const it = mounted(['pair'])
      for (let round = 0; round < 5; round++) {
        it.send({ type: 'BUMP', id: 'a' })
        await it.ran()
      }
      it.send({ type: 'BUMP', id: 'a' })
      it.send({ type: 'BUMP', id: 'a' })
      await it.ran()
      ok(it.pairs.length >= 7, `it rendered ${it.pairs.length} times`)
      for (const [told, bumps] of it.pairs) strictEqual(told, bumps)
      // And a step that changed both was one render, not one for each.
      strictEqual(it.pairs.length, 7)
      it.unmount()
    },
  ],
  [
    'a handle that follows a prop reads the other state when the prop changes',
    async () => {
      const it = mounted(['picked'])
      it.send({ type: 'BUMP', id: 'b' })
      await it.ran()
      strictEqual(it.shows(), 'Alpha 0')
      it.picked.value = 'b'
      await it.ran()
      strictEqual(it.shows(), 'Beta 1')
      // The card it left is no longer mirrored: only the board and the card it reads now.
      strictEqual(it.mirrored(), 2)
      it.send({ type: 'BUMP', id: 'a' })
      deepStrictEqual(await it.ran(), [])
      it.unmount()
    },
  ],
  [
    'one that is not running renders as nothing, and renders again when it starts',
    async () => {
      const it = mounted(['picked'])
      it.picked.value = 'z'
      await it.ran()
      strictEqual(it.shows(), 'nothing')
      it.send({ type: 'ADD', id: 'z', label: 'Zed' })
      deepStrictEqual(await it.ran(), ['card z'])
      strictEqual(it.shows(), 'Zed 0')
      it.unmount()
    },
  ],
  [
    'with three hundred of them, a change in one still renders one',
    async () => {
      const it = mounted(['list'])
      for (let index = 0; index < 300; index++) it.send({ type: 'ADD', id: `n${index}`, label: `N${index}` })
      await it.ran()
      it.send({ type: 'BUMP', id: 'n170' })
      deepStrictEqual(await it.ran(), ['card n170'])
      it.send({ type: 'REMOVE', id: 'n20' })
      deepStrictEqual(await it.ran(), ['list'])
      it.send({ type: 'ADD', id: 'last', label: 'Last' })
      deepStrictEqual(await it.ran(), ['card last', 'list'])
      // The board, and a card for each of them: one mirror each, however many components there are.
      strictEqual(it.mirrored(), 1 + 2 + 300)
      it.unmount()
      strictEqual(it.mirrored(), 0)
    },
  ],
  [
    'a state is mirrored once however many components read it, and not at all once none does',
    async () => {
      const it = mounted(['title', 'where', 'list', 'pair'])
      // The board is read by four components and each card component, card a by two: three mirrors in all.
      strictEqual(it.mirrored(), 3)
      it.unmount()
      strictEqual(it.mirrored(), 0)
      // With nobody reading, a change mirrors nothing.
      it.send({ type: 'BUMP', id: 'a' })
      it.send({ type: 'ADD', id: 'c', label: 'Gamma' })
      strictEqual(it.mirrored(), 0)
    },
  ],
]

/** Only a template has something to click. */
const templateOnly: Array<[string, () => Promise<void>]> = [
  [
    'what a template sends on a click reaches the state, and what reads the place it changed renders again',
    async () => {
      const it = mounted(['title', 'retitle'])
      it.click('button')
      deepStrictEqual(await it.ran(), ['title'])
      strictEqual(it.shows(), 'ClickedRename')
      it.unmount()
    },
  ],
]

/** What does not depend on how a component is written. */
const either: Array<[string, () => Promise<void>]> = [
  [
    'a component that reads a state where no system was provided is told to provide one',
    async () => {
      const errors: unknown[] = []
      const app = createApp(
        defineComponent(() => {
          binding.useState('board')
          return () => h('p')
        }),
      )
      app.config.errorHandler = (error) => {
        errors.push(error)
      }
      app.config.warnHandler = () => {}
      app.mount(node('page'))
      strictEqual(errors.length, 1)
      ok(/provide/.test(String(errors[0])), String(errors[0]))
      app.unmount()
    },
  ],
  [
    'a handle changed in a handler, outside a render, is read at once',
    async () => {
      const sys = system({ side: 'window' })
      const handle = sys.start('board', board)
      sys.send(handle, { type: 'ADD', id: 'a', label: 'Alpha' })
      sys.send(handle, { type: 'ADD', id: 'b', label: 'Beta' })
      let pick: (id: string) => string | undefined = () => undefined
      const app = createApp(
        defineComponent(() => {
          const { child } = binding.useState('board')
          const which = ref('a')
          const { state } = binding.useState(() => child('card', which.value))
          pick = (id) => {
            which.value = id
            return state.value?.data.label
          }
          return () => h('p', state.value?.data.label)
        }),
      )
      binding.provide(app, sys)
      app.mount(node('page'))
      strictEqual(pick('b'), 'Beta')
      app.unmount()
    },
  ],
  [
    'unmounting a Vue component while an async ask and view update are in flight cleans up cleanly',
    async () => {
      let deliver!: (u: { ok: true; value: string }) => void
      let resolveAsk!: (v: string) => void
      const s = forNet<{
        systems: { panel: { events: never; asks: { LOAD: { args: {}; answer: string } } } }
        surfaces: {}
        views: { notes: { title: { args: {}; result: string } } }
      }>()
      const panelState = s<{ data: { title: string } }, never, { LOAD: { args: {}; answer: string } }>()({
        data: { title: 'init' },
        follows: (follow) => ({
          title: follow('notes', 'title', {
            args: () => ({}),
            updated: (u) => (u.ok ? { data: { title: u.value } } : undefined),
          }),
        }),
        answers: {
          LOAD: () =>
            new Promise<string>((r) => {
              resolveAsk = r
            }),
        },
      })
      const sys = system({
        side: 'window',
        views: (_f, _v, _a, heard) => {
          deliver = heard
          return () => {}
        },
      })
      const handle = sys.start('panel', panelState)
      const appBinding = vueBinding<{ panel: typeof panelState }>()
      let renders = 0
      const app = createApp(
        defineComponent(() => {
          const { state } = appBinding.useState('panel')
          return () => {
            renders++
            return h('p', state.value.data.title)
          }
        }),
      )
      appBinding.provide(app, sys)
      app.mount(node('page'))
      strictEqual(renders, 1)
      const pendingAsk = sys.ask(handle, 'LOAD', {})
      // Unmount while both the view and ask are still in flight.
      app.unmount()
      const rendersAtUnmount = renders
      deliver({ ok: true, value: 'updated after unmount' })
      resolveAsk('done')
      const outcome = await pendingAsk
      await nextTick()
      strictEqual(outcome.ok, true)
      strictEqual(sys.read(handle).data.title, 'updated after unmount')
      strictEqual(renders, rendersAtUnmount)
    },
  ],
  [
    'provide registers the system under Symbol.for so cross-bundle vue copies share the injection key',
    async () => {
      const sys = system({ side: 'window' })
      const provided = new Map<unknown, unknown>()
      const fakeApp = {
        provide(key: unknown, value: unknown) {
          provided.set(key, value)
          return fakeApp
        },
      }
      vueBinding<{}>().provide(fakeApp as never, sys)
      strictEqual(provided.get(Symbol.for('@apackdev/state/vue/system')), sys)
      sys.stop()
    },
  ],
  [
    'vueBinding(resolve) resolves string surface names while leaving Started child handles untouched',
    async () => {
      const sys = system({ side: 'window' })
      const item = state<{ data: { id: string } }, never>()({ data: { id: given } })
      const board = state<
        { data: { ids: string[]; count: number }; starts: { item: Each<typeof item> } },
        { type: 'INC' }
      >()({
        data: { ids: ['x'], count: 0 },
        starts: (start) => ({ item: start(item, { each: 'ids', given: (id) => ({ id }) }) }),
        on: { INC: (_, { data }) => ({ data: { count: data.count + 1 } }) },
      })
      sys.start('packA/board', board)
      const { provide, useState } = vueBinding<{ board: typeof board }>((name) =>
        name.includes('/') ? name : `packA/${name}`,
      )
      let sendInc!: () => void
      const View = defineComponent({
        setup() {
          const { state: b, send, child } = useState('board')
          const { state: x } = useState(() => child('item', 'x'))
          sendInc = () => send({ type: 'INC' })
          return () => h('div', `${b.value.data.count}:${x.value?.data.id ?? ''}`)
        },
      })
      const host = node('root')
      const app = createApp(View)
      provide(app, sys)
      app.mount(host)
      strictEqual(shown(host), '0:x')
      sendInc()
      await nextTick()
      strictEqual(shown(host), '1:x')
      app.unmount()
      sys.stop()
    },
  ],
  [
    'vueBinding(resolve) memoizes resolved names per binding and fails fast on empty or non-string results',
    async () => {
      const sys = system({ side: 'window' })
      const box = state<{ data: { label: string } }, never>()({ data: { label: given } })
      sys.start('epoch1/box', box, { label: 'one' })
      sys.start('epoch2/box', box, { label: 'two' })

      let epoch = 1
      let calls = 0
      const unstable = vueBinding<{ box: typeof box }>((name) => {
        calls += 1
        return `epoch${epoch}/${name}`
      })
      const Pair = defineComponent({
        setup() {
          const a = unstable.useState('box')
          epoch = 2
          const b = unstable.useState('box')
          return () => h('div', `${a.state.value.data.label}:${b.state.value.data.label}`)
        },
      })
      const host = node('root')
      const app = createApp(Pair)
      unstable.provide(app, sys)
      app.mount(host)
      strictEqual(shown(host), 'one:one')
      strictEqual(calls, 1)
      app.unmount()

      for (const bad of [() => '', () => 123 as unknown as string]) {
        const broken = vueBinding<{ box: typeof box }>(bad)
        const errors: unknown[] = []
        const badApp = createApp(
          defineComponent(() => {
            broken.useState('box')
            return () => h('p')
          }),
        )
        badApp.config.errorHandler = (error) => {
          errors.push(error)
        }
        badApp.config.warnHandler = () => {}
        broken.provide(badApp, sys)
        badApp.mount(node('bad'))
        strictEqual(errors.length, 1)
        ok(/non-empty string/.test(String(errors[0])), String(errors[0]))
        badApp.unmount()
      }
      sys.stop()
    },
  ],
  [
    'Vue mirror pending and armed match kernel prototypes, stay read-only, and expose reactive shallow maps',
    async () => {
      const { sys, handle, provide, useState, defects } = makeProtoVueFixture()
      let capturedPending: unknown
      let capturedArmed: unknown
      const View = defineComponent({
        setup() {
          const { state } = useState('form')
          capturedPending = state.value.pending
          capturedArmed = state.value.armed
          return () => h('div', Object.keys(state.value.pending.work).join(','))
        },
      })
      const host = node('root')
      const app = createApp(View)
      provide(app, sys)
      app.mount(host)
      const snap = sys.read(handle)
      strictEqual(Object.getPrototypeOf(capturedPending), Object.getPrototypeOf(snap.pending))
      strictEqual(Object.getPrototypeOf(capturedArmed), Object.getPrototypeOf(snap.armed))
      const work = (capturedPending as { work: Record<string, boolean> }).work
      strictEqual(Object.getPrototypeOf(work), null)
      strictEqual(Object.getPrototypeOf((capturedArmed as { t: object }).t), null)
      throws(() => {
        work['__proto__'] = true
      }, TypeError)
      throws(() => {
        delete work['a']
      }, TypeError)
      throws(() => {
        Object.defineProperty(work, 'x', { value: true })
      }, TypeError)
      throws(() => {
        Object.setPrototypeOf(work, Object.prototype)
      }, TypeError)
      throws(() => {
        Object.preventExtensions(work)
      }, TypeError)
      throws(() => {
        Object.freeze(work)
      }, TypeError)
      deepStrictEqual(Object.keys(work), [])
      strictEqual(isReactive(capturedPending), true)
      strictEqual(isShallow(capturedPending), false)
      strictEqual(isReactive(work), true)
      strictEqual(isShallow(work), true)
      app.unmount()
      deepStrictEqual(defects, [])
      sys.stop()
    },
  ],
  [
    'Vue mirror tracks and clears each keys (__proto__, hasOwnProperty, toString) with per-key granularity',
    async () => {
      const { sys, handle, provide, useState, defects } = makeProtoVueFixture()
      let listRenders = 0
      let directToStringRenders = 0
      let directProtoRenders = 0
      let directHasOwnRenders = 0
      let capturedPending: unknown
      const View = defineComponent({
        setup() {
          const { state } = useState('form')
          capturedPending = state.value.pending
          return () => {
            listRenders++
            const p = state.value.pending.work
            const a = state.value.armed.t
            return h(
              'div',
              `p:${Object.keys(p).sort().join(',')}:${String('__proto__' in p)}:${String('hasOwnProperty' in p)}|a:${Object.keys(a).sort().join(',')}:${String('__proto__' in a)}:${String('hasOwnProperty' in a)}`,
            )
          }
        },
      })
      const direct = (label: string, key: 'toString' | '__proto__' | 'hasOwnProperty', bump: () => void) =>
        defineComponent({
          setup() {
            const { state } = useState('form')
            return () => {
              bump()
              return h('span', `|${label}:${String(state.value.pending.work[key])}:${String(state.value.armed.t[key])}`)
            }
          },
        })
      const DirectToString = direct('ts', 'toString', () => directToStringRenders++)
      const DirectProto = direct('pr', '__proto__', () => directProtoRenders++)
      const DirectHasOwn = direct('ho', 'hasOwnProperty', () => directHasOwnRenders++)
      const host = node('root')
      const app = createApp(
        defineComponent(() => () => h('section', [h(View), h(DirectToString), h(DirectProto), h(DirectHasOwn)])),
      )
      provide(app, sys)
      app.mount(host)
      let pendingWatchFires = 0
      const stopPendingWatch = watch(capturedPending as object, () => {
        pendingWatchFires++
      })
      strictEqual(
        shown(host),
        'p::false:false|a::false:false|ts:undefined:undefined|pr:undefined:undefined|ho:undefined:undefined',
      )
      deepStrictEqual([listRenders, directToStringRenders, directProtoRenders, directHasOwnRenders], [1, 1, 1, 1])

      sys.send(handle, { type: 'START', key: 'toString' })
      await nextTick()
      strictEqual(
        shown(host),
        'p:toString:false:false|a:toString:false:false|ts:true:true|pr:undefined:undefined|ho:undefined:undefined',
      )
      deepStrictEqual([listRenders, directToStringRenders, directProtoRenders, directHasOwnRenders], [2, 2, 1, 1])

      sys.send(handle, { type: 'START', key: '__proto__' })
      await nextTick()
      strictEqual(
        shown(host),
        'p:__proto__,toString:true:false|a:__proto__,toString:true:false|ts:true:true|pr:true:true|ho:undefined:undefined',
      )
      deepStrictEqual([listRenders, directToStringRenders, directProtoRenders, directHasOwnRenders], [3, 2, 2, 1])

      sys.send(handle, { type: 'START', key: 'hasOwnProperty' })
      await nextTick()
      strictEqual(
        shown(host),
        'p:__proto__,hasOwnProperty,toString:true:true|a:__proto__,hasOwnProperty,toString:true:true|ts:true:true|pr:true:true|ho:true:true',
      )
      deepStrictEqual([listRenders, directToStringRenders, directProtoRenders, directHasOwnRenders], [4, 2, 2, 2])

      sys.send(handle, { type: 'STOP', key: 'hasOwnProperty' })
      await nextTick()
      strictEqual(
        shown(host),
        'p:__proto__,toString:true:false|a:__proto__,toString:true:false|ts:true:true|pr:true:true|ho:undefined:undefined',
      )
      deepStrictEqual([listRenders, directToStringRenders, directProtoRenders, directHasOwnRenders], [5, 2, 2, 3])

      sys.send(handle, { type: 'STOP', key: '__proto__' })
      await nextTick()
      strictEqual(
        shown(host),
        'p:toString:false:false|a:toString:false:false|ts:true:true|pr:undefined:undefined|ho:undefined:undefined',
      )
      deepStrictEqual([listRenders, directToStringRenders, directProtoRenders, directHasOwnRenders], [6, 2, 3, 3])

      sys.send(handle, { type: 'STOP', key: 'toString' })
      await nextTick()
      strictEqual(
        shown(host),
        'p::false:false|a::false:false|ts:undefined:undefined|pr:undefined:undefined|ho:undefined:undefined',
      )
      deepStrictEqual([listRenders, directToStringRenders, directProtoRenders, directHasOwnRenders], [7, 3, 3, 3])
      strictEqual(pendingWatchFires, 6)
      stopPendingWatch()
      app.unmount()
      deepStrictEqual(defects, [])
      sys.stop()
    },
  ],
  [
    'synchronous send inside an effect does not leak follow() key scans, and late-mounted mirrors show active __proto__ keys',
    async () => {
      const { sys, handle, provide, useState, defects } = makeProtoVueFixture()
      const DirectProto = defineComponent({
        setup() {
          const { state } = useState('form')
          return () =>
            h(
              'span',
              `|pr:${String(state.value.pending.work['__proto__'])}:${String(state.value.armed.t['__proto__'])}`,
            )
        },
      })
      const mountApp = createApp(DirectProto)
      provide(mountApp, sys)
      mountApp.mount(node('active'))
      let leakRuns = 0
      const leakRunner = effect(() => {
        leakRuns++
        if (leakRuns === 1) sys.send(handle, { type: 'START', key: 'sync-a' })
      })
      sys.send(handle, { type: 'START', key: 'sync-b' })
      sys.send(handle, { type: 'STOP', key: 'sync-a' })
      sys.send(handle, { type: 'STOP', key: 'sync-b' })
      strictEqual(leakRuns, 1)
      stop(leakRunner)
      mountApp.unmount()

      sys.send(handle, { type: 'START', key: '__proto__' })
      const lateHost = node('late')
      const lateApp = createApp(DirectProto)
      provide(lateApp, sys)
      lateApp.mount(lateHost)
      strictEqual(shown(lateHost), '|pr:true:true')
      sys.send(handle, { type: 'STOP', key: '__proto__' })
      await nextTick()
      strictEqual(shown(lateHost), '|pr:undefined:undefined')
      lateApp.unmount()
      deepStrictEqual(defects, [])
      sys.stop()
    },
  ],
  [
    'Vue mirror updates transitions and data edits on states started under refs toString and __proto__',
    async () => {
      const { sys, protoNet, defects } = makeProtoVueFixture()
      const mover = protoNet<{ data: { n: number }; states: { a: {}; b: {} } }, { type: 'GO' } | { type: 'BUMP' }>()({
        data: { n: 0 },
        initial: 'a',
        on: {
          GO: () => ({ at: 'b' }),
          BUMP: () => ({
            data: (d) => {
              d.n++
            },
          }),
        },
        states: { a: {}, b: {} },
      })
      const toStrRef = sys.start('toString', mover)
      const protoRef = sys.start('__proto__', mover)
      const refBind = vueBinding<{ toString: typeof mover; ['__proto__']: typeof mover }>()
      const RefView = defineComponent({
        setup() {
          const s1 = refBind.useState('toString')
          const s2 = refBind.useState('__proto__')
          return () =>
            h('div', `${s1.state.value.at}:${s1.state.value.data.n}|${s2.state.value.at}:${s2.state.value.data.n}`)
        },
      })
      const refHost = node('refs')
      const refApp = createApp(RefView)
      refBind.provide(refApp, sys)
      refApp.mount(refHost)
      strictEqual(shown(refHost), 'a:0|a:0')
      sys.send(toStrRef, { type: 'GO' })
      sys.send(protoRef, { type: 'BUMP' })
      await nextTick()
      strictEqual(shown(refHost), 'b:0|a:1')
      sys.send(toStrRef, { type: 'BUMP' })
      sys.send(protoRef, { type: 'GO' })
      await nextTick()
      strictEqual(shown(refHost), 'b:1|b:1')
      refApp.unmount()
      deepStrictEqual(defects, [])
      sys.stop()
    },
  ],
  [
    'Vue mirror isolates declared call and arm names __proto__, hasOwnProperty, toString, and valueOf per component',
    async () => {
      const { sys, protoNet, defects } = makeProtoVueFixture()
      const protoNamed = protoNet<
        {
          calls: { ['__proto__']: 'each'; hasOwnProperty: 'single' }
          arms: { ['__proto__']: 'each'; hasOwnProperty: 'each'; toString: 'each'; valueOf: 'single' }
        },
        {
          type: 'ACT'
          which: 'protoArm' | 'hasOwnArm' | 'toStringArm' | 'valueOfArm' | 'protoCall' | 'hasOwnCall' | 'clearProtoArm'
        }
      >()({
        calls: ({ each, single }) => ({
          ['__proto__']: each('svc', 'WORK', { args: (k) => ({ k }), done: () => undefined }),
          hasOwnProperty: single('svc', 'WORK', { args: () => ({ k: 's' }), done: () => undefined }),
        }),
        arms: ({ each, single }) => ({
          ['__proto__']: each({ after: 10_000 }),
          hasOwnProperty: each({ after: 10_000 }),
          toString: each({ after: 10_000 }),
          valueOf: single({ after: 10_000 }),
        }),
        on: {
          ACT: ({ which }, { arm, disarm, call }) => {
            if (which === 'protoArm') arm('__proto__', 'k1')
            else if (which === 'clearProtoArm') disarm('__proto__', 'k1')
            else if (which === 'hasOwnArm') arm('hasOwnProperty', 'k2')
            else if (which === 'toStringArm') arm('toString', 'k3')
            else if (which === 'valueOfArm') arm('valueOf')
            else if (which === 'protoCall') call('__proto__', 'c1')
            else call('hasOwnProperty')
          },
        },
      })
      const namedHandle = sys.start('named', protoNamed)
      const namedBind = vueBinding<{ named: typeof protoNamed }>()
      const counts = { pa: 0, ha: 0, ta: 0, va: 0, pc: 0, hc: 0 }
      let namedState!: ReturnType<typeof namedBind.useState<'named'>>['state']
      const slot = (key: keyof typeof counts, render: (s: typeof namedState) => string, capture = false) =>
        defineComponent({
          setup() {
            const { state } = namedBind.useState('named')
            if (capture) namedState = state
            return () => {
              counts[key]++
              return h('span', render(state))
            }
          },
        })
      const namedHost = node('named')
      const namedApp = createApp(
        defineComponent(
          () => () =>
            h('div', [
              h(slot('pa', (s) => `pa:${String(s.value.armed['__proto__'].k1)}`, true)),
              h(slot('ha', (s) => `|ha:${String(s.value.armed.hasOwnProperty.k2)}`)),
              h(slot('ta', (s) => `|ta:${String(s.value.armed.toString.k3)}`)),
              h(slot('va', (s) => `|va:${String(s.value.armed.valueOf)}`)),
              h(slot('pc', (s) => `|pc:${String(s.value.pending['__proto__'].c1)}`)),
              h(slot('hc', (s) => `|hc:${String(s.value.pending.hasOwnProperty)}`)),
            ]),
        ),
      )
      namedBind.provide(namedApp, sys)
      namedApp.mount(namedHost)
      strictEqual(shown(namedHost), 'pa:undefined|ha:undefined|ta:undefined|va:false|pc:undefined|hc:false')
      deepStrictEqual(counts, { pa: 1, ha: 1, ta: 1, va: 1, pc: 1, hc: 1 })

      sys.send(namedHandle, { type: 'ACT', which: 'protoArm' })
      await nextTick()
      strictEqual(shown(namedHost), 'pa:true|ha:undefined|ta:undefined|va:false|pc:undefined|hc:false')
      deepStrictEqual(counts, { pa: 2, ha: 1, ta: 1, va: 1, pc: 1, hc: 1 })
      throws(() => {
        ;(namedState.value.armed['__proto__'] as Record<string, boolean>).k1 = false
      }, TypeError)

      sys.send(namedHandle, { type: 'ACT', which: 'clearProtoArm' })
      await nextTick()
      strictEqual(shown(namedHost), 'pa:undefined|ha:undefined|ta:undefined|va:false|pc:undefined|hc:false')
      deepStrictEqual(counts, { pa: 3, ha: 1, ta: 1, va: 1, pc: 1, hc: 1 })

      sys.send(namedHandle, { type: 'ACT', which: 'hasOwnArm' })
      await nextTick()
      strictEqual(shown(namedHost), 'pa:undefined|ha:true|ta:undefined|va:false|pc:undefined|hc:false')
      deepStrictEqual(counts, { pa: 3, ha: 2, ta: 1, va: 1, pc: 1, hc: 1 })
      throws(() => {
        ;(namedState.value.armed.hasOwnProperty as Record<string, boolean>).k2 = false
      }, TypeError)

      sys.send(namedHandle, { type: 'ACT', which: 'toStringArm' })
      await nextTick()
      strictEqual(shown(namedHost), 'pa:undefined|ha:true|ta:true|va:false|pc:undefined|hc:false')
      deepStrictEqual(counts, { pa: 3, ha: 2, ta: 2, va: 1, pc: 1, hc: 1 })

      sys.send(namedHandle, { type: 'ACT', which: 'valueOfArm' })
      await nextTick()
      strictEqual(shown(namedHost), 'pa:undefined|ha:true|ta:true|va:true|pc:undefined|hc:false')
      deepStrictEqual(counts, { pa: 3, ha: 2, ta: 2, va: 2, pc: 1, hc: 1 })

      sys.send(namedHandle, { type: 'ACT', which: 'protoCall' })
      await nextTick()
      strictEqual(shown(namedHost), 'pa:undefined|ha:true|ta:true|va:true|pc:true|hc:false')
      deepStrictEqual(counts, { pa: 3, ha: 2, ta: 2, va: 2, pc: 2, hc: 1 })

      sys.send(namedHandle, { type: 'ACT', which: 'hasOwnCall' })
      await nextTick()
      strictEqual(shown(namedHost), 'pa:undefined|ha:true|ta:true|va:true|pc:true|hc:true')
      deepStrictEqual(counts, { pa: 3, ha: 2, ta: 2, va: 2, pc: 2, hc: 2 })

      strictEqual('k1' in Object.prototype, false)
      strictEqual('k2' in Object.prototype.hasOwnProperty, false)
      strictEqual('k3' in Object.prototype.toString, false)
      namedApp.unmount()
      deepStrictEqual(defects, [])
      sys.stop()
    },
  ],
  [
    'Vue mirror keeps __proto__ and hasOwnProperty data fields reactive, shallow, and read-only',
    async () => {
      const { sys, protoNet, defects } = makeProtoVueFixture()
      const protoData = protoNet<{ data: { ['__proto__']: number; hasOwnProperty: string } }, { type: 'INC' }>()({
        data: { ['__proto__']: 1, hasOwnProperty: 'init' },
        on: {
          INC: () => ({
            data: (d) => {
              d['__proto__']++
              d.hasOwnProperty = 'next'
            },
          }),
        },
      })
      const pdHandle = sys.start('protoData', protoData)
      const pdBind = vueBinding<{ protoData: typeof protoData }>()
      let pdRenders = 0
      let pdData!: Record<string, unknown>
      const PdView = defineComponent({
        setup() {
          const { state } = pdBind.useState('protoData')
          pdData = state.value.data as Record<string, unknown>
          return () => {
            pdRenders++
            return h(
              'div',
              `${String(state.value.data['__proto__'])}:${String(state.value.data.hasOwnProperty)}:${Object.keys(state.value.data).sort().join(',')}`,
            )
          }
        },
      })
      const pdHost = node('pd')
      const pdApp = createApp(PdView)
      pdBind.provide(pdApp, sys)
      pdApp.mount(pdHost)
      strictEqual(shown(pdHost), '1:init:__proto__,hasOwnProperty')
      strictEqual(Object.getPrototypeOf(pdData), Object.prototype)
      strictEqual(isReactive(pdData), true)
      strictEqual(isShallow(pdData), true)
      strictEqual(pdData.toString, Object.prototype.toString)
      strictEqual('toString' in pdData, true)
      strictEqual(Object.getOwnPropertyDescriptor(pdData, '__proto__')?.writable, false)
      throws(() => {
        pdData['__proto__'] = 99
      }, TypeError)
      throws(() => {
        Object.freeze(pdData)
      }, TypeError)
      deepStrictEqual(Object.keys(pdData).sort(), ['__proto__', 'hasOwnProperty'])
      let keysEffectRuns = 0
      const keysRunner = effect(() => {
        keysEffectRuns++
        Object.keys(pdData)
      })
      let dataWatchFires = 0
      const stopDataWatch = watch(pdData, () => {
        dataWatchFires++
      })
      sys.send(pdHandle, { type: 'INC' })
      await nextTick()
      strictEqual(shown(pdHost), '2:next:__proto__,hasOwnProperty')
      strictEqual(pdRenders, 2)
      strictEqual(keysEffectRuns, 1)
      strictEqual(dataWatchFires, 2)
      stop(keysRunner)
      stopDataWatch()
      pdApp.unmount()
      deepStrictEqual(defects, [])
      sys.stop()
    },
  ],
  [
    'stopping a top-level state retains its last committed snapshot across Vue teardown without throwing',
    async () => {
      const sys = system({ side: 'window' })
      const handle = sys.start('board', board)
      sys.send(handle, { type: 'RETITLE', title: 'Updated' })
      sys.send(handle, { type: 'CLOSE' })

      const errors: unknown[] = []
      const lifecycleReads: string[] = []
      let syncWatchCalls = 0
      const tick = ref(0)
      let capturedState!: ReturnType<typeof binding.useState<'board'>>['state']
      let capturedSend!: ReturnType<typeof binding.useState<'board'>>['send']
      let summary!: ComputedRef<string>

      const View = defineComponent({
        setup() {
          const { state, send } = binding.useState('board')
          capturedState = state
          capturedSend = send
          summary = computed(() => `${state.value.at}:${state.value.data.title}`)
          runtime.watch(
            () => state.value.data.title,
            () => {
              syncWatchCalls++
            },
            { flush: 'sync' },
          )
          onBeforeUnmount(() => {
            lifecycleReads.push(`before:${state.value.at}:${state.value.data.title}`)
          })
          onUnmounted(() => {
            lifecycleReads.push(`after:${state.value.at}:${state.value.data.title}`)
          })
          return () => h('p', `${state.value.at}:${state.value.data.title}:${tick.value}`)
        },
      })

      const host = node('root')
      const app = createApp(View)
      app.config.errorHandler = (error) => errors.push(error)
      binding.provide(app, sys)
      app.mount(host)
      strictEqual(isRef(capturedState), true)
      strictEqual(isReadonly(capturedState), true)
      strictEqual(shown(host), 'closed:Updated:0')
      strictEqual(summary.value, 'closed:Updated')

      sys.stop(handle)
      strictEqual(sys.read(handle), undefined)
      strictEqual(syncWatchCalls, 0)
      strictEqual(capturedState.value.at, 'closed')
      strictEqual(capturedState.value.data.title, 'Updated')
      strictEqual(summary.value, 'closed:Updated')

      capturedSend({ type: 'RETITLE', title: 'Ignored' })
      strictEqual(capturedState.value.data.title, 'Updated')

      tick.value++
      await nextTick()
      strictEqual(shown(host), 'closed:Updated:1')

      app.unmount()
      deepStrictEqual(lifecycleReads, ['before:closed:Updated', 'after:closed:Updated'])
      deepStrictEqual(errors, [])
      strictEqual(mirrors(sys).size, 0)
    },
  ],
  [
    'stopping a top-level surface synchronously before its parent unmounts it causes no sync errors',
    async () => {
      const shell = state<{ data: { open: boolean } }, { type: 'HIDE' }>()({
        data: { open: true },
        on: { HIDE: () => ({ data: { open: false } }) },
      })
      const sys = system({ side: 'window' })
      const shellHandle = sys.start('shell', shell)
      const boardHandle = sys.start('board', board)
      sys.send(boardHandle, { type: 'RETITLE', title: 'Live' })

      const appBind = vueBinding<{ shell: typeof shell; board: typeof board }>()
      const errors: unknown[] = []
      let childUnmounted = false

      const Surface = defineComponent({
        setup() {
          const { state: b } = appBind.useState('board')
          runtime.watch(
            () => b.value.data.title,
            () => {},
            { flush: 'sync' },
          )
          onUnmounted(() => {
            childUnmounted = true
          })
          return () => h('div', `${b.value.at}:${b.value.data.title}`)
        },
      })
      const Root = defineComponent({
        setup() {
          const { state: s } = appBind.useState('shell')
          return () => (s.value.data.open ? h(Surface) : h('span', 'closed'))
        },
      })

      const host = node('root')
      const app = createApp(Root)
      app.config.errorHandler = (error) => errors.push(error)
      appBind.provide(app, sys)
      app.mount(host)
      strictEqual(shown(host), 'open:Live')

      sys.stop(boardHandle)
      sys.send(shellHandle, { type: 'HIDE' })
      strictEqual(sys.read(boardHandle), undefined)
      deepStrictEqual(errors, [])

      await nextTick()
      strictEqual(childUnmounted, true)
      strictEqual(shown(host), 'closed')
      deepStrictEqual(errors, [])
      strictEqual(mirrors(sys).size, 1)

      app.unmount()
      strictEqual(mirrors(sys).size, 0)
      sys.stop()
    },
  ],
  [
    'restarting a stopped top-level state while mounted updates state to the new live instance',
    async () => {
      const sys = system({ side: 'window' })
      const first = sys.start('board', board)
      sys.send(first, { type: 'RETITLE', title: 'First' })

      let capturedState!: ReturnType<typeof binding.useState<'board'>>['state']
      const View = defineComponent({
        setup() {
          const { state } = binding.useState('board')
          capturedState = state
          return () => h('p', state.value.data.title)
        },
      })
      const host = node('root')
      const app = createApp(View)
      binding.provide(app, sys)
      app.mount(host)
      strictEqual(shown(host), 'First')

      sys.stop(first)
      await nextTick()
      strictEqual(shown(host), 'First')

      const second = sys.start('board', board)
      // Synchronous flush updates the snapshot immediately before Vue's next tick.
      strictEqual(capturedState.value.data.title, 'Board')
      await nextTick()
      strictEqual(shown(host), 'Board')

      sys.send(second, { type: 'RETITLE', title: 'Second' })
      await nextTick()
      strictEqual(shown(host), 'Second')

      app.unmount()
      strictEqual(mirrors(sys).size, 0)
      sys.stop()
    },
  ],
  [
    'stopping a Started child transitions cleanly to undefined while mounted, and switching to a live child updates',
    async () => {
      const sys = system({ side: 'window' })
      const handle = sys.start('board', board)
      sys.send(handle, { type: 'ADD', id: 'a', label: 'Alpha' })
      sys.send(handle, { type: 'ADD', id: 'b', label: 'Beta' })

      const picked = ref('a')
      let readChild!: () => { readonly data: { readonly label: string; readonly bumps: number } } | undefined
      let bumpChild!: () => void
      const View = defineComponent({
        setup() {
          const { child } = binding.useState('board')
          const { state, send } = binding.useState(() => child('card', picked.value))
          readChild = () => state.value
          bumpChild = () => send({ type: 'BUMP' })
          return () => h('p', state.value ? `${state.value.data.label} ${state.value.data.bumps}` : 'nothing')
        },
      })

      const host = node('root')
      const app = createApp(View)
      binding.provide(app, sys)
      app.mount(host)
      strictEqual(shown(host), 'Alpha 0')

      // Sending through the Started child binding routes to the current ref.
      bumpChild()
      await nextTick()
      strictEqual(shown(host), 'Alpha 1')

      // Removing card 'a' while mounted transitions the Started child to undefined.
      sys.send(handle, { type: 'REMOVE', id: 'a' })
      strictEqual(readChild(), undefined)
      await nextTick()
      strictEqual(shown(host), 'nothing')

      // Switching the getter to a live child updates cleanly and send follows the new ref.
      picked.value = 'b'
      strictEqual(readChild()?.data.label, 'Beta')
      bumpChild()
      await nextTick()
      strictEqual(shown(host), 'Beta 1')

      // Stopping the parent top-level state also transitions its Started child to undefined.
      sys.stop(handle)
      strictEqual(readChild(), undefined)
      await nextTick()
      strictEqual(shown(host), 'nothing')

      app.unmount()
      strictEqual(mirrors(sys).size, 0)
    },
  ],
  [
    'a long-lived mirror or Started child never leaks stale pre-stop snapshots into a newly mounted top-level useState',
    async () => {
      const sys = system({ side: 'window' })
      const handle = sys.start('board', board)
      sys.send(handle, { type: 'RETITLE', title: 'Stale' })
      sys.send(handle, { type: 'ADD', id: 'a', label: 'Alpha' })

      // 1. mirror(sys, handle) + Started child + sys.stop() followed by mounting a new useState('board')
      //    does NOT see a stale snapshot.
      const heldBoard = mirror(sys, handle)
      const cardHandle = sys.child(handle, 'card', 'a')
      const childHost = node('child')
      const childApp = createApp(
        defineComponent({
          setup() {
            const { state } = binding.useState(() => cardHandle)
            return () => h('p', state.value ? state.value.data.label : 'gone')
          },
        }),
      )
      binding.provide(childApp, sys)
      childApp.mount(childHost)
      strictEqual(shown(childHost), 'Alpha')
      const sharedCard = mirrors(sys).acquire(cardHandle.ref)
      strictEqual(sharedCard.box.now?.data.label, 'Alpha')

      sys.stop(handle)
      await nextTick()
      strictEqual(heldBoard.value as unknown, undefined)
      strictEqual(shown(childHost), 'gone')
      strictEqual(sharedCard.box.now, undefined)

      let mountedState: unknown = 'unset'
      const Probe = defineComponent({
        setup() {
          const { state } = binding.useState('board')
          mountedState = state.value
          return () => h('p', state.value ? state.value.data.title : 'none')
        },
      })
      const probeHost = node('probe')
      const probeApp = createApp(Probe)
      binding.provide(probeApp, sys)
      probeApp.mount(probeHost)
      strictEqual(mountedState, undefined)
      strictEqual(shown(probeHost), 'none')
      probeApp.unmount()
      childApp.unmount()
      mirrors(sys).release(sharedCard)
      heldBoard.stop()
      strictEqual(mirrors(sys).size, 0)

      // 2. mirror + useState('board') with onUnmounted reading state.value.data.title -> sys.stop() -> app.unmount():
      //    no crash during teardown even while mirror keeps the shared mirror alive, and a later useState sees undefined.
      const handle2 = sys.start('board', board)
      sys.send(handle2, { type: 'RETITLE', title: 'Live2' })
      const held2 = mirror(sys, handle2)
      const errors2: unknown[] = []
      const unmountedReads2: string[] = []
      const liveHost = node('live')
      const liveApp = createApp(
        defineComponent({
          setup() {
            const { state } = binding.useState('board')
            onUnmounted(() => {
              unmountedReads2.push(state.value.data.title)
            })
            return () => h('p', state.value.data.title)
          },
        }),
      )
      liveApp.config.errorHandler = (error) => errors2.push(error)
      binding.provide(liveApp, sys)
      liveApp.mount(liveHost)
      strictEqual(shown(liveHost), 'Live2')

      sys.stop(handle2)
      await nextTick()
      strictEqual(held2.value as unknown, undefined)
      strictEqual(shown(liveHost), 'Live2')

      liveApp.unmount()
      deepStrictEqual(unmountedReads2, ['Live2'])
      deepStrictEqual(errors2, [])
      strictEqual(mirrors(sys).size, 1)

      mountedState = 'unset'
      const afterHost = node('after')
      const afterApp = createApp(Probe)
      binding.provide(afterApp, sys)
      afterApp.mount(afterHost)
      strictEqual(mountedState, undefined)
      strictEqual(shown(afterHost), 'none')
      afterApp.unmount()
      held2.stop()
      strictEqual(mirrors(sys).size, 0)

      // 3. mirror + useState while live: unmounting useState while still live preserves state.value in onUnmounted,
      //    and a subsequent sys.stop() leaves no stale snapshot for a later useState.
      const handle3 = sys.start('board', board)
      sys.send(handle3, { type: 'RETITLE', title: 'Live3' })
      const held3 = mirror(sys, handle3)
      const unmountedReads3: string[] = []
      const liveUnmountApp = createApp(
        defineComponent({
          setup() {
            const { state } = binding.useState('board')
            onUnmounted(() => {
              unmountedReads3.push(state.value.data.title)
            })
            return () => h('p', state.value.data.title)
          },
        }),
      )
      binding.provide(liveUnmountApp, sys)
      liveUnmountApp.mount(node('live3'))
      liveUnmountApp.unmount()
      deepStrictEqual(unmountedReads3, ['Live3'])

      sys.stop(handle3)
      mountedState = 'unset'
      const afterHost3 = node('after3')
      const afterApp3 = createApp(Probe)
      binding.provide(afterApp3, sys)
      afterApp3.mount(afterHost3)
      strictEqual(mountedState, undefined)
      strictEqual(shown(afterHost3), 'none')
      afterApp3.unmount()
      held3.stop()
      strictEqual(mirrors(sys).size, 0)
    },
  ],
  [
    'parent passing useState state to child survives stop and unmount with sync watcher and onBeforeUnmount while mirror is alive',
    async () => {
      const sys = system({ side: 'window' })
      const handle = sys.start('board', board)
      sys.send(handle, { type: 'RETITLE', title: 'ParentLive' })
      const held = mirror(sys, handle)

      const errors: unknown[] = []
      const childReads: string[] = []
      let childWatchCalls = 0
      const Child = defineComponent({
        props: {
          boardState: {
            type: Object as () => ReturnType<typeof binding.useState<'board'>>['state'],
            required: true,
          },
        },
        setup(props) {
          runtime.watch(
            () => props.boardState.value.data.title,
            () => {
              childWatchCalls++
            },
            { flush: 'sync' },
          )
          onBeforeUnmount(() => {
            childReads.push(`before:${props.boardState.value.data.title}`)
          })
          onUnmounted(() => {
            childReads.push(`after:${props.boardState.value.data.title}`)
          })
          return () => h('span', props.boardState.value.data.title)
        },
      })
      const Parent = defineComponent({
        setup() {
          const { state } = binding.useState('board')
          return () => h(Child, { boardState: state })
        },
      })

      const host = node('root')
      const app = createApp(Parent)
      app.config.errorHandler = (error) => errors.push(error)
      binding.provide(app, sys)
      app.mount(host)
      strictEqual(shown(host), 'ParentLive')

      sys.stop(handle)
      strictEqual(held.value as unknown, undefined)
      strictEqual(childWatchCalls, 0)

      app.unmount()
      deepStrictEqual(childReads, ['before:ParentLive', 'after:ParentLive'])
      strictEqual(childWatchCalls, 0)
      deepStrictEqual(errors, [])

      held.stop()
      strictEqual(mirrors(sys).size, 0)
    },
  ],
  [
    'child onUnmounted calling sys.stop(handle) while mirror is alive leaves parent onUnmounted reading state cleanly',
    async () => {
      const sys = system({ side: 'window' })
      const handle = sys.start('board', board)
      sys.send(handle, { type: 'RETITLE', title: 'LiveStopInChild' })
      const held = mirror(sys, handle)

      const errors: unknown[] = []
      const order: string[] = []
      const Child = defineComponent({
        setup() {
          onUnmounted(() => {
            order.push('child:stop')
            sys.stop(handle)
          })
          return () => h('span', 'child')
        },
      })
      const Parent = defineComponent({
        setup() {
          const { state } = binding.useState('board')
          onUnmounted(() => {
            order.push(`parent:${state.value.data.title}`)
          })
          return () => h('div', [h('p', state.value.data.title), h(Child)])
        },
      })

      const host = node('root')
      const app = createApp(Parent)
      app.config.errorHandler = (error) => errors.push(error)
      binding.provide(app, sys)
      app.mount(host)
      strictEqual(shown(host), 'LiveStopInChildchild')

      app.unmount()
      strictEqual(held.value as unknown, undefined)
      deepStrictEqual(order, ['child:stop', 'parent:LiveStopInChild'])
      deepStrictEqual(errors, [])

      held.stop()
      strictEqual(mirrors(sys).size, 0)
    },
  ],
  [
    'newly mounted useState while another component retains a pre-stop snapshot sees undefined with zero stale leak',
    async () => {
      const sys = system({ side: 'window' })
      const handle = sys.start('board', board)
      sys.send(handle, { type: 'RETITLE', title: 'SnapshotA' })

      const readsA: string[] = []
      const hostA = node('a')
      const appA = createApp(
        defineComponent({
          setup() {
            const { state } = binding.useState('board')
            onUnmounted(() => {
              readsA.push(state.value.data.title)
            })
            return () => h('p', state.value.data.title)
          },
        }),
      )
      binding.provide(appA, sys)
      appA.mount(hostA)
      strictEqual(shown(hostA), 'SnapshotA')

      sys.stop(handle)
      await nextTick()
      strictEqual(shown(hostA), 'SnapshotA')

      // Mount Component B while Component A is still mounted and retaining its own snapshot.
      let mountedStateB: unknown = 'unset'
      const hostB = node('b')
      const appB = createApp(
        defineComponent({
          setup() {
            const { state } = binding.useState('board')
            mountedStateB = state.value
            return () => h('p', state.value ? state.value.data.title : 'none')
          },
        }),
      )
      binding.provide(appB, sys)
      appB.mount(hostB)
      strictEqual(mountedStateB, undefined)
      strictEqual(shown(hostB), 'none')
      strictEqual(shown(hostA), 'SnapshotA')

      appB.unmount()
      appA.unmount()
      deepStrictEqual(readsA, ['SnapshotA'])
      strictEqual(mirrors(sys).size, 0)
    },
  ],
  [
    'useState mounted while stopped starts undefined, updates on later start, and retains that snapshot across a subsequent stop',
    async () => {
      const sys = system({ side: 'window' })
      let mountedState: unknown = 'unset'
      const unmountedReads: string[] = []
      const host = node('late')
      const app = createApp(
        defineComponent({
          setup() {
            const { state } = binding.useState('board')
            mountedState = state.value
            onUnmounted(() => {
              unmountedReads.push(state.value ? state.value.data.title : 'none')
            })
            return () => h('p', state.value ? state.value.data.title : 'none')
          },
        }),
      )
      binding.provide(app, sys)
      app.mount(host)
      strictEqual(mountedState, undefined)
      strictEqual(shown(host), 'none')

      const handle = sys.start('board', board)
      sys.send(handle, { type: 'RETITLE', title: 'StartedLater' })
      await nextTick()
      strictEqual(shown(host), 'StartedLater')

      sys.stop(handle)
      await nextTick()
      strictEqual(shown(host), 'StartedLater')

      app.unmount()
      deepStrictEqual(unmountedReads, ['StartedLater'])
      strictEqual(mirrors(sys).size, 0)
    },
  ],
  [
    'compiled template component retains top-level snapshot across whole-system sys.stop() and unmounts cleanly',
    async () => {
      const sys = system({ side: 'window' })
      const handle = sys.start('board', board)
      sys.send(handle, { type: 'RETITLE', title: 'TemplateLive' })

      const errors: unknown[] = []
      const unmountedReads: string[] = []
      const tick = ref(0)
      let renders = 0
      const TemplateView = templated(
        `<p>{{ board.at }}:{{ board.data.title }}:{{ tick }}</p>`,
        {
          setup() {
            const { state } = binding.useState('board')
            onUnmounted(() => {
              unmountedReads.push(`${state.value.at}:${state.value.data.title}`)
            })
            return { board: state, tick }
          },
        },
        () => {
          renders++
        },
      )

      const host = node('root')
      const app = createApp(TemplateView)
      app.config.errorHandler = (error) => errors.push(error)
      binding.provide(app, sys)
      app.mount(host)
      strictEqual(shown(host), 'open:TemplateLive:0')
      strictEqual(renders, 1)

      // Whole-system stop: 0 re-renders, template keeps showing its retained snapshot.
      sys.stop()
      await nextTick()
      strictEqual(renders, 1)
      strictEqual(shown(host), 'open:TemplateLive:0')

      // Forced reactive re-render while stopped still reads the retained snapshot without throwing.
      tick.value++
      await nextTick()
      strictEqual(renders, 2)
      strictEqual(shown(host), 'open:TemplateLive:1')

      app.unmount()
      deepStrictEqual(unmountedReads, ['open:TemplateLive'])
      deepStrictEqual(errors, [])
      strictEqual(mirrors(sys).size, 0)
    },
  ],
  [
    'unmounting one of two top-level useState readers after stop keeps the snapshot for the other and preserves onUnmounted reads',
    async () => {
      const sys = system({ side: 'window' })
      const handle = sys.start('board', board)
      sys.send(handle, { type: 'RETITLE', title: 'Shared' })

      const reads: string[] = []
      const Reader = (label: string) =>
        defineComponent({
          setup() {
            const { state } = binding.useState('board')
            onUnmounted(() => {
              reads.push(`${label}:${state.value.data.title}`)
            })
            return () => h('p', `${label}:${state.value.data.title}`)
          },
        })

      const hostA = node('a')
      const hostB = node('b')
      const appA = createApp(Reader('A'))
      const appB = createApp(Reader('B'))
      binding.provide(appA, sys)
      binding.provide(appB, sys)
      appA.mount(hostA)
      appB.mount(hostB)

      sys.stop(handle)
      await nextTick()
      strictEqual(shown(hostA), 'A:Shared')
      strictEqual(shown(hostB), 'B:Shared')

      appA.unmount()
      deepStrictEqual(reads, ['A:Shared'])
      strictEqual(shown(hostB), 'B:Shared')

      appB.unmount()
      deepStrictEqual(reads, ['A:Shared', 'B:Shared'])
      strictEqual(mirrors(sys).size, 0)
    },
  ],
  [
    'vue-router recipe: atomic multi-field sync handles deep-link given + initial(data), push vs replace on 404 normalization, async guard aborts, and sys.stop()',
    async () => {
      type Panel = 'chat' | 'diff'
      type RouteSlice = { readonly id: string | null; readonly panel: Panel }
      type ThreadsShape = {
        data: { selectedId: string | null; panel: Panel; historyMode: 'push' | 'replace' }
        states: { list: {}; detail: {} }
      }
      type ThreadsEvent =
        | { type: 'ROUTE_SYNCED'; id: string | null; panel: Panel }
        | { type: 'OPEN'; id: string; panel: Panel }
        | { type: 'NOT_FOUND' }
      const threadsSurface = state<ThreadsShape, ThreadsEvent>()({
        data: { selectedId: given, panel: given, historyMode: 'push' },
        initial: ({ selectedId }) => (selectedId ? 'detail' : 'list'),
        on: {
          ROUTE_SYNCED: ({ id, panel }) => ({
            at: id ? 'detail' : 'list',
            data: { selectedId: id, panel, historyMode: 'push' },
          }),
          OPEN: ({ id, panel }) => ({
            at: 'detail',
            data: { selectedId: id, panel, historyMode: 'push' },
          }),
          NOT_FOUND: () => ({
            at: 'list',
            data: { selectedId: null, panel: 'chat', historyMode: 'replace' },
          }),
        },
        states: { list: {}, detail: {} },
      })

      // Minimal reactive async vue-router double (params + query, push, replace, back, async beforeEach guard).
      const history: RouteSlice[] = [{ id: 't-42', panel: 'chat' }]
      let index = 0
      const route = ref<{ params: { id?: string }; query: { panel?: string } }>({
        params: { id: 't-42' },
        query: {},
      })
      const readSlice = (): RouteSlice => ({
        id: route.value.params.id ?? null,
        panel: route.value.query.panel === 'diff' ? 'diff' : 'chat',
      })
      const setRoute = (slice: RouteSlice): void => {
        route.value = slice.id
          ? { params: { id: slice.id }, query: slice.panel === 'diff' ? { panel: 'diff' } : {} }
          : { params: {}, query: {} }
      }
      let pushes = 0
      let replaces = 0
      let blockNextNav = false
      const navigate = async (
        kind: 'push' | 'replace',
        target: RouteSlice,
      ): Promise<{ type: 'aborted' } | undefined> => {
        await Promise.resolve()
        if (blockNextNav) {
          blockNextNav = false
          return { type: 'aborted' }
        }
        if (kind === 'push') {
          pushes++
          history.splice(index + 1)
          history.push(target)
          index = history.length - 1
        } else {
          replaces++
          history[index] = target
        }
        setRoute(target)
        return undefined
      }
      const router = {
        push: (target: RouteSlice) => navigate('push', target),
        replace: (target: RouteSlice) => navigate('replace', target),
        back() {
          if (index > 0) {
            index--
            setRoute(history[index]!)
          }
        },
      }

      const initial = readSlice()
      const sys = system({ side: 'window' })
      let sentSteps = 0
      const handle = sys.start('threads', threadsSurface, { selectedId: initial.id, panel: initial.panel })
      strictEqual(sys.read(handle).at, 'detail')
      strictEqual(sys.read(handle).data.selectedId, 't-42')
      strictEqual(sys.read(handle).data.panel, 'chat')

      const threadsBinding = vueBinding<{ threads: typeof threadsSurface }>()
      let sendFromView!: (event: ThreadsEvent) => void
      const equal = (a: RouteSlice, b: RouteSlice): boolean => a.id === b.id && a.panel === b.panel
      const Shell = defineComponent({
        setup() {
          const { state: threads, send } = threadsBinding.useState('threads')
          const trackedSend = (event: ThreadsEvent): void => {
            sentSteps++
            send(event)
          }
          sendFromView = trackedSend
          let active = true
          let latestNav = 0
          runtime.onScopeDispose(() => {
            active = false
          })
          // 1. Route -> state (atomic slice)
          runtime.watch(
            () => readSlice(),
            (next) => {
              const cur: RouteSlice = { id: threads.value.data.selectedId, panel: threads.value.data.panel }
              if (!equal(next, cur)) trackedSend({ type: 'ROUTE_SYNCED', id: next.id, panel: next.panel })
            },
          )
          // 2. State -> route (atomic slice, push vs replace, async guard failure reconciliation)
          runtime.watch(
            () => ({ id: threads.value.data.selectedId, panel: threads.value.data.panel }) as RouteSlice,
            async (next) => {
              if (equal(next, readSlice())) return
              const token = ++latestNav
              const mode = threads.value.data.historyMode
              const failure = await (mode === 'replace' ? router.replace(next) : router.push(next))
              if (!active || token !== latestNav) return
              if (failure) {
                const actual = readSlice()
                const cur: RouteSlice = { id: threads.value.data.selectedId, panel: threads.value.data.panel }
                if (!equal(actual, cur)) trackedSend({ type: 'ROUTE_SYNCED', id: actual.id, panel: actual.panel })
              }
            },
          )
          return () =>
            h('p', `${threads.value.at}:${threads.value.data.selectedId ?? 'none'}:${threads.value.data.panel}`)
        },
      })

      const flushRouter = async (): Promise<void> => {
        await nextTick()
        await Promise.resolve()
        await nextTick()
      }

      const host = node('router-root')
      const app = createApp(Shell)
      threadsBinding.provide(app, sys)
      app.mount(host)
      await flushRouter()
      strictEqual(shown(host), 'detail:t-42:chat')
      strictEqual(pushes, 0)
      strictEqual(replaces, 0)
      strictEqual(sentSteps, 0)

      // Atomic multi-field move changes both id and panel in 1 step and 1 push (no intermediate history entry).
      sendFromView({ type: 'OPEN', id: 't-99', panel: 'diff' })
      await flushRouter()
      strictEqual(shown(host), 'detail:t-99:diff')
      deepStrictEqual(readSlice(), { id: 't-99', panel: 'diff' })
      strictEqual(pushes, 1)
      strictEqual(replaces, 0)
      strictEqual(sentSteps, 1)

      // Async guard cancellation reconciles state cleanly back to the actual route without pushing history.
      blockNextNav = true
      sendFromView({ type: 'OPEN', id: 't-blocked', panel: 'chat' })
      await flushRouter()
      strictEqual(shown(host), 'detail:t-99:diff')
      deepStrictEqual(readSlice(), { id: 't-99', panel: 'diff' })
      strictEqual(pushes, 1)
      strictEqual(sentSteps, 3)

      // 404 normalization replaces the current history entry so Back returns directly to t-42 (no redirect loop).
      sendFromView({ type: 'NOT_FOUND' })
      await flushRouter()
      strictEqual(shown(host), 'list:none:chat')
      deepStrictEqual(readSlice(), { id: null, panel: 'chat' })
      strictEqual(pushes, 1)
      strictEqual(replaces, 1)
      strictEqual(sentSteps, 4)

      router.back()
      await flushRouter()
      strictEqual(shown(host), 'detail:t-42:chat')
      strictEqual(pushes, 1)
      strictEqual(replaces, 1)
      strictEqual(sentSteps, 5)

      // Stopping the system synchronously before unmount leaves watchers teardown-safe.
      sys.stop(handle)
      await flushRouter()
      strictEqual(shown(host), 'detail:t-42:chat')
      router.back()
      await flushRouter()
      strictEqual(shown(host), 'detail:t-42:chat')
      strictEqual(pushes, 1)

      app.unmount()
      strictEqual(mirrors(sys).size, 0)
    },
  ],
]

function makeProtoVueFixture() {
  type ProtoNet = {
    systems: { svc: { events: never; asks: { WORK: { args: { k: string }; answer: string } } } }
    surfaces: {}
    views: {}
  }
  const protoNet = forNet<ProtoNet>()
  const svc = protoNet<{}, never, ProtoNet['systems']['svc']['asks']>()({
    answers: { WORK: () => new Promise(() => {}) },
  })
  const form = protoNet<
    { calls: { work: 'each' }; arms: { t: 'each' } },
    { type: 'START'; key: string } | { type: 'STOP'; key: string }
  >()({
    calls: ({ each }) => ({ work: each('svc', 'WORK', { args: (key) => ({ k: key }), done: () => undefined }) }),
    arms: ({ each }) => ({ t: each({ after: 10_000 }) }),
    on: {
      START: ({ key }, { call, arm }) => {
        call('work', key)
        arm('t', key)
      },
      STOP: ({ key }, { cancel, disarm }) => {
        cancel('work', key)
        disarm('t', key)
      },
    },
  })
  const defects: string[] = []
  const sys = system<ProtoNet>({
    side: 'backend',
    clock: { now: () => 0, after: () => () => {} },
    onDefect: (d) => defects.push(d.message),
  })
  sys.start('svc', svc)
  const handle = sys.start('form', form)
  const { provide, useState } = vueBinding<{ form: typeof form }>()
  return { protoNet, sys, handle, provide, useState, defects }
}

const written_as = (form: typeof written, list: typeof checks): typeof checks =>
  list.map(([name, check]) => [
    `${form}: ${name}`,
    async () => {
      written = form
      await check()
    },
  ])

await run([
  ...written_as('render functions', checks),
  ...written_as('templates', [...checks, ...templateOnly]),
  ...either,
])
