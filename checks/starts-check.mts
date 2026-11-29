// The states a state starts. They are declared, and which of them run follows from the data: nothing starts or
// stops one by hand. So starting is part of a change, in its step, and what runs cannot disagree with the data.
//
//   npx vitest run starts
import { deepStrictEqual, ok, strictEqual, throws } from 'node:assert'
import { explore, type Schedule } from '@apackdev/orderings'
import { run, system } from './checks.mts'
import { answered, given, forNet, type Each } from '../src/index.ts'
import { nextTurn } from '../src/turn.ts'

export const state = forNet()
const turns = (count: number): Promise<void> =>
  new Promise((resolve) => {
    let left = count
    const tick = (): void => {
      if (left-- <= 0) resolve()
      else nextTurn(tick)
    }
    tick()
  })

// ── a card: one for each item on the board ──────────────────────────────────────────────────────────────────────────

type CardEvent = { type: 'BUMP' }
type CardAsks = { LABEL: { args: {}; answer: string }; SLOWLY: { args: {}; answer: string } }
type Card = {
  data: { id: string; label: string; bumps: number }
  /** What it tells the board, which started it. */
  reports: { type: 'CARD_BUMPED'; bumps: number }
}
export const card = (log: string[]) =>
  state<Card, CardEvent, CardAsks>()({
    // Which card it is and what it says are given by whoever starts it. How often it was bumped is its own.
    data: { id: given, label: given, bumps: 0 },
    run({ data, onExit }) {
      const { id } = data
      log.push(`started ${id}`)
      onExit(() => {
        log.push(`stopped ${id}`)
      })
    },
    on: {
      BUMP: (_, { data, report }) => {
        report({ type: 'CARD_BUMPED', bumps: data.bumps + 1 })
        return { data: { bumps: data.bumps + 1 } }
      },
    },
    answers: {
      LABEL: (_, { data }) => data.label,
      SLOWLY: async (_, { data }) => {
        await turns(20)
        return data.label
      },
    },
  })

/** Started by the board only while it is open, and given the board's title as it is then. */
export const helper = (log: string[]) =>
  state<{ data: { title: string } }, never>()({
    data: { title: given },
    run({ data, onExit }) {
      log.push(`started helper for ${data.title}`)
      onExit(() => {
        log.push('stopped helper')
      })
    },
  })

// ── the board ───────────────────────────────────────────────────────────────────────────────────────────────────────

export type BoardEvent =
  | { type: 'ADD'; id: string; label: string }
  | { type: 'REMOVE'; id: string }
  | { type: 'RETITLE'; title: string }
  | { type: 'BUMP'; id: string }
  | { type: 'CLOSE' }
  | { type: 'OPEN' }
  | { type: 'ADD_THEN_BUMP'; id: string; label: string }
  | { type: 'AGAIN'; id: string; how: 'one handler' | 'two events' }
  | { type: 'BRIEFLY'; id: string; label: string }
  // from a card it started
  | { type: 'CARD_BUMPED'; bumps: number; from: string }
export type BoardAsks = {
  /** Adds an item once its work is done, and refuses if one is there by then. */
  ADD_LATER: { args: { id: string; label: string }; answer: 'added'; refuses: 'exists' }
  /** Asks the card for its label, and says how that went. */
  LABEL_OF: { args: { id: string }; answer: string }
  SLOWLY_OF: { args: { id: string }; answer: string }
}
export type Board = {
  data: { title: string; items: Record<string, string>; lastBump: string | null }
  starts: { card: Each<ReturnType<typeof card>> }
  states: { open: { starts: { helper: ReturnType<typeof helper> } }; closed: {} }
}

