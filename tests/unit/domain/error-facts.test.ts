import { describe, expect, it } from "bun:test"
import { errorFacts } from "@session-manager/domain/model/ErrorFacts"

/** A tagged error of the shape the TUI's session store throws. */
function taggedError(message: string, tag: string): Error {
  const error = new Error(message)
  ;(error as Error & { _tag: string })._tag = tag
  return error
}

describe("errorFacts", () => {
  it("reads a thrown string as its message", () => {
    expect(errorFacts("boom")).toEqual({ message: "boom", causes: [] })
  })

  it("reads name and message from a plain object, and nothing it was not given", () => {
    expect(errorFacts({ name: "TypeError", message: "x is not a function" })).toEqual({
      name: "TypeError",
      message: "x is not a function",
      causes: [],
    })
  })

  it("reads the _tag a tagged error carries", () => {
    expect(errorFacts(taggedError("Session not found: ses_gone", "SessionNotFoundError"))).toEqual({
      name: "Error",
      tag: "SessionNotFoundError",
      message: "Session not found: ses_gone",
      causes: [],
    })
  })

  it("follows a two-level cause chain", () => {
    const root = new Error("ECONNRESET")
    ;(root as Error & { code: string }).code = "ECONNRESET"
    const middle = new Error("sync failed", { cause: root })
    const top = new Error("reconnect failed", { cause: middle })
    expect(errorFacts(top)).toEqual({
      name: "Error",
      message: "reconnect failed",
      causes: [
        { name: "Error", message: "sync failed" },
        { name: "Error", message: "ECONNRESET", code: "ECONNRESET" },
      ],
    })
  })

  it("stops at eight causes of a twelve-level chain", () => {
    let error = new Error("level-0")
    for (let level = 1; level <= 12; level += 1) error = new Error(`level-${level}`, { cause: error })
    const facts = errorFacts(error)
    expect(facts.causes).toHaveLength(8)
    expect(facts.causes[0]).toEqual({ name: "Error", message: "level-11" })
    expect(facts.causes[7]).toEqual({ name: "Error", message: "level-4" })
  })

  it("stops on a cycle instead of looping forever", () => {
    const first = new Error("first")
    const second = new Error("second", { cause: first })
    ;(first as Error & { cause: unknown }).cause = second
    expect(errorFacts(second).causes).toEqual([{ name: "Error", message: "first" }])
    expect(errorFacts(first).causes).toEqual([{ name: "Error", message: "second" }])
  })

  it("does not throw when a getter throws", () => {
    const evil = Object.defineProperty({}, "message", {
      get() {
        throw new Error("nope")
      },
    })
    expect(errorFacts(evil)).toEqual({ causes: [] })
    const chained = Object.defineProperty(new Error("top"), "cause", {
      get() {
        throw new Error("nope")
      },
    })
    expect(errorFacts(chained)).toEqual({ name: "Error", message: "top", causes: [] })
  })
})
