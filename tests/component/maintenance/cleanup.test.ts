import { afterEach, test } from "bun:test"
import assert from "node:assert/strict"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { Database } from "bun:sqlite"
import { CleanupPlanUseCase } from "@session-manager/application/CleanupPlanUseCase"
import { CleanupRollbackUseCase } from "@session-manager/application/CleanupRollbackUseCase"
import { CleanupRunUseCase } from "@session-manager/application/CleanupRunUseCase"
import { GuardService } from "@session-manager/application/GuardService"
import { RollbackUseCase } from "@session-manager/application/RollbackUseCase"
import { StoreLockService } from "@session-manager/application/StoreLockService"
import { DatabaseBusyError } from "@session-manager/domain/errors/DatabaseBusyError"
import {
  CLEAN_CONTEXT_SNAPSHOT,
  CLEAN_OPENCODE_SNAPSHOT,
  cleanBackupDir,
  cutoffMs,
  type CleanupOptions,
} from "@session-manager/domain/model/Cleanup"
import type { PageStats } from "@session-manager/domain/model/Database"
import type { MagicContextIdentityPort } from "@session-manager/domain/ports/outbound/MagicContextIdentityPort"
import type { RuntimePort } from "@session-manager/domain/ports/outbound/RuntimePort"
import type { SqlitePort, VacuumInPlaceResult } from "@session-manager/domain/ports/outbound/SqlitePort"
import { RequiredSpacePolicy } from "@session-manager/domain/services/RequiredSpacePolicy"
import { FsStoreLockAdapter } from "@session-manager/infrastructure/adapters/outbound/fs/FsStoreLockAdapter"
import { NodeMaintenanceFileSystemAdapter } from "@session-manager/infrastructure/adapters/outbound/fs/NodeMaintenanceFileSystemAdapter"
import { BunMagicContextCleanupStoreAdapter } from "@session-manager/infrastructure/adapters/outbound/sqlite/BunMagicContextCleanupStoreAdapter"
import { BunOpenCodeCleanupStoreAdapter } from "@session-manager/infrastructure/adapters/outbound/sqlite/BunOpenCodeCleanupStoreAdapter"
import { BunSessionStoreAdapter } from "@session-manager/infrastructure/adapters/outbound/sqlite/BunSessionStoreAdapter"
import { BunSqliteAdapter } from "@session-manager/infrastructure/adapters/outbound/sqlite/BunSqliteAdapter"
import { fileSha } from "@test/support/maintenance/database"
import { FakeHolders } from "@test/support/maintenance/fakes/holders"
import { FakeProcessList } from "@test/support/maintenance/fakes/processes"
import { removeTemporary, temporaryWorkspace } from "@test/support/maintenance/temporary"
import { cleanupProfilePaths, makeCleanupMagicContextStore, makeCleanupOpenCodeStore, type CleanupMagicContextSpec, type CleanupOpenCodeSpec } from "@test/support/sessions/cleanup-stores"

const NOW = 1_800_000_000_000
const CUTOFF = cutoffMs(NOW, 30)
const OLD = CUTOFF - 1
const RECENT = CUTOFF + 1
const FIRST_STAMP = "2026-12-21-10-00-00"
const SECOND_STAMP = "2026-12-21-10-00-01"
const OPTIONS: CleanupOptions = { olderThanDays: 30, repair: "all", vacuum: true }
const workspaces: string[] = []

function workspace(): string {
  const dir = temporaryWorkspace("oc-cleanup-component-")
  workspaces.push(dir)
  return dir
}

afterEach(() => {
  for (const dir of workspaces.splice(0)) removeTemporary(dir)
})

/** Fixed clock with incrementing backup stamps so each run gets a distinct backup folder. */
class ComponentRuntime implements RuntimePort {
  public clock = NOW
  private sequence = 0

  pid(): number {
    return 4242
  }

  platform(): string {
    return "linux"
  }

  now(): number {
    return this.clock
  }

  stamp(): string {
    const stamp = this.sequence === 0 ? FIRST_STAMP : this.sequence === 1 ? SECOND_STAMP : `2026-12-21-10-00-0${this.sequence}`
    this.sequence += 1
    return stamp
  }

  temporaryDirectory(): string {
    return "/tmp"
  }

  homeDirectory(): string {
    return "/home"
  }
}

/** Injected identity: only the fixture directories are on this machine. */
class FixtureIdentity implements MagicContextIdentityPort {
  private readonly byDirectory: Readonly<Record<string, string>>

  constructor(byDirectory: Readonly<Record<string, string>> = {}) {
    this.byDirectory = byDirectory
  }

  identityOf(directory: string): string | null {
    return Object.prototype.hasOwnProperty.call(this.byDirectory, directory) ? this.byDirectory[directory]! : null
  }
}

const IDENTITY = new FixtureIdentity({ "/keep": "dir:keep", "/cutoff": "dir:cutoff", "/old": "dir:old" })

/** Real SQLite port with a switch that makes in-place vacuum report the store busy. */
class ToggleSqlite implements SqlitePort {
  private readonly real = new BunSqliteAdapter()
  public blockVacuum = false

  pageStats(dbPath: string): PageStats {
    return this.real.pageStats(dbPath)
  }

  journalMode(dbPath: string) {
    return this.real.journalMode(dbPath)
  }

  fingerprint(dbPath: string) {
    return this.real.fingerprint(dbPath)
  }

  integrity(dbPath: string) {
    return this.real.integrity(dbPath)
  }

  vacuumInto(source: string, target: string): void {
    this.real.vacuumInto(source, target)
  }

  setWal(dbPath: string): void {
    this.real.setWal(dbPath)
  }

  vacuumInPlace(dbPath: string): VacuumInPlaceResult {
    if (this.blockVacuum) throw new DatabaseBusyError(dbPath, "vacuum", 3)
    return this.real.vacuumInPlace!(dbPath)
  }
}

interface ComponentWorld {
  readonly dir: string
  readonly opencodeDb: string
  readonly contextDb: string
  readonly runtime: ComponentRuntime
  readonly sqlite: ToggleSqlite
  readonly processes: FakeProcessList
  readonly holders: FakeHolders
  readonly plan: CleanupPlanUseCase
  readonly run: CleanupRunUseCase
  readonly rollback: CleanupRollbackUseCase
}

function compose(dir: string, identity: MagicContextIdentityPort = IDENTITY): ComponentWorld {
  const paths = cleanupProfilePaths(dir)
  const runtime = new ComponentRuntime()
  const sqlite = new ToggleSqlite()
  const fileSystem = new NodeMaintenanceFileSystemAdapter()
  const processes = new FakeProcessList()
  const holders = new FakeHolders()
  const guard = new GuardService(fileSystem, processes, holders)
  const locks = new StoreLockService(new FsStoreLockAdapter(), runtime)
  const opencodeStore = new BunOpenCodeCleanupStoreAdapter()
  const magicStore = new BunMagicContextCleanupStoreAdapter(identity)
  return {
    dir,
    opencodeDb: paths.opencodeDb,
    contextDb: paths.contextDb,
    runtime,
    sqlite,
    processes,
    holders,
    plan: new CleanupPlanUseCase(opencodeStore, magicStore, fileSystem, runtime),
    run: new CleanupRunUseCase(opencodeStore, magicStore, sqlite, fileSystem, new RequiredSpacePolicy(), guard, runtime, locks),
    rollback: new CleanupRollbackUseCase(new RollbackUseCase(fileSystem, processes, guard, runtime, locks), fileSystem),
  }
}

function rows(file: string, table: string): Record<string, unknown>[] {
  const db = new Database(file, { readonly: true })
  try {
    return db.query(`select * from "${table}"`).all() as Record<string, unknown>[]
  } finally {
    db.close()
  }
}

function ids(file: string, table: string, column = "id"): string[] {
  return rows(file, table)
    .map((row) => String(row[column]))
    .sort()
}

