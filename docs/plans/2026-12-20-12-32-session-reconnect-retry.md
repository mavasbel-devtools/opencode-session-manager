# Delivery plan: keep the open session through long reconnect outages

![2026-12-20-12-32-session-reconnect-retry](2026-12-20-12-32-session-reconnect-retry.drawio.svg)

## Header
| Field | Value |
|---|---|
| Objective | Stop the OpenCode TUI from returning to the splash screen after a reconnect outage that outlasts the six-attempt re-sync window. The open session stays on screen until the server answers again or the session is proven gone. |
| Repository | `https://github.com/mavasbel-devtools/opencode-session-manager` at `/Users/mavasbel/Dev/repos/devtools/opencode-session-manager` (`{repo}`) |
| Base commit | `6b4d7d82ef3f2926d31191be4dd3720bda54cf4c` (`main` = `origin/main`, 2026-12-20 12:32) |
| Worktree and branch | `{repo}/worktrees/fix-session-reconnect-retry` on `fix-session-reconnect-retry`, created off the base commit |
| Session record | `/Users/mavasbel/Dev/docs/sessions/ses_e1d98da34ffeuTvX4mEcQYh0R7.md` |
| Plan file | `/Users/mavasbel/.opencode/plan/2026-12-20-12-32-session-reconnect-retry.md` (`{plan}`) |
| Approved copy | `{repo}/docs/plans/2026-12-20-12-32-session-reconnect-retry.md` and `.sha256`; copied byte for byte after approval and checked equal to `{plan}` |
| Approval sidecar | `/Users/mavasbel/.opencode/plan/2026-12-20-12-32-session-reconnect-retry.md.sha256`; the digest value never appears in this plan |
| Scratch root | `/private/var/folders/_m/jyv5nmsn4y305mjjcm_4fq240000gn/T/opencode/ses_e1d98da34ffeuTvX4mEcQYh0R7/2026-12-20-12-32-session-reconnect-retry` (`{scratch}`); evidence logs under `{scratch}/evidence`, per-step write space under `{scratch}/steps/` named by step number |
| Host OpenCode | `/opt/homebrew/bin/opencode`, version `2.5.1` (the version whose code and log caused the 2026-12-20 incident) |
| Authority for unchanged behaviour | `{repo}/AGENTS.md` section on reconnect restore and re-sync retry; `{repo}/docs/architecture.md`; `{repo}/docs/decisions.md` |

## Why

### Production evidence (known, 2026-12-20)
- While this Mac slept from 03:15:43Z to 03:29:07Z the OpenCode server process restarted. The new server process logged its start at 03:29:16.591Z.
- Before sleep, every live TUI session's exact-session `GET /api/session/{sessionID}` received HTTP 503: 26 such 503 responses at 03:15:40.790Z–03:15:42.981Z; 23 of them belong to the 19 sessions still listed by Herdr. `ses_e1d98da34ffeuTvX4mEcQYh0R7` is among them.
- After wake the first successful event stream opened at 03:29:29. The server was ready 22.0 s after the 03:29:07 wake, and the whole outage was longer than a minute.
- The plugin's retry policy (`src/domain/model/ResyncRetry.ts:RESYNC_BACKOFF` = 500, 1000, 2000, 4000, 8000 ms; six attempts; no wait after the sixth) can therefore wait at most 15.5 s of awake time. Any outage whose remaining wait exceeds 15.5 s is classified transient, rejected, and the host session route (`packages/tui/src/routes/session/index.tsx:397-409` in OpenCode v2.5.1) catches the rejection and navigates home.
- The same session route also navigates home when `sync` resolves but `data.session.get(id)` is undefined. A successful sync normally loads the session, so this plan keeps that host branch untouched and verifies the plugin returns only after the session is loaded.

### The defect in the plugin (known)
- `src/application/RetryResyncUseCase.ts` treats exhaustion of the fixed six-attempt budget as a terminal failure and rethrows the last transient error.
- The retry is event-driven in every other respect: route changes, missing sessions, non-transient errors and an already loaded session after a failure all end it. Only the attempt cap is time-based and too short for sleep, server restart or a slow database reopen.
- The host already keeps the route on the session while `sync` is pending; the session route awaits `sync`. A plugin `sync` that keeps waiting therefore keeps the session screen open without a host change.

### Root cause proved by the red test
The defect is proven when a real TUI, pointed at the real OpenCode 2.5.1 server through the fault proxy with the session `GET` failing 503 for 22 s, is sent home by the current plugin after 15.5 s, and stays on its session after this plan's change. The red test is Step 3; the green test is Step 7.

## What

