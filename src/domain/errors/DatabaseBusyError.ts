/** A store stayed busy through every bounded attempt of an online operation. */
export class DatabaseBusyError extends Error {
  readonly _tag = "DatabaseBusyError"

  constructor(
    readonly storePath: string,
    readonly operation: string,
    readonly attempts: number,
  ) {
    super(`${storePath} is busy during ${operation} after ${attempts} attempts; the cleanup and its backup were kept`)
    this.name = "DatabaseBusyError"
  }
}