function ftsRowids(file: string): number[] {
  const db = new Database(file, { readonly: true })
  try {
    return (db.query("select rowid from message_history_fts order by rowid").all() as { rowid: number }[]).map((row) => Number(row.rowid))
  } finally {
    db.close()
  }
}

function backupExists(dir: string, stamp: string): boolean {
  return existsSync(cleanBackupDir(dir, stamp))
}

function makeOpenCode(dir: string, spec: CleanupOpenCodeSpec): string {
  const { opencodeDb } = cleanupProfilePaths(dir)
  makeCleanupOpenCodeStore(opencodeDb, spec)
  return opencodeDb
}

function makeContext(dir: string, spec: CleanupMagicContextSpec): string {
  const { contextDb } = cleanupProfilePaths(dir)
  makeCleanupMagicContextStore(contextDb, spec)
  return contextDb
}

/** The shared full fixture: old/recent/cutoff sessions, v1/v2/overlap, orphans, repairs, context defects and project state. */
function fullFixture(dir: string, withContext = true): { readonly opencodeDb: string; readonly contextDb: string } {
  const opencodeDb = makeOpenCode(dir, {
    projects: [{ id: "p_keep", worktree: "/work" }],
    kv: [{ key: "plugin:keep", value: '{"kept":true}' }],
    sessions: [
      { id: "old_v1", v1: true, v2: false, timeUpdated: OLD, directory: "/old" },
      { id: "old_v2", timeUpdated: OLD, directory: "/old" },
      { id: "old_both", v1: true, timeUpdated: OLD, directory: "/old" },
      { id: "at_cutoff", v1: true, timeUpdated: CUTOFF, directory: "/cutoff" },
      { id: "recent_both", v1: true, timeUpdated: RECENT, directory: "/keep" },
      { id: "dangling", timeUpdated: RECENT, parentId: "gone_parent", forkSessionId: "gone_fork", directory: "/keep" },
    ],
    messages: [
      { id: "old_v1-m", sessionId: "old_v1" },
      { id: "old_both-m", sessionId: "old_both" },
      { id: "orphan_v1_m", sessionId: "missing_v1" },
    ],
    parts: [
      { id: "old_v1-p", messageId: "old_v1-m", sessionId: "old_v1" },
      { id: "orphan_v1_p", messageId: "orphan_v1_m", sessionId: "missing_v1" },
    ],
    sessionMessages: [
      { id: "old_both-sm", sessionId: "old_both" },
      { id: "keep_m", sessionId: "recent_both" },
      { id: "cutoff-m", sessionId: "at_cutoff" },
      { id: "orphan_v2_m", sessionId: "missing_v2" },
    ],
    sessionParts: [
      { messageId: "old_both-sm", ordinal: 0, sessionId: "old_both" },
      { messageId: "keep_m", ordinal: 0, sessionId: "dangling" },
      { messageId: "orphan_v2_m", ordinal: 0, sessionId: "recent_both" },
    ],
    blobs: [{ hash: "h_keep" }, { hash: "h_orphan" }, { hash: "h_unref" }],
    blobRefs: [
      { sessionId: "recent_both", messageId: "keep_m", hash: "h_keep", seq: 0 },
      { sessionId: "missing_v2", messageId: "m", hash: "h_orphan", seq: 0 },
    ],
    keyed: [
      { sessionId: "old_v2", inbox: true, pending: true, instruction: true, artifact: true, automation: true, job: true, blobV2: true, codemode: true },
      { sessionId: "old_both", todo: true, share: true },
      { sessionId: "recent_both", inbox: true, todo: true, share: true },
    ],
  })
  const contextDb = cleanupProfilePaths(dir).contextDb
  if (withContext)
    makeContext(dir, {
      sessions: [
        { id: "old_v2", tags: true, messages: ["old_v2-m", "old-stale"], projectPath: "dir:old", compartments: [{ startMessageId: "old_v2-m", endMessageId: "old-stale" }] },
        { id: "old_both", messages: ["old_both-m"], projectPath: "dir:old" },
        { id: "recent_both", messages: ["keep_m", "keep-stale"], projectPath: "dir:wrong", compartments: [{ startMessageId: "keep_m", endMessageId: "keep-stale" }] },
        { id: "at_cutoff", messages: ["cutoff-m"], projectPath: "dir:cutoff" },
        { id: "orphan_s", messages: ["orphan-m"], projectPath: "dir:orphan" },
      ],
      fts: [
        { rowid: 10, sessionId: "old_v2", messageId: "old_v2-m" },
        { rowid: 11, sessionId: "recent_both", messageId: "keep_m" },
        { rowid: 12, sessionId: "recent_both", messageId: "keep-stale" },
        { rowid: 13, sessionId: "orphan_s", messageId: "orphan-m" },
        { rowid: 14, sessionId: "old_v2", messageId: "old-unmapped", mapped: false },
        { rowid: 20, sessionId: "at_cutoff", messageId: "cutoff-m", mapped: false },
      ],
      backfill: { watermark: 0, completed: false },
      meta: [
        { key: "unrelated:keep", value: "1" },
        { key: "retrospective_activity:old_v2", value: "1" },
        { key: "retrospective_activity:orphan_s", value: "1" },
        { key: "pi_rich_text_rows_settled_at:old_v2", value: "1" },
        { key: "pi_identity_fold_guards:old_v2", value: "1" },
        { key: "tag_identity_revision:old_v2", value: "1:1" },
        { key: "tag_revision:old_v2", value: "1:1" },
        { key: `tag_revision_owner:${JSON.stringify("old_v2")}:opencode2`, value: "opencode2" },
        { key: "retrospective_activity:recent_both", value: "1" },
      ],
      memories: [
        { content: "from old", sourceSessionId: "old_v2", projectPath: "dir:old" },
        { content: "from orphan", sourceSessionId: "orphan_s" },
        { content: "from keep", sourceSessionId: "recent_both" },
        { content: "project only" },
      ],
      projectNotes: [
        { type: "project", content: "project note", sessionId: "old_v2", projectPath: "dir:old" },
        { type: "session", content: "keep session note", sessionId: "recent_both", projectPath: "dir:wrong" },
      ],
      primers: [{ projectPath: "dir:keep", question: "q?" }],
      userMemories: ["user memory"],
      projectState: ["dir:keep"],
    })
  return { opencodeDb, contextDb }
}

function assertContextPreserved(contextDb: string): void {
  const memories = rows(contextDb, "memories")
  assert.equal(memories.length, 4)
  assert.equal(memories.find((row) => row["content"] === "from old")?.["source_session_id"], null)
  assert.equal(memories.find((row) => row["content"] === "from orphan")?.["source_session_id"], null)
  assert.equal(memories.find((row) => row["content"] === "from keep")?.["source_session_id"], "recent_both")
  assert.equal(memories.find((row) => row["content"] === "project only")?.["source_session_id"], null)
  assert.equal(rows(contextDb, "memory_embeddings").length, 4)
  assert.equal(rows(contextDb, "memory_verifications").length, 4)
  const noteRows = rows(contextDb, "notes")
  assert.ok(noteRows.some((row) => row["type"] === "project" && row["content"] === "project note" && row["session_id"] === "old_v2"))
  assert.ok(noteRows.some((row) => row["content"] === "keep session note" && row["session_id"] === "recent_both"))
  assert.ok(
    noteRows.every(
      (row) => row["type"] !== "session" || row["session_id"] === "recent_both" || row["session_id"] === "at_cutoff",
    ),
  )
  assert.equal(rows(contextDb, "primers").length, 1)
  assert.equal(rows(contextDb, "user_memories").length, 1)
  assert.equal(rows(contextDb, "project_state").length, 1)
}

