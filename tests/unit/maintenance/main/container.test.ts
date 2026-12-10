import { spyOn, test } from "bun:test"
import assert from "node:assert/strict"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import type { Fingerprint } from "@session-manager/domain/model/Database"
import type { BrowserControls } from "@session-manager/infrastructure/adapters/inbound/manager-tui/controls"
import type { ForkPlan, SessionCopyPlan } from "@session-manager/domain/ports/outbound/SessionSyncStorePort"
import { buildContainer, combinedRewriter, nameRewriterFor, rewriterFor } from "@session-manager/main/cli-container"
import { FakeFileSystem } from "@test/support/maintenance/fakes/file-system"
import { FakeHolders } from "@test/support/maintenance/fakes/holders"
import { FakeStoreLock, fakeLocks } from "@test/support/maintenance/fakes/locks"
import { FakeOutput } from "@test/support/maintenance/fakes/output"
import { FakeProcessList } from "@test/support/maintenance/fakes/processes"
import { FakeReportSink } from "@test/support/maintenance/fakes/report-sink"
import { FakeRuntime } from "@test/support/maintenance/fakes/runtime"
import { FakeSqlite } from "@test/support/maintenance/fakes/sqlite"
import { currentPlatform } from "@test/support/platform"
import { makeSyncContextStore } from "@test/support/sessions/sync-stores"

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

test("preflight reports the running processes it was asked about", async () => {
  const output = new FakeOutput()
  const fileSystem = new FakeFileSystem()
  fileSystem.add("C:/x/opencode.db", "database-bytes")
  const processes = new FakeProcessList()
  processes.running = [{ image: "opencode", pid: 7 }]
  const cli = await buildContainer(
    { XDG_DATA_HOME: "C:/x" },
    {
      sqlite: new FakeSqlite({ fingerprint: print }),
      fileSystem,
      processes,
      runtime: new FakeRuntime(),
      reports: new FakeReportSink(),
      output,
    },
  )
  assert.equal(await cli.run(["preflight", "--db", "C:/x/opencode.db"]), 0)
  assert.deepEqual(processes.asked, [currentPlatform() === "win32" ? "opencode.exe" : "opencode"])
  assert.match(output.text(), /"pid": 7/)
})

test("rehearse builds in the default rehearsal directory and reports its path", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "session-manager-rehearse-"))
  try {
    const output = new FakeOutput()
    const fileSystem = new FakeFileSystem()
    fileSystem.add("C:/x/opencode.db", "database-bytes")
    const sqlite = new FakeSqlite({ fingerprint: print, onVacuum: (_from, to) => fileSystem.add(to, "compact") })
    const runtime = new FakeRuntime()
    runtime.temporary = tmp
    const cli = await buildContainer({ XDG_DATA_HOME: "C:/x" }, { sqlite, fileSystem, runtime, output })
    assert.equal(await cli.run(["rehearse", "--db", "C:/x/opencode.db"]), 0)
    assert.match(output.text(), /opencode\/compact-rehearsal\/report-/)
    assert.equal(fs.existsSync(path.join(tmp, "opencode", "compact-rehearsal", `report-${runtime.fixedStamp}.json`)), true)
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true })
  }
})

test("run refuses when the database is held, naming the database", async () => {
  const output = new FakeOutput()
  const fileSystem = new FakeFileSystem()
  fileSystem.add("C:/x/opencode.db", "database-bytes")
  const sqlite = new FakeSqlite({ fingerprint: print, onVacuum: (_from, to) => fileSystem.add(to, "compact") })
  const runtime = new FakeRuntime()
  const holders = new FakeHolders()
  holders.holder = "opencode"
  const cli = await buildContainer(
    { XDG_DATA_HOME: "C:/x" },
    {
      sqlite,
      fileSystem,
      processes: new FakeProcessList(),
      holders,
      runtime,
      output,
      reports: new FakeReportSink(),
      storeLock: new FakeStoreLock(),
    },
  )
  assert.throws(() => cli.run(["run", "--db", "C:/x/opencode.db"]), /opencode\.db/)
})

