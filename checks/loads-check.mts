// The asks a state loads. These are reads: one is there because the data says so, for as long as it does. It names
// the fields it reads, the field with one for each of its keys, or both, and which are asked follows from the data.
//
//   npx vitest run loads
import { deepStrictEqual, ok, strictEqual, throws } from 'node:assert'
import { connect, reached, rest, run, system } from './checks.mts'
import { commit, git, type CommitEvent } from '../examples/commit.mts'
import { explore, sample, type Schedule } from '@apackdev/orderings'
import { forNet, type Clock, type Defect, type Handled, type PortOutcome, type StepLog } from '../src/index.ts'
import { createInspector } from '../src/inspect.ts'
import { onSchedule } from '../src/testing.ts'
import { nextTurn } from '../src/turn.ts'

const turns = (count: number): Promise<void> =>
  new Promise((resolve) => {
    let left = count
    const tick = (): void => {
      if (left-- <= 0) resolve()
      else nextTurn(tick)
    }
    tick()
  })

type LibraryAsks = { LOOKUP: { args: { query: string }; progress: string; answer: string } }
type App = { systems: { library: { events: never; asks: LibraryAsks } }; surfaces: {}; views: {} }
export const state = forNet<App>()

/** What the library was asked and what it was told to give up, in order. */
const library = (did: string[]) =>
  state<{}, never, LibraryAsks>()({
    answers: {
      LOOKUP: async ({ query }, { progress, signal }) => {
        did.push(`lookup ${query}`)
        signal.addEventListener('abort', () => {
          did.push(`gave up ${query}`)
        })
        progress(`${query} began`)
        await turns(3)
        progress(`${query} ended`)
        return query.toUpperCase()
      },
    },
  })

export type ReaderEvent =
  | { type: 'SET_QUERY'; query: string }
  | { type: 'RENAME'; title: string }
  | { type: 'AGAIN' }
  | { type: 'WATCH'; ids: string[] }
  | { type: 'TURN'; on: boolean }
  | { type: 'CIRCLE' }
  | { type: 'ONCE'; query: string }
export type Reader = {
  data: {
    title: string
    query: string
    again: number
    found: string | null
    heard: string[]
    watched: string[]
    labels: Record<string, string>
    circling: number
    problem: string | null
    pending: string
    got: string | null
  }
  states: { on: {}; off: {} }
}

const reader = state<Reader, ReaderEvent>()({
  data: {
    title: 'Reader',
    query: '',
    again: 0,
    found: null,
    heard: [],
    watched: [],
    labels: {},
    circling: 0,
    problem: null,
    pending: '',
    got: null,
  },
  initial: 'on',

  on: {
    SET_QUERY: ({ query }) => ({ data: { query, found: null } }),
    RENAME: ({ title }) => ({ data: { title } }),
    AGAIN: (_, { data }) => ({ data: { again: data.again + 1 } }),
    WATCH: ({ ids }) => ({
      data: (d) => {
        d.watched = ids
        for (const id of Object.keys(d.labels)) if (!ids.includes(id)) delete d.labels[id]
      },
    }),
    TURN: ({ on }) => ({ at: on ? 'on' : 'off' }),
    CIRCLE: (_, { data }) => ({ data: { circling: data.circling + 1 } }),
    ONCE: ({ query }) => ({ data: { pending: query } }),
  },

  states: {
    on: {
      loads: (load) => ({
        // Nothing is looked up while there is nothing to look up, and `again` only counts.
        lookup: load('library', 'LOOKUP', {
          from: ['query', 'again'],
          args: ({ query }) => query !== '' && { query },
          progress: (updates) => ({
            data: (d) => {
              d.heard.push(updates.join('+'))
            },
          }),
          done: (outcome) =>
            outcome.ok ? { data: { found: outcome.value } } : { data: { problem: outcome.failure.message } },
        }),

        // One for each thing watched. It is asked once for its key, and what it found stays.
        label: load('library', 'LOOKUP', {
          each: 'watched',
          args: (id) => ({ query: id }),
          done: (outcome, { key }) =>
            outcome.ok
              ? {
                  data: (d) => {
                    d.labels[key] = outcome.value
                  },
                }
              : undefined,
        }),

        // Asked from a field that how it ended changes: it would ask itself again for good.
        circle: load('library', 'LOOKUP', {
          from: ['circling'],
          args: ({ circling }) => circling > 0 && { query: `round ${circling}` },
          done: (_, { data }) => ({ data: { circling: data.circling + 1 } }),
        }),

        // Asked while something is pending, and how it ended clears it: it asks for nothing, which cannot come round.
        once: load('library', 'LOOKUP', {
          from: ['pending'],
          args: ({ pending }) => pending !== '' && { query: pending },
          done: (outcome) => ({ data: { pending: '', got: outcome.ok ? outcome.value : null } }),
        }),
      }),
    },
    off: {},
  },
})

// ── one read for each open file, all read again when the repository changes ─────────────────────────────────────────

type RepoAsks = { DIFF: { args: { path: string; rev: number }; answer: string } }
const beside = forNet<{ systems: { repo: { events: never; asks: RepoAsks } }; surfaces: {}; views: {} }>()

/** A repository whose diffs take as long as `work` does. What it read and what it was told to give up, in order. */
const repo = (did: string[], work: (what: string) => Promise<unknown>) =>
  beside<{}, never, RepoAsks>()({
    answers: {
      DIFF: async ({ path, rev }, { signal }) => {
        did.push(`read ${path}@${rev}`)
        signal.addEventListener('abort', () => {
          did.push(`gave up ${path}@${rev}`)
        })
        await work(`reading ${path}@${rev}`)
        return `${path}@${rev}`
      },
    },
  })

type DiffsEvent =
  | { type: 'OPEN'; paths: string[]; changed?: boolean }
  | { type: 'CLOSE'; path: string; changed?: boolean }
  | { type: 'CHANGED' }
  | { type: 'RENAME'; title: string }
  | { type: 'ONLY'; only: string | null }
  | { type: 'BREAK'; path: string | null }
type Diffs = {
  data: {
    title: string
    open: Record<string, string | null>
    rev: number
    spins: number
    only: string | null
    broken: string | null
    ended: string[]
    late: string[]
  }
}

/**
 * `spinning` has how a diff ended count `spins` up, which is a field it is read from. With `only` set there is
 * nothing to read for any other path, and what to read cannot be said for the `broken` path, nor for one named `bad`.
 */
const diffs = (spinning = false) =>
  beside<Diffs, DiffsEvent>()({
    data: { title: 'Diffs', open: {}, rev: 0, spins: 0, only: null, broken: null, ended: [], late: [] },
    on: {
      OPEN: ({ paths, changed }) => ({
        data: (d) => {
          for (const path of paths) d.open[path] = null
          if (changed) d.rev += 1
        },
      }),
      CLOSE: ({ path, changed }) => ({
        data: (d) => {
          delete d.open[path]
          if (changed) d.rev += 1
        },
      }),
      CHANGED: (_, { data }) => ({ data: { rev: data.rev + 1 } }),
      RENAME: ({ title }) => ({ data: { title } }),
      ONLY: ({ only }) => ({ data: { only } }),
      BREAK: ({ path }) => ({ data: { broken: path } }),
    },
    loads: (load) => ({
      diff: load('repo', 'DIFF', {
        each: 'open',
        from: ['rev', 'spins', 'only', 'broken'],
        args: (path, { rev, spins, only, broken }) => {
          if (path === broken || path === 'bad') throw new Error(`${path} cannot be read`)
          return (only === null || only === path) && { path, rev: rev + spins }
        },
        done: (outcome, { key, data }) => ({
          data: (d) => {
            if (!outcome.ok) return
            d.open[key] = outcome.value
            d.ended.push(outcome.value)
            // What it was read at is not what the data says now: a read that was given up, heard of all the same.
            if (outcome.value !== `${key}@${data.rev + data.spins}`) d.late.push(outcome.value)
            if (spinning) d.spins += 1
          },
        }),
      }),
    }),
  })

/**
 * The diffs on a repository whose reads end when a check says: `end('a@0')`. A read under way is never at rest, so
 * `end` waits for the steps that take how each ended: the one the repository answers in, and, for a read that was
 * not given up, the one its `done` is given it in.
 */
const opened = (spinning = false) => {
  const did: string[] = []
  const defects: string[] = []
  const reading = new Map<string, () => void>()
  const handled: Handled[] = []
  let logged = (): void => {}
  const sys = system({
    side: 'backend',
    log: (step) => {
      handled.push(...step.handled)
      logged()
    },
    trace: (line) => {
      if (line.startsWith('DEFECT')) defects.push(line)
    },
  })
  sys.start(
    'repo',
    repo(
      did,
      (what) =>
        new Promise<void>((resolve) => {
          reading.set(what.slice('reading '.length), resolve)
        }),
    ),
  )
  const it = sys.start('diffs', diffs(spinning))
  return {
    did,
    defects,
    send: (event: DiffsEvent): void => sys.send(it, event),
    now: () => sys.read(it).data,
    end: async (...which: string[]): Promise<void> => {
      const from = handled.length
      const heard = which
        .filter((one) => did.lastIndexOf(`read ${one}`) > did.lastIndexOf(`gave up ${one}`))
        .map((one) => one.slice(0, one.indexOf('@')))
      const taken = (): boolean => {
        const since = handled.slice(from)
        return (
          since.filter((one) => one.kind === 'answer').length === which.length &&
          heard.every((key) => since.some((one) => one.kind === 'done' && one.key === key))
        )
      }
      const ended = reached(
        new Promise<void>((resolve) => {
          logged = () => {
            if (taken()) resolve()
          }
        }),
      )
      for (const one of which) reading.get(one)!()
      await ended
    },
  }
}

const wired = () => {
  const did: string[] = []
  const defects: string[] = []
  const looked: string[] = []
  const sys = system({
    side: 'backend',
    trace: (line) => {
      if (line.startsWith('DEFECT')) defects.push(line)
      if (line.includes('looked at')) looked.push(line)
    },
  })
  sys.start('library', library(did))
  const it = sys.start('reader', reader)
  return { did, defects, looked, send: (event: ReaderEvent): void => sys.send(it, event), now: () => sys.read(it).data }
}

