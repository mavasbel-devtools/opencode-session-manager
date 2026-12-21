import { Database } from "bun:sqlite"
import { mkdirSync, readFileSync } from "node:fs"
import { dirname, join } from "node:path"
import { runScript } from "@test/support/sessions/sql-script"

/** OpenCode 2.5.1's union store schema: 2.0.32's legacy tables plus the current ordinary tables and columns. */
export const SCHEMA_2_5_1 = readFileSync(new URL("./opencode-2.5.1.sql", import.meta.url), "utf8")

export interface CleanupSessionSpec {
  readonly id: string
  readonly timeUpdated: number
  /** Legacy `session` row (default false). */
  readonly v1?: boolean
  /** Current `session_v2` row (default true). */
  readonly v2?: boolean
  readonly parentId?: string | null
  readonly forkSessionId?: string | null
  readonly directory?: string
}

export interface CleanupMessageSpec {
  readonly id: string
  readonly sessionId: string
}

export interface CleanupPartSpec {
  readonly id: string
  readonly messageId: string
  readonly sessionId: string
}

export interface CleanupSessionPartSpec {
  readonly messageId: string
  readonly ordinal: number
  readonly sessionId: string
}

export interface CleanupBlobRefSpec {
  readonly sessionId: string
  readonly messageId: string
  readonly hash: string
  readonly seq: number
}

export interface CleanupBlobSpec {
  readonly hash: string
  readonly bytes?: number
}

export interface CleanupSessionKeyedSpec {
  readonly sessionId: string
  readonly inbox?: boolean
  readonly pending?: boolean
  readonly todo?: boolean
  readonly instruction?: boolean
  readonly share?: boolean
  readonly artifact?: boolean
  readonly automation?: boolean
  readonly job?: boolean
  readonly blobV2?: boolean
  readonly codemode?: boolean
}

export interface CleanupOpenCodeSpec {
  readonly sessions?: readonly CleanupSessionSpec[]
  /** Legacy `message` rows (no session row is created). */
  readonly messages?: readonly CleanupMessageSpec[]
  /** Legacy `part` rows (no message row is created). */
  readonly parts?: readonly CleanupPartSpec[]
  /** `session_message` rows (no session row is created). */
  readonly sessionMessages?: readonly CleanupMessageSpec[]
  /** `session_part` rows (no message row is created). */
  readonly sessionParts?: readonly CleanupSessionPartSpec[]
  readonly blobRefs?: readonly CleanupBlobRefSpec[]
  readonly blobs?: readonly CleanupBlobSpec[]
  readonly keyed?: readonly CleanupSessionKeyedSpec[]
  /** Extra rows in preserved non-session tables. */
  readonly kv?: readonly { readonly key: string; readonly value: string }[]
  readonly projects?: readonly { readonly id: string; readonly worktree: string }[]
  readonly extraSql?: string
}

