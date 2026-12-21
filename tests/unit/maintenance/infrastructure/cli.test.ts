import { test } from "bun:test"
import assert from "node:assert/strict"
import type { BuildAndVerifyResult } from "@session-manager/domain/model/Build"
import {
  cleanupLines,
  type CleanupReport,
} from "@session-manager/domain/model/Cleanup"
import type { CompactPort } from "@session-manager/domain/ports/inbound/CompactPort"
import type {
  CleanupPlanInput,
  CleanupPort,
  CleanupRollbackInput,
  CleanupRollbackOutcome,
  CleanupRunInput,
  CleanupRunOutcome,
} from "@session-manager/domain/ports/inbound/CleanupPort"
import type { PreflightPort } from "@session-manager/domain/ports/inbound/PreflightPort"
import type { RehearsePort } from "@session-manager/domain/ports/inbound/RehearsePort"
import type { RollbackPort } from "@session-manager/domain/ports/inbound/RollbackPort"
import { CLEAN_USAGE, CleanCliAdapter } from "@session-manager/infrastructure/adapters/inbound/cli/CleanCliAdapter"
import { CompactCliAdapter, USAGE, parseArguments } from "@session-manager/infrastructure/adapters/inbound/cli/CompactCliAdapter"
import { FakeOutput } from "@test/support/maintenance/fakes/output"
import { FakeRuntime } from "@test/support/maintenance/fakes/runtime"

function buildResult(overrides: Partial<BuildAndVerifyResult> = {}): BuildAndVerifyResult {
  return {
    ok: true,
    checks: {
      integrity_ok: true,
      foreign_keys_ok: true,
      freelist_zero: true,
      parity_ok: true,
      journal_wal: true,
      no_target_sidecars: true,
    },
    vacuum_ms: 10,
    total_ms: 20,
    target_bytes: 100,
    target_pages: { page_size: 4096, page_count: 1, freelist_count: 0, logical_bytes: 4096, free_bytes: 0, auto_vacuum: 0 },
    integrity: { integrity_ok: true, integrity: ["ok"], foreign_key_violations: 0 },
    comparison: { ok: true, failures: [], tables: [{ name: "t", source_rows: 1, target_rows: 1, match: true }] },
    ...overrides,
  }
}

interface Stubs {
  readonly preflight?: PreflightPort
  readonly rehearse?: RehearsePort
  readonly compact?: CompactPort
  readonly rollback?: RollbackPort
}

function run(argv: readonly string[], stubs: Stubs = {}): { code: number; output: FakeOutput } {
  const output = new FakeOutput()
  const cli = new CompactCliAdapter({
    preflight:
      stubs.preflight ??
      {
        execute: () => ({
          files: { "opencode.db": 10, "opencode.db-wal": null, "opencode.db-shm": null },
          pages: { page_size: 4096, page_count: 2, freelist_count: 1, logical_bytes: 8192, free_bytes: 4096, auto_vacuum: 0 },
          free_disk_bytes: 500,
          running: [],
        }),
      },
    rehearse: stubs.rehearse ?? { execute: () => ({ build: buildResult(), reportPath: "C:/r/report.json" }) },
    compact:
      stubs.compact ??
      {
        execute: () => ({
          swapped: true,
          build: buildResult(),
          reportPath: "C:/b/report.json",
          failedTarget: null,
          backupDir: "C:/b",
          beforeBytes: 10,
          afterBytes: 5,
          postIntegrityOk: true,
          staleLocksCleared: [],
        }),
      },
    rollback: stubs.rollback ?? {
      execute: () => ({ restored: ["opencode.db"], parked: "C:/b/rolled-back-x", staleLocksCleared: [] }),
      executeAll: (input) => input.dbPaths.map((dbPath) => ({ restored: [dbPath.split("/").at(-1)!], parked: "C:/b/rolled-back-x", staleLocksCleared: [] })),
    },
    output,
    runtime: new FakeRuntime(),
    environment: { XDG_DATA_HOME: "C:/data" },
    image: "no-such.exe",
    rehearsalDirectory: "C:/r",
  })
  return { code: cli.run(argv), output }
}

