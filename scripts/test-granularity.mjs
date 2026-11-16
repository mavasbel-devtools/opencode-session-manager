#!/usr/bin/env bun
/**
 * test-granularity.mjs — generated test-granularity check (plan Step 2.4).
 *
 * Parses the use-case table of the product tree
 * (docs/design/*-product-tree.md, columns Feature | Use case |
 * Component scenario | Live suites | e2e scenario) and checks the tiers:
 *
 * - per feature: its live suite carries >= 1 [dep:] tag (the suites named
 *   in the table that already exist; suites scheduled for later plan steps
 *   are reported as pending, never as missing);
 * - per use case: its component scenario in the named file, as a positive
 *   `[F UC-x.y]` tag and a negative `[F UC-x.y negative]` tag;
 * - per use case: its live scenario. A row with `none: no external
 *   dependency` is exempt. Otherwise the row's `L-XXX-N` ids must appear
 *   positive (`L-XXX-N`, not followed by " negative") and negative
 *   (`L-XXX-N negative`) in scope: the row's named suite files that exist,
 *   or — when the row names no suite — every existing tests/live suite
 *   (the table names the snapshot suite once; sibling rows rely on it).
 *   Ids claimed only by rows whose named suites do not exist yet
 *   (L-OC-*, L-GIT-1: later steps create those suites) are pending, never
 *   missing. A row with several suites is covered when at least one
 *   non-pending scenario is tagged; only tags missing from EXISTING suites
 *   count as missing;
 * - per use case: its e2e scenario in the named file, positive and negative;
 * - coverage configs keep the 100 % gate
 *   (coverageThreshold lines = 1.0, functions = 1.0).
 *
 * Output: a `use case | tier | positive | negative` table, a pending section,
 * then `missing: <n>` followed by one `UC-x.y tier polarity` line per item.
 * Exit 0 when nothing is missing, 1 when items are missing, 2 on hard errors
 * (unparseable table, wrong row count, unreadable coverage config).
 *
 * Pure logic (parseUseCaseTable, checkGranularity, checkCoverageThresholds)
 * is exported for tests/unit/maintenance/test-granularity.test.ts, which
 * feeds synthetic trees only.
 */

import { readdirSync, readFileSync } from "node:fs"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"

