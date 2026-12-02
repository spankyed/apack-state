// What the graph tool says when it fails: `--json` failing with something on stderr, a run that cannot read its files
// as source (a path not there, a directory, a file it cannot read or that TypeScript does not read) writing no JSON,
// and `graph:check` failing on a recorded graph that is not what its source says. Needs Node: the tool reads files,
// and `tools/graph.mts` is run as a process of its own.
//
//   npx vitest run checks/graph-cli-exits-check.mts
import { deepStrictEqual, ok, strictEqual } from 'node:assert'
import { spawnSync } from 'node:child_process'
import {
  appendFileSync,
  chmodSync,
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { run } from './checks.mts'
import { root, runCli, written } from './graph-helpers.mts'

const tsconfig = join(root, 'tsconfig.json')
/** One state, with `b` and `c`, which nothing enters: two defects `--check` fails on. */
const deadSrc = `
type S = { states: { a: {}; b: {}; c: {} } }
export const s = state<S>()({ initial: 'a', states: { a: {}, b: {}, c: {} } })`
/** One state with nothing wrong in it. */
const cleanSrc = `
type S = { states: { idle: {}; done: {} } }
export const s = state<S, { type: 'GO' }>()({ initial: 'idle', on: { GO: () => ({ at: 'done' }) }, states: { idle: {}, done: {} } })`

/**
 * `tools/graph.mts` over a tree of its own, with one example and its recorded graph, for as long as `use` takes: the
 * tool reads its examples and writes their graphs beside itself, so the repository's own are never touched. It is run
 * as a process and waited for.
 */
const recordedTree = <T,>(
  use: (tool: (flag: '--check' | '--write') => { status: number | null; err: string }, recorded: string) => T,
): T => {
  const tree = mkdtempSync(join(tmpdir(), 'apack-graph-recorded-'))
  try {
    mkdirSync(join(tree, 'tools'))
    mkdirSync(join(tree, 'examples'))
    copyFileSync(join(root, 'tools', 'graph.mts'), join(tree, 'tools', 'graph.mts'))
    copyFileSync(tsconfig, join(tree, 'tsconfig.json'))
    symlinkSync(join(root, 'src'), join(tree, 'src'), 'dir')
    symlinkSync(join(root, 'node_modules'), join(tree, 'node_modules'), 'dir')
    writeFileSync(join(tree, 'examples', 'one.mts'), `import { state } from '../src/index.ts'\n${deadSrc}\n`)
    const tool = (flag: '--check' | '--write'): { status: number | null; err: string } => {
      const ran = spawnSync(process.execPath, ['--import', 'tsx', join(tree, 'tools', 'graph.mts'), flag], {
        cwd: tree,
        encoding: 'utf8',
      })
      return { status: ran.status, err: ran.stderr }
    }
    return use(tool, join(tree, 'etc', 'graphs', 'one.txt'))
  } finally {
    rmSync(tree, { recursive: true, force: true })
  }
}

await run([
  [
    '--check --json that fails says why on stderr in one line, and stdout is still the JSON',
    () => {
      const failing = written(deadSrc, {}, (file) => runCli('--tsconfig', tsconfig, '--check', '--json', file))
      strictEqual(failing.status, 1)
      deepStrictEqual(
        failing.err.trim().split('\n').length,
        1,
        `one line on stderr, not ${JSON.stringify(failing.err)}`,
      )
      ok(/--check failed: 2 defect finding\(s\) in 1 file\(s\)/.test(failing.err), failing.err)
      strictEqual((JSON.parse(failing.out) as { version: number }).version, 1)

      const passing = written(cleanSrc, {}, (file) => runCli('--tsconfig', tsconfig, '--check', '--json', file))
      strictEqual(passing.status, 0, passing.err)
      strictEqual(passing.err, '')
    },
  ],
  [
    '--json that cannot read its files writes nothing to stdout, and says why on stderr',
    () => {
      const missing = runCli('--json', join(root, 'checks', 'graphs', 'no-such.mts'))
      strictEqual(missing.status, 1)
      strictEqual(missing.out, '')
      ok(missing.err.includes('No such file'), missing.err)
    },
  ],
  [
    '--json given a path it cannot read as source writes nothing to stdout, and says which and why on stderr',
    () => {
      const work = mkdtempSync(join(tmpdir(), 'apack-graph-unread-'))
      try {
        const notSource = join(work, 'notes.txt')
        writeFileSync(notSource, 'type S = { states: { a: {} } }\n')
        const cases: ReadonlyArray<readonly [string, string, RegExp]> = [
          ['a directory', work, /is a directory/],
          ['a file TypeScript does not read as source', notSource, /is not a file TypeScript reads as source/],
        ]
        for (const [name, path, why] of cases) {
          const ran = runCli('--tsconfig', tsconfig, '--json', path)
          strictEqual(ran.status, 1, name)
          strictEqual(ran.out, '', name)
          ok(ran.err.includes(path) && why.test(ran.err), `${name}: ${ran.err}`)
        }
        const missing = join(work, 'missing.ts')
        const both = runCli('--tsconfig', tsconfig, '--json', missing, work)
        strictEqual(both.out, '')
        ok(both.err.includes(`No such file: ${missing}`) && both.err.includes(`${work} is a directory`), both.err)
      } finally {
        rmSync(work, { recursive: true, force: true })
      }
    },
  ],
  [
    '--json given a file it cannot read writes nothing to stdout, and says why on stderr, where a file can be unreadable',
    () => {
      written(cleanSrc, {}, (file) => {
        chmodSync(file, 0o000)
        try {
          // Windows, and a user who reads every file, keep it readable: there is no unreadable file to give it there.
          try {
            readFileSync(file)
            return
          } catch {}
          const ran = runCli('--tsconfig', tsconfig, '--json', file)
          strictEqual(ran.status, 1)
          strictEqual(ran.out, '')
          ok(ran.err.includes(file) && /cannot be read/.test(ran.err), ran.err)
        } finally {
          chmodSync(file, 0o600)
        }
      })
    },
  ],
  [
    '--json given a source that declares no states writes the envelope with no graphs, and fails only under --strict',
    () => {
      const empty = written('export const n = 1', {}, (file) => [
        runCli('--tsconfig', tsconfig, '--json', file),
        runCli('--tsconfig', tsconfig, '--strict', '--json', file),
      ])
      const [plain, strict] = empty
      strictEqual(plain!.status, 0, plain!.err)
      deepStrictEqual((JSON.parse(plain!.out) as { files: Array<{ graphs: unknown[] }> }).files[0]!.graphs, [])
      ok(/No state definitions found/.test(plain!.err), plain!.err)
      strictEqual(strict!.status, 1)
      deepStrictEqual((JSON.parse(strict!.out) as { files: Array<{ graphs: unknown[] }> }).files[0]!.graphs, [])
    },
  ],
  [
    'graph:check fails on a recorded graph that is not what its source says, and passes on one that is',
    () => {
      recordedTree((tool, recorded) => {
        const unwritten = tool('--check')
        strictEqual(unwritten.status, 1, unwritten.err)
        ok(unwritten.err.includes('one.txt'), unwritten.err)
        strictEqual(tool('--write').status, 0)
        const fresh = tool('--check')
        strictEqual(fresh.status, 0, fresh.err)
        appendFileSync(recorded, '\nan edit nobody derived\n')
        const stale = tool('--check')
        strictEqual(stale.status, 1, stale.err)
        ok(stale.err.includes('one.txt'), stale.err)
      })
    },
  ],
])
