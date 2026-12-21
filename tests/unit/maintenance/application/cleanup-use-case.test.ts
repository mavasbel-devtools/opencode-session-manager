import { test } from "bun:test"
import assert from "node:assert/strict"
import { CleanupPlanUseCase } from "@session-manager/application/CleanupPlanUseCase"
import { CleanupRollbackUseCase } from "@session-manager/application/CleanupRollbackUseCase"
import { CleanupRunUseCase } from "@session-manager/application/CleanupRunUseCase"
import { GuardService } from "@session-manager/application/GuardService"
import { StoreLockService } from "@session-manager/application/StoreLockService"
import { DatabaseBusyError } from "@session-manager/domain/errors/DatabaseBusyError"
import { ProcessRunningError } from "@session-manager/domain/errors/ProcessRunningError"
import {
  CLEAN_CONTEXT_SNAPSHOT,
  CLEAN_OPENCODE_SNAPSHOT,
  cleanBackupDir,
  cutoffMs,
  type CleanupReport,
  type MagicContextCleanupResult,
  type MagicContextInspection,
  type OpenCodeCleanupResult,
  type OpenCodeInspection,
  type SnapshotInfo,
} from "@session-manager/domain/model/Cleanup"
import type { PageStats } from "@session-manager/domain/model/Database"
import { profileAt } from "@session-manager/domain/model/Profile"
import type { StaleLock } from "@session-manager/domain/model/StoreLock"
import type { CleanupRollbackOutcome, CleanupRunOutcome } from "@session-manager/domain/ports/inbound/CleanupPort"
import type { RollbackOutcome, RollbackPort } from "@session-manager/domain/ports/inbound/RollbackPort"
import type { MagicContextCleanupStorePort } from "@session-manager/domain/ports/outbound/MagicContextCleanupStorePort"
import type { OpenCodeCleanupStorePort } from "@session-manager/domain/ports/outbound/OpenCodeCleanupStorePort"
import type { RuntimePort } from "@session-manager/domain/ports/outbound/RuntimePort"
import type { SqlitePort } from "@session-manager/domain/ports/outbound/SqlitePort"
import type { VacuumInPlaceResult } from "@session-manager/domain/ports/outbound/SqlitePort"
import { RequiredSpacePolicy } from "@session-manager/domain/services/RequiredSpacePolicy"
import { FakeFileSystem } from "@test/support/maintenance/fakes/file-system"
import { FakeHolders } from "@test/support/maintenance/fakes/holders"
import { FakeStoreLock } from "@test/support/maintenance/fakes/locks"
import { FakeProcessList } from "@test/support/maintenance/fakes/processes"

const NOW = 1_800_000_000_000
const STAMP = "2026-12-21-01-02-03"
const HOME = "C:/data"
const PROFILE = profileAt("clean", HOME)
const OPENCODE = PROFILE.opencodeDb
const CONTEXT = PROFILE.contextDb
const BACKUP = cleanBackupDir(HOME, STAMP)
const OPENCODE_SNAPSHOT = `${BACKUP}/${CLEAN_OPENCODE_SNAPSHOT}`
const CONTEXT_SNAPSHOT = `${BACKUP}/${CLEAN_CONTEXT_SNAPSHOT}`
const OPTIONS = { olderThanDays: 30, repair: "all" as const, vacuum: true }

class FixedRuntime implements RuntimePort {
  constructor() {}

  pid(): number {
    return 4242
  }

  platform(): string {
    return "linux"
  }

  now(): number {
    return NOW
  }

  stamp(): string {
    return STAMP
  }

  temporaryDirectory(): string {
    return "C:/tmp"
  }

  homeDirectory(): string {
    return "C:/home"
  }
}

const OPENCODE_INSPECTION: OpenCodeInspection = {
  sessions_v1: 3,
  sessions_v2: 4,
  overlap_sessions: 2,
  expired_v1_only: 1,
  expired_v2_only: 1,
  expired_overlap: 1,
  expired_sessions: 3,
  expired_messages: 2,
  expired_parts: 2,
  orphan_messages: 1,
  orphan_parts: 1,
  part_session_mismatches: 1,
  dangling_parent_ids: 1,
  dangling_fork_ids: 1,
  orphan_blob_refs: 1,
  unreferenced_blobs: 1,
}

const CONTEXT_INSPECTION: MagicContextInspection = {
  expired_sessions: 2,
  session_state_sessions: 5,
  orphan_sessions: 1,
  session_rows: { tags: 4 },
  orphan_rows: 9,
  orphan_messages: 3,
  stale_compartments: 1,
  memory_sources_cleared: 1,
  session_projects_deleted: 1,
  session_projects_repaired: 1,
}

function openCodeResult(failures: readonly string[] = [], remaining = 0): OpenCodeCleanupResult {
  return {
    deleted: { "session_v2": 2 },
    repaired: { "session_part": 1 },
    verification: {
      integrity: failures.includes("integrity") ? ["broken"] : ["ok"],
      integrity_ok: !failures.includes("integrity"),
      foreign_key_violations: failures.includes("foreign_keys") ? 1 : 0,
      foreign_keys_ok: !failures.includes("foreign_keys"),
      expired_sessions_remaining: remaining,
      orphan_rows_remaining: 0,
      failures,
    },
  }
}

