// A real store for the checks: SQLite in a file, in write-ahead mode with `synchronous = NORMAL`, where a commit
// returns before it is durable and a checkpoint makes it so. A step is one transaction, each handler a savepoint in
// it, and the store says how far it is durable after each checkpoint, which it runs a little after a commit.
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'

export const sqliteStore = ({ checkpointAfter = 5 } = {}) => {
  const dir = mkdtempSync(join(tmpdir(), 'apack-state-real-'))
  const db = new DatabaseSync(join(dir, 'store.db'))
  db.exec('PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL; PRAGMA wal_autocheckpoint = 0')
  db.exec('CREATE TABLE rows (key TEXT PRIMARY KEY, value TEXT) STRICT')
  const write = db.prepare(
    'INSERT INTO rows (key, value) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value',
  )
  const one = db.prepare('SELECT value FROM rows WHERE key = ?')
  let open = false
  let wrote = false
  let commit = 0
  let durable = 0
  let told
  let timer
  let closed = false
  const checkpoint = () => {
    timer = undefined
    if (closed) return
    const upTo = commit
    db.exec('PRAGMA wal_checkpoint(FULL)')
    if (upTo <= durable) return
    durable = upTo
    told?.durable(durable)
  }
  return {
    watermark: true,
    unit: (run) => {
      if (!open) db.exec('BEGIN')
      open = true
      const was = wrote
      db.exec('SAVEPOINT handler')
      try {
        const gave = run()
        db.exec('RELEASE handler')
        return gave
      } catch (error) {
        db.exec('ROLLBACK TO handler; RELEASE handler')
        wrote = was
        throw error
      }
    },
    committed: () => {
      if (open) db.exec('COMMIT')
      open = false
      if (wrote) {
        commit += 1
        timer ??= setTimeout(checkpoint, checkpointAfter)
      }
      wrote = false
      return commit
    },
    durable: () => durable,
    watch: (tell) => {
      told = tell
      return () => {
        told = undefined
      }
    },
    put: (key, value) => {
      write.run(key, JSON.stringify(value))
      wrote = true
    },
    get: (key) => {
      const row = one.get(key)
      return row === undefined ? undefined : JSON.parse(row.value)
    },
    /** Makes all it was given durable now, as a store that is flushed as it closes is. */
    flush: () => {
      if (timer !== undefined) clearTimeout(timer)
      checkpoint()
    },
    close: () => {
      closed = true
      if (timer !== undefined) clearTimeout(timer)
      db.close()
      rmSync(dir, { recursive: true, force: true })
    },
  }
}

export const clock = {
  now: () => Date.now(),
  after: (ms, run) => {
    const timer = setTimeout(run, ms)
    return () => clearTimeout(timer)
  },
}
