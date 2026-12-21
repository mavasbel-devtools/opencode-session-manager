import type { GuardService } from "@session-manager/application/GuardService"
import type { StoreLockService } from "@session-manager/application/StoreLockService"
import { CleanupVerificationError } from "@session-manager/domain/errors/CleanupVerificationError"
import { DatabaseBusyError } from "@session-manager/domain/errors/DatabaseBusyError"
import { TargetExistsError } from "@session-manager/domain/errors/TargetExistsError"
import {
  CLEAN_CONTEXT_SNAPSHOT,
  CLEAN_EXIT_FAILURE,
  CLEAN_EXIT_OK,
  CLEAN_OPENCODE_SNAPSHOT,
  cleanBackupDir,
  cleanupReportOptions,
  cutoffMs,
  type CleanupPostconditions,
  type CleanupReport,
  type CleanupStoreName,
  type MagicContextCleanupResult,
  type OpenCodeCleanupResult,
  type SnapshotFile,
  type SnapshotInfo,
  type VacuumReport,
  type VacuumStoreResult,
} from "@session-manager/domain/model/Cleanup"
import { joinPath } from "@session-manager/domain/model/DatabasePaths"
import { profileAt, type Profile } from "@session-manager/domain/model/Profile"
import type { CleanupPort, CleanupRunInput, CleanupRunOutcome } from "@session-manager/domain/ports/inbound/CleanupPort"
import type { MagicContextCleanupStorePort } from "@session-manager/domain/ports/outbound/MagicContextCleanupStorePort"
import type { MaintenanceFileSystemPort } from "@session-manager/domain/ports/outbound/MaintenanceFileSystemPort"
import type { OpenCodeCleanupStorePort } from "@session-manager/domain/ports/outbound/OpenCodeCleanupStorePort"
import type { RuntimePort } from "@session-manager/domain/ports/outbound/RuntimePort"
import type { SqlitePort } from "@session-manager/domain/ports/outbound/SqlitePort"
import type { RequiredSpacePolicy } from "@session-manager/domain/services/RequiredSpacePolicy"

type ReportBase = Pick<CleanupReport, "dry_run" | "options" | "now_ms" | "cutoff_ms" | "data_home" | "opencode_db">

interface SnapshotStore {
  readonly store: CleanupStoreName
  readonly source: string
}

/**
 * Orchestrates an online cleanup under all stores' locks: pre-check space, snapshot every store
 * with `VACUUM INTO`, apply OpenCode then Magic Context, verify postconditions and optionally
 * compact online. The backup folder is always retained; every failure becomes a report outcome.
 */
export class CleanupRunUseCase implements Pick<CleanupPort, "run"> {
  private readonly opencodeStore: OpenCodeCleanupStorePort
  private readonly magicStore: MagicContextCleanupStorePort
  private readonly sqlite: SqlitePort
  private readonly fileSystem: MaintenanceFileSystemPort
  private readonly space: RequiredSpacePolicy
  private readonly guard: GuardService
  private readonly runtime: RuntimePort
  private readonly locks: StoreLockService

  constructor(
    opencodeStore: OpenCodeCleanupStorePort,
    magicStore: MagicContextCleanupStorePort,
    sqlite: SqlitePort,
    fileSystem: MaintenanceFileSystemPort,
    space: RequiredSpacePolicy,
    guard: GuardService,
    runtime: RuntimePort,
    locks: StoreLockService,
  ) {
    this.opencodeStore = opencodeStore
    this.magicStore = magicStore
    this.sqlite = sqlite
    this.fileSystem = fileSystem
    this.space = space
    this.guard = guard
    this.runtime = runtime
    this.locks = locks
  }

  run(input: CleanupRunInput): CleanupRunOutcome {
    const profile = profileAt("clean", input.dataHome)
    const now = this.runtime.now()
    const cutoff = cutoffMs(now, input.olderThanDays)
    const base: ReportBase = {
      dry_run: false,
      options: cleanupReportOptions({ olderThanDays: input.olderThanDays, repair: input.repair, vacuum: input.vacuum }),
      now_ms: now,
      cutoff_ms: cutoff,
      data_home: profile.dataHome,
      opencode_db: profile.opencodeDb,
    }
    if (!this.fileSystem.exists(profile.opencodeDb))
      return this.outcome(this.failure(base, null, `OpenCode store not found: ${profile.opencodeDb}`, null, null))

    const contextPresent = this.fileSystem.exists(profile.contextDb)
    const contextDb = contextPresent ? profile.contextDb : null
    const lockStores = [profile.opencodeDb, ...(contextPresent ? [profile.contextDb] : [])]
    try {
      return this.outcome(this.locks.hold(lockStores, "clean", () => this.runLocked(input, profile, cutoff, contextPresent, base)))
    } catch (error) {
      return this.outcome(this.failure(base, contextDb, error, null, null))
    }
  }

