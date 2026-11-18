import { BrowseFoldersUseCase } from "@session-manager/application/BrowseFoldersUseCase"
import { BuildDirectoryOptionsUseCase } from "@session-manager/application/BuildDirectoryOptionsUseCase"
import { MoveSessionUseCase } from "@session-manager/application/MoveSessionUseCase"
import { RepairSessionLocationsUseCase } from "@session-manager/application/RepairSessionLocationsUseCase"
import { RepairWorktreeLinksUseCase } from "@session-manager/application/RepairWorktreeLinksUseCase"
import { defaultDataHome, profileAt } from "@session-manager/domain/model/Profile"
import { RenderSidebarEntryUseCase } from "@session-manager/application/RenderSidebarEntryUseCase"
import { ReportPaneTitleUseCase } from "@session-manager/application/ReportPaneTitleUseCase"
import { herdrPane } from "@session-manager/domain/model/HerdrPane"
import { SessionIdSidebarSlotV2Adapter } from "@session-manager/infrastructure/adapters/inbound/tui/SessionIdSidebarSlotV2Adapter"
import { HerdrPaneTitleV2Adapter } from "@session-manager/infrastructure/adapters/inbound/tui/HerdrPaneTitleV2Adapter"
import { FolderBrowserDialogV2Adapter } from "@session-manager/infrastructure/adapters/inbound/tui/FolderBrowserDialogV2Adapter"
import { SessionTransferV2TuiAdapter } from "@session-manager/infrastructure/adapters/inbound/tui/SessionTransferV2TuiAdapter"
import { SessionLocationRepairV2TuiAdapter } from "@session-manager/infrastructure/adapters/inbound/tui/SessionLocationRepairV2TuiAdapter"
import { HerdrSocketPaneMetadataAdapter } from "@session-manager/infrastructure/adapters/outbound/herdr/HerdrSocketPaneMetadataAdapter"
import { NodeDirectoryListingAdapter } from "@session-manager/infrastructure/adapters/outbound/fs/NodeDirectoryListingAdapter"
import { FsStoreLockAdapter } from "@session-manager/infrastructure/adapters/outbound/fs/FsStoreLockAdapter"
import { NodeFileSystemAdapter } from "@session-manager/infrastructure/adapters/outbound/fs/NodeFileSystemAdapter"
import { NodeLocationRepairMappingsAdapter } from "@session-manager/infrastructure/adapters/outbound/fs/NodeLocationRepairMappingsAdapter"
import { GitWorktreeAdapter } from "@session-manager/infrastructure/adapters/outbound/project/GitWorktreeAdapter"
import { OpenCode2HostAdapter } from "@session-manager/infrastructure/adapters/outbound/opencode2/OpenCode2HostAdapter"
import { HostThemePaletteV2Adapter } from "@session-manager/infrastructure/adapters/outbound/tui/HostThemePaletteV2Adapter"
import { SystemClockAdapter } from "@session-manager/infrastructure/adapters/outbound/system/SystemClockAdapter"
import { SystemHomeDirectoryAdapter } from "@session-manager/infrastructure/adapters/outbound/system/SystemHomeDirectoryAdapter"
import { JsonlRestoreDiagnosticsAdapter } from "@session-manager/infrastructure/adapters/outbound/system/JsonlRestoreDiagnosticsAdapter"
import { OpenTuiSidebarViewAdapter } from "@session-manager/infrastructure/adapters/outbound/tui/OpenTuiSidebarViewAdapter"
import { RestoreAfterReconnectUseCase } from "@session-manager/application/RestoreAfterReconnectUseCase"
import { ReconnectRestoreV2Adapter } from "@session-manager/infrastructure/adapters/inbound/tui/ReconnectRestoreV2Adapter"
import { V2SessionNavigatorAdapter } from "@session-manager/infrastructure/adapters/outbound/tui/V2SessionNavigatorAdapter"
import { SystemTimerAdapter } from "@session-manager/infrastructure/adapters/outbound/system/SystemTimerAdapter"
import type { V2TuiContext } from "@session-manager/infrastructure/host/V2TuiContext"
import type { V2Client } from "@session-manager/infrastructure/host/V2Client"

export interface ReconnectRestoreHandle {
  register(context: V2TuiContext): () => void
}

