import { describe, expect, it } from "bun:test"
import { ConfigEntrySet } from "@session-manager/application/patches/follow/ConfigEntrySet"
import { PluginEntryEditor } from "@session-manager/application/patches/follow/PluginEntryEditor"
import { decode, encode, FakeBackups, FakeFiles, FakeHash, sha } from "@test/support/patches/fakes"

const PRIMARY = "/config/opencode/opencode.jsonc"
const TUI = "/config/opencode/tui.jsonc"
const OLD = "@cortexkit/opencode-magic-context@1.0.0"
const NEW = "/data/installs/2.0.0/node_modules/@cortexkit/opencode-magic-context"
const text = (entry: string) => `{\n  // the plugins\n  "plugin": [\n    "${entry}", // Magic Context\n  ],\n}\n`

function world(files: Record<string, string>) {
  const store = new FakeFiles(files)
  const backups = new FakeBackups()
  const hash = new FakeHash()
  const primary = new PluginEntryEditor(store, hash, backups, PRIMARY, "opencode.jsonc", {})
  const secondary = new PluginEntryEditor(store, hash, backups, TUI, "tui.jsonc", {})
  return { store, backups, primary, secondary, set: new ConfigEntrySet(store, primary, secondary, {}), hash }
}

describe("ConfigEntrySet: publishing both configuration files", () => {
  it("U1 replaces both entries, reads both back, and backs up both originals", async () => {
    const w = world({ [PRIMARY]: text(OLD), [TUI]: text(OLD) })
    const change = await w.set.set(NEW)
    expect(change.ok).toBe(true)
    if (!change.ok) return
    expect(change.previous).toEqual({ opencode: OLD, tui: OLD })
    expect([change.primary.previous, change.secondary!.previous]).toEqual([OLD, OLD])
    expect([w.store.text(PRIMARY), w.store.text(TUI)]).toEqual([text(NEW), text(NEW)])
    expect(w.backups.stored.size).toBe(2)
    expect([...w.backups.stored.keys()].sort()).toEqual([
      `config/follow/opencode.jsonc@${sha(text(OLD))}`,
      `config/follow/tui.jsonc@${sha(text(OLD))}`,
    ])
    expect(w.store.replaces).toEqual([PRIMARY, TUI])
    expect((await w.set.current())).toEqual({ opencode: NEW, tui: NEW })
    expect([w.set.location(), w.set.secondaryLocation()]).toEqual([PRIMARY, TUI])
  })

  it("U2 changes only the primary when tui.jsonc is absent, and records tui as null", async () => {
    const w = world({ [PRIMARY]: text(OLD) })
    const change = await w.set.set(NEW)
    expect(change.ok).toBe(true)
    if (!change.ok) return
    expect([change.previous, change.secondary]).toEqual([{ opencode: OLD, tui: null }, null])
    expect([w.store.text(PRIMARY), w.store.text(TUI)]).toEqual([text(NEW), undefined])
    expect(w.store.replaces).toEqual([PRIMARY])
    expect(await w.set.current()).toEqual({ opencode: NEW, tui: null })
  })

  it("U2 refuses a tui path that cannot be read, before writing anything", async () => {
    const w = world({ [PRIMARY]: text(OLD) })
    const read = w.store.read.bind(w.store)
    w.store.read = async (file) => {
      if (file === TUI) throw new Error("EISDIR: illegal operation on a directory")
      return read(file)
    }
    await expect(w.set.set(NEW)).rejects.toThrow("EISDIR")
    expect(w.store.text(PRIMARY)).toBe(text(OLD))
    expect(w.store.replaces).toEqual([])
  })

  it("U3 refuses a duplicate Magic Context entry in either file before any write", async () => {
    const duplicate = `{ "plugin": ["${OLD}", "${NEW}"] }`
    const primary = world({ [PRIMARY]: duplicate, [TUI]: text(OLD) })
    expect(await primary.set.set(NEW)).toMatchObject({ ok: false, reason: `${PRIMARY} does not have exactly one Magic Context entry` })
    expect(primary.store.replaces).toEqual([])
    expect([primary.store.text(PRIMARY), primary.store.text(TUI)]).toEqual([duplicate, text(OLD)])
    const tui = world({ [PRIMARY]: text(OLD), [TUI]: duplicate })
    expect(await tui.set.set(NEW)).toMatchObject({ ok: false, reason: `${TUI} does not have exactly one Magic Context entry` })
    expect(tui.store.replaces).toEqual([])
    expect([tui.store.text(PRIMARY), tui.store.text(TUI)]).toEqual([text(OLD), duplicate])
    const none = world({ [PRIMARY]: "{}\n", [TUI]: text(OLD) })
    expect(await none.set.set(NEW)).toMatchObject({ ok: false, reason: `${PRIMARY} does not have exactly one Magic Context entry` })
    expect(none.store.replaces).toEqual([])
  })

  it("U3 names the primary, not tui.jsonc, when both files are unfit", async () => {
    const duplicate = `{ "plugin": ["${OLD}", "${NEW}"] }`
    const missing = world({ [TUI]: duplicate })
    expect(await missing.set.set(NEW)).toEqual({ ok: false, reason: `${PRIMARY} does not exist` })
    for (const primary of [duplicate, "{}\n"]) {
      const w = world({ [PRIMARY]: primary, [TUI]: duplicate })
      expect(await w.set.set(NEW)).toEqual({ ok: false, reason: `${PRIMARY} does not have exactly one Magic Context entry` })
      expect(w.store.replaces).toEqual([])
    }
  })

  it("U4 stops before tui.jsonc when the primary cannot be written", async () => {
    const w = world({ [PRIMARY]: text(OLD), [TUI]: text(OLD) })
    w.store.failReplace.add(PRIMARY)
    expect(await w.set.set(NEW)).toEqual({ ok: false, reason: `${PRIMARY} could not be written: cannot write ${PRIMARY}` })
    expect([w.store.text(PRIMARY), w.store.text(TUI)]).toEqual([text(OLD), text(OLD)])
    expect(w.store.replaces).toEqual([PRIMARY])
  })

  it("U3 refuses a missing primary even when tui.jsonc is fine", async () => {
    const w = world({ [TUI]: text(OLD) })
    expect(await w.set.set(NEW)).toMatchObject({ ok: false, reason: `${PRIMARY} does not exist` })
    expect(w.store.replaces).toEqual([])
    expect(w.store.text(TUI)).toBe(text(OLD))
  })

  it("U4 puts the primary back byte for byte when the secondary write fails, and names both files", async () => {
    const w = world({ [PRIMARY]: text(OLD), [TUI]: text(OLD) })
    const before = w.store.contents.get(PRIMARY)!
    w.store.failReplace.add(TUI)
    const change = await w.set.set(NEW)
    expect(change.ok).toBe(false)
    if (change.ok) return
    expect(change.reason).toContain(TUI)
    expect(change.reason).toContain("cannot write")
    expect(change.reason).toContain(PRIMARY)
    expect(decode(w.store.contents.get(PRIMARY)!)).toBe(decode(before))
    expect(w.store.replaces).toEqual([PRIMARY, TUI, PRIMARY])
  })

  it("U4 exits 1 with the original sha when restoring the primary also fails", async () => {
    const w = world({ [PRIMARY]: text(OLD), [TUI]: text(OLD) })
    const original = w.store.contents.get(PRIMARY)!
    w.store.failReplace.add(TUI)
    const replace = w.store.replace.bind(w.store)
    let primaryWrites = 0
    w.store.replace = async (file, bytes) => {
      if (file === PRIMARY) {
        primaryWrites += 1
        if (primaryWrites === 2) throw new Error("EACCES")
      }
      return replace(file, bytes)
    }
    const change = await w.set.set(NEW)
    expect(change.ok).toBe(false)
    if (change.ok) return
    expect(change.reason).toContain(`original sha256 ${sha(original)}`)
    expect(change.reason).toContain("could not be restored")
    expect(decode(w.store.contents.get(PRIMARY)!)).toBe(text(NEW))
  })

  it("U4 reports a restore that did not read back the original bytes", async () => {
    const w = world({ [PRIMARY]: text(OLD), [TUI]: text(OLD) })
    const original = w.store.contents.get(PRIMARY)!
    w.store.failReplace.add(TUI)
    const replace = w.store.replace.bind(w.store)
    let primaryWrites = 0
    w.store.replace = async (file, bytes) => {
      if (file === PRIMARY) {
        primaryWrites += 1
        if (primaryWrites === 2) {
          w.store.contents.set(PRIMARY, encode("corrupted"))
          return
        }
      }
      return replace(file, bytes)
    }
    const change = await w.set.set(NEW)
    expect(change.ok).toBe(false)
    if (change.ok) return
    expect(change.reason).toContain(`original sha256 ${sha(original)}`)
    expect(change.reason).toContain("did not read back its original bytes")
  })

  it("U4 reports a primary that is gone after its restore", async () => {
    const w = world({ [PRIMARY]: text(OLD), [TUI]: text(OLD) })
    w.store.failReplace.add(TUI)
    const replace = w.store.replace.bind(w.store)
    let primaryWrites = 0
    w.store.replace = async (file, bytes) => {
      if (file === PRIMARY && ++primaryWrites === 2) {
        w.store.contents.delete(PRIMARY)
        return
      }
      return replace(file, bytes)
    }
    const change = await w.set.set(NEW)
    expect(change.ok).toBe(false)
    if (change.ok) return
    expect(change.reason).toContain(`${PRIMARY} did not read back its original bytes (original sha256 ${sha(text(OLD))})`)
    expect(w.store.text(PRIMARY)).toBeUndefined()
  })

  it("U5 restores the secondary then the primary, and refuses an empty previous record", async () => {
    const w = world({ [PRIMARY]: text(OLD), [TUI]: text(OLD) })
    const change = await w.set.set(NEW)
    if (!change.ok) throw new Error(change.reason)
    w.store.replaces = []
    const back = await w.set.revert(change.previous)
    expect(back.ok).toBe(true)
    expect([w.store.text(PRIMARY), w.store.text(TUI)]).toEqual([text(OLD), text(OLD)])
    expect(w.store.replaces).toEqual([TUI, PRIMARY])
    expect(await w.set.current()).toEqual({ opencode: OLD, tui: OLD })

    w.store.replaces = []
    expect(await w.set.revert({ opencode: null, tui: null })).toMatchObject({ ok: false, reason: `${PRIMARY} has no recorded entry` })
    expect(w.store.replaces).toEqual([])
    expect(await w.set.revert({ opencode: OLD, tui: OLD })).toMatchObject({ ok: true })
  })

  it("U5 leaves tui.jsonc untouched when the record holds no tui entry", async () => {
    const w = world({ [PRIMARY]: text(NEW), [TUI]: text(NEW) })
    const back = await w.set.revert({ opencode: OLD, tui: null })
    expect(back).toMatchObject({ ok: true, previous: { opencode: NEW, tui: NEW }, secondary: null })
    expect([w.store.text(PRIMARY), w.store.text(TUI)]).toEqual([text(OLD), text(NEW)])
    expect(w.store.replaces).toEqual([PRIMARY])
  })

  it("U5 leaves both untouched when a recorded tui.jsonc no longer exists", async () => {
    const w = world({ [PRIMARY]: text(OLD) })
    w.store.replaces = []
    expect(await w.set.revert({ opencode: OLD, tui: OLD })).toMatchObject({ ok: false, reason: `${TUI} does not exist` })
    expect(w.store.replaces).toEqual([])
    expect(w.store.text(PRIMARY)).toBe(text(OLD))
  })

  it("U5 puts the secondary back when the primary cannot be reverted", async () => {
    const w = world({ [PRIMARY]: text(OLD), [TUI]: text(OLD) })
    const change = await w.set.set(NEW)
    if (!change.ok) throw new Error(change.reason)
    w.store.failReplace.add(PRIMARY)
    const back = await w.set.revert(change.previous)
    expect(back.ok).toBe(false)
    if (back.ok) return
    expect(back.reason).toContain("cannot write")
    expect(w.store.text(TUI)).toBe(text(NEW))
  })
})

