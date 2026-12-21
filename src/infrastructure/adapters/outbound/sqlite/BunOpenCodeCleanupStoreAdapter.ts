import { count, getTableColumns, getTableName, inArray } from "drizzle-orm"
import type { SQLiteColumn, SQLiteTable } from "drizzle-orm/sqlite-core"
import { CleanupVerificationError } from "@session-manager/domain/errors/CleanupVerificationError"
import { UnknownStoreSchemaError } from "@session-manager/domain/errors/UnknownStoreSchemaError"
import {
  selectExpiredSessions,
  type CleanupSelection,
  type CleanupVerification,
  type OpenCodeCleanupResult,
  type OpenCodeInspection,
  type RepairMode,
  type SessionTime,
} from "@session-manager/domain/model/Cleanup"
import type { OpenCodeCleanupStorePort } from "@session-manager/domain/ports/outbound/OpenCodeCleanupStorePort"
import { type Orm, type Row, type Store, withStore } from "@session-manager/infrastructure/adapters/outbound/sqlite/engine/Store"
import {
  blob,
  blobRef,
  message,
  part,
  session,
  sessionMessage,
  sessionPart,
  sessionV2,
  TABLES,
} from "@session-manager/infrastructure/adapters/outbound/sqlite/schema/opencode"

const ALL_TABLES: readonly SQLiteTable[] = Object.values(TABLES)
const SESSION_TABLES: readonly SQLiteTable[] = [session, sessionV2]
/** Every schema table keyed by the session (`session_id`), except the two session tables themselves. */
const SESSION_KEYED = ALL_TABLES.filter((table) => !SESSION_TABLES.includes(table) && "session_id" in getTableColumns(table))
/** Session-keyed tables handled with their own parent rules. */
const SPECIAL_KEYED = new Set<SQLiteTable>([message, part, sessionMessage, sessionPart, blobRef])
/** Session-keyed tables cleaned by session id alone. */
const GENERIC_KEYED = SESSION_KEYED.filter((table) => !SPECIAL_KEYED.has(table))
/** Session-keyed tables whose foreign key names `session_v2`. */
const FK_V2_KEYED = new Set(["codemode_repl_blob_ref", "codemode_repl_session", "instruction_entry", "instruction_state", "session_inbox", "session_pending"])
/** Session-keyed tables whose foreign key names the legacy `session`. */
const FK_V1_KEYED = new Set(["session_share", "todo"])
/** Non-session tables whose row counts must survive the cleanup unchanged. */
const PRESERVED = ALL_TABLES.filter((table) => !SESSION_TABLES.includes(table) && !SESSION_KEYED.includes(table) && table !== blob)

const CHUNK = 500

interface SessionLink {
  readonly id: string
  readonly parentId: string | null
}

interface SessionV2Link {
  readonly id: string
  readonly parentId: string | null
  readonly forkSessionId: string | null
}

interface IdRow {
  readonly id: string
  readonly sessionId: string
}

interface PartRow {
  readonly id: string
  readonly sessionId: string
  readonly messageId: string
}

interface SessionPartRow {
  readonly messageId: string
  readonly ordinal: bigint
  readonly sessionId: string
}

interface BlobRefRow {
  readonly sessionId: string
  readonly hash: string
}

interface StoreSnapshot {
  readonly v1Times: readonly SessionTime[]
  readonly v2Times: readonly SessionTime[]
  readonly v1Links: readonly SessionLink[]
  readonly v2Links: readonly SessionV2Link[]
  readonly messageRows: readonly IdRow[]
  readonly sessionMessageRows: readonly IdRow[]
  readonly partRows: readonly PartRow[]
  readonly sessionPartRows: readonly SessionPartRow[]
  readonly blobRefRows: readonly BlobRefRow[]
  readonly blobHashes: readonly string[]
}

interface SessionPartRepair {
  readonly messageId: string
  readonly ordinal: bigint
  readonly parentSessionId: string
}

