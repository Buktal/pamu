/**
 * Single-click confirmation dialog shown before removing a non-empty workspace from Pamu.
 * Displays affected active chat, archived chat, and scheduled task counts while clearly stating
 * that local disk source files and managed Worktrees are never deleted.
 */

import type { Workspace, WorkspaceRemovePreview } from "@pamu/contracts";
import { Trash2 } from "lucide-react";
import { useState } from "react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/Button";
import { ConfirmDialog } from "@/components/ConfirmDialog";

export interface WorkspaceRemoveDialogProps {
  workspace: Workspace | null;
  preview: WorkspaceRemovePreview | null;
  onConfirm: (workspace: Workspace) => Promise<boolean>;
  onClose: () => void;
}

export interface WorkspaceRemoveDialogBodyProps {
  preview: WorkspaceRemovePreview;
}

// Pure dialog body rendering the workspace removal summary and affected record counts.
export function WorkspaceRemoveDialogBody({
  preview,
}: WorkspaceRemoveDialogBodyProps) {
  const { t } = useTranslation();
  return (
    <dl className="divide-y divide-border/50 rounded-xl bg-surface px-3.5">
      <div className="flex items-center justify-between gap-3 py-2.5 text-sm">
        <dt className="text-muted-foreground">
          {t("workspaceRemove.activeChats")}
        </dt>
        <dd
          data-testid="workspace-remove-active-count"
          className="font-mono font-medium text-foreground tabular-nums"
        >
          {preview.activeThreadCount}
        </dd>
      </div>
      <div className="flex items-center justify-between gap-3 py-2.5 text-sm">
        <dt className="text-muted-foreground">
          {t("workspaceRemove.archivedChats")}
        </dt>
        <dd
          data-testid="workspace-remove-archived-count"
          className="font-mono font-medium text-foreground tabular-nums"
        >
          {preview.archivedThreadCount}
        </dd>
      </div>
      <div className="flex items-center justify-between gap-3 py-2.5 text-sm">
        <dt className="text-muted-foreground">
          {t("workspaceRemove.scheduledTasks")}
        </dt>
        <dd
          data-testid="workspace-remove-tasks-count"
          className="font-mono font-medium text-foreground tabular-nums"
        >
          {preview.scheduledTaskCount}
        </dd>
      </div>
    </dl>
  );
}

// Runs confirmed workspace removal and closes the dialog only when removal succeeds.
export async function executeWorkspaceRemoveConfirm(
  workspace: Workspace,
  onConfirm: (workspace: Workspace) => Promise<boolean>,
  onClose: () => void,
): Promise<boolean> {
  const removed = await onConfirm(workspace);
  if (removed) onClose();
  return removed;
}

// Displays affected workspace counts and confirms cascading removal from Pamu without touching disk files.
export function WorkspaceRemoveDialog({
  workspace,
  preview,
  onConfirm,
  onClose,
}: WorkspaceRemoveDialogProps) {
  const { t } = useTranslation();
  const [removing, setRemoving] = useState(false);
  const open = workspace !== null && preview !== null;

  // Runs confirmed cascade removal while keeping the dialog open on failure.
  const handleConfirm = async () => {
    if (!workspace || removing) return;
    setRemoving(true);
    try {
      await executeWorkspaceRemoveConfirm(workspace, onConfirm, onClose);
    } finally {
      setRemoving(false);
    }
  };

  return (
    <ConfirmDialog
      open={open}
      onOpenChange={(nextOpen) => {
        if (!nextOpen && !removing) onClose();
      }}
      tone="destructive"
      icon={<Trash2 />}
      contentTestId="workspace-remove-dialog"
      contentClassName="sm:max-w-md"
      title={t("workspaceRemove.title", { name: workspace?.name ?? "" })}
      description={t("workspaceRemove.description")}
      locked={removing}
      busy={removing}
      footer={
        <>
          <Button
            type="button"
            variant="outline"
            disabled={removing}
            data-testid="workspace-remove-cancel"
            onClick={onClose}
          >
            {t("workspaceRemove.cancel")}
          </Button>
          <Button
            type="button"
            variant="destructive"
            disabled={removing}
            data-testid="workspace-remove-confirm"
            onClick={() => void handleConfirm()}
          >
            {t("workspaceRemove.confirm")}
          </Button>
        </>
      }
    >
      {workspace && preview && <WorkspaceRemoveDialogBody preview={preview} />}
    </ConfirmDialog>
  );
}
