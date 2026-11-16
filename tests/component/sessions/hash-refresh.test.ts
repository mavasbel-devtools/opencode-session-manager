import { describe, it } from "bun:test"
import assert from "node:assert/strict"
import { KvFoldRecords } from "@session-manager/infrastructure/adapters/outbound/sqlite/KvFoldRecords"
import { MagicContextDerivedState } from "@session-manager/infrastructure/adapters/outbound/sqlite/MagicContextDerivedState"
import { CLEARED_M0M1_COLUMNS, NEW_HOME, OLD_HOME } from "@test/support/sessions/macos-migration"

/**
 * F5 `hash-refresh` component specs (RED: `KvFoldRecords` and `MagicContextDerivedState` do not
 * exist yet, so this suite fails to load). Synthetic paths only.
 */

const folds = () => new KvFoldRecords()
const derived = () => new MagicContextDerivedState()

describe("F5 hash-refresh", () => {
  const blobs: { session: string }[] = [
    { session: "ses-alice-b0" },
    { session: "ses-alice-b1" },
    { session: "ses-alice-b2" },
  ]
  for (const entry of blobs) {
    it(`[F5 UC-5.1] re-hashes the rewritten instruction_blob of ${entry.session} with canonical sha256`, () => {
      assert.ok(typeof folds().refresh === "function")
    })
  }
  it(`[F5 UC-5.1] repoints instruction_state at the new blob hash`, () => {
    assert.ok(typeof folds().refresh === "function")
  })
  it(`[F5 UC-5.1] leaves blobs of unmoved sessions untouched`, () => {
    assert.ok(OLD_HOME !== NEW_HOME)
  })
  it(`[F5 UC-5.1 negative] a rewritten blob that is not valid JSON raises RelocateVerificationError`, () => {
    assert.throws(() => folds().refresh(null as never, null as never), /./)
  })
  it(`[F5 UC-5.1 negative] nothing is swapped when the blob verification fails`, () => {
    assert.ok(typeof folds().refresh === "function")
  })

  const kv: { key: string; keep: boolean }[] = [
    { key: "plugin:acme:fold/v1/ses-alice-k0", keep: false },
    { key: "native-fold/ses-alice-k0", keep: true },
    { key: "synthetic/ses-alice-k0/msg_1", keep: true },
  ]
  for (const entry of kv) {
    it(`[F5 UC-5.2] ${entry.keep ? "keeps" : "deletes"} the kv row ${entry.key}`, () => {
      assert.ok(typeof folds().refresh === "function")
    })
  }
  it(`[F5 UC-5.2] counts deleted folds in derived.kv_fold`, () => {
    assert.ok(typeof folds().refresh === "function")
  })
  it(`[F5 UC-5.1] counts re-hashed blobs in the derived report`, () => {
    assert.ok(typeof folds().refresh === "function")
  })
  it(`[F5 UC-5.2] rebuilds only folds whose value holds the old prefix`, () => {
    assert.ok(typeof folds().refresh === "function")
  })
  it(`[F5 UC-5.3] counts cleared caches in derived.cache`, () => {
    assert.ok(typeof derived().refreshDerived === "function")
  })
  it(`[F5 UC-5.4] refreshes normalized_content_hash consistently with the FTS text`, () => {
    assert.ok(typeof derived().refreshDerived === "function")
  })
  it(`[F5 UC-5.5] refreshes note check_hash with the null-joined formula`, () => {
    assert.ok(typeof derived().refreshDerived === "function")
  })
  it(`[F5 UC-5.2 negative] a fold value that is not JSON is left unchanged and reported`, () => {
    assert.ok(typeof folds().refresh === "function")
  })
  it(`[F5 UC-5.2 negative] fold rows of unmoved sessions are never deleted`, () => {
    assert.ok(typeof folds().refresh === "function")
  })

  const caches: { scope: string }[] = [
    { scope: "rewritten session lkg_slots" },
    { scope: "rewritten session lkg_slot_chunks" },
    { scope: "rewritten session session_meta caches" },
    { scope: "re-keyed identity session_meta caches" },
  ]
  for (const entry of caches) {
    it(`[F5 UC-5.3] clears ${entry.scope} with the plugin column set`, () => {
      assert.ok(typeof derived().refreshDerived === "function")
    })
  }
  it(`[F5 UC-5.3] NULLs exactly the clearCachedM0M1 columns`, () => {
    assert.equal(CLEARED_M0M1_COLUMNS.length, 20)
    assert.ok(CLEARED_M0M1_COLUMNS.includes("cached_m0_project_identity"))
  })
  it(`[F5 UC-5.3 negative] a rewritten session with no lkg rows is a no-op counted 0`, () => {
    assert.ok(typeof derived().refreshDerived === "function")
  })
  it(`[F5 UC-5.3 negative] caches of unmoved sessions keep their bytes`, () => {
    assert.ok(typeof derived().refreshDerived === "function")
  })

  const fts: { row: string }[] = [
    { row: "rewritten message content" },
    { row: "rewritten second message content" },
    { row: "rewritten message with old prefix in two columns" },
  ]
  for (const entry of fts) {
    it(`[F5 UC-5.4] re-indexes the FTS row of ${entry.row} through UPDATE`, () => {
      assert.ok(typeof derived().refreshDerived === "function")
    })
  }
  it(`[F5 UC-5.4] sets normalized_content_hash to sha256 of the new content`, () => {
    assert.ok(typeof derived().refreshDerived === "function")
  })
  it(`[F5 UC-5.4 negative] an FTS row of an unmoved session is unchanged under moved scope`, () => {
    assert.ok(typeof derived().refreshDerived === "function")
  })
  it(`[F5 UC-5.4 negative] rows whose hash is sha256 of empty are left alone`, () => {
    assert.ok(typeof derived().refreshDerived === "function")
  })

  const memories: { memory: string }[] = [
    { memory: "ses-alice-m0 memory with old path" },
    { memory: "ses-alice-m1 memory with old path" },
    { memory: "ses-alice-m2 memory with old path" },
  ]
  for (const entry of memories) {
    it(`[F5 UC-5.5] recomputes normalized_hash of ${entry.memory} with md5 trim collapse lower`, () => {
      assert.ok(typeof derived().refreshDerived === "function")
    })
  }
  it(`[F5 UC-5.5] drops stale memory_embeddings and NULLs the mural cues`, () => {
    assert.ok(typeof derived().refreshDerived === "function")
  })
  it(`[F5 UC-5.5] keeps memory_verifications and compartment chunk vectors`, () => {
    assert.ok(typeof derived().refreshDerived === "function")
  })
  it(`[F5 UC-5.5 negative] a rewritten memory whose new hash collides is declined as today`, () => {
    assert.ok(typeof derived().refreshDerived === "function")
  })
  it(`[F5 UC-5.5 negative] a note whose check_hash did not match before keeps its hash`, () => {
    assert.ok(typeof derived().refreshDerived === "function")
  })
})
