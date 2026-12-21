import { describe, expect, it } from "bun:test"
import { HELP, HelpCliAdapter } from "@session-manager/infrastructure/adapters/inbound/cli/HelpCliAdapter"
import { FakeOutput } from "@test/support/maintenance/fakes/output"

describe("HelpCliAdapter", () => {
  it("prints the version, the help, and the help with exit 2 for extra words", () => {
    const output = new FakeOutput()
    const help = new HelpCliAdapter(output, "1.2.3")
    expect(help.run([], "version")).toBe(0)
    expect(output.lines).toEqual(["opencode-session-manager 1.2.3"])
    output.lines.length = 0
    expect(help.run([], "help")).toBe(0)
    expect(output.lines).toEqual([...HELP])
    output.lines.length = 0
    expect(help.run(["x"], "version")).toBe(2)
    expect(output.lines).toEqual([...HELP])
  })

  it("lists the clean commands beside the existing preflight, run and rollback lines", () => {
    const output = new FakeOutput()
    const help = new HelpCliAdapter(output, "1.2.3")
    expect(help.run([], "help")).toBe(0)
    expect(output.lines).toContain(
      "  clean plan|run [--data <dataHome>] [--older-than 30d] [--repair all|none] [--no-vacuum] [--json]",
    )
    expect(output.lines).toContain("  clean rollback <backupDir> [--data <dataHome>] [--json]")
    expect(output.lines).toContain(
      "                                                 online cleanup/compaction of old or orphan sessions with a snapshot",
    )
    expect(output.lines).toContain("                                                 restore a clean snapshot offline (OpenCode closed)")
    expect(output.lines).toContain(
      "  preflight|rehearse|run [--db <path>] [--keep]  verified compaction of opencode.db (OpenCode closed)",
    )
    expect(output.lines).toContain(
      "  rollback <backupDir> [--db <path>]...          restore the originals a run or a sync moved aside",
    )
    expect(output.lines).toContain("  --version, --help")
  })
})
