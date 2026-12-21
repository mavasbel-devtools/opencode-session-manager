# Architecture

This document describes the product and the source tree of
`opencode-session-manager`. The fixed names and the safety invariants are
defined in `AGENTS.md` sections 1 to 4; this document names the modules that
implement them and points at the file that owns each responsibility.

## Product tree

One repository holds one program, one OpenCode 2 plugin and one watch.

| Feature | What it does | Entry point |
|---|---|---|
| F1 Sessions | List a profile's sessions, newest first, with entry counts and Magic Context state. | `sessions` command; `src/application/CatalogProfileUseCase.ts` |
| F2 Sync | Copy whole sessions and their Magic Context state between profiles, with conflict policies, dry runs, backups and rollback. | `sync`, `context sync`; `src/application/SyncSessionsUseCase.ts`, `src/application/SyncMagicContextUseCase.ts` |
| F3 Transfer | Move one session to another folder through the host's own move API. | `/transfer-session`; `src/application/MoveSessionUseCase.ts` |
| F4 Relocate and repair | Rewrite recorded folders after moves on disk, verify the result, and repair git worktree links. | `relocate`; `/repair-sessions`; `src/application/RelocateSessionsUseCase.ts`, `src/application/RepairWorktreeLinksUseCase.ts` |
| F5 Maintenance | Offline compaction of `opencode.db`: preflight, rehearsal, a full run with evidence, and rollback. | `preflight`, `rehearse`, `run`, `rollback`; `src/application/CompactUseCase.ts`, `src/application/RollbackUseCase.ts` |
| F6 Browser | An interactive two-pane browser over two profiles, with a dry-run queue and an apply step. | `tui`; `src/application/ApplyQueueUseCase.ts`, `src/infrastructure/adapters/inbound/manager-tui/` |
| F7 Herdr pane | Show the open session's agent and root title in a Herdr pane. | `src/application/ReportPaneTitleUseCase.ts`; `src/infrastructure/adapters/outbound/herdr/HerdrSocketPaneMetadataAdapter.ts` |
| F8 Plugin | The OpenCode 2 plugin: session ID in the sidebar, the `session-id` tool, transfer and repair commands, pane title. | `src/main/v2/server.ts`, `src/main/v2/tui.ts` |
| F9 Patches | Keep five behaviour patches applied to every installed Magic Context copy, and adopt already-patched releases after proof. | `patches`; `src/application/patches/`, `src/domain/patch-definitions/` |
| F10 Platform | One process-list, holder-detection, service-time, liveness and notification adapter per operating system. | `src/infrastructure/adapters/outbound/platform/`, `src/main/<platform>-container.ts` |
| F11 Re-sync retry | Keep the open session on screen through a transient reconnect re-sync failure, retrying over `RESYNC_BACKOFF` then `RESYNC_RETRY_INTERVAL` with no attempt cap until success, a loaded session, a route change or a non-transient error. | `src/application/RetryResyncUseCase.ts` |
| F12 Restore after reconnect | Navigate back to the session a failed reconnect re-sync sent home. | `src/application/RestoreAfterReconnectUseCase.ts` |
| F13 Clean | Snapshot, clean old, orphan and inconsistent session data in OpenCode and Magic Context online, compact in place, and restore paired snapshots offline. | `clean plan\|run\|rollback`; `src/application/CleanupPlanUseCase.ts`, `src/application/CleanupRunUseCase.ts`, `src/application/CleanupRollbackUseCase.ts` |

The `patches` feature is a command group of nine use cases (status, apply,
undo, check, inspect, effect, notify, follow, follow rollback) plus help and
version. Its contracts, states and exit codes are defined in `AGENTS.md`
section 3 and printed by `patches --help`
(`src/infrastructure/adapters/inbound/cli/PatchesCliAdapter.ts`).

### Runtime shapes

| Shape | Built from | Loaded by |
|---|---|---|
| Plugin server entry | `src/main/v2/server.ts` to `dist/v2/server.js` | OpenCode 2 plugin resolver |
| Plugin TUI entry | `src/main/v2/tui.ts` to `dist/v2/tui.js` | OpenCode 2 plugin resolver |
| Command-line program | `src/main/cli/cli.ts` to one compiled executable | the user and the watch |
| Watch | systemd user units or a launchd agent | the operating system |

