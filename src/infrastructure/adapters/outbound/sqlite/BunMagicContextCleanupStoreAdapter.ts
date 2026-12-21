import { existsSync } from "node:fs"
import { and, count, eq, getTableColumns, getTableName, gte, inArray, isNotNull, lt, notExists, type SQL } from "drizzle-orm"
import type { SQLiteColumn, SQLiteTable } from "drizzle-orm/sqlite-core"
import { CleanupVerificationError } from "@session-manager/domain/errors/CleanupVerificationError"
import { UnknownStoreSchemaError } from "@session-manager/domain/errors/UnknownStoreSchemaError"
import {
  selectExpiredSessions,
  type CleanupVerification,
  type MagicContextCleanupResult,
  type MagicContextInspection,
  type RepairMode,
  type SessionTime,
} from "@session-manager/domain/model/Cleanup"
import { dirName, joinPath } from "@session-manager/domain/model/DatabasePaths"
import type { MagicContextCleanupStorePort } from "@session-manager/domain/ports/outbound/MagicContextCleanupStorePort"
import type { MagicContextIdentityPort } from "@session-manager/domain/ports/outbound/MagicContextIdentityPort"
import { type Orm, type Row, type Store, withStore } from "@session-manager/infrastructure/adapters/outbound/sqlite/engine/Store"
import { message, session, sessionMessage, sessionV2 } from "@session-manager/infrastructure/adapters/outbound/sqlite/schema/opencode"
import {
  compartmentChunkEmbeddings,
  compartmentEvents,
  compartmentHistoryVersions,
  compartmentStateLease,
  compartments,
  compressionDepth,
  embeddingMeasurementCorpus,
  historianRuns,
  lkgSlotChunks,
  lkgSlots,
  m0MutationLog,
  memories,
  messageFtsRowidMap,
  messageHistoryIndex,
  messageHistorySource,
  notes,
  pendingOps,
  pendingSessionCleanup,
  pluginMessages,
  primerCandidates,
  recompCompartments,
  recompFacts,
  schemaMigrationsMeta,
  sessionFacts,
  sessionMeta,
  sessionProjects,
  sessionReplayDecisions,
  sourceContents,
  subagentInvocations,
  synapseBatchLedger,
  TABLES,
  tags,
  temporalDecisions,
  toolOwnerBackfillState,
  transformDecisions,
  userMemoryCandidates,
} from "@session-manager/infrastructure/adapters/outbound/sqlite/schema/magic-context"

const ALL_TABLES: readonly SQLiteTable[] = Object.values(TABLES)
const CHUNK = 400

/** Magic Context 0.49.153's session-scoped tables, in its own deletion order, with its extra predicates. */
interface ScopedTable {
  readonly table: SQLiteTable
  readonly extra?: (orm: Orm, table: SQLiteTable) => SQL
}

const columnsOf = (table: SQLiteTable): Record<string, SQLiteColumn> => getTableColumns(table) as Record<string, SQLiteColumn>

const SESSION_SCOPED: readonly ScopedTable[] = [
  { table: pendingOps },
  { table: sourceContents },
  { table: toolOwnerBackfillState },
  { table: tags },
  { table: sessionMeta },
  {
    table: temporalDecisions,
    extra: (orm, table) =>
      notExists(
        orm
          .select({ one: sessionMeta.session_id })
          .from(sessionMeta)
          .where(eq(sessionMeta.session_id, columnsOf(table)["session_id"]!)),
      ),
  },
  {
    table: sessionReplayDecisions,
    extra: (orm, table) =>
      notExists(
        orm
          .select({ one: sessionMeta.session_id })
          .from(sessionMeta)
          .where(eq(sessionMeta.session_id, columnsOf(table)["session_id"]!)),
      ),
  },
  { table: sessionProjects },
  { table: compartmentChunkEmbeddings },
  { table: compartments },
  {
    table: compartmentHistoryVersions,
    extra: (orm, table) =>
      notExists(
        orm
          .select({ one: compartments.id })
          .from(compartments)
          .where(eq(compartments.session_id, columnsOf(table)["session_id"]!)),
      ),
  },
  { table: compressionDepth },
  { table: sessionFacts },
  { table: compartmentStateLease },
  { table: notes, extra: (_orm, table) => eq(columnsOf(table)["type"]!, "session") },
  { table: recompCompartments },
  { table: recompFacts },
  { table: userMemoryCandidates },
  { table: primerCandidates },
  { table: m0MutationLog },
  { table: compartmentEvents },
  { table: subagentInvocations },
  { table: historianRuns },
  { table: pluginMessages },
  { table: transformDecisions },
  { table: synapseBatchLedger },
  { table: embeddingMeasurementCorpus },
  { table: pendingSessionCleanup },
  // message_history_fts and message_fts_rowid_map are handled together (rowid map first, see apply).
  { table: messageHistorySource },
  { table: messageHistoryIndex },
  { table: lkgSlots },
  { table: lkgSlotChunks },
]

const SCOPED_NAMES = new Set<string>([
  ...SESSION_SCOPED.map((definition) => getTableName(definition.table)),
  "message_history_fts",
  "message_fts_rowid_map",
])

