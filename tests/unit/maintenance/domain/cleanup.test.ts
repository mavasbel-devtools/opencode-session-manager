import { describe, expect, it } from "bun:test"
import { CleanupVerificationError } from "@session-manager/domain/errors/CleanupVerificationError"
import { DatabaseBusyError } from "@session-manager/domain/errors/DatabaseBusyError"
import {
  CLEAN_BACKUP_PREFIX,
  CLEAN_CONTEXT_SNAPSHOT,
  CLEAN_DEFAULT_OLDER_THAN,
  CLEAN_DEFAULT_OLDER_THAN_DAYS,
  CLEAN_EXIT_FAILURE,
  CLEAN_EXIT_OK,
  CLEAN_EXIT_USAGE,
  CLEAN_MS_PER_DAY,
  CLEAN_OPENCODE_SNAPSHOT,
  DEFAULT_CLEANUP_OPTIONS,
  REPAIR_MODES,
  cleanBackupDir,
  cleanupLines,
  cleanupReportOptions,
  cutoffMs,
  isExpired,
  parseOlderThan,
  parseRepairMode,
  selectExpiredSessions,
  type CleanupPostconditions,
  type CleanupReport,
  type MagicContextInspection,
  type OpenCodeInspection,
  type VacuumStoreResult,
} from "@session-manager/domain/model/Cleanup"

describe("cleanup constants and parsing", () => {
  it("exposes the defaults and exit codes", () => {
    expect(CLEAN_DEFAULT_OLDER_THAN_DAYS).toBe(30)
    expect(CLEAN_DEFAULT_OLDER_THAN).toBe("30d")
    expect(CLEAN_MS_PER_DAY).toBe(86_400_000)
    expect(CLEAN_BACKUP_PREFIX).toBe("clean-backup-")
    expect(CLEAN_OPENCODE_SNAPSHOT).toBe("opencode.db")
    expect(CLEAN_CONTEXT_SNAPSHOT).toBe("context.db")
    expect(CLEAN_EXIT_OK).toBe(0)
    expect(CLEAN_EXIT_FAILURE).toBe(1)
    expect(CLEAN_EXIT_USAGE).toBe(2)
    expect(DEFAULT_CLEANUP_OPTIONS).toEqual({ olderThanDays: 30, repair: "all", vacuum: true })
    expect(REPAIR_MODES).toEqual(["all", "none"])
  })

  it("parses positive whole-day durations and rejects everything else", () => {
    expect(parseOlderThan("1d")).toBe(1)
    expect(parseOlderThan("30d")).toBe(30)
    expect(parseOlderThan("365d")).toBe(365)
    for (const raw of ["", "d", "0d", "-1d", "30x", "30", "30.5d", "+1d", " 30d", "030d"]) {
      expect(() => parseOlderThan(raw)).toThrow(`--older-than must be a positive whole number of days such as 30d (got "${raw}")`)
    }
    expect(() => parseOlderThan("9".repeat(400) + "d")).toThrow("--older-than is too large")
  })

  it("parses repair modes and rejects unknown values", () => {
    expect(parseRepairMode("all")).toBe("all")
    expect(parseRepairMode("none")).toBe("none")
    expect(() => parseRepairMode("some")).toThrow('--repair must be one of all, none (got "some")')
  })

  it("builds the snapshot folder under the data home", () => {
    expect(cleanBackupDir("/data", "2026-12-21T00-00-00")).toBe("/data/clean-backup-2026-12-21T00-00-00")
    expect(cleanBackupDir("/data/", "stamp")).toBe("/data/clean-backup-stamp")
  })
})

describe("cutoff and expiry boundary", () => {
  it("computes cutoff as now minus whole days and keeps the exact cutoff", () => {
    const now = 2_000_000_000_000
    const cutoff = cutoffMs(now, 30)
    expect(cutoff).toBe(now - 30 * 86_400_000)
    expect(isExpired(cutoff - 1, cutoff)).toBe(true)
    expect(isExpired(cutoff, cutoff)).toBe(false)
    expect(isExpired(cutoff + 1, cutoff)).toBe(false)
  })
})

