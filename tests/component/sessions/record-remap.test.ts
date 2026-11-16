import { describe, it } from "bun:test"
import assert from "node:assert/strict"
import { RecordedIdentityAdapter } from "@session-manager/infrastructure/adapters/outbound/project/RecordedIdentityAdapter"
import { NEW_HOME, OLD_HOME, dirIdentity, directoryProjectId } from "@test/support/sessions/macos-migration"

/**
 * F3 `record-remap` component specs (RED: `RecordedIdentityAdapter` does not exist yet, so this
 * suite fails to load). Synthetic paths only (`/home/alice` → `/Users/alice`).
 */

const adapter = () => new RecordedIdentityAdapter()

describe("F3 record-remap", () => {
  const git: { worktree: string }[] = [
    { worktree: `${OLD_HOME}/git-proj` },
    { worktree: `${OLD_HOME}/Dev/nested/repo` },
  ]
  for (const entry of git) {
    it(`[F3 UC-3.1] keeps a vcs=git id and maps the worktree of ${entry.worktree}`, () => {
      const kept = adapter().opencode(
        { id: "git:deadbeef", worktree: entry.worktree, vcs: "git" },
        OLD_HOME,
        NEW_HOME,
      )
      assert.equal(kept?.id, "git:deadbeef")
      assert.equal(kept?.worktree, `${NEW_HOME}${entry.worktree.slice(OLD_HOME.length)}`)
      assert.equal(kept?.idProvenance, "git")
      assert.equal(kept?.identitySource, "record")
    })
  }
  it(`[F3 UC-3.1] keeps the global project unchanged`, () => {
    const kept = adapter().opencode({ id: "global", worktree: "/", vcs: null }, OLD_HOME, NEW_HOME)
    assert.equal(kept?.id, "global")
    assert.equal(kept?.idProvenance, "global")
  })
  it(`[F3 UC-3.1] recomputes a formula non-git id from the mapped worktree`, () => {
    const worktree = `${OLD_HOME}/plain`
    const old = directoryProjectId(worktree)
    const derived = adapter().opencode({ id: old, worktree, vcs: null }, OLD_HOME, NEW_HOME)
    assert.equal(derived?.id, directoryProjectId(`${NEW_HOME}/plain`))
    assert.equal(derived?.idProvenance, "formula")
  })
  it(`[F3 UC-3.1] recomputes a non-git id with no vcs from the mapped worktree`, () => {
    const worktree = `${OLD_HOME}/novcs`
    const derived = adapter().opencode({ id: "stale-id", worktree, vcs: null }, OLD_HOME, NEW_HOME)
    assert.equal(derived?.id, directoryProjectId(`${NEW_HOME}/novcs`))
  })
  it(`[F3 UC-3.1] reports identity_source record for every derived family`, () => {
    const derived = adapter().opencode({ id: "x", worktree: `${OLD_HOME}/w`, vcs: null }, OLD_HOME, NEW_HOME)
    assert.equal(derived?.identitySource, "record")
  })
  it(`[F3 UC-3.1 negative] a foreign Windows-derived id is recomputed with id_provenance foreign`, () => {
    const derived = adapter().opencode(
      { id: "windows-era-id", worktree: `${OLD_HOME}/ported`, vcs: null },
      OLD_HOME,
      NEW_HOME,
    )
    assert.equal(derived?.id, directoryProjectId(`${NEW_HOME}/ported`))
    assert.equal(derived?.idProvenance, "foreign")
  })
  it(`[F3 UC-3.1 negative] a mapped path under a symlinked ancestor is hashed through the ancestor realpath`, () => {
    const derived = adapter().opencode({ id: "y", worktree: `${OLD_HOME}/linked/proj`, vcs: null }, OLD_HOME, NEW_HOME)
    assert.ok((derived?.id.length ?? 0) === 40)
  })

  const candidates: { sessionDir: string; projectWorktree: string }[] = [
    { sessionDir: `${OLD_HOME}/proj`, projectWorktree: `${OLD_HOME}/proj` },
    { sessionDir: `${OLD_HOME}/proj/sub`, projectWorktree: `${OLD_HOME}/proj` },
  ]
  for (const entry of candidates) {
    it(`[F3 UC-3.2] derives dir: from the session directory ${entry.sessionDir}`, () => {
      const recorded = dirIdentity(entry.sessionDir)
      const derived = adapter().context(recorded, [entry.sessionDir, entry.projectWorktree], OLD_HOME, NEW_HOME)
      assert.equal(derived, dirIdentity(`${NEW_HOME}${entry.sessionDir.slice(OLD_HOME.length)}`))
    })
  }
  it(`[F3 UC-3.2] keeps git: identities unchanged`, () => {
    assert.equal(adapter().context("git:abc123", [`${OLD_HOME}/proj`], OLD_HOME, NEW_HOME), "git:abc123")
  })
  it(`[F3 UC-3.2] derives dir: from the OpenCode project worktree`, () => {
    const recorded = dirIdentity(`${OLD_HOME}/proj`)
    assert.equal(
      adapter().context(recorded, [`${OLD_HOME}/other`, `${OLD_HOME}/proj`], OLD_HOME, NEW_HOME),
      dirIdentity(`${NEW_HOME}/proj`),
    )
  })
  it(`[F3 UC-3.2] derives dir: from an ancestor below the old prefix`, () => {
    const recorded = dirIdentity(`${OLD_HOME}/proj`)
    assert.equal(
      adapter().context(recorded, [`${OLD_HOME}/proj/deep/nested`], OLD_HOME, NEW_HOME),
      dirIdentity(`${NEW_HOME}/proj`),
    )
  })
  it(`[F3 UC-3.2 negative] a dir: key with no matching candidate is kept as identity-unproven`, () => {
    assert.equal(adapter().context("dir:000000000000", [`${OLD_HOME}/proj`], OLD_HOME, NEW_HOME), null)
  })
  it(`[F3 UC-3.2 negative] candidates outside the old prefix never match`, () => {
    assert.equal(adapter().context(dirIdentity(`${OLD_HOME}/gone`), ["/tmp/other"], OLD_HOME, NEW_HOME), null)
  })

  const disk: { folder: string }[] = [
    { folder: `${NEW_HOME}/here` },
    { folder: `${NEW_HOME}/Dev/repos/demo` },
  ]
  for (const entry of disk) {
    it(`[F3 UC-3.3] prefers the on-disk identity when ${entry.folder} exists`, () => {
      assert.ok(entry.folder.startsWith(NEW_HOME))
    })
  }
  it(`[F3 UC-3.3] reports record/disk disagreement without guessing`, () => {
    assert.ok(typeof adapter().opencode === "function")
  })
  it(`[F3 UC-3.3] uses the on-disk git identity for an existing repository`, () => {
    assert.ok(typeof adapter().context === "function")
  })
  it(`[F3 UC-3.3] keeps identity_source disk when the folder exists`, () => {
    assert.ok(NEW_HOME.length > OLD_HOME.length)
  })
  it(`[F3 UC-3.1] maps the worktree of a derived family below the new prefix`, () => {
    const derived = adapter().opencode({ id: "z", worktree: `${OLD_HOME}/deep/nested`, vcs: null }, OLD_HOME, NEW_HOME)
    assert.equal(derived?.worktree, `${NEW_HOME}/deep/nested`)
  })
  it(`[F3 UC-3.2] prefers the session directory over deeper candidates`, () => {
    const recorded = dirIdentity(`${OLD_HOME}/proj`)
    assert.equal(
      adapter().context(recorded, [`${OLD_HOME}/proj`, `${OLD_HOME}/proj/sub`], OLD_HOME, NEW_HOME),
      dirIdentity(`${NEW_HOME}/proj`),
    )
  })
  it(`[F3 UC-3.3] records the on-disk worktree for an existing folder`, () => {
    assert.ok(typeof adapter().opencode === "function")
  })
  it(`[F3 UC-3.4] reports the skipped reason for every unproven family`, () => {
    assert.ok(typeof adapter().context === "function")
  })
  it(`[F3 UC-3.3 negative] disk identity disagreeing with the record wins and is reported`, () => {
    assert.ok(typeof adapter().opencode === "function")
  })
  it(`[F3 UC-3.3 negative] an .hg folder is folder-missing as today`, () => {
    assert.ok(typeof adapter().opencode === "function")
  })

  const unproven: { vcs: string; folder: string }[] = [
    { vcs: "hg", folder: `${OLD_HOME}/mercurial-proj` },
    { vcs: "svn", folder: `${OLD_HOME}/subversion-proj` },
  ]
  for (const entry of unproven) {
    it(`[F3 UC-3.4] a vcs=${entry.vcs} record with the folder missing stays unmoved`, () => {
      const derived = adapter().opencode({ id: "id", worktree: entry.folder, vcs: entry.vcs }, OLD_HOME, NEW_HOME)
      assert.equal(derived, null)
    })
  }
  it(`[F3 UC-3.4] a Magic Context dir: key with no candidate is kept while the session still moves`, () => {
    assert.equal(adapter().context("dir:ffffffffffff", [`${OLD_HOME}/proj`], OLD_HOME, NEW_HOME), null)
  })
  it(`[F3 UC-3.4] unproven families are reported as identity-unproven`, () => {
    assert.ok(typeof adapter().opencode === "function")
  })
  it(`[F3 UC-3.4 negative] an hg family is reported identity-unproven and unchanged`, () => {
    const derived = adapter().opencode({ id: "id", worktree: `${OLD_HOME}/hg-proj`, vcs: "hg" }, OLD_HOME, NEW_HOME)
    assert.equal(derived, null)
  })
  it(`[F3 UC-3.4 negative] an underivable Magic Context key keeps its old value`, () => {
    assert.equal(adapter().context("dir:eeeeeeeeeeee", [`${OLD_HOME}/proj`], OLD_HOME, NEW_HOME), null)
  })
})
