// What the kernel does with a change to data. Each check drives a running state and reads what came of it.
//
//   npx vitest run kernel
// This file's own source, as written: what a report's line is counted in. Read the same way in Node and in a window.
import source from './kernel-check.mts?raw'
import { deepStrictEqual, ok, strictEqual, throws } from 'node:assert'
import { rest, run as runChecks, system } from './checks.mts'
import {
  answered,
  Cancelled,
  given,
  forNet,
  type Defect,
  type Each,
  type Handle,
  type StepLog,
  type System,
} from '../src/index.ts'
import { isOwnFrame, OWN_DIR, ownDirOf, said, WROTE_TO_WHAT_WAS_READ } from '../src/kernel.ts'
import { connect } from '../src/testing.ts'

class Repository {
  constructor(public directory: string) {}
}

type Shape = {
  data: {
    titles: Record<string, string>
    messages: Record<string, string[]>
    count: number
    repository: Repository
    kept: { n: number } | null
    list: string[]
  }
  states: {
    list: {}
    thread: { data: { threadId: string } }
  }
}
type Event =
  | { type: 'ADD'; id: string; title: string }
  | { type: 'RENAME'; id: string; title: string }
  | { type: 'NOTHING' }
  | { type: 'OPEN'; id: string }
  | { type: 'CLOSE_AND_COUNT' }
  | { type: 'ADD_A_FIELD' }
  | { type: 'RETURNS_A_VALUE' }
  | { type: 'IS_ASYNC' }
  | { type: 'EDITS_AN_INSTANCE' }
  | { type: 'WRITES_IN_PLACE' }
  | { type: 'KEEP'; item: { n: number } }
  | { type: 'WRITES_THROUGH_A_HELPER' }
  | { type: 'WRITES_FURTHER_IN'; id: string }
  | { type: 'THROWS_ITS_OWN' }
  | { type: 'THROWS_FROM'; stack: string }
  | { type: 'REMOVES_A_FIELD' }
  | { type: 'ONE_BAD_WRITE' }
  | { type: 'GIVES_A_STRAY_FIELD' }
  | { type: 'MOVES_WITH_A_STRAY_FIELD' }
  | { type: 'MOVES_NOWHERE' }
  | { type: 'MOVES_WITHOUT_WHAT_IT_NEEDS' }
  | { type: 'EDITS_AND_MOVES_NOWHERE' }
  | { type: 'WRITES_A_FIELD_IN_PLACE' }
  | { type: 'RETURNS_NULL' }
  | { type: 'KEEPS_A_BARE_OBJECT' }
  | { type: 'GROWS'; by: number }

/** A helper that writes to what it is given, and says so in its type. */
const bump = (item: { n: number }): void => {
  item.n++
}

const state = forNet()
const made = state<Shape, Event>()({
  data: { titles: {}, messages: {}, count: 0, repository: new Repository('/a'), kept: null, list: [] },
  initial: 'list',
  on: {
    ADD: ({ id, title }) => ({
      data: (d) => {
        d.titles[id] = title
        d.messages[id] = []
        d.count++
      },
    }),
    RENAME: ({ id, title }) => ({
      data: (d) => {
        d.titles[id] = title
      },
    }),
    NOTHING: () => ({
      data: (d) => {
        d.count = d.count
      },
    }),
    OPEN: ({ id }) => ({ at: 'thread', data: { threadId: id } }),

    // Each of these is a mistake the kernel has to report and not act on.
    ADD_A_FIELD: () => ({
      data: (d) => {
        ;(d as Record<string, unknown>).extra = 1
      },
    }),
    RETURNS_A_VALUE: () => ({ data: ((d: Shape['data']) => ({ ...d, count: 99 })) as (d: Shape['data']) => void }),
    IS_ASYNC: () => ({
      data: (async (d: Shape['data']) => {
        await null
        d.count = 99
      }) as (d: Shape['data']) => void,
    }),
    EDITS_AN_INSTANCE: () => ({
      data: (d) => {
        d.repository.directory = '/b'
      },
    }),
    // Writes to what the state holds, where it should return a change.
    WRITES_IN_PLACE: (_, { data }) => {
      ;(data.titles as Record<string, string>).written = 'in place'
    },
    KEEP: ({ item }) => ({ data: { kept: item } }),
    // The compiler lets a read-only object be passed where one to write to is expected. Freezing is what stops it.
    WRITES_THROUGH_A_HELPER: (_, { data }) => {
      if (data.kept) bump(data.kept)
    },
    // A list inside what a field holds is typed as it was declared, so this compiles. It is frozen all the same.
    WRITES_FURTHER_IN: ({ id }, { data }) => {
      data.messages[id]?.push('written in place')
    },
    THROWS_ITS_OWN: () => {
      throw new TypeError('not a write at all')
    },
    // An edit that throws what was thrown somewhere with this stack.
    THROWS_FROM: ({ stack }) => ({
      data: () => {
        throw Object.assign(new Error('thrown in an edit'), { stack })
      },
    }),
    REMOVES_A_FIELD: () => ({
      data: (d) => {
        delete (d as Partial<Shape['data']>).count
      },
    }),
    // A good write, then a bad one: neither is made.
    ONE_BAD_WRITE: () => ({
      data: (d) => {
        d.count = 5
        ;(d as Record<string, unknown>).extra = 1
      },
    }),
    // The same mistakes made by giving fields. The types refuse each, which is why they are cast.
    GIVES_A_STRAY_FIELD: () => ({ data: { count: 5, extra: 1 } }) as never,
    MOVES_WITH_A_STRAY_FIELD: () => ({ at: 'thread', data: { threadId: 'a', count: 5, extra: 1 } }) as never,
    MOVES_NOWHERE: () => ({ at: 'board', data: { count: 5 } }) as never,
    MOVES_WITHOUT_WHAT_IT_NEEDS: () => ({ at: 'thread', data: { count: 5 } }) as never,
    EDITS_AND_MOVES_NOWHERE: () =>
      ({
        at: 'board',
        data: (d: Shape['data']) => {
          d.count = 5
        },
      }) as never,
    // A field of the data itself written, not one inside it.
    WRITES_A_FIELD_IN_PLACE: (_, { data }) => {
      ;(data as { count: number }).count = 99
    },
    RETURNS_NULL: () => null as never,
    KEEPS_A_BARE_OBJECT: () => ({ data: { kept: Object.assign(Object.create(null) as { n: number }, { n: 1 }) } }),
    GROWS: ({ by }) => ({
      data: (d) => {
        d.list.push(...Array.from({ length: by }, () => ''))
      },
    }),
  },
  states: {
    list: {},
    thread: {
      data: { threadId: given },
      on: {
        // A move that edits a draft: the draft is the data here, the thread's id included, edited before the move.
        CLOSE_AND_COUNT: () => ({
          at: 'list',
          data: (d) => {
            d.messages[d.threadId]?.push('closed')
            d.count++
          },
        }),
      },
    },
  },
})

const run = (): {
  send(event: Event): void
  data(): Shape['data']
  at(): string
  notices: Array<readonly string[]>
  defects: string[]
  large: string[]
} => {
  const notices: Array<readonly string[]> = []
  const defects: string[] = []
  const large: string[] = []
  const sys = system({
    side: 'backend',
    trace: (line) => {
      if (line.startsWith('DEFECT')) defects.push(line)
      if (line.startsWith('LARGE')) large.push(line)
    },
  })
  const handle = sys.start('s', made)
  sys.subscribe((_, fields) => {
    notices.push(fields.s ?? [])
  })
  return {
    send: (event) => sys.send(handle, event),
    data: () => sys.read(handle).data as Shape['data'],
    at: () => sys.read(handle).at,
    notices,
    defects,
    large,
  }
}