/** Ordinary tables whose row counts must survive a cleanup unchanged (all project-scoped and non-session state). */
const PRESERVED = ALL_TABLES.filter(
  (table) => !SCOPED_NAMES.has(getTableName(table)) && getTableName(table) !== getTableName(schemaMigrationsMeta),
)

const MESSAGE_ID_TABLES: readonly SQLiteTable[] = [
  messageHistorySource,
  transformDecisions,
  sessionReplayDecisions,
  temporalDecisions,
]

const FTS_TABLE = "message_history_fts"
const MAP_TABLE = "message_fts_rowid_map"
const BACKFILL_TABLE = "message_fts_rowid_map_backfill_state"
const META_TABLE = "schema_migrations_meta"

const META_ACTIVITY = "retrospective_activity:"
const META_PI_SETTLED = "pi_rich_text_rows_settled_at:"
const META_PI_FOLD_GUARD = "pi_identity_fold_guards:"
const META_BACKOFF = "chunk_embed_backoff:"
const META_WINDOW_SOURCE = "chunk_embed_windows:"
const META_TAG_IDENTITY = "tag_identity_revision:"
const META_TAG_REVISION = "tag_revision:"
const META_TAG_TOMBSTONE_OWNER = "tag_revision_owner:"

/** One OpenCode store read as the live session/message truth for a Magic Context cleanup. */
interface OpenCodeState {
  readonly v1Times: readonly SessionTime[]
  readonly v2Times: readonly SessionTime[]
  readonly liveIds: ReadonlySet<string>
  readonly messageIdsBySession: ReadonlyMap<string, ReadonlySet<string>>
  readonly directoryBySession: ReadonlyMap<string, string>
}

interface StaleMessageRows {
  readonly table: SQLiteTable
  readonly sessionId: string
  readonly messageIds: readonly string[]
}

interface StaleFtsRow {
  readonly rowid: number
  readonly sessionId: string
}

interface StaleMapRow {
  readonly sessionId: string
  readonly messageOrdinal: number
}

interface StaleCompartment {
  readonly id: bigint
  readonly sessionId: string
}

interface SessionProjectRepair {
  readonly sessionId: string
  readonly harness: string
  readonly projectPath: string
}

interface MagicAnalysis {
  readonly expired: ReadonlySet<string>
  readonly liveIds: ReadonlySet<string>
  readonly keptIds: ReadonlySet<string>
  readonly orphanSessionIds: ReadonlySet<string>
  readonly targetIds: readonly string[]
  readonly sessionCounts: Readonly<Record<string, number>>
  readonly orphanSessions: number
  readonly orphanRows: number
  readonly sessionStateSessions: number
  readonly staleMessages: readonly StaleMessageRows[]
  readonly staleFts: readonly StaleFtsRow[]
  readonly staleMaps: readonly StaleMapRow[]
  readonly orphanMessages: number
  readonly staleCompartments: readonly StaleCompartment[]
  readonly memorySourcesCleared: number
  readonly sessionProjectsDeleted: number
  readonly sessionProjectsRepairs: readonly SessionProjectRepair[]
}

/** A context row keyed by its session, read only through the columns a table has. */
function keyedRows(store: Store, orm: Orm, table: SQLiteTable, columns: readonly string[]): Row[] {
  if (!store.has(table)) return []
  const present = new Set(store.columns(getTableName(table)))
  if (!present.has("session_id") || !columns.every((column) => present.has(column))) return []
  const selection = Object.fromEntries(columns.map((column) => [column, columnsOf(table)[column]!]))
  return orm.select(selection).from(table).all() as Row[]
}

/** Distinct session ids held by the session-scoped tables (messages/FTS included). */
function contextSessionIds(store: Store, orm: Orm): Set<string> {
  const ids = new Set<string>()
  for (const definition of SESSION_SCOPED) {
    if (!store.has(definition.table, ["session_id"])) continue
    if (getTableName(definition.table) === getTableName(notes)) {
      if (!store.has(notes, ["session_id", "type"])) continue
      for (const row of keyedRows(store, orm, notes, ["session_id", "type"])) {
        if (row["type"] !== "session") continue
        const id = row["session_id"]
        if (id !== null && id !== undefined) ids.add(String(id))
      }
      continue
    }
    for (const row of keyedRows(store, orm, definition.table, ["session_id"])) {
      const id = row["session_id"]
      if (id !== null && id !== undefined) ids.add(String(id))
    }
  }
  if (store.tables().has(FTS_TABLE)) {
    for (const row of store.runtimeRows(FTS_TABLE, ["session_id"])) {
      const id = row["session_id"]
      if (id !== null && id !== undefined) ids.add(String(id))
    }
  }
  if (store.tables().has(MAP_TABLE)) {
    for (const row of store.runtimeRows(MAP_TABLE, ["session_id"])) {
      const id = row["session_id"]
      if (id !== null && id !== undefined) ids.add(String(id))
    }
  }
  return ids
}

