// Mutation testing of src/: each mutant is a small change to the code, and a spec has to fail for it. It runs on CI's
// runners (.github/workflows/mutants.yml), a part of src/ a job, and never on a developer's machine. Which part is
// given as MUTATE, a Stryker `mutate` pattern such as `src/kernel.ts:1-275`. The graph analyser (`src/graph.ts` and
// `src/graph/`) is left out unless MUTATE names it, and nothing else: it is held by the graph checks, which
// vitest.mutants.mts runs for it alone, and mutated on a pull request where the pull request changes it.
//
// A mutant that hangs is ended by Stryker's own timeout: the specs give a case no time to finish in, and a change to
// the kernel can make one wait forever. That timeout is the tool's, and decides nothing a spec says. It is the time
// the mutant's specs took unchanged, three times over, and 15 seconds more: a mutant that hangs costs a worker that
// long, and one that only runs slow under four workers still has three times its time.
//
// CI runs Stryker with `--incremental`, keeping each job's results in `reports/stryker-incremental.json` across runs.
// Both pull requests and pushes to master start from the last cached file and rerun any mutant whose code changed, any
// mutant killed by a changed spec file, and any non-killed mutant covered by a changed or newly added spec file
// (Vitest reports tests per file rather than per line, so editing a spec file invalidates every test in it). Nightly
// scheduled runs and manual dispatches mutate everything afresh (`--incremental --force`) as clean-room verification.
// Local runs (`npm run mutants`, `npm run pre-push`) stay non-incremental so stale results never carry across branches
// or support-file edits.
export default {
  testRunner: 'vitest',
  // The checks in Node: a browser is not opened for each mutant.
  vitest: { configFile: 'vitest.mutants.mts' },
  mutate: (process.env.MUTATE ?? 'src/**/*.ts,!src/graph.ts,!src/graph/**').split(','),
  coverageAnalysis: 'perTest',
  // A mutant of what runs as a module loads (a constant, a pattern) is run against every spec, not only the ones it
  // reaches: it costs a full run each, and there are few. Types are not mutated whatever this says.
  ignoreStatic: false,
  reporters: ['progress', 'clear-text', 'json'],
  jsonReporter: { fileName: 'reports/mutation/mutation.json' },
  timeoutMS: 15_000,
  timeoutFactor: 3,
  dryRunTimeoutMinutes: 10,
  // CI's Linux runners have four cores.
  concurrency: 4,
  tempDirName: '.stryker-tmp',
}
