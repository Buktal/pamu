/**
 * Semantic conflict banner rendered above the editor when a dirty workspace file diverges from disk
 * (either via external/Agent watcher recheck or explicit CAS save rejection).
 * Surfaces inline Diff toggle, Adopt Disk Version, and explicit Force Overwrite actions.
 */
import {
  AlertTriangle,
  Download,
  GitCompareArrows,
  Upload,
} from "lucide-react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/Button";
import { StatusAlert } from "@/components/StatusAlert";
import type { FileTabConflictState } from "../file-editor/fileEditorModel";
import { formatFileByteSize } from "../file-preview/filePreviewModel";

export interface WorkspaceFileConflictBannerProps {
  conflict: FileTabConflictState;
  saving: boolean;
  onToggleDiff: () => void;
  onAdoptDisk: () => void;
  onOverwriteDisk: () => void;
}

// Renders the semantic conflict resolution banner preserving both disk and unsaved local edits.
export function WorkspaceFileConflictBanner({
  conflict,
  saving,
  onToggleDiff,
  onAdoptDisk,
  onOverwriteDisk,
}: WorkspaceFileConflictBannerProps) {
  const { t } = useTranslation();
  const detailHint =
    conflict.diskContent.kind === "binary"
      ? t("files.conflictBinaryHint")
      : conflict.diskContent.kind === "too_large"
        ? t("files.conflictTooLargeHint", {
            limit: formatFileByteSize(conflict.diskContent.limitBytes),
          })
        : null;

  return (
    <div
      data-testid="workspace-file-conflict-banner"
      className="shrink-0 border-b border-border-subtle px-3 py-2"
    >
      <StatusAlert
        tone="warning"
        icon={<AlertTriangle />}
        title={t("files.conflictTitle")}
        description={t("files.conflictDescription")}
        action={
          <>
            <Button
              type="button"
              variant="outline"
              size="xs"
              data-testid="workspace-file-conflict-toggle-diff"
              aria-pressed={conflict.showingDiff}
              disabled={saving}
              onClick={onToggleDiff}
              className="border-warning bg-card"
            >
              <GitCompareArrows />
              <span>
                {conflict.showingDiff
                  ? t("files.conflictHideDiff")
                  : t("files.conflictViewDiff")}
              </span>
            </Button>
            <Button
              type="button"
              variant="outline"
              size="xs"
              data-testid="workspace-file-conflict-adopt-disk"
              disabled={saving}
              onClick={onAdoptDisk}
              className="border-warning bg-card"
            >
              <Download />
              <span>{t("files.conflictAdoptDisk")}</span>
            </Button>
            <Button
              type="button"
              variant="default"
              size="xs"
              data-testid="workspace-file-conflict-overwrite"
              disabled={saving}
              onClick={onOverwriteDisk}
            >
              <Upload />
              <span>{t("files.conflictOverwriteDisk")}</span>
            </Button>
          </>
        }
      >
        {detailHint && (
          <span className="text-ui-xs font-medium text-warning-surface-foreground">
            {detailHint}
          </span>
        )}
      </StatusAlert>
    </div>
  );
}