function readOpenCode(opencodePath: string): OpenCodeState {
  if (!existsSync(opencodePath)) {
    throw new Error(
      `OpenCode store not found at ${opencodePath}; cleaning Magic Context needs it to know which sessions and messages are live`,
    )
  }
  return withStore(opencodePath, "read", (store) => {
    const v1Times: SessionTime[] = store.has(session, ["id", "time_updated"])
      ? store.orm
          .select({ id: session.id, time_updated: session.time_updated })
          .from(session)
          .all()
          .map((row) => ({ id: String(row.id), timeUpdated: Number(row.time_updated) }))
      : []
    const v2Times: SessionTime[] = store.has(sessionV2, ["id", "time_updated"])
      ? store.orm
          .select({ id: sessionV2.id, time_updated: sessionV2.time_updated })
          .from(sessionV2)
          .all()
          .map((row) => ({ id: String(row.id), timeUpdated: Number(row.time_updated) }))
      : []
    const liveIds = new Set([...v1Times.map((row) => row.id), ...v2Times.map((row) => row.id)])
    const messages = new Map<string, Set<string>>()
    const addMessages = (table: SQLiteTable) => {
      if (!store.has(table, ["id", "session_id"])) return
      for (const row of store.orm.select({ id: columnsOf(table)["id"]!, session_id: columnsOf(table)["session_id"]! }).from(table).all() as Row[]) {
        const sessionId = row["session_id"] === null || row["session_id"] === undefined ? null : String(row["session_id"])
        const messageId = row["id"] === null || row["id"] === undefined ? null : String(row["id"])
        if (sessionId === null || messageId === null) continue
        let set = messages.get(sessionId)
        if (set === undefined) {
          set = new Set()
          messages.set(sessionId, set)
        }
        set.add(messageId)
      }
    }
    addMessages(message)
    addMessages(sessionMessage)
    const directoryBySession = new Map<string, string>()
    const addDirectories = (table: SQLiteTable) => {
      if (!store.has(table, ["id", "directory"])) return
      for (const row of store.orm.select({ id: columnsOf(table)["id"]!, directory: columnsOf(table)["directory"]! }).from(table).all() as Row[]) {
        const directory = row["directory"] === null || row["directory"] === undefined ? null : String(row["directory"])
        if (directory === null || directory.length === 0) continue
        directoryBySession.set(String(row["id"]), directory)
      }
    }
    addDirectories(session)
    addDirectories(sessionV2)
    return { v1Times, v2Times, liveIds, messageIdsBySession: messages, directoryBySession }
  })
}

function opencodePathOf(dbPath: string): string {
  const dataHome = dirName(dirName(dirName(dbPath)))
  return joinPath(dataHome, "opencode", "opencode.db")
}

/** Refuses a Magic Context store holding an ordinary table or column the generated schema does not describe. */
function assertKnown(store: Store): void {
  const known = new Map<string, Set<string>>()
  for (const table of ALL_TABLES) known.set(getTableName(table), new Set(Object.keys(getTableColumns(table))))
  const unknown: string[] = []
  for (const name of store.ordinaryTables()) {
    const columns = known.get(name)
    if (columns === undefined) {
      unknown.push(name)
      continue
    }
    for (const column of store.columns(name)) if (!columns.has(column)) unknown.push(`${name}.${column}`)
  }
  if (unknown.length > 0) throw new UnknownStoreSchemaError(store.path, unknown)
}

function chunked<T>(values: readonly T[]): T[][] {
  const groups: T[][] = []
  for (let index = 0; index < values.length; index += CHUNK) groups.push(values.slice(index, index + CHUNK))
  return groups
}

function distinct<T>(values: readonly T[]): T[] {
  return [...new Set(values)]
}

function cellId(value: unknown): string | null {
  return value === null || value === undefined ? null : String(value)
}

/** Counts rows with `session_id` in `ids` for one scoped table, extra predicate applied. */
function scopedCount(store: Store, orm: Orm, definition: ScopedTable, ids: readonly string[]): number {
  const { table } = definition
  if (!store.has(table, ["session_id"]) || ids.length === 0) return 0
  const sessionColumn = columnsOf(table)["session_id"]!
  let total = 0
  for (const group of chunked(ids)) {
    const extra = getTableName(table) === getTableName(notes) ? definition.extra?.(orm, table) : undefined
    const where = extra === undefined ? inArray(sessionColumn, group) : and(inArray(sessionColumn, group), extra)
    const row = orm.select({ value: count() }).from(table).where(where).get() as { value: number | bigint } | undefined
    total += Number(row?.value ?? 0)
  }
  return total
}

function deletedCount(orm: Orm, table: SQLiteTable, where: SQL | undefined): number {
  const result = orm.delete(table).where(where).run() as unknown as { changes: number | bigint }
  return Number(result.changes)
}

function addCount(record: Record<string, number>, key: string, value: number): void {
  if (value === 0) return
  record[key] = (record[key] ?? 0) + value
}

function liveMessagesOf(opencode: OpenCodeState, sessionId: string): ReadonlySet<string> {
  return opencode.messageIdsBySession.get(sessionId) ?? new Set<string>()
}

