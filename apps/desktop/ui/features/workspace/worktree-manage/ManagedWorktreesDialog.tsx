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
  WorktreeMergeStrategy,
} from "@pamu/contracts";
import { AlertTriangle, FolderGit2, RefreshCw, Sparkles } from "lucide-react";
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
import { useConflictAgentAvailability } from "@/features/workspace/delivery/gitConflictAgentActions";
import { BulkCleanupConfirmDialog } from "./BulkCleanupConfirmDialog";
import {
  type MergeBackPanelState,
  useManagedWorktreesDialogStore,
  type WorktreeRowError,
} from "./managedWorktreesDialogStore";
import { RemoveWorktreeConfirmDialog } from "./RemoveWorktreeConfirmDialog";
import { useManagedWorktreesNavigationHandlers } from "./useManagedWorktreesNavigation";
import { WorktreeManageRow } from "./WorktreeManageRow";
import { WorktreePrCheckoutBar } from "./WorktreePrCheckoutBar";
import { classifyBulkCleanupCandidates } from "./worktreeManageModel";

export interface ManagedWorktreesDialogBodyProps {
  workspaceName: string;
  list: ManagedWorktreeListResult | null;
  loading: boolean;
  loadError: string | null;
  pruningPath: string | null;
  busy: boolean;
  rowErrors: Record<string, WorktreeRowError>;
  mergeBackPanel?: MergeBackPanelState | null;
  merging?: boolean;
  conflictAgentDisabled?: boolean;
  conflictAgentTooltip?: string | null;
  dispatchingConflictToAgent?: boolean;
  autoRunWorktreeSetup?: boolean;
  togglingAutoRun?: boolean;
  onToggleAutoRunWorktreeSetup?: (next: boolean) => void;
  prCheckoutInput?: string;
  prCheckingOut?: boolean;
  prCancelling?: boolean;
  prCheckoutError?: string | null;
  onPrCheckoutInputChange?: (value: string) => void;
  onSubmitPrCheckout?: () => void;
  onCancelPrCheckout?: () => void;
  onReload: () => void;
  onOpenThread: (thread: ManagedWorktreeThreadRef) => void;
  onStartThreadInWorktree: (worktree: ManagedWorktreeInfo) => void;
  onRevealPath: (worktree: ManagedWorktreeInfo) => void;
  onRequestRemove: (worktree: ManagedWorktreeInfo) => void;
  onPrune: (worktree: ManagedWorktreeInfo) => void;
  onOpenMergeBack?: (worktree: ManagedWorktreeInfo) => void;
  onCloseMergeBack?: () => void;
  onMergeBackTargetChange?: (branch: string) => void;
  onMergeBackStrategyChange?: (strategy: WorktreeMergeStrategy) => void;
  onMergeBackRemoveAfterChange?: (checked: boolean) => void;
  onResolveMergeBackConflictsWithAgent?: () => void;
  onSubmitMergeBack?: () => void;
  onRequestBulkCleanup?: () => void;
}