test("run compacts with the default space policy when nothing holds the database", async () => {
  const output = new FakeOutput()
  const fileSystem = new FakeFileSystem()
  fileSystem.add("C:/x/opencode.db", "database-bytes")
  const sqlite = new FakeSqlite({ fingerprint: print, onVacuum: (_from, to) => fileSystem.add(to, "compact") })
  const runtime = new FakeRuntime()
  const cli = await buildContainer(
    { XDG_DATA_HOME: "C:/x" },
    {
      sqlite,
      fileSystem,
      processes: new FakeProcessList(),
      holders: new FakeHolders(),
      runtime,
      output,
      reports: new FakeReportSink(),
      storeLock: new FakeStoreLock(),
    },
  )
  assert.equal(await cli.run(["run", "--db", "C:/x/opencode.db"]), 0)
  assert.match(output.text(), /SWAPPED/)
})

test("verify checks a profile through the container's wired stores", async () => {
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), "session-manager-verify-"))
  try {
    const output = new FakeOutput()
    const fileSystem = new FakeFileSystem()
    fileSystem.add("/d/opencode/opencode.db")
    fileSystem.add("/d/cortexkit/magic-context/context.db")
    fileSystem.add(folder)
    const stats = { compartments: 1, tags: 1, lastTag: 1, notes: 0, memoriesOriginated: 0, project: "dir:p" }
  const cli = await buildContainer(
    {},
    {
      fileSystem,
      runtime: new FakeRuntime(),
      output,
      sessionStore: {
        sessions: () => [
          {
            id: "ses_a",
            generation: "v2",
            projectId: "p",
            parentId: null,
            forkOf: null,
            title: "ses_a",
            directory: folder,
            timeCreated: 1,
            timeUpdated: 2,
            timeArchived: null,
            entries: 3,
          },
        ],
        messageIds: (_db, id) => [`${id}-m0`, `${id}-m1`, `${id}-m2`],
      },
      magicContextStore: { summary: () => ({ available: true, schemaVersion: 95, sessions: { ses_a: stats } }), formatVersion: () => 95 },
      sessionSyncStore: {
        formatOf: () => [],
        projects: () => [],
        hiddenRuns: () => [],
        copySessions: () => [],
        forkSessions: () => [],
        storedSession: () => null,
        health: () => ({ integrity_ok: true, foreign_keys_ok: true }),
      },
      magicContextSyncStore: {
        health: () => ({ integrity_ok: true, foreign_keys_ok: true }),
        sourceState: (_db, id) => ({ harness: "opencode2", anchors: [`${id}-m1`], project: "dir:p", reach: 1 }),
        recordedProject: () => null,
        copySessions: () => ({ sessions: [], projects: [], user_memories_copied: 0 }),
        authorityManaged: () => false,
        stateOf: () => ({ compartments: 0, tags: 0, notes: 0, anchors: [] }),
        busy: () => false,
        vitals: (_db, id) => ({
          lastSummarizedMessageId: `${id}-m1`,
          wrapup: "none",
          lastContextPercentage: null,
          lastInputTokens: null,
        }),
      },
      identity: { resolve: () => ({ id: "p", worktree: folder, vcs: null, real: folder }) },
      magicContextIdentity: { identityOf: () => "dir:p" },
    },
  )
  assert.equal(await cli.run(["verify", "--data", "/d", "--json"]), 0)
  const report = JSON.parse(output.text()) as { ok: boolean; sessions_checked: number; findings: readonly unknown[] }
  assert.deepEqual([report.ok, report.sessions_checked, report.findings], [true, 1, []])
  } finally {
    fs.rmSync(folder, { recursive: true, force: true })
  }
})