### Deliverables
1. **Unbounded time, bounded frequency.** After the first five waits (500, 1000, 2000, 4000, 8000 ms), an eligible transient failure waits 10,000 ms between attempts with no attempt cap. The loop ends only when one of these holds:
   - an attempt succeeds (then the host's own `data.session.get` check decides, as today);
   - after a failed attempt the session is already loaded (`isLoaded` true), so the host's post-sync check has data and no further sync is needed;
   - the route no longer names the session (then the last error is rethrown and the loop stops);
   - the error is not eligible (SessionNotFound, 404 and every other non-transient error are rethrown immediately, as today).
2. **Changed behaviour tests** in the existing four tiers: unit, component, e2e and live. Existing scenario `UC-RR6N` ("six attempts then rethrow") becomes "transient failures keep the session open past six attempts"; new scenarios cover a route change after more than six attempts and an already loaded session after a transient failure.
3. **A long-outage live scenario** using a new fault-proxy mode that returns 503 for a configured window and then passes. It runs on OpenCode 2.5.1 and is first run red against unchanged source.
4. **Updated project records:** `AGENTS.md` re-sync retry contract, `docs/architecture.md` RetryResync row, `docs/decisions.md` new decision entry, and one issue record with the production evidence and root cause.
5. **Verified release:** one commit on `fix-session-reconnect-retry`, whole gate green, merged by fast-forward into `main`, pushed, and the V2 plugin installed from the merged tree and validated byte-identical.

### Non-goals
1. No host change to OpenCode; no fork, patch, or binary replacement. The fix is a TUI plugin wrapper.
2. No change to `RESYNC_BACKOFF` values for the first five waits, no change to error classification rules, no change to `ServerConnected` reconnect-restore behaviour, and no change to any other feature.
3. No attempt to recover a session the server reports as missing (`SessionNotFoundError`, 404). Those still send the user home immediately.
4. No mutation runner is added. The repository's Definition of Done (`AGENTS.md` section 10) defines no mutation gate and `package.json` has no mutation script or dependency (verified 2026-12-20); introducing that tooling is a separate change.
5. Restarting running TUIs is the owner's action. The plan installs the plugin and reports that every running TUI keeps its old module until restarted; it never kills a process.

## Architecture and scenarios

The repository's existing architecture document remains the tree: the change touches one domain policy and its existing application use case, with no new node, port, adapter or external dependency. The host contract remains the structural `V2TuiContext` (`src/infrastructure/host/V2TuiContext.ts`) whose `data.session.sync` and `data.session.get` the adapter already wraps; no adapter change is required.

![2026-12-20-12-32-session-reconnect-retry-architecture-flow](2026-12-20-12-32-session-reconnect-retry-architecture-flow.drawio.svg)

| Scenario | Tier | Positive case | Negative case |
|---|---|---|---|
| UC-RR1 transient then success | unit, component, live | a 503 on the first attempt is retried; the next success resolves; route stays on the session | — |
| UC-RR2 transient outage longer than 15.5 s | unit, component, e2e, live | 503 for 22 s: attempts at 0.5, 1, 2, 4, 8, then every 10 s; the first success after the window resolves and the real TUI title stays `OC | {session title}` | — |
| UC-RR3N session missing | unit, component, live | — | `SessionNotFoundError` is rethrown on the first attempt; no timer is awaited; route home unchanged |
| UC-RR4N HTTP 404 | unit, component, live | — | 404 is rethrown immediately; no retry |
| UC-RR5N route changes during a wait | unit, component, e2e | — | the route names another session or home while waiting: the wait ends and the last error is rethrown; no further attempt |
| UC-RR6N transient failures do not exhaust a budget | unit, component, e2e | after 6, 10 and 20 transient failures the call is still pending while the route names the session; it resolves when an attempt succeeds | — |
| UC-RR12 route change after more than six attempts | unit, component | — | after the 7th failed attempt the route moves away; the loop rethrows and performs no 8th attempt |
| UC-RR13 session loaded after a failed attempt | unit, component, e2e | the first attempt fails transient, `isLoaded` is true when the failure returns: the call resolves without another timer or attempt | — |
| UC-RR7N error outside the retry policy | unit, component | — | a non-transient error (for example 500 with no transport classification) is rethrown after its first attempt |
| KEY-PARITY docs and code agree on the retry rule | unit/architecture, lint:diagrams | `AGENTS.md`, `docs/architecture.md`, `docs/decisions.md` and this plan state the same first-five waits and 10 s steady wait | `bun run lint:diagrams` exits non-zero when a documented source path or script is stale |

## Selected artifacts and requirements

| Trigger evidence | Template source | Completed artifact | Requirement or scenario authority | Applicable control |
|---|---|---|---|---|
| Code change in a domain policy and an application use case | `/Users/mavasbel/.config/opencode/skills/workflow-foundation/assets/templates/` | existing architecture tree plus the two source files below | `{repo}/docs/architecture.md`; `{repo}/AGENTS.md` section 5 | hexagonal boundaries, no new ports |
| Changed behaviour with a long outage | `workflow-quality` templates | unit, component, e2e and live test files below | scenario table above | four tiers, negative per tier, 100 % coverage |
| Live reproduction needs a timed 503 window | `workflow-quality` live scenario guidance | `tests/support/fault-proxy.ts` mode plus `tests/live/tui-resync-retry.test.ts` LR5 | UC-RR2 | real OpenCode 2.5.1, real TUI in a pseudo-terminal |
| Plan and approval | `/Users/mavasbel/.config/opencode/skills/workflow-planning/assets/templates/plans/delivery-plan.md` | this plan and its sidecar | Steps 1 and 8 | review round, digest, baseline and final gate |
| Durable decision and incident record | `workflow-decisions` and `workflow-knowledge` templates | `{repo}/docs/decisions.md`; `{repo}/docs/issues/2026-12-20-12-32-session-splash-reconnect-root-cause.md` | production evidence above | decisions and reference records |

### Files in scope
| File (absolute under `{worktree}`) | Change |
|---|---|
| `src/domain/model/ResyncRetry.ts` | add `RESYNC_RETRY_INTERVAL = 10_000`; keep `RESYNC_BACKOFF` and `classifyResyncError`; rewrite the policy comment from a six-attempt budget to the event-driven stop conditions |
| `src/application/RetryResyncUseCase.ts` | replace the counted loop with the stop-condition loop; keep the port and constructor unchanged |
| `tests/unit/domain/resync-retry.test.ts` | interval constant and classification edge cases |
| `tests/unit/application/retry-resync.test.ts` | UC-RR1, RR2, RR3N, RR4N, RR5N, RR6N, RR7N, RR12, RR13 |
| `tests/component/reconnect/resync-retry.test.ts` | wired plugin scenarios for the same actions; route still on the session |
| `tests/e2e/reconnect/resync-retry.test.ts` | in-process real composition-root scenarios; update old exhaustion expectation; UC-RR2, RR6N |
| `tests/support/fault-proxy.ts` | `fail-window` mode: target-session GET answers 503 from the first request until `FAIL_WINDOW_MS` elapsed, then passes; all other paths pass; log entries name the mode |
| `tests/live/tui-resync-retry.test.ts` | restore/re-sync suite on OpenCode 2.5.1; update version comments from 2.3.0 to 2.5.1; new LR5 long-outage scenario through `fail-window` |
| `AGENTS.md` | re-sync retry paragraph: event-driven stop conditions, first five waits, 10 s steady wait, no attempt cap |
| `docs/architecture.md` | RetryResync row and F11 description agree with the code |
| `docs/decisions.md` | decision entry dated 2026-12-20 with alternatives rejected (host fork, 60 s fixed cap, six-attempt cap) |
| `docs/issues/2026-12-20-12-32-session-splash-reconnect-root-cause.md` | production log evidence, root cause, red test proof, green proof |
| `docs/plans/2026-12-20-12-32-session-reconnect-retry.md` and `.sha256` | approved plan copy and digest |

### Files and behaviour kept unchanged
`src/domain/ports/inbound/RetryResyncPort.ts`, `src/domain/model/ResyncRetry.ts` backoff values and classifier, `src/infrastructure/adapters/inbound/tui/ResyncRetryV2Adapter.ts`, `src/infrastructure/adapters/outbound/tui/V2ResyncRouteAdapter.ts`, `src/infrastructure/host/V2TuiContext.ts`, the reconnect-restore use case and its tests, `package.json`, `bun.lock`, all other `src` files, all other tests, and every installed copy under `/Users/mavasbel/.config/opencode/plugins/session-manager/` until Step 9.

## Root-cause evidence record

| Evidence | Command | Observed |
|---|---|---|
| Exact-session 503s | Python scan of `/Users/mavasbel/.local/share/opencode/log/opencode.log` for `Sent HTTP response` and `http.url=/api/session/{sessionID}` with status 503 on 2026-12-20 | 26 lines at 03:15:40.790Z–03:15:42.981Z; 23 belong to 19 sessions listed by Herdr |
| No exact-session 404 for those sessions | same scan filtered to those 19 ids and status != 200 | only 503, no 404 for the exact-session URL |
| Sleep and wake | `pmset -g log` filtered to 2026-12-20 03:15–03:29 | sleep at 03:15:43; wake at 03:29:07 (recorded in this session) |
| Server restart | opencode log `run` identifiers and server start line | old run last active before sleep; new server start 03:29:16.591Z; first stream 200 at 03:29:29 |
| Retry window | `grep -n 'RESYNC_BACKOFF' {repo}/src/domain/model/ResyncRetry.ts` and `sed -n '1,140p' {repo}/src/application/RetryResyncUseCase.ts` | six attempts, waits 500+1000+2000+4000+8000 = 15,500 ms, then rethrow |
| Host home path | OpenCode v2.5.1 `packages/tui/src/routes/session/index.tsx:380-409` | sync rejection is caught and the session route navigates home |

## Step contracts

| Step | Outcome | Depends on | Executor | Progress number |
|---|---|---|---|---|
| Step 1 approval | Plan reviewed, digest bound, owner approval recorded | none | main | 0/10 |
| Step 2 worktree and baseline | isolated worktree, dependencies, baseline gate output recorded | Step 1 | main | baseline rows recorded/records run |
| Step 3 red live reproduction | LR5 fails on OpenCode 2.5.1 with the session sent home after 15.5 s | Step 2 | builder subagent | 0/1 red scenario |
| Step 4 policy and unit tests | event-driven retry loop; unit scenarios green; 100 % unit coverage | Step 3 | builder subagent | 0/2 changed files |
| Step 5 component tests and docs | component scenarios green; project records updated | Step 4 | builder subagent | 0/2 deliverables |
| Step 6 e2e tier last | e2e scenarios green; e2e coverage 100 % | Step 5 | builder subagent | 0/1 e2e tier |
| Step 7 live suite on 2.5.1 | LR1–LR5 green twice in a row; LR5 green with a real 22 s 503 window | Step 6 | builder subagent | 2/2 consecutive runs |
| Step 8 final gate and commit | whole gate green; approved plan copied; one commit on the branch | Step 7 | main | rows green/total |
| Step 9 integration and install | merge or PR per owner; after merge push, install, byte-identical validation | Step 8 | main | 0/1 branch integrated |
| Step 10 residue and close | residue 0; worktree removed after merge; session record final | Step 9 | main | 10/10 |

### Step 1 approval
| Contract field | Completed value |
|---|---|
| Outcome | Review round closed; digest sidecar written; owner approval recorded in the session record |
| Inputs | This plan, its two diagrams, `plannotator` and draw.io CLI |
| Writable scope | `{plan}`, `{plan}.sha256`, `/Users/mavasbel/.opencode/plan/reviews/`, the new session record section |
| Untouched scope | `{repo}`; all installed plugins; all running processes |
| Commands | `plannotator annotate {plan} --gate --json --require-approval --result-file /Users/mavasbel/.opencode/plan/reviews/session-reconnect-retry-plan.json`; after approval `shasum -a 256 {plan} > {plan}.sha256`; `shasum -a 256 -c {plan}.sha256` |
| Expected binary gates | closing decision `approved`, high and medium findings 0; `shasum -a 256 -c` prints `{plan}: OK`; diagram gate green for both diagrams |
| Problems | annotated → fix findings and re-round, maximum 3 rounds while high and medium findings fall; dismissed → stop for the owner |
| Escalation | owner with the annotated findings and the current round's finding counts |
| Failure | no file in the repository is touched; the plan stays unapproved |
| Returns | approval record path, review result path, sidecar path and digest printed in the session record |
| Progress number | 0/10 → 1/10 |

### Step 2 worktree and baseline
| Contract field | Completed value |
|---|---|
| Outcome | `{worktree}` on branch `fix-session-reconnect-retry` at the base commit with dependencies installed; baseline logs saved; repository state recorded before any source change |
| Inputs | Step 1 green; base commit `6b4d7d82ef3f2926d31191be4dd3720bda54cf4c`; `bun` and `git` present |
| Writable scope | `{worktree}`; `{scratch}` |
| Untouched scope | `{repo}` main checkout; installed plugins; running processes; GitHub |
| Commands | `git -C {repo} fetch origin`; `git -C {repo} worktree add --no-track -b fix-session-reconnect-retry {worktree} 6b4d7d82ef3f2926d31191be4dd3720bda54cf4c`; `cd {worktree} && bun install --frozen-lockfile`; record `bun --version`, `node --version`, `opencode --version`; run each baseline row below and save `{scratch}/evidence/`{scratch}/evidence/baseline-{row}.log where {row} is one of typecheck, unit, component, e2e, coverage-unit, coverage-e2e, build, docs, live` |
| Baseline rows | `bun run typecheck`; `bun run test:unit`; `bun run test:component`; `bun run test:e2e`; `bun run coverage:unit`; `bun run coverage:e2e`; `bun run build`; `bun run lint:diagrams`; `bun test --max-concurrency=1 --timeout=900000 tests/live/tui-resync-retry.test.ts tests/live/tui-reconnect-restore.test.ts` |
| Expected binary gates | `git -C {worktree} rev-parse HEAD` equals the base commit; `git status --porcelain` empty after install; `opencode --version` prints `2.5.1`; every baseline row's exit code and failure names (if any) are written to the evidence file; no failure appears that is not reproduced in a second run or named in the baseline record |
| Problems | dependency install fails → report blocked, never guess; a live row needs network or the host OpenCode → if unavailable, the row is blocked and the final live proof is blocked; pre-existing red row → record as baseline, never silently fix |
| Escalation | owner with the failing command, exit code and log path; if the failure is a pre-existing 2.5.1 test mismatch, the planner decides whether the fix belongs in this plan |
| Failure | remove the worktree only if it was created and has no changes; report the blocked row |
| Returns | worktree path, branch, installed versions, base SHA, baseline log directory and the list of any pre-existing failures |
| Progress number | baseline rows recorded/records run |

### Step 3 red live reproduction
| Contract field | Completed value |
|---|---|
| Outcome | LR5 tests the long outage before the source fix: with the fault proxy returning 503 to the session GET for 22 s, the unchanged plugin's six-attempt window expires and the real TUI leaves the session for the splash screen |
| Inputs | Step 2 green; working baseline of the live suite and fault proxy |
| Writable scope | `{worktree}/tests/support/fault-proxy.ts`, `{worktree}/tests/live/tui-resync-retry.test.ts`, `{scratch}/steps/3/` |
| Untouched scope | all `src` files; `dist/` except a rebuild from unchanged source; other tests; docs |
| Commands | add `fail-window` mode and environment `FAIL_WINDOW_MS` to `tests/support/fault-proxy.ts`; add LR5 to `tests/live/tui-resync-retry.test.ts`; `cd {worktree} && bun run build`; `TMPDIR={scratch}/steps/3/tmp bun test --timeout=900000 tests/live/tui-resync-retry.test.ts -t LR5` saved to `{scratch}/evidence/red-lr5.log` |
| Expected binary gates | the LR5 test exits non-zero; the log contains the target-session 503 responses during the 22 s window, the title `OpenCode` (host splash) after the 15.5 s window, and the assertion message naming the session title that was expected; no other live test was changed to make it fail |
| Problems | the test passes because the TUI never loaded the session or the proxy failed a different path → fix the test fixture, not a source file; OpenCode version differs → stop and report; the host uses a different title before mount → read the host output and anchor the assertion at the post-mount sample, not the initial render |
| Escalation | planner with the red log, proxy request log and host version; no source fix starts until LR5 is red for the exact exhaustion path |
| Failure | revert only the test fixture change if it cannot reproduce; record the blocked proof |
| Returns | red log path, proxy request count and timestamps, LR5 test name, changed test paths |
| Progress number | 0/1 → 1/1 red scenario |

### Step 4 policy and unit tests
| Contract field | Completed value |
|---|---|
| Outcome | The retry loop ends only by success, loaded session, route change or ineligible error; the unit tier covers every branch and interval |
| Inputs | Step 3 red log; `{repo}/AGENTS.md` section on re-sync retry; `src/application/RetryResyncUseCase.ts` current loop |
| Writable scope | `{worktree}/src/domain/model/ResyncRetry.ts`, `{worktree}/src/application/RetryResyncUseCase.ts`, `{worktree}/tests/unit/domain/resync-retry.test.ts`, `{worktree}/tests/unit/application/retry-resync.test.ts`, `{scratch}/steps/4/` |
| Untouched scope | `RetryResyncPort.ts`, adapter files, component/e2e/live tests, docs, package files |
| Content | `RESYNC_RETRY_INTERVAL = 10_000` beside `RESYNC_BACKOFF`; the use case awaits `RESYNC_BACKOFF[attempt]` for attempts 0–4 and `RESYNC_RETRY_INTERVAL` from attempt 5 on; before waiting it checks route equality, transient classification and `isLoaded` after the failure; after each wait it checks route equality and rethrows the last error if the route moved; a non-transient error and an error outside the eligible session are rethrown at once. Unit tests use a fake timer and fake route port and cover: success at attempt 1; success after 22 s of simulated waits; route change before and after a wait; loaded session after failure; missing and 404 first attempt; non-transient first attempt; 19 failed attempts still pending and a later success; no timer awaited for ineligible errors. |
| Commands | `cd {worktree} && bun run typecheck`; `bun test tests/unit/domain/resync-retry.test.ts tests/unit/application/retry-resync.test.ts tests/unit/infrastructure/resync-retry-adapter.test.ts`; `bun run coverage:unit`; `bun run build` |
| Expected binary gates | typecheck exit 0; the three unit files pass with 0 failures; coverage report shows 100.00 lines and functions for `src/domain/model/ResyncRetry.ts` and `src/application/RetryResyncUseCase.ts`; `bun run build` exit 0; `git status --porcelain` lists only the four writable source and test files |
| Problems | a branch is unreachable because the check order changed → fix the code shape, never add a coverage-ignore comment; a test needs I/O to express route state → keep it at the port boundary, do not call the real host; the build changes tracked files → stop |
| Escalation | planner with the failing test name, coverage table and the changed branch; if the design needs a new stop condition, return to the planner |
| Failure | `git checkout -- src/domain/model/ResyncRetry.ts src/application/RetryResyncUseCase.ts tests/unit/domain/resync-retry.test.ts tests/unit/application/retry-resync.test.ts`; the red test remains |
| Returns | changed paths, test count, unit coverage table lines for both source files, build exit code |
| Progress number | 0/2 → 2/2 changed files |

### Step 5 component tests and docs
| Contract field | Completed value |
|---|---|
| Outcome | The wired plugin, not just the use case, keeps its route on the session for a long transient outage and for every stop condition; the project records state the same rule as the code |
| Inputs | Step 4 green; current component world and docs |
| Writable scope | `{worktree}/tests/component/reconnect/resync-retry.test.ts`, `{worktree}/AGENTS.md`, `{worktree}/docs/architecture.md`, `{worktree}/docs/decisions.md`, `{worktree}/docs/issues/2026-12-20-12-32-session-splash-reconnect-root-cause.md`, `{scratch}/steps/5/` |
| Untouched scope | all other component tests; `docs/reference`; README unless a documented script name changes (it does not); package files |
| Content | component scenarios UC-RR1, RR2, RR6N, RR12, RR13 and the existing negatives; assert `context.route` remains the session, no `navigate({type:'home'})`, and the next successful `sync` leaves it there. Update `AGENTS.md` reconnect paragraph with the first five waits and 10 s steady wait, no attempt cap, and the four stop conditions. Match `docs/architecture.md` RetryResync row. Add a `docs/decisions.md` entry dated 2026-12-20 stating the event-driven choice and rejecting a host fork, a fixed longer attempt cap and a 60 s total cap. Write the issue record with the production commands and observed log times from "Root-cause evidence record", the red LR5 evidence path and the root-cause statement. |
| Commands | `cd {worktree} && bun test tests/component/reconnect/resync-retry.test.ts`; `bun run typecheck`; `bun run lint:diagrams` |
| Expected binary gates | component file exits 0 with the new scenarios listed by name; typecheck exit 0; `bun run lint:diagrams` exit 0 and the issue record plus updated docs contain every named source path and every `bun run` script exists; no doc contains a personal name or a token |
| Problems | doc lint flags a path or script → correct the document to the source path; component scenario needs a new host capability → stop, it is a design change; docs state a number not in code → correct the doc or the test |
| Escalation | planner with the failing doc lint line or component test name |
| Failure | revert this step's files by name; Step 4 remains green |
| Returns | changed paths, component test names and count, doc lint exit code, issue record path |
| Progress number | 0/2 → 2/2 deliverables |

### Step 6 e2e tier last
| Contract field | Completed value |
|---|---|
| Outcome | Every in-process scenario runs through the real composition root with the new policy; the old six-attempt expectation is replaced and e2e coverage remains 100 % |
| Inputs | Step 5 green |
| Writable scope | `{worktree}/tests/e2e/reconnect/resync-retry.test.ts`, `{scratch}/steps/6/` |
| Untouched scope | all other e2e tests; source files; docs |
| Content | update the old exhaustion case to UC-RR6N (still pending at attempt 20 while route names the session; resolves on success); add UC-RR2 long waits and UC-RR13 loaded-after-failure; keep the 404, missing, route-change and non-transient negatives; no source change is allowed in this step |
| Commands | `cd {worktree} && bun run test:e2e`; `bun run coverage:e2e` |
| Expected binary gates | e2e exit 0, 0 failures; coverage:e2e exit 0, 100.00 lines and functions for every file in the e2e scope, including both changed source files; changed paths are only the e2e test file |
| Problems | coverage drops because a new branch is not loaded by e2e → add the missing scenario at the composition-root tier or report blocked, never waive; a failure only in e2e means the adapter wiring differs from unit → back to Step 4 with evidence |
| Escalation | planner with the e2e failure and coverage table |
| Failure | revert only the e2e test file; the previous tier stays green |
| Returns | e2e count, coverage table path, changed path list |
| Progress number | 0/1 → 1/1 e2e tier |

### Step 7 live suite on OpenCode 2.5.1
| Contract field | Completed value |
|---|---|
| Outcome | The real TUI on OpenCode 2.5.1 keeps the open session through a 22 s target-session 503 window, and every existing live reconnect/resync scenario remains green |
| Inputs | Step 6 green; Step 3's `fail-window` mode and LR5; installed `opencode` 2.5.1; working fault proxy port |
| Writable scope | `{worktree}/tests/live/tui-resync-retry.test.ts` (only assertions/comments needed for 2.5.1), `{worktree}/tests/support/fault-proxy.ts` (only fixes to `fail-window`), `{scratch}/steps/7/`, `{scratch}/evidence/` |
| Untouched scope | `src`; component/unit/e2e tests; docs; live config; user's OpenCode profile and stores; running TUI processes |
| Commands | `cd {worktree} && bun run build`; twice consecutively: `TMPDIR={scratch}/steps/7/tmp bun test --max-concurrency=1 --timeout=900000 tests/live/tui-resync-retry.test.ts tests/live/tui-reconnect-restore.test.ts` saved as `{scratch}/evidence/live-run-1.log` and `live-run-2.log`; read `PORT` from the proxy URL printed by LR5 in the run log, then `lsof -nP -iTCP:${PORT} -sTCP:LISTEN` after each |
| Expected binary gates | both runs exit 0 with 0 failures; each run lists LR1, LR2, LR3, LR4 and LR5; LR5 log shows at least two 503 responses on the target session GET, a first 200 after the configured 22 s window, and zero `OpenCode` splash samples after mount; no proxy listener remains after the suite; all changed paths are in the writable list |
| Problems | LR5 fails because the TUI starts before the proxy window begins → anchor the window at the proxy's first target request, not at test start; the server port or session id changes → use the harness's actual session id; the host emits a splash title for another reason → inspect the sample timeline and stop if the 503 window was not the cause; real network outage → retry the run only while passing scenarios increase, maximum 2 attempts, otherwise blocked with the log |
| Escalation | planner with both live logs, proxy request log, host version and sample titles around the failure |
| Failure | revert test-only changes; the installed plugin and all user processes stay untouched; Steps 4–6 stay green |
| Returns | both log paths, scenario count per run, LR5 sample timeline extract, proxy listener check output |
| Progress number | 0/2 → 2/2 consecutive runs |

### Step 8 final gate and commit
| Contract field | Completed value |
|---|---|
| Outcome | Whole gate green on the final tree; approved plan copied into `docs/plans`; one commit on `fix-session-reconnect-retry`; branch ready for integration |
| Inputs | Step 7 green; approved plan and sidecar; all previous logs |
| Writable scope | `{worktree}/docs/plans/2026-12-20-12-32-session-reconnect-retry.md`, `{worktree}/docs/plans/2026-12-20-12-32-session-reconnect-retry.md.sha256`, the final report files under `{scratch}/evidence/` |
| Untouched scope | `main`; installed plugins; GitHub; running processes |
| Commands | copy `{plan}` and `{plan}.sha256` into `{worktree}/docs/plans/`; verify `cmp -s` and `shasum -a 256 -c`; run every whole-gate row below and save each log under `{scratch}/evidence/` named `final-{row}.log where {row} is the whole-gate row name; `git -C {worktree} status --porcelain`; `git -C {worktree} diff --check`; secrets scan of staged diff; stage the named paths only; `git -C {worktree} commit -m "fix(tui): keep session open through long reconnect outages" -m "Retry re-sync while the route names the session and the failure is transient; after 500,1000,2000,4000,8000 ms continue at 10 s. Stop on success, loaded session, route change or ineligible error."` |
| Expected binary gates | every final log exits 0; unit and e2e coverage tables show 100.00 lines and functions for every in-scope file; live suite exits 0; `git diff --check` exit 0; staged diff secrets/personal-data scan 0 hits; `git status --porcelain` after commit empty; `git show --stat` contains only the files in "Files in scope" plus the copied plan and sidecar; commit parent equals the base commit |
| Problems | a final gate differs from the Step 7 green run → fix only in the owning step, max 3 attempts while red rows fall; an unexpected untracked file appears → add it to the report if it is a deliverable, else delete by absolute path with proof; plan copy differs → stop and report |
| Escalation | owner with the failing final row and log path; never amend the approved plan |
| Failure | leave the commit uncreated, keep the gate logs, return to the owning step; no push |
| Returns | commit SHA, changed path list, whole-gate table with exit codes, secrets scan output, plan digest |
| Progress number | rows green/total → 8/10 after commit |

### Step 9 integration and install
| Contract field | Completed value |
|---|---|
| Outcome | The owner chooses merge or pull request; on merge, `main` equals the commit, is pushed, the V2 plugin is installed from merged `main` and validates byte-identical; on PR, the branch is pushed and the PR URL returned, no merge or install |
| Inputs | Step 8 commit; clean worktree; owner's answer to merge-versus-PR |
| Writable scope | `main` and `origin/main` (merge choice only); `/Users/mavasbel/.config/opencode/plugins/session-manager/` (install choice only); `{scratch}/evidence/` |
| Untouched scope | running TUIs and server; opencode config; Magic Context; other plugins; GitHub settings |
| Commands | merge choice: `git -C {repo} merge --ff-only fix-session-reconnect-retry`; `git -C {repo} push origin main`; `cd {repo} && bun run install:plugin:v2`; `bun run validate:installed:v2`; `git -C {repo} rev-parse HEAD`; `git -C {repo} ls-remote origin refs/heads/main`; PR choice: `git -C {worktree} push -u origin fix-session-reconnect-retry` and open the PR, then stop this step with the URL |
| Expected binary gates | merge choice: local HEAD equals pushed `refs/heads/main`; install exits 0; `validate:installed:v2` exits 0 and reports byte-identical; `git -C {repo} status --porcelain` empty; no process killed; `ps` shows the same TUI PIDs before and after install; the report names the installed path and says running TUIs keep the old module until restarted. PR choice: remote branch equals local HEAD and the PR URL exists; no install |
| Problems | `install:plugin:v2` says running processes still use the old bundle → expected, do not kill; validate fails → reinstall from the merged tree, maximum 2 attempts; push rejected (non-fast-forward) → stop, do not force; owner does not answer → stop at commit, leave branch |
| Escalation | owner with the integration choice, then with the push or install output |
| Failure | before push, nothing is irreversible; after a failed validate, the installed plugin is restored from the prior installed hash recorded in Step 2, if it was changed; report both hashes |
| Returns | integration choice, commit SHA, push result, installed path, plugin hash before and after, validation output, process count unchanged, restart instruction |
| Progress number | 0/1 → 1/1 branch integrated |

### Step 10 residue and close
| Contract field | Completed value |
|---|---|
| Outcome | Only deliverables and the Retained items remain; worktree and branch removed after merge; session record final; scratch deleted by absolute path with proofs |
| Inputs | Step 9 proofs; `{scratch}/evidence/`; snapshot list from Step 2 |
| Writable scope | `{worktree}` (remove after merge), branch `fix-session-reconnect-retry` (delete after merge), `{scratch}`, session record |
| Untouched scope | `{repo}` main tree and installed plugin; production logs; other worktrees (`feat-f11-resync-retry`, `fix-magic-context`) |
| Commands | after merge: `git -C {repo} worktree remove {worktree}`; `git -C {repo} worktree prune`; `git -C {repo} branch -d fix-session-reconnect-retry`; `git -C {repo} worktree list`; for each absolute path `P` created under `{scratch}`: `rm -rf "$P"` then `test ! -e "$P"`; `lsof -nP -iTCP:${PORT} -sTCP:LISTEN` empty; append final Status to the session record with every changed path, the Retained items, the commit SHA and push proof |
| Expected binary gates | worktree list has no `fix-session-reconnect-retry`; branch list has no branch; each `test ! -e` returns 0; listener check empty; session record has 10/10 steps `[x]` with evidence; `git -C {repo} status --porcelain` empty; no path appears in the after scan that is not a deliverable, Retained, or a pre-existing unrelated path reported with `stat -f '%SB %Sm'` |
| Problems | a created path has unknown origin → report with birth and change times, never delete; cleanup fails because a file is open → report the holder, do not force-kill; PR choice leaves the branch and worktree → mark Retained in the session record, do not delete |
| Escalation | owner with the unclassified path and stat output |
| Failure | leave the residue listed in the record and mark the plan not closed |
| Returns | final Status, residue proof list, worktree list, final changed path list |
| Progress number | 10/10 |

## Delegation map
| Step | Executor | Own scratch subdirectory | Gates main re-runs |
|---|---|---|---|
| Step 1 approval | main | `{scratch}/steps/1/` | review JSON decision, sidecar check |
| Step 2 baseline | main | `{scratch}/steps/2/` | version, HEAD, status and baseline logs |
| Step 3 red reproduction | builder subagent | `{scratch}/steps/3/` | LR5 red log and assertion, then inspect test diff |
| Step 4 policy and unit | builder subagent | `{scratch}/steps/4/` | unit file, coverage table, typecheck, build, diff |
| Step 5 component and docs | builder subagent | `{scratch}/steps/5/` | component file, doc lint, diff inspection |
| Step 6 e2e last | builder subagent | `{scratch}/steps/6/` | e2e and e2e coverage |
| Step 7 live 2.5.1 | builder subagent | `{scratch}/steps/7/` | both live logs, LR5 timeline, listener check |
| Step 8 final gate and commit | main (never delegated) | `{scratch}/steps/8/` | whole gate, commit |
| Step 9 integration and install | main (irreversible, never delegated) | `{scratch}/steps/9/` | push, install validation, PID list |
| Step 10 residue and close | main | `{scratch}/steps/10/` | proof list, worktree list, final record |

Steps 3, 4, 5, 6 and 7 are strictly sequential because each consumes the previous one's files and evidence. No step is delegated to more than one level; each subagent returns its full changed-path list or its step stays open.

## Execution and cache isolation
Order: Step 1 → 2 → 3 → 4 → 5 → 6 → 7 → 8 → 9 → 10. `TMPDIR`, `XDG_CACHE_HOME` and `NODE_V8_COVERAGE` point below `{scratch}/cache/`; `LEAN_PATH` and other tool variables are not touched. No process is started outside `{scratch}` except the test harness's own real TUI/server pair, which the harness stops at teardown. No script edits the owner's OpenCode profile, stores, or plugin directory until Step 9.

## Whole gate
| Check | Command, working directory | Expected binary result | Evidence path | Applicability reason |
|---|---|---|---|---|
| Review close | read `/Users/mavasbel/.opencode/plan/reviews/session-reconnect-retry-plan.json` | closing decision `approved`, H/M 0 | review file | approval binds a version |
| Digest | `shasum -a 256 -c {plan}.sha256` in `/Users/mavasbel/.opencode/plan/` | `{plan}: OK` | sidecar | approval binds a version |
| Diagrams | per file in "Diagrams": `test {f}.drawio.svg -nt {f}.drawio`, embedded SVG exists, `box_check.py` says `ok` | exit 0, `ok` per file | diagram files | plan gate |
| Typecheck | `cd {worktree} && bun run typecheck` | exit 0 | final-typecheck.log | source change |
| Unit | `bun run test:unit` and `bun test tests/unit/domain/resync-retry.test.ts tests/unit/application/retry-resync.test.ts` | exit 0, new scenarios listed | final-unit.log | changed policy |
| Coverage unit | `bun run coverage:unit` | exit 0, 100.00 lines and functions on every `src` file | final-coverage-unit.log | project Definition of Done |
| Component | `bun run test:component`; targeted reconnect file | exit 0, new scenarios listed | final-component.log | feature suite |
| E2e | `bun run test:e2e` | exit 0, 0 failures | final-e2e.log | composition-root tier |
| Coverage e2e | `bun run coverage:e2e` | exit 0, 100.00 lines and functions per e2e file | final-coverage-e2e.log | project Definition of Done |
| Build | `bun run build` | exit 0 | final-build.log | deliverable bundle |
| Installed equals source | `bun run validate:installed:v2` after Step 9 install | exit 0, byte-identical | final-installed.log | deployed artifact |
| Docs | `bun run lint:diagrams` | exit 0 | final-docs.log | docs and scripts agree |
| Live resync/restore | `bun test --max-concurrency=1 --timeout=900000 tests/live/tui-resync-retry.test.ts tests/live/tui-reconnect-restore.test.ts` twice | exit 0 twice, 0 failures, LR1–LR5 | final-live-run-1.log, final-live-run-2.log | real OpenCode 2.5.1 |
| Secrets and personal data | `git -C {worktree} diff HEAD~1 HEAD` piped through the named secret/identifier patterns; `grep -c 'mavasbel'` on changed docs and source | 0 hits; no changed path needs a token | final-secrets.log | publication boundary |
| Config restoration | `diff {scratch}/evidence/env-before.txt <(env | LC_ALL=C sort)` and `git -C {repo} status --porcelain` | 0 lines; empty | final-env.log | no config drift |
| Residue | Step 10 per-path `test ! -e`; listener check | all 0; empty | final-residue.log | no leak |
| Runtime pins | record `opencode --version` and `bun --version` before and after | `2.5.1` and the same Bun version | final-versions.log | test against the real host |
| Docker leftovers | not run | exempt: this plan starts no container | — | no container in scope |
| Mutation | not run | exempt/blocked: this repository defines no mutation runner; adding one is outside this fix | — | non-goal 4 |

## Required diagrams
Main diagram: **plan**, `2026-12-20-12-32-session-reconnect-retry.drawio` (one box per stage, steps 1–10 in order with their executor). Affected consumer: **architecture flow**, `2026-12-20-12-32-session-reconnect-retry-architecture-flow.drawio` (session route → `ResyncRetryV2Adapter` → `RetryResyncUseCase` → `ResyncRoutePort`/timer → OpenCode server session GET). No sequence diagram is required because the wire request and response shape do not change.

## Downgrade compatibility and failure ledger
| Failure | Required safe state | Previous artifact identity | Authorized reversal | Compatibility check | Verification |
|---|---|---|---|---|---|
| Failing LR5 due to host-version drift | no source change beyond the branch; baseline recorded | `6b4d7d82ef3f2926d31191be4dd3720bda54cf4c` | remove the branch/worktree; report host version | OpenCode 2.5.1 still installed | `opencode --version` = 2.5.1 |
| New retry loop leaves a route stuck on a missing session | route stops and rethrows on first missing/404, as before | previous policy commit | revert Step 4 commit path by name | existing LR2/LR3 missing-session tests green | live suite exit 0 |
| Install validation fails | installed plugin restored from recorded pre-install hash | prior installed hash in Step 2 | reinstall prior build, no process killed | `validate:installed:v2` | hash comparison |
| Push rejected | no remote change | commit SHA in Step 8 | none; stop | local commit remains | `git -C {repo} status` clean |

## Retained table
| Path | Reason |
|---|---|
| `{repo}/docs/plans/2026-12-20-12-32-session-reconnect-retry.md` and `.sha256` | approved plan and digest |
| `{repo}/docs/issues/2026-12-20-12-32-session-splash-reconnect-root-cause.md` | incident root-cause record |
| `{repo}/docs/decisions.md` | durable decision entry |
| `/Users/mavasbel/Dev/docs/sessions/ses_e1d98da34ffeuTvX4mEcQYh0R7.md` | session record |
| `/Users/mavasbel/.opencode/plan/reviews/session-reconnect-retry-plan.json` | approval evidence |
| `/Users/mavasbel/.config/opencode/plugins/session-manager/` | installed deliverable |
| `/private/var/folders/_m/jyv5nmsn4y305mjjcm_4fq240000gn/T/opencode/ses_e1d98da34ffeuTvX4mEcQYh0R7/2026-12-20-12-32-session-reconnect-retry/evidence/` | gate logs retained through close |

## Diagrams
| File | Kind | Title | Parent | Embed |
|---|---|---|---|---|
| `2026-12-20-12-32-session-reconnect-retry.drawio` | plan | Plan: session reconnect retry | this plan | top of this plan |
| `2026-12-20-12-32-session-reconnect-retry-architecture-flow.drawio` | architecture | Architecture: reconnect re-sync flow | this plan | Architecture and scenarios |
