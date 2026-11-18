// LIVE tier: restore-after-reconnect guard on the real OpenCode 2.3.0 TUI.
//
// A disposable isolated host (private XDG dirs, plugin built from dist/ and
// installed as in production) fronts a fault proxy; the real TUI attaches
// through the proxy (`--server <fp> --session S`) in a pane of a real,
// private Herdr server (socket under os.tmpdir(), never the user's Herdr).
// Titles are Herdr's `terminal_title` for the pane: `OC | <title>` on the
// session route, `OpenCode` on home (spike evidence S1–S4, plan
// 2026-11-16-22-17).
//
// - it1 [UC-R1]: `stall-then-fail` → one 503 on the re-sync GET, route drops
//   home, the guard verifies (one-shot failure consumed, so verify resolves)
//   and navigates back: title returns to `OC | <title>` within WINDOW + 16 s,
//   and the proxy log shows the 503 plus a later 200 for S.
// - it2 [UC-R2N]: `pass`, user-style home via the default keybind chord
//   `ctrl+x n` sent as ONE `send-keys` call (split sends miss the leader
//   timeout) → title becomes `OpenCode` and stays it for 20 s (no reconnect,
//   so the guard stays quiet).
// - it3 [UC-R3N]: S removed beforehand via `session.remove`,
//   `stall-then-404` → the TUI starts home and stays `OpenCode` for 20 s
//   (verify would reject SessionNotFoundError → no restore).
// - it4 [UC-R3N]: S removed while the event stream is stalled, so the route
//   really is a session the guard watched; `stall-then-404` → the re-sync
//   eats the one-shot 404 and the route goes home, the guard verifies
//   against the upstream and gets the real 404 → stays `OpenCode` for 20 s.
//   The diagnostic build's capture must hold that verify's `verify-error`.
import { afterAll, beforeAll, describe, expect, it } from "bun:test"
import { appendFile, mkdir, mkdtemp, readFile, readdir, writeFile } from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { startIsolatedHost, type IsolatedHost } from "@test/support/live/isolated-host"
import { removeTemporary, requireOpenCode, run } from "@test/support/live/process"
import { startFaultProxy, type FaultProxy } from "@test/support/fault-proxy"

const executable = Bun.which("herdr")
const SESSION = `osm-live-${process.pid}`
/** Reconnect-adjacency window of the guard (domain ReconnectRestore.WINDOW). */
const WINDOW_MS = 10_000
const EVIDENCE = process.env["OPENCODE_SM_EVIDENCE"] ?? path.join(os.tmpdir(), "osm-reconnect-live-evidence")
// The diagnostic build's baked capture folder (`src/main/tui-container.ts`,
// `RESTORE_DIAGNOSTICS_FOLDER`): one `<pid>.jsonl` per TUI process. Used only
// on the never-merged branch `chore-restore-diagnostics`, read here as evidence
// and never written by this test.
const DIAG_FOLDER =
  "/private/var/folders/_m/jyv5nmsn4y305mjjcm_4fq240000gn/T/opencode/ses_e1d98da34ffeuTvX4mEcQYh0R7/home-reset-capture/diag"

let host: IsolatedHost | undefined
let herdrHome = ""
let server: ReturnType<typeof Bun.spawn> | undefined
const panes: string[] = []
const proxies: FaultProxy[] = []

/** The environment of every Herdr command: the private config folder, and no trace of the Herdr this test may run in. */
function herdrEnvironment(): Record<string, string> {
  const environment = Object.fromEntries(
    Object.entries(process.env).filter((entry): entry is [string, string] => typeof entry[1] === "string" && !entry[0].startsWith("HERDR_")),
  )
  return { ...environment, XDG_CONFIG_HOME: herdrHome }
}

async function herdr(...args: string[]) {
  const result = await run([executable!, "--session", SESSION, ...args], { env: herdrEnvironment(), timeoutMs: 30_000 })
  if (result.exitCode !== 0) throw new Error(`herdr ${args.join(" ")} failed: ${result.stdout}${result.stderr}`)
  // `pane run` and `pane send-keys` answer nothing on success.
  return (result.stdout.trim() ? JSON.parse(result.stdout) : { result: {} }) as { result: Record<string, any> }
}

