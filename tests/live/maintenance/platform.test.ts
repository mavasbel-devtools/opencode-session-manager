import { describe, it, test } from "bun:test"
import assert from "node:assert/strict"
import { closeSync, existsSync, mkdtempSync, openSync, rmSync, writeFileSync } from "node:fs"
import { homedir, tmpdir } from "node:os"
import { basename, join } from "node:path"
import { defaultDatabasePath } from "@session-manager/domain/model/Database"
import { platformAdapters } from "@session-manager/main/cli/platform"
import { darwinAdapters } from "@session-manager/main/darwin-container"
import { LsofHoldersAdapter } from "@session-manager/infrastructure/adapters/outbound/platform/darwin/LsofHoldersAdapter"
import { PsProcessListAdapter } from "@session-manager/infrastructure/adapters/outbound/platform/darwin/PsProcessListAdapter"
import { NodeMaintenanceFileSystemAdapter } from "@session-manager/infrastructure/adapters/outbound/fs/NodeMaintenanceFileSystemAdapter"

/**
 * Read-only: the platform adapters asked about the real OpenCode database and the real OpenCode
 * processes. Neither adapter opens the database, so this runs while OpenCode is using it.
 */
const liveDatabase = defaultDatabasePath({ XDG_DATA_HOME: process.env["XDG_DATA_HOME"] }, homedir())
const { processes, holders, image } = await platformAdapters(process.platform, new NodeMaintenanceFileSystemAdapter(), process.pid)
const running = processes.list(image)
const skip =
  process.platform !== "linux"
    ? "the Windows probe renames the live file, which this read-only tier never does"
    : !existsSync(liveDatabase)
      ? `no OpenCode database at ${liveDatabase}`
      : running.length === 0
        ? `no ${image} process is running`
        : false

describe.skipIf(process.platform !== "darwin")("[dep:ps] darwin process listing", () => {
  it("L-PS-1 lists opencode pids on this Mac by image name", async () => {
    const adapters = await darwinAdapters(new NodeMaintenanceFileSystemAdapter(), process.pid)
    assert.ok(adapters.processes instanceof PsProcessListAdapter)
    const running = adapters.processes.list(adapters.image)
    assert.ok(Array.isArray(running))
    assert.equal(adapters.image, "opencode")
    const selfImage = basename(process.execPath)
    const self = adapters.processes.list(selfImage)
    assert.ok(
      self.some((entry) => entry.pid === process.pid),
      `this test process ${process.pid} is listed under its own image name ${selfImage}`,
    )
  })
  it("L-PS-1 negative: ps exits non-zero raises a process-list error and writes nothing", () => {
    const ps = new PsProcessListAdapter("/usr/bin/false")
    assert.throws(() => ps.list("opencode"), /ps/)
  })
})

describe.skipIf(process.platform !== "darwin")("[dep:lsof] darwin holder check", () => {
  it("L-LSOF-1 names the holder of a store this process holds open", async () => {
    const adapters = await darwinAdapters(new NodeMaintenanceFileSystemAdapter(), process.pid)
    assert.ok(adapters.holders instanceof LsofHoldersAdapter)
    const directory = mkdtempSync(join(tmpdir(), "opencode-sm-lsof-"))
    try {
      const store = join(directory, "store.db")
      writeFileSync(store, "")
      const fd = openSync(store, "r")
      try {
        const holder = adapters.holders.heldBy(store)
        assert.ok(
          holder !== null && holder.split(", ").some((entry) => entry.endsWith(` ${process.pid}`)),
          `temp store ${store} is reported as held by this process ${process.pid} (holders: ${holder})`,
        )
      } finally {
        closeSync(fd)
      }
    } finally {
      rmSync(directory, { recursive: true, force: true })
    }
  })
  it("L-LSOF-1 reports no holder once the store is released", () => {
    const holders = new LsofHoldersAdapter("/usr/sbin/lsof")
    assert.equal(holders.heldBy(join(tmpdir(), "opencode-sm-lsof-released.db")), null)
  })
  it("L-LSOF-1 negative: missing lsof raises HolderCheckUnavailableError and writes nothing", () => {
    const holders = new LsofHoldersAdapter("/no/such/lsof")
    assert.throws(() => holders.heldBy(join(tmpdir(), "opencode-sm-lsof-unchecked.db")), /HolderCheckUnavailableError/)
  })
  it("L-LSOF-1 negative: lsof exit 1 with no output means no holder", () => {
    const holders = new LsofHoldersAdapter("/usr/bin/false")
    assert.equal(holders.heldBy(join(tmpdir(), "opencode-sm-lsof-released.db")), null)
  })
})

test.skipIf(skip !== false)("the running OpenCode is found holding the live database, by name and pid", async () => {
  const holder = holders.heldBy(liveDatabase)
  assert.notEqual(holder, null, `${liveDatabase} is reported as held while ${image} runs`)
  const named = (holder ?? "").split(", ")
  assert.ok(
    named.some((entry) => running.some((process_) => entry === `${image} ${process_.pid}`)),
    `holders ${holder} include a running ${image} (${running.map((entry) => entry.pid).join(", ")})`,
  )
})
