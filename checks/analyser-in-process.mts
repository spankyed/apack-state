// `checks/analyser.mts` as a mutation run of the graph analyser reads it (`vitest.mutants.mts` puts this module in its
// place): `analyseGraphs` and `runGraphCli` called on the thread of the check that calls them, through the module loader
// of that check. Stryker activates a mutant, counts its hits and records what each case covers on `globalThis`, which a
// thread of the analyser's own does not share: there, every mutant of `src/graph.ts` and `src/graph/` would be one no
// case covers, and none would be run.
//
// What bounds a reading here is Stryker's: a mutant that makes a reading go round without end is stopped by its hit
// limit or its timeout (`stryker.config.mjs`), and counted a timeout, which is a kill. A reading held to the bounds of
// `checks/analyser.mts` (`readWithoutEnd`) is a reading of those bounds and of nothing in `src/`, so it is that module's.
import type { GraphOptions, StateGraph } from '../src/graph.ts'
import { analyseGraphs as analyse, runGraphCli as runCli } from '../src/graph.ts'

// What the bounds are held to is the other module's, by a specifier that is not the one substituted.
export { CPU_CEILING_MS, IDLE_MS, readWithoutEnd, type Bounds } from '../checks/analyser.mts'

/** `analyseGraphs`, on this thread. */
export const analyseGraphs = (
  files: readonly string[],
  options?: GraphOptions,
): ReadonlyMap<string, readonly StateGraph[]> => analyse(files, options)

/** `runGraphCli`, on this thread: what it printed to each, and the code it ended with. */
export const runGraphCli = (argv: readonly string[]): { out: string; err: string; status: number } => {
  let out = ''
  let err = ''
  const status = runCli(argv, {
    out: (text) => {
      out += text
    },
    err: (text) => {
      err += text
    },
  })
  return { out, err, status }
}