describe("v1/v2 expiry selection", () => {
  const cutoff = 1000
  it("counts v1-only, v2-only and overlap; deletes expired overlap from both tables together", () => {
    const selection = selectExpiredSessions(
      [
        { id: "old-v1", timeUpdated: 999 },
        { id: "new-v1", timeUpdated: 1000 },
        { id: "old-overlap", timeUpdated: 500 },
        { id: "one-old", timeUpdated: 500 },
        { id: "one-new", timeUpdated: 500 },
        { id: "both-new", timeUpdated: 2000 },
        { id: "at-overlap", timeUpdated: 500 },
      ],
      [
        { id: "old-v2", timeUpdated: 1 },
        { id: "new-v2", timeUpdated: 5000 },
        { id: "old-overlap", timeUpdated: 600 },
        { id: "one-old", timeUpdated: 5000 },
        { id: "one-new", timeUpdated: 1500 },
        { id: "both-new", timeUpdated: 1500 },
        { id: "at-overlap", timeUpdated: 1000 },
      ],
      cutoff,
    )
    expect(selection.expired).toEqual(["old-overlap", "old-v1", "old-v2"])
    expect(selection.expired_v1).toEqual(["old-overlap", "old-v1"])
    expect(selection.expired_v2).toEqual(["old-overlap", "old-v2"])
    expect(selection.v1_only).toBe(2)
    expect(selection.v2_only).toBe(2)
    expect(selection.overlap).toBe(5)
    expect(selection.expired_v1_only).toBe(1)
    expect(selection.expired_v2_only).toBe(1)
    expect(selection.expired_overlap).toBe(1)
    expect(selection.kept_overlap).toBe(4)
  })

  it("uses the newest timestamp when a table repeats an id and handles empty stores", () => {
    const selection = selectExpiredSessions(
      [
        { id: "dup", timeUpdated: 500 },
        { id: "dup", timeUpdated: 100 },
        { id: "kept", timeUpdated: 1500 },
        { id: "kept", timeUpdated: 900 },
      ],
      [],
      cutoff,
    )
    expect(selection.expired).toEqual(["dup"])
    expect(selectExpiredSessions([], [], cutoff)).toMatchObject({ expired: [], v1_only: 0, v2_only: 0, overlap: 0 })
  })
})

const opencodeInspection = (overrides: Partial<OpenCodeInspection> = {}): OpenCodeInspection => ({
  sessions_v1: 3,
  sessions_v2: 4,
  overlap_sessions: 1,
  expired_v1_only: 1,
  expired_v2_only: 1,
  expired_overlap: 1,
  expired_sessions: 3,
  expired_messages: 10,
  expired_parts: 20,
  orphan_messages: 2,
  orphan_parts: 3,
  part_session_mismatches: 1,
  dangling_parent_ids: 1,
  dangling_fork_ids: 1,
  orphan_blob_refs: 2,
  unreferenced_blobs: 1,
  ...overrides,
})

const contextInspection = (overrides: Partial<MagicContextInspection> = {}): MagicContextInspection => ({
  expired_sessions: 2,
  session_state_sessions: 3,
  orphan_sessions: 1,
  session_rows: { tags: 4 },
  orphan_rows: 5,
  orphan_messages: 2,
  stale_compartments: 1,
  memory_sources_cleared: 2,
  session_projects_deleted: 1,
  session_projects_repaired: 1,
  ...overrides,
})

const verification = {
  integrity: ["ok"],
  integrity_ok: true,
  foreign_key_violations: 0,
  foreign_keys_ok: true,
  expired_sessions_remaining: 0,
  orphan_rows_remaining: 0,
  failures: [],
}

const postconditions = (overrides: Partial<CleanupPostconditions> = {}): CleanupPostconditions => ({
  opencode_integrity_ok: true,
  opencode_foreign_keys_ok: true,
  context_integrity_ok: true,
  context_foreign_keys_ok: true,
  expired_sessions_remaining: 0,
  orphan_rows_remaining: 0,
  project_rows_unchanged: true,
  failed: [],
  ok: true,
  ...overrides,
})

const vacuumStore = (overrides: Partial<VacuumStoreResult> = {}): VacuumStoreResult => ({
  store: "opencode",
  db_path: "/data/opencode/opencode.db",
  status: "done",
  attempts: 1,
  before_bytes: 400,
  after_bytes: 200,
  before_pages: 100,
  after_pages: 50,
  before_freelist: 40,
  after_freelist: 0,
  before_integrity: ["ok"],
  after_integrity: ["ok"],
  error: null,
  ...overrides,
})