test("context copy refuses without an installed Magic Context, naming the default roots", () => {
  const output = new FakeOutput()
  const fileSystem = new FakeFileSystem()
  fileSystem.add("/s/context.db", "bytes")
  const cliPromise = buildContainer({}, { fileSystem, sqlite: new FakeSqlite({}), runtime: new FakeRuntime(), output })
  return cliPromise.then((cli) => {
    assert.throws(() => cli.run(["context", "copy", "--from", "/s/context.db", "--to", "/t/context.db"]), /\.cache\/opencode/)
  })
})

test("context copy names an explicit Magic Context folder when it is set", async () => {
  const output = new FakeOutput()
  const fileSystem = new FakeFileSystem()
  fileSystem.add("/s/context.db", "bytes")
  const cli = await buildContainer(
    { OPENCODE_SESSION_MANAGER_MAGIC_CONTEXT: "/m/mc" },
    { fileSystem, sqlite: new FakeSqlite({}), runtime: new FakeRuntime(), output },
  )
  assert.throws(() => cli.run(["context", "copy", "--from", "/s/context.db", "--to", "/t/context.db"]), /searched \/m\/mc/)
})

test("fork refuses when the recorded server answers nothing, naming the service file", async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "session-manager-fork-"))
  const server = Bun.serve({ port: 0, fetch: () => new Response('{"message":"nope"}', { status: 500 }) })
  try {
    const state = path.join(home, ".local", "state", "opencode")
    fs.mkdirSync(state, { recursive: true })
    fs.writeFileSync(path.join(state, "service.json"), JSON.stringify({ url: `http://127.0.0.1:${server.port}`, password: "pw" }))
    const runtime = new FakeRuntime()
    runtime.home = home
    const cli = await buildContainer({}, { runtime, output: new FakeOutput() })
    await assert.rejects(Promise.resolve(cli.run(["fork", "--session", "ses_a"])), /nope/)
  } finally {
    server.stop(true)
    fs.rmSync(home, { recursive: true, force: true })
  }
})

test("wrapup waits on the server and the store, sleeping between polls", async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "session-manager-rebuild-"))
  const server = Bun.serve({ port: 0, fetch: () => Response.json({ ok: true }) })
  try {
    const state = path.join(home, ".local", "state", "opencode")
    fs.mkdirSync(state, { recursive: true })
    fs.writeFileSync(path.join(state, "service.json"), JSON.stringify({ url: `http://127.0.0.1:${server.port}`, password: "pw" }))
    const runtime = new FakeRuntime()
    runtime.home = home
    let now = 0
    runtime.now = () => (now += 100_000)
    const output = new FakeOutput()
    const slept: number[] = []
    makeSyncContextStore(path.join(home, "cortexkit", "magic-context", "context.db"), {})
    const cli = await buildContainer({ XDG_STATE_HOME: path.join(home, ".local", "state") }, {
      runtime,
      output,
      timer: { sleep: async (ms: number) => void slept.push(ms) },
    })
    assert.equal(await cli.run(["context", "wrapup", "--session", "ses_a", "--data", home]), 0)
    assert.deepEqual(slept, [10_000])
  } finally {
    server.stop(true)
    fs.rmSync(home, { recursive: true, force: true })
  }
})

test("[UC-MCL-9] expands {env:HOME} from the runtime home when HOME is unset", async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "session-manager-entry-env-"))
  try {
    fs.mkdirSync(path.join(home, ".config", "opencode"), { recursive: true })
    const folder = path.join(home, "parts", "1.0.0", "node_modules", "@cortexkit", "opencode-magic-context")
    fs.writeFileSync(path.join(home, ".config", "opencode", "opencode.jsonc"), '{ "plugins": ["{env:HOME}/parts/1.0.0/node_modules/@cortexkit/opencode-magic-context"] }\n')
    const runtime = new FakeRuntime()
    runtime.home = home
    const output = new FakeOutput()
    const cli = await buildContainer({ XDG_CONFIG_HOME: path.join(home, ".config"), XDG_CACHE_HOME: path.join(home, ".cache") }, { runtime, output })
    assert.equal(await cli.run(["patches", "status", "--json"]), 0)
    assert.equal((JSON.parse(output.text()) as { loadedSpec: string | null }).loadedSpec, folder)
  } finally {
    fs.rmSync(home, { recursive: true, force: true })
  }
})

