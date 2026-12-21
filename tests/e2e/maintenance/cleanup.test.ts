import { afterEach, test } from "bun:test"
import assert from "node:assert/strict"
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, unlinkSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { Database } from "bun:sqlite"
import { DatabaseBusyError } from "@session-manager/domain/errors/DatabaseBusyError"
import type { Fingerprint, IntegrityReport, JournalMode, PageStats } from "@session-manager/domain/model/Database"
import {
  CLEAN_CONTEXT_SNAPSHOT,
  CLEAN_OPENCODE_SNAPSHOT,
  cleanBackupDir,
  cleanupLines,
  cutoffMs,
  type MagicContextCleanupResult,
  type MagicContextInspection,
  type OpenCodeCleanupResult,
  type OpenCodeInspection,
  type RepairMode,
} from "@session-manager/domain/model/Cleanup"
import type { MagicContextIdentityPort } from "@session-manager/domain/ports/outbound/MagicContextIdentityPort"
import type { MagicContextCleanupStorePort } from "@session-manager/domain/ports/outbound/MagicContextCleanupStorePort"
import type { OpenCodeCleanupStorePort } from "@session-manager/domain/ports/outbound/OpenCodeCleanupStorePort"
import type { SqlitePort, VacuumInPlaceResult } from "@session-manager/domain/ports/outbound/SqlitePort"
import { CLEAN_USAGE } from "@session-manager/infrastructure/adapters/inbound/cli/CleanCliAdapter"
import type { CliEnvironment } from "@session-manager/infrastructure/adapters/inbound/cli/CompactCliAdapter"
import { BunMagicContextCleanupStoreAdapter } from "@session-manager/infrastructure/adapters/outbound/sqlite/BunMagicContextCleanupStoreAdapter"
import { BunOpenCodeCleanupStoreAdapter } from "@session-manager/infrastructure/adapters/outbound/sqlite/BunOpenCodeCleanupStoreAdapter"
import { BunSqliteAdapter } from "@session-manager/infrastructure/adapters/outbound/sqlite/BunSqliteAdapter"
import { buildContainer, type ContainerOverrides } from "@session-manager/main/cli-container"
import { captureConsole, captureConsoleError } from "@test/support/maintenance/console"
import { FakeHolders } from "@test/support/maintenance/fakes/holders"
import { FakeProcessList } from "@test/support/maintenance/fakes/processes"
import { FakeRuntime } from "@test/support/maintenance/fakes/runtime"
import { DemandingSpacePolicy } from "@test/support/maintenance/faults"
import { fileSha } from "@test/support/maintenance/database"
import { removeTemporary, temporaryWorkspace } from "@test/support/maintenance/temporary"
import {
  cleanupProfilePaths,
  makeCleanupMagicContextStore,
  makeCleanupOpenCodeStore,
  type CleanupMagicContextSpec,
  type CleanupOpenCodeSpec,
} from "@test/support/sessions/cleanup-stores"

const NOW = 1_800_000_000_000
const CUTOFF = cutoffMs(NOW, 30)
const OLD = CUTOFF - 1
const RECENT = CUTOFF + 1

const workspaces: string[] = []

afterEach(() => {
  for (const dir of workspaces.splice(0)) removeTemporary(dir)
})

function workspace(): string {
  const dir = temporaryWorkspace("oc-cleanup-e2e-")
  workspaces.push(dir)
  return dir
}

/** Fixed clock with deterministic, incrementing backup stamps; the test pins the stamp to force a collision. */
class CliRuntime extends FakeRuntime {
  public clock = NOW
  public pinnedStamp: string | null = null
  private sequence = 0

  constructor(root: string) {
    super()
    this.temporary = join(root, "tmp")
    this.home = join(root, "home")
    mkdirSync(this.temporary, { recursive: true })
    mkdirSync(this.home, { recursive: true })
  }

  override now(): number {
    return this.clock
  }

