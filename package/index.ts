// What a program imports: the door it writes states through, and the system that runs them.
import { reference } from '../reference/index.ts'
import { runtime } from '../runtime/index.ts'

export { given, type AnyEvent, type AskFailure, type Data, type Limits, type StepLog } from '../contract/index.ts'
export {
  answered,
  prepared,
  state,
  stateIn,
  type AskEnded,
  type AskShape,
  type Asks,
  type Net,
  type Outcome,
  type Shape,
  type Started,
  type State,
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

/** Makes a system: the states a program starts, on the store, the clock and the views it is given. */
export const system = runtime(reference)
