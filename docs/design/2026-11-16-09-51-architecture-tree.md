# Architecture tree — macOS store migration (F1–F6)

- Plan: /Users/mavasbel/docs/plans/2026-11-15-23-36-migrate-session-paths-linux-to-macos.md (Step 2.2).
- Product tree (sibling): docs/design/2026-11-16-09-50-product-tree.md (Step 2.1, use cases UC-1.1–UC-6.3).
- Scope note: every src/tests path below is written as plain text, never as a link, so that
  bun run lint:diagrams keeps passing while the planned files do not exist yet (plan Step 2.1
  problems row). New (C) versus edited (E) marks follow the plan's Closed inventory.
- Repository: opencode-session-manager (package.json name field). Single package; the tree below is
  package → modules → classes → methods, with the ports/adapters split of global AGENTS.md 6.2–6.3.
- Every class node states the Port it implements. Dependencies are named as abstractions (Ports,
  stdlib modules, value objects) only, never as concrete adapters.

## 1. Repository and package layout

- Repository opencode-session-manager serves product nodes F1–F6. Responsibility: own every
  migration capability behind ports. Interface: the CLI binary and the port interfaces. Dependencies:
  none (root). Tests: the suites listed per module below.
- Package opencode-session-manager serves F1–F6. Responsibility: single TypeScript/Bun package
  holding domain, application, infrastructure and main composition roots. Interface: package.json
  scripts (cli, build, test, test:granularity). Dependencies: Ports as module boundaries; node:crypto,
  node:fs, node:path stdlib abstractions. Tests: all suites below.

## 2. Composition roots (main)

### 2.1 src/main/darwin-container.ts (C, F1)

- Serves F1 UC-1.1, UC-1.2. Responsibility: compose the darwin platform adapters with their real
  executable paths. Interface: darwinAdapters object exposing a ProcessListPort, a
  DatabaseHoldersPort and the image name opencode. Dependencies: ProcessListPort, DatabaseHoldersPort
  abstractions only. Methods: none (module-level const darwinAdapters =
  { processList: PsProcessListAdapter(/bin/ps), holders: LsofHoldersAdapter(/usr/sbin/lsof),
  image: opencode }). Tests: tests/unit/maintenance/infrastructure/darwin-adapters.test.ts (wiring:
  constructors receive /bin/ps and /usr/sbin/lsof, image is opencode),
  tests/unit/maintenance/infrastructure/platform.test.ts (darwin resolves),
  tests/component/maintenance/macos-platform.test.ts,
  tests/e2e/maintenance/platform.test.ts, tests/live/maintenance/platform.test.ts.

### 2.2 src/main/cli/platform.ts (E, F1)

- Serves F1 UC-1.1–UC-1.3. Responsibility: map each supported platform name to its container
  loaders. Interface: LOADERS record gains the darwin entry pointing at darwin-container.ts;
  freebsd stays absent so it raises UnsupportedPlatformError naming darwin, linux, win32.
  Dependencies: platform container abstractions. Tests: tests/unit/maintenance/infrastructure/platform.test.ts
  (refused platform darwin becomes freebsd), tests/e2e/maintenance/failures.test.ts (same rename),
  tests/component/maintenance/macos-platform.test.ts.

### 2.3 src/main/cli-container.ts (E, F1/F3/F4/F6)

- Serves F1, F3, F4, F6. Responsibility: wire the new ports and CLI options into the application.
  Interface: container wiring for RecordedIdentityPort, ProjectRekeyPlanner, IdTokenRewriter and the
  extended RelocationStorePort / MagicContextRelocationStorePort. Dependencies: the Ports above.
  Tests: tests/unit/sessions/relocate-cli.test.ts, tests/unit/sessions/relocate-domain.test.ts,
  tests/component/maintenance/macos-platform.test.ts.

### 2.4 src/main/cli/cli.ts (R, F1)

- Serves F1. Responsibility: unchanged CLI entry; read as contract for how platform.ts refuses
  unsupported platforms. Interface: existing. Dependencies: existing. Tests: existing
  (tests/e2e/maintenance/failures.test.ts).