interface PlanAnalysis {
  readonly selection: CleanupSelection
  readonly expired: ReadonlySet<string>
  readonly liveV1: ReadonlySet<string>
  readonly liveV2: ReadonlySet<string>
  readonly keepV1: ReadonlySet<string>
  readonly keepV2: ReadonlySet<string>
  readonly keepUnion: ReadonlySet<string>
  readonly expiredMsgV1Ids: readonly string[]
  readonly expiredMsgV2Ids: readonly string[]
  readonly expiredPartV1Ids: readonly string[]
  readonly orphanMsgV1Ids: readonly string[]
  readonly orphanMsgV2Ids: readonly string[]
  readonly orphanPartV1Ids: readonly string[]
  readonly orphanPartV2MessageIds: readonly string[]
  readonly orphanPartV2Count: number
  readonly orphanRefs: readonly BlobRefRow[]
  readonly unreferencedBlobHashes: readonly string[]
  readonly mismatchedSessionParts: readonly SessionPartRepair[]
  readonly danglingV2ParentIds: readonly string[]
  readonly danglingV2ForkIds: readonly string[]
  readonly danglingV1ParentIds: readonly string[]
}

/**
 * OpenCode cleanup store: inspects and transactionally cleans an `opencode.db` through the store
 * engine and the typed OpenCode schema. Every unknown ordinary table or column is refused before
 * any write; the two session generations are matched as one logical session by id.
 */
export class BunOpenCodeCleanupStoreAdapter implements OpenCodeCleanupStorePort {
  constructor() {}

  inspect(dbPath: string, cutoffMs: number): OpenCodeInspection {
    return withStore(dbPath, "read", (store) => {
      assertKnown(store)
      return inspectionOf(store, store.orm, cutoffMs)
    })
  }

  apply(dbPath: string, cutoffMs: number, repairMode: RepairMode): OpenCodeCleanupResult {
    return withStore(dbPath, "write", (store) => {
      assertKnown(store)
      return store.transaction((orm) => applyInTransaction(store, orm, dbPath, cutoffMs, repairMode))
    })
  }
}

/** Refuses a store holding an ordinary table or column the generated OpenCode schema does not describe. */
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

/** Chunks values for a bound `IN` list. */
function chunks<T>(values: readonly T[]): T[][] {
  const out: T[][] = []
  for (let index = 0; index < values.length; index += CHUNK) out.push(values.slice(index, index + CHUNK))
  return out
}

/** Deletes rows whose column is in `values` when the store has that table; returns the rows changed. */
function deleteIn(store: Store, orm: Orm, table: SQLiteTable, column: SQLiteColumn, values: readonly unknown[]): number {
  if (!store.has(table) || values.length === 0) return 0
  let changes = 0
  for (const group of chunks(values)) {
    const result = orm.delete(table).where(inArray(column, group)).run() as unknown as { changes: number | bigint }
    changes += Number(result.changes)
  }
  return changes
}

function distinct<T>(values: readonly T[]): T[] {
  return [...new Set(values)]
}

function without(source: ReadonlySet<string>, removed: ReadonlySet<string>): Set<string> {
  return new Set([...source].filter((id) => !removed.has(id)))
}

function cellString(value: unknown): string | null {
  return value === null || value === undefined ? null : String(value)
}

function sessionIdColumn(table: SQLiteTable): SQLiteColumn {
  return (getTableColumns(table) as Record<string, SQLiteColumn>)["session_id"]!
}