## Architecture tree

Dependencies point inward only: `domain` ← `application` ← `infrastructure`,
with `main` constructing everything. Imports in `src` use the
`@session-manager/*` alias; no relative imports. The rules are enforced by
`tests/unit/architecture/imports.test.ts` and
`tests/unit/architecture/solid-principles.test.ts`.

| Layer | Folder | Responsibility | May depend on |
|---|---|---|---|
| Domain | `src/domain/` | Models, pure rules, errors, tool definition and every port. No I/O and no package imports. | nothing |
| Application | `src/application/` | Use cases and the services they compose. | domain |
| Infrastructure | `src/infrastructure/` | Inbound adapters (CLI, TUI, server) and outbound adapters (files, SQLite, HTTP, platform tools). | domain, application types |
| Main | `src/main/` | Composition roots, plugin entries and CLI entries. | all layers |

### Domain modules

| Module | Responsibility |
|---|---|
| `src/domain/model/` | Plain data and pure functions: profiles, sessions, catalogs, sync requests and reports, browser state and rows, relocation and rename rules, reconnect decisions, locks, verify reports, cleanup rules and reports, patch models. |
| `src/domain/services/` | Pure rules: path and name rewriting, map rules, parity and space policy, version order, JSONC reading, patch matching and refusal rules. |
| `src/domain/errors/` | One error class per refusal or failure, grouped by feature in `AGENTS.md` section 4. |
| `src/domain/ports/inbound/` | One port per use case, called by an inbound adapter. |
| `src/domain/ports/outbound/` | One port per external capability, implemented by an outbound adapter. |
| `src/domain/patch-definitions/` | The five patch definitions as data, with their checked before and after bytes; `index.ts` fixes apply order. |
| `src/domain/tool/SessionIdToolDefinition.ts` | The frozen `session-id` tool surface, proved by `tests/component/tool-parity.test.ts`. |

### Application modules

| Group | Modules | Responsibility |
|---|---|---|
| Maintenance | `PreflightUseCase`, `RehearseUseCase`, `CompactUseCase`, `RollbackUseCase`, `BuildAndVerifyService`, `GuardService`, `SwapService`, `StoreLockService`, `DatabaseSizesService` | Inspect, copy with `VACUUM INTO`, check, swap and restore a store under the safety invariants. |
| Clean | `CleanupPlanUseCase`, `CleanupRunUseCase`, `CleanupRollbackUseCase` | Build the read-only cleanup plan, snapshot and clean both stores online under their locks with optional in-place vacuum, and restore paired snapshots offline. |
| Sessions | `OpenProfileUseCase`, `CatalogProfileUseCase`, `VerifyProfileUseCase`, `CopyMagicContextUseCase`, `MagicContextSyncService`, `SyncMagicContextUseCase`, `SyncSessionsUseCase`, `RelocateSessionsUseCase`, `ApplyQueueUseCase`, `JointSwapService` | Open profiles read-only; build and check working copies; move or copy whole sessions and Magic Context state; swap several stores together. |
| Plugin | `ResolveSessionIdToolUseCase`, `RenderSidebarEntryUseCase`, `MoveSessionUseCase`, `RepairSessionLocationsUseCase`, `RepairWorktreeLinksUseCase`, `BuildDirectoryOptionsUseCase`, `BrowseFoldersUseCase`, `ReportPaneTitleUseCase` | The sidebar line, tool, transfer dialog, location repair and pane title. |
| Reconnect | `RetryResyncUseCase`, `RestoreAfterReconnectUseCase` | The event-driven retry loop (`RESYNC_BACKOFF` 500/1000/2000/4000/8000 ms, then `RESYNC_RETRY_INTERVAL` 10000 ms with no attempt cap) and the verify-and-navigate loop, with their schedules in the domain models. |
| Host calls | `ForkSessionUseCase`, `RebuildContextUseCase`, `MagicContextVersionsUseCase` | Fork and rebuild through the running server; read the loaded and published Magic Context versions. |
| Patches | `patches/StatusUseCase`, `ApplyUseCase`, `UndoUseCase`, `CheckUseCase`, `InspectUseCase`, `EffectUseCase`, `NotifyUseCase`, `FollowUseCase`, `FollowRollbackUseCase`, `InstallationCatalog`, `ReleaseCatalog`, `PatchInspector`, `ChangeWriter` | The nine commands, target selection and the one-step, checksum-gated file writer. |
| Patches, follow steps | `patches/follow/ReleaseStager`, `ReleaseProver`, `EntrySwitcher`, `PluginEntryEditor`, `ConfigEntrySet`, `AdoptionRecorder` | Stage, prove, switch the configuration entries, and record an adoption. |

