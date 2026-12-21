# Decisions

Each row is one decision that still governs the code. The date is the commit's
author date; the SHA identifies the commit that made the decision. Decisions
that were later reversed are not listed.

| Date | Decision | Commit |
|---|---|---|
| 2026-09-26 | Structure the code in strict hexagonal layers — domain, application, infrastructure, main — with unit, component, e2e and live test tiers. | `e117061a0f2572cc81a63af400654091768484db` |
| 2026-10-07 | Merge `opencode-session-id` and `opencode-sessions-transfer` into one plugin and one program, keeping the `session-id` tool's name and surface unchanged. | `a2afbb7a00729e0b99cc3daae530795ba2293eab` |
| 2026-10-07 | Merge `opencode-db-manager` (compaction) into the same repository. | `a333df5fe535bbc1c2648d1c90bba059286a8f5f` |
| 2026-10-07 | Run the merged tool on Bun, not Node. | `4cf56a3e237cfc20b4cb50b20d22c62f45a2f264` |
| 2026-10-07 | Keep the merged predecessors' MIT licence for the combined repository. | `a2afbb7a00729e0b99cc3daae530795ba2293eab` |
| 2026-10-08 | Sync whole sessions with their Magic Context state, and remove the separate `migrate` command. | `6f5323def52d6c1529a8c34712e19440301771a2` |
| 2026-10-08 | Read and write every store through `drizzle-orm` over one SQLite engine; keep no SQL text elsewhere in `src`. | `7d80c12ccbafd6360cf7086196de087c4d2ec15f` |
| 2026-10-11 | Allow one writer per store through a lock file, refuse with `--strict` when Magic Context is busy, and guard rollback only for the stores OpenCode itself uses. | `2c4f78414a8d974d89dec9f726f257ebbe47ce7b` |
| 2026-10-12 | Fork only through the running OpenCode server, never by writing a database. | `e10276ae70696beaa9d15b6af482831c49e7353c` |
| 2026-10-14 | Drop the OpenCode 1 plugin lane; the program still reads and copies the OpenCode 1 rows an OpenCode 2 store keeps. | `9335b891f36e8a77a31ebf5e66e685cd19dbb94c` |
| 2026-10-14 | Draw the transfer folder browser as a plugin dialog with its own modal key layer, because the host's select dialog exposes no keys to a plugin. | `2a4b188c67c3f033e9baa18ded2a0dee1207c7b4` |
| 2026-10-19 | Repair a session's location only when an explicit mapping proves the target; never guess a folder. | `166e9de118c27e236b4e2d857bb0d73549d1da7a` |
| 2026-11-16 | Compare versions with one semver 2.0.0 ordering, with a pre-release below its release. | `3af5e1f7724c3b47556092c495ea53d060fa63a9` |
| 2026-11-16 | Merge `opencode-magic-context-patches` as the `patches` command group; write only on a recorded checksum and adopt a new release only after an isolated sandbox proof. | `646ce6625de45e320a2444c023c201560225f5ed` |
| 2026-11-16 | Support macOS as the third full platform, with its adapters loaded only on macOS. | `73dcc9290d9fbd59825141491e069be65198e6be` |
| 2026-11-17 | Run the patch watch on Linux through systemd user units and on macOS through a launchd agent; refuse it on Windows. | `dfae5c84416e7bfb7846d256cfc1cb4126f291f0` |
| 2026-11-17 | Restore the open session when a reconnect re-sync sends the TUI home, by verifying it and navigating back with a bounded backoff. | `fd94929fc294f871ce52462f45ff52e07aaeffae` |
| 2026-11-18 | Retry the routed reconnect re-sync on a transient error or HTTP 503 instead of letting the TUI show an error. | `076882ccbd1ca938c633181e263c87fc476d56d5` |
| 2026-11-19 | Have `patches follow` publish the plugin entry to `opencode.jsonc` and, when it exists, `tui.jsonc`, and roll both back together. | `098498d3af77ecf411b9c30eb082d875e39fc7e3` |
| 2026-12-20 | Keep the reconnect re-sync retrying after the five backoff waits at a steady 10 s interval with no attempt cap; stop on success, a loaded session, a route change or a non-transient error. Rejected: a host fork, a fixed longer attempt cap and a 60 s total cap. | `fix-session-reconnect-retry` |
| 2026-12-21 | Clean old, orphan and inconsistent session data online, one `BEGIN IMMEDIATE` transaction per store, snapshotting every existing store first with `VACUUM INTO` into `<dataHome>/clean-backup-<timestamp>/`, restoring paired snapshots with offline `clean rollback`, and compacting online with bounded busy retry; explicit exception to the offline swap and read-only-source wording. Rejected: offline destructive rename/swap for cleanup. | `feat-db-cleanup` |