const checks: Array<[string, () => void]> = [
  [
    'a draft edit changes the data and says which fields changed',
    () => {
      const it = run()
      it.send({ type: 'ADD', id: 'a', title: 'A' })
      deepStrictEqual(it.data().titles, { a: 'A' })
      deepStrictEqual(it.notices.at(-1), ['titles', 'messages', 'count'])
    },
  ],
  [
    'what an edit did not touch is the same object afterwards',
    () => {
      const it = run()
      it.send({ type: 'ADD', id: 'a', title: 'A' })
      const messages = it.data().messages
      it.send({ type: 'RENAME', id: 'a', title: 'B' })
      strictEqual(it.data().messages, messages)
      deepStrictEqual(it.notices.at(-1), ['titles'])
    },
  ],
  [
    'an edit that changes nothing tells nobody',
    () => {
      const it = run()
      const before = it.notices.length
      it.send({ type: 'NOTHING' })
      strictEqual(it.notices.length, before)
    },
  ],
  [
    'a move can edit a draft, and the edit sees the data of the state being left',
    () => {
      const it = run()
      it.send({ type: 'ADD', id: 'a', title: 'A' })
      it.send({ type: 'OPEN', id: 'a' })
      strictEqual(it.at(), 'thread')
      it.send({ type: 'CLOSE_AND_COUNT' })
      strictEqual(it.at(), 'list')
      deepStrictEqual(it.data().messages, { a: ['closed'] })
      strictEqual(it.data().count, 2)
      ok(!('threadId' in it.data()))
    },
  ],
  [
    'an edit cannot add a field: it is reported and the field is not there',
    () => {
      const it = run()
      it.send({ type: 'ADD_A_FIELD' })
      ok(!('extra' in it.data()))
      ok(it.defects.some((line) => line.includes('no field extra')))
    },
  ],
  [
    'the report says which line of the handler tried',
    () => {
      const it = run()
      it.send({ type: 'ADD_A_FIELD' })
      // In Node a stack counts the lines of the file as written; in a window, those of the module Vite made of it.
      const line =
        typeof window === 'undefined'
          ? String(source.split('\n').findIndex((each) => each.includes('.extra = 1')) + 1)
          : '\\d+'
      ok(
        new RegExp(`There is no field extra to change \\(kernel-check\\.mts:${line}\\)$`).test(it.defects[0]!),
        it.defects[0],
      )
    },
  ],
  ...(
    [
      [
        'a module served to a window, with a query after its name',
        'at http://localhost:63315/checks/threads.mts?import&t=1700000000000:139:37',
        'threads.mts:139',
      ],
      ['a file as Node names it, in parentheses', 'at Object.handler (/app/packs/threads.ts:12:5)', 'threads.ts:12'],
      ['a file built to JavaScript', 'at handler (file:///app/dist/packs/threads.js:40:9)', 'threads.js:40'],
      [
        'a caller file named types.ts (not skipped as package-internal)',
        'at handler (/app/packs/types.ts:27:3)',
        'types.ts:27',
      ],
      [
        'a caller file named port.ts (not skipped as package-internal)',
        'at handler (/app/packs/port.ts:81:9)',
        'port.ts:81',
      ],
      [
        'a caller file named draft.ts (not skipped as package-internal)',
        'at handler (/app/packs/draft.ts:55:4)',
        'draft.ts:55',
      ],
    ] as const
  ).map(
    ([frame, line, says]) =>
      [
        `the report names the line that threw, in ${frame}`,
        () => {
          const it = run()
          // Frames from this package's own directory come first and are passed over.
          it.send({
            type: 'THROWS_FROM',
            stack: `Error: thrown in an edit\n    at produce (${OWN_DIR}draft.js:88:11)\n    ${line}`,
          })
          ok(it.defects[0]?.endsWith(`thrown in an edit (${says})`), it.defects[0])
        },
      ] as [string, () => void],
  ),
  [
    'ownDirOf and isOwnFrame match only this package directory across engine stack formats',
    () => {
      strictEqual(ownDirOf(undefined), undefined)
      strictEqual(
        ownDirOf('Error\n    at Object.<anonymous> (/Users/me/My App/src/kernel.ts:10:1)'),
        '/Users/me/My App/src/',
      )
      strictEqual(ownDirOf('Error\n    at /repo/src/kernel.ts:10:1'), '/repo/src/')
      strictEqual(ownDirOf('Error\n    at C:\\My App\\src\\kernel.ts:10:1'), 'C:\\My App\\src\\')
      strictEqual(
        ownDirOf('Error\n    at fn (http://localhost:63315/src/kernel.mjs?t=1:10:1)'),
        'http://localhost:63315/src/',
      )
      strictEqual(ownDirOf('fn@http://localhost:63315/src/kernel.js:10:1'), 'http://localhost:63315/src/')
      strictEqual(ownDirOf('/repo/src/kernel.ts:10:1'), '/repo/src/')
      strictEqual(ownDirOf('Error\n    at fn (/repo/src/kernel.tsx:10:1)'), undefined)
      strictEqual(ownDirOf('Error\n    at fn (/repo/src/kernel.kts:10:1)'), undefined)

      strictEqual(isOwnFrame('draft.ts:1:1', ''), false)
      strictEqual(isOwnFrame('    at set (/repo/src/draft.ts:88:11)', '/repo/src/'), true)
      strictEqual(isOwnFrame('    at set (/repo/src/draft.mjs:88:11)', '/repo/src/'), true)
      strictEqual(isOwnFrame('/repo/src/kernel.ts:10:1', '/repo/src/'), true)
      strictEqual(isOwnFrame('xxdraft.ts:1:1', '/a/'), false)
      strictEqual(isOwnFrame('    at set (/repo/src/draft.tsx:88:11)', '/repo/src/'), false)
      strictEqual(isOwnFrame('    at set (/repo/src/draft.kts:88:11)', '/repo/src/'), false)
      strictEqual(isOwnFrame('    at set (/repo/src/sub/draft.ts:88:11)', '/repo/src/'), false)
      strictEqual(isOwnFrame('    at handler (/app/packs/types.ts:12:5)', '/repo/src/'), false)
    },
  ],
  [
    'an edit cannot remove a field',
    () => {
      const it = run()
      it.send({ type: 'REMOVES_A_FIELD' })
      strictEqual(it.data().count, 0)
      ok(it.defects.some((line) => line.includes('The field count cannot be removed')))
    },
  ],
  [
    'an edit is all of it or none: a good write before a bad one is not made',
    () => {
      const it = run()
      const before = it.notices.length
      it.send({ type: 'ONE_BAD_WRITE' })
      strictEqual(it.data().count, 0)
      strictEqual(it.notices.length, before)
      strictEqual(it.defects.length, 1)
    },
  ],
  [
    'fields are all of them or none, as an edit is: a stray one is reported and the others are not taken',
    () => {
      const it = run()
      const before = it.notices.length
      it.send({ type: 'GIVES_A_STRAY_FIELD' })
      strictEqual(it.data().count, 0)
      strictEqual(it.notices.length, before)
      deepStrictEqual(it.defects, ['DEFECT: s has no field extra to change'])
    },
  ],
  [
    'a move is refused before anything is left or entered',
    () => {
      for (const [type, why] of [
        ['MOVES_WITH_A_STRAY_FIELD', 'DEFECT: s will have no field extra at thread'],
        ['MOVES_NOWHERE', 'DEFECT: s has no state board to go to'],
        ['MOVES_WITHOUT_WHAT_IT_NEEDS', 'DEFECT: s cannot enter thread without threadId'],
        ['EDITS_AND_MOVES_NOWHERE', 'DEFECT: s has no state board to go to'],
      ] as const) {
        const it = run()
        const before = it.notices.length
        it.send({ type })
        strictEqual(it.at(), 'list', type)
        strictEqual(it.data().count, 0, type)
        ok(!('threadId' in it.data()), type)
        strictEqual(it.notices.length, before, type)
        deepStrictEqual(it.defects, [why])
      }
    },
  ],
  [
    'an edit that returns a value is reported and changes nothing',
    () => {
      const it = run()
      it.send({ type: 'RETURNS_A_VALUE' })
      strictEqual(it.data().count, 0)
      ok(it.defects.some((line) => line.includes('returns nothing')))
    },
  ],
  [
    'an async edit is reported and changes nothing',
    () => {
      const it = run()
      it.send({ type: 'IS_ASYNC' })
      strictEqual(it.data().count, 0)
      ok(it.defects.some((line) => line.includes('cannot be async')))
    },
  ],
  [
    'what a state holds is frozen all the way down, and what is not plain data is left as it is',
    () => {
      const it = run()
      it.send({ type: 'ADD', id: 'a', title: 'A' })
      ok(Object.isFrozen(it.data()))
      ok(Object.isFrozen(it.data().titles))
      ok(Object.isFrozen(it.data().messages.a))
      strictEqual(Object.isFrozen(it.data().repository), false)
    },
  ],
  [
    'a handler that writes to what the state holds, where it should return a change, changes nothing and is reported',
    () => {
      const it = run()
      const before = it.notices.length
      it.send({ type: 'WRITES_IN_PLACE' })
      deepStrictEqual(it.data().titles, {})
      strictEqual(it.notices.length, before)
      ok(
        it.defects.some((line) => line.includes('threw handling WRITES_IN_PLACE')),
        it.defects.join(' / '),
      )
    },
  ],
  [
    "an object a state is handed is the state's from then on: whoever kept it can no longer write to it",
    () => {
      const it = run()
      const item = { n: 1 }
      it.send({ type: 'KEEP', item })
      strictEqual(it.data().kept, item)
      throws(() => {
        item.n = 2
      }, TypeError)
      strictEqual(it.data().kept!.n, 1)
    },
  ],
  [
    'an object handed to a change that is refused is still its giver’s, whether the change is data or an edit to a draft',
    () => {
      type Held = { o: unknown }
      const refusing = forNet()<{ data: Held; states: { idle: {}; q: { states: { x: {} } } } }, { type: 'GO' }>()
      for (const target of ['nowhere', 'q'] as const) {
        for (const kind of ['data', 'edit'] as const) {
          const handed = { v: 1 }
          const made = refusing({
            data: { o: null },
            initial: 'idle',
            on: {
              GO: () => ({
                at: target as 'q',
                data: kind === 'data' ? { o: handed } : (draft: Held) => void (draft.o = handed),
              }),
            },
            states: {
              idle: {},
              q: {
                initial: () => {
                  throw new Error('q takes no one')
                },
                states: { x: {} },
              },
            },
          })
          const defects: Defect[] = []
          using sys = system({ side: 'backend', onDefect: (defect) => defects.push(defect) })
          const h = sys.start('s', made)
          sys.send(h, { type: 'GO' })
          strictEqual(sys.read(h).at, 'idle', `${target} ${kind}`)
          strictEqual(defects.length, 1, `${target} ${kind}`)
          ok(!Object.isFrozen(handed), `${target} ${kind}: what was handed is not frozen`)
          handed.v = 2
          strictEqual(handed.v, 2)
        }
      }
    },
  ],
  [
    'an object an edit to a draft hands a state is the state’s once the change is made',
    () => {
      type Held = { o: unknown }
      const handed = { v: 1 }
      const made = forNet()<{ data: Held }, { type: 'GO' }>()({
        data: { o: null },
        on: { GO: () => ({ data: (draft: Held) => void (draft.o = handed) }) },
      })
      using sys = system({ side: 'backend' })
      const h = sys.start('s', made)
      sys.send(h, { type: 'GO' })
      strictEqual(sys.read(h).data.o, handed)
      throws(() => {
        handed.v = 2
      }, TypeError)
    },
  ],
  [
    'a write the compiler cannot see, through a helper that takes what it is given as writable, still changes nothing',
    () => {
      const it = run()
      it.send({ type: 'KEEP', item: { n: 1 } })
      it.send({ type: 'WRITES_THROUGH_A_HELPER' })
      strictEqual(it.data().kept!.n, 1)
      ok(
        it.defects.some((line) => line.includes('threw handling WRITES_THROUGH_A_HELPER')),
        it.defects.join(' / '),
      )
    },
  ],
  [
    'a write to what was read is reported with what happened and what to write, from a handler or a helper',
    () => {
      const it = run()
      it.send({ type: 'ADD', id: 'a', title: 'A' })
      it.send({ type: 'KEEP', item: { n: 1 } })
      for (const type of ['WRITES_IN_PLACE', 'WRITES_THROUGH_A_HELPER'] as const) it.send({ type })
      it.send({ type: 'WRITES_FURTHER_IN', id: 'a' })
      deepStrictEqual(it.data().messages.a, [])
      for (const type of ['WRITES_IN_PLACE', 'WRITES_THROUGH_A_HELPER', 'WRITES_FURTHER_IN']) {
        const line = it.defects.find((defect) => defect.includes(`threw handling ${type}`))
        // What it says is where data is written instead, in words of its own.
        ok(
          line?.includes(WROTE_TO_WHAT_WAS_READ) && line.includes('Data is not written where it is read'),
          `${type}: ${line}`,
        )
      }
    },
  ],
  [
    'an error that is not such a write is reported as it was thrown',
    () => {
      const it = run()
      it.send({ type: 'THROWS_ITS_OWN' })
      const line = it.defects.find((defect) => defect.includes('threw handling THROWS_ITS_OWN'))
      ok(line?.endsWith('not a write at all'), line)
    },
  ],
  [
    'every kind of write to something frozen is one the kernel knows for a write',
    () => {
      const writes: Array<[string, (held: { n: number; list: number[]; byId: Record<string, number> }) => void]> = [
        [
          'a field assigned',
          (held) => {
            held.n = 2
          },
        ],
        [
          'a key added',
          (held) => {
            held.byId.b = 2
          },
        ],
        [
          'a key removed',
          (held) => {
            delete held.byId.a
          },
        ],
        [
          'an item assigned',
          (held) => {
            held.list[0] = 9
          },
        ],
        [
          'push',
          (held) => {
            held.list.push(4)
          },
        ],
        [
          'unshift',
          (held) => {
            held.list.unshift(0)
          },
        ],
        [
          'pop',
          (held) => {
            held.list.pop()
          },
        ],
        [
          'shift',
          (held) => {
            held.list.shift()
          },
        ],
        [
          'splice',
          (held) => {
            held.list.splice(0, 1)
          },
        ],
        [
          'sort',
          (held) => {
            held.list.sort((a, b) => b - a)
          },
        ],
        [
          'reverse',
          (held) => {
            held.list.reverse()
          },
        ],
        [
          'fill',
          (held) => {
            held.list.fill(0)
          },
        ],
        [
          'a length set',
          (held) => {
            held.list.length = 0
          },
        ],
      ]
      for (const [name, write] of writes) {
        const held = {
          n: 1,
          list: Object.freeze([1, 2, 3]) as number[],
          byId: Object.freeze({ a: 1 }) as Record<string, number>,
        }
        Object.freeze(held)
        let thrown: unknown
        try {
          write(held)
        } catch (error) {
          thrown = error
        }
        ok(thrown instanceof TypeError, `${name} did not throw`)
        ok(
          said(thrown).endsWith(WROTE_TO_WHAT_WAS_READ) &&
            said(thrown).includes('Data is not written where it is read'),
          `${name}: ${(thrown as Error).message}`,
        )
      }
    },
  ],
  [
    'after a change, what a state holds is frozen at its top too: a handler that assigns a field of it changes nothing',
    () => {
      const it = run()
      it.send({ type: 'ADD', id: 'a', title: 'A' })
      it.send({ type: 'KEEP', item: { n: 1 } })
      it.send({ type: 'WRITES_A_FIELD_IN_PLACE' })
      strictEqual(it.data().count, 1)
      ok(
        it.defects.some((line) => line.includes('threw handling WRITES_A_FIELD_IN_PLACE')),
        it.defects.join(' / '),
      )
    },
  ],
  [
    'a handler that returns null changes nothing, and that is not a mistake',
    () => {
      const it = run()
      const before = it.notices.length
      it.send({ type: 'RETURNS_NULL' })
      deepStrictEqual([it.notices.length, it.defects], [before, []])
    },
  ],
  [
    'an object made with no prototype is plain data, and is frozen like the rest',
    () => {
      const it = run()
      it.send({ type: 'KEEPS_A_BARE_OBJECT' })
      ok(Object.isFrozen(it.data().kept))
    },
  ],
  [
    'a field that grows past ten thousand items is reported once, and one that holds ten thousand is not',
    () => {
      const it = run()
      const reported = (): string[] => it.large
      it.send({ type: 'GROWS', by: 10_000 })
      deepStrictEqual(reported(), [])
      it.send({ type: 'GROWS', by: 1 })
      strictEqual(reported().length, 1)
      ok(reported()[0]!.includes('10001 items in list'), reported()[0])
      it.send({ type: 'GROWS', by: 1 })
      strictEqual(reported().length, 1)
    },
  ],
  [
    'editing a value that is not plain is reported and the value is untouched',
    () => {
      const it = run()
      it.send({ type: 'EDITS_AN_INSTANCE' })
      strictEqual(it.data().repository.directory, '/a')
      ok(it.defects.some((line) => line.includes('repository is not plain data')))
    },
  ],
]

// ── moves between states inside states ─────────────────────────────────────────────────────────────────────────────

type Nest = {
  data: { count: number }
  states: {
    list: {}
    thread: {
      data: { threadId: string }
      states: {
        idle: { data: { draft?: string } }
        sending: { data: { sent: string; reply?: string }; states: { waiting: {}; done: {} } }
      }
    }
  }
}
type NestEvent =
  | { type: 'OPEN'; id: string }
  | { type: 'OPEN_WITH_A_DRAFT'; id: string; draft: string }
  | { type: 'OPEN_IDLE'; id: string }
  | { type: 'OPEN_DONE'; id: string }
  | { type: 'OPEN_WITH_A_STRAY_FIELD'; id: string }
  | { type: 'SEND_DONE' }
  | { type: 'SEND' }
  | { type: 'SEND_TO'; id: string }
  | { type: 'REOPEN' }
  | { type: 'JUMP' }
  | { type: 'GO_NOWHERE' }
  | { type: 'CLOSE' }
  | { type: 'COUNT_THE_SAME' }
const nest = (log: string[]) =>
  state<Nest, NestEvent>()({
    data: { count: 0 },
    initial: 'list',
    on: {
      OPEN: ({ id }) => ({ at: 'thread', data: { threadId: id } }),
      // A field of the state the target starts at, given with the move.
      OPEN_WITH_A_DRAFT: ({ id, draft }) => ({ at: 'thread', data: { threadId: id, draft } }),
      // From outside thread to a state inside it.
      OPEN_IDLE: ({ id }) => ({ at: 'thread.idle', data: { threadId: id } }),
      OPEN_DONE: ({ id }) => ({ at: 'thread.sending.done', data: { threadId: id, sent: 'x' } }),
      // And to one three deep, without what thread needs.
      JUMP: () => ({ at: 'thread.sending.done', data: { sent: 'x' } }) as never,
      OPEN_WITH_A_STRAY_FIELD: ({ id }) => ({ at: 'thread', data: { threadId: id, extra: 1 } }) as never,
      CLOSE: () => ({ at: 'list' }),
      COUNT_THE_SAME: (_, { data }) => ({ data: { count: data.count } }),
    },
    states: {
      list: {},
      thread: {
        data: { threadId: given },
        run({ data, onExit }) {
          log.push(`entered thread ${data.threadId}`)
          onExit(() => {
            log.push('left thread')
          })
        },
        on: {
          SEND: () => ({ at: 'thread.sending', data: { sent: 'hello' } }),
          SEND_DONE: () => ({ at: 'thread.sending.done', data: { sent: 'hello' } }),
          // A field of thread, which the move keeps, given with it.
          SEND_TO: ({ id }) => ({ at: 'thread.sending', data: { threadId: id, sent: 'hello' } }),
          // To thread itself, which is entered afresh, without what it needs.
          REOPEN: () => ({ at: 'thread' }) as never,
          GO_NOWHERE: () => ({ at: 'thread.nope.deeper' }) as never,
        },
        initial: 'idle',
        states: {
          idle: {
            data: { draft: '' },
            run({ onExit }) {
              log.push('entered idle')
              onExit(() => {
                log.push('left idle')
              })
            },
          },
          sending: {
            data: { sent: given, reply: undefined as never },
            run({ onExit }) {
              log.push('entered sending')
              onExit(() => {
                log.push('left sending')
              })
            },
            initial: 'waiting',
            states: { waiting: {}, done: {} },
          },
        },
      },
    },
  })
const nested = () => {
  const log: string[] = []
  const defects: string[] = []
  const told: Array<{ fields: string[]; changes: unknown }> = []
  const sys = system({
    side: 'backend',
    trace: (line) => {
      if (line.startsWith('DEFECT')) defects.push(line)
    },
  })
  const handle = sys.start('s', nest(log))
  sys.subscribe((_, fields, changes) => {
    told.push({ fields: [...(fields.s ?? [])].sort(), changes: changes.s })
  })
  return {
    log,
    defects,
    told,
    send: (event: NestEvent): void => sys.send(handle, event),
    now: () => sys.read(handle) as { at: string; data: Record<string, unknown> },
  }
}

/** A state with no states inside it. */
const flat = state<{ data: { n: number } }, { type: 'GO' } | { type: 'BUMP' }>()({
  data: { n: 0 },
  on: { GO: () => ({ at: 'away' }) as never, BUMP: (_, { data }) => ({ data: { n: data.n + 1 } }) },
})

