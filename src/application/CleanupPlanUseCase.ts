import {
  cleanupReportOptions,
  cutoffMs,
  type CleanupReport,
  type MagicContextInspection,
  type OpenCodeInspection,
} from "@session-manager/domain/model/Cleanup"
import { profileAt } from "@session-manager/domain/model/Profile"
import type { CleanupPlanInput, CleanupPort } from "@session-manager/domain/ports/inbound/CleanupPort"
import type { MagicContextCleanupStorePort } from "@session-manager/domain/ports/outbound/MagicContextCleanupStorePort"
import type { MaintenanceFileSystemPort } from "@session-manager/domain/ports/outbound/MaintenanceFileSystemPort"
import type { OpenCodeCleanupStorePort } from "@session-manager/domain/ports/outbound/OpenCodeCleanupStorePort"
import type { RuntimePort } from "@session-manager/domain/ports/outbound/RuntimePort"

type ReportBase = Pick<CleanupReport, "dry_run" | "options" | "now_ms" | "cutoff_ms" | "data_home" | "opencode_db">

/** Builds the read-only cleanup plan from both store inspection ports. It takes no lock and writes nothing. */
export class CleanupPlanUseCase implements Pick<CleanupPort, "plan"> {
  private readonly opencodeStore: OpenCodeCleanupStorePort
  private readonly magicStore: MagicContextCleanupStorePort
  private readonly fileSystem: MaintenanceFileSystemPort
  private readonly runtime: RuntimePort

  constructor(
    opencodeStore: OpenCodeCleanupStorePort,
    magicStore: MagicContextCleanupStorePort,
    fileSystem: MaintenanceFileSystemPort,
    runtime: RuntimePort,
  ) {
    this.opencodeStore = opencodeStore
    this.magicStore = magicStore
    this.fileSystem = fileSystem
    this.runtime = runtime
  }

  plan(input: CleanupPlanInput): CleanupReport {
    const profile = profileAt("clean", input.dataHome)
    const now = this.runtime.now()
    const cutoff = cutoffMs(now, input.olderThanDays)
    const base: ReportBase = {
      dry_run: true,
      options: cleanupReportOptions({ olderThanDays: input.olderThanDays, repair: input.repair, vacuum: input.vacuum }),
      now_ms: now,
      cutoff_ms: cutoff,
      data_home: profile.dataHome,
      opencode_db: profile.opencodeDb,
    }
    const failedReport = (
      error: unknown,
      contextDb: string | null,
      opencode: OpenCodeInspection | null,
      context: MagicContextInspection | null,
    ): CleanupReport => ({
      ...base,
      phase: "failed",
      context_db: contextDb,
      opencode,
      context,
      opencode_result: null,
      context_result: null,
      snapshot: null,
      backup_dir: null,
      vacuum: null,
      postconditions: null,
      ok: false,
      error: messageOf(error),
    })

    if (!this.fileSystem.exists(profile.opencodeDb)) return failedReport(`OpenCode store not found: ${profile.opencodeDb}`, null, null, null)

    let opencode: OpenCodeInspection
    try {
      opencode = this.opencodeStore.inspect(profile.opencodeDb, cutoff)
    } catch (error) {
      return failedReport(error, null, null, null)
    }

    if (!this.fileSystem.exists(profile.contextDb))
      return {
        ...base,
        phase: "plan",
        context_db: null,
        opencode,
        context: null,
        opencode_result: null,
        context_result: null,
        snapshot: null,
        backup_dir: null,
        vacuum: null,
        postconditions: null,
        ok: true,
        error: null,
      }

    let context: MagicContextInspection | null
    try {
      context = this.magicStore.inspect(profile.contextDb, cutoff)
    } catch (error) {
      return failedReport(error, profile.contextDb, opencode, null)
    }

    return {
      ...base,
      phase: "plan",
      context_db: context === null ? null : profile.contextDb,
      opencode,
      context,
      opencode_result: null,
      context_result: null,
      snapshot: null,
      backup_dir: null,
      vacuum: null,
      postconditions: null,
      ok: true,
      error: null,
    }
  }
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}
