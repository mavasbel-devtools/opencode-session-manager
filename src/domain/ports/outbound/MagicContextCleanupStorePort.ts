import type { MagicContextCleanupResult, MagicContextInspection, RepairMode } from "@session-manager/domain/model/Cleanup"

/** Outbound port: inspect and transactionally clean a Magic Context store (`context.db`). */
export interface MagicContextCleanupStorePort {
  /**
   * Read-only plan of orphan session rows, orphans, stale structural rows and repairs. Returns null
   * when the store is not installed (missing file), which means only OpenCode is cleaned.
   */
  inspect(dbPath: string, cutoffMs: number): MagicContextInspection | null
  /**
   * Deletes session-scoped rows for expired or absent sessions, repairs structural inconsistencies
   * and nulls dangling memory sources while preserving project-scoped data, in one `BEGIN IMMEDIATE`
   * transaction. Checks the postconditions and rolls back with `CleanupVerificationError` on mismatch.
   */
  apply(dbPath: string, cutoffMs: number, repairMode: RepairMode): MagicContextCleanupResult
}
