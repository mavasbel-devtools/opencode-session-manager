/** Blanks out a JSONC text's comments, keeping strings intact (a `//` inside a string stays). */
export function stripComments(text: string): string {
  let out = ""
  let index = 0
  let inString = false
  while (index < text.length) {
    const char = text[index]!
    const next = text[index + 1]
    if (inString) {
      out += char
      if (char === "\\") {
        out += next ?? ""
        index += 2
        continue
      }
      if (char === '"') inString = false
      index += 1
    } else if (char === '"') {
      inString = true
      out += char
      index += 1
    } else if (char === "/" && next === "/") {
      // Stryker disable next-line EqualityOperator: equivalent — at the end of the text the extra step reads undefined, changes no output, and exits.
      while (index < text.length && text[index] !== "\n") index += 1
    } else if (char === "/" && next === "*") {
      const end = text.indexOf("*/", index + 2)
      index = end === -1 ? text.length : end + 2
    } else {
      out += char
      index += 1
    }
  }
  return out
}

export const MAGIC_CONTEXT_PACKAGE = "@cortexkit/opencode-magic-context"

/** The variables `{env:NAME}` reads: those of the running program, as OpenCode's config loader reads them. */
export type EntryEnvironment = Readonly<Record<string, string | undefined>>

/**
 * `value` with every `{env:NAME}` replaced by NAME's value, or by nothing when NAME is unset or
 * empty: OpenCode's own substitution (packages/core/src/config/variable.ts, `ConfigVariable.substitute`).
 */
export function expandEnv(value: string, env: EntryEnvironment): string {
  return value.replace(/\{env:([^}]+)\}/g, (_, name: string) => env[name] || "")
}

/** An entry as OpenCode reads it, with repeated `/` collapsed so it compares equal to joined folder paths. */
function readEntry(value: string, env: EntryEnvironment): string {
  const expanded = expandEnv(value, env)
  return expanded.startsWith("/") ? expanded.replace(/\/{2,}/g, "/") : expanded
}

/** `absolute` written like `previous`: keeps a leading `{env:NAME}` when `absolute` lies under NAME's value. */
function inEntryForm(previous: string, absolute: string, env: EntryEnvironment): string {
  const reference = /^\{env:([^}]+)\}/.exec(previous)
  if (reference === null) return absolute
  const prefix = (env[reference[1]!] || "").replace(/\/+$/, "")
  return prefix !== "" && absolute.startsWith(`${prefix}/`) ? `${reference[0]}${absolute.slice(prefix.length)}` : absolute
}

/** A string literal of a JSONC text (outside comments): its value and where its quotes are. */
export interface StringLiteral {
  readonly value: string
  readonly start: number
  readonly end: number
}

/** Every string literal outside comments, in order. */
export function stringLiterals(text: string): StringLiteral[] {
  const found: StringLiteral[] = []
  let index = 0
  // Stryker disable next-line EqualityOperator: equivalent — at the end of the text the extra step reads undefined, changes no output, and exits.
  while (index < text.length) {
    const char = text[index]!
    const next = text[index + 1]
    if (char === "/" && next === "/") {
      // Stryker disable next-line EqualityOperator: equivalent — at the end of the text the extra step reads undefined, changes no output, and exits.
      while (index < text.length && text[index] !== "\n") index += 1
    } else if (char === "/" && next === "*") {
      const end = text.indexOf("*/", index + 2)
      index = end === -1 ? text.length : end + 2
    } else if (char === '"') {
      let j = index + 1
      // Stryker disable next-line EqualityOperator: equivalent — at the end of the text the extra step reads undefined, changes no output, and exits.
      while (j < text.length && text[j] !== '"') j += text[j] === "\\" ? 2 : 1
      // An unterminated string ends the scan: nothing after it can be read as JSONC.
      if (j >= text.length) break
      const raw = text.slice(index, j + 1)
      found.push({ value: JSON.parse(raw) as string, start: index, end: j + 1 })
      index = j + 1
    } else {
      index += 1
    }
  }
  return found
}

/** Whether a plugin entry names Magic Context: the npm package (with or without `@<spec>`) or a folder holding it. */
export function isMagicContextEntry(value: string): boolean {
  return value === MAGIC_CONTEXT_PACKAGE || value.startsWith(`${MAGIC_CONTEXT_PACKAGE}@`) || (value.startsWith("/") && value.endsWith(`/${MAGIC_CONTEXT_PACKAGE}`))
}

/** Every Magic Context entry of opencode.jsonc. */
export function magicContextEntries(opencodeJsonc: string, env: EntryEnvironment): StringLiteral[] {
  return stringLiterals(opencodeJsonc).filter((literal) => isMagicContextEntry(readEntry(literal.value, env)))
}

/**
 * What OpenCode is configured to load, from opencode.jsonc: the version spec of an npm entry
 * (`0.47.0`; `latest` for a bare package name), or the absolute folder of a path entry;
 * `null` when the plugin is not configured.
 */
export function pinnedMagicContext(opencodeJsonc: string, env: EntryEnvironment): string | null {
  const entry = magicContextEntries(opencodeJsonc, env)[0]
  if (entry === undefined) return null
  const value = readEntry(entry.value, env)
  if (value.startsWith("/")) return value
  return value === MAGIC_CONTEXT_PACKAGE ? "latest" : value.slice(MAGIC_CONTEXT_PACKAGE.length + 1)
}

/**
 * opencode.jsonc with its one Magic Context entry set to `value`, every other byte (comments,
 * layout) unchanged; `null` when there is not exactly one entry.
 */
export function replaceMagicContextEntry(opencodeJsonc: string, value: string, env: EntryEnvironment): string | null {
  const entries = magicContextEntries(opencodeJsonc, env)
  if (entries.length !== 1) return null
  const [entry] = entries as [StringLiteral]
  return `${opencodeJsonc.slice(0, entry.start)}${JSON.stringify(inEntryForm(entry.value, value, env))}${opencodeJsonc.slice(entry.end)}`
}

/** The raw entry value (`@cortexkit/opencode-magic-context@0.49.19` or a folder), or null: expanded, as OpenCode reads it. */
export function magicContextEntry(opencodeJsonc: string, env: EntryEnvironment): string | null {
  const literal = magicContextEntries(opencodeJsonc, env)[0]
  return literal === undefined ? null : readEntry(literal.value, env)
}

/** A top-level numeric setting of magic-context.jsonc (`execute_threshold_percentage`), if set as a number. */
export function numericSetting(jsonc: string, key: string): number | null {
  const match = stripComments(jsonc).match(new RegExp(`"${key}"\\s*:\\s*(-?\\d+(?:\\.\\d+)?)`))
  if (match === null) return null
  return Number(match[1])
}
