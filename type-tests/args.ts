// What an ask or a view that takes nothing is given: `args` may be left out where the arguments it declares take
// `undefined`, or take `{}` as an object whose every field may be left out does, and is required where one field must
// be given. Each refusal is under the `@ts-expect-error` that fails the build if it compiles. Nothing here runs.
import { stateIn } from '../door/index.ts'

type Svc = {
  PING: { args: {}; answer: string }
  PAGE: { args: { page?: number }; answer: string }
  NONE: { args: Record<string, never>; answer: string }
  VOID: { args: undefined; answer: string }
  BATCH: { args: { ids: string[] }; answer: number }
}
type Nothing = {
  here: { svc: { events: never; asks: Svc } }
  peers: { remote: { events: never; asks: Svc } }
  views: {
    items: {
      all: { args: {}; rows: number }
      paged: { args: { page?: number }; rows: number }
      list: { args: { ids: string[] }; rows: number }
    }
  }
}
const nothing = stateIn<Nothing>({ peers: { remote: true } })<{ data: { ids: string[]; rev: number } }>()
const data = { ids: [], rev: 0 }

// holds: door.load-asks
// holds: handler.net-checked
export const leftOut = [
  nothing({
    data,
    follows: (follow) => ({
      all: follow({ feature: 'items', view: 'all', from: ['rev'], updated: () => {} }),
      allEach: follow({ feature: 'items', view: 'all', each: 'ids', updated: () => {} }),
      paged: follow({ feature: 'items', view: 'paged', updated: () => {} }),
    }),
    loads: (load) => ({
      ping: load('svc', 'PING', { from: ['rev'], done: () => {} }),
      pingEach: load('svc', 'PING', { each: 'ids', done: () => {} }),
      page: load('svc', 'PAGE', { done: () => {} }),
      none: load('svc', 'NONE', { done: () => {} }),
      void: load('svc', 'VOID', { done: () => {} }),
      peer: load({ peer: 'remote' }, 'PING', { done: () => {} }),
      asked: load({
        work: async (_input, { ask }) => {
          const ping = await ask('svc', 'PING')
          const page = await ask({ peer: 'remote' }, 'PAGE')
          const none = await ask('svc', 'VOID')
          return ping.ok && page.ok && none.ok
        },
        done: () => {},
      }),
    }),
  }),
  nothing({
    data,
    follows: (follow) => ({
      // @ts-expect-error a view whose arguments have a field that must be given is not followed without them
      list: follow({ feature: 'items', view: 'list', updated: () => {} }),
    }),
  }),
  nothing({
    data,
    // @ts-expect-error nor is an ask read without them
    loads: (load) => ({ batch: load('svc', 'BATCH', { done: () => {} }) }),
  }),
  nothing({
    data,
    loads: (load) => ({
      asked: load({
        work: async (_input, { ask }) => {
          // @ts-expect-error nor asked by work without them
          await ask('svc', 'BATCH')
          return 1
        },
        done: () => {},
      }),
    }),
  }),
  nothing({
    data,
    loads: (load) => ({
      asked: load({
        work: async (_input, { ask }) => {
          // @ts-expect-error and what is given where nothing need be is still what the ask declares
          await ask('svc', 'PAGE', { page: 'one' })
          return 1
        },
        done: () => {},
      }),
    }),
  }),
]
