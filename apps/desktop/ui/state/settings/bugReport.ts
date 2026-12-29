/**
 * Shared host-action helper for opening pre-filled GitHub Bug Report URLs using live
 * desktop host version, platform, mirrored updater packaging metadata, and optional
 * strictly non-sensitive thread context.
 */
import type {
  DesktopUpdatePackagingKind,
  HostPlatform,
  Thread,
  ThreadSnapshot,
} from "@pamu/contracts";
import { openExternalUrl } from "@/agent/shell";
import {
  buildBugReportUrl,
  type ThreadBugReportContext,
} from "@/lib/feedbackLinks";
import { appToast } from "@/state/toast";
import { useWorkbenchSyncStore } from "@/state/workbenchSyncStore";
import { useSettingsStore } from "./settingsStore";

export interface BugReportActionOptions {
  errorId?: string | null;
  title?: string | null;
  packagingKind?: DesktopUpdatePackagingKind | null;
  threadContext?: ThreadBugReportContext | null;
}

export interface BugReportHostSnapshot {
  version?: string | null;
  platform?: HostPlatform | null;
  packagingKind?: DesktopUpdatePackagingKind | null;
}

// Extracts strictly non-sensitive diagnostic fields from a thread and its optional loaded snapshot.
export function buildThreadBugReportContext(
  thread: Thread,
  snapshot?: ThreadSnapshot | null,
): ThreadBugReportContext {
  const latestTurn =
    snapshot && snapshot.turns.length > 0
      ? snapshot.turns[snapshot.turns.length - 1]
      : null;
  return {
    providerKind: thread.provider.provider,
    modelId: latestTurn?.modelId ?? thread.modelId,
    reasoningEffort: thread.reasoningEffort,
    permissionMode: latestTurn?.permissionMode ?? thread.permissionMode,
    turnCount: snapshot
      ? Math.max(snapshot.totalTurnCount, snapshot.turns.length)
      : null,
    latestTurnStatus: latestTurn?.status ?? null,
    failureCategory: latestTurn?.failure?.category ?? null,
    errorId: latestTurn?.failure?.errorId ?? null,
  };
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
    errorId: options.errorId,
    title: options.title,
    threadContext: options.threadContext,
  });
}

// Opens the pre-filled GitHub Bug Report form in the host external browser using live or overridden metadata.
export function openBugReport(
  options: BugReportActionOptions = {},
  snapshot?: BugReportHostSnapshot,
): void {
  const href = buildCurrentBugReportUrl(options, snapshot);
  void openExternalUrl(href).catch((error) => {
    appToast.errorFromUnknown(error, "errors.openExternalUrlFailed");
  });
}
