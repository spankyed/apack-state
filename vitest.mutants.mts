// What Stryker runs each mutant against: the checks in Node alone. A mutant changes code that runs the same in a
// window, and the runners that mutate have no browser to open for each one. Stryker's vitest runner runs every
// project of the config it is given, so it is given this one.
import { defineConfig } from 'vitest/config'
import { node, shared } from './vitest.config.mts'

// Checks excluded from mutation testing:
// - `mutants-check.mts` and `master-status-check.mts` test scripts/ and .github/scripts/ rather than src/
//   (and inspect uninstrumented source on disk).
// - `graph*-check.mts` test `src/graph.ts`, which Stryker excludes from mutation (`!src/graph.ts`);
//   `checks/inspect-graph-check.mts` stays included and covers `checks/graphs/soundness.mts` against `src/kernel.ts`.
const excluded = [
  'checks/mutants-check.mts',
  'checks/master-status-check.mts',
  'checks/graph-check.mts',
  'checks/graph-soundness-check.mts',
  'checks/graph-completeness-check.mts',
  'checks/graph-cli-check.mts',
  'checks/graph-cli-exits-check.mts',
  'checks/graph-labels-titles-check.mts',
  'checks/graph-initial-soundness-check.mts',
  'checks/graph-spread-escapes-check.mts',
]

export default defineConfig({
  test: {
    ...shared,
    projects: [{ ...node, test: { ...node.test, exclude: excluded } }],
  },
})