test("[UC-CL1] clean plan reports both real stores read-only without bytes changed, lock files or backups", () => {
  const dir = workspace()
  const { opencodeDb, contextDb } = fullFixture(dir)
  const w = compose(dir)
  const beforeFiles = readdirSync(dir).sort()
  const beforeOpen = fileSha(opencodeDb)
  const beforeContext = fileSha(contextDb)

  const report = w.plan.plan({ dataHome: dir, ...OPTIONS })
  assert.equal(report.phase, "plan")
  assert.equal(report.dry_run, true)
  assert.equal(report.ok, true)
  assert.equal(report.error, null)
  assert.equal(report.opencode_db, opencodeDb)
  assert.equal(report.context_db, contextDb)
  assert.deepEqual(report.opencode, {
    sessions_v1: 4,
    sessions_v2: 5,
    overlap_sessions: 3,
    expired_v1_only: 1,
    expired_v2_only: 1,
    expired_overlap: 1,
    expired_sessions: 3,
    expired_messages: 3,
    expired_parts: 2,
    orphan_messages: 2,
    orphan_parts: 2,
    part_session_mismatches: 1,
    dangling_parent_ids: 1,
    dangling_fork_ids: 1,
    orphan_blob_refs: 1,
    unreferenced_blobs: 2,
  })
  assert.equal(report.context?.expired_sessions, 3)
  assert.equal(report.context?.session_state_sessions, 5)
  assert.equal(report.context?.orphan_sessions, 1)
  assert.equal(report.context?.stale_compartments, 1)
  assert.equal(report.context?.memory_sources_cleared, 2)
  assert.equal(report.context?.session_projects_deleted, 1)
  assert.equal(report.context?.session_projects_repaired, 1)
  assert.ok((report.context?.orphan_rows ?? 0) > 0)
  assert.equal(report.context?.orphan_messages, 6)
  assert.equal(report.backup_dir, null)
  assert.equal(report.snapshot, null)

  // Read-only proof: no bytes changed, no backup folder, no sidecars or lock files.
  assert.equal(fileSha(opencodeDb), beforeOpen)
  assert.equal(fileSha(contextDb), beforeContext)
  assert.deepEqual(readdirSync(dir).sort(), beforeFiles)
  assert.equal(backupExists(dir, FIRST_STAMP), false)
  assert.equal(readdirSync(dir).filter((name) => name.startsWith("clean-backup-")).length, 0)

  // Negative: a missing OpenCode store fails the plan without writing or creating a backup.
  const missingHome = workspace()
  const missingWorld = compose(missingHome)
  const missing = missingWorld.plan.plan({ dataHome: missingHome, ...OPTIONS })
  assert.equal(missing.phase, "failed")
  assert.equal(missing.ok, false)
  assert.equal(missing.error, `OpenCode store not found: ${join(missingHome, "opencode", "opencode.db")}`)
  assert.deepEqual(readdirSync(missingHome), [])
  assert.equal(backupExists(missingHome, FIRST_STAMP), false)

  // Negative: a missing context store reports context null / context_db null and still succeeds.
  const contextMissingHome = workspace()
  const openOnly = makeOpenCode(contextMissingHome, { sessions: [{ id: "old", timeUpdated: OLD }, { id: "keep", timeUpdated: RECENT }] })
  const contextMissingBefore = fileSha(openOnly)
  const contextMissing = compose(contextMissingHome).plan.plan({ dataHome: contextMissingHome, ...OPTIONS })
  assert.equal(contextMissing.phase, "plan")
  assert.equal(contextMissing.ok, true)
  assert.equal(contextMissing.context_db, null)
  assert.equal(contextMissing.context, null)
  assert.equal(contextMissing.opencode?.expired_sessions, 1)
  assert.equal(fileSha(openOnly), contextMissingBefore)
  assert.equal(backupExists(contextMissingHome, FIRST_STAMP), false)
})

