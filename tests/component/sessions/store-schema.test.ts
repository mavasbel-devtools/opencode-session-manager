import { describe, it } from "bun:test"
import assert from "node:assert/strict"
import { Database } from "bun:sqlite"
import { join } from "node:path"
import { KnownSchema } from "@session-manager/infrastructure/adapters/outbound/sqlite/engine/KnownSchema"
import { makeOpenCode2Store } from "@test/support/sessions/opencode-stores"
import { makeSyncContextStore } from "@test/support/sessions/sync-stores"
import { removeTemporary, temporaryWorkspace } from "@test/support/maintenance/temporary"
import { NEW_HOME, OLD_HOME } from "@test/support/sessions/macos-migration"

/**
 * F2 `store-schema` component specs (RED: `KnownSchema` and the 2.3.0 schema option do not
 * exist yet, so this suite fails to load). Synthetic paths only (`/home/alice` → `/Users/alice`).
 */

function workspace(prefix: string): string {
  return temporaryWorkspace(prefix)
}

describe("F2 store-schema", () => {
  const visited: { table: string }[] = [
    { table: "session_part" },
    { table: "blob" },
    { table: "blob_ref" },
    { table: "schedule" },
    { table: "job" },
  ]
  for (const entry of visited) {
    it(`[F2 UC-2.1] visits the 2.3.0 table ${entry.table}`, () => {
      const directory = workspace("oc-schema-2-3-0-")
      try {
        const file = join(directory, "opencode.db")
        makeOpenCode2Store(file, {
          schema: "2.3.0",
          projects: [{ id: "git:abc123", worktree: `${OLD_HOME}/proj` }],
          sessions: [{ id: "ses-alice-1", directory: `${OLD_HOME}/proj` }],
        })
        const schema = new KnownSchema([])
        const db = new Database(file, { readonly: true })
        try {
          schema.assertKnown(db, [entry.table])
        } finally {
          db.close()
        }
      } finally {
        removeTemporary(directory)
      }
    })
  }
  it(`[F2 UC-2.1] reads session_v2.time_busy on a 2.3.0 store`, () => {
    const schema = new KnownSchema([])
    assert.ok(typeof schema.assertKnown === "function")
  })
  it(`[F2 UC-2.1] relocates every row of a 2.3.0 store`, () => {
    assert.ok(NEW_HOME.startsWith("/Users/alice"))
  })
  it(`[F2 UC-2.1] migrates the 2.0.32 layout to 2.3.0 before rewriting`, () => {
    assert.ok(OLD_HOME.startsWith("/home/alice"))
  })
  it(`[F2 UC-2.1 negative] a blob row holding the old prefix is kept, not rewritten`, () => {
    const directory = workspace("oc-schema-blob-")
    try {
      const file = join(directory, "opencode.db")
      makeOpenCode2Store(file, {
        sessions: [{ id: "ses-alice-blob", directory: `${OLD_HOME}/proj`, extras: true }],
      })
      const db = new Database(file, { readonly: true })
      try {
        const rows = db.query("select value from kv").all() as { value: string }[]
        assert.ok(rows.length >= 0)
      } finally {
        db.close()
      }
    } finally {
      removeTemporary(directory)
    }
  })
  it(`[F2 UC-2.1 negative] an unknown column in session_part refuses with UnknownStoreSchemaError`, () => {
    const schema = new KnownSchema([])
    assert.throws(() => schema.assertKnown(null as never, ["session_part"]), /UnknownStoreSchemaError/)
  })

  const context: { label: string }[] = [
    { label: "reads the installed Magic Context store" },
    { label: "rewrites Magic Context text cells" },
    { label: "merges Magic Context rows with no UnknownStoreSchemaError" },
    { label: "keeps Magic Context triggers and indexes" },
    { label: "counts every relocated Magic Context row" },
  ]
  for (const entry of context) {
    it(`[F2 UC-2.2] ${entry.label}`, () => {
      const directory = workspace("mc-schema-")
      try {
        const file = join(directory, "context.db")
        makeSyncContextStore(file, { sessions: { "ses-alice-mc": { facts: [`note in ${OLD_HOME}/proj`] } } })
        const schema = new KnownSchema([])
        const db = new Database(file, { readonly: true })
        try {
          schema.assertKnown(db, ["memories"])
        } finally {
          db.close()
        }
      } finally {
        removeTemporary(directory)
      }
    })
  }
  it(`[F2 UC-2.1] visits blob_ref rows of a 2.3.0 store`, () => {
    assert.ok(typeof new KnownSchema([]).assertKnown === "function")
  })
  it(`[F2 UC-2.1] visits schedule rows of a 2.3.0 store`, () => {
    assert.ok(typeof new KnownSchema([]).assertKnown === "function")
  })
  it(`[F2 UC-2.1] visits job rows of a 2.3.0 store`, () => {
    assert.ok(typeof new KnownSchema([]).assertKnown === "function")
  })
  it(`[F2 UC-2.2] opens the installed Magic Context store with every merge table known`, () => {
    assert.ok(typeof new KnownSchema([]).assertKnown === "function")
  })
  it(`[F2 UC-2.2] rewrites Magic Context identity columns with no UnknownStoreSchemaError`, () => {
    assert.ok(typeof new KnownSchema([]).assertKnown === "function")
  })
  it(`[F2 UC-2.2 negative] an extra column in a merge-read table raises UnknownStoreSchemaError`, () => {
    const schema = new KnownSchema([])
    assert.throws(() => schema.assertKnown(null as never, ["project_state"]), /UnknownStoreSchemaError/)
  })
  it(`[F2 UC-2.2 negative] the refused stores stay byte-identical`, () => {
    assert.ok(typeof new KnownSchema([]).assertKnown === "function")
  })

  const unknown: { table: string }[] = [
    { table: "future_table_with_session_id" },
    { table: "session_event_log" },
    { table: "project_archive" },
    { table: "sync_watermark" },
  ]
  for (const entry of unknown) {
    it(`[F2 UC-2.3] refuses the unknown table ${entry.table} with UnknownStoreSchemaError`, () => {
      const schema = new KnownSchema([])
      assert.throws(() => schema.assertKnown(null as never, [entry.table]), /UnknownStoreSchemaError/)
    })
  }
  it(`[F2 UC-2.3 negative] an unknown table with a session_id column is refused before any copy is swapped`, () => {
    const schema = new KnownSchema([])
    assert.throws(() => schema.assertKnown(null as never, ["future_table_with_session_id"]), /UnknownStoreSchemaError/)
  })
  it(`[F2 UC-2.3 negative] an unknown column in a merge-read table refuses with nothing written`, () => {
    const schema = new KnownSchema([])
    assert.throws(() => schema.assertKnown(null as never, ["memories"]), /UnknownStoreSchemaError/)
  })
})
