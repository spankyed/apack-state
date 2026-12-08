// apack's file explorer lists a directory, and a newer listing replaces one under way. In apack that is
// `cancel('list'); call('list', ...)`, written at each of the places a listing goes stale. Most of the places apack
// cancels one call to start another are reads like this one. A `single` call that restarts when it is pending says
// the same at one place, its declaration.
//
// Here the listing is standing work of a state instead. Asking again enters the state again, which drops the listing
// under way and starts the one asked for. No handler cancels anything, and nothing calls.
import { given, type Kernel } from '../contract/index.ts'
import { state } from '../door/index.ts'
import { equal, ok } from '../conformance/expect.ts'
import { host } from './host.ts'

type List = (dir: string, aborted: () => boolean) => Promise<readonly string[]>

type Shape = {
  data: { entries: readonly string[]; error: string | null }
  states: { empty: Record<never, never>; listing: { given: { dir: string } }; shown: { given: { dir: string } } }
}
type Events = { type: 'LIST'; dir: string }

export const explorer = (list: List) =>
  state<Shape, Events>()({
    data: { entries: [], error: null },
    initial: 'empty',
    on: { LIST: ({ dir }) => ({ at: 'listing', data: { dir } }) },
    states: {
      empty: {},
      listing: {
        data: { dir: given },
        run: (run) =>
          run({
            args: (data) => data.dir,
            work: (dir, { signal }) => list(dir, () => signal.aborted),
            done: (outcome, { data }) =>
              outcome.ok
                ? { at: 'shown', data: { dir: data.dir, entries: outcome.value, error: null } }
                : { at: 'shown', data: { dir: data.dir, error: outcome.failure.message } },
          }),
      },
      shown: { data: { dir: given } },
    },
  })

export const run = async (kernel: Kernel): Promise<void> => {
  const finish = new Map<string, (entries: readonly string[]) => void>()
  const aborted = new Map<string, () => boolean>()
  const list: List = (dir, isAborted) =>
    new Promise((resolve) => {
      aborted.set(dir, isAborted)
      finish.set(dir, resolve)
    })
  const h = host(kernel)
  h.start('explorer', explorer(list))
  h.send('explorer', { type: 'LIST', dir: '/a' })
  await h.turn()
  h.send('explorer', { type: 'LIST', dir: '/b' })
  await h.turn()
  ok(aborted.get('/a')?.() === true, 'the listing under way is told to stop when another is asked for')

  finish.get('/b')?.(['b.ts'])
  finish.get('/a')?.(['a.ts'])
  await h.settled()
  equal(
    h.read('explorer'),
    { at: 'shown', data: { entries: ['b.ts'], error: null, dir: '/b' }, pending: {}, armed: {} },
    'and what it gives late is not shown over the newer one',
  )
  ok(h.idle() && h.defects().length === 0, 'with nothing owed and nothing reported')
}