test("tui shows the Magic Context OpenCode pins and the copy it installed, asking npm only on release", async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "session-manager-tui-versions-"))
  try {
    fs.mkdirSync(path.join(home, ".config", "opencode"), { recursive: true })
    fs.writeFileSync(path.join(home, ".config", "opencode", "opencode.jsonc"), '{ "plugins": ["@cortexkit/opencode-magic-context@0.47.0"] }')
    const pkgDir = path.join(home, ".cache", "opencode", "npm", "@cortexkit", "opencode-magic-context@0.47.0", "1", "node_modules", "@cortexkit", "opencode-magic-context")
    fs.mkdirSync(pkgDir, { recursive: true })
    fs.writeFileSync(path.join(pkgDir, "package.json"), '{ "version": "0.46.1" }')
    const output = new FakeOutput()
    const fileSystem = new FakeFileSystem()
    fileSystem.add("/d/opencode.db")
    let initial: unknown = null
    let controls: BrowserControls | null = null
    const runtime = new FakeRuntime()
    runtime.home = home
    const seen: string[] = []
    const realFetch = globalThis.fetch
    globalThis.fetch = (async (url: string) => {
      seen.push(url)
      return new Response(JSON.stringify({ version: "9.9.9" }), { status: 200, headers: { "Content-Type": "application/json" } })
    }) as typeof fetch
    try {
      const cli = await buildContainer(
        {},
        {
          fileSystem,
          runtime,
          output,
          show: async (state, c) => {
            initial = state
            controls = c
          },
          sessionStore: { sessions: () => [], messageIds: () => [] },
          magicContextStore: { summary: () => ({ available: false, schemaVersion: null, sessions: {} }), formatVersion: () => null },
          sessionSyncStore: {
            formatOf: () => [],
            projects: () => [],
            hiddenRuns: () => [],
            copySessions: () => [],
            forkSessions: () => [],
            storedSession: () => null,
            health: () => ({ integrity_ok: true, foreign_keys_ok: true }),
          },
          magicContextSyncStore: {
            health: () => ({ integrity_ok: true, foreign_keys_ok: true }),
            sourceState: () => ({ harness: "opencode2", anchors: [], project: null, reach: 0 }),
            recordedProject: () => null,
            copySessions: () => ({ sessions: [], projects: [], user_memories_copied: 0 }),
            authorityManaged: () => false,
            stateOf: () => ({ compartments: 0, tags: 0, notes: 0, anchors: [] }),
            busy: () => false,
            vitals: () => ({ lastSummarizedMessageId: null, wrapup: "none", lastContextPercentage: null, lastInputTokens: null }),
          },
          identity: { resolve: () => null },
          magicContextIdentity: { identityOf: () => null },
        },
      )
      assert.equal(await cli.run(["tui", "--left-db", "/d/opencode.db"]), 0)
      assert.match(JSON.stringify(initial), /"pinned":"0\.47\.0"/)
      assert.match(JSON.stringify(initial), /"loaded":"0\.46\.1"/)
      const known = await controls!.release()
      assert.equal(known.newer, true)
      assert.deepEqual(seen, ["https://registry.npmjs.org/@cortexkit%2fopencode-magic-context/latest"])
    } finally {
      globalThis.fetch = realFetch
    }
  } finally {
    fs.rmSync(home, { recursive: true, force: true })
  }
})

