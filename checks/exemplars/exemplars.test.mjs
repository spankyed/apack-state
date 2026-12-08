// The exemplars on the reference: one test for each.
//
//   node --test 'checks/**/*.test.mjs'
import { deepStrictEqual as equal, ok } from 'node:assert'
import { test } from 'node:test'
import { state, stateIn } from '../../door/index.ts'
import { host } from '../../exemplars/host.ts'
import { exemplars } from '../../exemplars/index.ts'
import { reference } from '../../reference/index.ts'

test('there are exemplars, each with a name of its own', () => {
  ok(exemplars.length > 0)
  ok(new Set(exemplars.map(({ name }) => name)).size === exemplars.length)
})

for (const { name, run } of exemplars) test(name, () => run(reference))

// The host every exemplar runs on reaches a root as the system's host does (`handle.root-is-a-root`)
test('the host the exemplars run on asks a name of a net as a root, which a state another started does not answer', async () => {
  const h = host(reference)
  const kid = state()({ data: {}, answers: { GET: () => 'kid' } })
  h.start('p', state()({ data: {}, starts: (start) => ({ kid: start({ state: kid }) }) }))
  h.start('r', state()({ data: {}, answers: { GET: () => 'root' } }))
  const asking = (to) =>
    stateIn({ resolve: (bare) => bare })()({
      data: { got: null },
      loads: (load) => ({
        got: load({
          work: async (_input, { ask }) => {
            const asked = await ask(to, 'GET', undefined)
            return asked.ok ? asked.value : asked.failure.kind
          },
          done: (outcome) => ({ data: { got: outcome.ok ? outcome.value : outcome.failure.kind } }),
        }),
      }),
    })
  h.start('a', asking('p/kid'))
  h.start('b', asking('r'))
  await h.settled()
  equal(
    [h.read('a')?.data.got, h.read('b')?.data.got, h.defects()],
    ['unavailable', 'root', []],
    'the child at the name is not asked, and a root at a name is',
  )
})
