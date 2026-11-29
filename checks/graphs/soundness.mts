// Single-source fixture run on the real kernel and analysed by the graph tool so the two can never drift apart.
import { state } from '../../src/index.ts'

type Shape = { data: { n: number }; states: { a: {}; b: {} } }
type Data = { data: { n: number } }
const toB = { data: { n: 1 }, at: 'b' as const }
const helper = (): Data => toB
const make = state<Shape, { type: 'LET' } | { type: 'HELPER' }>()

export const live = make({
  data: { n: 0 },
  initial: 'a',
  on: {
    LET: () => {
      let next: { at: 'a' } | { at: 'b' } = { at: 'a' }
      const flip = (): void => {
        next = { at: 'b' }
      }
      flip()
      return next
    },
    HELPER: () => helper(),
  },
  states: { a: {}, b: {} },
})