const board = (log: string[], work: (label: string) => Promise<unknown> = () => turns(4)) =>
  state<Board, BoardEvent, BoardAsks>()({
    data: { title: 'Board', items: {}, lastBump: null },
    initial: 'open',

    starts: (start) => ({
      // A card for each item, told which it is and what it says.
      card: start(card(log), { each: 'items', given: (id, data) => ({ id, label: data.items[id]! }) }),
    }),

    on: {
      ADD: ({ id, label }) => ({
        data: (d) => {
          d.items[id] = label
        },
      }),
      REMOVE: ({ id }) => ({
        data: (d) => {
          delete d.items[id]
        },
      }),
      RETITLE: ({ title }) => ({ data: { title } }),
      BUMP: ({ id }, { tell, child }) => {
        tell(child('card', id), { type: 'BUMP' })
      },
      CLOSE: () => ({ at: 'closed' }),
      OPEN: () => ({ at: 'open' }),
      // Tells itself to add an item and then to bump it: two more things in the step this one is handled in.
      ADD_THEN_BUMP: ({ id, label }, { raise }) => {
        raise({ type: 'ADD', id, label })
        raise({ type: 'BUMP', id })
      },
      CARD_BUMPED: ({ bumps, from }) => ({ data: { lastBump: `${from} to ${bumps}` } }),
      // Takes an item out and puts it back, in one handler or as two things it tells itself.
      AGAIN: ({ id, how }, { data, raise }) => {
        const label = data.items[id]!
        if (how === 'one handler')
          return {
            data: (d) => {
              delete d.items[id]
              d.items[id] = label
            },
          }
        raise({ type: 'REMOVE', id })
        raise({ type: 'ADD', id, label })
      },
      // Puts an item in, bumps it, and takes it out again, all in the step this is handled in.
      BRIEFLY: ({ id, label }, { raise }) => {
        raise({ type: 'ADD', id, label })
        raise({ type: 'BUMP', id })
        raise({ type: 'REMOVE', id })
      },
    },

    answers: {
      ADD_LATER: async ({ id, label }, { refuse }) => {
        await work(`adding ${label}`)
        return answered('added' as const, {
          data: (d) => {
            if (id in d.items) throw refuse('exists', `There is already a ${id}.`)
            d.items[id] = label
          },
        })
      },
      LABEL_OF: async ({ id }, { ask, child }) => {
        const label = await ask(child('card', id), 'LABEL', {})
        return label.ok ? label.value : label.failure.kind
      },
      SLOWLY_OF: async ({ id }, { ask, child }) => {
        const label = await ask(child('card', id), 'SLOWLY', {})
        return label.ok ? label.value : label.failure.kind
      },
    },

    states: {
      open: { starts: (start) => ({ helper: start(helper(log), { given: (data) => ({ title: data.title }) }) }) },
      closed: {},
    },
  })

const wired = () => {
  const log: string[] = []
  const defects: string[] = []
  const looked: string[] = []
  const ignored: string[] = []
  const sys = system({
    side: 'backend',
    trace: (line) => {
      if (line.startsWith('DEFECT')) defects.push(line)
      if (line.includes('looked at')) looked.push(line)
      if (line.includes(' ignored ')) ignored.push(line)
    },
  })
  const it = sys.start('board', board(log))
  const steps: string[][] = []
  sys.subscribe((changed) => {
    steps.push([...changed].sort())
  })
  const cards = (): Record<string, unknown> =>
    Object.fromEntries(
      Object.entries(sys.snapshot())
        .filter(([ref]) => ref.startsWith('board/card/'))
        .map(([ref, value]) => [ref.slice('board/card/'.length), (value as { data: unknown }).data]),
    )
  return {
    sys,
    it,
    log,
    defects,
    looked,
    ignored,
    steps,
    cards,
    send: (event: BoardEvent): void => sys.send(it, event),
    now: () => sys.read(it),
  }
}

// ── a shelf: cards for what it holds from the start, and beside them a helper started as it is ────────────────────────────

type Pinger = { data: { pings: number; ready: boolean }; reports: { type: 'PINGED'; pings: number } }
/** Needs nothing given, so it is started as it is. Its work says at once that it is ready. */
export const pinger = state<Pinger, { type: 'PING' }>()({
  data: { pings: 0, ready: false },
  run: () => ({ data: { ready: true } }),
  on: {
    PING: (_, { data, report }) => {
      report({ type: 'PINGED', pings: data.pings + 1 })
      return { data: { pings: data.pings + 1 } }
    },
  },
})
type ShelfEvent =
  | { type: 'ADD'; id: string; label: string }
  | { type: 'PING_HELPER' }
  | { type: 'READ'; id: string }
  | { type: 'WHERE' }
  | { type: 'BUMP_AND_REMOVE'; id: string }
  | { type: 'CLOSE' }
  | { type: 'PINGED'; pings: number; from: string }