### Ports and adapters

An inbound port is the contract between an entry point and one use case; the
inbound adapter parses its input and renders its result. An outbound port is
the contract between a use case and one external capability; the adapter owns
every system call. Ports live in `src/domain/ports/`; adapters implement them
with `implements`.

| Inbound adapter | Port family it drives |
|---|---|
| `cli/CliRouter`, `cli/HelpCliAdapter`, `cli/CompactCliAdapter`, `cli/CleanCliAdapter`, `cli/SyncCliAdapter`, `cli/RelocateCliAdapter`, `cli/ForkCliAdapter`, `cli/SessionsCliAdapter`, `cli/VerifyCliAdapter`, `cli/ContextCliAdapter`, `cli/BrowseCliAdapter`, `cli/PatchesCliAdapter` | maintenance, clean, sync, relocate, fork, catalog, verify, context, browser, patches |
| `server/SessionIdToolV2Adapter` | session ID tool |
| `tui/SessionIdSidebarSlotV2Adapter`, `tui/SessionTransferV2TuiAdapter`, `tui/SessionLocationRepairV2TuiAdapter`, `tui/FolderBrowserDialogV2Adapter`, `tui/HerdrPaneTitleV2Adapter`, `tui/ResyncRetryV2Adapter`, `tui/ReconnectRestoreV2Adapter` | sidebar, transfer, repair, pane title, re-sync retry, restore |
| `manager-tui/OpenTuiBrowser`, `keys`, `format`, `controls` | browser view and its controls |

| Outbound adapter group | Ports it implements | Technology |
|---|---|---|
| `sqlite/` | store, sync-store, relocation, progress, cleanup stores, SQLite | `drizzle-orm` over `bun:sqlite`, one engine in `sqlite/engine/Store.ts` |
| `fs/` | file system, backups, locks, evidence, key-value, text, audit log, derived releases, managed installs | Node file-system calls |
| `magic-context/` | installations, identity, configuration | installed Magic Context package and its configuration |
| `opencode2/` | server, host, live plugins, sandbox | the running OpenCode service, its `service.json`, and an isolated `opencode serve` |
| `project/` | project identity, git worktrees | Git and OpenCode's project-id rules |
| `npm/` | registry, package installer | npm packument and `@npmcli/arborist` |
| `herdr/` | pane metadata | Herdr API socket |
| `tui/` | session navigator, resync route, sidebar view, theme | the OpenCode 2 plugin host API |
| `system/`, `crypto/`, `parse/` | output, clock, timer, home, identifiers, hash, transpile | Bun and Node standard APIs |
| `platform/linux/` | process list, holders, service, liveness, notification | `/proc`, `notify-send` |
| `platform/darwin/` | process list, holders, service, liveness, notification | `ps`, `lsof`, `kill -0`, `osascript` |
| `platform/win32/` | process list, holders, service, liveness, notification | `tasklist`, a rename probe, PowerShell and CIM |

### Composition roots

| Root | Constructs |
|---|---|
| `src/main/server-container.ts` | the plugin's server entry: the `session-id` tool |
| `src/main/tui-container.ts` | the plugin's TUI entry: sidebar, transfer, repair, re-sync retry, restore, pane title |
| `src/main/cli-container.ts` | the command-line router and the browser; registers the `patches` and `clean` groups (the latter with optional cleanup-store seams) |
| `src/main/patches-container.ts` | every patch use case and adapter behind the nine patch ports, with the declared test seams |
| `src/main/darwin-container.ts`, `src/main/linux-container.ts`, `src/main/win32-container.ts` | one platform's process, holder, service, liveness and notification adapters |
| `src/main/cli/platform.ts` | loads one platform container on demand, so one platform never loads another's code |

