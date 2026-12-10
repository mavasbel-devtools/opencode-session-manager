import { describe, expect, it } from "bun:test"
import { PatchError } from "@session-manager/domain/errors/PatchError"
import { InstallationCatalog } from "@session-manager/application/patches/InstallationCatalog"
import { MAGIC_CONTEXT_PACKAGE } from "@session-manager/domain/services/Jsonc"
import { copy, smallPatch } from "@test/support/patches/fakes"
import { world } from "@test/support/patches/world"

describe("InstallationCatalog", () => {
  it("marks the copy opencode.jsonc pins as loaded", async () => {
    const w = world()
    w.installations.copies = [copy("0.9.0", "0.9.0", "/old"), copy()]
    const catalog = await w.catalog.load()
    expect([catalog.loadedSpec, catalog.installations.map((i) => i.loaded)]).toEqual(["1.0.0", [false, true]])
  })

  it("loads nothing as pinned when the configuration file is absent", async () => {
    const w = world()
    w.config.text = null
    expect((await w.catalog.load()).loadedSpec).toBeNull()
  })

  it("[UC-MCL-9] marks the copy a {env:HOME} entry names as loaded", async () => {
    const w = world()
    const home = "/home/u"
    const root = `${home}/parts/1.0.0/node_modules/${MAGIC_CONTEXT_PACKAGE}`
    w.config.text = `{ "plugins": ["{env:HOME}/parts/1.0.0/node_modules/${MAGIC_CONTEXT_PACKAGE}"] }`
    w.installations.copies = [{ spec: root, root, version: "1.0.0" }]
    const catalog = new InstallationCatalog(w.installations, w.config, [smallPatch], { HOME: home })
    const loaded = await catalog.load()
    expect([loaded.loadedSpec, loaded.installations.map((i) => i.loaded)]).toEqual([root, [true]])
  })

  it("targets every patch on the loaded copy, or on the copies of a named version", async () => {
    const w = world()
    w.installations.copies = [copy("0.9.0", "0.9.0", "/old"), copy()]
    expect((await w.catalog.targets({})).map((t) => t.installation.root)).toEqual(["/cache/mc@1.0.0/node_modules/@cortexkit/opencode-magic-context"])
    expect((await w.catalog.targets({ version: "0.9.0", patch: "small" })).map((t) => t.installation.root)).toEqual(["/old"])
  })

  it("runs apply targets in patch order and undo targets reversed", async () => {
    const second = { ...smallPatch, id: "second" }
    const w = world([smallPatch, second])
    expect((await w.catalog.targets({}, "apply")).map((t) => t.patch.id)).toEqual(["small", "second"])
    expect((await w.catalog.targets({}, "undo")).map((t) => t.patch.id)).toEqual(["second", "small"])
  })

  it("refuses an unknown patch naming every known patch, with its code", async () => {
    const second = { ...smallPatch, id: "second" }
    const w = world([smallPatch, second])
    try {
      await w.catalog.targets({ patch: "nope" })
      expect.unreachable()
    } catch (error) {
      expect(error).toBeInstanceOf(PatchError)
      expect((error as PatchError).code).toBe("usage")
      expect((error as Error).message).toBe("unknown patch nope; known: small, second")
    }
  })

  it("refuses a version that is not installed, with its code", async () => {
    const w = world()
    try {
      await w.catalog.targets({ version: "3.0.0" })
      expect.unreachable()
    } catch (error) {
      expect(error).toBeInstanceOf(PatchError)
      expect((error as PatchError).code).toBe("not-installed")
      expect((error as Error).message).toBe("Magic Context 3.0.0 is not installed")
    }
  })

  it("refuses missing installations", async () => {
    const w = world()
    w.config.text = "{}"
    await expect(w.catalog.targets({})).rejects.toThrow("no installed Magic Context for the configured spec (none: not in opencode.jsonc)")
    w.config.text = '["@cortexkit/opencode-magic-context@2.0.0"]'
    await expect(w.catalog.targets({})).rejects.toThrow("no installed Magic Context for the configured spec 2.0.0")
  })
})
