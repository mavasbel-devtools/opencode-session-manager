import {
  CLEAN_DEFAULT_OLDER_THAN,
  CLEAN_DEFAULT_REPAIR,
  CLEAN_DEFAULT_VACUUM,
  CLEAN_EXIT_FAILURE,
  CLEAN_EXIT_OK,
  CLEAN_EXIT_USAGE,
  cleanupLines,
  parseOlderThan,
  parseRepairMode,
  type RepairMode,
} from "@session-manager/domain/model/Cleanup"
import { defaultDataHome } from "@session-manager/domain/model/Profile"
import type { CleanupPort, CleanupRollbackOutcome, CleanupRunOutcome } from "@session-manager/domain/ports/inbound/CleanupPort"
import type { OutputPort } from "@session-manager/domain/ports/outbound/OutputPort"
import type { RuntimePort } from "@session-manager/domain/ports/outbound/RuntimePort"
import type { CommandAdapter } from "@session-manager/infrastructure/adapters/inbound/cli/CliRouter"
import type { CliEnvironment } from "@session-manager/infrastructure/adapters/inbound/cli/CompactCliAdapter"

export const CLEAN_USAGE =
  "usage: opencode-session-manager clean plan|run [--data <dataHome>] [--older-than 30d] [--repair all|none] [--no-vacuum] [--json] | clean rollback <backupDir> [--data <dataHome>] [--json]"

export interface CleanCliOptions {
  readonly cleanup: CleanupPort
  readonly output: OutputPort
  readonly runtime: RuntimePort
  readonly environment: CliEnvironment
}

type CleanCommand =
  | {
      readonly kind: "plan" | "run"
      readonly dataHome: string
      readonly olderThanDays: number
      readonly repair: RepairMode
      readonly vacuum: boolean
      readonly json: boolean
    }
  | {
      readonly kind: "rollback"
      readonly dataHome: string
      readonly backupDir: string
      readonly json: boolean
    }

type ParseResult = { readonly ok: true; readonly command: CleanCommand } | { readonly ok: false; readonly message: string }

/**
 * `clean plan|run|rollback`: online cleanup and compaction of old or orphan sessions with a
 * snapshot, and offline restore of a cleanup snapshot. Usage errors print the syntax and exit 2
 * without calling a use case; plan/run exit 0 or 1 from the report; rollback exits 0 or 1.
 */
export class CleanCliAdapter implements CommandAdapter {
  private readonly options: CleanCliOptions

  constructor(options: CleanCliOptions) {
    this.options = options
  }

  run(argv: readonly string[]): number {
    const parsed = this.parse(argv)
    if (!parsed.ok) {
      this.options.output.line(`Clean usage error: ${parsed.message}`)
      this.options.output.line(CLEAN_USAGE)
      return CLEAN_EXIT_USAGE
    }
    const command = parsed.command
    if (command.kind === "rollback") {
      const outcome = this.options.cleanup.rollback({ dataHome: command.dataHome, backupDir: command.backupDir })
      if (command.json) this.options.output.line(JSON.stringify(outcome, null, 2))
      else for (const line of rollbackLines(outcome)) this.options.output.line(line)
      return outcome.ok ? CLEAN_EXIT_OK : CLEAN_EXIT_FAILURE
    }
    const input = {
      dataHome: command.dataHome,
      olderThanDays: command.olderThanDays,
      repair: command.repair,
      vacuum: command.vacuum,
    }
    if (command.kind === "plan") {
      const report = this.options.cleanup.plan(input)
      if (command.json) this.options.output.line(JSON.stringify(report, null, 2))
      else for (const line of cleanupLines(report)) this.options.output.line(line)
      return report.ok ? CLEAN_EXIT_OK : CLEAN_EXIT_FAILURE
    }
    const outcome = this.options.cleanup.run(input)
    if (command.json) this.options.output.line(JSON.stringify(outcome.report, null, 2))
    else for (const line of cleanupLines(outcome.report)) this.options.output.line(line)
    return outcome.exit_code
  }

  private parse(argv: readonly string[]): ParseResult {
    const subcommand = argv[0]
    if (subcommand !== "plan" && subcommand !== "run" && subcommand !== "rollback") {
      const message =
        subcommand === undefined
          ? "missing subcommand (expected plan, run or rollback)"
          : `unknown subcommand "${subcommand}" (expected plan, run or rollback)`
      return { ok: false, message }
    }
    const rest = argv.slice(1)
    let dataHome: string | undefined
    let olderThanRaw = CLEAN_DEFAULT_OLDER_THAN
    let repairRaw: string = CLEAN_DEFAULT_REPAIR
    let vacuum = CLEAN_DEFAULT_VACUUM
    let json = false
    let backupDir: string | undefined
    for (let index = 0; index < rest.length; index++) {
      const token = rest[index]!
      if (token === "--json") {
        json = true
        continue
      }
      if (subcommand !== "rollback" && token === "--no-vacuum") {
        vacuum = false
        continue
      }
      if (token === "--data" || (subcommand !== "rollback" && (token === "--older-than" || token === "--repair"))) {
        const value = rest[index + 1]
        if (value === undefined || value.startsWith("--")) return { ok: false, message: `missing value for ${token}` }
        index++
        if (token === "--data") dataHome = value
        else if (token === "--older-than") olderThanRaw = value
        else repairRaw = value
        continue
      }
      if (token.startsWith("-")) return { ok: false, message: `unknown option ${token}` }
      if (subcommand === "rollback" && backupDir === undefined) {
        backupDir = token
        continue
      }
      return { ok: false, message: `unexpected argument "${token}"` }
    }
    const resolvedDataHome = dataHome ?? defaultDataHome(this.options.environment, this.options.runtime.homeDirectory())
    if (subcommand === "rollback") {
      if (backupDir === undefined) return { ok: false, message: "rollback needs <backupDir>" }
      return { ok: true, command: { kind: "rollback", dataHome: resolvedDataHome, backupDir, json } }
    }
    try {
      const olderThanDays = parseOlderThan(olderThanRaw)
      const repair = parseRepairMode(repairRaw)
      return { ok: true, command: { kind: subcommand, dataHome: resolvedDataHome, olderThanDays, repair, vacuum, json } }
    } catch (error) {
      return { ok: false, message: error instanceof Error ? error.message : String(error) }
    }
  }
}

function rollbackLines(outcome: CleanupRollbackOutcome): string[] {
  const lines = [`Clean rollback: ${outcome.backup_dir} (data home ${outcome.data_home})`]
  for (const restored of outcome.restored) lines.push(`  restored ${restored.store}: ${restored.snapshot} -> ${restored.db_path}`)
  for (const parked of outcome.parked) lines.push(`  parked: ${parked}`)
  for (const lock of outcome.stale_locks_cleared) {
    lines.push(`  cleared stale lock ${lock.file} (pid ${lock.pid}, ${lock.command}, since ${lock.since})`)
  }
  lines.push(outcome.ok ? "Rollback complete." : `Rollback failed: ${outcome.error ?? "unknown error"}`)
  return lines
}
