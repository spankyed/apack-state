// Rows, as the kernel's rule about them is checked: one interface, kept two ways. `memory` keeps rows in maps, and
// `store-elmdb.mts` keeps them in the app's engine. The kernel is given `transact` and nothing else of either.
//
// `transact` is the engine's: it runs a function as one unit, a throw undoes what it wrote, one inside another joins
// it and is undone alone when it throws, and the writer is taken at the first write. The rest is what a check reads
// rows with, and the rule a pack's engine holds: a write is made inside a unit.
import type { Transact } from '../src/index.ts'
import { nextTurn } from '../src/turn.ts'

export type Row = Readonly<Record<string, unknown>>
export type Table = 'thread' | 'link' | 'import'

/** What a write outside a unit throws. A handler that has waited is outside its step, and returns its writes as a change. */
export const WROTE_OUTSIDE_A_STEP =
  'A row is written in a step. After an await a handler is outside one: return the write as part of the change, `{ data: (draft) => { … } }`, which is made in a step.'

/** What a unit throws at its first write (and on every later write and commit) when a tracked read changed elsewhere. */
export const WRITE_CONFLICT = 'WRITE_CONFLICT: a row read by this unit changed in another process'

export interface KeyRange {
  readonly table: Table
  readonly from: string
  readonly to?: string
}

export type CommitFault = 'abort' | 'commit'

/**
 * Wraps a store's `transact` to inject a failure on the next outer unit that writes:
 * `'abort'` throws inside `transact` after the body returns (so the store aborts the unit);
 * `'commit'` lets `transact` finish and commit, then throws.
 */
export function injectTransactFault(
  raw: <T>(run: () => T) => T,
  wrote: () => boolean,
): {
  transact: <T>(run: () => T) => T
  failNext(why: string | Error, mode?: CommitFault): void
} {
  let depth = 0
  let failing: { error: Error; mode: CommitFault } | undefined
  return {
    transact: (run) => {
      const outer = depth === 0
      let unitWrote = false
      depth++
      let value: ReturnType<typeof run>
      try {
        value = raw(() => {
          const out = run()
          if (outer) {
            unitWrote = wrote()
            if (unitWrote && failing?.mode === 'abort') {
              const { error } = failing
              failing = undefined
              throw error
            }
          }
          return out
        })
      } finally {
        depth--
      }
      if (outer && unitWrote && failing?.mode === 'commit') {
        const { error } = failing
        failing = undefined
        throw error
      }
      return value
    },
    failNext: (why, mode = 'abort') => {
      failing = { error: typeof why === 'string' ? new Error(why) : why, mode }
    },
  }
}

export interface Rows {
  /** What the kernel is given. */
  transact<T>(run: () => T): T
  put(table: Table, id: string, row: Row): void
  remove(table: Table, id: string): void
  /** Joins two threads, both of which there have to be: a join to a thread written later is refused where it is written. */
  join(from: string, to: string): void
  joined(from: string, to: string): boolean
  /** As whoever is reading sees it: with what the open unit has written, inside one. */
  get(table: Table, id: string): Row | undefined
  count(table: Table): number
  /** How many units wrote, and so took the one writer there is. */
  readonly opened: number
  readonly commits: number
  /** Whether a unit has written and not yet been kept or given up. */
  readonly writing: boolean
  /**
   * Makes the next writing outer `transact` throw: `'abort'` (default) aborts the unit before throwing;
   * `'commit'` lets the unit commit and then throws (e.g. a post-commit durability error).
   */
  failNext(why: string | Error, mode?: CommitFault): void
  /**
   * Reads now, and again after each keeping, telling `heard` the first result and each one after that differs: what
   * a view is. It is told later, never as the rows are written. Returns what stops it, and what calls `then` once it
   * has been told of what was kept before the call.
   */
  watch<T>(read: () => T, heard: (value: T) => void): { stop(): void; caughtUp(then: () => void, soon: boolean): void }
  /** Calls `then` once every watch has been told of what was kept before this call. */
  settled(then: () => void): void
  close(): void
}

export type DurabilityState = 'durable' | 'not_yet' | 'lost'

export type DurabilityHost = Exclude<Transact, (...args: never[]) => unknown>