type Shelf = {
  data: { items: Record<string, string>; read: string | null; pinged: number }
  states: { open: { starts: { card: Each<ReturnType<typeof card>>; helper: typeof pinger } }; closed: {} }
}
/** A card is started inside open, so a handler at the top names it the way a component does, by name and key. */
const cardOf = (child: unknown, id: string): never => (child as (name: string, key: string) => never)('card', id)
const helperOf = (child: unknown): never => (child as (name: string) => never)('helper')
const shelf = (log: string[]) =>
  state<Shelf, ShelfEvent>()({
    // It holds two items from the start.
    data: { items: { a: 'Alpha', b: 'Beta' }, read: null, pinged: 0 },
    initial: 'open',
    // Tells a card in the very step the shelf starts in, before the card has started.
    run: ({ tell, child }) => {
      tell(cardOf(child, 'a'), { type: 'BUMP' })
    },
    on: {
      ADD: ({ id, label }) => ({
        data: (d) => {
          d.items[id] = label
        },
      }),
      PING_HELPER: (_, { tell, child }) => {
        tell(helperOf(child), { type: 'PING' })
      },
      READ: ({ id }, { read, child }) => ({
        data: { read: (read(cardOf(child, id)) as { data: { label: string } }).data.label },
      }),
      WHERE: (_, { snapshot }) => ({ data: { read: snapshot.at } }),
      // Tells a card something and takes its item away, in one handler: the card changes and stops in the same step.
      BUMP_AND_REMOVE: ({ id }, { tell, child }) => {
        tell(cardOf(child, id), { type: 'BUMP' })
        return {
          data: (d) => {
            delete d.items[id]
          },
        }
      },
      CLOSE: () => ({ at: 'closed' }),
      PINGED: ({ pings }) => ({ data: { pinged: pings } }),
    },
    states: {
      // The helper beside the cards: one started as it is, among many started by key.
      open: {
        starts: (start) => ({
          card: start(card(log), { each: 'items', given: (id, data) => ({ id, label: data.items[id]! }) }),
          helper: pinger,
        }),
      },
      closed: {},
    },
  })
const shelved = () => {
  const log: string[] = []
  const defects: string[] = []
  const sys = system({
    side: 'backend',
    trace: (line) => {
      if (line.startsWith('DEFECT')) defects.push(line)
    },
  })
  const it = sys.start('shelf', shelf(log))
  const read = (ref: string): Record<string, unknown> | undefined =>
    (sys.snapshot()[ref] as { data: Record<string, unknown> } | undefined)?.data
  return {
    sys,
    it,
    log,
    defects,
    read,
    send: (event: ShelfEvent): void => sys.send(it, event),
    now: () => sys.read(it),
  }
}

