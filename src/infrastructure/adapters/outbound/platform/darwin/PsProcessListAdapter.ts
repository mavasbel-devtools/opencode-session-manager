import { execFileSync } from "node:child_process"
import { basename } from "node:path"
import type { ProcessEntry } from "@session-manager/domain/model/Database"
import type { ProcessListPort } from "@session-manager/domain/ports/outbound/ProcessListPort"

/**
 * Reads `ps -axo pid=,comm=` rows of the shape `<pid> <comm>`, keeping the rows whose comm
 * basename equals the image. `comm` on macOS is the full executable path, so the basename
 * comparison is what matches `opencode` wherever it runs from; rows without a leading pid
 * (headers, wrapped lines) are ignored.
 */
export function parsePs(output: string, image: string): readonly ProcessEntry[] {
  const entries: ProcessEntry[] = []
  for (const line of output.split(/\r?\n/)) {
    const match = line.match(/^\s*(\d+)\s+(.+?)\s*$/)
    const pidText = match?.[1]
    const comm = match?.[2]
    if (pidText === undefined || comm === undefined) continue
    if (basename(comm) === image) entries.push({ image, pid: Number(pidText) })
  }
  return entries
}

/**
 * macOS: the running processes with a given image name, from `ps`. The executable is a
 * constructor argument so the adapter can be exercised against a stand-in off macOS.
 */
export class PsProcessListAdapter implements ProcessListPort {
  private readonly executable: string

  constructor(executable: string) {
    this.executable = executable
  }

  list(image: string): readonly ProcessEntry[] {
    let output: string
    try {
      output = execFileSync(this.executable, ["-axo", "pid=,comm="], {
        encoding: "utf8",
        stdio: ["ignore", "pipe", "pipe"],
      })
    } catch (error) {
      throw new Error(`ps ${this.executable} failed (${describeFailure(error)})`)
    }
    return parsePs(output, image)
  }
}

/** Exit code, signal or spawn error of a failed `ps` run, with the first stderr line when any. */
function describeFailure(error: unknown): string {
  const status = (error as { status?: number | null }).status
  const code = (error as NodeJS.ErrnoException).code
  const stderr = (error as { stderr?: unknown }).stderr
  const text = typeof stderr === "string" ? stderr : stderr instanceof Uint8Array ? Buffer.from(stderr).toString("utf8") : ""
  const tail = text.trim().length > 0 ? `: ${text.trim().split("\n")[0]}` : ""
  const cause = status === null || status === undefined ? `spawn ${String(code ?? error)}` : `exit ${status}`
  return `${cause}${tail}`
}
