// apack's open-file watcher: one watcher over a directory for as long as the state runs, telling the state of each
// file that changes on disk. In apack it is made in `setup`, kept in a module-level map under an id that an event
// puts in the data, and closed by the function `setup` returns.
//
// Here the watcher is declared as held. Nothing keeps a handle: what is held reports to its state, and the state
// decides in a step which reports matter.
import { given, type Kernel } from '../contract/index.ts'
import { state } from '../door/index.ts'
import { equal, ok } from '../conformance/expect.ts'
import { host } from './host.ts'

interface Watcher {
  readonly close: () => void
}
type Watch = (root: string, changed: (path: string) => void) => Watcher

type Shape = {
  given: { root: string }
  data: { open: readonly string[]; changed: readonly string[] }
}
type Events = { type: 'OPEN'; path: string } | { type: 'CLOSE'; path: string }
type Raised = { type: 'FS_EVENT'; path: string }

export const openFiles = (watch: Watch) =>
  state<Shape, Events, Record<never, never>, Raised>()({
    data: { root: given, open: [], changed: [] },
    holds: (hold) => ({
      watcher: hold({
        args: (data) => data.root,
        acquire: (root, { report }) => watch(root, (path) => report({ type: 'FS_EVENT', path })),
        release: (watcher) => watcher.close(),
      }),
    }),
    on: {
      OPEN: ({ path }, { data }) => ({ data: { open: [...data.open, path] } }),
      CLOSE: ({ path }, { data }) => ({
        data: {
          open: data.open.filter((other) => other !== path),
          changed: data.changed.filter((other) => other !== path),
        },
      }),
    },
    internal: {
      FS_EVENT: ({ path }, { data }) =>
        data.open.includes(path) && !data.changed.includes(path)
          ? { data: { changed: [...data.changed, path] } }
          : undefined,
    },
  })

// holds: held.declared
export const run = async (kernel: Kernel): Promise<void> => {
  const watching = new Map<string, (path: string) => void>()
  const closed: string[] = []
  const watch: Watch = (root, changed) => {
    watching.set(root, changed)
    return { close: () => void closed.push(root) }
  }
  const h = host(kernel)
  h.start('files', openFiles(watch), { root: '/repo' })
  equal([...watching.keys()], [], 'nothing is watched by the step that starts the state')
  await h.settled()
  equal([...watching.keys()], ['/repo'], 'the directory is watched once the state has started')

  const disk = watching.get('/repo') as (path: string) => void
  disk('a.ts')
  h.send('files', { type: 'OPEN', path: 'a.ts' })
  disk('a.ts')
  disk('b.ts')
  equal(
    h.read('files')?.data['changed'],
    ['a.ts'],
    'a change on disk reaches the state, which keeps those of open files',
  )

  h.stop('files')
  await h.settled()
  equal(closed, ['/repo'], 'the watcher is closed when the state stops')
  const before = h.outputs.length
  disk('a.ts')
  equal(h.outputs.length, before, 'and what it says after that reaches nothing')
  ok(h.idle() && h.defects().length === 0, 'with nothing owed and nothing reported')
}