test("[UC-CL2] clean run deletes old v1, v2 and overlap sessions, keeps cutoff and recent overlap, verifies and is idempotent", () => {
  const dir = workspace()
  const { opencodeDb, contextDb } = fullFixture(dir)
  const preFingerprint = new BunSqliteAdapter().fingerprint(opencodeDb)
  const w = compose(dir)

  const outcome = w.run.run({ dataHome: dir, ...OPTIONS })
  assert.equal(outcome.ok, true)
  assert.equal(outcome.exit_code, 0)
  assert.equal(outcome.error, null)
  const report = outcome.report
  assert.equal(report.phase, "completed")
  assert.equal(report.dry_run, false)
  assert.equal(report.backup_dir, cleanBackupDir(dir, FIRST_STAMP))
  assert.equal(report.snapshot?.files.length, 2)
  assert.equal(existsSync(join(report.backup_dir!, CLEAN_OPENCODE_SNAPSHOT)), true)
  assert.equal(existsSync(join(report.backup_dir!, CLEAN_CONTEXT_SNAPSHOT)), true)
  assert.equal(report.postconditions?.ok, true)
  assert.deepEqual(report.postconditions?.failed, [])
  assert.equal(report.postconditions?.opencode_integrity_ok, true)
  assert.equal(report.postconditions?.opencode_foreign_keys_ok, true)
  assert.equal(report.postconditions?.context_integrity_ok, true)
  assert.equal(report.postconditions?.context_foreign_keys_ok, true)
  assert.equal(report.postconditions?.expired_sessions_remaining, 0)
  assert.equal(report.postconditions?.orphan_rows_remaining, 0)
  assert.equal(report.postconditions?.project_rows_unchanged, true)
  assert.equal(report.vacuum?.status, "done")

  // Age rule: old v1-only, old v2-only and old overlap are gone in both generations; cutoff and recent overlap remain.
  assert.deepEqual(ids(opencodeDb, "session"), ["at_cutoff", "recent_both"])
  assert.deepEqual(ids(opencodeDb, "session_v2"), ["at_cutoff", "dangling", "recent_both"])
  assert.equal(new BunSqliteAdapter().fingerprint(opencodeDb).tables["session"]?.rows, 2)
  assert.notEqual(new BunSqliteAdapter().fingerprint(opencodeDb).tables["session_v2"]?.sha256, preFingerprint.tables["session_v2"]?.sha256)

  // OpenCode repairs and deletions.
  assert.deepEqual(report.opencode_result?.repaired, { "session_part.session_id": 1, "session_v2.parent_id": 1, "session_v2.fork_session_id": 1 })
  assert.equal(report.opencode_result?.deleted["session"], 2)
  assert.equal(report.opencode_result?.deleted["session_v2"], 2)
  assert.equal(report.opencode_result?.deleted["message"], 3)
  assert.equal(report.opencode_result?.deleted["part"], 2)
  assert.equal(report.opencode_result?.deleted["session_message"], 2)
  assert.equal(report.opencode_result?.deleted["session_part"], 2)
  assert.equal(report.opencode_result?.deleted["blob_ref"], 1)
  assert.equal(report.opencode_result?.deleted["blob"], 2)
  assert.deepEqual(rows(opencodeDb, "session_message").map((row) => row["id"]).sort(), ["cutoff-m", "keep_m"])
  assert.equal(rows(opencodeDb, "session_part").length, 1)
  assert.equal(rows(opencodeDb, "session_part")[0]?.["message_id"], "keep_m")
  assert.equal(rows(opencodeDb, "session_part")[0]?.["session_id"], "recent_both")
  assert.deepEqual(rows(opencodeDb, "message"), [])
  assert.deepEqual(rows(opencodeDb, "part"), [])
  assert.deepEqual(rows(opencodeDb, "blob").map((row) => row["hash"]), ["h_keep"])
  assert.equal(rows(opencodeDb, "blob_ref").length, 1)
  assert.equal(rows(opencodeDb, "blob_ref")[0]?.["session_id"], "recent_both")
  assert.equal(rows(opencodeDb, "blob_ref")[0]?.["message_id"], "keep_m")
  assert.equal(rows(opencodeDb, "blob_ref")[0]?.["hash"], "h_keep")
  const dangling = rows(opencodeDb, "session_v2").find((row) => row["id"] === "dangling")
  assert.equal(dangling?.["parent_id"], null)
  assert.equal(dangling?.["fork_session_id"], null)
  assert.deepEqual(ids(opencodeDb, "session_inbox"), ["inb_recent_both"])
  assert.deepEqual(ids(opencodeDb, "todo", "session_id"), ["recent_both"])
  assert.deepEqual(ids(opencodeDb, "session_share"), ["share_recent_both"])
  assert.deepEqual(rows(opencodeDb, "session_pending"), [])
  assert.deepEqual(rows(opencodeDb, "instruction_state"), [])
  assert.deepEqual(rows(opencodeDb, "artifact"), [])
  assert.deepEqual(rows(opencodeDb, "automation"), [])
  assert.deepEqual(rows(opencodeDb, "job"), [])
  assert.deepEqual(rows(opencodeDb, "blob_v2"), [])
  assert.deepEqual(rows(opencodeDb, "codemode_repl_session"), [])
  assert.deepEqual(rows(opencodeDb, "codemode_repl_blob_ref"), [])
  // Non-session rows are preserved.
  assert.equal(rows(opencodeDb, "kv").length, 1)
  assert.equal(rows(opencodeDb, "kv")[0]?.["key"], "plugin:keep")
  assert.deepEqual(ids(opencodeDb, "project"), ["global", "p_keep"])
  assert.deepEqual(new BunSqliteAdapter().integrity(opencodeDb), { integrity_ok: true, integrity: ["ok"], foreign_key_violations: 0 })

  // Magic Context deletion and preservation.
  assert.equal(report.context_result?.deleted["pending_ops"], 3)
  assert.equal(report.context_result?.deleted["session_projects"], 3)
  assert.equal(report.context_result?.deleted["compartments"], 4)
  assert.equal(report.context_result?.deleted["compartment_chunk_embeddings"], 4)
  assert.equal(report.context_result?.deleted["compartment_events"], 4)
  assert.equal(report.context_result?.deleted["compartment_history_versions"], 4)
  assert.equal(report.context_result?.deleted["message_history_fts"], 4)
  assert.equal(report.context_result?.deleted["message_fts_rowid_map"], 3)
  assert.equal(report.context_result?.deleted["message_history_source"], 5)
  assert.equal(report.context_result?.deleted["transform_decisions"], 5)
  assert.equal(report.context_result?.deleted["temporal_decisions"], 5)
  assert.equal(report.context_result?.deleted["session_replay_decisions"], 5)
  assert.equal(report.context_result?.deleted["notes"], 3)
  assert.equal(report.context_result?.deleted["tags"], 1)
  assert.equal(report.context_result?.repaired["memory_sources_cleared"], 2)
  assert.equal(report.context_result?.repaired["session_projects.project_path"], 1)
  assert.deepEqual(ids(contextDb, "pending_ops", "session_id"), ["at_cutoff", "recent_both"])
  assert.deepEqual(ids(contextDb, "session_projects", "session_id"), ["at_cutoff", "recent_both"])
  assert.equal(rows(contextDb, "session_projects").find((row) => row["session_id"] === "recent_both")?.["project_path"], "dir:keep")
  assert.equal(rows(contextDb, "session_projects").find((row) => row["session_id"] === "at_cutoff")?.["project_path"], "dir:cutoff")
  assert.deepEqual(rows(contextDb, "compartments").map((row) => row["session_id"]), ["at_cutoff"])
  assert.deepEqual(rows(contextDb, "compartment_chunk_embeddings").map((row) => row["session_id"]), ["at_cutoff"])
  assert.deepEqual(rows(contextDb, "compartment_events").map((row) => row["session_id"]), ["at_cutoff"])
  assert.deepEqual(rows(contextDb, "message_history_source").map((row) => row["message_id"]).sort(), ["cutoff-m", "keep_m"])
  assert.deepEqual(rows(contextDb, "transform_decisions").map((row) => row["message_id"]).sort(), ["cutoff-m", "keep_m"])
  assert.deepEqual(rows(contextDb, "temporal_decisions").map((row) => row["message_id"]).sort(), ["cutoff-m", "keep_m"])
  assert.deepEqual(rows(contextDb, "session_replay_decisions").map((row) => row["message_id"]).sort(), ["cutoff-m", "keep_m"])
  assert.deepEqual(ftsRowids(contextDb), [11, 20])
  assert.deepEqual(rows(contextDb, "message_fts_rowid_map").map((row) => row["fts_rowid"]), [11])
  assertContextPreserved(contextDb)
  const metaKeys = rows(contextDb, "schema_migrations_meta").map((row) => String(row["key"]))
  assert.ok(metaKeys.includes("unrelated:keep"))
  assert.ok(metaKeys.includes("retrospective_activity:recent_both"))
  assert.ok(!metaKeys.includes("retrospective_activity:old_v2"))
  assert.ok(!metaKeys.includes("retrospective_activity:orphan_s"))
  assert.deepEqual(new BunSqliteAdapter().integrity(contextDb), { integrity_ok: true, integrity: ["ok"], foreign_key_violations: 0 })
  // Lock files are released after the run.
  assert.equal(existsSync(`${opencodeDb}.session-manager.lock`), false)
  assert.equal(existsSync(`${contextDb}.session-manager.lock`), false)

  // Idempotent second run with a new stamp deletes zero further rows and repairs nothing.
  const second = w.run.run({ dataHome: dir, ...OPTIONS })
  assert.equal(second.ok, true)
  assert.equal(second.exit_code, 0)
  assert.equal(second.report.backup_dir, cleanBackupDir(dir, SECOND_STAMP))
  assert.deepEqual(second.report.opencode_result?.deleted, {})
  assert.deepEqual(second.report.opencode_result?.repaired, {})
  assert.deepEqual(second.report.context_result?.deleted, {})
  assert.deepEqual(second.report.context_result?.repaired, {})
  assert.equal(existsSync(cleanBackupDir(dir, SECOND_STAMP)), true)
  assert.equal(existsSync(cleanBackupDir(dir, FIRST_STAMP)), true)
})

test("[UC-CL2] a locked OpenCode transaction leaves no partial deletion and retains the backup", () => {
  const dir = workspace()
  const { opencodeDb, contextDb } = fullFixture(dir)
  const w = compose(dir)
  const beforeOpen = {
    session: rows(opencodeDb, "session"),
    session_v2: rows(opencodeDb, "session_v2"),
    session_message: rows(opencodeDb, "session_message"),
    blob: rows(opencodeDb, "blob"),
  }
  const beforeContext = fileSha(contextDb)
  const beforeOpenHash = fileSha(opencodeDb)
  const holder = new Database(opencodeDb)
  holder.exec("begin immediate")
  holder.exec("insert into kv (key, value, time_created, time_updated) values ('held', 'x', 1, 1)")
  try {
    const refused = w.run.run({ dataHome: dir, ...OPTIONS })
    assert.equal(refused.ok, false)
    assert.equal(refused.exit_code, 1)
    assert.equal(refused.report.phase, "failed")
    assert.match(refused.error ?? "", /locked|busy/i)
    assert.equal(refused.report.backup_dir, cleanBackupDir(dir, FIRST_STAMP))
    assert.equal(existsSync(join(cleanBackupDir(dir, FIRST_STAMP), CLEAN_OPENCODE_SNAPSHOT)), true)
    assert.equal(existsSync(join(cleanBackupDir(dir, FIRST_STAMP), CLEAN_CONTEXT_SNAPSHOT)), true)
    // OpenCode store is unchanged inside the holder's view and context was never touched.
    assert.deepEqual(
      {
        session: rows(opencodeDb, "session"),
        session_v2: rows(opencodeDb, "session_v2"),
        session_message: rows(opencodeDb, "session_message"),
        blob: rows(opencodeDb, "blob"),
      },
      beforeOpen,
    )
    assert.equal(fileSha(contextDb), beforeContext)
    assert.equal(existsSync(`${opencodeDb}.session-manager.lock`), false)
  } finally {
    holder.exec("rollback")
    holder.close()
  }
  assert.equal(fileSha(opencodeDb), beforeOpenHash)
  // Once released, the same cleanup succeeds.
  const retry = w.run.run({ dataHome: dir, ...OPTIONS })
  assert.equal(retry.ok, true)
  assert.deepEqual(ids(opencodeDb, "session"), ["at_cutoff", "recent_both"])
})

