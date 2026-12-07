// The same rows, kept in the app's engine: elmdb, through `@elmdb/ears`, on a temporary database. `transact` is the
// engine's own, wrapped only for transact-level fault injection (`injectTransactFault`). `opened` counts outer units in
// which elmdb's own operation observer (`admin.observe`) saw a `'write'` boundary crossing (without proxying
// `database.begin()`, which elmdb v3 drops; writer-lock laziness itself is verified in elmdb's `apack-contract.spec.ts`),
// and `inUnit` enforces what a pack's engine must do: refuse a write made outside a unit.
//
// TODO(elmdb-v3): Once `spankyed/elmdb#299` (v3 on `hardwood`) lands and is pinned here:
// 1. Add `transactWithReceipt`, `admin.durable(seq)`, and `admin.waitDurable(seq)` to `Engine` and expose `durability`
//    on `ElmdbRows` so `checks/durability-gate-check.mts` and `checks/rows-check.mts` run against real `elmdb` v3.
// 2. Implement `scan` and `otherProcess` on `ElmdbRows` (lazy read-to-write upgrade) so `checks/write-conflict-check.mts`
//    runs on both `memory()` and `elmdb()`.
// 3. Remove the v2 `injectTransactFault(..., 'commit')` (`NOT_DURABLE`) workaround once post-commit durability throws
//    are replaced by the `hardwood` durability frontier.
//
// Run from a checkout with its dependencies installed.
import { createEarsEngine } from '@elmdb/ears'
import { createTemporaryDatabases } from '@elmdb/ears/database'
import { injectTransactFault, WROTE_OUTSIDE_A_STEP, type Row, type Rows, type Table } from './store.mts'

const databases = createTemporaryDatabases()
const TYPES = { thread: 'Thread', link: 'Link', import: 'Import' } as const satisfies Record<Table, string>
const rules = { required: [], types: {}, indexes: [] }

/** The engine's untyped face, as far as this file uses it: its types are a pack's to narrow, and there is none here. */
interface Engine {
  transact<T>(run: () => T): T
  upsert(type: string, row: Record<string, unknown>): unknown
  write(id: string): { destroy(): void; link(kind: string, to: string): void }
  getRow(id: string): Record<string, unknown> | undefined
  findRelations(match: { source: string; target: string; kind: string }): unknown[]
  catalog(): { types: ReadonlyArray<{ name: string; count: number }> }
  lastCommit(): number
  watch<T>(
    read: () => T,
    heard: (value: T, commit: number) => void,
  ): { stop(): void; caughtUp(options?: { soon?: boolean }): Promise<void> }
  /** What only whoever made the engine holds. */
  admin: {
    watchesSettled(): Promise<void>
    observe(observer: { start(operation: Readonly<{ kind: string }>): () => void }): () => void
  }
}

export interface ElmdbRows extends Rows {
  readonly engine: Engine
}

export function elmdb(): ElmdbRows {
  const opened = databases.open({
    types: { Thread: rules, Link: rules, Import: rules },
    relations: { parent_of: {} },
    roles: [],
  })
  let taken = 0
  let open = false
  let depth = 0
  let wrote = false
  const engine = createEarsEngine({ database: opened.database }) as unknown as Engine
  const unobserve = engine.admin.observe({
    start: (operation) => {
      if (operation.kind === 'write' && depth > 0 && !wrote) {
        wrote = true
        taken++
        open = true
      }
      return () => {}
    },
  })
  const started = engine.lastCommit()
  const idOf = (table: Table, id: string): string => `${TYPES[table]}-${id}`
  const inUnit = (): void => {
    if (depth === 0) throw new Error(WROTE_OUTSIDE_A_STEP)
  }
  const rawTransact = <T,>(run: () => T): T => {
    const outer = depth === 0
    if (outer) wrote = false
    depth++
    try {
      return engine.transact(run)
    } finally {
      depth--
      if (outer) {
        open = false
        wrote = false
      }
    }
  }
  const fault = injectTransactFault(rawTransact, () => wrote)
  const plain = (row: Record<string, unknown> | undefined): Row | undefined => {
    if (!row) return undefined
    const { id: _id, entityType: _type, createdAt: _made, updatedAt: _changed, ...fields } = row
    return fields
  }
  return {
    engine,
    transact: fault.transact,
    put: (table, id, row) => {
      inUnit()
      engine.upsert(TYPES[table], { id: idOf(table, id), ...row })
    },
    remove: (table, id) => {
      inUnit()
      if (engine.getRow(idOf(table, id))) engine.write(idOf(table, id)).destroy()
    },
    join: (from, to) => {
      inUnit()
      engine.write(idOf('thread', from)).link('parent_of', idOf('thread', to))
    },
    joined: (from, to) =>
      engine.findRelations({ source: idOf('thread', from), target: idOf('thread', to), kind: 'parent_of' }).length > 0,
    get: (table, id) => plain(engine.getRow(idOf(table, id))),
    count: (table) => engine.catalog().types.find((type) => type.name === TYPES[table])?.count ?? 0,
    get opened() {
      return taken
    },
    get commits() {
      return engine.lastCommit() - started
    },
    get writing() {
      return open
    },
    failNext: fault.failNext,
    watch: (read, heard) => {
      const watching = engine.watch(read, (value) => heard(value))
      return {
        stop: () => watching.stop(),
        caughtUp: (then, soon) => {
          void watching.caughtUp({ soon }).then(then)
        },
      }
    },
    // The engine's own timers do not keep a process alive, so while this waits something else has to.
    settled: (then) => {
      const alive = setInterval(() => {}, 1_000)
      void engine.admin
        .watchesSettled()
        .finally(() => clearInterval(alive))
        .then(then)
    },
    close: () => {
      unobserve()
      opened.dispose()
    },
  }
}