/** Reads the store and computes every deletion and repair for `cutoffMs`. */
function analyze(store: Store, orm: Orm, opencode: OpenCodeState, cutoffMs: number, identity: MagicContextIdentityPort | null): MagicAnalysis {
  const selection = selectExpiredSessions(opencode.v1Times, opencode.v2Times, cutoffMs)
  const expired = new Set(selection.expired)
  const liveIds = opencode.liveIds
  const keptIds = new Set([...liveIds].filter((id) => !expired.has(id)))
  const contextIds = contextSessionIds(store, orm)
  const orphanSessionIds = new Set([...contextIds].filter((id) => !liveIds.has(id)))
  const targetSet = new Set([...expired, ...orphanSessionIds])
  // Expired sessions without any context row are not deletions in this store.
  const targetIds = [...contextIds].filter((id) => targetSet.has(id))
  const targetIdSet = new Set(targetIds)

  const sessionCounts: Record<string, number> = {}
  for (const definition of SESSION_SCOPED) {
    const name = getTableName(definition.table)
    const countRows = scopedCount(store, orm, definition, targetIds)
    if (countRows > 0) sessionCounts[name] = countRows
  }
  // message_history_fts rows of target sessions (mapped rowids + unmapped rows below the backfill watermark).
  const mapRows = store.tables().has(MAP_TABLE) ? store.runtimeRows(MAP_TABLE, ["session_id", "message_ordinal", "fts_rowid"]) : []
  const targetMapRowids = mapRows
    .filter((row) => targetIdSet.has(String(row["session_id"])))
    .map((row) => Number(row["fts_rowid"]))
    .filter((rowid) => Number.isFinite(rowid))
  let ftsTargetCount = 0
  if (store.tables().has(FTS_TABLE)) {
    const targetMapSet = new Set(targetMapRowids)
    const state = backfillState(store)
    for (const row of store.runtimeRows(FTS_TABLE, ["rowid", "session_id"])) {
      const rowid = Number(row["rowid"])
      const sessionId = String(row["session_id"])
      if (!targetIdSet.has(sessionId)) continue
      if (targetMapSet.has(rowid) || (!state.completed && rowid > state.watermark)) ftsTargetCount += 1
    }
  }
  if (ftsTargetCount > 0) sessionCounts[FTS_TABLE] = ftsTargetCount
  if (targetMapRowids.length > 0) {
    const mapped = store.runtimeCount(MAP_TABLE, [{ column: "session_id", op: "in", value: targetIds }])
    if (mapped > 0) sessionCounts[MAP_TABLE] = mapped
  }
  let orphanRows = 0
  const orphanIds = [...orphanSessionIds]
  if (orphanIds.length > 0) {
    for (const definition of SESSION_SCOPED) orphanRows += scopedCount(store, orm, definition, orphanIds)
    if (store.tables().has(FTS_TABLE)) {
      const orphanMapRowids = new Set(
        mapRows.filter((row) => orphanSessionIds.has(String(row["session_id"]))).map((row) => Number(row["fts_rowid"])),
      )
      const state = backfillState(store)
      for (const row of store.runtimeRows(FTS_TABLE, ["rowid", "session_id"])) {
        const rowid = Number(row["rowid"])
        if (!orphanSessionIds.has(String(row["session_id"]))) continue
        if (orphanMapRowids.has(rowid) || (!state.completed && rowid > state.watermark)) orphanRows += 1
      }
    }
    orphanRows += store.runtimeCount(MAP_TABLE, [{ column: "session_id", op: "in", value: orphanIds }])
  }

  // Stale message-level rows for live kept sessions.
  const staleMessages: StaleMessageRows[] = []
  const staleMessageIdSet = new Set<string>()
  let orphanMessages = 0
  for (const table of MESSAGE_ID_TABLES) {
    if (!store.has(table, ["session_id", "message_id"])) continue
    const rows = keyedRows(store, orm, table, ["session_id", "message_id"])
    const bySession = new Map<string, string[]>()
    for (const row of rows) {
      const sessionId = cellId(row["session_id"])
      const messageId = cellId(row["message_id"])
      if (sessionId === null || messageId === null) continue
      if (!keptIds.has(sessionId)) continue
      if (liveMessagesOf(opencode, sessionId).has(messageId)) continue
      const list = bySession.get(sessionId) ?? []
      list.push(messageId)
      bySession.set(sessionId, list)
      staleMessageIdSet.add(messageId)
      orphanMessages += 1
    }
    for (const [sessionId, ids] of bySession) staleMessages.push({ table, sessionId, messageIds: distinct(ids) })
  }

  const staleFts: StaleFtsRow[] = []
  if (store.tables().has(FTS_TABLE)) {
    const rows = store.runtimeRows(FTS_TABLE, ["rowid", "session_id", "message_id"])
    for (const row of rows) {
      const sessionId = cellId(row["session_id"])
      const messageId = cellId(row["message_id"])
      if (sessionId === null || messageId === null || messageId.length === 0) continue
      if (!keptIds.has(sessionId)) continue
      if (liveMessagesOf(opencode, sessionId).has(messageId)) continue
      const rowid = Number(row["rowid"])
      if (Number.isFinite(rowid)) staleFts.push({ rowid, sessionId })
    }
  }
  orphanMessages += staleFts.length
  const staleFtsRowids = new Set(staleFts.map((row) => row.rowid))
  const staleMaps: StaleMapRow[] = mapRows
    .filter((row) => keptIds.has(String(row["session_id"])) && staleFtsRowids.has(Number(row["fts_rowid"])))
    .map((row) => ({ sessionId: String(row["session_id"]), messageOrdinal: Number(row["message_ordinal"]) }))
  orphanMessages += staleMaps.length

  // Stale compartments: an anchor message id that is not in that session's live OpenCode history.
  const staleCompartments: StaleCompartment[] = []
  if (store.has(compartments, ["id", "session_id"])) {
    const present = new Set(store.columns("compartments"))
    const anchors = ["id", "session_id", "start_message_id", "end_message_id"].filter((column) => present.has(column))
    for (const row of keyedRows(store, orm, compartments, anchors)) {
      const sessionId = cellId(row["session_id"])
      if (sessionId === null || !keptIds.has(sessionId)) continue
      const live = liveMessagesOf(opencode, sessionId)
      const start = cellId(row["start_message_id"])
      const end = cellId(row["end_message_id"])
      const staleStart = start !== null && start.length > 0 && !live.has(start)
      const staleEnd = end !== null && end.length > 0 && !live.has(end)
      if (!staleStart && !staleEnd) continue
      staleCompartments.push({ id: BigInt(row["id"] as bigint), sessionId })
    }
  }

  // Dangling memory sources: source session absent from OpenCode or deleted as expired.
  let memorySourcesCleared = 0
  if (store.has(memories, ["id", "source_session_id"])) {
    const rows = orm.select({ source_session_id: memories.source_session_id }).from(memories).where(isNotNull(memories.source_session_id)).all()
    for (const row of rows) {
      const source = cellId(row.source_session_id)
      if (source !== null && !keptIds.has(source)) memorySourcesCleared += 1
    }
  }

  // session_projects for absent sessions are deleted; live kept mismatches are repaired from identity.
  let sessionProjectsDeleted = 0
  if (store.has(sessionProjects, ["session_id"])) {
    for (const row of keyedRows(store, orm, sessionProjects, ["session_id"]))
      if (orphanSessionIds.has(String(row["session_id"]))) sessionProjectsDeleted += 1
  }
  const sessionProjectsRepairs: SessionProjectRepair[] = []
  if (identity !== null && store.has(sessionProjects, ["session_id", "harness", "project_path"])) {
    const rows = orm
      .select({ session_id: sessionProjects.session_id, harness: sessionProjects.harness, project_path: sessionProjects.project_path })
      .from(sessionProjects)
      .all()
    for (const row of rows) {
      const sessionId = cellId(row.session_id)
      if (sessionId === null || !keptIds.has(sessionId)) continue
      const directory = opencode.directoryBySession.get(sessionId)
      if (directory === undefined) continue
      const expected = identity.identityOf(directory)
      if (expected === null || expected === row.project_path) continue
      sessionProjectsRepairs.push({ sessionId, harness: String(row.harness ?? "opencode"), projectPath: expected })
    }
  }

  return {
    expired,
    liveIds,
    keptIds,
    orphanSessionIds,
    targetIds,
    sessionCounts,
    orphanSessions: orphanSessionIds.size,
    orphanRows,
    sessionStateSessions: contextIds.size,
    staleMessages,
    staleFts,
    staleMaps,
    orphanMessages,
    staleCompartments,
    memorySourcesCleared,
    sessionProjectsDeleted,
    sessionProjectsRepairs,
  }
}