test("sync copies a missing session and forks a diverged one through the container", async () => {
  const output = new FakeOutput()
  const fileSystem = new FakeFileSystem()
  for (const db of ["/s/opencode/opencode.db", "/s/cortexkit/magic-context/context.db", "/t/opencode/opencode.db", "/t/cortexkit/magic-context/context.db"]) {
    fileSystem.add(db)
  }
  const sqlite = new FakeSqlite({ onVacuum: (from, to) => fileSystem.add(to, "copy") })
  const runtime = new FakeRuntime()
  runtime.temporary = "/tmp"
  runtime.home = "/home/me"
  const source = { ses_new: "/w/new", ses_div: "/w/div" }
  const target = { ses_div: "/w/div" }
  const side = (db: string) => (db.includes("source") || db.startsWith("/s") ? source : target)
  const sourceIds: Record<string, readonly string[]> = { ses_new: ["m1", "m2"], ses_div: ["m1", "x"] }
  const targetIds: Record<string, readonly string[]> = { ses_div: ["m1", "y"] }
  const plans: SessionCopyPlan[] = []
  const forks: ForkPlan[] = []
  const cli = await buildContainer(
    {},
    {
      fileSystem,
      sqlite,
      runtime,
      output,
      reports: new FakeReportSink(),
      processes: new FakeProcessList(),
      holders: new FakeHolders(),
      sessionStore: {
        sessions: (db: string) =>
          Object.entries(side(db)).map(([id, directory]) => ({
            id,
            generation: "v2" as const,
            projectId: "global",
            parentId: null,
            forkOf: null,
            title: `title ${id}`,
            directory,
            timeCreated: 1,
            timeUpdated: 2,
            timeArchived: null,
            entries: 2,
          })),
        messageIds: (db: string, id: string) => ((db.includes("source") || db.startsWith("/s") ? sourceIds : targetIds)[id] ?? ["m1"]),
      },
      magicContextStore: { summary: () => ({ available: true, schemaVersion: 94, sessions: {} }), formatVersion: () => 94 },
      sessionSyncStore: {
        formatOf: () => ["m1"],
        projects: () => [],
        hiddenRuns: () => [],
        copySessions: (_source, _target, list) => {
          plans.push(...list)
          return list.map((plan) => ({ root: plan.root, sessions: plan.sessions.length, rows: 10 * plan.sessions.length, residual_windows_paths: 0 }))
        },
        forkSessions: (_source, _target, list) => {
          forks.push(...list)
          return list.map((plan) => ({ fork_id: plan.forkId, parent_id: plan.parentId, inherited_messages: 2, appended_messages: 1, residual_windows_paths: 0 }))
        },
        storedSession: (_db, id) => {
          if (forks.some((plan) => plan.forkId === id)) return { projectId: "p", directory: "/d", projectExists: true }
          const move = plans.flatMap((entry) => entry.sessions).find((session) => session.id === id)!
          return { projectId: "p", directory: move.directory, projectExists: true }
        },
        health: () => ({ integrity_ok: true, foreign_keys_ok: true }),
      },
      magicContextSyncStore: {
        health: () => ({ integrity_ok: true, foreign_keys_ok: true }),
        sourceState: () => ({ harness: "opencode2" as const, anchors: ["m1"], project: "dir:src", reach: 5 }),
        recordedProject: () => null,
        copySessions: (_from, _to, copies, options) => ({
          sessions: copies.map((entry) => ({
            id: entry.copy.id,
            compartments: 1,
            tags: 2,
            notes: 0,
            memories_copied: 1,
            memories_already_there: 0,
            history_rows: 3,
            residual_windows_paths: 0,
          })),
          projects: options.projects.map((merge) => ({ from: merge.from, to: merge.to, memories_copied: 1, memories_already_there: 0, verifications: 0, notes: 0, primers: 0, dream_runs: 0, retrospective_windows: 0, skipped: null })),
          user_memories_copied: 0,
        }),
        authorityManaged: () => false,
        stateOf: () => ({ compartments: 1, tags: 2, notes: 0, anchors: ["m1"] }),
        busy: () => false,
        vitals: () => ({ lastSummarizedMessageId: null, wrapup: "none", lastContextPercentage: null, lastInputTokens: null }),
      },
      magicContextRelease: {
        installed: () => ({ version: "0.47.0", latestFormat: 94, packageDirectory: "/x" }),
        upgrade: () => ({ ok: true as const, format: 94 }),
        searched: () => [],
      },
      identity: { resolve: (directory: string) => ({ id: "p", worktree: directory, vcs: "git" as const, real: directory }) },
      magicContextIdentity: { identityOf: () => null },
      storeLock: new FakeStoreLock(),
    },
  )
  assert.equal(await cli.run(["sync", "--from", "/s", "--to", "/t", "--all", "--diverged", "fork"]), 0)
  const report = JSON.parse(output.text()) as { sessions: readonly { id: string; action: string }[] }
  assert.deepEqual(
    report.sessions.map((session) => [session.id, session.action]),
    [
      ["ses_new", "copy"],
      ["ses_div", "fork"],
    ],
  )
})