/** A real OpenCode 2.5.1-schema store holding the given sessions, orphans, blob rows and preserved rows. */
export function makeCleanupOpenCodeStore(file: string, spec: CleanupOpenCodeSpec): void {
  mkdirSync(dirname(file), { recursive: true })
  const db = new Database(file)
  try {
    db.exec(SCHEMA_2_5_1)
    db.transaction(() => {
      db.query("insert into project (id, worktree, time_created, time_updated, sandboxes) values ('global', '/', 1, 1, '[]')").run()
      for (const project of spec.projects ?? [])
        db.query("insert into project (id, worktree, vcs, name, time_created, time_updated, sandboxes) values (?, ?, 'git', ?, 2, 2, '[]')").run(project.id, project.worktree, null)
      for (const kv of spec.kv ?? []) db.query("insert into kv values (?, ?, 1, 1)").run(kv.key, kv.value)
      for (const session of spec.sessions ?? []) {
        if (session.v1 === true)
          db.query("insert into session (id, project_id, parent_id, slug, directory, title, version, time_created, time_updated) values (?, 'global', ?, 'slug', ?, ?, '1.18', 1, ?)").run(
            session.id,
            session.parentId ?? null,
            session.directory ?? "/tmp",
            session.id,
            session.timeUpdated,
          )
        if (session.v2 !== false)
          db.query(
            "insert into session_v2 (id, project_id, parent_id, fork_session_id, slug, directory, title, version, time_created, time_updated) values (?, 'global', ?, ?, 'slug', ?, ?, '2.5.1', 1, ?)",
          ).run(session.id, session.parentId ?? null, session.forkSessionId ?? null, session.directory ?? "/tmp", session.id, session.timeUpdated)
      }
      for (const row of spec.messages ?? [])
        db.query("insert into message values (?, ?, 1, 1, '{}')").run(row.id, row.sessionId)
      for (const row of spec.parts ?? []) db.query("insert into part values (?, ?, ?, 1, 1, '{}')").run(row.id, row.messageId, row.sessionId)
      for (const row of spec.sessionMessages ?? []) db.query("insert into session_message values (?, ?, 'user', 0, 1, 1, '{}')").run(row.id, row.sessionId)
      for (const row of spec.sessionParts ?? [])
        db.query("insert into session_part (message_id, session_id, ordinal, type, time_created, time_updated, data) values (?, ?, ?, 'text', 1, 1, '{}')").run(
          row.messageId,
          row.sessionId,
          row.ordinal,
        )
      for (const row of spec.blobs ?? [])
        db.query("insert into blob (hash, mime, bytes, data, time_created) values (?, 'application/octet-stream', ?, zeroblob(1), 1)").run(row.hash, row.bytes ?? 1)
      for (const row of spec.blobRefs ?? [])
        db.query("insert into blob_ref (session_id, message_id, hash, seq) values (?, ?, ?, ?)").run(row.sessionId, row.messageId, row.hash, row.seq)
      for (const row of spec.keyed ?? []) addKeyed(db, row)
    })()
    if (spec.extraSql !== undefined) runScript(db, spec.extraSql)
  } finally {
    db.close()
  }
}

function addKeyed(db: Database, row: CleanupSessionKeyedSpec): void {
  const id = row.sessionId
  if (row.inbox === true) db.query("insert into session_inbox (id, session_id, type, payload, delivery, enqueued_seq, time_created) values (?, ?, 'synthetic', '{}', 'steer', 1, 1)").run(`inb_${id}`, id)
  if (row.pending === true) db.query("insert into session_pending (id, session_id, type, data, delivery, admitted_seq, time_created) values (?, ?, 'prompt', '{}', null, 1, 1)").run(`pen_${id}`, id)
  if (row.todo === true) db.query("insert into todo values (?, 'todo', 'pending', 'high', 0, 1, 1)").run(id)
  if (row.instruction === true) {
    db.query("insert into instruction_state values (?, 0, 1, '{}', '{}')").run(id)
    db.query("insert into instruction_entry values (?, 'core/environment', '{}', 0, 1, 1)").run(id)
  }
  if (row.share === true) db.query("insert into session_share values (?, ?, 's', 'u', 1, 1)").run(id, `share_${id}`)
  if (row.artifact === true)
    db.query("insert into artifact (id, project_id, session_id, directory, provider, title, entry, url, time_created, time_updated) values (?, 'global', ?, '/tmp', 'p', 't', 'e', 'u', 1, 1)").run(
      `art_${id}`,
      id,
    )
  if (row.automation === true)
    db.query(
      "insert into automation (id, project_id, session_id, directory, name, trigger, tz, action, time_created, time_updated) values (?, 'global', ?, '/tmp', 'n', 't', 'UTC', 'a', 1, 1)",
    ).run(`auto_${id}`, id)
  if (row.job === true)
    db.query(
      "insert into job (notification_id, id, session_id, kind, status, recovery, time_created, time_updated) values (?, ?, ?, 'k', 'done', 'r', 1, 1)",
    ).run(`ntf_${id}`, `job_${id}`, id)
  if (row.blobV2 === true)
    db.query("insert into blob_v2 (id, session_id, hash, mime, bytes, time_created, time_updated) values (?, ?, 'h', 'm', 1, 1, 1)").run(`bv2_${id}`, id)
  if (row.codemode === true) {
    db.query("insert into codemode_repl_session (session_id, visible_seq, root_blob, bytes, time_updated) values (?, 1, zeroblob(1), 1, 1)").run(id)
    db.query("insert into codemode_repl_blob_ref (session_id, hash) values (?, 'h')").run(id)
  }
}

