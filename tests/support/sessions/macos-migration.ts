import { createHash } from "node:crypto"
import { join } from "node:path"

/**
 * Synthetic homes for the macOS store-migration specs (F1–F6). Every fixture path in the
 * migration suites is built from these two constants, so no spec ever names a real home
 * directory. `/home/alice` stands for the Linux prefix, `/Users/alice` for the macOS one.
 */
export const OLD_HOME = "/home/alice"
export const NEW_HOME = "/Users/alice"

/** Replace the old home prefix with the new one, leaving any other path untouched. */
export function mapHome(path: string, from: string = OLD_HOME, to: string = NEW_HOME): string {
  return path === from || path.startsWith(`${from}/`) ? `${to}${path.slice(from.length)}` : path
}

/** OpenCode's non-git project id: `sha1("directory:" + worktree)`. */
export function directoryProjectId(worktree: string): string {
  return createHash("sha1").update(`directory:${worktree}`).digest("hex")
}

/** Magic Context's `dir:` identity: `"dir:" + md5(path)[0:12]`. */
export function dirIdentity(path: string): string {
  return `dir:${createHash("md5").update(path).digest("hex").slice(0, 12)}`
}

/** The `normalized_hash` of a memory: `md5(trim(collapse(lower(content))))`. */
export function memoryNormalizedHash(content: string): string {
  return createHash("md5").update(content.toLowerCase().replaceAll(/\s+/g, " ").trim()).digest("hex")
}

/** The exact `clearCachedM0M1` column set the specs expect `MagicContextDerivedState` to NULL. */
export const CLEARED_M0M1_COLUMNS = [
  "cached_m0_bytes",
  "cached_m0_mural_data_url",
  "cached_m0_mural_hash",
  "cached_m1_bytes",
  "cached_m0_project_memory_epoch",
  "cached_m0_workspace_fingerprint",
  "cached_m0_project_user_profile_version",
  "cached_m0_max_compartment_seq",
  "cached_m0_max_memory_id",
  "cached_m0_max_mutation_id",
  "cached_m0_max_memory_mutation_id",
  "cached_m0_project_docs_hash",
  "cached_m0_materialized_at",
  "cached_m0_session_facts_version",
  "cached_m0_upgrade_state",
  "cached_m0_system_hash",
  "cached_m0_tool_set_hash",
  "cached_m0_model_key",
  "cached_m0_project_identity",
  "cached_m0_last_baseline_end_message_id",
] as const

/** A synthetic data home layout (`<root>/opencode/opencode.db`, `<root>/cortexkit/magic-context/context.db`). */
export function dataHomeLayout(root: string): { root: string; opencodeDb: string; contextDb: string } {
  return {
    root,
    opencodeDb: join(root, "opencode", "opencode.db"),
    contextDb: join(root, "cortexkit", "magic-context", "context.db"),
  }
}
