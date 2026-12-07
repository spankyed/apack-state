// A probe for #186 at `bc646c5`, beside docs/rfcs/settled-writes.md (section 4, "#186 at `9963156` and at
// `bc646c5`"). Its case asserts the one defect open at that head, so it passes while the defect stands and fails once
// it is fixed. At `9963156` and at `74f12c5`, which fixes it, it fails: there the state that asked is told `failed`.
// To run it, copy this file to `checks/rfc-asker-probe-check.mts` in a checkout of that change:
//
//   npx vitest run --project node checks/rfc-asker-probe-check.mts --reporter=verbose
//
// The store is a plain `transact` with no frontier, which throws once the second step's unit has run.
import { deepStrictEqual, strictEqual } from 'node:assert'
import { state } from '../src/index.ts'
import { nextTurn } from '../src/turn.ts'
import { run, system } from './checks.mts'

await run([
  [
    'open: a state whose ask is answered by a step that is lost is cancelled, and never told the step failed',
    async () => {
      let depth = 0
      let outer = 0
      const sys = system({
        side: 'backend',
        onDefect: () => {},
        transact: (fn) => {
          depth++
          if (depth === 1) outer++
          try {
            const out = fn()
            if (depth === 1 && outer === 2) throw new Error('disk io error')
            return out
          } finally {
            depth--
          }
        },
      })
      const svc = sys.start(
        'svc',
        state<{}, never, { GET: { args: {}; answer: number } }>()({ answers: { GET: () => 1 } }),
      )
      const seen: string[] = []
      // The second step starts this state, runs it, and takes its ask.
      sys.start(
        'driver',
        state<{}>()({
          run: async ({ ask }) => {
            try {
              const outcome = await ask(svc, 'GET', {})
              seen.push(outcome.ok ? 'answered' : `refused: ${outcome.failure.kind}`)
            } catch (error) {
              seen.push(`threw: ${String(error)}`)
            }
          },
          failed: () => {},
        }),
      )
      for (let i = 0; i < 4; i++) await new Promise<void>((resolve) => nextTurn(resolve))
      strictEqual(outer, 2)
      deepStrictEqual(seen, ['threw: Cancelled: GET was cancelled before it finished'])
    },
  ],
])