async function terminalTitle(paneID: string): Promise<string | null> {
  const pane = (await herdr("pane", "get", paneID)).result["pane"] as { terminal_title?: string | null }
  return pane.terminal_title ?? null
}

async function logTitle(runName: string, line: string): Promise<void> {
  await appendFile(path.join(EVIDENCE, `live-${runName}-titles.log`), `${line}\n`)
}

/** Poll `terminal_title` until `want` holds; throws on timeout. Returns the elapsed ms. */
async function untilTitle(paneID: string, runName: string, want: (title: string | null) => boolean, timeoutMs: number, pollMs = 250): Promise<number> {
  const start = Date.now()
  for (;;) {
    const title = await terminalTitle(paneID).catch(() => null)
    await logTitle(runName, `${Date.now()} title=${title}`)
    if (want(title)) return Date.now() - start
    if (Date.now() - start > timeoutMs) throw new Error(`timed out after ${timeoutMs} ms waiting for title; last=${title}`)
    await Bun.sleep(pollMs)
  }
}

async function createTitledSession(title: string): Promise<string> {
  const created = await host!.opencode(["api", "session.create", "-d", JSON.stringify({ location: { directory: host!.workspace } })])
  expect(created.exitCode).toBe(0)
  const sessionID = (JSON.parse(created.stdout) as { data: { id: string } }).data.id
  const renamed = await host!.opencode(["api", "session.update", "--param", `sessionID=${sessionID}`, "-d", JSON.stringify({ title })])
  expect({ exitCode: renamed.exitCode, output: renamed.output }).toMatchObject({ exitCode: 0 })
  return sessionID
}

async function startTuiInNewPane(sessionID: string, fpUrl: string, label: string): Promise<string> {
  const script = path.join(herdrHome, `${label}.sh`)
  const exports = Object.entries(host!.environment)
    .filter(([name]) => /^[A-Z_][A-Z0-9_]*$/.test(name) && !name.startsWith("HERDR_"))
    .map(([name, value]) => `export ${name}='${value.replaceAll("'", "'\\''")}'`)
  await writeFile(script, [...exports, `cd '${host!.workspace}'`, `exec '${requireOpenCode()}' --server ${fpUrl} --session ${sessionID}`, ""].join("\n"))
  const created = await herdr("workspace", "create", "--cwd", host!.workspace, "--label", label, "--no-focus")
  const paneID = created.result["root_pane"].pane_id as string
  await herdr("pane", "run", paneID, `sh '${script}'`)
  panes.push(paneID)
  return paneID
}

async function stopPane(paneID: string): Promise<void> {
  await herdr("pane", "send-keys", paneID, "ctrl+c").catch(() => undefined)
}

interface CapturedLine {
  readonly file: string
  readonly line: string
  readonly record: Record<string, unknown>
}

/** Every line of every capture file, read defensively: a missing folder or an unreadable file is just no line. */
async function readCapture(): Promise<CapturedLine[]> {
  const files = await readdir(DIAG_FOLDER).catch((): string[] => [])
  const captured: CapturedLine[] = []
  for (const file of files.filter((name) => name.endsWith(".jsonl")).sort()) {
    const text = await readFile(path.join(DIAG_FOLDER, file), "utf8").catch(() => "")
    for (const line of text.split("\n")) {
      if (line.trim() === "") continue
      let record: Record<string, unknown> = {}
      try {
        record = JSON.parse(line) as Record<string, unknown>
      } catch {
        // A garbled line is still quoted in the failure message.
      }
      captured.push({ file, line, record })
    }
  }
  return captured
}

/** The error facts of a captured line as one searchable text: the real 404 carries `SessionNotFoundError` in its `tag`. */
function errorText(record: Record<string, unknown>): string {
  const error = record["error"]
  return error === undefined || error === null ? "" : JSON.stringify(error)
}

/** The evidence the capture must hold: a rejected verify whose error is the real `SessionNotFoundError`. */
function isNotFoundLine(record: Record<string, unknown>): boolean {
  const rejected = record["kind"] === "verify-error" || (record["kind"] === "resync-result" && record["ok"] === false)
  return rejected && errorText(record).includes("SessionNotFoundError")
}

