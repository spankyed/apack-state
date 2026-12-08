// What a component's template may read of a state and send it, checked by vue-tsc over type-tests/vue-templates.
//
//   node --test checks/package/templates.test.mjs
import { spawnSync } from 'node:child_process'
import { deepStrictEqual as equal, ok } from 'node:assert'
import * as fs from 'node:fs'
import * as path from 'node:path'
import { test } from 'node:test'

const root = path.resolve(import.meta.dirname, '..', '..')
const templates = path.join(root, 'type-tests', 'vue-templates')
const checked = (project) =>
  spawnSync(process.execPath, [path.join(root, 'tools', 'templates.mjs'), project], { cwd: root, encoding: 'utf8' })

// holds: package.template-types
test('a template reads and sends what its state allows, and each line marked as an error is one', () => {
  const ran = checked(path.join(templates, 'tsconfig.json'))
  equal([ran.status, `${ran.stdout}${ran.stderr}`.trim()], [0, ''])
})

test('a line marked as an error that compiles fails the check, so what is marked is checked', (t) => {
  // A copy as deep in the tree as the folder, so that what it imports and extends is found as the folder finds it
  fs.mkdirSync(path.join(root, 'dist'), { recursive: true })
  const copy = fs.mkdtempSync(path.join(root, 'dist', 'templates-'))
  t.after(() => fs.rmSync(copy, { recursive: true, force: true }))
  const names = fs.readdirSync(templates)
  ok(names.includes('Board.vue'), 'there is a component to check')
  for (const name of names) fs.copyFileSync(path.join(templates, name), path.join(copy, name))
  const board = path.join(copy, 'Board.vue')
  const marked = fs.readFileSync(board, 'utf8').split('\n')
  const mark = marked.findIndex((line) => line.includes('@vue-expect-error the board takes no such event'))
  ok(mark >= 0, 'the line to unmark is there')
  fs.writeFileSync(board, marked.toSpliced(mark, 1).join('\n'))
  const ran = checked(path.join(copy, 'tsconfig.json'))
  ok(ran.status !== 0 && /SHUFFLE/.test(ran.stdout), `the event the board does not take is refused:\n${ran.stdout}`)
})