const EXPECTED_ROWS = 23
const PRODUCT_TREE_PATTERN = /product-tree\.md$/
const DEP_TAG_PATTERN = /\[dep:([a-z0-9-]+)\]/g
const LIVE_ID_PATTERN = /L-[A-Z]+-\d+/g
const NONE_PATTERN = /none:\s*no external dependency/i
const BACKTICK_PATH_PATTERN = /`(tests\/[^`]+)`/g
const BRACKET_TAG_PATTERN = /\[(F\d UC-[\d.]+)\]/
const COVERAGE_CONFIGS = [
  "bunfig.coverage.toml",
  "bunfig.coverage.e2e-linux.toml",
  "bunfig.coverage.e2e-darwin.toml",
  "bunfig.coverage.e2e-win32.toml",
]

function escapeRegExp(text) {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
}

/**
 * Parse the use-case table. Returns one row per use case:
 * { feature, uc, componentFile, tag, liveFiles, liveIds, liveNone, e2eFile }.
 */
export function parseUseCaseTable(markdown) {
  const rows = []
  for (const line of markdown.split("\n")) {
    if (!/^\| F\d\b/.test(line)) continue
    const cells = line.split("|").map((cell) => cell.trim())
    // cells[0] is empty (leading "|"), cells[6] is empty (trailing "|").
    if (cells.length < 7) {
      throw new Error(`unparseable use-case row (expected 5 columns): ${line}`)
    }
    const featureMatch = cells[1].match(/F\d+/)
    const ucMatch = cells[2].match(/UC-([\d.]+)/)
    if (featureMatch === null || ucMatch === null) {
      throw new Error(`unparseable feature/use-case cells: ${line}`)
    }
    const feature = featureMatch[0]
    const uc = `UC-${ucMatch[1]}`
    const tag = `${feature} ${uc}`

    const componentPaths = [...cells[3].matchAll(BACKTICK_PATH_PATTERN)].map((m) => m[1])
    if (componentPaths.length === 0) {
      throw new Error(`component cell names no test file for ${tag}: ${line}`)
    }
    const componentTag = cells[3].match(BRACKET_TAG_PATTERN)
    const e2ePaths = [...cells[5].matchAll(BACKTICK_PATH_PATTERN)].map((m) => m[1])
    if (e2ePaths.length === 0) {
      throw new Error(`e2e cell names no test file for ${tag}: ${line}`)
    }
    const e2eTag = cells[5].match(BRACKET_TAG_PATTERN)

    const liveNone = NONE_PATTERN.test(cells[4])
    const liveFiles = [...cells[4].matchAll(BACKTICK_PATH_PATTERN)].map((m) => m[1])
    const liveIds = [...new Set([...cells[4].matchAll(LIVE_ID_PATTERN)].map((m) => m[0]))]

    rows.push({
      feature,
      uc,
      componentFile: componentPaths[0],
      componentTagMismatch: componentTag !== null && componentTag[1] !== tag,
      tag,
      liveFiles,
      liveIds,
      liveNone,
      e2eFile: e2ePaths[0],
      e2eTagMismatch: e2eTag !== null && e2eTag[1] !== tag,
    })
  }
  return rows
}

function hasPositiveTag(content, tag) {
  return new RegExp(`\\[${escapeRegExp(tag)}\\](?! negative)`).test(content)
}

function hasNegativeTag(content, tag) {
  return content.includes(`[${tag} negative]`)
}

function hasPositiveScenario(content, id) {
  return new RegExp(`${escapeRegExp(id)}(?![\\d])(?! negative)`).test(content)
}

function hasNegativeScenario(content, id) {
  return content.includes(`${id} negative`)
}

/**
 * Check every row against file contents. readFile maps a repo-relative path
 * to its text, or null when the file does not exist. Returns
 * { results, missing, pending, features, blockers }.
 */
export function checkGranularity(rows, readFile, allLiveFiles = []) {
  const results = []
  const missing = []
  const pending = []
  const blockers = []

  const existingLive = allLiveFiles.filter((file) => readFile(file) !== null)
  // Ids claimed only by rows whose named suites do not exist yet.
  const pendingIds = new Set(
    rows
      .filter((row) => !row.liveNone && row.liveFiles.length > 0 && row.liveFiles.every((file) => readFile(file) === null))
      .flatMap((row) => row.liveIds),
  )

  for (const row of rows) {
    if (row.componentTagMismatch === true || row.e2eTagMismatch === true) {
      blockers.push(`${row.uc} table tag disagrees with its scenario cell`)
    }

    const componentContent = readFile(row.componentFile)
    const componentPositive =
      componentContent !== null && hasPositiveTag(componentContent, row.tag)
    const componentNegative =
      componentContent !== null && hasNegativeTag(componentContent, row.tag)
    if (!componentPositive) {
      missing.push({ uc: row.uc, tier: "component", polarity: "positive" })
    }
    if (!componentNegative) {
      missing.push({ uc: row.uc, tier: "component", polarity: "negative" })
    }

    const liveScopeOf = (target) => {
      const namedExisting = target.liveFiles.filter((file) => readFile(file) !== null)
      return target.liveFiles.length > 0 ? namedExisting : existingLive
    }
    const effectiveIdsOf = (target) => target.liveIds.filter((id) => !pendingIds.has(id))
    row.liveScope = liveScopeOf(row)
    row.effectiveLiveIds = effectiveIdsOf(row)

    let livePositive = false
    let liveNegative = false
    let livePending = false
    if (row.liveNone) {
      livePositive = true
      liveNegative = true
    } else {
      const scope = row.liveScope
      const effectiveIds = row.effectiveLiveIds
      if (effectiveIds.length === 0) {
        livePending = true
        const names = row.liveFiles.length > 0 ? row.liveFiles.join(", ") : row.liveIds.join(", ")
        pending.push({ uc: row.uc, reason: `live scenario tagged only by a suite that does not exist yet: ${names}` })
      } else {
        livePositive = effectiveIds.some((id) =>
          scope.some((file) => hasPositiveScenario(readFile(file) ?? "", id)),
        )
        liveNegative = effectiveIds.some((id) =>
          scope.some((file) => hasNegativeScenario(readFile(file) ?? "", id)),
        )
        if (!livePositive) {
          missing.push({ uc: row.uc, tier: "live", polarity: "positive" })
        }
        if (!liveNegative) {
          missing.push({ uc: row.uc, tier: "live", polarity: "negative" })
        }
      }
    }

    const e2eContent = readFile(row.e2eFile)
    const e2ePositive = e2eContent !== null && hasPositiveTag(e2eContent, row.tag)
    const e2eNegative = e2eContent !== null && hasNegativeTag(e2eContent, row.tag)
    if (!e2ePositive) {
      missing.push({ uc: row.uc, tier: "e2e", polarity: "positive" })
    }
    if (!e2eNegative) {
      missing.push({ uc: row.uc, tier: "e2e", polarity: "negative" })
    }

    results.push({
      uc: row.uc,
      component: { positive: componentPositive, negative: componentNegative },
      live: { positive: livePositive, negative: liveNegative, pending: livePending },
      e2e: { positive: e2ePositive, negative: e2eNegative },
    })
  }

  const features = []
  const byFeature = new Map()
  for (const row of rows) {
    if (!byFeature.has(row.feature)) byFeature.set(row.feature, [])
    byFeature.get(row.feature).push(row)
  }
  for (const [feature, featureRows] of byFeature) {
    const coverable = featureRows.filter((row) => !row.liveNone && row.effectiveLiveIds.length > 0)
    const covering = [
      ...new Set(
        coverable.flatMap((row) =>
          row.liveScope.filter((file) =>
            row.effectiveLiveIds.some(
              (id) =>
                hasPositiveScenario(readFile(file) ?? "", id) ||
                hasNegativeScenario(readFile(file) ?? "", id),
            ),
          ),
        ),
      ),
    ].sort()
    const depTags = [
      ...new Set(
        covering.flatMap((file) => {
          const content = readFile(file) ?? ""
          return [...content.matchAll(DEP_TAG_PATTERN)].map((m) => m[1])
        }),
      ),
    ].sort()
    features.push({ feature, suites: covering, depTags })
    if (coverable.length === 0) continue
    if (covering.length === 0 || depTags.length === 0) {
      blockers.push(`${feature} has no dep-tagged live suite`)
    }
  }

  return { results, missing, pending, features, blockers }
}

/**
 * Check coverage configs keep the 100 % gate. readConfig maps a
 * repo-relative path to its text, or null when absent. Returns
 * { checked, problems }.
 */
export function checkCoverageThresholds(readConfig) {
  const checked = []
  const problems = []
  let unitSeen = false
  for (const name of COVERAGE_CONFIGS) {
    const content = readConfig(name)
    if (content === null) continue
    checked.push(name)
    if (name === "bunfig.coverage.toml") unitSeen = true
    const lines = content.match(/lines\s*=\s*([\d.]+)/)
    const functions = content.match(/functions\s*=\s*([\d.]+)/)
    if (lines?.[1] !== "1.0" || functions?.[1] !== "1.0") {
      problems.push(`${name} does not gate lines = 1.0, functions = 1.0`)
    }
  }
  if (!unitSeen) {
    problems.push("bunfig.coverage.toml is missing")
  }
  return { checked, problems }
}

function listTestFiles(directory, prefix) {
  const out = []
  const walk = (dir, rel) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (entry.isDirectory()) {
        walk(join(dir, entry.name), `${rel}${entry.name}/`)
      } else if (entry.name.endsWith(".test.ts")) {
        out.push(`${rel}${entry.name}`)
      }
    }
  }
  try {
    walk(directory, prefix)
  } catch {
    return []
  }
  return out.sort()
}

function cell(value) {
  return value === "pending" ? "pending" : value ? "yes" : "no"
}

async function main() {
  const root = dirname(dirname(fileURLToPath(import.meta.url)))
  const designDir = join(root, "docs", "design")
  let candidates
  try {
    candidates = readdirSync(designDir).filter((name) => PRODUCT_TREE_PATTERN.test(name))
  } catch (error) {
    console.error(`error: cannot list docs/design: ${error.message}`)
    process.exitCode = 2
    return
  }
  if (candidates.length !== 1) {
    console.error(`error: expected exactly one product tree, found ${candidates.length}`)
    process.exitCode = 2
    return
  }
  const table = readFileSync(join(designDir, candidates[0]), "utf8")
  let rows
  try {
    rows = parseUseCaseTable(table)
  } catch (error) {
    console.error(`error: ${error.message}`)
    process.exitCode = 2
    return
  }
  if (rows.length !== EXPECTED_ROWS) {
    console.error(`error: expected ${EXPECTED_ROWS} use-case rows, found ${rows.length}`)
    process.exitCode = 2
    return
  }

  const readFile = (relative) => {
    try {
      return readFileSync(join(root, relative), "utf8")
    } catch {
      return null
    }
  }

  const allLiveFiles = listTestFiles(join(root, "tests", "live"), "tests/live/")
  const { results, missing, pending, features, blockers } = checkGranularity(rows, readFile, allLiveFiles)
  const coverage = checkCoverageThresholds(readFile)

  console.log("use case | tier | positive | negative")
  for (const result of results) {
    console.log(
      `${result.uc} | component | ${cell(result.component.positive)} | ${cell(result.component.negative)}`,
    )
    console.log(
      `${result.uc} | live | ${result.live.pending ? "pending" : cell(result.live.positive)} | ${result.live.pending ? "pending" : cell(result.live.negative)}`,
    )
    console.log(`${result.uc} | e2e | ${cell(result.e2e.positive)} | ${cell(result.e2e.negative)}`)
  }
  if (pending.length > 0) {
    console.log(`pending: ${pending.length}`)
    for (const item of pending) {
      console.log(`pending ${item.uc} ${item.reason}`)
    }
  }
  for (const feature of features) {
    console.log(
      `feature ${feature.feature} live suites: ${feature.suites.join(", ") || "(none)"} [${feature.depTags.map((tag) => `dep:${tag}`).join(", ") || "no dep tags"}]`,
    )
  }
  if (coverage.problems.length === 0) {
    console.log(`coverage: ok (${coverage.checked.join(", ")})`)
  } else {
    for (const problem of coverage.problems) {
      console.log(`coverage problem: ${problem}`)
    }
  }
  for (const blocker of blockers) {
    console.log(`blocker: ${blocker}`)
  }
  console.log(`missing: ${missing.length}`)
  for (const item of missing) {
    console.log(`${item.uc} ${item.tier} ${item.polarity}`)
  }

  if (coverage.problems.length > 0) {
    process.exitCode = 2
    return
  }
  process.exitCode = missing.length > 0 || blockers.length > 0 ? 1 : 0
}

if (import.meta.main) {
  await main()
}