export interface TuiContainer {
  readonly sidebar: SessionIdSidebarSlotV2Adapter
  readonly transfer: SessionTransferV2TuiAdapter
  readonly repair: SessionLocationRepairV2TuiAdapter
  /** Restores the open session after a reconnect home-reset, for every V2 TUI (never Herdr-gated). */
  readonly reconnectRestore: ReconnectRestoreHandle
  /** Only inside a Herdr pane (`HERDR_ENV=1` with a socket and a pane). */
  readonly paneTitle?: HerdrPaneTitleV2Adapter
}

/** How often the reconnect guard reads the open route. */
const RECONNECT_RESTORE_SCHEDULE = { pollMilliseconds: 250 }

/** Where the local restore diagnostics land: one `<pid>.jsonl` per TUI process, for the field capture. */
const RESTORE_DIAGNOSTICS_FOLDER =
  "/private/var/folders/_m/jyv5nmsn4y305mjjcm_4fq240000gn/T/opencode/ses_e1d98da34ffeuTvX4mEcQYh0R7/home-reset-capture/diag"

/** The open session's title is read four times a second and resent every ten seconds; Herdr answers within a second. */
const PANE_TITLE_SCHEDULE = { pollMilliseconds: 250, refreshEvery: 40 }
const PANE_TITLE_TIMEOUT_MILLISECONDS = 1000

/**
 * Composition root of the OpenCode 2 TUI runtime: the only place that wires
 * concrete adapters for the sidebar line and the transfer command.
 *
 * The sidebar renderer is wired as a factory because the theme only exists on
 * the context at registration time. The transfer side has no SQLite access:
 * the v2 server owns the session store, so every read and the move itself go
 * through the host client. The pane title exists only inside Herdr; the
 * environment and platform are passed in so tests never reach a real Herdr.
 */
export function createTuiContainer(
  client: V2Client,
  environment: Readonly<Record<string, string | undefined>>,
  platform: string,
): TuiContainer {
  const pane = herdrPane(environment)
  const host = new OpenCode2HostAdapter(client)
  const fs = new NodeFileSystemAdapter()
  const home = new SystemHomeDirectoryAdapter()
  const listing = new NodeDirectoryListingAdapter()
  // Repairs share the session store's lock with `relocate` and `sync`, so windows never repair at once.
  const repair = new RepairSessionLocationsUseCase(
    host,
    fs,
    new NodeLocationRepairMappingsAdapter(environment, () => home.homeDirectory()),
    new RepairWorktreeLinksUseCase(new GitWorktreeAdapter(), fs),
    {
      locks: new FsStoreLockAdapter(),
      runtime: new SystemClockAdapter(),
      store: profileAt("profile", defaultDataHome(environment, home.homeDirectory())).opencodeDb,
    },
  )
  const timer = new SystemTimerAdapter()
  // Local-only field capture: the one path every restore decision and re-sync error is written to.
  const diagnostics = new JsonlRestoreDiagnosticsAdapter(RESTORE_DIAGNOSTICS_FOLDER, process.pid)
  return {
    reconnectRestore: {
      register: (context) =>
        new ReconnectRestoreV2Adapter(
          new RestoreAfterReconnectUseCase(new V2SessionNavigatorAdapter(context, diagnostics), timer, diagnostics),
          RECONNECT_RESTORE_SCHEDULE,
          diagnostics,
        ).register(context),
    },
    sidebar: new SessionIdSidebarSlotV2Adapter(
      (context) => new RenderSidebarEntryUseCase(new HostThemePaletteV2Adapter(context), new OpenTuiSidebarViewAdapter()),
    ),
    transfer: new SessionTransferV2TuiAdapter({
      host,
      home,
      moveSession: new MoveSessionUseCase(host, fs),
      repairSession: repair,
      buildDirectoryOptions: new BuildDirectoryOptionsUseCase(host, fs, listing),
      folders: new FolderBrowserDialogV2Adapter(new BrowseFoldersUseCase(listing)),
    }),
    repair: new SessionLocationRepairV2TuiAdapter(repair),
    ...(pane && {
      paneTitle: new HerdrPaneTitleV2Adapter(
        new ReportPaneTitleUseCase(new HerdrSocketPaneMetadataAdapter(pane, platform, PANE_TITLE_TIMEOUT_MILLISECONDS)),
        PANE_TITLE_SCHEDULE,
      ),
    }),
  }
}
