// What a pull request changed, as the mutants workflow (.github/workflows/mutants.yml) needs it said.
//
// The graph analyser (`src/graph.ts` and `src/graph/`) is mutated where a pull request changes it, and only there: each
// run of lines it adds or rewrites is a part of its own, given to Stryker as `file:first-last`, and the parts are dealt
// out to the workflow's shards, the longest first, each to the shard with the fewest lines so far. A part is never cut:
// a mutant that crosses the end of a part is in no shard's.
//
// What else it changed decides whether the parts of `src/` the workflow mutates on every pull request are run at all:
// `KERNEL` is what holds them, or is them.
//
// A change to more than `MOST_GRAPH_LINES` of the analyser's lines is too large to mutate within a pull request's
// shards: each mutant reruns the graph checks, so it would run for days. Its scope says `graph=false` and names the
// lines it leaves unmutated (`graph_skipped`), which the workflow says on the run, so a run that skipped them says so.
//
//   node scripts/mutants-changed.mjs --scope <base>              kernel=, graph= and graph_skipped=, a line each
//   node scripts/mutants-changed.mjs <base> <shard> <shards>     that shard's MUTATE, or nothing where it has none
import { execFileSync } from 'node:child_process'
import * as path from 'node:path'

/** The analyser's files: what the graph shards mutate. */
export const ANALYSER = ['src/graph.ts', 'src/graph/**']
/**
 * What the kernel shards hold to what they mutate, in order, as a workflow's `paths` reads it: a later pattern over an
 * earlier one, and `!` taking a path out. A change to anything else leaves their results as they were.
 */
export const KERNEL = [
  'src/**',
  '!src/graph.ts',
  '!src/graph/**',
  'checks/**',
  '!checks/graph*-check.mts',
  '!checks/graph-helpers.mts',
  '!checks/graph-oracle.mts',
  '!checks/analyser.mts',
  '!checks/analyser-in-process.mts',
  '!checks/api-doc-check.mts',
  'examples/**',
  'stryker.config.mjs',
  'vitest.config.mts',
  'vitest.mutants.mts',
  'package.json',
  'mutants.allowed.json',
  'scripts/mutants.mjs',
  'scripts/mutants-names.mjs',
  'scripts/mutants-changed.mjs',
  '.github/workflows/mutants.yml',
  'package-lock.json',
  'tsconfig*.json',
]

/** Whether `file` is one of `patterns`, read in order as a workflow's `paths` reads them. */
export const matches = (file, patterns) => {
  let found = false
  for (const pattern of patterns) {
    if (pattern.startsWith('!')) {
      if (path.posix.matchesGlob(file, pattern.slice(1))) found = false
    } else if (path.posix.matchesGlob(file, pattern)) found = true
  }
  return found
}

/**
 * The runs of lines a diff with no context (`git diff --unified=0`) adds or rewrites, each `{ file, first, last }` with
 * 1-based lines of the new file. A hunk that only takes lines away adds none.
 */
export const partsOf = (diff) => {
  const parts = []
  let file
  for (const line of diff.split('\n')) {
    const to = /^\+\+\+ (?:b\/(.*)|\/dev\/null)$/.exec(line)
    if (to) {
      file = to[1]
      continue
    }
    const hunk = /^@@ -\d+(?:,\d+)? \+(\d+)(?:,(\d+))? @@/.exec(line)
    if (!hunk || !file) continue
    const first = Number(hunk[1])
    const count = hunk[2] === undefined ? 1 : Number(hunk[2])
    if (count > 0) parts.push({ file, first, last: first + count - 1 })
  }
  return parts
}

/** Paths in the order of their characters, whatever the locale. */
const byPath = (a, b) => (a < b ? -1 : a > b ? 1 : 0)
/** The parts dealt out to `shards` shards, the longest first, each to the one with the fewest lines so far. */
export const deal = (parts, shards) => {
  const dealt = Array.from({ length: shards }, () => ({ lines: 0, parts: [] }))
  const longestFirst = [...parts].sort(
    (a, b) => b.last - b.first - (a.last - a.first) || byPath(a.file, b.file) || a.first - b.first,
  )
  for (const part of longestFirst) {
    const least = dealt.reduce((min, one) => (one.lines < min.lines ? one : min))
    least.lines += part.last - part.first + 1
    least.parts.push(part)
  }
  for (const one of dealt) one.parts.sort((a, b) => byPath(a.file, b.file) || a.first - b.first)
  return dealt.map((one) => one.parts)
}

/**
 * How many of the analyser's lines a pull request may change and still have them mutated in its shards: at about a
 * mutant a line and a minute or so a mutant on a runner, the most eight shards finish within their timeout.
 */
export const MOST_GRAPH_LINES = 600

/** What the graph shards do with `parts`: mutate them, or leave the lines they hold unmutated, when there are too many. */
export const graphScopeOf = (parts) => {
  const lines = parts.reduce((sum, { first, last }) => sum + last - first + 1, 0)
  return lines > MOST_GRAPH_LINES ? { graph: false, skipped: lines } : { graph: parts.length > 0, skipped: 0 }
}

/** Parts as Stryker's `mutate` takes them, comma-separated. */
export const mutateOf = (parts) => parts.map(({ file, first, last }) => `${file}:${first}-${last}`).join(',')

const git = (...args) => execFileSync('git', args, { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 })

if (import.meta.main) {
  const args = process.argv.slice(2)
  if (args[0] === '--scope' && args.length === 2) {
    const base = args[1]
    const files = git('diff', '--name-only', `${base}...HEAD`).split('\n').filter(Boolean)
    const parts = partsOf(
      git('diff', '--unified=0', '--no-color', `${base}...HEAD`, '--', ...ANALYSER.map((p) => `:(glob)${p}`)),
    )
    const { graph, skipped } = graphScopeOf(parts)
    console.log(`kernel=${files.some((file) => matches(file, KERNEL))}`)
    console.log(`graph=${graph}`)
    console.log(`graph_skipped=${skipped}`)
  } else if (args.length === 3 && !args[0].startsWith('-')) {
    const [base, shard, shards] = [args[0], Number(args[1]), Number(args[2])]
    if (!Number.isInteger(shards) || shards < 1 || !Number.isInteger(shard) || shard < 1 || shard > shards) {
      console.error(`A shard is one of 1 to the number of shards: ${shard} of ${shards}`)
      process.exit(1)
    }
    const parts = partsOf(
      git('diff', '--unified=0', '--no-color', `${base}...HEAD`, '--', ...ANALYSER.map((p) => `:(glob)${p}`)),
    )
    console.log(mutateOf(deal(parts, shards)[shard - 1]))
  } else {
    console.error('Usage: node scripts/mutants-changed.mjs --scope <base> | <base> <shard> <shards>')
    process.exit(1)
  }
}
