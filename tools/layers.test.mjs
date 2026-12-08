// The layer check, run over small trees made for each case.
//
//   node --test 'tools/*.test.mjs'
import { deepStrictEqual, ok } from 'node:assert'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { test } from 'node:test'
import { LAYERS, TYPESCRIPT_API, layersProblems } from './layers.mjs'
import { ROOT } from './tree.mjs'

const layers = { low: { is: 'The bottom', sees: [] }, high: { is: 'Over it', sees: ['low'] } }
const project = (references, options = {}) =>
  JSON.stringify({
    extends: '../tsconfig.base.json',
    compilerOptions: { rootDir: '.', outDir: '../dist/x', ...options },
    references: references.map((name) => ({ path: `../${name}` })),
  })
const good = {
  'tsconfig.base.json': JSON.stringify({ compilerOptions: { lib: ['es2022'], types: [], composite: true } }),
  'tsconfig.json': JSON.stringify({ files: [], references: [{ path: 'low' }, { path: 'high' }] }),
  'low/tsconfig.json': project([]),
  'low/index.ts': '',
  'high/tsconfig.json': project(['low']),
  'tools/a.ts': '',
  'docs/a.ts': '',
}

/** What the check finds in `good` with `files` laid over it; a file given as `null` is left out. */
const found = (files = {}) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'layers-test-'))
  try {
    for (const [file, text] of Object.entries({ ...good, ...files })) {
      if (text === null) continue
      fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true })
      fs.writeFileSync(path.join(root, file), text)
    }
    return layersProblems(root, layers)
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
}

test('projects that are what the table says have no problem', () => {
  deepStrictEqual(found(), [])
})

test('this repository’s projects are what its table says', () => {
  deepStrictEqual(layersProblems(ROOT), [])
  ok(Object.keys(LAYERS).length > 0)
})

test('each way a project can leave the table is named', () => {
  const cases = [
    [{ 'low/tsconfig.json': project(['high']) }, 'layer low: its project references ../high'],
    [{ 'high/tsconfig.json': project([]) }, 'layer high: its project references nothing'],
    [{ 'high/tsconfig.json': null }, 'layer high: has no high/tsconfig.json'],
    [{ 'high/tsconfig.json': '{ not json' }, 'layer high: has no high/tsconfig.json'],
    [{ 'low/tsconfig.json': project([], { lib: ['es2022', 'dom'] }) }, 'layer low: its project sets lib'],
    [{ 'low/tsconfig.json': project([], { types: ['node'] }) }, 'layer low: its project sets types'],
    [{ 'low/tsconfig.json': project([], { rootDir: '..' }) }, 'layer low: its project compiles files from outside'],
    [{ 'low/tsconfig.json': project([]).replace('../tsconfig.base.json', './other.json') }, 'does not extend the base'],
    [
      {
        'tsconfig.base.json': JSON.stringify({
          compilerOptions: { lib: ['es2022', 'dom'], types: [], composite: true },
        }),
      },
      'a library other than es2022',
    ],
    [
      { 'tsconfig.base.json': JSON.stringify({ compilerOptions: { lib: ['es2022'], composite: true } }) },
      'ambient types',
    ],
    [
      { 'tsconfig.base.json': JSON.stringify({ compilerOptions: { lib: ['es2022'], types: [] } }) },
      'a project of its own',
    ],
    [{ 'tsconfig.json': JSON.stringify({ references: [{ path: 'low' }] }) }, 'tsconfig.json builds low'],
    [{ 'stray/index.ts': '' }, 'stray/ holds TypeScript and is not a layer'],
    [{ 'stray/tsconfig.json': '{}' }, 'stray/ holds TypeScript and is not a layer'],
  ]
  for (const [files, says] of cases) {
    const problems = found(files)
    ok(
      problems.some((problem) => problem.includes(says)),
      `${says}: ${problems.join('; ') || 'no problem found'}`,
    )
  }
})

test('a layer that sees one the table does not have is named', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'layers-test-'))
  try {
    const problems = layersProblems(root, { only: { is: 'Alone', sees: ['gone'] } })
    ok(problems.includes('layer only: sees gone, which is no layer'), problems.join('; '))
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test('a layer that sees outside the language is given exactly that in its project, and another layer none of it', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'layers-test-'))
  const outside = { ...layers, tool: { is: 'Reads source', sees: [], outside: ['node', 'typescript'] } }
  const tool = (options) => ({ 'tool/tsconfig.json': project([], options) })
  const given = { types: ['node'], paths: { typescript: [TYPESCRIPT_API] } }
  const problemsOf = (files) => {
    for (const [file, text] of Object.entries({ ...good, ...files })) {
      fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true })
      fs.writeFileSync(path.join(root, file), text)
    }
    fs.writeFileSync(
      path.join(root, 'tsconfig.json'),
      JSON.stringify({ files: [], references: ['low', 'high', 'tool'].map((name) => ({ path: name })) }),
    )
    return layersProblems(root, outside)
  }
  try {
    deepStrictEqual(problemsOf(tool(given)), [])
    const cases = [
      [tool({ paths: given.paths }), 'layer tool: its project sets types to other than ["node"]'],
      [tool({ types: given.types }), 'layer tool: its project sets paths to other than'],
      [tool({ ...given, types: ['node', 'vue'] }), 'layer tool: its project sets types to other than'],
      [tool({ ...given, lib: ['es2022', 'dom'] }), 'layer tool: its project sets lib, which only the base may'],
      [{ ...tool(given), 'low/tsconfig.json': project([], given) }, 'layer low: its project sets types'],
    ]
    for (const [files, says] of cases) {
      const problems = problemsOf(files)
      ok(
        problems.some((problem) => problem.includes(says)),
        `${says}: ${problems.join('; ') || 'no problem found'}`,
      )
    }
    const named = layersProblems(root, { ...outside, tool: { ...outside.tool, outside: ['vue'] } })
    ok(named.includes('layer tool: sees vue outside, which is not one'), named.join('; '))
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})
