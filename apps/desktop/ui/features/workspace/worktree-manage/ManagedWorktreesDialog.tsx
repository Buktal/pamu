/**
 * Shell-level Managed Worktrees dialog.
 * Opens from the sidebar workspace overflow menu or `useWorkbenchSyncStore.pendingOpenManageWorktrees`,
 * reconciles live managed worktree state from the host, and coordinates thread navigation,
 * `useWorkbenchSyncStore.requestStartThreadInWorktree` handoff, stale-record pruning, and safe removal confirmation.
 */

import type {
  ManagedWorktreeInfo,
  ManagedWorktreeListResult,
  ManagedWorktreeThreadRef,
} from "@pamu/contracts";
import { AlertTriangle, FolderGit2, RefreshCw } from "lucide-react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/Button";
import { EmptyState } from "@/components/EmptyState";
import {
  AppDialogContent,
  AppDialogDescription,
  AppDialogHeader,
  AppDialogTitle,
} from "@/components/Overlays";
import { AppSpinner } from "@/components/Spinner";
import { StatusAlert } from "@/components/StatusAlert";
import { ToggleSwitch } from "@/components/ToggleSwitch";
import { Dialog } from "@/components/ui/dialog";

import { useWorkspacesQuery } from "@/features/workspace";
import {
  type RemoveWorktreeConfirmState,
  useManagedWorktreesDialogStore,
  type WorktreeRowError,
} from "./managedWorktreesDialogStore";
import { RemoveWorktreeInlineConfirm } from "./RemoveWorktreeConfirmDialog";
import { useManagedWorktreesNavigationHandlers } from "./useManagedWorktreesNavigation";
import { WorktreeManageRow } from "./WorktreeManageRow";

export interface ManagedWorktreesDialogBodyProps {
  workspaceName: string;
  list: ManagedWorktreeListResult | null;
  loading: boolean;
  loadError: string | null;
  pruningPath: string | null;
  busy: boolean;
  rowErrors: Record<string, WorktreeRowError>;
  autoRunWorktreeSetup?: boolean;
  togglingAutoRun?: boolean;
  onToggleAutoRunWorktreeSetup?: (next: boolean) => void;
  onReload: () => void;
  onOpenThread: (thread: ManagedWorktreeThreadRef) => void;
  onStartThreadInWorktree: (worktree: ManagedWorktreeInfo) => void;
  onRevealPath: (worktree: ManagedWorktreeInfo) => void;
  onRequestRemove: (worktree: ManagedWorktreeInfo) => void;
  onPrune: (worktree: ManagedWorktreeInfo) => void;
  confirmTarget?: RemoveWorktreeConfirmState | null;
  removing?: boolean;
  onForceConfirmedChange?: (checked: boolean) => void;
  onDeleteMergedBranchChange?: (checked: boolean) => void;
  onCancelRemove?: () => void;
  onConfirmRemove?: () => void;
}

