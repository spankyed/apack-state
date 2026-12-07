// The models on the reference: one test for each, which visits every order its parts can land in.
//
//   node --test 'checks/**/*.test.mjs'
import { ok } from 'node:assert'
import { test } from 'node:test'
import { models } from '../../models/index.ts'
import { reference } from '../../reference/index.ts'

test('there are models, each with a name of its own', () => {
  ok(models.length > 0)
  ok(new Set(models.map(({ name }) => name)).size === models.length)
})

for (const { name, run } of models) {
  test(name, async (t) => {
    const orders = await run(reference)
    // A model that ran one order chose nothing, and so checked no more than a case does
    ok(orders > 1, `it ran ${orders} order`)
    t.diagnostic(`${orders} orders`)
  })
}
