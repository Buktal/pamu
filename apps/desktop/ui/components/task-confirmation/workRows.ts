/** Projects the complete native exit summary into localized, ordered task rows. */
import type {
  InstallAction,
  LocalGitWriteKind,
  RuntimeExitSummary,
  TurnStatus,
} from "@pamu/contracts";
import type { TFunction } from "i18next";
import {
  CloudUpload,
  Download,
  FolderGit2,
  GitBranch,
  type LucideIcon,
  Minimize2,
  Plug,
  ShieldAlert,
  Terminal,
  Undo2,
} from "lucide-react";
import type { TranslationKey } from "@/i18n";
import { providerDisplayLabel } from "@/lib/providerLabel";

export interface WorkRow {
  id: string;
  title: string;
  detail: string;
  status: string;
  tone: "info" | "warning";
  mono?: boolean;
  numericDetail?: boolean;
  testId?: string;
}

export interface WorkSection {
  id: string;
  heading: TranslationKey;
  icon?: LucideIcon;
  tone: "info" | "warning";
  rows: WorkRow[];
  testId?: string;
}

const LOCAL_GIT_LABELS: Record<LocalGitWriteKind, TranslationKey> = {
  stage: "exit.localGitWriteStage",
  unstage: "exit.localGitWriteUnstage",
  commit: "exit.localGitWriteCommit",
  switch_branch: "exit.localGitWriteSwitchBranch",
  create_branch: "exit.localGitWriteCreateBranch",
};
const INSTALL_LABELS: Record<InstallAction, TranslationKey> = {
  install: "exit.installerActionInstall",
  upgrade: "exit.installerActionUpgrade",
  uninstall: "exit.installerActionUninstall",
};

// Selects the active turn's localized lifecycle status.
function turnStatusKey(status: TurnStatus): TranslationKey {
  if (status === "queued") return "thread.statusQueued";
  if (status === "starting") return "thread.statusStarting";
  if (status === "stopping") return "thread.statusStopping";
  return "thread.statusRunning";
}

// Projects thread execution, interactions and context compaction into task rows.
function threadSections(
  summary: RuntimeExitSummary,
  t: TFunction,
): [WorkSection, WorkSection, WorkSection] {
  return [
    {
      id: "turns",
      heading: "exit.activeTurnsHeading",
      tone: "info",
      rows: summary.activeTurns.map(
        (item): WorkRow => ({
          id: item.turnId,
          title: item.threadTitle ?? t("thread.untitled"),
          detail: providerDisplayLabel(item.provider),
          status: t(turnStatusKey(item.status)),
          tone: item.status === "stopping" ? "warning" : "info",
        }),
      ),
    },
    {
      id: "interactions",
      heading: "exit.pendingInteractionsHeading",
      icon: ShieldAlert,
      tone: "warning",
      rows: summary.pendingInteractions.map(
        (item): WorkRow => ({
          id: item.requestId,
          title: item.summary || t("exit.pendingInteractionFallback"),
          detail: item.threadTitle ?? t("thread.untitled"),
          status: t(
            item.kind === "question"
              ? "exit.kindQuestion"
              : "exit.kindApproval",
          ),
          tone: "warning",
        }),
      ),
    },
    {
      id: "compactions",
      heading: "exit.activeCompactionsHeading",
      icon: Minimize2,
      tone: "info",
      testId: "exit-compactions-section",
      rows: summary.activeCompactions.map(
        (item): WorkRow => ({
          id: `${item.threadId}:${item.turnId ?? "queued"}`,
          title: item.threadTitle ?? t("thread.untitled"),
          detail: providerDisplayLabel(item.provider),
          status: t(
            item.status === "queued"
              ? "exit.compactionStatusQueued"
              : "exit.compactionStatusRunning",
          ),
          tone: item.status === "queued" ? "warning" : "info",
          testId: `exit-compaction-${item.threadId}`,
        }),
      ),
    },
  ];
}

