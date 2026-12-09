/**
 * Shell-level Managed Worktrees dialog.
 * Opens from the sidebar workspace overflow menu or the `"pamu:open-manage-worktrees"` custom event,
 * reconciles live managed worktree state from the host, and coordinates thread navigation,
 * `"pamu:start-thread-in-worktree"` handoff, stale-record pruning, and safe removal confirmation.
 */

import type {
  ManagedWorktreeInfo,
  ManagedWorktreeListResult,
  ManagedWorktreeThreadRef,
} from "@pamu/contracts";
import { AlertTriangle, FolderGit2, RefreshCw } from "lucide-react";
import { useEffect } from "react";
import { useTranslation } from "react-i18next";
import { revealWorkspacePath } from "@/agent/shell";
import { Button } from "@/components/Button";
import { EmptyState } from "@/components/EmptyState";
import {
  AppDialogContent,
  AppDialogDescription,
  AppDialogTitle,
} from "@/components/Overlays";
import { StatusAlert } from "@/components/StatusAlert";
import { Dialog, DialogHeader } from "@/components/ui/dialog";
import { Spinner } from "@/components/ui/spinner";
import { useUnsavedGuardStore } from "@/features/workspace-pane/unsaved-guard";
import { useWorkspacesQuery } from "@/features/workspaces";
import { useModalScope, useNavigationStore } from "@/state";
import {
  useManagedWorktreesDialogStore,
  type WorktreeRowError,
} from "./managedWorktreesDialogStore";
import { RemoveWorktreeConfirmDialog } from "./RemoveWorktreeConfirmDialog";
import { WorktreeManageRow } from "./WorktreeManageRow";
import {
  dispatchStartThreadInWorktree,
  subscribeOpenManageWorktrees,
} from "./worktreeManageModel";

export interface ManagedWorktreesDialogBodyProps {
  workspaceName: string;
  list: ManagedWorktreeListResult | null;
  loading: boolean;
  loadError: string | null;
  pruningPath: string | null;
  busy: boolean;
  rowErrors: Record<string, WorktreeRowError>;
  onReload: () => void;
  onOpenThread: (thread: ManagedWorktreeThreadRef) => void;
  onStartThreadInWorktree: (worktree: ManagedWorktreeInfo) => void;
  onRevealPath: (worktree: ManagedWorktreeInfo) => void;
  onRequestRemove: (worktree: ManagedWorktreeInfo) => void;
  onPrune: (worktree: ManagedWorktreeInfo) => void;
}

// Renders the Managed Worktrees dialog header with workspace capacity usage and refresh trigger.
function ManagedWorktreesDialogHeader({
  workspaceName,
  list,
  loading,
  busy,
  onReload,
}: {
  workspaceName: string;
  list: ManagedWorktreeListResult | null;
  loading: boolean;
  busy: boolean;
  onReload: () => void;
}) {
  const { t } = useTranslation();
  return (
    <DialogHeader className="pr-8">
      <div className="flex items-center justify-between gap-2">
        <div className="flex min-w-0 items-center gap-2">
          <FolderGit2 className="size-5 shrink-0 text-muted-foreground" />
          <AppDialogTitle className="truncate">
            {t("worktreeManage.dialogTitle")}
          </AppDialogTitle>
        </div>
        <Button
          type="button"
          variant="ghost"
          size="icon-sm"
          data-testid="managed-worktrees-refresh"
          disabled={loading || busy}
          aria-label={t("worktreeManage.refreshAria")}
          onClick={onReload}
          className="shrink-0 text-muted-foreground hover:text-foreground"
        >
          {loading ? <Spinner className="size-3.5" /> : <RefreshCw />}
        </Button>
      </div>
      <AppDialogDescription className="break-words">
        {list
          ? t("worktreeManage.dialogDescriptionWithUsage", {
              workspace: workspaceName,
              workspaceCount: list.workspaceCount,
              workspaceLimit: list.workspaceLimit,
              globalCount: list.globalCount,
              globalLimit: list.globalLimit,
            })
          : t("worktreeManage.dialogDescription", {
              workspace: workspaceName,
            })}
      </AppDialogDescription>
    </DialogHeader>
  );
}

// Pure dialog content tree shared between ManagedWorktreesDialog and static-markup tests.
export function ManagedWorktreesDialogBody({
  workspaceName,
  list,
  loading,
  loadError,
  pruningPath,
  busy,
  rowErrors,
  onReload,
  onOpenThread,
  onStartThreadInWorktree,
  onRevealPath,
  onRequestRemove,
  onPrune,
}: ManagedWorktreesDialogBodyProps) {
  const { t } = useTranslation();
  const worktrees = list?.worktrees ?? [];

  return (
    <>
      <ManagedWorktreesDialogHeader
        workspaceName={workspaceName}
        list={list}
        loading={loading}
        busy={busy}
        onReload={onReload}
      />

      <div className="flex min-h-0 flex-1 flex-col gap-3 overflow-y-auto">
        {loadError && (
          <StatusAlert
            tone="destructive"
            data-testid="managed-worktrees-error"
            icon={<AlertTriangle />}
            title={t("worktreeManage.loadFailed")}
            description={loadError}
            className="rounded-xl"
            action={
              <Button
                type="button"
                variant="outline"
                size="sm"
                disabled={loading}
                onClick={onReload}
              >
                {t("worktreeManage.retry")}
              </Button>
            }
          />
        )}

        {list === null && loading && (
          <div
            role="status"
            data-testid="managed-worktrees-loading"
            className="flex items-center justify-center gap-2 py-8 text-ui-control text-muted-foreground"
          >
            <Spinner className="size-4" />
            <span>{t("worktreeManage.loading")}</span>
          </div>
        )}

        {list !== null && worktrees.length === 0 && (
          <EmptyState
            data-testid="managed-worktrees-empty"
            icon={<FolderGit2 />}
            title={t("worktreeManage.emptyTitle")}
            description={t("worktreeManage.emptyDescription")}
            className="rounded-xl border border-border-subtle bg-surface py-10"
          />
        )}

        {worktrees.length > 0 && (
          <ul
            data-testid="managed-worktrees-list"
            className="divide-y divide-border-subtle rounded-xl border border-border-subtle bg-surface"
          >
            {worktrees.map((worktree) => (
              <WorktreeManageRow
                key={worktree.path}
                worktree={worktree}
                error={rowErrors[worktree.path]}
                pruning={pruningPath === worktree.path}
                busy={busy}
                onOpenThread={onOpenThread}
                onStartThreadInWorktree={onStartThreadInWorktree}
                onRevealPath={onRevealPath}
                onRequestRemove={onRequestRemove}
                onPrune={onPrune}
              />
            ))}
          </ul>
        )}
      </div>
    </>
  );
}