const checks: Array<[string, () => Promise<void>]> = [
  [
    'a read is asked when a field it names changes, and not when another does',
    async () => {
      const { send, now, did } = wired()
      send({ type: 'SET_QUERY', query: 'apack' })
      await rest()
      strictEqual(now().found, 'APACK')
      send({ type: 'RENAME', title: 'Another' })
      await rest()
      deepStrictEqual(did, ['lookup apack'])
    },
  ],
  [
    'a field that only counts has it asked again',
    async () => {
      const { send, did } = wired()
      send({ type: 'SET_QUERY', query: 'apack' })
      await rest()
      send({ type: 'AGAIN' })
      await rest()
      deepStrictEqual(did, ['lookup apack', 'lookup apack'])
    },
  ],
  [
    'where there is nothing to ask for, nothing is asked',
    async () => {
      const { send, did } = wired()
      send({ type: 'AGAIN' })
      send({ type: 'SET_QUERY', query: '' })
      await rest()
      deepStrictEqual(did, [])
    },
  ],
  [
    'a read asked again gives up the one before: the one answering is told, and only the last is taken',
    async () => {
      const { send, now, did } = wired()
      send({ type: 'SET_QUERY', query: 'first' })
      send({ type: 'SET_QUERY', query: 'second' })
      await rest()
      strictEqual(now().found, 'SECOND')
      deepStrictEqual(did, ['lookup first', 'gave up first', 'lookup second'])
    },
  ],
  [
    'what a read says before it ends is heard, as a list',
    async () => {
      const { send, now } = wired()
      send({ type: 'SET_QUERY', query: 'apack' })
      await rest()
      deepStrictEqual(now().heard, ['apack began', 'apack ended'])
    },
  ],
  [
    'one is asked for each item of a list, once, and what it found stays',
    async () => {
      const { send, now, did } = wired()
      send({ type: 'WATCH', ids: ['a', 'b'] })
      await rest()
      deepStrictEqual(now().labels, { a: 'A', b: 'B' })
      // A read does not end by taking its key out: the list is the data's, and it is as it was.
      deepStrictEqual(now().watched, ['a', 'b'])
      send({ type: 'WATCH', ids: ['a', 'b', 'c'] })
      await rest()
      deepStrictEqual(did, ['lookup a', 'lookup b', 'lookup c'])
      deepStrictEqual(now().labels, { a: 'A', b: 'B', c: 'C' })
    },
  ],
  [
    'an item taken from the list gives up its read',
    async () => {
      const { send, now, did } = wired()
      send({ type: 'WATCH', ids: ['a', 'b'] })
      send({ type: 'WATCH', ids: ['b'] })
      await rest()
      deepStrictEqual(did, ['lookup a', 'lookup b', 'gave up a'])
      deepStrictEqual(now().labels, { b: 'B' })
    },
  ],
  [
    'leaving the state gives up what it was waiting on, and entering it again asks afresh',
    async () => {
      const { send, now, did } = wired()
      send({ type: 'SET_QUERY', query: 'apack' })
      send({ type: 'TURN', on: false })
      await rest()
      deepStrictEqual({ did, found: now().found }, { did: ['lookup apack', 'gave up apack'], found: null })
      // The data still says to look it up, so being the case again is asking again.
      send({ type: 'TURN', on: true })
      await rest()
      strictEqual(now().found, 'APACK')
    },
  ],
  [
    'how a read ended may not change a field it is asked from: it is reported, and not asked again',
    async () => {
      const { send, now, did, defects } = wired()
      send({ type: 'CIRCLE' })
      await rest()
      deepStrictEqual(did, ['lookup round 1'])
      strictEqual(now().circling, 2)
      strictEqual(defects.length, 1)
      ok(defects[0]!.includes('reader#circle delivered changed a field it is itself asked from'))
    },
  ],
  [
    'a read whose end clears the field it is asked from asks for nothing more, and that is no circle',
    async () => {
      const { send, now, did, defects } = wired()
      send({ type: 'ONCE', query: 'x' })
      await rest()
      deepStrictEqual([did, now().got, defects], [['lookup x'], 'X', []])
      send({ type: 'ONCE', query: 'y' })
      await rest()
      deepStrictEqual([did, now().got, defects], [['lookup x', 'lookup y'], 'Y', []])
    },
  ],
  [
    'which keys there are is looked at only when that field changes',
    async () => {
      const { send, looked } = wired()
      looked.length = 0
      send({ type: 'RENAME', title: 'Another' })
      send({ type: 'SET_QUERY', query: 'apack' })
      deepStrictEqual(looked, [])
      send({ type: 'WATCH', ids: ['a'] })
      strictEqual(looked.length, 1)
      await rest()
    },
  ],
  [
    'one is read for each key, at what the fields it names hold',
    async () => {
      const { send, now, did, end } = opened()
      send({ type: 'CHANGED' })
      send({ type: 'OPEN', paths: ['a', 'b'] })
      deepStrictEqual(did, ['read a@1', 'read b@1'])
      await end('b@1', 'a@1')
      deepStrictEqual(now().open, { a: 'a@1', b: 'b@1' })
    },
  ],
  [
    'a field it names changing reads every key again, once each, and gives up the ones under way',
    async () => {
      const { send, now, did, end } = opened()
      send({ type: 'OPEN', paths: ['a', 'b'] })
      send({ type: 'CHANGED' })
      deepStrictEqual(did, ['read a@0', 'read b@0', 'gave up a@0', 'gave up b@0', 'read a@1', 'read b@1'])
      // What was given up ends all the same, where whoever answers does not stop: it is not heard.
      await end('a@0', 'b@0')
      deepStrictEqual(now().ended, [])
      await end('a@1', 'b@1')
      deepStrictEqual([now().open, now().ended, now().late], [{ a: 'a@1', b: 'b@1' }, ['a@1', 'b@1'], []])
    },
  ],
  [
    'one that had ended is read again too, with nothing to give up',
    async () => {
      const { send, now, did, end } = opened()
      send({ type: 'OPEN', paths: ['a', 'b'] })
      await end('a@0')
      send({ type: 'CHANGED' })
      deepStrictEqual(did, ['read a@0', 'read b@0', 'gave up b@0', 'read a@1', 'read b@1'])
      await end('a@1', 'b@1')
      deepStrictEqual(now().open, { a: 'a@1', b: 'b@1' })
    },
  ],
  [
    'a key that appears or goes reads or gives up its own alone, and a field it does not name reads nothing',
    async () => {
      const { send, did } = opened()
      send({ type: 'OPEN', paths: ['a'] })
      send({ type: 'OPEN', paths: ['b'] })
      send({ type: 'RENAME', title: 'Another' })
      deepStrictEqual(did, ['read a@0', 'read b@0'])
      send({ type: 'CLOSE', path: 'a' })
      deepStrictEqual(did, ['read a@0', 'read b@0', 'gave up a@0'])
    },
  ],
  [
    'a key that appears in the step a named field changes is read once, with the rest',
    async () => {
      const { send, did } = opened()
      send({ type: 'OPEN', paths: ['a'] })
      send({ type: 'OPEN', paths: ['b'], changed: true })
      deepStrictEqual(did, ['read a@0', 'gave up a@0', 'read a@1', 'read b@1'])
    },
  ],
  [
    'a key that goes in the step a named field changes is given up and not read again',
    async () => {
      const { send, now, did, end } = opened()
      send({ type: 'OPEN', paths: ['a', 'b'] })
      send({ type: 'CLOSE', path: 'a', changed: true })
      deepStrictEqual(did, ['read a@0', 'read b@0', 'gave up a@0', 'gave up b@0', 'read b@1'])
      await end('a@0', 'b@1')
      deepStrictEqual(now().open, { b: 'b@1' })
    },
  ],
  [
    'how one of many ended may not change a field they are read from round to itself: it comes to rest, reported',
    async () => {
      const { send, now, did, defects, end } = opened(true)
      send({ type: 'OPEN', paths: ['a', 'b'] })
      // How a's ended changes what b is read from, which is one read leading another. It is a's own that is refused.
      await end('a@0')
      deepStrictEqual(did, ['read a@0', 'read b@0', 'gave up b@0', 'read b@1'])
      strictEqual(defects.length, 1)
      ok(defects[0]!.includes('diffs#diff/a delivered changed a field it is itself asked from'), defects[0])
      // And how b's ended would lead back to a, which led to it, and to itself: neither is read again.
      await end('b@1')
      deepStrictEqual(did, ['read a@0', 'read b@0', 'gave up b@0', 'read b@1'])
      deepStrictEqual([now().open, now().spins], [{ a: 'a@0', b: 'b@1' }, 2])
      strictEqual(defects.length, 3)
      ok(
        defects.some((line) =>
          line.includes(
            'what diffs#diff/b delivered changed a field diffs#diff/a is asked from, and diffs#diff/a is what led to diffs#diff/b being asked',
          ),
        ),
        defects.join('\n'),
      )
      ok(
        defects.some((line) => line.includes('diffs#diff/b delivered changed a field it is itself asked from')),
        defects.join('\n'),
      )
      // One that was refused has seen what it was refused for: another key coming reads that key, and neither of these.
      send({ type: 'OPEN', paths: ['a', 'b', 'c'] })
      deepStrictEqual(did, ['read a@0', 'read b@0', 'gave up b@0', 'read b@1', 'read c@2'])
      strictEqual(defects.length, 3)
    },
  ],
  [
    'one refused for leading round to itself is read again once a field it names changes',
    async () => {
      const { send, did, defects, end } = opened(true)
      send({ type: 'OPEN', paths: ['a', 'b'] })
      await end('a@0')
      await end('b@1')
      deepStrictEqual([did, defects.length], [['read a@0', 'read b@0', 'gave up b@0', 'read b@1'], 3])
      send({ type: 'CHANGED' })
      deepStrictEqual([did.slice(4), defects.length], [['read a@3', 'read b@3'], 3])
    },
  ],
  [
    'one refused for leading round to itself is read again once its key has gone and come back',
    async () => {
      const { send, did, defects, end } = opened(true)
      send({ type: 'OPEN', paths: ['a', 'b'] })
      await end('a@0')
      await end('b@1')
      send({ type: 'CLOSE', path: 'a' })
      send({ type: 'OPEN', paths: ['a'] })
      deepStrictEqual([did.slice(4), defects.length], [['read a@2'], 3])
    },
  ],
  [
    'a read under way for a key there comes to be nothing to ask for is given up and never heard, and read again once there is',
    async () => {
      const { send, now, did, end } = opened()
      send({ type: 'OPEN', paths: ['a'] })
      send({ type: 'ONLY', only: 'elsewhere' })
      deepStrictEqual(did, ['read a@0', 'gave up a@0'])
      // Whoever answers ends it all the same: how it ended is not heard.
      await end('a@0')
      deepStrictEqual([now().open, now().ended], [{ a: null }, []])
      send({ type: 'ONLY', only: null })
      deepStrictEqual(did, ['read a@0', 'gave up a@0', 'read a@0'])
      await end('a@0')
      deepStrictEqual([now().open, now().ended], [{ a: 'a@0' }, ['a@0']])
    },
  ],
  [
    'a key whose read cannot be said while one is under way keeps that one: it is reported, not given up, and how it ends is heard',
    async () => {
      const { send, now, did, defects, end } = opened()
      send({ type: 'OPEN', paths: ['a'] })
      send({ type: 'BREAK', path: 'a' })
      deepStrictEqual(did, ['read a@0'])
      strictEqual(defects.length, 1)
      ok(defects[0]!.includes('diffs could not say what to ask diff/a for: a cannot be read'), defects[0])
      await end('a@0')
      deepStrictEqual([now().open, now().ended], [{ a: 'a@0' }, ['a@0']])
    },
  ],
  [
    'a key whose read could not be said is not asked what to read again until a field it names changes: how its own ended, and another key coming, report nothing more',
    async () => {
      const { send, did, defects, end } = opened()
      send({ type: 'OPEN', paths: ['a'] })
      send({ type: 'BREAK', path: 'a' })
      // How it ended is written into the field its keys come from, and so is the key that comes.
      await end('a@0')
      send({ type: 'OPEN', paths: ['b'] })
      deepStrictEqual([did, defects.length], [['read a@0', 'read b@0'], 1])
      // A field it names changes, and it still cannot say: that is asked, and reported, once more.
      send({ type: 'CHANGED' })
      deepStrictEqual([did, defects.length], [['read a@0', 'read b@0', 'gave up b@0', 'read b@1'], 2])
      // And once it can, it is read.
      send({ type: 'BREAK', path: null })
      deepStrictEqual([did.slice(4), defects.length], [['gave up b@1', 'read a@1', 'read b@1'], 2])
    },
  ],
  [
    'a key whose read could never be said is reported once, whatever comes and goes beside it, and again when a field it names changes',
    async () => {
      const { send, did, defects, end } = opened()
      send({ type: 'OPEN', paths: ['bad', 'a'] })
      await end('a@0')
      send({ type: 'OPEN', paths: ['b'] })
      send({ type: 'RENAME', title: 'Another' })
      deepStrictEqual([did, defects.length], [['read a@0', 'read b@0'], 1])
      ok(defects[0]!.includes('diffs could not say what to ask diff/bad for: bad cannot be read'), defects[0])
      send({ type: 'CHANGED' })
      strictEqual(defects.length, 2)
    },
  ],
  [
    'a read that cannot say what to ask for is reported once, not at each change to another field, and asked once it can',
    async () => {
      type WaitAsks = { WAIT: { args: { id: string }; answer: string } }
      const waitState = forNet<{ systems: { slow: { events: never; asks: WaitAsks } }; surfaces: {}; views: {} }>()
      const defects: string[] = []
      const sys = system({
        side: 'backend',
        trace: (line) => {
          if (line.startsWith('DEFECT')) defects.push(line)
        },
      })
      sys.start('slow', waitState<{}, never, WaitAsks>()({ answers: { WAIT: ({ id }) => id.toUpperCase() } }))
      const it = sys.start(
        'waiter',
        waitState<
          { data: { id: string | null; note: string; got: string | null } },
          { type: 'NOTE'; note: string } | { type: 'SET'; id: string }
        >()({
          data: { id: null, note: '', got: null },
          on: { NOTE: ({ note }) => ({ data: { note } }), SET: ({ id }) => ({ data: { id } }) },
          loads: (load) => ({
            wait: load('slow', 'WAIT', {
              from: ['id'],
              args: ({ id }) => {
                if (id === null) throw new Error('no id yet')
                return { id }
              },
              done: (outcome) => ({ data: { got: outcome.ok ? outcome.value : null } }),
            }),
          }),
        }),
      )
      sys.send(it, { type: 'NOTE', note: 'one' })
      sys.send(it, { type: 'NOTE', note: 'two' })
      await rest()
      deepStrictEqual(
        defects.map((line) => line.includes('waiter could not say what to ask wait for: no id yet')),
        [true],
      )
      sys.send(it, { type: 'SET', id: 'a' })
      await rest()
      deepStrictEqual([sys.read(it).data.got, defects.length], ['A', 1])
      sys.stop()
    },
  ],
  [
    'one for each key written with no fields to name is given its key and then none: an empty object',
    async () => {
      type EchoAsks = { ECHO: { args: { given: unknown[] }; answer: null } }
      const echoState = forNet<{ systems: { svc: { events: never; asks: EchoAsks } }; surfaces: {}; views: {} }>()
      const asked: unknown[][] = []
      const sys = system({ side: 'backend' })
      sys.start(
        'svc',
        echoState<{}, never, EchoAsks>()({
          answers: {
            ECHO: ({ given }) => {
              asked.push(given)
              return null
            },
          },
        }),
      )
      sys.start(
        'reader',
        echoState<{ data: { keys: Record<string, true> } }>()({
          data: { keys: { a: true } },
          loads: (load) => ({
            none: load('svc', 'ECHO', {
              each: 'keys',
              from: [],
              args: (key, from) => ({ given: [key, from] }),
              done: () => {},
            }),
          }),
        }),
      )
      await rest()
      deepStrictEqual(asked, [['a', {}]])
      sys.stop()
    },
  ],
  [
    'a key there is nothing to ask for is not read, the others are, and it is read once there is',
    async () => {
      type FileAsks = { READ: { args: { path: string; repo: string }; answer: string } }
      const fileState = forNet<{ systems: { files: { events: never; asks: FileAsks } }; surfaces: {}; views: {} }>()
      const asked: string[] = []
      const sys = system({ side: 'backend' })
      sys.start(
        'files',
        fileState<{}, never, FileAsks>()({
          answers: {
            READ: ({ path, repo }) => {
              asked.push(`${repo}:${path}`)
              return path
            },
          },
        }),
      )
      const it = sys.start(
        'reader',
        fileState<
          { data: { open: Record<string, true>; repo: string | null } },
          { type: 'REPO'; repo: string | null }
        >()({
          data: { open: { 'a.ts': true, 'skip.ts': true }, repo: null },
          on: { REPO: ({ repo }) => ({ data: { repo } }) },
          loads: (load) => ({
            // With no repository there is nothing to read, and one file is never read.
            file: load('files', 'READ', {
              each: 'open',
              from: ['repo'],
              args: (path, { repo }) => (repo && path !== 'skip.ts' ? { path, repo } : null),
              done: () => {},
            }),
          }),
        }),
      )
      await rest()
      deepStrictEqual(asked, [])
      sys.send(it, { type: 'REPO', repo: 'one' })
      await rest()
      deepStrictEqual(asked, ['one:a.ts'])
      sys.send(it, { type: 'REPO', repo: null })
      sys.send(it, { type: 'REPO', repo: 'two' })
      await rest()
      deepStrictEqual(asked, ['one:a.ts', 'two:a.ts'])
      sys.stop()
    },
  ],
  [
    'one for each key of a field that is also asked again from that field is refused where it starts',
    async () => {
      const sys = system({ side: 'backend' })
      const twice = {
        def: {
          data: { open: {} },
          loads: (load: Function) => ({ diff: load('git', 'DIFF', { each: 'open', from: ['open'], done: () => {} }) }),
        },
      }
      throws(() => sys.start('twice', twice as never), {
        message: 'twice loads diff for each key of open and again from open: name it once',
      })
      // In a state inside a state, and not the first of those beside it.
      const price = (follow: Function) => ({
        price: follow('shop', 'price', { each: 'open', from: ['open'], updated: () => {} }),
      })
      const inner = {
        def: {
          data: { open: {} },
          initial: 'a',
          states: { a: {}, b: { initial: 'c', states: { c: {}, d: { follows: price } } } },
        },
      }
      throws(() => sys.start('inner', inner as never), {
        message: 'inner follows price at b.d for each key of open and again from open: name it once',
      })
      sys.stop()
    },
  ],
  [
    'loads may omit args when the ask accepts {}, for both from and each',
    async () => {
      type PingAsks = { PING: { args: {}; answer: string } }
      type PingNet = { systems: { svc: { events: never; asks: PingAsks } }; surfaces: {}; views: {} }
      const pingState = forNet<PingNet>()
      const received: unknown[] = []
      const svc = pingState<{}, never, PingAsks>()({
        answers: {
          PING: (args) => {
            received.push(args)
            return `pong-${received.length}`
          },
        },
      })
      const reader = pingState<
        { data: { rev: number; keys: string[]; latest: string | null; byKey: Record<string, string> } },
        { type: 'BUMP' } | { type: 'KEYS'; keys: string[] }
      >()({
        data: { rev: 0, keys: [], latest: null, byKey: {} },
        loads: (load) => ({
          status: load('svc', 'PING', {
            from: ['rev'],
            done: (o) => (o.ok ? { data: { latest: o.value } } : undefined),
          }),
          perKey: load('svc', 'PING', {
            each: 'keys',
            done: (o, { key }) =>
              o.ok
                ? {
                    data: (d) => {
                      d.byKey[key] = o.value
                    },
                  }
                : undefined,
          }),
        }),
        on: {
          BUMP: (_, { data }) => ({ data: { rev: data.rev + 1 } }),
          KEYS: ({ keys }) => ({ data: { keys } }),
        },
      })
      const sys = system({ side: 'backend' })
      sys.start('svc', svc)
      const h = sys.start('reader', reader)
      await rest()
      deepStrictEqual(received, [{}])
      strictEqual(sys.read(h).data.latest, 'pong-1')
      sys.send(h, { type: 'BUMP' })
      sys.send(h, { type: 'KEYS', keys: ['a', 'b'] })
      await rest()
      deepStrictEqual(received, [{}, {}, {}, {}])
      strictEqual(sys.read(h).data.latest, 'pong-2')
      deepStrictEqual(Object.keys(sys.read(h).data.byKey).sort(), ['a', 'b'])
      sys.stop()
    },
  ],
  [
    'what a read for each key is asked with is made of its key alone, and of its key and the fields it names where it names some',
    async () => {
      type EchoAsks = { ECHO: { args: { given: unknown[] }; answer: null } }
      const echoState = forNet<{ systems: { svc: { events: never; asks: EchoAsks } }; surfaces: {}; views: {} }>()
      const asked: unknown[][] = []
      const sys = system({ side: 'backend' })
      sys.start(
        'svc',
        echoState<{}, never, EchoAsks>()({
          answers: {
            ECHO: ({ given }) => {
              asked.push(given)
              return null
            },
          },
        }),
      )
      sys.start(
        'reader',
        echoState<{ data: { keys: Record<string, true>; rev: number } }>()({
          data: { keys: { a: true }, rev: 7 },
          loads: (load) => ({
            alone: load('svc', 'ECHO', { each: 'keys', args: (...given) => ({ given }), done: () => {} }),
            named: load('svc', 'ECHO', {
              each: 'keys',
              from: ['rev'],
              args: (...given) => ({ given }),
              done: () => {},
            }),
          }),
        }),
      )
      await rest()
      deepStrictEqual(asked, [['a'], ['a', { rev: 7 }]])
      sys.stop()
    },
  ],
  [
    'one for each key whose fields to name are `undefined` is given its key alone, as one that names none is',
    async () => {
      type EchoAsks = { ECHO: { args: { given: unknown[] }; answer: null } }
      const echoState = forNet<{ systems: { svc: { events: never; asks: EchoAsks } }; surfaces: {}; views: {} }>()
      const asked: unknown[][] = []
      const sys = system({ side: 'backend' })
      sys.start(
        'svc',
        echoState<{}, never, EchoAsks>()({
          answers: {
            ECHO: ({ given }) => {
              asked.push(given)
              return null
            },
          },
        }),
      )
      // Which fields each names is worked out: the one comes to none to name, the other to one.
      const naming = (named: boolean): readonly 'rev'[] | undefined => (named ? ['rev'] : undefined)
      sys.start(
        'reader',
        echoState<{ data: { keys: Record<string, true>; rev: number } }>()({
          data: { keys: { a: true }, rev: 7 },
          loads: (load) => ({
            written: load('svc', 'ECHO', {
              each: 'keys',
              from: undefined,
              args: (...given) => ({ given: ['written', given.length, ...given] }),
              done: () => {},
            }),
            without: load('svc', 'ECHO', {
              each: 'keys',
              from: naming(false),
              args: (key, from) => ({ given: ['without', key, from === undefined ? 'no fields' : from.rev] }),
              done: () => {},
            }),
            counted: load('svc', 'ECHO', {
              each: 'keys',
              from: naming(false),
              args: (...given) => ({ given: ['counted', given.length, ...given] }),
              done: () => {},
            }),
            withOne: load('svc', 'ECHO', {
              each: 'keys',
              from: naming(true),
              args: (key, from) => ({ given: ['with', key, from === undefined ? 'no fields' : from.rev] }),
              done: () => {},
            }),
            alone: load('svc', 'ECHO', {
              from: naming(false),
              args: (from) => ({ given: ['alone', from, from.rev === undefined ? 'no rev' : from.rev] }),
              done: () => {},
            }),
          }),
        }),
      )
      await rest()
      deepStrictEqual(asked, [
        ['written', 1, 'a'],
        ['without', 'a', 'no fields'],
        ['counted', 1, 'a'],
        ['with', 'a', 7],
        ['alone', {}, 'no rev'],
      ])
      sys.stop()
    },
  ],
  [
    'one that names fields is given them as an object whatever they come to: none named at all is still an object',
    async () => {
      type EchoAsks = { ECHO: { args: { given: unknown[] }; answer: null } }
      const echoState = forNet<{ systems: { svc: { events: never; asks: EchoAsks } }; surfaces: {}; views: {} }>()
      const asked: unknown[][] = []
      const sys = system({ side: 'backend' })
      sys.start(
        'svc',
        echoState<{}, never, EchoAsks>()({
          answers: {
            ECHO: ({ given }) => {
              asked.push(given)
              return null
            },
          },
        }),
      )
      // Which fields it names is worked out, and comes to none.
      const named: readonly 'rev'[] = []
      sys.start(
        'reader',
        echoState<{ data: { keys: Record<string, true>; rev: number } }>()({
          data: { keys: { a: true }, rev: 7 },
          loads: (load) => ({
            some: load('svc', 'ECHO', { each: 'keys', from: named, args: (...given) => ({ given }), done: () => {} }),
          }),
        }),
      )
      await rest()
      deepStrictEqual(asked, [['a', {}]])
      sys.stop()
    },
  ],
  [
    'a field named only to have every key read again, which what is asked does not hold, reads them again when it changes',
    async () => {
      type DiffAsks = { DIFF: { args: { path: string }; answer: string } }
      const diffState = forNet<{ systems: { git: { events: never; asks: DiffAsks } }; surfaces: {}; views: {} }>()
      const asked: string[] = []
      const sys = system({ side: 'backend' })
      sys.start(
        'git',
        diffState<{}, never, DiffAsks>()({
          answers: {
            DIFF: ({ path }) => {
              asked.push(path)
              return `${path}#${asked.length}`
            },
          },
        }),
      )
      const it = sys.start(
        'diffs',
        diffState<
          { data: { open: Record<string, true>; statusRev: number; diffs: Record<string, string> } },
          { type: 'CHANGED' }
        >()({
          data: { open: { 'a.ts': true, 'b.ts': true }, statusRev: 0, diffs: {} },
          on: { CHANGED: (_, { data }) => ({ data: { statusRev: data.statusRev + 1 } }) },
          loads: (load) => ({
            diff: load('git', 'DIFF', {
              each: 'open',
              from: ['statusRev'],
              args: (path) => ({ path }),
              done: (outcome, { key }) =>
                outcome.ok
                  ? {
                      data: (d) => {
                        d.diffs[key] = outcome.value
                      },
                    }
                  : undefined,
            }),
          }),
        }),
      )
      await rest()
      deepStrictEqual(asked, ['a.ts', 'b.ts'])
      sys.send(it, { type: 'CHANGED' })
      await rest()
      deepStrictEqual(asked, ['a.ts', 'b.ts', 'a.ts', 'b.ts'])
      deepStrictEqual(sys.read(it).data.diffs, { 'a.ts': 'a.ts#3', 'b.ts': 'b.ts#4' })
      sys.stop()
    },
  ],
]

// ── what a read delivers once it is no longer the one awaited ───────────────────────────────────────────────────────

type DeskAsks = {
  DETAIL: { args: { query: string }; progress: string; answer: string }
  /** Each thing it says before it ends is a better query. */
  SUGGEST: { args: { seed: string }; progress: string; answer: null }
}
type DeskNet = { systems: { desk: { events: never; asks: DeskAsks } }; surfaces: {}; views: {} }
const desked = forNet<DeskNet>()

type FinderEvent =
  | { type: 'QUERY'; query: string }
  | { type: 'SEED'; seed: string }
  | { type: 'NOTE'; note: string }
  | { type: 'TURN'; on: boolean }
type Finder = {
  data: {
    seed: string
    query: string
    note: string
    found: string | null
    ended: string[]
    heard: string[]
    astray: string[]
  }
  states: { on: {}; off: {} }
}
/** Shows the detail of a query. What is being suggested from a seed becomes the query, so the detail is asked again. */
const finder = desked<Finder, FinderEvent>()({
  data: { seed: '', query: '', note: '', found: null, ended: [], heard: [], astray: [] },
  initial: 'on',
  on: {
    QUERY: ({ query }) => ({ data: { query } }),
    SEED: ({ seed }) => ({ data: { seed } }),
    NOTE: ({ note }) => ({ data: { note } }),
    TURN: ({ on }) => ({ at: on ? 'on' : 'off' }),
  },
  states: {
    on: {
      loads: (load) => ({
        suggest: load('desk', 'SUGGEST', {
          from: ['seed'],
          args: ({ seed }) => seed !== '' && { seed },
          progress: (updates) => ({
            data: (d) => {
              d.query = updates[updates.length - 1]!
              d.heard.push(...updates)
            },
          }),
          done: () => undefined,
        }),
        detail: load('desk', 'DETAIL', {
          from: ['query'],
          args: ({ query }) => query !== '' && { query },
          progress: (updates, { data }) => ({
            data: (d) => {
              for (const update of updates) (update.startsWith(`${data.query}:`) ? d.heard : d.astray).push(update)
            },
          }),
          // The desk answers with the query it was asked, so one that is not the query now came from a read given up.
          done: (outcome, { data }) => ({
            data: (d) => {
              const value = outcome.ok ? outcome.value : outcome.failure.kind
              if (value !== data.query) {
                d.astray.push(value)
                return
              }
              d.ended.push(value)
              d.found = value
            },
          }),
        }),
      }),
    },
    off: {},
  },
})

interface Asked {
  readonly name: string
  readonly args: { query?: string; seed?: string }
  says(update: string): void
  ends(outcome: PortOutcome): void
}
/**
 * A window whose backend is this check's: each ask across is kept, to be heard from when the check says, and is
 * heard from whether or not it was given up. Its frames are the check's to run too.
 */
const atDesk = (host: { limit?: number } = {}) => {
  const asked: Asked[] = []
  const logs: StepLog[] = []
  const defects: string[] = []
  const frames: Array<() => void> = []
  let logged = (): void => {}
  const sys = system({
    side: 'window',
    ...host,
    frame: (run) => {
      frames.push(run)
    },
    log: (step) => {
      logs.push(step)
      logged()
    },
    onDefect: (defect) => {
      defects.push(defect.message)
    },
  })
  sys.attach({
    tell: () => {},
    follow: () => ({ stop: () => {} }),
    ask: (_to, name, args, says, ends) => {
      asked.push({ name, args: args as Asked['args'], says, ends })
      return () => {}
    },
  })
  const it = sys.start('finder', finder)
  return {
    sys,
    it,
    asked,
    defects,
    send: (event: FinderEvent): void => sys.send(it, event),
    now: () => sys.read(it).data,
    frame: (): void => {
      for (const run of frames.splice(0)) run()
    },
    /** The next step this window takes: what a check waits for while a read is still awaited, and so nothing is at rest. */
    step: (): Promise<void> =>
      reached(
        new Promise<void>((resolve) => {
          logged = resolve
        }),
      ),
    /** What began each step, and what it handled after. */
    steps: (): string[] =>
      logs.map((step) =>
        step.handled.map((one) => `${one.kind} ${one.kind === 'start' ? one.at : one.name}`).join(', '),
      ),
    numbers: (): number[] => logs.map((step) => step.number),
  }
}
type Desk = ReturnType<typeof atDesk>
const ok1 = (value: string | null): PortOutcome => ({ ok: true, value })

/** A read heard from while it is awaited, after it was asked again, behind the step that asks it again, and after its state was left. */
const read = async (it: Desk): Promise<void> => {
  const { send, asked } = it
  send({ type: 'QUERY', query: 'one' })
  // Awaited: what it says is a step, and how it ends is one.
  asked[0]!.says('one: half')
  it.frame()
  asked[0]!.ends(ok1('one'))
  await rest()
  // Asked again twice over: the one in between is heard from when it is no longer awaited.
  send({ type: 'QUERY', query: 'two' })
  send({ type: 'QUERY', query: 'three' })
  asked[1]!.says('two: half')
  it.frame()
  asked[1]!.ends(ok1('two'))
  // In one read from the backend: the detail ends, and a suggestion is made. The suggestion is handed over first, and
  // has the detail asked again, so how the detail ended has its turn once it is no longer awaited.
  send({ type: 'SEED', seed: 's' })
  asked[2]!.ends(ok1('three'))
  asked[3]!.says('four')
  await it.step()
  it.frame()
  // The state is left, and behind that in one read comes what the detail said, and how it ended.
  let once = true
  const stop = it.sys.subscribe(() => {
    if (!once) return
    once = false
    send({ type: 'TURN', on: false })
    asked[4]!.says('four: half')
    asked[4]!.ends(ok1('four'))
  })
  send({ type: 'NOTE', note: 'leaving' })
  stop()
  it.frame()
  // Left: nothing it was awaiting is heard from.
  asked[3]!.says('five')
  it.frame()
  asked[3]!.ends(ok1(null))
  // Back, it asks afresh, and that one is awaited.
  send({ type: 'TURN', on: true })
  asked[6]!.says('four: all')
  it.frame()
  asked[6]!.ends(ok1('four'))
  asked[5]!.ends(ok1(null))
  await rest()
  it.frame()
}
/** Every step `read` takes: one for each event, each answer from the backend, and each delivery of a read awaited. */
const READ_STEPS = [
  'start on',
  'event QUERY',
  'progress detail',
  'answer DETAIL',
  'done detail',
  'event QUERY',
  'event QUERY',
  'answer DETAIL',
  'event SEED',
  'answer DETAIL',
  'progress suggest',
  'event NOTE',
  'event TURN',
  'answer DETAIL',
  'answer SUGGEST',
  'event TURN',
  'progress detail',
  'answer DETAIL',
  'answer SUGGEST',
  'done detail',
  'done suggest',
]

const staleChecks: Array<[string, () => Promise<void>]> = [
  [
    'what a read delivers once it is no longer awaited takes no step, and what one awaited delivers takes one',
    async () => {
      const it = atDesk()
      await read(it)
      deepStrictEqual(
        it.asked.map((one) => `${one.name} ${one.args.query ?? one.args.seed}`),
        ['DETAIL one', 'DETAIL two', 'DETAIL three', 'SUGGEST s', 'DETAIL four', 'SUGGEST s', 'DETAIL four'],
      )
      deepStrictEqual(it.steps(), READ_STEPS)
      deepStrictEqual(
        it.numbers(),
        READ_STEPS.map((_, at) => at + 1),
      )
      deepStrictEqual(it.now(), {
        seed: 's',
        query: 'four',
        note: 'leaving',
        found: 'four',
        ended: ['one', 'four'],
        heard: ['one: half', 'four', 'four: all'],
        astray: [],
      })
      deepStrictEqual(it.defects, [])
      strictEqual(it.sys.idle(), true)
    },
  ],
  [
    'what a read delivers once it is no longer awaited counts for nothing against the limit',
    async () => {
      // Exactly as many steps as it takes: one more, and the last delivery would be turned away.
      const it = atDesk({ limit: READ_STEPS.length })
      await read(it)
      deepStrictEqual(it.steps(), READ_STEPS)
      deepStrictEqual({ found: it.now().found, ended: it.now().ended }, { found: 'four', ended: ['one', 'four'] })
      deepStrictEqual(it.defects, [])
      // And it was the limit: the next thing is not taken.
      it.send({ type: 'NOTE', note: 'one too many' })
      strictEqual(it.now().note, 'leaving')
      strictEqual(it.defects.length, 1)
    },
  ],
]