function backfillState(store: Store): { watermark: number; completed: boolean } {
  if (!store.tables().has(BACKFILL_TABLE)) return { watermark: 0, completed: false }
  const rows = store.runtimeRows(BACKFILL_TABLE, ["watermark_rowid", "completed"])
  const row = rows[0]
  if (row === undefined) return { watermark: 0, completed: false }
  const watermark = Number(row["watermark_rowid"] ?? 0)
  const completed = Number(row["completed"] ?? 0) === 1
  return { watermark: Number.isFinite(watermark) ? watermark : 0, completed }
}

function inspectionOf(store: Store, orm: Orm, opencode: OpenCodeState, cutoffMs: number, identity: MagicContextIdentityPort): MagicContextInspection {
  const analysis = analyze(store, orm, opencode, cutoffMs, identity)
  return {
    expired_sessions: analysis.expired.size,
    session_state_sessions: analysis.sessionStateSessions,
    orphan_sessions: analysis.orphanSessions,
    session_rows: analysis.sessionCounts,
    orphan_rows: analysis.orphanRows,
    orphan_messages: analysis.orphanMessages,
    stale_compartments: analysis.staleCompartments.length,
    memory_sources_cleared: analysis.memorySourcesCleared,
    session_projects_deleted: analysis.sessionProjectsDeleted,
    session_projects_repaired: analysis.sessionProjectsRepairs.length,
  }
}

