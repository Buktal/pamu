/**
 * Shared active-turn, pending-interaction, in-flight worktree creation, checkpoint restore,
 * remote Git delivery, and unsaved-file summary list rendered inside both `ExitConfirmDialog`
 * and `UpdateStatusDialog` before guarded shutdown or installer handoff.
 */

import type {
  ActiveCheckpointRestoreSummary,
  ActiveCompactionSummary,
  ActiveGitDeliverySummary,
  ActiveInstallerTaskSummary,
  ActiveLocalGitWriteSummary,
  ActiveMcpToolCallSummary,
  ActiveTerminalSummary,
  ActiveTurnSummary,
  ActiveWorktreeCreationSummary,
  PendingInteractionSummary,
  TurnStatus,
  UnsavedFileBufferSummary,
} from "@pamu/contracts";
import {
  CloudUpload,
  FolderGit2,
  Minimize2,
  ShieldAlert,
  Undo2,
} from "lucide-react";
import { useTranslation } from "react-i18next";
import { StatusBadge } from "@/components/StatusBadge";
import { Separator } from "@/components/ui/separator";
import { ExitExtraWorkSections } from "@/features/shell/lifecycle/ExitExtraWorkSections";
import { UnsavedFileList } from "@/features/workspace-pane/unsaved-guard";
import { providerDisplayLabel } from "@/features/workspaces";
import type { TranslationKey } from "@/i18n";

// Maps active turn statuses to localized exit-confirmation badge keys.
function exitTurnStatusKey(status: TurnStatus): TranslationKey {
  if (status === "queued") return "thread.statusQueued";
  if (status === "starting") return "thread.statusStarting";
  if (status === "stopping") return "thread.statusStopping";
  return "thread.statusRunning";
}

// Renders in-flight checkpoint restores blocking safe exit or update restart.
function ExitCheckpointRestoresSection({
  activeCheckpointRestores,
}: {
  activeCheckpointRestores: readonly ActiveCheckpointRestoreSummary[];
}) {
  const { t } = useTranslation();
  if (activeCheckpointRestores.length === 0) return null;

  return (
    <section
      data-testid="exit-checkpoint-restores-section"
      className="flex flex-col gap-1.5"
    >
      <div className="flex items-center gap-1.5">
        <Undo2 className="size-3.5 text-warning" />
        <span className="text-ui-xs font-medium text-muted-foreground">
          {t("exit.activeCheckpointRestoresHeading", {
            count: activeCheckpointRestores.length,
          })}
        </span>
      </div>
      <div className="flex flex-col gap-1.5">
        {activeCheckpointRestores.map((item) => (
          <div
            key={item.txId}
            data-testid={`exit-checkpoint-restore-${item.txId}`}
            className="flex items-center justify-between gap-2 rounded-xl border border-border-subtle bg-card px-3 py-2"
          >
            <div className="flex min-w-0 flex-col gap-0.5">
              <span className="truncate text-ui-control font-medium text-card-foreground">
                {item.threadTitle ?? t("thread.untitled")}
              </span>
              <span className="truncate font-mono text-ui-xs text-muted-foreground tabular-nums">
                {item.selectedFileCount === 1
                  ? t("exit.checkpointRestoreFilesCountOne")
                  : t("exit.checkpointRestoreFilesCount", {
                      count: item.selectedFileCount,
                    })}
              </span>
            </div>
            <StatusBadge tone="warning" className="shrink-0 font-normal">
              {t("exit.checkpointRestoreStatus")}
            </StatusBadge>
          </div>
        ))}
      </div>
    </section>
  );
}

// Renders in-flight remote Git deliveries (push or PR creation) blocking safe exit or update restart.
function ExitGitDeliveriesSection({
  activeGitDeliveries,
}: {
  activeGitDeliveries: readonly ActiveGitDeliverySummary[];
}) {
  const { t } = useTranslation();
  if (activeGitDeliveries.length === 0) return null;

  return (
    <section
      data-testid="exit-git-deliveries-section"
      className="flex flex-col gap-1.5"
    >
      <div className="flex items-center gap-1.5">
        <CloudUpload className="size-3.5 text-warning" />
        <span className="text-ui-xs font-medium text-muted-foreground">
          {t("exit.activeGitDeliveriesHeading", {
            count: activeGitDeliveries.length,
          })}
        </span>
      </div>
      <div className="flex flex-col gap-1.5">
        {activeGitDeliveries.map((item) => {
          const targetLabel =
            item.branchName && item.remoteName
              ? `${item.branchName} → ${item.remoteName}`
              : (item.branchName ??
                item.remoteName ??
                t("exit.gitDeliveryFallback"));
          return (
            <div
              key={item.operationId}
              data-testid={`exit-git-delivery-${item.operationId}`}
              className="flex items-center justify-between gap-2 rounded-xl border border-border-subtle bg-card px-3 py-2"
            >
              <div className="flex min-w-0 flex-col gap-0.5">
                <span className="truncate font-mono text-ui-control font-medium text-card-foreground">
                  {targetLabel}
                </span>
                <span className="truncate text-ui-xs text-muted-foreground">
                  {item.workspaceName ?? item.workspaceId}
                </span>
              </div>
              <StatusBadge tone="warning" className="shrink-0 font-normal">
                {item.kind === "create_pull_request"
                  ? t("exit.gitDeliveryKindCreatePr")
                  : t("exit.gitDeliveryKindPush")}
              </StatusBadge>
            </div>
          );
        })}
      </div>
    </section>
  );
}