/** Magic Context's real format-95 store schema (format 94 plus `temporal_decisions` and `git_commit_fts_rowid_map`). */
export const SCHEMA_MAGIC_95 = readFileSync(new URL("./magic-context-95.sql", import.meta.url), "utf8")

export interface CleanupMagicCompartmentSpec {
  readonly startMessageId: string
  readonly endMessageId: string
  readonly content?: string
}

export interface CleanupMagicSessionSpec {
  readonly id: string
  readonly harness?: string
  readonly projectPath?: string
  /** One row in every session-scoped table (default true). */
  readonly full?: boolean
  readonly tags?: boolean
  readonly notes?: readonly { readonly type?: string; readonly content: string }[]
  readonly compartments?: readonly CleanupMagicCompartmentSpec[]
  /** The session's message ids used by message-history/transform/temporal/replay rows (default [`${id}-m`]). */
  readonly messages?: readonly string[]
}

export interface CleanupMagicFtsSpec {
  readonly rowid: number
  readonly sessionId: string
  readonly messageId: string
  readonly ordinal?: number
  readonly content?: string
  /** Whether a `message_fts_rowid_map` row exists for it (default true). */
  readonly mapped?: boolean
}

export interface CleanupMagicContextSpec {
  readonly format?: number
  readonly sessions?: readonly CleanupMagicSessionSpec[]
  readonly fts?: readonly CleanupMagicFtsSpec[]
  readonly backfill?: { readonly watermark: number; readonly completed: boolean }
  readonly meta?: readonly { readonly key: string; readonly value: string }[]
  readonly memories?: readonly {
    readonly content: string
    readonly sourceSessionId?: string | null
    readonly projectPath?: string
  }[]
  readonly projectNotes?: readonly { readonly type?: string; readonly content: string; readonly sessionId?: string | null; readonly projectPath?: string }[]
  readonly primers?: readonly { readonly projectPath: string; readonly question: string }[]
  readonly userMemories?: readonly string[]
  readonly projectState?: readonly string[]
  /** Tables dropped after the schema is created, for an older fixture subset. */
  readonly without?: readonly string[]
  readonly extraSql?: string
}

/** The profile paths for one data home (`<dataHome>/cortexkit/magic-context/context.db` beside `<dataHome>/opencode/opencode.db`). */
export function cleanupProfilePaths(dataHome: string): { readonly dataHome: string; readonly opencodeDb: string; readonly contextDb: string } {
  return {
    dataHome,
    opencodeDb: join(dataHome, "opencode", "opencode.db"),
    contextDb: join(dataHome, "cortexkit", "magic-context", "context.db"),
  }
}

