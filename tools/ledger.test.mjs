// The ledger's reader and the document check, run over small trees made for each case.
//
//   node --test 'tools/*.test.mjs'
import { deepStrictEqual, ok, strictEqual } from 'node:assert'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { test } from 'node:test'
import { docsProblems } from './docs-check.mjs'
import { findMarks, judge, ledgerProblems, open, readMarks, render } from './ledger.mjs'

const kinds = {
  conformance: {
    is: 'A case on every kernel',
    dir: 'conformance',
    suite: { index: 'conformance/index.ts', list: 'cases' },
  },
  model: { is: 'A model', dir: 'models' },
  real: { is: 'On a real store', dir: 'checks/real' },
}
const stages = [
  [1, 'First'],
  [2, 'Second'],
]
const families = { gate: 'The gate', step: 'A step' }
const claims = [
  {
    id: 'gate.holds',
    says: 'Nothing leaves early.',
    from: 'a document',
    needs: { conformance: 1, model: 2 },
  },
  { id: 'step.whole', says: 'A step is whole.', from: 'a document', needs: { conformance: 1 } },
  { id: 'step.old', says: 'Once believed.', from: 'a document', withdrawn: 'It was false.' },
  { id: 'step.maybe', says: 'Not decided.', from: 'a document', proposed: 'Nobody decided.' },
]
const ledger = { claims, kinds, stages, families }

/** A tree of `files` (path to text) in a directory of its own, removed when `use` returns. */
const withTree = (files, use) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ledger-test-'))
  try {
    for (const [file, text] of Object.entries(files)) {
      fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true })
      fs.writeFileSync(path.join(root, file), text)
    }
    return use(root)
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
}
const read = (files) => withTree(files, (root) => judge(ledger, findMarks(root)))

/** The same tree read as the commands read it, with each suite asked what it runs. */
const readRun = async (files) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ledger-test-'))
  try {
    for (const [file, text] of Object.entries(files)) {
      fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true })
      fs.writeFileSync(path.join(root, file), text)
    }
    return await readMarks(root, ledger)
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
}
/** A suite's index that runs the list `gate` of `./gate.ts`. */
const INDEX = "import { gate } from './gate.ts'\nexport const cases = [...gate]\n"
const THROWS = "run: () => {\n      throw new Error('never run')\n    },"
/** `ok` where the one problem is at `at` and says `says`, and nothing is held. */
const refused = ({ problems, held }, at, says) => {
  strictEqual(problems.length, 1, problems.join('; '))
  ok(problems[0].startsWith(`${at}: `) && problems[0].includes(says), problems[0])
  strictEqual(held.size, 0)
  deepStrictEqual(
    open(ledger, held, 1).map(({ id }) => id),
    ['gate.holds', 'step.whole'],
  )
}

test('a mark in its kind’s directory holds the claim, and the claim is open again without it', () => {
  const marked = read({ 'conformance/gate.ts': '// holds: gate.holds\nexport const x = 1\n' })
  deepStrictEqual(marked.problems, [])
  deepStrictEqual(marked.held.get('gate.holds'), { conformance: ['conformance/gate.ts'] })
  deepStrictEqual(
    open(ledger, marked.held, 1).map(({ id, kind }) => `${id} ${kind}`),
    ['step.whole conformance'],
  )

  const unmarked = read({ 'conformance/gate.ts': 'export const x = 1\n' })
  strictEqual(unmarked.held.size, 0)
  deepStrictEqual(
    open(ledger, unmarked.held, 1).map(({ id, kind }) => `${id} ${kind}`),
    ['gate.holds conformance', 'step.whole conformance'],
  )
})

test('a gate counts the needs of its stage and of the stages before it, and no later one', () => {
  const none = new Map()
  strictEqual(open(ledger, none, 1).length, 2)
  deepStrictEqual(
    open(ledger, none, 2).map(({ id, kind, stage }) => `${id} ${kind} ${stage}`),
    ['gate.holds conformance 1', 'gate.holds model 2', 'step.whole conformance 1'],
  )
})

test('one kind of evidence does not stand in for another', () => {
  const { held } = read({ 'models/gate.ts': '// holds: gate.holds\n' })
  deepStrictEqual(held.get('gate.holds'), { model: ['models/gate.ts'] })
  ok(open(ledger, held, 2).some(({ id, kind }) => id === 'gate.holds' && kind === 'conformance'))
})

