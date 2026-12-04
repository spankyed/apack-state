// What the mutants workflow mutates of the graph analyser, and how it holds the list to it: the lines a pull request
// adds or rewrites (`scripts/mutants-changed.mjs`), dealt out to shards whole, and the list judged by what a run's
// reports mutated (`judgedBy`, `scripts/mutants-names.mjs`): for the analyser its lines, and for the rest its files.
//
//   npx vitest run --project node checks/mutants-graph-check.mts
import { spawnSync } from 'node:child_process'
import { deepStrictEqual, ok, strictEqual } from 'node:assert'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { run } from './checks.mts'

const root = join(import.meta.dirname, '..')
const changed = join(root, 'scripts', 'mutants-changed.mjs')
const mutants = join(root, 'scripts', 'mutants.mjs')
const list = join(root, 'scripts', 'mutants-list.mjs')

interface Part {
  readonly file: string
  readonly first: number
  readonly last: number
}
/** What `scripts/mutants-changed.mjs` exports, as it says it is: the script is JavaScript, and carries no types. */
const { deal, KERNEL, matches, MOST_GRAPH_LINES, mutateOf, partsOf } = (await import(pathToFileURL(changed).href)) as {
  deal: (parts: readonly Part[], shards: number) => Part[][]
  KERNEL: readonly string[]
  MOST_GRAPH_LINES: number
  matches: (file: string, patterns: readonly string[]) => boolean
  mutateOf: (parts: readonly Part[]) => string
  partsOf: (diff: string) => Part[]
}

/** A diff with no context, as git writes it: one file rewritten in two places and grown in one, one only cut. */
const DIFF = `diff --git a/src/graph/returns.ts b/src/graph/returns.ts
index 1..2 100644
--- a/src/graph/returns.ts
+++ b/src/graph/returns.ts
@@ -10,2 +10,3 @@ const a = 1
-old
-old
+new
+new
+new
@@ -40 +41 @@ const b = 2
-old
+new
@@ -90,0 +92,2 @@ const c = 3
+added
+added
diff --git a/src/graph/spread.ts b/src/graph/spread.ts
--- a/src/graph/spread.ts
+++ b/src/graph/spread.ts
@@ -5,3 +4,0 @@ const d = 4
-gone
-gone
-gone
diff --git a/src/graph/old.ts b/src/graph/old.ts
deleted file mode 100644
--- a/src/graph/old.ts
+++ /dev/null
@@ -1,2 +0,0 @@
-gone
-gone
`

/** A mutant of `file` on line `line` (1-based) of `source`, changing the whole of its trimmed text. */
const mutant = (id: string, source: string, line: number, status: string) => {
  const text = source.split('\n')[line - 1]!
  const indent = text.length - text.trimStart().length
  return {
    id,
    mutatorName: 'BooleanLiteral',
    replacement: 'false',
    status,
    location: { start: { line, column: indent + 1 }, end: { line, column: text.length + 1 } },
  }
}
const SOURCE = ['const one = true', 'const two = true', 'const three = true', 'const four = true'].join('\n')
/** The entry `mutants.allowed.json` would have for that mutant. */
const entry = (file: string, line: number) => {
  const text = SOURCE.split('\n')[line - 1]!.trim()
  return { key: `${file} | BooleanLiteral | ${text} | false`, original: text, why: 'a why' }
}

/** `scripts/mutants.mjs` run over `report` with `allowed` as the list: how it ended, and what it said. */
const judged = (args: (report: string) => string[], report: object, allowed: object[]) => {
  const work = mkdtempSync(join(tmpdir(), 'apack-mutants-graph-'))
  try {
    writeFileSync(join(work, 'report.json'), JSON.stringify(report))
    writeFileSync(join(work, 'allowed.json'), JSON.stringify(allowed))
    const ran = spawnSync(process.execPath, [mutants, ...args(join(work, 'report.json'))], {
      encoding: 'utf8',
      env: { ...process.env, MUTANTS_ALLOWED: join(work, 'allowed.json') },
    })
    return { status: ran.status, said: `${ran.stdout}${ran.stderr}` }
  } finally {
    rmSync(work, { recursive: true, force: true })
  }
}