export interface MemoryRows extends Rows {
  /** Reads rows whose ids fall in `[from, to]` (inclusive; omitted bounds are open) and records that range as read. */
  scan(table: Table, from?: string, to?: string): ReadonlyArray<readonly [string, Row]>
  /** Commits changes made by another process, recording the ranges it changed against any open read snapshot. */
  otherProcess(run: (writer: Pick<Rows, 'put' | 'remove'>) => void): void
  /** Indivisible receipt + durability frontier passed to `system({ side: 'backend', transact: store.durability })`. */
  readonly durability: DurabilityHost
  /** Holds subsequent commits at `'not_yet'` until `advanceDurable()` or `loseFrom()` settles them. */
  holdDurability(): void
  /** Advances the durability watermark `D` to `upToSeq` (default: latest commit) and resolves matching waiters. */
  advanceDurable(upToSeq?: number): void
  /** Marks commits `>= fromSeq` as `'lost'` and settles matching waiters without promoting `< fromSeq` to durable. */
  loseFrom(fromSeq: number): void
  /**
   * Simulates recovery opening a new epoch `(epoch << 32) | place`: every unsettled commit in the prior epoch becomes
   * `'lost'`, future commits allocate sequences in the new epoch, and durable rows match the last durable snapshot.
   */
  recoverNewEpoch(): void
  /** Fails pending (or the next) `waitDurable` call with `error`, simulating a refused/unknown-outcome sync wait. */
  failWait(error: unknown): void
  /** Current durability watermark `D` (latest confirmed durable sequence). */
  readonly durableWatermark: number
  /** Current latest committed sequence (including `otherProcess` commits). */
  readonly currentSeq: number
  /** Next commit sequence number that the next write will receive in the active epoch. */
  readonly nextSeq: number
  /** How many times the kernel called `waitDurable(...)` (used to verify one-wait-per-group-sync coalescing). */
  readonly waitDurableCalls: number
  /** Reads a row from the durable prefix (what a restarted process recovers after a lost suffix). */
  durableGet(table: Table, id: string): Row | undefined
}

const EMPTY_TABLE: ReadonlyMap<string, Row> = new Map()

const overlaps = (a: KeyRange, b: KeyRange): boolean =>
  a.table === b.table && (b.to === undefined || a.from <= b.to) && (a.to === undefined || b.from <= a.to)

const cloneTables = (tables: ReadonlyMap<string, Map<string, Row>>): Map<string, Map<string, Row>> => {
  const copy = new Map<string, Map<string, Row>>()
  for (const [name, rows] of tables) copy.set(name, new Map(rows))
  return copy
}

