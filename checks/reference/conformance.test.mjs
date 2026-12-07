// The reference against the conformance suite: one test for each case.
//
//   node --test 'checks/**/*.test.mjs'
import { ok } from 'node:assert'
import { test } from 'node:test'
import { cases } from '../../conformance/index.ts'
import { reference } from '../../reference/index.ts'

test('the suite has cases, each with a name of its own', () => {
  ok(cases.length > 0)
  ok(new Set(cases.map(({ name }) => name)).size === cases.length)
})

for (const { name, run } of cases) test(name, () => run(reference))
