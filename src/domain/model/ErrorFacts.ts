/**
 * The fields of a thrown value worth logging: the name, the `_tag` a tagged
 * error carries instead, the message, and its cause chain. Pure and total: a
 * non-object reads as its text, a getter that throws is skipped, and a chain
 * that loops stops at the first repeat, so a diagnostic never breaks a caller.
 */

export interface ErrorFactsValue {
  readonly name?: string
  readonly tag?: string
  readonly message?: string
  readonly causes: ReadonlyArray<{ readonly name?: string; readonly message?: string; readonly code?: string }>
}

/** How far down a cause chain a diagnostic reads. */
const MAX_CAUSES = 8

function read(value: object, key: string): unknown {
  try {
    return (value as Record<string, unknown>)[key]
  } catch {
    return undefined
  }
}

function text(value: object, key: string): string | undefined {
  const found = read(value, key)
  return typeof found === "string" ? found : undefined
}

function factsOf(value: object): { readonly name?: string; readonly message?: string; readonly code?: string } {
  const name = text(value, "name")
  const message = text(value, "message")
  const code = text(value, "code")
  return {
    ...(name !== undefined ? { name } : {}),
    ...(message !== undefined ? { message } : {}),
    ...(code !== undefined ? { code } : {}),
  }
}

export function errorFacts(error: unknown): ErrorFactsValue {
  if (typeof error !== "object" || error === null) return { message: String(error), causes: [] }
  const name = text(error, "name")
  const tag = text(error, "_tag")
  const message = text(error, "message")
  const causes: Array<{ readonly name?: string; readonly message?: string; readonly code?: string }> = []
  const seen = new Set<unknown>([error])
  let current: object = error
  for (let level = 0; level < MAX_CAUSES; level += 1) {
    const cause = read(current, "cause")
    if (typeof cause !== "object" || cause === null || seen.has(cause)) break
    seen.add(cause)
    causes.push(factsOf(cause))
    current = cause
  }
  return {
    ...(name !== undefined ? { name } : {}),
    ...(tag !== undefined ? { tag } : {}),
    ...(message !== undefined ? { message } : {}),
    causes,
  }
}