const shelfChecks: Array<[string, () => Promise<void>]> = [
  [
    'what a state holds from the start starts its states at once, and what it tells one in that step reaches it',
    async () => {
      const it = shelved()
      deepStrictEqual(it.log, ['started a', 'started b'])
      deepStrictEqual([it.read('shelf/card/a')?.bumps, it.read('shelf/card/b')?.bumps], [1, 0])
      deepStrictEqual(it.defects, [])
    },
  ],
  [
    'a state named in starts as it is, with nothing to give, is started, and what it says at once is made',
    async () => {
      const it = shelved()
      deepStrictEqual(it.read('shelf/helper'), { pings: 0, ready: true })
    },
  ],
  [
    'what a state starts as it is goes on while the keys of another field change',
    async () => {
      const it = shelved()
      it.send({ type: 'PING_HELPER' })
      it.send({ type: 'ADD', id: 'c', label: 'Gamma' })
      deepStrictEqual(it.read('shelf/helper'), { pings: 1, ready: true })
    },
  ],
  [
    'a handler reaches a state it starts by its name alone, and one of many by name and key',
    async () => {
      const it = shelved()
      it.send({ type: 'PING_HELPER' })
      deepStrictEqual([it.read('shelf/helper')?.pings, it.now().data.pinged], [1, 1])
      it.send({ type: 'READ', id: 'b' })
      strictEqual(it.now().data.read, 'Beta')
    },
  ],
  [
    "a handler's snapshot is the state's value as it is",
    async () => {
      const it = shelved()
      it.send({ type: 'WHERE' })
      strictEqual(it.now().data.read, 'open')
    },
  ],
  [
    'a state told something and stopped in the same step is stopped, and nothing breaks',
    async () => {
      const it = shelved()
      it.send({ type: 'BUMP_AND_REMOVE', id: 'a' })
      strictEqual(it.read('shelf/card/a'), undefined)
      deepStrictEqual(it.log, ['started a', 'started b', 'stopped a'])
      deepStrictEqual(it.defects, [])
    },
  ],
  [
    'leaving a state stops what it started, the last started first',
    async () => {
      const it = shelved()
      it.send({ type: 'ADD', id: 'c', label: 'Gamma' })
      it.log.length = 0
      it.send({ type: 'CLOSE' })
      deepStrictEqual(it.log, ['stopped c', 'stopped b', 'stopped a'])
    },
  ],
  [
    'a state started by nothing that reports has nobody to report to, and its change is made all the same',
    async () => {
      const sys = system({ side: 'backend' })
      const alone = sys.start('alone', pinger)
      sys.send(alone, { type: 'PING' })
      strictEqual(sys.read(alone).data.pings, 1)
    },
  ],
  [
    'a root state started without what it has to be given throws before registering, running, or committing',
    async () => {
      const log: string[] = []
      let transactions = 0
      const sys = system({
        side: 'backend',
        transact: (fn) => {
          transactions++
          return fn()
        },
      })
      throws(() => sys.start('loose', card(log) as never), /loose cannot start without id/)
      throws(() => sys.start('partial', card(log), { id: 'p' } as never), /partial cannot start without label/)
      deepStrictEqual(log, [])
      deepStrictEqual(sys.snapshot(), Object.create(null))
      strictEqual(transactions, 0)
    },
  ],
  [
    'a child state started without what it has to be given is refused and reported without registering or running',
    async () => {
      const log: string[] = []
      const defects: string[] = []
      type BadParent = {
        data: { items: Record<string, string> }
        starts: { card: Each<ReturnType<typeof card>> }
      }
      const badParent = state<BadParent, never>()({
        data: { items: { a: 'Alpha' } },
        starts: (start) => ({ card: start(card(log), { each: 'items', given: (id) => ({ id }) as never }) }),
      })
      const sys = system({
        side: 'backend',
        trace: (line) => {
          if (line.startsWith('DEFECT')) defects.push(line)
        },
      })
      const parent = sys.start('bad', badParent)
      deepStrictEqual(defects, ['DEFECT: bad/card/a cannot start without label'])
      deepStrictEqual(log, [])
      strictEqual(sys.snapshot()['bad/card/a'], undefined)
      deepStrictEqual(sys.read(parent).data, { items: { a: 'Alpha' } })
      sys.stop()
    },
  ],
  [
    'a root state can be started with what it has to be given, and reads and runs with it from the first step',
    async () => {
      const log: string[] = []
      const defects: string[] = []
      const sys = system({
        side: 'backend',
        trace: (line) => {
          if (line.startsWith('DEFECT')) defects.push(line)
        },
      })
      const solo = sys.start('solo', card(log), { id: 'solo', label: 'First' })
      deepStrictEqual(sys.read(solo).data, { id: 'solo', label: 'First', bumps: 0 })
      deepStrictEqual(log, ['started solo'])
      sys.send(solo, { type: 'BUMP' })
      deepStrictEqual(sys.read(solo).data, { id: 'solo', label: 'First', bumps: 1 })
      const answer = await sys.ask(solo, 'LABEL', {})
      deepStrictEqual(answer, { ok: true, value: 'First' })
      sys.stop()
      deepStrictEqual(log, ['started solo', 'stopped solo'])
      deepStrictEqual(defects, [])
    },
  ],
  [
    'a root state started with given data freezes what it was given and feeds its own children from it',
    async () => {
      const log: string[] = []
      type Configured = {
        data: { title: string; tags: string[] }
        starts: { helper: ReturnType<typeof helper> }
      }
      const configured = state<Configured, never>()({
        data: { title: given, tags: given },
        starts: (start) => ({ helper: start(helper(log), { given: (data) => ({ title: data.title }) }) }),
      })
      const sys = system({ side: 'backend' })
      const tags = ['one']
      const root = sys.start('configured', configured, { title: 'Root', tags })
      deepStrictEqual(sys.read(root).data, { title: 'Root', tags: ['one'] })
      deepStrictEqual(log, ['started helper for Root'])
      ok(Object.isFrozen(sys.read(root).data.tags))
      sys.stop()
      deepStrictEqual(log, ['started helper for Root', 'stopped helper'])
    },
  ],
]