function contextResult(failures: readonly string[] = [], remaining = 0): MagicContextCleanupResult {
  return {
    deleted: { tags: 4 },
    repaired: { session_projects: 1 },
    verification: {
      integrity: failures.includes("integrity") ? ["broken"] : ["ok"],
      integrity_ok: !failures.includes("integrity"),
      foreign_key_violations: failures.includes("foreign_keys") ? 1 : 0,
      foreign_keys_ok: !failures.includes("foreign_keys"),
      expired_sessions_remaining: remaining,
      orphan_rows_remaining: 2,
      failures,
    },
  }
}

class FakeOpenCodeStore implements OpenCodeCleanupStorePort {
  public inspection: OpenCodeInspection = OPENCODE_INSPECTION
  public result: OpenCodeCleanupResult = openCodeResult()
  public inspectError: Error | null = null
  public applyError: Error | null = null
  public readonly events: string[] = []
  public readonly applied: Array<{ dbPath: string; cutoff: number; repair: string }> = []

  constructor() {}

  inspect(dbPath: string, cutoff: number): OpenCodeInspection {
    this.events.push(`inspect:${dbPath}:${cutoff}`)
    if (this.inspectError !== null) throw this.inspectError
    return this.inspection
  }

  apply(dbPath: string, cutoff: number, repair: "all" | "none"): OpenCodeCleanupResult {
    this.events.push("apply:opencode")
    this.applied.push({ dbPath, cutoff, repair })
    if (this.applyError !== null) throw this.applyError
    return this.result
  }
}

class FakeMagicStore implements MagicContextCleanupStorePort {
  public inspection: MagicContextInspection | null = CONTEXT_INSPECTION
  public result: MagicContextCleanupResult = contextResult()
  public inspectError: Error | null = null
  public applyError: Error | null = null
  public readonly events: string[] = []
  public readonly applied: Array<{ dbPath: string; cutoff: number; repair: string }> = []

  constructor() {}

  inspect(dbPath: string, cutoff: number): MagicContextInspection | null {
    this.events.push(`inspect:${dbPath}:${cutoff}`)
    if (this.inspectError !== null) throw this.inspectError
    return this.inspection
  }

  apply(dbPath: string, cutoff: number, repair: "all" | "none"): MagicContextCleanupResult {
    this.events.push("apply:context")
    this.applied.push({ dbPath, cutoff, repair })
    if (this.applyError !== null) throw this.applyError
    return this.result
  }
}

const PAGES: PageStats = {
  page_size: 4096,
  page_count: 10,
  freelist_count: 2,
  logical_bytes: 40960,
  free_bytes: 8192,
  auto_vacuum: 0,
}

const VACUUM_RESULT: VacuumInPlaceResult = {
  attempts: 1,
  before_bytes: 1000,
  after_bytes: 400,
  before_pages: 10,
  after_pages: 4,
  before_freelist: 3,
  after_freelist: 0,
  before_integrity: ["ok"],
  after_integrity: ["ok"],
}

interface SqliteOptions {
  readonly vacuum?: (dbPath: string) => VacuumInPlaceResult
  readonly missingVacuum?: boolean
  readonly failIntegrity?: boolean
  readonly onVacuumInto?: (source: string, target: string) => void
  readonly onPageStats?: (dbPath: string) => void
  readonly events?: string[]
}

function makeSqlite(options: SqliteOptions = {}): SqlitePort {
  const events = options.events ?? []
  const vacuum = options.vacuum ?? (() => VACUUM_RESULT)
  const base: SqlitePort = {
    pageStats(dbPath: string): PageStats {
      events.push(`pageStats:${dbPath}`)
      options.onPageStats?.(dbPath)
      return PAGES
    },
    journalMode() {
      return "wal"
    },
    fingerprint() {
      return { schema: [], header: { userVersion: 0, applicationId: 0 }, tables: {} }
    },
    integrity(dbPath: string) {
      events.push(`integrity:${dbPath}`)
      const ok = options.failIntegrity !== true
      return { integrity_ok: ok, integrity: ok ? ["ok"] : ["bad"], foreign_key_violations: 0 }
    },
    vacuumInto(source: string, target: string): void {
      events.push(`vacuumInto:${source}->${target}`)
      options.onVacuumInto?.(source, target)
    },
    setWal(dbPath: string): void {
      events.push(`setWal:${dbPath}`)
    },
  }
  if (options.missingVacuum === true) return base
  return {
    ...base,
    vacuumInPlace(dbPath: string): VacuumInPlaceResult {
      events.push(`vacuumInPlace:${dbPath}`)
      return vacuum(dbPath)
    },
  }
}

interface World {
  readonly fs: FakeFileSystem
  readonly opencode: FakeOpenCodeStore
  readonly magic: FakeMagicStore
  readonly sqlite: SqlitePort
  readonly lock: FakeStoreLock
  readonly guard: GuardService
  readonly runtime: FixedRuntime
  readonly events: string[]
  readonly planUseCase: (fs?: FakeFileSystem) => CleanupPlanUseCase
  readonly runUseCase: (overrides?: Partial<{ sqlite: SqlitePort; space: RequiredSpacePolicy; guard: GuardService }>) => CleanupRunUseCase
}