/** A real format-95 Magic Context store with the given per-session state, FTS rows, meta keys and project rows. */
export function makeCleanupMagicContextStore(file: string, spec: CleanupMagicContextSpec): void {
  mkdirSync(dirname(file), { recursive: true })
  const db = new Database(file)
  try {
    db.exec(SCHEMA_MAGIC_95)
    db.query("insert into schema_migrations (version, description, applied_at) values (?, 'fixture', 0)").run(spec.format ?? 95)
    db.transaction(() => {
      for (const session of spec.sessions ?? []) addMagicSession(db, session)
      for (const row of spec.fts ?? []) {
        const ordinal = row.ordinal ?? row.rowid
        db.query(
          "insert into message_history_fts(rowid, session_id, message_ordinal, message_id, role, content) values (?, ?, ?, ?, 'user', ?)",
        ).run(row.rowid, row.sessionId, ordinal, row.messageId, row.content ?? `content ${row.messageId}`)
        if (row.mapped !== false)
          db.query("insert into message_fts_rowid_map(session_id, message_ordinal, fts_rowid) values (?, ?, ?)").run(
            row.sessionId,
            ordinal,
            row.rowid,
          )
      }
      if (spec.backfill !== undefined)
        db.query("insert into message_fts_rowid_map_backfill_state(id, watermark_rowid, completed, updated_at) values (1, ?, ?, 0)").run(
          spec.backfill.watermark,
          spec.backfill.completed ? 1 : 0,
        )
      for (const meta of spec.meta ?? [])
        db.query("insert into schema_migrations_meta(key, value) values (?, ?)").run(meta.key, meta.value)
      for (const memory of spec.memories ?? []) {
        const source = memory.sourceSessionId === undefined ? null : memory.sourceSessionId
        const inserted = db
          .query(
            `insert into memories (project_path, category, content, normalized_hash, source_session_id, first_seen_at, created_at, updated_at, last_seen_at, status)
             values (?, 'fact', ?, ?, ?, 1, 1, 1, 1, 'active')`,
          )
          .run(memory.projectPath ?? "dir:project", memory.content, `hash:${memory.content}`, source)
        db.query("insert into memory_embeddings(memory_id, embedding, model_id) values (?, ?, 'model')").run(Number(inserted.lastInsertRowid), new Uint8Array([1]))
        db.query("insert into memory_verifications(memory_id, file_path, verified_at) values (?, 'a.ts', 1)").run(Number(inserted.lastInsertRowid))
      }
      for (const note of spec.projectNotes ?? [])
        db.query("insert into notes(type, content, session_id, project_path, created_at, updated_at) values (?, ?, ?, ?, 1, 1)").run(
          note.type ?? "project",
          note.content,
          note.sessionId ?? null,
          note.projectPath ?? "dir:project",
        )
      for (const primer of spec.primers ?? [])
        db.query("insert into primers(project_path, question, answer, created_at, updated_at) values (?, ?, 'answer', 1, 1)").run(primer.projectPath, primer.question)
      for (const content of spec.userMemories ?? [])
        db.query("insert into user_memories(content, promoted_at, created_at, updated_at) values (?, 1, 1, 1)").run(content)
      for (const projectPath of spec.projectState ?? [])
        db.query("insert into project_state(project_path, updated_at) values (?, 1)").run(projectPath)
    })()
    for (const table of spec.without ?? []) {
      for (const trigger of db.query("select name from sqlite_master where type = 'trigger' and (tbl_name = ? or sql like ?)").all(table, `%${table}%`) as { name: string }[])
        db.exec(`drop trigger if exists "${trigger.name}"`)
      db.exec(`drop table ${table}`)
    }
    if (spec.extraSql !== undefined) runScript(db, spec.extraSql)
  } finally {
    db.close()
  }
}