/**
 * The finder across a socket a schedule reads: each thing the backend sends waits to be read, and one read takes
 * everything waiting, in the order it was sent. It has been asked for one thing, and to suggest a better.
 */
const suggesting = (schedule: Schedule): (() => void) => {
  const logs: StepLog[] = []
  const window = system({
    side: 'window',
    ...onSchedule(schedule, 'the window'),
    log: (step) => {
      logs.push(step)
    },
  })
  const waiting: Array<() => void> = []
  const socket = { label: 'the socket' }
  const sends = (lane: { label: string }, message: () => void): void => {
    schedule.later(lane, () => {
      waiting.push(message)
      schedule.later(socket, () => {
        for (const each of waiting.splice(0)) each()
      })
    })
  }
  let asks = 0
  window.attach({
    tell: () => {},
    follow: () => ({ stop: () => {} }),
    // It answers whether or not whoever asked has gone: what was sent before it heard so is on its way.
    ask: (_to, name, args, says, ends) => {
      const lane = { label: `${name} ${++asks}` }
      if (name === 'SUGGEST') {
        sends(lane, () => says('better'))
        sends(lane, () => ends({ ok: true, value: null }))
      } else sends(lane, () => ends({ ok: true, value: (args as { query: string }).query }))
      return () => {}
    },
  })
  const it = window.start('finder', finder)
  window.send(it, { type: 'QUERY', query: 'one' })
  window.send(it, { type: 'SEED', seed: 's' })
  return () => {
    const { data } = window.read(it)
    // Whichever way it went, the detail shown is of the query there is, and nothing given up was heard from.
    deepStrictEqual(
      { query: data.query, found: data.found, astray: data.astray },
      { query: 'better', found: 'better', astray: [] },
    )
    strictEqual(window.idle(), true)
    // Each delivery that took a step was one awaited: its handler ran, once.
    const took = (kind: string, name: string): number =>
      logs.filter((step) => step.handled[0]?.kind === kind && step.handled[0].name === name).length
    strictEqual(took('done', 'detail'), data.ended.length)
    strictEqual(took('progress', 'suggest'), 1)
  }
}

/** The commit surface's reads, on a backend whose work a schedule decides. */
const selecting = (schedule: Schedule): (() => void) => {
  const backend = system({ side: 'backend', later: schedule.later })
  backend.start(
    'code',
    git((what) => schedule.work(what, null)),
  )
  const window = system({ side: 'window', later: schedule.later })
  connect(window, backend, schedule)
  const surface = window.start('commit', commit)
  const send = (event: CommitEvent): void => window.send(surface, event)
  schedule.does(
    'the user',
    ['selects a', () => send({ type: 'commit.VIEW_DIFF', path: 'a.ts', staged: false })],
    ['selects c', () => send({ type: 'commit.VIEW_DIFF', path: 'c.ts', staged: false })],
  )
  return () => {
    deepStrictEqual(
      { diff: window.read(surface).data.gitDiff, error: window.read(surface).data.gitError },
      { diff: 'diff of c.ts', error: null },
    )
  }
}

/** Two open diffs and a repository that changes twice, with each read ending whenever the schedule says. */
const rereading = (schedule: Schedule): (() => void) => {
  const sys = system({ side: 'backend', later: schedule.later })
  sys.start(
    'repo',
    repo([], (what) => schedule.work(what, null)),
  )
  const it = sys.start('diffs', diffs())
  const send = (event: DiffsEvent): void => sys.send(it, event)
  send({ type: 'OPEN', paths: ['a', 'b'] })
  schedule.does(
    'the repository',
    ['changes', () => send({ type: 'CHANGED' })],
    ['changes again', () => send({ type: 'CHANGED' })],
  )
  return () => {
    const { open, late } = sys.read(it).data
    deepStrictEqual({ open, late }, { open: { a: 'a@2', b: 'b@2' }, late: [] })
  }
}

// ── standing polling via `every` ────────────────────────────────────────────────────────────────────────────────────

const manualClock = (initial = 1_000) => {
  let time = initial
  const timers: Array<{ id: number; ms: number; at: number; run: () => void; cancelled: boolean }> = []
  let nextId = 0
  let afterCalls = 0
  let cancelCalls = 0
  let throwOnAfter: Error | undefined
  let throwOnCancel: Error | undefined
  let syncFireNext = false
  const clock: Clock = {
    now: () => time,
    after: (ms, cb) => {
      afterCalls++
      if (throwOnAfter) {
        const err = throwOnAfter
        throwOnAfter = undefined
        throw err
      }
      const entry = { id: ++nextId, ms, at: time + ms, run: cb, cancelled: false }
      timers.push(entry)
      if (syncFireNext) {
        syncFireNext = false
        entry.cancelled = true
        cb()
      }
      return () => {
        cancelCalls++
        entry.cancelled = true
        if (throwOnCancel) {
          const err = throwOnCancel
          throwOnCancel = undefined
          throw err
        }
      }
    },
  }
  const advance = (ms: number): void => {
    time += ms
    for (const entry of timers.filter((t) => !t.cancelled && t.at <= time).sort((a, b) => a.at - b.at)) {
      entry.cancelled = true
      entry.run()
    }
  }
  return {
    clock,
    advance,
    timers,
    afterCalls: () => afterCalls,
    cancelCalls: () => cancelCalls,
    activeCount: () => timers.filter((t) => !t.cancelled).length,
    failNextAfter: (err: Error) => {
      throwOnAfter = err
    },
    failNextCancel: (err: Error) => {
      throwOnCancel = err
    },
    fireNextSync: () => {
      syncFireNext = true
    },
  }
}

