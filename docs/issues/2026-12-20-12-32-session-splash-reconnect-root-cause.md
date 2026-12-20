# Session splash after reconnect: root cause

## Outcome

OpenCode 2.5.1 sends a session screen to the splash (`OpenCode`) screen when a
reconnect re-sync rejects or leaves the session unloaded. The plugin's F11
retry loop gave up after six attempts over `RESYNC_BACKOFF` (500 + 1000 + 2000
+ 4000 + 8000 = 15,500 ms). A host sleep produced a 22 s window of HTTP 503
answers on the exact-session GET, longer than that retry budget, so the
unchanged plugin rethrew and the host navigated home.

## Evidence

| Evidence | Command | Observed |
|---|---|---|
| Exact-session 503s | Python scan of `~/.local/share/opencode/log/opencode.log` for `Sent HTTP response` and `http.url=/api/session/{sessionID}` with status 503 on 2026-12-20 | 26 lines at 03:15:40.790Z–03:15:42.981Z; 23 belong to 19 sessions listed by Herdr |
| No exact-session 404 for those sessions | same scan filtered to those 19 ids and status != 200 | only 503, no 404 for the exact-session URL |
| Sleep and wake | `pmset -g log` filtered to 2026-12-20 03:15–03:29 | sleep at 03:15:43; wake at 03:29:07 |
| Server restart | opencode log `run` identifiers and server start line | old run last active before sleep; new server start 03:29:16.591Z; first stream 200 at 03:29:29 |
| Retry window (before fix) | `grep -n 'RESYNC_BACKOFF' src/domain/model/ResyncRetry.ts` and `sed -n '1,140p' src/application/RetryResyncUseCase.ts` | six attempts, waits 500+1000+2000+4000+8000 = 15,500 ms, then rethrow |
| Host home path | OpenCode v2.5.1 `packages/tui/src/routes/session/index.tsx:380-409` | sync rejection is caught and the session route navigates home |

## Fix

`src/domain/model/ResyncRetry.ts` adds `RESYNC_RETRY_INTERVAL = 10000` beside
`RESYNC_BACKOFF`. `src/application/RetryResyncUseCase.ts` awaits
`RESYNC_BACKOFF[attempt]` for the first five waits and
`RESYNC_RETRY_INTERVAL` from attempt five on, with no attempt cap. The loop
ends on success, on a loaded session after a transient failure, on a route
change (rethrows) or on a non-transient error (rethrows at once).

`tests/support/fault-proxy.ts` adds `fail-window` (503 to every target-session
GET for `FAIL_WINDOW_MS`, default 22000 ms, measured from the first target GET
in that mode, then forwards). `tests/live/tui-resync-retry.test.ts` adds LR5,
which drives the real OpenCode 2.5.1 TUI through that 22 s 503 window.
