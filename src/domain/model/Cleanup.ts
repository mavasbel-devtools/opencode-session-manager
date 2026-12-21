import { joinPath } from "@session-manager/domain/model/DatabasePaths"

/** Cleanup defaults and CLI constants. */
export const CLEAN_DEFAULT_OLDER_THAN_DAYS = 30
export const CLEAN_DEFAULT_OLDER_THAN = `${CLEAN_DEFAULT_OLDER_THAN_DAYS}d`
export const CLEAN_MS_PER_DAY = 86_400_000
export const CLEAN_BACKUP_PREFIX = "clean-backup-"
export const CLEAN_OPENCODE_SNAPSHOT = "opencode.db"
export const CLEAN_CONTEXT_SNAPSHOT = "context.db"

export const CLEAN_EXIT_OK = 0
export const CLEAN_EXIT_FAILURE = 1
export const CLEAN_EXIT_USAGE = 2

/** `--repair`: repair structural inconsistencies (`all`) or only delete (`none`). */
export type RepairMode = "all" | "none"
export const CLEAN_DEFAULT_REPAIR: RepairMode = "all"
export const CLEAN_DEFAULT_VACUUM = true
export const REPAIR_MODES: readonly RepairMode[] = ["all", "none"]

export interface CleanupOptions {
  readonly olderThanDays: number
  readonly repair: RepairMode
  readonly vacuum: boolean
}

export const DEFAULT_CLEANUP_OPTIONS: CleanupOptions = {
  olderThanDays: CLEAN_DEFAULT_OLDER_THAN_DAYS,
  repair: CLEAN_DEFAULT_REPAIR,
  vacuum: CLEAN_DEFAULT_VACUUM,
}

/** Parses `--older-than <N>d`: a positive whole number of days. */
export function parseOlderThan(raw: string): number {
  const match = /^([1-9][0-9]*)d$/.exec(raw)
  if (match === null) throw new RangeError(`--older-than must be a positive whole number of days such as 30d (got "${raw}")`)
  const days = Number(match[1])
  if (!Number.isSafeInteger(days)) throw new RangeError(`--older-than is too large: "${raw}"`)
  return days
}

/** Parses `--repair <all|none>`. */
export function parseRepairMode(raw: string): RepairMode {
  if (raw === "all" || raw === "none") return raw
  throw new RangeError(`--repair must be one of ${REPAIR_MODES.join(", ")} (got "${raw}")`)
}

/** Sessions updated before this epoch-millisecond cutoff are expired; one exactly at the cutoff is kept. */
export function cutoffMs(nowMs: number, olderThanDays: number): number {
  return nowMs - olderThanDays * CLEAN_MS_PER_DAY
}

/** Strict age rule: expired when `timeUpdated < cutoffMs`; exactly at the cutoff is kept. */
export function isExpired(timeUpdated: number, cutoff: number): boolean {
  return timeUpdated < cutoff
}

/** The folder holding the pre-change snapshots for a cleanup starting at `stamp`. */
export function cleanBackupDir(dataHome: string, stamp: string): string {
  return joinPath(dataHome, `${CLEAN_BACKUP_PREFIX}${stamp}`)
}

export interface SessionTime {
  readonly id: string
  readonly timeUpdated: number
}

/** Which stored sessions are expired and would be deleted, per OpenCode generation. */
export interface CleanupSelection {
  /** Logical session ids whose authoritative timestamp is expired (each once). */
  readonly expired: readonly string[]
  /** Ids to delete from the legacy `session` table (v1-only expired plus expired overlaps). */
  readonly expired_v1: readonly string[]
  /** Ids to delete from `session_v2` (v2-only expired plus expired overlaps). */
  readonly expired_v2: readonly string[]
  readonly v1_only: number
  readonly v2_only: number
  readonly overlap: number
  readonly expired_v1_only: number
  readonly expired_v2_only: number
  readonly expired_overlap: number
  readonly kept_overlap: number
}

/**
 * Selects expired sessions across legacy v1 and v2 tables. An id present in both generations is one
 * logical session whose newest `timeUpdated` decides: it is deleted from both tables together when
 * that newest time is expired, and kept in both otherwise.
 */
export function selectExpiredSessions(v1: readonly SessionTime[], v2: readonly SessionTime[], cutoff: number): CleanupSelection {
  const timesV1 = newestById(v1)
  const timesV2 = newestById(v2)
  const ids = [...new Set([...timesV1.keys(), ...timesV2.keys()])].sort()
  const expired: string[] = []
  const expiredV1: string[] = []
  const expiredV2: string[] = []
  let v1Only = 0
  let v2Only = 0
  let overlap = 0
  let expiredV1Only = 0
  let expiredV2Only = 0
  let expiredOverlap = 0
  let keptOverlap = 0
  for (const id of ids) {
    const t1 = timesV1.get(id)
    const t2 = timesV2.get(id)
    if (t1 !== undefined && t2 !== undefined) {
      overlap += 1
      if (isExpired(Math.max(t1, t2), cutoff)) {
        expiredOverlap += 1
        expired.push(id)
        expiredV1.push(id)
        expiredV2.push(id)
      } else {
        keptOverlap += 1
      }
    } else if (t1 !== undefined) {
      v1Only += 1
      if (isExpired(t1, cutoff)) {
        expiredV1Only += 1
        expired.push(id)
        expiredV1.push(id)
      }
    } else if (t2 !== undefined) {
      v2Only += 1
      if (isExpired(t2, cutoff)) {
        expiredV2Only += 1
        expired.push(id)
        expiredV2.push(id)
      }
    }
  }
  return {
    expired,
    expired_v1: expiredV1,
    expired_v2: expiredV2,
    v1_only: v1Only,
    v2_only: v2Only,
    overlap,
    expired_v1_only: expiredV1Only,
    expired_v2_only: expiredV2Only,
    expired_overlap: expiredOverlap,
    kept_overlap: keptOverlap,
  }
}

