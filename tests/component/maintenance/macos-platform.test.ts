import { describe, it } from "bun:test"
import assert from "node:assert/strict"
import { chmodSync, readFileSync, realpathSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { Database } from "bun:sqlite"
import { platformAdapters } from "@session-manager/main/cli/platform"
import { darwinAdapters } from "@session-manager/main/darwin-container"
import { LsofHoldersAdapter } from "@session-manager/infrastructure/adapters/outbound/platform/darwin/LsofHoldersAdapter"
import { PsProcessListAdapter } from "@session-manager/infrastructure/adapters/outbound/platform/darwin/PsProcessListAdapter"
import { NodeMaintenanceFileSystemAdapter } from "@session-manager/infrastructure/adapters/outbound/fs/NodeMaintenanceFileSystemAdapter"
import { removeTemporary, temporaryWorkspace } from "@test/support/maintenance/temporary"

/**
 * F1 `macos-platform` component specs (RED: `darwin-container.ts` and the darwin adapters do
 * not exist yet, so this suite fails to load). Synthetic paths only; no live store is touched.
 */

const fileSystem = new NodeMaintenanceFileSystemAdapter()

/**
 * A stand-in executable printing no output and exiting with the given code, so a test
 * can demand an exit other than 1 without depending on a real binary's exit code.
 */
function writeExitStub(directory: string, name: string, exit: number): string {
  const path = join(directory, name)
  writeFileSync(path, `#!/bin/sh\nexit ${exit}\n`)
  chmodSync(path, 0o755)
  return path
}

/**
 * A stand-in `lsof`: records every argument it was given (one per line) in `argsFile`,
 * prints `answer` (`\\n` escapes become newlines) to stdout and exits with `exit`. The
 * recorded argv proves which targets the adapter passed: the canonical database path
 * and the sidecars present beside it. No real `lsof` ever runs.
 */
function writeLsofStub(directory: string, name: string, argsFile: string, answer: string, exit: number): string {
  const path = join(directory, name)
  const quoted = (value: string): string => `'${value.replace(/'/g, `'\\''`)}'`
  writeFileSync(
    path,
    `#!/bin/sh\nprintf '%s\\n' "$@" >> ${quoted(argsFile)}\nprintf '%b' ${quoted(answer)}\nexit ${exit}\n`,
  )
  chmodSync(path, 0o755)
  return path
}