const checks: Array<[string, () => Promise<void>]> = [
  [
    'a state it starts runs while it is the case, stops when it is left, and starts anew when it is entered again',
    async () => {
      const { log, send, sys } = wired()
      deepStrictEqual(log, ['started helper for Board'])
      send({ type: 'CLOSE' })
      deepStrictEqual(log, ['started helper for Board', 'stopped helper'])
      send({ type: 'OPEN' })
      deepStrictEqual(log, ['started helper for Board', 'stopped helper', 'started helper for Board'])
      sys.stop()
    },
  ],
  [
    'a started state is given its data once, when it starts: a fact that changes is kept by whichever state owns it',
    async () => {
      const { log, send, sys } = wired()
      send({ type: 'RETITLE', title: 'Another' })
      deepStrictEqual((sys.snapshot()['board/helper'] as { data: unknown }).data, { title: 'Board' })
      send({ type: 'CLOSE' })
      send({ type: 'OPEN' })
      deepStrictEqual(log.at(-1), 'started helper for Another')
      sys.stop()
    },
  ],
  [
    'a key the field gains starts its state in that step, given what the data holds for it',
    async () => {
      const { send, cards, steps, sys } = wired()
      steps.length = 0
      send({ type: 'ADD', id: 'a', label: 'Alpha' })
      deepStrictEqual(steps, [['board', 'board/card/a']])
      deepStrictEqual(cards(), { a: { id: 'a', label: 'Alpha', bumps: 0 } })
      sys.stop()
    },
  ],
  [
    'a state started part-way through a step is there for what comes next in that step',
    async () => {
      const { send, cards, steps, sys, now } = wired()
      steps.length = 0
      send({ type: 'ADD_THEN_BUMP', id: 'a', label: 'Alpha' })
      deepStrictEqual(cards(), { a: { id: 'a', label: 'Alpha', bumps: 1 } })
      // And what the card says back is heard in that step too.
      strictEqual(now().data.lastBump, 'a to 1')
      deepStrictEqual(steps, [['board', 'board/card/a']])
      sys.stop()
    },
  ],
  [
    'a key the field loses stops its state: what it held is let go, and what it was answering is abandoned',
    async () => {
      const { send, cards, log, sys, it } = wired()
      send({ type: 'ADD', id: 'a', label: 'Alpha' })
      const slowly = sys.ask(it, 'SLOWLY_OF', { id: 'a' })
      send({ type: 'REMOVE', id: 'a' })
      deepStrictEqual(cards(), {})
      deepStrictEqual(
        log.filter((line) => line.endsWith(' a')),
        ['started a', 'stopped a'],
      )
      deepStrictEqual(await slowly, { ok: true, value: 'abandoned' })
      send({ type: 'ADD', id: 'b', label: 'Beta' })
      const direct = sys.ask(sys.child(it, 'card', 'b'), 'SLOWLY', {})
      send({ type: 'REMOVE', id: 'b' })
      const outcome = await direct
      ok(
        !outcome.ok &&
          outcome.failure.kind === 'abandoned' &&
          /stopped before answering/i.test(outcome.failure.message),
        JSON.stringify(outcome),
      )
      sys.stop()
    },
  ],
  [
    'a key taken out and put back within a step is a key that stayed, whichever way it was done',
    async () => {
      for (const how of ['one handler', 'two events'] as const) {
        const { send, cards, log, sys } = wired()
        send({ type: 'ADD', id: 'a', label: 'Alpha' })
        send({ type: 'BUMP', id: 'a' })
        send({ type: 'AGAIN', id: 'a', how })
        deepStrictEqual(cards(), { a: { id: 'a', label: 'Alpha', bumps: 1 } }, how)
        deepStrictEqual(
          log.filter((line) => line.endsWith(' a')),
          ['started a'],
          how,
        )
        sys.stop()
      }
    },
  ],
  [
    'a key put in and taken out within a step starts nothing, and what was sent to it reaches nothing',
    async () => {
      const { send, cards, log, ignored, steps, sys } = wired()
      steps.length = 0
      send({ type: 'BRIEFLY', id: 'z', label: 'Zed' })
      deepStrictEqual(
        log.filter((line) => line.endsWith(' z')),
        [],
      )
      deepStrictEqual(cards(), {})
      deepStrictEqual(ignored, ['board/card/z ignored BUMP'])
      // The step changed nothing: the item is not there, as it was not before.
      deepStrictEqual(
        steps.flat().filter((ref) => ref !== 'board'),
        [],
      )
      sys.stop()
    },
  ],
  [
    'a key that stays leaves its state as it is, whatever else changes',
    async () => {
      const { send, cards, log, sys } = wired()
      send({ type: 'ADD', id: 'a', label: 'Alpha' })
      send({ type: 'BUMP', id: 'a' })
      send({ type: 'BUMP', id: 'a' })
      send({ type: 'RETITLE', title: 'Another' })
      send({ type: 'ADD', id: 'b', label: 'Beta' })
      send({ type: 'CLOSE' })
      deepStrictEqual(cards(), { a: { id: 'a', label: 'Alpha', bumps: 2 }, b: { id: 'b', label: 'Beta', bumps: 0 } })
      deepStrictEqual(
        log.filter((line) => line.endsWith(' a')),
        ['started a'],
      )
      sys.stop()
    },
  ],
  [
    'which there are is looked at again only when that field changes',
    async () => {
      const { send, looked, sys } = wired()
      looked.length = 0
      send({ type: 'RETITLE', title: 'Another' })
      send({ type: 'RETITLE', title: 'And another' })
      deepStrictEqual(looked, [])
      send({ type: 'ADD', id: 'a', label: 'Alpha' })
      strictEqual(looked.length, 1)
      // The card changing is not the board's items changing.
      send({ type: 'BUMP', id: 'a' })
      strictEqual(looked.length, 1)
      sys.stop()
    },
  ],
  [
    'a started state reports to the state that started it, which hears which one it was',
    async () => {
      const { send, now, sys } = wired()
      send({ type: 'ADD', id: 'a', label: 'Alpha' })
      send({ type: 'ADD', id: 'b', label: 'Beta' })
      send({ type: 'BUMP', id: 'b' })
      strictEqual(now().data.lastBump, 'b to 1')
      send({ type: 'BUMP', id: 'a' })
      send({ type: 'BUMP', id: 'a' })
      strictEqual(now().data.lastBump, 'a to 2')
      sys.stop()
    },
  ],
  [
    'a state that is not running cannot be asked: the ask is answered `unavailable`',
    async () => {
      const { sys, it } = wired()
      deepStrictEqual(await sys.ask(it, 'LABEL_OF', { id: 'nobody' }), { ok: true, value: 'unavailable' })
      const direct = await sys.ask(sys.child(it, 'card', 'nobody'), 'LABEL', {})
      ok(
        !direct.ok && direct.failure.kind === 'unavailable' && direct.failure.message.includes('LABEL'),
        JSON.stringify(direct),
      )
      sys.stop()
    },
  ],
  [
    'a key that could not name a state is reported, and starts nothing',
    async () => {
      const { send, cards, defects, sys } = wired()
      send({ type: 'ADD', id: 'a/b', label: 'Slashed' })
      strictEqual(defects.length, 1)
      ok(defects[0]!.includes('a key cannot hold a slash'))
      deepStrictEqual(cards(), {})
      sys.stop()
    },
  ],
  [
    'stopping stops everything that was started, the last started first',
    async () => {
      const { send, log, sys } = wired()
      send({ type: 'ADD', id: 'a', label: 'Alpha' })
      send({ type: 'ADD', id: 'b', label: 'Beta' })
      log.length = 0
      sys.stop()
      deepStrictEqual(log, ['stopped b', 'stopped a', 'stopped helper'])
    },
  ],
  [
    'start refuses non-object given data, start substates with given or missing targets, duplicate refs, and post-limit starts',
    async () => {
      const sys = system({ side: 'backend', limit: 3 })
      throws(() => sys.start('c1', card([]), null as never), /non-object/)
      throws(() => sys.start('c2', card([]), 42 as never), /non-object/)
      throws(() => sys.start('c3', card([]), [] as never), /non-object/)
      const startWithGiven = { def: { initial: 'a', states: { a: { data: { note: given } } } } }
      throws(() => sys.start('bad1', startWithGiven as never), /cannot start at a without note/)
      const deepStartWithGiven = {
        def: {
          initial: 'outer',
          states: { outer: { initial: 'inner', states: { inner: { data: { note: given } } } } },
        },
      }
      throws(() => sys.start('badDeep', deepStartWithGiven as never), /cannot start at outer\.inner without note/)
      const missingStart = { def: { initial: 'missing', states: {} } }
      throws(() => sys.start('bad2', missingStart as never), /has no state missing to start at/)
      const missingStatesMap = { def: { initial: 'missing' } }
      throws(() => sys.start('bad3', missingStatesMap as never), /has no state missing to start at/)
      strictEqual('bad1' in sys.snapshot(), false)
      strictEqual('bad2' in sys.snapshot(), false)
      strictEqual('bad3' in sys.snapshot(), false)

      const h = sys.start('c', card([]), { id: 'a', label: 'Alpha' })
      throws(() => sys.start('c', card([]), { id: 'b', label: 'Beta' }), /already has a running state named c/)
      // Consume remaining steps up to limit (3): start was step 1, two bumps reach step 3.
      sys.send(h, { type: 'BUMP' })
      sys.send(h, { type: 'BUMP' })
      throws(() => sys.start('afterLimit', card([]), { id: 'z', label: 'Zed' }), /every step it is allowed/)
      strictEqual('afterLimit' in sys.snapshot(), false)
    },
  ],
  [
    'read(child(...)) returns undefined when the child is not running, and its snapshot when it is',
    async () => {
      const seen: Array<string | undefined> = []
      const reader = state<
        { data: { items: Record<string, string> }; starts: { card: Each<ReturnType<typeof card>> } },
        { type: 'PEEK'; id: string } | { type: 'ADD'; id: string; label: string }
      >()({
        data: { items: {} },
        starts: (start) => ({
          card: start(card([]), { each: 'items', given: (id, data) => ({ id, label: data.items[id]! }) }),
        }),
        on: {
          ADD: ({ id, label }) => ({
            data: (d) => {
              d.items[id] = label
            },
          }),
          PEEK: ({ id }, { read, child }) => {
            seen.push(read(child('card', id))?.data.label)
          },
        },
      })
      const sys = system({ side: 'backend' })
      const h = sys.start('r', reader)
      sys.send(h, { type: 'PEEK', id: 'missing' })
      sys.send(h, { type: 'ADD', id: 'a', label: 'Alpha' })
      sys.send(h, { type: 'PEEK', id: 'a' })
      deepStrictEqual(seen, [undefined, 'Alpha'])
    },
  ],
  [
    'calling sys.start() from inside a handler joins the open step',
    async () => {
      let commits = 0
      let depth = 0
      const sys = system({
        side: 'backend',
        transact: (fn) => {
          depth++
          try {
            const r = fn()
            if (depth === 1) commits++
            return r
          } finally {
            depth--
          }
        },
      })
      let startedHandle: unknown
      const spawner = state<{ data: { n: number } }, { type: 'SPAWN' }>()({
        data: { n: 0 },
        on: {
          SPAWN: (_, { data }) => {
            startedHandle = sys.start('spawned', card([]), { id: 's', label: 'Spawned' })
            return { data: { n: data.n + 1 } }
          },
        },
      })
      const h = sys.start('spawner', spawner)
      const before = commits
      sys.send(h, { type: 'SPAWN' })
      strictEqual(commits, before + 1)
      strictEqual(sys.read(startedHandle as never) !== undefined, true)
      strictEqual((sys.snapshot().spawned as { data: Card['data'] }).data.label, 'Spawned')
    },
  ],
  [
    'dropping a parent child with in-flight sleep, ask, and use cleanup unwinds cleanly under every ordering',
    async () => {
      await explore((schedule) => {
        const released: string[] = []
        let askOutcome: unknown
        const sleeper = state<{ data: { id: string } }, never, { WAIT: { args: {}; answer: string } }>()({
          data: { id: given },
          run: async ({ onExit, sleep, data }) => {
            onExit(() => {
              released.push(`released ${data.id}`)
            })
            await sleep(10)
          },
          failed: () => undefined,
          answers: {
            WAIT: async () => {
              await schedule.work('waiter', null)
              return 'done'
            },
          },
        })
        const host = state<{ data: { kids: string[] }; starts: { kid: Each<typeof sleeper> } }, { type: 'DROP' }>()({
          data: { kids: ['a'] },
          starts: (start) => ({ kid: start(sleeper, { each: 'kids', given: (id) => ({ id }) }) }),
          on: { DROP: () => ({ data: { kids: [] } }) },
        })
        let now = 0
        const timers = new Map<number, () => void>()
        let nextId = 1
        const clock = {
          now: () => now,
          after: (ms: number, fn: () => void) => {
            const id = nextId++
            timers.set(id, fn)
            schedule.does(`timer ${id}`, [
              `fire ${ms}`,
              () => {
                now += ms
                const run = timers.get(id)
                if (run) {
                  timers.delete(id)
                  run()
                }
              },
            ])
            return () => {
              timers.delete(id)
            }
          },
        }
        const sys = system({ side: 'backend', clock, later: schedule.later })
        const h = sys.start('host', host)
        const asking = sys.ask(sys.child(h, 'kid', 'a'), 'WAIT', {})
        void asking.then((o) => {
          askOutcome = o
        })
        schedule.does('parent', ['drop child', () => sys.send(h, { type: 'DROP' })])
        return () => {
          deepStrictEqual(released, ['released a'])
          strictEqual(timers.size, 0)
          strictEqual('host/kid/a' in sys.snapshot(), false)
          ok(askOutcome !== undefined)
        }
      }).then((result) => {
        strictEqual(result.failure, undefined, String(result.failure?.error))
      })
    },
  ],
  [
    'a child handle addresses by logical ref: destroying and recreating the same key routes the earlier handle to the new incarnation',
    async () => {
      const it = wired()
      it.send({ type: 'ADD', id: 'a', label: 'first' })
      const handle = it.sys.child(it.it, 'card', 'a')
      strictEqual(it.sys.read(handle)?.data.label, 'first')
      strictEqual(it.sys.read(handle)?.data.bumps, 0)

      it.send({ type: 'REMOVE', id: 'a' })
      strictEqual(it.sys.read(handle), undefined)

      it.send({ type: 'ADD', id: 'a', label: 'second' })
      strictEqual(it.sys.read(handle)?.data.label, 'second')
      strictEqual(it.sys.read(handle)?.data.bumps, 0)

      it.sys.send(handle, { type: 'BUMP' })
      strictEqual(it.sys.read(handle)?.data.bumps, 1)
      deepStrictEqual(await it.sys.ask(handle, 'LABEL', {}), { ok: true, value: 'second' })
    },
  ],
]

