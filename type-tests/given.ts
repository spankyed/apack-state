// A field a shape marks as given is given wherever a state is entered: by a move, by the state that starts it, and by
// whoever starts it in a system, whether or not the shape writes it as one that may be left out. Under
// `exactOptionalPropertyTypes` a field written `note?: string` holds text where it is there, so it is given text; one
// written `note?: string | undefined` may be given `undefined`. Each refusal is under the `@ts-expect-error` that fails
// the build if it compiles. Nothing here runs.
import { given } from '../contract/index.ts'
import { state } from '../door/index.ts'
import type { System } from '../runtime/index.ts'

declare const sys: System
type Note = { given: { note?: string } }
type MaybeNote = { given: { note?: string | undefined } }
const noted = state<Note>()({ data: { note: given } })
const maybeNoted = state<MaybeNote>()({ data: { note: given } })

type Moving = {
  data: { n: number }
  initial: 'on'
  states: { on: {}; off: { given: { why?: string } }; gone: { given: { why?: string | undefined } } }
}
type Go = { type: 'OFF' } | { type: 'GONE' }
const moving = state<Moving, Go>()

// holds: data.given-typed
export const startedInASystem = [
  sys.start('a', noted, { note: 'hi' }),
  // @ts-expect-error a field marked as given is given, though the shape writes it as one that may be left out
  sys.start('b', noted, {}),
  // @ts-expect-error and is given a value its type holds, which is not `undefined` unless the type says so
  sys.start('c', noted, { note: undefined }),
  sys.start('d', maybeNoted, { note: undefined }),
  // @ts-expect-error a field that may be `undefined` is still given
  sys.start('e', maybeNoted, {}),
]

// holds: data.given-typed
export const startedByAState = [
  state<{ data: { n: number } }>()({
    data: { n: 0 },
    starts: (start) => ({
      noted: start({ args: () => ({ note: 'hi' }), state: noted }),
      maybeNoted: start({ args: () => ({ note: undefined }), state: maybeNoted }),
    }),
  }),
  state<{ data: { n: number } }>()({
    data: { n: 0 },
    // @ts-expect-error a state that starts another gives it every field it marks as given
    starts: (start) => ({ noted: start({ args: () => ({}), state: noted }) }),
  }),
  state<{ data: { n: number } }>()({
    data: { n: 0 },
    // @ts-expect-error as a value of its type
    starts: (start) => ({ noted: start({ args: () => ({ note: undefined }), state: noted }) }),
  }),
]

// holds: data.given-typed
export const moved = [
  moving({
    data: { n: 0 },
    initial: 'on',
    states: {
      on: {
        on: {
          OFF: () => ({ at: 'off', data: { why: 'done' } }),
          GONE: () => ({ at: 'gone', data: { why: undefined } }),
        },
      },
      off: { data: { why: given } },
      gone: { data: { why: given } },
    },
  }),
  moving({
    data: { n: 0 },
    initial: 'on',
    states: {
      on: {
        on: {
          // @ts-expect-error a move gives the fields the state it enters marks as given
          OFF: () => ({ at: 'off', data: {} }),
          // @ts-expect-error as values of their types
          GONE: () => ({ at: 'off', data: { why: undefined } }),
        },
      },
      off: { data: { why: given } },
      gone: { data: { why: given } },
    },
  }),
]