function preservedCounts(store: Store, orm: Orm): Record<string, number> {
  const counts: Record<string, number> = {}
  for (const table of PRESERVED) {
    if (!store.has(table)) continue
    const row = orm.select({ value: count() }).from(table).get() as { value: number | bigint } | undefined
    counts[getTableName(table)] = Number(row?.value ?? 0)
  }
  return counts
}

/** Deletes schema_migrations_meta keys in `keys` (or the range [low, high)) and returns the rows deleted. */
function deleteMetaKeys(orm: Orm, keys: readonly string[]): number {
  let changes = 0
  for (const group of chunked(distinct(keys))) changes += deletedCount(orm, schemaMigrationsMeta, inArray(schemaMigrationsMeta.key, group))
  return changes
}

function deleteMetaRange(orm: Orm, low: string, high: string): number {
  return deletedCount(orm, schemaMigrationsMeta, and(gte(schemaMigrationsMeta.key, low), lt(schemaMigrationsMeta.key, high)))
}

function chunkBackoffKeys(compartmentIds: readonly bigint[]): string[] {
  const keys: string[] = []
  for (const id of compartmentIds) {
    keys.push(`${META_BACKOFF}${id}`, `${META_WINDOW_SOURCE}${id}`)
  }
  return keys
}

function applyInTransaction(store: Store, orm: Orm, dbPath: string, opencode: OpenCodeState, cutoffMs: number, repairMode: RepairMode, identity: MagicContextIdentityPort): MagicContextCleanupResult {
  const analysis = analyze(store, orm, opencode, cutoffMs, identity)
  const preservedBefore = preservedCounts(store, orm)
  const deleted: Record<string, number> = {}
  const repaired: Record<string, number> = {}
  const targetIds = analysis.targetIds
  const targetSet = new Set(targetIds)

  // Compartment ids of target sessions, for the chunk-embed backoff/window keys removed before compartments.
  const targetCompartmentIds: bigint[] = []
  if (store.has(compartments, ["id", "session_id"]) && targetIds.length > 0) {
    for (const group of chunked(targetIds)) {
      const rows = orm.select({ id: compartments.id }).from(compartments).where(inArray(compartments.session_id, group)).all()
      for (const row of rows) if (row.id !== null) targetCompartmentIds.push(BigInt(row.id))
    }
  }

  // 1. chunk_embed_backoff:<compartmentId> and chunk_embed_windows:<compartmentId> for target compartments.
  addCount(deleted, META_TABLE, deleteMetaKeys(orm, chunkBackoffKeys(targetCompartmentIds)))

  // 2. Session-scoped rows in Magic Context's deletion order.
  if (targetIds.length > 0) {
    for (const definition of SESSION_SCOPED) {
      const { table } = definition
      if (!store.has(table, ["session_id"])) continue
      const name = getTableName(table)
      const column = columnsOf(table)["session_id"]!
      let changes = 0
      for (const group of chunked(targetIds)) {
        const extra = definition.extra?.(orm, table)
        const where = extra === undefined ? inArray(column, group) : and(inArray(column, group), extra)
        changes += deletedCount(orm, table, where)
      }
      addCount(deleted, name, changes)
    }

    // message_history_fts: mapped rows first, then unmapped rows for target sessions when backfill is incomplete.
    if (store.tables().has(MAP_TABLE)) {
      const targetMapRowids = distinct(
        store
          .runtimeRows(MAP_TABLE, ["session_id", "fts_rowid"])
          .filter((row) => targetSet.has(String(row["session_id"])))
          .map((row) => Number(row["fts_rowid"]))
          .filter((rowid) => Number.isFinite(rowid)),
      )
      let ftsChanges = 0
      for (const group of chunked(targetMapRowids))
        ftsChanges += store.deleteRuntimeRows(FTS_TABLE, [{ column: "rowid", op: "in", value: group }])
      const state = backfillState(store)
      if (!state.completed) {
        for (const group of chunked(targetIds))
          ftsChanges += store.deleteRuntimeRows(FTS_TABLE, [
            { column: "session_id", op: "in", value: group },
            { column: "rowid", op: "gt", value: state.watermark },
          ])
      }
      addCount(deleted, FTS_TABLE, ftsChanges)
      let mapChanges = 0
      for (const group of chunked(targetIds))
        mapChanges += store.deleteRuntimeRows(MAP_TABLE, [{ column: "session_id", op: "in", value: group }])
      addCount(deleted, MAP_TABLE, mapChanges)
    } else if (store.tables().has(FTS_TABLE)) {
      let ftsChanges = 0
      for (const group of chunked(targetIds))
        ftsChanges += store.deleteRuntimeRows(FTS_TABLE, [{ column: "session_id", op: "in", value: group }])
      addCount(deleted, FTS_TABLE, ftsChanges)
    }

    // 3. schema_migrations_meta keys that belonged to the deleted sessions.
    const metaKeys: string[] = []
    for (const id of targetIds) {
      metaKeys.push(`${META_ACTIVITY}${id}`, `${META_PI_SETTLED}${id}`, `${META_PI_FOLD_GUARD}${id}`)
    }
    addCount(deleted, META_TABLE, deleteMetaKeys(orm, metaKeys))

    // Retire tag identity revisions, tag revisions and tombstone owner ranges for deleted owners.
    let tagMetaChanges = 0
    for (const id of targetIds) {
      const stem = `${META_TAG_TOMBSTONE_OWNER}${JSON.stringify(id)}`
      tagMetaChanges += deleteMetaRange(orm, `${stem}:`, `${stem};`)
    }
    tagMetaChanges += deleteMetaKeys(
      orm,
      targetIds.flatMap((id) => [`${META_TAG_IDENTITY}${id}`, `${META_TAG_REVISION}${id}`]),
    )
    addCount(deleted, META_TABLE, tagMetaChanges)
  }

  // 4. Structural repairs: stale message rows, stale compartments and (only for all) stale message FTS.
  if (repairMode === "all") {
    for (const stale of analysis.staleMessages) {
      const { table } = stale
      if (!store.has(table, ["session_id", "message_id"])) continue
      const sessionColumn = columnsOf(table)["session_id"]!
      const messageColumn = columnsOf(table)["message_id"]!
      let changes = 0
      for (const group of chunked(stale.messageIds))
        changes += deletedCount(orm, table, and(eq(sessionColumn, stale.sessionId), inArray(messageColumn, group)))
      addCount(deleted, getTableName(table), changes)
    }
    // Stale FTS rows and their map rows.
    if (analysis.staleFts.length > 0) {
      let ftsChanges = 0
      for (const group of chunked(analysis.staleFts.map((row) => row.rowid)))
        ftsChanges += store.deleteRuntimeRows(FTS_TABLE, [{ column: "rowid", op: "in", value: group }])
      addCount(deleted, FTS_TABLE, ftsChanges)
    }
    if (analysis.staleMaps.length > 0) {
      let mapChanges = 0
      for (const stale of analysis.staleMaps) {
        mapChanges += store.deleteRuntimeRows(MAP_TABLE, [
          { column: "session_id", op: "eq", value: stale.sessionId },
          { column: "message_ordinal", op: "eq", value: stale.messageOrdinal },
        ])
      }
      addCount(deleted, MAP_TABLE, mapChanges)
    }
    if (analysis.staleCompartments.length > 0) {
      const ids = analysis.staleCompartments.map((row) => row.id)
      const sessionIds = distinct(analysis.staleCompartments.map((row) => row.sessionId))
      let embeddingChanges = 0
      let eventChanges = 0
      let compartmentChanges = 0
      for (const group of chunked(ids)) {
        if (store.has(compartmentChunkEmbeddings, ["compartment_id"]))
          embeddingChanges += deletedCount(orm, compartmentChunkEmbeddings, inArray(compartmentChunkEmbeddings.compartment_id, group))
        if (store.has(compartmentEvents, ["compartment_id"]))
          eventChanges += deletedCount(orm, compartmentEvents, inArray(compartmentEvents.compartment_id, group))
      }
      for (const group of chunked(ids))
        compartmentChanges += deletedCount(orm, compartments, inArray(compartments.id, group))
      addCount(deleted, "compartment_chunk_embeddings", embeddingChanges)
      addCount(deleted, "compartment_events", eventChanges)
      addCount(deleted, "compartments", compartmentChanges)
      // Compartment history versions remain only for sessions that still have compartments.
      if (store.has(compartmentHistoryVersions, ["session_id"])) {
        let historyChanges = 0
        for (const sessionId of sessionIds) {
          const remaining = orm.select({ value: count() }).from(compartments).where(eq(compartments.session_id, sessionId)).get() as { value: number | bigint } | undefined
          if (Number(remaining?.value ?? 0) > 0) continue
          historyChanges += deletedCount(orm, compartmentHistoryVersions, eq(compartmentHistoryVersions.session_id, sessionId))
        }
        addCount(deleted, "compartment_history_versions", historyChanges)
      }
      addCount(deleted, META_TABLE, deleteMetaKeys(orm, chunkBackoffKeys(ids)))
    }
  }

  // 5. Null dangling memory sources (always: a deleted or absent session must not stay a memory's source).
  if (store.has(memories, ["id", "source_session_id"])) {
    const rows = orm.select({ id: memories.id, source_session_id: memories.source_session_id }).from(memories).where(isNotNull(memories.source_session_id)).all()
    let cleared = 0
    for (const row of rows) {
      const source = cellId(row.source_session_id)
      if (source === null || analysis.keptIds.has(source)) continue
      cleared += store.update(orm, memories, { id: row.id }, { source_session_id: null })
    }
    addCount(repaired, "memory_sources_cleared", cleared)
  }

  // 6. Repair session_projects paths from the injected identity (repair all only).
  if (repairMode === "all" && analysis.sessionProjectsRepairs.length > 0 && store.has(sessionProjects, ["session_id", "harness", "project_path"])) {
    let changes = 0
    for (const repair of analysis.sessionProjectsRepairs) {
      changes += store.update(
        orm,
        sessionProjects,
        { session_id: repair.sessionId, harness: repair.harness },
        { project_path: repair.projectPath },
      )
    }
    addCount(repaired, "session_projects.project_path", changes)
  }

  // Postconditions inside the transaction, before commit.
  const post = analyze(store, orm, opencode, cutoffMs, null)
  const postContextIds = contextSessionIds(store, orm)
  const expiredRemaining = [...post.expired].filter((id) => postContextIds.has(id)).length
  const integrity = store.integrity()
  const integrityOk = integrity.length === 1 && integrity[0] === "ok"
  const foreignKeyViolations = store.foreignKeyViolations()
  const failures: string[] = []
  if (!integrityOk) failures.push("integrity_check")
  if (foreignKeyViolations !== 0) failures.push("foreign_key_check")
  if (expiredRemaining !== 0) failures.push("expired_sessions_remaining")
  if (post.orphanSessions !== 0) failures.push("orphan_sessions_remaining")
  const orphanRowsRemaining = post.orphanRows
  if (orphanRowsRemaining !== 0) failures.push("orphan_rows_remaining")
  if (repairMode === "all") {
    if (post.orphanMessages !== 0) failures.push("orphan_messages_remaining")
    if (post.staleCompartments.length !== 0) failures.push("stale_compartments_remaining")
  }
  if (post.memorySourcesCleared !== 0) failures.push("dangling_memory_sources")
  const preservedAfter = preservedCounts(store, orm)
  for (const [name, before] of Object.entries(preservedBefore))
    if (preservedAfter[name] !== before) failures.push(`preserved_rows_changed:${name}`)
  const ftsProblem = ftsConsistencyFailure(store, targetSet)
  if (ftsProblem !== null) failures.push(ftsProblem)

  const verification: CleanupVerification = {
    integrity,
    integrity_ok: integrityOk,
    foreign_key_violations: foreignKeyViolations,
    foreign_keys_ok: foreignKeyViolations === 0,
    expired_sessions_remaining: expiredRemaining,
    orphan_rows_remaining: orphanRowsRemaining,
    failures,
  }
  if (failures.length > 0) throw new CleanupVerificationError(dbPath, failures)
  return { deleted, repaired, verification }
}

