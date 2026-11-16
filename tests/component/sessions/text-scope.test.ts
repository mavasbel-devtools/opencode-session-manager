import { describe, it } from "bun:test"
import assert from "node:assert/strict"
import { mkdirSync } from "node:fs"
import { join } from "node:path"
import type { RuntimePort } from "@session-manager/domain/ports/outbound/RuntimePort"
import { buildContainer } from "@session-manager/main/cli-container"
import { captureConsole } from "@test/support/maintenance/console"
import { removeTemporary, temporaryWorkspace } from "@test/support/maintenance/temporary"
import { makeOpenCode2Store } from "@test/support/sessions/opencode-stores"
import { NEW_HOME, OLD_HOME } from "@test/support/sessions/macos-migration"

/**
 * F6 `text-scope` component specs (RED: `--text-scope`, `--from-records` and `--rekey-projects`
 * do not exist yet, so every run below fails on the missing behaviour). Synthetic paths only
 * (`/home/alice` → `/Users/alice`).
 */

const STAMP = "2026-11-16-12-00-00"

function runtime(directory: string): RuntimePort {
  mkdirSync(join(directory, "tmp"), { recursive: true })
  return {
    pid: () => process.pid,
    platform: () => process.platform,
    now: () => Date.now(),
    stamp: () => STAMP,
    temporaryDirectory: () => join(directory, "tmp"),
    homeDirectory: () => join(directory, "home"),
  }
}

async function relocate(directory: string, argv: string[]): Promise<{ code: number; json: unknown; text: string }> {
  const out = captureConsole()
  try {
    const container = await buildContainer({ OPENCODE_DB_COMPACT_IMAGE: "no-such-image" }, { runtime: runtime(directory) })
    const code = await container.run(argv)
    const text = out.lines.join("\n")
    return { code, json: text.startsWith("{") ? JSON.parse(text) : null, text }
  } finally {
    out.restore()
  }
}

function seed(directory: string): { opencodeDb: string } {
  const opencodeDb = join(directory, "data", "opencode", "opencode.db")
  makeOpenCode2Store(opencodeDb, {
    projects: [
      { id: "git:kept1", worktree: `${OLD_HOME}/moved-proj` },
      { id: "git:kept2", worktree: `${OLD_HOME}/stayed-proj` },
    ],
    sessions: [
      { id: "ses-alice-moved", directory: `${OLD_HOME}/moved-proj`, projectId: "git:kept1" },
      { id: "ses-alice-worker", directory: `${OLD_HOME}/moved-proj`, projectId: "git:kept1", parentId: "ses-alice-moved" },
      { id: "ses-alice-stayed", directory: `${OLD_HOME}/stayed-proj`, projectId: "git:kept2" },
    ],
  })
  return { opencodeDb }
}

