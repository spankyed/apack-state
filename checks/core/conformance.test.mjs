// The kernel against the conformance suite and the exemplars: one test for each.
//
//   node --test 'checks/**/*.test.mjs'
import { ok } from 'node:assert'
import { test } from 'node:test'
import { cases } from '../../conformance/index.ts'
import { core } from '../../core/index.ts'
import { exemplars } from '../../exemplars/index.ts'

test('the suite has cases and there are exemplars, each with a name of its own', () => {
  ok(cases.length > 0 && exemplars.length > 0)
  const names = [...cases, ...exemplars].map(({ name }) => name)
  ok(new Set(names).size === names.length)
})

for (const { name, run } of cases) test(`case: ${name}`, () => run(core))
for (const { name, run } of exemplars) test(`exemplar: ${name}`, () => run(core))
