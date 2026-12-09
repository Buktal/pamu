/**
 * Semantic path-changed banner rendered above the editor when a dirty file's disk target was
 * externally deleted, moved/renamed, or replaced by a directory. Preserves the in-memory edit
 * buffer and offers "Save again to original path" (only for deleted files) plus "Discard edits".
 */
import { AlertCircle, AlertTriangle, RotateCcw, Save } from "lucide-react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/Button";
import { StatusAlert } from "@/components/StatusAlert";
import { cn } from "@/lib/utils";
import type { FileTabPathChangeState } from "../file-editor/fileEditorModel";

export interface WorkspaceFilePathChangedBannerProps {
  pathChange: FileTabPathChangeState;
  saving: boolean;
  onSaveToOriginalPath: () => void;
  onDiscard: () => void;
}

// Renders the external deletion or directory-replacement recovery banner for a dirty editor buffer.
export function WorkspaceFilePathChangedBanner({
  pathChange,
  saving,
  onSaveToOriginalPath,
  onDiscard,
}: WorkspaceFilePathChangedBannerProps) {
  const { t } = useTranslation();
  const isReplacedByDir = pathChange.reason === "replaced_by_directory";

  return (
    <div
      data-testid="workspace-file-path-changed-banner"
      className="shrink-0 border-b border-border-subtle px-3 py-2"
    >
      <StatusAlert
        tone={isReplacedByDir ? "destructive" : "warning"}
        icon={isReplacedByDir ? <AlertCircle /> : <AlertTriangle />}
        title={
          isReplacedByDir
            ? t("files.pathChangedDirectoryTitle")
            : t("files.pathChangedDeletedTitle")
        }
        description={
          isReplacedByDir
            ? t("files.pathChangedDirectoryDescription")
            : t("files.pathChangedDeletedDescription")
        }
        action={
          <>
            {!isReplacedByDir && (
              <Button
                type="button"
                variant="default"
                size="xs"
                data-testid="workspace-file-path-changed-recreate"
                disabled={saving}
                onClick={onSaveToOriginalPath}
              >
                <Save />
                <span>{t("files.pathChangedSaveOriginal")}</span>
              </Button>
            )}
            <Button
              type="button"
              variant="outline"
              size="xs"
              data-testid="workspace-file-path-changed-discard"
              disabled={saving}
              onClick={onDiscard}
              className={cn(
                "bg-card",
                isReplacedByDir ? "border-destructive" : "border-warning",
              )}
            >
              <RotateCcw />
              <span>{t("files.pathChangedDiscard")}</span>
            </Button>
          </>
        }
      />
    </div>
  );
}