test("parseArguments reads the mode, --db, --keep and positionals", () => {
  assert.deepEqual(parseArguments([]), { mode: undefined, positional: [], db: undefined, dbs: [], keep: false })
  assert.deepEqual(parseArguments(["run", "--db", "C:/x.db", "extra", "--keep"]), {
    mode: "run",
    positional: ["extra"],
    db: "C:/x.db",
    dbs: ["C:/x.db"],
    keep: true,
  })
  assert.deepEqual(parseArguments(["rollback", "C:/backup", "--db", "C:/a.db", "--db", "C:/c.db"]), {
    mode: "rollback",
    positional: ["C:/backup"],
    db: "C:/c.db",
    dbs: ["C:/a.db", "C:/c.db"],
    keep: false,
  })
  assert.deepEqual(parseArguments(["preflight", "--db"]), {
    mode: "preflight",
    positional: [],
    db: undefined,
    dbs: [],
    keep: false,
  })
})

test("preflight prints the database then the JSON report", () => {
  const { code, output } = run(["preflight"])
  assert.equal(code, 0)
  assert.equal(output.lines[0], "database: C:/data/opencode/opencode.db")
  assert.match(output.lines[1] ?? "", /"free_disk_bytes": 500/)
  assert.equal(JSON.parse(output.lines[1] ?? "").files["opencode.db"], 10)
})

test("--db overrides the default path", () => {
  const { output } = run(["preflight", "--db", "C:/x.db"])
  assert.equal(output.lines[0], "database: C:/x.db")
})

test("rehearse prints the checks and the verdict", () => {
  const ok = run(["rehearse", "--keep"])
  assert.equal(ok.code, 0)
  assert.deepEqual(ok.output.lines.slice(0, 3), [
    "database: C:/data/opencode/opencode.db",
    "PASS integrity_ok",
    "PASS foreign_keys_ok",
  ])
  assert.equal(ok.output.lines[6], "PASS no_target_sidecars")
  assert.equal(ok.output.lines[7], `REHEARSAL OK vacuum_ms=10 total_ms=20 target_bytes=100`)
  assert.equal(ok.output.lines[8], "report: C:/r/report.json")

  const failed = run(["rehearse"], {
    rehearse: {
      execute: () => ({
        build: buildResult({
          ok: false,
          checks: { integrity_ok: true, foreign_keys_ok: true, freelist_zero: true, parity_ok: false, journal_wal: true, no_target_sidecars: true },
          comparison: { ok: false, failures: ["table t differs"], tables: [{ name: "t", source_rows: 2, target_rows: 1, match: false }] },
        }),
        reportPath: "C:/r/report.json",
      }),
    },
  })
  assert.equal(failed.code, 1)
  assert.ok(failed.output.lines.includes("FAIL parity_ok"))
  assert.ok(failed.output.lines.includes("  differs: t source_rows=2 target_rows=1"))
  assert.ok(failed.output.lines.includes("REHEARSAL FAILED vacuum_ms=10 total_ms=20 target_bytes=100"))
})

test("run prints SWAPPED and returns 0 only when the post-swap integrity check passed", () => {
  const ok = run(["run"])
  assert.equal(ok.code, 0)
  assert.equal(ok.output.lines[7], "SWAPPED backup=C:/b before_bytes=10 after_bytes=5 post_integrity_ok=true")

  const broken = run(["run"], {
    compact: {
      execute: () => ({
        swapped: true,
        build: buildResult(),
        reportPath: "C:/b/report.json",
        failedTarget: null,
        backupDir: "C:/b",
        beforeBytes: 10,
        afterBytes: 5,
        postIntegrityOk: false,
        staleLocksCleared: [],
      }),
    },
  })
  assert.equal(broken.code, 1)
  assert.ok(broken.output.lines.includes("SWAPPED backup=C:/b before_bytes=10 after_bytes=5 post_integrity_ok=false"))
})

test("run reports ABORTED with the kept failed copy", () => {
  const aborted = run(["run"], {
    compact: {
      execute: () => ({
        swapped: false,
        build: buildResult({
          ok: false,
          checks: { integrity_ok: true, foreign_keys_ok: true, freelist_zero: true, parity_ok: false, journal_wal: true, no_target_sidecars: true },
          comparison: { ok: false, failures: ["table t differs"], tables: [{ name: "t", source_rows: 2, target_rows: 1, match: false }] },
        }),
        reportPath: "C:/x.compact-1.report.json",
        failedTarget: "C:/x.compact-1",
        backupDir: null,
        beforeBytes: 10,
        afterBytes: null,
        postIntegrityOk: false,
        staleLocksCleared: [],
      }),
    },
  })
  assert.equal(aborted.code, 1)
  assert.ok(aborted.output.lines.includes("  differs: t source_rows=2 target_rows=1"))
  assert.ok(aborted.output.lines.includes("ABORTED: originals untouched; failed copy kept at C:/x.compact-1"))
})

