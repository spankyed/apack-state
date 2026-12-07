// What a state takes from others, what it raises for itself, and what each is handled under, each refusal under the
// `@ts-expect-error` that fails the build if it compiles. Nothing here runs.
import { state, stateIn } from '../door/index.ts'
import type { System } from '../runtime/index.ts'

type List = { data: { picked: string | null; ticks: number } }
type ListEvent = { type: 'PICK'; id: string } | { type: 'REFRESH' }
type Tick = { type: 'TICK' }
const list = state<List, ListEvent, {}, Tick>()
const data = { picked: null, ticks: 0 }

// holds: handler.events-apart
export const apart = [
  list({
    data,
    on: {
      PICK: (event, { raise }) => (raise({ type: 'TICK' }), raise({ type: 'REFRESH' }), { data: { picked: event.id } }),
      REFRESH: (_event, { raise }) => {
        // @ts-expect-error it raises a tick, or what others may send it, and nothing else
        raise({ type: 'TOCK' })
      },
    },
    internal: { TICK: (_event, { data }) => ({ data: { ticks: data.ticks + 1 } }) },
  }),
  list({
    data,
    on: {
      // @ts-expect-error a tick is what it raises, and is taken under `internal`
      TICK: () => ({ data: { ticks: 1 } }),
    },
  }),
  list({
    data,
    internal: {
      // @ts-expect-error what others may send it is taken under `on`
      PICK: () => ({ data: { picked: null } }),
    },
  }),
]

// What a state does as it is entered raises, tells and reads as a handler does
type Net = {
  here: { logs: { events: { type: 'LINE'; line: string } } }
  peers: Record<never, never>
  views: Record<never, never>
}
const listIn = stateIn<Net>()<List, ListEvent, {}, Tick>()

// holds: handler.events-apart
export const entered = [
  listIn({
    data,
    setup: ({ raise, tell, data }) => {
      raise({ type: 'TICK' })
      raise({ type: 'REFRESH' })
      tell('logs', { type: 'LINE', line: String(data.ticks) })
      return undefined
    },
    internal: { TICK: () => undefined },
  }),
  listIn({
    data,
    setup: ({ raise }) => {
      // @ts-expect-error what it raises there is what it raises anywhere
      raise({ type: 'TOCK' })
      return undefined
    },
  }),
  listIn({
    data,
    setup: ({ tell }) => {
      // @ts-expect-error and what it tells is held to the net
      tell('logs', { type: 'LINE' })
      return undefined
    },
  }),
]

// What it raises for itself is nothing a system sends it
declare const sys: System
const running = sys.start('list', list({ data, internal: { TICK: () => undefined } }))
// holds: handler.events-apart
export const sent = [
  sys.send(running, { type: 'PICK', id: 'a' }),
  // @ts-expect-error only the list raises a tick
  sys.send(running, { type: 'TICK' }),
]
