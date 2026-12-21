# opencode-session-manager

An [OpenCode](https://opencode.ai) 2 plugin and a command-line program for the
sessions OpenCode keeps on disk. The plugin shows the open session's ID and
title, transfers a session to another folder, repairs location records, and
keeps a reconnecting TUI on the session it was showing. The program browses,
verifies, syncs, relocates and compacts OpenCode stores offline, cleans old,
orphan and inconsistent session data online with a pre-change snapshot, and
keeps the installed Magic Context release patched and auditable.

The repository is the merger of four earlier tools — `opencode-session-id`,
`opencode-sessions-transfer`, `opencode-db-manager` and
`opencode-magic-context-patches` — with their histories in `git log` and their
final documents frozen under `docs/reference/`. The fixed names, the merged
command surface and the safety invariants are stated in `AGENTS.md` section 1
to section 3.

## Why it exists

OpenCode keeps sessions in `opencode.db` and Magic Context keeps its summaries
in `context.db`, both under one data home. Moving sessions between profiles or
machines, compacting a database, or following a disk move by hand risks writing a
store that a running OpenCode still holds open, or leaving text and project
records on an old path. This tool performs those operations on copies it made
itself, checks them, and swaps them in by rename while the stores are closed.
The safety invariants are listed in `AGENTS.md` section 3 and summarised under
[Failure modes](docs/architecture.md#failure-modes).

## Prerequisites

- **Bun 1.4.4** — the pinned package manager and runtime (`package.json`,
  `packageManager`). The program uses `bun:sqlite`; there is no Node.js build.
- **OpenCode 2** — the plugin is built against the `@opencode/plugin` 2.0.14
  contract (`package.json`, `devDependencies`). OpenCode 1 is no longer
  supported by the plugin; the program still reads and copies the OpenCode 1
  rows an OpenCode 2 store keeps.
- **Linux, macOS or Windows** — the three supported platforms
  (`src/main/linux-container.ts`, `src/main/darwin-container.ts`,
  `src/main/win32-container.ts`); another platform is refused with
  `UnsupportedPlatformError` (`src/domain/errors/UnsupportedPlatformError.ts`).
- **Magic Context and Herdr are optional** — the sync and patch features need an
  installed Magic Context; the pane title needs Herdr (`HERDR_ENV`,
  `HERDR_SOCKET_PATH`, `HERDR_PANE_ID`).

## Install

```sh
git clone https://github.com/mavasbel-devtools/opencode-session-manager
cd opencode-session-manager
bun install
bun run build
```

`bun run build` writes `dist/v2/server.js`, `dist/v2/tui.js` and the compiled
`dist/cli/opencode-session-manager` (`scripts/build.mjs`; `dist/` is ignored by
`.gitignore`).

Install the plugin into the folder OpenCode auto-discovers:

```sh
bun run install:plugin:v2
bun run validate:installed:v2
```

The target is `OPENCODE_V2_PLUGIN_DIR`, else
`$XDG_CONFIG_HOME/opencode/plugins/session-manager/` (`scripts/install-plugin.mjs`).
The installer copies `server.js` and `tui.js` and removes only the exact files
of the retired OpenCode 1 form and of the two plugins it replaces; it never edits
configuration.

Install the command-line program:

```sh
bun run install:cli
bun run validate:installed:cli
```

The target is `OPENCODE_SESSION_MANAGER_BIN_DIR`, else `~/.local/bin`
(`scripts/install-cli.mjs`). The installed file is a copy of the build, not a
link, so rebuilding the checkout never changes a command in use.

Optionally install the watch that runs `patches follow` when OpenCode installs a
new Magic Context, when a configuration file changes, two minutes after login
and every six hours:

```sh
bun run install:watch
bun run validate:watch
bun run uninstall:watch
```

The watch uses systemd user units on Linux (`systemd/`) and a launchd agent on
macOS (`launchd/`); on Windows it exits 1 with
`the watch is not supported on win32` (`scripts/watch.mjs`).

| Variable | Purpose | Default |
|---|---|---|
| `OPENCODE_V2_PLUGIN_DIR` | plugin install folder | `$XDG_CONFIG_HOME/opencode/plugins` |
| `OPENCODE_SESSION_MANAGER_BIN_DIR` | CLI install folder | `~/.local/bin` |
| `OPENCODE_SESSION_MANAGER_PATCHES_SYSTEMD_DIR` | systemd user unit folder | `$XDG_CONFIG_HOME/systemd/user` |
| `OPENCODE_SESSION_MANAGER_PATCHES_LAUNCHD_DIR` | launchd agent folder | `~/Library/LaunchAgents` |

## Run

After installation OpenCode discovers the plugin; start OpenCode as usual. The
plugin adds the session ID line under the sidebar title, the `session-id` tool,
`/transfer-session`, `/repair-sessions`, the Herdr pane title and the two
reconnect behaviours (`src/main/v2/server.ts`, `src/main/v2/tui.ts`).

Run the command-line program directly, or through Bun from the checkout:

```sh
opencode-session-manager --help
opencode-session-manager --version
bun run cli -- --help
```

The families, one line each; `--help` is authoritative for flags
(`src/infrastructure/adapters/inbound/cli/HelpCliAdapter.ts`):

| Command | What it does |
|---|---|
| `tui` | two-pane session browser over two profiles; its queue applies whole-session syncs |
| `sessions` | list a profile's sessions and their Magic Context state (read-only) |
| `verify` | check a profile's stores and sessions (read-only) |
| `sync` | copy whole sessions and their Magic Context state between data homes |
| `relocate` | move sessions whose folders moved, with their text and Magic Context state |
| `context copy`, `context sync` | copy or sync Magic Context stores only |
| `context wrapup`, `context recomp` | run Magic Context's own commands through a running OpenCode |
| `fork` | fork a session through a running OpenCode |
| `preflight`, `rehearse`, `run`, `rollback` | verified offline compaction of `opencode.db` and restore of a backup |
| `clean plan`, `clean run`, `clean rollback` | snapshot, clean and compact old or orphan session data online, and restore the snapshot offline |
| `patches status\|apply\|undo\|check\|inspect\|effect\|notify\|follow` | patch the installed Magic Context copy; `patches --help` for details |

A data home is the folder that holds the OpenCode and Magic Context stores; the
layout is in [Storage layout](docs/architecture.md#storage-layout). The default
data home is `$XDG_DATA_HOME`, else `~/.local/share` (`src/domain/model/Profile.ts`). Commands that write a store offline refuse
while OpenCode runs or a process holds the store open; `clean run` is the single
online exception and writes only under the store locks after snapshotting both
stores (`AGENTS.md` section 3 rule 17). `sessions`, `verify`, `preflight`,
`clean plan` and `context copy` are read-only and allowed while OpenCode runs.
The exact refusal rules are in `AGENTS.md` section 3.

### Cleaning old session data

`clean` removes sessions inactive for longer than a cutoff, deletes orphan
session rows, repairs structural inconsistencies, keeps project-scoped state,
snapshots every existing store before the first write and compacts each store
online. The usage lines (`src/infrastructure/adapters/inbound/cli/CleanCliAdapter.ts`):

```sh
opencode-session-manager clean plan   [--data <dataHome>] [--older-than 30d] [--repair all|none] [--no-vacuum] [--json]
opencode-session-manager clean run    [--data <dataHome>] [--older-than 30d] [--repair all|none] [--no-vacuum] [--json]
opencode-session-manager clean rollback <backupDir> [--data <dataHome>] [--json]
```

Defaults and flags (`src/domain/model/Cleanup.ts`):

| Flag | Default | Meaning |
|---|---|---|
| `--data <dataHome>` | `$XDG_DATA_HOME`, else `~/.local/share` | profile whose `opencode/opencode.db` and `cortexkit/magic-context/context.db` are cleaned |
| `--older-than <N>d` | `30d` | positive whole number of days; a session is expired when its newest `time_updated` is strictly less than `now - N days`; one exactly at the cutoff is kept |
| `--repair <all\|none>` | `all` | `all` also repairs structural mismatches; `none` only deletes (dangling memory sources are still nulled) |
| `--no-vacuum` | vacuum on | skip the online `VACUUM`, reported as `vacuum: skipped` |
| `--json` | off | print the report as snake_case JSON instead of text |

`clean plan` and `clean run` accept all five flags; `clean rollback` accepts
only `<backupDir>`, `--data` and `--json` and refuses the other flags as usage
errors (exit 2).

**`clean plan`** opens both stores read-only: no lock, no writes and no backup.
It reports expired sessions per generation (legacy `session`, `session_v2`,
overlap counted once), expired messages and parts, orphan and repairable rows
in both stores, stale Magic Context rows, project-path mismatches and memory
source references that would be cleared. A missing `context.db` is reported as
`context.db: not-installed`; a missing `opencode.db` is a failure (exit 1).

**`clean run`**:

1. Takes `<store>.session-manager.lock` through `StoreLockService` for all its
   stores or none, then checks free space.
2. Snapshots every existing store with `VACUUM INTO` into
   `<dataHome>/clean-backup-<timestamp>/` (`opencode.db`, and `context.db` when
   installed), switches each snapshot to WAL and checks its integrity before the
   first write. An existing backup folder is refused.
3. Cleans OpenCode in one `BEGIN IMMEDIATE` transaction: deletes dependent rows
   before session rows (`part`/`session_part`, other session-keyed rows,
   `message`/`session_message`, `blob_ref`), then the expired `session_v2` and
   legacy `session` rows together when an overlapping id's newest timestamp is
   expired; deletes orphan messages, parts, session-keyed rows and blob
   references, then unreferenced blobs. With `--repair all` it also sets
   `session_part.session_id` to its parent message's session and clears
   dangling `session_v2.parent_id`, `session_v2.fork_session_id` and legacy
   `session.parent_id`.
4. Cleans Magic Context (when installed) in one `BEGIN IMMEDIATE` transaction
   after the OpenCode transaction commits: deletes session-scoped rows in Magic
   Context's own `SESSION_SCOPED_TABLES` order, including `message_history_fts`
   rows through `message_fts_rowid_map` and the matching
   `schema_migrations_meta` keys. With `--repair all` it also deletes stale
   message-history, FTS and map rows and stale compartments with their dependent
   rows, repairs `session_projects.project_path` from Magic Context's project
   identity, and deletes `session_projects` rows of absent sessions. A dangling
   `memories.source_session_id` is set to `NULL` (also with `--repair none`)
   while every memory, embedding and verification stays. Project-scoped tables
   and rows (memories, project notes, primers, user memories, project state and
   the rest) are never deleted.
5. Checks postconditions inside each transaction before commit:
   `PRAGMA integrity_check` is `ok`, `PRAGMA foreign_key_check` has 0
   violations, no expired session or repaired orphan remains, preserved row
   counts are unchanged, every non-dangling memory is kept, and FTS rows match
   their map rows. Any mismatch rolls back that store's transaction and throws
   `CleanupVerificationError`; the report phase is `failed` when OpenCode fails
   and `partial` when Magic Context fails after OpenCode committed.
6. Unless `--no-vacuum`, compacts each store online after both commits: a fresh
   read-write connection with `PRAGMA busy_timeout = 5000`, WAL checkpoint,
   `VACUUM` outside any transaction, another checkpoint, before/after pages,
   freelist, bytes and integrity. A busy store is retried at most 3 attempts,
   1000 ms apart; after that `DatabaseBusyError` reports `vacuum.status =
   "blocked"`, the cleanup stays committed, the backup is kept and the command
   exits 1. Live files are never renamed.

Both store adapters refuse an unknown ordinary table or column
(`UnknownStoreSchemaError`) and a corrupt store before any write. A missing
`opencode.db` is refused; a missing `context.db` means only OpenCode is cleaned.
Backups are never deleted automatically. This online write path is the single
exception to the offline swap and read-only-source rules, stated as rule 17 in
`AGENTS.md` section 3 and described under [F13 Clean](docs/architecture.md#f13-clean).

**`clean rollback <backupDir>`** restores `opencode.db` (and `context.db` when
its snapshot exists or a live `context.db` exists) through the existing offline
rollback path: it refuses while OpenCode runs or a store is held, refuses
before restoring any store when a needed snapshot is missing, parks the stores
that were in place beside the snapshot and clears stale locks.

Output is the text lines of `cleanupLines` (`src/domain/model/Cleanup.ts`), or
with `--json` the snake_case report: `phase` (`plan`, `completed`, `partial`,
`failed`), `dry_run`, `options`, `now_ms`, `cutoff_ms`, `data_home`,
`opencode_db`, `context_db`, `opencode`, `context`, `opencode_result`,
`context_result`, `snapshot`, `backup_dir`, `vacuum`, `postconditions`, `ok`
and `error`. Exit codes: 0 done or plan ok, 1 failure, partial, blocked vacuum
or refusal, 2 usage error. `verify` reads an OpenCode store without the legacy
`message` table as zero v1 messages instead of failing with `no such table:
message`, so it can check a profile after cleanup.

### Environment variables

| Variable | Purpose | Default |
|---|---|---|
| `OPENCODE_DB_COMPACT_IMAGE` | image name recorded by compaction | `opencode` (`opencode.exe` on Windows) |
| `OPENCODE_DB_COMPACT_REHEARSAL_DIR` | folder for the rehearsal copy | `<temp>/opencode/compact-rehearsal` |
| `OPENCODE_SESSION_MANAGER_MAGIC_CONTEXT` | explicit Magic Context package folder | the copy in OpenCode's package cache |
| `OPENCODE_SESSION_MANAGER_OFFLINE` | non-empty: never ask npm for the newest Magic Context | unset |
| `OPENCODE_SESSION_MANAGER_NPM_REGISTRY` | registry for the browser's version header | `https://registry.npmjs.org` |
| `OPENCODE_SESSION_MANAGER_PATCHES_REGISTRY` | registry `patches follow` reads | `https://registry.npmjs.org` |
| `OPENCODE_SESSION_MANAGER_PATCHES_OPENCODE_BIN` | OpenCode binary the patch sandbox proves with | `~/.opencode/bin/opencode`, else `opencode` on PATH |
| `OPENCODE_SESSION_MANAGER_PATCHES_NOTIFY_BIN` | desktop-notification command | `notify-send`, `osascript` or PowerShell |
| `OPENCODE_SESSION_MANAGER_PATCHES_PROC` | process filesystem root for Linux service time | `/proc` |
| `OPENCODE_SESSION_MANAGER_PATCHES_TIMEOUT_MS` | each wait of `patches follow` | `120000` |
| `OPENCODE_SESSION_MANAGER_PATCHES_SETTLE_MS` | settle wait after the plugin is reported loaded | `5000` |
| `MAGIC_CONTEXT_LOG_PATH` | Magic Context log read by `patches effect` | `<TMPDIR>/opencode2/magic-context/magic-context.log` |
| `OPENCODE_BIN` | OpenCode binary for the live session-sync test | `opencode` on PATH |
| `OPENCODE_V2_EXECUTABLE` | real OpenCode 2 executable for the live tier | the installed one, else `opencode` on PATH |
| `OPENCODE_TEST_HOME` | isolated home for the live tier's OpenCode | a temporary folder |
| `OPENCODE_DISABLE_AUTOUPDATE` | set by the live tier so its OpenCode never updates | `true` in the test host |
| `OPENCODE_SERVER_PASSWORD` | password of the live tier's isolated server | a test value |
| `OPENCODE_SM_EVIDENCE` | folder for live reconnect and re-sync evidence | a temporary folder |
| `OPENCODE_SM_LIVE_FIXTURES` | folder holding the live tier's real stores | `$XDG_CACHE_HOME/opencode-session-manager/live`, filled by `bun run fixtures:live` |
| `OPENCODE_SM_LIVE_FORK_SESSION` | session the live fork test copies | the smallest session with 5–80 messages and an existing folder |
| `OPENCODE_SM_LIVE_REBUILD_SESSION` | session the live rebuild test runs on | unset: the test skips |
| `OPENCODE_SM_LIVE_RELOCATE_MAP` | `from=to` rules for the live relocate test | empty |
| `OPENCODE_SM_LIVE_RELOCATE_RENAME` | `folder=name` rules for the live relocate test | empty |
| `OPENCODE_SM_LIVE_HERDR_BIN` | `herdr` executable for the live pane test | `herdr` on PATH |

The readers are `src/main/cli-container.ts`, `src/main/cli/patches-paths.ts` and
the named test files; the full test-variable list is in `AGENTS.md` section 6.

## Test

```sh
bun run test
```

This runs all four tiers in order: `test:unit`, `test:component`, `test:e2e` and
`test:live` (`package.json`). The suites live in `tests/unit`, `tests/component`,
`tests/e2e` and `tests/live`; the shared support code is in `tests/support`.

Run a single tier or the other gates:

```sh
bun run test:unit
bun run test:component
bun run test:e2e
bun run test:live
bun run typecheck
bun run coverage
bun run lint:diagrams
```

The unit and e2e tiers are gated at 100 % line and function coverage per source
file (`bunfig.coverage.toml`, `bunfig.coverage.e2e-*.toml`). The live tier starts
the real `opencode`, the built bundles and the installers; tests whose external
precondition is missing skip with the reason printed in the test name
(`tests/support/platform.ts`).

## Repository layout

```
src/domain/          models, pure rules, errors, tool definition, ports
src/application/     use cases and services over the ports
src/infrastructure/  inbound and outbound adapters, including the host types
src/main/            composition roots, plugin entries, CLI entries
tests/               unit, component, e2e and live suites, with support
scripts/             build, installers, watch, coverage, docs lint, schema dumps
docs/                architecture and decisions; frozen reference evidence
systemd/, launchd/   watch units for Linux and macOS
```

The architecture, its product tree, ports and adapters are in
[`docs/architecture.md`](docs/architecture.md). The reasons behind the
structural choices are in [`docs/decisions.md`](docs/decisions.md). The
per-file source map, host behaviour and test-safety rules are in `AGENTS.md`.

## License

MIT © mavasbel. See [`LICENSE`](LICENSE).
