import { afterEach, test } from "bun:test"
import assert from "node:assert/strict"
import { existsSync, mkdirSync, readdirSync, statSync } from "node:fs"
import { dirname, join } from "node:path"
import { Database } from "bun:sqlite"
import { DatabaseBusyError } from "@session-manager/domain/errors/DatabaseBusyError"
import type { Fingerprint, IntegrityReport, JournalMode, PageStats } from "@session-manager/domain/model/Database"
import {
  CLEAN_CONTEXT_SNAPSHOT,
  CLEAN_OPENCODE_SNAPSHOT,
  cleanBackupDir,
  cutoffMs,
} from "@session-manager/domain/model/Cleanup"
import type { MagicContextIdentityPort } from "@session-manager/domain/ports/outbound/MagicContextIdentityPort"
import type { SqlitePort, VacuumInPlaceResult } from "@session-manager/domain/ports/outbound/SqlitePort"
import type { CliEnvironment } from "@session-manager/infrastructure/adapters/inbound/cli/CompactCliAdapter"
import { BunSqliteAdapter } from "@session-manager/infrastructure/adapters/outbound/sqlite/BunSqliteAdapter"
import { buildContainer, type ContainerOverrides } from "@session-manager/main/cli-container"
import { snapshotDatabase } from "@test/live/maintenance/snapshot"
import { captureConsole, captureConsoleError } from "@test/support/maintenance/console"
import { fileSha } from "@test/support/maintenance/database"
import { FakeHolders } from "@test/support/maintenance/fakes/holders"
import { FakeProcessList } from "@test/support/maintenance/fakes/processes"
import { FakeRuntime } from "@test/support/maintenance/fakes/runtime"
import { removeTemporary, temporaryWorkspace } from "@test/support/maintenance/temporary"
import {
  cleanupProfilePaths,
  makeCleanupMagicContextStore,
  makeCleanupOpenCodeStore,
} from "@test/support/sessions/cleanup-stores"

const NOW = 1_800_000_000_000
const CUTOFF = cutoffMs(NOW, 30)
const OLD = CUTOFF - 1
const RECENT = CUTOFF + 1

const workspaces: string[] = []
const keepers: Database[] = []

afterEach(() => {
  for (const db of keepers.splice(0)) {
    try {
      db.close()
    } catch {
      // already closed by the test
    }
  }
  for (const dir of workspaces.splice(0)) removeTemporary(dir)
})

function workspace(): string {
  const dir = temporaryWorkspace("oc-cleanup-live-")
  workspaces.push(dir)
  return dir
}

/** Fixed clock with deterministic, incrementing backup stamps. */
class LiveRuntime extends FakeRuntime {
  public clock = NOW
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
  readonly runtime: LiveRuntime
  readonly env: CliEnvironment
  readonly opencodeDb: string
  readonly contextDb: string
}

