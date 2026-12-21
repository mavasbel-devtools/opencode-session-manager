import type { Fingerprint, IntegrityReport, JournalMode, PageStats } from "@session-manager/domain/model/Database"

/** Bounded retry and lock-wait settings for an in-place compaction. */
export interface VacuumInPlaceOptions {
  /** How long SQLite waits for a lock per attempt, in milliseconds (default 5000). */
  readonly busyTimeoutMs?: number
  /** How many attempts are made before reporting the store busy (default 3). */
  readonly maxAttempts?: number
  /** How long to wait between attempts, in milliseconds (default 1000). */
  readonly retryWaitMs?: number
}

/** Before and after page statistics and integrity results of one in-place compaction. */
export interface VacuumInPlaceResult {
  readonly attempts: number
  readonly before_bytes: number
  readonly after_bytes: number
  readonly before_pages: number
  readonly after_pages: number
  readonly before_freelist: number
  readonly after_freelist: number
  readonly before_integrity: readonly string[]
  readonly after_integrity: readonly string[]
}

/** Everything this tool asks SQLite to do. Reads and copies open the source read-only; only in-place compaction writes the store. */
export interface SqlitePort {
  pageStats(dbPath: string): PageStats
  journalMode(dbPath: string): JournalMode
  fingerprint(dbPath: string): Fingerprint
  integrity(dbPath: string): IntegrityReport
  /** `VACUUM INTO` from a read-only source connection: the source file is never written. */
  vacuumInto(source: string, target: string): void
  /**
   * Compacts the store in place: checkpoints the WAL, measures, compacts outside any transaction,
   * checkpoints again and measures again, retrying bounded busy failures. Never renames the store.
   */
  vacuumInPlace?(dbPath: string, options?: VacuumInPlaceOptions): VacuumInPlaceResult
  /** Switches a database back to WAL after a VACUUM INTO (which always writes a rollback journal). */
  setWal(dbPath: string): void
}
