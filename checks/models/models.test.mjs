// The models on each kernel: one test for each, which visits every order its parts can land in.
//
//   node --test 'checks/**/*.test.mjs'
import { ok } from 'node:assert'
import { test } from 'node:test'
import { models } from '../../models/index.ts'
import { core } from '../../core/index.ts'
import { reference } from '../../reference/index.ts'

const kernels = [
  ['the reference', reference],
  ['core', core],
]

test('there are models, each with a name of its own', () => {
  ok(models.length > 0)
  ok(new Set(models.map(({ name }) => name)).size === models.length)
})

for (const [kernel, runs] of kernels) {
  for (const { name, run } of models) {
    test(`${kernel}: ${name}`, async (t) => {
      const orders = await run(runs)
      // A model that ran one order chose nothing, and so checked no more than a case does
      ok(orders > 1, `it ran ${orders} order`)
      t.diagnostic(`${orders} orders`)
    })
  }
}