function setup(): Setup {
  const root = workspace()
  const dataHome = join(root, "data")
  mkdirSync(dataHome, { recursive: true })
  const paths = cleanupProfilePaths(dataHome)
  const runtime = new LiveRuntime(root)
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

async function runCli(argv: readonly string[], s: Setup, overrides: ContainerOverrides = {}): Promise<CliResult> {
  const out = captureConsole()
  const errors = captureConsoleError()
  try {
    const cli = await buildContainer(s.env, {
      processes: new FakeProcessList(),
      holders: new FakeHolders(),
      magicContextIdentity: FULL_IDENTITY,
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

function encodeValue(value: unknown): unknown {
  if (value instanceof Uint8Array) return `hex:${Buffer.from(value).toString("hex")}`
  if (typeof value === "bigint") return `${value}n`
  return value
}

/** Schema and every row of every table, independent of page layout and WAL contents. */
function logicalDump(file: string): { readonly schema: readonly string[]; readonly tables: Record<string, readonly string[]> } {
  const db = new Database(file)
  try {
    const schema = (db.query("select type, name, tbl_name, sql from sqlite_master order by type, name").all() as Record<string, unknown>[]).map(
      (row) => JSON.stringify(Object.entries(row).map(([key, value]) => [key, encodeValue(value)])),
    )
    const tables = db.query("select name from sqlite_master where type = 'table' and name not like 'sqlite_%' order by name").all() as {
      name: string
    }[]
    const dump: Record<string, readonly string[]> = {}
    for (const table of tables) {
      const name = table.name.replaceAll('"', '""')
      const rows = db.query(`select * from "${name}"`).all() as Record<string, unknown>[]
      dump[table.name] = rows
        .map((row) =>
          JSON.stringify(
            Object.entries(row)
              .map(([key, value]) => [key, encodeValue(value)] as const)
              .sort((left, right) => left[0].localeCompare(right[0])),
          ),
        )
        .sort()
    }
    return { schema, tables: dump }
  } finally {
    db.close()
  }
}

function ids(file: string, table: string, column = "id"): string[] {
  const db = new Database(file)
  try {
    return (db.query(`select "${column}" as value from "${table}"`).all() as { value: unknown }[])
      .map((row) => String(row.value))
      .sort()
  } finally {
    db.close()
  }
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

/**
 * Switches the store to WAL and leaves a real connection open with uncheckpointed WAL frames, so
 * the -wal and -shm sidecars stay on disk while the run explores the store.
 */
function openWalKeeper(file: string, inflate: (path: string) => void): Database {
  inflate(file)
  const db = new Database(file)
  db.exec("pragma journal_mode = wal")
  db.exec("create table if not exists _wal_probe(x); insert into _wal_probe values (1); drop table _wal_probe;")
  const mode = db.query("pragma journal_mode").get() as { journal_mode: string }
  assert.equal(mode.journal_mode, "wal")
  assert.equal(existsSync(`${file}-wal`), true, `${file}-wal is present`)
  assert.equal(existsSync(`${file}-shm`), true, `${file}-shm is present`)
  keepers.push(db)
  return db
}

function closeKeeper(db: Database): void {
  const index = keepers.indexOf(db)
  if (index >= 0) keepers.splice(index, 1)
  db.close()
}

function fullFixture(s: Setup): void {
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

/** The real adapter with short bounded waits, so a blocked vacuum reports promptly. */
class ShortVacuumSqlite implements SqlitePort {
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
    return this.real.vacuumInPlace(dbPath, { busyTimeoutMs: 50, maxAttempts: 2, retryWaitMs: 20 })
  }
}

test("[UC-CL1/CL6] a real WAL store plans read-only, cleans and vacuums online, and stays sound", async () => {
  const s = setup()
  fullFixture(s)
  openWalKeeper(s.opencodeDb, inflateOpenCode)
  openWalKeeper(s.contextDb, inflateContext)
  const adapter = new BunSqliteAdapter()
  assert.equal(adapter.journalMode(s.opencodeDb), "wal")
  assert.equal(adapter.journalMode(s.contextDb), "wal")

  // clean plan: real WAL stores, counts reported, no bytes, backup, sidecar or lock written.
  const beforeDumpOpen = logicalDump(s.opencodeDb)
  const beforeDumpContext = logicalDump(s.contextDb)
  const beforeOpenSha = fileSha(s.opencodeDb)
  const beforeContextSha = fileSha(s.contextDb)
  const beforeHome = readdirSync(s.dataHome).sort()
  const beforeOpenDir = readdirSync(dirname(s.opencodeDb)).sort()
  const beforeContextDir = readdirSync(dirname(s.contextDb)).sort()
  const plan = await runCli(["clean", "plan", "--data", s.dataHome, "--json"], s)
  assert.equal(plan.code, 0, plan.text)
  assert.equal(plan.json.phase, "plan")
  assert.equal(plan.json.dry_run, true)
  assert.equal(plan.json.ok, true)
  assert.equal(plan.json.opencode.expired_sessions, 3)
  assert.equal(plan.json.opencode.orphan_messages, 2)
  assert.equal(plan.json.opencode.orphan_parts, 2)
  assert.equal(plan.json.context.orphan_sessions, 1)
  assert.equal(plan.json.context.memory_sources_cleared, 2)
  assert.equal(plan.json.context.session_projects_repaired, 1)
  assert.equal(plan.json.backup_dir, null)
  assert.equal(plan.json.snapshot, null)
  assert.equal(fileSha(s.opencodeDb), beforeOpenSha)
  assert.equal(fileSha(s.contextDb), beforeContextSha)
  assert.deepEqual(logicalDump(s.opencodeDb), beforeDumpOpen)
  assert.deepEqual(logicalDump(s.contextDb), beforeDumpContext)
  assert.deepEqual(readdirSync(s.dataHome).sort(), beforeHome)
  assert.deepEqual(readdirSync(dirname(s.opencodeDb)).sort(), beforeOpenDir)
  assert.deepEqual(readdirSync(dirname(s.contextDb)).sort(), beforeContextDir)
  assert.equal(readdirSync(s.dataHome).some((name) => name.startsWith("clean-backup-")), false)
  assert.equal(existsSync(`${s.opencodeDb}.session-manager.lock`), false)
  assert.equal(existsSync(`${s.contextDb}.session-manager.lock`), false)
  assert.equal(adapter.journalMode(s.opencodeDb), "wal")
  assert.equal(adapter.journalMode(s.contextDb), "wal")
  assert.equal(existsSync(`${s.opencodeDb}-wal`), true, "opencode WAL sidecar is still real")
  assert.equal(existsSync(`${s.contextDb}-wal`), true, "context WAL sidecar is still real")

  // clean run: commits cleanup, snapshots first, compacts both real WAL stores online.
  const run = await runCli(["clean", "run", "--data", s.dataHome, "--json"], s)
  assert.equal(run.code, 0, run.text)
  assert.equal(run.json.phase, "completed")
  assert.equal(run.json.ok, true)
  assert.equal(run.json.error, null)
  const backupDir = cleanBackupDir(s.dataHome, "2026-12-21-10-00-01")
  assert.equal(run.json.backup_dir, backupDir)
  assert.equal(existsSync(join(backupDir, CLEAN_OPENCODE_SNAPSHOT)), true)
  assert.equal(existsSync(join(backupDir, CLEAN_CONTEXT_SNAPSHOT)), true)
  assert.equal(adapter.integrity(join(backupDir, CLEAN_OPENCODE_SNAPSHOT)).integrity_ok, true)
  assert.equal(adapter.integrity(join(backupDir, CLEAN_CONTEXT_SNAPSHOT)).integrity_ok, true)
  assert.equal(run.json.postconditions.ok, true)
  assert.deepEqual(run.json.postconditions.failed, [])
  assert.equal(run.json.postconditions.opencode_integrity_ok, true)
  assert.equal(run.json.postconditions.opencode_foreign_keys_ok, true)
  assert.equal(run.json.postconditions.context_integrity_ok, true)
  assert.equal(run.json.postconditions.context_foreign_keys_ok, true)
  assert.equal(run.json.postconditions.expired_sessions_remaining, 0)
  assert.equal(run.json.postconditions.orphan_rows_remaining, 0)
  assert.equal(run.json.postconditions.project_rows_unchanged, true)

  assert.deepEqual(ids(s.opencodeDb, "session"), ["at_cutoff", "recent_both", "recent_v1"])
  assert.deepEqual(ids(s.opencodeDb, "session_v2"), ["at_cutoff", "dangling", "recent_both"])
  assert.deepEqual(ids(s.opencodeDb, "session_message"), ["cutoff-m", "keep_m"])
  assert.deepEqual(ids(s.opencodeDb, "message"), ["keep_v1_m"])
  assert.deepEqual(ids(s.opencodeDb, "blob", "hash"), ["h_keep"])
  assert.equal(ids(s.opencodeDb, "project").includes("p_keep"), true)
  assert.deepEqual(ids(s.opencodeDb, "kv", "key"), ["plugin:keep"])

  assert.deepEqual(ids(s.contextDb, "pending_ops", "session_id"), ["at_cutoff", "recent_both"])
  assert.deepEqual(ids(s.contextDb, "session_projects", "session_id"), ["at_cutoff", "recent_both"])
  assert.equal(ids(s.contextDb, "compartments", "session_id").includes("at_cutoff"), true)
  assert.deepEqual(ftsRowids(s.contextDb), [11, 20])
  assert.equal(ids(s.contextDb, "memories", "content").length, 4)
  assert.equal(ids(s.contextDb, "primers", "question").length, 1)
  assert.equal(ids(s.contextDb, "user_memories", "content").includes("user memory"), true)
  assert.equal(ids(s.contextDb, "notes", "content").includes("project note"), true)

  // Online vacuum: both the real WAL stores shrank and stayed sound.
  assert.equal(run.json.vacuum.status, "done")
  assert.equal(run.json.vacuum.error, null)
  for (const [index, storeName] of ["opencode", "context"].entries()) {
    const vacuum = run.json.vacuum.stores[index]
    assert.equal(vacuum.store, storeName)
    assert.equal(vacuum.status, "done")
    assert.equal(vacuum.attempts, 1)
    assert.equal(vacuum.before_freelist > 0, true)
    assert.equal(vacuum.after_freelist, 0)
    assert.equal(vacuum.after_freelist < vacuum.before_freelist, true)
    assert.equal(vacuum.after_pages < vacuum.before_pages, true)
    assert.deepEqual(vacuum.before_integrity, ["ok"])
    assert.deepEqual(vacuum.after_integrity, ["ok"])
  }
  for (const file of [s.opencodeDb, s.contextDb]) {
    assert.equal(adapter.journalMode(file), "wal")
    assert.equal(existsSync(`${file}-wal`), true, `${file}-wal remains present`)
    assert.deepEqual(adapter.integrity(file), { integrity_ok: true, integrity: ["ok"], foreign_key_violations: 0 })
  }
  assert.equal(existsSync(`${s.opencodeDb}.session-manager.lock`), false)
  assert.equal(existsSync(`${s.contextDb}.session-manager.lock`), false)

  // A second run with the next stamp is idempotent, keeps the first backup and vacuums again.
  const second = await runCli(["clean", "run", "--data", s.dataHome, "--json"], s)
  assert.equal(second.code, 0, second.text)
  assert.equal(second.json.ok, true)
  assert.equal(second.json.backup_dir, cleanBackupDir(s.dataHome, "2026-12-21-10-00-02"))
  assert.notEqual(second.json.backup_dir, backupDir)
  assert.equal(existsSync(backupDir), true)
  assert.deepEqual(second.json.opencode_result.deleted, {})
  assert.deepEqual(second.json.context_result.deleted, {})
  assert.equal(second.json.vacuum.status, "done")
  assert.equal(second.json.postconditions.ok, true)
  assert.equal(second.json.vacuum.stores[0].after_freelist, 0)
  assert.equal(second.json.vacuum.stores[1].after_freelist, 0)
})

test("[UC-CL2/CL6] a busy writer refuses cleanup fast with no partial deletion, keeps the backup, and retry succeeds", async () => {
  const s = setup()
  fullFixture(s)
  const opencodeKeeper = openWalKeeper(s.opencodeDb, inflateOpenCode)
  openWalKeeper(s.contextDb, inflateContext)
  const adapter = new BunSqliteAdapter()
  const beforeOpen = logicalDump(s.opencodeDb)
  const beforeContext = logicalDump(s.contextDb)

  // A real second writer holds the write lock on the real WAL store.
  opencodeKeeper.exec("begin immediate")
  opencodeKeeper.query("insert into kv (key, value, time_created, time_updated) values ('writer:lock', 'x', 1, 1)").run()

  const started = performance.now()
  const busy = await runCli(["clean", "run", "--data", s.dataHome, "--json", "--no-vacuum"], s)
  const elapsed = performance.now() - started
  assert.equal(busy.code, 1, busy.text)
  assert.equal(busy.json.phase, "failed")
  assert.equal(busy.json.ok, false)
  assert.match(busy.json.error, /database is locked|SQLITE_BUSY|busy/i)
  // The write apply has busy timeout 0: the refusal is immediate, never a wait-and-retry loop.
  assert.equal(elapsed < 2000, true, `busy refusal must fail fast, took ${elapsed.toFixed(1)}ms`)
  assert.equal(busy.json.backup_dir, cleanBackupDir(s.dataHome, "2026-12-21-10-00-01"))
  assert.equal(existsSync(busy.json.backup_dir), true)
  assert.equal(existsSync(join(busy.json.backup_dir, CLEAN_OPENCODE_SNAPSHOT)), true)
  assert.equal(existsSync(join(busy.json.backup_dir, CLEAN_CONTEXT_SNAPSHOT)), true)
  const snapshotOpen = adapter.integrity(join(busy.json.backup_dir, CLEAN_OPENCODE_SNAPSHOT))
  assert.equal(snapshotOpen.integrity_ok, true)

  // No partial deletion in either store: both logical dumps are unchanged.
  assert.deepEqual(logicalDump(s.opencodeDb), beforeOpen)
  assert.deepEqual(logicalDump(s.contextDb), beforeContext)
  assert.deepEqual(ids(s.opencodeDb, "session"), ["at_cutoff", "old_both", "old_v1", "recent_both", "recent_v1"])
  assert.deepEqual(ids(s.opencodeDb, "session_v2"), ["at_cutoff", "dangling", "old_both", "old_v2", "recent_both"])
  assert.equal(ids(s.contextDb, "pending_ops", "session_id").includes("old_v2"), true)
  assert.equal(existsSync(`${s.opencodeDb}.session-manager.lock`), false)
  assert.equal(existsSync(`${s.contextDb}.session-manager.lock`), false)

  // Release the writer: the retry succeeds with a fresh backup and commits both stores.
  opencodeKeeper.exec("rollback")
  const retry = await runCli(["clean", "run", "--data", s.dataHome, "--json", "--no-vacuum"], s)
  assert.equal(retry.code, 0, retry.text)
  assert.equal(retry.json.phase, "completed")
  assert.equal(retry.json.ok, true)
  assert.equal(retry.json.error, null)
  assert.equal(retry.json.backup_dir, cleanBackupDir(s.dataHome, "2026-12-21-10-00-02"))
  assert.equal(existsSync(join(busy.json.backup_dir, CLEAN_OPENCODE_SNAPSHOT)), true, "the refused run's backup is retained")
  assert.equal(retry.json.postconditions.ok, true)
  assert.deepEqual(ids(s.opencodeDb, "session"), ["at_cutoff", "recent_both", "recent_v1"])
  assert.deepEqual(ids(s.opencodeDb, "session_v2"), ["at_cutoff", "dangling", "recent_both"])
  assert.deepEqual(ids(s.contextDb, "pending_ops", "session_id"), ["at_cutoff", "recent_both"])
  assert.deepEqual(adapter.integrity(s.opencodeDb), { integrity_ok: true, integrity: ["ok"], foreign_key_violations: 0 })
  assert.deepEqual(adapter.integrity(s.contextDb), { integrity_ok: true, integrity: ["ok"], foreign_key_violations: 0 })
  assert.equal(adapter.journalMode(s.opencodeDb), "wal")
  assert.equal(adapter.journalMode(s.contextDb), "wal")
})

test("[UC-CL6] online vacuum rejects with DatabaseBusyError after bounded attempts under a real WAL lock, then succeeds after release", async () => {
  const s = setup()
  fullFixture(s)
  const keeper = openWalKeeper(s.opencodeDb, inflateOpenCode)
  const adapter = new BunSqliteAdapter()
  const before = adapter.pageStats(s.opencodeDb)
  const beforeIntegrity = adapter.integrity(s.opencodeDb)
  assert.equal(before.freelist_count > 0, true, "the fixture has free pages to reclaim")

  // A real writer holds the write lock; vacuum waits its bounded timeout per attempt and gives up.
  keeper.exec("begin immediate")
  keeper.query("insert into kv (key, value, time_created, time_updated) values ('writer:vacuum-lock', 'x', 1, 1)").run()
  const started = performance.now()
  let caught: unknown = null
  try {
    adapter.vacuumInPlace(s.opencodeDb, { busyTimeoutMs: 50, maxAttempts: 2, retryWaitMs: 50 })
  } catch (error) {
    caught = error
  }
  const elapsed = performance.now() - started
  assert.equal(caught instanceof DatabaseBusyError, true, `expected DatabaseBusyError, got ${String(caught)}`)
  if (caught instanceof DatabaseBusyError) {
    assert.equal(caught.storePath, s.opencodeDb)
    assert.equal(caught.operation, "vacuum")
    assert.equal(caught.attempts, 2)
    assert.match(caught.message, /busy during vacuum after 2 attempts/)
    assert.match(caught.message, /cleanup and its backup were kept/)
  }
  assert.equal(elapsed >= 100, true, `two bounded waits should take at least 100 ms, took ${elapsed.toFixed(1)}ms`)
  assert.equal(adapter.pageStats(s.opencodeDb).freelist_count, before.freelist_count)
  assert.deepEqual(adapter.integrity(s.opencodeDb), beforeIntegrity)
  assert.equal(adapter.journalMode(s.opencodeDb), "wal")

  // Release the lock: the same real adapter retries and compacts the WAL store in place.
  keeper.exec("rollback")
  const compacted = adapter.vacuumInPlace(s.opencodeDb, { busyTimeoutMs: 50, maxAttempts: 2, retryWaitMs: 50 })
  assert.equal(compacted.attempts, 1)
  assert.equal(compacted.before_freelist, before.freelist_count)
  assert.equal(compacted.after_freelist, 0)
  assert.equal(compacted.after_freelist < compacted.before_freelist, true)
  assert.equal(compacted.after_pages < compacted.before_pages, true)
  assert.deepEqual(compacted.before_integrity, ["ok"])
  assert.deepEqual(compacted.after_integrity, ["ok"])
  assert.equal(adapter.pageStats(s.opencodeDb).freelist_count, 0)
  assert.equal(adapter.integrity(s.opencodeDb).integrity_ok, true)
  assert.equal(beforeIntegrity.integrity_ok, true)
  assert.equal(adapter.journalMode(s.opencodeDb), "wal")
})

test("[UC-CL6] a held WAL reader blocks online vacuum: cleanup commits, backup is kept, and a retry after release compacts", async () => {
  const s = setup()
  fullFixture(s)
  const opencodeKeeper = openWalKeeper(s.opencodeDb, inflateOpenCode)
  openWalKeeper(s.contextDb, inflateContext)
  const sqlite = new ShortVacuumSqlite()

  // A real read transaction holds a WAL snapshot, so the checkpoint before vacuum reports busy.
  opencodeKeeper.exec("begin")
  opencodeKeeper.query("select * from project limit 1").get()

  const blocked = await runCli(["clean", "run", "--data", s.dataHome, "--json"], s, { sqlite })
  assert.equal(blocked.code, 1, blocked.text)
  assert.equal(blocked.json.phase, "completed")
  assert.equal(blocked.json.ok, false)
  assert.equal(blocked.json.postconditions.ok, true)
  assert.equal(blocked.json.vacuum.status, "blocked")
  assert.equal(blocked.json.vacuum.stores[0].store, "opencode")
  assert.equal(blocked.json.vacuum.stores[0].status, "blocked")
  assert.equal(blocked.json.vacuum.stores[0].attempts, 2)
  assert.match(blocked.json.vacuum.stores[0].error, /busy during vacuum after 2 attempts/)
  assert.equal(blocked.json.vacuum.stores[1].store, "context")
  assert.notEqual(blocked.json.vacuum.stores[1].status, "blocked")
  assert.match(blocked.json.error, /busy during vacuum after 2 attempts/)
  assert.equal(existsSync(join(blocked.json.backup_dir, CLEAN_OPENCODE_SNAPSHOT)), true)
  assert.equal(existsSync(join(blocked.json.backup_dir, CLEAN_CONTEXT_SNAPSHOT)), true)
  // The cleanup committed despite the blocked vacuum.
  assert.deepEqual(ids(s.opencodeDb, "session"), ["at_cutoff", "recent_both", "recent_v1"])
  assert.deepEqual(ids(s.contextDb, "pending_ops", "session_id"), ["at_cutoff", "recent_both"])
  const adapter = new BunSqliteAdapter()
  assert.equal(adapter.pageStats(s.opencodeDb).freelist_count > 0, true)
  assert.deepEqual(adapter.integrity(s.opencodeDb), { integrity_ok: true, integrity: ["ok"], foreign_key_violations: 0 })

  // Release the reader: the next run succeeds and compacts the opencode store.
  opencodeKeeper.exec("rollback")
  const retry = await runCli(["clean", "run", "--data", s.dataHome, "--json"], s, { sqlite })
  assert.equal(retry.code, 0, retry.text)
  assert.equal(retry.json.phase, "completed")
  assert.equal(retry.json.ok, true)
  assert.equal(retry.json.vacuum.status, "done")
  assert.equal(retry.json.vacuum.stores[0].status, "done")
  assert.equal(retry.json.vacuum.stores[0].attempts, 1)
  assert.equal(retry.json.vacuum.stores[0].after_freelist, 0)
  assert.equal(retry.json.backup_dir, cleanBackupDir(s.dataHome, "2026-12-21-10-00-02"))
  assert.equal(existsSync(blocked.json.backup_dir), true)
  assert.deepEqual(adapter.integrity(s.opencodeDb), { integrity_ok: true, integrity: ["ok"], foreign_key_violations: 0 })
  assert.deepEqual(adapter.integrity(s.contextDb), { integrity_ok: true, integrity: ["ok"], foreign_key_violations: 0 })
  assert.equal(adapter.journalMode(s.opencodeDb), "wal")
  assert.equal(adapter.journalMode(s.contextDb), "wal")
})

test("[UC-CL7] clean rollback restores both real WAL stores from the paired snapshot after a committed cleanup", async () => {
  const s = setup()
  fullFixture(s)
  const opencodeKeeper = openWalKeeper(s.opencodeDb, inflateOpenCode)
  const contextKeeper = openWalKeeper(s.contextDb, inflateContext)
  const adapter = new BunSqliteAdapter()
  const beforeOpen = logicalDump(s.opencodeDb)
  const beforeContext = logicalDump(s.contextDb)
  const beforeIntegrityOpen = adapter.integrity(s.opencodeDb)
  const beforeIntegrityContext = adapter.integrity(s.contextDb)

  const run = await runCli(["clean", "run", "--data", s.dataHome, "--json"], s)
  assert.equal(run.code, 0, run.text)
  assert.equal(run.json.ok, true)
  assert.equal(run.json.vacuum.status, "done")
  const backupDir = run.json.backup_dir
  assert.equal(existsSync(join(backupDir, CLEAN_OPENCODE_SNAPSHOT)), true)
  assert.equal(existsSync(join(backupDir, CLEAN_CONTEXT_SNAPSHOT)), true)
  closeKeeper(opencodeKeeper)
  closeKeeper(contextKeeper)
  assert.notDeepEqual(logicalDump(s.opencodeDb), beforeOpen)
  assert.notDeepEqual(logicalDump(s.contextDb), beforeContext)

  const rollback = await runCli(["clean", "rollback", backupDir, "--data", s.dataHome, "--json"], s)
  assert.equal(rollback.code, 0, rollback.text)
  assert.equal(rollback.json.ok, true)
  assert.equal(rollback.json.error, null)
  assert.equal(rollback.json.backup_dir, backupDir)
  assert.deepEqual(
    rollback.json.restored.map((entry: { store: string }) => entry.store),
    ["opencode", "context"],
  )
  assert.equal(rollback.json.parked.length, 2)
  const parkedFiles = rollback.json.parked.flatMap((directory: string) => {
    assert.equal(existsSync(directory), true)
    return readdirSync(directory)
  })
  assert.equal(parkedFiles.includes(CLEAN_OPENCODE_SNAPSHOT), true)
  assert.equal(parkedFiles.includes(CLEAN_CONTEXT_SNAPSHOT), true)
  assert.equal(existsSync(backupDir), true, "the backup directory is retained with the parked cleaned files")
  assert.equal(existsSync(join(backupDir, CLEAN_OPENCODE_SNAPSHOT)), false)
  assert.equal(existsSync(join(backupDir, CLEAN_CONTEXT_SNAPSHOT)), false)

  // Both stores are restored row-for-row and schema-for-schema to the pre-run snapshot.
  assert.deepEqual(logicalDump(s.opencodeDb), beforeOpen)
  assert.deepEqual(logicalDump(s.contextDb), beforeContext)
  assert.deepEqual(adapter.integrity(s.opencodeDb), beforeIntegrityOpen)
  assert.deepEqual(adapter.integrity(s.contextDb), beforeIntegrityContext)
  assert.equal(beforeIntegrityOpen.integrity_ok, true)
  assert.equal(beforeIntegrityContext.integrity_ok, true)
  for (const file of [s.opencodeDb, s.contextDb]) assert.equal(adapter.journalMode(file), "wal")
  assert.equal(existsSync(`${s.opencodeDb}.session-manager.lock`), false)
  assert.equal(existsSync(`${s.contextDb}.session-manager.lock`), false)
})

const liveFixtures = process.env["OPENCODE_SM_LIVE_FIXTURES"]
const fixtureCandidates = liveFixtures === undefined ? [] : [liveFixtures]
const fixtureOpen =
  fixtureCandidates.length === 0
    ? undefined
    : [join(fixtureCandidates[0]!, "other-profile", "opencode", "opencode.db"), join(fixtureCandidates[0]!, "opencode.db")].find((path) => existsSync(path))
const fixtureContext =
  fixtureCandidates.length === 0
    ? undefined
    : [
        join(fixtureCandidates[0]!, "other-profile", "cortexkit", "magic-context", "context.db"),
        join(fixtureCandidates[0]!, "context.db"),
      ].find((path) => existsSync(path))
const skipLiveFixture = fixtureOpen === undefined ? "requires OPENCODE_SM_LIVE_FIXTURES with a fixture OpenCode store" : false

test.skipIf(skipLiveFixture !== false)(
  "a read-only snapshot of the live fixtures cleans and vacuums in temporary copies without writing the fixtures",
  async () => {
    const fixturesRoot = fixtureCandidates[0]!
    const sourceOpen = fixtureOpen!
    const sourceContext = fixtureContext
    const s = setup()
    const beforeOpen = { size: statSync(sourceOpen).size, mtimeMs: statSync(sourceOpen).mtimeMs }
    const beforeContext = sourceContext === undefined ? null : { size: statSync(sourceContext).size, mtimeMs: statSync(sourceContext).mtimeMs }

    // VACUUM INTO from a read-only connection: the fixture stores are never opened for writing.
    mkdirSync(dirname(s.opencodeDb), { recursive: true })
    await snapshotDatabase(sourceOpen, s.opencodeDb)
    if (sourceContext !== undefined) {
      mkdirSync(dirname(s.contextDb), { recursive: true })
      await snapshotDatabase(sourceContext, s.contextDb)
    }

    const plan = await runCli(["clean", "plan", "--data", s.dataHome, "--json"], s)
    assert.equal(plan.code, 0, plan.text)
    assert.equal(plan.json.ok, true)
    assert.equal(plan.json.dry_run, true)
    const run = await runCli(["clean", "run", "--data", s.dataHome, "--json"], s)
    assert.equal(run.code, 0, run.text)
    assert.equal(run.json.ok, true)
    assert.equal(run.json.phase, "completed")
    assert.equal(run.json.postconditions.ok, true)
    assert.equal(existsSync(join(run.json.backup_dir, CLEAN_OPENCODE_SNAPSHOT)), true)
    assert.equal(new BunSqliteAdapter().integrity(s.opencodeDb).integrity_ok, true)
    if (sourceContext !== undefined) {
      assert.equal(new BunSqliteAdapter().integrity(s.contextDb).integrity_ok, true)
      assert.equal(existsSync(join(run.json.backup_dir, CLEAN_CONTEXT_SNAPSHOT)), true)
    }

    // The live fixture files are byte-length and modification-time untouched; only the temporary copies were cleaned.
    assert.deepEqual({ size: statSync(sourceOpen).size, mtimeMs: statSync(sourceOpen).mtimeMs }, beforeOpen)
    if (sourceContext !== undefined) {
      assert.deepEqual({ size: statSync(sourceContext).size, mtimeMs: statSync(sourceContext).mtimeMs }, beforeContext)
    }
    assert.equal(existsSync(fixturesRoot), true)
  },
)
