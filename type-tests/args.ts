// What an ask or a view is given where its arguments are left out, the same for every form that asks: they may be
// left out where `{}` is a value of them, as of an object whose every field may be left out, or where they are
// `undefined` or `void` and nothing else, and are written everywhere else, a union with either included. `undefined`
// is written only where the arguments take it. Each refusal is under the `@ts-expect-error` that fails the build if it
// compiles. Nothing here runs.
import { stateIn } from '../door/index.ts'
import type { Handle, System } from '../runtime/index.ts'

type Svc = {
  PING: { args: {}; answer: string }
  PAGE: { args: { page?: number }; answer: string }
  NONE: { args: Record<string, never>; answer: string }
  VOID: { args: undefined; answer: string }
  BATCH: { args: { ids: string[] }; answer: number }
  FIND: { args: { id: string } | undefined; answer: number }
  NAME: { args: string | undefined; answer: number }
  NEVER: { args: never; answer: number }
  UNSET: { args: void; answer: string }
  TEXT: { args: string | void; answer: number }
}
type Nothing = {
  here: { svc: { events: never; asks: Svc } }
  peers: { remote: { events: never; asks: Svc } }
  views: {
    items: {
      all: { args: {}; rows: number }
      paged: { args: { page?: number }; rows: number }
      count: { args: undefined; rows: number }
      list: { args: { ids: string[] }; rows: number }
      found: { args: { id: string } | undefined; rows: number }
      unset: { args: void; rows: number }
    }
  }
}
type Calls = {
  data: { ids: string[]; rev: number }
  calls: { ping: 'single'; void: 'single'; unset: 'single'; find: 'single' }
}
const nothing = stateIn<Nothing>({ peers: { remote: true } })<{ data: { ids: string[]; rev: number } }>()
const calling = stateIn<Nothing>({ peers: { remote: true } })<Calls>()
const data = { ids: [], rev: 0 }
declare const sys: System
declare const svc: Handle<{}, never, Svc>

// holds: door.load-asks
// holds: handler.net-checked
export const leftOut = [
  nothing({
    data,
    follows: (follow) => ({
      all: follow({ feature: 'items', view: 'all', from: ['rev'], updated: () => {} }),
      allEach: follow({ feature: 'items', view: 'all', each: 'ids', updated: () => {} }),
      paged: follow({ feature: 'items', view: 'paged', updated: () => {} }),
      count: follow({ feature: 'items', view: 'count', updated: () => {} }),
      unset: follow({ feature: 'items', view: 'unset', updated: () => {} }),
    }),
    loads: (load) => ({
      ping: load('svc', 'PING', { from: ['rev'], done: () => {} }),
      pingEach: load('svc', 'PING', { each: 'ids', done: () => {} }),
      page: load('svc', 'PAGE', { done: () => {} }),
      none: load('svc', 'NONE', { done: () => {} }),
      void: load('svc', 'VOID', { done: () => {} }),
      unset: load('svc', 'UNSET', { done: () => {} }),
      peer: load({ peer: 'remote' }, 'PING', { done: () => {} }),
      asked: load({
        work: async (_input, { ask }) => {
          const ping = await ask('svc', 'PING')
          const page = await ask({ peer: 'remote' }, 'PAGE')
          const none = await ask('svc', 'VOID')
          const unset = await ask({ peer: 'remote' }, 'UNSET')
          return ping.ok && page.ok && none.ok && unset.ok
        },
        done: () => {},
      }),
    }),
  }),
  calling({
    data,
    calls: ({ single }) => ({
      ping: single('svc', 'PING', { done: () => {} }),
      void: single('svc', 'VOID', { done: () => {} }),
      unset: single('svc', 'UNSET', { done: () => {} }),
      find: single('svc', 'FIND', { args: () => undefined, done: () => {} }),
    }),
  }),
  sys.ask(svc, 'PING'),
  sys.ask(svc, 'PAGE'),
  sys.ask(svc, 'VOID'),
  sys.ask(svc, 'UNSET'),
]

// `undefined` is written where the arguments take it, a union with it included, and handed on as it was written
// holds: handler.net-checked
export const writtenUndefined = [
  nothing({
    data,
    loads: (load) => ({
      asked: load({
        work: async (_input, { ask }) => {
          const find = await ask('svc', 'FIND', undefined)
          const name = await ask({ peer: 'remote' }, 'NAME', undefined)
          const none = await ask('svc', 'VOID', undefined)
          return find.ok && name.ok && none.ok
        },
        done: () => {},
      }),
    }),
  }),
  sys.ask(svc, 'FIND', undefined),
  sys.ask(svc, 'NAME', undefined),
  sys.ask(svc, 'VOID', undefined),
]

// holds: door.load-asks
// holds: handler.net-checked
export const written = [
  nothing({
    data,
    follows: (follow) => ({
      // @ts-expect-error a view whose arguments have a field that must be given is not followed without them
      list: follow({ feature: 'items', view: 'list', updated: () => {} }),
    }),
  }),
  nothing({
    data,
    follows: (follow) => ({
      // @ts-expect-error nor one whose arguments may be `undefined` or something else
      found: follow({ feature: 'items', view: 'found', updated: () => {} }),
    }),
  }),
  nothing({
    data,
    // @ts-expect-error nor is an ask read without them
    loads: (load) => ({ batch: load('svc', 'BATCH', { done: () => {} }) }),
  }),
  nothing({
    data,
    // @ts-expect-error nor one whose arguments are an object or `undefined`
    loads: (load) => ({ find: load('svc', 'FIND', { done: () => {} }) }),
  }),
  nothing({
    data,
    // @ts-expect-error nor text or `undefined`
    loads: (load) => ({ name: load('svc', 'NAME', { done: () => {} }) }),
  }),
  nothing({
    data,
    loads: (load) => ({
      asked: load({
        work: async (_input, { ask }) => {
          // @ts-expect-error nor asked by work without them
          await ask('svc', 'BATCH')
          // @ts-expect-error where they are an object or `undefined`
          await ask('svc', 'FIND')
          // @ts-expect-error or text or `undefined`, of a peer as well
          await ask({ peer: 'remote' }, 'NAME')
          // @ts-expect-error or text or `void`
          await ask('svc', 'TEXT')
          // @ts-expect-error and what is given where nothing need be is still what the ask declares
          await ask('svc', 'PAGE', { page: 'one' })
          // @ts-expect-error `undefined` among it, where the arguments do not take it
          await ask('svc', 'PAGE', undefined)
          return 1
        },
        done: () => {},
      }),
    }),
  }),
  calling({
    data,
    calls: ({ single }) => ({
      ping: single('svc', 'PING', { done: () => {} }),
      void: single('svc', 'VOID', { done: () => {} }),
      unset: single('svc', 'UNSET', { done: () => {} }),
      // @ts-expect-error a call that asks is held to the same: an object or `undefined` is written
      find: single('svc', 'FIND', { done: () => {} }),
    }),
  }),
  // @ts-expect-error so is a program's ask
  sys.ask(svc, 'FIND'),
  // @ts-expect-error of text or `undefined` as well
  sys.ask(svc, 'NAME'),
  // @ts-expect-error or of text or `void`
  sys.ask(svc, 'TEXT'),
  // @ts-expect-error and `undefined` is not written where the arguments do not take it
  sys.ask(svc, 'PING', undefined),
  // @ts-expect-error nor are arguments that can have no value left out
  sys.ask(svc, 'NEVER'),
]
