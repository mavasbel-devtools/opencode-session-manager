/** `lsof` could not say who holds a store, so the write is refused instead of guessed (fail closed). */
export class HolderCheckUnavailableError extends Error {
  readonly _tag = "HolderCheckUnavailableError"

  constructor(executable: string, detail: string) {
    super(`cannot check the store holders with ${executable}: ${detail}`)
    this.name = "HolderCheckUnavailableError"
  }
}
