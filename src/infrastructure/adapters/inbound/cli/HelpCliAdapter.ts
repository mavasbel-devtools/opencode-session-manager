import type { OutputPort } from "@session-manager/domain/ports/outbound/OutputPort"

export const HELP = [
  "opencode-session-manager: browse, sync and maintain OpenCode sessions and their Magic Context state",
  "",
  "  tui [--left <dataHome>] [--right <dataHome>]   session browser: both sides matched by session id",
  "      (or --left-db/--right-db <opencode.db> with --left-context/--right-context <context.db>; --map, --offline)",
  "  sessions [--data <dataHome>] [--json]          list a profile's sessions with their Magic Context state",
  "  verify [--data <dataHome>] [--session <id>]... [--behind <messages>] [--json]",
  "                                                 check a profile's stores and sessions (read-only)",
  "  context copy --from <context.db> --to <file>   copy a Magic Context store in the installed format",
  "  sync --from <dataHome> --to <dataHome> [--map <from>=<to>]... (--session <id>... | --all)",
  "       [--prefer further|keep|replace] [--diverged skip|fork] [--context all|sessions] [--strict] [--dry-run]",
  "                                                 copy whole sessions and their Magic Context state (OpenCode closed)",
  "  relocate [--data <dataHome>] (--map <from>=<to> | --rename <folder>=<name> | --relink | --configured)... (--session <id>... | --all)",
  "       [--repair-worktrees] [--dry-run] [--json] move sessions whose folders moved, with their text and Magic Context state (OpenCode closed)",
  "  context sync --from <dataHome> --to <dataHome> (--session <id>... | --all)",
  "       [--prefer keep|further|replace] [--context all|sessions] [--strict] [--dry-run]",
  "                                                 copy only sessions' Magic Context state between profiles",
  "  context wrapup|recomp --session <id>... [--data <dataHome>] [--keep <messages>] [--server <url>]",
  "       [--no-wait] [--timeout <minutes>] [--json]   Magic Context's /ctx-wrapup or /ctx-recomp through the running OpenCode",
  "  fork --session <id> [--before <messageId>] [--server <url>] [--json]",
  "                                                 fork a session through the running OpenCode",
  "  preflight|rehearse|run [--db <path>] [--keep]  verified compaction of opencode.db (OpenCode closed)",
  "  rollback <backupDir> [--db <path>]...          restore the originals a run or a sync moved aside",
  "  clean plan|run [--data <dataHome>] [--older-than 30d] [--repair all|none] [--no-vacuum] [--json]",
  "                                                 online cleanup/compaction of old or orphan sessions with a snapshot",
  "  clean rollback <backupDir> [--data <dataHome>] [--json]",
  "                                                 restore a clean snapshot offline (OpenCode closed)",
  "  patches <status|apply|undo|check|inspect|effect|notify|follow> [--json] ...",
  "                                                 patch OpenCode's Magic Context copy (see `patches --help`)",
  "  --version, --help",
  "",
  "A <dataHome> holds opencode/opencode.db and cortexkit/magic-context/context.db (default: $XDG_DATA_HOME or ~/.local/share).",
] as const

/** `--version` and `--help` (also `version` and `help`). */
export class HelpCliAdapter {
  private readonly output: OutputPort
  private readonly version: string

  constructor(output: OutputPort, version: string) {
    this.output = output
    this.version = version
  }

  run(argv: readonly string[], mode: "help" | "version"): number {
    if (mode === "version" && argv.length === 0) {
      this.output.line(`opencode-session-manager ${this.version}`)
      return 0
    }
    for (const line of HELP) this.output.line(line)
    return argv.length === 0 ? 0 : 2
  }
}
