// What a system held to a net takes of its peers, what a system's stop takes, and what a run of events needs, each refusal under the
// `@ts-expect-error` that fails the build if it compiles. Nothing here runs.
import { given } from '../contract/index.ts'
import { state } from '../door/index.ts'
import { address, system, type System } from '../package/index.ts'
import { connect, fromEvents } from '../package/testing.ts'
import type { Child } from '../package/vue.ts'

type App = {
  here: {}
  peers: {
    runHistory: { events: { type: 'STEP_RECORDED'; id: string; detail: string } | { type: 'CLEARED' } }
    audit: { events: { type: 'NOTE'; text: string } }
  }
  views: {}
}
type Alone = { here: {}; views: {} }
type Empty = { here: {}; peers: {}; views: {} }

const typed = system<App>()
const window = system<App>()
const untyped = system()
const alone = system<Alone>()
const empty = system<Empty>()

// holds: package.typed-peers
export const peers = [
  // A peer is told what its net says it takes, each event narrowed by its type
  typed.peer('runHistory', (event) => {
    if (event.type === 'STEP_RECORDED') {
      const detail: string = event.detail
      // @ts-expect-error what a peer is told is readonly
      event.detail = 'changed'
      return detail
    }
    // @ts-expect-error an event of another type carries none of its fields
    return event.detail
  }),
  // As a port, told the name and how it was sent too
  typed.peer('audit', { tell: (_name, event, how) => [event.text satisfies string, how?.origin?.step] }),
  // @ts-expect-error a name the net does not declare
  typed.peer('unknown', () => {}),
  // @ts-expect-error a peer that takes other events than its net says
  typed.peer('audit', (_event: { type: 'STEP_RECORDED'; id: string; detail: string }) => {}),
  // @ts-expect-error a net that says nothing of peers has none, and takes no peer
  alone.peer('runHistory', () => {}),
  // @ts-expect-error as one that declares none takes none
  empty.peer('runHistory', () => {}),
  // A system held to no net takes any name, as a callback or a port
  untyped.peer('anything', (event) => event.type satisfies string),
  untyped.peer('anything', { tell: (name, event) => [name, event.type] }),
]

// holds: package.typed-system-is-a-system
export const asSystems = [
  // A system held to a net is a system, for whatever takes one
  typed satisfies System,
  connect(window, typed),
  connect(untyped, typed),
]

const kid = state<{ data: { n: number } }, { type: 'INC' }>()({ data: { n: 0 } })
const parent = state<{ data: { keys: readonly string[] } }>()({
  data: { keys: [] },
  starts: (start) => ({ kid: start({ from: ['keys'], each: (data) => data.keys, state: kid }) }),
})
declare const sys: System
declare const child: Child
const top = sys.start('parent', parent)
const owned = sys.at(address(top.ref, 'kid', 'a'), kid)

// holds: package.stop-takes-its-own
export const stopping = [
  sys.stop(top),
  sys.stop(sys.at('parent', parent)),
  sys.stop(),
  // A state another started is read and sent to as any is
  sys.send(owned, { type: 'INC' }),
  sys.read(owned)?.data.n satisfies number | undefined,
  // @ts-expect-error and is its starter's to stop
  sys.stop(owned),
  // @ts-expect-error as is one a component has as its child
  sys.stop(child('kid', 'a', kid)),
]

const labelled = state<{ given: { label: string }; data: { label: string; count: number } }, { type: 'INC' }>()({
  data: { label: given, count: 0 },
  on: { INC: (_event, { data }) => ({ data: { count: data.count + 1 } }) },
})
const runs = { always: () => {}, steps: 1, runs: 1, seed: 1 } as const

// holds: package.from-events-given
export const drawn = [
  fromEvents({ ...runs, state: labelled, given: { label: 'a' }, events: { INC: () => ({ type: 'INC' }) } }),
  fromEvents({ ...runs, state: kid, events: { INC: () => ({ type: 'INC' }) } }),
  // @ts-expect-error a state that is given something is not run without it
  fromEvents({ ...runs, state: labelled, events: { INC: () => ({ type: 'INC' }) } }),
  // @ts-expect-error nor with something else
  fromEvents({ ...runs, state: labelled, given: { label: 1 }, events: { INC: () => ({ type: 'INC' }) } }),
  // @ts-expect-error a state that is given nothing is run with nothing
  fromEvents({ ...runs, state: kid, given: { label: 'a' }, events: { INC: () => ({ type: 'INC' }) } }),
  // @ts-expect-error a way to make an event is a way to make one of that type
  fromEvents({ ...runs, state: kid, events: { INC: () => ({ type: 'DEC' }) } }),
  // @ts-expect-error each event the state takes has a way to be made
  fromEvents({ ...runs, state: kid, events: {} }),
  fromEvents({
    ...runs,
    state: labelled,
    given: { label: 'a' },
    events: { INC: () => ({ type: 'INC' }) },
    // What holds is read of the state as it shows, which may be nothing
    always: (shown, sent) => [shown?.data.count satisfies number | undefined, sent.map((event) => event.type)],
  }),
]