const pollChecks: Array<[string, () => Promise<void>]> = [
  [
    'a load with every fetches immediately, polls after settling without overlapping slow reads, and stays idle between polls',
    async () => {
      type PollAsks = { PING: { args: {}; answer: string } }
      const pollState = forNet<{ systems: { svc: { events: never; asks: PollAsks } }; surfaces: {}; views: {} }>()
      const manual = manualClock()
      const resolvers: Array<(v: string) => void> = []
      const sys = system({ side: 'backend', clock: manual.clock })
      sys.start(
        'svc',
        pollState<{}, never, PollAsks>()({
          answers: {
            PING: () =>
              new Promise<string>((resolve) => {
                resolvers.push(resolve)
              }),
          },
        }),
      )
      const poller = pollState<{ data: { seen: string[] } }>()({
        data: { seen: [] },
        loads: (load) => ({
          ping: load('svc', 'PING', {
            every: 100,
            done: (o) =>
              o.ok
                ? {
                    data: (d) => {
                      d.seen.push(o.value)
                    },
                  }
                : undefined,
          }),
        }),
      })
      const h = sys.start('p', poller)
      strictEqual(resolvers.length, 1)
      strictEqual(sys.idle(), false)
      strictEqual(manual.afterCalls(), 0)
      // Advancing past `every` while fetch #1 is still in flight must NOT overlap a second fetch.
      manual.advance(250)
      strictEqual(resolvers.length, 1)
      resolvers[0]!('v1')
      await rest()
      strictEqual(sys.idle(), true)
      deepStrictEqual(sys.read(h).data.seen, ['v1'])
      strictEqual(manual.afterCalls(), 1)
      strictEqual(manual.activeCount(), 1)
      // 99ms is too early; 1ms more fires poll #2.
      manual.advance(99)
      strictEqual(resolvers.length, 1)
      manual.advance(1)
      strictEqual(resolvers.length, 2)
      strictEqual(sys.idle(), false)
      // Slow fetch #2 takes 300ms: no poll #3 until 100ms after #2 settles.
      manual.advance(300)
      strictEqual(resolvers.length, 2)
      resolvers[1]!('v2')
      await rest()
      deepStrictEqual(sys.read(h).data.seen, ['v1', 'v2'])
      manual.advance(100)
      strictEqual(resolvers.length, 3)
      sys.stop()
    },
  ],
  [
    'exiting the state or stopping the system cancels pending poll timers cleanly',
    async () => {
      type PollAsks = { PING: { args: {}; answer: number } }
      const pollState = forNet<{ systems: { svc: { events: never; asks: PollAsks } }; surfaces: {}; views: {} }>()
      const manual = manualClock()
      let calls = 0
      const sys = system({ side: 'backend', clock: manual.clock })
      sys.start('svc', pollState<{}, never, PollAsks>()({ answers: { PING: () => ++calls } }))
      const poller = pollState<{ data: { n: number }; states: { on: {}; off: {} } }, { type: 'TO'; on: boolean }>()({
        data: { n: 0 },
        initial: 'on',
        on: { TO: ({ on }) => ({ at: on ? 'on' : 'off' }) },
        states: {
          on: {
            loads: (load) => ({
              ping: load('svc', 'PING', {
                every: 100,
                done: (o) => (o.ok ? { data: { n: o.value } } : undefined),
              }),
            }),
          },
          off: {},
        },
      })
      const h = sys.start('p', poller)
      await rest()
      strictEqual(calls, 1)
      strictEqual(manual.activeCount(), 1)
      sys.send(h, { type: 'TO', on: false })
      strictEqual(manual.activeCount(), 0)
      strictEqual(manual.cancelCalls(), 1)
      manual.advance(500)
      await rest()
      strictEqual(calls, 1)
      // Re-entering starts polling again; stopping the system cancels the pending timer.
      sys.send(h, { type: 'TO', on: true })
      await rest()
      strictEqual(calls, 2)
      strictEqual(manual.activeCount(), 1)
      sys.stop()
      strictEqual(manual.activeCount(), 0)
      manual.advance(500)
      strictEqual(calls, 2)
    },
  ],
  [
    'own-work load with every polls repeatedly and cancels cleanly on exit',
    async () => {
      const manual = manualClock()
      let count = 0
      const argKeys: string[][] = []
      const local = forNet()<{ data: { vals: number[] }; states: { on: {}; off: {} } }, { type: 'LEAVE' }>()({
        data: { vals: [] },
        initial: 'on',
        states: {
          on: {
            on: { LEAVE: () => ({ at: 'off' }) },
            loads: (load) => ({
              tick: load({
                every: 50,
                args: (from) => {
                  argKeys.push(Object.keys(from))
                  return {}
                },
                work: () => ++count,
                done: (o) =>
                  o.ok
                    ? {
                        data: (d) => {
                          d.vals.push(o.value)
                        },
                      }
                    : undefined,
              }),
            }),
          },
          off: {},
        },
      })
      const sys = system({ side: 'window', clock: manual.clock })
      const h = sys.start('w', local)
      await rest()
      deepStrictEqual(sys.read(h).data.vals, [1])
      manual.advance(50)
      await rest()
      deepStrictEqual(sys.read(h).data.vals, [1, 2])
      manual.advance(50)
      await rest()
      deepStrictEqual(sys.read(h).data.vals, [1, 2, 3])
      deepStrictEqual(argKeys, [[], [], []])
      sys.send(h, { type: 'LEAVE' })
      strictEqual(manual.activeCount(), 0)
      manual.advance(200)
      await rest()
      deepStrictEqual(sys.read(h).data.vals, [1, 2, 3])
      sys.stop()
    },
  ],
  [
    'load with from and every cancels pending poll on from change, fetches fresh args, and handles falsy or throwing args on poll',
    async () => {
      type QueryAsks = { GET: { args: { q: string; seq: number }; answer: string } }
      const qState = forNet<{ systems: { svc: { events: never; asks: QueryAsks } }; surfaces: {}; views: {} }>()
      const manual = manualClock()
      const defects: Defect[] = []
      const asked: string[] = []
      let seq = 0
      let mode: 'ok' | 'false' | 'null' | 'undefined' | 'throw' = 'ok'
      const sys = system({ side: 'backend', clock: manual.clock, onDefect: (d) => defects.push(d) })
      sys.start(
        'svc',
        qState<{}, never, QueryAsks>()({
          answers: {
            GET: ({ q, seq: s }) => {
              asked.push(`${q}#${s}`)
              return `${q}#${s}`
            },
          },
        }),
      )
      const h = sys.start(
        'r',
        qState<{ data: { q: string; last: string } }, { type: 'SET'; q: string }>()({
          data: { q: 'a', last: '' },
          on: { SET: ({ q }) => ({ data: { q } }) },
          loads: (load) => ({
            item: load('svc', 'GET', {
              from: ['q'],
              every: 100,
              args: ({ q }) => {
                if (mode === 'throw') throw new Error('bad args on poll')
                if (mode === 'false' || !q) return false
                if (mode === 'null') return null
                if (mode === 'undefined') return undefined
                return { q, seq: ++seq }
              },
              done: (o) => (o.ok ? { data: { last: o.value } } : undefined),
            }),
          }),
        }),
      )
      await rest()
      deepStrictEqual(asked, ['a#1'])
      // Mid-interval from change cancels pending timer and fetches immediately.
      manual.advance(50)
      sys.send(h, { type: 'SET', q: 'b' })
      await rest()
      strictEqual(manual.cancelCalls(), 1)
      deepStrictEqual(asked, ['a#1', 'b#2'])
      // Advancing past original t=100 deadline does not trigger stale poll; t=150 triggers fresh poll of 'b'.
      manual.advance(60)
      await rest()
      deepStrictEqual(asked, ['a#1', 'b#2'])
      manual.advance(40)
      await rest()
      deepStrictEqual(asked, ['a#1', 'b#2', 'b#3'])
      // Changing from to falsy cancels pending timer and stops polling.
      sys.send(h, { type: 'SET', q: '' })
      strictEqual(manual.activeCount(), 0)
      manual.advance(300)
      await rest()
      deepStrictEqual(asked, ['a#1', 'b#2', 'b#3'])
      // Returning false, null, or undefined during a poll tick pauses polling without error until from changes.
      for (const skip of ['false', 'null', 'undefined'] as const) {
        mode = 'ok'
        sys.send(h, { type: 'SET', q: `skip-${skip}` })
        await rest()
        mode = skip
        const countBefore = asked.length
        manual.advance(100)
        await rest()
        strictEqual(manual.activeCount(), 0)
        strictEqual(asked.length, countBefore)
      }
      // Throwing during a poll tick reports exact defect and pauses until from changes.
      mode = 'ok'
      sys.send(h, { type: 'SET', q: 'd' })
      await rest()
      mode = 'throw'
      manual.advance(100)
      await rest()
      strictEqual(manual.activeCount(), 0)
      deepStrictEqual(
        defects.map((d) => ({ message: d.message, ref: d.ref })),
        [{ message: 'r could not say what to ask item for: bad args on poll', ref: 'r' }],
      )
      sys.stop()
    },
  ],
  [
    'load with each and every keeps independent per-key timers, cancels only removed keys, and resets all keys on from change',
    async () => {
      type KeyAsks = { READ: { args: { id: string; rev: number }; answer: string } }
      const kState = forNet<{ systems: { svc: { events: never; asks: KeyAsks } }; surfaces: {}; views: {} }>()
      const manual = manualClock()
      const asked: string[] = []
      const pending = new Map<string, () => void>()
      let onDone = (): void => {}
      const sys = system({
        side: 'backend',
        clock: manual.clock,
        log: (step) => {
          if (step.handled.some((x) => x.kind === 'done')) onDone()
        },
      })
      const settleKey = async (tag: string): Promise<void> => {
        const done = reached(
          new Promise<void>((resolve) => {
            onDone = resolve
          }),
        )
        pending.get(tag)!()
        await done
      }
      sys.start(
        'svc',
        kState<{}, never, KeyAsks>()({
          answers: {
            READ: ({ id, rev }) => {
              const tag = `${id}@${rev}#${asked.length + 1}`
              asked.push(tag)
              return new Promise<string>((resolve) => {
                pending.set(tag, () => resolve(tag))
              })
            },
          },
        }),
      )
      const h = sys.start(
        'm',
        kState<
          { data: { ids: string[]; rev: number; out: Record<string, string> } },
          { type: 'IDS'; ids: string[] } | { type: 'BUMP' }
        >()({
          data: { ids: ['a', 'b'], rev: 0, out: {} },
          on: {
            IDS: ({ ids }) => ({ data: { ids } }),
            BUMP: (_, { data }) => ({ data: { rev: data.rev + 1 } }),
          },
          loads: (load) => ({
            item: load('svc', 'READ', {
              each: 'ids',
              from: ['rev'],
              every: 100,
              args: (id, { rev }) => ({ id, rev }),
              done: (o, { key }) =>
                o.ok
                  ? {
                      data: (d) => {
                        d.out[key] = o.value
                      },
                    }
                  : undefined,
            }),
          }),
        }),
      )
      deepStrictEqual(asked, ['a@0#1', 'b@0#2'])
      // Settle 'a' at t=0 (while 'b' is still in flight), settle 'b' at t=40.
      await settleKey('a@0#1')
      manual.advance(40)
      await settleKey('b@0#2')
      await rest()
      // At t=100 only 'a' polls.
      manual.advance(60)
      deepStrictEqual(asked, ['a@0#1', 'b@0#2', 'a@0#3'])
      await settleKey('a@0#3')
      // Removing 'a' cancels only 'a''s timer; 'b' still polls at t=140.
      const cancelsBefore = manual.cancelCalls()
      sys.send(h, { type: 'IDS', ids: ['b'] })
      strictEqual(manual.cancelCalls(), cancelsBefore + 1)
      strictEqual(manual.activeCount(), 1)
      manual.advance(40)
      deepStrictEqual(asked, ['a@0#1', 'b@0#2', 'a@0#3', 'b@0#4'])
      await settleKey('b@0#4')
      // Bumping rev cancels 'b''s pending timer and fetches immediately with rev=1.
      sys.send(h, { type: 'BUMP' })
      deepStrictEqual(asked, ['a@0#1', 'b@0#2', 'a@0#3', 'b@0#4', 'b@1#5'])
      await settleKey('b@1#5')
      await rest()
      strictEqual(sys.read(h).data.out.b, 'b@1#5')
      sys.stop()
    },
  ],
  [
    'refusal, failure, and throwing done still schedule the next poll, while a done that exits cancels polling',
    async () => {
      type TryAsks = { TRY: { args: {}; refuses: 'busy'; answer: string } }
      const tState = forNet<{ systems: { svc: { events: never; asks: TryAsks } }; surfaces: {}; views: {} }>()
      const manual = manualClock()
      const defects: Defect[] = []
      let attempt = 0
      let throwInDone = false
      const sys = system({ side: 'backend', clock: manual.clock, onDefect: (d) => defects.push(d) })
      sys.start(
        'svc',
        tState<{}, never, TryAsks>()({
          answers: {
            TRY: (_, { refuse }) => {
              attempt++
              if (attempt === 1) throw refuse('busy', 'try later')
              if (attempt === 2) throw new Error('boom')
              return `ok-${attempt}`
            },
          },
        }),
      )
      const h = sys.start(
        'r',
        tState<{ data: { log: string[] }; states: { active: {}; stopped: {} } }, { type: 'STOP' }>()({
          data: { log: [] },
          initial: 'active',
          states: {
            active: {
              on: { STOP: () => ({ at: 'stopped' }) },
              loads: (load) => ({
                probe: load('svc', 'TRY', {
                  every: 50,
                  done: (o, { raise }) => {
                    if (throwInDone) {
                      throwInDone = false
                      throw new Error('done exploded')
                    }
                    const entry = o.ok ? o.value : o.failure.kind
                    if (entry === 'ok-4') raise({ type: 'STOP' })
                    return {
                      data: (d) => {
                        d.log.push(entry)
                      },
                    }
                  },
                }),
              }),
            },
            stopped: {},
          },
        }),
      )
      await rest()
      deepStrictEqual(sys.read(h).data.log, ['busy'])
      manual.advance(50)
      await rest()
      deepStrictEqual(sys.read(h).data.log, ['busy', 'failed'])
      // Throwing inside done reports defect AND still schedules the next poll!
      throwInDone = true
      manual.advance(50)
      await rest()
      strictEqual(defects.length, 1)
      strictEqual(manual.activeCount(), 1)
      // Attempt 4 raises STOP in done -> exits in same step -> NO poll timer scheduled!
      const afterBefore = manual.afterCalls()
      manual.advance(50)
      await rest()
      strictEqual(sys.read(h).at, 'stopped')
      deepStrictEqual(sys.read(h).data.log, ['busy', 'failed', 'ok-4'])
      strictEqual(manual.afterCalls(), afterBefore)
      strictEqual(manual.activeCount(), 0)
      sys.stop()
    },
  ],
  [
    'invalid every fails fast on start, and missing clock, throwing clock.after, throwing cancel, and sync fire are handled cleanly',
    async () => {
      type PingAsks = { PING: { args: {}; answer: string } }
      const pState = forNet<{ systems: { svc: { events: never; asks: PingAsks } }; surfaces: {}; views: {} }>()
      const manual = manualClock()
      const defects: Defect[] = []
      const sys = system({ side: 'backend', clock: manual.clock, onDefect: (d) => defects.push(d) })
      sys.start('svc', pState<{}, never, PingAsks>()({ answers: { PING: () => 'pong' } }))
      const makeBad = (every: unknown) => ({
        def: { loads: (load: Function) => ({ ping: load('svc', 'PING', { every, done: () => {} }) }) },
      })
      for (const bad of [0.5, 0, -5, Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, '100', null, []]) {
        throws(() => sys.start(`bad-${String(bad)}`, makeBad(bad) as never), {
          message: `bad-${String(bad)} loads ping with invalid every ${String(bad)}: must be a finite number >= 1`,
        })
      }
      for (const badMs of [0.5, 0, -1, Number.NaN, Number.POSITIVE_INFINITY, '100']) {
        throws(() => sys.start(`bad-obj-${String(badMs)}`, makeBad({ ms: badMs, first: 'after' }) as never), {
          message: `bad-obj-${String(badMs)} loads ping with invalid every ${String(badMs)}: must be a finite number >= 1`,
        })
      }
      for (const badFirst of ['later', 123, null]) {
        throws(() => sys.start(`bad-first-${String(badFirst)}`, makeBad({ ms: 100, first: badFirst }) as never), {
          message: `bad-first-${String(badFirst)} loads ping with invalid every first ${String(badFirst)}: must be 'immediately' or 'after'`,
        })
      }
      // Nested state invalid `every` includes its path.
      throws(
        () =>
          sys.start('nested', {
            def: {
              initial: 'a',
              states: { a: { initial: 'b', states: { b: makeBad(0).def } } },
            },
          } as never),
        { message: 'nested loads ping at a.b with invalid every 0: must be a finite number >= 1' },
      )
      // `every: 1` and valid object forms at the 1ms floor pass validation.
      const hFloor = sys.start('floor-num', makeBad(1) as never)
      const hFloorObj = sys.start('floor-obj', makeBad({ ms: 1 }) as never)
      const hFloorImm = sys.start('floor-imm', makeBad({ ms: 1, first: 'immediately' }) as never)
      const hFloorAfter = sys.start('floor-after', makeBad({ ms: 1, first: 'after' }) as never)
      await rest()
      sys.stop(hFloor)
      sys.stop(hFloorObj)
      sys.stop(hFloorImm)
      sys.stop(hFloorAfter)
      const afterBeforeNone = manual.afterCalls()
      // `every: undefined` is accepted as non-polling.
      sys.start('none', makeBad(undefined) as never)
      await rest()
      strictEqual(manual.afterCalls(), afterBeforeNone)

      // Missing clock reports exact defect when trying to schedule poll.
      const noClockDefects: Defect[] = []
      const noClock = system({ side: 'backend', name: 'headless', onDefect: (d) => noClockDefects.push(d) })
      noClock.start('svc', pState<{}, never, PingAsks>()({ answers: { PING: () => 'pong' } }))
      noClock.start(
        'm',
        pState<{}>()({
          loads: (load) => ({ ping: load('svc', 'PING', { every: 100, done: () => {} }) }),
        }),
      )
      await rest()
      deepStrictEqual(
        noClockDefects.map((d) => ({ message: d.message, ref: d.ref })),
        [{ message: 'm cannot poll ping: headless was given no clock; pass clock to system()', ref: 'm' }],
      )
      noClock.stop()

      // clock.after throwing reports exact defect with error.
      const afterErr = new Error('after boom')
      manual.failNextAfter(afterErr)
      const h1 = sys.start(
        'm1',
        pState<{}>()({ loads: (load) => ({ ping: load('svc', 'PING', { every: 100, done: () => {} }) }) }),
      )
      await rest()
      strictEqual(defects.length, 1)
      strictEqual(defects[0]!.message, 'm1 could not poll ping: after boom')
      strictEqual(defects[0]!.ref, 'm1')
      strictEqual(defects[0]!.error, afterErr)
      sys.stop(h1)

      // cancel throwing on exit is isolated with exact defect.
      defects.length = 0
      const cancelErr = new Error('cancel boom')
      const h2 = sys.start(
        'm2',
        pState<{ states: { on: {}; off: {} } }, { type: 'OFF' }>()({
          initial: 'on',
          states: {
            on: {
              on: { OFF: () => ({ at: 'off' }) },
              loads: (load) => ({ ping: load('svc', 'PING', { every: 100, done: () => {} }) }),
            },
            off: {},
          },
        }),
      )
      await rest()
      manual.failNextCancel(cancelErr)
      sys.send(h2, { type: 'OFF' })
      strictEqual(defects.length, 1)
      strictEqual(defects[0]!.message, "cancelling m2's poll ping threw: cancel boom")
      strictEqual(defects[0]!.ref, 'm2')
      strictEqual(defects[0]!.error, cancelErr)

      // Synchronous firing inside clock.after queues poll cleanly without double-cancelling on exit.
      defects.length = 0
      let syncCount = 0
      manual.fireNextSync()
      const h3 = sys.start(
        'm3',
        pState<{ states: { on: {}; off: {} } }, { type: 'OFF' }>()({
          initial: 'on',
          states: {
            on: {
              on: { OFF: () => ({ at: 'off' }) },
              loads: (load) => ({
                ping: load('svc', 'PING', {
                  every: 100,
                  done: () => {
                    syncCount++
                    if (syncCount >= 2) return { at: 'off' }
                  },
                }),
              }),
            },
            off: {},
          },
        }),
      )
      await rest()
      strictEqual(syncCount, 2)
      strictEqual(sys.read(h3).at, 'off')
      deepStrictEqual(defects, [])

      // Sync clock.after firing where args returns undefined on the poll tick must NOT overwrite item.live.stop
      // and must NOT call cancel during the poll tick or on later state exit.
      let syncPollArgsCalls = 0
      const cancelsBeforeH4 = manual.cancelCalls()
      manual.fireNextSync()
      const h4 = sys.start(
        'm4',
        pState<{ states: { on: {}; off: {} } }, { type: 'OFF' }>()({
          initial: 'on',
          states: {
            on: {
              on: { OFF: () => ({ at: 'off' }) },
              loads: (load) => ({
                ping: load('svc', 'PING', {
                  every: 100,
                  args: () => (++syncPollArgsCalls === 1 ? {} : undefined),
                  done: () => {},
                }),
              }),
            },
            off: {},
          },
        }),
      )
      await rest()
      strictEqual(syncPollArgsCalls, 2)
      sys.send(h4, { type: 'OFF' })
      strictEqual(manual.cancelCalls(), cancelsBeforeH4)
      deepStrictEqual(defects, [])

      // Sync clock.after firing where args throws on the poll tick keeps live in awaiting, yet must NOT overwrite
      // live.stop or call cancel during the poll tick or on later state exit.
      let syncThrowArgsCalls = 0
      const cancelsBeforeH5 = manual.cancelCalls()
      manual.fireNextSync()
      const h5 = sys.start(
        'm5',
        pState<{ states: { on: {}; off: {} } }, { type: 'OFF' }>()({
          initial: 'on',
          states: {
            on: {
              on: { OFF: () => ({ at: 'off' }) },
              loads: (load) => ({
                ping: load('svc', 'PING', {
                  every: 100,
                  args: () => {
                    if (++syncThrowArgsCalls === 1) return {}
                    throw new Error('sync poll args boom')
                  },
                  done: () => {},
                }),
              }),
            },
            off: {},
          },
        }),
      )
      await rest()
      strictEqual(syncThrowArgsCalls, 2)
      strictEqual(defects.length, 1)
      sys.send(h5, { type: 'OFF' })
      strictEqual(manual.cancelCalls(), cancelsBeforeH5)
      sys.stop()
    },
  ],
  [
    'args throwing on from change during in-flight load or pending poll reports once and cancels any pending poll without double-cancelling',
    async () => {
      type QueryAsks = { GET: { args: { q: string }; answer: string } }
      const qState = forNet<{ systems: { svc: { events: never; asks: QueryAsks } }; surfaces: {}; views: {} }>()
      const manual = manualClock()
      const defects: Defect[] = []
      const pending = new Map<string, () => void>()
      const asked: string[] = []
      let argsCalls = 0
      const sys = system({ side: 'backend', clock: manual.clock, onDefect: (d) => defects.push(d) })
      sys.start(
        'svc',
        qState<{}, never, QueryAsks>()({
          answers: {
            GET: ({ q }) => {
              const tag = `${q}#${asked.length + 1}`
              asked.push(tag)
              return new Promise<string>((resolve) => {
                pending.set(tag, () => resolve(tag))
              })
            },
          },
        }),
      )
      const h = sys.start(
        'r',
        qState<
          { data: { q: string; last: string; note: string }; states: { on: {}; off: {} } },
          { type: 'SET'; q: string } | { type: 'NOTE'; note: string } | { type: 'OFF' }
        >()({
          data: { q: 'a', last: '', note: '' },
          initial: 'on',
          states: {
            on: {
              on: {
                SET: ({ q }) => ({ data: { q } }),
                NOTE: ({ note }) => ({ data: { note } }),
                OFF: () => ({ at: 'off' }),
              },
              loads: (load) => ({
                item: load('svc', 'GET', {
                  from: ['q'],
                  every: 100,
                  args: ({ q }) => {
                    argsCalls++
                    if (q.startsWith('bad')) throw new Error(`bad ${q}`)
                    if (q === 'skip-on-poll' && asked.some((tag) => tag.startsWith('skip-on-poll#'))) return undefined
                    return { q }
                  },
                  done: (o) => (o.ok ? { data: { last: o.value } } : undefined),
                }),
              }),
            },
            off: {},
          },
        }),
      )
      // Case A: read 'a#1' is still in flight; SET q='bad1' throws once, keeps 'a#1' running, and when 'a#1' finishes
      // done is heard and NO poll timer is scheduled for 'bad1'.
      deepStrictEqual(asked, ['a#1'])
      sys.send(h, { type: 'SET', q: 'bad1' })
      strictEqual(defects.length, 1)
      strictEqual(defects[0]!.message, 'r could not say what to ask item for: bad bad1')
      pending.get('a#1')!()
      await rest()
      strictEqual(sys.read(h).data.last, 'a#1')
      strictEqual(manual.activeCount(), 0)
      const callsAfterA = argsCalls
      manual.advance(500)
      sys.send(h, { type: 'NOTE', note: 'unrelated' })
      await rest()
      strictEqual(argsCalls, callsAfterA)
      strictEqual(defects.length, 1)

      // Case B: read 'b#2' settles and arms a poll timer; SET q='bad2' cancels that pending timer once (not again on
      // a second throwing value 'bad3' or on later state exit) and reports once per distinct bad value.
      sys.send(h, { type: 'SET', q: 'b' })
      deepStrictEqual(asked, ['a#1', 'b#2'])
      pending.get('b#2')!()
      await rest()
      strictEqual(manual.activeCount(), 1)
      const cancelsBeforeBad2 = manual.cancelCalls()
      sys.send(h, { type: 'SET', q: 'bad2' })
      strictEqual(manual.activeCount(), 0)
      strictEqual(manual.cancelCalls(), cancelsBeforeBad2 + 1)
      strictEqual(defects.length, 2)
      manual.advance(500)
      await rest()
      strictEqual(defects.length, 2)
      sys.send(h, { type: 'SET', q: 'bad3' })
      strictEqual(manual.cancelCalls(), cancelsBeforeBad2 + 1)
      strictEqual(defects.length, 3)

      // Case C: after a poll tick fires normally and args returns undefined, a subsequent throwing from-change must not
      // call cancel on the already-fired poll timer.
      sys.send(h, { type: 'SET', q: 'skip-on-poll' })
      pending.get('skip-on-poll#3')!()
      await rest()
      strictEqual(manual.activeCount(), 1)
      manual.advance(100)
      await rest()
      strictEqual(manual.activeCount(), 0)
      const cancelsBeforeBad4 = manual.cancelCalls()
      sys.send(h, { type: 'SET', q: 'bad4' })
      strictEqual(manual.cancelCalls(), cancelsBeforeBad4)
      strictEqual(defects.length, 4)

      // Exiting after cancelled/fired poll timers must not call cancel again.
      sys.send(h, { type: 'OFF' })
      strictEqual(manual.cancelCalls(), cancelsBeforeBad4)
      sys.stop()
    },
  ],
  [
    'poll ticks record Handled poll with since in StepLog and stitch causal edges in createInspector, flushing buffered progress first',
    async () => {
      type StreamAsks = {
        PING: { args: {}; answer: string }
        GET: { args: { id: string }; answer: string }
        STREAM: { args: {}; progress: string; answer: void }
      }
      const sState = forNet<{ systems: { svc: { events: never; asks: StreamAsks } }; surfaces: {}; views: {} }>()
      const manual = manualClock(1_000)
      const inspector = createInspector()
      const frames: Array<() => void> = []
      const order: string[] = []
      let emitProgress!: (p: string) => void
      let finishStream!: () => void
      let pings = 0
      let localRuns = 0
      const sys = system({
        side: 'backend',
        clock: manual.clock,
        frame: (run) => {
          frames.push(run)
        },
        ...inspector.hooks('backend'),
      })
      sys.start(
        'svc',
        sState<{}, never, StreamAsks>()({
          answers: {
            PING: () => `p${++pings}`,
            GET: ({ id }) => `got:${id}`,
            STREAM: (_, { progress }) =>
              new Promise<void>((resolve) => {
                emitProgress = progress
                finishStream = resolve
              }),
          },
        }),
      )
      const h = sys.start(
        'p',
        sState<
          { data: { ids: string[]; last: string; local: number; batches: string[][] }; calls: { stream: 'single' } },
          { type: 'STREAM' }
        >()({
          data: { ids: ['k1'], last: '', local: 0, batches: [] },
          calls: ({ single }) => ({
            stream: single('svc', 'STREAM', {
              progress: (updates) => {
                order.push(`progress:${updates.join(',')}`)
                return {
                  data: (d) => {
                    d.batches.push([...updates])
                  },
                }
              },
              done: () => {},
            }),
          }),
          on: {
            STREAM: (_, { call }) => {
              call('stream')
            },
          },
          loads: (load) => ({
            ping: load('svc', 'PING', {
              every: 100,
              args: () => {
                order.push('poll-args')
                return {}
              },
              done: (o) => (o.ok ? { data: { last: o.value } } : undefined),
            }),
            perKey: load('svc', 'GET', {
              each: 'ids',
              every: 200,
              args: (id) => ({ id }),
              done: () => {},
            }),
            local: load({
              every: 300,
              work: () => ++localRuns,
              done: (o) => (o.ok ? { data: { local: o.value } } : undefined),
            }),
          }),
        }),
      )
      await rest()
      order.length = 0
      // Start stream and emit progress that sits buffered on `frame` before the poll timer fires.
      sys.send(h, { type: 'STREAM' })
      emitProgress('u1')
      deepStrictEqual(order, [])
      // Advancing 100ms fires `ping` poll: handOver() MUST flush buffered progress BEFORE the poll step runs.
      manual.advance(100)
      deepStrictEqual(order, ['progress:u1', 'poll-args'])
      finishStream()
      for (const f of frames.splice(0)) f()
      await rest()

      // Advance to trigger `perKey` (at t=200) and `local` own-work poll (at t=300).
      manual.advance(100)
      await rest()
      manual.advance(100)
      await rest()
      strictEqual(sys.read(h).data.local, 2)

      // Check StepLog & Inspector causal stitching for ask poll, keyed each poll, and own-work poll.
      const pingDone1 = inspector.steps.find((s) => s.log.handled.some((x) => x.kind === 'done' && x.name === 'ping'))!
      const pingPoll1 = inspector.steps.find((s) => s.log.handled.some((x) => x.kind === 'poll' && x.name === 'ping'))!
      const progressStep = inspector.steps.find((s) => s.log.handled.some((x) => x.kind === 'progress'))!
      ok(progressStep.log.number < pingPoll1.log.number, 'progress step must precede poll step')
      deepStrictEqual(pingPoll1.log.handled[0], {
        kind: 'poll',
        ref: 'p',
        name: 'ping',
        since: pingDone1.log.number,
      })
      ok(
        pingPoll1.causes.some(
          (c) => c.kind === 'poll' && c.fromStep === pingDone1.log.number && c.toStep === pingPoll1.log.number,
        ),
      )

      const keyDone1 = inspector.steps.find((s) =>
        s.log.handled.some((x) => x.kind === 'done' && x.name === 'perKey' && x.key === 'k1'),
      )!
      const keyPoll1 = inspector.steps.find((s) =>
        s.log.handled.some((x) => x.kind === 'poll' && x.name === 'perKey' && x.key === 'k1'),
      )!
      deepStrictEqual(keyPoll1.log.handled[0], {
        kind: 'poll',
        ref: 'p',
        name: 'perKey',
        key: 'k1',
        since: keyDone1.log.number,
      })

      const localDone1 = inspector.steps.find((s) =>
        s.log.handled.some((x) => x.kind === 'done' && x.name === 'local'),
      )!
      const localPoll1 = inspector.steps.find((s) =>
        s.log.handled.some((x) => x.kind === 'poll' && x.name === 'local'),
      )!
      deepStrictEqual(localPoll1.log.handled, [{ kind: 'poll', ref: 'p', name: 'local', since: localDone1.log.number }])
      // explain() walks cleanly across the own-work poll cycle back to step #1.
      const explanation = inspector.explain('p', { field: 'local' })
      ok(explanation.edges.some((e) => e.kind === 'poll' && e.name === 'local'))
      ok(explanation.text.includes('◀ poll p local'))
      ok(explanation.text.includes(`← backend#${localDone1.log.number} (poll)`))
      sys.stop()
    },
  ],
  [
    'a poll tick preserves seen values so adding sibling keys or unchanged from fields after a poll never triggers a redundant reload',
    async () => {
      type ReadAsks = { READ: { args: { tag: string }; answer: string } }
      const rState = forNet<{ systems: { svc: { events: never; asks: ReadAsks } }; surfaces: {}; views: {} }>()
      const manual = manualClock()
      const asked: string[] = []
      const sys = system({ side: 'backend', clock: manual.clock })
      sys.start(
        'svc',
        rState<{}, never, ReadAsks>()({
          answers: {
            READ: ({ tag }) => {
              asked.push(tag)
              return tag
            },
          },
        }),
      )
      const h = sys.start(
        'm',
        rState<
          { data: { ids: string[]; rev: number; q: string; note: string }; internal: { type: 'RESTORE'; q: string } },
          { type: 'IDS'; ids: string[] } | { type: 'BOUNCE' } | { type: 'NOTE'; note: string }
        >()({
          data: { ids: ['a'], rev: 1, q: 'x', note: '' },
          internal: {
            RESTORE: ({ q }) => ({ data: { q } }),
          },
          on: {
            IDS: ({ ids }) => ({ data: { ids } }),
            // Changes q away and back within one step so `touched` contains 'q' while its settled value stays 'x'.
            BOUNCE: (_, { data, raise }) => {
              raise({ type: 'RESTORE', q: data.q })
              return { data: { q: 'temp' } }
            },
            NOTE: ({ note }) => ({ data: { note } }),
          },
          loads: (load) => ({
            perKey: load('svc', 'READ', {
              each: 'ids',
              from: ['rev'],
              every: 100,
              args: (id, { rev }) => ({ tag: `key:${id}@${rev}` }),
              done: () => {},
            }),
            single: load('svc', 'READ', {
              from: ['q'],
              every: 100,
              args: ({ q }) => ({ tag: `single:${q}` }),
              done: () => {},
            }),
          }),
        }),
      )
      await rest()
      deepStrictEqual(asked, ['key:a@1', 'single:x'])
      // Fire one poll tick for both loads.
      manual.advance(100)
      await rest()
      deepStrictEqual(asked, ['key:a@1', 'single:x', 'key:a@1', 'single:x'])
      // Adding key 'b' re-checks 'a' in settle(): preserving `live.seen` means 'a' is NOT reloaded!
      sys.send(h, { type: 'IDS', ids: ['a', 'b'] })
      await rest()
      deepStrictEqual(asked, ['key:a@1', 'single:x', 'key:a@1', 'single:x', 'key:b@1'])
      // Bouncing 'q' back to 'x' in one step and updating an unrelated field must NOT reload `single`.
      sys.send(h, { type: 'BOUNCE' })
      sys.send(h, { type: 'NOTE', note: 'hello' })
      await rest()
      deepStrictEqual(asked, ['key:a@1', 'single:x', 'key:a@1', 'single:x', 'key:b@1'])
      sys.stop()
    },
  ],
  [
    'stale poll callbacks from a buggy clock or queued behind a leave take no step and do not flush gathered progress',
    async () => {
      type StreamAsks = {
        PING: { args: {}; answer: string }
        STREAM: { args: {}; progress: string; answer: void }
      }
      const sState = forNet<{ systems: { svc: { events: never; asks: StreamAsks } }; surfaces: {}; views: {} }>()
      const manual = manualClock()
      const logs: StepLog[] = []
      let emitProgress!: (p: string) => void
      let finishStream!: () => void
      let pings = 0
      const sys = system({ side: 'backend', clock: manual.clock, log: (s) => logs.push(s) })
      sys.start(
        'svc',
        sState<{}, never, StreamAsks>()({
          answers: {
            PING: () => `p${++pings}`,
            STREAM: (_, { progress }) =>
              new Promise<void>((resolve) => {
                emitProgress = progress
                finishStream = resolve
              }),
          },
        }),
      )
      const h = sys.start(
        'm',
        sState<
          { data: { batches: string[][] }; calls: { stream: 'single' }; states: { on: {}; off: {} } },
          { type: 'OFF' } | { type: 'ON' } | { type: 'STREAM' }
        >()({
          data: { batches: [] },
          initial: 'on',
          calls: ({ single }) => ({
            stream: single('svc', 'STREAM', {
              progress: (updates) => ({
                data: (d) => {
                  d.batches.push([...updates])
                },
              }),
              done: () => {},
            }),
          }),
          on: {
            OFF: () => ({ at: 'off' }),
            ON: () => ({ at: 'on' }),
            STREAM: (_, { call }) => {
              call('stream')
            },
          },
          states: {
            on: {
              loads: (load) => ({ ping: load('svc', 'PING', { every: 100, done: () => {} }) }),
            },
            off: {},
          },
        }),
      )
      await rest()
      // Case A: buggy clock fires cancelled poll callback after state exit -> no step, no early handOver.
      const firstCb = manual.timers[0]!.run
      sys.send(h, { type: 'STREAM' })
      sys.send(h, { type: 'OFF' })
      emitProgress('u1')
      const logsBeforeA = logs.length
      firstCb()
      strictEqual(logs.length, logsBeforeA)
      strictEqual(pings, 1)
      deepStrictEqual(sys.read(h).data.batches, [])
      finishStream()
      await rest()
      deepStrictEqual(sys.read(h).data.batches, [['u1']])

      // Case B: subscriber queues OFF and then fires poll callback during flush -> stale queued poll takes no step.
      sys.send(h, { type: 'ON' })
      await rest()
      strictEqual(pings, 2)
      const secondCb = manual.timers[1]!.run
      const trig = sys.start(
        't',
        forNet()<{ data: { n: number } }, { type: 'GO' }>()({
          data: { n: 0 },
          on: { GO: (_, { data }) => ({ data: { n: data.n + 1 } }) },
        }),
      )
      let ran = false
      const unsub = sys.subscribe(() => {
        if (ran) return
        ran = true
        sys.send(h, { type: 'OFF' })
        secondCb()
      })
      const logsBeforeB = logs.length
      sys.send(trig, { type: 'GO' })
      unsub()
      await rest()
      strictEqual(sys.read(h).at, 'off')
      strictEqual(pings, 2)
      strictEqual(logs.length, logsBeforeB + 2)
      sys.stop()
    },
  ],
  [
    'a poll timer firing while stepping behind a SET whose from change makes args throw runs args once, reports one defect, and takes no poll step',
    async () => {
      type QueryAsks = { GET: { args: { q: string }; answer: string } }
      const qState = forNet<{ systems: { svc: { events: never; asks: QueryAsks } }; surfaces: {}; views: {} }>()
      const manual = manualClock()
      const defects: Defect[] = []
      const logs: StepLog[] = []
      let argsCalls = 0
      const sys = system({
        side: 'backend',
        clock: manual.clock,
        log: (s) => logs.push(s),
        onDefect: (d) => defects.push(d),
      })
      sys.start(
        'svc',
        qState<{}, never, QueryAsks>()({
          answers: { GET: ({ q }) => q },
        }),
      )
      const h = sys.start(
        'r',
        qState<{ data: { q: string; last: string } }, { type: 'SET'; q: string }>()({
          data: { q: 'ok', last: '' },
          on: { SET: ({ q }) => ({ data: { q } }) },
          loads: (load) => ({
            item: load('svc', 'GET', {
              from: ['q'],
              every: 100,
              args: ({ q }) => {
                argsCalls++
                if (q === 'bad') throw new Error('bad q')
                return { q }
              },
              done: (o) => (o.ok ? { data: { last: o.value } } : undefined),
            }),
          }),
        }),
      )
      await rest()
      strictEqual(sys.read(h).data.last, 'ok')
      strictEqual(manual.activeCount(), 1)
      const pollCb = manual.timers[0]!.run

      const trig = sys.start(
        't',
        forNet()<{ data: { n: number } }, { type: 'GO' }>()({
          data: { n: 0 },
          on: {
            GO: (_, { data }) => {
              // While `stepping` is true, queue SET (whose from-change will make args throw) and fire the poll timer behind it.
              sys.send(h, { type: 'SET', q: 'bad' })
              pollCb()
              return { data: { n: data.n + 1 } }
            },
          },
        }),
      )
      const argsCallsBefore = argsCalls
      const logsBefore = logs.length
      sys.send(trig, { type: 'GO' })
      await rest()
      strictEqual(argsCalls, argsCallsBefore + 1)
      strictEqual(defects.length, 1)
      strictEqual(defects[0]!.message, 'r could not say what to ask item for: bad q')
      strictEqual(
        logs.some((s) => s.handled.some((x) => x.kind === 'poll')),
        false,
      )
      strictEqual(logs.length, logsBefore + 2)
      sys.stop()
    },
  ],
  [
    'a buggy clock firing a cancelled poll timer after args threw does not re-run args or flush buffered progress',
    async () => {
      type StreamQueryAsks = {
        GET: { args: { q: string }; answer: string }
        STREAM: { args: {}; progress: string; answer: void }
      }
      const sqState = forNet<{ systems: { svc: { events: never; asks: StreamQueryAsks } }; surfaces: {}; views: {} }>()
      const manual = manualClock()
      const defects: Defect[] = []
      const logs: StepLog[] = []
      let emitProgress!: (p: string) => void
      let finishStream!: () => void
      let argsCalls = 0
      let throwOnPollSeen = false
      const sys = system({
        side: 'backend',
        clock: manual.clock,
        log: (s) => logs.push(s),
        onDefect: (d) => defects.push(d),
      })
      sys.start(
        'svc',
        sqState<{}, never, StreamQueryAsks>()({
          answers: {
            GET: ({ q }) => q,
            STREAM: (_, { progress }) =>
              new Promise<void>((resolve) => {
                emitProgress = progress
                finishStream = resolve
              }),
          },
        }),
      )
      const h = sys.start(
        'r',
        sqState<
          { data: { q: string; batches: string[][] }; calls: { stream: 'single' } },
          { type: 'SET'; q: string } | { type: 'STREAM' }
        >()({
          data: { q: 'ok', batches: [] },
          calls: ({ single }) => ({
            stream: single('svc', 'STREAM', {
              progress: (updates) => ({
                data: (d) => {
                  d.batches.push([...updates])
                },
              }),
              done: () => {},
            }),
          }),
          on: {
            SET: ({ q }) => ({ data: { q } }),
            STREAM: (_, { call }) => {
              call('stream')
            },
          },
          loads: (load) => ({
            item: load('svc', 'GET', {
              from: ['q'],
              every: 100,
              args: ({ q }) => {
                argsCalls++
                if (q === 'bad') throw new Error('bad from')
                if (q === 'throw-on-poll') {
                  if (throwOnPollSeen) throw new Error('bad poll')
                  throwOnPollSeen = true
                }
                return { q }
              },
              done: () => {},
            }),
          }),
        }),
      )
      await rest()
      strictEqual(manual.activeCount(), 1)
      const firstCb = manual.timers[0]!.run

      // Case A: args throws on a `from` change, cancelling the poll timer; a buggy clock firing it anyway must not
      // re-run args or flush buffered progress.
      sys.send(h, { type: 'STREAM' })
      sys.send(h, { type: 'SET', q: 'bad' })
      strictEqual(defects.length, 1)
      emitProgress('u1')
      const argsCallsBeforeA = argsCalls
      const logsBeforeA = logs.length
      firstCb()
      strictEqual(argsCalls, argsCallsBeforeA)
      strictEqual(defects.length, 1)
      strictEqual(logs.length, logsBeforeA)
      deepStrictEqual(sys.read(h).data.batches, [])
      finishStream()
      await rest()
      deepStrictEqual(sys.read(h).data.batches, [['u1']])

      // Case B: args throws inside pollLoad on a poll tick; a buggy clock firing that poll callback again must not
      // re-run args or flush buffered progress.
      sys.send(h, { type: 'SET', q: 'throw-on-poll' })
      await rest()
      strictEqual(manual.activeCount(), 1)
      const secondCb = manual.timers[1]!.run
      secondCb()
      strictEqual(defects.length, 2)
      strictEqual(defects[1]!.message, 'r could not say what to ask item for: bad poll')
      sys.send(h, { type: 'STREAM' })
      emitProgress('u2')
      const argsCallsBeforeB = argsCalls
      const logsBeforeB = logs.length
      secondCb()
      strictEqual(argsCalls, argsCallsBeforeB)
      strictEqual(defects.length, 2)
      strictEqual(logs.length, logsBeforeB)
      deepStrictEqual(sys.read(h).data.batches, [['u1']])
      finishStream()
      await rest()
      deepStrictEqual(sys.read(h).data.batches, [['u1'], ['u2']])
      sys.stop()
    },
  ],
  [
    'every with first: after waits ms before the first poll, keeps idle true and inFlight empty, and stitches causal logs',
    async () => {
      type PingAsks = { PING: { args: {}; answer: string } }
      const pState = forNet<{ systems: { svc: { events: never; asks: PingAsks } }; surfaces: {}; views: {} }>()
      const manual = manualClock(1_000)
      const inspector = createInspector()
      const resolvers: Array<(v: string) => void> = []
      let argsCalls = 0
      const sys = system({ side: 'backend', clock: manual.clock, ...inspector.hooks('backend') })
      sys.start(
        'svc',
        pState<{}, never, PingAsks>()({
          answers: {
            PING: () =>
              new Promise<string>((resolve) => {
                resolvers.push(resolve)
              }),
          },
        }),
      )
      const h = sys.start(
        'p',
        pState<{ data: { seen: string[] } }>()({
          data: { seen: [] },
          loads: (load) => ({
            ping: load('svc', 'PING', {
              every: { ms: 100, first: 'after' },
              args: () => {
                argsCalls++
                return {}
              },
              done: (o) =>
                o.ok
                  ? {
                      data: (d) => {
                        d.seen.push(o.value)
                      },
                    }
                  : undefined,
            }),
          }),
        }),
      )
      // On entry and at t=99ms: 0 requests, 0 args calls, idle, and nothing inFlight.
      strictEqual(resolvers.length, 0)
      strictEqual(argsCalls, 0)
      strictEqual(sys.idle(), true)
      deepStrictEqual(inspector.inFlight(), [])
      strictEqual(manual.activeCount(), 1)
      manual.advance(99)
      strictEqual(resolvers.length, 0)
      strictEqual(argsCalls, 0)
      deepStrictEqual(inspector.inFlight(), [])
      // At t=100ms: first poll fires, referencing the entry step in `since`.
      manual.advance(1)
      strictEqual(resolvers.length, 1)
      strictEqual(argsCalls, 1)
      strictEqual(sys.idle(), false)
      const poll1 = inspector.steps.find((s) => s.log.handled.some((x) => x.kind === 'poll' && x.name === 'ping'))!
      const entryStep = inspector.steps.find((s) => Object.hasOwn(s.log.changed, 'p'))!
      deepStrictEqual(poll1.log.handled[0], { kind: 'poll', ref: 'p', name: 'ping', since: entryStep.log.number })
      ok(poll1.causes.some((c) => c.kind === 'poll' && c.fromStep === entryStep.log.number))
      // After #1 settles, poll #2 fires 100ms later.
      resolvers[0]!('v1')
      await rest()
      deepStrictEqual(sys.read(h).data.seen, ['v1'])
      strictEqual(sys.idle(), true)
      manual.advance(99)
      strictEqual(resolvers.length, 1)
      manual.advance(1)
      strictEqual(resolvers.length, 2)
      resolvers[1]!('v2')
      await rest()
      deepStrictEqual(sys.read(h).data.seen, ['v1', 'v2'])
      sys.stop()
    },
  ],
  [
    'every with first: immediately or omitted first fetches immediately just like numeric every',
    async () => {
      type PingAsks = { PING: { args: {}; answer: number } }
      const pState = forNet<{ systems: { svc: { events: never; asks: PingAsks } }; surfaces: {}; views: {} }>()
      const manual = manualClock()
      let calls = 0
      const sys = system({ side: 'backend', clock: manual.clock })
      sys.start('svc', pState<{}, never, PingAsks>()({ answers: { PING: () => ++calls } }))
      const h = sys.start(
        'p',
        pState<{ data: { a: number[]; b: number[] } }>()({
          data: { a: [], b: [] },
          loads: (load) => ({
            imm: load('svc', 'PING', {
              every: { ms: 100, first: 'immediately' },
              done: (o) =>
                o.ok
                  ? {
                      data: (d) => {
                        d.a.push(o.value)
                      },
                    }
                  : undefined,
            }),
            def: load('svc', 'PING', {
              every: { ms: 100 },
              done: (o) =>
                o.ok
                  ? {
                      data: (d) => {
                        d.b.push(o.value)
                      },
                    }
                  : undefined,
            }),
          }),
        }),
      )
      await rest()
      strictEqual(calls, 2)
      deepStrictEqual(sys.read(h).data, { a: [1], b: [2] })
      manual.advance(100)
      await rest()
      strictEqual(calls, 4)
      deepStrictEqual(sys.read(h).data, { a: [1, 3], b: [2, 4] })
      sys.stop()
    },
  ],
  [
    'leaving the state or removing an each key before first: after elapses cancels the timer with zero requests',
    async () => {
      type ReadAsks = { READ: { args: { id: string }; answer: string } }
      const rState = forNet<{ systems: { svc: { events: never; asks: ReadAsks } }; surfaces: {}; views: {} }>()
      const manual = manualClock()
      const asked: string[] = []
      let argsCalls = 0
      let workCalls = 0
      const sys = system({ side: 'backend', clock: manual.clock })
      sys.start(
        'svc',
        rState<{}, never, ReadAsks>()({
          answers: {
            READ: ({ id }) => {
              asked.push(id)
              return id
            },
          },
        }),
      )
      const h = sys.start(
        'p',
        rState<
          { data: { ids: string[] }; states: { on: {}; off: {} } },
          { type: 'OFF' } | { type: 'IDS'; ids: string[] }
        >()({
          data: { ids: ['a', 'b'] },
          initial: 'on',
          states: {
            on: {
              on: {
                OFF: () => ({ at: 'off' }),
                IDS: ({ ids }) => ({ data: { ids } }),
              },
              loads: (load) => ({
                perKey: load('svc', 'READ', {
                  each: 'ids',
                  every: { ms: 100, first: 'after' },
                  args: (id) => {
                    argsCalls++
                    return { id }
                  },
                  done: () => {},
                }),
                local: load({
                  every: { ms: 100, first: 'after' },
                  work: () => ++workCalls,
                  done: () => {},
                }),
              }),
            },
            off: {},
          },
        }),
      )
      strictEqual(manual.activeCount(), 3)
      // Remove key 'a' before first poll fires -> cancels 'a' only.
      manual.advance(50)
      sys.send(h, { type: 'IDS', ids: ['b'] })
      strictEqual(manual.activeCount(), 2)
      // Exit state before t=100 -> cancels remaining timers; 0 requests ever made.
      sys.send(h, { type: 'OFF' })
      strictEqual(manual.activeCount(), 0)
      manual.advance(500)
      await rest()
      deepStrictEqual(asked, [])
      strictEqual(argsCalls, 0)
      strictEqual(workCalls, 0)
      sys.stop()
    },
  ],
  [
    'changing a from field before first: after fires cancels the waiting timer and loads immediately',
    async () => {
      type QueryAsks = { GET: { args: { q: string }; answer: string } }
      const qState = forNet<{ systems: { svc: { events: never; asks: QueryAsks } }; surfaces: {}; views: {} }>()
      const manual = manualClock()
      const asked: string[] = []
      const sys = system({ side: 'backend', clock: manual.clock })
      sys.start(
        'svc',
        qState<{}, never, QueryAsks>()({
          answers: {
            GET: ({ q }) => {
              asked.push(q)
              return q
            },
          },
        }),
      )
      const h = sys.start(
        'r',
        qState<
          { data: { q: string; note: string; last: string } },
          { type: 'SET'; q: string } | { type: 'NOTE'; note: string }
        >()({
          data: { q: 'a', note: '', last: '' },
          on: {
            SET: ({ q }) => ({ data: { q } }),
            NOTE: ({ note }) => ({ data: { note } }),
          },
          loads: (load) => ({
            item: load('svc', 'GET', {
              from: ['q'],
              every: { ms: 100, first: 'after' },
              args: ({ q }) => ({ q }),
              done: (o) => (o.ok ? { data: { last: o.value } } : undefined),
            }),
          }),
        }),
      )
      // Unrelated field change at t=40 leaves waiting timer intact with 0 requests.
      manual.advance(40)
      sys.send(h, { type: 'NOTE', note: 'hi' })
      deepStrictEqual(asked, [])
      strictEqual(manual.cancelCalls(), 0)
      // Watched `from` change at t=50 cancels waiting timer and loads 'b' immediately.
      manual.advance(10)
      sys.send(h, { type: 'SET', q: 'b' })
      await rest()
      strictEqual(manual.cancelCalls(), 1)
      deepStrictEqual(asked, ['b'])
      strictEqual(sys.read(h).data.last, 'b')
      // Original t=100 deadline does not fire; next poll for 'b' fires at t=150 (100ms after settlement).
      manual.advance(60)
      await rest()
      deepStrictEqual(asked, ['b'])
      manual.advance(40)
      await rest()
      deepStrictEqual(asked, ['b', 'b'])
      sys.stop()
    },
  ],
  [
    'progress emitted during an in-flight poll updates state data just like an initial load',
    async () => {
      type StreamAsks = { FETCH: { args: {}; progress: string; answer: string } }
      const sState = forNet<{ systems: { svc: { events: never; asks: StreamAsks } }; surfaces: {}; views: {} }>()
      const manual = manualClock()
      const frames: Array<() => void> = []
      const emit: Array<(p: string) => void> = []
      const done: Array<(v: string) => void> = []
      const sys = system({
        side: 'backend',
        clock: manual.clock,
        frame: (run) => {
          frames.push(run)
        },
      })
      sys.start(
        'svc',
        sState<{}, never, StreamAsks>()({
          answers: {
            FETCH: (_, { progress }) =>
              new Promise<string>((resolve) => {
                emit.push(progress)
                done.push(resolve)
              }),
          },
        }),
      )
      const h = sys.start(
        'p',
        sState<{ data: { chunks: string[]; last: string } }>()({
          data: { chunks: [], last: '' },
          loads: (load) => ({
            feed: load('svc', 'FETCH', {
              every: 100,
              progress: (updates) => ({
                data: (d) => {
                  d.chunks.push(...updates)
                },
              }),
              done: (o) => (o.ok ? { data: { last: o.value } } : undefined),
            }),
          }),
        }),
      )
      emit[0]!('init-1')
      done[0]!('r1')
      for (const f of frames.splice(0)) f()
      await rest()
      deepStrictEqual(sys.read(h).data, { chunks: ['init-1'], last: 'r1' })
      // Trigger poll #2 and stream progress while it is in flight.
      manual.advance(100)
      strictEqual(emit.length, 2)
      emit[1]!('poll-1')
      emit[1]!('poll-2')
      for (const f of frames.splice(0)) f()
      deepStrictEqual(sys.read(h).data, { chunks: ['init-1', 'poll-1', 'poll-2'], last: 'r1' })
      done[1]!('r2')
      await rest()
      deepStrictEqual(sys.read(h).data, { chunks: ['init-1', 'poll-1', 'poll-2'], last: 'r2' })
      sys.stop()
    },
  ],
  [
    'leaving the state while a poll is in flight aborts its signal and ignores late progress and settlement',
    async () => {
      type StreamAsks = { FETCH: { args: {}; progress: string; answer: string } }
      const sState = forNet<{ systems: { svc: { events: never; asks: StreamAsks } }; surfaces: {}; views: {} }>()
      const manual = manualClock()
      const signals: AbortSignal[] = []
      const emit: Array<(p: string) => void> = []
      const done: Array<(v: string) => void> = []
      const sys = system({ side: 'backend', clock: manual.clock })
      sys.start(
        'svc',
        sState<{}, never, StreamAsks>()({
          answers: {
            FETCH: (_, { signal, progress }) =>
              new Promise<string>((resolve) => {
                signals.push(signal)
                emit.push(progress)
                done.push(resolve)
              }),
          },
        }),
      )
      const h = sys.start(
        'p',
        sState<{ data: { seen: string[] }; states: { on: {}; off: {} } }, { type: 'OFF' }>()({
          data: { seen: [] },
          initial: 'on',
          states: {
            on: {
              on: { OFF: () => ({ at: 'off' }) },
              loads: (load) => ({
                feed: load('svc', 'FETCH', {
                  every: 100,
                  progress: (updates) => ({
                    data: (d) => {
                      d.seen.push(...updates)
                    },
                  }),
                  done: (o) =>
                    o.ok
                      ? {
                          data: (d) => {
                            d.seen.push(o.value)
                          },
                        }
                      : undefined,
                }),
              }),
            },
            off: {},
          },
        }),
      )
      done[0]!('v1')
      await rest()
      manual.advance(100)
      strictEqual(signals.length, 2)
      strictEqual(signals[1]!.aborted, false)
      // Leave while poll #2 is in flight -> poll #2's AbortSignal aborts and late progress/settlement are ignored.
      sys.send(h, { type: 'OFF' })
      strictEqual(signals[1]!.aborted, true)
      emit[1]!('late-p')
      done[1]!('late-v2')
      await rest()
      deepStrictEqual(sys.read(h).data.seen, ['v1'])
      strictEqual(manual.activeCount(), 0)
      sys.stop()
    },
  ],
  [
    'changing a from field while a poll is in flight aborts the poll and starts a fresh load',
    async () => {
      type QueryAsks = { GET: { args: { q: string }; answer: string } }
      const qState = forNet<{ systems: { svc: { events: never; asks: QueryAsks } }; surfaces: {}; views: {} }>()
      const manual = manualClock()
      const reqs: Array<{ q: string; signal: AbortSignal; resolve: (v: string) => void }> = []
      const sys = system({ side: 'backend', clock: manual.clock })
      sys.start(
        'svc',
        qState<{}, never, QueryAsks>()({
          answers: {
            GET: ({ q }, { signal }) =>
              new Promise<string>((resolve) => {
                reqs.push({ q, signal, resolve })
              }),
          },
        }),
      )
      const h = sys.start(
        'r',
        qState<{ data: { q: string; seen: string[] } }, { type: 'SET'; q: string }>()({
          data: { q: 'a', seen: [] },
          on: { SET: ({ q }) => ({ data: { q } }) },
          loads: (load) => ({
            item: load('svc', 'GET', {
              from: ['q'],
              every: 100,
              args: ({ q }) => ({ q }),
              done: (o) =>
                o.ok
                  ? {
                      data: (d) => {
                        d.seen.push(o.value)
                      },
                    }
                  : undefined,
            }),
          }),
        }),
      )
      reqs[0]!.resolve('a#1')
      await rest()
      manual.advance(100)
      strictEqual(reqs.length, 2)
      strictEqual(reqs[1]!.q, 'a')
      strictEqual(reqs[1]!.signal.aborted, false)
      // Change `q` while poll #2 is in flight -> poll #2 aborts, fresh load for 'b' starts immediately.
      sys.send(h, { type: 'SET', q: 'b' })
      strictEqual(reqs[1]!.signal.aborted, true)
      strictEqual(reqs.length, 3)
      strictEqual(reqs[2]!.q, 'b')
      // Late settlement of aborted poll #2 is ignored; 'b' settles cleanly.
      reqs[1]!.resolve('a#2-late')
      reqs[2]!.resolve('b#3')
      await rest()
      deepStrictEqual(sys.read(h).data.seen, ['a#1', 'b#3'])
      sys.stop()
    },
  ],
  [
    'each with every removes one key cleanly whether its poll timer is waiting or its poll request is in flight',
    async () => {
      type ReadAsks = { READ: { args: { id: string }; answer: string } }
      const rState = forNet<{ systems: { svc: { events: never; asks: ReadAsks } }; surfaces: {}; views: {} }>()
      const manual = manualClock()
      const reqs: Array<{ id: string; signal: AbortSignal; resolve: (v: string) => void }> = []
      const sys = system({ side: 'backend', clock: manual.clock })
      sys.start(
        'svc',
        rState<{}, never, ReadAsks>()({
          answers: {
            READ: ({ id }, { signal }) =>
              new Promise<string>((resolve) => {
                reqs.push({ id, signal, resolve })
              }),
          },
        }),
      )
      const h = sys.start(
        'm',
        rState<{ data: { ids: string[]; log: string[] } }, { type: 'IDS'; ids: string[] }>()({
          data: { ids: ['a', 'b'], log: [] },
          on: { IDS: ({ ids }) => ({ data: { ids } }) },
          loads: (load) => ({
            item: load('svc', 'READ', {
              each: 'ids',
              every: 100,
              args: (id) => ({ id }),
              done: (o, { key }) =>
                o.ok
                  ? {
                      data: (d) => {
                        d.log.push(`${key}:${o.value}`)
                      },
                    }
                  : undefined,
            }),
          }),
        }),
      )
      // Initial requests for 'a' and 'b' settle -> both now have active poll timers waiting.
      strictEqual(reqs.length, 2)
      reqs[0]!.resolve('a1')
      reqs[1]!.resolve('b1')
      await rest()
      strictEqual(manual.activeCount(), 2)
      // Case 1: remove 'a' while 'a' has an active poll timer waiting -> 'a' never polls again, 'b' keeps polling.
      const cancelsBefore1 = manual.cancelCalls()
      sys.send(h, { type: 'IDS', ids: ['b'] })
      strictEqual(manual.cancelCalls(), cancelsBefore1 + 1)
      strictEqual(manual.activeCount(), 1)
      manual.advance(100)
      strictEqual(reqs.length, 3)
      strictEqual(reqs[2]!.id, 'b')
      reqs[2]!.resolve('b2')
      await rest()
      // Re-add 'a', settle its initial load, and trigger polls for both 'a' and 'b' so both are in flight.
      sys.send(h, { type: 'IDS', ids: ['a', 'b'] })
      strictEqual(reqs.length, 4)
      strictEqual(reqs[3]!.id, 'a')
      reqs[3]!.resolve('a2')
      await rest()
      manual.advance(100)
      strictEqual(reqs.length, 6)
      const inFlightB = reqs[4]!
      const inFlightA = reqs[5]!
      strictEqual(inFlightB.id, 'b')
      strictEqual(inFlightA.id, 'a')
      strictEqual(inFlightA.signal.aborted, false)
      strictEqual(inFlightB.signal.aborted, false)
      // Case 2: remove 'a' while 'a' has an in-flight poll -> 'a' aborts & late resolve ignored; 'b' finishes and keeps polling.
      sys.send(h, { type: 'IDS', ids: ['b'] })
      strictEqual(inFlightA.signal.aborted, true)
      strictEqual(inFlightB.signal.aborted, false)
      inFlightA.resolve('a3-late')
      inFlightB.resolve('b3')
      await rest()
      deepStrictEqual(sys.read(h).data.log, ['a:a1', 'b:b1', 'b:b2', 'a:a2', 'b:b3'])
      strictEqual(manual.activeCount(), 1)
      manual.advance(100)
      strictEqual(reqs.length, 7)
      strictEqual(reqs[6]!.id, 'b')
      reqs[6]!.resolve('b4')
      await rest()
      deepStrictEqual(sys.read(h).data.log, ['a:a1', 'b:b1', 'b:b2', 'a:a2', 'b:b3', 'b:b4'])
      sys.stop()
    },
  ],
  [
    'a load whose args threw while in flight resumes polling when done changes from to a valid value hitting the cycle guard',
    async () => {
      type NumAsks = { GET: { args: { x: number }; answer: number } }
      const nState = forNet<{ systems: { svc: { events: never; asks: NumAsks } }; surfaces: {}; views: {} }>()
      const manual = manualClock()
      const defects: Defect[] = []
      const reqs: { x: number; resolve: (v: number) => void }[] = []
      const sys = system({ side: 'backend', clock: manual.clock, onDefect: (d) => defects.push(d) })
      sys.start(
        'svc',
        nState<{}, never, NumAsks>()({
          answers: {
            GET: ({ x }) =>
              new Promise<number>((resolve) => {
                reqs.push({ x, resolve })
              }),
          },
        }),
      )
      const h = sys.start(
        'r',
        nState<{ data: { x: number; seen: number[] } }, { type: 'SET'; x: number }>()({
          data: { x: 0, seen: [] },
          on: { SET: ({ x }) => ({ data: { x } }) },
          loads: (load) => ({
            item: load('svc', 'GET', {
              from: ['x'],
              every: 100,
              args: ({ x }) => {
                if (x === 1) throw new Error('bad x')
                return { x }
              },
              done: (o, { data }) => {
                if (!o.ok) return
                const seen = [...data.seen, o.value]
                return o.value === 0 ? { data: { x: 2, seen } } : { data: { seen } }
              },
            }),
          }),
        }),
      )
      strictEqual(reqs.length, 1)
      strictEqual(reqs[0]!.x, 0)
      sys.send(h, { type: 'SET', x: 1 })
      strictEqual(defects.length, 1)
      ok(defects[0]!.message.includes('bad x'))
      reqs[0]!.resolve(0)
      await rest()
      strictEqual(defects.length, 2)
      ok(defects[1]!.message.includes('r#item delivered changed a field it is itself asked from'))
      strictEqual(manual.activeCount(), 1)
      manual.advance(100)
      strictEqual(reqs.length, 2)
      strictEqual(reqs[1]!.x, 2)
      reqs[1]!.resolve(2)
      await rest()
      deepStrictEqual(sys.read(h).data.seen, [0, 2])
      strictEqual(manual.activeCount(), 1)
      sys.stop()
    },
  ],
]

