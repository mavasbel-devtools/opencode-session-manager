import type { CleanupReport, CleanupStoreName, RepairMode } from "@session-manager/domain/model/Cleanup"
import type { StaleLock } from "@session-manager/domain/model/StoreLock"

export interface CleanupPlanInput {
  /** The profile's data home (its stores are `opencode/opencode.db` and `cortexkit/magic-context/context.db`). */
  readonly dataHome: string
  readonly olderThanDays: number
  readonly repair: RepairMode
  readonly vacuum: boolean
}

export type CleanupRunInput = CleanupPlanInput

export interface CleanupRunOutcome {
  readonly report: CleanupReport
  readonly ok: boolean
  readonly error: string | null
  /** Process exit code: 0 when ok, otherwise 1. */
  readonly exit_code: number
}

export interface CleanupRollbackInput {
  readonly dataHome: string
  readonly backupDir: string
}

export interface CleanupRestoredStore {
  readonly store: CleanupStoreName
  readonly snapshot: string
  readonly db_path: string
}

export interface CleanupRollbackOutcome {
  readonly backup_dir: string
  readonly data_home: string
  readonly restored: readonly CleanupRestoredStore[]
  /** Where compacted files that were in place got parked. */
  readonly parked: readonly string[]
  /** Locks left by processes that no longer exist, removed before restoring. */
  readonly stale_locks_cleared: readonly StaleLock[]
  readonly ok: boolean
  readonly error: string | null
}

/** Inbound port: read-only cleanup plan, online cleanup run, and paired snapshot rollback. */
export interface CleanupPort {
  plan(input: CleanupPlanInput): CleanupReport
  run(input: CleanupRunInput): CleanupRunOutcome
  rollback(input: CleanupRollbackInput): CleanupRollbackOutcome
}
