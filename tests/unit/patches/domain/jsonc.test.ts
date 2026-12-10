import { describe, expect, it } from "bun:test"
import {
  expandEnv,
  isMagicContextEntry,
  magicContextEntry,
  MAGIC_CONTEXT_PACKAGE,
  numericSetting,
  pinnedMagicContext,
  replaceMagicContextEntry,
  stringLiterals,
  stripComments,
} from "@session-manager/domain/services/Jsonc"

describe("stripComments", () => {
  it("removes line and block comments but keeps strings intact", () => {
    const text = '{ "url": "http://x//y", // tail\n /* block */ "q": "a\\"//b" }'
    expect(stripComments(text)).toBe('{ "url": "http://x//y", \n  "q": "a\\"//b" }')
  })

  it("drops an unterminated block comment to the end", () => {
    expect(stripComments('{"a": 1} /* open')).toBe('{"a": 1} ')
  })

  it("reads a line comment that runs to the end of the text", () => {
    expect(stripComments('{"a": 1} // tail')).toBe('{"a": 1} ')
  })

  it("keeps slashes and stars that open no comment", () => {
    expect(stripComments("a/b")).toBe("a/b")
    expect(stripComments("a*b")).toBe("a*b")
    expect(stripComments("a*/*b+c")).toBe("a*")
  })
})

describe("pinnedMagicContext", () => {
  it("reads a pinned version", () => {
    expect(pinnedMagicContext('{ "plugins": ["@cortexkit/opencode-magic-context@0.47.0", {"package": "x"}], }', {})).toBe("0.47.0")
  })

  it("reads a bare package name as latest, ignoring commented-out entries", () => {
    const text = '{\n  // "@cortexkit/opencode-magic-context@0.45.0",\n  "plugins": ["@cortexkit/opencode-magic-context"]\n}'
    expect(pinnedMagicContext(text, {})).toBe("latest")
  })

  it("is null when Magic Context is not configured", () => {
    expect(pinnedMagicContext('{ "plugins": ["other"] }', {})).toBeNull()
  })

  it("reads a version spec containing a repeated slash", () => {
    expect(pinnedMagicContext('{ "plugins": ["@cortexkit/opencode-magic-context@a//b"] }', {})).toBe("a//b")
  })
})

describe("numericSetting", () => {
  it("reads integers, decimals and negatives, not commented values", () => {
    expect(numericSetting('{ /* "x": 1, */ "x": 13, }', "x")).toBe(13)
    expect(numericSetting('{ "x": -2.5 }', "x")).toBe(-2.5)
    expect(numericSetting('{ // "x": 13\n }', "x")).toBeNull()
    expect(numericSetting('{ "x": { "default": 40 } }', "x")).toBeNull()
  })
})

describe("the Magic Context entry", () => {
  const FOLDER = "/home/u/.local/share/opencode-magic-context-patches/installs/1.0.0/node_modules/@cortexkit/opencode-magic-context"
  const config = (entry: string) => `{\n  // "@cortexkit/opencode-magic-context@0.1.0"\n  /* "${FOLDER}" */\n  "url": "a \\"q\\" // x",\n  "plugins": [\n    "${entry}", // pinned\n    { "package": "./plugins/other" },\n  ],\n}\n`

  it("finds string literals outside comments, with their positions, and stops at an unterminated one", () => {
    const text = '{ "a": "b\\"c" /* "x" */ } "open'
    expect(stringLiterals(text)).toEqual([
      { value: "a", start: 2, end: 5 },
      { value: 'b"c', start: 7, end: 13 },
    ])
    expect(stringLiterals('// "x"\n/* unterminated "y"')).toEqual([])
  })

  it("finds a string after a slash or star that opens no comment", () => {
    expect(stringLiterals('a/b "s"')).toEqual([{ value: "s", start: 4, end: 7 }])
    expect(stringLiterals('x*"s"')).toEqual([{ value: "s", start: 2, end: 5 }])
  })

  it("reads no string a block comment hides, even with an earlier close", () => {
    expect(stringLiterals('x*/*+ "s"')).toEqual([])
  })

  it("stops at a line comment that runs to the end of the text", () => {
    expect(stringLiterals("// tail")).toEqual([])
  })

  it("recognises the npm package, a pinned version and a folder holding it", () => {
    expect(["@cortexkit/opencode-magic-context", "@cortexkit/opencode-magic-context@1.0.0", FOLDER].map(isMagicContextEntry)).toEqual([true, true, true])
    expect(["@cortexkit/opencode-magic-contextual", "./node_modules/@cortexkit/opencode-magic-context", "/x/other"].map(isMagicContextEntry)).toEqual([false, false, false])
  })

  it("reads a folder entry as its absolute path", () => {
    expect(pinnedMagicContext(config(FOLDER), {})).toBe(FOLDER)
    expect(magicContextEntry(config(FOLDER), {})).toBe(FOLDER)
    expect(magicContextEntry("{}", {})).toBeNull()
  })

  it("replaces only the entry, keeping every other byte", () => {
    const before = config("@cortexkit/opencode-magic-context@0.49.19")
    expect(replaceMagicContextEntry(before, FOLDER, {})).toBe(config(FOLDER))
    expect(replaceMagicContextEntry(config(FOLDER), "@cortexkit/opencode-magic-context@0.49.19", {})).toBe(before)
  })

  it("refuses unless there is exactly one entry", () => {
    expect(replaceMagicContextEntry("{}", FOLDER, {})).toBeNull()
    expect(replaceMagicContextEntry('["@cortexkit/opencode-magic-context", "@cortexkit/opencode-magic-context@1"]', FOLDER, {})).toBeNull()
  })
})

