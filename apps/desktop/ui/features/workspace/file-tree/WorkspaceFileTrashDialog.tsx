/**
 * Confirmation dialog for moving a workspace file or directory to the OS trash,
 * escalating to an explicit permanent-delete confirmation strictly when OS trash
 * is unavailable (`trash_unavailable`), while warning when open tabs have unsaved edits.
 */
import type { WorkspaceDirectoryEntry } from "@pamu/contracts";
import type { TFunction } from "i18next";
import { Trash2 } from "lucide-react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/Button";
import { ConfirmDialog, ConfirmDialogBody } from "@/components/ConfirmDialog";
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

// Builds shared title, description, warning, and footer slots for trash and permanent-delete confirmation.
function buildTrashDialogContent(params: {
  displayName: string;
  mode: WorkspaceFileDeleteMode;
  dirtyTabCount: number;
  busy: boolean;
  onConfirm: () => Promise<void>;
  onCancel: () => void;
  t: TFunction;
}) {
  const { displayName, mode, dirtyTabCount, busy, onConfirm, onCancel, t } =
    params;
  const isPermanent = mode === "permanent";

  return {
    title: t(
      isPermanent
        ? "files.permanentDeleteDialogTitle"
        : "files.trashDialogTitle",
    ),
    description: t(
      isPermanent
        ? "files.permanentDeleteDialogDescription"
        : "files.trashDialogDescription",
      { name: displayName },
    ),
    warning:
      dirtyTabCount > 0 ? (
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
      ) : null,
    footer: (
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
    ),
  };
}

// Renders the portal-free confirmation body for static rendering and modal composition.
export function WorkspaceFileTrashDialogBody({
  target,
  mode = "trash",
  dirtyTabCount,
  busy,
  onConfirm,
  onCancel,
}: WorkspaceFileTrashDialogProps) {
  const { t } = useTranslation();
  const content = buildTrashDialogContent({
    displayName: target?.name ?? "",
    mode,
    dirtyTabCount,
    busy,
    onConfirm,
    onCancel,
    t,
  });

  return (
    <ConfirmDialogBody
      withinAlertDialog={false}
      tone="destructive"
      busy={busy}
      icon={<Trash2 />}
      title={content.title}
      description={content.description}
      footer={content.footer}
    >
      {content.warning}
    </ConfirmDialogBody>
  );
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
  const content = buildTrashDialogContent({
    displayName: target?.name ?? "",
    mode,
    dirtyTabCount,
    busy,
    onConfirm,
    onCancel,
    t,
  });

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
      title={content.title}
      description={content.description}
      footer={content.footer}
    >
      {content.warning}
    </ConfirmDialog>
  );
}
