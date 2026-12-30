/**
 * Lightweight inline monospace quick-edit surface for workspace UTF-8 text files.
 * Provides synchronized line numbers, wrap mode, Tab/Shift+Tab indentation, Mod+S save,
 * Escape cancel, and external-modification conflict recovery banners.
 */
import { cn } from "cn";
import { AlertCircle, AlertTriangle, RefreshCw, Save } from "lucide-react";
import { type KeyboardEvent, useEffect, useMemo, useRef } from "react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/Button";
import { StatusAlert } from "@/components/StatusAlert";
import { applyShiftTabOutdent, applyTabIndent } from "./quickEditHelpers";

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

// Renders the inline monospace text editor with synchronized line-number gutter and conflict banner.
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
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);
  const gutterRef = useRef<HTMLDivElement | null>(null);

  // Focuses the editor immediately upon entering quick edit mode.
  useEffect(() => {
    textareaRef.current?.focus();
  }, []);

  const lineNumbers = useMemo(() => {
    const count = Math.max(1, draftContent.split("\n").length);
    return Array.from({ length: count }, (_, index) => index + 1);
  }, [draftContent]);

  // Synchronizes vertical scroll position between the editable textarea and the line-number gutter.
  const handleScroll = () => {
    if (gutterRef.current && textareaRef.current) {
      gutterRef.current.scrollTop = textareaRef.current.scrollTop;
    }
  };

  // Handles Mod+S save, Escape cancel, and Tab/Shift+Tab two-space indentation.
  const handleKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "s") {
      event.preventDefault();
      if (!saving) onSave();
      return;
    }
    if (event.key === "Escape") {
      event.preventDefault();
      if (!saving) onRequestCancel();
      return;
    }
    if (event.key !== "Tab") return;
    event.preventDefault();
    const el = event.currentTarget;
    const result = event.shiftKey
      ? applyShiftTabOutdent(el.value, el.selectionStart, el.selectionEnd)
      : applyTabIndent(el.value, el.selectionStart, el.selectionEnd);
    onChangeDraft(result.value);
    requestAnimationFrame(() => {
      el.setSelectionRange(result.selectionStart, result.selectionEnd);
    });
  };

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

      <div className="flex min-h-0 min-w-0 flex-1 overflow-hidden">
        <div
          ref={gutterRef}
          aria-hidden="true"
          className="pamu-scrollbar-hidden shrink-0 select-none overflow-hidden border-r border-border-subtle bg-surface px-3 py-3 text-right font-mono text-xs leading-6 tabular-nums text-subtle-foreground"
        >
          {lineNumbers.map((lineNumber) => (
            <div key={lineNumber}>{lineNumber}</div>
          ))}
        </div>
        <textarea
          ref={textareaRef}
          data-testid="workspace-file-quick-editor-input"
          aria-label={t("files.editEditorAriaLabel", { path: relativePath })}
          value={draftContent}
          disabled={saving}
          spellCheck={false}
          autoCapitalize="off"
          autoCorrect="off"
          wrap={wrapLines ? "soft" : "off"}
          onChange={(event) => onChangeDraft(event.target.value)}
          onScroll={handleScroll}
          onKeyDown={handleKeyDown}
          className={cn(
            "min-h-0 min-w-0 flex-1 resize-none border-0 bg-background px-4 py-3 font-mono text-xs leading-6 text-foreground outline-none",
            wrapLines
              ? "overflow-y-auto whitespace-pre-wrap break-words"
              : "overflow-auto whitespace-pre",
          )}
        />
      </div>
    </div>
  );
}
