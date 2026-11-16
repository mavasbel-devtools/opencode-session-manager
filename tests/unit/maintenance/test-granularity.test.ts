import { describe, test } from "bun:test"
import assert from "node:assert/strict"
// @ts-ignore: scripts/test-granularity.mjs is JavaScript without a type declaration; gates are behavioural.
import { checkGranularity, parseUseCaseTable } from "../../../scripts/test-granularity.mjs"

/**
 * Unit tests for scripts/test-granularity.mjs (plan Step 2.4).
 * Synthetic trees only: never the real product-tree outcome.
 */

const SYNTHETIC_TABLE = `| Feature | Use case | Component scenario | Live suites | e2e scenario |
|---|---|---|---|---|
| F1 \`macos-platform\` | UC-1.1 Run every CLI command on \`darwin\` | \`tests/component/maintenance/macos-platform.test.ts\` › \`[F1 UC-1.1]\` | \`ps\` → L-PS-1 list processes by image (\`tests/live/maintenance/platform.test.ts\`) | \`tests/e2e/maintenance/platform.test.ts\` › \`[F1 UC-1.1]\` |
| F2 \`store-schema\` | UC-2.1 Read a 2.3.0 store | \`tests/component/sessions/store-schema.test.ts\` › \`[F2 UC-2.1]\` | none: no external dependency | \`tests/e2e/sessions/relocate.test.ts\` › \`[F2 UC-2.1]\` |
`

function completeFiles() {
  return new Map([
    [
      "tests/component/maintenance/macos-platform.test.ts",
      'it(`[F1 UC-1.1] wires ps`, () => {})\nit(`[F1 UC-1.1 negative] ps fails`, () => {})',
    ],
    [
      "tests/live/maintenance/platform.test.ts",
      'describe("[dep:ps] listing", () => {})\nit("L-PS-1 lists pids", () => {})\nit("L-PS-1 negative: ps fails", () => {})',
    ],
    [
      "tests/e2e/maintenance/platform.test.ts",
      'it(`[F1 UC-1.1] runs on darwin`, () => {})\nit(`[F1 UC-1.1 negative] refuses freebsd`, () => {})',
    ],
    [
      "tests/component/sessions/store-schema.test.ts",
      'it(`[F2 UC-2.1] visits tables`, () => {})\nit(`[F2 UC-2.1 negative] refuses unknowns`, () => {})',
    ],
    [
      "tests/e2e/sessions/relocate.test.ts",
      'it(`[F2 UC-2.1] relocates rows`, () => {})\nit(`[F2 UC-2.1 negative] refuses unknowns`, () => {})',
    ],
  ])
}

const readFrom = (files: Map<string, string>) => (path: string) => files.get(path) ?? null

describe("test-granularity on synthetic trees", () => {
  test("a complete tree reports zero missing", () => {
    const rows = parseUseCaseTable(SYNTHETIC_TABLE)
    assert.equal(rows.length, 2)
    const { missing, pending, blockers } = checkGranularity(rows, readFrom(completeFiles()))
    assert.deepEqual(pending, [])
    assert.deepEqual(blockers, [])
    assert.deepEqual(missing, [])
  })

  test("one missing e2e negative reports exactly one item naming it", () => {
    const rows = parseUseCaseTable(SYNTHETIC_TABLE)
    const files = completeFiles()
    files.set(
      "tests/e2e/maintenance/platform.test.ts",
      'it(`[F1 UC-1.1] runs on darwin`, () => {})',
    )
    const { missing } = checkGranularity(rows, readFrom(files))
    assert.equal(missing.length, 1)
    assert.deepEqual(missing[0], { uc: "UC-1.1", tier: "e2e", polarity: "negative" })
  })

  test("a missing component positive names the component item", () => {
    const rows = parseUseCaseTable(SYNTHETIC_TABLE)
    const files = completeFiles()
    files.set(
      "tests/component/sessions/store-schema.test.ts",
      'it(`[F2 UC-2.1 negative] refuses unknowns`, () => {})',
    )
    const { missing } = checkGranularity(rows, readFrom(files))
    assert.deepEqual(missing, [{ uc: "UC-2.1", tier: "component", polarity: "positive" }])
  })

  test("a row without a named suite resolves its scenario in any existing live suite", () => {
    const table = `| Feature | Use case | Component scenario | Live suites | e2e scenario |
|---|---|---|---|---|
| F5 \`hash-refresh\` | UC-5.1 Re-hash blobs | \`tests/component/sessions/hash-refresh.test.ts\` › \`[F5 UC-5.1]\` | real store snapshot → L-SNAP-4 | \`tests/e2e/sessions/relocate.test.ts\` › \`[F5 UC-5.1]\` |
`
    const rows = parseUseCaseTable(table)
    const files = new Map([
      [
        "tests/component/sessions/hash-refresh.test.ts",
        'it(`[F5 UC-5.1] re-hashes`, () => {})\nit(`[F5 UC-5.1 negative] fails closed`, () => {})',
      ],
      [
        "tests/live/sessions/relocate.test.ts",
        'describe("[dep:snapshot] migration", () => {})\nit("L-SNAP-4 refreshes", () => {})\nit("L-SNAP-4 negative: untouched", () => {})',
      ],
      [
        "tests/e2e/sessions/relocate.test.ts",
        'it(`[F5 UC-5.1] relocates`, () => {})\nit(`[F5 UC-5.1 negative] refuses`, () => {})',
      ],
    ])
    const { missing, pending } = checkGranularity(rows, readFrom(files), [
      "tests/live/sessions/relocate.test.ts",
    ])
    assert.deepEqual(pending, [])
    assert.deepEqual(missing, [])
  })

  test("a live suite that does not exist yet is pending, not missing", () => {
    const rows = parseUseCaseTable(SYNTHETIC_TABLE)
    const files = completeFiles()
    files.delete("tests/live/maintenance/platform.test.ts")
    const { missing, pending } = checkGranularity(rows, readFrom(files))
    assert.deepEqual(missing, [])
    assert.equal(pending.length, 1)
    assert.equal(pending[0]?.uc, "UC-1.1")
  })
})