const moves: Array<[string, () => void]> = [
  [
    'a move by a state with no states inside it is refused, saying there is no such state',
    () => {
      const defects: string[] = []
      const sys = system({
        side: 'backend',
        trace: (line) => {
          if (line.startsWith('DEFECT')) defects.push(line)
        },
      })
      const handle = sys.start('f', flat)
      sys.send(handle, { type: 'GO' })
      deepStrictEqual([sys.read(handle), defects], [{ data: { n: 0 } }, ['DEFECT: f has no state away to go to']])
    },
  ],
  [
    'a state inside a state inside the top is at both: thread.idle',
    () => {
      const it = nested()
      it.send({ type: 'OPEN', id: 'a' })
      strictEqual(it.now().at, 'thread.idle')
      deepStrictEqual(it.log, ['entered thread a', 'entered idle'])
    },
  ],
  [
    'a move between two states inside one keeps that one: its data and its work stay',
    () => {
      const it = nested()
      it.send({ type: 'OPEN', id: 'a' })
      it.log.length = 0
      it.send({ type: 'SEND' })
      strictEqual(it.now().at, 'thread.sending.waiting')
      deepStrictEqual(it.now().data, { count: 0, threadId: 'a', sent: 'hello', reply: undefined })
      deepStrictEqual(it.log, ['left idle', 'entered sending'])
      deepStrictEqual(it.defects, [])
    },
  ],
  [
    'a move from outside a state to one inside it enters both, and one inside another it keeps enters only what it must',
    () => {
      const it = nested()
      it.send({ type: 'OPEN_IDLE', id: 'a' })
      strictEqual(it.now().at, 'thread.idle')
      it.log.length = 0
      it.send({ type: 'SEND_DONE' })
      strictEqual(it.now().at, 'thread.sending.done')
      deepStrictEqual(it.log, ['left idle', 'entered sending'])
      it.send({ type: 'CLOSE' })
      it.send({ type: 'OPEN_DONE', id: 'b' })
      deepStrictEqual([it.now().at, it.defects], ['thread.sending.done', []])
    },
  ],
  [
    'a stray field given with a move to a state that starts somewhere is refused',
    () => {
      const it = nested()
      it.send({ type: 'OPEN_WITH_A_STRAY_FIELD', id: 'a' })
      strictEqual(it.now().at, 'list')
      deepStrictEqual(it.defects, ['DEFECT: s will have no field extra at thread'])
    },
  ],
  [
    'leaving a state leaves the states inside it first',
    () => {
      const it = nested()
      it.send({ type: 'OPEN', id: 'a' })
      it.send({ type: 'SEND' })
      it.log.length = 0
      it.send({ type: 'CLOSE' })
      strictEqual(it.now().at, 'list')
      deepStrictEqual(it.log, ['left sending', 'left thread'])
    },
  ],
  [
    'a move may give a field of a state it keeps',
    () => {
      const it = nested()
      it.send({ type: 'OPEN', id: 'a' })
      it.send({ type: 'SEND_TO', id: 'b' })
      deepStrictEqual([it.now().at, it.now().data.threadId, it.defects], ['thread.sending.waiting', 'b', []])
    },
  ],
  [
    'a move may give a field of the state its target starts at',
    () => {
      const it = nested()
      it.send({ type: 'OPEN_WITH_A_DRAFT', id: 'a', draft: 'hi' })
      deepStrictEqual([it.now().at, it.now().data.draft, it.defects], ['thread.idle', 'hi', []])
    },
  ],
  [
    'the state a move goes to is entered afresh, and needs what it needs again',
    () => {
      const it = nested()
      it.send({ type: 'OPEN', id: 'a' })
      it.send({ type: 'REOPEN' })
      strictEqual(it.now().at, 'thread.idle')
      deepStrictEqual(it.defects, ['DEFECT: s cannot enter thread without threadId'])
    },
  ],
  [
    'a move into a state inside another that is not the case needs what that one needs',
    () => {
      const it = nested()
      it.send({ type: 'JUMP' })
      strictEqual(it.now().at, 'list')
      deepStrictEqual(it.defects, ['DEFECT: s cannot enter thread without threadId'])
    },
  ],
  [
    'a move to a state that is not there names the first part of the path that is not',
    () => {
      const it = nested()
      it.send({ type: 'OPEN', id: 'a' })
      it.send({ type: 'GO_NOWHERE' })
      strictEqual(it.now().at, 'thread.idle')
      deepStrictEqual(it.defects, ['DEFECT: s has no state thread.nope to go to'])
    },
  ],
  [
    'a subscriber that unsubscribes is told no more, and the others go on being told, however often it does',
    () => {
      const sys = system({ side: 'backend' })
      const handle = sys.start('f', flat)
      const told: string[] = []
      const first = sys.subscribe(() => {
        told.push('first')
      })
      const second = sys.subscribe(() => {
        told.push('second')
      })
      sys.subscribe(() => {
        told.push('third')
      })
      first()
      second()
      second()
      sys.send(handle, { type: 'BUMP' })
      deepStrictEqual(told, ['third'])
    },
  ],
  [
    'a subscriber is told a state moved, and the fields it gained, lost or changed, and no others',
    () => {
      const it = nested()
      it.send({ type: 'OPEN', id: 'a' })
      deepStrictEqual(it.told.at(-1), {
        fields: ['draft', 'threadId'],
        changes: { moved: true, pending: false, armed: false },
      })
      it.send({ type: 'SEND_TO', id: 'b' })
      // reply is gained though what it holds is undefined.
      deepStrictEqual(it.told.at(-1), {
        fields: ['draft', 'reply', 'sent', 'threadId'],
        changes: { moved: true, pending: false, armed: false },
      })
      const before = it.told.length
      it.send({ type: 'COUNT_THE_SAME' })
      strictEqual(it.told.length, before, 'a field given the value it holds is not a change')
    },
  ],
  [
    'inherited prototype names and non-object data payloads are refused cleanly',
    () => {
      const defects: string[] = []
      const sys = system({
        side: 'backend',
        trace: (line) => {
          if (line.startsWith('DEFECT')) defects.push(line)
        },
      })
      const s = state<{ data: { count: number } }, { type: 'PROTO' } | { type: 'NULL_DATA' } | { type: 'ARR_DATA' }>()({
        data: { count: 0 },
        on: {
          PROTO: () => ({ data: { toString: 'bad' } as never }),
          NULL_DATA: () => ({ data: null as never }),
          ARR_DATA: () => ({ data: [] as never }),
        },
      })
      const handle = sys.start('s', s)
      sys.send(handle, { type: 'PROTO' })
      sys.send(handle, { type: 'NULL_DATA' })
      sys.send(handle, { type: 'ARR_DATA' })
      strictEqual(sys.read(handle).data.count, 0)
      strictEqual(Object.hasOwn(sys.read(handle).data, 'toString'), false)
      strictEqual(defects.length, 3)
      ok(defects[0]!.includes('has no field toString'))
      ok(defects[1]!.includes('non-object'))
      ok(defects[2]!.includes('non-object'))
    },
  ],
  [
    'a move whose target starts at a substate with a missing given field is refused cleanly',
    () => {
      const defects: string[] = []
      const sys = system({
        side: 'backend',
        trace: (line) => {
          if (line.startsWith('DEFECT')) defects.push(line)
        },
      })
      const badStartMove = {
        def: {
          initial: 'a',
          on: { GO: () => ({ at: 'b' }) },
          states: {
            a: {},
            b: { initial: 'inner', states: { inner: { data: { req: given } } } },
          },
        },
      }
      const handle = sys.start('m', badStartMove as never)
      sys.send(handle as never, { type: 'GO' } as never)
      strictEqual((sys.read(handle as never) as { at: string }).at, 'a')
      deepStrictEqual(defects, ['DEFECT: m cannot enter b.inner without req'])
    },
  ],
  [
    'an error thrown by a nested transact propagates instead of being swallowed as rollback',
    () => {
      let depth = 0
      const sys = system({
        side: 'backend',
        transact: (fn) => {
          depth++
          try {
            if (depth === 2) throw new Error('nested db broken')
            return fn()
          } finally {
            depth--
          }
        },
      })
      const handle = sys.start('f', flat)
      throws(() => sys.send(handle, { type: 'BUMP' }), /nested db broken/)
    },
  ],
  [
    'a step aborted by a nested transact throw clears its scratch before the next step',
    () => {
      let depth = 0
      let fail = false
      const seen: Array<{ refs: readonly string[]; fields: Record<string, readonly string[]> }> = []
      const sys = system({
        side: 'backend',
        transact: (fn) => {
          depth++
          try {
            const result = fn()
            if (depth === 2 && fail) throw new Error('nested commit failed')
            return result
          } finally {
            depth--
          }
        },
      })
      const a = sys.start('a', flat)
      const b = sys.start('b', flat)
      sys.subscribe((refs, touched) => seen.push({ refs, fields: { ...touched } }))
      fail = true
      throws(() => sys.send(a, { type: 'BUMP' }), /nested commit failed/)
      fail = false
      sys.send(b, { type: 'BUMP' })
      deepStrictEqual(seen, [{ refs: ['b'], fields: { b: ['n'] } }])
    },
  ],
  [
    'start, stop, and log re-entrancy during flush defer to the next step without inverting StepLog order',
    () => {
      const logged: Array<{ number: number; refs: string[] }> = []
      let onLogAction: (() => void) | undefined
      const sys = system({
        side: 'backend',
        log: (step) => {
          logged.push({ number: step.number, refs: Object.keys(step.changed) })
          const fn = onLogAction
          onLogAction = undefined
          fn?.()
        },
      })
      const a = sys.start('a', flat)
      let mode: 'none' | 'start' | 'stop' = 'start'
      let startedHandle: typeof a | undefined
      sys.subscribe(() => {
        if (mode === 'start') {
          mode = 'none'
          startedHandle = sys.start('b', flat)
          // Duplicate start of an already-queued ref must still be refused synchronously.
          throws(() => sys.start('b', flat), /already has a running state named b/)
          // Sending to the handle returned by queued start delivers after `b` begins.
          sys.send(startedHandle, { type: 'BUMP' })
        } else if (mode === 'stop') {
          mode = 'none'
          sys.stop()
        }
      })
      sys.send(a, { type: 'BUMP' })
      strictEqual(sys.read(startedHandle!).data.n, 1)
      // Causal order: #1 start a, #2 bump a, #3 start b, #4 bump b.
      deepStrictEqual(logged, [
        { number: 1, refs: ['a'] },
        { number: 2, refs: ['a'] },
        { number: 3, refs: ['b'] },
        { number: 4, refs: ['b'] },
      ])

      // Re-entrant send from inside host.log also preserves causal StepLog order.
      onLogAction = () => sys.send(startedHandle!, { type: 'BUMP' })
      sys.send(a, { type: 'BUMP' })
      deepStrictEqual(logged.slice(4), [
        { number: 5, refs: ['a'] },
        { number: 6, refs: ['b'] },
      ])

      // Re-entrant stop from a subscriber defers until after the triggering step flushes and logs.
      mode = 'stop'
      sys.send(a, { type: 'BUMP' })
      deepStrictEqual(sys.snapshot(), Object.create(null))
      deepStrictEqual(logged.slice(6), [
        { number: 7, refs: ['a'] },
        { number: 8, refs: ['b', 'a'] },
      ])

      // After stopping, `b` can be started again (the `starting` reservation was cleared).
      const b2 = sys.start('b', flat)
      strictEqual(sys.read(b2).data.n, 0)

      // If host.transact throws before running `start`, the `starting` reservation is cleared so retrying succeeds.
      let failOnce = true
      const flaky = system({
        side: 'backend',
        transact: (fn) => {
          if (failOnce) {
            failOnce = false
            throw new Error('db unavailable')
          }
          return fn()
        },
      })
      throws(() => flaky.start('retry', flat), /db unavailable/)
      const okHandle = flaky.start('retry', flat)
      strictEqual(flaky.read(okHandle).data.n, 0)
    },
  ],
  [
    'plain-object replacement traces LARGE once per running instance and resets when restarted',
    () => {
      const largeLines: string[] = []
      const sys = system({
        side: 'backend',
        trace: (line) => {
          if (line.startsWith('LARGE')) largeLines.push(line)
        },
      })
      const big = Array.from({ length: 10_001 }, (_, i) => i)
      const holder = state<{ data: { items: number[] } }, { type: 'SET'; items: number[] }>()({
        data: { items: [] },
        on: { SET: ({ items }) => ({ data: { items } }) },
      })
      const h1 = sys.start('holder', holder)
      sys.send(h1, { type: 'SET', items: big })
      sys.send(h1, { type: 'SET', items: [...big, 10_001] })
      strictEqual(largeLines.length, 1)
      ok(largeLines[0]!.includes('holder holds 10001 items in items'))
      sys.stop()
      // Starting a fresh instance traces LARGE again (reported state is scoped to the Running instance, not leaked).
      const h2 = sys.start('holder', holder)
      sys.send(h2, { type: 'SET', items: big })
      strictEqual(largeLines.length, 2)
    },
  ],
  [
    'rolling back inside-queue items while earlier items remain preserves FIFO order and resets cleanly when emptied',
    () => {
      const seen: string[] = []
      const sys = system({ side: 'backend' })
      const actor = state<{}, { type: 'START' } | { type: 'FAIL_AND_QUEUE' } | { type: 'NOTE'; tag: string }>()({
        on: {
          START: (_, { raise }) => {
            raise({ type: 'FAIL_AND_QUEUE' })
            raise({ type: 'NOTE', tag: 'after-fail' })
          },
          FAIL_AND_QUEUE: (_, { raise }) => {
            raise({ type: 'NOTE', tag: 'rolled-back' })
            throw new Error('undo me')
          },
          NOTE: ({ tag }) => {
            seen.push(tag)
          },
        },
      })
      const h = sys.start('a', actor)
      sys.send(h, { type: 'START' })
      deepStrictEqual(seen, ['after-fail'])
      // Also verify when the rolled-back handler was the last item in `inside` (`head === items.length` after `cut`).
      seen.length = 0
      sys.send(h, { type: 'FAIL_AND_QUEUE' })
      sys.send(h, { type: 'NOTE', tag: 'next-step' })
      deepStrictEqual(seen, ['next-step'])
    },
  ],
  [
    'a move supplying data for an inner substate does not expose that field to an enclosing state run() before the inner state is entered',
    () => {
      const outerSawKeys: string[][] = []
      const nested = state<
        {
          states: {
            idle: {}
            outer: {
              states: {
                a: {}
                inner: { data: { secret: string } }
              }
            }
          }
        },
        { type: 'ENTER' }
      >()({
        initial: 'idle',
        states: {
          idle: {
            on: { ENTER: () => ({ at: 'outer.inner', data: { secret: 'shh' } }) },
          },
          outer: {
            initial: 'a',
            run({ data }) {
              outerSawKeys.push(Object.keys(data))
            },
            states: {
              a: {},
              inner: { data: { secret: given } },
            },
          },
        },
      })
      const sys = system({ side: 'backend' })
      const h = sys.start('nested', nested)
      sys.send(h, { type: 'ENTER' })
      deepStrictEqual(outerSawKeys, [[]])
      strictEqual(sys.read(h).at, 'outer.inner')
      deepStrictEqual(sys.read(h).data, { secret: 'shh' })
    },
  ],
  [
    'data changed in a handler is frozen before a subsequent handler in the same step reads it',
    () => {
      const frozenChecks: Array<{ top: boolean; nested: boolean }> = []
      const netState = forNet<{
        systems: { self: { events: { type: 'SECOND' }; asks: {} } }
        views: {}
        surfaces: {}
      }>()
      const chained = netState<{ data: { items: number[] } }, { type: 'FIRST' } | { type: 'SECOND' }>()({
        data: { items: [] },
        on: {
          FIRST: (_, { tell }) => {
            tell('self', { type: 'SECOND' })
            return { data: { items: [1, 2] } }
          },
          SECOND: (_, { data }) => {
            frozenChecks.push({ top: Object.isFrozen(data), nested: Object.isFrozen(data.items) })
          },
        },
      })
      const sys = system({ side: 'backend' })
      const h = sys.start('self', chained)
      sys.send(h, { type: 'FIRST' })
      deepStrictEqual(frozenChecks, [{ top: true, nested: true }])
    },
  ],
  [
    'nested states that shadow an enclosing data field are refused at start, while sibling states may share field names',
    () => {
      const sys = system({ side: 'backend' })
      const directShadow = {
        def: {
          data: { error: null },
          initial: 'clean',
          states: {
            clean: {},
            a: { data: { error: '' } },
          },
        },
      }
      throws(
        () => sys.start('direct', directShadow as never),
        /direct declares error again at a, shadowing an enclosing state/,
      )
      strictEqual('direct' in sys.snapshot(), false)

      const deepShadow = {
        def: {
          data: { error: null },
          initial: 'mid',
          states: {
            mid: {
              initial: 'leaf',
              states: {
                leaf: { data: { error: '' } },
              },
            },
          },
        },
      }
      throws(
        () => sys.start('deep', deepShadow as never),
        /deep declares error again at mid\.leaf, shadowing an enclosing state/,
      )
      strictEqual('deep' in sys.snapshot(), false)

      // Sibling states sharing a field name are allowed and transition cleanly without losing enclosing data.
      const siblings = state<
        {
          data: { id: string }
          states: { idle: {}; a: { data: { note: string } }; b: { data: { note: number } } }
        },
        { type: 'TO_A' } | { type: 'TO_B' }
      >()({
        data: { id: 'ok' },
        initial: 'idle',
        states: {
          idle: { on: { TO_A: () => ({ at: 'a', data: { note: 'hi' } }) } },
          a: { data: { note: '' }, on: { TO_B: () => ({ at: 'b', data: { note: 7 } }) } },
          b: { data: { note: 0 } },
        },
      })
      const sh = sys.start('sib', siblings)
      sys.send(sh, { type: 'TO_A' })
      deepStrictEqual(sys.read(sh), { at: 'a', data: { id: 'ok', note: 'hi' } })
      sys.send(sh, { type: 'TO_B' })
      deepStrictEqual(sys.read(sh), { at: 'b', data: { id: 'ok', note: 7 } })
    },
  ],
  [
    'given and answered markers use Symbol.for keys so cross-bundle copies agree',
    () => {
      strictEqual(given, Symbol.for('@apackdev/state/given'))
      strictEqual(Object.hasOwn(answered(1, {}), Symbol.for('@apackdev/state/answered')), true)
    },
  ],
  [
    'forNet(resolve) resolves bare targets per state across tell, surface, broadcast, ask, loads, calls, follows, and started children without altering handles or peers',
    async () => {
      type SvcAsks = { PING: { args: {}; answer: string }; SAVE: { args: {}; answer: string } }
      type NetA = {
        systems: {
          svc: { events: { type: 'NOTE'; from: string }; asks: SvcAsks }
          'packB/svc': { events: { type: 'NOTE'; from: string }; asks: SvcAsks }
        }
        surfaces: {
          panel: { events: { type: 'BCAST'; text: string } }
          other: { events: { type: 'PINGED'; text: string } }
        }
        views: { docs: { all: { args: {}; result: string } } }
        peers: { 'role:brain': { events: { type: 'THINK'; prompt: string } } }
      }
      type NetB = {
        systems: { svc: { events: { type: 'NOTE'; from: string }; asks: SvcAsks } }
        surfaces: {}
        views: {}
      }
      const resolveA = (name: string): string => (name.includes('/') ? name : `packA/${name}`)
      const resolveB = (name: string): string => (name.includes('/') ? name : `packB/${name}`)
      const stateA = forNet<NetA>(resolveA)
      const stateB = forNet<NetB>(resolveB)

      const notesA: string[] = []
      const notesB: string[] = []
      const peerEvents: Array<{ to: string; event: unknown }> = []
      const followedFeatures: string[] = []

      const svcA = stateA<{}, { type: 'NOTE'; from: string }, SvcAsks>()({
        on: {
          NOTE: ({ from }, { broadcast }) => {
            notesA.push(from)
            broadcast('panel', { type: 'BCAST', text: `from-${from}` })
          },
        },
        answers: {
          PING: () => 'pongA',
          SAVE: () => 'savedA',
        },
      })
      const svcB = stateB<{}, { type: 'NOTE'; from: string }, SvcAsks>()({
        on: {
          NOTE: ({ from }) => {
            notesB.push(from)
          },
        },
        answers: {
          PING: () => 'pongB',
          SAVE: () => 'savedB',
        },
      })

      // Started children built with Pack B's resolver (bare, one-with-given, each-with-given) inside a Pack A parent.
      const bareChildB = stateB<{}, { type: 'FIRE' }, { GET: { args: {}; answer: string } }>()({
        on: {
          FIRE: (_, { tell }) => {
            tell('svc', { type: 'NOTE', from: 'bareB' })
          },
        },
        answers: { GET: () => 'childB-handle' },
      })
      const givenChildB = stateB<{ data: { tag: string } }, never>()({
        data: { tag: given },
        run: ({ data, tell }) => {
          tell('svc', { type: 'NOTE', from: data.tag })
        },
      })

      const panel = stateA<
        {
          data: {
            keys: string[]
            loaded: string
            called: string
            asked: string
            childAsked: string
            viewVal: string
            bcast: string[]
          }
          starts: { bareB: typeof bareChildB; oneB: typeof givenChildB; eachB: Each<typeof givenChildB> }
          calls: { save: 'single' }
        },
        { type: 'GO' } | { type: 'BCAST'; text: string }
      >()({
        data: { keys: ['k1'], loaded: '', called: '', asked: '', childAsked: '', viewVal: '', bcast: [] },
        starts: (start) => ({
          bareB: bareChildB,
          oneB: start(givenChildB, { given: () => ({ tag: 'oneB' }) }),
          eachB: start(givenChildB, { each: 'keys', given: (k) => ({ tag: `eachB:${k}` }) }),
        }),
        follows: (follow) => ({
          docs: follow('docs', 'all', {
            updated: (u) => (u.ok ? { data: { viewVal: u.value } } : undefined),
          }),
        }),
        loads: (load) => ({
          ping: load('svc', 'PING', {
            done: (o) => (o.ok ? { data: { loaded: o.value } } : undefined),
          }),
        }),
        calls: ({ single }) => ({
          save: single('svc', 'SAVE', {
            done: (o) => (o.ok ? { data: { called: o.value } } : undefined),
          }),
        }),
        run: async ({ ask, child }) => {
          const [a, c] = await Promise.all([ask('svc', 'PING', {}), ask(child('bareB'), 'GET', {})])
          return { data: { asked: a.ok ? a.value : '', childAsked: c.ok ? c.value : '' } }
        },
        failed: () => {},
        on: {
          GO: (_, { tell, call, child }) => {
            tell('svc', { type: 'NOTE', from: 'panel' })
            tell('packB/svc', { type: 'NOTE', from: 'qualified' })
            tell(child('bareB'), { type: 'FIRE' })
            tell({ surface: 'other' }, { type: 'PINGED', text: 'hi' })
            tell({ peer: 'role:brain' }, { type: 'THINK', prompt: 'go' })
            call('save')
          },
          BCAST: ({ text }, { data }) => ({ data: { bcast: [...data.bcast, text] } }),
        },
      })

      const otherHeard: string[] = []
      const other = stateA<{}, { type: 'PINGED'; text: string }>()({
        on: {
          PINGED: ({ text }) => {
            otherHeard.push(text)
          },
        },
      })

      const backendLogs: StepLog[] = []
      const backend = system({
        side: 'backend',
        log: (step) => backendLogs.push(step),
        views: (feature, _view, _args, updated) => {
          followedFeatures.push(feature)
          updated({ ok: true, value: `view:${feature}` })
          return () => {}
        },
      })
      backend.start('packA/svc', svcA)
      backend.start('packB/svc', svcB)

      const win = system({ side: 'window' })
      win.peer('role:brain', {
        tell: (to, event) => {
          peerEvents.push({ to, event })
        },
      })
      connect(win, backend)
      const panelH = win.start('packA/panel', panel)
      win.start('packA/other', other)
      win.send(panelH, { type: 'GO' })
      await rest()

      deepStrictEqual(notesA, ['panel'])
      deepStrictEqual([...notesB].sort(), ['bareB', 'eachB:k1', 'oneB', 'qualified'])
      deepStrictEqual(otherHeard, ['hi'])
      deepStrictEqual(peerEvents, [{ to: 'role:brain', event: { type: 'THINK', prompt: 'go' } }])
      deepStrictEqual(followedFeatures, ['packA/docs'])
      deepStrictEqual(win.read(panelH).data, {
        keys: ['k1'],
        loaded: 'pongA',
        called: 'savedA',
        asked: 'pongA',
        childAsked: 'childB-handle',
        viewVal: 'view:packA/docs',
        bcast: ['from-panel'],
      })
      // StepLog records resolved broadcast target (`packA/panel`).
      ok(backendLogs.some((s) => s.sent.some((e) => e.kind === 'broadcast' && e.to === 'packA/panel')))
      win.stop()
      backend.stop()
    },
  ],
  [
    'forNet(resolve) isolates throwing and invalid resolvers across tell, surface, broadcast, follows, loads, and calls',
    async () => {
      const f = await makeBadResolverFixture()
      deepStrictEqual(f.followedFeatures, ['pack/goodView'])
      deepStrictEqual(f.goodTells, ['good'])
      strictEqual(f.goodSurfTells.length, 2)
      strictEqual(f.win.read(f.panelH).data.goodView, 'v:pack/goodView')
      strictEqual(f.win.read(f.panelH).data.goodLoad, 'pong')
      strictEqual(f.win.read(f.panelH).data.goodCall, 'saved')
      strictEqual(f.brokenFollowUpdates, 0)
      strictEqual(f.brokenLoadArgs, 0)
      strictEqual(f.brokenLoadDone, 0)
      strictEqual(f.win.read(f.panelH).pending.badCall, false)
      strictEqual(f.win.read(f.panelH).pending.emptyCall, false)
      strictEqual(f.win.read(f.panelH).pending.goodCall, false)
      f.stop()
    },
  ],
  [
    'forNet(resolve) keeps StepLog free of undefined targets and reports defects for throwing, empty, and non-string resolvers',
    async () => {
      const f = await makeBadResolverFixture()
      const allSent = [...f.backendSteps, ...f.winSteps].flatMap((s) => s.sent)
      deepStrictEqual(
        allSent.filter((s) => 'to' in s && s.to === undefined),
        [],
      )
      deepStrictEqual(
        f.backendSteps.flatMap((s) => s.sent).filter((s) => s.kind === 'broadcast'),
        [{ kind: 'broadcast', to: 'pack/goodSurf', name: 'HI' }],
      )
      deepStrictEqual(
        f.winSteps.flatMap((s) => s.sent).filter((s) => s.kind === 'follow'),
        [{ kind: 'follow', to: 'pack/goodView', name: 'all', id: 1 }],
      )
      const allHandled = [...f.backendSteps, ...f.winSteps].flatMap((s) => s.handled)
      deepStrictEqual(
        allHandled.filter((h) => 'ref' in h && h.ref === undefined),
        [],
      )
      for (const check of [
        (d: Defect) => d.message.includes('boom:badThrow'),
        (d: Defect) => d.message.includes('boom:badSurf'),
        (d: Defect) => d.message.includes('boom:badView'),
        (d: Defect) => d.message.includes('badEmpty') && d.message.includes('non-empty string'),
        (d: Defect) => d.message.includes('badType') && d.message.includes('non-empty string'),
      ]) {
        ok(f.defects.some(check), JSON.stringify(f.defects))
      }
      f.stop()
    },
  ],
  [
    'forNet(resolve) failing ask resolves to failed outcome, skips broken loads on rematch, and rejects cancelled ask without defect',
    async () => {
      const f = await makeBadResolverFixture()
      deepStrictEqual(f.askOutcome, { ok: false, failure: { kind: 'failed', message: 'Could not resolve badThrow' } })
      f.win.send(f.panelH, { type: 'BUMP' })
      await rest()
      strictEqual(f.win.read(f.panelH).data.rev, 1)
      strictEqual(f.win.read(f.panelH).data.goodLoad, 'pong')
      f.win.stop()
      const defectsBeforeCancelledAsk = f.defects.length
      let cancelledError: unknown
      try {
        await f.capturedAsk!('badThrow', 'PING', {})
      } catch (error) {
        cancelledError = error
      }
      ok(cancelledError instanceof Cancelled, String(cancelledError))
      strictEqual(f.defects.length, defectsBeforeCancelledAsk)
      f.backend.stop()
    },
  ],
  [
    'forNet(resolve) memoizes resolved targets per running state instance for its lifetime',
    async () => {
      type Net = {
        systems: { svc: { events: { type: 'PING'; tag: string }; asks: { SAVE: { args: {}; answer: string } } } }
        surfaces: { panel: { events: { type: 'NOTE'; tag: string } } }
        views: { docs: { all: { args: {}; result: string } } }
      }
      let epoch = 1
      const invocations = new Map<string, number>()
      const unstable = (name: string): string => {
        invocations.set(name, (invocations.get(name) ?? 0) + 1)
        return `epoch${epoch}/${name}`
      }
      const netState = forNet<Net>(unstable)

      const seen: string[] = []
      const svc = (label: string) =>
        netState<{}, { type: 'PING'; tag: string }, { SAVE: { args: {}; answer: string } }>()({
          on: {
            PING: ({ tag }) => {
              seen.push(`${label}:${tag}`)
            },
          },
          answers: { SAVE: () => label },
        })
      const caller = netState<
        { data: { rev: number; saved: string[] }; calls: { save: 'many' } },
        { type: 'STEP'; tag: string }
      >()({
        data: { rev: 0, saved: [] },
        follows: (follow) => ({
          docs: follow('docs', 'all', { from: ['rev'], updated: () => undefined }),
        }),
        calls: ({ many }) => ({
          save: many('svc', 'SAVE', {
            done: (o, { data }) => (o.ok ? { data: { saved: [...data.saved, o.value] } } : undefined),
          }),
        }),
        on: {
          STEP: ({ tag }, { data, tell, broadcast, call }) => {
            tell('svc', { type: 'PING', tag })
            broadcast('panel', { type: 'NOTE', tag })
            call('save')
            return { data: { rev: data.rev + 1 } }
          },
        },
      })

      const followed: string[] = []
      const sys = system({
        side: 'backend',
        views: (feature, _view, _args, updated) => {
          followed.push(feature)
          updated({ ok: true, value: feature })
          return () => {}
        },
      })
      sys.start('epoch1/svc', svc('epoch1'))
      sys.start('epoch2/svc', svc('epoch2'))

      const h1 = sys.start('caller1', caller)
      sys.send(h1, { type: 'STEP', tag: 'one' })
      await rest()

      // Flip the unstable resolver's output: h1 must keep using its memoized epoch1 targets without re-invoking unstable.
      epoch = 2
      sys.send(h1, { type: 'STEP', tag: 'two' })
      await rest()

      deepStrictEqual(seen, ['epoch1:one', 'epoch1:two'])
      deepStrictEqual(sys.read(h1).data.saved, ['epoch1', 'epoch1'])
      deepStrictEqual(followed, ['epoch1/docs', 'epoch1/docs', 'epoch1/docs'])
      strictEqual(invocations.get('svc'), 1)
      strictEqual(invocations.get('panel'), 1)
      strictEqual(invocations.get('docs'), 1)

      // A fresh running state instance gets its own memo table and resolves under epoch2.
      const h2 = sys.start('caller2', caller)
      sys.send(h2, { type: 'STEP', tag: 'three' })
      await rest()

      deepStrictEqual(seen, ['epoch1:one', 'epoch1:two', 'epoch2:three'])
      deepStrictEqual(sys.read(h2).data.saved, ['epoch2'])
      strictEqual(invocations.get('svc'), 2)
      sys.stop()
    },
  ],
  [
    'data is already frozen during synchronous listen and run on entry, transition, and substate exit',
    () => {
      const checksSaw: boolean[] = []
      type SyncShape = {
        data: { nested: { n: number }; count: number }
        states: { first: { data: { sub: { k: number } } }; second: {} }
      }
      const syncState = state<SyncShape, { type: 'GO'; extra: { n: number } }>()({
        data: { nested: { n: 1 }, count: 0 },
        initial: 'first',
        listen: ({ data }) => {
          checksSaw.push(Object.isFrozen(data), Object.isFrozen(data.nested))
        },
        on: { GO: ({ extra }) => ({ at: 'second', data: { nested: extra } }) },
        states: {
          first: {
            data: { sub: { k: 1 } },
            run: ({ data }) => {
              checksSaw.push(Object.isFrozen(data), Object.isFrozen(data.nested), Object.isFrozen(data.sub))
              return { data: (d) => void (d.count = 1) }
            },
          },
          second: {
            run: ({ data }) => {
              checksSaw.push(Object.isFrozen(data), Object.isFrozen(data.nested))
              return { data: (d) => void (d.count = 2) }
            },
          },
        },
      })
      const emptyRoot = state<{ states: { on: {} } }>()({
        initial: 'on',
        states: { on: { run: ({ data }) => void checksSaw.push(Object.isFrozen(data)) } },
      })
      const sys = system({ side: 'backend' })
      const h = sys.start('sync', syncState)
      ok(Object.isFrozen(sys.read(h).data) && Object.isFrozen(sys.read(h).data.nested))
      strictEqual(sys.read(h).data.count, 1)
      sys.send(h, { type: 'GO', extra: { n: 9 } })
      ok(Object.isFrozen(sys.read(h).data) && Object.isFrozen(sys.read(h).data.nested))
      strictEqual(sys.read(h).data.count, 2)
      sys.start('empty', emptyRoot)
      ok(checksSaw.length === 8 && checksSaw.every(Boolean), String(checksSaw))
      sys.stop()
    },
  ],
  [
    'aliased draft branches and shallowly-frozen external objects are deeply frozen before synchronous run and commit',
    () => {
      const aliasedSaw: boolean[] = []
      const aliased = state<
        { data: { a: { x: { n: number } }; b: unknown }; states: { idle: {}; done: {} } },
        { type: 'GO' } | { type: 'SHALLOW'; box: unknown }
      >()({
        data: { a: { x: { n: 1 } }, b: null },
        initial: 'idle',
        on: {
          GO: () => ({
            at: 'done',
            data: (d) => {
              d.a.x.n = 2
              d.b = d.a
              d.b = null
              void d.a.x.n
            },
          }),
          SHALLOW: ({ box }) => ({
            data: (d) => {
              d.b = box
              ;(d.b as { extra: number }).extra = 2
            },
          }),
        },
        states: {
          idle: {},
          done: {
            run: ({ data }) => {
              aliasedSaw.push(Object.isFrozen(data), Object.isFrozen(data.a), Object.isFrozen(data.a.x))
            },
          },
        },
      })
      const sys = system({ side: 'backend' })
      const ah = sys.start('aliased', aliased)
      sys.send(ah, { type: 'GO' })
      ok(aliasedSaw.length === 3 && aliasedSaw.every(Boolean), String(aliasedSaw))
      const snap = sys.read(ah)
      ok(Object.isFrozen(snap.data) && Object.isFrozen(snap.data.a) && Object.isFrozen(snap.data.a.x))
      throws(() => {
        ;(snap.data.a.x as { n: number }).n = 999
      }, TypeError)
      const shallowInner = { k: 1 }
      sys.send(ah, { type: 'SHALLOW', box: Object.freeze({ inner: shallowInner, extra: 1 }) })
      ok(Object.isFrozen(shallowInner))
      throws(() => {
        shallowInner.k = 2
      }, TypeError)
      sys.stop()
    },
  ],
  [
    'null-prototype each maps, draft __proto__ writes, snapshot(), StepLog.changed, and subscribe() stay prototype-safe and frozen',
    () => {
      const { psys, protoNet, protoLogs, subSeen, protoDefects } = makeProtoKernelFixture()
      const protoState = protoNet<
        { data: { map: Record<string, unknown> }; calls: { work: 'each' }; arms: { t: 'each' } },
        { type: 'SET' } | { type: 'START'; key: string }
      >()({
        data: { map: {} },
        on: {
          SET: () => ({
            data: (d) => {
              d.map.added = { secret: 1 }
              d.map['__proto__'] = { x: 1 }
            },
          }),
          START: ({ key }, { call, arm }) => {
            call('work', key)
            arm('t', key)
          },
        },
        calls: ({ each }) => ({ work: each('svc', 'WORK', { args: (key) => ({ k: key }), done: () => undefined }) }),
        arms: ({ each }) => ({ t: each({ after: 10_000 }) }),
      })
      const ph = psys.start('proto', protoState)
      const before = psys.read(ph)
      strictEqual(Object.getPrototypeOf(before.pending), Object.prototype)
      strictEqual(Object.getPrototypeOf(before.armed), Object.prototype)
      strictEqual(Object.getPrototypeOf(before.pending.work), null)
      strictEqual(Object.getPrototypeOf(before.armed.t), null)
      for (const k of ['toString', 'constructor', '__proto__', 'hasOwnProperty', 'valueOf']) {
        strictEqual(before.pending.work[k], undefined)
        strictEqual(before.armed.t[k], undefined)
      }
      psys.send(ph, { type: 'SET' })
      psys.send(ph, { type: 'START', key: 'a' })
      psys.send(ph, { type: 'START', key: '__proto__' })
      psys.send(ph, { type: 'START', key: 'hasOwnProperty' })
      const ps = psys.read(ph)
      strictEqual(Object.getPrototypeOf(ps.data.map), Object.prototype)
      ok(
        Object.isFrozen(ps.data.map) && Object.isFrozen(ps.data.map.added) && Object.isFrozen(ps.data.map['__proto__']),
      )
      throws(() => {
        ;(ps.data.map.added as { secret: number }).secret = 2
      }, TypeError)
      strictEqual(Object.getPrototypeOf(ps.pending.work), null)
      strictEqual(Object.getPrototypeOf(ps.armed.t), null)
      ok(
        ps.pending.work.a === true &&
          Object.hasOwn(ps.pending.work, '__proto__') &&
          ps.pending.work['__proto__'] === true &&
          ps.pending.work['hasOwnProperty'] === true,
      )
      ok(
        ps.armed.t.a === true &&
          Object.hasOwn(ps.armed.t, '__proto__') &&
          ps.armed.t['__proto__'] === true &&
          ps.armed.t['hasOwnProperty'] === true,
      )
      ok(Object.isFrozen(ps.pending.work) && Object.isFrozen(ps.armed.t))
      strictEqual(Object.getPrototypeOf(psys.snapshot()), null)
      strictEqual(psys.snapshot()['toString'], undefined)
      strictEqual(Object.getPrototypeOf(protoLogs.at(-1)!.changed), null)
      strictEqual(protoLogs.at(-1)!.changed['toString'], undefined)
      strictEqual(Object.getPrototypeOf(subSeen.at(-1)!.fields), null)
      strictEqual(Object.getPrototypeOf(subSeen.at(-1)!.changes), null)
      strictEqual(subSeen.at(-1)!.fields['toString'], undefined)
      strictEqual(subSeen.at(-1)!.changes['toString'], undefined)
      deepStrictEqual(protoDefects, [])
      psys.stop()
    },
  ],
  [
    'StepLog and subscribe report null-prototype dicts for states started under refs toString and __proto__',
    () => {
      const { psys, protoNet, protoLogs, subSeen, protoDefects } = makeProtoKernelFixture()
      const mover = protoNet<{ data: { n: number }; states: { a: {}; b: {} } }, { type: 'NEXT' } | { type: 'BUMP' }>()({
        data: { n: 0 },
        initial: 'a',
        on: {
          NEXT: () => ({ at: 'b' }),
          BUMP: () => ({ data: (d) => void d.n++ }),
        },
        states: { a: {}, b: {} },
      })
      const th = psys.start('toString', mover)
      const prh = psys.start('__proto__', mover)
      psys.send(th, { type: 'NEXT' })
      deepStrictEqual(protoLogs.at(-1)!.changed.toString, {
        fields: [],
        moved: true,
        pending: false,
        armed: false,
        at: 'b',
      })
      strictEqual(subSeen.at(-1)!.fields['toString'], undefined)
      psys.send(th, { type: 'BUMP' })
      deepStrictEqual(protoLogs.at(-1)!.changed.toString, {
        fields: ['n'],
        moved: false,
        pending: false,
        armed: false,
        at: 'b',
      })
      strictEqual(subSeen.at(-1)!.changes['toString'], undefined)
      psys.send(prh, { type: 'NEXT' })
      deepStrictEqual(protoLogs.at(-1)!.changed['__proto__'], {
        fields: [],
        moved: true,
        pending: false,
        armed: false,
        at: 'b',
      })
      psys.stop(prh)
      deepStrictEqual(protoLogs.at(-1)!.changed['__proto__'], {
        fields: [],
        moved: false,
        pending: false,
        armed: false,
        at: '',
      })
      strictEqual(psys.snapshot()['__proto__'], undefined)
      deepStrictEqual(protoDefects, [])
      psys.stop()
    },
  ],
  [
    'author tables (on, answers, initial, at) never resolve inherited Object.prototype properties',
    async () => {
      const { psys, protoNet, protoDefects } = makeProtoKernelFixture()
      const emptyOn = protoNet<{ data: { n: number } }, { type: 'NOOP' }, { PING: { args: {}; answer: string } }>()({
        data: { n: 0 },
        on: {},
        answers: {},
      })
      const eh = psys.start('emptyOn', emptyOn)
      psys.send(eh, { type: 'toString' } as never)
      psys.send(eh, { type: 'constructor' } as never)
      psys.send(eh, { type: 'hasOwnProperty' } as never)
      const protoAsk = await psys.ask(eh, 'toString' as never, {} as never)
      strictEqual(protoAsk.ok, false)
      if (!protoAsk.ok) strictEqual(protoAsk.failure.kind, 'unavailable')
      strictEqual(protoDefects.length, 0)

      const badInitial = protoNet<{ states: { a: {} } }, never>()({ initial: 'toString' as never, states: { a: {} } })
      throws(() => psys.start('badInitial', badInitial), /has no state toString to start at/)
      const badMove = protoNet<{ states: { a: {} } }, { type: 'BAD' }>()({
        initial: 'a',
        on: { BAD: () => ({ at: 'toString' as never }) },
        states: { a: {} },
      })
      const bmh = psys.start('badMove', badMove)
      psys.send(bmh, { type: 'BAD' })
      strictEqual(psys.read(bmh).at, 'a')
      ok(
        protoDefects.some((m) => m.includes('has no state toString to go to')),
        protoDefects.join('\n'),
      )
      psys.stop()
    },
  ],
  [
    'child states calling and arming parent toString, __proto__, and hasOwnProperty declarations resolve cleanly',
    () => {
      const { psys, protoNet, protoDefects } = makeProtoKernelFixture()
      const nestedProto = protoNet<
        {
          calls: { toString: 'each'; ['__proto__']: 'single'; hasOwnProperty: 'each' }
          arms: { toString: 'each'; ['__proto__']: 'single'; hasOwnProperty: 'each' }
          states: { child: {} }
        },
        { type: 'FIRE' }
      >()({
        initial: 'child',
        calls: ({ each, single }) => ({
          toString: each('svc', 'WORK', { args: (k) => ({ k }), done: () => undefined }),
          ['__proto__']: single('svc', 'WORK', { args: () => ({ k: 'p' }), done: () => undefined }),
          hasOwnProperty: each('svc', 'WORK', { args: (k) => ({ k }), done: () => undefined }),
        }),
        arms: ({ each, single }) => ({
          toString: each({ after: 10_000 }),
          ['__proto__']: single({ after: 10_000 }),
          hasOwnProperty: each({ after: 10_000 }),
        }),
        states: {
          child: {
            on: {
              FIRE: (_, { call, arm }) => {
                call('toString', 'k1')
                call('__proto__')
                call('hasOwnProperty', 'k2')
                arm('toString', 'k1')
                arm('__proto__')
                arm('hasOwnProperty', 'k2')
              },
            },
          },
        },
      })
      const nh = psys.start('nestedProto', nestedProto)
      psys.send(nh, { type: 'FIRE' })
      strictEqual(psys.read(nh).pending.toString.k1, true)
      strictEqual(psys.read(nh).pending['__proto__'], true)
      strictEqual(psys.read(nh).pending.hasOwnProperty.k2, true)
      strictEqual(psys.read(nh).armed.toString.k1, true)
      strictEqual(psys.read(nh).armed['__proto__'], true)
      strictEqual(psys.read(nh).armed.hasOwnProperty.k2, true)
      deepStrictEqual(protoDefects, [])
      psys.stop()
    },
  ],
  [
    'data fields named __proto__ remain own frozen properties across draft edits, replacements, and substate moves',
    () => {
      const { psys, protoNet, protoDefects } = makeProtoKernelFixture()
      const protoField = protoNet<
        { data: { ['__proto__']: { leaked: number } }; states: { idle: {}; inner: { data: { nested: number } } } },
        { type: 'UPD' } | { type: 'REPLACE' } | { type: 'IN' } | { type: 'OUT' }
      >()({
        data: { ['__proto__']: { leaked: 42 } },
        initial: 'idle',
        on: {
          UPD: () => ({
            data: (d) => {
              d['__proto__'] = { leaked: 99 }
            },
          }),
          REPLACE: () => ({ data: { ['__proto__']: { leaked: 100 } } }),
          IN: () => ({ at: 'inner', data: { nested: 7 } }),
          OUT: () => ({ at: 'idle' }),
        },
        states: { idle: {}, inner: { data: { nested: given } } },
      })
      const pfh = psys.start('protoField', protoField)
      strictEqual(Object.hasOwn(psys.read(pfh).data, '__proto__'), true)
      strictEqual('leaked' in psys.read(pfh).data, false)
      deepStrictEqual(psys.read(pfh).data['__proto__'], { leaked: 42 })
      ok(Object.isFrozen(psys.read(pfh).data['__proto__']))
      psys.send(pfh, { type: 'UPD' })
      deepStrictEqual(psys.read(pfh).data['__proto__'], { leaked: 99 })
      psys.send(pfh, { type: 'REPLACE' })
      deepStrictEqual(psys.read(pfh).data['__proto__'], { leaked: 100 })
      psys.send(pfh, { type: 'IN' })
      strictEqual(Object.hasOwn(psys.read(pfh).data, '__proto__'), true)
      psys.send(pfh, { type: 'OUT' })
      deepStrictEqual(psys.read(pfh).data['__proto__'], { leaked: 100 })
      deepStrictEqual(protoDefects, [])
      psys.stop()
    },
  ],
  [
    'root function initial picks branch from given data and is called strictly once per start',
    () => {
      let calls = 0
      const feed = forNet()<{
        data: { eventId: string | null; defaultMode: string }
        states: { around: { data: { cursor: string } }; live: {} }
      }>()({
        data: { eventId: given, defaultMode: 'stream' },
        initial: (d) => {
          calls++
          strictEqual(d.defaultMode, 'stream')
          ok(Object.isFrozen(d))
          return d.eventId ? 'around' : 'live'
        },
        states: {
          around: { data: { cursor: 'init' } },
          live: {},
        },
      })
      const sys = system({ side: 'backend' })
      const a = sys.start('a', feed, { eventId: 'evt-1' })
      deepStrictEqual(sys.read(a), { at: 'around', data: { eventId: 'evt-1', defaultMode: 'stream', cursor: 'init' } })
      strictEqual(calls, 1)
      const b = sys.start('b', feed, { eventId: null })
      deepStrictEqual(sys.read(b), { at: 'live', data: { eventId: null, defaultMode: 'stream' } })
      strictEqual(calls, 2)
      sys.stop()
    },
  ],
  [
    'nested function initial reads kept ancestor, updated fields, draft edits, and entering data once per move',
    () => {
      let panelCalls = 0
      let innerCalls = 0
      const app = forNet()<
        {
          data: { mode: 'edit' | 'view' }
          states: {
            list: { data: { listOnly: number } }
            outer: {
              data: { scope: string }
              states: {
                a: {}
                panel: {
                  data: { focusId: string | null; tag: string }
                  states: {
                    focused: {
                      data: { depth: number }
                      states: { deep: {}; shallow: {} }
                    }
                    overview: {}
                  }
                }
              }
            }
          }
        },
        | { type: 'OPEN_PLAIN'; focusId: string | null; mode: 'edit' | 'view' }
        | { type: 'REENTER_INNER'; focusId: string | null }
      >()({
        data: { mode: 'view' },
        initial: 'list',
        on: {
          OPEN_PLAIN: ({ focusId, mode }) => ({ at: 'outer.panel', data: { mode, scope: 'main', focusId, tag: 't' } }),
        },
        states: {
          list: { data: { listOnly: 9 } },
          outer: {
            data: { scope: 'default' },
            initial: 'a',
            on: {
              REENTER_INNER: ({ focusId }) => ({ at: 'outer.panel', data: { focusId, tag: 't' } }),
            },
            states: {
              a: {},
              panel: {
                data: { focusId: given, tag: 't' },
                initial: (d) => {
                  panelCalls++
                  strictEqual('listOnly' in d, false)
                  return d.mode === 'edit' && d.focusId && d.scope === 'main' && d.tag === 't' ? 'focused' : 'overview'
                },
                states: {
                  focused: {
                    data: { depth: 2 },
                    initial: (d) => {
                      innerCalls++
                      return d.depth > 1 && d.focusId === 'f1' ? 'deep' : 'shallow'
                    },
                    states: { deep: {}, shallow: {} },
                  },
                  overview: {},
                },
              },
            },
          },
        },
      })
      const sys = system({ side: 'backend' })
      const h = sys.start('app', app)
      sys.send(h, { type: 'OPEN_PLAIN', focusId: 'f1', mode: 'edit' })
      strictEqual(sys.read(h).at, 'outer.panel.focused.deep')
      strictEqual(panelCalls, 1)
      strictEqual(innerCalls, 1)
      // Keeping `outer` (with scope='main') while re-entering `outer.panel` with focusId=null picks overview.
      sys.send(h, { type: 'REENTER_INNER', focusId: null })
      strictEqual(sys.read(h).at, 'outer.panel.overview')
      strictEqual(panelCalls, 2)
      strictEqual(innerCalls, 1)
      // Re-entering with focusId='f2' picks focused.shallow.
      sys.send(h, { type: 'REENTER_INNER', focusId: 'f2' })
      strictEqual(sys.read(h).at, 'outer.panel.focused.shallow')
      strictEqual(panelCalls, 3)
      strictEqual(innerCalls, 2)
      sys.stop()
    },
  ],
  [
    'draft edit with move and synchronous run moves evaluate target function initial against post-edit data once',
    () => {
      let calls = 0
      const machine = forNet()<
        {
          data: { flag: boolean }
          states: {
            idle: {}
            viaRunPlain: {}
            viaRunDraft: {}
            target: { states: { yes: {}; no: {} } }
          }
        },
        { type: 'DRAFT_GO' } | { type: 'RUN_PLAIN' } | { type: 'RUN_DRAFT' }
      >()({
        data: { flag: false },
        initial: 'idle',
        on: {
          DRAFT_GO: () => ({
            at: 'target',
            data: (d) => {
              d.flag = true
            },
          }),
          RUN_PLAIN: () => ({ at: 'viaRunPlain' }),
          RUN_DRAFT: () => ({ at: 'viaRunDraft' }),
        },
        states: {
          idle: {},
          viaRunPlain: { run: () => ({ at: 'target', data: { flag: true } }) },
          viaRunDraft: {
            run: () => ({
              at: 'target',
              data: (d) => {
                d.flag = true
              },
            }),
          },
          target: {
            initial: (d) => {
              calls++
              return d.flag ? 'yes' : 'no'
            },
            states: { yes: {}, no: {} },
          },
        },
      })
      const sys = system({ side: 'backend' })
      const h1 = sys.start('h1', machine)
      sys.send(h1, { type: 'DRAFT_GO' })
      strictEqual(sys.read(h1).at, 'target.yes')
      strictEqual(calls, 1)

      const h2 = sys.start('h2', machine)
      sys.send(h2, { type: 'RUN_PLAIN' })
      strictEqual(sys.read(h2).at, 'target.yes')
      strictEqual(calls, 2)

      const h3 = sys.start('h3', machine)
      sys.send(h3, { type: 'RUN_DRAFT' })
      strictEqual(sys.read(h3).at, 'target.yes')
      strictEqual(calls, 3)
      sys.stop()
    },
  ],
  [
    'chained compound function initial and starts children with function initial resolve cleanly',
    () => {
      const child = forNet()<{
        data: { id: string; nested: boolean }
        states: {
          deep: { data: { label: string }; states: { hi: {}; lo: {} } }
          flat: {}
        }
      }>()({
        data: { id: given, nested: given },
        initial: (d) => (d.nested ? 'deep' : 'flat'),
        states: {
          deep: {
            data: { label: 'go' },
            initial: (d) => (d.id === 'a' && d.label === 'go' ? 'hi' : 'lo'),
            states: { hi: {}, lo: {} },
          },
          flat: {},
        },
      })
      const parent = forNet()<
        {
          data: { items: Record<string, boolean> }
          starts: { item: Each<typeof child> }
        },
        { type: 'NOOP' }
      >()({
        data: { items: { a: true, b: true, c: false } },
        starts: (start) => ({
          item: start(child, { each: 'items', given: (id, d) => ({ id, nested: d.items[id]! }) }),
        }),
      })
      const sys = system({ side: 'backend' })
      const h = sys.start('p', parent)
      strictEqual(sys.read(sys.child(h, 'item', 'a'))?.at, 'deep.hi')
      strictEqual(sys.read(sys.child(h, 'item', 'b'))?.at, 'deep.lo')
      strictEqual(sys.read(sys.child(h, 'item', 'c'))?.at, 'flat')
      sys.stop()
    },
  ],
  [
    'non-deterministic function initial is called once so validation and entry never disagree',
    () => {
      let toggle = 0
      const nonDet = forNet()<
        {
          states: {
            a: {}
            b: {}
            box: { states: { x: {}; y: {} } }
          }
        },
        { type: 'GO' }
      >()({
        initial: () => (toggle++ % 2 === 0 ? 'a' : 'b'),
        on: { GO: () => ({ at: 'box' }) },
        states: {
          a: {},
          b: {},
          box: {
            initial: () => (toggle++ % 2 === 0 ? 'x' : 'y'),
            states: { x: {}, y: {} },
          },
        },
      })
      const sys = system({ side: 'backend' })
      const h = sys.start('nd', nonDet)
      strictEqual(sys.read(h).at, 'a')
      strictEqual(toggle, 1)
      sys.send(h, { type: 'GO' })
      strictEqual(sys.read(h).at, 'box.y')
      strictEqual(toggle, 2)
      sys.stop()
    },
  ],
  [
    'start refuses throwing, mutating, non-string, missing, prototype, and given-requiring function initial',
    () => {
      const defects: Defect[] = []
      const sys = system({ side: 'backend', onDefect: (d) => defects.push(d) })
      const boom = new Error('boom-root')
      const throwingRoot = {
        def: {
          initial: () => {
            throw boom
          },
          states: { a: {} },
        },
      }
      throws(
        () => sys.start('t1', throwingRoot as never),
        (err: unknown) => err instanceof Error && /t1 initial threw: boom-root/.test(err.message) && err.cause === boom,
      )

      const throwingNested = {
        def: {
          initial: 'outer',
          states: {
            outer: {
              initial: () => {
                throw new Error('boom-nested')
              },
              states: { a: {} },
            },
          },
        },
      }
      throws(() => sys.start('t2', throwingNested as never), /t2 outer's initial threw: boom-nested/)

      const mutating = {
        def: {
          data: { box: { n: 1 } },
          initial: (d: { box: { n: number } }) => {
            d.box.n = 2
            return 'a'
          },
          states: { a: {} },
        },
      }
      throws(() => sys.start('t3', mutating as never), new RegExp(WROTE_TO_WHAT_WAS_READ.slice(0, 24)))

      const nonString = { def: { initial: () => 42, states: { a: {} } } }
      throws(
        () => sys.start('t4', nonString as never),
        (err: unknown) =>
          err instanceof Error && /t4 initial returned a non-string value/.test(err.message) && !('cause' in err),
      )

      const missing = { def: { initial: () => 'nope', states: { a: {} } } }
      throws(() => sys.start('t5', missing as never), /t5 has no state nope to start at/)

      const proto = { def: { initial: () => 'toString', states: { a: {} } } }
      throws(() => sys.start('t6', proto as never), /t6 has no state toString to start at/)

      const needsGiven = { def: { initial: () => 'a', states: { a: { data: { req: given } } } } }
      throws(() => sys.start('t7', needsGiven as never), /t7 cannot start at a without req/)

      deepStrictEqual(Object.keys(sys.snapshot()), [])

      // Started child whose function initial throws reports defect with error and does not start.
      const parent = {
        def: {
          starts: () => ({ broken: throwingRoot }),
        },
      }
      sys.start('parent', parent as never)
      strictEqual(defects.length, 1)
      strictEqual(defects[0]!.ref, 'parent/broken')
      strictEqual(defects[0]!.error, boom)
      ok(defects[0]!.message.includes('initial threw: boom-root'))
      strictEqual('parent/broken' in sys.snapshot(), false)
      sys.stop()
    },
  ],
  [
    'move refuses throwing, mutating, non-string, missing, prototype, and given-requiring function initial atomically',
    () => {
      const defects: Defect[] = []
      const boom = new Error('boom-move')
      const machine = {
        def: {
          data: { n: 0, list: [1] },
          initial: 'idle',
          on: {
            GO_THROW: () => ({ at: 'throws', data: { n: 1 } }),
            GO_THROW_DRAFT: () => ({
              at: 'throws',
              data: (d: { n: number }) => {
                d.n = 2
              },
            }),
            GO_MUTATE: () => ({ at: 'mutates', data: { n: 3 } }),
            GO_NONSTR: () => ({ at: 'nonStr', data: { n: 4 } }),
            GO_MISSING: () => ({ at: 'missing', data: { n: 5 } }),
            GO_PROTO: () => ({ at: 'proto', data: { n: 6 } }),
            GO_GIVEN: () => ({ at: 'needsGiven', data: { n: 7 } }),
            GO_RUN_BAD_DRAFT: () => ({ at: 'runBadDraft' }),
            GO_RUN_BAD_PLAIN: () => ({ at: 'runBadPlain' }),
          },
          states: {
            idle: {},
            throws: {
              initial: () => {
                throw boom
              },
              states: { a: {} },
            },
            mutates: {
              initial: (d: { list: number[] }) => {
                d.list.push(2)
                return 'a'
              },
              states: { a: {} },
            },
            nonStr: { initial: () => null, states: { a: {} } },
            missing: { initial: () => 'ghost', states: { a: {} } },
            proto: { initial: () => 'toString', states: { a: {} } },
            needsGiven: { initial: () => 'a', states: { a: { data: { req: given } } } },
            runBadDraft: {
              run: () => ({
                at: 'throws',
                data: (d: { n: number }) => {
                  d.n = 99
                },
              }),
            },
            runBadPlain: { run: () => ({ at: 'missing', data: { n: 88 } }) },
          },
        },
      }
      const sys = system({ side: 'backend', onDefect: (d) => defects.push(d) })
      const h = sys.start('m', machine as never)
      for (const type of [
        'GO_THROW',
        'GO_THROW_DRAFT',
        'GO_MUTATE',
        'GO_NONSTR',
        'GO_MISSING',
        'GO_PROTO',
        'GO_GIVEN',
      ]) {
        sys.send(h as never, { type } as never)
        deepStrictEqual(sys.read(h as never), { at: 'idle', data: { n: 0, list: [1] } }, type)
      }
      strictEqual(defects.length, 7)
      strictEqual(defects[0]!.error, boom)
      ok(defects[0]!.message.includes("throws's initial threw: boom-move"))
      strictEqual(defects[1]!.error, boom)
      ok(defects[2]!.message.includes(WROTE_TO_WHAT_WAS_READ))
      ok(defects[3]!.message.includes("nonStr's initial returned a non-string value"))
      ok(defects[4]!.message.includes('has no state missing.ghost to go to'))
      ok(defects[5]!.message.includes('has no state proto.toString to go to'))
      ok(defects[6]!.message.includes('cannot enter needsGiven.a without req'))

      // Synchronous run returning move to a throwing / missing function initial rolls back cleanly.
      sys.send(h as never, { type: 'GO_RUN_BAD_DRAFT' } as never)
      deepStrictEqual(sys.read(h as never), { at: 'runBadDraft', data: { n: 0, list: [1] } })
      strictEqual(defects[7]!.error, boom)
      sys.send(h as never, { type: 'GO_RUN_BAD_PLAIN' } as never)
      deepStrictEqual(sys.read(h as never), { at: 'runBadPlain', data: { n: 0, list: [1] } })
      ok(defects[8]!.message.includes('has no state missing.ghost to go to'))
      sys.stop()
    },
  ],
  [
    'sync run re-evaluates target function initial when child run or raise changes data, matching async run',
    async () => {
      type ParityShape = {
        data: { flag: boolean; count: number }
        states: {
          idle: {}
          compound: { states: { child: {} } }
          raising: {}
          raisingDraft: {}
          target: { states: { yes: {}; no: {} } }
        }
      }
      type ParityEvent = { type: 'GO_COMPOUND' } | { type: 'GO_RAISE' } | { type: 'GO_RAISE_DRAFT' } | { type: 'SET' }
      const syncMachine = forNet()<ParityShape, ParityEvent>()({
        data: { flag: false, count: 0 },
        initial: 'idle',
        on: {
          GO_COMPOUND: () => ({ at: 'compound' }),
          GO_RAISE: () => ({ at: 'raising' }),
          GO_RAISE_DRAFT: () => ({ at: 'raisingDraft' }),
          SET: () => ({ data: { flag: true } }),
        },
        states: {
          idle: {},
          compound: {
            initial: 'child',
            run: () => ({ at: 'target' }),
            states: { child: { run: () => ({ data: { flag: true } }) } },
          },
          raising: {
            run: ({ raise }) => {
              raise({ type: 'SET' })
              return { at: 'target' }
            },
          },
          raisingDraft: {
            run: ({ raise }) => {
              raise({ type: 'SET' })
              return {
                at: 'target',
                data: (d) => {
                  d.count += 1
                },
              }
            },
          },
          target: {
            initial: (d) => (d.flag ? 'yes' : 'no'),
            states: { yes: {}, no: {} },
          },
        },
      })
      const asyncMachine = forNet()<ParityShape, ParityEvent>()({
        data: { flag: false, count: 0 },
        initial: 'idle',
        on: {
          GO_COMPOUND: () => ({ at: 'compound' }),
          GO_RAISE: () => ({ at: 'raising' }),
          GO_RAISE_DRAFT: () => ({ at: 'raisingDraft' }),
          SET: () => ({ data: { flag: true } }),
        },
        states: {
          idle: {},
          compound: {
            initial: 'child',
            run: async () => ({ at: 'target' }),
            failed: () => {},
            states: { child: { run: () => ({ data: { flag: true } }) } },
          },
          raising: {
            run: async ({ raise }) => {
              raise({ type: 'SET' })
              return { at: 'target' }
            },
            failed: () => {},
          },
          raisingDraft: {
            run: async ({ raise }) => {
              raise({ type: 'SET' })
              return {
                at: 'target',
                data: (d) => {
                  d.count += 1
                },
              }
            },
            failed: () => {},
          },
          target: {
            initial: (d) => (d.flag ? 'yes' : 'no'),
            states: { yes: {}, no: {} },
          },
        },
      })

      const sys = system({ side: 'backend' })
      for (const event of ['GO_COMPOUND', 'GO_RAISE', 'GO_RAISE_DRAFT'] as const) {
        const syncH = sys.start(`sync-${event}`, syncMachine)
        const asyncH = sys.start(`async-${event}`, asyncMachine)
        sys.send(syncH, { type: event })
        sys.send(asyncH, { type: event })
        await rest()
        strictEqual(sys.read(syncH).at, 'target.yes', `sync ${event}`)
        deepStrictEqual(sys.read(syncH), sys.read(asyncH), `sync vs async ${event}`)
      }
      sys.stop()
    },
  ],
  [
    'sync run draft move rolls back its edit when updated data causes target initial to refuse, matching async run',
    async () => {
      type RollbackShape = {
        data: { flag: boolean; c: number }
        states: {
          idle: {}
          compound: { states: { child: {} } }
          raising: {}
          target: { states: { ok: {} } }
        }
      }
      type RollbackEvent = { type: 'GO_COMPOUND' } | { type: 'GO_RAISE' } | { type: 'SET' }
      const shared = {
        data: { flag: false, c: 0 },
        initial: 'idle' as const,
        on: {
          GO_COMPOUND: () => ({ at: 'compound' as const }),
          GO_RAISE: () => ({ at: 'raising' as const }),
          SET: () => ({ data: { flag: true } }),
        },
        target: {
          initial: (d: { readonly flag: boolean }) => {
            if (d.flag) throw new Error('refused on updated data')
            return 'ok' as const
          },
          states: { ok: {} },
        },
      }
      const incC = (d: { c: number }) => {
        d.c += 1
      }
      const syncMachine = forNet()<RollbackShape, RollbackEvent>()({
        ...shared,
        states: {
          idle: {},
          compound: {
            initial: 'child',
            run: () => ({ at: 'target', data: incC }),
            states: { child: { run: () => ({ data: { flag: true } }) } },
          },
          raising: {
            run: ({ raise }) => {
              raise({ type: 'SET' })
              return { at: 'target', data: incC }
            },
          },
          target: shared.target,
        },
      })
      const asyncMachine = forNet()<RollbackShape, RollbackEvent>()({
        ...shared,
        states: {
          idle: {},
          compound: {
            initial: 'child',
            run: async () => ({ at: 'target', data: incC }),
            failed: () => {},
            states: { child: { run: () => ({ data: { flag: true } }) } },
          },
          raising: {
            run: async ({ raise }) => {
              raise({ type: 'SET' })
              return { at: 'target', data: incC }
            },
            failed: () => {},
          },
          target: shared.target,
        },
      })

      const defects: Defect[] = []
      const sys = system({ side: 'backend', onDefect: (d) => defects.push(d) })
      for (const event of ['GO_COMPOUND', 'GO_RAISE'] as const) {
        const syncH = sys.start(`sync-${event}`, syncMachine)
        const asyncH = sys.start(`async-${event}`, asyncMachine)
        sys.send(syncH, { type: event })
        sys.send(asyncH, { type: event })
        await rest()
        strictEqual(sys.read(syncH).data.c, 0, `sync ${event} must not leak draft edit`)
        deepStrictEqual(sys.read(syncH), sys.read(asyncH), `sync vs async ${event}`)
      }
      strictEqual(defects.length, 4)
      sys.stop()
    },
  ],
  [
    'sync run does not evaluate target initial on stale data and calls initial and uncontested draft once',
    async () => {
      type SingleShape = {
        data: { flag: boolean; c: number }
        states: {
          idle: {}
          compoundPlain: { states: { child: {} } }
          compoundDraft: { states: { child: {} } }
          directDraft: {}
          target: { states: { yes: { data: { extra: number } } } }
        }
      }
      type SingleEvent = { type: 'PLAIN' } | { type: 'DRAFT' } | { type: 'DIRECT' }
      const base = (calls: { initial: number; draft: number }) => ({
        data: { flag: false, c: 0 },
        initial: 'idle' as const,
        on: {
          PLAIN: () => ({ at: 'compoundPlain' as const }),
          DRAFT: () => ({ at: 'compoundDraft' as const }),
          DIRECT: () => ({ at: 'directDraft' as const }),
        },
        target: {
          initial: (d: { readonly flag: boolean }) => {
            calls.initial++
            if (!d.flag) throw new Error('stale data')
            return 'yes' as const
          },
          states: { yes: { data: { extra: 0 } } },
        },
      })
      const makeSync = (calls: { initial: number; draft: number }) => {
        const b = base(calls)
        return forNet()<SingleShape, SingleEvent>()({
          data: b.data,
          initial: b.initial,
          on: b.on,
          states: {
            idle: {},
            compoundPlain: {
              initial: 'child',
              run: () => ({ at: 'target', data: { c: 1, extra: 7 } }),
              states: { child: { run: () => ({ data: { flag: true } }) } },
            },
            compoundDraft: {
              initial: 'child',
              run: () => ({
                at: 'target',
                data: (d) => {
                  d.c += 1
                },
              }),
              states: { child: { run: () => ({ data: { flag: true } }) } },
            },
            directDraft: {
              run: () => ({
                at: 'target',
                data: (d) => {
                  calls.draft++
                  d.flag = true
                  d.c = 2
                },
              }),
            },
            target: b.target,
          },
        })
      }
      const makeAsync = (calls: { initial: number; draft: number }) => {
        const b = base(calls)
        return forNet()<SingleShape, SingleEvent>()({
          data: b.data,
          initial: b.initial,
          on: b.on,
          states: {
            idle: {},
            compoundPlain: {
              initial: 'child',
              run: async () => ({ at: 'target', data: { c: 1, extra: 7 } }),
              failed: () => {},
              states: { child: { run: () => ({ data: { flag: true } }) } },
            },
            compoundDraft: {
              initial: 'child',
              run: async () => ({
                at: 'target',
                data: (d) => {
                  d.c += 1
                },
              }),
              failed: () => {},
              states: { child: { run: () => ({ data: { flag: true } }) } },
            },
            directDraft: {
              run: async () => ({
                at: 'target',
                data: (d) => {
                  calls.draft++
                  d.flag = true
                  d.c = 2
                },
              }),
              failed: () => {},
            },
            target: b.target,
          },
        })
      }

      const sys = system({ side: 'backend' })
      for (const event of ['PLAIN', 'DRAFT', 'DIRECT'] as const) {
        const syncCalls = { initial: 0, draft: 0 }
        const asyncCalls = { initial: 0, draft: 0 }
        const syncH = sys.start(`sync-${event}`, makeSync(syncCalls))
        const asyncH = sys.start(`async-${event}`, makeAsync(asyncCalls))
        sys.send(syncH, { type: event })
        sys.send(asyncH, { type: event })
        await rest()
        strictEqual(sys.read(syncH).at, 'target.yes', `sync ${event}`)
        deepStrictEqual(sys.read(syncH), sys.read(asyncH), `sync vs async ${event}`)
        strictEqual(syncCalls.initial, 1, `sync ${event} calls initial once`)
        strictEqual(asyncCalls.initial, 1, `async ${event} calls initial once`)
        if (event === 'DIRECT') strictEqual(syncCalls.draft, 1, 'uncontested sync draft runs once')
      }
      sys.stop()
    },
  ],
  [
    'sync run refused move is refused at its turn without rolling back run writes/sayings, while sync throw rolls them back',
    () => {
      for (const kind of ['stray-static-compound', 'bad-draft-target', 'sync-throw'] as const) {
        let committed = false
        let wrote = false
        const defects: Defect[] = []
        const sys = system({
          side: 'backend',
          onDefect: (d) => defects.push(d),
          transact: (fn) => {
            const before = wrote
            try {
              return fn()
            } catch (error) {
              wrote = before
              throw error
            }
          },
        })
        const m = forNet()<
          {
            data: { n: number }
            states: { idle: {}; bad: {}; outer: { states: { inner: {} } } }
          },
          { type: 'GO' } | { type: 'MARK' }
        >()({
          data: { n: 0 },
          initial: 'idle',
          on: {
            GO: () => ({ at: 'bad' }),
            MARK: () => {
              committed = true
              return { data: { n: 1 } }
            },
          },
          states: {
            idle: {},
            outer: { initial: 'inner', states: { inner: {} } },
            bad: {
              run: ({ raise }) => {
                wrote = true
                raise({ type: 'MARK' })
                if (kind === 'sync-throw') throw new Error('sync boom')
                if (kind === 'stray-static-compound') return { at: 'outer', data: { nope: 1 } } as never
                return {
                  at: 'missing' as never,
                  data: (d) => {
                    d.n = 99
                  },
                }
              },
            },
          },
        })
        const h = sys.start(`sync-refuse-${kind}`, m)
        sys.send(h, { type: 'GO' })
        if (kind === 'sync-throw') {
          strictEqual(wrote, false, kind)
          strictEqual(committed, false, kind)
          deepStrictEqual(sys.read(h), { at: 'bad', data: { n: 0 } }, kind)
        } else {
          strictEqual(wrote, true, kind)
          strictEqual(committed, true, kind)
          deepStrictEqual(sys.read(h), { at: 'bad', data: { n: 1 } }, kind)
          ok(
            defects[0]!.message.includes(
              kind === 'stray-static-compound' ? 'will have no field nope at outer' : 'has no state missing to go to',
            ),
            defects[0]!.message,
          )
        }
        strictEqual(defects.length, 1, kind)
        sys.stop()
      }
    },
  ],
  [
    'refused start and move do not deep-freeze caller mutable input objects while still freezing what initial sees',
    () => {
      const defects: Defect[] = []
      const when = new Date(0)
      const nullDict = Object.assign(Object.create(null) as Record<string, number>, { k: 3 })
      const startNested = { x: 1 }
      const startList = [{ y: 2 }]
      let sawFrozenInInitial = false
      const refusedStart = {
        def: {
          data: { nested: given, list: given, dict: given, when: given },
          initial: (d: {
            nested: { x: number }
            list: Array<{ y: number }>
            dict: Record<string, number>
            when: Date
          }) => {
            sawFrozenInInitial =
              Object.isFrozen(d) &&
              Object.isFrozen(d.nested) &&
              Object.isFrozen(d.list) &&
              Object.isFrozen(d.list[0]) &&
              Object.isFrozen(d.dict) &&
              d.when === when
            return 'missing'
          },
          states: { a: {} },
        },
      }
      const sys = system({ side: 'backend', onDefect: (d) => defects.push(d) })
      throws(
        () =>
          sys.start('refused', refusedStart as never, { nested: startNested, list: startList, dict: nullDict, when }),
        /refused has no state missing to start at/,
      )
      strictEqual(sawFrozenInInitial, true)
      strictEqual(Object.isFrozen(startNested), false)
      strictEqual(Object.isFrozen(startList), false)
      strictEqual(Object.isFrozen(startList[0]), false)
      strictEqual(Object.isFrozen(nullDict), false)
      startNested.x = 10
      startList[0]!.y = 20
      nullDict.k = 30
      strictEqual(startNested.x, 10)
      strictEqual(startList[0]!.y, 20)
      strictEqual(nullDict.k, 30)

      // Refused move (stray field after function initial runs) also leaves caller's mutable input unfrozen.
      const moveNested = { x: 1 }
      const moveList = [{ y: 2 }]
      const machine = {
        def: {
          data: { nested: { x: 0 }, list: [{ y: 0 }] },
          initial: 'idle',
          on: {
            BAD_MOVE: () => ({ at: 'target', data: { nested: moveNested, list: moveList, stray: 1 } }),
          },
          states: {
            idle: {},
            target: {
              initial: (d: { nested: { x: number }; list: Array<{ y: number }> }) =>
                Object.isFrozen(d.nested) && Object.isFrozen(d.list[0]) ? 'a' : 'b',
              states: { a: {}, b: {} },
            },
          },
        },
      }
      const h = sys.start('m', machine as never)
      sys.send(h as never, { type: 'BAD_MOVE' } as never)
      deepStrictEqual(sys.read(h as never), { at: 'idle', data: { nested: { x: 0 }, list: [{ y: 0 }] } })
      strictEqual(defects.length, 1)
      ok(defects[0]!.message.includes('will have no field stray at target'))
      strictEqual(Object.isFrozen(moveNested), false)
      strictEqual(Object.isFrozen(moveList), false)
      strictEqual(Object.isFrozen(moveList[0]), false)
      moveNested.x = 99
      strictEqual(moveNested.x, 99)
      sys.stop()
    },
  ],
  [
    'frozenCopy preserves cycles, null-prototype objects, and skips Object.prototype and Array.prototype',
    () => {
      const circ: Record<string, unknown> = { tag: 'ok' }
      circ.self = circ
      const circArr: unknown[] = ['ok']
      circArr.push(circArr)
      const nullDict = Object.assign(Object.create(null) as Record<string, number>, { k: 3 })
      const plain = { v: 1 }
      let inspected = false
      const refused = {
        def: {
          data: { circ: given, circArr: given, nullDict: given, plain: given, objProto: given, arrProto: given },
          initial: (d: {
            circ: Record<string, unknown>
            circArr: unknown[]
            nullDict: Record<string, number>
            plain: { v: number }
            objProto: object
            arrProto: object
          }) => {
            inspected =
              d.circ !== circ &&
              d.circ.self === d.circ &&
              d.circ.tag === 'ok' &&
              Object.isFrozen(d.circ) &&
              d.circArr !== circArr &&
              d.circArr[0] === 'ok' &&
              d.circArr[1] === d.circArr &&
              Object.isFrozen(d.circArr) &&
              d.nullDict !== nullDict &&
              Object.getPrototypeOf(d.nullDict) === null &&
              d.nullDict.k === 3 &&
              Object.isFrozen(d.nullDict) &&
              d.plain !== plain &&
              Object.getPrototypeOf(d.plain) === Object.prototype &&
              d.plain.v === 1 &&
              Object.isFrozen(d.plain) &&
              d.objProto === Object.prototype &&
              d.arrProto === Array.prototype
            return 'missing'
          },
          states: { a: {} },
        },
      }
      const sys = system({ side: 'backend' })
      throws(
        () =>
          sys.start('refused', refused as never, {
            circ,
            circArr,
            nullDict,
            plain,
            objProto: Object.prototype,
            arrProto: Array.prototype,
          }),
        /refused has no state missing to start at/,
      )
      strictEqual(inspected, true)
      strictEqual(Object.isFrozen(circ), false)
      strictEqual(Object.isFrozen(circArr), false)
      strictEqual(Object.isFrozen(nullDict), false)
      strictEqual(Object.isFrozen(plain), false)
      strictEqual(Object.isFrozen(Object.prototype), false)
      strictEqual(Object.isFrozen(Array.prototype), false)

      const accepted = {
        def: {
          data: { circ: given, circArr: given, nullDict: given },
          initial: (d: { circ: Record<string, unknown>; circArr: unknown[]; nullDict: Record<string, number> }) =>
            d.circ.self === d.circ &&
            d.circArr[1] === d.circArr &&
            Object.getPrototypeOf(d.nullDict) === null &&
            d.nullDict.k === 3
              ? 'a'
              : 'b',
          states: { a: {}, b: {} },
        },
      }
      const h = sys.start('ok', accepted as never, { circ, circArr, nullDict })
      const snap = sys.read(h as never) as {
        at: string
        data: { circ: Record<string, unknown>; circArr: unknown[]; nullDict: Record<string, number> }
      }
      strictEqual(snap.at, 'a')
      strictEqual(snap.data.circ.self, snap.data.circ)
      strictEqual(snap.data.circArr[1], snap.data.circArr)
      strictEqual(Object.getPrototypeOf(snap.data.nullDict), null)
      sys.stop()
    },
  ],
  [
    'workOut updates a plain __proto__ data field via put without mutating the data prototype',
    () => {
      const protoState = {
        def: {
          data: { ['__proto__']: { tag: 'first' } },
          on: {
            UPDATE: () => ({ data: { ['__proto__']: { tag: 'second' } } }),
          },
        },
      }
      const sys = system({ side: 'backend' })
      const h = sys.start('protoField', protoState as never)
      sys.send(h as never, { type: 'UPDATE' } as never)
      const data = (sys.read(h as never) as { data: Record<string, unknown> }).data
      strictEqual(Object.getPrototypeOf(data), Object.prototype)
      strictEqual(Object.hasOwn(data, '__proto__'), true)
      deepStrictEqual(Object.getOwnPropertyDescriptor(data, '__proto__')?.value, { tag: 'second' })
      sys.stop()
    },
  ],
  [
    'frozenCopy handles getters that delete later properties on plain objects and arrays without throwing',
    () => {
      const deleting: unknown[] & { extra?: number } = Object.assign(Array.from({ length: 2 }), { extra: 9 })
      Object.defineProperty(deleting, '0', {
        configurable: true,
        enumerable: true,
        get() {
          delete deleting[0]
          delete deleting[1]
          delete deleting.extra
          return { x: 1 }
        },
      })
      Object.defineProperty(deleting, '1', {
        configurable: true,
        enumerable: true,
        value: { x: 2 },
      })
      const deletingObj: Record<string, unknown> = {
        get a() {
          delete deletingObj.b
          return 1
        },
        b: 2,
      }
      const withGiven = forNet()<{
        data: { items: unknown[]; obj: Record<string, unknown> }
        states: { a: {}; b: {} }
      }>()({
        data: { items: given, obj: given },
        initial: (data) => {
          deepStrictEqual(data.items[0], { x: 1 })
          strictEqual(1 in data.items, false)
          strictEqual('extra' in data.items, false)
          strictEqual(data.obj.a, 1)
          strictEqual('b' in data.obj, false)
          return 'a'
        },
        states: { a: {}, b: {} },
      })
      const defects: Defect[] = []
      const sys2 = system({ side: 'backend', onDefect: (d) => defects.push(d) })
      const h2 = sys2.start('g', withGiven, { items: deleting, obj: deletingObj })
      strictEqual(sys2.read(h2).at, 'a')
      strictEqual(defects.length, 0)
      sys2.stop()
    },
  ],
  [
    'sync run returning a move after defer() stops its state logs no spurious result entry',
    () => {
      const logs: StepLog[] = []
      let sysRef!: System
      let handleRef!: Handle<unknown, never, {}>
      const m = forNet()<{ states: { a: {}; b: {} } }>()({
        initial: 'a',
        states: {
          a: {
            run: ({ defer }) => {
              defer(() => {
                sysRef.stop(handleRef)
              })
              return { at: 'b' }
            },
          },
          b: {},
        },
      })
      sysRef = system({ side: 'backend', log: (s) => logs.push(s) })
      handleRef = sysRef.start('m', m)
      sysRef.stop()
      deepStrictEqual(
        logs.flatMap((s) => s.handled.filter((h) => h.kind === 'result')),
        [],
      )
    },
  ],
]

async function makeBadResolverFixture() {
  type SvcAsks = { PING: { args: {}; answer: string }; SAVE: { args: {}; answer: string } }
  type Net = {
    systems: {
      badThrow: { events: { type: 'GO' }; asks: SvcAsks }
      badEmpty: { events: { type: 'GO' }; asks: SvcAsks }
      badType: { events: { type: 'GO' }; asks: SvcAsks }
      good: { events: { type: 'GO' }; asks: SvcAsks }
    }
    surfaces: { badSurf: { events: { type: 'HI' } }; goodSurf: { events: { type: 'HI' } } }
    views: { badView: { all: { args: {}; result: string } }; goodView: { all: { args: {}; result: string } } }
  }
  const netState = forNet<Net>((name: string): string => {
    if (name === 'badThrow' || name === 'badSurf' || name === 'badView') throw new Error(`boom:${name}`)
    if (name === 'badEmpty') return ''
    if (name === 'badType') return 123 as unknown as string
    return `pack/${name}`
  })
  const goodTells: string[] = []
  const goodSurfTells: string[] = []
  const followedFeatures: string[] = []
  const defects: Defect[] = []
  const goodSvc = netState<{}, { type: 'GO' }, SvcAsks>()({
    on: { GO: () => void goodTells.push('good') },
    answers: { PING: () => 'pong', SAVE: () => 'saved' },
  })
  const broadcaster = netState<{}, { type: 'SEND_BOTH' }>()({
    on: {
      SEND_BOTH: (_, { broadcast }) => {
        broadcast('badSurf', { type: 'HI' })
        broadcast('goodSurf', { type: 'HI' })
      },
    },
  })
  const goodSurf = netState<{}, { type: 'HI' }>()({ on: { HI: () => void goodSurfTells.push('HI') } })
  let askOutcome: unknown
  let capturedAsk: ((to: 'badThrow', name: 'PING', args: {}) => Promise<unknown>) | undefined
  let brokenFollowUpdates = 0
  let brokenLoadArgs = 0
  let brokenLoadDone = 0
  const panel = netState<
    {
      data: { goodView: string; goodLoad: string; goodCall: string; rev: number }
      calls: { badCall: 'single'; emptyCall: 'single'; goodCall: 'single' }
    },
    { type: 'FIRE' } | { type: 'BUMP' }
  >()({
    data: { goodView: '', goodLoad: '', goodCall: '', rev: 0 },
    follows: (follow) => ({
      broken: follow('badView', 'all', {
        updated: () => {
          brokenFollowUpdates += 1
          return undefined
        },
      }),
      healthy: follow('goodView', 'all', { updated: (u) => (u.ok ? { data: { goodView: u.value } } : undefined) }),
    }),
    loads: (load) => ({
      broken: load('badThrow', 'PING', {
        from: ['rev'],
        args: () => {
          brokenLoadArgs += 1
          return {}
        },
        done: () => {
          brokenLoadDone += 1
          return undefined
        },
      }),
      empty: load('badEmpty', 'PING', {
        from: ['rev'],
        args: () => {
          brokenLoadArgs += 1
          return {}
        },
        done: () => {
          brokenLoadDone += 1
          return undefined
        },
      }),
      healthy: load('good', 'PING', {
        from: ['rev'],
        done: (o) => (o.ok ? { data: { goodLoad: o.value } } : undefined),
      }),
    }),
    calls: ({ single }) => ({
      badCall: single('badThrow', 'SAVE', { done: () => undefined }),
      emptyCall: single('badEmpty', 'SAVE', { done: () => undefined }),
      goodCall: single('good', 'SAVE', { done: (o) => (o.ok ? { data: { goodCall: o.value } } : undefined) }),
    }),
    run: async ({ ask }) => {
      capturedAsk = ask as typeof capturedAsk
      askOutcome = await ask('badThrow', 'PING', {})
    },
    failed: () => {},
    on: {
      FIRE: (_, { tell, call }) => {
        tell('badThrow', { type: 'GO' })
        tell('badEmpty', { type: 'GO' })
        tell('badType', { type: 'GO' })
        tell({ surface: 'badSurf' }, { type: 'HI' })
        tell('good', { type: 'GO' })
        tell({ surface: 'goodSurf' }, { type: 'HI' })
        call('badCall')
        call('emptyCall')
        call('goodCall')
      },
      BUMP: (_, { data }) => ({ data: { rev: data.rev + 1 } }),
    },
  })
  const backendSteps: StepLog[] = []
  const winSteps: StepLog[] = []
  const backend = system({
    side: 'backend',
    onDefect: (d) => defects.push(d),
    log: (step) => backendSteps.push(step),
    views: (feature, _view, _args, updated) => {
      followedFeatures.push(feature)
      updated({ ok: true, value: `v:${feature}` })
      return () => {}
    },
  })
  backend.start('pack/good', goodSvc)
  const bH = backend.start('pack/broadcaster', broadcaster)
  const win = system({ side: 'window', onDefect: (d) => defects.push(d), log: (step) => winSteps.push(step) })
  connect(win, backend)
  win.start('pack/goodSurf', goodSurf)
  const panelH = win.start('pack/panel', panel)
  win.send(panelH, { type: 'FIRE' })
  backend.send(bH, { type: 'SEND_BOTH' })
  await rest()
  return {
    win,
    backend,
    panelH,
    goodTells,
    goodSurfTells,
    followedFeatures,
    defects,
    backendSteps,
    winSteps,
    askOutcome,
    capturedAsk,
    get brokenFollowUpdates() {
      return brokenFollowUpdates
    },
    get brokenLoadArgs() {
      return brokenLoadArgs
    },
    get brokenLoadDone() {
      return brokenLoadDone
    },
    stop: () => {
      win.stop()
      backend.stop()
    },
  }
}

function makeProtoKernelFixture() {
  type ProtoNet = {
    systems: { svc: { events: never; asks: { WORK: { args: { k: string }; answer: string } } } }
    surfaces: {}
    views: {}
  }
  const protoNet = forNet<ProtoNet>()
  const svc = protoNet<{}, never, ProtoNet['systems']['svc']['asks']>()({
    answers: { WORK: () => new Promise(() => {}) },
  })
  const protoLogs: StepLog[] = []
  const subSeen: Array<{
    fields: Readonly<Record<string, readonly string[]>>
    changes: Readonly<Record<string, { moved: boolean; pending: boolean; armed: boolean }>>
  }> = []
  const protoDefects: string[] = []
  const psys = system<ProtoNet>({
    side: 'backend',
    clock: { now: () => 0, after: () => () => {} },
    log: (step) => protoLogs.push(step),
    onDefect: (d) => protoDefects.push(d.message),
  })
  psys.subscribe((_, f, c) => {
    subSeen.push({ fields: f, changes: c })
  })
  psys.start('svc', svc)
  return { psys, protoNet, protoLogs, subSeen, protoDefects }
}

await runChecks([...checks, ...moves])