test("[UC-CL3] OpenCode repairs remove orphans, fix part sessions, clear dangling links and clean blobs", () => {
  const dir = workspace()
  const opencodeDb = makeOpenCode(dir, {
    sessions: [
      { id: "keep", timeUpdated: RECENT, parentId: "missing_parent", forkSessionId: "missing_fork" },
      { id: "keep2", timeUpdated: RECENT },
      { id: "legacy_keep", v1: true, v2: false, timeUpdated: RECENT, parentId: "missing_legacy_parent" },
    ],
    messages: [{ id: "orphan_v1_m", sessionId: "gone_v1" }],
    parts: [{ id: "orphan_v1_p", messageId: "orphan_v1_m", sessionId: "gone_v1" }],
    sessionMessages: [
      { id: "keep_m", sessionId: "keep2" },
      { id: "orphan_v2_m", sessionId: "gone_v2" },
    ],
    sessionParts: [
      { messageId: "keep_m", ordinal: 0, sessionId: "keep" },
      { messageId: "orphan_v2_m", ordinal: 0, sessionId: "keep" },
    ],
    blobs: [{ hash: "h_keep" }, { hash: "h_orphan" }, { hash: "h_unref" }],
    blobRefs: [
      { sessionId: "keep", messageId: "keep_m", hash: "h_keep", seq: 0 },
      { sessionId: "gone_v2", messageId: "m", hash: "h_orphan", seq: 0 },
      { sessionId: "keep", messageId: "keep_m", hash: "h_missing", seq: 1 },
    ],
  })
  const w = compose(dir)
  const outcome = w.run.run({ dataHome: dir, olderThanDays: 30, repair: "all", vacuum: false })
  assert.equal(outcome.ok, true)
  assert.equal(outcome.exit_code, 0)
  assert.equal(outcome.report.phase, "completed")
  assert.equal(outcome.report.context_db, null)
  assert.equal(outcome.report.vacuum?.status, "skipped")
  assert.deepEqual(outcome.report.opencode_result?.repaired, {
    "session_part.session_id": 1,
    "session_v2.parent_id": 1,
    "session_v2.fork_session_id": 1,
    "session.parent_id": 1,
  })
  assert.deepEqual(outcome.report.opencode_result?.deleted, {
    part: 1,
    message: 1,
    session_part: 1,
    session_message: 1,
    blob_ref: 2,
    blob: 2,
  })
  assert.deepEqual(outcome.report.opencode_result?.verification.failures, [])
  assert.equal(rows(opencodeDb, "session_part").length, 1)
  assert.equal(rows(opencodeDb, "session_part")[0]?.["message_id"], "keep_m")
  assert.equal(rows(opencodeDb, "session_part")[0]?.["session_id"], "keep2")
  assert.equal(rows(opencodeDb, "session_v2").find((row) => row["id"] === "keep")?.["parent_id"], null)
  assert.equal(rows(opencodeDb, "session_v2").find((row) => row["id"] === "keep")?.["fork_session_id"], null)
  assert.equal(rows(opencodeDb, "session").find((row) => row["id"] === "legacy_keep")?.["parent_id"], null)
  assert.deepEqual(rows(opencodeDb, "blob").map((row) => row["hash"]), ["h_keep"])
  assert.equal(rows(opencodeDb, "blob_ref").length, 1)
  assert.equal(rows(opencodeDb, "blob_ref")[0]?.["session_id"], "keep")
  assert.equal(rows(opencodeDb, "blob_ref")[0]?.["hash"], "h_keep")
  assert.deepEqual(outcome.report.postconditions?.failed, [])
  assert.equal(outcome.report.postconditions?.ok, true)
})

test("[UC-CL3] unknown OpenCode schema and a corrupt OpenCode store are refused before any write", () => {
  const unknownDir = workspace()
  const unknownDb = makeOpenCode(unknownDir, {
    sessions: [{ id: "old", timeUpdated: OLD }],
    extraSql: "alter table session add column surprise text;",
  })
  const unknownBefore = fileSha(unknownDb)
  const unknownWorld = compose(unknownDir)
  const plan = unknownWorld.plan.plan({ dataHome: unknownDir, ...OPTIONS })
  assert.equal(plan.ok, false)
  assert.match(plan.error ?? "", /surprise/)
  const refused = unknownWorld.run.run({ dataHome: unknownDir, ...OPTIONS })
  assert.equal(refused.ok, false)
  assert.equal(refused.exit_code, 1)
  assert.equal(refused.report.phase, "failed")
  assert.match(refused.error ?? "", /surprise/)
  assert.equal(fileSha(unknownDb), unknownBefore)
  assert.equal(rows(unknownDb, "session_v2").length, 1)

  const unknownTableDir = workspace()
  const unknownTableDb = makeOpenCode(unknownTableDir, {
    sessions: [{ id: "old", timeUpdated: OLD }],
    extraSql: "create table surprise (id text primary key);",
  })
  const unknownTableBefore = fileSha(unknownTableDb)
  const unknownTable = compose(unknownTableDir).run.run({ dataHome: unknownTableDir, ...OPTIONS })
  assert.equal(unknownTable.ok, false)
  assert.match(unknownTable.error ?? "", /surprise/)
  assert.equal(fileSha(unknownTableDb), unknownTableBefore)

  const corruptDir = workspace()
  const opencodeDb = join(corruptDir, "opencode", "opencode.db")
  mkdirSync(join(corruptDir, "opencode"), { recursive: true })
  writeFileSync(opencodeDb, "this is not a sqlite database".repeat(100))
  const corruptBefore = fileSha(opencodeDb)
  const corruptWorld = compose(corruptDir)
  const corruptPlan = corruptWorld.plan.plan({ dataHome: corruptDir, ...OPTIONS })
  assert.equal(corruptPlan.ok, false)
  assert.equal(corruptPlan.phase, "failed")
  const corruptRun = corruptWorld.run.run({ dataHome: corruptDir, ...OPTIONS })
  assert.equal(corruptRun.ok, false)
  assert.equal(corruptRun.exit_code, 1)
  assert.equal(corruptRun.report.phase, "failed")
  assert.notEqual(corruptRun.error, null)
  assert.equal(fileSha(opencodeDb), corruptBefore)
})

