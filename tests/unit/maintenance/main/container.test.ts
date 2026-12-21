import { spyOn, test } from "bun:test"
import assert from "node:assert/strict"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import type { Fingerprint } from "@session-manager/domain/model/Database"
import type { OpenCodeInspection } from "@session-manager/domain/model/Cleanup"
import type { MagicContextCleanupStorePort } from "@session-manager/domain/ports/outbound/MagicContextCleanupStorePort"
import type { OpenCodeCleanupStorePort } from "@session-manager/domain/ports/outbound/OpenCodeCleanupStorePort"
import { buildContainer, combinedRewriter, nameRewriterFor, rewriterFor } from "@session-manager/main/cli-container"
import { FakeFileSystem } from "@test/support/maintenance/fakes/file-system"
import { FakeHolders } from "@test/support/maintenance/fakes/holders"
import { FakeStoreLock } from "@test/support/maintenance/fakes/locks"
import { FakeOutput } from "@test/support/maintenance/fakes/output"
import { FakeProcessList } from "@test/support/maintenance/fakes/processes"
import { FakeReportSink } from "@test/support/maintenance/fakes/report-sink"
import { FakeRuntime } from "@test/support/maintenance/fakes/runtime"
import { FakeSqlite } from "@test/support/maintenance/fakes/sqlite"

const print: Fingerprint = { schema: [], header: { userVersion: 0, applicationId: 0 }, tables: {} }

test("buildContainer wires the real adapters when nothing is overridden", async () => {
  const cli = await buildContainer({ XDG_DATA_HOME: "C:/x" })
  assert.equal(typeof cli.run, "function")
  assert.equal((await buildContainer({}, {})).run(["--bogus"]), 2)
})

test("buildContainer runs offline without asking npm for Magic Context", async () => {
  const cli = await buildContainer({ OPENCODE_SESSION_MANAGER_OFFLINE: "1" })
  assert.equal(typeof cli.run, "function")
})

test("the patches group is wired with the platform's adapters", async () => {
  const output = new FakeOutput()
  const cli = await buildContainer({}, { output })
  assert.equal(await cli.run(["patches", "--help"]), 0)
  assert.match(output.lines[0] ?? "", /^opencode-session-manager patches/)
  const errors: string[] = []
  const write = spyOn(process.stderr, "write").mockImplementation((chunk: unknown) => {
    errors.push(String(chunk))
    return true
  })
  try {
    assert.equal(await cli.run(["patches", "--bogus"]), 2)
    assert.match(errors.join(""), /^usage error:/)
  } finally {
    write.mockRestore()
  }
})

test("--help and --version are wired to the help adapter", async () => {
  const output = new FakeOutput()
  const cli = await buildContainer({}, { output })
  assert.equal(cli.run(["--version"]), 0)
  assert.equal(cli.run(["--help"]), 0)
  assert.match(output.lines[0] ?? "", /^opencode-session-manager \d+\.\d+\.\d+$/)
  assert.match(output.lines[1] ?? "", /^opencode-session-manager: browse/)
})

test("overrides replace adapters and drive a full preflight end to end", async () => {
  const output = new FakeOutput()
  const fileSystem = new FakeFileSystem()
  fileSystem.add("C:/x/opencode.db", "database-bytes")
  const cli = await buildContainer(
    { XDG_DATA_HOME: "C:/x", OPENCODE_DB_COMPACT_IMAGE: "no-such.exe", OPENCODE_DB_COMPACT_REHEARSAL_DIR: "C:/r" },
    {
      sqlite: new FakeSqlite({ fingerprint: print }),
      fileSystem,
      processes: new FakeProcessList(),
      runtime: new FakeRuntime(),
      reports: new FakeReportSink(),
      output,
    },
  )
  assert.equal(cli.run(["preflight", "--db", "C:/x/opencode.db"]), 0)
  assert.equal(output.lines[0], "database: C:/x/opencode.db")
  assert.match(output.lines[1] ?? "", /"opencode\.db": 14/)
})

test("nameRewriterFor and combinedRewriter build the renamed-name rewriter and its composition", () => {
  const names = nameRewriterFor([{ parent: "/home/me/ITAM", from: "2026-02-rel", to: "rel" }])
  assert.equal(names.rewrite("cd 2026-02-rel/x"), "cd rel/x")
  const both = combinedRewriter([{ rewrite: (text) => text.replace("a", "b"), residual: () => false }, names])
  assert.deepEqual([both.rewrite("a 2026-02-rel"), both.residual("2026-02-rel")], ["b rel", true])
})