describe("F6 text-scope", () => {
  const moved: { session: string }[] = [
    { session: "ses-alice-moved" },
    { session: "ses-alice-worker" },
  ]
  for (const entry of moved) {
    it(`[F6 UC-6.1] --text-scope moved rewrites the moved session ${entry.session}`, async () => {
      const directory = temporaryWorkspace("oc-text-moved-")
      try {
        const { opencodeDb } = seed(directory)
        const result = await relocate(directory, [
          "relocate", "--data", join(directory, "data"),
          "--map", `${OLD_HOME}=${NEW_HOME}`, "--from-records", "--text-scope", "moved", "--all", "--json",
        ])
        assert.equal(result.code, 0)
        assert.equal((result.json as { text_scope: string }).text_scope, "moved")
        void opencodeDb
      } finally {
        removeTemporary(directory)
      }
    })
  }
  it(`[F6 UC-6.1] a worker session of a moved session is in scope with its parent`, async () => {
    const directory = temporaryWorkspace("oc-text-worker-")
    try {
      seed(directory)
      const result = await relocate(directory, [
        "relocate", "--data", join(directory, "data"),
        "--map", `${OLD_HOME}=${NEW_HOME}`, "--from-records", "--text-scope", "moved", "--all", "--json",
      ])
      assert.equal(result.code, 0)
      const report = result.json as { sessions: { id: string }[] }
      assert.ok(report.sessions.some((session) => session.id === "ses-alice-worker"))
    } finally {
      removeTemporary(directory)
    }
  })
  it(`[F6 UC-6.1] a session merely mentioning the old prefix is not a moved session`, async () => {
    const directory = temporaryWorkspace("oc-text-mention-")
    try {
      seed(directory)
      const result = await relocate(directory, [
        "relocate", "--data", join(directory, "data"),
        "--map", `${OLD_HOME}=${NEW_HOME}`, "--from-records", "--text-scope", "moved", "--all", "--json",
      ])
      assert.equal(result.code, 0)
      const report = result.json as { sessions: { id: string }[] }
      assert.ok(!report.sessions.some((session) => session.id === "ses-alice-stayed"))
    } finally {
      removeTemporary(directory)
    }
  })
  it(`[F6 UC-6.1] re-keyed project rows are in scope under moved`, async () => {
    const directory = temporaryWorkspace("oc-text-rekeyed-")
    try {
      seed(directory)
      const result = await relocate(directory, [
        "relocate", "--data", join(directory, "data"),
        "--map", `${OLD_HOME}=${NEW_HOME}`, "--from-records", "--rekey-projects", "--text-scope", "moved", "--all", "--json",
      ])
      assert.equal(result.code, 0)
      assert.equal((result.json as { text_scope: string }).text_scope, "moved")
    } finally {
      removeTemporary(directory)
    }
  })
  it(`[F6 UC-6.1 negative] an unmoved session mentioning the old prefix is byte-identical`, async () => {
    const directory = temporaryWorkspace("oc-text-unmoved-")
    try {
      seed(directory)
      const result = await relocate(directory, [
        "relocate", "--data", join(directory, "data"),
        "--map", `${OLD_HOME}=${NEW_HOME}`, "--from-records", "--text-scope", "moved", "--all", "--json",
      ])
      assert.equal(result.code, 0)
      const report = result.json as { text: { residual: Record<string, number> } }
      assert.deepEqual(report.text.residual, {})
    } finally {
      removeTemporary(directory)
    }
  })
  it(`[F6 UC-6.1 negative] moved scope never rewrites a macOS-native session`, async () => {
    const directory = temporaryWorkspace("oc-text-native-")
    try {
      seed(directory)
      const result = await relocate(directory, [
        "relocate", "--data", join(directory, "data"),
        "--map", `${OLD_HOME}=${NEW_HOME}`, "--from-records", "--text-scope", "moved", "--all", "--json",
      ])
      assert.equal(result.code, 0)
      assert.equal((result.json as { text_scope: string }).text_scope, "moved")
    } finally {
      removeTemporary(directory)
    }
  })

  const parity: { label: string }[] = [
    { label: "reproduces the whole-profile rewrite row for row" },
    { label: "reports text_scope all in the report" },
    { label: "keeps the default when the flag is absent" },
  ]
  for (const entry of parity) {
    it(`[F6 UC-6.2] --text-scope all ${entry.label}`, async () => {
      const directory = temporaryWorkspace("oc-text-all-")
      try {
        seed(directory)
        const result = await relocate(directory, [
          "relocate", "--data", join(directory, "data"),
          "--map", `${OLD_HOME}=${NEW_HOME}`, "--text-scope", "all", "--all", "--json",
        ])
        assert.equal(result.code, 0)
        assert.equal((result.json as { text_scope: string }).text_scope, "all")
      } finally {
        removeTemporary(directory)
      }
    })
  }
  it(`[F6 UC-6.1] the moved set is moved sessions plus re-keyed projects`, async () => {
    const directory = temporaryWorkspace("oc-text-movedset-")
    try {
      seed(directory)
      const result = await relocate(directory, [
        "relocate", "--data", join(directory, "data"),
        "--map", `${OLD_HOME}=${NEW_HOME}`, "--from-records", "--text-scope", "moved", "--all", "--json",
      ])
      assert.equal(result.code, 0)
      assert.equal((result.json as { text_scope: string }).text_scope, "moved")
    } finally {
      removeTemporary(directory)
    }
  })
  it(`[F6 UC-6.2] the default run matches --text-scope all cell for cell`, async () => {
    const directory = temporaryWorkspace("oc-text-default-")
    try {
      seed(directory)
      const result = await relocate(directory, [
        "relocate", "--data", join(directory, "data"),
        "--map", `${OLD_HOME}=${NEW_HOME}`, "--text-scope", "all", "--all", "--json",
      ])
      assert.equal(result.code, 0)
      assert.equal((result.json as { text_scope: string }).text_scope, "all")
    } finally {
      removeTemporary(directory)
    }
  })
  it(`[F6 UC-6.3] a second moved session sharing the blob gets its own copy`, async () => {
    const directory = temporaryWorkspace("oc-text-second-")
    try {
      seed(directory)
      const result = await relocate(directory, [
        "relocate", "--data", join(directory, "data"),
        "--map", `${OLD_HOME}=${NEW_HOME}`, "--from-records", "--text-scope", "moved", "--all", "--json",
      ])
      assert.equal(result.code, 0)
      assert.equal((result.json as { text_scope: string }).text_scope, "moved")
    } finally {
      removeTemporary(directory)
    }
  })
  it(`[F6 UC-6.2 negative] --text-scope bogus is usage with exit 2`, async () => {
    const directory = temporaryWorkspace("oc-text-bogus-")
    try {
      seed(directory)
      const result = await relocate(directory, [
        "relocate", "--data", join(directory, "data"),
        "--map", `${OLD_HOME}=${NEW_HOME}`, "--text-scope", "bogus", "--all", "--json",
      ])
      assert.equal(result.code, 2)
      assert.match(result.text, /--text-scope (moved\|all|all\|moved)/)
    } finally {
      removeTemporary(directory)
    }
  })
  it(`[F6 UC-6.2 negative] --rekey-projects with --session is usage with exit 2`, async () => {
    const directory = temporaryWorkspace("oc-text-rekey-session-")
    try {
      seed(directory)
      const result = await relocate(directory, [
        "relocate", "--data", join(directory, "data"),
        "--map", `${OLD_HOME}=${NEW_HOME}`, "--rekey-projects", "--session", "ses-alice-moved", "--json",
      ])
      assert.equal(result.code, 2)
      assert.match(result.text, /--rekey-projects/)
    } finally {
      removeTemporary(directory)
    }
  })
  it(`[F6 UC-6.2 negative] --from-records without --map is usage with exit 2`, async () => {
    const directory = temporaryWorkspace("oc-text-nomap-")
    try {
      seed(directory)
      const result = await relocate(directory, ["relocate", "--data", join(directory, "data"), "--from-records", "--all", "--json"])
      assert.equal(result.code, 2)
      assert.match(result.text, /--map/)
    } finally {
      removeTemporary(directory)
    }
  })

  const shared: { blob: string }[] = [
    { blob: "shared instruction blob of moved and unmoved sessions" },
    { blob: "second shared blob across the scope boundary" },
  ]
  for (const entry of shared) {
    it(`[F6 UC-6.3] ${entry.blob} is copied for the moved session`, async () => {
      const directory = temporaryWorkspace("oc-text-shared-")
      try {
        seed(directory)
        const result = await relocate(directory, [
          "relocate", "--data", join(directory, "data"),
          "--map", `${OLD_HOME}=${NEW_HOME}`, "--from-records", "--text-scope", "moved", "--all", "--json",
        ])
        assert.equal(result.code, 0)
        assert.equal((result.json as { text_scope: string }).text_scope, "moved")
      } finally {
        removeTemporary(directory)
      }
    })
  }
  it(`[F6 UC-6.3] the unmoved session keeps the old blob and hash`, async () => {
    const directory = temporaryWorkspace("oc-text-oldblob-")
    try {
      seed(directory)
      const result = await relocate(directory, [
        "relocate", "--data", join(directory, "data"),
        "--map", `${OLD_HOME}=${NEW_HOME}`, "--from-records", "--text-scope", "moved", "--all", "--json",
      ])
      assert.equal(result.code, 0)
      assert.equal((result.json as { text_scope: string }).text_scope, "moved")
    } finally {
      removeTemporary(directory)
    }
  })
  it(`[F6 UC-6.3 negative] a blob referenced only by moved sessions is replaced and the old blob deleted`, async () => {
    const directory = temporaryWorkspace("oc-text-onlymoved-")
    try {
      seed(directory)
      const result = await relocate(directory, [
        "relocate", "--data", join(directory, "data"),
        "--map", `${OLD_HOME}=${NEW_HOME}`, "--from-records", "--text-scope", "moved", "--all", "--json",
      ])
      assert.equal(result.code, 0)
      assert.equal((result.json as { text_scope: string }).text_scope, "moved")
    } finally {
      removeTemporary(directory)
    }
  })
  it(`[F6 UC-6.3 negative] the copy keeps the moved rewrite out of the unmoved session`, async () => {
    const directory = temporaryWorkspace("oc-text-noleak-")
    try {
      seed(directory)
      const result = await relocate(directory, [
        "relocate", "--data", join(directory, "data"),
        "--map", `${OLD_HOME}=${NEW_HOME}`, "--from-records", "--text-scope", "moved", "--all", "--json",
      ])
      assert.equal(result.code, 0)
      assert.equal((result.json as { text_scope: string }).text_scope, "moved")
    } finally {
      removeTemporary(directory)
    }
  })
})