// Connects navigation, unsaved-buffer workspace switching, and OS reveal actions for ManagedWorktreesDialog.
function useManagedWorktreesNavigationHandlers(
  workspaceId: string | null,
  closeDialog: () => void,
) {
  const activeWorkspaceId = useNavigationStore(
    (state) => state.activeWorkspaceId,
  );
  const selectThread = useNavigationStore((state) => state.selectThread);
  const startNewTask = useNavigationStore((state) => state.startNewTask);
  const requestWorkspaceSwitch = useUnsavedGuardStore(
    (state) => state.requestWorkspaceSwitch,
  );

  // Navigates to a linked thread from the dialog, respecting unsaved-buffer guards across workspaces.
  const handleOpenThread = (thread: ManagedWorktreeThreadRef) => {
    if (!workspaceId) return;
    closeDialog();
    requestWorkspaceSwitch({
      fromWorkspaceId: activeWorkspaceId,
      toWorkspaceId: workspaceId,
      onProceed: () => selectThread(thread.threadId, workspaceId),
    });
  };

  // Switches to the workspace Home view and dispatches `pamu:start-thread-in-worktree` for composer pre-selection.
  const handleStartThreadInWorktree = (worktree: ManagedWorktreeInfo) => {
    closeDialog();
    requestWorkspaceSwitch({
      fromWorkspaceId: activeWorkspaceId,
      toWorkspaceId: worktree.workspaceId,
      onProceed: () => {
        startNewTask(worktree.workspaceId);
        dispatchStartThreadInWorktree(worktree.workspaceId, worktree.path);
      },
    });
  };

  // Reveals a managed worktree root directory in the OS file manager via validated workspace IPC.
  const handleRevealPath = (worktree: ManagedWorktreeInfo) => {
    void revealWorkspacePath({
      workspaceId: worktree.workspaceId,
      relativePath: "",
      worktreePath: worktree.path,
    }).catch(() => {});
  };

  return { handleOpenThread, handleStartThreadInWorktree, handleRevealPath };
}

// Store-connected Managed Worktrees dialog mounted at the app shell level and listening for open events.
export function ManagedWorktreesDialog() {
  const dialog = useManagedWorktreesDialogStore();
  useModalScope("managed-worktrees-dialog", dialog.open);

  const { workspaces } = useWorkspacesQuery();
  const { handleOpenThread, handleStartThreadInWorktree, handleRevealPath } =
    useManagedWorktreesNavigationHandlers(
      dialog.workspaceId,
      dialog.closeDialog,
    );

  useEffect(() => {
    return subscribeOpenManageWorktrees((targetWorkspaceId) => {
      void dialog.openDialog(targetWorkspaceId);
    });
  }, [dialog.openDialog]);

  const workspace =
    workspaces.find((item) => item.id === dialog.workspaceId) ?? null;
  const workspaceName = workspace?.name ?? dialog.workspaceId ?? "";
  const busy = dialog.removing || dialog.pruningPath !== null;

  return (
    <>
      <Dialog
        open={dialog.open}
        onOpenChange={(nextOpen) => {
          if (!nextOpen && !busy) {
            dialog.closeDialog();
          }
        }}
      >
        <AppDialogContent
          data-testid="managed-worktrees-dialog"
          showCloseButton={!busy}
          className="flex max-h-[85vh] flex-col gap-4 sm:max-w-2xl"
        >
          <ManagedWorktreesDialogBody
            workspaceName={workspaceName}
            list={dialog.list}
            loading={dialog.loading}
            loadError={dialog.loadError}
            pruningPath={dialog.pruningPath}
            busy={busy}
            rowErrors={dialog.rowErrors}
            onReload={() => void dialog.reload()}
            onOpenThread={handleOpenThread}
            onStartThreadInWorktree={handleStartThreadInWorktree}
            onRevealPath={handleRevealPath}
            onRequestRemove={dialog.requestRemove}
            onPrune={(worktree) => void dialog.pruneWorktree(worktree)}
          />
        </AppDialogContent>
      </Dialog>

      <RemoveWorktreeConfirmDialog
        target={dialog.confirmTarget}
        removing={dialog.removing}
        onForceConfirmedChange={dialog.setForceConfirmed}
        onCancel={dialog.cancelRemove}
        onConfirm={() => void dialog.confirmRemove()}
      />
    </>
  );
}