/** `later` runs something after what it was given before: a check gives a lane of its schedule, to choose when. */
export function memory(
  later: (run: () => void) => void = (run) => {
    nextTurn(run)
  },
): MemoryRows {
  const watches = new Set<{ again(): void }>()
  const tables = new Map<string, Map<string, Row>>()
  const table = (name: string): Map<string, Row> => tables.get(name) ?? tables.set(name, new Map()).get(name)!
  const joins = new Set<string>()
  const externalCommits: Array<{ seq: number; ranges: KeyRange[] }> = []
  /** How deep in units the code running is. */
  let depth = 0
  /** How to take back each write of the open unit, in the order they were made: there once the unit has written. */
  let undo: Array<() => void> | undefined
  /** Snapshot and tracked read ranges for the open unit, opened on entering `transact()` (depth 0 → 1). */
  let snapshot: Map<string, Map<string, Row>> | undefined
  let unitSeq: number | undefined
  let unitReads: KeyRange[] | undefined
  /** Set once the open unit is refused on a write conflict; every later write and its commit also refuse. */
  let poisoned: Error | undefined
  let seq = 0
  let opened = 0
  let commits = 0
  // Schedule-controlled durability frontier for prototyping `elmdb` v3's `hardwood` durability gate.
  const EPOCH_STRIDE = 2 ** 32
  let epoch = 0
  let place = 0
  const nextSeq = (): number => {
    place++
    seq = epoch * EPOCH_STRIDE + place
    return seq
  }
  let holdingDurability = false
  let durableWatermark = 0
  let waitDurableCalls = 0
  let pendingWaitFailure: { readonly error: unknown } | undefined
  const commitStates = new Map<number, DurabilityState>([[0, 'durable']])
  const lostFromByEpoch = new Map<number, number>()
  const epochOf = (target: number): number => Math.floor(target / EPOCH_STRIDE)
  const commitOrder: number[] = [0]
  const commitSnapshots = new Map<number, Map<string, Map<string, Row>>>([[0, cloneTables(tables)]])
  const durabilityWaiters: Array<{
    readonly seq: number
    readonly resolve: (state: 'durable' | 'lost') => void
    readonly reject: (error: unknown) => void
  }> = []
  const durabilityStateOf = (target: number): DurabilityState => commitStates.get(target) ?? 'not_yet'
  const recordCommit = (): void => {
    const committedSeq = nextSeq()
    commitOrder.push(committedSeq)
    commitSnapshots.set(committedSeq, cloneTables(tables))
    const lostFloor = lostFromByEpoch.get(epoch)
    if (lostFloor !== undefined && committedSeq >= lostFloor) {
      commitStates.set(committedSeq, 'lost')
    } else if (!holdingDurability) {
      commitStates.set(committedSeq, 'durable')
      durableWatermark = committedSeq
    } else {
      commitStates.set(committedSeq, 'not_yet')
    }
  }
  const settleWaiters = (): void => {
    for (let i = durabilityWaiters.length - 1; i >= 0; i--) {
      const waiter = durabilityWaiters[i]!
      const state = durabilityStateOf(waiter.seq)
      if (state !== 'not_yet') {
        durabilityWaiters.splice(i, 1)
        waiter.resolve(state)
      }
    }
  }
  const resetUnit = (): void => {
    undo = undefined
    snapshot = undefined
    unitSeq = undefined
    unitReads = undefined
    poisoned = undefined
  }
  const readTable = (range: KeyRange): ReadonlyMap<string, Row> => {
    if (depth > 0 && !undo) {
      unitReads!.push(range)
      return snapshot!.get(range.table) ?? EMPTY_TABLE
    }
    return table(range.table)
  }
  const hasConflict = (): boolean => {
    if (unitSeq === undefined || !unitReads?.length) return false
    for (const commit of externalCommits) {
      if (commit.seq <= unitSeq) continue
      for (const read of unitReads) {
        for (const wrote of commit.ranges) if (overlaps(read, wrote)) return true
      }
    }
    return false
  }
  const writes = (): Array<() => void> => {
    if (depth === 0) throw new Error(WROTE_OUTSIDE_A_STEP)
    if (poisoned) throw poisoned
    if (!undo) {
      if (hasConflict()) {
        poisoned = new Error(WRITE_CONFLICT)
        throw poisoned
      }
      snapshot = undefined
      undo = []
      opened++
    }
    return undo
  }
  const back = (to: number): void => {
    if (undo) for (const take of undo.splice(to).reverse()) take()
  }
  const rawTransact = <T,>(run: () => T): T => {
    const mark = undo?.length ?? 0
    if (depth === 0) {
      unitSeq = seq
      unitReads = []
      snapshot = cloneTables(tables)
    }
    depth++
    let value: T
    try {
      value = run()
    } catch (error) {
      depth--
      back(mark)
      if (depth === 0) resetUnit()
      throw error
    }
    depth--
    if (depth > 0) return value
    if (poisoned) {
      const error = poisoned
      back(0)
      resetUnit()
      throw error
    }
    if (!undo) {
      resetUnit()
      return value
    }
    const wrote = undo.length > 0
    resetUnit()
    if (wrote) {
      commits++
      recordCommit()
      for (const watch of watches) later(watch.again)
    }
    return value
  }
  const fault = injectTransactFault(rawTransact, () => (undo?.length ?? 0) > 0)
  const durability: DurabilityHost = {
    transactWithReceipt: <T,>(run: () => T) => {
      const outer = depth === 0
      const before = seq
      const value = fault.transact(run)
      return { value, seq: outer && seq > before ? seq : null, readSeq: before }
    },
    durable: (target) => durabilityStateOf(target),
    waitDurable: (target) => {
      waitDurableCalls++
      if (pendingWaitFailure) {
        const { error } = pendingWaitFailure
        pendingWaitFailure = undefined
        return Promise.reject(error)
      }
      const state = durabilityStateOf(target)
      if (state !== 'not_yet') return Promise.resolve(state)
      return new Promise<'durable' | 'lost'>((resolve, reject) => {
        durabilityWaiters.push({ seq: target, resolve, reject })
      })
    },
  }
  return {
    transact: fault.transact,
    put: (name, id, row) => {
      const log = writes()
      const rows = table(name)
      const was = rows.get(id)
      rows.set(id, Object.freeze({ ...row }))
      log.push(() => {
        if (was === undefined) rows.delete(id)
        else rows.set(id, was)
      })
    },
    remove: (name, id) => {
      const log = writes()
      const rows = table(name)
      const was = rows.get(id)
      if (was === undefined) return
      rows.delete(id)
      log.push(() => {
        rows.set(id, was)
      })
    },
    join: (from, to) => {
      const log = writes()
      for (const end of [from, to])
        if (!table('thread').has(end)) throw new Error(`join(${from}, ${to}): no thread has the id ${end}`)
      const pair = `${from}>${to}`
      if (joins.has(pair)) return
      joins.add(pair)
      log.push(() => {
        joins.delete(pair)
      })
    },
    joined: (from, to) => joins.has(`${from}>${to}`),
    get: (name, id) => readTable({ table: name, from: id, to: id }).get(id),
    count: (name) => readTable({ table: name, from: '' }).size,
    scan: (name, from = '', to) => {
      const rows = readTable({ table: name, from, ...(to === undefined ? {} : { to }) })
      const entries: Array<readonly [string, Row]> = []
      for (const [id, row] of rows) {
        if (id >= from && (to === undefined || id <= to)) entries.push([id, row])
      }
      entries.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
      return entries
    },
    otherProcess: (run) => {
      if (undo !== undefined) throw new Error('otherProcess cannot commit while this process holds the writer')
      const ranges: KeyRange[] = []
      run({
        put: (name, id, row) => {
          table(name).set(id, Object.freeze({ ...row }))
          ranges.push({ table: name, from: id, to: id })
        },
        remove: (name, id) => {
          if (!table(name).has(id)) return
          table(name).delete(id)
          ranges.push({ table: name, from: id, to: id })
        },
      })
      if (ranges.length === 0) return
      recordCommit()
      externalCommits.push({ seq, ranges })
      for (const watch of watches) later(watch.again)
    },
    get opened() {
      return opened
    },
    get commits() {
      return commits
    },
    get writing() {
      return undo !== undefined
    },
    failNext: fault.failNext,
    watch: (read, heard) => {
      let last: string | undefined
      const watch = {
        again: (): void => {
          if (!watches.has(watch)) return
          const value = read()
          const now = JSON.stringify(value)
          if (now !== last) {
            last = now
            heard(value)
          }
        },
      }
      watches.add(watch)
      later(watch.again)
      // What it is to be told of a keeping is put off in `later` behind the keeping: so is being caught up with it.
      return {
        stop: () => {
          watches.delete(watch)
        },
        caughtUp: (then) => later(then),
      }
    },
    settled: (then) => later(then),
    close: () => {
      watches.clear()
    },
    durability,
    holdDurability: () => {
      holdingDurability = true
    },
    advanceDurable: (upToSeq = seq) => {
      const targetEpoch = epochOf(upToSeq)
      for (const s of commitOrder) {
        if (epochOf(s) === targetEpoch && s <= upToSeq && commitStates.get(s) === 'not_yet') {
          commitStates.set(s, 'durable')
          if (s > durableWatermark) durableWatermark = s
        }
      }
      settleWaiters()
    },
    loseFrom: (fromSeq) => {
      const targetEpoch = epochOf(fromSeq)
      const prev = lostFromByEpoch.get(targetEpoch)
      lostFromByEpoch.set(targetEpoch, prev === undefined ? fromSeq : Math.min(prev, fromSeq))
      for (const s of commitOrder) {
        if (epochOf(s) === targetEpoch && s >= fromSeq && commitStates.get(s) === 'not_yet') {
          commitStates.set(s, 'lost')
        }
      }
      settleWaiters()
    },
    recoverNewEpoch: () => {
      for (const s of commitOrder) {
        if (commitStates.get(s) === 'not_yet') commitStates.set(s, 'lost')
      }
      // Restore live tables to the durable prefix, matching hardwood crash recovery on reopen.
      const durableTables = commitSnapshots.get(durableWatermark)
      if (durableTables && undo === undefined) {
        tables.clear()
        for (const [name, rows] of durableTables) tables.set(name, new Map(rows))
      }
      epoch++
      place = 0
      settleWaiters()
    },
    failWait: (error) => {
      if (durabilityWaiters.length === 0) {
        pendingWaitFailure = { error }
        return
      }
      for (const waiter of durabilityWaiters.splice(0)) waiter.reject(error)
    },
    get durableWatermark() {
      return durableWatermark
    },
    get currentSeq() {
      return seq
    },
    get nextSeq() {
      return epoch * EPOCH_STRIDE + place + 1
    },
    get waitDurableCalls() {
      return waitDurableCalls
    },
    durableGet: (name, id) => {
      const durableTables = commitSnapshots.get(durableWatermark)
      return durableTables?.get(name)?.get(id)
    },
  }
}