const baseReport = (overrides: Partial<CleanupReport> = {}): CleanupReport => ({
  phase: "plan",
  dry_run: true,
  options: cleanupReportOptions(DEFAULT_CLEANUP_OPTIONS),
  now_ms: 2_000_000_000_000,
  cutoff_ms: 2_000_000_000_000 - 30 * 86_400_000,
  data_home: "/data",
  opencode_db: "/data/opencode/opencode.db",
  context_db: null,
  opencode: opencodeInspection(),
  context: null,
  opencode_result: null,
  context_result: null,
  snapshot: null,
  backup_dir: null,
  vacuum: null,
  postconditions: null,
  ok: true,
  error: null,
  ...overrides,
})

describe("cleanup report formatting", () => {
  it("reports an option summary", () => {
    expect(cleanupReportOptions({ olderThanDays: 7, repair: "none", vacuum: false })).toEqual({
      older_than_days: 7,
      older_than: "7d",
      repair: "none",
      vacuum: false,
    })
  })

  it("renders a read-only plan with the installed context store", () => {
    const lines = cleanupLines(
      baseReport({
        context_db: "/data/cortexkit/magic-context/context.db",
        context: contextInspection(),
      }),
    )
    expect(lines).toEqual([
      "Clean plan: /data (read-only)",
      "Older than 30d (updated before 2033-04-18T03:33:20.000Z); repair all; vacuum on",
      "opencode.db: /data/opencode/opencode.db",
      "  3 expired sessions (1 v1-only, 1 v2-only, 1 overlap of 1) of 3 v1 and 4 v2 sessions",
      "  messages 10, parts 20, orphan messages 2, orphan parts 3, part session fixes 1, parent fixes 1, fork fixes 1, orphan blob refs 2, unreferenced blobs 1",
      "context.db: /data/cortexkit/magic-context/context.db — 1 orphan sessions, 5 orphan rows, 2 orphan history rows, 1 stale compartments, 2 memory sources cleared, 1 session projects deleted, 1 repaired",
      "Read-only plan; no store was changed.",
    ])
  })

  it("renders a plan without a context store and without an opencode inspection", () => {
    const lines = cleanupLines(baseReport({ opencode: null }))
    expect(lines).toContain("context.db: not-installed")
    expect(lines.some((line) => line.startsWith("  "))).toBe(false)
  })

  it("renders a completed run with backup, vacuum, postconditions and applied counts", () => {
    const report = baseReport({
      phase: "completed",
      dry_run: false,
      options: cleanupReportOptions({ olderThanDays: 7, repair: "none", vacuum: true }),
      context_db: "/data/context.db",
      context: contextInspection(),
      opencode_result: { deleted: { session: 2, message: 3 }, repaired: { part: 1 }, verification },
      context_result: { deleted: { tags: 4 }, repaired: { session_projects: 1 }, verification },
      snapshot: {
        dir: "/data/clean-backup-stamp",
        files: [
          { store: "opencode", source: "/data/opencode/opencode.db", snapshot: "/data/clean-backup-stamp/opencode.db" },
          { store: "context", source: "/data/context.db", snapshot: "/data/clean-backup-stamp/context.db" },
        ],
      },
      backup_dir: "/data/clean-backup-stamp",
      vacuum: {
        status: "done",
        stores: [
          vacuumStore(),
          vacuumStore({ store: "context", db_path: "/data/context.db", attempts: 2, status: "skipped", error: "not requested" }),
        ],
        error: null,
      },
      postconditions: postconditions(),
      ok: true,
    })
    expect(cleanupLines(report)).toEqual([
      "Clean completed: /data",
      "Older than 7d (updated before 2033-04-18T03:33:20.000Z); repair none; vacuum on",
      "opencode.db: /data/opencode/opencode.db",
      "  3 expired sessions (1 v1-only, 1 v2-only, 1 overlap of 1) of 3 v1 and 4 v2 sessions",
      "  messages 10, parts 20, orphan messages 2, orphan parts 3, part session fixes 1, parent fixes 1, fork fixes 1, orphan blob refs 2, unreferenced blobs 1",
      "context.db: /data/context.db — 1 orphan sessions, 5 orphan rows, 2 orphan history rows, 1 stale compartments, 2 memory sources cleared, 1 session projects deleted, 1 repaired",
      "  OpenCode: deleted 5 rows, repaired 1 rows",
      "  Magic Context: deleted 4 rows, repaired 1 rows",
      "Backup: /data/clean-backup-stamp (2 files)",
      "Undo: opencode-session-manager clean rollback /data/clean-backup-stamp --data /data",
      "Vacuum: done",
      "opencode vacuum: done — 400 → 200 bytes, 100 → 50 pages, freelist 40 → 0 (1 attempts)",
      "context vacuum: skipped: not requested",
      "Postconditions: ok",
      "Cleanup complete.",
    ])
  })

  it("renders partial and blocked reports with errors and failed postconditions", () => {
    const blocked = cleanupLines(
      baseReport({
        phase: "partial",
        dry_run: false,
        vacuum: {
          status: "blocked",
          stores: [vacuumStore({ status: "blocked", attempts: 3, error: "database is locked" }), vacuumStore({ store: "context", status: "blocked", attempts: 3 })],
          error: "database is locked",
        },
        backup_dir: "/data/clean-backup-x",
        snapshot: null,
        postconditions: postconditions({ ok: false, failed: ["orphan_rows_remaining"] }),
        ok: false,
        error: "context failed",
      }),
    )
    expect(blocked).toEqual([
      "Clean partial: /data",
      "Older than 30d (updated before 2033-04-18T03:33:20.000Z); repair all; vacuum on",
      "opencode.db: /data/opencode/opencode.db",
      "  3 expired sessions (1 v1-only, 1 v2-only, 1 overlap of 1) of 3 v1 and 4 v2 sessions",
      "  messages 10, parts 20, orphan messages 2, orphan parts 3, part session fixes 1, parent fixes 1, fork fixes 1, orphan blob refs 2, unreferenced blobs 1",
      "context.db: not-installed",
      "Backup: /data/clean-backup-x (0 files)",
      "Undo: opencode-session-manager clean rollback /data/clean-backup-x --data /data",
      "Vacuum: blocked",
      "Vacuum error: database is locked",
      "opencode vacuum: blocked after 3 attempts: database is locked",
      "context vacuum: blocked after 3 attempts",
      "Postconditions failed: orphan_rows_remaining",
      "Error: context failed",
      "Cleanup partial.",
    ])
  })

  it("uses an empty error suffix for skipped vacuum stores and plain failure verdict", () => {
    const lines = cleanupLines(
      baseReport({
        phase: "failed",
        dry_run: false,
        options: cleanupReportOptions({ olderThanDays: 30, repair: "all", vacuum: false }),
        vacuum: { status: "skipped", stores: [vacuumStore({ status: "skipped" })], error: null },
        ok: false,
      }),
    )
    expect(lines).toContain("Vacuum: skipped")
    expect(lines).toContain("opencode vacuum: skipped")
    expect(lines.at(-1)).toBe("Cleanup failed.")
  })
})

describe("cleanup errors", () => {
  it("carries store path, operation and attempts on DatabaseBusyError", () => {
    const error = new DatabaseBusyError("/data/opencode.db", "vacuum", 3)
    expect(error.name).toBe("DatabaseBusyError")
    expect(error._tag).toBe("DatabaseBusyError")
    expect(error.storePath).toBe("/data/opencode.db")
    expect(error.operation).toBe("vacuum")
    expect(error.attempts).toBe(3)
    expect(error.message).toBe("/data/opencode.db is busy during vacuum after 3 attempts; the cleanup and its backup were kept")
  })

  it("carries the store path and failure list on CleanupVerificationError", () => {
    const error = new CleanupVerificationError("/data/context.db", ["integrity_check", "orphan_rows_remaining"])
    expect(error.name).toBe("CleanupVerificationError")
    expect(error._tag).toBe("CleanupVerificationError")
    expect(error.storePath).toBe("/data/context.db")
    expect(error.failures).toEqual(["integrity_check", "orphan_rows_remaining"])
    expect(error.message).toBe(
      "/data/context.db failed cleanup verification (integrity_check, orphan_rows_remaining); the store was left unchanged",
    )
  })
})