/** Two asks that each add the same item after work of their own. Checking and starting are one step: one card. */
const racing = (schedule: Schedule): (() => void) => {
  const log: string[] = []
  const sys = system({ side: 'backend', later: schedule.later })
  const it = sys.start(
    'board',
    board(log, (label) => schedule.work(label, null)),
  )
  const said: string[] = []
  for (const label of ['Alpha', 'Another'])
    void sys.ask(it, 'ADD_LATER', { id: 'a', label }).then((outcome) => {
      said.push(outcome.ok ? `${label} added` : `${label} ${outcome.failure.kind}`)
    })
  return () => {
    strictEqual(said.filter((each) => each.endsWith('added')).length, 1)
    strictEqual(said.filter((each) => each.endsWith('exists')).length, 1)
    // The card that runs is the one that was added, and it started once.
    deepStrictEqual(
      log.filter((line) => line.endsWith(' a')),
      ['started a'],
    )
    const running = (sys.snapshot()['board/card/a'] as { data: Card['data'] }).data.label
    strictEqual(
      `${running} added`,
      said.find((each) => each.endsWith('added')),
    )
  }
}

await run([...checks, ...shelfChecks], async (tally) => {
  await tally.every(
    'under every ordering of two asks that add the same item after a wait, one is added, one is refused, and one card starts',
    () => explore(racing),
  )
})