test("[UC-CL4] context cleanup removes orphan session rows, keeps FTS maps consistent and preserves project state; unknown schema is refused", () => {
  const dir = workspace()
  const { opencodeDb, contextDb } = fullFixture(dir)
  const w = compose(dir)
  const mutated = w.run.run({ dataHome: dir, ...OPTIONS })
  assert.equal(mutated.ok, true)
  assert.equal(mutated.exit_code, 0)
  assert.equal(mutated.report.phase, "completed")

  // Orphan session-scoped rows are removed; kept/cutoff rows stay.
  assert.deepEqual(ids(contextDb, "session_meta", "session_id"), ["at_cutoff", "recent_both"])
  assert.deepEqual(ids(contextDb, "tags", "session_id"), [])
  assert.deepEqual(ids(contextDb, "notes", "session_id"), ["at_cutoff", "old_v2", "recent_both", "recent_both"])
  assert.deepEqual(ids(contextDb, "pending_session_cleanup", "session_id"), ["at_cutoff", "recent_both"])
  assert.deepEqual(ids(contextDb, "message_history_index", "session_id"), ["at_cutoff", "recent_both"])
  assert.deepEqual(ids(contextDb, "lkg_slots", "session_id"), ["at_cutoff", "recent_both"])
  assert.deepEqual(ftsRowids(contextDb), [11, 20])
  const mapRows = rows(contextDb, "message_fts_rowid_map")
  assert.equal(mapRows.length, 1)
  assert.equal(mapRows[0]?.["fts_rowid"], 11)
  assert.equal(mapRows[0]?.["session_id"], "recent_both")
  assert.equal(new BunSqliteAdapter().integrity(contextDb).integrity_ok, true)
  assert.equal(new BunSqliteAdapter().integrity(contextDb).foreign_key_violations, 0)

  // Project memories, notes, primers and user state survive; dangling memory sources are nulled only.
  assertContextPreserved(contextDb)
  assert.equal(rows(contextDb, "memories").length, 4)
  assert.equal(rows(contextDb, "project_state")[0]?.["project_path"], "dir:keep")

  // Negative: an unknown context schema refuses the context transaction after the OpenCode commit and changes no context bytes.
  const unknownDir = workspace()
  const files = fullFixture(unknownDir)
  const db = new Database(files.contextDb)
  db.exec("alter table session_projects add column surprise text;")
  db.close()
  const contextBefore = fileSha(files.contextDb)
  const unknownWorld = compose(unknownDir)
  const plan = unknownWorld.plan.plan({ dataHome: unknownDir, ...OPTIONS })
  assert.equal(plan.ok, false)
  assert.match(plan.error ?? "", /session_projects\.surprise/)
  assert.equal(fileSha(files.contextDb), contextBefore)
  const partial = unknownWorld.run.run({ dataHome: unknownDir, ...OPTIONS })
  assert.equal(partial.ok, false)
  assert.equal(partial.exit_code, 1)
  assert.equal(partial.report.phase, "partial")
  assert.match(partial.error ?? "", /session_projects\.surprise/)
  assert.equal(fileSha(files.contextDb), contextBefore)
  assert.equal(partial.report.context_result, null)
  assert.deepEqual(partial.report.postconditions?.failed, ["context_cleanup_failed"])
  assert.equal(partial.report.postconditions?.ok, false)
  // OpenCode cleanup committed before the context refusal, and the backup is retained.
  assert.equal(partial.report.opencode_result?.verification.failures.length, 0)
  assert.deepEqual(ids(files.opencodeDb, "session"), ["at_cutoff", "recent_both"])
  assert.equal(existsSync(join(partial.report.backup_dir!, CLEAN_OPENCODE_SNAPSHOT)), true)
  assert.equal(existsSync(join(partial.report.backup_dir!, CLEAN_CONTEXT_SNAPSHOT)), true)
})

test("[UC-CL5] context structural repair removes stale rows and repairs session_projects from the injected identity", () => {
  const dir = workspace()
  makeOpenCode(dir, {
    sessions: [
      { id: "old", timeUpdated: OLD, directory: "/old" },
      { id: "keep", timeUpdated: RECENT, directory: "/keep" },
    ],
    sessionMessages: [{ id: "keep-live", sessionId: "keep" }],
  })
  makeContext(dir, {
    sessions: [
      { id: "old", messages: ["old-m"], projectPath: "dir:old" },
      {
        id: "keep",
        messages: ["keep-live", "keep-stale"],
        projectPath: "dir:wrong",
        compartments: [
          { startMessageId: "keep-live", endMessageId: "keep-stale" },
          { startMessageId: "keep-missing", endMessageId: "keep-live" },
        ],
      },
      { id: "orphan_settled", messages: ["orphan-m"] },
    ],
    fts: [
      { rowid: 31, sessionId: "keep", messageId: "keep-live" },
      { rowid: 32, sessionId: "keep", messageId: "keep-stale" },
    ],
    meta: [{ key: "unrelated:keep", value: "1" }],
    memories: [
      { content: "keep memory", sourceSessionId: "keep" },
      { content: "old memory", sourceSessionId: "old" },
    ],
  })
  // An orphan session row with no session-keyed state is included through session_projects.
  {
    const db = new Database(cleanupProfilePaths(dir).contextDb)
    db.query("insert into session_projects(session_id, harness, project_path, updated_at) values ('orphan_only', 'opencode2', 'dir:orphan', 1)").run()
    db.close()
  }
  const w = compose(dir)
  const plan = w.plan.plan({ dataHome: dir, ...OPTIONS })
  assert.equal(plan.ok, true)
  assert.equal(plan.context?.orphan_sessions, 2)
  assert.equal(plan.context?.orphan_messages, 6)
  assert.equal(plan.context?.stale_compartments, 2)
  assert.equal(plan.context?.session_projects_repaired, 1)
  assert.equal(plan.context?.session_projects_deleted, 2)

  const outcome = w.run.run({ dataHome: dir, ...OPTIONS })
  assert.equal(outcome.ok, true)
  assert.equal(outcome.exit_code, 0)
  assert.equal(outcome.report.phase, "completed")
  assert.deepEqual(outcome.report.postconditions?.failed, [])
  assert.equal(outcome.report.context_result?.repaired["session_projects.project_path"], 1)
  assert.equal(outcome.report.context_result?.repaired["memory_sources_cleared"], 1)
  assert.deepEqual(ids(cleanupProfilePaths(dir).contextDb, "compartments", "session_id"), [])
  assert.deepEqual(rows(cleanupProfilePaths(dir).contextDb, "message_history_source").map((row) => row["message_id"]).sort(), ["keep-live"])
  assert.deepEqual(rows(cleanupProfilePaths(dir).contextDb, "transform_decisions").map((row) => row["message_id"]).sort(), ["keep-live"])
  assert.deepEqual(rows(cleanupProfilePaths(dir).contextDb, "temporal_decisions").map((row) => row["message_id"]).sort(), ["keep-live"])
  assert.deepEqual(rows(cleanupProfilePaths(dir).contextDb, "session_replay_decisions").map((row) => row["message_id"]).sort(), ["keep-live"])
  assert.deepEqual(ftsRowids(cleanupProfilePaths(dir).contextDb), [31])
  assert.deepEqual(rows(cleanupProfilePaths(dir).contextDb, "message_fts_rowid_map").map((row) => row["fts_rowid"]), [31])
  assert.equal(rows(cleanupProfilePaths(dir).contextDb, "session_projects").length, 1)
  assert.equal(rows(cleanupProfilePaths(dir).contextDb, "session_projects")[0]?.["session_id"], "keep")
  assert.equal(rows(cleanupProfilePaths(dir).contextDb, "session_projects")[0]?.["project_path"], "dir:keep")
  const memories = rows(cleanupProfilePaths(dir).contextDb, "memories")
  assert.equal(memories.length, 2)
  assert.equal(memories.find((row) => row["content"] === "old memory")?.["source_session_id"], null)
  assert.equal(memories.find((row) => row["content"] === "keep memory")?.["source_session_id"], "keep")
})

test("[UC-CL5] a missing context store is reported not-installed and cleans OpenCode only", () => {
  const dir = workspace()
  const opencodeDb = makeOpenCode(dir, {
    sessions: [{ id: "old", timeUpdated: OLD }, { id: "keep", timeUpdated: RECENT }],
  })
  const w = compose(dir)
  const plan = w.plan.plan({ dataHome: dir, ...OPTIONS })
  assert.equal(plan.ok, true)
  assert.equal(plan.context_db, null)
  assert.equal(plan.context, null)
  assert.equal(plan.opencode?.expired_sessions, 1)

  const outcome = w.run.run({ dataHome: dir, ...OPTIONS })
  assert.equal(outcome.ok, true)
  assert.equal(outcome.exit_code, 0)
  assert.equal(outcome.report.phase, "completed")
  assert.equal(outcome.report.context_db, null)
  assert.equal(outcome.report.context_result, null)
  assert.equal(outcome.report.postconditions?.context_integrity_ok, null)
  assert.equal(outcome.report.postconditions?.project_rows_unchanged, null)
  assert.equal(outcome.report.snapshot?.files.length, 1)
  assert.equal(outcome.report.vacuum?.stores.length, 1)
  assert.equal(existsSync(join(outcome.report.backup_dir!, CLEAN_OPENCODE_SNAPSHOT)), true)
  assert.equal(existsSync(join(outcome.report.backup_dir!, CLEAN_CONTEXT_SNAPSHOT)), false)
  assert.deepEqual(ids(opencodeDb, "session_v2"), ["keep"])
})