// Renders the Managed Worktrees dialog header with workspace title, bulk cleanup button, and refresh trigger.
function ManagedWorktreesDialogHeader({
  workspaceName,
  loading,
  busy,
  bulkCleanupCount,
  onReload,
  onRequestBulkCleanup,
}: {
  workspaceName: string;
  loading: boolean;
  busy: boolean;
  bulkCleanupCount: number;
  onReload: () => void;
  onRequestBulkCleanup?: () => void;
}) {
  const { t } = useTranslation();
  return (
    <AppDialogHeader flush>
      <div className="flex items-center justify-between gap-2">
        <AppDialogTitle className="truncate text-xl font-semibold">
          {t("worktreeManage.dialogTitle")}
        </AppDialogTitle>
        <div className="flex shrink-0 items-center gap-1.5">
          {onRequestBulkCleanup && bulkCleanupCount > 0 && (
            <Button
              type="button"
              variant="outline"
              size="sm"
              data-testid="managed-worktrees-bulk-cleanup"
              disabled={loading || busy}
              onClick={onRequestBulkCleanup}
              className="rounded-lg"
            >
              <Sparkles data-icon="inline-start" />
              <span>
                {t("worktreeManage.bulkCleanup.headerAction", {
                  count: bulkCleanupCount,
                })}
              </span>
            </Button>
          )}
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
      </div>
      <AppDialogDescription className="wrap-break-word">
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
  mergeBackPanel,
  merging,
  conflictAgentDisabled,
  conflictAgentTooltip,
  dispatchingConflictToAgent,
  autoRunWorktreeSetup,
  togglingAutoRun,
  onToggleAutoRunWorktreeSetup,
  prCheckoutInput = "",
  prCheckingOut = false,
  prCancelling = false,
  prCheckoutError = null,
  onPrCheckoutInputChange,
  onSubmitPrCheckout,
  onCancelPrCheckout,
  onReload,
  onOpenThread,
  onStartThreadInWorktree,
  onRevealPath,
  onRequestRemove,
  onPrune,
  onOpenMergeBack,
  onCloseMergeBack,
  onMergeBackTargetChange,
  onMergeBackStrategyChange,
  onMergeBackRemoveAfterChange,
  onResolveMergeBackConflictsWithAgent,
  onSubmitMergeBack,
  onRequestBulkCleanup,
}: ManagedWorktreesDialogBodyProps) {
  const { t } = useTranslation();
  const worktrees = list?.worktrees ?? [];
  const bulkCleanupPlan = classifyBulkCleanupCandidates(worktrees);

  return (
    <>
      <ManagedWorktreesDialogHeader
        workspaceName={workspaceName}
        loading={loading}
        busy={busy}
        bulkCleanupCount={bulkCleanupPlan.eligible.length}
        onReload={onReload}
        onRequestBulkCleanup={onRequestBulkCleanup}
      />

      <div className="flex min-h-0 flex-1 flex-col gap-3 overflow-y-auto px-5 py-4">
        {onPrCheckoutInputChange && onSubmitPrCheckout && (
          <WorktreePrCheckoutBar
            value={prCheckoutInput}
            checkingOut={prCheckingOut}
            cancelling={prCancelling}
            errorMessage={prCheckoutError}
            disabled={busy}
            onChange={onPrCheckoutInputChange}
            onSubmit={onSubmitPrCheckout}
            onCancel={onCancelPrCheckout ?? (() => {})}
          />
        )}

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
                mergeBackPanel={mergeBackPanel}
                merging={merging}
                conflictAgentDisabled={conflictAgentDisabled}
                conflictAgentTooltip={conflictAgentTooltip}
                dispatchingConflictToAgent={dispatchingConflictToAgent}
                onOpenThread={onOpenThread}
                onStartThreadInWorktree={onStartThreadInWorktree}
                onRevealPath={onRevealPath}
                onRequestRemove={onRequestRemove}
                onPrune={onPrune}
                onOpenMergeBack={onOpenMergeBack}
                onCloseMergeBack={onCloseMergeBack}
                onMergeBackTargetChange={onMergeBackTargetChange}
                onMergeBackStrategyChange={onMergeBackStrategyChange}
                onMergeBackRemoveAfterChange={onMergeBackRemoveAfterChange}
                onResolveMergeBackConflictsWithAgent={
                  onResolveMergeBackConflictsWithAgent
                }
                onSubmitMergeBack={onSubmitMergeBack}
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
  const { t } = useTranslation();
  const dialog = useManagedWorktreesDialogStore();
  const conflictAvailability = useConflictAgentAvailability({
    dispatching: dialog.dispatchingConflictToAgent,
    targetWorkspaceId: dialog.workspaceId,
    requireMainWorkspaceRoot: true,
  });

  const { workspaces } = useWorkspacesQuery();
  const { handleOpenThread, handleStartThreadInWorktree, handleRevealPath } =
    useManagedWorktreesNavigationHandlers(
      dialog.workspaceId,
      dialog.closeDialog,
    );

  const workspace =
    workspaces.find((item) => item.id === dialog.workspaceId) ?? null;
  const workspaceName = workspace?.name ?? dialog.workspaceId ?? "";
  const busy =
    dialog.removing ||
    dialog.pruningPath !== null ||
    dialog.merging ||
    dialog.bulkCleaning ||
    dialog.prCheckingOut;
  const bulkCleanupPlan = classifyBulkCleanupCandidates(
    dialog.list?.worktrees ?? [],
  );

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
            mergeBackPanel={dialog.mergeBackPanel}
            merging={dialog.merging}
            conflictAgentDisabled={conflictAvailability.disabled}
            conflictAgentTooltip={
              conflictAvailability.reasonKey
                ? t(conflictAvailability.reasonKey)
                : null
            }
            dispatchingConflictToAgent={dialog.dispatchingConflictToAgent}
            autoRunWorktreeSetup={workspace?.autoRunWorktreeSetup ?? false}
            togglingAutoRun={dialog.togglingAutoRun}
            onToggleAutoRunWorktreeSetup={(next) =>
              void dialog.toggleAutoRunWorktreeSetup(next)
            }
            prCheckoutInput={dialog.prCheckoutInput}
            prCheckingOut={dialog.prCheckingOut}
            prCancelling={dialog.prCancelling}
            prCheckoutError={dialog.prCheckoutError}
            onPrCheckoutInputChange={dialog.setPrCheckoutInput}
            onSubmitPrCheckout={() => void dialog.submitPrCheckout()}
            onCancelPrCheckout={dialog.cancelPrCheckout}
            onReload={() => void dialog.reload()}
            onOpenThread={handleOpenThread}
            onStartThreadInWorktree={handleStartThreadInWorktree}
            onRevealPath={handleRevealPath}
            onRequestRemove={dialog.requestRemove}
            onPrune={(worktree) => void dialog.pruneWorktree(worktree)}
            onOpenMergeBack={(worktree) => void dialog.openMergeBack(worktree)}
            onCloseMergeBack={dialog.closeMergeBack}
            onMergeBackTargetChange={dialog.setMergeBackTargetBranch}
            onMergeBackStrategyChange={dialog.setMergeBackStrategy}
            onMergeBackRemoveAfterChange={dialog.setMergeBackRemoveAfterMerge}
            onResolveMergeBackConflictsWithAgent={() =>
              void dialog.resolveMergeBackConflictsWithAgent(
                workspace?.path ?? null,
              )
            }
            onSubmitMergeBack={() => void dialog.submitMergeBack()}
            onRequestBulkCleanup={dialog.requestBulkCleanup}
          />
        </AppDialogContent>
      </Dialog>

      <RemoveWorktreeConfirmDialog
        target={dialog.confirmTarget}
        removing={dialog.removing}
        onForceConfirmedChange={dialog.setForceConfirmed}
        onDeleteMergedBranchChange={dialog.setDeleteMergedBranch}
        onCancel={dialog.cancelRemove}
        onConfirm={() => void dialog.confirmRemove()}
      />

      <BulkCleanupConfirmDialog
        confirm={dialog.bulkCleanupConfirm}
        plan={bulkCleanupPlan}
        cleaning={dialog.bulkCleaning}
        onDeleteMergedBranchesChange={dialog.setBulkCleanupDeleteMergedBranches}
        onCancel={dialog.cancelBulkCleanup}
        onConfirm={() => void dialog.confirmBulkCleanup()}
      />
    </>
  );
}
