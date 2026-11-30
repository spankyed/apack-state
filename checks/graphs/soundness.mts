// Single-source fixture run on the real kernel and analysed by the graph tool so the two can never drift apart.
import { state } from '../../src/index.ts'

type Shape = { data: { n: number }; states: { a: {}; b: {} } }
type Data = { data: { n: number } }
type Box = { next: { at: 'a' } | { at: 'b' } }
type Event =
  | { type: 'LET' }
  | { type: 'HELPER' }
  | { type: 'PROP_CLOSURE' }
  | { type: 'PROP_ALIAS' }
  | { type: 'PROP_MUTATOR' }
  | { type: 'PROP_ASSIGN' }
  | { type: 'PROP_GUARD' }
const toB = { data: { n: 1 }, at: 'b' as const }
const helper = (): Data => toB
const mutateBox = (b: Box): void => {
  b.next = { at: 'b' }
}
const sharedBox: Box = { next: { at: 'a' } }
const resetBox = (b: Box): void => {
  b.next = { at: 'b' }
}
const restoreBox = (b: Box): void => {
  b.next = { at: 'a' }
}
const make = state<Shape, Event>()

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
    PROP_CLOSURE: () => {
      const box: Box = { next: { at: 'a' } }
      const flip = (): void => {
        box.next = { at: 'b' }
      }
      if (box.next.at === 'a') {
        flip()
        return box.next
      }
      return undefined
    },
    PROP_ALIAS: () => {
      const box: Box = { next: { at: 'a' } }
      const alias = box
      if (box.next.at === 'a') {
        alias.next = { at: 'b' }
        return box.next
      }
      return undefined
    },
    PROP_MUTATOR: () => {
      const box: Box = { next: { at: 'a' } }
      box.next = { at: 'a' }
      mutateBox(box)
      return box.next
    },
    PROP_ASSIGN: () => {
      const box: Box = { next: { at: 'a' } }
      if (box.next.at === 'a') {
        Object.assign(box, { next: { at: 'b' } })
        return box.next
      }
      return undefined
    },
    PROP_GUARD: () => {
      try {
        if (sharedBox.next.at === 'a') {
          resetBox(sharedBox)
          return sharedBox.next
        }
        return undefined
      } finally {
        restoreBox(sharedBox)
      }
    },
  },
  states: { a: {}, b: {} },
})
