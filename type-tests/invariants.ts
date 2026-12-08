// What a state's invariants are given and give, each refusal under the `@ts-expect-error` that fails the build if it
// compiles. Nothing here runs.
import { state } from '../door/index.ts'

const counted = state<{ data: { n: number } }>()

// holds: data.invariants-observe
export const invariants = [
  counted({
    data: { n: 0 },
    invariants: {
      held: ({ at }) => at === '',
      reasoned: ({ at, data }) => (Object.keys(data).length > 0 ? true : `nothing in ${at}`),
    },
  }),
  counted({
    data: { n: 0 },
    invariants: {
      // @ts-expect-error an invariant is given what was committed, and no scope to act in
      scoped: (_value: { readonly at: string }, _scope: unknown) => true,
    },
  }),
  counted({
    data: { n: 0 },
    invariants: {
      // @ts-expect-error it says whether it holds, or why not, and nothing else
      counted: ({ data }) => Object.keys(data).length,
    },
  }),
]
