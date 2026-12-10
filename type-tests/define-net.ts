// `defineNet`: declaring a net once and reusing `net.define(name)`, `net.state`, and `system(net, options)` without
// repeating `<N>`, `{ peers }`, or `this: NetArgsDeclared<N>` hacks. Nothing here runs.
import { defineNet, system, type DefinedNet, type Handle, type State } from '../package/index.ts'

type AppNet = {
  here: {
    editor: {
      events: { type: 'SAVE'; text: string } | { type: 'CLEAR' }
      asks: { WORD_COUNT: { args: { strip?: boolean }; answer: number }; PING: { answer: string } }
    }
    log: { events: { type: 'LINE'; text: string } }
  }
  peers: {
    git: { events: { type: 'SYNC' }; asks: { STATUS: { answer: string } } }
  }
  views: {
    files: { all: { rows: readonly string[] } }
  }
}

export const appNet = defineNet<AppNet>({ peers: { git: true } })
appNet satisfies DefinedNet<AppNet>
appNet.peers satisfies readonly string[]
appNet.resolve('editor') satisfies string

// Missing required peers is refused at `defineNet`
// @ts-expect-error AppNet declares a peer so options with peers are required
export const missingPeers = defineNet<AppNet>()
// @ts-expect-error wrong peer list
export const wrongPeers = defineNet<AppNet>({ peers: {} })

// A net with no peers needs no options
type PeerlessNet = {
  here: { counter: { events: { type: 'INC' } } }
  views: {}
}
export const peerlessNet = defineNet<PeerlessNet>()

// Overlapping here/peer name is refused at `defineNet`
type OverlapNet = {
  here: { git: { events: { type: 'A' } } }
  peers: { git: { events: { type: 'B' } } }
  views: {}
}
// @ts-expect-error overlapping state and peer name
export const overlapNet = defineNet<OverlapNet>({ peers: { git: true } })

// Bad ask (`args: undefined`) in a net is refused directly on `defineNet`
type BadNet = {
  here: { bad: { events: never; asks: { GET: { args: undefined; answer: number } } } }
  views: {}
}
// @ts-expect-error ask declaring args: undefined is refused at defineNet
export const badNet = defineNet<BadNet>()

// `net.define('editor')` inherits `events` and `asks` from `AppNet['here']['editor']`
type EditorShape = { data: { text: string }; states: { idle: {}; saving: {} }; initial: 'idle' }
type EditorInternal = { type: 'FLUSHED' }

export const editor = appNet.define('editor')<EditorShape, EditorInternal>()({
  data: { text: '' },
  initial: 'idle',
  on: {
    SAVE: (event, { tell, raise }) => {
      tell('log', { type: 'LINE', text: event.text })
      tell('git', { type: 'SYNC' })
      raise({ type: 'FLUSHED' })
      // @ts-expect-error unknown state in net
      tell('missing', { type: 'SYNC' })
      // @ts-expect-error wrong event for peer
      tell('git', { type: 'LINE', text: '' })
      return { data: { text: event.text } }
    },
    CLEAR: () => ({ data: { text: '' } }),
    // @ts-expect-error event not in editor's declared events has no contextual type
    UNKNOWN: (event) => void event,
  },
  internal: {
    FLUSHED: () => undefined,
  },
  answers: {
    WORD_COUNT: (args, { data }) => (args.strip ? data.text.trim().length : data.text.length),
    PING: () => 'pong',
    // @ts-expect-error ask not declared on editor has no contextual type
    EXTRA: (args) => args,
  },
  states: { idle: {}, saving: {} },
})

editor satisfies State<EditorShape, AppNet['here']['editor']['events'], AppNet['here']['editor']['asks']>

// `net.define('log')` works for a state with no asks and default shape/internal
export const log = appNet.define('log')<{ data: { lines: readonly string[] } }>()({
  data: { lines: [] },
  on: {
    LINE: (event, { data }) => ({ data: { lines: [...data.lines, event.text] } }),
  },
})

// Unknown name or union of names in `net.define(...)` is refused
// @ts-expect-error unknown state name in here
export const unknownState = appNet.define('nobody')<EditorShape>()({
  data: { text: '' },
  initial: 'idle',
  states: { idle: {}, saving: {} },
})
declare const either: 'editor' | 'log'
// @ts-expect-error union of state names is refused
export const unionState = appNet.define(either)<{}>()({})

// `net.state<S, E, A, I>()(def)` defines any state in the net without repeating <AppNet> or { peers }
export const helperChild = appNet.state<{ data: { n: number } }, { type: 'BUMP' }>()({
  data: { n: 0 },
  on: {
    BUMP: (_event, { data, tell }) => {
      tell('log', { type: 'LINE', text: String(data.n) })
      return { data: { n: data.n + 1 } }
    },
  },
})

// `system(appNet, options)` infers `AppNet` directly without `<AppNet>` or `this` hack
const sys = system(appNet)
const editorHandle: Handle<EditorShape, AppNet['here']['editor']['events'], AppNet['here']['editor']['asks']> =
  sys.start('editor', editor)
void sys.send(editorHandle, { type: 'CLEAR' })
void sys.ask(editorHandle, 'PING')
sys.peer('git', { tell: () => {} })
// @ts-expect-error undeclared peer name
sys.peer('unknown', { tell: () => {} })

// `system(appNet, options)` with explicit options
export const sysWithOptions = system(appNet, { onDefect: () => {} })

// A net with a custom `resolve` cannot be passed to `system(net)` (prevents silent peer/ref mismatch)
export const packNet = defineNet<AppNet>({ peers: { git: true }, resolve: (name) => `pack/${name}` })
packNet satisfies DefinedNet<AppNet, true>
// @ts-expect-error resolving nets must not be passed to system(net)
export const badResolvingSystem = system(packNet)
