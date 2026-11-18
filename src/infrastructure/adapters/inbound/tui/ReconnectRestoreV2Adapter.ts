import { errorFacts } from "@session-manager/domain/model/ErrorFacts";
import type { RestoreAfterReconnectPort } from "@session-manager/domain/ports/inbound/RestoreAfterReconnectPort";
import type { RouteSample } from "@session-manager/domain/model/ReconnectRestore";
import type { RestoreDiagnosticsPort } from "@session-manager/domain/ports/outbound/RestoreDiagnosticsPort";
import type { V2TuiContext } from "@session-manager/infrastructure/host/V2TuiContext";

/** How often the open route is read for the reconnect guard. */
export interface ReconnectRestoreSchedule {
  readonly pollMilliseconds: number;
}

/**
 * OpenCode 2 inbound adapter: polls the open route and forwards route,
 * reconnect and deletion observations to the restore port. Registering
 * returns the disposer, which unsubscribes both host events, clears the
 * route poll and releases the port (which aborts a pending verify loop).
 *
 * A `server.connected` also joins the TUI's own re-sync of the open session,
 * so the capture can name the error that re-sync hit. The optional diagnostics
 * port records it; it never changes what the guard observes or in which order.
 */
export class ReconnectRestoreV2Adapter {
  constructor(
    private readonly restores: RestoreAfterReconnectPort,
    private readonly schedule: ReconnectRestoreSchedule,
    private readonly diagnostics?: RestoreDiagnosticsPort,
  ) {}

  register(context: V2TuiContext): () => void {
    this.diagnostics?.record({ kind: "start" });
    let last: string | undefined;
    const poll = () => {
      const route = context.ui.router?.current?.() ?? { type: "unknown" };
      const key = route.sessionID === undefined ? route.type : `${route.type}:${route.sessionID}`;
      if (key === last) return;
      last = key;
      const sample: RouteSample = route.sessionID === undefined ? { type: route.type } : { type: route.type, sessionID: route.sessionID };
      this.restores.observeRoute(sample);
    };
    const timer = setInterval(poll, this.schedule.pollMilliseconds);
    timer.unref?.();
    poll();
    const connected = context.data?.on?.("server.connected", () => {
      this.resync(context);
      this.restores.observeConnected(Date.now());
    });
    const deleted = context.data?.on?.("session.deleted", (sessionID: string) => {
      this.restores.observeDeleted(sessionID);
    });
    return () => {
      connected?.();
      deleted?.();
      clearInterval(timer);
      this.restores.dispose();
    };
  }

  /**
   * Joins the load the TUI's reconnect re-sync already started: `data.session.sync`
   * deduplicates by key, so a call while the route's own load of the same session
   * is in flight returns that same promise and observes the route's real error;
   * when nothing is in flight it issues one extra read and navigates nowhere.
   */
  private resync(context: V2TuiContext): void {
    const route = context.ui.router?.current?.() ?? { type: "unknown" };
    this.diagnostics?.record({ kind: "resync-join", route });
    if (route.type !== "session" || typeof route.sessionID !== "string") return;
    void this.joinResync(context, route.sessionID);
  }

  private async joinResync(context: V2TuiContext, sessionID: string): Promise<void> {
    try {
      await context.data.session.sync?.(sessionID, { children: true });
      this.diagnostics?.record({ kind: "resync-result", sessionID, ok: true });
    } catch (error: unknown) {
      this.diagnostics?.record({ kind: "resync-result", sessionID, ok: false, error: errorFacts(error) });
    }
  }
}
