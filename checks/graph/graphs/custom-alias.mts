// States built through aliases of the door (`hostState`, an inline `stateIn<Net>()`, and a bare `state()` whose shape
// is inferred), each found by the type it resolves to, a `State<...>`.
import { stateIn, state } from '../../../package/index.ts'

type HostNet = {
  here: { 'host/settings': { events: { type: 'RELOAD' }; asks: { GET: { args: {}; answer: string } } } }
  peers: {}
  views: {}
}

const hostState = stateIn<HostNet>()

type SettingsShape = {
  data: { theme: string }
  states: { ready: {}; saving: {} }
}

export const settings = hostState<SettingsShape, { type: 'SAVE' }, { GET: { args: {}; answer: string } }>()({
  data: { theme: 'dark' },
  initial: 'ready',
  states: {
    ready: { on: { SAVE: () => ({ at: 'saving' }) } },
    saving: { on: { SAVE: () => ({ at: 'ready' }) } },
  },
  answers: { GET: (_, { data }) => data.theme },
})

type InlineShape = { data: { n: number } }
export const inlineNet = stateIn<HostNet>()<InlineShape, { type: 'PING' }>()({
  data: { n: 0 },
  on: {
    PING: (_, { tell }) => {
      tell('host/settings', { type: 'RELOAD' })
    },
  },
})

export const bare = state()({})