function world(options: { readonly context?: boolean; readonly sqlite?: SqliteOptions } = {}): World {
  const events = options.sqlite?.events ?? []
  const fs = new FakeFileSystem()
  fs.add(OPENCODE, "opencode")
  if (options.context !== false) fs.add(CONTEXT, "context")
  const opencode = new FakeOpenCodeStore()
  const magic = new FakeMagicStore()
  const sqlite = makeSqlite(options.sqlite)
  const lock = new FakeStoreLock()
  const runtime = new FixedRuntime()
  const guard = new GuardService(fs, new FakeProcessList(), new FakeHolders())
  const locks = new StoreLockService(lock, runtime)
  return {
    fs,
    opencode,
    magic,
    sqlite,
    lock,
    guard,
    runtime,
    events,
    planUseCase: (fileSystem = fs) => new CleanupPlanUseCase(opencode, magic, fileSystem, runtime),
    runUseCase: (overrides = {}) =>
      new CleanupRunUseCase(
        opencode,
        magic,
        overrides.sqlite ?? sqlite,
        fs,
        overrides.space ?? new RequiredSpacePolicy(),
        overrides.guard ?? guard,
        runtime,
        locks,
      ),
  }
}

function run(w: World, input: Partial<typeof OPTIONS> = {}, overrides = {}): CleanupRunOutcome {
  return w.runUseCase(overrides).run({ dataHome: HOME, ...OPTIONS, ...input })
}

function assertFailedNoWrites(report: CleanupReport): void {
  assert.equal(report.phase, "failed")
  assert.equal(report.ok, false)
  assert.equal(report.snapshot, null)
  assert.equal(report.opencode_result, null)
}

// ---------------------------------------------------------------- plan

test("[UC-CL1] plan reports the missing OpenCode store without inspecting or writing", () => {
  const w = world()
  w.fs.remove(OPENCODE)
  const report = w.planUseCase().plan({ dataHome: HOME, ...OPTIONS })
  assert.equal(report.phase, "failed")
  assert.equal(report.dry_run, true)
  assert.equal(report.ok, false)
  assert.equal(report.error, `OpenCode store not found: ${OPENCODE}`)
  assert.equal(report.context_db, null)
  assert.equal(report.opencode, null)
  assert.equal(report.context, null)
  assert.equal(report.opencode_db, OPENCODE)
  assert.equal(report.data_home, HOME)
  assert.equal(report.now_ms, NOW)
  assert.equal(report.cutoff_ms, cutoffMs(NOW, 30))
  assert.deepEqual(report.options, { older_than_days: 30, older_than: "30d", repair: "all", vacuum: true })
  assert.equal(report.snapshot, null)
  assert.equal(report.vacuum, null)
  assert.equal(report.postconditions, null)
  assert.deepEqual(w.opencode.events, [])
  assert.equal(w.lock.taken.length, 0)
  assert.deepEqual(w.fs.renames, [])
})

test("[UC-CL1] plan without an installed context store reports context not-installed and ok", () => {
  const w = world({ context: false })
  const report = w.planUseCase().plan({ dataHome: HOME, ...OPTIONS })
  assert.equal(report.phase, "plan")
  assert.equal(report.ok, true)
  assert.equal(report.error, null)
  assert.equal(report.context_db, null)
  assert.deepEqual(report.opencode, OPENCODE_INSPECTION)
  assert.equal(report.context, null)
  assert.equal(report.dry_run, true)
  assert.deepEqual(w.opencode.events, [`inspect:${OPENCODE}:${cutoffMs(NOW, 30)}`])
  assert.deepEqual(w.magic.events, [])
})

test("[UC-CL1] plan treats a null context inspection as not-installed", () => {
  const w = world()
  w.magic.inspection = null
  const report = w.planUseCase().plan({ dataHome: HOME, ...OPTIONS })
  assert.equal(report.phase, "plan")
  assert.equal(report.ok, true)
  assert.equal(report.context_db, null)
  assert.equal(report.context, null)
  assert.deepEqual(w.magic.events, [`inspect:${CONTEXT}:${cutoffMs(NOW, 30)}`])
})

test("[UC-CL1] plan catches OpenCode inspection errors and reports failure", () => {
  const w = world()
  w.opencode.inspectError = new Error("corrupt store")
  const report = w.planUseCase().plan({ dataHome: HOME, ...OPTIONS })
  assert.equal(report.phase, "failed")
  assert.equal(report.ok, false)
  assert.equal(report.error, "corrupt store")
  assert.equal(report.opencode, null)
  assert.equal(report.context, null)
  assert.equal(report.context_db, null)
  assert.deepEqual(w.magic.events, [])
})

test("[UC-CL1] plan catches Magic Context inspection errors and keeps the OpenCode inspection", () => {
  const w = world()
  w.magic.inspectError = new Error("context unreadable")
  const report = w.planUseCase().plan({ dataHome: HOME, ...OPTIONS })
  assert.equal(report.phase, "failed")
  assert.equal(report.ok, false)
  assert.equal(report.error, "context unreadable")
  assert.equal(report.context_db, CONTEXT)
  assert.deepEqual(report.opencode, OPENCODE_INSPECTION)
  assert.equal(report.context, null)
})