// Renders in-flight or queued context compactions blocking safe exit or update restart.
function ExitCompactionsSection({
  activeCompactions,
}: {
  activeCompactions: readonly ActiveCompactionSummary[];
}) {
  const { t } = useTranslation();
  if (activeCompactions.length === 0) return null;

  return (
    <section
      data-testid="exit-compactions-section"
      className="flex flex-col gap-1.5"
    >
      <div className="flex items-center gap-1.5">
        <Minimize2 className="size-3.5 text-info" />
        <span className="text-ui-xs font-medium text-muted-foreground">
          {t("exit.activeCompactionsHeading", {
            count: activeCompactions.length,
          })}
        </span>
      </div>
      <div className="flex flex-col gap-1.5">
        {activeCompactions.map((item) => (
          <div
            key={`${item.threadId}:${item.turnId ?? "queued"}`}
            data-testid={`exit-compaction-${item.threadId}`}
            className="flex items-center justify-between gap-2 rounded-xl border border-border-subtle bg-card px-3 py-2"
          >
            <div className="flex min-w-0 flex-col gap-0.5">
              <span className="truncate text-ui-control font-medium text-card-foreground">
                {item.threadTitle ?? t("thread.untitled")}
              </span>
              <span className="text-ui-xs text-muted-foreground">
                {providerDisplayLabel(item.provider)}
              </span>
            </div>
            <StatusBadge
              tone={item.status === "queued" ? "warning" : "info"}
              className="shrink-0 font-normal"
            >
              {item.status === "queued"
                ? t("exit.compactionStatusQueued")
                : t("exit.compactionStatusRunning")}
            </StatusBadge>
          </div>
        ))}
      </div>
    </section>
  );
}

