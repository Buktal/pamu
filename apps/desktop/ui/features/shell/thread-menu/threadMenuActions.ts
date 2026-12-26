/**
 * Shared thread action helpers for sidebar rows, right-click context menus, and the TitleBar menu.
 * Centralizes archive guard rules, execution/log path resolution, Undo-backed archiving,
 * copy/reveal/trace callbacks, and privacy-bounded bug report dispatch.
 *
 * Cross-language mirror: `ACTIVE_LOG_FILE_NAME` mirrors `LOG_NAME = "pamu"` rotated as
 * `pamu.log` in `apps/desktop/src-tauri/src/lifecycle/local_logs.rs`.
 */

import type { HostPlatform, Thread, ThreadSnapshot } from "@pamu/contracts";
import { fetchThreadSnapshot } from "@/agent/client";
import { revealWorkspacePath } from "@/agent/shell";
import {
  archiveWorkspaceThread,
  restoreWorkspaceThread,
} from "@/features/workspace/workspaceCommands";
import i18n from "@/i18n";
import { writeClipboardText } from "@/lib/clipboard";
import {
  joinWorkspaceAbsolutePath,
  normalizeExecutionRootPathKey,
  normalizeWorktreePath,
} from "@/lib/executionRoot";
import {
  appToast,
  buildThreadBugReportContext,
  openBugReport,
  type ThreadLiveStatus,
  useNavigationStore,
} from "@/state";

const ACTIVE_LOG_FILE_NAME = "pamu.log";

export type RevealInFileManagerKey =
  | "sidebar.revealInExplorer"
  | "sidebar.revealInFinder"
  | "sidebar.openInFileManager";

export type CopiedThreadValueKey =
  | "sidebar.copiedDirectoryPath"
  | "sidebar.copiedLogPath"
  | "sidebar.copiedThreadId";

// Returns whether quick or menu archiving must stay blocked because a turn or interaction is active.
export function isThreadArchiveBlocked(liveStatus: ThreadLiveStatus): boolean {
  return liveStatus === "running" || liveStatus === "pending-approval";
}

// Resolves the physical execution directory bound to a thread, honoring monorepo worktree subdirectories.
export function resolveThreadExecutionPath(
  thread: Pick<Thread, "workspace" | "worktreePath">,
): string {
  const worktree = normalizeWorktreePath(thread.worktreePath);
  if (!worktree) return thread.workspace;
  const workspaceKey = normalizeExecutionRootPathKey(thread.workspace);
  const worktreeKey = normalizeExecutionRootPathKey(worktree);
  if (
    workspaceKey === worktreeKey ||
    workspaceKey.startsWith(`${worktreeKey}/`)
  ) {
    return thread.workspace;
  }
  return worktree;
}

// Joins the host-provided log directory with the active rolling log filename.
export function resolveActiveLogFilePath(
  logDir: string | null | undefined,
): string | null {
  const trimmed = logDir?.trim();
  if (!trimmed) return null;
  return joinWorkspaceAbsolutePath(trimmed, ACTIVE_LOG_FILE_NAME);
}

// Selects the OS-appropriate file-manager reveal label key.
export function resolveRevealInFileManagerKey(
  platform: HostPlatform,
): RevealInFileManagerKey {
  switch (platform) {
    case "windows":
      return "sidebar.revealInExplorer";
    case "macos":
      return "sidebar.revealInFinder";
    default:
      return "sidebar.openInFileManager";
  }
}

// Archives an idle thread and emits an informational toast with a one-click Undo restore action.
export async function archiveThreadWithUndoToast(
  thread: Thread,
): Promise<Thread | null> {
  const archived = await archiveWorkspaceThread(thread);
  if (archived) {
    appToast.info(i18n.t("sidebar.threadArchivedToast"), {
      action: {
        label: i18n.t("sidebar.undoArchiveAction"),
        onClick: () => {
          void restoreWorkspaceThread(archived.id);
        },
      },
    });
  }
  return archived;
}

// Reveals a thread's validated execution root directory inside the operating system file manager.
export async function revealThreadDirectoryInFileManager(params: {
  workspaceId: string | null;
  worktreePath: string | null | undefined;
  available: boolean;
  hostActionsAvailable: boolean;
}): Promise<void> {
  if (
    !params.hostActionsAvailable ||
    !params.workspaceId ||
    !params.available
  ) {
    return;
  }
  try {
    await revealWorkspacePath({
      workspaceId: params.workspaceId,
      worktreePath: normalizeWorktreePath(params.worktreePath),
      relativePath: "",
    });
  } catch (error) {
    appToast.errorFromUnknown(error, "errors.revealPathFailed");
  }
}

// Copies a non-empty thread attribute string to the system clipboard and shows a confirmation toast.
export async function copyTextWithToast(
  value: string | null | undefined,
  successKey: CopiedThreadValueKey,
): Promise<boolean> {
  const trimmed = value?.trim();
  if (!trimmed) return false;
  const ok = await writeClipboardText(trimmed);
  if (ok) {
    appToast.success(i18n.t(successKey));
  }
  return ok;
}

// Opens a pre-filled Bug Report URL enriched with live or fetched non-sensitive thread snapshot metadata.
export async function openThreadBugReport(
  thread: Thread,
  cachedSnapshot?: ThreadSnapshot | null,
): Promise<void> {
  const snapshot =
    cachedSnapshot ?? (await fetchThreadSnapshot(thread.id).catch(() => null));
  openBugReport({
    threadContext: buildThreadBugReportContext(thread, snapshot),
  });
}

// Builds the shared reveal, copy, trace, and bug-report callbacks reused by both menu hosts.
export function buildSharedThreadMenuCallbacks(params: {
  thread: Thread;
  snapshot?: ThreadSnapshot | null;
  executionPath: string;
  logFilePath: string | null;
  workspaceAvailable: boolean;
  hostActionsAvailable: boolean;
}) {
  const {
    thread,
    snapshot,
    executionPath,
    logFilePath,
    workspaceAvailable,
    hostActionsAvailable,
  } = params;
  return {
    onRevealDirectory: () =>
      void revealThreadDirectoryInFileManager({
        workspaceId: thread.workspaceId,
        worktreePath: thread.worktreePath,
        available: workspaceAvailable,
        hostActionsAvailable,
      }),
    onCopyDirectoryPath: () =>
      void copyTextWithToast(executionPath, "sidebar.copiedDirectoryPath"),
    onCopyLogPath: () =>
      void copyTextWithToast(logFilePath, "sidebar.copiedLogPath"),
    onCopyThreadId: () =>
      void copyTextWithToast(thread.id, "sidebar.copiedThreadId"),
    onViewTrace: (target: Thread) =>
      useNavigationStore
        .getState()
        .openThreadTrace(target.id, target.workspaceId),
    onReportBug: () => void openThreadBugReport(thread, snapshot),
  };
}