test('a mark is refused where it could count for nothing, and counts for nothing', () => {
  const cases = {
    'no such claim': ['conformance/a.ts', '// holds: gate.missing\n', 'is no claim'],
    'a withdrawn claim': ['conformance/a.ts', '// holds: step.old\n', 'is withdrawn'],
    'a proposed claim': ['conformance/a.ts', '// holds: step.maybe\n', 'is proposed'],
    'a kind the claim does not need': ['models/a.ts', '// holds: step.whole\n', 'does not need'],
    'outside every kind’s directory': ['src/a.ts', '// holds: gate.holds\n', 'no kind of evidence lives'],
    'two ids on one line': ['conformance/a.ts', '// holds: gate.holds, step.whole\n', 'is not an id'],
    'no id': ['conformance/a.ts', '// holds:\n', 'is not an id'],
  }
  for (const [name, [file, text, says]] of Object.entries(cases)) {
    const { problems, held } = read({ [file]: text })
    strictEqual(problems.length, 1, name)
    ok(problems[0].startsWith(`${file}:1: `) && problems[0].includes(says), `${name}: ${problems[0]}`)
    strictEqual(held.size, 0, name)
  }
})

test('a directory whose name only begins as a kind’s is not that kind', () => {
  const { problems } = read({ 'models-old/a.ts': '// holds: gate.holds\n' })
  ok(problems[0]?.includes('no kind of evidence lives'), String(problems))
})

test('marks are not read from what is installed, built, written about or tooling', () => {
  const mark = '// holds: gate.missing\n'
  const { problems } = read({
    'node_modules/pkg/conformance/a.js': mark,
    'conformance/node_modules/pkg/a.js': mark,
    'dist/conformance/a.js': mark,
    'docs/example.ts': mark,
    'tools/a.mjs': mark,
    'conformance/notes.md': mark,
  })
  deepStrictEqual(problems, [])
})

test('a mark is a comment line of its own, so one quoted after code holds nothing', () => {
  const { held, problems } = read({
    'conformance/a.ts': "const example = 'x' // holds: gate.holds\n",
  })
  deepStrictEqual(problems, [])
  strictEqual(held.size, 0)
})

test('several marks in one file each hold their claim, and a file is listed once', () => {
  const { held, problems } = read({
    'conformance/a.ts': '// holds: gate.holds\n// holds: step.whole\n  // holds: gate.holds\n',
  })
  deepStrictEqual(problems, [])
  deepStrictEqual(held.get('gate.holds'), { conformance: ['conformance/a.ts'] })
  deepStrictEqual(held.get('step.whole'), { conformance: ['conformance/a.ts'] })
})

test('a mark over a case its suite exports holds the claim', async () => {
  const { problems, held } = await readRun({
    'conformance/index.ts': INDEX,
    'conformance/gate.ts': `export const gate = [\n  // holds: gate.holds\n  {\n    name: 'nothing leaves early',\n    ${THROWS}\n  },\n]\n`,
  })
  deepStrictEqual(problems, [])
  deepStrictEqual(held.get('gate.holds'), { conformance: ['conformance/gate.ts'] })
  deepStrictEqual(
    open(ledger, held, 1).map(({ id }) => id),
    ['step.whole'],
  )
})

test('a mark over a case in a file the suite’s index does not import holds nothing, and is named', async () => {
  const read = await readRun({
    'conformance/index.ts': INDEX,
    'conformance/gate.ts': 'export const gate = []\n',
    'conformance/orphan.ts': `export const orphan = [\n  // holds: gate.holds\n  {\n    name: 'nothing leaves early',\n    ${THROWS}\n  },\n]\n`,
  })
  refused(read, 'conformance/orphan.ts:2', "the case named 'nothing leaves early', which is not one the suite runs")
})

test('a mark over a case left out of the list its suite exports holds nothing, and is named', async () => {
  const read = await readRun({
    'conformance/index.ts': INDEX,
    'conformance/gate.ts': `// holds: gate.holds\nconst left = {\n  name: 'nothing leaves early',\n  ${THROWS}\n}\nexport const gate = [{ name: 'another', run: () => left }]\n`,
  })
  refused(read, 'conformance/gate.ts:1', "the case named 'nothing leaves early', which is not one the suite runs")
})

test('a mark that no case follows holds nothing, whatever the suite runs', async () => {
  const after = {
    'only a comment': '// a case would be here\n',
    'a function': "export const run = () => {\n  name: 'nothing leaves early'\n}\n",
    'an object whose name is not written as a string': 'const made = { name: `nothing leaves early` }\n',
    'an object whose name is put together': "const made = { name: 'nothing leaves' + ' early' }\n",
    'a case that comes after other code': "const other = 1\nconst made = { name: 'nothing leaves early' }\n",
  }
  for (const [what, text] of Object.entries(after)) {
    const read = await readRun({
      'conformance/index.ts': "export const cases = [{ name: 'nothing leaves early' }]\n",
      'conformance/gate.ts': `// holds: gate.holds\n${text}`,
    })
    try {
      refused(read, 'conformance/gate.ts:1', 'no case follows it')
    } catch (error) {
      throw new Error(`${what}: ${error.message}`, { cause: error })
    }
  }
})

