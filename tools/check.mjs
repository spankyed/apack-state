// Everything a change must pass, and all CI runs: `npm run check`. Each part says what it found, and the command
// fails if any part did.
import { spawnSync } from 'node:child_process'
import * as fs from 'node:fs'
import * as path from 'node:path'
import ts from 'typescript-6'
import { CLAIMS } from './claims.mjs'
import { docsProblems } from './docs-check.mjs'
import { LAYERS, layersProblems } from './layers.mjs'
import { ROOT, readTree, renderDoc, writtenDoc } from './tree.mjs'

const failed = []
const part = (name, problems, passed) => {
  if (problems.length === 0) console.log(`ok    ${name}: ${passed}`)
  else {
    failed.push(name)
    console.error(`FAIL  ${name}\n${problems.map((problem) => `      ${problem}`).join('\n')}`)
  }
}
const run = (name, args, passed) => {
  const ran = spawnSync(process.execPath, args, { cwd: ROOT, encoding: 'utf8' })
  const said = `${ran.stdout}${ran.stderr}`.trim().split('\n')
  part(name, ran.status === 0 ? [] : said, passed ?? said.at(-1))
}
// A command of a package this one depends on for development
const bin = (name, file, args, passed) => run(name, [path.join('node_modules', file), ...args], passed)

run('workflows', [path.join('tools', 'workflows-check.mjs')])
run('scripts', [path.join('tools', 'scripts-check.mjs')])

const { problems, held } = await readTree()
part('claims', problems, `${CLAIMS.length} claims, and every mark in the tree names one it may hold`)
if (problems.length === 0) {
  const stale = writtenDoc() === renderDoc(held) ? [] : ['docs/claims.md is stale: run `npm run claims:update`']
  part('claims.md', stale, 'what the ledger and the tree say')
}

part('documents', docsProblems(ROOT), 'every relative link resolves and no line of prose is over 120 columns')

part(
  'layers',
  layersProblems(ROOT),
  `${Object.keys(LAYERS).length} layers, each a project that references only what it may see`,
)
const runStatus = (args) => {
  const ran = spawnSync(process.execPath, args, { cwd: ROOT, encoding: 'utf8' })
  return ran.status === 0 ? [] : `${ran.stdout}${ran.stderr}`.trim().split('\n')
}
const importFeatureOnlyPackage = () => {
  const rel = path.join('checks', 'real', 'import', 'feature.ts')
  const allowed = '../../../package/index.ts'
  const info = ts.preProcessFile(fs.readFileSync(path.join(ROOT, rel), 'utf8'), true, true)
  const problems = []
  for (const file of info.importedFiles) {
    if (file.fileName !== allowed) {
      problems.push(`${rel} imports '${file.fileName}', and may import only '${allowed}'`)
    }
  }
  for (const ref of [...info.referencedFiles, ...info.typeReferenceDirectives]) {
    problems.push(`${rel} has reference directive '${ref.fileName}', and may import only '${allowed}'`)
  }
  return problems
}
const tsc = path.join('node_modules', 'typescript/bin/tsc')
const typeProblems = runStatus([tsc, '-b'])
if (typeProblems.length === 0) {
  typeProblems.push(...importFeatureOnlyPackage())
  typeProblems.push(...runStatus([tsc, '-p', path.join('checks', 'real', 'import', 'tsconfig.json'), '--noEmit']))
}
part('types', typeProblems, 'every layer compiles, against the language’s own library and nothing else')
bin('format', 'oxfmt/bin/oxfmt', ['--check', '.'], 'every file is as the formatter leaves it')
bin('lint', 'oxlint/bin/oxlint', ['--deny-warnings'], 'the linter finds nothing')

// The tooling's own cases
run('tools', ['--test', 'tools/*.test.mjs'], 'its cases pass')

// The reference against the conformance suite
run('conformance', ['--test', 'checks/**/*.test.mjs'], 'the reference does what every case says')

// The graph analyser against what it is held to read
run('graph', ['--test', 'checks/graph/*.test.mts'], 'the analyser reads what every case says')

if (failed.length > 0) {
  console.error(`\n${failed.length} of the checks failed: ${failed.join(', ')}`)
  process.exit(1)
}
