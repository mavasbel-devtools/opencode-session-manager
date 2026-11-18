import { appendFileSync, mkdirSync } from "node:fs"
import type { RestoreDiagnosticsPort } from "@session-manager/domain/ports/outbound/RestoreDiagnosticsPort"

/**
 * Outbound adapter for the reconnect-restore diagnostics: one JSON object per
 * line in `<folder>/<pid>.jsonl`, private to the user. Field capture only, so
 * it is synchronous and total — a folder it cannot create or a line it cannot
 * write is dropped, never raised into the TUI.
 */
export class JsonlRestoreDiagnosticsAdapter implements RestoreDiagnosticsPort {
  constructor(
    private readonly folder: string,
    private readonly pid: number,
  ) {}

  record(event: Readonly<Record<string, unknown>>): void {
    try {
      mkdirSync(this.folder, { recursive: true })
      appendFileSync(`${this.folder}/${this.pid}.jsonl`, `${JSON.stringify({ at: Date.now(), pid: this.pid, ...event })}\n`, {
        mode: 0o600,
      })
    } catch {
      // A diagnostic never breaks the TUI: a refused folder or a full disk is dropped.
    }
  }
}
