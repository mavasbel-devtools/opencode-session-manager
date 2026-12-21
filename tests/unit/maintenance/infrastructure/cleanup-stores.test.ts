import { afterEach, describe, expect, it } from "bun:test"
import { existsSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { Database } from "bun:sqlite"
import { CleanupVerificationError } from "@session-manager/domain/errors/CleanupVerificationError"
import { UnknownStoreSchemaError } from "@session-manager/domain/errors/UnknownStoreSchemaError"
import { cutoffMs } from "@session-manager/domain/model/Cleanup"
import { BunMagicContextCleanupStoreAdapter } from "@session-manager/infrastructure/adapters/outbound/sqlite/BunMagicContextCleanupStoreAdapter"
import { BunOpenCodeCleanupStoreAdapter } from "@session-manager/infrastructure/adapters/outbound/sqlite/BunOpenCodeCleanupStoreAdapter"
import { fileSha } from "@test/support/maintenance/database"
import { removeTemporary } from "@test/support/maintenance/temporary"
import { cleanupProfilePaths, makeCleanupMagicContextStore, makeCleanupOpenCodeStore, type CleanupMagicContextSpec } from "@test/support/sessions/cleanup-stores"
import { SCHEMA_2_0_32 } from "@test/support/sessions/opencode-stores"

const NOW = 1_800_000_000_000
const CUTOFF = cutoffMs(NOW, 30)
const OLD = CUTOFF - 1
const RECENT = CUTOFF + 1
const adapter = new BunOpenCodeCleanupStoreAdapter()
const workspaces: string[] = []

function workspace(): string {
  const dir = mkdtempSync(join(tmpdir(), "oc-cleanup-stores-"))
  workspaces.push(dir)
  return dir
}

function rows(file: string, table: string): Record<string, unknown>[] {
  const db = new Database(file, { readonly: true })
  try {
    return db.query(`select * from "${table}"`).all() as Record<string, unknown>[]
  } finally {
    db.close()
  }
}

function ftsRowids(file: string): number[] {
  const db = new Database(file, { readonly: true })
  try {
    return (db.query("select rowid from message_history_fts order by rowid").all() as { rowid: number }[]).map((row) => Number(row.rowid))
  } finally {
    db.close()
  }
}

function ids(file: string, table: string): string[] {
  return rows(file, table).map((row) => String(row["id"] ?? row["session_id"]))
}

afterEach(() => {
  for (const dir of workspaces.splice(0)) removeTemporary(dir)
})

describe("OpenCode cleanup store adapter", () => {
  it("UC-CL1 inspects expired sessions, orphans, repairs and blobs without changing the file", () => {
    const file = join(workspace(), "opencode.db")
    makeCleanupOpenCodeStore(file, {
      sessions: [
        { id: "old_v1", v1: true, v2: false, timeUpdated: OLD },
        { id: "old_v2", timeUpdated: OLD },
        { id: "old_both", v1: true, timeUpdated: OLD },
        { id: "at_cutoff", v1: true, timeUpdated: CUTOFF },
        { id: "recent_both", v1: true, timeUpdated: RECENT },
        { id: "dangling", timeUpdated: RECENT, parentId: "gone_parent", forkSessionId: "gone_fork" },
      ],
      messages: [
        { id: "old_v1-m", sessionId: "old_v1" },
        { id: "orphan_m", sessionId: "missing_v1" },
      ],
      parts: [
        { id: "old_v1-p", messageId: "old_v1-m", sessionId: "old_v1" },
        { id: "orphan_p", messageId: "missing_m", sessionId: "missing_v1" },
      ],
      sessionMessages: [{ id: "old_v2-m", sessionId: "old_v2" }],
      sessionParts: [
        { messageId: "old_v2-m", ordinal: 0, sessionId: "old_v2" },
        { messageId: "missing_m2", ordinal: 0, sessionId: "recent_both" },
      ],
      blobs: [{ hash: "h_keep" }, { hash: "h_orphan" }, { hash: "h_unref" }],
      blobRefs: [
        { sessionId: "recent_both", messageId: "m", hash: "h_keep", seq: 0 },
        { sessionId: "missing_v2", messageId: "m", hash: "h_orphan", seq: 0 },
      ],
    })
    const before = fileSha(file)
    const inspection = adapter.inspect(file, CUTOFF)
    expect(inspection).toEqual({
      sessions_v1: 4,
      sessions_v2: 5,
      overlap_sessions: 3,
      expired_v1_only: 1,
      expired_v2_only: 1,
      expired_overlap: 1,
      expired_sessions: 3,
      expired_messages: 2,
      expired_parts: 2,
      orphan_messages: 1,
      orphan_parts: 2,
      part_session_mismatches: 0,
      dangling_parent_ids: 1,
      dangling_fork_ids: 1,
      orphan_blob_refs: 1,
      unreferenced_blobs: 2,
    })
    expect(fileSha(file)).toBe(before)
  })

  it("UC-CL2 deletes old v1, v2 and overlap sessions together and keeps the cutoff boundary and recent overlap", () => {
    const file = join(workspace(), "opencode.db")
    makeCleanupOpenCodeStore(file, {
      projects: [{ id: "p_keep", worktree: "/work" }],
      kv: [{ key: "plugin:keep", value: '{"kept":true}' }],
      sessions: [
        { id: "old_v1", v1: true, v2: false, timeUpdated: OLD },
        { id: "old_v2", timeUpdated: OLD },
        { id: "old_both", v1: true, timeUpdated: OLD },
        { id: "at_cutoff", v1: true, timeUpdated: CUTOFF },
        { id: "recent_both", v1: true, timeUpdated: RECENT },
      ],
      messages: [{ id: "m_v1", sessionId: "old_both" }, { id: "m_v2", sessionId: "old_v2" }],
      parts: [{ id: "p_v1", messageId: "m_v1", sessionId: "old_both" }],
      sessionMessages: [{ id: "sm_v2", sessionId: "old_both" }],
      sessionParts: [{ messageId: "sm_v2", ordinal: 0, sessionId: "old_both" }],
      keyed: [
        { sessionId: "old_v2", inbox: true, pending: true, instruction: true, artifact: true, automation: true, job: true, blobV2: true, codemode: true },
        { sessionId: "old_both", todo: true, share: true },
        { sessionId: "recent_both", inbox: true, todo: true, share: true },
      ],
    })
    const inspection = adapter.inspect(file, CUTOFF)
    const result = adapter.apply(file, CUTOFF, "all")
    expect(result.verification.integrity).toEqual(["ok"])
    expect(result.verification.foreign_key_violations).toBe(0)
    expect(result.verification.failures).toEqual([])
    expect(result.deleted).toEqual({
      part: 1,
      session_part: 1,
      session_inbox: 1,
      session_pending: 1,
      instruction_state: 1,
      instruction_entry: 1,
      artifact: 1,
      automation: 1,
      job: 1,
      blob_v2: 1,
      codemode_repl_session: 1,
      codemode_repl_blob_ref: 1,
      todo: 1,
      session_share: 1,
      message: 2,
      session_message: 1,
      session_v2: 2,
      session: 2,
    })
    expect(result.deleted["session_v2"]).toBe(inspection.expired_v2_only + inspection.expired_overlap)
    expect(result.repaired).toEqual({})
    expect(ids(file, "session")).toEqual(["at_cutoff", "recent_both"])
    expect(ids(file, "session_v2")).toEqual(["at_cutoff", "recent_both"])
    expect(rows(file, "kv")).toHaveLength(1)
    expect(ids(file, "project").sort()).toEqual(["global", "p_keep"])
    expect(ids(file, "session_inbox")).toEqual(["inb_recent_both"])
    expect(ids(file, "todo")).toEqual(["recent_both"])

    const second = adapter.apply(file, CUTOFF, "all")
    expect(second.deleted).toEqual({})
    expect(second.repaired).toEqual({})
    expect(adapter.inspect(file, CUTOFF).expired_sessions).toBe(0)
  })

  it("UC-CL3 deletes orphan rows and blobs, repairs mismatches and dangling links only in repair all", () => {
    const fixture = {
      sessions: [
        { id: "keep", timeUpdated: RECENT, parentId: "missing_parent", forkSessionId: "missing_fork" },
        { id: "keep2", timeUpdated: RECENT },
        { id: "legacy_keep", v1: true, v2: false, timeUpdated: RECENT, parentId: "missing_legacy_parent" },
      ],
      messages: [{ id: "orphan_v1_m", sessionId: "gone_v1" }],
      parts: [{ id: "orphan_v1_p", messageId: "orphan_v1_m", sessionId: "gone_v1" }],
      sessionMessages: [
        { id: "keep_m", sessionId: "keep2" },
        { id: "orphan_v2_m", sessionId: "gone_v2" },
      ],
      sessionParts: [
        { messageId: "keep_m", ordinal: 0, sessionId: "keep" },
        { messageId: "orphan_v2_m", ordinal: 0, sessionId: "keep" },
      ],
      blobs: [{ hash: "h_keep" }, { hash: "h_orphan" }, { hash: "h_unref" }],
      blobRefs: [
        { sessionId: "keep", messageId: "keep_m", hash: "h_keep", seq: 0 },
        { sessionId: "gone_v2", messageId: "m", hash: "h_orphan", seq: 0 },
        { sessionId: "keep", messageId: "keep_m", hash: "h_missing", seq: 1 },
      ],
    }
    const repairedFile = join(workspace(), "opencode.db")
    makeCleanupOpenCodeStore(repairedFile, fixture)
    const inspection = adapter.inspect(repairedFile, CUTOFF)
    expect(inspection).toMatchObject({
      orphan_messages: 2,
      orphan_parts: 2,
      part_session_mismatches: 1,
      dangling_parent_ids: 2,
      dangling_fork_ids: 1,
      orphan_blob_refs: 2,
      unreferenced_blobs: 2,
    })
    const before = fileSha(repairedFile)
    const result = adapter.apply(repairedFile, CUTOFF, "all")
    expect(result.repaired).toEqual({
      "session_part.session_id": 1,
      "session_v2.parent_id": 1,
      "session_v2.fork_session_id": 1,
      "session.parent_id": 1,
    })
    expect(result.deleted).toEqual({
      part: 1,
      message: 1,
      session_part: 1,
      session_message: 1,
      blob_ref: 2,
      blob: 2,
    })
    expect(result.verification.failures).toEqual([])
    expect(rows(repairedFile, "session_part")).toEqual([expect.objectContaining({ message_id: "keep_m", session_id: "keep2" })])
    expect(rows(repairedFile, "session_v2").find((row) => row["id"] === "keep")).toMatchObject({ parent_id: null, fork_session_id: null })
    expect(rows(repairedFile, "session").find((row) => row["id"] === "legacy_keep")).toMatchObject({ parent_id: null })
    expect(rows(repairedFile, "blob").map((row) => row["hash"])).toEqual(["h_keep"])
    expect(rows(repairedFile, "blob_ref")).toEqual([expect.objectContaining({ session_id: "keep", hash: "h_keep" })])
    const afterAll = fileSha(repairedFile)
    const again = adapter.inspect(repairedFile, CUTOFF)
    expect(again).toMatchObject({ orphan_messages: 0, orphan_parts: 0, part_session_mismatches: 0, dangling_parent_ids: 0, dangling_fork_ids: 0, orphan_blob_refs: 0, unreferenced_blobs: 0 })
    adapter.apply(repairedFile, CUTOFF, "all")
    expect(fileSha(repairedFile)).toBe(afterAll)

    const noneFile = join(workspace(), "opencode.db")
    makeCleanupOpenCodeStore(noneFile, fixture)
    const none = adapter.apply(noneFile, CUTOFF, "none")
    expect(none.repaired).toEqual({})
    expect(none.deleted).toEqual({ part: 1, message: 1, session_part: 1, session_message: 1, blob_ref: 2, blob: 2 })
    expect(rows(noneFile, "session_part")).toEqual([expect.objectContaining({ message_id: "keep_m", session_id: "keep" })])
    expect(rows(noneFile, "session_v2").find((row) => row["id"] === "keep")).toMatchObject({ parent_id: "missing_parent", fork_session_id: "missing_fork" })
    expect(rows(noneFile, "session").find((row) => row["id"] === "legacy_keep")).toMatchObject({ parent_id: "missing_legacy_parent" })
    expect(fileSha(noneFile)).not.toBe(before)
  })

  it("UC-CL3 rolls back the whole transaction when a postcondition fails", () => {
    const file = join(workspace(), "opencode.db")
    makeCleanupOpenCodeStore(file, {
      sessions: [
        { id: "old", v1: true, timeUpdated: OLD },
        { id: "keep", timeUpdated: RECENT },
      ],
      sessionMessages: [{ id: "keep_m", sessionId: "keep" }],
      extraSql: `create trigger resurrect after delete on session_v2 begin
        insert into session_v2 (id, project_id, slug, directory, version, time_created, time_updated)
        values (old.id, old.project_id, old.slug, old.directory, old.version, old.time_created, old.time_updated);
      end;`,
    })
    const before = {
      session: rows(file, "session"),
      session_v2: rows(file, "session_v2"),
      session_message: rows(file, "session_message"),
    }
    let caught: unknown
    try {
      adapter.apply(file, CUTOFF, "all")
    } catch (error) {
      caught = error
    }
    expect(caught).toBeInstanceOf(CleanupVerificationError)
    expect((caught as CleanupVerificationError).storePath).toBe(file)
    expect((caught as CleanupVerificationError).failures).toContain("expired_sessions_remaining")
    expect({
      session: rows(file, "session"),
      session_v2: rows(file, "session_v2"),
      session_message: rows(file, "session_message"),
    }).toEqual(before)
  })

  it("UC-CL3 refuses an unknown table or column before any write and leaves the file unchanged", () => {
    for (const extraSql of ["create table surprise (id text primary key);", "alter table session add column surprise text;"]) {
      const file = join(workspace(), "opencode.db")
      makeCleanupOpenCodeStore(file, { sessions: [{ id: "old", timeUpdated: OLD }], extraSql })
      const before = fileSha(file)
      const expected = extraSql.includes("table surprise") ? ["surprise"] : ["session.surprise"]
      expect(() => adapter.inspect(file, CUTOFF)).toThrow(new UnknownStoreSchemaError(file, expected))
      expect(() => adapter.apply(file, CUTOFF, "all")).toThrow(new UnknownStoreSchemaError(file, expected))
      expect(fileSha(file)).toBe(before)
    }
  })

  it("UC-CL3 refuses a corrupt store without writing", () => {
    const file = join(workspace(), "opencode.db")
    writeFileSync(file, "this is not a sqlite database".repeat(100))
    const before = fileSha(file)
    expect(() => adapter.inspect(file, CUTOFF)).toThrow()
    expect(() => adapter.apply(file, CUTOFF, "all")).toThrow()
    expect(fileSha(file)).toBe(before)
  })

  it("handles legacy stores that lack the newer tables and the legacy generation", () => {
    const legacy = join(workspace(), "opencode-2.0.32.db")
    {
      const db = new Database(legacy)
      db.exec(SCHEMA_2_0_32)
      db.query("insert into project (id, worktree, time_created, time_updated, sandboxes) values ('global', '/', 1, 1, '[]')").run()
      db.query("insert into session_v2 (id, project_id, parent_id, slug, directory, version, time_created, time_updated) values ('old', 'global', null, 's', '/', '2.0.32', 1, ?)").run(OLD)
      db.query("insert into session_v2 (id, project_id, parent_id, slug, directory, version, time_created, time_updated) values ('keep', 'global', 'missing', 's', '/', '2.0.32', 1, ?)").run(RECENT)
      db.query("insert into session_v2 (id, project_id, parent_id, slug, directory, version, time_created, time_updated) values ('older_keep', 'global', null, 's', '/', '2.0.32', 1, ?)").run(RECENT)
      db.close()
    }
    expect(adapter.inspect(legacy, CUTOFF)).toMatchObject({ sessions_v1: 0, sessions_v2: 3, expired_sessions: 1, dangling_parent_ids: 1 })
    const result = adapter.apply(legacy, CUTOFF, "all")
    expect(result.deleted).toEqual({ session_v2: 1 })
    expect(result.repaired).toEqual({ "session_v2.parent_id": 1 })
    expect(ids(legacy, "session_v2").sort()).toEqual(["keep", "older_keep"])

    const v1Only = join(workspace(), "v1-only.db")
    {
      const db = new Database(v1Only)
      db.exec(
        "create table project (id text primary key, worktree text, time_created integer, time_updated integer, sandboxes text);" +
          "create table session (id text primary key, project_id text, parent_id text, slug text, directory text, title text, version text, time_created integer, time_updated integer);",
      )
      db.query("insert into project values ('global', '/', 1, 1, '[]')").run()
      db.query("insert into session values ('old', 'global', null, 's', '/', 't', '1', 1, ?)").run(OLD)
      db.query("insert into session values ('keep', 'global', null, 's', '/', 't', '1', 1, ?)").run(RECENT)
      db.close()
    }
    expect(adapter.inspect(v1Only, CUTOFF)).toMatchObject({ sessions_v1: 2, sessions_v2: 0, expired_sessions: 1 })
    expect(adapter.apply(v1Only, CUTOFF, "all").deleted).toEqual({ session: 1 })
    expect(ids(v1Only, "session")).toEqual(["keep"])
  })
  it("deletes blob refs of expired sessions and then their unreferenced blobs", () => {
    const file = join(workspace(), "opencode.db")
    makeCleanupOpenCodeStore(file, {
      sessions: [
        { id: "old", v1: true, timeUpdated: OLD },
        { id: "keep", v1: true, timeUpdated: RECENT },
      ],
      messages: [
        { id: "old-m", sessionId: "old" },
        { id: "keep-m", sessionId: "keep" },
      ],
      blobs: [{ hash: "h_expired" }, { hash: "h_keep" }],
      blobRefs: [
        { sessionId: "old", messageId: "old-m", hash: "h_expired", seq: 0 },
        { sessionId: "keep", messageId: "keep-m", hash: "h_keep", seq: 0 },
      ],
    })
    const inspection = adapter.inspect(file, CUTOFF)
    expect(inspection.orphan_blob_refs).toBe(0)
    expect(inspection.unreferenced_blobs).toBe(1)
    const result = adapter.apply(file, CUTOFF, "all")
    expect(result.verification.failures).toEqual([])
    expect(result.deleted).toEqual({ message: 1, blob_ref: 1, blob: 1, session_v2: 1, session: 1 })
    expect(rows(file, "message").map((row) => row["id"])).toEqual(["keep-m"])
    expect(rows(file, "blob").map((row) => row["hash"])).toEqual(["h_keep"])
    expect(rows(file, "blob_ref").map((row) => row["hash"])).toEqual(["h_keep"])
  })

  it("handles a minimal store without the legacy session table", () => {
    const file = join(workspace(), "v2-minimal.db")
    {
      const db = new Database(file)
      db.exec("create table session_v2 (id text primary key, time_updated integer, parent_id text, fork_session_id text);")
      db.query("insert into session_v2 values ('old', ?, null, null)").run(OLD)
      db.query("insert into session_v2 values ('keep', ?, 'missing_parent', 'missing_fork')").run(RECENT)
      db.close()
    }
    expect(adapter.inspect(file, CUTOFF)).toMatchObject({
      sessions_v1: 0,
      sessions_v2: 2,
      overlap_sessions: 0,
      expired_sessions: 1,
      dangling_parent_ids: 1,
      dangling_fork_ids: 1,
    })
    const result = adapter.apply(file, CUTOFF, "all")
    expect(result.verification.failures).toEqual([])
    expect(result.deleted).toEqual({ session_v2: 1 })
    expect(result.repaired).toEqual({ "session_v2.parent_id": 1, "session_v2.fork_session_id": 1 })
    expect(ids(file, "session_v2")).toEqual(["keep"])
  })
})

const identity = {
  identityOf(directory: string): string | null {
    if (directory === "/keep") return "dir:keep"
    if (directory === "/cutoff") return "dir:cutoff"
    return `dir:${directory}`
  },
}
const magicAdapter = new BunMagicContextCleanupStoreAdapter(identity)

function magicProfile(): { readonly dataHome: string; readonly opencodeDb: string; readonly contextDb: string } {
  return cleanupProfilePaths(workspace())
}

function magicFixture(contextDb: string, spec: CleanupMagicContextSpec): void {
  makeCleanupMagicContextStore(contextDb, spec)
}

describe("Magic Context cleanup store adapter", () => {
  it("UC-CL1 inspects Magic Context rows, orphans and repairs without changing the file", () => {
    const { opencodeDb, contextDb } = magicProfile()
    makeCleanupOpenCodeStore(opencodeDb, {
      sessions: [
        { id: "old_live", v1: true, timeUpdated: OLD },
        { id: "old_v1only", v1: true, v2: false, timeUpdated: OLD },
        { id: "keep", timeUpdated: RECENT },
        { id: "cutoff", timeUpdated: CUTOFF },
      ],
      sessionMessages: [
        { id: "keep-live", sessionId: "keep" },
        { id: "cutoff-m", sessionId: "cutoff" },
      ],
      extraSql: "update session_v2 set directory = '/keep' where id = 'keep'; update session_v2 set directory = '/cutoff' where id = 'cutoff';",
    })
    magicFixture(contextDb, {
      sessions: [
        { id: "old_live", messages: ["old-live-m", "old-stale"], projectPath: "dir:old" },
        { id: "keep", messages: ["keep-live", "keep-stale"], projectPath: "dir:wrong", compartments: [{ startMessageId: "keep-live", endMessageId: "keep-stale" }] },
        { id: "orphan", messages: ["orphan-m"], projectPath: "dir:orphan" },
        { id: "cutoff", messages: ["cutoff-m"], projectPath: "dir:cutoff" },
      ],
      fts: [
        { rowid: 10, sessionId: "old_live", messageId: "old-live-m" },
        { rowid: 11, sessionId: "keep", messageId: "keep-live" },
        { rowid: 12, sessionId: "keep", messageId: "keep-stale" },
        { rowid: 13, sessionId: "orphan", messageId: "orphan-m" },
        { rowid: 14, sessionId: "old_live", messageId: "old-unmapped", mapped: false },
        { rowid: 20, sessionId: "cutoff", messageId: "cutoff-m", mapped: false },
      ],
      backfill: { watermark: 0, completed: false },
      meta: [
        { key: "unrelated:keep", value: "1" },
        { key: "retrospective_activity:old_live", value: "1" },
        { key: "retrospective_activity:orphan", value: "1" },
        { key: "pi_rich_text_rows_settled_at:old_live", value: "1" },
        { key: "pi_identity_fold_guards:old_live", value: "1" },
        { key: "tag_identity_revision:old_live", value: "1:1" },
        { key: "tag_revision:old_live", value: "1:1" },
        { key: `tag_revision_owner:${JSON.stringify("old_live")}:opencode2`, value: "opencode2" },
        { key: "retrospective_activity:keep", value: "1" },
      ],
      memories: [
        { content: "from old", sourceSessionId: "old_live" },
        { content: "from orphan", sourceSessionId: "orphan" },
        { content: "from keep", sourceSessionId: "keep" },
        { content: "project only" },
      ],
      projectNotes: [
        { type: "project", content: "project note", sessionId: "old_live", projectPath: "dir:old" },
        { type: "session", content: "old session note", sessionId: "keep", projectPath: "dir:wrong" },
      ],
      primers: [{ projectPath: "dir:keep", question: "q?" }],
      userMemories: ["user memory"],
      projectState: ["dir:keep"],
    })
    const before = fileSha(contextDb)
    const inspection = magicAdapter.inspect(contextDb, CUTOFF)
    expect(inspection).not.toBeNull()
    expect(inspection).toMatchObject({
      expired_sessions: 2,
      session_state_sessions: 4,
      orphan_sessions: 1,
      orphan_messages: 6,
      stale_compartments: 1,
      memory_sources_cleared: 2,
      session_projects_deleted: 1,
      session_projects_repaired: 1,
    })
    expect(inspection!.session_rows).toMatchObject({
      pending_ops: 2,
      source_contents: 2,
      tool_owner_backfill_state: 2,
      session_meta: 2,
      temporal_decisions: 3,
      session_replay_decisions: 3,
      session_projects: 2,
      compartment_chunk_embeddings: 2,
      compartments: 2,
      compression_depth: 2,
      session_facts: 2,
      compartment_state_lease: 2,
      notes: 2,
      recomp_compartments: 2,
      recomp_facts: 2,
      user_memory_candidates: 2,
      primer_candidates: 2,
      m0_mutation_log: 2,
      compartment_events: 2,
      subagent_invocations: 2,
      historian_runs: 2,
      plugin_messages: 2,
      transform_decisions: 3,
      synapse_batch_ledger: 2,
      embedding_measurement_corpus: 2,
      pending_session_cleanup: 2,
      message_history_source: 3,
      message_history_index: 2,
      lkg_slots: 2,
      lkg_slot_chunks: 2,
      message_history_fts: 3,
      message_fts_rowid_map: 2,
    })
    expect(inspection!.orphan_rows).toBeGreaterThan(0)
    // Read-only: no bytes changed and no write transaction taken.
    expect(fileSha(contextDb)).toBe(before)
  })

  it("UC-CL4 deletes orphan session rows in Magic Context order, repairs stale rows, preserves project state and is idempotent", () => {
    const { opencodeDb, contextDb } = magicProfile()
    makeCleanupOpenCodeStore(opencodeDb, {
      sessions: [
        { id: "old_live", v1: true, timeUpdated: OLD },
        { id: "keep", timeUpdated: RECENT },
        { id: "cutoff", timeUpdated: CUTOFF },
      ],
      sessionMessages: [
        { id: "keep-live", sessionId: "keep" },
        { id: "cutoff-m", sessionId: "cutoff" },
      ],
      extraSql: "update session_v2 set directory = '/keep' where id = 'keep'; update session_v2 set directory = '/cutoff' where id = 'cutoff';",
    })
    magicFixture(contextDb, {
      sessions: [
        { id: "old_live", tags: true, messages: ["old-live-m", "old-stale"], projectPath: "dir:old" },
        { id: "keep", messages: ["keep-live", "keep-stale"], projectPath: "dir:wrong", compartments: [{ startMessageId: "keep-live", endMessageId: "keep-stale" }] },
        { id: "orphan", messages: ["orphan-m"], projectPath: "dir:orphan" },
        { id: "cutoff", messages: ["cutoff-m"], projectPath: "dir:cutoff" },
      ],
      fts: [
        { rowid: 10, sessionId: "old_live", messageId: "old-live-m" },
        { rowid: 11, sessionId: "keep", messageId: "keep-live" },
        { rowid: 12, sessionId: "keep", messageId: "keep-stale" },
        { rowid: 13, sessionId: "orphan", messageId: "orphan-m" },
        { rowid: 14, sessionId: "old_live", messageId: "old-unmapped", mapped: false },
        { rowid: 20, sessionId: "cutoff", messageId: "cutoff-m", mapped: false },
      ],
      backfill: { watermark: 0, completed: false },
      meta: [
        { key: "unrelated:keep", value: "1" },
        { key: "retrospective_activity:old_live", value: "1" },
        { key: "retrospective_activity:orphan", value: "1" },
        { key: "pi_rich_text_rows_settled_at:old_live", value: "1" },
        { key: "pi_identity_fold_guards:old_live", value: "1" },
        { key: "tag_identity_revision:old_live", value: "1:1" },
        { key: "tag_revision:old_live", value: "1:1" },
        { key: `tag_revision_owner:${JSON.stringify("old_live")}:opencode2`, value: "opencode2" },
        { key: "retrospective_activity:keep", value: "1" },
      ],
      memories: [
        { content: "from old", sourceSessionId: "old_live" },
        { content: "from orphan", sourceSessionId: "orphan" },
        { content: "from keep", sourceSessionId: "keep" },
        { content: "project only" },
      ],
      projectNotes: [
        { type: "project", content: "project note", sessionId: "old_live", projectPath: "dir:old" },
        { type: "session", content: "old session note", sessionId: "keep", projectPath: "dir:wrong" },
      ],
      primers: [{ projectPath: "dir:keep", question: "q?" }],
      userMemories: ["user memory"],
      projectState: ["dir:keep"],
    })
    // An unrelated tag tombstone range and backoff/window keys for a deleted compartment must be handled by prefix.
    {
      const db = new Database(contextDb)
      db.query("insert into schema_migrations_meta(key, value) values (?, ?)").run(`tag_revision_owner:${JSON.stringify("keep")}:opencode2`, "opencode2")
      const oldCompartment = db.query("select id from compartments where session_id = 'old_live' limit 1").get() as { id: number }
      const keepCompartment = db.query("select id from compartments where session_id = 'keep' limit 1").get() as { id: number }
      db.query("insert into schema_migrations_meta(key, value) values (?, 'x'), (?, 'x')").run(`chunk_embed_backoff:${oldCompartment.id}`, `chunk_embed_windows:${oldCompartment.id}`)
      db.query("insert into schema_migrations_meta(key, value) values (?, 'x'), (?, 'x')").run(`chunk_embed_backoff:${keepCompartment.id}`, `chunk_embed_windows:${keepCompartment.id}`)
      db.close()
    }
    const inspection = magicAdapter.inspect(contextDb, CUTOFF)!
    const result = magicAdapter.apply(contextDb, CUTOFF, "all")
    expect(result.verification.failures).toEqual([])
    expect(result.verification.integrity).toEqual(["ok"])
    expect(result.verification.foreign_key_violations).toBe(0)
    expect(result.deleted).toMatchObject({
      ...inspection.session_rows,
      message_history_fts: 4,
      message_fts_rowid_map: 3,
      compartments: 3,
      compartment_chunk_embeddings: 3,
      compartment_events: 3,
      compartment_history_versions: 3,
      message_history_source: 4,
      transform_decisions: 4,
      temporal_decisions: 4,
      session_replay_decisions: 4,
    })
    expect(result.repaired).toEqual({ "memory_sources_cleared": 2, "session_projects.project_path": 1 })

    // All deleted/orphan rows are gone; kept and cutoff rows survive.
    expect(rows(contextDb, "pending_ops").map((row) => row["session_id"]).sort()).toEqual(["cutoff", "keep"])
    expect(rows(contextDb, "session_projects").map((row) => row["session_id"]).sort()).toEqual(["cutoff", "keep"])
    expect(rows(contextDb, "session_projects").find((row) => row["session_id"] === "keep")).toMatchObject({ project_path: "dir:keep" })
    expect(rows(contextDb, "message_history_source").map((row) => row["message_id"]).sort()).toEqual(["cutoff-m", "keep-live"])
    expect(rows(contextDb, "transform_decisions").map((row) => row["message_id"]).sort()).toEqual(["cutoff-m", "keep-live"])
    expect(rows(contextDb, "temporal_decisions").map((row) => row["message_id"]).sort()).toEqual(["cutoff-m", "keep-live"])
    expect(rows(contextDb, "session_replay_decisions").map((row) => row["message_id"]).sort()).toEqual(["cutoff-m", "keep-live"])
    expect(rows(contextDb, "compartments").map((row) => row["session_id"])).toEqual(["cutoff"])
    expect(rows(contextDb, "compartment_chunk_embeddings").map((row) => row["session_id"])).toEqual(["cutoff"])
    expect(rows(contextDb, "compartment_events").map((row) => row["session_id"])).toEqual(["cutoff"])
    expect(rows(contextDb, "compartment_history_versions").map((row) => row["session_id"])).toEqual(["cutoff"])
    // FTS rows for deleted sessions and stale rows are gone; kept rows stay; map matches FTS.
    expect(ftsRowids(contextDb)).toEqual([11, 20])
    expect(rows(contextDb, "message_fts_rowid_map").map((row) => row["fts_rowid"])).toEqual([11])

    // Only targeted meta keys are gone; unrelated keys survive (including the kept session's tombstone range).
    const metaKeys = rows(contextDb, "schema_migrations_meta").map((row) => String(row["key"]))
    expect(metaKeys).toContain("unrelated:keep")
    expect(metaKeys).toContain("retrospective_activity:keep")
    expect(metaKeys).toContain(`tag_revision_owner:${JSON.stringify("keep")}:opencode2`)
    expect(metaKeys).not.toContain("retrospective_activity:old_live")
    expect(metaKeys).not.toContain("retrospective_activity:orphan")
    expect(metaKeys).not.toContain("pi_rich_text_rows_settled_at:old_live")
    expect(metaKeys).not.toContain("pi_identity_fold_guards:old_live")
    expect(metaKeys).not.toContain("tag_identity_revision:old_live")
    expect(metaKeys).not.toContain("tag_revision:old_live")
    expect(metaKeys).not.toContain(`tag_revision_owner:${JSON.stringify("old_live")}:opencode2`)
    expect(metaKeys.some((key) => key.startsWith("chunk_embed_backoff:") || key.startsWith("chunk_embed_windows:"))).toBe(false)

    // Project-scoped rows survive; dangling memory sources are nulled, their memories/embeddings/verifications kept.
    const memoriesRows = rows(contextDb, "memories")
    expect(memoriesRows).toHaveLength(4)
    expect(memoriesRows.find((row) => row["content"] === "from old")).toMatchObject({ source_session_id: null })
    expect(memoriesRows.find((row) => row["content"] === "from orphan")).toMatchObject({ source_session_id: null })
    expect(memoriesRows.find((row) => row["content"] === "from keep")).toMatchObject({ source_session_id: "keep" })
    expect(rows(contextDb, "memory_embeddings")).toHaveLength(4)
    expect(rows(contextDb, "memory_verifications")).toHaveLength(4)
    const noteRows = rows(contextDb, "notes")
    expect(noteRows.map((row) => row["content"]).sort()).toEqual(["old session note", "project note", "session note", "session note"])
    expect(noteRows.find((row) => row["content"] === "project note")).toMatchObject({ type: "project" })
    expect(rows(contextDb, "primers")).toHaveLength(1)
    expect(rows(contextDb, "user_memories")).toHaveLength(1)
    expect(rows(contextDb, "project_state")).toHaveLength(1)

    // Idempotent second run deletes and repairs nothing.
    const afterFirst = fileSha(contextDb)
    const second = magicAdapter.apply(contextDb, CUTOFF, "all")
    expect(second.deleted).toEqual({})
    expect(second.repaired).toEqual({})
    expect(second.verification.failures).toEqual([])
    expect(magicAdapter.inspect(contextDb, CUTOFF)).toMatchObject({
      expired_sessions: 1,
      orphan_sessions: 0,
      orphan_rows: 0,
      orphan_messages: 0,
      stale_compartments: 0,
      memory_sources_cleared: 0,
      session_projects_deleted: 0,
      session_projects_repaired: 0,
    })
    expect(fileSha(contextDb)).toBe(afterFirst)
  })

  it("keeps stale anchors/history/messages in repair none while still deleting orphans and nulling dangling memory sources", () => {
    const { opencodeDb, contextDb } = magicProfile()
    makeCleanupOpenCodeStore(opencodeDb, {
      sessions: [{ id: "keep", timeUpdated: RECENT }],
      sessionMessages: [{ id: "keep-live", sessionId: "keep" }],
      extraSql: "update session_v2 set directory = '/keep' where id = 'keep';",
    })
    magicFixture(contextDb, {
      sessions: [
        { id: "keep", messages: ["keep-live", "keep-stale"], projectPath: "dir:keep", compartments: [{ startMessageId: "keep-live", endMessageId: "keep-stale" }] },
        { id: "orphan", messages: ["orphan-m"], projectPath: "dir:orphan" },
      ],
      fts: [
        { rowid: 11, sessionId: "keep", messageId: "keep-live" },
        { rowid: 12, sessionId: "keep", messageId: "keep-stale" },
      ],
      memories: [
        { content: "from orphan", sourceSessionId: "orphan" },
        { content: "from keep", sourceSessionId: "keep" },
      ],
    })
    const before = magicAdapter.inspect(contextDb, CUTOFF)!
    expect(before).toMatchObject({ orphan_messages: 6, stale_compartments: 1, memory_sources_cleared: 1 })
    const result = magicAdapter.apply(contextDb, CUTOFF, "none")
    expect(result.repaired).toEqual({ memory_sources_cleared: 1 })
    expect(result.deleted).toMatchObject({ compartments: 1, session_projects: 1, session_meta: 1, notes: 1 })
    // Stale rows for the kept session remain.
    expect(rows(contextDb, "compartments").map((row) => row["session_id"])).toEqual(["keep"])
    expect(rows(contextDb, "message_history_source").map((row) => row["message_id"]).sort()).toEqual(["keep-live", "keep-stale"])
    expect(rows(contextDb, "transform_decisions").map((row) => row["message_id"]).sort()).toEqual(["keep-live", "keep-stale"])
    expect(rows(contextDb, "temporal_decisions").map((row) => row["message_id"]).sort()).toEqual(["keep-live", "keep-stale"])
    expect(rows(contextDb, "session_replay_decisions").map((row) => row["message_id"]).sort()).toEqual(["keep-live", "keep-stale"])
    expect(ftsRowids(contextDb)).toEqual([11, 12])
    expect(rows(contextDb, "memories").find((row) => row["content"] === "from orphan")).toMatchObject({ source_session_id: null })
    const afterNone = magicAdapter.inspect(contextDb, CUTOFF)!
    expect(afterNone).toMatchObject({ orphan_messages: 6, stale_compartments: 1 })
    const repaired = magicAdapter.apply(contextDb, CUTOFF, "all")
    expect(repaired.deleted).toMatchObject({
      compartments: 1,
      compartment_chunk_embeddings: 1,
      compartment_events: 1,
      compartment_history_versions: 1,
      message_history_source: 1,
      transform_decisions: 1,
      temporal_decisions: 1,
      session_replay_decisions: 1,
      message_history_fts: 1,
      message_fts_rowid_map: 1,
    })
    expect(magicAdapter.inspect(contextDb, CUTOFF)).toMatchObject({ orphan_messages: 0, stale_compartments: 0 })
  })

  it("returns null for a missing context store and refuses when the OpenCode store is missing", () => {
    const { opencodeDb, contextDb } = magicProfile()
    expect(magicAdapter.inspect(contextDb, CUTOFF)).toBeNull()
    expect(() => magicAdapter.apply(contextDb, CUTOFF, "all")).toThrow(/not found/)
    makeCleanupMagicContextStore(contextDb, { sessions: [] })
    expect(() => magicAdapter.inspect(contextDb, CUTOFF)).toThrow(/OpenCode store not found/)
    expect(() => magicAdapter.apply(contextDb, CUTOFF, "all")).toThrow(/OpenCode store not found/)
    expect(existsSync(opencodeDb)).toBe(false)
  })

  it("refuses unknown Magic Context tables/columns and corrupt stores before writing", () => {
    for (const extraSql of [
      "create table surprise (id text primary key);",
      "alter table session_projects add column surprise text;",
    ]) {
      const { opencodeDb, contextDb } = magicProfile()
      makeCleanupOpenCodeStore(opencodeDb, { sessions: [{ id: "old", timeUpdated: OLD }] })
      magicFixture(contextDb, { sessions: [{ id: "old" }], extraSql })
      const before = fileSha(contextDb)
      const expected = extraSql.includes("table surprise") ? ["surprise"] : ["session_projects.surprise"]
      expect(() => magicAdapter.inspect(contextDb, CUTOFF)).toThrow(new UnknownStoreSchemaError(contextDb, expected))
      expect(() => magicAdapter.apply(contextDb, CUTOFF, "all")).toThrow(new UnknownStoreSchemaError(contextDb, expected))
      expect(fileSha(contextDb)).toBe(before)
    }
    const { opencodeDb, contextDb } = magicProfile()
    makeCleanupOpenCodeStore(opencodeDb, { sessions: [{ id: "keep", timeUpdated: RECENT }] })
    mkdirSync(dirname(contextDb), { recursive: true })
    writeFileSync(contextDb, "this is not a sqlite database".repeat(100))
    const before = fileSha(contextDb)
    expect(() => magicAdapter.inspect(contextDb, CUTOFF)).toThrow()
    expect(() => magicAdapter.apply(contextDb, CUTOFF, "all")).toThrow()
    expect(fileSha(contextDb)).toBe(before)
  })

  it("rolls back the whole Magic Context transaction when a postcondition fails", () => {
    const { opencodeDb, contextDb } = magicProfile()
    makeCleanupOpenCodeStore(opencodeDb, { sessions: [{ id: "old", timeUpdated: OLD }, { id: "keep", timeUpdated: RECENT }] })
    magicFixture(contextDb, {
      sessions: [{ id: "old", messages: ["old-m"] }, { id: "keep", messages: ["keep-m"] }],
      extraSql: `create trigger resurrect_pending after delete on pending_session_cleanup begin
        insert into pending_session_cleanup(session_id, harness, requested_at) values (old.session_id, old.harness, old.requested_at);
      end;`,
    })
    const before = {
      pending_ops: rows(contextDb, "pending_ops"),
      session_projects: rows(contextDb, "session_projects"),
      compartments: rows(contextDb, "compartments"),
    }
    let caught: unknown
    try {
      magicAdapter.apply(contextDb, CUTOFF, "all")
    } catch (error) {
      caught = error
    }
    expect(caught).toBeInstanceOf(CleanupVerificationError)
    expect((caught as CleanupVerificationError).storePath).toBe(contextDb)
    expect((caught as CleanupVerificationError).failures).toContain("expired_sessions_remaining")
    expect({
      pending_ops: rows(contextDb, "pending_ops"),
      session_projects: rows(contextDb, "session_projects"),
      compartments: rows(contextDb, "compartments"),
    }).toEqual(before)
  })

  it("handles older Magic Context stores that lack newer tables", () => {
    const { opencodeDb, contextDb } = magicProfile()
    makeCleanupOpenCodeStore(opencodeDb, {
      sessions: [{ id: "old", timeUpdated: OLD }, { id: "keep", timeUpdated: RECENT }],
      sessionMessages: [{ id: "old-m", sessionId: "old" }, { id: "keep-m", sessionId: "keep" }],
      extraSql: "update session_v2 set directory = '/keep' where id = 'keep';",
    })
    magicFixture(contextDb, {
      sessions: [{ id: "old", messages: ["old-m"] }, { id: "keep", messages: ["keep-m"], projectPath: "dir:keep" }],
      fts: [{ rowid: 1, sessionId: "old", messageId: "old-m" }, { rowid: 2, sessionId: "keep", messageId: "keep-m" }],
      without: ["temporal_decisions", "compartment_chunk_embeddings", "message_history_fts", "message_fts_rowid_map", "notes", "compartment_state_lease"],
    })
    const inspection = magicAdapter.inspect(contextDb, CUTOFF)
    expect(inspection).toMatchObject({ expired_sessions: 1, orphan_sessions: 0, session_projects_repaired: 0 })
    expect(inspection!.session_rows["temporal_decisions"]).toBeUndefined()
    const result = magicAdapter.apply(contextDb, CUTOFF, "all")
    expect(result.verification.failures).toEqual([])
    expect(result.deleted).toMatchObject({ session_projects: 1, compartments: 1 })
    expect(rows(contextDb, "session_projects").map((row) => row["session_id"])).toEqual(["keep"])
    expect(rows(contextDb, "compartments").map((row) => row["session_id"])).toEqual(["keep"])
  })
  it("reads an OpenCode store that has no legacy session table", () => {
    const { opencodeDb, contextDb } = magicProfile()
    mkdirSync(dirname(opencodeDb), { recursive: true })
    {
      const db = new Database(opencodeDb)
      db.exec("create table session_v2 (id text primary key, time_updated integer, directory text, parent_id text, fork_session_id text);")
      db.query("insert into session_v2 values ('old', ?, '/old', null, null)").run(OLD)
      db.query("insert into session_v2 values ('keep', ?, '/keep', null, null)").run(RECENT)
      db.close()
    }
    makeCleanupMagicContextStore(contextDb, {
      sessions: [
        { id: "old", messages: ["old-m"], projectPath: "dir:old" },
        { id: "keep", messages: ["keep-m"], projectPath: "dir:wrong" },
      ],
    })
    expect(magicAdapter.inspect(contextDb, CUTOFF)).toMatchObject({ expired_sessions: 1, orphan_sessions: 0, session_projects_repaired: 1 })
    const result = magicAdapter.apply(contextDb, CUTOFF, "all")
    expect(result.verification.failures).toEqual([])
    expect(result.repaired["session_projects.project_path"]).toBe(1)
    expect(rows(contextDb, "session_projects").map((row) => row["session_id"])).toEqual(["keep"])
    expect(rows(contextDb, "session_projects").find((row) => row["session_id"] === "keep")).toMatchObject({ project_path: "dir:keep" })
  })

  it("reads an OpenCode store that has no session_v2 table", () => {
    const { opencodeDb, contextDb } = magicProfile()
    mkdirSync(dirname(opencodeDb), { recursive: true })
    {
      const db = new Database(opencodeDb)
      db.exec("create table session (id text primary key, time_updated integer, directory text, parent_id text);")
      db.query("insert into session values ('old', ?, '/old', null)").run(OLD)
      db.query("insert into session values ('keep', ?, '/keep', null)").run(RECENT)
      db.close()
    }
    makeCleanupMagicContextStore(contextDb, {
      sessions: [
        { id: "old", messages: ["old-m"], projectPath: "dir:old" },
        { id: "keep", messages: ["keep-m"], projectPath: "dir:wrong" },
      ],
    })
    expect(magicAdapter.inspect(contextDb, CUTOFF)).toMatchObject({ expired_sessions: 1, orphan_sessions: 0, session_projects_repaired: 1 })
    const result = magicAdapter.apply(contextDb, CUTOFF, "all")
    expect(result.verification.failures).toEqual([])
    expect(rows(contextDb, "session_projects").map((row) => row["session_id"])).toEqual(["keep"])
    expect(rows(contextDb, "session_projects").find((row) => row["session_id"] === "keep")).toMatchObject({ project_path: "dir:keep" })
  })

  it("deletes FTS rows for target sessions when the rowid map table is absent", () => {
    const { opencodeDb, contextDb } = magicProfile()
    makeCleanupOpenCodeStore(opencodeDb, {
      sessions: [
        { id: "old", timeUpdated: OLD },
        { id: "keep", timeUpdated: RECENT },
      ],
      sessionMessages: [{ id: "keep-live", sessionId: "keep" }],
      extraSql: "update session_v2 set directory = '/keep' where id = 'keep';",
    })
    magicFixture(contextDb, {
      sessions: [
        { id: "old", messages: ["old-m"] },
        { id: "keep", messages: ["keep-live"], projectPath: "dir:keep" },
      ],
      fts: [
        { rowid: 5, sessionId: "old", messageId: "old-m" },
        { rowid: 6, sessionId: "keep", messageId: "keep-live" },
      ],
      without: ["message_fts_rowid_map"],
    })
    expect(magicAdapter.inspect(contextDb, CUTOFF)).toMatchObject({ expired_sessions: 1, orphan_sessions: 0 })
    const result = magicAdapter.apply(contextDb, CUTOFF, "all")
    expect(result.verification.failures).toEqual([])
    expect(result.deleted["message_history_fts"]).toBe(1)
    expect(result.deleted["message_fts_rowid_map"]).toBeUndefined()
    expect(ftsRowids(contextDb)).toEqual([6])
  })
})
