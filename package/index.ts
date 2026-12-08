// What a program imports: the door it writes states through, and the system that runs them.
import { core } from '../core/index.ts'
import { runtime } from '../runtime/index.ts'

export {
  defined,
  given,
  isRefusal,
  type Answered,
  type AnyEvent,
  type AskFailure,
  type Data,
  type Limits,
  type Refusal,
  type StepLog,
  type Unit,
} from '../contract/index.ts'
export {
  answered,
  prepared,
  state,
  stateIn,
  type AllStarts,
  type AnyState,
  type AnswerScope,
  type AnsweredWith,
  type AskEnded,
  type AskFailed,
  type AskShape,
  type Asks,
  type AsksOf,
  type Draft,
  type Dropped,
  type Each,
  type EffectScope,
  type EventsOf,
  type Net,
  type NetOptions,
  type Outcome,
  type PreparedWith,
  type Read,
  type Scope,
  type Shape,
  type ShapeOf,
  type Started,
  type StartedText,
  type State,
  type Unanswered,
  type Work,
} from '../door/index.ts'
export {
  address,
  type Asking,
  type ChildOf,
  type Clock,
  type Defect,
  type Ended,
  type Giving,
  type Handle,
  type HandleOf,
  type Options,
  type Peer,
  type Port,
  type Sending,
  type Shown,
  type Store,
  type System,
  type Tie,
  type ViewHost,
} from '../runtime/index.ts'

export type { Matches, StateContract } from './types.ts'

/**
 * Work that was given up before it finished: what a program throws, or tests for, where work it waits on was
 * dropped. A signal that is aborted says so too, and this is what a program makes of it where it has to throw.
 */
export class Cancelled extends Error {
  constructor(what: string) {
    super(`${what} was cancelled before it finished`)
    this.name = 'Cancelled'
  }
}

/** Every state a path passes through: `a` and `a.b` for `a.b`. */
type Through<A> = A extends `${infer H}.${infer T}` ? H | `${H}.${Through<T>}` : A

/**
 * Whether what a reader was shown is at a state or anywhere inside it. It narrows what was shown to the places
 * under that state, so the fields that are there can be read. What is typed as being at any text is left as it is.
 */
export const within = <V extends { readonly at: string }, P extends Through<V['at']>>(
  shown: V,
  state: P,
): shown is string extends V['at'] ? V : Extract<V, { readonly at: P | `${P}.${string}` }> =>
  shown.at === state || shown.at.startsWith(`${state}.`)

/** Makes a system: the states a program starts, on the store, the clock and the views it is given. */
export const system = runtime(core)