test("rollback prints the restored files, and needs a backup directory", () => {
  const rolled = run(["rollback", "C:/backup"])
  assert.equal(rolled.code, 0)
  assert.equal(rolled.output.lines[1], "ROLLED BACK restored=opencode.db parked=C:/b/rolled-back-x")
  assert.equal(run(["rollback"]).code, 2)
  assert.equal(run(["rollback"]).output.lines[1], USAGE)
  const both = run(["rollback", "C:/backup", "--db", "C:/o/opencode.db", "--db", "C:/c/context.db"])
  assert.deepEqual(both.output.lines.slice(1), [
    "ROLLED BACK restored=opencode.db parked=C:/b/rolled-back-x",
    "ROLLED BACK restored=context.db parked=C:/b/rolled-back-x",
  ])
})

test("rollback names the live stores among the restored ones, and prints the stale locks cleared", () => {
  const seen: (readonly string[] | undefined)[] = []
  const stale = [{ file: "C:/data/opencode/opencode.db.session-manager.lock", pid: 4, command: "sync", since: "t" }]
  const rollback: RollbackPort = {
    execute: (input) => (seen.push(input.liveStores), { restored: ["opencode.db"], parked: "C:/p", staleLocksCleared: stale }),
    executeAll: (input) => (seen.push(input.liveStores), input.dbPaths.map(() => ({ restored: ["x"], parked: "C:/p", staleLocksCleared: [] }))),
  }
  const one = run(["rollback", "C:/backup"], { rollback })
  run(["rollback", "C:/backup", "--db", "C:/tmp/copy/opencode.db", "--db", "C:/data/cortexkit/magic-context/context.db"], { rollback })
  assert.deepEqual(seen, [["C:/data/opencode/opencode.db"], ["C:/data/cortexkit/magic-context/context.db"]])
  assert.deepEqual(one.output.lines.slice(1), [
    "CLEARED stale lock C:/data/opencode/opencode.db.session-manager.lock (pid 4, sync, since t: no such process)",
    "ROLLED BACK restored=opencode.db parked=C:/p",
  ])
})

test("an unknown mode prints the usage and returns 2", () => {
  const { code, output } = run(["bogus"])
  assert.equal(code, 2)
  assert.equal(output.lines[0], "database: C:/data/opencode/opencode.db")
  assert.equal(output.lines[1], USAGE)
})

function cleanReport(overrides: Partial<CleanupReport> = {}): CleanupReport {
  return {
    phase: "plan",
    dry_run: true,
    options: { older_than_days: 30, older_than: "30d", repair: "all", vacuum: true },
    now_ms: 1_800_000_000_000,
    cutoff_ms: 1_800_000_000_000 - 30 * 86_400_000,
    data_home: "C:/data",
    opencode_db: "C:/data/opencode/opencode.db",
    context_db: "C:/data/cortexkit/magic-context/context.db",
    opencode: null,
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
  }
}

function rollbackOutcome(overrides: Partial<CleanupRollbackOutcome> = {}): CleanupRollbackOutcome {
  return {
    backup_dir: "C:/data/clean-backup-x",
    data_home: "C:/data",
    restored: [{ store: "opencode", snapshot: "opencode.db", db_path: "C:/data/opencode/opencode.db" }],
    parked: ["C:/data/clean-backup-x/rolled-back-x"],
    stale_locks_cleared: [
      { file: "C:/data/opencode/opencode.db.session-manager.lock", pid: 4, command: "clean", since: "t" },
    ],
    ok: true,
    error: null,
    ...overrides,
  }
}

interface CleanCalls {
  readonly plan: CleanupPlanInput[]
  readonly run: CleanupRunInput[]
  readonly rollback: CleanupRollbackInput[]
}