describe("ConfigEntrySet: a tui.jsonc without a Magic Context entry is not published there", () => {
  const OTHER_TUI = `{ "plugin": ["./herdr-tui-session.js"] }\n`
  const DUPLICATE_TUI = `{ "plugin": ["${OLD}", "${NEW}"] }\n`
  const digest = (store: FakeFiles, file: string) => sha(store.contents.get(file)!)

  it("[UC-MCL-5] changes opencode.jsonc and leaves a tui.jsonc without an entry byte-identical", async () => {
    const w = world({ [PRIMARY]: text(OLD), [TUI]: OTHER_TUI })
    const tuiBefore = digest(w.store, TUI)
    const change = await w.set.set(NEW)
    expect(change.ok).toBe(true)
    if (!change.ok) return
    expect([change.previous, change.secondary, change.primary.previous]).toEqual([{ opencode: OLD, tui: null }, null, OLD])
    expect([change.primary.from, change.primary.to]).toEqual([sha(text(OLD)), sha(text(NEW))])
    expect(w.store.text(PRIMARY)).toBe(text(NEW))
    expect([tuiBefore, digest(w.store, TUI)]).toEqual([sha(OTHER_TUI), sha(OTHER_TUI)])
    expect(w.store.replaces).toEqual([PRIMARY])
    expect([...w.backups.stored.keys()]).toEqual([`config/follow/opencode.jsonc@${sha(text(OLD))}`])
    expect(await w.set.current()).toEqual({ opencode: NEW, tui: null })
  })

  it("[UC-MCL-6N] refuses a tui.jsonc with two entries, in set and in revert, leaving both files byte-identical", async () => {
    const w = world({ [PRIMARY]: text(OLD), [TUI]: DUPLICATE_TUI })
    const reason = `${TUI} does not have exactly one Magic Context entry`
    expect(await w.set.set(NEW)).toEqual({ ok: false, reason })
    expect(await w.set.revert({ opencode: NEW, tui: NEW })).toEqual({ ok: false, reason })
    expect([digest(w.store, PRIMARY), digest(w.store, TUI)]).toEqual([sha(text(OLD)), sha(DUPLICATE_TUI)])
    expect(w.store.replaces).toEqual([])
    expect(w.backups.stored.size).toBe(0)
  })

  it("[UC-MCL-7] rollback restores opencode.jsonc and leaves a tui.jsonc without an entry untouched", async () => {
    const w = world({ [PRIMARY]: text(OLD), [TUI]: OTHER_TUI })
    const change = await w.set.set(NEW)
    if (!change.ok) throw new Error(change.reason)
    w.store.replaces = []
    const back = await w.set.revert(change.previous)
    expect(back.ok).toBe(true)
    if (!back.ok) return
    expect([back.previous, back.secondary, back.primary.previous]).toEqual([{ opencode: NEW, tui: null }, null, NEW])
    expect([digest(w.store, PRIMARY), digest(w.store, TUI)]).toEqual([sha(text(OLD)), sha(OTHER_TUI)])
    expect(w.store.replaces).toEqual([PRIMARY])

    w.store.replaces = []
    const recorded = await w.set.revert({ opencode: NEW, tui: NEW })
    expect(recorded.ok).toBe(true)
    if (!recorded.ok) return
    expect([recorded.previous, recorded.secondary]).toEqual([{ opencode: OLD, tui: null }, null])
    expect([digest(w.store, PRIMARY), digest(w.store, TUI)]).toEqual([sha(text(NEW)), sha(OTHER_TUI)])
    expect(w.store.replaces).toEqual([PRIMARY])

    w.store.replaces = []
    w.store.failReplace.add(PRIMARY)
    expect(await w.set.revert({ opencode: OLD, tui: OLD })).toEqual({ ok: false, reason: `${PRIMARY} could not be written: cannot write ${PRIMARY}` })
    expect([digest(w.store, PRIMARY), digest(w.store, TUI)]).toEqual([sha(text(NEW)), sha(OTHER_TUI)])
    expect(w.store.replaces).toEqual([PRIMARY])
  })
})

