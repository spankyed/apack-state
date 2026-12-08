// What a component is given of a state, and what it is refused, each refusal under the `@ts-expect-error` that
// fails the build if it compiles. Nothing here runs.
import { state, type Each } from '../door/index.ts'
import { within } from '../package/index.ts'
import { vueBinding } from '../package/vue.ts'
import { waitFor } from '../package/testing.ts'
import type { System } from '../runtime/index.ts'

type S = { data: { n: number }; states: { idle: {}; busy: { data: { since: number } } } }
type E = { type: 'INC' } | { type: 'GO'; id: string }
const counter = state<S, E>()({ data: { n: 0 }, initial: 'idle', states: { idle: {}, busy: { data: { since: 0 } } } })
type P = { data: { keys: readonly string[] }; starts: { kid: Each<typeof counter>; one: typeof counter } }
const parent = state<P>()({
  data: { keys: [] },
  starts: (start) => ({ kid: start({ each: (data) => data.keys, state: counter }), one: start({ state: counter }) }),
})
const { useState } = vueBinding<{ counter: typeof counter; parent: typeof parent }>()

const top = useState('counter')
export const named = [
  top.state.value.data.n satisfies number,
  top.send({ type: 'GO', id: 'x' }),
  // @ts-expect-error a name the window does not run
  useState('nobody'),
  // @ts-expect-error an event the state does not take
  top.send({ type: 'NOPE' }),
  // @ts-expect-error a field of a state it may not be in
  top.state.value.data.since,
]

const above = useState('parent')
const kid = useState(() => above.child('kid', 'key'))
export const started = [
  kid.send({ type: 'INC' }),
  useState(() => above.child('one')).send({ type: 'INC' }),
  // @ts-expect-error a state started for each key is reached by its key
  above.child('kid'),
  // @ts-expect-error a state started once has no key
  above.child('one', 'key'),
  // @ts-expect-error a name the state does not start
  above.child('nobody'),
  // @ts-expect-error a state another started may not be running
  kid.state.value.data.n,
  kid.state.value?.data.n satisfies number | undefined,
  // @ts-expect-error an event that state does not take
  kid.send({ type: 'NOPE' }),
]

declare const sys: System
const handle = sys.start('c', counter)
export const waiting = [
  waitFor(sys, handle, (shown) => shown.at === 'busy' && shown.data.since > 0),
  // @ts-expect-error a state the shape does not have
  waitFor(sys, handle, (shown) => shown.at === 'gone'),
]

declare const shown: NonNullable<ReturnType<typeof sys.read<S>>>
export const inside = [
  within(shown, 'busy') && (shown.data.since satisfies number),
  // @ts-expect-error a field of a state it is not known to be in
  within(shown, 'idle') && shown.data.since,
  // @ts-expect-error a state the shape does not have
  within(shown, 'gone'),
]

declare const wide: { readonly at: string; readonly data: { readonly n: number } }
/** What is typed as being at any text is not narrowed away. */
export const anywhere = within(wide, 'a.b') && (wide.data.n satisfies number)