test("context sync copies a session's Magic Context state through the container", async () => {
  const output = new FakeOutput()
  const fileSystem = new FakeFileSystem()
  for (const db of ["/s/opencode/opencode.db", "/s/cortexkit/magic-context/context.db", "/t/opencode/opencode.db", "/t/cortexkit/magic-context/context.db"]) {
    fileSystem.add(db)
  }
  const sqlite = new FakeSqlite({ onVacuum: (from, to) => fileSystem.add(to, "copy") })
  const runtime = new FakeRuntime()
  runtime.temporary = "/tmp"
  runtime.home = "/home/me"
  const source = { ses_a: "/w/a" }
  const target = { ses_a: "/w/a" }
  const side = (db: string) => (db.includes("source") || db.startsWith("/s") ? source : target)
  const formats: Record<string, number | null> = { "/s/context.db": 94, "/t/context.db": 94 }
  const cli = await buildContainer(
    {},
    {
      fileSystem,
      sqlite,
      runtime,
      output,
      reports: new FakeReportSink(),
      processes: new FakeProcessList(),
      holders: new FakeHolders(),
      sessionStore: {
        sessions: (db: string) =>
          Object.entries(side(db)).map(([id, directory]) => ({
            id,
            generation: "v2" as const,
            projectId: "p",
            parentId: null,
            forkOf: null,
            title: id,
            directory,
            timeCreated: 1,
            timeUpdated: 2,
            timeArchived: null,
            entries: 2,
          })),
        messageIds: () => ["m1", "m2"],
      },
      magicContextStore: {
        summary: () => ({
          available: true,
          schemaVersion: 94,
          sessions: { ses_a: { compartments: 1, tags: 1, lastTag: 1, notes: 0, memoriesOriginated: 0, project: "dir:src" } },
        }),
        formatVersion: (db: string) => (Object.hasOwn(formats, db) ? formats[db]! : null),
      },
      sessionSyncStore: {
        formatOf: () => ["m1"],
        projects: () => [],
        hiddenRuns: () => [],
        copySessions: () => [],
        forkSessions: () => [],
        storedSession: () => null,
        health: () => ({ integrity_ok: true, foreign_keys_ok: true }),
      },
      magicContextSyncStore: {
        health: () => ({ integrity_ok: true, foreign_keys_ok: true }),
        sourceState: () => ({ harness: "opencode2" as const, anchors: ["m1"], project: "dir:src", reach: 5 }),
        recordedProject: () => null,
        copySessions: (_from, _to, planned, options) => ({
          sessions: planned.map((entry) => ({
            id: entry.copy.id,
            compartments: 1,
            tags: 2,
            notes: 0,
            memories_copied: 1,
            memories_already_there: 0,
            history_rows: 3,
            residual_windows_paths: 0,
          })),
          projects: options.projects.map((merge) => ({ from: merge.from, to: merge.to, memories_copied: 1, memories_already_there: 0, verifications: 0, notes: 0, primers: 0, dream_runs: 0, retrospective_windows: 0, skipped: null })),
          user_memories_copied: 0,
        }),
        authorityManaged: () => false,
        stateOf: () => ({ compartments: 1, tags: 2, notes: 0, anchors: ["m1"] }),
        busy: () => false,
        vitals: () => ({ lastSummarizedMessageId: null, wrapup: "none", lastContextPercentage: null, lastInputTokens: null }),
      },
      magicContextRelease: {
        installed: () => ({ version: "x", latestFormat: 94, packageDirectory: "/x" }),
        upgrade: () => ({ ok: true as const, format: 94 }),
        searched: () => [],
      },
      identity: { resolve: () => ({ id: "p", worktree: "/w/a", vcs: "git" as const, real: "/w/a" }) },
      magicContextIdentity: { identityOf: () => null },
      storeLock: new FakeStoreLock(),
    },
  )
  assert.equal(await cli.run(["context", "sync", "--from", "/s", "--to", "/t", "--all"]), 0)
  assert.match(output.text(), /ses_a/)
  assert.match(output.text(), /copied/)
})