describe("ConfigEntrySet: putting back a partly written tui.jsonc", () => {
  /** tui.jsonc's first write leaves `PARTIAL` behind; later writes behave as `later` says. */
  function partlyWritten(later: (attempt: number, bytes: Uint8Array) => void, partial = "PARTIAL") {
    const w = world({ [PRIMARY]: text(OLD), [TUI]: text(OLD) })
    const replace = w.store.replace.bind(w.store)
    let attempt = 0
    w.store.replace = async (file, bytes) => {
      if (file !== TUI) return replace(file, bytes)
      attempt += 1
      w.store.replaces.push(file)
      if (attempt === 1) w.store.contents.set(TUI, encode(partial))
      else later(attempt, bytes)
    }
    return w
  }
  const backup = `/backups/config/follow/tui.jsonc@${sha(text(OLD))}`
  const editorReason = (cause: string) => `${TUI} did not read back as written; it could not be restored (backup ${backup}): ${cause}`

  it("U4 restores a partly written tui.jsonc and the primary, and says so", async () => {
    const w = partlyWritten((attempt, bytes) => {
      if (attempt === 2) throw new Error("EIO")
      w.store.contents.set(TUI, bytes)
    })
    expect(await w.set.set(NEW)).toEqual({
      ok: false,
      reason: `${editorReason("EIO")}; ${PRIMARY} restored to its original bytes (sha256 ${sha(text(OLD))}); ${TUI} restored when partly written`,
    })
    expect([sha(w.store.contents.get(PRIMARY)!), sha(w.store.contents.get(TUI)!)]).toEqual([sha(text(OLD)), sha(text(OLD))])
    expect(w.store.replaces).toEqual([PRIMARY, TUI, TUI, TUI, PRIMARY])
  })

  it("U4 restores a partly written tui.jsonc of the original's length that differs in one byte, or is a prefix of it", async () => {
    for (const partial of [text(OLD).replace("1.0.0", "1.0.1"), text(OLD).slice(0, 10)]) {
      const w = partlyWritten((attempt, bytes) => {
        if (attempt === 2) throw new Error("EIO")
        w.store.contents.set(TUI, bytes)
      }, partial)
      expect(await w.set.set(NEW)).toEqual({
        ok: false,
        reason: `${editorReason("EIO")}; ${PRIMARY} restored to its original bytes (sha256 ${sha(text(OLD))}); ${TUI} restored when partly written`,
      })
      expect([w.store.text(PRIMARY), w.store.text(TUI)]).toEqual([text(OLD), text(OLD)])
      expect(w.store.replaces).toEqual([PRIMARY, TUI, TUI, TUI, PRIMARY])
    }
  })

  it("U4 restores the primary and leaves absent a tui.jsonc that vanished during the failed write", async () => {
    const w = partlyWritten(() => {
      w.store.contents.delete(TUI)
      throw new Error("ENOENT")
    })
    expect(await w.set.set(NEW)).toEqual({
      ok: false,
      reason: `${editorReason("ENOENT")}; ${PRIMARY} restored to its original bytes (sha256 ${sha(text(OLD))}); ${TUI} restored when partly written`,
    })
    expect([w.store.text(PRIMARY), w.store.text(TUI)]).toEqual([text(OLD), undefined])
    expect(w.store.replaces).toEqual([PRIMARY, TUI, TUI, PRIMARY])
  })

  it("U4 names a partly written tui.jsonc that cannot be put back, whatever was thrown", async () => {
    const thrown = partlyWritten(() => {
      throw new Error("EROFS")
    })
    expect(await thrown.set.set(NEW)).toEqual({
      ok: false,
      reason: `${editorReason("EROFS")}; ${PRIMARY} restored to its original bytes (sha256 ${sha(text(OLD))}); ${TUI} restored when partly written; ${TUI} could not be restored: EROFS`,
    })
    expect([thrown.store.text(PRIMARY), thrown.store.text(TUI)]).toEqual([text(OLD), "PARTIAL"])
    expect(thrown.store.replaces).toEqual([PRIMARY, TUI, TUI, TUI, PRIMARY])

    const plain = partlyWritten(() => {
      throw "read-only"
    })
    expect(await plain.set.set(NEW)).toEqual({
      ok: false,
      reason: `${editorReason("read-only")}; ${PRIMARY} restored to its original bytes (sha256 ${sha(text(OLD))}); ${TUI} restored when partly written; ${TUI} could not be restored: read-only`,
    })
  })

  it("U5 reports a tui.jsonc that cannot be put back after the primary's revert failed", async () => {
    const w = world({ [PRIMARY]: text(OLD), [TUI]: text(OLD) })
    const change = await w.set.set(NEW)
    if (!change.ok) throw new Error(change.reason)
    const replace = w.store.replace.bind(w.store)
    let tuiWrites = 0
    w.store.replace = async (file, bytes) => {
      if (file === TUI && ++tuiWrites === 2) throw new Error("EROFS")
      return replace(file, bytes)
    }
    w.store.failReplace.add(PRIMARY)
    w.store.replaces = []
    expect(await w.set.revert(change.previous)).toEqual({
      ok: false,
      reason: `${PRIMARY} could not be written: cannot write ${PRIMARY}; ${TUI} could not be put back after its change`,
    })
    expect([w.store.text(PRIMARY), w.store.text(TUI)]).toEqual([text(NEW), text(OLD)])
    expect(w.store.replaces).toEqual([TUI, PRIMARY])
  })
})

