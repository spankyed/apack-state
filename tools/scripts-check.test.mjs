// The scripts check, run over a copy of this repository's manifest and lockfile with one script changed.
//
//   node --test 'tools/*.test.mjs'
import { deepStrictEqual, ok } from 'node:assert'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { test } from 'node:test'
import { ambiguousBins, ambiguousCalls, scriptsProblems } from './scripts-check.mjs'
import { ROOT } from './tree.mjs'

const MANIFEST = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'))
const LOCK = fs.readFileSync(path.join(ROOT, 'package-lock.json'), 'utf8')

/** What the check finds in a copy of the repository whose `typecheck` script is `script`. */
const found = (script) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'apack-scripts-'))
  try {
    const manifest = { ...MANIFEST, scripts: { ...MANIFEST.scripts, typecheck: script } }
    fs.writeFileSync(path.join(root, 'package.json'), JSON.stringify(manifest))
    fs.writeFileSync(path.join(root, 'package-lock.json'), LOCK)
    return scriptsProblems(root).problems
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
}

test('this repository installs more than one package declaring tsc, and its scripts call none through .bin', () => {
  ok((ambiguousBins(JSON.parse(LOCK)).get('tsc') ?? []).length > 1, 'tsc is declared by one package here')
  deepStrictEqual(scriptsProblems(ROOT).problems, [])
})

test('a script that runs tsc through node_modules/.bin, however it is written, wrapped, quoted, escaped, defaulted or cased, is refused once with the fix', () => {
  for (const script of [
    'tsc -b',
    'npx tsc -b',
    'npx --no-install tsc -b',
    'npm exec -- tsc -b',
    'node_modules/.bin/tsc -b',
    './node_modules/.bin/tsc -b',
    'node node_modules/.bin/tsc -b',
    'NODE_OPTIONS=--x tsc -b',
    'oxfmt . && tsc -b',
    'node -e "1" ; tsserver',
    'cross-env NODE_OPTIONS=x tsc -b',
    'env FOO=1 tsc -b',
    'time tsc -b',
    'nice tsc -b',
    'sh -c "tsc -b"',
    "bash -c 'tsc -b'",
    'concurrently "tsc -b --watch" "node x"',
    'node --stack-size 2000 node_modules/.bin/tsc -b',
    'node -r ./hook.cjs node_modules/.bin/tsc',
    '"tsc" -b',
    "'tsc' -b",
    '!tsc',
    'if true; then tsc -b; fi',
    'node x.js\ntsc -b',
    'echo `tsc -v`',
    'echo $(tsc -v)',
    'oxlint || tsc',
    'oxlint | tsc',
    'X=tsc',
    'oxlint;tsc',
    'oxlint&&tsc',
    'tsc&',
    'oxlint||tsc',
    'oxlint|tsc',
    '(tsc)',
    'echo $(tsc)',
    '`tsc`',
    'tsc>out',
    'tsc<in',
    '\\tsc',
    't\\sc',
    't"s"c',
    "ts''c",
    '"ts"c',
    '${x:-tsc}',
    '${x-tsc}',
    '${x+tsc}',
    '${x?tsc}',
    'echo {tsc,oxlint}',
    'node_modules\\.bin\\tsc',
    '.bin/tsc.cmd',
    'node node_modules/typescript/bin/../../.bin/tsc -b',
    'node node_modules/../bin/tsc -b',
    'node node_modules/@scope/../bin/tsc -b',
    'node node_modules/typescript/bin/node_modules/.bin/tsc -b',
    'tsc -b && tsc -p other',
    'TSC -b',
    'Tsc -b',
    'node_modules/.bin/TSC.CMD',
    '${xy-tsc} -b',
    '${x_1:-tsc}',
    'node node_modules\\typescript\\bin\\..\\..\\.bin\\tsc -b',
    'node node_modules\\..\\bin\\tsc -b',
  ]) {
    const problems = found(script)
    deepStrictEqual(problems.length, 1, `${script}: ${problems.join('; ')}`)
    ok(problems[0].includes('package.json scripts.typecheck runs'), problems[0])
    ok(problems[0].includes('node node_modules/typescript/bin/tsc'), problems[0])
  }
})

test('a script that calls each command by its package, with either separator, or names one only within a longer word, is not', () => {
  for (const script of [
    'node node_modules/typescript/bin/tsc -b',
    'node node_modules/typescript-6/bin/tsc -b',
    './node_modules/typescript/bin/tsc -b',
    'node node_modules/@scope/tool/bin/tsc',
    'oxlint --deny-warnings',
    'node --test checks/graph/*.test.mts',
    'node x.js --project tsconfig.json',
    'node x.js --tsc-foo',
    'node tools/tsc.mjs',
    '"node_modules/typescript/bin/tsc" -b',
    'node x.js --mode=tsc-like',
    'node node_modules\\typescript\\bin\\tsc -b',
    '.\\node_modules\\typescript\\bin\\tsc',
  ])
    deepStrictEqual(found(script), [], script)
})

test('a command is found whatever case its package declares it in', () => {
  deepStrictEqual(ambiguousCalls('tsc -b', new Map([['TSC', ['a', 'b']]])), ['TSC'])
})

test('only packages at the top of node_modules, which npm links into its .bin, make a command ambiguous', () => {
  const lock = {
    packages: {
      '': { name: 'x' },
      'node_modules/typescript': { bin: { tsc: 'bin/tsc' } },
      'node_modules/tool/node_modules/typescript': { bin: { tsc: 'bin/tsc' } },
      'node_modules/oxlint': { bin: { oxlint: 'bin/oxlint' } },
    },
  }
  deepStrictEqual([...ambiguousBins(lock)], [])
  const another = { ...lock.packages, 'node_modules/typescript-6': { bin: { tsc: 'bin/tsc' } } }
  deepStrictEqual([...ambiguousBins({ packages: another })], [['tsc', ['typescript', 'typescript-6']]])
})