function newestById(rows: readonly SessionTime[]): Map<string, number> {
  const newest = new Map<string, number>()
  for (const row of rows) {
    const current = newest.get(row.id)
    if (current === undefined || row.timeUpdated > current) newest.set(row.id, row.timeUpdated)
  }
  return newest
}

export interface OpenCodeInspection {
  readonly sessions_v1: number
  readonly sessions_v2: number
  readonly overlap_sessions: number
  readonly expired_v1_only: number
  readonly expired_v2_only: number
  readonly expired_overlap: number
  readonly expired_sessions: number
  readonly expired_messages: number
  readonly expired_parts: number
  readonly orphan_messages: number
  readonly orphan_parts: number
  readonly part_session_mismatches: number
  readonly dangling_parent_ids: number
  readonly dangling_fork_ids: number
  readonly orphan_blob_refs: number
  readonly unreferenced_blobs: number
}

/** Result of SQLite's own checks and the cleanup postconditions after one store transaction. */
export interface CleanupVerification {
  readonly integrity: readonly string[]
  readonly integrity_ok: boolean
  readonly foreign_key_violations: number
  readonly foreign_keys_ok: boolean
  readonly expired_sessions_remaining: number
  readonly orphan_rows_remaining: number
  readonly failures: readonly string[]
}

export interface OpenCodeCleanupResult {
  readonly deleted: Readonly<Record<string, number>>
  readonly repaired: Readonly<Record<string, number>>
  readonly verification: CleanupVerification
}

export interface MagicContextInspection {
  readonly expired_sessions: number
  readonly session_state_sessions: number
  readonly orphan_sessions: number
  readonly session_rows: Readonly<Record<string, number>>
  readonly orphan_rows: number
  readonly orphan_messages: number
  readonly stale_compartments: number
  readonly memory_sources_cleared: number
  readonly session_projects_deleted: number
  readonly session_projects_repaired: number
}

export interface MagicContextCleanupResult {
  readonly deleted: Readonly<Record<string, number>>
  readonly repaired: Readonly<Record<string, number>>
  readonly verification: CleanupVerification
}

export type CleanupStoreName = "opencode" | "context"

export interface SnapshotFile {
  readonly store: CleanupStoreName
  readonly source: string
  readonly snapshot: string
}

export interface SnapshotInfo {
  readonly dir: string
  readonly files: readonly SnapshotFile[]
}

export type VacuumStatus = "done" | "skipped" | "blocked"

export interface VacuumStoreResult {
  readonly store: CleanupStoreName
  readonly db_path: string
  readonly status: VacuumStatus
  readonly attempts: number
  readonly before_bytes: number | null
  readonly after_bytes: number | null
  readonly before_pages: number | null
  readonly after_pages: number | null
  readonly before_freelist: number | null
  readonly after_freelist: number | null
  readonly before_integrity: readonly string[] | null
  readonly after_integrity: readonly string[] | null
  readonly error: string | null
}

export interface VacuumReport {
  readonly status: VacuumStatus
  readonly stores: readonly VacuumStoreResult[]
  readonly error: string | null
}

export interface CleanupPostconditions {
  readonly opencode_integrity_ok: boolean
  readonly opencode_foreign_keys_ok: boolean
  readonly context_integrity_ok: boolean | null
  readonly context_foreign_keys_ok: boolean | null
  readonly expired_sessions_remaining: number
  readonly orphan_rows_remaining: number
  readonly project_rows_unchanged: boolean | null
  readonly failed: readonly string[]
  readonly ok: boolean
}

export type CleanupPhase = "plan" | "completed" | "partial" | "failed"

export interface CleanupReportOptions {
  readonly older_than_days: number
  readonly older_than: string
  readonly repair: RepairMode
  readonly vacuum: boolean
}

/** The report of a plan or a run, ready for snake_case JSON output. */
export interface CleanupReport {
  readonly phase: CleanupPhase
  readonly dry_run: boolean
  readonly options: CleanupReportOptions
  readonly now_ms: number
  readonly cutoff_ms: number
  readonly data_home: string
  readonly opencode_db: string
  readonly context_db: string | null
  readonly opencode: OpenCodeInspection | null
  readonly context: MagicContextInspection | null
  readonly opencode_result: OpenCodeCleanupResult | null
  readonly context_result: MagicContextCleanupResult | null
  readonly snapshot: SnapshotInfo | null
  readonly backup_dir: string | null
  readonly vacuum: VacuumReport | null
  readonly postconditions: CleanupPostconditions | null
  readonly ok: boolean
  readonly error: string | null
}

