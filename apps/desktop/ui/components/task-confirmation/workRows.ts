/** Projects the complete native exit summary into localized, ordered task rows. */
import type {
  GitDeliveryKind,
  RuntimeExitSummary,
  TurnStatus,
} from "@pamu/contracts";
import type { TFunction } from "i18next";
import {
  Activity,
  CloudUpload,
  FolderGit2,
  type LucideIcon,
  Minimize2,
  ShieldAlert,
  Undo2,
} from "lucide-react";
import type { TranslationKey } from "@/i18n";
import { providerDisplayLabel } from "@/lib/providerDescriptors";

export interface WorkRow {
  id: string;
  title: string;
  detail: string;
  status: string;
  tone: "info" | "warning";
  /** Marks non-default or blocking statuses that warrant semantic coloring. */
  highlightStatus?: boolean;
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

// Selects the active turn's localized lifecycle status.
function turnStatusKey(status: TurnStatus): TranslationKey {
  if (status === "starting") return "thread.statusStarting";
  if (status === "stopping") return "thread.statusStopping";
  return "exit.turnStatusRunning";
}

// Selects the localized status label for an in-flight remote Git delivery operation.
function gitDeliveryKindStatusKey(kind: GitDeliveryKind): TranslationKey {
  switch (kind) {
    case "fetch":
      return "exit.gitDeliveryKindFetch";
    case "pull":
      return "exit.gitDeliveryKindPull";
    case "create_pull_request":
      return "exit.gitDeliveryKindCreatePr";
    case "checkout_pull_request":
      return "exit.gitDeliveryKindCheckoutPr";
    case "push":
      return "exit.gitDeliveryKindPush";
  }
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
      icon: Activity,
      tone: "info",
      rows: summary.activeTurns.map(
        (item): WorkRow => ({
          id: item.turnId,
          title: item.threadTitle ?? t("thread.untitled"),
          detail: providerDisplayLabel(item.provider),
          status: t(turnStatusKey(item.status)),
          tone: item.status === "stopping" ? "warning" : "info",
          highlightStatus: item.status === "stopping",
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
          highlightStatus: true,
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
          highlightStatus: item.status === "queued",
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
          status: t(gitDeliveryKindStatusKey(item.kind)),
          tone: "warning",
          highlightStatus:
            item.kind === "create_pull_request" ||
            item.kind === "checkout_pull_request",
          mono: true,
          testId: `exit-git-delivery-${item.operationId}`,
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
  ].filter((section) => section.rows.length > 0);
}
