/**
 * Shared host-action helper for opening pre-filled GitHub Bug Report URLs using live
 * desktop host version, platform, and mirrored updater packaging metadata.
 */
import type { DesktopUpdatePackagingKind, HostPlatform } from "@pamu/contracts";
import { openExternalUrl } from "@/agent/shell";
import { type BugReportArea, buildBugReportUrl } from "@/lib/feedbackLinks";
import { useSettingsStore } from "./settingsStore";
import { appToast } from "./toast";
import { useWorkbenchSyncStore } from "./workbenchSyncStore";

export interface BugReportActionOptions {
  area?: BugReportArea;
  errorId?: string | null;
  title?: string | null;
  packagingKind?: DesktopUpdatePackagingKind | null;
}

export interface BugReportHostSnapshot {
  version?: string | null;
  platform?: HostPlatform | null;
  packagingKind?: DesktopUpdatePackagingKind | null;
}

export interface OpenBugReportDeps {
  openUrl?: (url: string) => unknown;
  snapshot?: BugReportHostSnapshot;
}

// Builds a pre-filled GitHub Bug Report URL from live host/updater metadata or an explicit snapshot override.
export function buildCurrentBugReportUrl(
  options: BugReportActionOptions = {},
  snapshot?: BugReportHostSnapshot,
): string {
  const needsSettingsStore =
    snapshot?.version === undefined || snapshot?.platform === undefined;
  const needsUpdateMeta =
    snapshot?.version === undefined || snapshot?.packagingKind === undefined;
  const hostInfo = needsSettingsStore
    ? useSettingsStore.getState().hostInfo
    : null;
  const updateMeta = needsUpdateMeta
    ? useWorkbenchSyncStore.getState().hostUpdateMetadata
    : null;

  return buildBugReportUrl({
    version:
      snapshot?.version !== undefined
        ? snapshot.version
        : updateMeta?.currentVersion || hostInfo?.version,
    platform:
      snapshot?.platform !== undefined ? snapshot.platform : hostInfo?.platform,
    packagingKind:
      snapshot?.packagingKind !== undefined
        ? snapshot.packagingKind
        : (options.packagingKind ?? updateMeta?.packagingKind),
    area: options.area,
    errorId: options.errorId,
    title: options.title,
  });
}

// Opens the pre-filled GitHub Bug Report form in the host external browser using live or overridden metadata.
export function openBugReport(
  options: BugReportActionOptions = {},
  deps?: OpenBugReportDeps,
): void {
  const href = buildCurrentBugReportUrl(options, deps?.snapshot);
  const openUrl = deps?.openUrl ?? openExternalUrl;
  void Promise.resolve(openUrl(href)).catch((error) => {
    appToast.errorFromUnknown(error, "errors.openDocsFailed");
  });
}
