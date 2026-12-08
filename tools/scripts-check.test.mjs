// The scripts check, run over a copy of this repository's manifest and lockfile with one script changed.
//
//   node --test 'tools/*.test.mjs'
import { deepStrictEqual, ok } from 'node:assert'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { test } from 'node:test'
import { ambiguousBins, scriptsProblems } from './scripts-check.mjs'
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

test('a script that calls tsc through node_modules/.bin, however it is written, is refused with the fix', () => {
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
  ]) {
    const problems = found(script)
    deepStrictEqual(problems.length, 1, `${script}: ${problems.join('; ')}`)
    ok(problems[0].includes('package.json scripts.typecheck calls'), problems[0])
    ok(problems[0].includes('node node_modules/typescript/bin/tsc'), problems[0])
  }
})

test('a script that calls each command by its package, or one only one package declares, is not', () => {
  for (const script of [
    'node node_modules/typescript/bin/tsc -b',
    'node node_modules/typescript-6/bin/tsc -b',
    'oxlint --deny-warnings',
    'node --test checks/graph/*.test.mts',
  ])
    deepStrictEqual(found(script), [], script)
})