describe("ConfigEntrySet: a {env:HOME} entry", () => {
  const HOME = "/home/u"
  const at = (version: string) => `{env:HOME}/parts/${version}/node_modules/@cortexkit/opencode-magic-context`
  const expanded = (version: string) => `${HOME}/parts/${version}/node_modules/@cortexkit/opencode-magic-context`

  it("[UC-MCL-10] set and revert keep a {env:HOME} entry's form in opencode.jsonc and tui.jsonc", async () => {
    const store = new FakeFiles({ [PRIMARY]: text(at("1.0.0")), [TUI]: text(at("1.0.0")) })
    const backups = new FakeBackups()
    const hash = new FakeHash()
    const env = { HOME }
    const set = new ConfigEntrySet(
      store,
      new PluginEntryEditor(store, hash, backups, PRIMARY, "opencode.jsonc", env),
      new PluginEntryEditor(store, hash, backups, TUI, "tui.jsonc", env),
      env,
    )
    const change = await set.set(expanded("2.0.0"))
    expect(change.ok).toBe(true)
    if (!change.ok) return
    expect(change.previous).toEqual({ opencode: expanded("1.0.0"), tui: expanded("1.0.0") })
    expect([store.text(PRIMARY), store.text(TUI)]).toEqual([text(at("2.0.0")), text(at("2.0.0"))])
    const back = await set.revert(change.previous)
    expect(back.ok).toBe(true)
    expect([store.text(PRIMARY), store.text(TUI)]).toEqual([text(at("1.0.0")), text(at("1.0.0"))])
  })
})