/** Polling load racing a `from` change and a state exit under every ordering. */
const makePollingRace =
  (onPoll: () => void, onRepeatedQuery: () => void) =>
  (schedule: Schedule): (() => void) => {
    type RaceAsks = { FETCH: { args: { q: string }; answer: string } }
    const raceState = forNet<{ systems: { svc: { events: never; asks: RaceAsks } }; surfaces: {}; views: {} }>()
    const sys = system({
      side: 'backend',
      ...onSchedule(schedule, 'the backend'),
      log: (step) => {
        if (step.handled.some((h) => h.kind === 'poll')) onPoll()
      },
    })
    sys.start(
      'svc',
      raceState<{}, never, RaceAsks>()({
        answers: {
          FETCH: async ({ q }) => {
            await schedule.work(`fetch ${q}`, null)
            return q
          },
        },
      }),
    )
    let delivered = 0
    let deliveredAtLeave = -1
    let lastQuery: string | undefined
    const h = sys.start(
      'poller',
      raceState<
        { data: { q: string; polls: number; astray: string[] }; states: { on: {}; off: {} } },
        { type: 'SET'; q: string } | { type: 'LEAVE' }
      >()({
        data: { q: 'a', polls: 0, astray: [] },
        initial: 'on',
        states: {
          on: {
            on: {
              SET: ({ q }) => ({ data: { q } }),
              LEAVE: () => ({ at: 'off' }),
            },
            loads: (load) => ({
              item: load('svc', 'FETCH', {
                from: ['q'],
                every: 50,
                args: ({ q }) => ({ q }),
                done: (o, { data }) => {
                  delivered++
                  if (o.ok) {
                    if (lastQuery === o.value) onRepeatedQuery()
                    lastQuery = o.value
                  }
                  const polls = data.polls + 1
                  const astray = !o.ok || o.value === data.q ? data.astray : [...data.astray, o.value]
                  return polls >= 2 ? { at: 'off', data: { polls, astray } } : { data: { polls, astray } }
                },
              }),
            }),
          },
          off: {},
        },
      }),
    )
    schedule.does(
      'the user',
      ['change query', () => sys.send(h, { type: 'SET', q: 'b' })],
      [
        'leave',
        () => {
          sys.send(h, { type: 'LEAVE' })
          deliveredAtLeave = delivered
        },
      ],
    )
    return () => {
      strictEqual(sys.idle(), true)
      strictEqual(sys.read(h).at, 'off')
      deepStrictEqual(sys.read(h).data.astray, [])
      strictEqual(delivered, deliveredAtLeave)
    }
  }

