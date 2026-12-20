import { RESYNC_BACKOFF, RESYNC_RETRY_INTERVAL, classifyResyncError, type ResyncRequest } from "@session-manager/domain/model/ResyncRetry"
import type { RetryResyncPort } from "@session-manager/domain/ports/inbound/RetryResyncPort"
import type { ResyncRoutePort } from "@session-manager/domain/ports/outbound/ResyncRoutePort"
import type { TimerPort } from "@session-manager/domain/ports/outbound/TimerPort"

/**
 * Retries the re-sync the session screen makes after a reconnect. Only that one
 * call is eligible — `children: true` while the route shows the same session;
 * every other call goes straight to the host. An eligible call retries a
 * transient failure over RESYNC_BACKOFF and then every RESYNC_RETRY_INTERVAL
 * while the route still names the session. The loop ends on success, when the
 * session is already loaded after a failure, when the route leaves the session
 * (rethrows), or on a missing session or any other error (rethrows at once).
 */
export class RetryResyncUseCase implements RetryResyncPort {
  constructor(
    private readonly route: ResyncRoutePort,
    private readonly timer: TimerPort,
  ) {}

  async sync(request: ResyncRequest, attempt: () => Promise<void>): Promise<void> {
    if (!this.eligible(request)) return attempt()
    let index = 0
    for (;;) {
      try {
        await attempt()
        return
      } catch (error: unknown) {
        if (this.route.routedSessionID() !== request.sessionID) throw error
        if (classifyResyncError(error) !== "transient") throw error
        if (this.route.isLoaded(request.sessionID)) return
        const wait = index < RESYNC_BACKOFF.length ? RESYNC_BACKOFF[index]! : RESYNC_RETRY_INTERVAL
        index += 1
        await this.timer.sleep(wait)
        if (this.route.routedSessionID() !== request.sessionID) throw error
      }
    }
  }

  private eligible(request: ResyncRequest): boolean {
    return request.children && this.route.routedSessionID() === request.sessionID
  }
}