test('a marked case holds nothing while its kind’s suite cannot be asked, and a kind with no mark needs none', async () => {
  const marked = `export const gate = [\n  // holds: gate.holds\n  { name: 'nothing leaves early' },\n]\n`
  refused(
    await readRun({ 'conformance/gate.ts': marked }),
    'conformance/gate.ts:2',
    'conformance/index.ts is not there',
  )
  refused(
    await readRun({
      'conformance/gate.ts': marked,
      'conformance/index.ts': "export { gate } from './gate.ts'\n",
    }),
    'conformance/gate.ts:2',
    'conformance/index.ts does not export the list `cases`',
  )
  refused(
    await readRun({
      'conformance/gate.ts': marked,
      'conformance/index.ts': "import './gone.ts'\n",
    }),
    'conformance/gate.ts:2',
    'conformance/index.ts could not be loaded',
  )
  deepStrictEqual(
    (await readRun({ 'conformance/gate.ts': "export const gate = [{ name: 'unmarked' }]\n" })).problems,
    [],
  )
})

test('a case’s name is read on the line after `name:`, in either quote, with what is escaped', async () => {
  const names = {
    "\n      'nothing leaves early, however long it is made to wait'":
      'nothing leaves early, however long it is made to wait',
    ' "it\\"s \\u0061 \\\\ said"': 'it"s a \\ said',
    " 'it\\'s said' /* so */": "it's said",
  }
  for (const [written, name] of Object.entries(names)) {
    const files = (listed) => ({
      'conformance/index.ts': `export const cases = [{ name: ${JSON.stringify(listed)} }]\n`,
      'conformance/gate.ts': `// holds: gate.holds\n\n/* what it is\n   for */\nexport const made: Case = {\n  // first\n  name:${written},\n}\n`,
    })
    const { problems, held } = await readRun(files(name))
    deepStrictEqual(problems, [], written)
    deepStrictEqual(held.get('gate.holds'), { conformance: ['conformance/gate.ts'] }, written)
    refused(await readRun(files(`${name}.`)), 'conformance/gate.ts:1', `the case named '${name}'`)
  }
})

test('two marks over one case each hold their claim, and neither does when the suite does not run it', async () => {
  const gate = `export const gate = [\n  // holds: gate.holds\n  // why both\n\n  // holds: step.whole\n  { name: 'both', run: () => {} },\n]\n`
  const { problems, held } = await readRun({
    'conformance/index.ts': INDEX,
    'conformance/gate.ts': gate,
  })
  deepStrictEqual(problems, [])
  deepStrictEqual(held.get('gate.holds'), { conformance: ['conformance/gate.ts'] })
  deepStrictEqual(held.get('step.whole'), { conformance: ['conformance/gate.ts'] })

  const unrun = await readRun({
    'conformance/index.ts': 'export const cases = []\n',
    'conformance/gate.ts': gate,
  })
  deepStrictEqual(
    unrun.problems.map((problem) => problem.slice(0, problem.indexOf(' over'))),
    ['conformance/gate.ts:2: holds gate.holds', 'conformance/gate.ts:5: holds step.whole'],
  )
  strictEqual(unrun.held.size, 0)
})

test('a mark of a kind with no suite counts wherever it is in its directory, where one with a suite would not', async () => {
  const { problems, held } = await readRun({
    'models/gate.ts': '// holds: gate.holds\nexport const x = 1\n',
  })
  deepStrictEqual(problems, [])
  deepStrictEqual(held.get('gate.holds'), { model: ['models/gate.ts'] })
  refused(
    await readRun({
      'conformance/index.ts': 'export const cases = []\n',
      'conformance/gate.ts': '// holds: gate.holds\nexport const x = 1\n',
    }),
    'conformance/gate.ts:1',
    'no case follows it',
  )
})

test('a mark that names no claim it may hold is said so, whether or not a case its suite runs follows it', async () => {
  const { problems, held } = await readRun({
    'conformance/index.ts': INDEX,
    'conformance/gate.ts': `export const gate = [\n  // holds: gate.missing\n  { name: 'a' },\n  // holds: step.old\n]\n`,
  })
  deepStrictEqual(
    problems.map((problem) => problem.slice(0, 60)),
    [
      'conformance/gate.ts:2: holds gate.missing, which is no claim',
      'conformance/gate.ts:4: holds step.old, which is withdrawn',
      'conformance/gate.ts:4: holds step.old and no case follows it',
    ],
  )
  strictEqual(held.size, 0)
})

