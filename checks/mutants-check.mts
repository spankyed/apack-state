// Stryker report pruning (`scripts/mutants.mjs --prune`), allowlist validation (`scripts/mutants.mjs --check-list`),
// allowlist generation (`scripts/mutants-list.mjs`), and entry-by-entry 3-way merging (`scripts/mutants-merge.mjs`).
//
//   npx vitest run mutants
import { spawnSync } from 'node:child_process'
import { deepStrictEqual, ok, strictEqual } from 'node:assert'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { run } from './checks.mts'

const root = join(import.meta.dirname, '..')
const script = join(root, 'scripts', 'mutants.mjs')
const listScript = join(root, 'scripts', 'mutants-list.mjs')
const mergeScript = join(root, 'scripts', 'mutants-merge.mjs')

interface Mutant {
  id: string
  mutatorName?: string
  replacement?: string
  location: { start: { line: number; column: number }; end: { line: number; column: number } }
  status: string
}
interface Report {
  files: Record<string, { source: string; mutants: Mutant[] }>
}
interface AllowedEntry {
  key: string
  original: string
  why: string
}

const mutant = (id: string, startLine: number, endLine = startLine, startCol = 1, endCol = 10): Mutant => ({
  id,
  location: { start: { line: startLine, column: startCol }, end: { line: endLine, column: endCol } },
  status: 'Survived',
})