function readSnapshot(store: Store, orm: Orm): StoreSnapshot {
  const v1Times: SessionTime[] = store.has(session, ["id", "time_updated"])
    ? orm
        .select({ id: session.id, time_updated: session.time_updated })
        .from(session)
        .all()
        .map((row) => ({ id: String(row.id), timeUpdated: Number(row.time_updated) }))
    : []
  const v2Times: SessionTime[] = store.has(sessionV2, ["id", "time_updated"])
    ? orm
        .select({ id: sessionV2.id, time_updated: sessionV2.time_updated })
        .from(sessionV2)
        .all()
        .map((row) => ({ id: String(row.id), timeUpdated: Number(row.time_updated) }))
    : []

  const v1Links: SessionLink[] = store.has(session, ["id", "parent_id"])
    ? orm
        .select({ id: session.id, parent_id: session.parent_id })
        .from(session)
        .all()
        .map((row) => ({ id: String(row.id), parentId: cellString(row.parent_id) }))
    : []
  const v2Links: SessionV2Link[] = (() => {
    if (!store.tables().has("session_v2")) return []
    const present = new Set(store.columns("session_v2"))
    const selection: Record<string, SQLiteColumn> = { id: sessionV2.id }
    if (present.has("parent_id")) selection["parent_id"] = sessionV2.parent_id
    if (present.has("fork_session_id")) selection["fork_session_id"] = sessionV2.fork_session_id
    return orm
      .select(selection)
      .from(sessionV2)
      .all()
      .map((row: Row) => ({
        id: String(row["id"]),
        parentId: cellString(row["parent_id"]),
        forkSessionId: cellString(row["fork_session_id"]),
      }))
  })()

  const messageRows: IdRow[] = store.has(message, ["id", "session_id"])
    ? orm
        .select({ id: message.id, session_id: message.session_id })
        .from(message)
        .all()
        .map((row) => ({ id: String(row.id), sessionId: String(row.session_id) }))
    : []
  const sessionMessageRows: IdRow[] = store.has(sessionMessage, ["id", "session_id"])
    ? orm
        .select({ id: sessionMessage.id, session_id: sessionMessage.session_id })
        .from(sessionMessage)
        .all()
        .map((row) => ({ id: String(row.id), sessionId: String(row.session_id) }))
    : []
  const partRows: PartRow[] = store.has(part, ["id", "message_id", "session_id"])
    ? orm
        .select({ id: part.id, message_id: part.message_id, session_id: part.session_id })
        .from(part)
        .all()
        .map((row) => ({ id: String(row.id), messageId: String(row.message_id), sessionId: String(row.session_id) }))
    : []
  const sessionPartRows: SessionPartRow[] = store.has(sessionPart, ["message_id", "ordinal", "session_id"])
    ? orm
        .select({ message_id: sessionPart.message_id, ordinal: sessionPart.ordinal, session_id: sessionPart.session_id })
        .from(sessionPart)
        .all()
        .map((row) => ({ messageId: String(row.message_id), ordinal: BigInt(row.ordinal ?? 0), sessionId: String(row.session_id) }))
    : []
  const blobRefRows: BlobRefRow[] = store.has(blobRef, ["session_id", "hash"])
    ? orm
        .select({ session_id: blobRef.session_id, hash: blobRef.hash })
        .from(blobRef)
        .all()
        .map((row) => ({ sessionId: String(row.session_id), hash: String(row.hash) }))
    : []
  const blobHashes: string[] = store.has(blob, ["hash"])
    ? orm
        .select({ hash: blob.hash })
        .from(blob)
        .all()
        .map((row) => String(row.hash))
    : []

  return { v1Times, v2Times, v1Links, v2Links, messageRows, sessionMessageRows, partRows, sessionPartRows, blobRefRows, blobHashes }
}

function partKey(messageId: string, ordinal: bigint): string {
  return `${messageId}\u0000${ordinal}`
}

function refKey(row: BlobRefRow): string {
  return `${row.sessionId}\u0000${row.hash}`
}