The plugin's host API is typed structurally in `src/infrastructure/host/`
(`V2ServerContext`, `V2TuiContext`, `V2Client`); `src` contains no runtime
`@opencode/*` import.

### F13 Clean

Cleanup is one product feature (`clean plan|run|rollback`) with its own pure
rules, ports, adapters and use cases:

- **Domain:** `src/domain/model/Cleanup.ts` holds defaults (`--older-than 30d`,
  `--repair all`, vacuum on), duration and repair parsing, the strict age rule
  (newest `time_updated` strictly below the cutoff; an id in both legacy
  `session` and `session_v2` is one logical session deleted from both tables
  together when expired), the snapshot folder name
  (`<dataHome>/clean-backup-<timestamp>/`), report types and text lines.
  `CleanupVerificationError` (postcondition/integrity failure) and
  `DatabaseBusyError` (bounded online-vacuum attempts exhausted) are the
  cleanup errors.
- **Ports:** inbound `CleanupPort` (`plan`, `run`, `rollback`); outbound
  `OpenCodeCleanupStorePort` and `MagicContextCleanupStorePort` (each with a
  read-only `inspect` and a transactional `apply`), beside `SqlitePort`
  (`vacuumInPlace`), `MaintenanceFileSystemPort`, `StoreLockService`,
  `RollbackPort` and `MagicContextIdentityPort`.
- **Application:** `CleanupPlanUseCase` builds the read-only report from both
  inspection ports (no lock, no writes, no backup); `CleanupRunUseCase` checks
  free space, holds the store locks, snapshots every existing store with
  `VACUUM INTO`, applies OpenCode then Magic Context, builds the report and
  runs the optional online vacuum; `CleanupRollbackUseCase` checks paired
  snapshots and calls `RollbackUseCase.executeAll`.
- **Adapters and composition root:** `CleanCliAdapter` (parsing, text/JSON,
  exit codes 0/1/2), `HelpCliAdapter` (usage lines),
  `BunOpenCodeCleanupStoreAdapter`, `BunMagicContextCleanupStoreAdapter`,
  `BunSqliteAdapter.vacuumInPlace` and the engine's `transaction`
  (`BEGIN IMMEDIATE`), `busyTimeout`, `checkpoint` and in-place `vacuum`. All
  are wired in `src/main/cli-container.ts` with optional
  `opencodeCleanupStore`/`magicContextCleanupStore` test seams.

**Online transaction and vacuum behavior.** `clean run` takes
`<store>.session-manager.lock` through `StoreLockService` for all its stores or
none (command `clean`). It creates `<dataHome>/clean-backup-<timestamp>/` and
copies each existing store with `VACUUM INTO` (`opencode.db`, and `context.db`
when installed), sets WAL and checks snapshot integrity before the first write.
OpenCode is cleaned in one `BEGIN IMMEDIATE` transaction through the engine:
expired v1/v2/overlap sessions and their dependent rows child-first, orphan
messages, parts, session-keyed rows, blob references and unreferenced blobs,
plus structural repairs under `--repair all` (`session_part.session_id`,
dangling `parent_id`/`fork_session_id`). Magic Context is cleaned in a second
`BEGIN IMMEDIATE` transaction after OpenCode commits, when the store exists:
session-scoped tables in Magic Context's `SESSION_SCOPED_TABLES` order with FTS
rowid-map cleanup and metadata keys, stale history/compartment repairs under
`--repair all`, `session_projects` repairs from project identity and deletion
of absent sessions' rows, and dangling `memories.source_session_id` set to
`NULL` while every memory, embedding and verification and every project-scoped
row stays. Each transaction checks integrity, foreign keys, postconditions,
preserved row counts and FTS map consistency before commit; any failure throws
`CleanupVerificationError` and rolls that store's transaction back. After both
commits, each store is compacted online by `vacuumInPlace`: fresh read-write
connection, `PRAGMA busy_timeout = 5000`, WAL checkpoint, `VACUUM` outside any
transaction, second checkpoint, before/after page statistics and integrity, at
most 3 attempts 1000 ms apart. A busy store reports `vacuum.status = "blocked"`
with the cleanup committed and the backup retained. Live files are never
renamed or swapped, and backups are never deleted automatically.