// Renders the Managed Worktrees dialog header with workspace title and refresh trigger.
function ManagedWorktreesDialogHeader({
  workspaceName,
  loading,
  busy,
  onReload,
}: {
  workspaceName: string;
  loading: boolean;
  busy: boolean;
  onReload: () => void;
}) {
  const { t } = useTranslation();
  return (
    <AppDialogHeader flush>
      <div className="flex items-center justify-between gap-2">
        <AppDialogTitle className="truncate text-xl font-semibold">
          {t("worktreeManage.dialogTitle")}
        </AppDialogTitle>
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
          {loading ? <AppSpinner className="size-3.5" /> : <RefreshCw />}
        </Button>
      </div>
      <AppDialogDescription className="break-words">
        {t("worktreeManage.dialogDescription", {
          workspace: workspaceName,
        })}
      </AppDialogDescription>
    </AppDialogHeader>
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
  autoRunWorktreeSetup,
  togglingAutoRun,
  onToggleAutoRunWorktreeSetup,
  onReload,
  onOpenThread,
  onStartThreadInWorktree,
  onRevealPath,
  onRequestRemove,
  onPrune,
  confirmTarget = null,
  removing = false,
  onForceConfirmedChange,
  onDeleteMergedBranchChange,
  onCancelRemove,
  onConfirmRemove,
}: ManagedWorktreesDialogBodyProps) {
  const { t } = useTranslation();
  const worktrees = list?.worktrees ?? [];

  if (confirmTarget) {
    return (
      <RemoveWorktreeInlineConfirm
        target={confirmTarget}
        removing={removing}
        onForceConfirmedChange={onForceConfirmedChange ?? (() => {})}
        onDeleteMergedBranchChange={onDeleteMergedBranchChange}
        onCancel={onCancelRemove ?? (() => {})}
        onConfirm={onConfirmRemove ?? (() => {})}
      />
    );
  }

  return (
    <>
      <ManagedWorktreesDialogHeader
        workspaceName={workspaceName}
        loading={loading}
        busy={busy}
        onReload={onReload}
      />

      <div className="flex min-h-0 flex-1 flex-col gap-3 overflow-y-auto px-5 py-4">
        {onToggleAutoRunWorktreeSetup && (
          <div className="flex items-center justify-between gap-3 rounded-lg bg-surface-recessed px-3.5 py-2.5">
            <div className="flex min-w-0 flex-col gap-0.5">
              <span className="text-sm font-medium text-foreground">
                {t("worktreeManage.autoRunSetupLabel")}
              </span>
              <span className="text-xs text-muted-foreground">
                {t("worktreeManage.autoRunSetupDescription")}
              </span>
            </div>
            <ToggleSwitch
              testId="managed-worktrees-auto-run-setup-toggle"
              ariaLabel={t("worktreeManage.autoRunSetupLabel")}
              checked={Boolean(autoRunWorktreeSetup)}
              disabled={Boolean(togglingAutoRun) || busy}
              onCheckedChange={onToggleAutoRunWorktreeSetup}
            />
          </div>
        )}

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
            className="flex items-center justify-center gap-2 py-8 text-sm text-muted-foreground"
          >
            <AppSpinner className="size-4" />
            <span>{t("worktreeManage.loading")}</span>
          </div>
        )}

        {list !== null && worktrees.length === 0 && (
          <EmptyState
            data-testid="managed-worktrees-empty"
            icon={<FolderGit2 />}
            title={t("worktreeManage.emptyTitle")}
            description={t("worktreeManage.emptyDescription")}
            className="py-10"
          />
        )}

        {worktrees.length > 0 && (
          <ul
            data-testid="managed-worktrees-list"
            className="divide-y divide-border-subtle rounded-lg bg-surface-recessed"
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

// Store-connected Managed Worktrees dialog mounted at the app shell level and listening for open events.
export function ManagedWorktreesDialog() {
  const dialog = useManagedWorktreesDialogStore();

  const { workspaces } = useWorkspacesQuery();
  const { handleOpenThread, handleStartThreadInWorktree, handleRevealPath } =
    useManagedWorktreesNavigationHandlers(
      dialog.workspaceId,
      dialog.closeDialog,
    );

  const workspace =
    workspaces.find((item) => item.id === dialog.workspaceId) ?? null;
  const workspaceName = workspace?.name ?? dialog.workspaceId ?? "";
  const busy = dialog.removing || dialog.pruningPath !== null;

  return (
    <Dialog
      open={dialog.open}
      onOpenChange={(nextOpen, eventDetails) => {
        if (nextOpen || busy) return;
        if (
          dialog.confirmTarget !== null &&
          eventDetails?.reason === "escape-key"
        ) {
          dialog.cancelRemove();
          return;
        }
        dialog.closeDialog();
      }}
    >
      <AppDialogContent
        data-testid="managed-worktrees-dialog"
        showCloseButton={!busy}
        onKeyDown={(event) => {
          if (
            event.key === "Escape" &&
            dialog.confirmTarget !== null &&
            !dialog.removing
          ) {
            event.preventDefault();
            event.stopPropagation();
            dialog.cancelRemove();
          }
        }}
        className="flex max-h-[85vh] flex-col gap-0 overflow-hidden p-0 sm:max-w-2xl"
      >
        <ManagedWorktreesDialogBody
          workspaceName={workspaceName}
          list={dialog.list}
          loading={dialog.loading}
          loadError={dialog.loadError}
          pruningPath={dialog.pruningPath}
          busy={busy}
          rowErrors={dialog.rowErrors}
          autoRunWorktreeSetup={workspace?.autoRunWorktreeSetup ?? false}
          togglingAutoRun={dialog.togglingAutoRun}
          onToggleAutoRunWorktreeSetup={(next) =>
            void dialog.toggleAutoRunWorktreeSetup(next)
          }
          onReload={() => void dialog.reload()}
          onOpenThread={handleOpenThread}
          onStartThreadInWorktree={handleStartThreadInWorktree}
          onRevealPath={handleRevealPath}
          onRequestRemove={dialog.requestRemove}
          onPrune={(worktree) => void dialog.pruneWorktree(worktree)}
          confirmTarget={dialog.confirmTarget}
          removing={dialog.removing}
          onForceConfirmedChange={dialog.setForceConfirmed}
          onDeleteMergedBranchChange={dialog.setDeleteMergedBranch}
          onCancelRemove={dialog.cancelRemove}
          onConfirmRemove={() => void dialog.confirmRemove()}
        />
      </AppDialogContent>
    </Dialog>
  );
}