// ── imperative reload(name, key?) on standing loads ──────────────────────────────────────────────────────────────────

type ReloadAsks = { FETCH: { args: { tag: string }; answer: string } }
const reloadState = forNet<{ systems: { svc: { events: never; asks: ReloadAsks } }; surfaces: {}; views: {} }>()

/** Shared async ask fixture for `reload(name, key?)` checks: each ask pauses until `finish(tag)` or aborts. */
const reloadService = () => {
  const did: string[] = []
  const pending = new Map<string, { resolve: (value: string) => void; seq: number }[]>()
  let seq = 0
  const svc = reloadState<{}, never, ReloadAsks>()({
    answers: {
      FETCH: async ({ tag }, { signal }) => {
        const n = ++seq
        const label = `${tag}#${n}`
        did.push(`start ${label}`)
        return new Promise<string>((resolve) => {
          const onAbort = (): void => {
            did.push(`abort ${label}`)
          }
          const list = pending.get(tag) ?? []
          list.push({
            resolve: (value: string) => {
              signal.removeEventListener('abort', onAbort)
              resolve(value)
            },
            seq: n,
          })
          pending.set(tag, list)
          signal.addEventListener('abort', onAbort, { once: true })
        })
      },
    },
  })
  const finish = (tag: string, value?: string): void => {
    const list = pending.get(tag)
    const next = list?.shift()
    if (!next) throw new Error(`no pending FETCH for ${tag}`)
    next.resolve(value ?? `${tag}#${next.seq}`)
  }
  return { svc, did, finish }
}

