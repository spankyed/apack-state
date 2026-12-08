// A state that is started is given what it starts with once, read from its starter's data as it is then, on each
// kernel: a change to that data does not start it again unless its `from` names the field.
//
//   node --test 'checks/**/*.test.mjs'
import { deepStrictEqual as equal } from 'node:assert'
import { test } from 'node:test'
import { given } from '../../contract/index.ts'
import { core } from '../../core/index.ts'
import { state } from '../../door/index.ts'
import { manualClock } from '../../package/testing.ts'
import { reference } from '../../reference/index.ts'
import { runtime } from '../../runtime/index.ts'

const kernels = [
  ['the reference', reference],
  ['core', core],
]

const explorer = state()({
  data: { baseDirectory: given, count: 0 },
  on: { INC: (_event, { data }) => ({ data: { count: data.count + 1 } }) },
})

/** A parent that starts an explorer given its base directory, counted to two and then moved to another directory. */
const navigated = async (kernel, declared) => {
  const code = state()({
    data: { baseDirectory: '/a' },
    starts: (start) => ({ explorer: start({ ...declared, state: explorer }) }),
    on: { NAVIGATE: (event) => ({ data: { baseDirectory: event.path } }) },
  })
  const sys = runtime(kernel)({ clock: manualClock() })
  try {
    sys.start('code', code)
    await sys.settled()
    sys.send(sys.at('code/explorer'), { type: 'INC' })
    sys.send(sys.at('code/explorer'), { type: 'INC' })
    await sys.settled()
    sys.send(sys.at('code'), { type: 'NAVIGATE', path: '/b' })
    await sys.settled()
    return sys.read(sys.at('code/explorer'))?.data
  } finally {
    await sys.close()
  }
}

for (const [name, kernel] of kernels) {
  test(`${name}: a start reads its starter's data once, and keeps what it has when that data changes`, async () => {
    const kept = await navigated(kernel, { args: (data) => ({ baseDirectory: data.baseDirectory }) })
    equal(kept, { baseDirectory: '/a', count: 2 })
  })

  test(`${name}: a start whose from names a field is started again, from the start, when that field changes`, async () => {
    const again = await navigated(kernel, {
      from: ['baseDirectory'],
      args: (data) => ({ baseDirectory: data.baseDirectory }),
    })
    equal(again, { baseDirectory: '/b', count: 0 })
  })

  test(`${name}: one started for each key is given its key and its starter's data`, async () => {
    const step = state()({ data: { spec: given } })
    const flow = state()({
      data: { steps: { a: { run: 'first' }, b: { run: 'second' } } },
      starts: (start) => ({
        step: start({ each: 'steps', args: (key, data) => ({ spec: data.steps[key] }), state: step }),
      }),
    })
    const sys = runtime(kernel)({ clock: manualClock() })
    try {
      sys.start('flow', flow)
      await sys.settled()
      equal(
        ['a', 'b'].map((key) => sys.read(sys.at(`flow/step/${key}`))?.data),
        [{ spec: { run: 'first' } }, { spec: { run: 'second' } }],
      )
    } finally {
      await sys.close()
    }
  })
}