function addMagicSession(db: Database, session: CleanupMagicSessionSpec): void {
  const id = session.id
  const harness = session.harness ?? "opencode2"
  const project = session.projectPath ?? `dir:${id}`
  const messages = session.messages ?? [`${id}-m`]
  const first = messages[0] ?? `${id}-m`
  const last = messages[messages.length - 1] ?? first
  if (session.full !== false) {
    db.query("insert into pending_ops(session_id, tag_id, operation, queued_at, harness) values (?, 1, 'drop', 1, ?)").run(id, harness)
    db.query("insert into source_contents(tag_id, session_id, content, created_at, harness) values (1, ?, 'src', 1, ?)").run(id, harness)
    db.query("insert into tool_owner_backfill_state(session_id, status, started_at) values (?, 'completed', 1)").run(id)
    if (session.tags === true) {
      db.query("insert into tags(session_id, message_id, type, tag_number, harness) values (?, ?, 'message', 1, ?)").run(id, first, harness)
    }
    db.query(
      "insert into session_meta(session_id, harness, last_response_time, counter) values (?, ?, 1, 0) on conflict(session_id) do update set counter = 0",
    ).run(id, harness)
    for (const messageId of messages) {
      db.query("insert into temporal_decisions(session_id, message_id, marker) values (?, ?, 'temporal')").run(id, messageId)
      db.query("insert into session_replay_decisions(session_id, message_id, decision) values (?, ?, 'replay')").run(id, messageId)
    }
    db.query("insert into session_projects(session_id, harness, project_path, updated_at) values (?, ?, ?, 1)").run(id, harness, project)
    const compartments =
      session.compartments !== undefined && session.compartments.length > 0
        ? session.compartments
        : session.compartments !== undefined
          ? []
          : [{ startMessageId: first, endMessageId: last }]
    for (const [sequence, compartment] of compartments.entries()) {
      const inserted = db
        .query(
          `insert into compartments (session_id, sequence, start_message, end_message, start_message_id, end_message_id, title, content, created_at, harness)
           values (?, ?, ?, ?, ?, ?, ?, ?, 1, ?)`,
        )
        .run(id, sequence, sequence, sequence, compartment.startMessageId, compartment.endMessageId, `Summary ${sequence}`, compartment.content ?? `summary ${sequence}`, harness)
      const compartmentId = Number(inserted.lastInsertRowid)
      db.query(
        `insert into compartment_chunk_embeddings (compartment_id, session_id, project_path, harness, start_ordinal, end_ordinal, chunk_hash, model_id, dims, vector, created_at)
         values (?, ?, ?, ?, 0, 1, 'chunk-hash', 'model', 2, ?, 1)`,
      ).run(compartmentId, id, project, harness, new Uint8Array([1, 2]))
      db.query("insert into compartment_events(session_id, compartment_id, kind, created_at, harness) values (?, ?, 'created', 1, ?)").run(id, compartmentId, harness)
    }
    db.query("insert into compression_depth(session_id, message_ordinal, depth, harness) values (?, 0, 0, ?)").run(id, harness)
    db.query("insert into session_facts(session_id, category, content, created_at, updated_at, harness) values (?, 'fact', 'f', 1, 1, ?)").run(id, harness)
    db.query("insert into compartment_state_lease(session_id, holder_id, acquired_at, expires_at) values (?, 'h', 1, 2)").run(id)
    db.query("insert into notes(type, content, session_id, project_path, created_at, updated_at, harness) values ('session', 'session note', ?, ?, 1, 1, ?)").run(id, project, harness)
    db.query(
      "insert into recomp_compartments(session_id, sequence, start_message, end_message, title, content, pass_number, created_at, harness) values (?, 0, 0, 0, 't', 'c', 1, 1, ?)",
    ).run(id, harness)
    db.query("insert into recomp_facts(session_id, category, content, pass_number, created_at, harness) values (?, 'fact', 'f', 1, 1, ?)").run(id, harness)
    db.query("insert into user_memory_candidates(content, session_id, created_at) values ('candidate', ?, 1)").run(id)
    db.query(
      "insert into primer_candidates(project_path, harness, session_id, question, normalized_question, source_message_time, created_at) values (?, ?, ?, 'q', 'q', 1, 1)",
    ).run(project, harness, id)
    db.query("insert into m0_mutation_log(session_id, mutation_type, queued_at) values (?, 'compartment_delete', 1)").run(id)
    db.query("insert into subagent_invocations(session_id, harness, subagent, started_at, status) values (?, ?, 's', 1, 'done')").run(id, harness)
    db.query("insert into historian_runs(session_id, harness, run_kind, status, created_at) values (?, ?, 'k', 'done', 1)").run(id, harness)
    db.query("insert into plugin_messages(direction, type, session_id, created_at) values ('in', 'x', ?, 1)").run(id)
    for (const messageId of messages)
      db.query("insert into transform_decisions(session_id, harness, message_id, ts_ms, decision) values (?, ?, ?, 1, 'keep')").run(id, harness, messageId)
    db.query("insert into synapse_batch_ledger(session_id, project_path) values (?, ?)").run(id, project)
    db.query("insert into embedding_measurement_corpus(session_id, project_path, dedup_key, cohort_key) values (?, ?, ?, ?)").run(id, project, id, id)
    db.query("insert into pending_session_cleanup(session_id, harness, requested_at) values (?, ?, 1) on conflict(session_id) do nothing").run(id, harness)
    for (const messageId of messages)
      db.query(
        "insert into message_history_source(session_id, message_id, message_ordinal, source_version, normalized_content_hash, role, harness, updated_at) values (?, ?, 1, 'v', 'h', 'user', ?, 1)",
      ).run(id, messageId, harness)
    db.query("insert into message_history_index(session_id, updated_at, harness) values (?, 1, ?)").run(id, harness)
    db.query(
      `insert into lkg_slots(session_id, json_prefix_chars, json_prefix_chunks, json_prefix_hash, input_id_seq, input_content_digests, last_input_message_id, captured_at)
       values (?, 1, 1, 'h', '[]', '[]', ?, 1)`,
    ).run(id, first)
    db.query("insert into lkg_slot_chunks(session_id, chunk, hash, body) values (?, 0, 'h', '{}')").run(id)
  }
  for (const note of session.notes ?? [])
    db.query("insert into notes(type, content, session_id, project_path, created_at, updated_at, harness) values (?, ?, ?, ?, 1, 1, ?)").run(
      note.type ?? "session",
      note.content,
      id,
      project,
      harness,
    )
}
