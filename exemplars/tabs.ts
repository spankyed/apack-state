// apack's editor keeps one running state for each open file. In apack a surface spawns each of those itself and
// keeps it among its children, so whatever changes which files are open has to start and stop them as well.
//
// Here which tabs run follows from the list of open files. A tab reads its file as a standing read and tells the
// editor when it has, and nothing starts or stops a tab but the list.
import { given, type Kernel } from '../contract/index.ts'
import { state } from '../door/index.ts'
import { equal, ok } from '../conformance/expect.ts'
import { host } from './host.ts'

type Read = (path: string, aborted: () => boolean) => Promise<string>

type Loaded = { type: 'LOADED'; path: string }
type TabShape = { data: { text: string | null }; given: { path: string }; reports: Loaded }

const tab = (read: Read) =>
  state<TabShape>()({
    data: { path: given, text: null },
    loads: (load) => ({
      file: load({
        args: (data) => data.path,
        work: (path: string, { signal }) => read(path, () => signal.aborted),
        done: (outcome, { data, report }) => {
          if (!outcome.ok) return
          report({ type: 'LOADED', path: data.path })
          return { data: { text: outcome.value } }
        },
      }),
    }),
  })

type EditorShape = { data: { open: readonly string[]; ready: readonly string[] } }
type Events = { type: 'OPEN'; path: string } | { type: 'CLOSE'; path: string }

export const editor = (read: Read) =>
  state<EditorShape, Events, Record<never, never>, Loaded>()({
    data: { open: [], ready: [] },
    starts: (start) => ({
      tab: start({
        from: ['open'],
        each: (data) => data.open,
        args: (_data, path) => ({ path }),
        state: tab(read),
      }),
    }),
    internal: { LOADED: ({ path }, { data }) => ({ data: { ready: [...data.ready, path] } }) },
    on: {
      OPEN: ({ path }, { data }) => ({ data: { open: [...data.open, path] } }),
      CLOSE: ({ path }, { data }) => ({
        data: {
          open: data.open.filter((other) => other !== path),
          ready: data.ready.filter((other) => other !== path),
        },
      }),
    },
  })

export const run = async (kernel: Kernel): Promise<void> => {
  const finish = new Map<string, (text: string) => void>()
  const aborted = new Map<string, () => boolean>()
  const read: Read = (path, isAborted) =>
    new Promise((resolve) => {
      aborted.set(path, isAborted)
      finish.set(path, resolve)
    })
  const h = host(kernel)
  h.start('editor', editor(read))
  h.send('editor', { type: 'OPEN', path: 'a.ts' })
  h.send('editor', { type: 'OPEN', path: 'src/b.ts' })
  await h.turn()
  equal(
    [h.read('editor/tab/a.ts')?.data, h.read('editor/tab/src%2Fb.ts')?.data],
    [
      { path: 'a.ts', text: null },
      { path: 'src/b.ts', text: null },
    ],
    'a tab runs for each open file, given its path, at an address its path is one part of',
  )

  h.send('editor', { type: 'CLOSE', path: 'a.ts' })
  await h.turn()
  ok(aborted.get('a.ts')?.() === true, 'closing a tab drops the read it had under way')
  equal(h.read('editor/tab/a.ts'), undefined, 'and stops it, with no handler doing either')

  finish.get('a.ts')?.('late')
  finish.get('src/b.ts')?.('text of b')
  await h.settled()
  equal(
    [h.read('editor')?.data, h.read('editor/tab/src%2Fb.ts')?.data['text']],
    [{ open: ['src/b.ts'], ready: ['src/b.ts'] }, 'text of b'],
    'the tab that is open tells the editor it has loaded, and the one that closed tells it nothing',
  )
  ok(h.idle() && h.defects().length === 0, 'with nothing owed and nothing reported')
}