test("[UC-CL5] a busy context write refuses without partial change and succeeds after release", () => {
  const dir = workspace()
  const { opencodeDb, contextDb } = fullFixture(dir)
  const w = compose(dir)
  const contextBefore = fileSha(contextDb)
  const pendingBefore = rows(contextDb, "pending_ops")
  const holder = new Database(contextDb)
  holder.exec("begin immediate")
  holder.exec("insert into schema_migrations_meta(key, value) values ('held', 'x')")
  try {
    const partial = w.run.run({ dataHome: dir, ...OPTIONS })
    assert.equal(partial.ok, false)
    assert.equal(partial.exit_code, 1)
    assert.equal(partial.report.phase, "partial")
    assert.match(partial.error ?? "", /locked|busy/i)
    assert.equal(partial.report.context_result, null)
    assert.deepEqual(partial.report.postconditions?.failed, ["context_cleanup_failed"])
    assert.equal(partial.report.postconditions?.ok, false)
    // OpenCode committed; Magic Context is unchanged and its snapshot is retained.
    assert.deepEqual(ids(opencodeDb, "session"), ["at_cutoff", "recent_both"])
    assert.deepEqual(rows(contextDb, "pending_ops"), pendingBefore)
    assert.equal(existsSync(join(partial.report.backup_dir!, CLEAN_CONTEXT_SNAPSHOT)), true)
  } finally {
    holder.exec("rollback")
    holder.close()
  }
  assert.equal(fileSha(contextDb), contextBefore)
  const retry = w.run.run({ dataHome: dir, ...OPTIONS })
  assert.equal(retry.ok, true)
  assert.equal(retry.exit_code, 0)
  assert.deepEqual(retry.report.opencode_result?.deleted, {})
  assert.deepEqual(retry.report.context_result?.repaired, {
    memory_sources_cleared: 2,
    "session_projects.project_path": 1,
  })
  assert.deepEqual(ids(contextDb, "pending_ops", "session_id"), ["at_cutoff", "recent_both"])
})

test("[UC-CL6] online vacuum shrinks the freelist of both real stores and keeps integrity ok", () => {
  const dir = workspace()
  const { opencodeDb, contextDb } = fullFixture(dir)
  inflateOpenCode(opencodeDb)
  inflateContext(contextDb)
  const adapter = new BunSqliteAdapter()
  assert.ok(adapter.pageStats(opencodeDb).freelist_count > 0, "the fixture leaves OpenCode free pages")
  assert.ok(adapter.pageStats(contextDb).freelist_count > 0, "the fixture leaves context free pages")
  const beforeOpen = adapter.pageStats(opencodeDb)
  const beforeContext = adapter.pageStats(contextDb)

  const w = compose(dir)
  const outcome = w.run.run({ dataHome: dir, ...OPTIONS })
  assert.equal(outcome.ok, true)
  assert.equal(outcome.exit_code, 0)
  assert.equal(outcome.report.phase, "completed")
  assert.equal(outcome.report.vacuum?.status, "done")
  assert.equal(outcome.report.vacuum?.error, null)
  const [openVacuum, contextVacuum] = outcome.report.vacuum?.stores ?? []
  assert.equal(openVacuum?.store, "opencode")
  assert.equal(openVacuum?.status, "done")
  assert.equal(openVacuum?.before_freelist, beforeOpen.freelist_count)
  assert.equal(openVacuum?.after_freelist, 0)
  assert.ok(openVacuum!.before_bytes! > openVacuum!.after_bytes!)
  assert.deepEqual(openVacuum?.after_integrity, ["ok"])
  assert.equal(contextVacuum?.store, "context")
  assert.equal(contextVacuum?.status, "done")
  assert.equal(contextVacuum?.before_freelist, beforeContext.freelist_count)
  assert.equal(contextVacuum?.after_freelist, 0)
  assert.ok(contextVacuum!.before_bytes! > contextVacuum!.after_bytes!)
  assert.deepEqual(contextVacuum?.after_integrity, ["ok"])
  assert.equal(adapter.pageStats(opencodeDb).freelist_count, 0)
  assert.equal(adapter.pageStats(contextDb).freelist_count, 0)
  assert.deepEqual(adapter.integrity(opencodeDb), { integrity_ok: true, integrity: ["ok"], foreign_key_violations: 0 })
  assert.deepEqual(adapter.integrity(contextDb), { integrity_ok: true, integrity: ["ok"], foreign_key_violations: 0 })
})

test("[UC-CL6] a busy vacuum reports blocked after committed cleanup, retains the backup, and retry succeeds", () => {
  const dir = workspace()
  const { opencodeDb, contextDb } = fullFixture(dir)
  const w = compose(dir)
  w.sqlite.blockVacuum = true
  const blocked = w.run.run({ dataHome: dir, ...OPTIONS })
  assert.equal(blocked.ok, false)
  assert.equal(blocked.exit_code, 1)
  assert.equal(blocked.report.phase, "completed")
  assert.equal(blocked.report.vacuum?.status, "blocked")
  assert.equal(blocked.report.vacuum?.stores.length, 2)
  for (const store of blocked.report.vacuum?.stores ?? []) {
    assert.equal(store.status, "blocked")
    assert.equal(store.attempts, 3)
    assert.match(store.error ?? "", /busy|locked/i)
  }
  assert.match(blocked.error ?? "", /busy|locked/i)
  assert.equal(blocked.report.postconditions?.ok, true)
  assert.equal(blocked.report.opencode_result !== null, true)
  assert.equal(blocked.report.context_result !== null, true)
  // Cleanup is committed and the backup exists even though compaction was blocked.
  assert.deepEqual(ids(opencodeDb, "session"), ["at_cutoff", "recent_both"])
  assert.deepEqual(ids(contextDb, "pending_ops", "session_id"), ["at_cutoff", "recent_both"])
  assert.equal(existsSync(join(blocked.report.backup_dir!, CLEAN_OPENCODE_SNAPSHOT)), true)
  assert.equal(existsSync(join(blocked.report.backup_dir!, CLEAN_CONTEXT_SNAPSHOT)), true)

  w.sqlite.blockVacuum = false
  const retry = w.run.run({ dataHome: dir, ...OPTIONS })
  assert.equal(retry.ok, true)
  assert.equal(retry.exit_code, 0)
  assert.equal(retry.report.vacuum?.status, "done")
  assert.deepEqual(retry.report.opencode_result?.deleted, {})
  assert.deepEqual(retry.report.context_result?.deleted, {})
})