test("rewriterFor builds the path rewriter for a migration's mapping", () => {
  const rewriter = rewriterFor({ home: "/home/me", windowsUser: "Robin", drive: "C", relocations: [] })
  assert.equal(rewriter.rewrite("C:\\Users\\Robin\\x"), "/home/me/x")
  assert.equal(rewriter.residual("Users/Robin"), true)
})

test("overrides replace the session and Magic Context stores behind `sessions`", async () => {
  const output = new FakeOutput()
  const fileSystem = new FakeFileSystem()
  fileSystem.add("/d/opencode/opencode.db")
  const cli = await buildContainer(
    {},
    {
      fileSystem,
      runtime: new FakeRuntime(),
      output,
      sessionStore: { sessions: () => [], messageIds: () => [] },
      magicContextStore: { summary: () => ({ available: true, schemaVersion: 1, sessions: {} }), formatVersion: () => 1 },
    },
  )
  assert.equal(cli.run(["sessions", "--data", "/d"]), 0)
  assert.equal(output.lines[0], "opencode.db: /d/opencode/opencode.db (0 sessions)")
  assert.equal(output.lines[1], "context.db: /d/cortexkit/magic-context/context.db (no Magic Context store)")
})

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

test("clean plan is wired through the router with overridden cleanup stores and touches no live files", async () => {
  const output = new FakeOutput()
  const fileSystem = new FakeFileSystem()
  const dataHome = "C:/clean-profile"
  fileSystem.add(`${dataHome}/opencode/opencode.db`, "db")
  const inspected: Array<{ dbPath: string; cutoff: number }> = []
  const opencodeCleanupStore: OpenCodeCleanupStorePort = {
    inspect: (dbPath, cutoff) => {
      inspected.push({ dbPath, cutoff })
      return OPENCODE_INSPECTION
    },
    apply: () => {
      throw new Error("clean plan must not apply")
    },
  }
  const magicContextCleanupStore: MagicContextCleanupStorePort = {
    inspect: () => {
      throw new Error("clean plan must not inspect an absent context store")
    },
    apply: () => {
      throw new Error("clean plan must not apply")
    },
  }
  const processes = new FakeProcessList()
  const cli = await buildContainer(
    {},
    {
      fileSystem,
      processes,
      runtime: new FakeRuntime(),
      output,
      opencodeCleanupStore,
      magicContextCleanupStore,
    },
  )
  const code = cli.run(["clean", "plan", "--json", "--data", dataHome])
  assert.equal(code, 0)
  const report = JSON.parse(output.lines[0] ?? "")
  assert.equal(report.phase, "plan")
  assert.equal(report.dry_run, true)
  assert.equal(report.ok, true)
  assert.equal(report.data_home, dataHome)
  assert.deepEqual(report.options, { older_than_days: 30, older_than: "30d", repair: "all", vacuum: true })
  assert.deepEqual(report.opencode, OPENCODE_INSPECTION)
  assert.equal(report.context, null)
  assert.deepEqual(inspected, [{ dbPath: `${dataHome}/opencode/opencode.db`, cutoff: report.cutoff_ms }])
  assert.equal(processes.asked.length, 0)
  assert.deepEqual(fileSystem.renames, [])
  assert.equal(fileSystem.has(`${dataHome}/clean-backup-2026-09-27-00-00-00`), false)
})

test("clean plan and run report a missing OpenCode store with exit 1 and JSON ok false", async () => {
  const dataHome = "C:/empty-profile"
  const seen: string[] = []
  const opencodeCleanupStore: OpenCodeCleanupStorePort = {
    inspect: (dbPath) => {
      seen.push(dbPath)
      throw new Error("missing store must not be inspected")
    },
    apply: () => {
      throw new Error("missing store must not be applied")
    },
  }
  const magicContextCleanupStore: MagicContextCleanupStorePort = {
    inspect: () => null,
    apply: () => {
      throw new Error("missing store must not be applied")
    },
  }
  for (const subcommand of ["plan", "run"] as const) {
    const output = new FakeOutput()
    const cli = await buildContainer(
      {},
      {
        fileSystem: new FakeFileSystem(),
        processes: new FakeProcessList(),
        holders: new FakeHolders(),
        storeLock: new FakeStoreLock(),
        sqlite: new FakeSqlite(),
        runtime: new FakeRuntime(),
        output,
        opencodeCleanupStore,
        magicContextCleanupStore,
      },
    )
    assert.equal(cli.run(["clean", subcommand, "--json", "--data", dataHome]), 1)
    const report = JSON.parse(output.lines[0] ?? "")
    assert.equal(report.ok, false)
    assert.equal(report.phase, "failed")
    assert.equal(report.error, `OpenCode store not found: ${dataHome}/opencode/opencode.db`)
  }
  assert.deepEqual(seen, [])
})

