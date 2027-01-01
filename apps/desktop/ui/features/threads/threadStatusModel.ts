/**
 * Priority-ordered top alert queue model and inline worktree setup execution helper
 * for `ThreadStatusCoordinator`.
 */
import type { ProviderNotice, Thread, Workspace } from "@pamu/contracts";
import {
  setWorkspaceAutoRunWorktreeSetup,
  startWorktreeSetup,
} from "@/agent/client";
import { providerNoticeKey } from "@/agent/projection";
import type { StatusAlertTone } from "@/components/StatusAlert";
import i18n, { extractErrorMessage } from "@/i18n";
import { buildExecutionRootKey } from "@/lib/executionRoot";
import { appQueryClient } from "@/lib/queryClient";
import {
  appToast,
  type PendingWorktreeSetup,
  useLifecycleStore,
  useWorkbenchSyncStore,
  WORKSPACES_QUERY_KEY,
} from "@/state";
import { filterVisibleProviderNotices } from "./ProviderNoticeBanner";

export type ThreadStatusAlertItem =
  | {
      id: "stream_error";
      kind: "stream_error";
      priority: 0;
      tone: "destructive";
      message: string;
    }
  | {
      id: "workspace_missing";
      kind: "workspace_missing";
      priority: 1;
      tone: "warning";
      workspace: Workspace;
    }
  | {
      id: string;
      kind: "provider_notice";
      priority: 2;
      tone: "warning";
      noticeKey: string;
      notice: ProviderNotice;
    }
  | {
      id: "pending_worktree_setup";
      kind: "pending_worktree_setup";
      priority: 3;
      tone: "info";
      setup: PendingWorktreeSetup;
    }
  | {
      id: "imported_origin";
      kind: "imported_origin";
      priority: 4;
      tone: "neutral";
      thread: Thread;
      providerLabel: string;
    };

export interface BuildThreadStatusQueueParams {
  threadId: string;
  thread: Thread;
  providerLabel: string;
  workspaceMissing: boolean;
  workspace: Workspace | null;
  streamError: string | null;
  notices: readonly ProviderNotice[] | undefined;
  dismissedProviderNoticeKeys: Record<string, true>;
  dismissedImportedOriginThreadIds: Record<string, true>;
  pendingWorktreeSetup: PendingWorktreeSetup | null;
}

// Collects all active top-of-thread alerts into one deterministic severity-ordered queue.
export function buildThreadStatusQueue(
  params: BuildThreadStatusQueueParams,
): ThreadStatusAlertItem[] {
  const queue: ThreadStatusAlertItem[] = [];

  if (params.streamError !== null) {
    queue.push({
      id: "stream_error",
      kind: "stream_error",
      priority: 0,
      tone: "destructive",
      message: params.streamError,
    });
  }

  if (params.workspaceMissing && params.workspace) {
    queue.push({
      id: "workspace_missing",
      kind: "workspace_missing",
      priority: 1,
      tone: "warning",
      workspace: params.workspace,
    });
  }

  const visibleNotices = filterVisibleProviderNotices(
    params.threadId,
    params.notices,
    params.dismissedProviderNoticeKeys,
  );
  for (const notice of visibleNotices) {
    const noticeKey = providerNoticeKey(notice);
    queue.push({
      id: `provider_notice:${noticeKey}`,
      kind: "provider_notice",
      priority: 2,
      tone: "warning",
      noticeKey,
      notice,
    });
  }

  if (params.pendingWorktreeSetup) {
    queue.push({
      id: "pending_worktree_setup",
      kind: "pending_worktree_setup",
      priority: 3,
      tone: "info",
      setup: params.pendingWorktreeSetup,
    });
  }

  if (
    params.thread.importedAt !== null &&
    !params.dismissedImportedOriginThreadIds[params.threadId]
  ) {
    queue.push({
      id: "imported_origin",
      kind: "imported_origin",
      priority: 4,
      tone: "neutral",
      thread: params.thread,
      providerLabel: params.providerLabel,
    });
  }

  return queue;
}

// Returns true when any active top alert carries destructive or warning severity.
export function hasElevatedTopAlert(
  queue: readonly ThreadStatusAlertItem[],
): boolean {
  return queue.some(
    (item) => item.tone === "destructive" || item.tone === "warning",
  );
}

// Maps a top alert tone to the matching border/text accent for its overflow toggle button.
export function resolveOverflowTriggerToneClass(tone: StatusAlertTone): string {
  switch (tone) {
    case "destructive":
      return "border-destructive/35 text-destructive-surface-foreground hover:bg-destructive-surface";
    case "warning":
      return "border-warning/35 text-warning-surface-foreground hover:bg-warning-surface";
    case "info":
      return "border-info/35 text-info-surface-foreground hover:bg-info-surface";
    case "success":
      return "border-success/35 text-success-surface-foreground hover:bg-success-surface";
    case "neutral":
      return "border-border text-foreground hover:bg-surface-hover";
  }
}

// Runs a thread-scoped pending worktree setup script, optionally persisting workspace auto-run first.
export async function executePendingWorktreeSetup(
  setup: PendingWorktreeSetup,
  options: { rememberAutoRun: boolean },
): Promise<boolean> {
  if (options.rememberAutoRun) {
    try {
      await setWorkspaceAutoRunWorktreeSetup({
        workspaceId: setup.workspaceId,
        autoRunWorktreeSetup: true,
      });
      void appQueryClient.invalidateQueries({
        queryKey: WORKSPACES_QUERY_KEY,
      });
    } catch (error) {
      appToast.error(
        extractErrorMessage(error) ||
          String(i18n.t("worktreeManage.confirm.setupHookAutoRunError")),
      );
      return false;
    }
  }

  try {
    const started = await startWorktreeSetup({
      workspaceId: setup.workspaceId,
      worktreePath: setup.worktreePath,
      label: String(i18n.t("worktreeManage.confirm.setupHookTerminalTitle")),
    });
    useWorkbenchSyncStore.getState().requestAdoptTerminalSession({
      root: {
        workspaceId: setup.workspaceId,
        worktreePath: setup.worktreePath,
        rootKey: buildExecutionRootKey(setup.workspaceId, setup.worktreePath),
        workspaceName: setup.workspaceName,
      },
      session: started.terminal,
      openDrawer: true,
    });
    useLifecycleStore.getState().clearPendingWorktreeSetup(setup.threadId);
    return true;
  } catch (error) {
    appToast.error(
      extractErrorMessage(error) ||
        String(i18n.t("worktreeFlow.setupStartFailedNotice")),
    );
    return false;
  }
}
