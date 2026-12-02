// What Stryker runs each mutant against: the checks in Node alone. A mutant changes code that runs the same in a
// window, and the runners that mutate have no browser to open for each one. Stryker's vitest runner runs every
// project of the config it is given, so it is given this one.
//
// Which checks, follows from what is mutated (`MUTATE`, as stryker.config.mjs reads it): the graph analyser
// (`src/graph.ts` and `src/graph/`) is held by the graph checks, and the rest of `src/` by every other check.
// - Where the analyser is mutated, the graph checks are run, and `./analyser.mts` is read as `analyser-in-process.mts`:
//   a mutant is activated on the thread of the check, and the analyser's own thread is not that one.
// - Where anything else is, the graph checks are left out: what they hold is the analyser, which is not mutated there.
// - `checks/inspect-graph-check.mts` is run in both: it reads graphs with the analyser on its own thread, and holds
//   them, and `checks/graphs/soundness.mts`, to what `src/kernel.ts` and `src/inspect.ts` do.
// - `mutants-check.mts`, `mutants-graph-check.mts` and `master-status-check.mts` are left out of both: they test
//   scripts/ and .github/scripts/ rather than src/ (and inspect uninstrumented source on disk).
import { join } from 'node:path'
import { defineConfig } from 'vitest/config'
import { node, shared } from './vitest.config.mts'

/** The checks whose subject is the graph analyser. */
export const graphChecks = [
  'checks/graph-check.mts',
  'checks/graph-soundness-check.mts',
  'checks/graph-completeness-check.mts',
  'checks/graph-cli-check.mts',
  'checks/graph-cli-exits-check.mts',
  'checks/graph-labels-titles-check.mts',
  'checks/graph-initial-soundness-check.mts',
  'checks/graph-spread-escapes-check.mts',
  'checks/graph-oracle-check.mts',
]
const scripts = ['checks/mutants-check.mts', 'checks/mutants-graph-check.mts', 'checks/master-status-check.mts']

/** Whether a Stryker pattern names the analyser: `src/graph.ts` or a file under `src/graph/`, whole or in part. */
const ofAnalyser = (pattern: string): boolean => /^src\/graph(\.ts|\/)/.test(pattern)
/** What is mutated: every pattern that is not a negation names the analyser, or none does. */
const mutated = (process.env.MUTATE ?? '').split(',').filter((pattern) => pattern && !pattern.startsWith('!'))
const analyser = mutated.length > 0 && mutated.every(ofAnalyser)
if (!analyser && mutated.some(ofAnalyser))
  throw new Error(
    `MUTATE names the graph analyser and other files at once, which no one set of checks holds: ${process.env.MUTATE}`,
  )

export default defineConfig({
  test: {
    ...shared,
    projects: [
      analyser
        ? {
            ...node,
            resolve: {
              alias: [
                {
                  find: /^\.\/analyser\.mts$/,
                  replacement: join(import.meta.dirname, 'checks', 'analyser-in-process.mts'),
                },
              ],
            },
            test: { ...node.test, include: [...graphChecks, 'checks/inspect-graph-check.mts'] },
          }
        : { ...node, test: { ...node.test, exclude: [...scripts, ...graphChecks] } },
    ],
  },
})