/** Checks that no FTS row belongs to a deleted/absent session and FTS and map row counts match. */
function ftsConsistencyFailure(store: Store, goneSessionIds: ReadonlySet<string>): string | null {
  if (!store.tables().has(FTS_TABLE) || !store.tables().has(MAP_TABLE)) return null
  if (goneSessionIds.size > 0) {
    for (const group of chunked([...goneSessionIds])) {
      const remaining = store.runtimeCount(FTS_TABLE, [{ column: "session_id", op: "in", value: group }])
      if (remaining !== 0) return "fts_rows_for_deleted_sessions"
    }
  }
  const mapRows = store.runtimeRows(MAP_TABLE, ["fts_rowid"])
  const mapRowids = mapRows.map((row) => Number(row["fts_rowid"]))
  const distinctMapRowids = new Set(mapRowids)
  if (distinctMapRowids.size !== mapRows.length) return "fts_map_mismatch"
  const ftsRowids = new Set(store.runtimeRows(FTS_TABLE, ["rowid"]).map((row) => Number(row["rowid"])))
  for (const rowid of distinctMapRowids) if (!ftsRowids.has(rowid)) return "fts_map_mismatch"
  if (backfillState(store).completed && ftsRowids.size !== mapRows.length) return "fts_map_mismatch"
  return null
}