test("relocate moves a session to its mapped folder through the container", async () => {
  const output = new FakeOutput()
  const fileSystem = new FakeFileSystem()
  fileSystem.add("/d/opencode/opencode.db")
  fileSystem.add("/d/cortexkit/magic-context/context.db")
  fileSystem.add("/new/rel")
  const sqlite = new FakeSqlite({ onVacuum: (from, to) => fileSystem.add(to, "copy") })
  const runtime = new FakeRuntime()
  runtime.temporary = "/tmp"
  runtime.home = "/home/me"
  const cli = await buildContainer(
    {},
    {
      fileSystem,
      sqlite,
      runtime,
      output,
      reports: new FakeReportSink(),
      processes: new FakeProcessList(),
      holders: new FakeHolders(),
      sessionStore: {
        sessions: () => [
          {
            id: "ses_a",
            generation: "v2",
            projectId: "p_old",
            parentId: null,
            forkOf: null,
            title: "title ses_a",
            directory: "/old/rel",
            timeCreated: 1,
            timeUpdated: 2,
            timeArchived: null,
            entries: 1,
          },
        ],
        messageIds: () => [],
      },
      magicContextStore: { summary: () => ({ available: true, schemaVersion: 94, sessions: {} }), formatVersion: () => 94 },
      sessionSyncStore: {
        formatOf: () => [],
        projects: () => [],
        hiddenRuns: () => [],
        copySessions: () => [],
        forkSessions: () => [],
        storedSession: () => ({ projectId: "p_new", directory: "/new/rel", projectExists: true }),
        health: () => ({ integrity_ok: true, foreign_keys_ok: true }),
      },
      relocationStore: {
        moveSessions: (_db, moves) => moves.length,
        rewriteText: () => ({ rows: { session_message: 3 }, residual: {}, kept: { project: 1 } }),
      },
      magicContextSyncStore: {
        health: () => ({ integrity_ok: true, foreign_keys_ok: true }),
        sourceState: () => ({ harness: null, anchors: [], project: null, reach: 0 }),
        recordedProject: () => null,
        copySessions: () => ({ sessions: [], projects: [], user_memories_copied: 0 }),
        authorityManaged: () => false,
        stateOf: () => ({ compartments: 0, tags: 0, notes: 0, anchors: [] }),
        busy: () => false,
        vitals: () => {
          throw new Error("not used")
        },
      },
      magicContextRelocationStore: {
        relink: () => 0,
        rewriteText: () => ({ rows: { compartments: 1 }, residual: {}, kept: {}, memory_conflicts: 0, snapshots_cleared: 0 }),
      },
      identity: { resolve: (directory: string) => (directory === "/new/rel" ? { id: "p_new", worktree: "/new/rel", vcs: "git" as const, real: "/new/rel" } : null) },
      magicContextIdentity: { identityOf: () => null },
      storeLock: new FakeStoreLock(),
    },
  )
  assert.equal(await cli.run(["relocate", "--data", "/d", "--map", "/old=/new", "--all"]), 0)
  assert.match(output.text(), /Relocated: 1 sessions/)})