describe("a {env:NAME} entry, as OpenCode reads it", () => {
  const HOME = "/home/u"
  const at = (version: string) => `{env:HOME}/parts/${version}/node_modules/${MAGIC_CONTEXT_PACKAGE}`
  const expanded = (version: string) => `${HOME}/parts/${version}/node_modules/${MAGIC_CONTEXT_PACKAGE}`
  const config = (entry: string) => `{\n  // the plugins\n  "plugins": [\n    "${entry}", // Magic Context\n  ],\n}\n`

  it("[UC-MCL-9] expands {env:NAME} like OpenCode: a set value, an unset or empty one to nothing, several references", () => {
    expect(expandEnv("{env:HOME}/x", { HOME })).toBe(`${HOME}/x`)
    expect(expandEnv("{env:MISSING}/x", {})).toBe("/x")
    expect(expandEnv("{env:EMPTY}/x", { EMPTY: "" })).toBe("/x")
    expect(expandEnv("{env:A}-{env:B}", { A: "1", B: "2" })).toBe("1-2")
    expect(expandEnv("plain", { HOME })).toBe("plain")
  })

  it("[UC-MCL-9] recognises and reads a {env:HOME} folder entry as its expanded folder", () => {
    expect(pinnedMagicContext(config(at("1.0.0")), { HOME })).toBe(expanded("1.0.0"))
    expect(magicContextEntry(config(at("1.0.0")), { HOME })).toBe(expanded("1.0.0"))
  })

  it("[UC-MCL-10] replaces a {env:HOME} entry keeping the prefix and every other byte", () => {
    expect(replaceMagicContextEntry(config(at("1.0.0")), expanded("2.0.0"), { HOME })).toBe(config(at("2.0.0")))
  })

  it("[UC-MCL-10] writes the absolute value when it lies outside the variable's folder, the variable is unset, or the entry has no prefix", () => {
    expect(replaceMagicContextEntry(config(at("1.0.0")), "/elsewhere/copy", { HOME })).toBe(config("/elsewhere/copy"))
    expect(replaceMagicContextEntry(config(at("1.0.0")), expanded("2.0.0"), {})).toBe(config(expanded("2.0.0")))
    const npm = config(MAGIC_CONTEXT_PACKAGE)
    expect(replaceMagicContextEntry(npm, expanded("2.0.0"), { HOME })).toBe(config(expanded("2.0.0")))
  })

  it("writes the absolute value when the variable is unset", () => {
    const previous = "{env:MISSING}/node_modules/@cortexkit/opencode-magic-context"
    const absolute = "Stryker was here!/node_modules/@cortexkit/opencode-magic-context"
    expect(replaceMagicContextEntry(config(previous), absolute, {})).toBe(config(absolute))
  })

  it("leaves a mid-string {env:} reference alone when writing the entry back", () => {
    const previous = "/pre/{env:HOME}/node_modules/@cortexkit/opencode-magic-context"
    expect(replaceMagicContextEntry(config(previous), "/home/u/x", { HOME })).toBe(config("/home/u/x"))
  })

  it("[UC-MCL-11N] an entry whose expansion is neither absolute nor the package is no entry", () => {
    expect(pinnedMagicContext(config("{env:MISSING}"), {})).toBeNull()
    expect(magicContextEntry(config("{env:MISSING}"), {})).toBeNull()
    expect(pinnedMagicContext(config(`relative-{env:HOME}`), { HOME })).toBeNull()
    expect(replaceMagicContextEntry(config("{env:MISSING}"), expanded("2.0.0"), {})).toBeNull()
  })

  it("[UC-MCL-9] a HOME ending in / reads as the same folder (repeated / collapsed) and is written back with the prefix", () => {
    expect(pinnedMagicContext(config(at("1.0.0")), { HOME: `${HOME}/` })).toBe(expanded("1.0.0"))
    expect(replaceMagicContextEntry(config(at("1.0.0")), expanded("2.0.0"), { HOME: `${HOME}/` })).toBe(config(at("2.0.0")))
  })

  it("collapses a doubly-slashed variable folder before writing the entry back", () => {
    expect(replaceMagicContextEntry(config(at("1.0.0")), expanded("2.0.0"), { HOME: `${HOME}//` })).toBe(config(at("2.0.0")))
  })
})
