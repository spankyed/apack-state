// Holds `scripts/style-check.mjs` to flagging multiple statements or single-line if/else branches while allowing
// single-statement guards, multi-line if/else blocks, for-loop headers, and leading ASI-guard semicolons.
//
//   npx vitest run style
import { strictEqual } from 'node:assert'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { run } from './checks.mts'

const root = join(import.meta.dirname, '..')
const script = join(root, 'scripts', 'style-check.mjs')

const checkText = (code: string) => {
  const dir = mkdtempSync(join(tmpdir(), 'style-check-'))
  try {
    const file = join(dir, 'sample.ts')
    writeFileSync(file, code)
    return spawnSync(process.execPath, [script, file], { encoding: 'utf8' })
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

await run([
  ['flags multiple statements in blocks, switch cases, and top-level', () => {
    const res = checkText([
      'export const a = 1; export const b = 2',
      'export const fn = () => { foo(); bar() }',
      'export const sw = (x: number) => {',
      '  switch (x) {',
      '    case 1: foo(); return 1',
      '  }',
      '}',
    ].join('\n'))
    strictEqual(res.status, 1)
    strictEqual(res.stderr.includes(':1: multiple statements on one line'), true, res.stderr)
    strictEqual(res.stderr.includes(':2: multiple statements on one line'), true, res.stderr)
    strictEqual(res.stderr.includes(':5: multiple statements on one line'), true, res.stderr)
    strictEqual(res.stderr.includes('Found 3 style violation(s).'), true, res.stderr)
  }],

  ['flags single-line if/else while allowing multi-line if/else blocks and single-statement guards', () => {
    const res = checkText([
      'if (a) foo(); else bar()',
      'if (a) { foo() } else { bar() }',
      'if (a) return 1',
      'if (a) {',
      '  foo()',
      '} else {',
      '  bar()',
      '}',
      'for (let i = 0; i < 3; i++) foo(i)',
    ].join('\n'))
    strictEqual(res.status, 1)
    strictEqual(res.stderr.includes(':1: if and else branches on one line'), true, res.stderr)
    strictEqual(res.stderr.includes(':2: if and else branches on one line'), true, res.stderr)
    strictEqual(res.stderr.includes('Found 2 style violation(s).'), true, res.stderr)
  }],

  ['allows a leading ASI-guard semicolon on its own line', () => {
    const res = checkText([
      'const err = new Error("boom")',
      ';(Error as { captureStackTrace?: () => void }).captureStackTrace?.()',
      'throw err',
    ].join('\n'))
    strictEqual(res.status, 0, res.stderr)
  }],

  ['exits 0 on the repository src/ files', () => {
    const res = spawnSync(process.execPath, [script], { cwd: root, encoding: 'utf8' })
    strictEqual(res.status, 0, res.stderr)
    strictEqual(res.stdout.includes('style:check:'), true, res.stdout)
  }],
])
