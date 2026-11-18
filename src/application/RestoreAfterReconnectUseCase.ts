import { VERIFY_BACKOFF, decideRestore, type RestoreState, type RouteSample } from "@session-manager/domain/model/ReconnectRestore";
import type { RestoreAfterReconnectPort } from "@session-manager/domain/ports/inbound/RestoreAfterReconnectPort";
import type { RestoreDiagnosticsPort } from "@session-manager/domain/ports/outbound/RestoreDiagnosticsPort";
import type { SessionNavigatorPort, VerifyResult } from "@session-manager/domain/ports/outbound/SessionNavigatorPort";
import type { TimerPort } from "@session-manager/domain/ports/outbound/TimerPort";

/**
 * Restores the open session after a reconnect home-reset. The pure trigger
 * rule lives in the domain; this use case owns the async loop: on a verify
 * ask it waits out each VERIFY_BACKOFF delay through the timing port, then
 * checks the session still exists while the route is still home. `exists`
 * navigates back with a toast, `missing` stays quiet, and five `failed`
 * outcomes leave one info notice. A route out of home aborts the loop, and
 * dispose releases it.
 *
 * The optional diagnostics port only records what this loop decided; it never
 * changes a decision, a delay or a return.
 */
export class RestoreAfterReconnectUseCase implements RestoreAfterReconnectPort {
  private state: RestoreState = { lastSession: undefined, lastConnected: undefined, deleted: new Set<string>(), restoresBySession: [] };
  private home = false;
  private generation = 0;
  private released = false;

  constructor(
    private readonly navigator: SessionNavigatorPort,
    private readonly timer: TimerPort,
    private readonly diagnostics?: RestoreDiagnosticsPort,
  ) {}

  observeRoute(sample: RouteSample): void {
    this.home = sample.type === "home";
    const decision = decideRestore(this.state, { kind: "route", route: sample, at: Date.now() });
    this.state = decision.state;
    this.log({ kind: "route", route: sample, state: this.summary(), action: decision.action });
    if (decision.action !== "none" && "verify" in decision.action) {
      this.generation += 1;
      void this.restore(decision.action.verify, this.generation);
    }
  }

  observeConnected(at: number): void {
    const decision = decideRestore(this.state, { kind: "connected", at });
    this.state = decision.state;
    this.log({ kind: "connected", at, state: this.summary(), action: decision.action });
    if (decision.action !== "none" && "verify" in decision.action) {
      this.generation += 1;
      void this.restore(decision.action.verify, this.generation);
    }
  }

  observeDeleted(sessionID: string): void {
    this.state = decideRestore(this.state, { kind: "deleted", sessionID }).state;
    this.log({ kind: "deleted", sessionID });
  }

  dispose(): void {
    this.released = true;
    this.generation += 1;
  }

  private async restore(sessionID: string, run: number): Promise<void> {
    for (let attempt = 0; attempt < VERIFY_BACKOFF.length; attempt += 1) {
      if (this.released || run !== this.generation) return this.abort(sessionID, run);
      await this.timer.sleep(VERIFY_BACKOFF[attempt]!);
      if (this.released || run !== this.generation || !this.home) return this.abort(sessionID, run);
      const result: VerifyResult = await this.navigator.verify(sessionID);
      this.log({ kind: "verify", sessionID, attempt, result });
      if (this.released || run !== this.generation || !this.home) return this.abort(sessionID, run);
      const decision = decideRestore(this.state, { kind: "verified", sessionID, result, at: Date.now() });
      this.state = decision.state;
      if (decision.action === "none") return;
      if ("navigate" in decision.action) {
        this.log({ kind: "restore", sessionID });
        this.navigator.notify({ variant: "success", title: "Session restored", message: `Restored ${decision.action.navigate} after reconnect` });
        this.navigator.open(decision.action.navigate);
        return;
      }
      if ("giveUp" in decision.action) {
        this.log({ kind: "give-up", sessionID });
        this.navigator.notify({ variant: "info", title: "Session restore skipped", message: `Could not verify ${decision.action.giveUp} after reconnect` });
        return;
      }
    }
  }

  /** The guard that ended the loop, named for the capture: release wins, then a newer run, then a route away from home. */
  private abort(sessionID: string, run: number): void {
    const reason = this.released ? "released" : run !== this.generation ? "superseded" : "not-home";
    this.log({ kind: "abort", sessionID, reason });
  }

  private summary(): Readonly<Record<string, unknown>> {
    return {
      lastSession: this.state.lastSession,
      lastConnected: this.state.lastConnected,
      pendingHome: this.state.pendingHome,
      pendingVerify: this.state.pendingVerify,
      restores: this.state.restoresBySession.length,
    };
  }

  private log(event: Readonly<Record<string, unknown>>): void {
    try {
      this.diagnostics?.record(event);
    } catch {
      // The port is an interface; a different implementation must not escape into the TUI.
    }
  }
}