test("[UC-CL1] plan success reports both inspections, cutoff and options", () => {
  const w = world()
  const report = w.planUseCase().plan({ dataHome: HOME, olderThanDays: 7, repair: "none", vacuum: false })
  assert.equal(report.phase, "plan")
  assert.equal(report.ok, true)
  assert.equal(report.error, null)
  assert.equal(report.dry_run, true)
  assert.equal(report.cutoff_ms, cutoffMs(NOW, 7))
  assert.deepEqual(report.options, { older_than_days: 7, older_than: "7d", repair: "none", vacuum: false })
  assert.equal(report.context_db, CONTEXT)
  assert.deepEqual(report.opencode, OPENCODE_INSPECTION)
  assert.deepEqual(report.context, CONTEXT_INSPECTION)
  assert.equal(report.snapshot, null)
  assert.equal(report.backup_dir, null)
  assert.deepEqual(w.lock.taken, [])
})

// ---------------------------------------------------------------- run

test("[UC-CL2] run with a missing OpenCode store fails without locking, snapshotting or applying", () => {
  const w = world()
  w.fs.remove(OPENCODE)
  const outcome = run(w)
  assert.equal(outcome.report.phase, "failed")
  assert.equal(outcome.report.dry_run, false)
  assert.equal(outcome.ok, false)
  assert.equal(outcome.exit_code, 1)
  assert.equal(outcome.error, `OpenCode store not found: ${OPENCODE}`)
  assert.equal(outcome.report.snapshot, null)
  assert.equal(outcome.report.backup_dir, null)
  assert.deepEqual(w.lock.taken, [])
  assert.deepEqual(w.opencode.applied, [])
  assert.deepEqual(w.magic.applied, [])
  assert.equal(w.fs.exists(BACKUP), false)
})

test("[UC-CL2] run locks all stores, sums required space with WAL bytes before any snapshot, and snapshots before applying", () => {
  const w = world()
  w.fs.add(`${OPENCODE}-wal`, "w".repeat(100))
  w.fs.add(`${CONTEXT}-wal`, "w".repeat(200))
  const order: string[] = []
  const sqlite = makeSqlite({
    events: order,
    onVacuumInto: (_source, target) => {
      w.fs.add(target, "snapshot")
    },
  })
  const originalApply = w.opencode.apply.bind(w.opencode)
  w.opencode.apply = (dbPath, cutoff, repair) => {
    order.push("apply:opencode")
    return originalApply(dbPath, cutoff, repair)
  }
  const originalContextApply = w.magic.apply.bind(w.magic)
  w.magic.apply = (dbPath, cutoff, repair) => {
    order.push("apply:context")
    return originalContextApply(dbPath, cutoff, repair)
  }
  w.fs.free = 2 * (40960 - 8192) * 2 + 300
  const outcome = run(w, {}, { sqlite })
  assert.equal(outcome.ok, true)
  assert.equal(outcome.exit_code, 0)
  assert.equal(outcome.report.phase, "completed")
  assert.deepEqual(w.lock.taken, [[OPENCODE, CONTEXT]])
  assert.equal(w.lock.releases, 1)

  // checkSpace is dimensioned exactly: one byte less free fails.
  const wTight = world()
  wTight.fs.add(`${OPENCODE}-wal`, "w".repeat(100))
  wTight.fs.add(`${CONTEXT}-wal`, "w".repeat(200))
  wTight.fs.free = 2 * (40960 - 8192) * 2 + 299
  const tight = run(wTight)
  assert.equal(tight.report.phase, "failed")
  assert.equal(tight.report.error, `not enough free disk space: ${wTight.fs.free} B free, ${2 * (40960 - 8192) * 2 + 300} B required`)
  assert.equal(tight.report.snapshot, null)
  assert.deepEqual(wTight.opencode.applied, [])
  assert.equal(wTight.fs.exists(BACKUP), false)

  assert.equal(order[0], `pageStats:${OPENCODE}`)
  assert.equal(order[1], `pageStats:${CONTEXT}`)
  assert.ok(order.indexOf(`vacuumInto:${OPENCODE}->${OPENCODE_SNAPSHOT}`) < order.indexOf(`apply:opencode`))
  assert.ok(order.indexOf(`vacuumInto:${CONTEXT}->${CONTEXT_SNAPSHOT}`) < order.indexOf(`apply:opencode`))
  assert.ok(order.indexOf("apply:opencode") < order.indexOf("apply:context"))
  assert.deepEqual(order.slice(order.indexOf("apply:context") + 1), [`vacuumInPlace:${OPENCODE}`, `vacuumInPlace:${CONTEXT}`])
})