  private runLocked(
    input: CleanupRunInput,
    profile: Profile,
    cutoff: number,
    contextPresent: boolean,
    base: ReportBase,
  ): CleanupReport {
    const contextDb = contextPresent ? profile.contextDb : null
    const stores: readonly SnapshotStore[] = [
      { store: "opencode", source: profile.opencodeDb },
      ...(contextPresent ? [{ store: "context" as const, source: profile.contextDb }] : []),
    ]

    try {
      let requiredBytes = 0
      for (const entry of stores) {
        const walPath = `${entry.source}-wal`
        const walBytes = this.fileSystem.exists(walPath) ? this.fileSystem.size(walPath) : 0
        requiredBytes += this.space.requiredBytes(this.sqlite.pageStats(entry.source), walBytes)
      }
      this.guard.checkSpace({ dbPath: profile.opencodeDb, requiredBytes })
    } catch (error) {
      return this.failure(base, contextDb, error, null, null)
    }

    const backupDir = cleanBackupDir(profile.dataHome, this.runtime.stamp())
    if (this.fileSystem.exists(backupDir)) return this.failure(base, contextDb, new TargetExistsError(backupDir), null, null)

    let snapshot: SnapshotInfo
    try {
      this.fileSystem.mkdirp(backupDir)
      const files: SnapshotFile[] = []
      for (const entry of stores) {
        const snapshotPath = joinPath(backupDir, entry.store === "opencode" ? CLEAN_OPENCODE_SNAPSHOT : CLEAN_CONTEXT_SNAPSHOT)
        this.sqlite.vacuumInto(entry.source, snapshotPath)
        this.sqlite.setWal(snapshotPath)
        if (!this.sqlite.integrity(snapshotPath).integrity_ok) throw new CleanupVerificationError(snapshotPath, ["snapshot_integrity"])
        files.push({ store: entry.store, source: entry.source, snapshot: snapshotPath })
      }
      snapshot = { dir: backupDir, files }
    } catch (error) {
      return this.failure(base, contextDb, error, backupDir, null)
    }

    let opencodeResult: OpenCodeCleanupResult
    try {
      opencodeResult = this.opencodeStore.apply(profile.opencodeDb, cutoff, input.repair)
    } catch (error) {
      return this.failure(base, contextDb, error, backupDir, snapshot)
    }

    let contextResult: MagicContextCleanupResult | null = null
    if (contextPresent) {
      try {
        contextResult = this.magicStore.apply(profile.contextDb, cutoff, input.repair)
      } catch (error) {
        const failed = [...opencodeResult.verification.failures, "context_cleanup_failed"]
        const postconditions: CleanupPostconditions = {
          opencode_integrity_ok: opencodeResult.verification.integrity_ok,
          opencode_foreign_keys_ok: opencodeResult.verification.foreign_keys_ok,
          context_integrity_ok: null,
          context_foreign_keys_ok: null,
          expired_sessions_remaining: opencodeResult.verification.expired_sessions_remaining,
          orphan_rows_remaining: opencodeResult.verification.orphan_rows_remaining,
          project_rows_unchanged: null,
          failed,
          ok: false,
        }
        return {
          ...base,
          phase: "partial",
          context_db: contextDb,
          opencode: null,
          context: null,
          opencode_result: opencodeResult,
          context_result: null,
          snapshot,
          backup_dir: backupDir,
          vacuum: null,
          postconditions,
          ok: false,
          error: messageOf(error),
        }
      }
    }

    const failed = [
      ...opencodeResult.verification.failures,
      ...(contextResult === null ? [] : contextResult.verification.failures),
    ]
    const postconditions: CleanupPostconditions = {
      opencode_integrity_ok: opencodeResult.verification.integrity_ok,
      opencode_foreign_keys_ok: opencodeResult.verification.foreign_keys_ok,
      context_integrity_ok: contextResult === null ? null : contextResult.verification.integrity_ok,
      context_foreign_keys_ok: contextResult === null ? null : contextResult.verification.foreign_keys_ok,
      expired_sessions_remaining:
        opencodeResult.verification.expired_sessions_remaining +
        (contextResult === null ? 0 : contextResult.verification.expired_sessions_remaining),
      orphan_rows_remaining:
        opencodeResult.verification.orphan_rows_remaining +
        (contextResult === null ? 0 : contextResult.verification.orphan_rows_remaining),
      project_rows_unchanged:
        contextResult === null ? null : !contextResult.verification.failures.some((failure) => failure.startsWith("preserved_rows_changed")),
      failed,
      ok: failed.length === 0,
    }

    const vacuum = input.vacuum ? this.vacuumAll(stores) : this.skippedVacuum(stores)
    const ok = postconditions.ok && vacuum.status !== "blocked"
    const error = !postconditions.ok
      ? `Postconditions failed: ${postconditions.failed.join(", ")}`
      : vacuum.status === "blocked"
        ? vacuum.error
        : null
    return {
      ...base,
      phase: "completed",
      context_db: contextDb,
      opencode: null,
      context: null,
      opencode_result: opencodeResult,
      context_result: contextResult,
      snapshot,
      backup_dir: backupDir,
      vacuum,
      postconditions,
      ok,
      error,
    }
  }