// Renders active turns, pending approvals/questions, worktree creations, checkpoint restores, remote Git deliveries, active compactions, active terminals, local Git writes, in-flight MCP calls, installer tasks, and unsaved files shared by quit and update-restart guards.
export function ExitPendingWorkSummary({
  activeTurns,
  pendingInteractions,
  activeWorktreeCreations = [],
  activeCheckpointRestores = [],
  activeGitDeliveries = [],
  activeCompactions = [],
  activeTerminals = [],
  activeLocalGitWrites = [],
  activeMcpToolCalls = [],
  activeInstallerTasks = [],
  unsavedFiles = [],
}: {
  activeTurns: readonly ActiveTurnSummary[];
  pendingInteractions: readonly PendingInteractionSummary[];
  activeWorktreeCreations?: readonly ActiveWorktreeCreationSummary[];
  activeCheckpointRestores?: readonly ActiveCheckpointRestoreSummary[];
  activeGitDeliveries?: readonly ActiveGitDeliverySummary[];
  activeCompactions?: readonly ActiveCompactionSummary[];
  activeTerminals?: readonly ActiveTerminalSummary[];
  activeLocalGitWrites?: readonly ActiveLocalGitWriteSummary[];
  activeMcpToolCalls?: readonly ActiveMcpToolCallSummary[];
  activeInstallerTasks?: readonly ActiveInstallerTaskSummary[];
  unsavedFiles?: readonly UnsavedFileBufferSummary[];
}) {
  const { t } = useTranslation();
  const hasTurnOrInteractionWork =
    activeTurns.length > 0 || pendingInteractions.length > 0;
  const hasPriorBeforeCheckpoints =
    hasTurnOrInteractionWork || activeWorktreeCreations.length > 0;
  const hasPriorBeforeGitDeliveries =
    hasPriorBeforeCheckpoints || activeCheckpointRestores.length > 0;
  const hasPriorBeforeCompactions =
    hasPriorBeforeGitDeliveries || activeGitDeliveries.length > 0;
  const hasPriorBeforeExtras =
    hasPriorBeforeCompactions || activeCompactions.length > 0;
  const hasRuntimeWork =
    hasPriorBeforeExtras ||
    activeTerminals.length > 0 ||
    activeLocalGitWrites.length > 0 ||
    activeMcpToolCalls.length > 0 ||
    activeInstallerTasks.length > 0;

  return (
    <>
      {activeTurns.length > 0 && (
        <section className="flex flex-col gap-1.5">
          <div className="flex items-center justify-between">
            <span className="text-ui-xs font-medium text-muted-foreground">
              {t("exit.activeTurnsHeading", { count: activeTurns.length })}
            </span>
          </div>
          <div className="flex flex-col gap-1.5">
            {activeTurns.map((turn) => (
              <div
                key={turn.turnId}
                className="flex items-center justify-between gap-2 rounded-xl border border-border-subtle bg-card px-3 py-2"
              >
                <div className="flex min-w-0 flex-col gap-0.5">
                  <span className="truncate text-ui-control font-medium text-card-foreground">
                    {turn.threadTitle ?? t("thread.untitled")}
                  </span>
                  <span className="text-ui-xs text-muted-foreground">
                    {providerDisplayLabel(turn.provider)}
                  </span>
                </div>
                <StatusBadge
                  tone={turn.status === "stopping" ? "warning" : "info"}
                  className="shrink-0 font-normal"
                >
                  {t(exitTurnStatusKey(turn.status))}
                </StatusBadge>
              </div>
            ))}
          </div>
        </section>
      )}

      {activeTurns.length > 0 && pendingInteractions.length > 0 && (
        <Separator />
      )}

      {pendingInteractions.length > 0 && (
        <section className="flex flex-col gap-1.5">
          <div className="flex items-center gap-1.5">
            <ShieldAlert className="size-3.5 text-warning" />
            <span className="text-ui-xs font-medium text-muted-foreground">
              {t("exit.pendingInteractionsHeading", {
                count: pendingInteractions.length,
              })}
            </span>
          </div>
          <div className="flex flex-col gap-1.5">
            {pendingInteractions.map((item) => (
              <div
                key={item.requestId}
                className="flex items-center justify-between gap-2 rounded-xl border border-border-subtle bg-card px-3 py-2"
              >
                <div className="flex min-w-0 flex-col gap-0.5">
                  <span className="truncate text-ui-control font-medium text-card-foreground">
                    {item.summary || t("exit.pendingInteractionFallback")}
                  </span>
                  <span className="truncate text-ui-xs text-muted-foreground">
                    {item.threadTitle ?? t("thread.untitled")}
                  </span>
                </div>
                <StatusBadge tone="warning" className="shrink-0 font-normal">
                  {item.kind === "question"
                    ? t("exit.kindQuestion")
                    : t("exit.kindApproval")}
                </StatusBadge>
              </div>
            ))}
          </div>
        </section>
      )}

      {hasTurnOrInteractionWork && activeWorktreeCreations.length > 0 && (
        <Separator />
      )}

      {activeWorktreeCreations.length > 0 && (
        <section
          data-testid="exit-worktree-creations-section"
          className="flex flex-col gap-1.5"
        >
          <div className="flex items-center gap-1.5">
            <FolderGit2 className="size-3.5 text-info" />
            <span className="text-ui-xs font-medium text-muted-foreground">
              {t("exit.activeWorktreeCreationsHeading", {
                count: activeWorktreeCreations.length,
              })}
            </span>
          </div>
          <div className="flex flex-col gap-1.5">
            {activeWorktreeCreations.map((item) => (
              <div
                key={item.operationId}
                data-testid={`exit-worktree-creation-${item.operationId}`}
                className="flex items-center justify-between gap-2 rounded-xl border border-border-subtle bg-card px-3 py-2"
              >
                <div className="flex min-w-0 flex-col gap-0.5">
                  <span className="truncate font-mono text-ui-control font-medium text-card-foreground">
                    {item.branchName ??
                      item.worktreePath ??
                      t("exit.worktreeCreationFallback")}
                  </span>
                  <span className="truncate text-ui-xs text-muted-foreground">
                    {item.workspaceName ?? item.workspaceId}
                  </span>
                </div>
                <StatusBadge tone="info" className="shrink-0 font-normal">
                  {t("exit.worktreeCreationStatus")}
                </StatusBadge>
              </div>
            ))}
          </div>
        </section>
      )}

      {hasPriorBeforeCheckpoints && activeCheckpointRestores.length > 0 && (
        <Separator />
      )}

      <ExitCheckpointRestoresSection
        activeCheckpointRestores={activeCheckpointRestores}
      />

      {hasPriorBeforeGitDeliveries && activeGitDeliveries.length > 0 && (
        <Separator />
      )}

      <ExitGitDeliveriesSection activeGitDeliveries={activeGitDeliveries} />

      {hasPriorBeforeCompactions && activeCompactions.length > 0 && (
        <Separator />
      )}

      <ExitCompactionsSection activeCompactions={activeCompactions} />

      <ExitExtraWorkSections
        hasPriorWork={hasPriorBeforeExtras}
        activeTerminals={activeTerminals}
        activeLocalGitWrites={activeLocalGitWrites}
        activeMcpToolCalls={activeMcpToolCalls}
        activeInstallerTasks={activeInstallerTasks}
      />

      {hasRuntimeWork && unsavedFiles.length > 0 && <Separator />}

      {unsavedFiles.length > 0 && (
        <UnsavedFileList
          files={unsavedFiles}
          headingText={t("exit.unsavedFilesHeading", {
            count: unsavedFiles.length,
          })}
          statusKeys={{
            modified: "exit.unsavedStatusModified",
            conflict: "exit.unsavedStatusConflict",
            missing: "exit.unsavedStatusMissing",
          }}
          sectionTestId="exit-unsaved-files-section"
          getItemTestId={(file) =>
            `exit-unsaved-file-${file.workspaceId}-${file.relativePath}`
          }
          fallbackWorkspaceId
          className="flex flex-col gap-1.5"
        />
      )}
    </>
  );
}
