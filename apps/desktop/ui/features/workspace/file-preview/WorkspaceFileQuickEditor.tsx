/**
 * Lightweight inline CodeMirror 6 quick-edit surface for workspace UTF-8 text files.
 * Delegates editor lifecycle, CJK IME safety, and compartment syncing to `useQuickEditorView`.
 */
import { AlertCircle, AlertTriangle, RefreshCw, Save } from "lucide-react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/Button";
import { StatusAlert } from "@/components/StatusAlert";
import { useQuickEditorView } from "./quickEditCodeMirror";

export interface WorkspaceFileQuickEditorProps {
  relativePath: string;
  draftContent: string;
  wrapLines: boolean;
  saving: boolean;
  saveError: string | null;
  hasConflict: boolean;
  onChangeDraft: (content: string) => void;
  onSave: () => void;
  onOverwrite: () => void;
  onDiscardAndReload: () => void;
  onRequestCancel: () => void;
}

// Renders the inline CodeMirror 6 editor with conflict recovery and save-error banners.
export function WorkspaceFileQuickEditor({
  relativePath,
  draftContent,
  wrapLines,
  saving,
  saveError,
  hasConflict,
  onChangeDraft,
  onSave,
  onOverwrite,
  onDiscardAndReload,
  onRequestCancel,
}: WorkspaceFileQuickEditorProps) {
  const { t } = useTranslation();
  const hostRef = useQuickEditorView({
    draftContent,
    wrapLines,
    saving,
    ariaLabel: t("files.editEditorAriaLabel", { path: relativePath }),
    onChangeDraft,
    onSave,
    onRequestCancel,
  });

  return (
    <div
      data-testid="workspace-file-quick-editor"
      className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden bg-background"
    >
      {hasConflict ? (
        <StatusAlert
          flush
          tone="warning"
          icon={<AlertTriangle />}
          title={t("files.editConflictTitle")}
          description={t("files.editConflictDescription")}
          action={
            <div className="flex flex-wrap items-center gap-1.5">
              <Button
                type="button"
                size="xs"
                variant="outline"
                disabled={saving}
                data-testid="file-preview-conflict-reload"
                onClick={onDiscardAndReload}
              >
                <RefreshCw />
                <span>{t("files.editConflictDiscardReload")}</span>
              </Button>
              <Button
                type="button"
                size="xs"
                variant="default"
                disabled={saving}
                data-testid="file-preview-conflict-overwrite"
                onClick={onOverwrite}
              >
                <Save />
                <span>{t("files.editConflictOverwrite")}</span>
              </Button>
            </div>
          }
          className="shrink-0 border-b border-border-subtle"
        />
      ) : null}

      {saveError ? (
        <StatusAlert
          flush
          tone="destructive"
          icon={<AlertCircle />}
          title={saveError}
          className="shrink-0 border-b border-border-subtle"
        />
      ) : null}

      <div
        ref={hostRef}
        data-testid="workspace-file-quick-editor-input"
        className="pamu-code-body min-h-0 min-w-0 flex-1 overflow-hidden bg-background"
      />
    </div>
  );
}