function analyze(snapshot: StoreSnapshot, cutoffMs: number): PlanAnalysis {
  const selection = selectExpiredSessions(snapshot.v1Times, snapshot.v2Times, cutoffMs)
  const expired = new Set(selection.expired)
  const liveV1 = new Set(snapshot.v1Times.map((row) => row.id))
  const liveV2 = new Set(snapshot.v2Times.map((row) => row.id))
  const keepV1 = without(liveV1, expired)
  const keepV2 = without(liveV2, expired)
  const keepUnion = new Set([...keepV1, ...keepV2])

  const expiredMsgV1 = snapshot.messageRows.filter((row) => expired.has(row.sessionId))
  const expiredMsgV1Ids = new Set(expiredMsgV1.map((row) => row.id))
  const expiredMsgV2 = snapshot.sessionMessageRows.filter((row) => expired.has(row.sessionId))
  const expiredMsgV2Ids = new Set(expiredMsgV2.map((row) => row.id))

  const expiredPartV1 = snapshot.partRows.filter((row) => expired.has(row.sessionId) || expiredMsgV1Ids.has(row.messageId))
  const expiredPartV1Ids = new Set(expiredPartV1.map((row) => row.id))
  const expiredPartV2 = snapshot.sessionPartRows.filter((row) => expired.has(row.sessionId) || expiredMsgV2Ids.has(row.messageId))
  const expiredPartV2Keys = new Set(expiredPartV2.map((row) => partKey(row.messageId, row.ordinal)))

  const orphanMsgV1 = snapshot.messageRows.filter((row) => !liveV1.has(row.sessionId))
  const orphanMsgV2 = snapshot.sessionMessageRows.filter((row) => !liveV2.has(row.sessionId))
  const survivorMsgV1 = snapshot.messageRows.filter((row) => keepV1.has(row.sessionId))
  const survivorMsgV1Ids = new Set(survivorMsgV1.map((row) => row.id))
  const survivorMsgV2 = snapshot.sessionMessageRows.filter((row) => keepV2.has(row.sessionId))
  const survivorMsgV2Ids = new Set(survivorMsgV2.map((row) => row.id))
  const survivorMsgV2Session = new Map(survivorMsgV2.map((row) => [row.id, row.sessionId]))

  const orphanPartV1 = snapshot.partRows.filter(
    (row) => !expiredPartV1Ids.has(row.id) && (!survivorMsgV1Ids.has(row.messageId) || !keepV1.has(row.sessionId)),
  )
  const orphanPartV2 = snapshot.sessionPartRows.filter(
    (row) => !expiredPartV2Keys.has(partKey(row.messageId, row.ordinal)) && !survivorMsgV2Ids.has(row.messageId),
  )

  const mismatchedSessionParts: SessionPartRepair[] = []
  for (const row of snapshot.sessionPartRows) {
    if (expiredPartV2Keys.has(partKey(row.messageId, row.ordinal))) continue
    const parentSessionId = survivorMsgV2Session.get(row.messageId)
    if (parentSessionId === undefined || parentSessionId === row.sessionId) continue
    mismatchedSessionParts.push({ messageId: row.messageId, ordinal: row.ordinal, parentSessionId })
  }

  const remainingV2Links = snapshot.v2Links.filter((row) => keepV2.has(row.id))
  const danglingV2ParentIds = remainingV2Links.filter((row) => row.parentId !== null && !keepUnion.has(row.parentId)).map((row) => row.id)
  const danglingV2ForkIds = remainingV2Links.filter((row) => row.forkSessionId !== null && !keepUnion.has(row.forkSessionId)).map((row) => row.id)
  const danglingV1ParentIds = snapshot.v1Links
    .filter((row) => keepV1.has(row.id) && row.parentId !== null && !keepUnion.has(row.parentId))
    .map((row) => row.id)

  const expiredRefKeys = new Set(snapshot.blobRefRows.filter((row) => expired.has(row.sessionId)).map(refKey))
  const remainingRefs = snapshot.blobRefRows.filter((row) => !expiredRefKeys.has(refKey(row)))
  const blobHashes = new Set(snapshot.blobHashes)
  const orphanRefs = remainingRefs.filter((row) => !keepUnion.has(row.sessionId) || !blobHashes.has(row.hash))
  const orphanRefKeys = new Set(orphanRefs.map(refKey))
  const referencedHashes = new Set(remainingRefs.filter((row) => !orphanRefKeys.has(refKey(row))).map((row) => row.hash))
  const unreferencedBlobHashes = snapshot.blobHashes.filter((hash) => !referencedHashes.has(hash))

  return {
    selection,
    expired,
    liveV1,
    liveV2,
    keepV1,
    keepV2,
    keepUnion,
    expiredMsgV1Ids: distinct(expiredMsgV1.map((row) => row.id)),
    expiredMsgV2Ids: distinct(expiredMsgV2.map((row) => row.id)),
    expiredPartV1Ids: distinct(expiredPartV1.map((row) => row.id)),
    orphanMsgV1Ids: distinct(orphanMsgV1.map((row) => row.id)),
    orphanMsgV2Ids: distinct(orphanMsgV2.map((row) => row.id)),
    orphanPartV1Ids: distinct(orphanPartV1.map((row) => row.id)),
    orphanPartV2MessageIds: distinct(orphanPartV2.map((row) => row.messageId)),
    orphanPartV2Count: orphanPartV2.length,
    orphanRefs,
    unreferencedBlobHashes,
    mismatchedSessionParts,
    danglingV2ParentIds,
    danglingV2ForkIds,
    danglingV1ParentIds,
  }
}

