/** A store failed a post-cleanup check, so its cleanup transaction was rolled back. */
export class CleanupVerificationError extends Error {
  readonly _tag = "CleanupVerificationError"

  constructor(
    readonly storePath: string,
    readonly failures: readonly string[],
  ) {
    super(`${storePath} failed cleanup verification (${failures.join(", ")}); the store was left unchanged`)
    this.name = "CleanupVerificationError"
  }
}