const reloadChecks: Array<[string, () => void | Promise<void>]> = [
  [
    'reload refreshes a settled single load without changing from fields and logs kind reload',
    async () => {
      const { svc, did, finish } = reloadService()
      const logs: StepLog[] = []
      const sys = system({ side: 'backend', log: (step) => logs.push(step) })
      sys.start('svc', svc)
      const h = sys.start(
        'box',
        reloadState<
          { data: { tag: string; value: string | null }; loads: { status: 'single' } },
          { type: 'REFRESH' }
        >()({
          data: { tag: 'main', value: null },
          on: { REFRESH: (_, { reload }) => void reload('status') },
          loads: (load) => ({
            status: load('svc', 'FETCH', {
              from: ['tag'],
              args: ({ tag }) => ({ tag }),
              done: (o) => (o.ok ? { data: { value: o.value } } : undefined),
            }),
          }),
        }),
      )
      finish('main')
      await rest()
      strictEqual(sys.read(h).data.value, 'main#1')
      strictEqual(sys.idle(), true)

      sys.send(h, { type: 'REFRESH' })
      strictEqual(sys.idle(), false)
      finish('main')
      await rest()
      strictEqual(sys.read(h).data.value, 'main#2')
      strictEqual(sys.idle(), true)
      deepStrictEqual(did, ['start main#1', 'start main#2'])
      ok(
        logs.some((s) =>
          s.handled.some(
            (entry) =>
              entry.kind === 'reload' && entry.ref === 'box' && entry.name === 'status' && entry.key === undefined,
          ),
        ),
      )
      sys.stop()
    },
  ],
  [
    'reload aborts an in-flight single load, ignores its late settlement, and tracks idle accurately',
    async () => {
      const { svc, did, finish } = reloadService()
      const sys = system({ side: 'backend' })
      sys.start('svc', svc)
      const h = sys.start(
        'box',
        reloadState<{ data: { tag: string; values: string[] }; loads: { status: 'single' } }, { type: 'REFRESH' }>()({
          data: { tag: 'main', values: [] },
          on: { REFRESH: (_, { reload }) => void reload('status') },
          loads: (load) => ({
            status: load('svc', 'FETCH', {
              from: ['tag'],
              args: ({ tag }) => ({ tag }),
              done: (o) =>
                o.ok
                  ? {
                      data: (d) => {
                        d.values.push(o.value)
                      },
                    }
                  : undefined,
            }),
          }),
        }),
      )
      strictEqual(sys.idle(), false)
      sys.send(h, { type: 'REFRESH' })
      // Old request (#1) was aborted; settling it later must be ignored.
      finish('main', 'stale#1')
      await turns(2)
      strictEqual(sys.idle(), false)
      deepStrictEqual(sys.read(h).data.values, [])
      finish('main', 'fresh#2')
      await rest()
      strictEqual(sys.idle(), true)
      deepStrictEqual(sys.read(h).data.values, ['fresh#2'])
      deepStrictEqual(did, ['start main#1', 'abort main#1', 'start main#2'])
      sys.stop()
    },
  ],
  [
    'reload stays idle and aborts in-flight work when args returns null, undefined, or false',
    async () => {
      const { svc, did, finish } = reloadService()
      let allow: 'ok' | null | undefined | false = 'ok'
      const sys = system({ side: 'backend' })
      sys.start('svc', svc)
      const h = sys.start(
        'box',
        reloadState<{ data: { value: string | null }; loads: { status: 'single' } }, { type: 'REFRESH' }>()({
          data: { value: null },
          on: { REFRESH: (_, { reload }) => void reload('status') },
          loads: (load) => ({
            status: load('svc', 'FETCH', {
              args: () => (allow === 'ok' ? { tag: 'main' } : allow),
              done: (o) => (o.ok ? { data: { value: o.value } } : undefined),
            }),
          }),
        }),
      )
      for (const empty of [null, undefined, false] as const) {
        allow = empty
        sys.send(h, { type: 'REFRESH' })
      }
      finish('main', 'stale')
      await rest()
      strictEqual(sys.idle(), true)
      strictEqual(sys.read(h).data.value, null)
      deepStrictEqual(did, ['start main#1', 'abort main#1'])
      // Later reload when args returns a value starts a fresh load.
      allow = 'ok'
      sys.send(h, { type: 'REFRESH' })
      finish('main', 'recovered')
      await rest()
      strictEqual(sys.read(h).data.value, 'recovered')
      sys.stop()
    },
  ],
  [
    'reload reports a defect when args throws, cancels a waiting poll timer, and recovers on a later reload',
    async () => {
      const { svc, did, finish } = reloadService()
      const manual = manualClock()
      const defects: Defect[] = []
      let broken = false
      const sys = system({ side: 'backend', clock: manual.clock, onDefect: (d) => defects.push(d) })
      sys.start('svc', svc)
      const h = sys.start(
        'box',
        reloadState<{ data: { value: string | null }; loads: { status: 'single' } }, { type: 'REFRESH' }>()({
          data: { value: null },
          on: { REFRESH: (_, { reload }) => void reload('status') },
          loads: (load) => ({
            status: load('svc', 'FETCH', {
              every: 100,
              args: () => {
                if (broken) throw new Error('args boom')
                return { tag: 'main' }
              },
              done: (o) => (o.ok ? { data: { value: o.value } } : undefined),
            }),
          }),
        }),
      )
      finish('main')
      await rest()
      strictEqual(manual.activeCount(), 1)
      broken = true
      sys.send(h, { type: 'REFRESH' })
      strictEqual(defects.length, 1)
      ok(defects[0]!.message.includes('args boom'))
      strictEqual(manual.activeCount(), 0)
      manual.advance(500)
      await rest()
      deepStrictEqual(did, ['start main#1'])
      // Recover on a later reload once args succeeds again.
      broken = false
      sys.send(h, { type: 'REFRESH' })
      finish('main')
      await rest()
      strictEqual(sys.read(h).data.value, 'main#2')
      strictEqual(manual.activeCount(), 1)
      sys.stop()
    },
  ],
  [
    'reload resets an every poll timer and loads immediately (including every first: after)',
    async () => {
      const { svc, did, finish } = reloadService()
      const manual = manualClock()
      const sys = system({ side: 'backend', clock: manual.clock })
      sys.start('svc', svc)
      const h = sys.start(
        'box',
        reloadState<{ data: { value: string | null }; loads: { status: 'single' } }, { type: 'REFRESH' }>()({
          data: { value: null },
          on: { REFRESH: (_, { reload }) => void reload('status') },
          loads: (load) => ({
            status: load('svc', 'FETCH', {
              every: { ms: 100, first: 'after' },
              args: () => ({ tag: 'poll' }),
              done: (o) => (o.ok ? { data: { value: o.value } } : undefined),
            }),
          }),
        }),
      )
      // Initially waiting on the 100ms `first: 'after'` timer with no request yet.
      deepStrictEqual(did, [])
      strictEqual(manual.activeCount(), 1)
      manual.advance(30)
      sys.send(h, { type: 'REFRESH' })
      // Reload cancelled the waiting timer and asked immediately.
      strictEqual(manual.activeCount(), 0)
      deepStrictEqual(did, ['start poll#1'])
      finish('poll')
      await rest()
      strictEqual(sys.read(h).data.value, 'poll#1')
      // Next poll timer is armed for 100ms after settlement (t=130); old t=100 timer never fires.
      strictEqual(manual.activeCount(), 1)
      manual.advance(80)
      await rest()
      deepStrictEqual(did, ['start poll#1'])
      // Reload again while waiting on the poll timer: cancels old timer and starts #2 immediately.
      sys.send(h, { type: 'REFRESH' })
      strictEqual(manual.activeCount(), 0)
      finish('poll')
      await rest()
      strictEqual(sys.read(h).data.value, 'poll#2')
      // Advancing 99ms does not poll; advancing the 100th ms fires poll #3.
      manual.advance(99)
      await rest()
      deepStrictEqual(did, ['start poll#1', 'start poll#2'])
      manual.advance(1)
      finish('poll')
      await rest()
      strictEqual(sys.read(h).data.value, 'poll#3')
      sys.stop()
    },
  ],
  [
    'reload on an each load refreshes one active key alone, ignores inactive keys, and reloads all active keys when key is omitted',
    async () => {
      const { svc, did, finish } = reloadService()
      const logs: StepLog[] = []
      const sys = system({ side: 'backend', log: (step) => logs.push(step) })
      sys.start('svc', svc)
      const h = sys.start(
        'box',
        reloadState<
          { data: { ids: string[]; values: Record<string, string> }; loads: { item: 'each' } },
          { type: 'RELOAD_ONE'; key: string } | { type: 'RELOAD_ALL' } | { type: 'SET_IDS'; ids: string[] }
        >()({
          data: { ids: ['a', 'b'], values: {} },
          on: {
            RELOAD_ONE: ({ key }, { reload }) => void reload('item', key),
            RELOAD_ALL: (_, { reload }) => void reload('item'),
            SET_IDS: ({ ids }) => ({ data: { ids } }),
          },
          loads: (load) => ({
            item: load('svc', 'FETCH', {
              each: 'ids',
              args: (id) => ({ tag: id }),
              done: (o, { key }) =>
                o.ok
                  ? {
                      data: (d) => {
                        d.values[key] = o.value
                      },
                    }
                  : undefined,
            }),
          }),
        }),
      )
      finish('a')
      finish('b')
      await rest()
      deepStrictEqual(sys.read(h).data.values, { a: 'a#1', b: 'b#2' })

      // Reload single active key `a` — leaves `b` untouched.
      sys.send(h, { type: 'RELOAD_ONE', key: 'a' })
      finish('a')
      await rest()
      deepStrictEqual(sys.read(h).data.values, { a: 'a#3', b: 'b#2' })

      // Reload inactive key `z` — silent no-op.
      sys.send(h, { type: 'RELOAD_ONE', key: 'z' })
      await rest()
      strictEqual(sys.idle(), true)
      deepStrictEqual(did, ['start a#1', 'start b#2', 'start a#3'])

      // Reload without key — reloads every active key (`a` and `b`).
      sys.send(h, { type: 'RELOAD_ALL' })
      finish('a')
      finish('b')
      await rest()
      deepStrictEqual(sys.read(h).data.values, { a: 'a#4', b: 'b#5' })
      ok(logs.some((s) => s.handled.some((e) => e.kind === 'reload' && e.name === 'item' && e.key === 'a')))
      ok(logs.some((s) => s.handled.some((e) => e.kind === 'reload' && e.name === 'item' && e.key === undefined)))

      // Reload without key when collection is empty — silent no-op.
      sys.send(h, { type: 'SET_IDS', ids: [] })
      sys.send(h, { type: 'RELOAD_ALL' })
      await rest()
      strictEqual(sys.idle(), true)
      deepStrictEqual(did, ['start a#1', 'start b#2', 'start a#3', 'start a#4', 'start b#5'])
      sys.stop()
    },
  ],
  [
    'reload is rolled back when the handler throws and is a no-op if the declaring state exits in the same step',
    async () => {
      const { svc, did, finish } = reloadService()
      const defects: Defect[] = []
      const sys = system({ side: 'backend', onDefect: (d) => defects.push(d) })
      sys.start('svc', svc)
      const h = sys.start(
        'box',
        reloadState<
          { states: { on: { loads: { status: 'single' } }; off: {} } },
          { type: 'BOOM' } | { type: 'LEAVE' }
        >()({
          initial: 'on',
          states: {
            on: {
              on: {
                BOOM: (_, { reload }) => {
                  reload('status')
                  throw new Error('handler exploded')
                },
                LEAVE: (_, { reload }) => {
                  reload('status')
                  return { at: 'off' }
                },
              },
              loads: (load) => ({
                status: load('svc', 'FETCH', { args: () => ({ tag: 'on' }), done: () => {} }),
              }),
            },
            off: {},
          },
        }),
      )
      finish('on')
      await rest()
      deepStrictEqual(did, ['start on#1'])

      // Handler throws after calling reload -> rolled back, no second ask.
      sys.send(h, { type: 'BOOM' })
      await rest()
      strictEqual(defects.length, 1)
      deepStrictEqual(did, ['start on#1'])

      // Handler transitions out of `on` after calling reload -> declaring state exited, silent no-op.
      sys.send(h, { type: 'LEAVE' })
      await rest()
      strictEqual(sys.read(h).at, 'off')
      deepStrictEqual(did, ['start on#1'])
      sys.stop()
    },
  ],
  [
    'a child substate can reload an ancestor-declared load even while transitioning to a sibling substate',
    async () => {
      const { svc, did, finish } = reloadService()
      const sys = system({ side: 'backend' })
      sys.start('svc', svc)
      const h = sys.start(
        'box',
        reloadState<
          { data: { value: string | null }; loads: { status: 'single' }; states: { a: {}; b: {} } },
          { type: 'REFRESH' } | { type: 'SWAP_AND_REFRESH' }
        >()({
          data: { value: null },
          initial: 'a',
          loads: (load) => ({
            status: load('svc', 'FETCH', {
              args: () => ({ tag: 'root' }),
              done: (o) => (o.ok ? { data: { value: o.value } } : undefined),
            }),
          }),
          states: {
            a: {
              on: {
                REFRESH: (_, { reload }) => void reload('status'),
                SWAP_AND_REFRESH: (_, { reload }) => {
                  reload('status')
                  return { at: 'b' }
                },
              },
            },
            b: {},
          },
        }),
      )
      finish('root')
      await rest()
      strictEqual(sys.read(h).data.value, 'root#1')

      sys.send(h, { type: 'REFRESH' })
      finish('root')
      await rest()
      strictEqual(sys.read(h).data.value, 'root#2')

      sys.send(h, { type: 'SWAP_AND_REFRESH' })
      strictEqual(sys.read(h).at, 'b')
      finish('root')
      await rest()
      strictEqual(sys.read(h).data.value, 'root#3')
      deepStrictEqual(did, ['start root#1', 'start root#2', 'start root#3'])
      sys.stop()
    },
  ],
  [
    'reload works for own-work loads (single and each), aborting previous signals',
    async () => {
      const events: string[] = []
      const pending = new Map<string, Array<(v: string) => void>>()
      let seq = 0
      const startWork = (tag: string, signal: AbortSignal): Promise<string> => {
        const n = ++seq
        const label = `${tag}#${n}`
        events.push(`work ${label}`)
        return new Promise<string>((resolve) => {
          const list = pending.get(tag) ?? []
          list.push(resolve)
          pending.set(tag, list)
          signal.addEventListener('abort', () => events.push(`abort ${label}`), { once: true })
        })
      }
      const sys = system({ side: 'backend' })
      const h = sys.start(
        'worker',
        reloadState<
          {
            data: { ids: string[]; one: string | null; many: Record<string, string> }
            loads: { one: 'single'; many: 'each' }
          },
          { type: 'RELOAD_ONE' } | { type: 'RELOAD_MANY'; key?: string }
        >()({
          data: { ids: ['x', 'y'], one: null, many: {} },
          on: {
            RELOAD_ONE: (_, { reload }) => void reload('one'),
            RELOAD_MANY: ({ key }, { reload }) => void reload('many', key),
          },
          loads: (load) => ({
            one: load({
              work: (_, { signal }) => startWork('one', signal),
              done: (o) => (o.ok ? { data: { one: o.value } } : undefined),
            }),
            many: load({
              each: 'ids',
              args: (id) => id,
              work: (id, { signal }) => startWork(id, signal),
              done: (o, { key }) =>
                o.ok
                  ? {
                      data: (d) => {
                        d.many[key] = o.value
                      },
                    }
                  : undefined,
            }),
          }),
        }),
      )
      // Reload single while in flight -> aborts #1, starts #4.
      sys.send(h, { type: 'RELOAD_ONE' })
      pending.get('one')!.shift()!('stale')
      pending.get('one')!.shift()!('one-fresh')
      pending.get('x')!.shift()!('x-1')
      pending.get('y')!.shift()!('y-1')
      await rest()
      strictEqual(sys.read(h).data.one, 'one-fresh')
      deepStrictEqual(sys.read(h).data.many, { x: 'x-1', y: 'y-1' })

      // Reload all keys of own-work `each`.
      sys.send(h, { type: 'RELOAD_MANY' })
      pending.get('x')!.shift()!('x-2')
      pending.get('y')!.shift()!('y-2')
      await rest()
      deepStrictEqual(sys.read(h).data.many, { x: 'x-2', y: 'y-2' })
      ok(events.includes('abort one#1'))
      sys.stop()
    },
  ],
  [
    'reload in done allows bounded retries without false-positive cycle defects, and same-step from change + reload asks once',
    async () => {
      const defects: Defect[] = []
      const asked: string[] = []
      let attempts = 0
      const sys = system({ side: 'backend', onDefect: (d) => defects.push(d) })
      sys.start(
        'svc',
        reloadState<{}, never, ReloadAsks>()({
          answers: {
            FETCH: ({ tag }) => {
              asked.push(tag)
              attempts++
              if (tag === 'flaky' && attempts < 3) throw new Error('transient')
              return `${tag}@${attempts}`
            },
          },
        }),
      )
      const h = sys.start(
        'retry',
        reloadState<
          { data: { tag: string; retries: number; value: string | null }; loads: { status: 'single' } },
          { type: 'CHANGE_AND_RELOAD'; tag: string }
        >()({
          data: { tag: 'flaky', retries: 0, value: null },
          on: {
            CHANGE_AND_RELOAD: ({ tag }, { reload }) => {
              reload('status')
              return { data: { tag } }
            },
          },
          loads: (load) => ({
            status: load('svc', 'FETCH', {
              from: ['tag'],
              args: ({ tag }) => ({ tag }),
              done: (o, { data, reload }) => {
                if (!o.ok && data.retries < 3) {
                  reload('status')
                  return { data: { retries: data.retries + 1 } }
                }
                if (o.ok) return { data: { value: o.value } }
              },
            }),
          }),
        }),
      )
      await rest()
      strictEqual(sys.read(h).data.retries, 2)
      strictEqual(sys.read(h).data.value, 'flaky@3')
      deepStrictEqual(defects, [])
      deepStrictEqual(asked, ['flaky', 'flaky', 'flaky'])

      // Same-step `from` change + `reload`: asks ONCE for the new tag (no double-load).
      sys.send(h, { type: 'CHANGE_AND_RELOAD', tag: 'next' })
      await rest()
      strictEqual(sys.read(h).data.value, 'next@4')
      deepStrictEqual(asked, ['flaky', 'flaky', 'flaky', 'next'])
      deepStrictEqual(defects, [])
      sys.stop()
    },
  ],
  [
    'nested shadowed loads are refused on start while sibling states may share a load name with different cardinalities',
    async () => {
      const sys = system({ side: 'backend' })
      sys.start('svc', reloadState<{}, never, ReloadAsks>()({ answers: { FETCH: ({ tag }) => tag } }))
      throws(
        () =>
          sys.start('shadowed', {
            def: {
              initial: 'child',
              loads: (load: Function) => ({
                status: load('svc', 'FETCH', { args: () => ({ tag: 'a' }), done: () => {} }),
              }),
              states: {
                child: {
                  loads: (load: Function) => ({
                    status: load('svc', 'FETCH', { args: () => ({ tag: 'b' }), done: () => {} }),
                  }),
                },
              },
            },
          } as never),
        { message: 'shadowed declares load status again at child, shadowing an enclosing state' },
      )
      // Sibling states may declare the same load name as `'single'` in one and `'each'` in the other.
      const h = sys.start(
        'siblings',
        reloadState<
          {
            data: { ids: string[]; got: string[] }
            states: { one: { loads: { item: 'single' } }; many: { loads: { item: 'each' } } }
          },
          { type: 'GO_MANY' } | { type: 'RELOAD' }
        >()({
          data: { ids: ['p', 'q'], got: [] },
          initial: 'one',
          on: { GO_MANY: () => ({ at: 'many' }) },
          states: {
            one: {
              on: { RELOAD: (_, { reload }) => void reload('item') },
              loads: (load) => ({
                item: load('svc', 'FETCH', {
                  args: () => ({ tag: 'single' }),
                  done: (o) => (o.ok ? { data: (d) => void d.got.push(o.value) } : undefined),
                }),
              }),
            },
            many: {
              on: { RELOAD: (_, { reload }) => void reload('item', 'p') },
              loads: (load) => ({
                item: load('svc', 'FETCH', {
                  each: 'ids',
                  args: (id) => ({ tag: id }),
                  done: (o) => (o.ok ? { data: (d) => void d.got.push(o.value) } : undefined),
                }),
              }),
            },
          },
        }),
      )
      await rest()
      sys.send(h, { type: 'RELOAD' })
      await rest()
      sys.send(h, { type: 'GO_MANY' })
      await rest()
      sys.send(h, { type: 'RELOAD' })
      await rest()
      deepStrictEqual(sys.read(h).data.got, ['single', 'single', 'p', 'q', 'p'])
      sys.stop()
    },
  ],
  [
    'reload from async run after await emits a causal reload edge in createInspector and clears aborted in-flight ops',
    async () => {
      const { svc, finish } = reloadService()
      const inspector = createInspector()
      const sys = system({ side: 'backend', ...inspector.hooks('backend') })
      sys.start('svc', svc)
      let releaseRun!: () => void
      const h = sys.start(
        'box',
        reloadState<{ data: { value: string | null }; loads: { status: 'single' } }>()({
          data: { value: null },
          run: async ({ outside, reload }) => {
            await outside(
              () =>
                new Promise<void>((resolve) => {
                  releaseRun = resolve
                }),
            )
            reload('status')
          },
          failed: () => {},
          loads: (load) => ({
            status: load('svc', 'FETCH', {
              args: () => ({ tag: 'main' }),
              done: (o) => (o.ok ? { data: { value: o.value } } : undefined),
            }),
          }),
        }),
      )
      releaseRun()
      await turns(3)
      finish('main', 'stale')
      finish('main', 'fresh')
      await rest()
      strictEqual(sys.read(h).data.value, 'fresh')
      deepStrictEqual(inspector.inFlight(), [])
      ok(inspector.edges.some((e) => e.kind === 'reload' && e.ref === 'box' && e.name === 'status'))
      ok(inspector.format().includes('reload box status'))
      sys.stop()
    },
  ],
  [
    'a stale reload captured by a child substate does nothing after the child exits even while the ancestor declaring the load stays alive',
    async () => {
      const { svc, did, finish } = reloadService()
      const sys = system({ side: 'backend' })
      sys.start('svc', svc)
      let capturedReload!: (name: 'status') => void
      const h = sys.start(
        'box',
        reloadState<{ loads: { status: 'single' }; states: { a: {}; b: {} } }, { type: 'GO_B' }>()({
          initial: 'a',
          on: { GO_B: () => ({ at: 'b' }) },
          loads: (load) => ({
            status: load('svc', 'FETCH', { args: () => ({ tag: 'root' }), done: () => {} }),
          }),
          states: {
            a: {
              run({ reload }) {
                capturedReload = reload
              },
            },
            b: {},
          },
        }),
      )
      finish('root')
      await rest()
      deepStrictEqual(did, ['start root#1'])

      sys.send(h, { type: 'GO_B' })
      strictEqual(sys.read(h).at, 'b')
      capturedReload('status')
      await rest()
      deepStrictEqual(did, ['start root#1'])
      sys.stop()
    },
  ],
  [
    'reloading an in-flight each key aborts only that key, removing it cleans up, and later match does not spuriously re-fetch reloaded keys',
    async () => {
      const { svc, did, finish } = reloadService()
      const sys = system({ side: 'backend' })
      sys.start('svc', svc)
      const h = sys.start(
        'box',
        reloadState<
          { data: { ids: string[]; values: Record<string, string> }; loads: { item: 'each' } },
          { type: 'RELOAD_ONE'; key: string } | { type: 'RELOAD_ALL' } | { type: 'SET_IDS'; ids: string[] }
        >()({
          data: { ids: ['a', 'b'], values: {} },
          on: {
            RELOAD_ONE: ({ key }, { reload }) => void reload('item', key),
            RELOAD_ALL: (_, { reload }) => void reload('item'),
            SET_IDS: ({ ids }) => ({ data: { ids } }),
          },
          loads: (load) => ({
            item: load('svc', 'FETCH', {
              each: 'ids',
              args: (id) => ({ tag: id }),
              done: (o, { key }) =>
                o.ok
                  ? {
                      data: (d) => {
                        d.values[key] = o.value
                      },
                    }
                  : undefined,
            }),
          }),
        }),
      )
      // Both `a#1` and `b#2` are in flight. Reload `a` alone -> aborts `a#1`, starts `a#3`, leaves `b#2` untouched.
      sys.send(h, { type: 'RELOAD_ONE', key: 'a' })
      deepStrictEqual(did, ['start a#1', 'start b#2', 'abort a#1', 'start a#3'])
      // Removing `a` while reloaded `a#3` is in flight aborts `a#3` and cleans it up; late settlements of `a#1` and `a#3` are ignored while `b#2` settles.
      sys.send(h, { type: 'SET_IDS', ids: ['b'] })
      finish('a', 'stale-a1')
      finish('a', 'stale-a3')
      finish('b', 'b-ok')
      await rest()
      deepStrictEqual(did, ['start a#1', 'start b#2', 'abort a#1', 'start a#3', 'abort a#3'])
      deepStrictEqual(sys.read(h).data.values, { b: 'b-ok' })

      // Re-add `a`, settle, reload all (`b` and `a`), settle, then add `c` -> only `c` fetches (`a` and `b` are NOT re-fetched).
      sys.send(h, { type: 'SET_IDS', ids: ['a', 'b'] })
      finish('a', 'a-1')
      await rest()
      sys.send(h, { type: 'RELOAD_ALL' })
      finish('a', 'a-2')
      finish('b', 'b-2')
      await rest()
      deepStrictEqual(sys.read(h).data.values, { a: 'a-2', b: 'b-2' })
      const beforeAddC = did.length
      sys.send(h, { type: 'SET_IDS', ids: ['a', 'b', 'c'] })
      finish('c', 'c-1')
      await rest()
      deepStrictEqual(did.slice(beforeAddC), ['start c#7'])
      deepStrictEqual(sys.read(h).data.values, { a: 'a-2', b: 'b-2', c: 'c-1' })
      sys.stop()
    },
  ],
  [
    'from-less single-load reload passes {} to args, resolver failures report a defect cleanly, and unknown load names are a no-op',
    async () => {
      const { svc, did, finish } = reloadService()
      const sys = system({ side: 'backend' })
      sys.start('svc', svc)
      const seenArgs: unknown[] = []
      const h = sys.start(
        'box',
        reloadState<
          { data: { extra: number }; loads: { status: 'single' } },
          { type: 'REFRESH' } | { type: 'UNKNOWN' }
        >()({
          data: { extra: 42 },
          on: {
            REFRESH: (_, { reload }) => void reload('status'),
            UNKNOWN: (_, { reload }) => void (reload as (name: string) => void)('nonexistent'),
          },
          loads: (load) => ({
            status: load('svc', 'FETCH', {
              args: (arg) => {
                seenArgs.push(arg)
                return { tag: 'no-from' }
              },
              done: () => {},
            }),
          }),
        }),
      )
      finish('no-from')
      await rest()
      sys.send(h, { type: 'REFRESH' })
      finish('no-from')
      await rest()
      deepStrictEqual(seenArgs, [{}, {}])
      deepStrictEqual(did, ['start no-from#1', 'start no-from#2'])

      // Calling reload for an undeclared load name is a silent no-op.
      sys.send(h, { type: 'UNKNOWN' })
      await rest()
      deepStrictEqual(did, ['start no-from#1', 'start no-from#2'])
      sys.stop()

      // Resolver failure during reload reports a defect and starts no bogus load.
      const defects: Defect[] = []
      const badSys = system({ side: 'backend', onDefect: (d) => defects.push(d) })
      let failResolve = false
      const resolvedState = forNet<{ systems: { svc: { events: never; asks: ReloadAsks } }; surfaces: {}; views: {} }>(
        () => {
          if (failResolve) throw new Error('cannot resolve')
          return ''
        },
      )
      const bad = badSys.start(
        'bad',
        resolvedState<{ loads: { status: 'single' } }, { type: 'REFRESH' }>()({
          on: { REFRESH: (_, { reload }) => void reload('status') },
          loads: (load) => ({
            status: load('svc', 'FETCH', { args: () => ({ tag: 'x' }), done: () => {} }),
          }),
        }),
      )
      strictEqual(defects.length, 1)
      failResolve = true
      badSys.send(bad, { type: 'REFRESH' })
      await rest()
      strictEqual(defects.length, 2)
      ok(defects[1]!.message.includes('cannot resolve'))
      strictEqual(badSys.idle(), true)
      badSys.stop()
    },
  ],
  [
    'same-step reload coalesces across handlers, sees final data/state/each keys, and preserves concurrent stale fields',
    async () => {
      const manual = manualClock()
      const { svc, did, finish } = reloadService()
      const logs: StepLog[] = []
      const sys = system({ side: 'backend', clock: manual.clock, log: (entry) => logs.push(entry) })
      sys.start('svc', svc)
      let statusArgsCalls = 0
      let itemArgsCalls = 0
      let leavingArgsCalls = 0
      const h = sys.start(
        'box',
        reloadState<
          {
            data: { tag: string; other: string; ids: string[]; got: string[]; otherGot: string[] }
            loads: { status: 'single'; side: 'single'; item: 'each' }
            states: { on: { loads: { scoped: 'single' } }; off: {} }
          },
          | { type: 'DOUBLE_VIA_RAISE' }
          | { type: 'B_RELOAD' }
          | { type: 'DOUBLE_INLINE' }
          | { type: 'RELOAD_THEN_SET_TAG'; tag: string }
          | { type: 'SET_TAG'; tag: string }
          | { type: 'SET_OTHER_AND_RELOAD'; other: string }
          | { type: 'RELOAD_THEN_LEAVE' }
          | { type: 'LEAVE' }
          | { type: 'RELOAD_K2_THEN_ADD_K2' }
          | { type: 'ADD_K2' }
          | { type: 'RELOAD_ALL_THEN_ONE'; key: string }
          | { type: 'RELOAD_ONE_THEN_ALL'; key: string }
          | { type: 'ADD_K3_AND_RELOAD_ALL' }
        >()({
          data: { tag: 'v1', other: 'o1', ids: ['k1'], got: [], otherGot: [] },
          initial: 'on',
          on: {
            DOUBLE_VIA_RAISE: (_, { reload, raise }) => {
              reload('status')
              raise({ type: 'B_RELOAD' })
            },
            B_RELOAD: (_, { reload }) => void reload('status'),
            DOUBLE_INLINE: (_, { reload }) => {
              reload('status')
              reload('status')
            },
            RELOAD_THEN_SET_TAG: ({ tag }, { reload, raise }) => {
              reload('status')
              raise({ type: 'SET_TAG', tag })
            },
            SET_TAG: ({ tag }) => ({ data: { tag } }),
            SET_OTHER_AND_RELOAD: ({ other }, { reload }) => {
              reload('status')
              return { data: { other } }
            },
            LEAVE: () => ({ at: 'off' }),
            RELOAD_K2_THEN_ADD_K2: (_, { reload, raise }) => {
              reload('item', 'k2')
              raise({ type: 'ADD_K2' })
            },
            ADD_K2: () => ({ data: { ids: ['k1', 'k2'] } }),
            RELOAD_ALL_THEN_ONE: ({ key }, { reload }) => {
              reload('item')
              reload('item', key)
            },
            RELOAD_ONE_THEN_ALL: ({ key }, { reload }) => {
              reload('item', key)
              reload('item')
            },
            ADD_K3_AND_RELOAD_ALL: (_, { reload }) => {
              reload('item')
              return { data: { ids: ['k1', 'k2', 'k3'] } }
            },
          },
          loads: (load) => ({
            status: load('svc', 'FETCH', {
              from: ['tag'],
              args: ({ tag }) => {
                statusArgsCalls++
                return { tag: `status:${tag}` }
              },
              done: (o) => (o.ok ? { data: (d) => void d.got.push(o.value) } : undefined),
            }),
            side: load('svc', 'FETCH', {
              from: ['other'],
              args: ({ other }) => ({ tag: `side:${other}` }),
              done: (o) => (o.ok ? { data: (d) => void d.otherGot.push(o.value) } : undefined),
            }),
            item: load('svc', 'FETCH', {
              each: 'ids',
              every: { ms: 100, first: 'after' },
              args: (id) => {
                itemArgsCalls++
                return { tag: `item:${id}` }
              },
              done: (o) => (o.ok ? { data: (d) => void d.got.push(o.value) } : undefined),
            }),
          }),
          states: {
            on: {
              on: {
                RELOAD_THEN_LEAVE: (_, { reload, raise }) => {
                  reload('scoped')
                  raise({ type: 'LEAVE' })
                },
              },
              loads: (load) => ({
                scoped: load('svc', 'FETCH', {
                  args: () => {
                    leavingArgsCalls++
                    return { tag: 'scoped' }
                  },
                  done: () => {},
                }),
              }),
            },
            off: {},
          },
        }),
      )
      finish('status:v1')
      finish('side:o1')
      finish('scoped')
      await rest()
      strictEqual(statusArgsCalls, 1)
      strictEqual(leavingArgsCalls, 1)

      // 1a. A: reload('status'); raise(B) + B: reload('status') -> runs args once and fetches once, no phantom cancel.
      did.length = 0
      logs.length = 0
      sys.send(h, { type: 'DOUBLE_VIA_RAISE' })
      finish('status:v1')
      await rest()
      strictEqual(statusArgsCalls, 2)
      deepStrictEqual(did, ['start status:v1#4'])
      ok(!logs.some((s) => s.sent.some((e) => e.kind === 'cancelled')))

      // 1b. Two reload('status') calls in one handler -> runs args once, fetches once, no phantom cancel.
      did.length = 0
      logs.length = 0
      sys.send(h, { type: 'DOUBLE_INLINE' })
      finish('status:v1')
      await rest()
      strictEqual(statusArgsCalls, 3)
      deepStrictEqual(did, ['start status:v1#5'])
      ok(!logs.some((s) => s.sent.some((e) => e.kind === 'cancelled')))

      // 2. reload('status'); raise(SET_TAG 'v2') -> fetches ONCE with 'v2', NEVER with 'v1'.
      did.length = 0
      sys.send(h, { type: 'RELOAD_THEN_SET_TAG', tag: 'v2' })
      finish('status:v2')
      await rest()
      strictEqual(statusArgsCalls, 4)
      deepStrictEqual(did, ['start status:v2#6'])

      // 2b. Data change to `other` + reload('status') in same step preserves `other` in `stale` so `side` also reloads.
      did.length = 0
      sys.send(h, { type: 'SET_OTHER_AND_RELOAD', other: 'o2' })
      finish('status:v2')
      finish('side:o2')
      await rest()
      deepStrictEqual(did, ['start status:v2#7', 'start side:o2#8'])

      // 4. reload('item', 'k2'); raise(ADD_K2) with `every: { first: 'after' }` -> fetches 'k2' immediately once, leaves 'k1' waiting.
      did.length = 0
      sys.send(h, { type: 'RELOAD_K2_THEN_ADD_K2' })
      finish('item:k2')
      await rest()
      strictEqual(itemArgsCalls, 1)
      deepStrictEqual(did, ['start item:k2#9'])

      // 4b. reload('item') followed by reload('item', 'k1') keeps 'all' (reloads both k1 and k2 once each).
      did.length = 0
      sys.send(h, { type: 'RELOAD_ALL_THEN_ONE', key: 'k1' })
      finish('item:k1')
      finish('item:k2')
      await rest()
      strictEqual(itemArgsCalls, 3)
      deepStrictEqual(did, ['start item:k1#10', 'start item:k2#11'])

      // 4c. reload('item', 'k1') followed by reload('item') upgrades to 'all' (reloads both k1 and k2 once each).
      did.length = 0
      sys.send(h, { type: 'RELOAD_ONE_THEN_ALL', key: 'k1' })
      finish('item:k1')
      finish('item:k2')
      await rest()
      strictEqual(itemArgsCalls, 5)
      deepStrictEqual(did, ['start item:k1#12', 'start item:k2#13'])

      // 4d. Adding `k3` while reloading all keys in the same step loads k1, k2, and k3 once each (bypassing first: 'after' for k3).
      did.length = 0
      sys.send(h, { type: 'ADD_K3_AND_RELOAD_ALL' })
      finish('item:k1')
      finish('item:k2')
      finish('item:k3')
      await rest()
      strictEqual(itemArgsCalls, 8)
      deepStrictEqual(did, ['start item:k1#14', 'start item:k2#15', 'start item:k3#16'])

      // 3. reload('scoped'); raise(LEAVE) -> declaring state exits before matchStale(), so args() is never called and no phantom cancel is logged.
      did.length = 0
      logs.length = 0
      sys.send(h, { type: 'RELOAD_THEN_LEAVE' })
      await rest()
      strictEqual(sys.read(h).at, 'off')
      strictEqual(leavingArgsCalls, 1)
      deepStrictEqual(did, [])
      ok(!logs.some((s) => s.sent.some((e) => e.kind === 'cancelled')))
      sys.stop()
    },
  ],
  [
    'reload on a concurrency-capped each load respects FIFO slot limits for queued, active, settled, all-key, in-done, and same-step removed-key reloads',
    async () => {
      const started: string[] = []
      const aborted: string[] = []
      const pending = new Map<string, (v: string) => void>()
      const onStart = new Map<string, () => void>()
      const waitForStart = (tag: string): Promise<void> =>
        started.includes(tag)
          ? Promise.resolve()
          : reached(
              new Promise<void>((resolve) => {
                onStart.set(tag, resolve)
              }),
            )
      let runCount = 0
      const box = forNet()<
        {
          data: { keys: string[]; results: Record<string, string>; retryKey: string | null }
          loads: { items: 'each' }
        },
        | { type: 'RELOAD'; key?: string }
        | { type: 'ARM_RETRY'; key: string }
        | { type: 'RELOAD_AND_REMOVE'; key: string }
      >()({
        data: { keys: ['a', 'b'], results: {}, retryKey: null },
        on: {
          RELOAD: ({ key }, { reload }) => {
            if (key === undefined) reload('items')
            else reload('items', key)
          },
          ARM_RETRY: ({ key }) => ({ data: { retryKey: key } }),
          RELOAD_AND_REMOVE: ({ key }, { data, reload }) => {
            reload('items', key)
            return { data: { keys: data.keys.filter((k) => k !== key) } }
          },
        },
        loads: (load) => ({
          items: load({
            each: 'keys',
            concurrency: 1,
            args: (key) => ({ key }),
            work: ({ key }, { signal }) =>
              new Promise<string>((resolve) => {
                const tag = `${key}#${++runCount}`
                started.push(tag)
                onStart.get(tag)?.()
                signal.addEventListener('abort', () => aborted.push(tag), { once: true })
                pending.set(tag, resolve)
              }),
            done: (o, { key, data, reload }) => {
              if (!o.ok) return
              if (data.retryKey === key) {
                reload('items', key)
                return {
                  data: (d) => {
                    d.retryKey = null
                    d.results[key] = o.value
                  },
                }
              }
              return {
                data: (d) => {
                  d.results[key] = o.value
                },
              }
            },
          }),
        }),
      })
      const sys = system({ side: 'backend' })
      const h = sys.start('box', box)
      // On entry, only 'a' starts; 'b' waits in the concurrency: 1 queue.
      deepStrictEqual(started, ['a#1'])
      // Reloading queued key 'b' splices the old queued task and re-queues fresh 'b' without disturbing active 'a'.
      sys.send(h, { type: 'RELOAD', key: 'b' })
      deepStrictEqual(started, ['a#1'])
      deepStrictEqual(aborted, [])
      // Reloading active key 'a' aborts a#1, queues fresh 'a' behind 'b' FIFO, and drains 'b' immediately.
      sys.send(h, { type: 'RELOAD', key: 'a' })
      deepStrictEqual(aborted, ['a#1'])
      deepStrictEqual(started, ['a#1', 'b#2'])
      // Finishing b#2 drains the queued reloaded 'a' (a#3).
      pending.get('b#2')!('B1')
      await waitForStart('a#3')
      deepStrictEqual(started, ['a#1', 'b#2', 'a#3'])
      deepStrictEqual(sys.read(h).data.results, { b: 'B1' })
      pending.get('a#3')!('A1')
      await rest()
      strictEqual(sys.idle(), true)
      deepStrictEqual(sys.read(h).data.results, { a: 'A1', b: 'B1' })
      // Reloading a settled single key starts only that key; reloading it from `done` re-runs it cleanly.
      sys.send(h, { type: 'ARM_RETRY', key: 'a' })
      sys.send(h, { type: 'RELOAD', key: 'a' })
      deepStrictEqual(started, ['a#1', 'b#2', 'a#3', 'a#4'])
      pending.get('a#4')!('A2')
      await waitForStart('a#5')
      deepStrictEqual(started, ['a#1', 'b#2', 'a#3', 'a#4', 'a#5'])
      pending.get('a#5')!('A3')
      await rest()
      strictEqual(sys.idle(), true)
      deepStrictEqual(sys.read(h).data.results, { a: 'A3', b: 'B1' })
      // Reloading all keys without a key respects concurrency: 1 (FIFO: 'a' starts first, 'b' waits).
      sys.send(h, { type: 'RELOAD' })
      deepStrictEqual(started, ['a#1', 'b#2', 'a#3', 'a#4', 'a#5', 'a#6'])
      // Reloading and removing queued key 'b' in the same step removes it without launching a fresh task.
      sys.send(h, { type: 'RELOAD_AND_REMOVE', key: 'b' })
      pending.get('a#6')!('A4')
      await rest()
      strictEqual(sys.idle(), true)
      deepStrictEqual(started, ['a#1', 'b#2', 'a#3', 'a#4', 'a#5', 'a#6'])
      deepStrictEqual(sys.read(h).data.results, { a: 'A4', b: 'B1' })
      sys.stop()
    },
  ],
  [
    'reloading two distinct keys of one each load and two distinct loads on one state in a single step refreshes every target once',
    async () => {
      const seenItems: string[] = []
      let alphaRuns = 0
      let betaRuns = 0
      const box = forNet()<
        {
          data: { keys: string[]; alpha: number; beta: number; items: Record<string, number> }
          loads: { items: 'each'; alpha: 'single'; beta: 'single' }
        },
        { type: 'RELOAD_TWO_KEYS' } | { type: 'RELOAD_TWO_LOADS' }
      >()({
        data: { keys: ['a', 'b', 'c'], alpha: 0, beta: 0, items: {} },
        on: {
          RELOAD_TWO_KEYS: (_, { reload }) => {
            reload('items', 'a')
            reload('items', 'c')
          },
          RELOAD_TWO_LOADS: (_, { reload }) => {
            reload('alpha')
            reload('beta')
          },
        },
        loads: (load) => ({
          items: load({
            each: 'keys',
            args: (k) => ({ k }),
            work: ({ k }) => {
              seenItems.push(k)
              return seenItems.filter((x) => x === k).length
            },
            done: (o, { key }) =>
              o.ok
                ? {
                    data: (d) => {
                      d.items[key] = o.value
                    },
                  }
                : undefined,
          }),
          alpha: load({
            work: () => ++alphaRuns,
            done: (o) => (o.ok ? { data: { alpha: o.value } } : undefined),
          }),
          beta: load({
            work: () => ++betaRuns,
            done: (o) => (o.ok ? { data: { beta: o.value } } : undefined),
          }),
        }),
      })
      const sys = system({ side: 'backend' })
      const h = sys.start('box', box)
      await rest()
      deepStrictEqual(seenItems, ['a', 'b', 'c'])
      strictEqual(alphaRuns, 1)
      strictEqual(betaRuns, 1)
      // Reloading two distinct keys ('a' and 'c') in one step refreshes both without touching 'b'.
      sys.send(h, { type: 'RELOAD_TWO_KEYS' })
      await rest()
      deepStrictEqual(seenItems, ['a', 'b', 'c', 'a', 'c'])
      deepStrictEqual(sys.read(h).data.items, { a: 2, b: 1, c: 2 })
      // Reloading two distinct loads ('alpha' and 'beta') on one Active state in one step refreshes both.
      sys.send(h, { type: 'RELOAD_TWO_LOADS' })
      await rest()
      strictEqual(alphaRuns, 2)
      strictEqual(betaRuns, 2)
      strictEqual(sys.read(h).data.alpha, 2)
      strictEqual(sys.read(h).data.beta, 2)
      sys.stop()
    },
  ],
  [
    'args throwing during imperative reload while an every load is in flight keeps the in-flight read, stops polling on settle, and recovers on a later reload',
    async () => {
      const manual = manualClock()
      const defects: string[] = []
      const resolvers: Array<(v: string) => void> = []
      let shouldThrow = false
      let calls = 0
      const box = forNet()<{ data: { val: string | null }; loads: { poll: 'single' } }, { type: 'RELOAD' }>()({
        data: { val: null },
        on: { RELOAD: (_, { reload }) => void reload('poll') },
        loads: (load) => ({
          poll: load({
            every: 100,
            args: () => {
              if (shouldThrow) throw new Error('args boom')
              return { n: ++calls }
            },
            work: ({ n }) =>
              new Promise<string>((resolve) => {
                resolvers.push((v) => resolve(`${n}:${v}`))
              }),
            done: (o) => (o.ok ? { data: { val: o.value } } : undefined),
          }),
        }),
      })
      const sys = system({
        side: 'backend',
        clock: manual.clock,
        onDefect: (d) => defects.push(d.message),
      })
      const h = sys.start('box', box)
      strictEqual(resolvers.length, 1)
      strictEqual(manual.activeCount(), 0)
      // Trigger imperative reload while read #1 is in flight and args() throws (cancelPoll is undefined, poll = false).
      shouldThrow = true
      sys.send(h, { type: 'RELOAD' })
      strictEqual(defects.length, 1)
      ok(defects[0]!.includes('args boom'))
      strictEqual(resolvers.length, 1)
      // Read #1 still finishes and delivers its value, and polling does NOT schedule afterwards.
      resolvers[0]!('first')
      await rest()
      strictEqual(sys.read(h).data.val, '1:first')
      strictEqual(manual.activeCount(), 0)
      manual.advance(500)
      strictEqual(resolvers.length, 1)
      // A later reload with valid args recovers and resumes polling after settling.
      shouldThrow = false
      sys.send(h, { type: 'RELOAD' })
      strictEqual(resolvers.length, 2)
      resolvers[1]!('second')
      await rest()
      strictEqual(sys.read(h).data.val, '2:second')
      strictEqual(manual.activeCount(), 1)
      manual.advance(100)
      strictEqual(resolvers.length, 3)
      sys.stop()
    },
  ],
  [
    'reload with invariants enabled skips invariants on a pure reload step and runs them when reloaded done changes data',
    async () => {
      const defects: Array<{ message: string; invariant?: string }> = []
      let checks = 0
      let nextVal = 1
      let resolveNext: ((v: number) => void) | undefined
      const box = forNet()<{ data: { value: number }; loads: { job: 'single' } }, { type: 'RELOAD' }>()({
        data: { value: 0 },
        invariants: {
          nonNegative: ({ data }) => {
            checks++
            return data.value >= 0 || `negative: ${data.value}`
          },
        },
        on: { RELOAD: (_, { reload }) => void reload('job') },
        loads: (load) => ({
          job: load({
            work: () =>
              new Promise<number>((resolve) => {
                resolveNext = resolve
              }),
            done: (o) => (o.ok ? { data: { value: o.value } } : undefined),
          }),
        }),
      })
      const sys = system({
        side: 'backend',
        invariants: true,
        onDefect: (d) => defects.push({ message: d.message, invariant: d.invariant }),
      })
      const h = sys.start('box', box)
      strictEqual(checks, 1)
      resolveNext!(nextVal)
      await rest()
      strictEqual(checks, 2)
      strictEqual(defects.length, 0)
      // Pure reload changes neither data nor state nor pending/armed, so invariants are not re-run on the reload step.
      sys.send(h, { type: 'RELOAD' })
      strictEqual(checks, 2)
      // When the reloaded load settles and updates data to a violating value, invariants run and report a defect.
      nextVal = -5
      resolveNext!(nextVal)
      await rest()
      strictEqual(checks, 3)
      strictEqual(defects.length, 1)
      strictEqual(defects[0]!.invariant, 'nonNegative')
      ok(defects[0]!.message.includes('negative: -5'))
      sys.stop()
    },
  ],
  [
    'reload on a local-work load with frame-batched progress flushes pre-reload progress, discards post-abort progress, and delivers fresh progress and result',
    async () => {
      const frames: Array<() => void> = []
      const flushFrames = (): void => {
        while (frames.length) frames.shift()!()
      }
      let runs = 0
      const controls: Array<{ progress: (u: string) => void; resolve: (v: string) => void }> = []
      const box = forNet()<
        {
          data: { updates: string[]; value: string | null }
          loads: { job: 'single' }
        },
        { type: 'RELOAD' }
      >()({
        data: { updates: [], value: null },
        on: { RELOAD: (_, { reload }) => void reload('job') },
        loads: (load) => ({
          job: load({
            args: () => ({ attempt: ++runs }),
            progress: (batch: readonly string[]) => ({
              data: (d) => {
                d.updates.push(...batch)
              },
            }),
            work: ({ attempt }, { progress }) =>
              new Promise<string>((resolve) => {
                controls.push({ progress: (u) => progress(`${attempt}:${u}`), resolve })
              }),
            done: (o) => (o.ok ? { data: { value: o.value } } : undefined),
          }),
        }),
      })
      const sys = system({ side: 'backend', frame: (run) => void frames.push(run) })
      const h = sys.start('box', box)
      strictEqual(controls.length, 1)
      controls[0]!.progress('before-reload')
      // Sending RELOAD flushes buffered pre-reload progress causally before aborting run #1 and starting run #2.
      sys.send(h, { type: 'RELOAD' })
      strictEqual(controls.length, 2)
      deepStrictEqual(sys.read(h).data.updates, ['1:before-reload'])
      // Late progress from aborted run #1 is discarded; run #2 batches onto the frame and delivers cleanly.
      controls[0]!.progress('after-abort')
      controls[1]!.progress('fresh-1')
      controls[1]!.progress('fresh-2')
      flushFrames()
      deepStrictEqual(sys.read(h).data.updates, ['1:before-reload', '2:fresh-1', '2:fresh-2'])
      controls[0]!.resolve('OLD')
      controls[1]!.resolve('NEW')
      await rest()
      strictEqual(sys.read(h).data.value, 'NEW')
      deepStrictEqual(sys.read(h).data.updates, ['1:before-reload', '2:fresh-1', '2:fresh-2'])
      strictEqual(sys.idle(), true)
      sys.stop()
    },
  ],
  [
    'untyped reload with a stray key on a single load is a no-op, and handler throw or transact commit failure rolls back cleanly',
    async () => {
      let runs = 0
      let delivered = 0
      const signals: AbortSignal[] = []
      let failTransact = false
      let depth = 0
      const defects: string[] = []
      const box = forNet()<
        { data: { n: number }; loads: { status: 'single' } },
        { type: 'STRAY' } | { type: 'THROW' } | { type: 'FAIL_TX' } | { type: 'VALID' }
      >()({
        data: { n: 0 },
        on: {
          STRAY: (_, { reload }) => void (reload as (name: string, key?: string) => void)('status', 'bogus'),
          THROW: (_, { reload }) => {
            reload('status')
            throw new Error('reload handler boom')
          },
          FAIL_TX: (_, { data, reload }) => {
            reload('status')
            return { data: { n: data.n + 1 } }
          },
          VALID: (_, { reload }) => void reload('status'),
        },
        loads: (load) => ({
          status: load({
            work: (_input, { signal }) => {
              signals.push(signal)
              return ++runs
            },
            done: () => {
              delivered++
            },
          }),
        }),
      })
      const sys = system({
        side: 'backend',
        transact: (fn) => {
          depth++
          try {
            const out = fn()
            if (depth === 1 && failTransact) throw new Error('disk full')
            return out
          } finally {
            depth--
          }
        },
        onDefect: (d) => defects.push(d.message),
      })
      const h = sys.start('box', box)
      await rest()
      strictEqual(runs, 1)
      strictEqual(delivered, 1)

      // Untyped JS passing a key to a single load is a no-op (symmetric with cancel/disarm).
      sys.send(h, { type: 'STRAY' })
      await rest()
      strictEqual(runs, 1)

      // Handler throwing after reload() rolls back the queued reload cleanly.
      sys.send(h, { type: 'THROW' })
      await rest()
      strictEqual(runs, 1)
      strictEqual(defects.length, 1)

      // Valid reload still works before a fatal transact commit failure.
      sys.send(h, { type: 'VALID' })
      await rest()
      strictEqual(runs, 2)
      strictEqual(delivered, 2)

      // When outer transact throws on commit, the system stops, aborts any in-flight reloaded work, and never delivers.
      failTransact = true
      sys.send(h, { type: 'FAIL_TX' })
      await rest()
      strictEqual(signals.at(-1)!.aborted, true)
      strictEqual(delivered, 2)
      strictEqual(defects.length, 2)
      sys.stop()
    },
  ],
  [
    'a runaway step discards queued reloads past the limit and leaves no scratch reloads for the next step',
    async () => {
      let runs = 0
      let spins = 0
      const defects: string[] = []
      const box = forNet()<{ data: { n: number }; loads: { status: 'single' } }, { type: 'SPIN' } | { type: 'BUMP' }>()(
        {
          data: { n: 0 },
          on: {
            SPIN: (_, { raise, reload }) => {
              spins++
              if (spins === 10_001) {
                // The 10,001st SPIN (count === 9999) queues a 10,002nd SPIN plus a trailing reload past RUNAWAY (10,000).
                raise({ type: 'SPIN' })
                reload('status')
                return
              }
              raise({ type: 'SPIN' })
            },
            BUMP: (_, { data }) => ({ data: { n: data.n + 1 } }),
          },
          loads: (load) => ({
            status: load({
              work: () => ++runs,
              done: () => {},
            }),
          }),
        },
      )
      const sys = system({ side: 'backend', onDefect: (d) => defects.push(d.message) })
      const h = sys.start('box', box)
      await rest()
      strictEqual(runs, 1)

      sys.send(h, { type: 'SPIN' })
      await rest()
      strictEqual(runs, 1)
      strictEqual(defects.length, 1)
      ok(/halted/i.test(defects[0]!))

      // A subsequent unrelated step on the same state must NOT execute any discarded reload from the halted step.
      sys.send(h, { type: 'BUMP' })
      await rest()
      strictEqual(sys.read(h).data.n, 1)
      strictEqual(runs, 1)
      sys.stop()
    },
  ],
]