  private skippedVacuum(stores: readonly SnapshotStore[]): VacuumReport {
    return {
      status: "skipped",
      error: null,
      stores: stores.map((entry) => ({
        store: entry.store,
        db_path: entry.source,
        status: "skipped",
        attempts: 0,
        before_bytes: null,
        after_bytes: null,
        before_pages: null,
        after_pages: null,
        before_freelist: null,
        after_freelist: null,
        before_integrity: null,
        after_integrity: null,
        error: null,
      })),
    }
  }

  private vacuumAll(stores: readonly SnapshotStore[]): VacuumReport {
    const results = stores.map((entry) => this.vacuumStore(entry.store, entry.source))
    const blocked = results.find((result) => result.status === "blocked")
    return {
      status: blocked === undefined ? "done" : "blocked",
      stores: results,
      error: blocked === undefined ? null : blocked.error,
    }
  }

  private vacuumStore(store: CleanupStoreName, dbPath: string): VacuumStoreResult {
    const vacuumInPlace = this.sqlite.vacuumInPlace
    if (vacuumInPlace === undefined) return this.blockedVacuum(store, dbPath, 0, "in-place vacuum not supported")
    try {
      const result = vacuumInPlace.call(this.sqlite, dbPath)
      return {
        store,
        db_path: dbPath,
        status: "done",
        attempts: result.attempts,
        before_bytes: result.before_bytes,
        after_bytes: result.after_bytes,
        before_pages: result.before_pages,
        after_pages: result.after_pages,
        before_freelist: result.before_freelist,
        after_freelist: result.after_freelist,
        before_integrity: result.before_integrity,
        after_integrity: result.after_integrity,
        error: null,
      }
    } catch (error) {
      const attempts = error instanceof DatabaseBusyError ? error.attempts : 0
      return this.blockedVacuum(store, dbPath, attempts, messageOf(error))
    }
  }

  private blockedVacuum(store: CleanupStoreName, dbPath: string, attempts: number, error: string): VacuumStoreResult {
    return {
      store,
      db_path: dbPath,
      status: "blocked",
      attempts,
      before_bytes: null,
      after_bytes: null,
      before_pages: null,
      after_pages: null,
      before_freelist: null,
      after_freelist: null,
      before_integrity: null,
      after_integrity: null,
      error,
    }
  }

  private failure(
    base: ReportBase,
    contextDb: string | null,
    error: unknown,
    backupDir: string | null,
    snapshot: SnapshotInfo | null,
  ): CleanupReport {
    return {
      ...base,
      phase: "failed",
      context_db: contextDb,
      opencode: null,
      context: null,
      opencode_result: null,
      context_result: null,
      snapshot,
      backup_dir: backupDir,
      vacuum: null,
      postconditions: null,
      ok: false,
      error: messageOf(error),
    }
  }

  private outcome(report: CleanupReport): CleanupRunOutcome {
    return { report, ok: report.ok, error: report.error, exit_code: report.ok ? CLEAN_EXIT_OK : CLEAN_EXIT_FAILURE }
  }
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}