export function cleanupReportOptions(options: CleanupOptions): CleanupReportOptions {
  return {
    older_than_days: options.olderThanDays,
    older_than: `${options.olderThanDays}d`,
    repair: options.repair,
    vacuum: options.vacuum,
  }
}

function countTotal(counts: Readonly<Record<string, number>>): number {
  return Object.values(counts).reduce((sum, value) => sum + value, 0)
}

function contextSummary(context: MagicContextInspection): string {
  return `${context.orphan_sessions} orphan sessions, ${context.orphan_rows} orphan rows, ${context.orphan_messages} orphan history rows, ${context.stale_compartments} stale compartments, ${context.memory_sources_cleared} memory sources cleared, ${context.session_projects_deleted} session projects deleted, ${context.session_projects_repaired} repaired`
}

function appliedSummary(label: string, deleted: Readonly<Record<string, number>>, repaired: Readonly<Record<string, number>>): string {
  return `${label}: deleted ${countTotal(deleted)} rows, repaired ${countTotal(repaired)} rows`
}

function snapshotLines(report: CleanupReport): string[] {
  if (report.backup_dir === null) return []
  const files = report.snapshot === null ? 0 : report.snapshot.files.length
  return [`Backup: ${report.backup_dir} (${files} files)`, `Undo: opencode-session-manager clean rollback ${report.backup_dir} --data ${report.data_home}`]
}

function vacuumStoreLine(result: VacuumStoreResult): string {
  if (result.status === "done") {
    return `${result.store} vacuum: done — ${result.before_bytes} → ${result.after_bytes} bytes, ${result.before_pages} → ${result.after_pages} pages, freelist ${result.before_freelist} → ${result.after_freelist} (${result.attempts} attempts)`
  }
  if (result.status === "blocked") return `${result.store} vacuum: blocked after ${result.attempts} attempts${result.error === null ? "" : `: ${result.error}`}`
  return `${result.store} vacuum: skipped${result.error === null ? "" : `: ${result.error}`}`
}

function vacuumLines(report: CleanupReport): string[] {
  if (report.vacuum === null) return []
  const lines = [`Vacuum: ${report.vacuum.status}`]
  if (report.vacuum.error !== null) lines.push(`Vacuum error: ${report.vacuum.error}`)
  for (const store of report.vacuum.stores) lines.push(vacuumStoreLine(store))
  return lines
}

function postconditionLines(report: CleanupReport): string[] {
  const checks = report.postconditions
  if (checks === null) return []
  if (checks.ok) return ["Postconditions: ok"]
  return [`Postconditions failed: ${checks.failed.join(", ")}`]
}

/** The report of a plan or run for a person, one line per fact. */
export function cleanupLines(report: CleanupReport): string[] {
  const lines: string[] = [
    `Clean ${report.phase}: ${report.data_home}${report.dry_run ? " (read-only)" : ""}`,
    `Older than ${report.options.older_than} (updated before ${new Date(report.cutoff_ms).toISOString()}); repair ${report.options.repair}; vacuum ${report.options.vacuum ? "on" : "off"}`,
    `opencode.db: ${report.opencode_db}`,
  ]
  if (report.opencode !== null) {
    const o = report.opencode
    lines.push(
      `  ${o.expired_sessions} expired sessions (${o.expired_v1_only} v1-only, ${o.expired_v2_only} v2-only, ${o.expired_overlap} overlap of ${o.overlap_sessions}) of ${o.sessions_v1} v1 and ${o.sessions_v2} v2 sessions`,
      `  messages ${o.expired_messages}, parts ${o.expired_parts}, orphan messages ${o.orphan_messages}, orphan parts ${o.orphan_parts}, part session fixes ${o.part_session_mismatches}, parent fixes ${o.dangling_parent_ids}, fork fixes ${o.dangling_fork_ids}, orphan blob refs ${o.orphan_blob_refs}, unreferenced blobs ${o.unreferenced_blobs}`,
    )
  }
  lines.push(report.context === null ? "context.db: not-installed" : `context.db: ${report.context_db} — ${contextSummary(report.context)}`)
  if (report.opencode_result !== null) lines.push(`  ${appliedSummary("OpenCode", report.opencode_result.deleted, report.opencode_result.repaired)}`)
  if (report.context_result !== null) lines.push(`  ${appliedSummary("Magic Context", report.context_result.deleted, report.context_result.repaired)}`)
  lines.push(...snapshotLines(report), ...vacuumLines(report), ...postconditionLines(report))
  if (report.error !== null) lines.push(`Error: ${report.error}`)
  if (report.phase === "plan") lines.push("Read-only plan; no store was changed.")
  else if (report.ok) lines.push("Cleanup complete.")
  else lines.push(`Cleanup ${report.phase}.`)
  return lines
}
