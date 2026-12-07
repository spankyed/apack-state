// What a model is written with: a world for each order, and where in the order an input was taken.
import { everyOrder, type Schedule } from '@apackdev/orderings'
import type { Kernel, Output } from '../contract/index.ts'
import { world, type Body, type Options, type Took, type World } from './world.ts'

/** One model: it throws for the first order in which the kernel it is given breaks what it holds. */
export interface Model {
  readonly name: string
  /** Gives how many orders it ran. */
  readonly run: (kernel: Kernel) => Promise<number>
}

/**
 * Runs `build` in a world of its own under every order its parts can land in. `build` sets the world going and
 * gives what must hold once everything has come to rest.
 */
export const every = (
  kernel: Kernel,
  options: Options,
  build: (w: World, schedule: Schedule) => () => void,
): Promise<number> => everyOrder((schedule) => build(world(schedule, kernel, options), schedule))

/** Where in the order the first input that `is` was taken, or -1 where none was. */
export const when = (w: World, is: (input: Body) => boolean): number => w.took.findIndex(({ input }) => is(input))

export const event =
  (type: string) =>
  (input: Body): boolean =>
    input.kind === 'event' && input.event.type === type

export const kind =
  <K extends Body['kind']>(wanted: K) =>
  (input: Body): boolean =>
    input.kind === wanted

/** Whether the first came before the second, where both were taken. */
export const before = (first: number, second: number): boolean => first >= 0 && (second < 0 || first < second)

export const has = (took: Took | undefined, wanted: Output['kind']): boolean =>
  took !== undefined && took.outputs.some((output) => output.kind === wanted)

/** The numbers of the steps taken, in the order taken. */
export const numbers = (w: World): number[] =>
  w.took.flatMap(({ outputs }) => outputs.flatMap((output) => (output.kind === 'log' ? [output.step.number] : [])))

/** Whether anything launched, acquired or released is still on its way. */
export const owed = (w: World): boolean =>
  [...w.works.values()].some((flight) => !flight.ended) || [...w.holds.values()].some((held) => held.owed)
