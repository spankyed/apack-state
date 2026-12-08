// apack's database explorer runs a transaction the user typed. In apack a second one cancels the first and is
// called in its place; the first still commits on the backend, which refuses the second as busy, and the first's
// result is thrown away.
//
// Here the write is a state. While it is in flight the next transaction is postponed, so each one commits, in the
// order asked, and each result is seen.
import { given, type Kernel } from '../contract/index.ts'
import { state } from '../door/index.ts'
import { equal, ok } from '../conformance/expect.ts'
import { host } from './host.ts'

type Execute = (code: string) => Promise<string>

type Shape = {
  data: { results: readonly string[]; error: string | null }
  states: { idle: Record<never, never>; writing: { given: { code: string } } }
}
type Events = { type: 'TRANSACTION.EXECUTE'; code: string }

export const explorer = (execute: Execute) =>
  state<Shape, Events>()({
    data: { results: [], error: null },
    initial: 'idle',
    states: {
      idle: {
        on: { 'TRANSACTION.EXECUTE': ({ code }) => ({ at: 'writing', data: { code, error: null } }) },
      },
      writing: {
        data: { code: given },
        postpones: ['TRANSACTION.EXECUTE'],
        write: (write) =>
          write({
            args: (data) => data.code,
            work: (code) => execute(code),
            done: (outcome, { data }) =>
              outcome.ok
                ? { at: 'idle', data: { results: [...data.results, outcome.value] } }
                : { at: 'idle', data: { error: outcome.failure.message } },
          }),
      },
    },
  })

export const run = async (kernel: Kernel): Promise<void> => {
  const began: string[] = []
  const finish = new Map<string, (result: string) => void>()
  const execute: Execute = (code) =>
    new Promise((resolve) => {
      began.push(code)
      finish.set(code, resolve)
    })
  const h = host(kernel)
  h.start('db', explorer(execute))
  h.send('db', { type: 'TRANSACTION.EXECUTE', code: 'first' })
  h.send('db', { type: 'TRANSACTION.EXECUTE', code: 'second' })
  await h.turn()
  equal(began, ['first'], 'the second transaction does not begin while the first is in flight')
  equal(
    h.outputs.filter((output) => output.kind === 'abort'),
    [],
    'and the first is not cancelled for it',
  )

  finish.get('first')?.('one row')
  await h.turn()
  equal(began, ['first', 'second'], 'it begins when the first has settled')
  equal(h.read('db')?.data['results'], ['one row'], 'whose result is kept')

  finish.get('second')?.('two rows')
  await h.settled()
  equal(
    h.read('db'),
    { at: 'idle', data: { results: ['one row', 'two rows'], error: null }, pending: {}, armed: {} },
    'both commit, in order',
  )

  h.send('db', { type: 'TRANSACTION.EXECUTE', code: 'third' })
  h.stop('db')
  equal(
    h.outputs.filter((output) => output.kind === 'stopped'),
    [],
    'a stop waits for a write in flight',
  )
  await h.turn()
  finish.get('third')?.('late')
  await h.settled()
  const stopped = h.outputs.find((output) => output.kind === 'stopped')
  ok(stopped?.kind === 'stopped' && stopped.gaveUp.length === 1, 'and says it gave the write up')
  ok(h.idle() && h.defects().length === 0, 'with nothing owed and nothing reported')
}