test('a ledger that is well formed has no problem, and each way it can be wrong is named', () => {
  deepStrictEqual(ledgerProblems(ledger), [])
  const wrong = (claim, says) => {
    const problems = ledgerProblems({ ...ledger, claims: [...claims, claim] })
    ok(
      problems.some((problem) => problem.includes(says)),
      `${says}: ${problems.join('; ')}`,
    )
  }
  const good = { id: 'step.new', says: 'It holds.', from: 'a document', needs: { conformance: 1 } }
  wrong({ ...good, id: 'gate.holds' }, 'there twice')
  wrong({ ...good, id: 'Step.New' }, 'an id is')
  wrong({ ...good, id: 'other.thing' }, 'family has no title')
  wrong({ ...good, says: 'No full stop' }, 'full stop')
  wrong({ ...good, from: ' ' }, 'where it is from')
  wrong({ ...good, needs: {} }, 'needs no evidence')
  wrong({ ...good, needs: { proof: 1 } }, 'no kind of evidence')
  wrong({ ...good, needs: { conformance: 9 } }, 'no stage')
  wrong({ ...good, withdrawn: '' }, 'withdrawn without why')
  wrong({ ...good, proposed: 'Undecided.' }, 'needs nothing until it is decided')
  wrong({ ...good, withdrawn: 'False.', proposed: 'Undecided.' }, 'at once')
  ok(ledgerProblems({ ...ledger, claims: [] }).includes('The ledger holds no claim'))
  ok(
    ledgerProblems({ ...ledger, families: { ...families, drain: 'Drain' } }).some((problem) =>
      problem.includes('has a title and no claim'),
    ),
  )
})

test('the rendered ledger says what holds each claim and what is still open', () => {
  const { held } = read({ 'conformance/gate.ts': '// holds: gate.holds\n' })
  const doc = render(ledger, held)
  const row = (id) => doc.split('\n').find((line) => line.startsWith(`| \`${id}\` |`)) ?? ''
  ok(row('gate.holds').includes('conformance, by stage 1: `conformance/gate.ts`'), row('gate.holds'))
  ok(row('gate.holds').includes('model, by stage 2: open'), row('gate.holds'))
  ok(row('step.old').includes('withdrawn: It was false.'), row('step.old'))
  ok(row('step.maybe').includes('proposed: Nobody decided.'), row('step.maybe'))
  ok(doc.includes('| 1 | First | 2 | 1 |'), 'stage 1 needs two and has one')
  strictEqual(render(ledger, held), doc)
})

test('a document’s broken link and over-long line are found, and what is not prose is not measured', () => {
  const long = 'x'.repeat(121)
  const found = withTree(
    {
      'README.md': `[there](docs/a.md) [gone](docs/b.md) [web](https://example.com) [here](#top)\n${long}\n${long.slice(1)}\n`,
      'docs/a.md': `| ${long} |\n[ref]: ${long}\n[up](../README.md#top)\n`,
      'docs/paper/p.md': `${long}\n[gone](missing.md)\n`,
      'node_modules/pkg/README.md': `${long}\n[gone](missing.md)\n`,
    },
    docsProblems,
  )
  deepStrictEqual(found, [
    'README.md:1: links to docs/b.md, which is not there',
    'README.md:2: 121 columns, and a line of prose is at most 120',
    'docs/paper/p.md:2: links to missing.md, which is not there',
  ])
  ok(withTree({ 'a.txt': '' }, docsProblems)[0].startsWith('No Markdown file'))
})

test('a second marked case that takes the name of one the suite runs is refused, and neither mark counts', async () => {
  const index = "export const cases = [{ name: 'runs', run: () => {} }]\n"
  const real = "// holds: gate.holds\n{ name: 'runs', run: () => {} }\n"
  const copy = "// holds: step.whole\n{ name: 'runs', run: () => { throw new Error('never run') } }\n"
  const both = await withTree(
    { 'conformance/index.ts': index, 'conformance/a.ts': real, 'conformance/orphan.ts': copy },
    (root) => readMarks(root, ledger),
  )
  strictEqual(both.problems.length, 2)
  ok(
    both.problems.every((problem) => problem.includes('a second case of that name')),
    String(both.problems),
  )
  strictEqual(both.held.size, 0)

  const inOneFile = await withTree(
    { 'conformance/index.ts': index, 'conformance/a.ts': `${real}\nconst x = 1\n${copy}` },
    (root) => readMarks(root, ledger),
  )
  strictEqual(inOneFile.held.size, 0, 'nor where the second is further down the same file')
})