test("[UC-CL2] run calls setWal and integrity on each snapshot before applying", () => {
  const events: string[] = []
  const w = world({ sqlite: { events } })
  const sqlite = makeSqlite({
    events,
    onVacuumInto: (_source, target) => w.fs.add(target, "snapshot"),
  })
  const outcome = run(w, {}, { sqlite })
  assert.equal(outcome.ok, true)
  assert.deepEqual(events.slice(0, 6), [
    `pageStats:${OPENCODE}`,
    `pageStats:${CONTEXT}`,
    `vacuumInto:${OPENCODE}->${OPENCODE_SNAPSHOT}`,
    `setWal:${OPENCODE_SNAPSHOT}`,
    `integrity:${OPENCODE_SNAPSHOT}`,
    `vacuumInto:${CONTEXT}->${CONTEXT_SNAPSHOT}`,
  ])
  assert.equal(events[6], `setWal:${CONTEXT_SNAPSHOT}`)
  assert.equal(events[7], `integrity:${CONTEXT_SNAPSHOT}`)
  assert.deepEqual(outcome.report.snapshot, {
    dir: BACKUP,
    files: [
      { store: "opencode", source: OPENCODE, snapshot: OPENCODE_SNAPSHOT },
      { store: "context", source: CONTEXT, snapshot: CONTEXT_SNAPSHOT },
    ],
  })
  assert.equal(outcome.report.backup_dir, BACKUP)
  assert.equal(w.fs.exists(OPENCODE_SNAPSHOT), true)
})

test("[UC-CL2] run fails before applying when a snapshot fails integrity and retains the partial backup", () => {
  const w = world({
    sqlite: {
      failIntegrity: true,
      onVacuumInto: (_source, target) => w.fs.add(target, "snapshot"),
    },
  })
  const outcome = run(w)
  assert.equal(outcome.report.phase, "failed")
  assert.equal(outcome.ok, false)
  assert.equal(outcome.exit_code, 1)
  assert.equal(outcome.error, `${OPENCODE_SNAPSHOT} failed cleanup verification (snapshot_integrity); the store was left unchanged`)
  assert.equal(outcome.report.backup_dir, BACKUP)
  assert.equal(outcome.report.snapshot, null)
  assert.equal(w.fs.exists(BACKUP), true)
  assert.equal(w.fs.exists(OPENCODE_SNAPSHOT), true)
  assert.deepEqual(w.opencode.applied, [])
  assert.deepEqual(w.magic.applied, [])
})

test("[UC-CL2] run fails and retains the backup when a snapshot copy throws mid-way", () => {
  const w = world({
    sqlite: {
      onVacuumInto: (source, target) => {
        if (source === CONTEXT) throw new Error("disk full during snapshot")
        w.fs.add(target, "snapshot")
      },
    },
  })
  const outcome = run(w)
  assert.equal(outcome.report.phase, "failed")
  assert.equal(outcome.error, "disk full during snapshot")
  assert.equal(outcome.report.backup_dir, BACKUP)
  assert.equal(outcome.report.snapshot, null)
  assert.equal(outcome.report.ok, false)
  assert.deepEqual(w.opencode.applied, [])
  assert.equal(w.fs.exists(OPENCODE_SNAPSHOT), true)
})

test("[UC-CL2] run refuses an existing backup directory without writing", () => {
  const w = world()
  w.fs.mkdirp(BACKUP)
  const outcome = run(w)
  assert.equal(outcome.report.phase, "failed")
  assert.equal(outcome.error, `refusing to overwrite existing ${BACKUP}`)
  assert.equal(outcome.ok, false)
  assert.equal(outcome.exit_code, 1)
  assert.deepEqual(w.opencode.applied, [])
})

test("[UC-CL2] run reports an OpenCode apply failure with the snapshot retained", () => {
  const w = world()
  w.opencode.applyError = new Error("opencode transaction failed")
  const outcome = run(w)
  assert.equal(outcome.report.phase, "failed")
  assert.equal(outcome.report.error, "opencode transaction failed")
  assert.equal(outcome.report.opencode_result, null)
  assert.equal(outcome.report.context_result, null)
  assert.notEqual(outcome.report.snapshot, null)
  assert.equal(outcome.report.backup_dir, BACKUP)
  assert.equal(outcome.report.ok, false)
  assert.equal(outcome.exit_code, 1)
  assert.deepEqual(w.magic.applied, [])
})

test("[UC-CL4] run reports a partial outcome when the Magic Context apply fails after OpenCode committed", () => {
  const w = world()
  w.magic.applyError = new Error("context transaction failed")
  const outcome = run(w)
  const report = outcome.report
  assert.equal(report.phase, "partial")
  assert.equal(report.ok, false)
  assert.equal(outcome.exit_code, 1)
  assert.equal(report.error, "context transaction failed")
  assert.deepEqual(report.opencode_result, openCodeResult())
  assert.equal(report.context_result, null)
  assert.equal(report.backup_dir, BACKUP)
  assert.equal(report.snapshot?.files.length, 2)
  assert.equal(report.vacuum, null)
  assert.deepEqual(report.postconditions, {
    opencode_integrity_ok: true,
    opencode_foreign_keys_ok: true,
    context_integrity_ok: null,
    context_foreign_keys_ok: null,
    expired_sessions_remaining: 0,
    orphan_rows_remaining: 0,
    project_rows_unchanged: null,
    failed: ["context_cleanup_failed"],
    ok: false,
  })
})

