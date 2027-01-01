/**
 * Confirmation dialog for moving a workspace file or directory to the OS trash,
 * warning explicitly when open preview tabs under the target have unsaved edits.
 */
import type { WorkspaceDirectoryEntry } from "@pamu/contracts";
import { Trash2 } from "lucide-react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/Button";
import { ConfirmDialog } from "@/components/ConfirmDialog";
import { StatusAlert } from "@/components/StatusAlert";

export interface WorkspaceFileTrashDialogProps {
  target: WorkspaceDirectoryEntry | null;
  dirtyTabCount: number;
  busy: boolean;
  onConfirm: () => Promise<void>;
  onCancel: () => void;
}

// Renders a destructive confirmation modal before moving a workspace entry to OS trash.
export function WorkspaceFileTrashDialog({
  target,
  dirtyTabCount,
  busy,
  onConfirm,
  onCancel,
}: WorkspaceFileTrashDialogProps) {
  const { t } = useTranslation();
  const displayName = target?.name ?? "";

  return (
    <ConfirmDialog
      open={target !== null}
      onOpenChange={(open) => {
        if (!open && !busy) onCancel();
      }}
      tone="destructive"
      busy={busy}
      locked={busy}
      icon={<Trash2 />}
      contentTestId="workspace-file-trash-dialog"
      title={t("files.trashDialogTitle")}
      description={t("files.trashDialogDescription", { name: displayName })}
      footer={
        <>
          <Button
            type="button"
            variant="outline"
            size="sm"
            disabled={busy}
            onClick={onCancel}
            data-testid="workspace-file-trash-cancel"
          >
            {t("files.cancelEditAction")}
          </Button>
          <Button
            type="button"
            variant="destructive"
            size="sm"
            disabled={busy}
            onClick={() => void onConfirm()}
            data-testid="workspace-file-trash-confirm"
          >
            {t("files.trashDialogConfirm")}
          </Button>
        </>
      }
    >
      {dirtyTabCount > 0 && (
        <StatusAlert
          tone="warning"
          density="compact"
          description={t("files.trashDialogDirtyWarning", {
            name: displayName,
            count: dirtyTabCount,
          })}
        />
      )}
    </ConfirmDialog>
  );
}