**Exception scope.** This online write is the single exception to the offline
rename/swap and read-only-source rules; it is allowed only in `clean` code and
under `AGENTS.md` section 3 rule 17. `clean plan` takes no lock and writes
nothing; `clean rollback` uses the existing offline rollback path and refuses
while OpenCode runs or a store is held. The existing `messageIds` fix lets
`verify` read a store without the legacy `message` table as zero v1 messages.

### Tests

Tests mirror the layers under `tests/unit`, `tests/component`, `tests/e2e` and
`tests/live`; shared support is under `tests/support`. The rules for each tier,
the coverage gate and the test-safety rules are in `AGENTS.md` section 6 and
section 7.

## Storage layout

| Location | Contents |
|---|---|
| `<dataHome>/opencode/opencode.db` | OpenCode sessions and messages (`src/domain/model/Profile.ts`) |
| `<dataHome>/cortexkit/magic-context/context.db` | Magic Context state for that profile |
| `<store>.session-manager.lock` | the one-writer lock for a store |
| `<dataHome>/db-backup-<timestamp>/`, `sync-backup-<timestamp>/`, `context-sync-backup-<timestamp>/` | originals moved aside by rename |
| `<dataHome>/clean-backup-<timestamp>/` | paired `opencode.db` (and `context.db` when installed) `VACUUM INTO` snapshots taken before `clean run` writes; retained and restored by `clean rollback` |
| `$XDG_DATA_HOME/opencode-session-manager/patches/` | patch backups and `follow`'s installs |
| `$XDG_STATE_HOME/opencode-session-manager/patches/` | audit log, evidence, previous configuration entry, follow lock |
| `$XDG_CACHE_HOME/opencode/npm/@cortexkit` | Magic Context copies OpenCode installed |

The exact paths and their environment overrides are in
`src/main/cli/patches-paths.ts` and `src/domain/model/Profile.ts`.

## External dependencies

| Dependency | Used for | Declared or configured in |
|---|---|---|
| Bun 1.4.4 | runtime, `bun:sqlite`, test runner, bundler and compiler | `package.json`, `scripts/build.mjs` |
| `drizzle-orm` 0.45.4 | typed access to every store | `src/infrastructure/adapters/outbound/sqlite/engine/Store.ts` |
| `@opencode/plugin` 2.0.14 | the host contract, types only | `package.json`; structural types in `src/infrastructure/host/` |
| `@opentui/core`, `@opentui/solid`, `solid-js` | the browser's TUI and the plugin's view | `package.json`, `scripts/build.mjs` |
| `@npmcli/arborist` 9.4.0 | `patches follow` installs a release | `src/infrastructure/adapters/outbound/npm/ArboristInstallerAdapter.ts` |
| OpenCode 2 executable | fork, rebuild, the live tier, the patch sandbox | `OPENCODE_SESSION_MANAGER_PATCHES_OPENCODE_BIN`; `src/infrastructure/adapters/outbound/opencode2/` |
| Magic Context package | the patch target and its store code, run only on copies in a child process | `src/infrastructure/adapters/outbound/magic-context/` |
| npm registry | published Magic Context versions and integrity | `src/infrastructure/adapters/outbound/npm/`; `OPENCODE_SESSION_MANAGER_PATCHES_REGISTRY` |
| Herdr | pane title reporting | `HERDR_*`; `src/infrastructure/adapters/outbound/herdr/` |
| Git | project identity and `git worktree repair` | `src/infrastructure/adapters/outbound/project/` |
| Operating-system tools | process list, file holders, service time, notification | `src/infrastructure/adapters/outbound/platform/` |

## Failure modes

Every failure is one of three exits: 0 done, 1 not done or refused, 2 usage
error. The program prints a thrown error as `ERROR: <message>` and exits 1
(`src/main/cli/cli.ts`); the patches group prints `usage error` or `error` and
chooses 2 or 1 (`src/infrastructure/adapters/inbound/cli/PatchesCliAdapter.ts`).

