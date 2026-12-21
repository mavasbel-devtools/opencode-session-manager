import { createHash } from "node:crypto"
import { closeSync, existsSync, openSync, readSync } from "node:fs"
import { DatabaseBusyError } from "@session-manager/domain/errors/DatabaseBusyError"
import { TargetExistsError } from "@session-manager/domain/errors/TargetExistsError"
import type { Fingerprint, IntegrityReport, JournalMode, PageStats } from "@session-manager/domain/model/Database"
import type { SqlitePort, VacuumInPlaceOptions, VacuumInPlaceResult } from "@session-manager/domain/ports/outbound/SqlitePort"
import { withStore } from "@session-manager/infrastructure/adapters/outbound/sqlite/engine/Store"

const DEFAULT_BUSY_TIMEOUT_MS = 5000
const DEFAULT_VACUUM_ATTEMPTS = 3
const DEFAULT_RETRY_WAIT_MS = 1000

/** Raised when a checkpoint found the store busy; the retry loop treats it like a busy error. */
class BusyRetry extends Error {
  readonly code = "SQLITE_BUSY"

  constructor() {
    super("database is locked")
    this.name = "BusyRetry"
  }
}

function isBusyFailure(error: unknown): boolean {
  const code = error instanceof Error && "code" in error ? String((error as { code: unknown }).code) : ""
  if (code.startsWith("SQLITE_BUSY") || code.startsWith("SQLITE_LOCKED")) return true
  const message = error instanceof Error ? error.message : ""
  return /database is locked|database table is locked/i.test(message)
}

function wait(milliseconds: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, Math.max(0, milliseconds))
}

function encodeValue(value: unknown): unknown {
  if (value instanceof Uint8Array) return { b: Buffer.from(value).toString("hex") }
  if (typeof value === "bigint") return { i: value.toString() }
  return value
}

/** Compaction's view of a database, through the store engine. Reads and copies open the source read-only; only in-place compaction writes it. */
export class BunSqliteAdapter implements SqlitePort {
  constructor() {}

  pageStats(dbPath: string): PageStats {
    return withStore(dbPath, "read", (store) => {
      const pragmas = store.pragmas()
      return {
        page_size: pragmas.page_size,
        page_count: pragmas.page_count,
        freelist_count: pragmas.freelist_count,
        logical_bytes: pragmas.page_size * pragmas.page_count,
        free_bytes: pragmas.page_size * pragmas.freelist_count,
        auto_vacuum: pragmas.auto_vacuum,
      }
    })
  }

  /** Header bytes 18/19 are 2/2 for WAL and 1/1 for a rollback-journal database. */
  journalMode(dbPath: string): JournalMode {
    const descriptor = openSync(dbPath, "r")
    try {
      const header = Buffer.alloc(20)
      readSync(descriptor, header, 0, 20, 0)
      return header[18] === 2 && header[19] === 2 ? "wal" : "delete"
    } finally {
      closeSync(descriptor)
    }
  }

  /** Schema, header values and a SHA-256 over every row of every table, rows ordered by primary key. */
  fingerprint(dbPath: string): Fingerprint {
    return withStore(dbPath, "read", (store) => {
      const schema = store.schema()
      const pragmas = store.pragmas()
      const tables: Record<string, { rows: number; sha256: string }> = {}
      for (const entry of schema.filter((row) => row.type === "table")) {
        const hash = createHash("sha256")
        let rows = 0
        for (const row of store.rowsOf(entry.name)) {
          const line = JSON.stringify(Object.entries(row).map(([key, value]) => [key, encodeValue(value)]))
          hash.update(`${line.length}:${line}\n`)
          rows++
        }
        tables[entry.name] = { rows, sha256: hash.digest("hex") }
      }
      return {
        schema: schema.map((row) => ({ type: row.type, name: row.name, tblName: row.tbl_name, sql: row.sql })),
        header: { userVersion: pragmas.user_version, applicationId: pragmas.application_id },
        tables,
      }
    })
  }

  integrity(dbPath: string): IntegrityReport {
    return withStore(dbPath, "read", (store) => {
      const integrity = store.integrity()
      return { integrity_ok: integrity.length === 1 && integrity[0] === "ok", integrity, foreign_key_violations: store.foreignKeyViolations() }
    })
  }

  /** VACUUM INTO from a read-only connection: the source file is never written. */
  vacuumInto(source: string, target: string): void {
    if (existsSync(target)) throw new TargetExistsError(target)
    withStore(source, "read", (store) => store.vacuumInto(target))
  }

  setWal(dbPath: string): void {
    withStore(dbPath, "write", (store) => store.setWal())
  }

  /**
   * Compacts the store in place without renaming it. Each attempt opens a fresh read-write
   * connection, sets the busy timeout, checkpoints the WAL, measures, compacts outside any
   * transaction, checkpoints again and measures again. Busy failures are retried a bounded number
   * of times; other failures (missing file, corrupt store) propagate at once.
   */
  vacuumInPlace(dbPath: string, options: VacuumInPlaceOptions = {}): VacuumInPlaceResult {
    const busyTimeoutMs = options.busyTimeoutMs ?? DEFAULT_BUSY_TIMEOUT_MS
    const maxAttempts = options.maxAttempts ?? DEFAULT_VACUUM_ATTEMPTS
    const retryWaitMs = options.retryWaitMs ?? DEFAULT_RETRY_WAIT_MS
    let attempt = 0
    while (attempt < maxAttempts) {
      attempt += 1
      try {
        return { ...this.vacuumAttempt(dbPath, busyTimeoutMs), attempts: attempt }
      } catch (error) {
        if (!isBusyFailure(error)) throw error
        if (attempt < maxAttempts) wait(retryWaitMs)
      }
    }
    throw new DatabaseBusyError(dbPath, "vacuum", attempt)
  }

  private vacuumAttempt(dbPath: string, busyTimeoutMs: number): VacuumInPlaceResult {
    return withStore(dbPath, "write", (store) => {
      store.busyTimeout(busyTimeoutMs)
      if (!store.checkpoint()) throw new BusyRetry()
      const before = store.pragmas()
      const beforeIntegrity = [...store.integrity()]
      store.vacuum()
      if (!store.checkpoint()) throw new BusyRetry()
      const after = store.pragmas()
      const afterIntegrity = [...store.integrity()]
      return {
        attempts: 0,
        before_bytes: before.page_size * before.page_count,
        after_bytes: after.page_size * after.page_count,
        before_pages: before.page_count,
        after_pages: after.page_count,
        before_freelist: before.freelist_count,
        after_freelist: after.freelist_count,
        before_integrity: beforeIntegrity,
        after_integrity: afterIntegrity,
      }
    })
  }
}