test("clean rollback refuses a backup missing its snapshot, and restores a paired snapshot with fakes", async () => {
  const dataHome = "C:/clean-profile"
  const backupDir = "C:/clean-profile/clean-backup-1"

  const refusedOutput = new FakeOutput()
  const refusedFileSystem = new FakeFileSystem()
  const refused = await buildContainer(
    {},
    {
      fileSystem: refusedFileSystem,
      processes: new FakeProcessList(),
      holders: new FakeHolders(),
      storeLock: new FakeStoreLock(),
      runtime: new FakeRuntime(),
      output: refusedOutput,
      opencodeCleanupStore: { inspect: () => OPENCODE_INSPECTION, apply: () => { throw new Error("unused") } },
      magicContextCleanupStore: { inspect: () => null, apply: () => { throw new Error("unused") } },
    },
  )
  assert.equal(refused.run(["clean", "rollback", "--json", "--data", dataHome, backupDir]), 1)
  const refusedOutcome = JSON.parse(refusedOutput.lines[0] ?? "")
  assert.equal(refusedOutcome.ok, false)
  assert.equal(refusedOutcome.error, `Backup is missing opencode.db: ${backupDir}/opencode.db`)
  assert.deepEqual(refusedFileSystem.renames, [])

  const output = new FakeOutput()
  const fileSystem = new FakeFileSystem()
  const liveDb = `${dataHome}/opencode/opencode.db`
  const snapshot = `${backupDir}/opencode.db`
  fileSystem.add(snapshot, "snapshot-bytes")
  fileSystem.add(liveDb, "live-bytes")
  const cli = await buildContainer(
    {},
    {
      fileSystem,
      processes: new FakeProcessList(),
      holders: new FakeHolders(),
      storeLock: new FakeStoreLock(),
      runtime: new FakeRuntime(),
      output,
      opencodeCleanupStore: { inspect: () => OPENCODE_INSPECTION, apply: () => { throw new Error("unused") } },
      magicContextCleanupStore: { inspect: () => null, apply: () => { throw new Error("unused") } },
    },
  )
  assert.equal(cli.run(["clean", "rollback", "--json", "--data", dataHome, backupDir]), 0)
  const outcome = JSON.parse(output.lines[0] ?? "")
  const parked = `${backupDir}/rolled-back-2026-09-27-00-00-00`
  assert.equal(outcome.ok, true)
  assert.equal(outcome.backup_dir, backupDir)
  assert.equal(outcome.data_home, dataHome)
  assert.deepEqual(outcome.restored, [{ store: "opencode", snapshot: "opencode.db", db_path: liveDb }])
  assert.deepEqual(outcome.parked, [parked])
  assert.deepEqual(outcome.stale_locks_cleared, [])
  assert.deepEqual(fileSystem.renames, [
    { from: liveDb, to: `${parked}/opencode.db` },
    { from: snapshot, to: liveDb },
  ])
  assert.equal(fileSystem.has(liveDb), true)
})

test("relocate --configured reads the plugin's location_repair mappings from the configured XDG_CONFIG_HOME", async () => {
  const config = fs.mkdtempSync(path.join(os.tmpdir(), "session-manager-container-config-"))
  try {
    fs.mkdirSync(path.join(config, "opencode"))
    fs.writeFileSync(
      path.join(config, "opencode", "session-manager.jsonc"),
      JSON.stringify({ location_repair: { maps: [{ from: "/a", to: "/b" }, { from: "/a/c", to: "/b/c" }] } }),
    )
    const cli = await buildContainer({ XDG_CONFIG_HOME: config }, { runtime: new FakeRuntime(), output: new FakeOutput() })
    assert.throws(() => cli.run(["relocate", "--configured", "--all"]), /location_repair maps must not overlap/)
  } finally {
    fs.rmSync(config, { recursive: true, force: true })
  }
})
