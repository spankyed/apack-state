// The ledger of forms check, run over this repository and over synthetic trees for each failure mode.
//
//   node --test 'tools/forms.test.mjs'
import { deepStrictEqual, ok } from 'node:assert'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { test } from 'node:test'
import { FORMS, doorForms, exemplarDeclarations, formsProblems } from './forms.mjs'
import { ROOT } from './tree.mjs'

const miniDoor = `
type Refused<T extends string> = { readonly __refused: T }
type CallsKey<S> = S extends { calls: unknown } ? { readonly calls: unknown } : { readonly calls?: undefined }
export type Typed<S> = {
  readonly data?: unknown
  readonly initial?: string
  readonly states?: unknown
  readonly on?: unknown
  readonly run?: unknown
  readonly setup?: Refused<'no setup'>
} & CallsKey<S>
export interface AnswerScope {
  readonly refuse: () => unknown
  readonly forward: (to: string) => unknown
}
`

const miniGraphTables = `
export const STATE_KEYS = {
  data: { holds: 'value' },
  initial: { holds: 'value or of data' },
  states: { holds: 'states' },
  on: { holds: 'handlers', scope: 1 },
  run: { holds: 'entry', built: true },
  calls: { holds: 'entries', built: true },
} as const
`

const miniIndex = `
import { run as one } from './one.ts'
export const exemplars = [{ name: 'one', run: one }]
`

const miniExemplar = `
export const s = state()({
  on: { GO: () => {} },
  calls: () => ({}),
  answers: { A: (_a, { forward }) => forward('peer') },
  states: {
    active: {
      run: (r) => r({ work: () => 1 }),
    },
  },
})
export const run = async () => {}
`

const miniForms = {
  on: {
    kind: 'key',
    is: 'Handles incoming events',
    exemplar: 'one.ts',
    cell: null,
    graph: { reads: true, note: 'walks on handlers' },
  },
  run: {
    kind: 'key',
    is: 'Runs standing read work',
    exemplar: 'one.ts',
    cell: { exists: 'while active', owes: 'read: may drop' },
    graph: { reads: true, note: 'walks run work' },
  },
  calls: {
    kind: 'key',
    is: 'Launches named work on call',
    exemplar: 'one.ts',
    cell: { exists: 'when called', owes: 'read: may drop' },
    graph: { reads: true, note: 'walks calls' },
  },
  forward: {
    kind: 'call',
    is: 'Forwards an ask as plain data',
    exemplar: 'one.ts',
    cell: null,
    graph: { reads: true, note: 'reads forward calls in answers' },
  },
}

const checkTree = (files = {}, forms = miniForms) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'forms-test-'))
  try {
    const base = {
      'door/index.ts': miniDoor,
      'graph/tables.ts': miniGraphTables,
      'exemplars/index.ts': miniIndex,
      'exemplars/one.ts': miniExemplar,
      ...files,
    }
    for (const [rel, content] of Object.entries(base)) {
      if (content === null) continue
      const full = path.join(root, rel)
      fs.mkdirSync(path.dirname(full), { recursive: true })
      fs.writeFileSync(full, content)
    }
    return formsProblems(root, forms)
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
}

test('this repository passes the ledger of forms check with every form derived from door/index.ts', () => {
  deepStrictEqual(formsProblems(ROOT), [])
  const door = doorForms(ROOT)
  deepStrictEqual(door.error, undefined)
  ok(door.keys.size === 14, `expected 14 Typed key forms, got ${door.keys.size}: ${[...door.keys].join(', ')}`)
  deepStrictEqual([...door.calls], ['forward'])
  ok(!door.keys.has('invariants'), 'removed form invariants is absent from Typed')
  ok(!door.keys.has('setup'), 'refused key setup is not treated as an accepted form')
  const decls = exemplarDeclarations(ROOT, FORMS)
  for (const name of Object.keys(FORMS)) {
    ok((decls.hits[name]?.length ?? 0) > 0, `form ${name} has at least one AST declaration in exemplars/`)
  }
})

test('minimal synthetic tree passes', () => {
  deepStrictEqual(checkTree(), [])
})

test('adding a key inline or via intersected helper to Typed, or un-refusing setup, fails naming the key', () => {
  const inlineAdded = checkTree({
    'door/index.ts': miniDoor.replace('readonly run?: unknown', 'readonly run?: unknown\n  readonly bogus?: unknown'),
  })
  ok(
    inlineAdded.some((p) => p.includes("door form 'bogus' (on Typed in door/index.ts) has no row")),
    inlineAdded.join('; '),
  )

  const helperAdded = checkTree({
    'door/index.ts': miniDoor
      .replace(
        'type CallsKey<S>',
        'type ExtraKey<S> = S extends { extra: unknown } ? { readonly extra: unknown } : { readonly extra?: undefined }\ntype CallsKey<S>',
      )
      .replace('& CallsKey<S>', '& CallsKey<S> & ExtraKey<S>'),
  })
  ok(
    helperAdded.some((p) => p.includes("door form 'extra' (on Typed in door/index.ts) has no row")),
    helperAdded.join('; '),
  )

  const unrefusedSetup = checkTree({
    'door/index.ts': miniDoor.replace("readonly setup?: Refused<'no setup'>", 'readonly setup?: () => void'),
  })
  ok(
    unrefusedSetup.some((p) => p.includes("door form 'setup' (on Typed in door/index.ts) has no row")),
    unrefusedSetup.join('; '),
  )
})

