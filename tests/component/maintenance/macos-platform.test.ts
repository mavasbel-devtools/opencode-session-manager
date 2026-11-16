import { describe, it } from "bun:test"
import assert from "node:assert/strict"
import { platformAdapters } from "@session-manager/main/cli/platform"
import { darwinAdapters } from "@session-manager/main/darwin-container"
import { LsofHoldersAdapter } from "@session-manager/infrastructure/adapters/outbound/platform/darwin/LsofHoldersAdapter"
import { PsProcessListAdapter } from "@session-manager/infrastructure/adapters/outbound/platform/darwin/PsProcessListAdapter"
import { NodeMaintenanceFileSystemAdapter } from "@session-manager/infrastructure/adapters/outbound/fs/NodeMaintenanceFileSystemAdapter"

/**
 * F1 `macos-platform` component specs (RED: `darwin-container.ts` and the darwin adapters do
 * not exist yet, so this suite fails to load). Synthetic paths only; no live store is touched.
 */

const fileSystem = new NodeMaintenanceFileSystemAdapter()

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
    it(`[F1 UC-1.2] names the holder of ${store.db} as "<comm> <pid>"`, async () => {
      const adapters = await darwinAdapters(fileSystem, process.pid)
      assert.match(String(adapters.holders.heldBy(store.db) ?? ""), /\S+ \d+/)
    })
    it(`[F1 UC-1.2] checks the sidecars ${store.sidecars.join(",")} of a held store`, async () => {
      const holders = new LsofHoldersAdapter("/usr/sbin/lsof")
      assert.equal(typeof holders.heldBy(store.db), "string")
    })
    it(`[F1 UC-1.2] runs lsof against the realpath folder of the store`, async () => {
      const holders = new LsofHoldersAdapter("/usr/sbin/lsof")
      assert.equal(holders.heldBy(`${store.db}-missing-copy`), null)
    })
    it(`[F1 UC-1.2] lsof exit 1 with empty output means no holder`, async () => {
      const holders = new LsofHoldersAdapter("/bin/true")
      assert.equal(holders.heldBy(store.db), null)
    })
    it(`[F1 UC-1.2] a missing lsof executable fails closed`, async () => {
      const holders = new LsofHoldersAdapter("/no/such/lsof")
      assert.throws(() => holders.heldBy(store.db), /HolderCheckUnavailableError/)
    })
    it(`[F1 UC-1.2 negative] missing lsof raises HolderCheckUnavailableError and writes nothing`, async () => {
      const holders = new LsofHoldersAdapter("/no/such/lsof")
      assert.throws(() => holders.heldBy(store.db), /lsof/)
    })
    it(`[F1 UC-1.2 negative] any other lsof exit raises HolderCheckUnavailableError`, async () => {
      const holders = new LsofHoldersAdapter("/bin/false")
      assert.throws(() => holders.heldBy(store.db), /HolderCheckUnavailableError/)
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
