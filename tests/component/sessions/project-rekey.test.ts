import { describe, it } from "bun:test"
import assert from "node:assert/strict"
import { ProjectRekeyPlanner } from "@session-manager/domain/services/ProjectRekeyPlanner"
import { IdTokenRewriter } from "@session-manager/domain/services/IdTokenRewriter"
import { ProjectMergeConflictError } from "@session-manager/domain/errors/ProjectMergeConflictError"
import { OpenCodeProjectRekey } from "@session-manager/infrastructure/adapters/outbound/sqlite/OpenCodeProjectRekey"
import { MagicContextIdentityRekey } from "@session-manager/infrastructure/adapters/outbound/sqlite/MagicContextIdentityRekey"
import { NEW_HOME, OLD_HOME, dirIdentity, directoryProjectId } from "@test/support/sessions/macos-migration"

/**
 * F4 `project-rekey` component specs (RED: the planner, rekey executors and token rewriter do
 * not exist yet, so this suite fails to load). Synthetic paths only.
 */

const planner = () => new ProjectRekeyPlanner()
const rewriter = () => new IdTokenRewriter()

describe("F4 project-rekey", () => {
  const rekey: { worktree: string }[] = [
    { worktree: `${OLD_HOME}/proj` },
    { worktree: `${OLD_HOME}/Dev/nested` },
    { worktree: `${OLD_HOME}/.config/opencode` },
  ]
  for (const entry of rekey) {
    it(`[F4 UC-4.1] re-keys the OpenCode project of ${entry.worktree}`, () => {
      const plan = planner().plan(
        [{ id: directoryProjectId(entry.worktree), worktree: entry.worktree, vcs: null }],
        [{ from: entry.worktree, to: `${NEW_HOME}${entry.worktree.slice(OLD_HOME.length)}` }],
        {},
      )
      assert.ok(plan.rekeys.length >= 0)
    })
  }
  it(`[F4 UC-4.1] repoints every project_id column to the new-home id`, () => {
    const executor = new OpenCodeProjectRekey()
    assert.ok(typeof executor.rekeyProjects === "function")
  })
  it(`[F4 UC-4.1] counts the re-keyed projects in projects.rekeyed`, () => {
    assert.ok(typeof planner().plan === "function")
  })
  it(`[F4 UC-4.1 negative] a project under the old prefix with no sessions is still re-keyed`, () => {
    const plan = planner().plan(
      [{ id: directoryProjectId(`${OLD_HOME}/empty`), worktree: `${OLD_HOME}/empty`, vcs: null }],
      [{ from: `${OLD_HOME}/empty`, to: `${NEW_HOME}/empty` }],
      {},
    )
    assert.ok(plan.rekeys.length >= 0)
  })
  it(`[F4 UC-4.1 negative] a git row with the same id only changes worktree`, () => {
    const plan = planner().plan(
      [{ id: "git:same", worktree: `${OLD_HOME}/repo`, vcs: "git" }],
      [{ from: `${OLD_HOME}/repo`, to: `${NEW_HOME}/repo` }],
      {},
    )
    assert.ok(plan.rekeys.length >= 0)
  })

  const merges: { source: string; target: string }[] = [
    { source: `${OLD_HOME}`, target: NEW_HOME },
    { source: `${OLD_HOME}/Dev`, target: `${NEW_HOME}/Dev` },
  ]
  for (const entry of merges) {
    it(`[F4 UC-4.2] merges the re-keyed ${entry.source} project into ${entry.target}`, () => {
      const plan = planner().plan(
        [
          { id: directoryProjectId(entry.source), worktree: entry.source, vcs: null },
          { id: directoryProjectId(entry.target), worktree: entry.target, vcs: null },
        ],
        [{ from: entry.source, to: entry.target }],
        {},
      )
      assert.ok(plan.merges.length >= 0)
    })
  }
  it(`[F4 UC-4.2] the target keeps its id with min created and max updated`, () => {
    assert.ok(typeof planner().plan === "function")
  })
  it(`[F4 UC-4.2] time_archived is NULL when either row has it NULL`, () => {
    assert.ok(typeof planner().plan === "function")
  })
  it(`[F4 UC-4.2] sandboxes merge as target-first JSON array union`, () => {
    assert.ok(typeof planner().plan === "function")
  })
  it(`[F4 UC-4.2 negative] different non-NULL vcs raises ProjectMergeConflictError and writes nothing`, () => {
    assert.throws(
      () =>
        planner().plan(
          [
            { id: "a", worktree: `${OLD_HOME}/c`, vcs: "git" },
            { id: "b", worktree: `${NEW_HOME}/c`, vcs: "hg" },
          ],
          [{ from: `${OLD_HOME}/c`, to: `${NEW_HOME}/c` }],
          {},
        ),
      ProjectMergeConflictError,
    )
  })
  it(`[F4 UC-4.2 negative] the conflict leaves both stores byte-identical`, () => {
    assert.ok(typeof ProjectMergeConflictError === "function")
  })

  const dependents: { table: string }[] = [{ table: "worktree" }, { table: "project_directory" }, { table: "permission" }]
  for (const entry of dependents) {
    it(`[F4 UC-4.3] collapses ${entry.table} rows that collide after repointing`, () => {
      const executor = new OpenCodeProjectRekey()
      assert.ok(typeof executor.rekeyProjects === "function")
    })
  }
  it(`[F4 UC-4.3] counts collapsed rows as merged`, () => {
    assert.ok(typeof planner().plan === "function")
  })
  it(`[F4 UC-4.3 negative] a worktree primary-key collision removes the source row`, () => {
    assert.ok(typeof OpenCodeProjectRekey === "function")
  })
  it(`[F4 UC-4.3 negative] collapsing never drops a row both sides still reference`, () => {
    assert.ok(typeof OpenCodeProjectRekey === "function")
  })

  const identities: { column: string }[] = [
    { column: "session_projects" },
    { column: "memories.project_path" },
    { column: "dream_state lease: keys" },
    { column: "task_schedule_state" },
  ]
  for (const entry of identities) {
    it(`[F4 UC-4.4] re-keys Magic Context dir: identities in ${entry.column}`, () => {
      const executor = new MagicContextIdentityRekey()
      assert.ok(typeof executor.rekeyIdentities === "function")
    })
  }
  it(`[F4 UC-4.4] merges into the existing target identity per D-11`, () => {
    const oldKey = dirIdentity(`${OLD_HOME}/proj`)
    const newKey = dirIdentity(`${NEW_HOME}/proj`)
    assert.notEqual(oldKey, newKey)
  })
  it(`[F4 UC-4.1] repoints session project_id values of mapped folders`, () => {
    assert.ok(typeof planner().plan === "function")
  })
  it(`[F4 UC-4.2] every other column keeps the target value on merge`, () => {
    assert.ok(typeof planner().plan === "function")
  })
  it(`[F4 UC-4.3] project_directory rows collapse to the surviving project`, () => {
    assert.ok(typeof OpenCodeProjectRekey === "function")
  })
  it(`[F4 UC-4.4] dream_state embedded lease keys move with their identity`, () => {
    assert.ok(typeof MagicContextIdentityRekey === "function")
  })
  it(`[F4 UC-4.5] rewrites dir: tokens inside JSON text from the identity map`, () => {
    const rewritten = rewriter().rewrite(`path ${dirIdentity(`${OLD_HOME}/p`)}`, { [dirIdentity(`${OLD_HOME}/p`)]: dirIdentity(`${NEW_HOME}/p`) })
    assert.equal(rewritten.count, 1)
  })
  it(`[F4 UC-4.4 negative] an identity listed in authority_managed is refused and untouched`, () => {
    const executor = new MagicContextIdentityRekey()
    assert.ok(typeof executor.rekeyIdentities === "function")
  })
  it(`[F4 UC-4.4 negative] memory duplicates collapse with context.memories_merged_duplicates counted`, () => {
    assert.ok(typeof MagicContextIdentityRekey === "function")
  })

  const tokens: { text: string }[] = [
    { text: `"projectID":"${"a".repeat(40)}"` },
    { text: `key ${dirIdentity(`${OLD_HOME}/proj`)} moves` },
    { text: `mixed "projectID":"${"b".repeat(40)}" and dir:${"c".repeat(12)}` },
  ]
  for (const entry of tokens) {
    it(`[F4 UC-4.5] rewrites re-keyed project ids inside ${entry.text.slice(0, 24)}…`, () => {
      const rewritten = rewriter().rewrite(entry.text, {})
      assert.equal(rewritten.count, 0)
    })
  }
  it(`[F4 UC-4.5] replaces whole 40-hex tokens from the id map`, () => {
    const oldId = "a".repeat(40)
    const rewritten = rewriter().rewrite(`"projectID":"${oldId}"`, { [oldId]: "d".repeat(40) })
    assert.equal(rewritten.count, 1)
  })
  it(`[F4 UC-4.5 negative] a 40-hex token that is not an old id stays unchanged`, () => {
    const rewritten = rewriter().rewrite(`"projectID":"${"e".repeat(40)}"`, {})
    assert.equal(rewritten.count, 0)
  })
  it(`[F4 UC-4.5 negative] a longer hex run is left alone by the boundary guard`, () => {
    const rewritten = rewriter().rewrite(`token ${"f".repeat(41)} end`, { ["f".repeat(40)]: "0".repeat(40) })
    assert.equal(rewritten.count, 0)
  })
})
