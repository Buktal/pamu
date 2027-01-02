/**
 * Confirmation dialog for moving a workspace file or directory to the OS trash,
 * escalating to an explicit permanent-delete confirmation strictly when OS trash
 * is unavailable (`trash_unavailable`), while warning when open tabs have unsaved edits.
 */
import type { WorkspaceDirectoryEntry } from "@pamu/contracts";
import { Trash2 } from "lucide-react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/Button";
import { ConfirmDialog } from "@/components/ConfirmDialog";
import { StatusAlert } from "@/components/StatusAlert";
import type { WorkspaceFileDeleteMode } from "./useWorkspaceFileTreeCrud";

export interface WorkspaceFileTrashDialogProps {
  target: WorkspaceDirectoryEntry | null;
  mode?: WorkspaceFileDeleteMode;
  dirtyTabCount: number;
  busy: boolean;
  onConfirm: () => Promise<void>;
  onCancel: () => void;
}

// Renders a destructive confirmation modal before moving a workspace entry to OS trash
// or permanently deleting it after an explicit `trash_unavailable` escalation.
export function WorkspaceFileTrashDialog({
  target,
  mode = "trash",
  dirtyTabCount,
  busy,
  onConfirm,
  onCancel,
}: WorkspaceFileTrashDialogProps) {
  const { t } = useTranslation();
  const displayName = target?.name ?? "";
  const isPermanent = mode === "permanent";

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
      title={t(
        isPermanent
          ? "files.permanentDeleteDialogTitle"
          : "files.trashDialogTitle",
      )}
      description={t(
        isPermanent
          ? "files.permanentDeleteDialogDescription"
          : "files.trashDialogDescription",
        { name: displayName },
      )}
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
            data-testid={
              isPermanent
                ? "workspace-file-permanent-delete-confirm"
                : "workspace-file-trash-confirm"
            }
          >
            {t(
              isPermanent
                ? "files.permanentDeleteDialogConfirm"
                : "files.trashDialogConfirm",
            )}
          </Button>
        </>
      }
    >
      {dirtyTabCount > 0 ? (
        <StatusAlert
          tone="warning"
          density="compact"
          description={t(
            isPermanent
              ? "files.permanentDeleteDialogDirtyWarning"
              : "files.trashDialogDirtyWarning",
            {
              name: displayName,
              count: dirtyTabCount,
            },
          )}
        />
      ) : null}
    </ConfirmDialog>
  );
}