/**
 * Magic Context cleanup store: inspects and transactionally cleans a `context.db` through the store
 * engine and the typed Magic Context schema. The profile layout is
 * `<dataHome>/cortexkit/magic-context/context.db`, and the live sessions and message ids come from
 * `<dataHome>/opencode/opencode.db` read-only. Project-scoped rows are never deleted.
 */
export class BunMagicContextCleanupStoreAdapter implements MagicContextCleanupStorePort {
  constructor(private readonly identity: MagicContextIdentityPort) {}

  inspect(dbPath: string, cutoffMs: number): MagicContextInspection | null {
    if (!existsSync(dbPath)) return null
    const opencode = readOpenCode(opencodePathOf(dbPath))
    return withStore(dbPath, "read", (store) => {
      assertKnown(store)
      return inspectionOf(store, store.orm, opencode, cutoffMs, this.identity)
    })
  }

  apply(dbPath: string, cutoffMs: number, repairMode: RepairMode): MagicContextCleanupResult {
    if (!existsSync(dbPath)) {
      throw new Error(`Magic Context store not found at ${dbPath}; nothing to clean`)
    }
    const opencode = readOpenCode(opencodePathOf(dbPath))
    return withStore(dbPath, "write", (store) => {
      assertKnown(store)
      return store.transaction((orm) => applyInTransaction(store, orm, dbPath, opencode, cutoffMs, repairMode, this.identity))
    })
  }
}