const withDir = (body: (dir: string) => void): void => {
  const dir = mkdtempSync(join(tmpdir(), 'mutants-check-'))
  try {
    body(dir)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

const withReport = (initial: Report, body: (file: string) => void): void => {
  withDir((dir) => {
    const file = join(dir, 'report.json')
    writeFileSync(file, JSON.stringify(initial))
    body(file)
  })
}

const runNode = (
  file: string,
  args: string[],
  env?: Record<string, string>,
): { out: string; err: string; status: number | null } => {
  const ran = spawnSync(process.execPath, [file, ...args], {
    cwd: root,
    encoding: 'utf8',
    env: { ...process.env, ...env },
  })
  return { out: ran.stdout, err: ran.stderr, status: ran.status }
}
const prune = (...args: string[]) => runNode(script, ['--prune', ...args])

const readReport = (file: string): Report => JSON.parse(readFileSync(file, 'utf8')) as Report
const readAllowed = (file: string): AllowedEntry[] => JSON.parse(readFileSync(file, 'utf8')) as AllowedEntry[]

await run([
  [
    'a line range keeps mutants just inside each boundary and drops those just outside or straddling',
    () => {
      const initial: Report = {
        files: {
          'src/kernel.ts': {
            source: 'x',
            mutants: [
              mutant('start-edge', 276, 276),
              mutant('end-edge', 550, 550),
              mutant('just-before', 275, 275),
              mutant('just-after', 551, 551),
              mutant('straddles-start', 274, 277),
              mutant('straddles-end', 549, 552),
            ],
          },
          'src/draft.ts': { source: 'y', mutants: [mutant('other-file', 10, 10)] },
        },
      }
      withReport(initial, (file) => {
        const { status, err } = prune('src/kernel.ts:276-550', file)
        strictEqual(status, 0, err)
        const after = readReport(file)
        deepStrictEqual(Object.keys(after.files), ['src/kernel.ts'])
        deepStrictEqual(
          after.files['src/kernel.ts']?.mutants.map((m) => m.id),
          ['start-edge', 'end-edge'],
        )
      })
    },
  ],
  [
    'a column range enforces start and end columns inclusively on 0-based boundaries',
    () => {
      const initial: Report = {
        files: {
          'src/kernel.ts': {
            source: 'x',
            mutants: [
              mutant('before-start-col', 5, 5, 4, 6), // 0-based col 3 < 4
              mutant('exact-bounds', 5, 6, 5, 5), // 0-based start col 4, end col 4
              mutant('past-end-col', 5, 6, 5, 6), // 0-based end col 5 > 4
            ],
          },
        },
      }
      withReport(initial, (file) => {
        const { status, err } = prune('src/kernel.ts:5:4-6:4', file)
        strictEqual(status, 0, err)
        deepStrictEqual(
          readReport(file).files['src/kernel.ts']?.mutants.map((m) => m.id),
          ['exact-bounds'],
        )
      })
    },
  ],
  [
    'a glob with negation keeps matching files, drops excluded ones even with zero mutants, and is a no-op once clean',
    () => {
      const initial: Report = {
        files: {
          'src/kernel.ts': { source: 'x', mutants: [mutant('excluded', 10, 10)] },
          'src/draft.ts': { source: 'y', mutants: [mutant('kept-top', 10, 10)] },
          'src/nested/part.ts': { source: 'z', mutants: [mutant('kept-nested', 10, 10)] },
        },
      }
      withReport(initial, (file) => {
        const first = prune('src/**/*.ts,!src/kernel.ts', file)
        strictEqual(first.status, 0, first.err)
        deepStrictEqual(Object.keys(readReport(file).files).sort(), ['src/draft.ts', 'src/nested/part.ts'])

        const mtime = statSync(file).mtimeMs
        const second = prune('src/**/*.ts,!src/kernel.ts', file)
        strictEqual(second.status, 0, second.err)
        strictEqual(second.out, '')
        strictEqual(statSync(file).mtimeMs, mtime)
      })

      const emptyExcluded: Report = {
        files: {
          'src/kernel.ts': { source: 'x', mutants: [] },
          'src/draft.ts': { source: 'y', mutants: [mutant('kept', 10, 10)] },
        },
      }
      withReport(emptyExcluded, (file) => {
        const ran = prune('src/**/*.ts,!src/kernel.ts', file)
        strictEqual(ran.status, 0, ran.err)
        ok(ran.out.includes('1 out-of-scope file(s)'), ran.out)
        deepStrictEqual(Object.keys(readReport(file).files), ['src/draft.ts'])
      })
    },
  ],
  [
    '--expect-none passes when everything is in scope and fails when any mutant or file is outside it',
    () => {
      const clean: Report = {
        files: {
          'src/kernel.ts': { source: 'x', mutants: [mutant('in', 1, 1), mutant('edge', 275, 275)] },
        },
      }
      withReport(clean, (file) => {
        const ran = prune('--expect-none', 'src/kernel.ts:1-275', file)
        strictEqual(ran.status, 0, ran.err)
      })

      const outOfRange: Report = {
        files: {
          'src/kernel.ts': { source: 'x', mutants: [mutant('in', 275, 275), mutant('out', 276, 276)] },
        },
      }
      withReport(outOfRange, (file) => {
        const ran = prune('--expect-none', 'src/kernel.ts:1-275', file)
        ok(ran.status !== 0 && ran.err.includes('src/kernel.ts:276-276'), ran.err)
      })

      const extraFile: Report = {
        files: {
          'src/kernel.ts': { source: 'x', mutants: [mutant('in', 10, 10)] },
          'src/draft.ts': { source: 'y', mutants: [] },
        },
      }
      withReport(extraFile, (file) => {
        const ran = prune('--expect-none', 'src/kernel.ts:1-275', file)
        ok(ran.status !== 0 && ran.err.includes('src/draft.ts'), ran.err)
      })
    },
  ],
  [
    'mutants-list drops stale entries, carries why across unique rewrites, and adds new survivors with empty why refused by mutants.mjs',
    () => {
      withDir((dir) => {
        const list = join(dir, 'allowed.json')
        const report = join(dir, 'report.json')
        writeFileSync(
          list,
          JSON.stringify([
            { key: 'src/b.ts | ConditionalExpression | if (stale) return | false', original: 'stale', why: 'gone' },
            { key: 'src/a.ts | StringLiteral | const label = "old" | ""', original: '"old"', why: 'wording only' },
          ]),
        )
        const source = 'const label = "old" // rewritten line\nconst fresh = true\n'
        writeFileSync(
          report,
          JSON.stringify({
            files: {
              'src/a.ts': {
                source,
                mutants: [
                  {
                    id: '1',
                    mutatorName: 'StringLiteral',
                    replacement: '""',
                    location: { start: { line: 1, column: 15 }, end: { line: 1, column: 20 } },
                    status: 'Survived',
                  },
                  {
                    id: '2',
                    mutatorName: 'BooleanLiteral',
                    replacement: 'false',
                    location: { start: { line: 2, column: 15 }, end: { line: 2, column: 19 } },
                    status: 'Survived',
                  },
                ],
              },
            },
          }),
        )

        const ran = runNode(listScript, [report], { MUTANTS_ALLOWED: list })
        strictEqual(ran.status, 0, ran.err)
        deepStrictEqual(readAllowed(list), [
          {
            key: 'src/a.ts | StringLiteral | const label = "old" // rewritten line | ""',
            original: '"old"',
            why: 'wording only',
          },
          { key: 'src/a.ts | BooleanLiteral | const fresh = true | false', original: 'true', why: '' },
        ])

        // scripts/mutants.mjs must refuse the newly added entry until its why is filled in
        const checked = runNode(script, [report], { MUTANTS_ALLOWED: list })
        ok(checked.status !== 0 && checked.err.includes('says why its mutant survives'), checked.err)
      })
    },
  ],
  [
    'mutants-merge merges disjoint adds, removals, identical adds, and one-sided why edits cleanly',
    () => {
      withDir((dir) => {
        const base = join(dir, 'base.json')
        const ours = join(dir, 'ours.json')
        const theirs = join(dir, 'theirs.json')
        const e = (id: string, why: string): AllowedEntry => ({
          key: `src/${id}.ts | M | ${id} | x`,
          original: id,
          why,
        })

        writeFileSync(
          base,
          JSON.stringify([
            e('keep', 'same'),
            e('drop-ours', 's'),
            e('drop-theirs', 's'),
            e('edit-ours', 'old'),
            e('edit-theirs', 'old'),
          ]),
        )
        writeFileSync(
          ours,
          JSON.stringify([
            e('keep', 'same'),
            e('drop-theirs', 's'),
            e('edit-ours', 'new-ours'),
            e('edit-theirs', 'old'),
            e('add-ours', 'wo'),
            e('add-both', 'same'),
          ]),
        )
        writeFileSync(
          theirs,
          JSON.stringify([
            e('keep', 'same'),
            e('drop-ours', 's'),
            e('edit-ours', 'old'),
            e('edit-theirs', 'new-theirs'),
            e('add-theirs', 'wt'),
            e('add-both', 'same'),
          ]),
        )

        const ran = runNode(mergeScript, [base, ours, theirs])
        strictEqual(ran.status, 0, ran.err)
        const byKey = new Map(readAllowed(ours).map((entry) => [entry.key, entry.why]))
        deepStrictEqual([...byKey.entries()].sort(), [
          ['src/add-both.ts | M | add-both | x', 'same'],
          ['src/add-ours.ts | M | add-ours | x', 'wo'],
          ['src/add-theirs.ts | M | add-theirs | x', 'wt'],
          ['src/edit-ours.ts | M | edit-ours | x', 'new-ours'],
          ['src/edit-theirs.ts | M | edit-theirs | x', 'new-theirs'],
          ['src/keep.ts | M | keep | x', 'same'],
        ])
      })
    },
  ],
  [
    'mutants-merge flags add/add, edit/edit, and edit/delete conflicts with git conflict markers while keeping disjoint entries',
    () => {
      withDir((dir) => {
        const base = join(dir, 'base.json')
        const ours = join(dir, 'ours.json')
        const theirs = join(dir, 'theirs.json')
        const e = (id: string, why: string): AllowedEntry => ({
          key: `src/${id}.ts | M | ${id} | x`,
          original: id,
          why,
        })

        writeFileSync(base, JSON.stringify([e('a', 'orig'), e('b', 'orig'), e('d', 'orig'), e('keep', 'same')]))
        writeFileSync(ours, JSON.stringify([e('a', 'ours-why'), e('c', 'c-ours'), e('d', 'd-ours'), e('keep', 'same')]))
        writeFileSync(
          theirs,
          JSON.stringify([
            e('b', 'theirs-why'),
            e('c', 'c-theirs'),
            e('d', 'd-theirs'),
            e('keep', 'same'),
            e('z-theirs', 'clean-add'),
          ]),
        )

        const ran = runNode(mergeScript, [base, ours, theirs])
        ok(ran.status !== 0, 'expected merge conflict')
        ok(ran.err.includes('theirs took it off, ours changed its why'), ran.err)
        ok(ran.err.includes('ours took it off, theirs changed its why'), ran.err)
        ok(ran.err.includes('added on both sides with different why'), ran.err)
        ok(ran.err.includes('its why was changed on both sides'), ran.err)
        const conflicted = readFileSync(ours, 'utf8')
        ok(
          conflicted.includes('<<<<<<< ours') &&
            conflicted.includes('=======') &&
            conflicted.includes('>>>>>>> theirs'),
          conflicted,
        )
        ok(conflicted.includes('z-theirs') && conflicted.includes('clean-add'), conflicted)
      })
    },
  ],
  [
    'mutants --check-list passes on the real mutants.allowed.json and catches orphaned lines, originals, bad paths, duplicates, and malformed entries',
    () => {
      const real = runNode(script, ['--check-list'])
      strictEqual(real.status, 0, real.err)
      ok(/mutants\.allowed\.json: \d+ entries match source/.test(real.out), real.out)

      withDir((dir) => {
        mkdirSync(join(dir, 'src'), { recursive: true })
        // Synthetic src/ fixture with CRLF endings, a union ` | ` in a line, a bitwise ` | ` in a replacement, and a multi-line block.
        writeFileSync(
          join(dir, 'src', 'sample.ts'),
          ['const x: string | undefined = a & b', 'const fn = () => {', '  return 1', '}', ''].join('\r\n'),
        )
        writeFileSync(join(dir, 'outside.ts'), 'const x = 1\n')
        const list = join(dir, 'allowed.json')
        const check = () => runNode(script, ['--check-list'], { MUTANTS_ALLOWED: list, MUTANTS_ROOT: dir })

        // Valid cases: union ` | ` in line, ` | ` in replacement, empty trailing replacement, and multi-line original.
        writeFileSync(
          list,
          JSON.stringify([
            {
              key: 'src/sample.ts | BitwiseOperator | const x: string | undefined = a & b | a | b',
              original: 'a & b',
              why: 'ok union + pipe repl',
            },
            {
              key: 'src/sample.ts | StringLiteral | const x: string | undefined = a & b | ',
              original: 'const x',
              why: 'ok empty repl',
            },
            {
              key: 'src/sample.ts | BlockStatement | const fn = () => { | {}',
              original: '{ return 1 }',
              why: 'ok multiline original',
            },
          ]),
        )
        const good = check()
        strictEqual(good.status, 0, good.err)

        // Orphaned line, orphaned original (both absent and elsewhere-only), non-canonical whitespace, empty line/mutator, bad paths, malformed key, duplicate.
        writeFileSync(
          list,
          JSON.stringify([
            {
              key: 'src/sample.ts | ConditionalExpression | if (missingLine) return | true',
              original: 'missingLine',
              why: 'stale line',
            },
            {
              key: 'src/sample.ts | BlockStatement | const fn = () => { | {}',
              original: '{ return 999 }',
              why: 'stale original',
            },
            {
              key: 'src/sample.ts | BitwiseOperator | const x: string | undefined = a & b | a | b',
              original: 'return 1',
              why: 'original on wrong line',
            },
            {
              key: 'src/sample.ts | BitwiseOperator | const x: string | undefined = a & b | a | b',
              original: ' a & b ',
              why: 'non-canonical whitespace',
            },
            { key: 'src/sample.ts | ArrowFunction |  | () => undefined', original: 'x', why: 'empty line' },
            { key: 'src/sample.ts |  | const fn = () => { | {}', original: '{ return 1 }', why: 'empty mutator' },
            { key: 'src | M | const fn = () => { | {}', original: '{ return 1 }', why: 'directory' },
            { key: 'outside.ts | M | const x = 1 | 2', original: '1', why: 'outside src' },
            { key: 'src/../outside.ts | M | const x = 1 | 2', original: '1', why: 'traversal' },
            { key: 'src\\sample.ts | M | const fn = () => { | {}', original: '{ return 1 }', why: 'backslash' },
            { key: 'malformed-key', original: 'x', why: 'bad' },
            { key: 'src/sample.ts | BlockStatement | const fn = () => { | {}', original: '{ return 1 }', why: 'dup 1' },
            { key: 'src/sample.ts | BlockStatement | const fn = () => { | {}', original: '{ return 1 }', why: 'dup 2' },
          ]),
        )
        const bad = check()
        strictEqual(bad.status, 1)
        ok(bad.err.includes('Orphaned line in src/sample.ts'), bad.err)
        ok(bad.err.includes('Orphaned original in src/sample.ts: src/sample.ts | BlockStatement'), bad.err)
        ok(bad.err.includes('Orphaned original in src/sample.ts: src/sample.ts | BitwiseOperator'), bad.err)
        ok(bad.err.includes('Non-canonical whitespace in original:'), bad.err)
        ok(bad.err.includes('Malformed key: src/sample.ts | ArrowFunction |  | () => undefined'), bad.err)
        ok(bad.err.includes('Malformed key: src/sample.ts |  | const fn = () => { | {}'), bad.err)
        ok(bad.err.includes('Missing or non-src file src:'), bad.err)
        ok(bad.err.includes('Missing or non-src file outside.ts:'), bad.err)
        ok(bad.err.includes('Missing or non-src file src/../outside.ts:'), bad.err)
        ok(bad.err.includes('Missing or non-src file src\\sample.ts:'), bad.err)
        ok(bad.err.includes('Malformed key: malformed-key'), bad.err)
        ok(bad.err.includes('Duplicate entry:'), bad.err)

        // Structural errors: non-array JSON, null element, blank original, blank why.
        writeFileSync(list, JSON.stringify({ not: 'an array' }))
        const nonArray = check()
        strictEqual(nonArray.status, 1)
        ok(nonArray.err.includes('must be a JSON array'), nonArray.err)
        writeFileSync(list, JSON.stringify([null]))
        const nullEntry = check()
        strictEqual(nullEntry.status, 1)
        ok(nullEntry.err.includes('must be an object with a string key'), nullEntry.err)
        writeFileSync(
          list,
          JSON.stringify([{ key: 'src/sample.ts | M | const fn = () => { | {}', original: '   ', why: 'ok' }]),
        )
        const blankOriginal = check()
        strictEqual(blankOriginal.status, 1)
        ok(blankOriginal.err.includes('(original)'), blankOriginal.err)
        writeFileSync(
          list,
          JSON.stringify([
            { key: 'src/sample.ts | M | const fn = () => { | {}', original: '{ return 1 }', why: '   ' },
          ]),
        )
        const blankWhy = check()
        strictEqual(blankWhy.status, 1)
        ok(blankWhy.err.includes('(why)'), blankWhy.err)
      })
    },
  ],
])
