import { LsofHoldersAdapter } from "@session-manager/infrastructure/adapters/outbound/platform/darwin/LsofHoldersAdapter"
import { PsProcessListAdapter } from "@session-manager/infrastructure/adapters/outbound/platform/darwin/PsProcessListAdapter"
import type { PlatformAdapters, PlatformFactory } from "@session-manager/main/cli/platform"

/** macOS lists processes with `ps` and names holders with `lsof`, failing closed when `lsof` is unavailable. */
export const darwinAdapters: PlatformFactory = (): PlatformAdapters => ({
  processes: new PsProcessListAdapter("/bin/ps"),
  holders: new LsofHoldersAdapter("/usr/sbin/lsof"),
  image: "opencode",
})
