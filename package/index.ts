// What a program imports: the door it writes states through, and the system that runs them.
import { core } from '../core/index.ts'
import { runtime } from '../runtime/index.ts'

export {
  defined,
  given,
  isRefusal,
  type AnyEvent,
  type Armed,
  type AskFailure,
  type Data,
  type Limits,
  type Pending,
  type Refusal,
  type StepLog,
  type Unit,
} from '../contract/index.ts'
export {
  answered,
  prepared,
  state,
  stateIn,
  type AnswerScope,
  type AnsweredWith,
  type ArmShape,
  type AskEnded,
  type AskFailed,
  type AskShape,
  type Asks,
  type CallShape,
  type Dropped,
  type Every,
  type InFlight,
  type LoadShape,
  type Net,
  type Outcome,
  type PreparedWith,
  type Read,
  type Scope,
  type Shape,
  type Started,
  type State,
  type Unanswered,
  type Work,
} from '../door/index.ts'
export {
  address,
  type Asking,
  type Clock,
  type Defect,
  type Ended,
  type Giving,
  type Handle,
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