/**
 * The capture's evidence that the guard's verify really reached the server and
 * was rejected with the real `SessionNotFoundError`. Evidence only: one read,
 * never a retry, never a wait — a `deleted`-only capture fails the test with
 * every captured line that names this session quoted in the message.
 */
async function assertVerifyRecorded(sessionID: string): Promise<void> {
  const captured = await readCapture()
  const found = captured.some((entry) => entry.record["sessionID"] === sessionID && isNotFoundLine(entry.record))
  if (found) return
  const own = captured.filter((entry) => entry.line.includes(sessionID)).map((entry) => `${entry.file}: ${entry.line}`)
  const inventory = captured.map((entry) => `${entry.file}: ${String(entry.record["kind"])}`)
  const message = [
    `no verify-error carrying SessionNotFoundError for ${sessionID} in ${DIAG_FOLDER}`,
    own.length > 0 ? `lines naming ${sessionID}:\n${own.join("\n")}` : `no captured line names ${sessionID}`,
    `every captured line (${captured.length}):\n${inventory.join("\n") || "(none)"}`,
  ].join("\n")
  const missing: boolean = !found
  expect(missing, message).toBe(false)
}

describe.skipIf(!executable)("restore after reconnect home-reset (live guard)", () => {
  beforeAll(async () => {
    await mkdir(EVIDENCE, { recursive: true })
    await writeFile(path.join(EVIDENCE, "live-it1-titles.log"), "")
    await writeFile(path.join(EVIDENCE, "live-it2-titles.log"), "")
    await writeFile(path.join(EVIDENCE, "live-it3-titles.log"), "")
    await writeFile(path.join(EVIDENCE, "live-it4-titles.log"), "")
    host = await startIsolatedHost("opencode-session-manager-reconnect-")
    // Unix socket paths are limited to ~108 bytes, so Herdr's folder stays short.
    herdrHome = await mkdtemp(path.join(os.tmpdir(), "osm-h-"))
    await writeFile(path.join(herdrHome, "config.toml"), "")
    server = Bun.spawn([executable!, "--session", SESSION, "server"], {
      env: herdrEnvironment(),
      stdin: "ignore",
      stdout: "ignore",
      stderr: "ignore",
    })
    const deadline = Date.now() + 30_000
    while ((await run([executable!, "--session", SESSION, "status", "server"], { env: herdrEnvironment() })).exitCode !== 0) {
      if (Date.now() > deadline) throw new Error("the test's Herdr server did not start")
      await Bun.sleep(200)
    }
  }, 180_000)

  afterAll(async () => {
    for (const paneID of panes) await stopPane(paneID)
    for (const proxy of proxies) proxy.stop()
    if (executable && herdrHome) await run([executable, "session", "stop", SESSION], { env: herdrEnvironment(), timeoutMs: 30_000 })
    server?.kill()
    await server?.exited
    await host?.stop()
    await removeTemporary(herdrHome)
  }, 120_000)

  it("restores the session after a stall-then-503 reconnect home-reset [UC-R1]", async () => {
    const title = "Reconnect restore live R1"
    const expected = `OC | ${title}`
    const sessionID = await createTitledSession(title)
    const proxy = startFaultProxy({ upstream: host!.url, targetSessionID: sessionID })
    proxies.push(proxy)
    // Start stalled (initial REST syncs pass, only the event stream stalls),
    // wait for a stable session route, then arm the one-shot 503 — exactly the
    // spike shape. Arming first would spend the 503 on the initial session
    // load and the TUI would start home.
    proxy.setMode("stall")
    const paneID = await startTuiInNewPane(sessionID, proxy.url, "live-r1")

    await untilTitle(paneID, "it1", (seen) => seen === expected, 90_000, 1_000)
    proxy.setMode("stall-then-fail")
    await logTitle("it1", `${Date.now()} armed-stall-then-fail`)

    // The 45 s watchdog fires on the stalled stream; the reconnect's re-sync
    // GET fails once with 503.
    const targetPath = `/api/session/${sessionID}`
    let failedAt = 0
    {
      const deadline = Date.now() + 150_000
      for (;;) {
        const hit = proxy.requests().find((entry) => entry.method === "GET" && entry.path === targetPath && entry.status === 503)
        if (hit) {
          failedAt = hit.ts
          break
        }
        if (Date.now() > deadline) throw new Error(`no 503 for ${targetPath}; requests=${JSON.stringify(proxy.requests())}`)
        await Bun.sleep(500)
      }
      await logTitle("it1", `${Date.now()} fp-503 ts=${failedAt}`)
    }

    // Home-reset, then the guard's verify (500 ms first backoff) resolves and
    // navigates back within WINDOW + 16 s of the reset.
    await untilTitle(paneID, "it1", (seen) => seen === "OpenCode", 60_000)
    const wentHomeAt = Date.now()
    await logTitle("it1", `${wentHomeAt} home-observed`)
    await untilTitle(paneID, "it1", (seen) => seen === expected, WINDOW_MS + 16_000)
    expect(Date.now() - wentHomeAt).toBeLessThanOrEqual(WINDOW_MS + 16_000)

    const later200 = proxy.requests().find((entry) => entry.method === "GET" && entry.path === targetPath && entry.status === 200 && entry.ts > failedAt)
    expect(later200).toBeDefined()
    expect(proxy.requests().filter((entry) => entry.method === "GET" && entry.path === targetPath && entry.status === 503)).toHaveLength(1)

    await writeFile(path.join(EVIDENCE, "live-it1-fp.jsonl"), proxy.requests().map((entry) => JSON.stringify(entry)).join("\n") + "\n")
    console.log(`reconnect-restore-evidence ${JSON.stringify({ it: 1, sessionID, failedAt, wentHomeAt, expected })}`)
    await stopPane(paneID)
    proxy.stop()
  }, 400_000)

  it("leaves a user-style home alone when no reconnect happened [UC-R2N]", async () => {
    const title = "Reconnect restore live R2"
    const expected = `OC | ${title}`
    const sessionID = await createTitledSession(title)
    const proxy = startFaultProxy({ upstream: host!.url, targetSessionID: sessionID })
    proxies.push(proxy)
    proxy.setMode("pass")
    const paneID = await startTuiInNewPane(sessionID, proxy.url, "live-r2")

    await untilTitle(paneID, "it2", (seen) => seen === expected, 90_000, 1_000)

    // Age out the TUI's initial `server.connected` (it arrives ≈ mount time;
    // a home within WINDOW of it is a specified restore, not UC-R2N). Under
    // full-tier load the mount itself is slow, so anchor the wait at the
    // observed mount, not at pane start.
    await Bun.sleep(WINDOW_MS + 2_000)

    // The default leader is ctrl+x, session.new is <leader>n: one send-keys
    // call delivers the chord (split sends miss the leader timeout).
    await herdr("pane", "send-keys", paneID, "ctrl+x", "n")
    await untilTitle(paneID, "it2", (seen) => seen === "OpenCode", 30_000)

    const settledAt = Date.now()
    const deadline = settledAt + 20_000
    while (Date.now() < deadline) {
      const seen = await terminalTitle(paneID).catch(() => null)
      await logTitle("it2", `${Date.now()} title=${seen}`)
      expect(seen).toBe("OpenCode")
      await Bun.sleep(1_000)
    }

    const bad = proxy.requests().filter((entry) => entry.status === 503 || entry.status === 404)
    expect(bad).toEqual([])

    await writeFile(path.join(EVIDENCE, "live-it2-fp.jsonl"), proxy.requests().map((entry) => JSON.stringify(entry)).join("\n") + "\n")
    console.log(`reconnect-restore-evidence ${JSON.stringify({ it: 2, sessionID, settledAt })}`)
    await stopPane(paneID)
    proxy.stop()
  }, 180_000)

  it("leaves a deleted session home when the verify 404s [UC-R3N]", async () => {
    const title = "Reconnect restore live R3"
    const sessionID = await createTitledSession(title)
    const removed = await host!.opencode(["api", "session.remove", "--param", `sessionID=${sessionID}`])
    expect(removed.exitCode).toBe(0)
    const gone = await host!.opencode(["api", "session.get", "--param", `sessionID=${sessionID}`])
    expect(gone.exitCode).not.toBe(0)

    const proxy = startFaultProxy({ upstream: host!.url, targetSessionID: sessionID })
    proxies.push(proxy)
    proxy.setMode("stall-then-404")
    const paneID = await startTuiInNewPane(sessionID, proxy.url, "live-r3")

    // A removed session never mounts its route: the TUI starts home.
    await untilTitle(paneID, "it3", (seen) => seen === "OpenCode", 90_000, 1_000)

    const settledAt = Date.now()
    const deadline = settledAt + 20_000
    while (Date.now() < deadline) {
      const seen = await terminalTitle(paneID).catch(() => null)
      await logTitle("it3", `${Date.now()} title=${seen}`)
      expect(seen).toBe("OpenCode")
      await Bun.sleep(1_000)
    }

    await writeFile(path.join(EVIDENCE, "live-it3-fp.jsonl"), proxy.requests().map((entry) => JSON.stringify(entry)).join("\n") + "\n")
    console.log(`reconnect-restore-evidence ${JSON.stringify({ it: 3, sessionID, settledAt })}`)
    await stopPane(paneID)
    proxy.stop()
  }, 180_000)

  it("leaves a session that vanished during the stall home when the verify 404s [UC-R3N]", async () => {
    const title = "Reconnect restore live R4"
    const expected = `OC | ${title}`
    const sessionID = await createTitledSession(title)
    const proxy = startFaultProxy({ upstream: host!.url, targetSessionID: sessionID })
    proxies.push(proxy)
    // Mount stalled (the initial REST syncs pass, only the event stream
    // stalls like it1): the session route is up, and while the stream is
    // stalled no `session.deleted` can reach the TUI, so the guard really
    // sees a session vanish.
    proxy.setMode("stall")
    const paneID = await startTuiInNewPane(sessionID, proxy.url, "live-r4")

    await untilTitle(paneID, "it4", (seen) => seen === expected, 90_000, 1_000)

    // Arm the one-shot 404 for the target GET, then remove the session. The
    // 45 s watchdog fires the reconnect; the re-sync's GET eats the one-shot
    // 404 and the route goes home. The guard starts a verify (the
    // session→home transition is inside WINDOW and the TUI never saw the
    // deletion), and that GET passes through to the upstream, whose real 404
    // is the SessionNotFoundError the capture must hold.
    proxy.setMode("stall-then-404")
    const removed = await host!.opencode(["api", "session.remove", "--param", `sessionID=${sessionID}`])
    expect(removed.exitCode).toBe(0)
    const removedAt = Date.now()
    await logTitle("it4", `${removedAt} session-removed`)

    await untilTitle(paneID, "it4", (seen) => seen === "OpenCode", 150_000)

    const settledAt = Date.now()
    const deadline = settledAt + 20_000
    while (Date.now() < deadline) {
      const seen = await terminalTitle(paneID).catch(() => null)
      await logTitle("it4", `${Date.now()} title=${seen}`)
      expect(seen).toBe("OpenCode")
      await Bun.sleep(1_000)
    }

    // The one-shot 404 (the re-sync) and the verify's upstream 404; the route
    // never loads the removed session successfully again.
    const targetPath = `/api/session/${sessionID}`
    const targetGets = proxy.requests().filter((entry) => entry.method === "GET" && entry.path === targetPath)
    const notFounds = targetGets.filter((entry) => entry.status === 404)
    expect(notFounds.length).toBeGreaterThanOrEqual(2)
    const first404 = notFounds[0]!
    expect(targetGets.filter((entry) => entry.status === 200 && entry.ts > first404.ts)).toEqual([])

    await assertVerifyRecorded(sessionID)

    await writeFile(path.join(EVIDENCE, "live-it4-fp.jsonl"), proxy.requests().map((entry) => JSON.stringify(entry)).join("\n") + "\n")
    console.log(`reconnect-restore-evidence ${JSON.stringify({ it: 4, sessionID, removedAt, settledAt })}`)
    await stopPane(paneID)
    proxy.stop()
  }, 400_000)
})
