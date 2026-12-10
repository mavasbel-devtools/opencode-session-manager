import { afterEach, beforeEach, describe, expect, it } from "bun:test"
import { cpSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs"
import path from "node:path"
import type { FilesPort } from "@session-manager/domain/ports/outbound/FilesPort"
import type { CliEnvironment } from "@session-manager/infrastructure/adapters/inbound/cli/CompactCliAdapter"
import { buildContainer } from "@session-manager/main/cli-container"
import { patchesPlatformAdapters } from "@session-manager/main/cli/platform"
import { createPatchCommands } from "@session-manager/main/patches-container"
import { resolvePatchPaths } from "@session-manager/main/cli/patches-paths"
import { PATCHES } from "@session-manager/domain/patch-definitions/index"
import { FakeOutput } from "@test/support/maintenance/fakes/output"
import { currentPlatform } from "@test/support/platform"
import { Sandbox, FIXTURES } from "@test/support/patches/sandbox"
import { LocalRegistry, tarball } from "@test/support/patches/registry"

let box: Sandbox
beforeEach(() => {
  box = new Sandbox()
})
afterEach(() => box.dispose())

describe("resolvePatchPaths", () => {
  it("uses the XDG defaults under HOME, Magic Context's log rule, and the system tools", () => {
    expect(resolvePatchPaths({}, "/home/u")).toEqual({
      installations: "/home/u/.cache/opencode/npm/@cortexkit",
      opencodeConfig: "/home/u/.config/opencode/opencode.jsonc",
      tuiConfig: "/home/u/.config/opencode/tui.jsonc",
      magicContextConfig: "/home/u/.config/cortexkit/magic-context.jsonc",
      magicContextLog: "/tmp/opencode2/magic-context/magic-context.log",
      backups: "/home/u/.local/share/opencode-session-manager/patches/backups",
      auditLog: "/home/u/.local/state/opencode-session-manager/patches/audit.log",
      state: "/home/u/.local/state/opencode-session-manager/patches",
      notifyCommand: undefined,
      proc: "/proc",
      installs: "/home/u/.local/share/opencode-session-manager/patches/installs",
      derivedReleases: "/home/u/.local/share/opencode-session-manager/patches/derived-releases.json",
      evidence: "/home/u/.local/state/opencode-session-manager/patches/evidence",
      lock: "/home/u/.local/state/opencode-session-manager/patches/follow.lock",
      registry: "https://registry.npmjs.org",
      npmCache: "/home/u/.npm/_cacache",
      opencode: "opencode",
      service: "/home/u/.local/state/opencode/service.json",
      sandboxes: "/tmp",
      timing: { timeoutMs: 120_000, pollMs: 2_000, settleMs: 5_000 },
    })
  })

  it("follows the environment", () => {
    const paths = resolvePatchPaths(
      { XDG_CACHE_HOME: "/c", XDG_CONFIG_HOME: "/f", XDG_DATA_HOME: "/d", XDG_STATE_HOME: "/s", TMPDIR: "/t", OPENCODE_SESSION_MANAGER_PATCHES_NOTIFY_BIN: "/n", OPENCODE_SESSION_MANAGER_PATCHES_PROC: "/p" },
      "/home/u",
    )
    expect([paths.installations, paths.opencodeConfig, paths.backups, paths.auditLog, paths.magicContextLog, paths.notifyCommand, paths.proc]).toEqual([
      "/c/opencode/npm/@cortexkit",
      "/f/opencode/opencode.jsonc",
      "/d/opencode-session-manager/patches/backups",
      "/s/opencode-session-manager/patches/audit.log",
      "/t/opencode2/magic-context/magic-context.log",
      "/n",
      "/p",
    ])
    expect(resolvePatchPaths({ MAGIC_CONTEXT_LOG_PATH: "  /x/mc.log ", TMPDIR: "/t" }, "/h").magicContextLog).toBe("/x/mc.log")
    const follow = resolvePatchPaths(
      { XDG_STATE_HOME: "/s", TMPDIR: "/t", OPENCODE_SESSION_MANAGER_PATCHES_REGISTRY: "http://r", OPENCODE_SESSION_MANAGER_PATCHES_OPENCODE_BIN: "/oc", OPENCODE_SESSION_MANAGER_PATCHES_TIMEOUT_MS: "1500", OPENCODE_SESSION_MANAGER_PATCHES_SETTLE_MS: "20" },
      "/h",
    )
    expect([follow.registry, follow.opencode, follow.service, follow.sandboxes, follow.timing]).toEqual(["http://r", "/oc", "/s/opencode/service.json", "/t", { timeoutMs: 1500, pollMs: 1500, settleMs: 20 }])
    expect(resolvePatchPaths({ OPENCODE_SESSION_MANAGER_PATCHES_TIMEOUT_MS: "soon", OPENCODE_SESSION_MANAGER_PATCHES_SETTLE_MS: "-1" }, "/h").timing).toEqual({ timeoutMs: 120_000, pollMs: 2_000, settleMs: 5_000 })
    expect(resolvePatchPaths({ MAGIC_CONTEXT_LOG_PATH: "   " }, "/h").magicContextLog).toBe("/tmp/opencode2/magic-context/magic-context.log")
  })
})

describe("composition", () => {
  it("wires every command", async () => {
    box.install("0.47.0")
    box.pin("0.47.0")
    const commands = createPatchCommands(
      resolvePatchPaths(box.env() as CliEnvironment, box.home),
      PATCHES,
      await patchesPlatformAdapters(currentPlatform(), { proc: "/proc", notifyCommand: undefined }),
      {},
    )
    expect(Object.keys(commands).sort()).toEqual(["apply", "check", "effect", "follow", "inspect", "notify", "rollback", "status", "undo"])
    expect((await commands.check.check()).problems.map((p) => p.state)).toEqual(["not-applied", "unchecked-version", "unchecked-version", "unchecked-version", "unchecked-version"])
  })

  it("lets a declared seam wrap the files adapter", async () => {
    box.install("0.47.0")
    box.pin("0.47.0")
    const reads: string[] = []
    const output = new FakeOutput()
    const cli = await buildContainer(box.env() as CliEnvironment, {
      output,
      patches: {
        files: (real: FilesPort) => ({
          read: async (file: string) => (reads.push(file), real.read(file)),
          replace: (file: string, bytes: Uint8Array) => real.replace(file, bytes),
          list: (directory: string, extension: string) => real.list(directory, extension),
        }),
      },
    })
    await cli.run(["patches", "status"])
    expect(reads.map((file) => path.basename(file))).toEqual(["server-50hvkg3v.js", "index-m5fe6jch.js"])
  })

  it("rolls the entries back through the container, keeping both backup labels", async () => {
    box.pin("1.0.0")
    writeFileSync(
      path.join(box.config, "opencode", "tui.jsonc"),
      '{\n  "plugins": [\n    "@cortexkit/opencode-magic-context@1.0.0",\n  ],\n}\n',
    )
    const paths = resolvePatchPaths(box.env() as CliEnvironment, box.home)
    mkdirSync(paths.state, { recursive: true })
    const previous = { opencode: "@cortexkit/opencode-magic-context@0.9.0", tui: "@cortexkit/opencode-magic-context@0.9.0" }
    writeFileSync(path.join(paths.state, "follow-previous-entry"), JSON.stringify(previous))
    const output = new FakeOutput()
    const cli = await buildContainer(box.env() as CliEnvironment, { output })
    expect(await cli.run(["patches", "follow", "--rollback", "--json"])).toBe(0)
    const report = JSON.parse(output.text()) as { outcome: string; to: string | null }
    expect([report.outcome, report.to]).toEqual(["rolled-back", previous.opencode])
    const backups: string[] = []
    const walk = (directory: string): void => {
      for (const entry of readdirSync(directory, { withFileTypes: true })) {
        const full = path.join(directory, entry.name)
        if (entry.isDirectory()) walk(full)
        else backups.push(full)
      }
    }
    walk(paths.backups)
    expect(backups.some((file) => file.includes("opencode.jsonc@"))).toBe(true)
    expect(backups.some((file) => file.includes("tui.jsonc@"))).toBe(true)
  })

  it("rolls back a previous entry that is not valid JSON", async () => {
    box.pin("1.0.0")
    const paths = resolvePatchPaths(box.env() as CliEnvironment, box.home)
    mkdirSync(paths.state, { recursive: true })
    writeFileSync(path.join(paths.state, "follow-previous-entry"), "{oops")
    const output = new FakeOutput()
    const cli = await buildContainer(box.env() as CliEnvironment, { output })
    expect(await cli.run(["patches", "follow", "--rollback", "--json"])).toBe(0)
    const report = JSON.parse(output.text()) as { outcome: string; to: string | null }
    expect([report.outcome, report.to]).toEqual(["rolled-back", "{oops"])
  })

  it("stages a published version through the container with the seam installer", async () => {
    box.pin("1.0.0")
    const server = Bun.serve({
      port: 0,
      fetch: () =>
        Response.json({
          "dist-tags": { latest: "0.49.99" },
          versions: { "0.49.99": { dist: { integrity: "sha512-abc" } } },
        }),
    })
    try {
      const root = path.join(box.home, "staged-root")
      mkdirSync(path.join(root, "dist"), { recursive: true })
      const output = new FakeOutput()
      const cli = await buildContainer(
        box.env({
          OPENCODE_SESSION_MANAGER_PATCHES_REGISTRY: `http://127.0.0.1:${server.port}`,
          OPENCODE_SESSION_MANAGER_PATCHES_NOTIFY_BIN: "/usr/bin/true",
        }) as CliEnvironment,
        {
          output,
          patches: { installer: () => ({ install: async () => ({ root, version: "0.49.99", integrity: "sha512-abc" }) }) },
        },
      )
      expect(await cli.run(["patches", "follow", "--version", "0.49.99", "--json"])).toBe(1)
      const report = JSON.parse(output.text()) as { outcome: string; steps: readonly { step: string; detail: string }[] }
      expect(report.outcome).toBe("stopped")
      expect(report.steps.map((entry) => `${entry.step}: ${entry.detail}`).join("\n")).toContain("installed 0.49.99 into")
    } finally {
      server.stop(true)
    }
  })

  it("reads the effect through the container with the platform's service", async () => {
    const output = new FakeOutput()
    const cli = await buildContainer(box.env() as CliEnvironment, { output })
    expect(await cli.run(["patches", "effect", "--json"])).toBe(1)
    const report = JSON.parse(output.text()) as { log: string; configured: unknown; verdict: string }
    expect(report.log).toBe(resolvePatchPaths(box.env() as CliEnvironment, box.home).magicContextLog)
    expect([report.configured, report.verdict]).toEqual([null, "no-data"])
  })

  it("notifies through the container with the configured notifier", async () => {
    box.install("0.47.0")
    box.pin("0.47.0")
    const notifier = box.notifier()
    const output = new FakeOutput()
    const cli = await buildContainer(box.env({ OPENCODE_SESSION_MANAGER_PATCHES_NOTIFY_BIN: notifier.command }) as CliEnvironment, { output })
    expect(await cli.run(["patches", "notify", "--json"])).toBe(1)
    const report = JSON.parse(output.text()) as { notified: boolean }
    expect(report.notified).toBe(true)
    expect(readFileSync(notifier.calls, "utf8")).toContain("Magic Context patches")
  })

  it("adopts a reviewed version through the container, proving it with the stand-in server", async () => {
    box.install("0.49.15")
    box.pin("0.49.15")
    writeFileSync(
      path.join(box.config, "opencode", "tui.jsonc"),
      '{\n  "plugins": [\n    "@cortexkit/opencode-magic-context@0.49.15",\n  ],\n}\n',
    )
    const packed = tarball(box.home, "0.49.35")
    const registry = new LocalRegistry([packed])
    try {
      const output = new FakeOutput()
      const cli = await buildContainer(
        box.env({
          OPENCODE_SESSION_MANAGER_PATCHES_REGISTRY: registry.url,
          OPENCODE_SESSION_MANAGER_PATCHES_OPENCODE_BIN: box.opencodeStandIn("ok"),
          OPENCODE_SESSION_MANAGER_PATCHES_NOTIFY_BIN: "/usr/bin/true",
          OPENCODE_SESSION_MANAGER_PATCHES_TIMEOUT_MS: "15000",
          OPENCODE_SESSION_MANAGER_PATCHES_SETTLE_MS: "10",
        }) as CliEnvironment,
        {
          output,
          patches: {
            installer: () => ({
              install: async (_spec: string, folder: string) => {
                const root = path.join(folder, "node_modules", "@cortexkit", "opencode-magic-context")
                cpSync(path.join(FIXTURES, "magic-context-0.49.35"), root, { recursive: true })
                return { root, version: "0.49.35", integrity: packed.integrity }
              },
            }),
          },
        },
      )
      expect(await cli.run(["patches", "follow", "--version", "0.49.35", "--json"])).toBe(0)
      const report = JSON.parse(output.text()) as { outcome: string; to: string }
      expect(report.outcome).toBe("adopted")
      expect(report.to).toBe(path.join(box.data, "opencode-session-manager", "patches", "installs", "0.49.35", "node_modules", "@cortexkit", "opencode-magic-context"))
    } finally {
      registry.stop()
    }
  })
})