function cleanStub(stubs: {
  readonly report?: CleanupReport
  readonly runOutcome?: CleanupRunOutcome
  readonly rollbackOutcome?: CleanupRollbackOutcome
} = {}): { cleanup: CleanupPort; calls: CleanCalls } {
  const calls: CleanCalls = { plan: [], run: [], rollback: [] }
  const report = stubs.report ?? cleanReport()
  const cleanup: CleanupPort = {
    plan: (input) => {
      calls.plan.push(input)
      return report
    },
    run: (input) => {
      calls.run.push(input)
      return stubs.runOutcome ?? { report, ok: report.ok, error: report.error, exit_code: report.ok ? 0 : 1 }
    },
    rollback: (input) => {
      calls.rollback.push(input)
      return stubs.rollbackOutcome ?? rollbackOutcome()
    },
  }
  return { cleanup, calls }
}

function runClean(
  argv: readonly string[],
  cleanup: CleanupPort,
  environment: { XDG_DATA_HOME?: string } = { XDG_DATA_HOME: "C:/data" },
): { code: number; output: FakeOutput } {
  const output = new FakeOutput()
  const cli = new CleanCliAdapter({ cleanup, output, runtime: new FakeRuntime(), environment })
  return { code: cli.run(argv), output }
}

test("clean usage errors exit 2, print the clean usage and call no use case", () => {
  const { cleanup, calls } = cleanStub()
  const bad: readonly (readonly string[])[] = [
    [],
    ["bogus"],
    ["plan", "--bogus"],
    ["plan", "--data"],
    ["plan", "--older-than"],
    ["plan", "--older-than", "0d"],
    ["plan", "--older-than", "-1d"],
    ["plan", "--older-than", "30x"],
    ["plan", "--repair", "some"],
    ["plan", "extra"],
    ["run", "--older-than", "30x"],
    ["rollback"],
    ["rollback", "C:/b", "extra"],
    ["rollback", "C:/b", "--no-vacuum"],
  ]
  for (const argv of bad) {
    const { code, output } = runClean(argv, cleanup)
    assert.equal(code, 2, `argv ${JSON.stringify(argv)}`)
    assert.match(output.lines[0] ?? "", /^Clean usage error: /)
    assert.equal(output.lines[1], CLEAN_USAGE)
    assert.match(CLEAN_USAGE, /clean plan\|run/)
    assert.match(CLEAN_USAGE, /clean rollback <backupDir>/)
  }
  assert.deepEqual(calls, { plan: [], run: [], rollback: [] })
})

test("clean plan uses defaults and reads every override in any order", () => {
  const first = cleanStub()
  runClean(["plan"], first.cleanup)
  assert.deepEqual(first.calls.plan, [{ dataHome: "C:/data", olderThanDays: 30, repair: "all", vacuum: true }])

  const second = cleanStub()
  runClean(
    ["plan", "--no-vacuum", "--repair", "none", "--older-than", "7d", "--data", "D:/profile"],
    second.cleanup,
    {},
  )
  assert.deepEqual(second.calls.plan, [{ dataHome: "D:/profile", olderThanDays: 7, repair: "none", vacuum: false }])

  const third = cleanStub()
  runClean(["plan"], third.cleanup, {})
  assert.deepEqual(third.calls.plan, [
    { dataHome: "C:/fake/home/.local/share", olderThanDays: 30, repair: "all", vacuum: true },
  ])
})

test("clean plan prints cleanupLines in text mode and exits 0 or 1 from report.ok", () => {
  const okReport = cleanReport()
  const ok = runClean(["plan"], cleanStub({ report: okReport }).cleanup)
  assert.equal(ok.code, 0)
  assert.deepEqual(ok.output.lines, cleanupLines(okReport))

  const failedReport = cleanReport({ phase: "failed", ok: false, error: "OpenCode store not found: C:/data/opencode/opencode.db" })
  const failed = runClean(["plan"], cleanStub({ report: failedReport }).cleanup)
  assert.equal(failed.code, 1)
  assert.deepEqual(failed.output.lines, cleanupLines(failedReport))
})