function inspectionOf(store: Store, orm: Orm, cutoffMs: number): OpenCodeInspection {
  const snapshot = readSnapshot(store, orm)
  const plan = analyze(snapshot, cutoffMs)
  const expiredMsgV1Count = snapshot.messageRows.filter((row) => plan.expired.has(row.sessionId)).length
  const expiredMsgV2Count = snapshot.sessionMessageRows.filter((row) => plan.expired.has(row.sessionId)).length
  const expiredMsgV2Set = new Set(plan.expiredMsgV2Ids)
  const expiredPartV2Count = snapshot.sessionPartRows.filter(
    (row) => plan.expired.has(row.sessionId) || expiredMsgV2Set.has(row.messageId),
  ).length
  const orphanMsgV1Count = snapshot.messageRows.filter((row) => !plan.liveV1.has(row.sessionId)).length
  const orphanMsgV2Count = snapshot.sessionMessageRows.filter((row) => !plan.liveV2.has(row.sessionId)).length
  return {
    sessions_v1: snapshot.v1Times.length,
    sessions_v2: snapshot.v2Times.length,
    overlap_sessions: plan.selection.overlap,
    expired_v1_only: plan.selection.expired_v1_only,
    expired_v2_only: plan.selection.expired_v2_only,
    expired_overlap: plan.selection.expired_overlap,
    expired_sessions: plan.selection.expired.length,
    expired_messages: expiredMsgV1Count + expiredMsgV2Count,
    expired_parts: plan.expiredPartV1Ids.length + expiredPartV2Count,
    orphan_messages: orphanMsgV1Count + orphanMsgV2Count,
    orphan_parts: plan.orphanPartV1Ids.length + plan.orphanPartV2Count,
    part_session_mismatches: plan.mismatchedSessionParts.length,
    dangling_parent_ids: plan.danglingV2ParentIds.length + plan.danglingV1ParentIds.length,
    dangling_fork_ids: plan.danglingV2ForkIds.length,
    orphan_blob_refs: plan.orphanRefs.length,
    unreferenced_blobs: plan.unreferencedBlobHashes.length,
  }
}

function keyedSessionIds(store: Store, orm: Orm, table: SQLiteTable): readonly string[] {
  if (!store.has(table, ["session_id"])) return []
  const column = sessionIdColumn(table)
  const rows = orm.select({ session_id: column }).from(table).all() as { session_id: unknown }[]
  return rows.map((row) => cellString(row.session_id)).filter((value): value is string => value !== null)
}

function parentSetFor(name: string, plan: Pick<PlanAnalysis, "keepV1" | "keepV2" | "keepUnion">): ReadonlySet<string> {
  if (FK_V2_KEYED.has(name)) return plan.keepV2
  if (FK_V1_KEYED.has(name)) return plan.keepV1
  return plan.keepUnion
}