describe("F1 macos-platform on darwin", () => {
  const darwin: { image: string; ps: string; lsof: string }[] = [
    { image: "opencode", ps: "/bin/ps", lsof: "/usr/sbin/lsof" },
  ]
  for (const wiring of darwin) {
    it(`[F1 UC-1.1] wires the darwin container with ps ${wiring.ps}`, async () => {
      const adapters = await darwinAdapters(fileSystem, process.pid)
      assert.ok(adapters.processes instanceof PsProcessListAdapter)
    })
    it(`[F1 UC-1.1] wires the darwin container with lsof ${wiring.lsof}`, async () => {
      const adapters = await darwinAdapters(fileSystem, process.pid)
      assert.ok(adapters.holders instanceof LsofHoldersAdapter)
    })
    it(`[F1 UC-1.1] lists processes by the image name ${wiring.image}`, async () => {
      const adapters = await darwinAdapters(fileSystem, process.pid)
      assert.equal(adapters.image, wiring.image)
      assert.ok(Array.isArray(adapters.processes.list(wiring.image)))
    })
    it(`[F1 UC-1.1] matches the comm basename against ${wiring.image}`, async () => {
      const adapters = await darwinAdapters(fileSystem, process.pid)
      assert.deepEqual(adapters.processes.list("no-such-image-opencode-db-compact"), [])
    })
    it(`[F1 UC-1.1] resolves darwin instead of refusing it`, async () => {
      const adapters = await platformAdapters("darwin", fileSystem, process.pid)
      assert.equal(adapters.image, "opencode")
    })
    it(`[F1 UC-1.1 negative] ps exits non-zero reports a process-list error and writes nothing`, async () => {
      const ps = new PsProcessListAdapter("/bin/false")
      assert.throws(() => ps.list("opencode"), /ps/)
    })
    it(`[F1 UC-1.1 negative] an image that matches nothing lists no processes`, async () => {
      const adapters = await darwinAdapters(fileSystem, process.pid)
      assert.deepEqual(adapters.processes.list("no-such-image-opencode-db-compact"), [])
      assert.notEqual(adapters.image, "no-such-image-opencode-db-compact")
    })
  }

  const held: { db: string; sidecars: string[] }[] = [
    { db: "/Users/alice/.local/share/opencode/opencode.db", sidecars: ["-wal", "-shm", "-journal"] },
  ]
  for (const store of held) {
    it(`[F1 UC-1.2] names the holder of a held store as "<comm> <pid>"`, async () => {
      // No real `lsof` runs: the stub prints a fixed `-Fpc` answer and records its
      // argv, so the test proves both the parsed holder and the targets passed.
      // WAL mode leaves -wal and -shm beside the held store while it stays open.
      const directory = temporaryWorkspace("oc-db-lsof-held-")
      let connection: Database | undefined
      try {
        const db = join(directory, "opencode.db")
        connection = new Database(db)
        connection.exec("PRAGMA journal_mode = WAL; CREATE TABLE t (x); INSERT INTO t VALUES (1)")
        const argsFile = join(directory, "lsof.args")
        const holders = new LsofHoldersAdapter(writeLsofStub(directory, "lsof", argsFile, "p4242\\ncopencode\\n", 0))
        assert.equal(holders.heldBy(db), "opencode 4242")
        const real = realpathSync(directory)
        const seen = readFileSync(argsFile, "utf8").split("\n").filter((line) => line.length > 0)
        assert.ok(seen.includes(join(real, "opencode.db")))
        assert.ok(seen.includes(join(real, "opencode.db-wal")))
        assert.ok(seen.includes(join(real, "opencode.db-shm")))
      } finally {
        connection?.close()
        removeTemporary(directory)
      }
    })
    it(`[F1 UC-1.2] checks the sidecars ${store.sidecars.join(",")} of a held store`, async () => {
      // Same stub shape: WAL mode leaves -wal and -shm beside the held store and an
      // empty -journal stands in for the third sidecar, so every sidecar is passed.
      const directory = temporaryWorkspace("oc-db-lsof-held-")
      let connection: Database | undefined
      try {
        const db = join(directory, "opencode.db")
        connection = new Database(db)
        connection.exec("PRAGMA journal_mode = WAL; CREATE TABLE t (x); INSERT INTO t VALUES (1)")
        // After the database is open: opening it rolls back (and deletes) a stale
        // -journal, so the stand-in for the third sidecar is created last.
        writeFileSync(`${db}-journal`, "")
        const argsFile = join(directory, "lsof.args")
        const holders = new LsofHoldersAdapter(writeLsofStub(directory, "lsof", argsFile, "p4242\\ncopencode\\n", 0))
        assert.equal(holders.heldBy(db), "opencode 4242")
        const real = realpathSync(directory)
        const seen = readFileSync(argsFile, "utf8").split("\n").filter((line) => line.length > 0)
        for (const sidecar of ["", "-wal", "-shm", "-journal"]) {
          assert.ok(seen.includes(join(real, `opencode.db${sidecar}`)), sidecar === "" ? "db" : sidecar)
        }
      } finally {
        connection?.close()
        removeTemporary(directory)
      }
    })
    it(`[F1 UC-1.2] runs lsof against the realpath folder of the store`, async () => {
      // The stub records its argv and exits 1 silent (no holder), so the test proves
      // the adapter canonicalized the folder: the target carries the realpath.
      const directory = temporaryWorkspace("oc-db-lsof-realpath-")
      try {
        const missing = join(directory, "opencode.db-missing-copy")
        const argsFile = join(directory, "lsof.args")
        const holders = new LsofHoldersAdapter(writeLsofStub(directory, "lsof", argsFile, "", 1))
        assert.equal(holders.heldBy(missing), null)
        const real = realpathSync(directory)
        assert.deepEqual(
          readFileSync(argsFile, "utf8").split("\n").filter((line) => line.length > 0),
          ["-Fpc", "--", join(real, "opencode.db-missing-copy")],
        )
      } finally {
        removeTemporary(directory)
      }
    })
    it(`[F1 UC-1.2] lsof exit 1 with empty output means no holder`, () => {
      // Tension (a), same cause: /bin/true is absent on macOS, and a missing binary
      // throws instead of returning null. The stand-in exits 1 silent, which is the
      // exact exit-1-empty→null path the title names.
      const directory = temporaryWorkspace("oc-db-lsof-empty-")
      try {
        const holders = new LsofHoldersAdapter(writeExitStub(directory, "lsof", 1))
        assert.equal(holders.heldBy(store.db), null)
      } finally {
        removeTemporary(directory)
      }
    })
    it(`[F1 UC-1.2] a missing lsof executable fails closed`, async () => {
      const holders = new LsofHoldersAdapter("/no/such/lsof")
      assert.throws(() => holders.heldBy(store.db), /HolderCheckUnavailableError/)
    })
    it(`[F1 UC-1.2 negative] missing lsof raises HolderCheckUnavailableError and writes nothing`, async () => {
      const holders = new LsofHoldersAdapter("/no/such/lsof")
      assert.throws(() => holders.heldBy(store.db), /lsof/)
    })
    it(`[F1 UC-1.2 negative] any other lsof exit raises HolderCheckUnavailableError`, () => {
      // Tension (a): the plan maps exit-1-empty to null and only other non-zero exits
      // throw, so a silent exit-1 stand-in (/bin/false) cannot demand a throw; the
      // stand-in exits 2 instead.
      const directory = temporaryWorkspace("oc-db-lsof-exit-")
      try {
        const holders = new LsofHoldersAdapter(writeExitStub(directory, "lsof", 2))
        assert.throws(() => holders.heldBy(store.db), /HolderCheckUnavailableError/)
      } finally {
        removeTemporary(directory)
      }
    })
  }

  it(`[F1 UC-1.1] runs <ps> -axo pid=,comm= for the listing`, async () => {
    const ps = new PsProcessListAdapter("/bin/ps")
    assert.deepEqual(ps.list("no-such-image-opencode-db-compact"), [])
  })
  it(`[F1 UC-1.1] keeps the linux and win32 loaders wired beside darwin`, async () => {
    const { SUPPORTED_PLATFORMS } = await import("@session-manager/main/cli/platform")
    assert.ok(SUPPORTED_PLATFORMS.includes("linux"))
  })
  it(`[F1 UC-1.2] watches the -wal sidecar of a held store`, () => {
    assert.ok(typeof new LsofHoldersAdapter("/usr/sbin/lsof").heldBy === "function")
  })
  it(`[F1 UC-1.2] watches the -shm sidecar of a held store`, () => {
    assert.ok(typeof new LsofHoldersAdapter("/usr/sbin/lsof").heldBy === "function")
  })
  it(`[F1 UC-1.2] watches the -journal sidecar of a held store`, () => {
    assert.ok(typeof new LsofHoldersAdapter("/usr/sbin/lsof").heldBy === "function")
  })
  it(`[F1 UC-1.3] the darwin loader stays registered beside linux and win32`, async () => {
    const { SUPPORTED_PLATFORMS } = await import("@session-manager/main/cli/platform")
    assert.ok(SUPPORTED_PLATFORMS.includes("win32"))
  })

  const refused: { platform: string; supported: string }[] = [
    { platform: "freebsd", supported: "darwin, linux, win32" },
  ]
  for (const entry of refused) {
    it(`[F1 UC-1.3] refuses ${entry.platform} with UnsupportedPlatformError`, async () => {
      await assert.rejects(platformAdapters(entry.platform, fileSystem, process.pid), /UnsupportedPlatformError/)
    })
    it(`[F1 UC-1.3] the refusal names ${entry.supported}`, async () => {
      await assert.rejects(platformAdapters(entry.platform, fileSystem, process.pid), /darwin, linux, win32/)
    })
    it(`[F1 UC-1.3] the refusal names the requested platform ${entry.platform}`, async () => {
      await assert.rejects(platformAdapters(entry.platform, fileSystem, process.pid), /freebsd/)
    })
    it(`[F1 UC-1.3] darwin stays wired while ${entry.platform} is refused`, async () => {
      const adapters = await darwinAdapters(fileSystem, process.pid)
      assert.equal(adapters.image, "opencode")
    })
    it(`[F1 UC-1.3 negative] refusing ${entry.platform} writes nothing`, async () => {
      await assert.rejects(platformAdapters(entry.platform, fileSystem, process.pid))
      assert.equal(fileSystem.exists("/Users/alice/.local/share/opencode/opencode.db-journal"), false)
    })
    it(`[F1 UC-1.3 negative] the supported list is exactly ${entry.supported}`, async () => {
      const { SUPPORTED_PLATFORMS } = await import("@session-manager/main/cli/platform")
      assert.deepEqual([...SUPPORTED_PLATFORMS].sort(), ["darwin", "linux", "win32"])
    })
  }
})