// Projects workspace creation, restoration and remote delivery into task rows.
function workspaceSections(
  summary: RuntimeExitSummary,
  t: TFunction,
): WorkSection[] {
  return [
    {
      id: "worktrees",
      heading: "exit.activeWorktreeCreationsHeading",
      icon: FolderGit2,
      tone: "info",
      testId: "exit-worktree-creations-section",
      rows: summary.activeWorktreeCreations.map(
        (item): WorkRow => ({
          id: item.operationId,
          title:
            item.branchName ??
            item.worktreePath ??
            t("exit.worktreeCreationFallback"),
          detail: item.workspaceName ?? item.workspaceId,
          status: t("exit.worktreeCreationStatus"),
          tone: "info",
          mono: true,
          testId: `exit-worktree-creation-${item.operationId}`,
        }),
      ),
    },
    {
      id: "checkpoints",
      heading: "exit.activeCheckpointRestoresHeading",
      icon: Undo2,
      tone: "warning",
      testId: "exit-checkpoint-restores-section",
      rows: summary.activeCheckpointRestores.map(
        (item): WorkRow => ({
          id: item.txId,
          title: item.threadTitle ?? t("thread.untitled"),
          detail: t(
            item.selectedFileCount === 1
              ? "exit.checkpointRestoreFilesCountOne"
              : "exit.checkpointRestoreFilesCount",
            { count: item.selectedFileCount },
          ),
          status: t("exit.checkpointRestoreStatus"),
          tone: "warning",
          numericDetail: true,
          testId: `exit-checkpoint-restore-${item.txId}`,
        }),
      ),
    },
    {
      id: "deliveries",
      heading: "exit.activeGitDeliveriesHeading",
      icon: CloudUpload,
      tone: "warning",
      testId: "exit-git-deliveries-section",
      rows: summary.activeGitDeliveries.map(
        (item): WorkRow => ({
          id: item.operationId,
          title:
            item.branchName && item.remoteName
              ? `${item.branchName} → ${item.remoteName}`
              : (item.branchName ??
                item.remoteName ??
                t("exit.gitDeliveryFallback")),
          detail: item.workspaceName ?? item.workspaceId,
          status: t(
            item.kind === "create_pull_request"
              ? "exit.gitDeliveryKindCreatePr"
              : "exit.gitDeliveryKindPush",
          ),
          tone: "warning",
          mono: true,
          testId: `exit-git-delivery-${item.operationId}`,
        }),
      ),
    },
  ];
}

// Projects running services and their active operations into task rows.
function serviceSections(
  summary: RuntimeExitSummary,
  t: TFunction,
): WorkSection[] {
  return [
    {
      id: "terminals",
      heading: "exit.activeTerminalsHeading",
      icon: Terminal,
      tone: "warning",
      testId: "exit-terminals-section",
      rows: summary.activeTerminals.map(
        (item): WorkRow => ({
          id: item.terminalId,
          title: item.title,
          detail: item.workspaceName ?? item.workspaceId,
          status: t("exit.terminalStatusRunning"),
          tone: "warning",
          mono: true,
          testId: `exit-terminal-${item.terminalId}`,
        }),
      ),
    },
    {
      id: "git-writes",
      heading: "exit.activeLocalGitWritesHeading",
      icon: GitBranch,
      tone: "warning",
      testId: "exit-local-git-writes-section",
      rows: summary.activeLocalGitWrites.map(
        (item): WorkRow => ({
          id: item.operationId,
          title: item.detail
            ? `${t(LOCAL_GIT_LABELS[item.kind])}: ${item.detail}`
            : t(LOCAL_GIT_LABELS[item.kind]),
          detail: item.workspaceName ?? item.workspaceId,
          status: t("exit.localGitWriteStatus"),
          tone: "warning",
          testId: `exit-local-git-write-${item.operationId}`,
        }),
      ),
    },
    {
      id: "mcp-calls",
      heading: "exit.activeMcpToolCallsHeading",
      icon: Plug,
      tone: "info",
      testId: "exit-mcp-tool-calls-section",
      rows: summary.activeMcpToolCalls.map(
        (item): WorkRow => ({
          id: item.callId,
          title: item.toolName,
          detail: item.serverName,
          status: t("exit.mcpToolCallStatus"),
          tone: "info",
          mono: true,
          testId: `exit-mcp-tool-call-${item.callId}`,
        }),
      ),
    },
    {
      id: "installers",
      heading: "exit.activeInstallerTasksHeading",
      icon: Download,
      tone: "warning",
      testId: "exit-installer-tasks-section",
      rows: summary.activeInstallerTasks.map(
        (item): WorkRow => ({
          id: item.taskId,
          title: item.displayName,
          detail: t(INSTALL_LABELS[item.action]),
          status: t(
            item.stage === "queued"
              ? "exit.installerStatusQueued"
              : "exit.installerStatusRunning",
          ),
          tone: item.stage === "queued" ? "warning" : "info",
          testId: `exit-installer-task-${item.taskId}`,
        }),
      ),
    },
  ];
}

// Builds populated sections in the stable exit-barrier display order.
export function buildWorkSections(
  summary: RuntimeExitSummary,
  t: TFunction,
): WorkSection[] {
  const [turns, interactions, compactions] = threadSections(summary, t);
  return [
    turns,
    interactions,
    ...workspaceSections(summary, t),
    compactions,
    ...serviceSections(summary, t),
  ].filter((section) => section.rows.length > 0);
}
