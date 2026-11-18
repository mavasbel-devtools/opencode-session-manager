import { afterEach, describe, expect, it } from "bun:test"
import { existsSync, mkdtempSync, readFileSync, statSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { JsonlRestoreDiagnosticsAdapter } from "@session-manager/infrastructure/adapters/outbound/system/JsonlRestoreDiagnosticsAdapter"
import { removeTemporarySync } from "@test/support/live/process"

let root: string | undefined

afterEach(() => {
  removeTemporarySync(root)
  root = undefined
})

function temporaryRoot(): string {
  root = mkdtempSync(join(tmpdir(), "osm-restore-diag-"))
  return root
}

function linesOf(file: string): Array<Record<string, unknown>> {
  return readFileSync(file, "utf8")
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line) as Record<string, unknown>)
}

describe("JsonlRestoreDiagnosticsAdapter", () => {
  it("writes one line holding the time, the process and the event", () => {
    const folder = join(temporaryRoot(), "diag")
    new JsonlRestoreDiagnosticsAdapter(folder, 4242).record({ kind: "route", route: { type: "home" } })
    const lines = linesOf(join(folder, "4242.jsonl"))
    expect(lines).toHaveLength(1)
    expect(typeof lines[0]!.at).toBe("number")
    expect([lines[0]!.pid, lines[0]!.kind]).toEqual([4242, "route"])
    expect(lines[0]!.route).toEqual({ type: "home" })
  })

  it("appends a second record instead of replacing the first", () => {
    const folder = join(temporaryRoot(), "diag")
    const adapter = new JsonlRestoreDiagnosticsAdapter(folder, 4242)
    adapter.record({ kind: "route", route: { type: "home" } })
    adapter.record({ kind: "verify", sessionID: "ses_a", attempt: 0, result: "exists" })
    const lines = linesOf(join(folder, "4242.jsonl"))
    expect(lines.map((line) => line.kind)).toEqual(["route", "verify"])
    expect(lines[1]).toMatchObject({ pid: 4242, kind: "verify", sessionID: "ses_a", attempt: 0, result: "exists" })
  })

  it("drops a record whose folder cannot exist, without throwing and without creating anything", () => {
    const file = join(temporaryRoot(), "a-file")
    writeFileSync(file, "x")
    const adapter = new JsonlRestoreDiagnosticsAdapter(join(file, "diag"), 4242)
    expect(() => adapter.record({ kind: "start" })).not.toThrow()
    expect(existsSync(join(file, "diag"))).toBe(false)
  })

  it("keeps the file private to the user", () => {
    const folder = join(temporaryRoot(), "diag")
    new JsonlRestoreDiagnosticsAdapter(folder, 4242).record({ kind: "start" })
    expect(statSync(join(folder, "4242.jsonl")).mode & 0o077).toBe(0)
  })
})