await run([
  [
    'the parts of a change are the runs of lines it adds or rewrites, and a hunk that only takes lines away is none',
    () => {
      deepStrictEqual(partsOf(DIFF), [
        { file: 'src/graph/returns.ts', first: 10, last: 12 },
        { file: 'src/graph/returns.ts', first: 41, last: 41 },
        { file: 'src/graph/returns.ts', first: 92, last: 93 },
      ])
      strictEqual(
        mutateOf(partsOf(DIFF)),
        'src/graph/returns.ts:10-12,src/graph/returns.ts:41-41,src/graph/returns.ts:92-93',
      )
      deepStrictEqual(partsOf(''), [])
    },
  ],
  [
    'parts are dealt out whole, each to one shard, the longest first to the shard with the fewest lines',
    () => {
      const parts = [
        { file: 'src/graph/a.ts', first: 1, last: 10 },
        { file: 'src/graph/a.ts', first: 20, last: 23 },
        { file: 'src/graph/b.ts', first: 5, last: 9 },
        { file: 'src/graph/b.ts', first: 50, last: 50 },
        { file: 'src/graph.ts', first: 7, last: 9 },
      ]
      const dealt = deal(parts, 2)
      // 10 lines to the first, 5 and 4 and 3 to the second (12), and the last line to the first (11).
      deepStrictEqual(dealt, [
        [
          { file: 'src/graph/a.ts', first: 1, last: 10 },
          { file: 'src/graph/b.ts', first: 50, last: 50 },
        ],
        [
          { file: 'src/graph.ts', first: 7, last: 9 },
          { file: 'src/graph/a.ts', first: 20, last: 23 },
          { file: 'src/graph/b.ts', first: 5, last: 9 },
        ],
      ])
      deepStrictEqual(dealt.flat().length, parts.length)
      deepStrictEqual(deal(parts.slice(0, 1), 3), [[parts[0]], [], []])
      deepStrictEqual(deal([], 2), [[], []])
    },
  ],
  [
    'the kernel shards are run for a change to what they mutate or hold, and not for one to the analyser or its checks',
    () => {
      for (const file of [
        'src/kernel.ts',
        'src/graph-like.ts',
        'checks/kernel-check.mts',
        'checks/graphs/soundness.mts',
        'examples/commit.mts',
        'vitest.mutants.mts',
        'tsconfig.build.json',
        'scripts/mutants.mjs',
        'scripts/mutants-changed.mjs',
      ])
        ok(matches(file, KERNEL), `${file} is the kernel shards'`)
      for (const file of [
        'src/graph.ts',
        'src/graph/returns.ts',
        'checks/graph-oracle-check.mts',
        'checks/graph-oracle.mts',
        'checks/graph-helpers.mts',
        'checks/analyser.mts',
        'checks/analyser-in-process.mts',
        'checks/api-doc-check.mts',
        'docs/files.md',
        'scripts/mutants-list.mjs',
      ])
        ok(!matches(file, KERNEL), `${file} is not the kernel shards'`)
    },
  ],
  [
    'a shard of a change in a repository is the lines it added to the analyser, and the scope says what to run',
    () => {
      const work = mkdtempSync(join(tmpdir(), 'apack-mutants-changed-'))
      const git = (...args: string[]): string => {
        const ran = spawnSync('git', args, { cwd: work, encoding: 'utf8' })
        strictEqual(ran.status, 0, ran.stderr)
        return ran.stdout
      }
      const node = (...args: string[]) =>
        spawnSync(process.execPath, [changed, ...args], { cwd: work, encoding: 'utf8' })
      try {
        git('init', '-q', '-b', 'base')
        git('config', 'user.email', 'check@example.invalid')
        git('config', 'user.name', 'check')
        git('config', 'commit.gpgsign', 'false')
        git('config', 'core.hooksPath', join(work, 'no-hooks'))
        mkdirSync(join(work, 'src', 'graph'), { recursive: true })
        writeFileSync(join(work, 'src', 'graph', 'returns.ts'), 'one\ntwo\nthree\n')
        writeFileSync(join(work, 'README.md'), 'read me\n')
        git('add', '.')
        git('commit', '-q', '-m', 'base')
        git('checkout', '-q', '-b', 'change')
        writeFileSync(join(work, 'src', 'graph', 'returns.ts'), 'one\nTWO\nthree\nfour\n')
        writeFileSync(join(work, 'README.md'), 'read me again\n')
        git('commit', '-q', '-am', 'change')
        deepStrictEqual(node('--scope', 'base').stdout, 'kernel=false\ngraph=true\ngraph_skipped=0\n')
        strictEqual(node('base', '1', '2').stdout, 'src/graph/returns.ts:2-2\n')
        strictEqual(node('base', '2', '2').stdout, 'src/graph/returns.ts:4-4\n')
        strictEqual(node('base', '3', '2').status, 1)
        writeFileSync(join(work, 'src', 'kernel.ts'), 'kernel\n')
        git('add', '.')
        git('commit', '-q', '-m', 'kernel')
        deepStrictEqual(node('--scope', 'base').stdout, 'kernel=true\ngraph=true\ngraph_skipped=0\n')
        const many = Array.from({ length: MOST_GRAPH_LINES + 1 }, (_, i) => `line ${i}`).join('\n')
        writeFileSync(join(work, 'src', 'graph', 'spread.ts'), `${many}\n`)
        git('add', '.')
        git('commit', '-q', '-m', 'too much')
        deepStrictEqual(
          node('--scope', 'base').stdout,
          `kernel=true\ngraph=false\ngraph_skipped=${MOST_GRAPH_LINES + 3}\n`,
        )
      } finally {
        rmSync(work, { recursive: true, force: true })
      }
    },
  ],
  [
    '--all judges an entry of the analyser by the lines its reports mutated, and any other by the files they mutated',
    () => {
      const file = 'src/graph/part.ts'
      // A run over lines 2 and 3 of the file, as a graph shard mutates the lines a pull request changed.
      const report = (two: string, three: string) => ({
        files: { [file]: { source: SOURCE, mutants: [mutant('2', SOURCE, 2, two), mutant('3', SOURCE, 3, three)] } },
      })
      const all = (path: string) => ['--all', '', path]
      const listed = [entry(file, 2), entry(file, 1), entry(file, 4), entry('src/draft.ts', 1)]
      strictEqual(judged(all, report('Survived', 'Killed'), listed).status, 0)
      const unlisted = judged(all, report('Survived', 'Survived'), listed)
      strictEqual(unlisted.status, 1)
      ok(unlisted.said.includes('const three = true'), unlisted.said)
      const killed = judged(all, report('Killed', 'Killed'), listed)
      strictEqual(killed.status, 1)
      ok(killed.said.includes('no longer surviving') && killed.said.includes('const two = true'), killed.said)
      for (const other of ['const one = true', 'const four = true', 'src/draft.ts'])
        ok(!killed.said.includes(other), killed.said)
      // A line of the analyser that is gone from the file the run mutated is said of, mutated or not.
      const gone = {
        key: `${file} | BooleanLiteral | const five = true | false`,
        original: 'const five = true',
        why: 'a why',
      }
      const goneSaid = judged(all, report('Survived', 'Killed'), [...listed, gone])
      strictEqual(goneSaid.status, 1)
      ok(goneSaid.said.includes('const five = true'), goneSaid.said)
    },
  ],
  [
    "--all judges every entry for a file its reports mutated, and none of the analyser's that they did not",
    () => {
      const report = { files: { 'src/draft.ts': { source: SOURCE, mutants: [mutant('0', SOURCE, 1, 'Killed')] } } }
      const all = (path: string) => ['--all', '', path]
      strictEqual(judged(all, report, [entry('src/graph/part.ts', 1), entry('src/graph.ts', 2)]).status, 0)
      const stale = judged(all, report, [entry('src/graph/part.ts', 1), entry('src/draft.ts', 1)])
      strictEqual(stale.status, 1)
      ok(stale.said.includes('src/draft.ts') && !stale.said.includes('src/graph/part.ts'), stale.said)
    },
  ],
  [
    'mutants-list over a graph shard takes off what it killed, adds what survived, and keeps what it did not mutate',
    () => {
      const file = 'src/graph/part.ts'
      const report = {
        files: {
          [file]: { source: SOURCE, mutants: [mutant('2', SOURCE, 2, 'Killed'), mutant('3', SOURCE, 3, 'Survived')] },
        },
      }
      const work = mkdtempSync(join(tmpdir(), 'apack-mutants-graph-list-'))
      try {
        writeFileSync(join(work, 'report.json'), JSON.stringify(report))
        writeFileSync(
          join(work, 'allowed.json'),
          JSON.stringify([entry(file, 1), entry(file, 2), entry('src/draft.ts', 1)]),
        )
        const ran = spawnSync(process.execPath, [list, join(work, 'report.json')], {
          encoding: 'utf8',
          env: { ...process.env, MUTANTS_ALLOWED: join(work, 'allowed.json') },
        })
        strictEqual(ran.status, 0, ran.stderr)
        const written = JSON.parse(readFileSync(join(work, 'allowed.json'), 'utf8')) as Array<{
          key: string
          why: string
        }>
        deepStrictEqual(
          written.map((one) => [one.key.split(' | ')[0], one.key.split(' | ')[2], one.why]),
          [
            [file, 'const one = true', 'a why'],
            ['src/draft.ts', 'const one = true', 'a why'],
            [file, 'const three = true', ''],
          ],
        )
      } finally {
        rmSync(work, { recursive: true, force: true })
      }
    },
  ],
])