function countGenericOrphans(store: Store, orm: Orm, plan: Pick<PlanAnalysis, "keepV1" | "keepV2" | "keepUnion">): number {
  let total = 0
  for (const table of GENERIC_KEYED) {
    const parent = parentSetFor(getTableName(table), plan)
    for (const id of keyedSessionIds(store, orm, table)) if (!parent.has(id)) total += 1
  }
  return total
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

function addCount(record: Record<string, number>, key: string, value: number): void {
  if (value === 0) return
  record[key] = (record[key] ?? 0) + value
}

function applyInTransaction(store: Store, orm: Orm, dbPath: string, cutoffMs: number, repairMode: RepairMode): OpenCodeCleanupResult {
  const snapshot = readSnapshot(store, orm)
  const plan = analyze(snapshot, cutoffMs)
  const preservedBefore = preservedCounts(store, orm)
  const deleted: Record<string, number> = {}
  const repaired: Record<string, number> = {}
  const expiredIds = [...plan.expired]

  // Expired sessions: parts first, then session-keyed rows, messages, blob refs, then the session rows.
  addCount(deleted, "part", deleteIn(store, orm, part, part.id, plan.expiredPartV1Ids))
  let expiredV2Parts = 0
  expiredV2Parts += deleteIn(store, orm, sessionPart, sessionPart.session_id, expiredIds)
  expiredV2Parts += deleteIn(store, orm, sessionPart, sessionPart.message_id, plan.expiredMsgV2Ids)
  addCount(deleted, "session_part", expiredV2Parts)
  for (const table of GENERIC_KEYED) {
    const ids = distinct(keyedSessionIds(store, orm, table).filter((id) => plan.expired.has(id)))
    addCount(deleted, getTableName(table), deleteIn(store, orm, table, sessionIdColumn(table), ids))
  }
  addCount(deleted, "message", deleteIn(store, orm, message, message.session_id, expiredIds))
  addCount(deleted, "session_message", deleteIn(store, orm, sessionMessage, sessionMessage.session_id, expiredIds))
  addCount(deleted, "blob_ref", deleteIn(store, orm, blobRef, blobRef.session_id, expiredIds))
  addCount(deleted, "session_v2", deleteIn(store, orm, sessionV2, sessionV2.id, expiredIds))
  addCount(deleted, "session", deleteIn(store, orm, session, session.id, expiredIds))

  // Orphan rows: v1 parts and messages, v2 parts and messages, session-keyed tables, blob refs and blobs.
  addCount(deleted, "part", deleteIn(store, orm, part, part.id, plan.orphanPartV1Ids))
  addCount(deleted, "message", deleteIn(store, orm, message, message.id, plan.orphanMsgV1Ids))
  addCount(deleted, "session_part", deleteIn(store, orm, sessionPart, sessionPart.message_id, plan.orphanPartV2MessageIds))
  addCount(deleted, "session_message", deleteIn(store, orm, sessionMessage, sessionMessage.id, plan.orphanMsgV2Ids))
  for (const table of GENERIC_KEYED) {
    const name = getTableName(table)
    const parent = parentSetFor(name, plan)
    const ids = distinct(keyedSessionIds(store, orm, table).filter((id) => !parent.has(id)))
    addCount(deleted, name, deleteIn(store, orm, table, sessionIdColumn(table), ids))
  }
  const orphanRefSessionIds = distinct(plan.orphanRefs.filter((row) => !plan.keepUnion.has(row.sessionId)).map((row) => row.sessionId))
  const missingRefHashes = distinct(plan.orphanRefs.filter((row) => !new Set(snapshot.blobHashes).has(row.hash)).map((row) => row.hash))
  let orphanRefsDeleted = 0
  orphanRefsDeleted += deleteIn(store, orm, blobRef, blobRef.session_id, orphanRefSessionIds)
  orphanRefsDeleted += deleteIn(store, orm, blobRef, blobRef.hash, missingRefHashes)
  addCount(deleted, "blob_ref", orphanRefsDeleted)
  addCount(deleted, "blob", deleteIn(store, orm, blob, blob.hash, plan.unreferencedBlobHashes))

  // Structural repairs only when requested.
  if (repairMode === "all") {
    if (store.has(sessionPart, ["message_id", "ordinal", "session_id"]))
      for (const repair of plan.mismatchedSessionParts) {
        const changes = store.update(orm, sessionPart, { message_id: repair.messageId, ordinal: repair.ordinal }, { session_id: repair.parentSessionId })
        addCount(repaired, "session_part.session_id", changes)
      }
    if (store.has(sessionV2, ["id", "parent_id"]))
      for (const id of plan.danglingV2ParentIds) addCount(repaired, "session_v2.parent_id", store.update(orm, sessionV2, { id }, { parent_id: null }))
    if (store.has(sessionV2, ["id", "fork_session_id"]))
      for (const id of plan.danglingV2ForkIds) addCount(repaired, "session_v2.fork_session_id", store.update(orm, sessionV2, { id }, { fork_session_id: null }))
    if (store.has(session, ["id", "parent_id"]))
      for (const id of plan.danglingV1ParentIds) addCount(repaired, "session.parent_id", store.update(orm, session, { id }, { parent_id: null }))
  }

  // Postconditions inside the transaction, before commit.
  const post = inspectionOf(store, orm, cutoffMs)
  const integrity = store.integrity()
  const integrityOk = integrity.length === 1 && integrity[0] === "ok"
  const foreignKeyViolations = store.foreignKeyViolations()
  const genericOrphans = countGenericOrphans(store, orm, plan)
  const orphanRowsRemaining =
    post.orphan_messages + post.orphan_parts + post.orphan_blob_refs + post.unreferenced_blobs + genericOrphans
  const preservedAfter = preservedCounts(store, orm)
  const failures: string[] = []
  if (!integrityOk) failures.push("integrity_check")
  if (foreignKeyViolations !== 0) failures.push("foreign_key_check")
  if (post.expired_sessions !== 0) failures.push("expired_sessions_remaining")
  if (orphanRowsRemaining !== 0) failures.push("orphan_rows_remaining")
  for (const [name, before] of Object.entries(preservedBefore)) if (preservedAfter[name] !== before) failures.push(`preserved_rows_changed:${name}`)
  const verification: CleanupVerification = {
    integrity,
    integrity_ok: integrityOk,
    foreign_key_violations: foreignKeyViolations,
    foreign_keys_ok: foreignKeyViolations === 0,
    expired_sessions_remaining: post.expired_sessions,
    orphan_rows_remaining: orphanRowsRemaining,
    failures,
  }
  if (failures.length > 0) throw new CleanupVerificationError(dbPath, failures)
  return { deleted, repaired, verification }
}
