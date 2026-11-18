/** Outbound port: one structured line per restore-guard decision, for a local field capture. */
export interface RestoreDiagnosticsPort {
  record(event: Readonly<Record<string, unknown>>): void
}
