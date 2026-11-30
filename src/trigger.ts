// Maps a kernel `Handled` entry to the trigger string `@apackdev/state/graph` uses in `StateGraph.moves[].on`.
// Shared between `src/inspect.ts` and `src/testing.ts` without leaking an internal symbol onto either public entry point.
import type { Handled } from './kernel.ts'

/** What began a move, as `@apackdev/state/graph` names it in a `StateGraph`'s moves. @internal */
export const graphTriggerOf = (h: Handled): string => {
  switch (h.kind) {
    case 'done':
      return `${h.name} (done)`
    case 'progress':
      return `${h.name} (progress)`
    case 'view':
      return `${h.name} (updated)`
    case 'expired':
      return `${h.name} (expired)`
    case 'result':
      return '(its work ends)'
    case 'failure':
      return '(its work fails)'
    case 'ask':
    case 'answer':
      return `${h.name} (answering)`
    default:
      return `${h.name}`
  }
}