### 2.5 Coverage configuration (F1)

- bunfig.coverage.e2e-darwin.toml (C), bunfig.coverage.e2e-linux.toml and
  bunfig.coverage.e2e-win32.toml (E): ignore src/main/darwin-container.ts and
  src/infrastructure/adapters/outbound/platform/darwin/** on non-darwin runs so the 100% gate holds
  per platform. Tests: the e2e suites themselves.

## 3. F1 macos-platform — platform adapters

### 3.1 Outbound port (existing, reused)

- ProcessListPort (list(image: string): readonly ProcessEntry[]) and DatabaseHoldersPort
  (heldBy(dbPath: string): string | null) are reused unchanged; both already exist. New classes
  implement them for darwin.

### 3.2 src/infrastructure/adapters/outbound/platform/darwin/PsProcessListAdapter.ts (C)

- Serves F1 UC-1.1. Responsibility: list running processes with a given image name on macOS.
  Interface: class PsProcessListAdapter implements ProcessListPort; constructor(executable: string);
  method list(image): readonly ProcessEntry[] runs <ps> -axo pid=,comm= and keeps rows whose
  comm basename equals image. Dependencies: ProcessListPort (implemented), child-process spawn
  abstraction, node:path basename. Tests: tests/unit/maintenance/infrastructure/darwin-adapters.test.ts,
  tests/component/maintenance/macos-platform.test.ts [F1 UC-1.1],
  tests/live/sessions/opencode-2-3-store.test.ts is not involved; live is
  tests/live/maintenance/platform.test.ts [dep:ps] L-PS-1 plus negative (ps exits non-zero → error,
  nothing written).

### 3.3 src/infrastructure/adapters/outbound/platform/darwin/LsofHoldersAdapter.ts (C)

- Serves F1 UC-1.2. Responsibility: name the processes holding a store or its sidecars open on
  macOS. Interface: class LsofHoldersAdapter implements DatabaseHoldersPort;
  constructor(executable: string); method heldBy(dbPath): string | null runs
  <lsof> -Fpc -- <db> <db>-wal <db>-shm <db>-journal for the sidecars that exist, against the
  realpath folder, and returns "<comm> <pid>, …" or null. lsof exit 1 with empty output means
  null; a missing executable or any other exit raises HolderCheckUnavailableError (fail closed).
  Dependencies: DatabaseHoldersPort (implemented), child-process spawn abstraction, node:path
  realpath/dirname/basename. Tests: tests/unit/maintenance/infrastructure/darwin-adapters.test.ts,
  tests/component/maintenance/macos-platform.test.ts [F1 UC-1.2],
  tests/live/maintenance/platform.test.ts [dep:lsof] L-LSOF-1 plus negatives (lsof missing →
  HolderCheckUnavailableError, nothing written; exit 1 with no output → null).

### 3.4 src/domain/errors/HolderCheckUnavailableError.ts (C)

- Serves F1 UC-1.2. Responsibility: fail closed when no holder verdict is available.
  Interface: class HolderCheckUnavailableError extends Error; constructor naming the executable and
  the exit. Dependencies: none. Tests: tests/unit/maintenance/infrastructure/darwin-adapters.test.ts,
  tests/component/maintenance/macos-platform.test.ts [F1 UC-1.2 negative].

## 4. F2 store-schema — KnownSchema and 2.3.0 fixtures

### 4.1 src/infrastructure/adapters/outbound/sqlite/engine/KnownSchema.ts (C)

- Serves F2 UC-2.1–UC-2.3. Responsibility: refuse any store whose shape relocate does not know.
  Interface: class KnownSchema; constructor(tables: readonly known-table descriptors);
  method assertKnown(store, tableNames) raises UnknownStoreSchemaError (existing
  src/domain/errors/UnknownStoreSchemaError.ts, reused) naming the unknown table or column and
  writes nothing. Used by both sync adapters and both relocation adapters. Dependencies:
  SqlitePort read abstraction (via the Store engine). Tests: tests/unit/sessions/schema.test.ts,
  tests/component/sessions/store-schema.test.ts [F2 UC-2.3 negative: extra table with session_id →
  refused before any copy is swapped].

### 4.2 src/infrastructure/adapters/outbound/sqlite/schema/opencode.ts (E, regenerated)

- Serves F2 UC-2.1. Responsibility: generated OpenCode 2.3.0 schema, now visiting session_part,
  blob, blob_ref, schedule, job and session_v2.time_busy. Interface: regenerated module, same
  export shape. Dependencies: the SQL fixture. Tests: tests/unit/sessions/schema.test.ts,
  tests/component/sessions/store-schema.test.ts [F2 UC-2.1], tests/live/sessions/opencode-2-3-store.test.ts
  [dep:opencode] L-OC-2.

### 4.3 Edited adapters (E, F2)

- src/infrastructure/adapters/outbound/sqlite/BunSessionSyncStoreAdapter.ts and
  src/infrastructure/adapters/outbound/sqlite/BunMagicContextSyncStoreAdapter.ts: call KnownSchema
  before reading. Serve F2 UC-2.2. Dependencies: KnownSchema, SessionSyncStorePort /
  MagicContextSyncStorePort (implemented). Tests: tests/component/sessions/store-schema.test.ts
  [F2 UC-2.2], tests/unit/sessions/relocate-stores.test.ts.
- src/infrastructure/adapters/outbound/sqlite/BunRelocationStoreAdapter.ts and
  src/infrastructure/adapters/outbound/sqlite/BunMagicContextRelocationStoreAdapter.ts: call
  KnownSchema before rewriting (plus F4/F5/F6 extensions, sections 6–8). Tests:
  tests/unit/sessions/relocate-stores.test.ts,
  tests/component/sessions/store-schema.test.ts [F2 UC-2.3 negative: unknown column in a
  merge-read table → UnknownStoreSchemaError, stores byte-identical].

### 4.4 Fixtures and schema reference (F2)

- tests/support/sessions/opencode-2.3.0.sql (C): fresh 2.3.0 fixture built from a real store created
  by the opencode 2.3.0 binary (Step 4.1). tests/support/sessions/opencode-stores.ts (E): schema
  option "2.3.0". tests/unit/sessions/schema.test.ts (E): fixture paths.
  tests/support/sessions/magic-context-<format>-<plugin version>.sql and
  tests/support/sessions/schema/magic-context.ts (C, E only if Step 4.3 gate 2 finds a drift).
  docs/reference/{ts}-opencode-2.3.0-schema.md in {W} (C, Step 4.5). Tests for all:
  tests/component/sessions/store-schema.test.ts, tests/live/sessions/relocate.test.ts
  [dep:snapshot] L-SNAP-1, tests/live/sessions/opencode-2-3-store.test.ts L-OC-2.
  Note: tests/support/sessions/* builders needed by the new suites are added alongside them and
  recorded in the AGENTS.md test-support table (Step 2.5).

## 5. F3 record-remap — RecordedIdentityPort and adapter

### 5.1 src/domain/ports/outbound/RecordedIdentityPort.ts (C)

- Serves F3 UC-3.1–UC-3.4. Responsibility: derive the new identity from the stored record when the
  folder is missing. Interface: interface RecordedIdentityPort with opencode(record: StoredProject,
  from: string, to: string): RecordedIdentity | null and context(recorded: string,
  candidates: readonly string[], from: string, to: string): string | null. A null return means
  identity-unproven. Dependencies: StoredProject / RecordedIdentity value objects (IdentitySource,
  IdProvenance in src/domain/model/PathMapping.ts). Tests: tests/unit/sessions/recorded-identity.test.ts,
  tests/component/sessions/record-remap.test.ts.

### 5.2 src/infrastructure/adapters/outbound/project/RecordedIdentityAdapter.ts (C)

- Serves F3 UC-3.1–UC-3.4. Responsibility: implement the record-based derivation with stdlib hashes.
  Interface: class RecordedIdentityAdapter implements RecordedIdentityPort; both port methods, using
  node:crypto sha1 and md5, with the path input canon = realpath of the deepest existing ancestor
  of the mapped path plus the remainder. Rules implemented: UC-3.1 — a vcs git id is kept with its
  worktree mapped; a non-git id becomes sha1("directory:" + mapped worktree) with
  id_provenance formula when the old id matched the formula else foreign (the 9 Windows-derived
  rows); global stays global. UC-3.2 — dir:<k> becomes dir: + md5(map(X))[0:12] for the candidate
  folder X (session directory, its OpenCode project worktree, ancestors below OLD) whose
  md5(X)[0:12] = k. UC-3.3 — when the destination exists the on-disk identity wins and any
  record/disk disagreement is reported. UC-3.4 — no derivable identity → null, reported as
  identity-unproven, family kept unchanged. Dependencies: RecordedIdentityPort (implemented),
  node:crypto, node:fs realpath. Tests: tests/unit/sessions/recorded-identity.test.ts (incl.
  negatives: foreign id recompute; symlinked-ancestor realpath hashing; dir: key with no matching
  candidate → kept, identity-unproven), tests/component/sessions/record-remap.test.ts,
  tests/live/sessions/relocate.test.ts L-SNAP-2, tests/live/sessions/git-identity.test.ts [dep:git]
  L-GIT-1 (root commit and remote of a real repository) for UC-3.3.

### 5.3 Edited domain, use case and CLI (E, F3)

- src/domain/model/PathMapping.ts: IdentitySource (disk | record) and IdProvenance
  (formula | foreign | global | git) per family. src/domain/model/Relocate.ts: skip reason
  identity-unproven plus report fields identity_source and id_provenance.
  src/application/RelocateSessionsUseCase.ts: consults RecordedIdentityPort when the folder is
  missing (UC-3.1/3.2/3.4) and prefers disk on disagreement (UC-3.3).
  src/infrastructure/adapters/inbound/cli/RelocateCliAdapter.ts and
  src/infrastructure/adapters/inbound/cli/HelpCliAdapter.ts: the --from-records option.
  Dependencies: RecordedIdentityPort. Tests: tests/unit/sessions/relocate-use-case.test.ts,
  tests/unit/sessions/relocate-cli.test.ts, tests/unit/sessions/relocate-domain.test.ts,
  tests/component/sessions/record-remap.test.ts.

## 6. F4 project-rekey — planner, rekey adapters, token rewriter

### 6.1 src/domain/services/ProjectRekeyPlanner.ts (C) and src/domain/model/ProjectRekey.ts (C)

- Serve F4 UC-4.1–UC-4.4. Responsibility: pure planning of project re-keying — build
  ProjectRekeyPlan from project rows, the map rules and the derived ids, deciding per row between
  rekey, merge, worktree-only and unproven. Interface: class ProjectRekeyPlanner (pure, no I/O);
  method plan(rows, rules, derived): ProjectRekeyPlan; value objects in ProjectRekey.ts
  (ProjectRekeyPlan, ProjectRekey, plan outcome union). Merge outcome is fully determined
  (UC-4.2): target keeps its id; time_created = min, time_updated = max, time_archived = NULL if
  either is NULL else max; sandboxes = JSON array union (target order, then source novelties);
  every other column keeps the target; differing non-NULL vcs raises ProjectMergeConflictError and
  writes nothing. Dependencies: none (pure). Tests: tests/unit/sessions/project-rekey-planner.test.ts,
  tests/component/sessions/project-rekey.test.ts.

### 6.2 src/domain/errors/ProjectMergeConflictError.ts (C)

- Serves F4 UC-4.2 negative. Responsibility: abort a merge whose vcs values disagree.
  Interface: class ProjectMergeConflictError extends Error. Dependencies: none. Tests:
  tests/unit/sessions/project-rekey-planner.test.ts,
  tests/component/sessions/project-rekey.test.ts [F4 UC-4.2 negative].

### 6.3 src/infrastructure/adapters/outbound/sqlite/OpenCodeProjectRekey.ts (C)

- Serves F4 UC-4.1–UC-4.3. Responsibility: execute one ProjectRekeyPlan inside a single OpenCode
  store copy. Interface: class OpenCodeProjectRekey; method rekeyProjects(store, plan): counts;
  one BEGIN IMMEDIATE transaction through the Store engine; repoints every column named
  project_id that the store has, then collapses worktree / project_directory / permission rows that
  collide after repointing. Dependencies: RelocationStorePort.rekeyProjects (implements the port
  addition), Store engine abstraction. Tests: tests/unit/sessions/opencode-project-rekey.test.ts,
  tests/component/sessions/project-rekey.test.ts,
  tests/live/sessions/opencode-2-3-store.test.ts [dep:opencode] L-OC-3 (serves the re-keyed store),
  tests/live/sessions/relocate.test.ts L-SNAP-3 (the three real collisions).

### 6.4 src/infrastructure/adapters/outbound/sqlite/MagicContextIdentityRekey.ts (C)

- Serves F4 UC-4.4. Responsibility: re-key every Magic Context dir: identity column and merge into
  existing targets. Interface: class MagicContextIdentityRekey; method rekeyIdentities(store, plan):
  counts; covers every identity column of the Magic Context reference section h: session_projects,
  memories, memory_mutation_log, primer_candidates, primers (+ source_candidate_provenance JSON),
  dream_runs, dream_state.key (embedded lease: / map-memories:retry: keys), task_schedule_state,
  retrospective_processed_windows, project_state, git_sweep_coordinator, embedding_identity_active,
  embedding_registrations, notes, compartment_chunk_embeddings, session_meta.cached_m0_project_identity
  (cleared with M0, section 7). Merges reuse the existing mergeProject rules with decision D-11:
  project_state keeps the target row with project_memory_epoch = max + 1; leases and schedules
  (dream_state keys lease:* and map-memories:retry:*, task_schedule_state, git_sweep_coordinator)
  keep the target; registrations (embedding_identity_active, embedding_registrations) keep the
  target; sets (retrospective_processed_windows, primer_candidates) upsert source under the target
  key; memories UPDATE project_path except where the target already holds the same
  (category, normalized_hash) — there the source memory is deleted with embeddings and verifications
  and counted in context.memories_merged_duplicates; everything else
  (session_projects, memory_mutation_log, dream_runs, notes, primers,
  compartment_chunk_embeddings) is a plain UPDATE. Source rows are deleted only after their copy is
  verified. Dependencies: MagicContextRelocationStorePort.rekeyIdentities (implements the port
  addition), Store engine abstraction. Tests: tests/unit/sessions/magic-context-identity-rekey.test.ts,
  tests/component/sessions/project-rekey.test.ts, tests/live/sessions/relocate.test.ts L-SNAP-3.

### 6.5 src/domain/services/IdTokenRewriter.ts (C)

- Serves F4 UC-4.5. Responsibility: rewrite re-keyed project ids inside JSON text. Interface:
  class IdTokenRewriter; method rewrite(text, map): { text, count } replacing whole 40-hex
  project-id tokens and whole dir:<12 hex> tokens from a map, refusing any match inside a longer
  [0-9a-f] run via a boundary guard; composed via the existing CompositeTextRewriter
  (src/domain/services/CompositeTextRewriter.ts, reused, implements TextRewriter). Dependencies:
  TextRewriter abstraction. Tests: tests/unit/sessions/id-token-rewriter.test.ts (incl. negative:
  41-hex run left alone), tests/component/sessions/project-rekey.test.ts [F4 UC-4.5].

### 6.6 Edited ports, adapters, model, use case and CLI (E, F4)

- src/domain/ports/outbound/RelocationStorePort.ts: adds rekeyProjects(store, plan).
  src/domain/ports/outbound/MagicContextRelocationStorePort.ts: adds rekeyIdentities(store, plan)
  and refreshDerived (section 7). src/infrastructure/adapters/outbound/sqlite/BunRelocationStoreAdapter.ts
  implements rekeyProjects through OpenCodeProjectRekey.
  src/infrastructure/adapters/outbound/sqlite/BunMagicContextRelocationStoreAdapter.ts implements
  rekeyIdentities through MagicContextIdentityRekey. src/domain/model/Relocate.ts: options
  rekeyProjects, report fields projects.rekeyed / projects.merged / context.identities_rekeyed /
  context.identities_merged / context.memories_merged_duplicates.
  src/application/RelocateSessionsUseCase.ts and
  src/infrastructure/adapters/inbound/cli/RelocateCliAdapter.ts (+ HelpCliAdapter.ts):
  the --rekey-projects option. Dependencies: the Ports above. Tests:
  tests/unit/sessions/relocate-use-case.test.ts, tests/unit/sessions/relocate-stores.test.ts,
  tests/component/sessions/project-rekey.test.ts, tests/live/sessions/relocate.test.ts L-SNAP-3.

## 7. F5 hash-refresh — KvFoldRecords and MagicContextDerivedState

### 7.1 src/infrastructure/adapters/outbound/sqlite/KvFoldRecords.ts (C)

- Serves F5 UC-5.1–UC-5.2. Responsibility: bring rewritten OpenCode kv fold records and
  instruction-blob hashes back in line. Interface: class KvFoldRecords; method refresh(store,
  scope): derived.kv_fold counts; applies the kv_action (Definitions): delete the OpenCode kv rows
  whose key matches plugin:%:fold/v1/<session id> for a rewritten session whose value holds OLD —
  the plugin then takes its boot_recovery path and re-materializes the fold; native-fold* and
  synthetic/* keys are left alone. Instruction blobs are re-hashed (sha256 of canonical JSON per
  the OpenCode reference section 4) and instruction_state repointed on the 2.3.0 store. Dependencies:
  Store engine abstraction. Tests: tests/unit/sessions/kv-fold-records.test.ts,
  tests/unit/sessions/instruction-blobs.test.ts,
  tests/component/sessions/hash-refresh.test.ts [F5 UC-5.1, UC-5.2],
  tests/live/sessions/relocate.test.ts L-SNAP-4.

### 7.2 src/infrastructure/adapters/outbound/sqlite/MagicContextDerivedState.ts (C)

- Serves F5 UC-5.3–UC-5.5. Responsibility: refresh or clear every Magic Context derived state tied
  to rewritten text, with the formulas of the Definitions table. Interface: class
  MagicContextDerivedState; method refreshDerived(store, scope): derived.lkg / derived.cache /
  derived.fts / derived.normalized_hash / derived.embeddings counts. Actions applied:
  lkg_action — delete the lkg_slots and lkg_slot_chunks rows of rewritten sessions (the plugin
  verifies chunk hashes on load and deletes mismatching slots itself, so deletion is rebuilt);
  cache_action — set to NULL exactly the plugin clearCachedM0M1 column set (Magic Context
  reference section e, bundle :2757-2799) for every session_meta row of a rewritten session and
  every row whose cached_m0_project_identity is re-keyed; the exact list, recorded verbatim:
  cached_m0_bytes, cached_m0_mural_data_url, cached_m0_mural_hash, cached_m1_bytes,
  cached_m0_project_memory_epoch, cached_m0_workspace_fingerprint,
  cached_m0_project_user_profile_version, cached_m0_max_compartment_seq, cached_m0_max_memory_id,
  cached_m0_max_mutation_id, cached_m0_max_memory_mutation_id, cached_m0_project_docs_hash,
  cached_m0_materialized_at, cached_m0_session_facts_version, cached_m0_upgrade_state,
  cached_m0_system_hash, cached_m0_tool_set_hash, cached_m0_model_key, cached_m0_project_identity,
  cached_m0_last_baseline_end_message_id, and memory_block_cache = '', memory_block_count = 0,
  memory_block_ids = '' (the next turn re-renders as first_render); fts_action — rewrite
  message_history_fts.content through UPDATE on the FTS5 table (standalone, own content storage)
  and set message_history_source.normalized_content_hash = sha256(new content) for the same message,
  leaving rows whose hash is sha256("") alone, and never deleting message_history_index alone;
  emb_action — for each memory whose content changes recompute normalized_hash =
  md5(trim(collapse_whitespace(lower(content)))), delete its memory_embeddings rows, and set
  mural_cue, mural_cue_hash, mural_cue_at and classified_at to NULL (the plugin's own steps);
  memory_verifications is kept (paths are relative); compartment_chunk_embeddings vectors and
  chunk_hash are left alone (the plugin re-embeds stale windows); note_action — for each note whose
  surface_condition changes recompute check_hash =
  sha256(surface_condition ‖ "\0" ‖ compiled_check ‖ "\0" ‖ manifest_json ‖ "\0" ‖ check_cron),
  only where the stored hash matched that formula before the rewrite. Dependencies: Store engine
  abstraction. Tests: tests/unit/sessions/magic-context-derived-state.test.ts,
  tests/component/sessions/hash-refresh.test.ts [F5 UC-5.3, UC-5.4, UC-5.5],
  tests/live/sessions/relocate.test.ts L-SNAP-4.

### 7.3 Edited ports, adapters, model (E, F5)

- src/domain/ports/outbound/MagicContextRelocationStorePort.ts refreshDerived is implemented by
  src/infrastructure/adapters/outbound/sqlite/BunMagicContextRelocationStoreAdapter.ts through
  MagicContextDerivedState; src/infrastructure/adapters/outbound/sqlite/BunRelocationStoreAdapter.ts
  applies KvFoldRecords. src/domain/model/Relocate.ts: report fields derived.kv_fold, derived.lkg,
  derived.cache, derived.fts, derived.normalized_hash, derived.embeddings.
  src/application/RelocateSessionsUseCase.ts orders refresh after rewrite. Tests:
  tests/unit/sessions/relocate-use-case.test.ts, tests/unit/sessions/relocate-stores.test.ts.

## 8. F6 text-scope — TextScope and use-case/CLI edits

- Serves F6 UC-6.1–UC-6.3. Responsibility: confine text rewriting to what moved. Interface:
  TextScope = "all" | "moved" in src/domain/model/Relocate.ts (editing the existing
  src/domain/ports/outbound/RelocationStorePort.ts TextScope = "all" | { sessions }): the moved
  scope is the set of moved session ids plus re-keyed project ids and identities. It is passed to
  both rewriteText methods (RelocationStorePort.rewriteText and
  MagicContextRelocationStorePort.rewriteText); --text-scope all (the default) keeps today's
  whole-profile behaviour byte for byte. Shared instruction blobs follow UC-6.3: a blob shared by
  a moved and an unmoved session gets a new copy for the moved one, the unmoved one keeps the old
  blob. IdTokenRewriter (section 6.5) is composed via CompositeTextRewriter for the re-keyed-id
  pass. Dependencies: RelocationStorePort, MagicContextRelocationStorePort, TextRewriter.
  Tests: tests/unit/sessions/text-scope.test.ts,
  tests/component/sessions/text-scope.test.ts [F6 UC-6.1, UC-6.2, UC-6.3],
  tests/live/sessions/relocate.test.ts L-SNAP-5. Edited: src/domain/model/Relocate.ts (textScope
  option, text_scope report field), src/application/RelocateSessionsUseCase.ts,
  src/infrastructure/adapters/inbound/cli/RelocateCliAdapter.ts (+ HelpCliAdapter.ts,
  --text-scope), src/main/cli-container.ts wiring,
  src/infrastructure/adapters/outbound/sqlite/BunRelocationStoreAdapter.ts,
  src/infrastructure/adapters/outbound/sqlite/BunMagicContextRelocationStoreAdapter.ts.
  Unit suites touched: tests/unit/sessions/relocate-use-case.test.ts,
  tests/unit/sessions/relocate-stores.test.ts, tests/unit/sessions/relocate-cli.test.ts,
  tests/unit/sessions/relocate-domain.test.ts.

## 9. Test tiers (files only; scenarios live in the product tree and Step 2.3)

- Component (C, table-driven, fakes + synthetic temp stores): tests/component/maintenance/macos-platform.test.ts
  [F1 UC-1.1–UC-1.3], tests/component/sessions/store-schema.test.ts [F2 UC-2.1–UC-2.3],
  tests/component/sessions/record-remap.test.ts [F3 UC-3.1–UC-3.4],
  tests/component/sessions/project-rekey.test.ts [F4 UC-4.1–UC-4.5],
  tests/component/sessions/hash-refresh.test.ts [F5 UC-5.1–UC-5.5],
  tests/component/sessions/text-scope.test.ts [F6 UC-6.1–UC-6.3].
- Unit (C): tests/unit/sessions/recorded-identity.test.ts,
  tests/unit/sessions/project-rekey-planner.test.ts, tests/unit/sessions/id-token-rewriter.test.ts,
  tests/unit/sessions/opencode-project-rekey.test.ts,
  tests/unit/sessions/magic-context-identity-rekey.test.ts, tests/unit/sessions/kv-fold-records.test.ts,
  tests/unit/sessions/magic-context-derived-state.test.ts, tests/unit/sessions/text-scope.test.ts,
  tests/unit/maintenance/infrastructure/darwin-adapters.test.ts,
  tests/unit/maintenance/test-granularity.test.ts (for scripts/test-granularity.mjs and the
  package.json test:granularity script, Step 2.4). In full, the new unit set is
  tests/unit/sessions/{recorded-identity,project-rekey-planner,id-token-rewriter,opencode-project-rekey,magic-context-identity-rekey,kv-fold-records,magic-context-derived-state,text-scope}.test.ts.
  Unit (E): tests/unit/sessions/relocate-use-case.test.ts, tests/unit/sessions/relocate-stores.test.ts,
  tests/unit/sessions/relocate-cli.test.ts, tests/unit/sessions/relocate-domain.test.ts, i.e.
  tests/unit/sessions/relocate-{use-case,stores,cli,domain}.test.ts, plus
  tests/unit/sessions/schema.test.ts, tests/unit/sessions/instruction-blobs.test.ts,
  tests/unit/maintenance/infrastructure/platform.test.ts.
- Live (E existing, C new): tests/live/maintenance/platform.test.ts (darwin branch; L-PS-1, L-LSOF-1),
  tests/live/sessions/relocate.test.ts (OPENCODE_SM_LIVE_RELOCATE_OPTIONS; L-SNAP-1–L-SNAP-5),
  tests/live/sessions/opencode-2-3-store.test.ts (L-OC-1, L-OC-2, L-OC-3),
  tests/live/sessions/git-identity.test.ts (L-GIT-1).
- E2E (E existing, C new): tests/e2e/sessions/relocate.test.ts (one scenario per F2–F6 use case plus
  negatives), tests/e2e/maintenance/platform.test.ts (one scenario per F1 use case plus negatives),
  tests/e2e/maintenance/failures.test.ts (refused-platform rename).
- Support (E): tests/support/source-files.ts (PLATFORMS), tests/support/maintenance/platform.ts
  (ownImage on darwin), tests/support/sessions/opencode-stores.ts (2.3.0 option), plus the
  tests/support/sessions/* builders the new suites need (named in their suites and added to the
  AGENTS.md test-support table).

## 10. Non-code nodes

- scripts/test-granularity.mjs (C) and package.json test:granularity script (E): count the
  [F UC] / negative / [dep:] tags per Step 2.4. AGENTS.md and README.md (E): design/ directory,
  platforms, platform law, coverage law, rule 16, source map, test-support table, definition of
  done, relocate options, macOS notes, env vars, gate list (Steps 2.5, 3.3, 9.1, 9.2).
- Name-collision check (grep -rn "class <Name>" worktrees/feat-macos-store-migration/src): no
  existing class collides with PsProcessListAdapter, LsofHoldersAdapter, HolderCheckUnavailableError,
  KnownSchema, RecordedIdentityPort, RecordedIdentityAdapter, ProjectRekeyPlanner, ProjectRekey,
  ProjectMergeConflictError, IdTokenRewriter, KvFoldRecords, MagicContextDerivedState,
  OpenCodeProjectRekey or MagicContextIdentityRekey. Three names are deliberate reuses, not
  collisions: UnknownStoreSchemaError already exists in src/domain/errors and is raised by
  KnownSchema; CompositeTextRewriter already exists in src/domain/services and composes
  IdTokenRewriter; TextScope already exists as a type in RelocationStorePort.ts and is narrowed to
  "all" | "moved".