test("clean plan --json prints the report as parseable JSON", () => {
  const report = cleanReport({
    opencode: {
      sessions_v1: 2,
      sessions_v2: 3,
      overlap_sessions: 1,
      expired_v1_only: 1,
      expired_v2_only: 0,
      expired_overlap: 1,
      expired_sessions: 2,
      expired_messages: 4,
      expired_parts: 8,
      orphan_messages: 0,
      orphan_parts: 0,
      part_session_mismatches: 0,
      dangling_parent_ids: 0,
      dangling_fork_ids: 0,
      orphan_blob_refs: 0,
      unreferenced_blobs: 0,
    },
  })
  const { code, output } = runClean(["plan", "--json"], cleanStub({ report }).cleanup)
  assert.equal(code, 0)
  assert.equal(output.lines.length, 1)
  assert.deepEqual(JSON.parse(output.lines[0] ?? ""), report)
})

test("clean run passes the same input and prints text or JSON with the outcome exit code", () => {
  const completed = cleanReport({ phase: "completed", dry_run: false })
  const okStub = cleanStub({ report: completed, runOutcome: { report: completed, ok: true, error: null, exit_code: 0 } })
  const okText = runClean(["run", "--older-than", "14d", "--no-vacuum"], okStub.cleanup)
  assert.equal(okText.code, 0)
  assert.deepEqual(okStub.calls.run, [{ dataHome: "C:/data", olderThanDays: 14, repair: "all", vacuum: false }])
  assert.deepEqual(okText.output.lines, cleanupLines(completed))

  const failedReport = cleanReport({ phase: "failed", dry_run: false, ok: false, error: "disk full" })
  const failedStub = cleanStub({
    report: failedReport,
    runOutcome: { report: failedReport, ok: false, error: "disk full", exit_code: 1 },
  })
  const failedJson = runClean(["run", "--json"], failedStub.cleanup)
  assert.equal(failedJson.code, 1)
  assert.equal(failedJson.output.lines.length, 1)
  assert.deepEqual(JSON.parse(failedJson.output.lines[0] ?? ""), failedReport)
})

test("clean rollback passes backupDir and dataHome, prints the lines and exits 0 or 1", () => {
  const okStub = cleanStub({
    rollbackOutcome: rollbackOutcome({
      restored: [
        { store: "opencode", snapshot: "opencode.db", db_path: "C:/data/opencode/opencode.db" },
        { store: "context", snapshot: "context.db", db_path: "C:/data/cortexkit/magic-context/context.db" },
      ],
      parked: ["C:/data/clean-backup-x/rolled-back-x", "C:/data/clean-backup-x/rolled-back-y"],
    }),
  })
  const ok = runClean(["rollback", "C:/data/clean-backup-x", "--data", "C:/data"], okStub.cleanup)
  assert.equal(ok.code, 0)
  assert.deepEqual(okStub.calls.rollback, [{ dataHome: "C:/data", backupDir: "C:/data/clean-backup-x" }])
  assert.deepEqual(ok.output.lines, [
    "Clean rollback: C:/data/clean-backup-x (data home C:/data)",
    "  restored opencode: opencode.db -> C:/data/opencode/opencode.db",
    "  restored context: context.db -> C:/data/cortexkit/magic-context/context.db",
    "  parked: C:/data/clean-backup-x/rolled-back-x",
    "  parked: C:/data/clean-backup-x/rolled-back-y",
    "  cleared stale lock C:/data/opencode/opencode.db.session-manager.lock (pid 4, clean, since t)",
    "Rollback complete.",
  ])

  const failedOutcome = rollbackOutcome({
    restored: [],
    parked: [],
    stale_locks_cleared: [],
    ok: false,
    error: "Backup is missing opencode.db: C:/data/clean-backup-x/opencode.db",
  })
  const failed = runClean(
    ["rollback", "--json", "--data", "C:/data", "C:/data/clean-backup-x"],
    cleanStub({ rollbackOutcome: failedOutcome }).cleanup,
  )
  assert.equal(failed.code, 1)
  assert.deepEqual(JSON.parse(failed.output.lines[0] ?? ""), failedOutcome)

  const failedText = runClean(
    ["rollback", "C:/data/clean-backup-x", "--data", "C:/data"],
    cleanStub({ rollbackOutcome: failedOutcome }).cleanup,
  )
  assert.equal(failedText.code, 1)
  assert.equal(failedText.output.lines.at(-1), `Rollback failed: ${failedOutcome.error}`)
})
