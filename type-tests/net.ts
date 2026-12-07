// What a state that says what it can reach may tell, ask and follow, and what it is refused, each refusal under
// the `@ts-expect-error` that fails the build if it compiles. Nothing here runs.
import { stateIn } from '../door/index.ts'

type Pack = {
  here: {
    notes: {
      events: { type: 'SAVE'; text: string } | { type: 'CLEAR' }
      asks: { COUNT: { args: { of: string }; answer: number } }
    }
    logs: { events: { type: 'LINE'; line: string } }
  }
  peers: { window: { events: { type: 'CHANGED'; n: number } } }
  views: {
    notes: { all: { args: { page: number }; rows: readonly string[] }; count: { args: undefined; rows: number } }
  }
}
type S = { data: { n: number; rows: readonly string[] } }
type E = { type: 'GO' }
const define = stateIn<Pack>((name) => `pack/${name}`)<S, E>()
const data = { n: 0, rows: [] } as const

export const telling = [
  define({
    data,
    on: {
      GO: (_event, { tell, child }) => {
        tell('notes', { type: 'SAVE', text: '' })
        tell('notes', { type: 'CLEAR' })
        tell({ peer: 'window' }, { type: 'CHANGED', n: 1 })
        // A state this one started is told by the address `child` gave
        tell(child('kid'), { type: 'ANY' })
        // @ts-expect-error a name the net does not have
        tell('nobody', { type: 'CLEAR' })
        // @ts-expect-error an event that state does not take
        tell('notes', { type: 'LINE', line: '' })
        // @ts-expect-error an event without what it carries
        tell('notes', { type: 'SAVE' })
        // @ts-expect-error a peer the net does not have
        tell({ peer: 'nobody' }, { type: 'CHANGED', n: 1 })
        // @ts-expect-error an event that peer does not take
        tell({ peer: 'window' }, { type: 'CLEAR' })
        // @ts-expect-error a state of this system is not told as a peer
        tell({ peer: 'notes' }, { type: 'CLEAR' })
        // @ts-expect-error text that `child` did not give is a name, and is held to the net
        tell('pack/kid' as string, { type: 'ANY' })
      },
    },
  }),
]

export const asking = [
  define({
    data,
    loads: (load) => ({
      count: load({
        work: async (_input: undefined, { ask }) => {
          const counted = await ask('notes', 'COUNT', { of: 'all' })
          // @ts-expect-error an ask that state does not answer
          void ask('notes', 'DROP', {})
          // @ts-expect-error the arguments of the ask are what it declares
          void ask('notes', 'COUNT', { of: 1 })
          // @ts-expect-error a state that answers nothing
          void ask('logs', 'COUNT', { of: 'all' })
          // @ts-expect-error a name the net does not have
          void ask('nobody', 'COUNT', { of: 'all' })
          // @ts-expect-error an answer is read only once it is known to be one
          void counted.value
          return counted.ok ? (counted.value satisfies number) : 0
        },
        done: (outcome) => ({ data: { n: outcome.ok ? outcome.value : 0 } }),
      }),
    }),
  }),
]

export const following = [
  define({
    data,
    follows: (follow) => ({
      all: follow({
        feature: 'notes',
        view: 'all',
        args: (d) => ({ page: d.n }),
        updated: (rows) => ({ data: { rows } }),
      }),
      count: follow({ feature: 'notes', view: 'count', updated: (rows) => ({ data: { n: rows } }) }),
      // @ts-expect-error a feature the net does not have
      nobody: follow({ feature: 'nobody', view: 'all', updated: () => {} }),
      // @ts-expect-error a view that feature does not have
      none: follow({ feature: 'notes', view: 'none', updated: () => {} }),
      // @ts-expect-error a view that is given something is not followed without it
      bare: follow({ feature: 'notes', view: 'all', updated: () => {} }),
      wrong: follow({
        feature: 'notes',
        view: 'all',
        // @ts-expect-error what it is given is what the view declares
        args: () => ({ page: 'one' }),
        updated: () => {},
      }),
      rows: follow({
        feature: 'notes',
        view: 'count',
        // @ts-expect-error the rows are what the view declares
        updated: (rows) => ({ data: { rows } }),
      }),
    }),
  }),
]