const reloadingRace = (schedule: Schedule): (() => void) => {
  const sys = system({ side: 'backend', ...onSchedule(schedule, 'the backend') })
  let version = 0
  sys.start(
    'svc',
    reloadState<{}, never, ReloadAsks>()({
      answers: {
        FETCH: async ({ tag }) => {
          const v = ++version
          await schedule.work(`fetch ${tag}#${v}`, null)
          return `${tag}#${v}`
        },
      },
    }),
  )
  let delivered = 0
  let deliveredAtLeave = -1
  const h = sys.start(
    'box',
    reloadState<
      { data: { latest: string | null }; states: { on: { loads: { status: 'single' } }; off: {} } },
      { type: 'REFRESH' } | { type: 'LEAVE' }
    >()({
      data: { latest: null },
      initial: 'on',
      states: {
        on: {
          on: {
            REFRESH: (_, { reload }) => void reload('status'),
            LEAVE: () => ({ at: 'off' }),
          },
          loads: (load) => ({
            status: load('svc', 'FETCH', {
              args: () => ({ tag: 'v' }),
              done: (o) => {
                delivered++
                return o.ok ? { data: { latest: o.value } } : undefined
              },
            }),
          }),
        },
        off: {},
      },
    }),
  )
  schedule.does(
    'the user',
    ['reload', () => sys.send(h, { type: 'REFRESH' })],
    [
      'leave',
      () => {
        sys.send(h, { type: 'LEAVE' })
        deliveredAtLeave = delivered
      },
    ],
  )
  return () => {
    strictEqual(sys.idle(), true)
    strictEqual(sys.read(h).at, 'off')
    strictEqual(delivered, deliveredAtLeave)
  }
}

await run([...checks, ...staleChecks, ...pollChecks, ...reloadChecks], async (tally) => {
  await tally.every(
    'each open diff ends as its last read says and no read given up is heard, however the reads race the changes',
    () => explore(rereading),
  )
  await tally.every(
    'a read asked again while it and what asks it again are on their way shows the last, and takes a step only for what it awaits',
    () => explore(suggesting),
  )
  await tally.every(
    'a polling load racing from changes and state exit never delivers stale results or polls after exit',
    async () => {
      let pollsSeen = 0
      let repeatedQueries = 0
      const explored = await explore(
        makePollingRace(
          () => {
            pollsSeen++
          },
          () => {
            repeatedQueries++
          },
        ),
      )
      ok(pollsSeen > 0, 'expected at least one poll tick to be explored')
      ok(repeatedQueries > 0, 'expected at least one poll-triggered repeat delivery for an unchanged query')
      return explored
    },
  )
  await tally.every(
    'reload racing in-flight responses and state exit never delivers after exit and leaves the system idle',
    () => explore(reloadingRace),
  )
  await tally.every(
    'the diff shown is of the file selected last, whichever read ends first',
    () => sample(selecting, { seed: 1, runs: 5_000 }),
    'sampled',
  )
})