| Condition | Error | Outcome |
|---|---|---|
| OpenCode is running for a command that writes a store it uses | `ProcessRunningError` | refuse before writing |
| A process holds the store or a sidecar open | `DatabaseHeldError` | refuse; name the holders |
| Another writer holds the store lock | `StoreLockedError` | refuse; name the holder; a stale lock is removed and reported |
| A source store is missing or unreadable | `DatabaseNotFoundError`, `ProfileUnreadableError` | refuse |
| Free space is below what the copy needs | `InsufficientSpaceError` | refuse before copying |
| A checked copy fails verification | `SyncVerificationError`, `RelocateVerificationError` | abort before any swap; keep the copy for inspection |
| A swap step fails after an earlier one succeeded | `SwapFailedError` | undo the earlier swap and restore |
| The target of a rename or sync already exists | `TargetExistsError`, `MissingOriginalError` | refuse |
| A store has an unknown schema, or source and target OpenCode stores differ in schema | `UnknownStoreSchemaError`, `OpenCodeFormatMismatchError` | refuse; never copy through a stale schema; `clean` refuses unknown tables/columns before any write |
| A cleanup postcondition, integrity or foreign-key check fails inside its transaction | `CleanupVerificationError` | that store's transaction is rolled back and left unchanged; report phase `failed` (OpenCode) or `partial` (Magic Context after OpenCode committed), exit 1 |
| An online `VACUUM` stays busy through 3 bounded attempts of 1000 ms | `DatabaseBusyError` | report `vacuum.status = "blocked"`, cleanup stays committed, backup retained, exit 1 |
| An OpenCode store lacks the legacy `message` table | `BunSessionStoreAdapter.messageIds` | zero v1 messages returned; `verify` reads the profile without `no such table: message` |
| A Magic Context store is newer than the installed release | `MagicContextTooNewError`, `MagicContextFormatMismatchError` | refuse; never migrate down |
| Magic Context is working on a session | `BusySessionsError`, `RelocateBusyError` | sync skips it and refuses the run with `--strict`; relocate always refuses |
| A map or rename rule is malformed | `InvalidMapRuleError`, `InvalidRenameRuleError` | usage refusal |
| The OpenCode server is missing or refuses | `ServerNotFoundError`, `ServerRefusedError` | report; fork and rebuild write nothing |
| A patch file checksum is not the recorded before or after state | `PatchError` with a refusal code | write nothing; audit the refusal |
| A targeted version is not installed | `PatchError` | report `not-installed` |
| The platform has no adapters | `UnsupportedPlatformError` | refuse |
| The session ID is absent from the execution context | `MissingSessionIdError` | the tool returns its frozen error text |
| A session no longer exists | `SessionNotFoundError` | re-sync retry rethrows; restore stops |

The write path guarantees, in `AGENTS.md` section 3: a source store is opened
read-only; every copy is made with `VACUUM INTO`; the swap is renames into a
backup folder; a failed check aborts before the swap; Magic Context code runs
only on copies in a sandboxed child process; every writing command takes the
store lock for all its stores or none. The single exception is `clean run`
(rule 17): it snapshots every store with `VACUUM INTO` before the first write,
cleans both live stores in one `BEGIN IMMEDIATE` transaction each and compacts
in place without renaming live files.

Limits: `clean run` is online but requires the store lock for all its stores or
none; both cleanup adapters refuse an unknown schema before writing; project
rows are preserved (`memories`, `memory_embeddings`, `memory_verifications`,
non-session notes, primers, user memories, project state and the other
project-scoped Magic Context tables) with only dangling memory provenance
`source_session_id` nulled; a missing `context.db` means OpenCode-only cleanup
and a missing `opencode.db` is refused. The watch is refused on Windows (`scripts/watch.mjs`); the
Windows toast notifier is unverified on hardware
(`src/infrastructure/adapters/outbound/platform/win32/PowerShellToastNotifierAdapter.ts`);
the live tier skips a test when `opencode` or a private Herdr server is absent
(`tests/support/platform.ts`); the launchd watch list names `opencode.jsonc`
but not `tui.jsonc` (`launchd/opencode-session-manager-patches.plist`), while
the systemd path unit names both (`systemd/opencode-session-manager-patches.path`).