test("[UC-CL2] run completes both stores with vacuum skipped when vacuum is false", () => {
  const w = world()
  const outcome = run(w, { vacuum: false })
  const report = outcome.report
  assert.equal(report.phase, "completed")
  assert.equal(report.ok, true)
  assert.equal(outcome.ok, true)
  assert.equal(outcome.error, null)
  assert.equal(outcome.exit_code, 0)
  assert.equal(report.dry_run, false)
  assert.equal(report.context_db, CONTEXT)
  assert.deepEqual(report.opencode_result, openCodeResult())
  assert.deepEqual(report.context_result, contextResult())
  assert.deepEqual(report.postconditions, {
    opencode_integrity_ok: true,
    opencode_foreign_keys_ok: true,
    context_integrity_ok: true,
    context_foreign_keys_ok: true,
    expired_sessions_remaining: 0,
    orphan_rows_remaining: 2,
    project_rows_unchanged: true,
    failed: [],
    ok: true,
  })
  assert.deepEqual(report.vacuum, {
    status: "skipped",
    error: null,
    stores: [
      {
        store: "opencode",
        db_path: OPENCODE,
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
      },
      {
        store: "context",
        db_path: CONTEXT,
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
      },
    ],
  })
})

test("[UC-CL5] run with no context store cleans OpenCode only and skips context vacuum", () => {
  const w = world({ context: false })
  const outcome = run(w)
  const report = outcome.report
  assert.equal(report.phase, "completed")
  assert.equal(report.ok, true)
  assert.equal(outcome.exit_code, 0)
  assert.equal(report.context_db, null)
  assert.equal(report.context_result, null)
  assert.deepEqual(w.lock.taken, [[OPENCODE]])
  assert.deepEqual(w.magic.applied, [])
  assert.deepEqual(report.postconditions, {
    opencode_integrity_ok: true,
    opencode_foreign_keys_ok: true,
    context_integrity_ok: null,
    context_foreign_keys_ok: null,
    expired_sessions_remaining: 0,
    orphan_rows_remaining: 0,
    project_rows_unchanged: null,
    failed: [],
    ok: true,
  })
  assert.equal(report.vacuum?.stores.length, 1)
  assert.equal(report.vacuum?.stores[0]?.store, "opencode")
})

test("[UC-CL6] run reports vacuum done for both stores when in-place vacuum succeeds", () => {
  const w = world()
  const outcome = run(w)
  assert.equal(outcome.ok, true)
  assert.equal(outcome.report.vacuum?.status, "done")
  assert.equal(outcome.report.vacuum?.error, null)
  assert.deepEqual(outcome.report.vacuum?.stores.map((store) => [store.store, store.status, store.attempts]), [
    ["opencode", "done", 1],
    ["context", "done", 1],
  ])
  assert.equal(outcome.report.vacuum?.stores[0]?.after_bytes, 400)
  assert.equal(outcome.report.vacuum?.stores[1]?.after_pages, 4)
})

test("[UC-CL6] a busy vacuum blocks, keeps cleanup committed and backup, and still tries the other store", () => {
  const w = world({
    sqlite: {
      vacuum: (dbPath) => {
        if (dbPath === OPENCODE) throw new DatabaseBusyError(OPENCODE, "vacuum", 3)
        return VACUUM_RESULT
      },
      onVacuumInto: (_source, target) => w.fs.add(target, "snapshot"),
    },
  })
  const outcome = run(w)
  const report = outcome.report
  assert.equal(report.phase, "completed")
  assert.equal(report.ok, false)
  assert.equal(outcome.ok, false)
  assert.equal(outcome.exit_code, 1)
  assert.equal(report.backup_dir, BACKUP)
  assert.equal(report.opencode_result !== null, true)
  assert.equal(report.context_result !== null, true)
  assert.equal(report.vacuum?.status, "blocked")
  assert.equal(report.vacuum?.error, new DatabaseBusyError(OPENCODE, "vacuum", 3).message)
  assert.equal(report.vacuum?.stores[0]?.status, "blocked")
  assert.equal(report.vacuum?.stores[0]?.attempts, 3)
  assert.equal(report.vacuum?.stores[0]?.before_bytes, null)
  assert.equal(report.vacuum?.stores[1]?.status, "done")
  assert.equal(outcome.error, new DatabaseBusyError(OPENCODE, "vacuum", 3).message)
  assert.equal(w.fs.exists(BACKUP), true)
})

test("[UC-CL6] vacuum missing from the SQLite port is blocked as unsupported", () => {
  const w = world()
  const sqlite = makeSqlite({ missingVacuum: true })
  const outcome = run(w, {}, { sqlite })
  assert.equal(outcome.report.vacuum?.status, "blocked")
  assert.equal(outcome.report.vacuum?.error, "in-place vacuum not supported")
  assert.equal(outcome.report.vacuum?.stores[0]?.attempts, 0)
  assert.equal(outcome.report.ok, false)
  assert.equal(outcome.exit_code, 1)
})