test('adding a member to AnswerScope or leaving a stale row in the ledger fails naming it', () => {
  const addedScope = checkTree({
    'door/index.ts': miniDoor.replace(
      'readonly forward: (to: string) => unknown',
      'readonly forward: (to: string) => unknown\n  readonly delegate: () => unknown',
    ),
  })
  ok(
    addedScope.some((p) => p.includes("door form 'delegate' (on AnswerScope in door/index.ts) has no row")),
    addedScope.join('; '),
  )

  const staleKey = checkTree(
    {},
    {
      ...miniForms,
      ghost: {
        kind: 'key',
        is: 'No longer exists',
        exemplar: 'one.ts',
        cell: null,
        graph: { reads: false, note: 'none' },
      },
    },
  )
  ok(
    staleKey.some((p) => p.includes("ledger row 'ghost' is not declared on Typed")),
    staleKey.join('; '),
  )
})

test('removing an exemplar declaration fails, and words in comments/strings/non-state objects do not count', () => {
  // Replace `run:` inside the state with occurrences of the word `run` in a comment, string, and plain object
  const fakeRun = `
// run: this comment mentions run
const note = 'run'
const helper = { run: () => 1 }
export const s = state()({
  on: { GO: () => helper.run() },
  calls: () => ({}),
  answers: { A: (_a, { forward }) => forward('peer') },
})
export const run = async () => {}
`
  const missingRun = checkTree({ 'exemplars/one.ts': fakeRun })
  ok(
    missingRun.some((p) => p.includes("form 'run': no wired exemplar declares it")),
    missingRun.join('; '),
  )

  // Unwired exemplar file declaring `run` does not satisfy the ledger
  const unwired = checkTree({
    'exemplars/one.ts': fakeRun,
    'exemplars/unwired.ts': 'export const dead = state()({ run: (r) => r({ work: () => 1 }) })',
  })
  ok(
    unwired.some((p) => p.includes("form 'run': no wired exemplar declares it")),
    unwired.join('; '),
  )

  // Named exemplar does not declare the form even when another wired exemplar does
  const wrongExemplar = checkTree(
    {
      'exemplars/index.ts': `
import { run as one } from './one.ts'
import { run as two } from './two.ts'
export const exemplars = [{ name: 'one', run: one }, { name: 'two', run: two }]
`,
      'exemplars/one.ts': fakeRun,
      'exemplars/two.ts':
        'export const s2 = state()({ run: (r) => r({ work: () => 1 }) })\nexport const run = async () => {}',
    },
    miniForms,
  )
  ok(
    wrongExemplar.some((p) => p.includes("form 'run': named exemplar 'one.ts' does not declare it")),
    wrongExemplar.join('; '),
  )
})

test('forward outside answers does not count as declaring forward', () => {
  const noForwardInAnswers = `
const forward = (x: string) => x
const outside = forward('not-in-answers')
export const s = state()({
  on: { GO: () => void forward('inside-on-not-answers') ?? void outside },
  calls: () => ({}),
  run: (r) => r({ work: () => 1 }),
})
export const run = async () => {}
`
  const problems = checkTree({ 'exemplars/one.ts': noForwardInAnswers })
  ok(
    problems.some((p) => p.includes("form 'forward': no wired exemplar declares it")),
    problems.join('; '),
  )
})

test('two forms in the same cell without mutual differs, duplicate meanings, or graph/tables.ts drift fail', () => {
  const sharedCellDoor = miniDoor.replace(
    'readonly run?: unknown',
    'readonly run?: unknown\n  readonly other?: unknown',
  )
  const sharedCellTables = miniGraphTables.replace(
    "calls: { holds: 'entries', built: true },",
    "calls: { holds: 'entries', built: true },\n  other: { holds: 'entry', built: true },",
  )
  const sharedCellExemplar = miniExemplar.replace('calls: () => ({}),', 'calls: () => ({}),\n  other: () => ({}),')
  const undiff = checkTree(
    {
      'door/index.ts': sharedCellDoor,
      'graph/tables.ts': sharedCellTables,
      'exemplars/one.ts': sharedCellExemplar,
    },
    {
      ...miniForms,
      other: {
        kind: 'key',
        is: 'Another standing read',
        exemplar: 'one.ts',
        cell: { exists: 'while active', owes: 'read: may drop' },
        graph: { reads: true, note: 'walks other' },
      },
    },
  )
  ok(
    undiff.some((p) => p.includes("forms 'run' and 'other' share grid cell (while active | read: may drop)")),
    undiff.join('; '),
  )
  ok(
    undiff.some((p) => p.includes("forms 'other' and 'run' share grid cell (while active | read: may drop)")),
    undiff.join('; '),
  )

  const dupMeaning = checkTree(
    {},
    {
      ...miniForms,
      calls: { ...miniForms.calls, is: miniForms.run.is },
    },
  )
  ok(
    dupMeaning.some((p) => p.includes("form 'calls' has the same meaning as 'run'")),
    dupMeaning.join('; '),
  )

  const graphDrift = checkTree(
    {},
    {
      ...miniForms,
      run: { ...miniForms.run, graph: { reads: false, note: 'wrongly claims unread' } },
    },
  )
  ok(
    graphDrift.some((p) =>
      p.includes("form 'run': ledger says graph/ does not read it, but graph/tables.ts STATE_KEYS lists 'run'"),
    ),
    graphDrift.join('; '),
  )
})

test('local state builder const and net.define() builders are counted by syntax tree', () => {
  const aliasedExemplar = `
const build = state()
export const a = build({
  on: { GO: () => {} },
  calls: () => ({}),
})
export const b = net.define('x')()({
  run: (r) => r({ work: () => 1 }),
  answers: { A: (_a, scope) => scope.forward('peer') },
})
export const run = async () => {}
`
  deepStrictEqual(checkTree({ 'exemplars/one.ts': aliasedExemplar }), [])
})
