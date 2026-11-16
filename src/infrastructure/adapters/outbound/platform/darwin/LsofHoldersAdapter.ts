import { execFileSync } from "node:child_process"
import { existsSync, realpathSync } from "node:fs"
import { basename, dirname, join } from "node:path"
import { HolderCheckUnavailableError } from "@session-manager/domain/errors/HolderCheckUnavailableError"
import type { DatabaseHoldersPort } from "@session-manager/domain/ports/outbound/DatabaseHoldersPort"

const SIDECARS = ["-wal", "-shm", "-journal"]

/** One `lsof` holder: the process name and pid from a `c`/`p` record pair. */
export interface LsofHolder {
  readonly comm: string
  readonly pid: number
}

/**
 * Reads `lsof -Fpc` records: each `p<pid>` line starts a process, the following `c<comm>`
 * line names it. Every other field (`f` file lines and the rest) and every malformed line
 * is ignored; a process named twice (it holds two targets) is reported once. The holders
 * come back sorted by pid.
 */
export function parseLsof(output: string): readonly LsofHolder[] {
  const comms = new Map<number, string>()
  let pid: number | null = null
  for (const line of output.split(/\r?\n/)) {
    const started = line.match(/^p(\d+)$/)
    if (started?.[1] !== undefined) {
      pid = Number(started[1])
      continue
    }
    const named = line.match(/^c(.+)$/)
    if (named?.[1] !== undefined && pid !== null) comms.set(pid, named[1])
  }
  return [...comms]
    .map(([id, comm]): LsofHolder => ({ comm, pid: id }))
    .sort((left, right) => left.pid - right.pid)
}

/**
 * macOS: names the processes holding a store or its sidecars open, from `lsof`. The
 * executable is a constructor argument so the adapter can be exercised against a stand-in
 * off macOS. `lsof` exit 1 with empty output means no holder; a missing executable or
 * any other exit raises `HolderCheckUnavailableError`, so the caller refuses the write
 * instead of guessing (fail closed).
 */
export class LsofHoldersAdapter implements DatabaseHoldersPort {
  private readonly executable: string

  constructor(executable: string) {
    this.executable = executable
  }

  heldBy(dbPath: string): string | null {
    // The paths `lsof` prints are canonical, so the database's folder is made canonical too;
    // a folder that does not exist cannot be made canonical and is used as given.
    const directory = canonicalFolder(dirname(dbPath))
    const base = join(directory, basename(dbPath))
    const targets = [base, ...SIDECARS.filter((suffix) => existsSync(`${base}${suffix}`)).map((suffix) => `${base}${suffix}`)]
    const holders = parseLsof(runLsof(this.executable, targets))
    return holders.length > 0 ? holders.map((holder) => `${holder.comm} ${holder.pid}`).join(", ") : null
  }
}

function canonicalFolder(directory: string): string {
  try {
    return realpathSync(directory)
  } catch {
    return directory
  }
}

/**
 * Runs `<lsof> -Fpc -- <targets…>` and returns its stdout. Exit 1 with empty output means
 * `lsof` named nobody (a store nothing holds, or a path with a status error on stderr);
 * anything else that is not a clean run fails closed.
 */
function runLsof(executable: string, targets: readonly string[]): string {
  try {
    return execFileSync(executable, ["-Fpc", "--", ...targets], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    })
  } catch (error) {
    const status = (error as { status?: number | null }).status
    // Exit 1 with empty output means `lsof` named nobody; exit 1 that still names
    // processes (an inaccessible mount warns on stderr) parses like a clean run.
    if (status === 1) return outputText((error as { stdout?: unknown }).stdout)
    throw new HolderCheckUnavailableError(executable, describeFailure(error))
  }
}

/** Captured stdout of a failed run: a string, a byte array, or nothing when the spawn failed. */
function outputText(stdout: unknown): string {
  if (typeof stdout === "string") return stdout
  if (stdout instanceof Uint8Array) return Buffer.from(stdout).toString("utf8")
  return ""
}

/** Exit code, signal or spawn error of a failed `lsof` run, with the first stderr line when any. */
function describeFailure(error: unknown): string {
  const status = (error as { status?: number | null }).status
  const code = (error as NodeJS.ErrnoException).code
  const tail = outputText((error as { stderr?: unknown }).stderr)
  const cause = status === null || status === undefined ? `spawn ${String(code ?? error)}` : `exit ${status}`
  return tail.trim().length > 0 ? `${cause}: ${tail.trim().split("\n")[0]}` : cause
}