test("[UC-CL6] a non-busy vacuum error is reported as blocked with zero attempts", () => {
  const w = world({
    sqlite: {
      vacuum: (dbPath) => {
        if (dbPath === CONTEXT) throw new Error("I/O error")
        return VACUUM_RESULT
      },
    },
  })
  const outcome = run(w)
  assert.equal(outcome.report.vacuum?.status, "blocked")
  assert.equal(outcome.report.vacuum?.error, "I/O error")
  assert.equal(outcome.report.vacuum?.stores[0]?.status, "done")
  assert.equal(outcome.report.vacuum?.stores[1]?.status, "blocked")
  assert.equal(outcome.report.vacuum?.stores[1]?.attempts, 0)
  assert.equal(outcome.error, "I/O error")
  assert.equal(outcome.exit_code, 1)
})

test("[UC-CL2] run aggregates verification failures defensively from both apply results", () => {
  const w = world({
    sqlite: { onVacuumInto: (_source, target) => w.fs.add(target, "snapshot") },
  })
  w.opencode.result = openCodeResult(["integrity"], 0)
  w.magic.result = contextResult(["preserved_rows_changed:memories"], 1)
  const outcome = run(w, { vacuum: false })
  const post = outcome.report.postconditions
  assert.equal(post?.opencode_integrity_ok, false)
  assert.equal(post?.context_integrity_ok, true)
  assert.equal(post?.project_rows_unchanged, false)
  assert.equal(post?.expired_sessions_remaining, 1)
  assert.equal(post?.orphan_rows_remaining, 2)
  assert.deepEqual(post?.failed, ["integrity", "preserved_rows_changed:memories"])
  assert.equal(post?.ok, false)
  assert.equal(outcome.report.ok, false)
  assert.equal(outcome.exit_code, 1)
  assert.equal(outcome.error, "Postconditions failed: integrity, preserved_rows_changed:memories")
  assert.equal(outcome.report.phase, "completed")
})

test("[UC-CL2] run catches a lock failure and returns a failure outcome without writes", () => {
  const w = world()
  w.lock.held.set(OPENCODE, { pid: 9, command: "sync", since: "2026-01-01T00:00:00.000Z" })
  const outcome = run(w)
  assert.equal(outcome.report.phase, "failed")
  assert.equal(outcome.ok, false)
  assert.equal(outcome.exit_code, 1)
  assert.equal(outcome.report.snapshot, null)
  assert.equal(outcome.report.context_db, CONTEXT)
  assert.match(outcome.error ?? "", /being written by another opencode-session-manager/)
  assert.deepEqual(w.opencode.applied, [])
  assert.equal(w.lock.releases, 0)
})

test("[UC-CL9] run carries complete snake_case report fields on success", () => {
  const w = world()
  const outcome = run(w)
  const report = outcome.report
  assert.deepEqual(Object.keys(report).sort(), [
    "backup_dir",
    "context",
    "context_db",
    "context_result",
    "cutoff_ms",
    "data_home",
    "dry_run",
    "error",
    "now_ms",
    "ok",
    "opencode",
    "opencode_db",
    "opencode_result",
    "options",
    "phase",
    "postconditions",
    "snapshot",
    "vacuum",
  ])
  assert.equal(report.now_ms, NOW)
  assert.equal(report.cutoff_ms, cutoffMs(NOW, 30))
  assert.equal(report.opencode_db, OPENCODE)
  assert.equal(report.data_home, HOME)
  assert.equal(report.context, null)
  assert.equal(report.opencode, null)
})

// ---------------------------------------------------------------- rollback

const STALE_OPENCODE: StaleLock = { file: `${OPENCODE}.session-manager.lock`, pid: 3, command: "run", since: "t" }
const STALE_CONTEXT: StaleLock = { file: `${CONTEXT}.session-manager.lock`, pid: 4, command: "run", since: "t" }

interface RollbackWorld {
  readonly fs: FakeFileSystem
  readonly calls: Array<Parameters<RollbackPort["executeAll"]>[0]>
  readonly useCase: CleanupRollbackUseCase
  readonly rollback: RollbackPort
}

function rollbackWorld(options: {
  readonly opencodeSnapshot?: boolean
  readonly contextSnapshot?: boolean
  readonly liveContext?: boolean
  readonly outcomes?: readonly RollbackOutcome[]
  readonly fail?: Error
}): RollbackWorld {
  const fs = new FakeFileSystem()
  fs.add(OPENCODE, "live")
  if (options.liveContext === true) fs.add(CONTEXT, "live")
  if (options.opencodeSnapshot !== false) fs.add(OPENCODE_SNAPSHOT, "snapshot")
  if (options.contextSnapshot === true) fs.add(CONTEXT_SNAPSHOT, "snapshot")
  const calls: Array<Parameters<RollbackPort["executeAll"]>[0]> = []
  const rollback: RollbackPort = {
    execute() {
      throw new Error("not used")
    },
    executeAll(input) {
      calls.push(input)
      if (options.fail !== undefined) throw options.fail
      return (
        options.outcomes ?? [
          { restored: ["opencode.db"], parked: `${BACKUP}/rolled-back-1`, staleLocksCleared: [STALE_OPENCODE] },
          { restored: ["context.db"], parked: `${BACKUP}/rolled-back-1`, staleLocksCleared: [STALE_OPENCODE, STALE_CONTEXT] },
        ]
      )
    },
  }
  return {
    fs,
    calls,
    rollback,
    useCase: new CleanupRollbackUseCase(rollback, fs),
  }
}