  override stamp(): string {
    if (this.pinnedStamp !== null) return this.pinnedStamp
    this.sequence += 1
    return `2026-12-21-10-00-${String(this.sequence).padStart(2, "0")}`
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

const FULL_IDENTITY = new FixtureIdentity({ "/old": "dir:old", "/cutoff": "dir:cutoff", "/keep": "dir:keep" })

interface Setup {
  readonly root: string
  readonly dataHome: string
  readonly runtime: CliRuntime
  readonly env: CliEnvironment
  readonly opencodeDb: string
  readonly contextDb: string
}

function setup(): Setup {
  const root = workspace()
  const dataHome = join(root, "data")
  mkdirSync(dataHome, { recursive: true })
  const paths = cleanupProfilePaths(dataHome)
  const runtime = new CliRuntime(root)
  const env: CliEnvironment = {
    XDG_DATA_HOME: dataHome,
    XDG_CACHE_HOME: join(root, "cache"),
    XDG_CONFIG_HOME: join(root, "config"),
    XDG_STATE_HOME: join(root, "state"),
    OPENCODE_DB_COMPACT_IMAGE: "no-such-image",
    OPENCODE_DB_COMPACT_REHEARSAL_DIR: join(root, "rehearsal"),
    OPENCODE_SESSION_MANAGER_OFFLINE: "1",
  }
  return { root, dataHome, runtime, env, opencodeDb: paths.opencodeDb, contextDb: paths.contextDb }
}

interface CliResult {
  readonly code: number
  readonly lines: readonly string[]
  readonly text: string
  readonly json: any
  readonly errors: readonly string[]
}

async function runCli(
  argv: readonly string[],
  s: Setup,
  overrides: ContainerOverrides = {},
): Promise<CliResult> {
  const out = captureConsole()
  const errors = captureConsoleError()
  try {
    const cli = await buildContainer(s.env, {
      processes: new FakeProcessList(),
      holders: new FakeHolders(),
      ...overrides,
      runtime: s.runtime,
    })
    const code = await cli.run(argv)
    const text = out.lines.join("\n")
    let json: any = null
    if (argv.includes("--json")) {
      try {
        json = JSON.parse(text)
      } catch {
        json = null
      }
    }
    return { code, lines: out.lines.slice(), text, json, errors: errors.lines.slice() }
  } finally {
    out.restore()
    errors.restore()
  }
}

function rows(file: string, table: string): Record<string, unknown>[] {
  const db = new Database(file)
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
  const db = new Database(file)
  try {
    return (db.query("select rowid from message_history_fts order by rowid").all() as { rowid: number }[]).map((row) => Number(row.rowid))
  } finally {
    db.close()
  }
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

/** The rich shared fixture: old/recent/cutoff, v1/v2/overlap, kept v1 rows, orphans, repairs, blobs and context defects. */
function fullFixture(s: Setup, withContext = true): void {
  makeCleanupOpenCodeStore(s.opencodeDb, {
    projects: [{ id: "p_keep", worktree: "/work" }],
    kv: [{ key: "plugin:keep", value: '{"kept":true}' }],
    sessions: [
      { id: "old_v1", v1: true, v2: false, timeUpdated: OLD, directory: "/old" },
      { id: "old_v2", timeUpdated: OLD, directory: "/old" },
      { id: "old_both", v1: true, timeUpdated: OLD, directory: "/old" },
      { id: "at_cutoff", v1: true, timeUpdated: CUTOFF, directory: "/cutoff" },
      { id: "recent_both", v1: true, timeUpdated: RECENT, directory: "/keep" },
      { id: "recent_v1", v1: true, v2: false, timeUpdated: RECENT, parentId: "gone_v1_parent", directory: "/keep" },
      { id: "dangling", timeUpdated: RECENT, parentId: "gone_parent", forkSessionId: "gone_fork", directory: "/keep" },
    ],
    messages: [
      { id: "old_v1-m", sessionId: "old_v1" },
      { id: "old_both-m", sessionId: "old_both" },
      { id: "keep_v1_m", sessionId: "recent_both" },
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
      { sessionId: "recent_both", messageId: "keep_m", hash: "h_missing", seq: 1 },
    ],
    keyed: [
      { sessionId: "old_v2", inbox: true, pending: true, instruction: true, artifact: true, automation: true, job: true, blobV2: true, codemode: true },
      { sessionId: "old_both", todo: true, share: true },
      { sessionId: "recent_both", inbox: true, todo: true, share: true },
      { sessionId: "missing_v2", inbox: true },
    ],
  })
  if (withContext) {
    makeCleanupMagicContextStore(s.contextDb, {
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
  }
}

function makeOpenCode(s: Setup, spec: CleanupOpenCodeSpec): void {
  makeCleanupOpenCodeStore(s.opencodeDb, spec)
}

function makeContext(s: Setup, spec: CleanupMagicContextSpec): void {
  makeCleanupMagicContextStore(s.contextDb, spec)
}

function fullCliOverrides(): ContainerOverrides {
  return { magicContextIdentity: FULL_IDENTITY }
}

/** Wrappers around the real adapters, injecting one failure at a declared effectful point. */
class ThrowingVacuumSqlite implements SqlitePort {
  private readonly real = new BunSqliteAdapter()

  constructor(private readonly attempts: number) {}

  pageStats(dbPath: string): PageStats {
    return this.real.pageStats(dbPath)
  }

  journalMode(dbPath: string): JournalMode {
    return this.real.journalMode(dbPath)
  }

  fingerprint(dbPath: string): Fingerprint {
    return this.real.fingerprint(dbPath)
  }

  integrity(dbPath: string): IntegrityReport {
    return this.real.integrity(dbPath)
  }

  vacuumInto(source: string, target: string): void {
    this.real.vacuumInto(source, target)
  }

  setWal(dbPath: string): void {
    this.real.setWal(dbPath)
  }

  vacuumInPlace(dbPath: string): VacuumInPlaceResult {
    throw new DatabaseBusyError(dbPath, "vacuum", this.attempts)
  }
}

class NoVacuumSqlite implements SqlitePort {
  private readonly real = new BunSqliteAdapter()

  pageStats(dbPath: string): PageStats {
    return this.real.pageStats(dbPath)
  }

  journalMode(dbPath: string): JournalMode {
    return this.real.journalMode(dbPath)
  }

  fingerprint(dbPath: string): Fingerprint {
    return this.real.fingerprint(dbPath)
  }

  integrity(dbPath: string): IntegrityReport {
    return this.real.integrity(dbPath)
  }

  vacuumInto(source: string, target: string): void {
    this.real.vacuumInto(source, target)
  }

  setWal(dbPath: string): void {
    this.real.setWal(dbPath)
  }
}

class RetrySqlite implements SqlitePort {
  private readonly real = new BunSqliteAdapter()

  pageStats(dbPath: string): PageStats {
    return this.real.pageStats(dbPath)
  }

  journalMode(dbPath: string): JournalMode {
    return this.real.journalMode(dbPath)
  }

  fingerprint(dbPath: string): Fingerprint {
    return this.real.fingerprint(dbPath)
  }

  integrity(dbPath: string): IntegrityReport {
    return this.real.integrity(dbPath)
  }

  vacuumInto(source: string, target: string): void {
    this.real.vacuumInto(source, target)
  }

  setWal(dbPath: string): void {
    this.real.setWal(dbPath)
  }

  vacuumInPlace(dbPath: string): VacuumInPlaceResult {
    return this.real.vacuumInPlace!(dbPath, { busyTimeoutMs: 0, retryWaitMs: 1 })
  }
}

class SnapshotThrowSqlite implements SqlitePort {
  private readonly real = new BunSqliteAdapter()

  pageStats(dbPath: string): PageStats {
    return this.real.pageStats(dbPath)
  }

  journalMode(dbPath: string): JournalMode {
    return this.real.journalMode(dbPath)
  }

  fingerprint(dbPath: string): Fingerprint {
    return this.real.fingerprint(dbPath)
  }

  integrity(dbPath: string): IntegrityReport {
    return this.real.integrity(dbPath)
  }

  vacuumInto(): void {
    throw new Error("disk full during snapshot")
  }

  setWal(dbPath: string): void {
    this.real.setWal(dbPath)
  }

  vacuumInPlace(dbPath: string): VacuumInPlaceResult {
    return this.real.vacuumInPlace!(dbPath)
  }
}

class SnapshotBadIntegritySqlite implements SqlitePort {
  private readonly real = new BunSqliteAdapter()

  pageStats(dbPath: string): PageStats {
    return this.real.pageStats(dbPath)
  }

  journalMode(dbPath: string): JournalMode {
    return this.real.journalMode(dbPath)
  }

  fingerprint(dbPath: string): Fingerprint {
    return this.real.fingerprint(dbPath)
  }

  integrity(): IntegrityReport {
    return { integrity_ok: false, integrity: ["corrupt"], foreign_key_violations: 0 }
  }

  vacuumInto(source: string, target: string): void {
    this.real.vacuumInto(source, target)
  }

  setWal(dbPath: string): void {
    this.real.setWal(dbPath)
  }

  vacuumInPlace(dbPath: string): VacuumInPlaceResult {
    return this.real.vacuumInPlace!(dbPath)
  }
}

class OpenCodeApplyThrows implements OpenCodeCleanupStorePort {
  private readonly real = new BunOpenCodeCleanupStoreAdapter()

  inspect(dbPath: string, cutoff: number): OpenCodeInspection {
    return this.real.inspect(dbPath, cutoff)
  }

  apply(): OpenCodeCleanupResult {
    throw new Error("opencode transaction failed")
  }
}

class OpenCodePostconditionsFail implements OpenCodeCleanupStorePort {
  private readonly real = new BunOpenCodeCleanupStoreAdapter()

  inspect(dbPath: string, cutoff: number): OpenCodeInspection {
    return this.real.inspect(dbPath, cutoff)
  }

  apply(dbPath: string, cutoff: number, repair: RepairMode): OpenCodeCleanupResult {
    const result = this.real.apply(dbPath, cutoff, repair)
    return {
      ...result,
      verification: { ...result.verification, integrity_ok: false, failures: ["injected_postcondition"] },
    }
  }
}

class MagicApplyThrows implements MagicContextCleanupStorePort {
  private readonly real: BunMagicContextCleanupStoreAdapter

  constructor(identity: MagicContextIdentityPort) {
    this.real = new BunMagicContextCleanupStoreAdapter(identity)
  }

  inspect(dbPath: string, cutoff: number): MagicContextInspection | null {
    return this.real.inspect(dbPath, cutoff)
  }

  apply(): MagicContextCleanupResult {
    throw new Error("context transaction failed")
  }
}

class MagicDeletesStoreBeforeApply implements MagicContextCleanupStorePort {
  private readonly real: BunMagicContextCleanupStoreAdapter

  constructor(identity: MagicContextIdentityPort) {
    this.real = new BunMagicContextCleanupStoreAdapter(identity)
  }

  inspect(dbPath: string, cutoff: number): MagicContextInspection | null {
    return this.real.inspect(dbPath, cutoff)
  }

  apply(dbPath: string, cutoff: number, repair: RepairMode): MagicContextCleanupResult {
    unlinkSync(dbPath)
    return this.real.apply(dbPath, cutoff, repair)
  }
}

class MagicHoldsOpenCodeAfterApply implements MagicContextCleanupStorePort {
  private readonly real: BunMagicContextCleanupStoreAdapter
  private readonly opencodeDb: string
  public holder: Database | null = null

  constructor(identity: MagicContextIdentityPort, opencodeDb: string) {
    this.real = new BunMagicContextCleanupStoreAdapter(identity)
    this.opencodeDb = opencodeDb
  }

  inspect(dbPath: string, cutoff: number): MagicContextInspection | null {
    return this.real.inspect(dbPath, cutoff)
  }

  apply(dbPath: string, cutoff: number, repair: RepairMode): MagicContextCleanupResult {
    const result = this.real.apply(dbPath, cutoff, repair)
    const holder = new Database(this.opencodeDb)
    holder.exec("begin immediate")
    holder.exec("insert into kv (key, value, time_created, time_updated) values ('held', 'x', 1, 1)")
    this.holder = holder
    return result
  }

  release(): void {
    if (this.holder === null) return
    this.holder.exec("rollback")
    this.holder.close()
    this.holder = null
  }
}

/** Wrapper that deletes the OpenCode store right after OpenCode inspection, before Magic Context reads it. */
class OpenCodeInspectDeletesStore implements OpenCodeCleanupStorePort {
  private readonly real = new BunOpenCodeCleanupStoreAdapter()

  constructor(private readonly opencodeDb: string) {}

  inspect(dbPath: string, cutoff: number): OpenCodeInspection {
    const result = this.real.inspect(dbPath, cutoff)
    unlinkSync(this.opencodeDb)
    return result
  }

  apply(dbPath: string, cutoff: number, repair: RepairMode): OpenCodeCleanupResult {
    return this.real.apply(dbPath, cutoff, repair)
  }
}

class MagicDeletesOpenCodeAfterApply implements MagicContextCleanupStorePort {
  private readonly real: BunMagicContextCleanupStoreAdapter

  constructor(identity: MagicContextIdentityPort, private readonly opencodeDb: string) {
    this.real = new BunMagicContextCleanupStoreAdapter(identity)
  }

  inspect(dbPath: string, cutoff: number): MagicContextInspection | null {
    return this.real.inspect(dbPath, cutoff)
  }

  apply(dbPath: string, cutoff: number, repair: RepairMode): MagicContextCleanupResult {
    const result = this.real.apply(dbPath, cutoff, repair)
    unlinkSync(this.opencodeDb)
    return result
  }
}

class MagicPostconditionsFail implements MagicContextCleanupStorePort {
  private readonly real: BunMagicContextCleanupStoreAdapter

  constructor(identity: MagicContextIdentityPort) {
    this.real = new BunMagicContextCleanupStoreAdapter(identity)
  }

  inspect(dbPath: string, cutoff: number): MagicContextInspection | null {
    return this.real.inspect(dbPath, cutoff)
  }

  apply(dbPath: string, cutoff: number, repair: RepairMode): MagicContextCleanupResult {
    const result = this.real.apply(dbPath, cutoff, repair)
    return {
      ...result,
      verification: { ...result.verification, failures: ["preserved_rows_changed:memories"] },
    }
  }
}

/** Reintroduces an expired OpenCode session after OpenCode cleanup so Magic Context sees a non-empty expired set. */
class MagicSeesExpiredOpenCode implements MagicContextCleanupStorePort {
  private readonly real: BunMagicContextCleanupStoreAdapter

  constructor(identity: MagicContextIdentityPort, private readonly opencodeDb: string) {
    this.real = new BunMagicContextCleanupStoreAdapter(identity)
  }

  inspect(dbPath: string, cutoff: number): MagicContextInspection | null {
    return this.real.inspect(dbPath, cutoff)
  }

  apply(dbPath: string, cutoff: number, repair: RepairMode): MagicContextCleanupResult {
    const db = new Database(this.opencodeDb)
    db.query(
      "insert or replace into session_v2 (id, project_id, parent_id, fork_session_id, slug, directory, title, version, time_created, time_updated) values ('old_v2', 'global', null, null, 'slug', '/old', 'old_v2', '2.5.1', 1, ?)",
    ).run(OLD)
    db.close()
    return this.real.apply(dbPath, cutoff, repair)
  }
}

// ---------------------------------------------------------------- plan and usage

test("[UC-CL1] clean plan text and JSON over the rich fixture is read-only and honors defaults and overrides", async () => {
  const s = setup()
  fullFixture(s)
  const beforeOpen = fileSha(s.opencodeDb)
  const beforeContext = fileSha(s.contextDb)
  const beforeFiles = readdirSync(s.dataHome).sort()

  const text = await runCli(["clean", "plan", "--data", s.dataHome], s, fullCliOverrides())
  assert.equal(text.code, 0)
  assert.equal(text.text.split("\n")[0], `Clean plan: ${s.dataHome} (read-only)`)
  assert.match(text.text, /Older than 30d .*; repair all; vacuum on/)
  assert.match(text.text, /  3 expired sessions \(1 v1-only, 1 v2-only, 1 overlap of 3\) of 5 v1 and 5 v2 sessions/)
  assert.match(text.text, /context\.db: .* 1 orphan sessions/)
  assert.match(text.text, /Read-only plan; no store was changed\./)
  assert.equal(fileSha(s.opencodeDb), beforeOpen)
  assert.equal(fileSha(s.contextDb), beforeContext)
  assert.deepEqual(readdirSync(s.dataHome).sort(), beforeFiles)

  const json = await runCli(
    ["clean", "plan", "--data", s.dataHome, "--json", "--older-than", "7d", "--repair", "none", "--no-vacuum"],
    s,
    fullCliOverrides(),
  )
  assert.equal(json.code, 0)
  assert.equal(json.errors.length, 0)
  assert.equal(json.json.phase, "plan")
  assert.equal(json.json.dry_run, true)
  assert.equal(json.json.ok, true)
  assert.equal(json.json.error, null)
  assert.equal(json.json.now_ms, NOW)
  assert.equal(json.json.cutoff_ms, NOW - 7 * 86_400_000)
  assert.deepEqual(json.json.options, { older_than_days: 7, older_than: "7d", repair: "none", vacuum: false })
  assert.equal(json.json.opencode_db, s.opencodeDb)
  assert.equal(json.json.context_db, s.contextDb)
  assert.equal(json.json.opencode.expired_sessions, 7)
  assert.equal(json.json.context.expired_sessions, 7)
  assert.equal(json.json.backup_dir, null)
  assert.equal(json.json.snapshot, null)
  assert.equal(json.json.vacuum, null)
  assert.equal(json.json.postconditions, null)
  assert.equal(fileSha(s.opencodeDb), beforeOpen)
  assert.equal(fileSha(s.contextDb), beforeContext)
  assert.deepEqual(readdirSync(s.dataHome).sort(), beforeFiles)

  // Defaults: no --data resolves $XDG_DATA_HOME, the runtime clock and the default backup stamp.
  const defaults = await runCli(["clean", "plan"], s, fullCliOverrides())
  assert.equal(defaults.code, 0)
  assert.match(defaults.text, new RegExp(`^Clean plan: ${s.dataHome.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")} \\(read-only\\)`))
  assert.match(defaults.text, /Older than 30d .*; repair all; vacuum on/)
  assert.equal(fileSha(s.opencodeDb), beforeOpen)
  assert.equal(fileSha(s.contextDb), beforeContext)

  // Missing OpenCode store: JSON and text both fail with exit 1 and write nothing.
  const missing = setup()
  const missingJson = await runCli(["clean", "plan", "--data", missing.dataHome, "--json"], missing, fullCliOverrides())
  assert.equal(missingJson.code, 1)
  assert.equal(missingJson.json.phase, "failed")
  assert.equal(missingJson.json.ok, false)
  assert.equal(missingJson.json.error, `OpenCode store not found: ${missing.opencodeDb}`)
  assert.equal(missingJson.json.opencode, null)
  assert.equal(missingJson.json.context, null)
  assert.deepEqual(readdirSync(missing.dataHome), [])
  const missingText = await runCli(["clean", "plan", "--data", missing.dataHome], missing, fullCliOverrides())
  assert.equal(missingText.code, 1)
  assert.match(missingText.text, /Error: OpenCode store not found:/)
  assert.equal(missingText.lines.at(-1), "Cleanup failed.")
  assert.deepEqual(readdirSync(missing.dataHome), [])

  // Missing Magic Context store: context null / context_db null, still ok, text says not-installed.
  const openOnly = setup()
  makeOpenCode(openOnly, { sessions: [{ id: "old", timeUpdated: OLD }, { id: "keep", timeUpdated: RECENT }] })
  const openOnlyJson = await runCli(["clean", "plan", "--data", openOnly.dataHome, "--json"], openOnly, fullCliOverrides())
  assert.equal(openOnlyJson.code, 0)
  assert.equal(openOnlyJson.json.phase, "plan")
  assert.equal(openOnlyJson.json.ok, true)
  assert.equal(openOnlyJson.json.context_db, null)
  assert.equal(openOnlyJson.json.context, null)
  assert.equal(openOnlyJson.json.opencode.expired_sessions, 1)
  const openOnlyText = await runCli(["clean", "plan", "--data", openOnly.dataHome], openOnly, fullCliOverrides())
  assert.equal(openOnlyText.code, 0)
  assert.match(openOnlyText.text, /^context\.db: not-installed$/m)
  assert.equal(openOnlyText.lines.at(-1), "Read-only plan; no store was changed.")
  assert.deepEqual(readdirSync(openOnly.dataHome).sort(), ["opencode"])
})

class ContextExistsFileSystem {
  private readonly inner: NonNullable<ContainerOverrides["fileSystem"]>

  constructor(private readonly contextDbPath: string, inner: NonNullable<ContainerOverrides["fileSystem"]>) {
    this.inner = inner
  }

  exists(path: string): boolean {
    if (path === this.contextDbPath) return true
    return this.inner.exists(path)
  }

  size(path: string): number {
    return this.inner.size(path)
  }

  freeBytes(directory: string): number {
    return this.inner.freeBytes(directory)
  }

  rename(from: string, to: string): void {
    this.inner.rename(from, to)
  }

  mkdirp(directory: string): void {
    this.inner.mkdirp(directory)
  }

  remove(path: string): void {
    this.inner.remove(path)
  }

  copyFile(from: string, to: string): void {
    this.inner.copyFile(from, to)
  }

  removeTree(directory: string): void {
    this.inner.removeTree(directory)
  }
}

test("[UC-CL1/CL3] clean plan reports corrupt, unknown-schema and vanishing stores as failures without writing", async () => {
  // Magic Context inspection returns null for a path that disappears between the exists check and the read.
  const vanish = setup()
  makeOpenCode(vanish, { sessions: [{ id: "old", timeUpdated: OLD }] })
  const fs = new ContextExistsFileSystem(vanish.contextDb, new (await import("@session-manager/infrastructure/adapters/outbound/fs/NodeMaintenanceFileSystemAdapter")).NodeMaintenanceFileSystemAdapter())
  const nullContext = await runCli(["clean", "plan", "--data", vanish.dataHome, "--json"], vanish, { ...fullCliOverrides(), fileSystem: fs })
  assert.equal(nullContext.code, 0)
  assert.equal(nullContext.json.ok, true)
  assert.equal(nullContext.json.context, null)
  assert.equal(nullContext.json.context_db, null)

  // A corrupt OpenCode store fails OpenCode inspection.
  const corruptOpen = setup()
  mkdirSync(join(corruptOpen.dataHome, "opencode"), { recursive: true })
  writeFileSync(corruptOpen.opencodeDb, "this is not a sqlite database".repeat(100))
  const corruptOpenBefore = fileSha(corruptOpen.opencodeDb)
  const corruptOpenResult = await runCli(["clean", "plan", "--data", corruptOpen.dataHome, "--json"], corruptOpen, fullCliOverrides())
  assert.equal(corruptOpenResult.code, 1)
  assert.equal(corruptOpenResult.json.phase, "failed")
  assert.match(corruptOpenResult.json.error, /not a database|file is not a database|unable to open/i)
  assert.equal(fileSha(corruptOpen.opencodeDb), corruptOpenBefore)

  // Unknown OpenCode table and unknown OpenCode column are both refused.
  for (const extraSql of ["create table surprise (id text primary key);", "alter table session add column surprise text;"]) {
    const s = setup()
    makeOpenCode(s, { sessions: [{ id: "old", timeUpdated: OLD }], extraSql })
    const before = fileSha(s.opencodeDb)
    const result = await runCli(["clean", "plan", "--data", s.dataHome, "--json"], s, fullCliOverrides())
    assert.equal(result.code, 1)
    assert.equal(result.json.phase, "failed")
    assert.equal(result.json.ok, false)
    assert.match(result.json.error, /surprise/)
    assert.equal(fileSha(s.opencodeDb), before)
  }

  // A corrupt Magic Context store fails context inspection and keeps the OpenCode inspection.
  const corruptContext = setup()
  fullFixture(corruptContext, false)
  mkdirSync(join(corruptContext.dataHome, "cortexkit", "magic-context"), { recursive: true })
  writeFileSync(corruptContext.contextDb, "this is not a sqlite database".repeat(100))
  const corruptContextBefore = fileSha(corruptContext.contextDb)
  const corruptContextResult = await runCli(["clean", "plan", "--data", corruptContext.dataHome, "--json"], corruptContext, fullCliOverrides())
  assert.equal(corruptContextResult.code, 1)
  assert.equal(corruptContextResult.json.phase, "failed")
  assert.equal(corruptContextResult.json.context_db, corruptContext.contextDb)
  assert.equal(corruptContextResult.json.opencode.expired_sessions, 3)
  assert.equal(corruptContextResult.json.context, null)
  assert.match(corruptContextResult.json.error, /not a database|file is not a database|unable to open/i)
  assert.equal(fileSha(corruptContext.contextDb), corruptContextBefore)

  // Unknown Magic Context table and column are refused by plan.
  for (const extraSql of ["create table surprise (id text primary key);", "alter table session_projects add column surprise text;"]) {
    const s = setup()
    fullFixture(s, false)
    makeContext(s, { sessions: [{ id: "old" }], extraSql })
    const before = fileSha(s.contextDb)
    const result = await runCli(["clean", "plan", "--data", s.dataHome, "--json"], s, fullCliOverrides())
    assert.equal(result.code, 1)
    assert.equal(result.json.phase, "failed")
    assert.match(result.json.error, /surprise/)
    assert.equal(fileSha(s.contextDb), before)
  }

  // Magic Context reading a missing OpenCode store fails plan after the OpenCode inspection.
  const vanishedOpen = setup()
  fullFixture(vanishedOpen)
  const vanishedResult = await runCli(["clean", "plan", "--data", vanishedOpen.dataHome, "--json"], vanishedOpen, {
    ...fullCliOverrides(),
    opencodeCleanupStore: new OpenCodeInspectDeletesStore(vanishedOpen.opencodeDb),
  })
  assert.equal(vanishedResult.code, 1)
  assert.equal(vanishedResult.json.phase, "failed")
  assert.equal(vanishedResult.json.context_db, vanishedOpen.contextDb)
  assert.notEqual(vanishedResult.json.opencode, null)
  assert.equal(vanishedResult.json.context, null)
  assert.match(vanishedResult.json.error, /OpenCode store not found at/)
})

test("clean usage errors exit 2 without writing, and help lists the clean commands", async () => {
  const s = setup()
  const bad: readonly (readonly string[])[] = [
    [],
    ["bogus"],
    ["plan", "--bogus"],
    ["plan", "--data"],
    ["plan", "--data", "--json"],
    ["plan", "--older-than"],
    ["plan", "--older-than", "0d"],
    ["plan", "--older-than", "-1d"],
    ["plan", "--older-than", "30x"],
    ["plan", "--older-than", "99999999999999999999d"],
    ["plan", "--repair"],
    ["plan", "--repair", "some"],
    ["plan", "extra"],
    ["run", "--older-than", "30x"],
    ["rollback"],
    ["rollback", "--data"],
    ["rollback", s.dataHome, "extra"],
    ["rollback", s.dataHome, "--no-vacuum"],
    ["rollback", "--older-than", "7d"],
  ]
  for (const argv of bad) {
    const result = await runCli(["clean", ...argv], s)
    assert.equal(result.code, 2, `argv ${JSON.stringify(argv)}`)
    assert.equal(result.lines.length, 2)
    assert.match(result.lines[0] ?? "", /^Clean usage error: /)
    assert.equal(result.lines[1], CLEAN_USAGE)
  }
  assert.deepEqual(readdirSync(s.dataHome), [])
  const help = await runCli(["--help"], s)
  assert.equal(help.code, 0)
  assert.match(help.text, /clean plan\|run \[--data <dataHome>\]/)
  assert.match(help.text, /clean rollback <backupDir> \[--data <dataHome>\] \[--json\]/)
  assert.match(help.text, /A <dataHome> holds opencode\/opencode\.db/)
  const version = await runCli(["--version"], s)
  assert.equal(version.code, 0)
  assert.match(version.text, /^opencode-session-manager \d+\.\d+\.\d+$/)
})

// ---------------------------------------------------------------- run

test("[UC-CL2/CL6] clean run text and JSON cleans both stores, compacts, is idempotent and reports overrides", async () => {
  const s = setup()
  fullFixture(s)
  inflateOpenCode(s.opencodeDb)
  inflateContext(s.contextDb)
  const adapter = new BunSqliteAdapter()
  assert.ok(adapter.pageStats(s.opencodeDb).freelist_count > 0)
  assert.ok(adapter.pageStats(s.contextDb).freelist_count > 0)
  const beforeOpenPages = adapter.pageStats(s.opencodeDb)
  const beforeContextPages = adapter.pageStats(s.contextDb)

  const text = await runCli(["clean", "run", "--data", s.dataHome], s, fullCliOverrides())
  assert.equal(text.code, 0)
  assert.equal(text.errors.length, 0)
  assert.match(text.text, /^Clean completed: /)
  assert.match(text.text, /^Backup: .* \(2 files\)$/m)
  assert.match(text.text, /^Undo: opencode-session-manager clean rollback .* --data /m)
  assert.match(text.text, /^Vacuum: done$/m)
  assert.match(text.text, /^opencode vacuum: done — \d+ → \d+ bytes, \d+ → \d+ pages, freelist \d+ → 0 \(1 attempts\)$/m)
  assert.match(text.text, /^context vacuum: done — /m)
  assert.match(text.text, /^Postconditions: ok$/m)
  assert.equal(text.lines.at(-1), "Cleanup complete.")
  assert.equal(text.lines.some((line) => line.includes("OpenCode: deleted")), true)
  assert.equal(text.lines.some((line) => line.includes("Magic Context: deleted")), true)

  const backupDir = cleanBackupDir(s.dataHome, "2026-12-21-10-00-01")
  assert.match(text.text, new RegExp(`^Backup: ${backupDir.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")} \\(2 files\\)$`, "m"))
  assert.deepEqual(ids(s.opencodeDb, "session"), ["at_cutoff", "recent_both", "recent_v1"])
  assert.deepEqual(ids(s.opencodeDb, "session_v2"), ["at_cutoff", "dangling", "recent_both"])
  assert.deepEqual(ids(s.opencodeDb, "session_message"), ["cutoff-m", "keep_m"])
  assert.deepEqual(ids(s.opencodeDb, "message"), ["keep_v1_m"])
  assert.deepEqual(ids(s.opencodeDb, "part"), [])
  assert.deepEqual(ids(s.opencodeDb, "blob", "hash"), ["h_keep"])
  assert.deepEqual(rows(s.opencodeDb, "blob_ref").map((row) => `${row["session_id"]}:${row["hash"]}`), ["recent_both:h_keep"])
  assert.deepEqual(ids(s.opencodeDb, "session_inbox"), ["inb_recent_both"])
  assert.deepEqual(rows(s.opencodeDb, "session_part").map((row) => `${row["message_id"]}:${row["session_id"]}`), ["keep_m:recent_both"])
  assert.equal(rows(s.opencodeDb, "session_v2").find((row) => row["id"] === "dangling")?.["parent_id"], null)
  assert.equal(rows(s.opencodeDb, "session_v2").find((row) => row["id"] === "dangling")?.["fork_session_id"], null)
  assert.equal(rows(s.opencodeDb, "session").find((row) => row["id"] === "recent_v1")?.["parent_id"], null)
  assert.equal(rows(s.opencodeDb, "kv").length, 1)
  assert.deepEqual(ids(s.opencodeDb, "project"), ["global", "p_keep"])
  assert.equal(adapter.pageStats(s.opencodeDb).freelist_count, 0)
  assert.ok(adapter.pageStats(s.opencodeDb).logical_bytes < beforeOpenPages.logical_bytes)
  const openVacuum = text.lines.find((line) => line.startsWith("opencode vacuum: done")) ?? ""
  assert.match(openVacuum, new RegExp(`freelist ${beforeOpenPages.freelist_count} → 0`))

  assert.deepEqual(ids(s.contextDb, "pending_ops", "session_id"), ["at_cutoff", "recent_both"])
  assert.deepEqual(ids(s.contextDb, "session_projects", "session_id"), ["at_cutoff", "recent_both"])
  assert.equal(rows(s.contextDb, "session_projects").find((row) => row["session_id"] === "recent_both")?.["project_path"], "dir:keep")
  assert.deepEqual(ids(s.contextDb, "compartments", "session_id"), ["at_cutoff"])
  assert.deepEqual(ftsRowids(s.contextDb), [11, 20])
  assert.deepEqual(rows(s.contextDb, "message_fts_rowid_map").map((row) => row["fts_rowid"]), [11])
  assert.equal(rows(s.contextDb, "memories").length, 4)
  assert.equal(rows(s.contextDb, "memories").find((row) => row["content"] === "from old")?.["source_session_id"], null)
  assert.equal(rows(s.contextDb, "memories").find((row) => row["content"] === "from keep")?.["source_session_id"], "recent_both")
  assert.equal(rows(s.contextDb, "primers").length, 1)
  assert.equal(rows(s.contextDb, "user_memories").length, 1)
  assert.equal(rows(s.contextDb, "project_state").length, 1)
  assert.equal(rows(s.contextDb, "notes").some((row) => row["type"] === "project" && row["content"] === "project note"), true)
  assert.equal(adapter.pageStats(s.contextDb).freelist_count, 0)
  assert.ok(adapter.pageStats(s.contextDb).logical_bytes < beforeContextPages.logical_bytes)
  const contextVacuum = text.lines.find((line) => line.startsWith("context vacuum: done")) ?? ""
  assert.match(contextVacuum, new RegExp(`freelist ${beforeContextPages.freelist_count} → 0`))
  assert.equal(rows(s.opencodeDb, "session").length, 3)
  assert.equal(rows(s.contextDb, "schema_migrations_meta").some((row) => row["key"] === "unrelated:keep"), true)
  assert.equal(rows(s.contextDb, "schema_migrations_meta").some((row) => row["key"] === "retrospective_activity:old_v2"), false)

  // Backup holds both snapshots and all locks are released.
  assert.equal(readFileSync(join(backupDir, CLEAN_OPENCODE_SNAPSHOT)).length > 0, true)
  assert.equal(readFileSync(join(backupDir, CLEAN_CONTEXT_SNAPSHOT)).length > 0, true)
  assert.equal(readdirSync(backupDir).filter((name) => name.startsWith("rolled-back-")).length, 0)
  const lockExists = (s.opencodeDb as string).length > 0 && existsSync(`${s.opencodeDb}.session-manager.lock`)
  assert.equal(lockExists, false)
  assert.equal(existsSync(`${s.contextDb}.session-manager.lock`), false)

  // Idempotent JSON run with vacuum off and repair none reports overrides and a skipped vacuum.
  const second = await runCli(
    ["clean", "run", "--data", s.dataHome, "--json", "--no-vacuum", "--repair", "none"],
    s,
    fullCliOverrides(),
  )
  assert.equal(second.code, 0)
  assert.equal(second.json.phase, "completed")
  assert.equal(second.json.ok, true)
  assert.equal(second.json.dry_run, false)
  assert.equal(second.json.error, null)
  assert.deepEqual(second.json.options, { older_than_days: 30, older_than: "30d", repair: "none", vacuum: false })
  assert.equal(second.json.cutoff_ms, NOW - 30 * 86_400_000)
  assert.deepEqual(second.json.opencode_result.deleted, {})
  assert.deepEqual(second.json.opencode_result.repaired, {})
  assert.deepEqual(second.json.context_result.deleted, {})
  assert.deepEqual(second.json.context_result.repaired, {})
  assert.equal(second.json.vacuum.status, "skipped")
  assert.equal(second.json.vacuum.error, null)
  assert.equal(second.json.vacuum.stores.length, 2)
  assert.equal(second.json.vacuum.stores[0].status, "skipped")
  assert.equal(second.json.vacuum.stores[0].attempts, 0)
  assert.equal(second.json.vacuum.stores[0].before_bytes, null)
  assert.equal(second.json.vacuum.stores[0].error, null)
  assert.equal(second.json.backup_dir, cleanBackupDir(s.dataHome, "2026-12-21-10-00-02"))
  assert.equal(second.json.snapshot.files.length, 2)
  assert.equal(second.json.postconditions.ok, true)
  assert.equal(second.json.postconditions.context_integrity_ok, true)
  assert.equal(second.json.postconditions.project_rows_unchanged, true)
  assert.equal(second.json.context_db, s.contextDb)

  // A text-mode run with vacuum off prints the skipped vacuum lines.
  const third = await runCli(["clean", "run", "--data", s.dataHome, "--no-vacuum", "--repair", "none"], s, fullCliOverrides())
  assert.equal(third.code, 0)
  assert.match(third.text, /^Vacuum: skipped$/m)
  assert.match(third.text, /^opencode vacuum: skipped$/m)
  assert.match(third.text, /^context vacuum: skipped$/m)
  assert.equal(third.lines.at(-1), "Cleanup complete.")

  // An explicit --older-than 7d uses the 7-day boundary: one day past 10 days is deleted, 2 days old is kept.
  const seven = setup()
  const cutoff7 = NOW - 7 * 86_400_000
  makeOpenCode(seven, {
    sessions: [{ id: "old7", timeUpdated: cutoff7 - 1 }, { id: "recent7", timeUpdated: cutoff7 + 1 }],
  })
  const sevenRun = await runCli(
    ["clean", "run", "--data", seven.dataHome, "--json", "--no-vacuum", "--older-than", "7d"],
    seven,
    fullCliOverrides(),
  )
  assert.equal(sevenRun.code, 0)
  assert.deepEqual(sevenRun.json.options, { older_than_days: 7, older_than: "7d", repair: "all", vacuum: false })
  assert.equal(sevenRun.json.cutoff_ms, cutoff7)
  assert.deepEqual(sevenRun.json.opencode_result.deleted, { session_v2: 1 })
  assert.deepEqual(ids(seven.opencodeDb, "session_v2"), ["recent7"])

  // verify after the cleanup reports the cleaned profile cleanly.
  const verified = await runCli(["verify", "--data", s.dataHome, "--json"], s, fullCliOverrides())
  assert.equal(verified.code, 0)
  assert.equal(verified.json.ok, true)
  assert.equal(verified.json.sessions_checked, 4)
})

test("[UC-CL2/CL5] clean run without a context store cleans OpenCode only; repair none keeps structural defects", async () => {
  const openOnly = setup()
  makeOpenCode(openOnly, {
    sessions: [{ id: "old", timeUpdated: OLD }, { id: "keep", timeUpdated: RECENT }],
    keyed: [{ sessionId: "keep", inbox: true }],
  })
  const run = await runCli(["clean", "run", "--data", openOnly.dataHome, "--no-vacuum"], openOnly, fullCliOverrides())
  assert.equal(run.code, 0)
  assert.match(run.text, /^context\.db: not-installed$/m)
  assert.match(run.text, /^Backup: .* \(1 files\)$/m)
  assert.match(run.text, /^Vacuum: skipped$/m)
  assert.equal(run.text.split("\n").filter((line) => line.startsWith("opencode vacuum:")).length, 1)
  assert.equal(run.lines.includes("context vacuum: skipped"), false)
  assert.equal(run.lines.at(-1), "Cleanup complete.")
  assert.deepEqual(ids(openOnly.opencodeDb, "session_v2"), ["keep"])
  assert.equal(readdirSync(cleanBackupDir(openOnly.dataHome, "2026-12-21-10-00-01")).includes(CLEAN_CONTEXT_SNAPSHOT), false)
  assert.equal(readdirSync(cleanBackupDir(openOnly.dataHome, "2026-12-21-10-00-01")).includes(CLEAN_OPENCODE_SNAPSHOT), true)

  const jsonRun = await runCli(
    ["clean", "run", "--data", openOnly.dataHome, "--json", "--no-vacuum", "--older-than", "7d", "--repair", "none"],
    openOnly,
    fullCliOverrides(),
  )
  assert.equal(jsonRun.code, 0)
  assert.equal(jsonRun.json.phase, "completed")
  assert.equal(jsonRun.json.context_db, null)
  assert.equal(jsonRun.json.context_result, null)
  assert.equal(jsonRun.json.postconditions.context_integrity_ok, null)
  assert.equal(jsonRun.json.postconditions.context_foreign_keys_ok, null)
  assert.equal(jsonRun.json.postconditions.project_rows_unchanged, null)
  assert.equal(jsonRun.json.snapshot.files.length, 1)
  assert.equal(jsonRun.json.vacuum.stores.length, 1)
  assert.deepEqual(jsonRun.json.options, { older_than_days: 7, older_than: "7d", repair: "none", vacuum: false })
  assert.equal(jsonRun.json.context, null)

  // repair none keeps structural defects in both stores while still deleting expired/orphan rows and nulling memory sources.
  const none = setup()
  fullFixture(none)
  const noneRun = await runCli(["clean", "run", "--data", none.dataHome, "--json", "--repair", "none", "--no-vacuum"], none, fullCliOverrides())
  assert.equal(noneRun.code, 0)
  assert.equal(noneRun.json.phase, "completed")
  assert.equal(noneRun.json.ok, true)
  assert.deepEqual(noneRun.json.opencode_result.repaired, {})
  assert.deepEqual(noneRun.json.context_result.repaired, { memory_sources_cleared: 2 })
  assert.equal(rows(none.opencodeDb, "session_part").find((row) => row["message_id"] === "keep_m")?.["session_id"], "dangling")
  assert.equal(rows(none.opencodeDb, "session_v2").find((row) => row["id"] === "dangling")?.["parent_id"], "gone_parent")
  assert.equal(rows(none.opencodeDb, "session").find((row) => row["id"] === "recent_v1")?.["parent_id"], "gone_v1_parent")
  assert.equal(rows(none.contextDb, "session_projects").find((row) => row["session_id"] === "recent_both")?.["project_path"], "dir:wrong")
  assert.deepEqual(ids(none.contextDb, "compartments", "session_id"), ["at_cutoff", "recent_both"])
  assert.equal(rows(none.contextDb, "message_history_source").some((row) => row["message_id"] === "keep-stale"), true)
  assert.equal(ftsRowids(none.contextDb).includes(12), true)
  assert.equal(rows(none.contextDb, "memories").find((row) => row["content"] === "from old")?.["source_session_id"], null)
})

test("[UC-CL3/CL4] clean run applies repairs, vacuums skipped and refuses unknown schemas and missing stores", async () => {
  const s = setup()
  fullFixture(s)
  const run = await runCli(["clean", "run", "--data", s.dataHome, "--json", "--no-vacuum"], s, fullCliOverrides())
  assert.equal(run.code, 0)
  assert.equal(run.json.ok, true)
  assert.equal(run.json.phase, "completed")
  assert.deepEqual(run.json.opencode_result.repaired, {
    "session_part.session_id": 1,
    "session_v2.parent_id": 1,
    "session_v2.fork_session_id": 1,
    "session.parent_id": 1,
  })
  assert.deepEqual(run.json.opencode_result.deleted, {
    part: 2,
    session_part: 2,
    session_inbox: 2,
    session_pending: 1,
    instruction_state: 1,
    instruction_entry: 1,
    artifact: 1,
    automation: 1,
    job: 1,
    blob_v2: 1,
    codemode_repl_session: 1,
    codemode_repl_blob_ref: 1,
    todo: 1,
    session_share: 1,
    message: 3,
    session_message: 2,
    blob_ref: 2,
    blob: 2,
    session_v2: 2,
    session: 2,
  })
  assert.deepEqual(run.json.context_result.repaired, {
    memory_sources_cleared: 2,
    "session_projects.project_path": 1,
  })
  assert.equal(run.json.context_result.deleted.message_history_fts, 4)
  assert.equal(run.json.context_result.deleted.message_fts_rowid_map, 3)
  assert.equal(run.json.context_result.deleted.compartments, 4)
  assert.equal(run.json.context_result.deleted.compartment_chunk_embeddings, 4)
  assert.equal(run.json.context_result.deleted.compartment_events, 4)
  assert.equal(run.json.context_result.deleted.compartment_history_versions, 4)
  assert.equal(run.json.context_result.verification.failures.length, 0)

  // Unknown Magic Context schema: plan fails; run commits OpenCode then reports a partial outcome.
  const unknown = setup()
  fullFixture(unknown)
  {
    const db = new Database(unknown.contextDb)
    db.exec("alter table session_projects add column surprise text;")
    db.close()
  }
  const contextBefore = fileSha(unknown.contextDb)
  const unknownRun = await runCli(["clean", "run", "--data", unknown.dataHome, "--json", "--no-vacuum"], unknown, fullCliOverrides())
  assert.equal(unknownRun.code, 1)
  assert.equal(unknownRun.json.phase, "partial")
  assert.equal(unknownRun.json.ok, false)
  assert.match(unknownRun.json.error, /session_projects\.surprise/)
  assert.equal(unknownRun.json.context_result, null)
  assert.deepEqual(unknownRun.json.postconditions.failed, ["context_cleanup_failed"])
  assert.equal(unknownRun.json.postconditions.ok, false)
  assert.equal(unknownRun.json.postconditions.context_integrity_ok, null)
  assert.equal(unknownRun.json.postconditions.project_rows_unchanged, null)
  assert.notEqual(unknownRun.json.opencode_result, null)
  assert.equal(fileSha(unknown.contextDb), contextBefore)
  assert.deepEqual(ids(unknown.opencodeDb, "session"), ["at_cutoff", "recent_both", "recent_v1"])
  assert.equal(existsSync(join(unknownRun.json.backup_dir, CLEAN_OPENCODE_SNAPSHOT)), true)
  assert.equal(existsSync(join(unknownRun.json.backup_dir, CLEAN_CONTEXT_SNAPSHOT)), true)

  // Unknown OpenCode schema: run fails before applying with the snapshot retained.
  const badOpen = setup()
  makeOpenCode(badOpen, { sessions: [{ id: "old", timeUpdated: OLD }], extraSql: "alter table session add column surprise text;" })
  const badOpenBefore = fileSha(badOpen.opencodeDb)
  const badOpenRun = await runCli(["clean", "run", "--data", badOpen.dataHome, "--json", "--no-vacuum"], badOpen, fullCliOverrides())
  assert.equal(badOpenRun.code, 1)
  assert.equal(badOpenRun.json.phase, "failed")
  assert.match(badOpenRun.json.error, /surprise/)
  assert.notEqual(badOpenRun.json.backup_dir, null)
  assert.notEqual(badOpenRun.json.snapshot, null)
  assert.equal(fileSha(badOpen.opencodeDb), badOpenBefore)
})

test("[UC-CL6] vacuum blocked, unsupported, retried busy and postcondition failures are reported", async () => {
  // Blocked by a wrapper throwing DatabaseBusyError: JSON then text, cleanup committed and backup kept.
  const blocked = setup()
  fullFixture(blocked)
  const blockedSqlite = new ThrowingVacuumSqlite(3)
  const blockedJson = await runCli(["clean", "run", "--data", blocked.dataHome, "--json"], blocked, { ...fullCliOverrides(), sqlite: blockedSqlite })
  assert.equal(blockedJson.code, 1)
  assert.equal(blockedJson.json.phase, "completed")
  assert.equal(blockedJson.json.ok, false)
  assert.equal(blockedJson.json.vacuum.status, "blocked")
  assert.equal(blockedJson.json.vacuum.stores.length, 2)
  assert.equal(blockedJson.json.vacuum.stores[0].status, "blocked")
  assert.equal(blockedJson.json.vacuum.stores[0].attempts, 3)
  assert.match(blockedJson.json.vacuum.stores[0].error, /busy during vacuum after 3 attempts/)
  assert.match(blockedJson.json.error, /busy during vacuum after 3 attempts/)
  assert.equal(blockedJson.json.postconditions.ok, true)
  assert.notEqual(blockedJson.json.opencode_result, null)
  assert.notEqual(blockedJson.json.context_result, null)
  assert.match(blockedJson.json.error, /the cleanup and its backup were kept/)
  assert.deepEqual(ids(blocked.opencodeDb, "session"), ["at_cutoff", "recent_both", "recent_v1"])
  assert.deepEqual(ids(blocked.contextDb, "pending_ops", "session_id"), ["at_cutoff", "recent_both"])
  assert.equal(existsSync(join(blockedJson.json.backup_dir, CLEAN_OPENCODE_SNAPSHOT)), true)
  assert.equal(existsSync(join(blockedJson.json.backup_dir, CLEAN_CONTEXT_SNAPSHOT)), true)
  const blockedText = await runCli(["clean", "run", "--data", blocked.dataHome], blocked, { ...fullCliOverrides(), sqlite: blockedSqlite })
  assert.equal(blockedText.code, 1)
  assert.match(blockedText.text, /^Vacuum: blocked$/m)
  assert.match(blockedText.text, /^Vacuum error: .*busy during vacuum after 3 attempts.*$/m)
  assert.match(blockedText.text, /^opencode vacuum: blocked after 3 attempts: .*busy during vacuum after 3 attempts.*$/m)
  assert.equal(blockedText.lines.at(-1), "Cleanup completed.")

  // The SQLite port without vacuumInPlace reports blocked as unsupported.
  const noVacuum = setup()
  makeOpenCode(noVacuum, { sessions: [{ id: "old", timeUpdated: OLD }, { id: "keep", timeUpdated: RECENT }] })
  const noVacuumResult = await runCli(["clean", "run", "--data", noVacuum.dataHome, "--json"], noVacuum, {
    ...fullCliOverrides(),
    sqlite: new NoVacuumSqlite(),
  })
  assert.equal(noVacuumResult.code, 1)
  assert.equal(noVacuumResult.json.vacuum.status, "blocked")
  assert.equal(noVacuumResult.json.vacuum.error, "in-place vacuum not supported")
  assert.equal(noVacuumResult.json.vacuum.stores[0].attempts, 0)
  assert.equal(noVacuumResult.json.ok, false)

  // Real in-place vacuum blocked by a real held write transaction retries three times and succeeds after release.
  const retry = setup()
  fullFixture(retry)
  const retryMagic = new MagicHoldsOpenCodeAfterApply(FULL_IDENTITY, retry.opencodeDb)
  try {
    const retryResult = await runCli(["clean", "run", "--data", retry.dataHome, "--json"], retry, {
      ...fullCliOverrides(),
      sqlite: new RetrySqlite(),
      magicContextCleanupStore: retryMagic,
    })
    assert.equal(retryResult.code, 1)
    assert.equal(retryResult.json.phase, "completed")
    assert.equal(retryResult.json.ok, false)
    assert.equal(retryResult.json.vacuum.status, "blocked")
    assert.equal(retryResult.json.vacuum.stores[0].store, "opencode")
    assert.equal(retryResult.json.vacuum.stores[0].status, "blocked")
    assert.equal(retryResult.json.vacuum.stores[0].attempts, 3)
    assert.equal(retryResult.json.vacuum.stores[1].store, "context")
    assert.equal(retryResult.json.vacuum.stores[1].status, "done")
    assert.equal(retryResult.json.vacuum.stores[1].attempts, 1)
  } finally {
    retryMagic.release()
  }

  // Postconditions failure keeps phase completed, reports the failure and exits 1; text lines too.
  const post = setup()
  fullFixture(post)
  const postStore = new OpenCodePostconditionsFail()
  const postJson = await runCli(["clean", "run", "--data", post.dataHome, "--json", "--no-vacuum"], post, {
    ...fullCliOverrides(),
    opencodeCleanupStore: postStore,
  })
  assert.equal(postJson.code, 1)
  assert.equal(postJson.json.phase, "completed")
  assert.equal(postJson.json.ok, false)
  assert.deepEqual(postJson.json.postconditions.failed, ["injected_postcondition"])
  assert.equal(postJson.json.postconditions.ok, false)
  assert.equal(postJson.json.postconditions.opencode_integrity_ok, false)
  assert.equal(postJson.json.error, "Postconditions failed: injected_postcondition")
  assert.equal(postJson.json.vacuum.status, "skipped")
  const postText = await runCli(["clean", "run", "--data", post.dataHome, "--no-vacuum"], post, {
    ...fullCliOverrides(),
    opencodeCleanupStore: postStore,
  })
  assert.equal(postText.code, 1)
  assert.match(postText.text, /^Postconditions failed: injected_postcondition$/m)
  assert.match(postText.text, /^Error: Postconditions failed: injected_postcondition$/m)
  assert.equal(postText.lines.at(-1), "Cleanup completed.")
  assert.deepEqual(ids(post.opencodeDb, "session"), ["at_cutoff", "recent_both", "recent_v1"])
})

test("[UC-CL6] vacuum reports a missing store as blocked with zero attempts and a WAL busy checkpoint retries", async () => {
  // A store that disappears after apply makes in-place vacuum fail with a non-busy error (zero attempts).
  const missing = setup()
  fullFixture(missing)
  const missingRun = await runCli(["clean", "run", "--data", missing.dataHome, "--json"], missing, {
    ...fullCliOverrides(),
    magicContextCleanupStore: new MagicDeletesOpenCodeAfterApply(FULL_IDENTITY, missing.opencodeDb),
  })
  assert.equal(missingRun.code, 1)
  assert.equal(missingRun.json.phase, "completed")
  assert.equal(missingRun.json.ok, false)
  assert.equal(missingRun.json.vacuum.status, "blocked")
  assert.equal(missingRun.json.vacuum.stores[0].store, "opencode")
  assert.equal(missingRun.json.vacuum.stores[0].status, "blocked")
  assert.equal(missingRun.json.vacuum.stores[0].attempts, 0)
  assert.match(missingRun.json.vacuum.stores[0].error, /unable to open database file/)
  assert.equal(existsSync(missing.opencodeDb), false)
  assert.notEqual(missingRun.json.context_result, null)

  // A WAL store held by a write transaction makes the checkpoint report busy and the retry loop throw BusyRetry.
  const wal = setup()
  fullFixture(wal)
  new BunSqliteAdapter().setWal(wal.opencodeDb)
  const keeper = new Database(wal.opencodeDb)
  keeper.query("select 1").get()
  const walMagic = new MagicHoldsOpenCodeAfterApply(FULL_IDENTITY, wal.opencodeDb)
  try {
    const walRun = await runCli(["clean", "run", "--data", wal.dataHome, "--json"], wal, {
      ...fullCliOverrides(),
      sqlite: new RetrySqlite(),
      magicContextCleanupStore: walMagic,
    })
    assert.equal(walRun.code, 1)
    assert.equal(walRun.json.phase, "completed", String(walRun.json.error))
    assert.equal(walRun.json.ok, false)
    assert.equal(walRun.json.vacuum.status, "blocked")
    assert.equal(walRun.json.vacuum.stores[0].store, "opencode")
    assert.equal(walRun.json.vacuum.stores[0].status, "blocked")
    assert.equal(walRun.json.vacuum.stores[0].attempts, 3)
    assert.equal(walRun.json.vacuum.stores[1].store, "context")
    assert.equal(walRun.json.vacuum.stores[1].status, "done")
  } finally {
    walMagic.release()
    keeper.close()
  }
})

test("[UC-CL2/CL4] clean run reports Magic Context postcondition failures as completed with exit 1", async () => {
  const s = setup()
  fullFixture(s)
  const json = await runCli(["clean", "run", "--data", s.dataHome, "--json", "--no-vacuum"], s, {
    ...fullCliOverrides(),
    magicContextCleanupStore: new MagicPostconditionsFail(FULL_IDENTITY),
  })
  assert.equal(json.code, 1)
  assert.equal(json.json.phase, "completed")
  assert.equal(json.json.ok, false)
  assert.equal(json.json.postconditions.project_rows_unchanged, false)
  assert.equal(json.json.postconditions.context_integrity_ok, true)
  assert.deepEqual(json.json.postconditions.failed, ["preserved_rows_changed:memories"])
  assert.equal(json.json.error, "Postconditions failed: preserved_rows_changed:memories")
  assert.deepEqual(ids(s.contextDb, "pending_ops", "session_id"), ["at_cutoff", "recent_both"])
  const text = await runCli(["clean", "run", "--data", s.dataHome, "--no-vacuum"], s, {
    ...fullCliOverrides(),
    magicContextCleanupStore: new MagicPostconditionsFail(FULL_IDENTITY),
  })
  assert.equal(text.code, 1)
  assert.match(text.text, /^Postconditions failed: preserved_rows_changed:memories$/m)
  assert.match(text.text, /^Error: Postconditions failed: preserved_rows_changed:memories$/m)
  assert.equal(text.lines.at(-1), "Cleanup completed.")
})

test("[UC-CL2/CL4] clean run fails cleanly on space, backup collision, snapshot, apply, lock and missing-context errors", async () => {
  // Space guard refuses before creating a backup.
  const space = setup()
  fullFixture(space)
  const spaceResult = await runCli(["clean", "run", "--data", space.dataHome, "--json"], space, {
    ...fullCliOverrides(),
    space: new DemandingSpacePolicy(),
  })
  assert.equal(spaceResult.code, 1)
  assert.equal(spaceResult.json.phase, "failed")
  assert.equal(spaceResult.json.ok, false)
  assert.match(spaceResult.json.error, /not enough free disk space/)
  assert.equal(spaceResult.json.backup_dir, null)
  assert.equal(spaceResult.json.snapshot, null)
  assert.equal(existsSync(cleanBackupDir(space.dataHome, "2026-12-21-10-00-01")), false)
  assert.equal(existsSync(`${space.opencodeDb}.session-manager.lock`), false)

  // Backup collision: a second run pinned to the first run's stamp refuses to overwrite.
  const collision = setup()
  makeOpenCode(collision, { sessions: [{ id: "old", timeUpdated: OLD }, { id: "keep", timeUpdated: RECENT }] })
  const first = await runCli(["clean", "run", "--data", collision.dataHome, "--json", "--no-vacuum"], collision, fullCliOverrides())
  assert.equal(first.code, 0)
  const pinned = cleanBackupDir(collision.dataHome, "2026-12-21-10-00-01")
  collision.runtime.pinnedStamp = "2026-12-21-10-00-01"
  const collisionResult = await runCli(["clean", "run", "--data", collision.dataHome, "--json", "--no-vacuum"], collision, fullCliOverrides())
  assert.equal(collisionResult.code, 1)
  assert.equal(collisionResult.json.phase, "failed")
  assert.equal(collisionResult.json.error, `refusing to overwrite existing ${pinned}`)
  assert.equal(collisionResult.json.backup_dir, null)
  assert.equal(collisionResult.json.snapshot, null)
  assert.equal(readdirSync(pinned).includes(CLEAN_OPENCODE_SNAPSHOT), true)

  // Snapshot copy failure retains the backup directory and writes no partial report; a bad snapshot integrity too.
  const snapshot = setup()
  fullFixture(snapshot)
  const snapshotBeforeOpen = fileSha(snapshot.opencodeDb)
  const snapshotBeforeContext = fileSha(snapshot.contextDb)
  const snapshotThrow = await runCli(["clean", "run", "--data", snapshot.dataHome, "--json"], snapshot, {
    ...fullCliOverrides(),
    sqlite: new SnapshotThrowSqlite(),
  })
  assert.equal(snapshotThrow.code, 1)
  assert.equal(snapshotThrow.json.phase, "failed")
  assert.equal(snapshotThrow.json.error, "disk full during snapshot")
  assert.equal(snapshotThrow.json.snapshot, null)
  assert.equal(snapshotThrow.json.backup_dir, cleanBackupDir(snapshot.dataHome, "2026-12-21-10-00-01"))
  assert.equal(existsSync(snapshotThrow.json.backup_dir), true)
  assert.equal(fileSha(snapshot.opencodeDb), snapshotBeforeOpen)
  assert.equal(fileSha(snapshot.contextDb), snapshotBeforeContext)
  assert.equal(existsSync(`${snapshot.opencodeDb}.session-manager.lock`), false)

  const badIntegrity = await runCli(["clean", "run", "--data", snapshot.dataHome, "--json"], snapshot, {
    ...fullCliOverrides(),
    sqlite: new SnapshotBadIntegritySqlite(),
  })
  assert.equal(badIntegrity.code, 1)
  assert.equal(badIntegrity.json.phase, "failed")
  assert.equal(
    badIntegrity.json.error,
    `${join(cleanBackupDir(snapshot.dataHome, "2026-12-21-10-00-02"), CLEAN_OPENCODE_SNAPSHOT)} failed cleanup verification (snapshot_integrity); the store was left unchanged`,
  )
  assert.equal(badIntegrity.json.snapshot, null)
  assert.equal(fileSha(snapshot.opencodeDb), snapshotBeforeOpen)
  assert.equal(fileSha(snapshot.contextDb), snapshotBeforeContext)

  // OpenCode apply failure: failed with the snapshot kept and Magic Context untouched.
  const openApply = setup()
  fullFixture(openApply)
  const contextBeforeOpenApply = fileSha(openApply.contextDb)
  const openApplyResult = await runCli(["clean", "run", "--data", openApply.dataHome, "--json", "--no-vacuum"], openApply, {
    ...fullCliOverrides(),
    opencodeCleanupStore: new OpenCodeApplyThrows(),
  })
  assert.equal(openApplyResult.code, 1)
  assert.equal(openApplyResult.json.phase, "failed")
  assert.equal(openApplyResult.json.error, "opencode transaction failed")
  assert.equal(openApplyResult.json.opencode_result, null)
  assert.equal(openApplyResult.json.context_result, null)
  assert.notEqual(openApplyResult.json.snapshot, null)
  assert.equal(openApplyResult.json.snapshot.files.length, 2)
  assert.equal(fileSha(openApply.contextDb), contextBeforeOpenApply)
  assert.equal(existsSync(`${openApply.opencodeDb}.session-manager.lock`), false)

  // Magic Context apply wrapper failure after OpenCode commits: partial outcome, exit 1.
  const contextThrow = setup()
  fullFixture(contextThrow)
  const contextThrowBefore = fileSha(contextThrow.contextDb)
  const contextThrowResult = await runCli(["clean", "run", "--data", contextThrow.dataHome, "--json", "--no-vacuum"], contextThrow, {
    ...fullCliOverrides(),
    magicContextCleanupStore: new MagicApplyThrows(FULL_IDENTITY),
  })
  assert.equal(contextThrowResult.code, 1)
  assert.equal(contextThrowResult.json.phase, "partial")
  assert.equal(contextThrowResult.json.ok, false)
  assert.equal(contextThrowResult.json.error, "context transaction failed")
  assert.notEqual(contextThrowResult.json.opencode_result, null)
  assert.equal(contextThrowResult.json.context_result, null)
  assert.deepEqual(contextThrowResult.json.postconditions.failed, ["context_cleanup_failed"])
  assert.equal(contextThrowResult.json.postconditions.ok, false)
  assert.equal(contextThrowResult.json.postconditions.opencode_integrity_ok, true)
  assert.equal(contextThrowResult.json.vacuum, null)
  assert.equal(existsSync(join(contextThrowResult.json.backup_dir, CLEAN_CONTEXT_SNAPSHOT)), true)
  assert.equal(fileSha(contextThrow.contextDb), contextThrowBefore)
  assert.deepEqual(ids(contextThrow.opencodeDb, "session"), ["at_cutoff", "recent_both", "recent_v1"])
  const contextThrowText = await runCli(["clean", "run", "--data", contextThrow.dataHome, "--no-vacuum"], contextThrow, {
    ...fullCliOverrides(),
    magicContextCleanupStore: new MagicApplyThrows(FULL_IDENTITY),
  })
  assert.equal(contextThrowText.code, 1)
  assert.equal(contextThrowText.lines.at(-1), "Cleanup partial.")

  // The real Magic Context adapter refuses when its store disappears mid-run after OpenCode committed.
  const vanished = setup()
  fullFixture(vanished)
  const vanishedResult = await runCli(["clean", "run", "--data", vanished.dataHome, "--json", "--no-vacuum"], vanished, {
    ...fullCliOverrides(),
    magicContextCleanupStore: new MagicDeletesStoreBeforeApply(FULL_IDENTITY),
  })
  assert.equal(vanishedResult.code, 1)
  assert.equal(vanishedResult.json.phase, "partial")
  assert.match(vanishedResult.json.error, /Magic Context store not found at/)
  assert.equal(vanishedResult.json.context_result, null)
  assert.deepEqual(ids(vanished.opencodeDb, "session"), ["at_cutoff", "recent_both", "recent_v1"])

  // A held lock on OpenCode refuses the run before snapshots and writes nothing.
  const locked = setup()
  makeOpenCode(locked, { sessions: [{ id: "old", timeUpdated: OLD }, { id: "keep", timeUpdated: RECENT }] })
  const openBefore = fileSha(locked.opencodeDb)
  const lockFile = `${locked.opencodeDb}.session-manager.lock`
  writeFileSync(lockFile, `${JSON.stringify({ pid: process.pid, command: "clean", since: "2026-01-01T00:00:00.000Z" })}\n`)
  const lockedResult = await runCli(["clean", "run", "--data", locked.dataHome, "--json", "--no-vacuum"], locked, fullCliOverrides())
  assert.equal(lockedResult.code, 1)
  assert.equal(lockedResult.json.phase, "failed")
  assert.equal(lockedResult.json.ok, false)
  assert.match(lockedResult.json.error, /being written by another opencode-session-manager/)
  assert.equal(lockedResult.json.backup_dir, null)
  assert.equal(lockedResult.json.snapshot, null)
  assert.equal(fileSha(locked.opencodeDb), openBefore)
  assert.equal(existsSync(lockFile), true)
  rmSync(lockFile, { force: true })
})

test("[UC-CL2] clean run with a missing OpenCode store fails without writing", async () => {
  const s = setup()
  const json = await runCli(["clean", "run", "--data", s.dataHome, "--json"], s, fullCliOverrides())
  assert.equal(json.code, 1)
  assert.equal(json.json.phase, "failed")
  assert.equal(json.json.ok, false)
  assert.equal(json.json.error, `OpenCode store not found: ${s.opencodeDb}`)
  assert.equal(json.json.backup_dir, null)
  assert.equal(json.json.snapshot, null)
  assert.equal(json.json.opencode_result, null)
  assert.deepEqual(readdirSync(s.dataHome), [])
  const text = await runCli(["clean", "run", "--data", s.dataHome], s, fullCliOverrides())
  assert.equal(text.code, 1)
  assert.match(text.text, /^Error: OpenCode store not found:/m)
  assert.equal(text.lines.at(-1), "Cleanup failed.")
  assert.deepEqual(readdirSync(s.dataHome), [])
})

test("[UC-CL4/CL6] clean run with an expired session still present in OpenCode during Magic Context apply succeeds", async () => {
  const s = setup()
  fullFixture(s)
  const result = await runCli(["clean", "run", "--data", s.dataHome, "--json", "--no-vacuum"], s, {
    ...fullCliOverrides(),
    magicContextCleanupStore: new MagicSeesExpiredOpenCode(FULL_IDENTITY, s.opencodeDb),
  })
  assert.equal(result.code, 0)
  assert.equal(result.json.phase, "completed")
  assert.equal(result.json.ok, true)
  assert.equal(result.json.context_result.deleted.pending_ops >= 1, true)
  assert.equal(rows(s.contextDb, "pending_ops").some((row) => row["session_id"] === "old_v2"), false)
  assert.equal(result.json.postconditions.expired_sessions_remaining, 0)
  assert.equal(result.json.postconditions.ok, true)
})

// ---------------------------------------------------------------- rollback

test("[UC-CL7] clean rollback restores paired snapshots, clears stale locks and prints text and JSON", async () => {
  const paired = setup()
  fullFixture(paired)
  const originalOpenSessions = rows(paired.opencodeDb, "session")
  const originalContextPending = rows(paired.contextDb, "pending_ops")
  const run = await runCli(["clean", "run", "--data", paired.dataHome, "--json", "--no-vacuum"], paired, fullCliOverrides())
  assert.equal(run.code, 0)
  const backupDir = run.json.backup_dir
  assert.notDeepEqual(rows(paired.opencodeDb, "session"), originalOpenSessions)
  assert.notDeepEqual(rows(paired.contextDb, "pending_ops"), originalContextPending)
  const staleLock = `${paired.opencodeDb}.session-manager.lock`
  writeFileSync(staleLock, `${JSON.stringify({ pid: 2147483647, command: "clean", since: "2026-01-01T00:00:00.000Z" })}\n`)

  paired.runtime.pinnedStamp = "2026-12-21-10-00-09"
  const text = await runCli(["clean", "rollback", backupDir, "--data", paired.dataHome], paired, fullCliOverrides())
  assert.equal(text.code, 0)
  assert.equal(text.errors.length, 0)
  assert.equal(text.lines[0], `Clean rollback: ${backupDir} (data home ${paired.dataHome})`)
  assert.equal(text.lines[1], `  restored opencode: ${CLEAN_OPENCODE_SNAPSHOT} -> ${paired.opencodeDb}`)
  assert.equal(text.lines[2], `  restored context: ${CLEAN_CONTEXT_SNAPSHOT} -> ${paired.contextDb}`)
  assert.equal(text.lines[3], `  parked: ${join(backupDir, "rolled-back-2026-12-21-10-00-09")}`)
  assert.equal(
    text.lines[4],
    `  cleared stale lock ${staleLock} (pid 2147483647, clean, since 2026-01-01T00:00:00.000Z)`,
  )
  assert.equal(text.lines[5], "Rollback complete.")
  assert.equal(text.lines.length, 6)
  assert.deepEqual(rows(paired.opencodeDb, "session"), originalOpenSessions)
  assert.deepEqual(rows(paired.contextDb, "pending_ops"), originalContextPending)
  assert.deepEqual(ids(paired.opencodeDb, "session"), ["at_cutoff", "old_both", "old_v1", "recent_both", "recent_v1"])
  assert.deepEqual(ids(paired.contextDb, "pending_ops", "session_id"), ["at_cutoff", "old_both", "old_v2", "orphan_s", "recent_both"])
  assert.equal(existsSync(join(backupDir, CLEAN_OPENCODE_SNAPSHOT)), false)
  assert.equal(existsSync(join(backupDir, CLEAN_CONTEXT_SNAPSHOT)), false)
  assert.equal(readdirSync(backupDir).some((name) => name.startsWith("rolled-back-")), true)
  assert.equal(existsSync(staleLock), false)
  assert.equal(existsSync(`${paired.contextDb}.session-manager.lock`), false)

  // JSON rollback of a fresh paired run reports the outcome object.
  const jsonCase = setup()
  fullFixture(jsonCase)
  const jsonRun = await runCli(["clean", "run", "--data", jsonCase.dataHome, "--json", "--no-vacuum"], jsonCase, fullCliOverrides())
  assert.equal(jsonRun.code, 0)
  const jsonBackup = jsonRun.json.backup_dir
  jsonCase.runtime.pinnedStamp = "2026-12-21-10-00-09"
  const jsonRollback = await runCli(["clean", "rollback", jsonBackup, "--data", jsonCase.dataHome, "--json"], jsonCase, fullCliOverrides())
  assert.equal(jsonRollback.code, 0)
  assert.equal(jsonRollback.json.ok, true)
  assert.equal(jsonRollback.json.error, null)
  assert.equal(jsonRollback.json.backup_dir, jsonBackup)
  assert.equal(jsonRollback.json.data_home, jsonCase.dataHome)
  assert.deepEqual(jsonRollback.json.restored, [
    { store: "opencode", snapshot: CLEAN_OPENCODE_SNAPSHOT, db_path: jsonCase.opencodeDb },
    { store: "context", snapshot: CLEAN_CONTEXT_SNAPSHOT, db_path: jsonCase.contextDb },
  ])
  assert.deepEqual(jsonRollback.json.parked, [join(jsonBackup, "rolled-back-2026-12-21-10-00-09")])
  assert.deepEqual(jsonRollback.json.stale_locks_cleared, [])

  // OpenCode-only profile: rollback restores only OpenCode.
  const openOnly = setup()
  makeOpenCode(openOnly, { sessions: [{ id: "old", timeUpdated: OLD }, { id: "keep", timeUpdated: RECENT }] })
  const openRun = await runCli(["clean", "run", "--data", openOnly.dataHome, "--json", "--no-vacuum"], openOnly, fullCliOverrides())
  assert.equal(openRun.code, 0)
  const openRollback = await runCli(
    ["clean", "rollback", openRun.json.backup_dir, "--data", openOnly.dataHome, "--json"],
    openOnly,
    fullCliOverrides(),
  )
  assert.equal(openRollback.code, 0)
  assert.deepEqual(openRollback.json.restored, [
    { store: "opencode", snapshot: CLEAN_OPENCODE_SNAPSHOT, db_path: openOnly.opencodeDb },
  ])
  assert.deepEqual(ids(openOnly.opencodeDb, "session_v2"), ["keep", "old"])
})

test("[UC-CL7] clean rollback refuses running OpenCode, held stores, missing snapshots and adapter errors without overwriting", async () => {
  const s = setup()
  fullFixture(s)
  const run = await runCli(["clean", "run", "--data", s.dataHome, "--json", "--no-vacuum"], s, fullCliOverrides())
  assert.equal(run.code, 0)
  const backupDir = run.json.backup_dir
  const cleanedOpen = fileSha(s.opencodeDb)
  const cleanedContext = fileSha(s.contextDb)

  const running = new FakeProcessList()
  running.running = [{ image: "OpenCode", pid: 55 }]
  const runningResult = await runCli(["clean", "rollback", backupDir, "--data", s.dataHome, "--json"], s, {
    ...fullCliOverrides(),
    processes: running,
  })
  assert.equal(runningResult.code, 1)
  assert.equal(runningResult.json.ok, false)
  assert.match(runningResult.json.error, /OpenCode is running \(PIDs 55\)/)
  assert.deepEqual(runningResult.json.restored, [])
  assert.deepEqual(runningResult.json.parked, [])
  assert.deepEqual(runningResult.json.stale_locks_cleared, [])
  assert.equal(fileSha(s.opencodeDb), cleanedOpen)
  assert.equal(fileSha(s.contextDb), cleanedContext)
  assert.equal(existsSync(join(backupDir, CLEAN_OPENCODE_SNAPSHOT)), true)
  assert.equal(existsSync(join(backupDir, CLEAN_CONTEXT_SNAPSHOT)), true)

  const holders = new FakeHolders()
  holders.holder = "holder-pid-77"
  const held = await runCli(["clean", "rollback", backupDir, "--data", s.dataHome, "--json"], s, {
    ...fullCliOverrides(),
    holders,
  })
  assert.equal(held.code, 1)
  assert.equal(held.json.ok, false)
  assert.match(held.json.error, /held open by another process \(holder-pid-77\)/)
  assert.deepEqual(held.json.restored, [])
  assert.equal(fileSha(s.opencodeDb), cleanedOpen)
  assert.equal(fileSha(s.contextDb), cleanedContext)

  // A lower-level adapter exception becomes a refusal outcome too.
  const throwingHolders = {
    heldBy(): string | null {
      throw new Error("lsof failed")
    },
  }
  const thrown = await runCli(["clean", "rollback", backupDir, "--data", s.dataHome, "--json"], s, {
    ...fullCliOverrides(),
    holders: throwingHolders,
  })
  assert.equal(thrown.code, 1)
  assert.equal(thrown.json.ok, false)
  assert.equal(thrown.json.error, "lsof failed")
  assert.deepEqual(thrown.json.restored, [])
  assert.equal(fileSha(s.opencodeDb), cleanedOpen)

  // Missing context snapshot while a live context exists refuses before restoring OpenCode.
  unlinkSync(join(backupDir, CLEAN_CONTEXT_SNAPSHOT))
  const missingContext = await runCli(["clean", "rollback", backupDir, "--data", s.dataHome, "--json"], s, fullCliOverrides())
  assert.equal(missingContext.code, 1)
  assert.equal(missingContext.json.ok, false)
  assert.equal(missingContext.json.error, `Backup is missing ${CLEAN_CONTEXT_SNAPSHOT}: ${join(backupDir, CLEAN_CONTEXT_SNAPSHOT)}`)
  assert.deepEqual(missingContext.json.restored, [])
  assert.equal(fileSha(s.opencodeDb), cleanedOpen)
  assert.equal(fileSha(s.contextDb), cleanedContext)
  assert.equal(existsSync(join(backupDir, CLEAN_OPENCODE_SNAPSHOT)), true)

  // Missing OpenCode snapshot is reported first, including in text mode.
  const emptyBackup = join(s.root, "empty-backup")
  mkdirSync(emptyBackup, { recursive: true })
  const missingOpen = await runCli(["clean", "rollback", emptyBackup, "--data", s.dataHome], s, fullCliOverrides())
  assert.equal(missingOpen.code, 1)
  assert.equal(missingOpen.lines[0], `Clean rollback: ${emptyBackup} (data home ${s.dataHome})`)
  assert.equal(missingOpen.lines.at(-1), `Rollback failed: Backup is missing ${CLEAN_OPENCODE_SNAPSHOT}: ${join(emptyBackup, CLEAN_OPENCODE_SNAPSHOT)}`)
})

// ---------------------------------------------------------------- verify legacy rule and minimal subset stores

test("[UC-CL8] verify reads zero legacy messages on a store lacking the message table, and works after cleanup", async () => {
  const s = setup()
  mkdirSync(join(s.dataHome, "opencode"), { recursive: true })
  {
    const db = new Database(s.opencodeDb)
    db.exec(
      "create table session (id text primary key, project_id text, parent_id text, directory text, title text, time_created integer, time_updated integer);" +
        "create table session_v2 (id text primary key, project_id text, parent_id text, fork_session_id text, directory text, title text, time_created integer, time_updated integer);" +
        "create table session_message (id text primary key, session_id text, seq integer, time_created integer, time_updated integer, type text, data text);",
    )
    db.query("insert into session values ('legacy_keep', 'global', null, ?, 'Legacy', 1, ?)").run(join(s.root, "gone"), RECENT)
    db.query("insert into session_v2 values ('keep_v2', 'global', null, null, ?, 'Keep', 1, ?)").run(join(s.root, "gone"), RECENT)
    db.query("insert into session_message values ('m2', 'keep_v2', 1, 1, 1, 'user', '{}')").run()
    db.close()
  }
  const verified = await runCli(["verify", "--data", s.dataHome, "--json"], s, fullCliOverrides())
  assert.equal(verified.code, 0)
  assert.equal(verified.json.ok, true)
  const sessions = verified.json.sessions as { id: string; messages: number }[]
  assert.deepEqual(
    sessions.map((session) => [session.id, session.messages]).sort(),
    [["keep_v2", 1], ["legacy_keep", 0]],
  )
})

test("minimal v1-only and v2-only OpenCode stores and a context store without FTS map run through the CLI", async () => {
  // v2-only store: no legacy session/message tables.
  const v2 = setup()
  mkdirSync(join(v2.dataHome, "opencode"), { recursive: true })
  {
    const db = new Database(v2.opencodeDb)
    db.exec("create table session_v2 (id text primary key, time_updated integer, parent_id text, fork_session_id text);")
    db.query("insert into session_v2 values ('old', ?, null, null)").run(OLD)
    db.query("insert into session_v2 values ('keep', ?, 'missing_parent', 'missing_fork')").run(RECENT)
    db.close()
  }
  makeContext(v2, {
    sessions: [
      { id: "old", messages: ["old-m"], projectPath: "dir:old" },
      { id: "keep", messages: ["keep-m"], projectPath: "dir:keep" },
    ],
  })
  const v2Plan = await runCli(["clean", "plan", "--data", v2.dataHome, "--json"], v2, fullCliOverrides())
  assert.equal(v2Plan.code, 0)
  assert.equal(v2Plan.json.opencode.sessions_v1, 0)
  assert.equal(v2Plan.json.opencode.sessions_v2, 2)
  assert.equal(v2Plan.json.opencode.expired_sessions, 1)
  assert.equal(v2Plan.json.opencode.dangling_parent_ids, 1)
  assert.equal(v2Plan.json.opencode.dangling_fork_ids, 1)
  assert.equal(v2Plan.json.context.expired_sessions, 1)
  assert.equal(v2Plan.json.context.orphan_sessions, 0)
  const v2Run = await runCli(["clean", "run", "--data", v2.dataHome, "--json", "--no-vacuum"], v2, fullCliOverrides())
  assert.equal(v2Run.code, 0)
  assert.deepEqual(v2Run.json.opencode_result.deleted, { session_v2: 1 })
  assert.deepEqual(v2Run.json.opencode_result.repaired, { "session_v2.parent_id": 1, "session_v2.fork_session_id": 1 })
  assert.deepEqual(ids(v2.opencodeDb, "session_v2"), ["keep"])
  assert.deepEqual(ids(v2.contextDb, "session_projects", "session_id"), ["keep"])

  // v1-only store: no session_v2 tables.
  const v1 = setup()
  mkdirSync(join(v1.dataHome, "opencode"), { recursive: true })
  {
    const db = new Database(v1.opencodeDb)
    db.exec("create table session (id text primary key, time_updated integer, parent_id text);")
    db.query("insert into session values ('old', ?, null)").run(OLD)
    db.query("insert into session values ('keep', ?, 'missing_parent')").run(RECENT)
    db.close()
  }
  makeContext(v1, {
    sessions: [
      { id: "old", messages: ["old-m"], projectPath: "dir:old" },
      { id: "keep", messages: ["keep-m"], projectPath: "dir:keep" },
    ],
  })
  const v1Plan = await runCli(["clean", "plan", "--data", v1.dataHome, "--json"], v1, fullCliOverrides())
  assert.equal(v1Plan.code, 0)
  assert.equal(v1Plan.json.opencode.sessions_v1, 2)
  assert.equal(v1Plan.json.opencode.sessions_v2, 0)
  assert.equal(v1Plan.json.opencode.expired_sessions, 1)
  assert.equal(v1Plan.json.opencode.dangling_parent_ids, 1)
  assert.equal(v1Plan.json.context.expired_sessions, 1)
  assert.equal(v1Plan.json.context.orphan_sessions, 0)
  const v1Run = await runCli(["clean", "run", "--data", v1.dataHome, "--json", "--no-vacuum"], v1, fullCliOverrides())
  assert.equal(v1Run.code, 0)
  assert.deepEqual(v1Run.json.opencode_result.deleted, { session: 1 })
  assert.deepEqual(v1Run.json.opencode_result.repaired, { "session.parent_id": 1 })
  assert.deepEqual(ids(v1.opencodeDb, "session"), ["keep"])

  // Magic Context store without message_fts_rowid_map still deletes FTS rows for target sessions.
  const noMap = setup()
  makeOpenCode(noMap, {
    sessions: [{ id: "old", timeUpdated: OLD }, { id: "keep", timeUpdated: RECENT, directory: "/keep" }],
    sessionMessages: [{ id: "keep-live", sessionId: "keep" }],
  })
  makeContext(noMap, {
    sessions: [
      { id: "old", messages: ["old-m"] },
      { id: "keep", messages: ["keep-live"], projectPath: "dir:keep" },
    ],
    fts: [
      { rowid: 5, sessionId: "old", messageId: "old-m" },
      { rowid: 6, sessionId: "keep", messageId: "keep-live" },
    ],
    without: ["message_fts_rowid_map"],
  })
  const noMapRun = await runCli(["clean", "run", "--data", noMap.dataHome, "--json", "--no-vacuum"], noMap, fullCliOverrides())
  assert.equal(noMapRun.code, 0)
  assert.equal(noMapRun.json.phase, "completed")
  assert.equal(noMapRun.json.context_result.deleted.message_history_fts, 1)
  assert.equal(noMapRun.json.context_result.deleted.message_fts_rowid_map, undefined)
  assert.deepEqual(ftsRowids(noMap.contextDb), [6])
})
