import { test } from "bun:test"
import assert from "node:assert/strict"
import { chmodSync, existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { Database } from "bun:sqlite"
import { DatabaseBusyError } from "@session-manager/domain/errors/DatabaseBusyError"
import { BunSqliteAdapter } from "@session-manager/infrastructure/adapters/outbound/sqlite/BunSqliteAdapter"
import { openStore } from "@session-manager/infrastructure/adapters/outbound/sqlite/engine/Store"
import { fileSha, makeDatabase, makePlainDatabase } from "@test/support/maintenance/database"
import { relative, sourceFiles } from "@test/support/source-files"

const adapter = new BunSqliteAdapter()

test("pageStats and journalMode read the real file", () => {
  const directory = mkdtempSync(join(tmpdir(), "oc-compact-sqlite-"))
  try {
    const file = join(directory, "opencode.db")
    makePlainDatabase(file)
    assert.equal(adapter.journalMode(file), "delete")
    const plain = adapter.pageStats(file)
    assert.equal(plain.logical_bytes, plain.page_size * plain.page_count)
    assert.equal(plain.free_bytes, plain.page_size * plain.freelist_count)
    assert.equal(plain.auto_vacuum, 0)

    adapter.setWal(file)
    assert.equal(adapter.journalMode(file), "wal")

    const wal = join(directory, "wal.db")
    makeDatabase(wal)
    const stats = adapter.pageStats(wal)
    assert.ok(stats.free_bytes > 0, "the delete left free pages")
  } finally {
    rmSync(directory, { recursive: true, force: true })
  }
})

test("fingerprint is deterministic and encodes blobs, int64 and every key shape", () => {
  const directory = mkdtempSync(join(tmpdir(), "oc-compact-sqlite-"))
  try {
    const file = join(directory, "opencode.db")
    makeDatabase(file)
    const first = adapter.fingerprint(file)
    assert.deepEqual(first, adapter.fingerprint(file))
    assert.equal(first.header.userVersion, 7)
    assert.equal(first.header.applicationId, 0)
    assert.equal(first.tables["session_v2"]?.rows, 12)
    assert.equal(first.tables["session_message"]?.rows, 600)
    assert.equal(first.tables["nopk"]?.rows, 2, "a table without a primary key is ordered by all columns")
    assert.equal(first.tables["project"]?.rows, 2)
    assert.equal(first.tables["instruction_entry"]?.rows, 3)
    assert.equal(first.tables["seq"]?.rows, 1)
    assert.deepEqual(first.schema.map((entry) => entry.name).includes("session_message_seq"), true)

    const db = new Database(file)
    db.exec("update session_v2 set big = big + 1 where id = 'ses_0'")
    db.close()
    assert.notEqual(adapter.fingerprint(file).tables["session_v2"]?.sha256, first.tables["session_v2"]?.sha256)
  } finally {
    rmSync(directory, { recursive: true, force: true })
  }
})

test("integrity reports ok with no foreign-key violations", () => {
  const directory = mkdtempSync(join(tmpdir(), "oc-compact-sqlite-"))
  try {
    const file = join(directory, "opencode.db")
    makeDatabase(file)
    assert.deepEqual(adapter.integrity(file), { integrity_ok: true, integrity: ["ok"], foreign_key_violations: 0 })
  } finally {
    rmSync(directory, { recursive: true, force: true })
  }
})

test("integrity passes for a WAL database without its sidecar files", () => {
  const directory = mkdtempSync(join(tmpdir(), "oc-compact-sqlite-"))
  try {
    const file = join(directory, "opencode.db")
    makeDatabase(file)
    rmSync(`${file}-wal`, { force: true })
    rmSync(`${file}-shm`, { force: true })
    const before = fileSha(file)
    assert.deepEqual(adapter.integrity(file), { integrity_ok: true, integrity: ["ok"], foreign_key_violations: 0 })
    assert.equal(fileSha(file), before, "the check does not write the store")
  } finally {
    rmSync(directory, { recursive: true, force: true })
  }
})

test("integrity passes where SQLite cannot open read-only, through a private copy", () => {
  const directory = mkdtempSync(join(tmpdir(), "oc-compact-sqlite-"))
  try {
    const file = join(directory, "opencode.db")
    makeDatabase(file)
    rmSync(`${file}-wal`, { force: true })
    rmSync(`${file}-shm`, { force: true })
    chmodSync(directory, 0o555)
    try {
      assert.deepEqual(adapter.integrity(file), { integrity_ok: true, integrity: ["ok"], foreign_key_violations: 0 })
      assert.deepEqual(readdirSync(directory), ["opencode.db"], "the check leaves the store's folder untouched")
    } finally {
      chmodSync(directory, 0o755)
    }
  } finally {
    rmSync(directory, { recursive: true, force: true })
  }
})

test("integrity reports a file that is not a database instead of passing it", () => {
  const directory = mkdtempSync(join(tmpdir(), "oc-compact-sqlite-"))
  try {
    const file = join(directory, "opencode.db")
    writeFileSync(file, "not a database")
    assert.throws(() => adapter.integrity(file), /file is not a database/)
  } finally {
    rmSync(directory, { recursive: true, force: true })
  }
})

test("vacuumInto compacts without writing the source, and refuses an existing target", () => {
  const directory = mkdtempSync(join(tmpdir(), "oc-compact-sqlite-"))
  try {
    const source = join(directory, "opencode.db")
    makeDatabase(source)
    const before = fileSha(source)
    const target = join(directory, "compact.db")
    adapter.vacuumInto(source, target)
    assert.equal(fileSha(source), before, "the source file is byte-identical after the run")
    assert.equal(adapter.pageStats(target).freelist_count, 0)
    assert.ok(adapter.pageStats(target).logical_bytes < adapter.pageStats(source).logical_bytes)

    writeFileSync(join(directory, "exists.db"), "")
    assert.throws(() => adapter.vacuumInto(source, join(directory, "exists.db")), /refusing to overwrite/)

    const missing = join(directory, "gone.db")
    assert.equal(existsSync(missing), false)
  } finally {
    rmSync(directory, { recursive: true, force: true })
  }
})

test("vacuumInPlace compacts in place, truncates the WAL and reports before and after statistics", () => {
  const directory = mkdtempSync(join(tmpdir(), "oc-compact-sqlite-"))
  try {
    const file = join(directory, "opencode.db")
    makeDatabase(file)
    const wal = `${file}-wal`
    const keeper = new Database(file)
    keeper.query("select 1").get()
    const writer = new Database(file)
    writer.exec("pragma wal_autocheckpoint = 0")
    writer.exec("insert into project values ('p-wal-frames')")
    writer.close()
    try {
      assert.ok(statSync(wal).size > 0, "the WAL holds uncheckpointed frames before compaction")
      const beforeStats = adapter.pageStats(file)
      assert.ok(beforeStats.freelist_count > 0, "the fixture leaves free pages")

      const result = adapter.vacuumInPlace!(file)
      assert.equal(result.attempts, 1)
      assert.equal(result.before_pages, beforeStats.page_count)
      assert.equal(result.before_freelist, beforeStats.freelist_count)
      assert.equal(result.before_bytes, beforeStats.logical_bytes)
      assert.ok(result.after_pages < result.before_pages, "compaction removed pages")
      assert.equal(result.after_freelist, 0, "compaction emptied the freelist")
      assert.ok(result.after_bytes < result.before_bytes, "the store shrank")
      assert.equal(result.after_bytes, adapter.pageStats(file).logical_bytes)
      assert.deepEqual(result.before_integrity, ["ok"])
      assert.deepEqual(result.after_integrity, ["ok"])
      assert.equal(existsSync(wal) ? statSync(wal).size : 0, 0, "the trailing checkpoint truncated the WAL")
      assert.deepEqual(adapter.integrity(file), { integrity_ok: true, integrity: ["ok"], foreign_key_violations: 0 })

      const db = new Database(file, { readonly: true })
      try {
        assert.deepEqual(db.query("select id from project where id = 'p-wal-frames'").get(), { id: "p-wal-frames" })
      } finally {
        db.close()
      }
    } finally {
      keeper.close()
    }
  } finally {
    rmSync(directory, { recursive: true, force: true })
  }
})

test("vacuumInPlace retries a held write transaction a bounded number of times and succeeds after release", () => {
  const directory = mkdtempSync(join(tmpdir(), "oc-compact-sqlite-"))
  try {
    const file = join(directory, "opencode.db")
    makeDatabase(file)
    const holder = new Database(file)
    holder.exec("begin immediate")
    holder.exec("insert into project values ('held')")
    try {
      let caught: unknown
      try {
        adapter.vacuumInPlace!(file, { busyTimeoutMs: 0, retryWaitMs: 1 })
      } catch (error) {
        caught = error
      }
      assert.ok(caught instanceof DatabaseBusyError, "a held writer ends in DatabaseBusyError")
      assert.equal(caught.storePath, file)
      assert.equal(caught.operation, "vacuum")
      assert.equal(caught.attempts, 3, "the adapter tries exactly three times")
      assert.match(caught.message, /after 3 attempts/)
    } finally {
      holder.exec("rollback")
      holder.close()
    }

    const result = adapter.vacuumInPlace!(file, { busyTimeoutMs: 0, retryWaitMs: 1 })
    assert.equal(result.attempts, 1)
    assert.equal(result.after_freelist, 0)
    assert.deepEqual(result.after_integrity, ["ok"])
    const db = new Database(file, { readonly: true })
    try {
      assert.deepEqual(db.query("select count(*) as n from project where id = 'held'").get(), { n: 0 })
    } finally {
      db.close()
    }
  } finally {
    rmSync(directory, { recursive: true, force: true })
  }
})

test("vacuumInPlace reports a missing or corrupt store as its own error, never as busy", () => {
  const directory = mkdtempSync(join(tmpdir(), "oc-compact-sqlite-"))
  try {
    const missing = join(directory, "gone.db")
    assert.throws(
      () => adapter.vacuumInPlace!(missing),
      (error: unknown) => !(error instanceof DatabaseBusyError) && /unable to open database file/.test(String((error as Error).message)),
    )
    const corrupt = join(directory, "corrupt.db")
    writeFileSync(corrupt, "not a database")
    assert.throws(
      () => adapter.vacuumInPlace!(corrupt),
      (error: unknown) => !(error instanceof DatabaseBusyError) && /file is not a database/.test(String((error as Error).message)),
    )
  } finally {
    rmSync(directory, { recursive: true, force: true })
  }
})

test("the engine refuses to compact inside a transaction", () => {
  const directory = mkdtempSync(join(tmpdir(), "oc-compact-sqlite-"))
  try {
    const file = join(directory, "opencode.db")
    makePlainDatabase(file)
    const store = openStore(file, "write")
    try {
      assert.throws(() => store.transaction(() => store.vacuum()), /cannot compact .* inside a transaction/)
    } finally {
      store.close()
    }
  } finally {
    rmSync(directory, { recursive: true, force: true })
  }
})

test("in-place compaction SQL text stays in the store engine", () => {
  const engine = "infrastructure/adapters/outbound/sqlite/engine/Store.ts"
  const offenders = sourceFiles()
    .map((file) => ({ rel: relative(file), code: readFileSync(file, "utf8") }))
    .filter(({ rel }) => rel !== engine)
    .filter(({ code }) => /busy_timeout|wal_checkpoint|(?:exec|query|run)\(\s*["'`]vacuum|sql`vacuum/.test(code))
    .map(({ rel }) => rel)
  assert.deepEqual(offenders, [])
})