test("[UC-CL7] rollback restores paired snapshots in one executeAll call and deduplicates parked paths and stale locks", () => {
  const w = rollbackWorld({ contextSnapshot: true, liveContext: true })
  const outcome: CleanupRollbackOutcome = w.useCase.rollback({ dataHome: HOME, backupDir: BACKUP })
  assert.equal(w.calls.length, 1)
  assert.deepEqual(w.calls[0], {
    backupDir: BACKUP,
    image: "OpenCode",
    liveStores: [OPENCODE, CONTEXT],
    dbPaths: [OPENCODE, CONTEXT],
  })
  assert.equal(outcome.ok, true)
  assert.equal(outcome.error, null)
  assert.equal(outcome.backup_dir, BACKUP)
  assert.equal(outcome.data_home, HOME)
  assert.deepEqual(outcome.restored, [
    { store: "opencode", snapshot: CLEAN_OPENCODE_SNAPSHOT, db_path: OPENCODE },
    { store: "context", snapshot: CLEAN_CONTEXT_SNAPSHOT, db_path: CONTEXT },
  ])
  assert.deepEqual(outcome.parked, [`${BACKUP}/rolled-back-1`])
  assert.deepEqual(outcome.stale_locks_cleared, [STALE_OPENCODE, STALE_CONTEXT])
})

test("[UC-CL7] rollback restores only OpenCode when no context snapshot or live context exists", () => {
  const w = rollbackWorld({
    outcomes: [{ restored: ["opencode.db"], parked: `${BACKUP}/rolled-back-1`, staleLocksCleared: [] }],
  })
  const outcome = w.useCase.rollback({ dataHome: HOME, backupDir: BACKUP })
  assert.equal(outcome.ok, true)
  assert.deepEqual(w.calls[0]?.dbPaths, [OPENCODE])
  assert.deepEqual(w.calls[0]?.liveStores, [OPENCODE])
  assert.deepEqual(outcome.restored, [{ store: "opencode", snapshot: CLEAN_OPENCODE_SNAPSHOT, db_path: OPENCODE }])
})

test("[UC-CL7] rollback restores both when a context snapshot exists without a live context store", () => {
  const w = rollbackWorld({ contextSnapshot: true, liveContext: false })
  const outcome = w.useCase.rollback({ dataHome: HOME, backupDir: BACKUP })
  assert.equal(outcome.ok, true)
  assert.deepEqual(w.calls[0]?.dbPaths, [OPENCODE, CONTEXT])
})

test("[UC-CL7] rollback refuses before restoring when live context exists but its snapshot is missing", () => {
  const w = rollbackWorld({ contextSnapshot: false, liveContext: true })
  const outcome = w.useCase.rollback({ dataHome: HOME, backupDir: BACKUP })
  assert.equal(outcome.ok, false)
  assert.equal(outcome.error, `Backup is missing context.db: ${CONTEXT_SNAPSHOT}`)
  assert.deepEqual(outcome.restored, [])
  assert.deepEqual(outcome.parked, [])
  assert.deepEqual(outcome.stale_locks_cleared, [])
  assert.deepEqual(w.calls, [])
})

test("[UC-CL7] rollback refuses before restoring when the OpenCode snapshot is missing", () => {
  const w = rollbackWorld({ opencodeSnapshot: false, contextSnapshot: true })
  const outcome = w.useCase.rollback({ dataHome: HOME, backupDir: BACKUP })
  assert.equal(outcome.ok, false)
  assert.equal(outcome.error, `Backup is missing opencode.db: ${OPENCODE_SNAPSHOT}`)
  assert.deepEqual(outcome.restored, [])
  assert.equal(outcome.backup_dir, BACKUP)
  assert.equal(outcome.data_home, HOME)
  assert.deepEqual(w.calls, [])
})

test("[UC-CL7] rollback converts ProcessRunningError from executeAll into a refusal outcome", () => {
  const w = rollbackWorld({
    contextSnapshot: true,
    liveContext: true,
    fail: new ProcessRunningError("OpenCode", [10, 11], "close it first"),
  })
  const outcome = w.useCase.rollback({ dataHome: HOME, backupDir: BACKUP })
  assert.equal(outcome.ok, false)
  assert.equal(outcome.error, "OpenCode is running (PIDs 10, 11); close it first")
  assert.deepEqual(outcome.restored, [])
  assert.deepEqual(outcome.parked, [])
  assert.deepEqual(outcome.stale_locks_cleared, [])
  assert.equal(w.calls.length, 1)
  assert.deepEqual(w.calls[0]?.dbPaths, [OPENCODE, CONTEXT])
})

test("[UC-CL7] rollback catches a generic error from executeAll", () => {
  const w = rollbackWorld({ fail: new Error("renamed failed") })
  const outcome = w.useCase.rollback({ dataHome: HOME, backupDir: BACKUP })
  assert.equal(outcome.ok, false)
  assert.equal(outcome.error, "renamed failed")
  assert.deepEqual(outcome.restored, [])
})