test("[UC-CL7] rollback restores both stores from the paired snapshot byte-for-byte", () => {
  const dir = workspace()
  const { opencodeDb, contextDb } = fullFixture(dir)
  const adapter = new BunSqliteAdapter()
  const beforeOpenFingerprint = adapter.fingerprint(opencodeDb)
  const beforeContextFingerprint = adapter.fingerprint(contextDb)
  const beforeOpenHash = fileSha(opencodeDb)
  const beforeContextHash = fileSha(contextDb)
  const w = compose(dir)

  const outcome = w.run.run({ dataHome: dir, ...OPTIONS })
  assert.equal(outcome.ok, true)
  const backupDir = outcome.report.backup_dir!
  assert.equal(backupDir, cleanBackupDir(dir, FIRST_STAMP))
  assert.notEqual(fileSha(opencodeDb), beforeOpenHash)
  assert.notEqual(fileSha(contextDb), beforeContextHash)
  const openSnapshot = readFileSync(join(backupDir, CLEAN_OPENCODE_SNAPSHOT))
  const contextSnapshot = readFileSync(join(backupDir, CLEAN_CONTEXT_SNAPSHOT))

  const restored = w.rollback.rollback({ dataHome: dir, backupDir })
  assert.equal(restored.ok, true)
  assert.equal(restored.error, null)
  assert.deepEqual(restored.restored, [
    { store: "opencode", snapshot: CLEAN_OPENCODE_SNAPSHOT, db_path: opencodeDb },
    { store: "context", snapshot: CLEAN_CONTEXT_SNAPSHOT, db_path: contextDb },
  ])
  assert.deepEqual(restored.stale_locks_cleared, [])
  assert.deepEqual(readFileSync(opencodeDb), openSnapshot)
  assert.deepEqual(readFileSync(contextDb), contextSnapshot)
  assert.equal(fileSha(opencodeDb), createSha(openSnapshot))
  assert.equal(fileSha(contextDb), createSha(contextSnapshot))
  assert.deepEqual(restoredRows(opencodeDb, "session", "id"), ["at_cutoff", "old_both", "old_v1", "recent_both"])
  assert.deepEqual(restoredRows(opencodeDb, "session_v2", "id").length, 5)
  assert.deepEqual(restoredRows(contextDb, "pending_ops", "session_id"), ["at_cutoff", "old_both", "old_v2", "orphan_s", "recent_both"])
  assert.equal(beforeOpenFingerprint.tables["session"]?.rows, 4)
  assert.equal(beforeContextFingerprint.tables["pending_ops"]?.rows, 5)
  assert.equal(adapter.integrity(opencodeDb).integrity_ok, true)
  assert.equal(adapter.integrity(contextDb).integrity_ok, true)
  // The snapshot files were moved into the stores, and the state before rollback was parked.
  assert.equal(existsSync(join(backupDir, CLEAN_OPENCODE_SNAPSHOT)), false)
  assert.equal(existsSync(join(backupDir, CLEAN_CONTEXT_SNAPSHOT)), false)
  assert.equal(readdirSync(backupDir).some((name) => name.startsWith("rolled-back-")), true)
})

test("[UC-CL7] rollback refuses while OpenCode runs or a store is held and overwrites nothing", () => {
  const dir = workspace()
  const { opencodeDb, contextDb } = fullFixture(dir)
  const w = compose(dir)
  const outcome = w.run.run({ dataHome: dir, ...OPTIONS })
  assert.equal(outcome.ok, true)
  const backupDir = outcome.report.backup_dir!
  const cleanedOpen = fileSha(opencodeDb)
  const cleanedContext = fileSha(contextDb)

  // Negative: OpenCode running refuses before any restore.
  w.processes.running = [{ image: "OpenCode", pid: 55 }]
  const running = w.rollback.rollback({ dataHome: dir, backupDir })
  assert.equal(running.ok, false)
  assert.match(running.error ?? "", /OpenCode is running \(PIDs 55\)/)
  assert.deepEqual(running.restored, [])
  assert.equal(fileSha(opencodeDb), cleanedOpen)
  assert.equal(fileSha(contextDb), cleanedContext)
  assert.equal(existsSync(join(backupDir, CLEAN_OPENCODE_SNAPSHOT)), true)
  assert.equal(existsSync(join(backupDir, CLEAN_CONTEXT_SNAPSHOT)), true)
  w.processes.running = []

  // Negative: a held store refuses before any restore.
  w.holders.holder = "holder-pid-77"
  const held = w.rollback.rollback({ dataHome: dir, backupDir })
  assert.equal(held.ok, false)
  assert.match(held.error ?? "", /held open by another process \(holder-pid-77\)/)
  assert.deepEqual(held.restored, [])
  assert.equal(fileSha(opencodeDb), cleanedOpen)
  assert.equal(fileSha(contextDb), cleanedContext)
  assert.equal(existsSync(join(backupDir, CLEAN_OPENCODE_SNAPSHOT)), true)
  assert.equal(existsSync(join(backupDir, CLEAN_CONTEXT_SNAPSHOT)), true)
})

test("[UC-CL7] rollback refuses a missing context snapshot before restoring OpenCode", () => {
  const dir = workspace()
  const { opencodeDb, contextDb } = fullFixture(dir)
  const w = compose(dir)
  const outcome = w.run.run({ dataHome: dir, ...OPTIONS })
  assert.equal(outcome.ok, true)
  const backupDir = outcome.report.backup_dir!
  const cleanedOpen = fileSha(opencodeDb)
  const cleanedContext = fileSha(contextDb)
  rmSync(join(backupDir, CLEAN_CONTEXT_SNAPSHOT))

  const missing = w.rollback.rollback({ dataHome: dir, backupDir })
  assert.equal(missing.ok, false)
  assert.equal(missing.error, `Backup is missing ${CLEAN_CONTEXT_SNAPSHOT}: ${join(backupDir, CLEAN_CONTEXT_SNAPSHOT)}`)
  assert.deepEqual(missing.restored, [])
  assert.equal(fileSha(opencodeDb), cleanedOpen)
  assert.equal(fileSha(contextDb), cleanedContext)
  assert.equal(existsSync(join(backupDir, CLEAN_OPENCODE_SNAPSHOT)), true)
})

test("[UC-CL8] verify reads zero legacy messages on an OpenCode store that lacks the legacy message table", () => {
  const dir = workspace()
  const opencodeDb = join(dir, "opencode", "opencode.db")
  mkdirSync(join(dir, "opencode"), { recursive: true })
  {
    const db = new Database(opencodeDb)
    db.exec(
      "create table session_v2 (id text primary key, project_id text, parent_id text, slug text, directory text, version text, time_created integer, time_updated integer);" +
        "create table session_message (id text primary key, session_id text, type text, seq integer, time_created integer, time_updated integer, data text);",
    )
    db.query("insert into session_v2 values ('keep', 'global', null, 's', '/tmp', '2.5.1', 1, ?)").run(RECENT)
    db.query("insert into session_message values ('m2', 'keep', 'user', 1, 1, 1, '{}')").run()
    db.close()
  }
  const adapter = new BunSessionStoreAdapter()
  assert.deepEqual(adapter.messageIds(opencodeDb, "keep", "v1"), [])
  assert.deepEqual(adapter.messageIds(opencodeDb, "keep", "v2"), ["m2"])
})

/** Reads ids with a read-write connection, which creates WAL sidecars a restored WAL snapshot may lack. */
function restoredRows(file: string, table: string, column: string): string[] {
  const db = new Database(file)
  try {
    return (db.query(`select "${column}" as value from "${table}"`).all() as { value: unknown }[])
      .map((row) => String(row.value))
      .sort()
  } finally {
    db.close()
  }
}

function createSha(bytes: Uint8Array): string {
  // Keeps byte comparisons explicit: the restored live files equal their snapshot bytes.
  const hash = new Bun.CryptoHasher("sha256").update(bytes).digest("hex")
  return hash
}

function inflateOpenCode(file: string): void {
  const db = new Database(file)
  try {
    const insert = db.query("insert into kv (key, value, time_created, time_updated) values (?, ?, 1, 1)")
    db.transaction(() => {
      for (let index = 0; index < 250; index += 1) insert.run(`bulk:${index}`, "x".repeat(6000))
    })()
    db.query("delete from kv where key like 'bulk:%'").run()
  } finally {
    db.close()
  }
}

function inflateContext(file: string): void {
  const db = new Database(file)
  try {
    const insert = db.query("insert into schema_migrations_meta(key, value) values (?, ?)")
    db.transaction(() => {
      for (let index = 0; index < 250; index += 1) insert.run(`bulk:${index}`, "y".repeat(6000))
    })()
    db.query("delete from schema_migrations_meta where key like 'bulk:%'").run()
  } finally {
    db.close()
  }
}
