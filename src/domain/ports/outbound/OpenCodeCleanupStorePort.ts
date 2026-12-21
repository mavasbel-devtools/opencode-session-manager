import type { OpenCodeCleanupResult, OpenCodeInspection, RepairMode } from "@session-manager/domain/model/Cleanup"

/** Outbound port: inspect and transactionally clean an OpenCode session store (`opencode.db`). */
export interface OpenCodeCleanupStorePort {
  /** Read-only plan: expired v1/v2/overlap sessions, orphans and repairable rows. Takes no lock and writes nothing. */
  inspect(dbPath: string, cutoffMs: number): OpenCodeInspection
  /**
   * Deletes expired sessions and specified orphan/repair rows in one `BEGIN IMMEDIATE` transaction,
   * checks the postconditions and rolls back with `CleanupVerificationError` on any mismatch.
   */
  apply(dbPath: string, cutoffMs: number, repairMode: RepairMode): OpenCodeCleanupResult
}
