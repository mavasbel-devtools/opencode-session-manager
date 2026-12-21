import { CLEAN_CONTEXT_SNAPSHOT, CLEAN_OPENCODE_SNAPSHOT } from "@session-manager/domain/model/Cleanup"
import { baseName, joinPath } from "@session-manager/domain/model/DatabasePaths"
import { profileAt } from "@session-manager/domain/model/Profile"
import type { StaleLock } from "@session-manager/domain/model/StoreLock"
import type {
  CleanupPort,
  CleanupRestoredStore,
  CleanupRollbackInput,
  CleanupRollbackOutcome,
} from "@session-manager/domain/ports/inbound/CleanupPort"
import type { RollbackPort } from "@session-manager/domain/ports/inbound/RollbackPort"
import type { MaintenanceFileSystemPort } from "@session-manager/domain/ports/outbound/MaintenanceFileSystemPort"

/** Restores paired cleanup snapshots through the existing offline rollback path. */
export class CleanupRollbackUseCase implements Pick<CleanupPort, "rollback"> {
  private readonly rollbackPort: RollbackPort
  private readonly fileSystem: MaintenanceFileSystemPort

  constructor(rollback: RollbackPort, fileSystem: MaintenanceFileSystemPort) {
    this.rollbackPort = rollback
    this.fileSystem = fileSystem
  }

  rollback(input: CleanupRollbackInput): CleanupRollbackOutcome {
    const profile = profileAt("clean", input.dataHome)
    const opencodeSnapshot = joinPath(input.backupDir, CLEAN_OPENCODE_SNAPSHOT)
    const contextSnapshot = joinPath(input.backupDir, CLEAN_CONTEXT_SNAPSHOT)
    const contextRequested =
      this.fileSystem.exists(contextSnapshot) || this.fileSystem.exists(profile.contextDb)
    const dbPaths = contextRequested ? [profile.opencodeDb, profile.contextDb] : [profile.opencodeDb]
    const missing = !this.fileSystem.exists(opencodeSnapshot)
      ? `Backup is missing ${CLEAN_OPENCODE_SNAPSHOT}: ${opencodeSnapshot}`
      : contextRequested && !this.fileSystem.exists(contextSnapshot)
        ? `Backup is missing ${CLEAN_CONTEXT_SNAPSHOT}: ${contextSnapshot}`
        : null
    if (missing !== null) return this.refused(input, profile.dataHome, missing)

    try {
      const outcomes = this.rollbackPort.executeAll({
        backupDir: input.backupDir,
        image: "OpenCode",
        liveStores: dbPaths,
        dbPaths,
      })
      const restored: CleanupRestoredStore[] = [
        { store: "opencode", snapshot: baseName(opencodeSnapshot), db_path: profile.opencodeDb },
        ...(contextRequested
          ? [{ store: "context" as const, snapshot: baseName(contextSnapshot), db_path: profile.contextDb }]
          : []),
      ]
      const parked = [...new Set(outcomes.map((outcome) => outcome.parked))]
      const stale = new Map<string, StaleLock>()
      for (const lock of outcomes.flatMap((outcome) => outcome.staleLocksCleared))
        stale.set(`${lock.file}\u0000${lock.pid}\u0000${lock.command}\u0000${lock.since}`, lock)
      return {
        backup_dir: input.backupDir,
        data_home: profile.dataHome,
        restored,
        parked,
        stale_locks_cleared: [...stale.values()],
        ok: true,
        error: null,
      }
    } catch (error) {
      return this.refused(input, profile.dataHome, messageOf(error))
    }
  }

  private refused(input: CleanupRollbackInput, dataHome: string, error: string): CleanupRollbackOutcome {
    return {
      backup_dir: input.backupDir,
      data_home: dataHome,
      restored: [],
      parked: [],
      stale_locks_cleared: [],
      ok: false,
      error,
    }
  }
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}
