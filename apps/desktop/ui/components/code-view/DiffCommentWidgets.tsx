/**
 * Inline diff review comment editor and saved comment card rendered inside `@pierre/diffs`
 * annotation slots beneath the anchored line or range.
 */
import type { DiffLineAnnotation } from "@pierre/diffs";
import { cn } from "cn";
import { Pencil, Trash2 } from "lucide-react";
import { type ReactNode, useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/Button";
import {
  AppTextarea,
  FormField,
  FormFieldDescription,
  FormFieldLabel,
} from "@/components/FormField";
import { StatusBadge } from "@/components/StatusBadge";
import {
  type DiffCommentSide,
  type DiffLineComment,
  type DiffLineRange,
  formatDiffLineRangeLabel,
  MAX_DIFF_COMMENT_BODY_CHARS,
} from "@/lib/diff-comments";
import { extractPathBasename } from "@/lib/executionRoot";
import {
  formatShortcutLabel,
  getShortcutSpec,
  isImeComposing,
  isModEnterSubmit,
} from "@/lib/shortcuts";
import { useSettingsStore } from "@/state";
import type { CodeViewDiffAnnotation } from "./codeViewModel";

export interface DiffLineCommentEditorProps {
  filePath: string;
  range: DiffLineRange;
  initialBody?: string;
  isEditing?: boolean;
  focusNonce?: number;
  onSave: (body: string) => boolean;
  onCancel: () => void;
}

export interface DiffLineCommentCardProps {
  comment: DiffLineComment;
  onEdit: (comment: DiffLineComment) => void;
  onDelete: (commentId: string) => void;
}

// Formats a compact side indicator pill label for additions or deletions.
function sideLabelKey(
  side: DiffCommentSide,
): "diffComments.sideAdditions" | "diffComments.sideDeletions" {
  return side === "deletions"
    ? "diffComments.sideDeletions"
    : "diffComments.sideAdditions";
}

// Renders the inline comment composer anchored beneath a selected diff line or line range.
export function DiffLineCommentEditor({
  filePath,
  range,
  initialBody = "",
  isEditing = false,
  focusNonce = 0,
  onSave,
  onCancel,
}: DiffLineCommentEditorProps) {
  const { t } = useTranslation();
  const platform = useSettingsStore((state) => state.hostInfo.platform);
  const [draft, setDraft] = useState(initialBody);
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);

  useEffect(() => {
    setDraft(initialBody);
  }, [initialBody]);

  useEffect(() => {
    void focusNonce;
    textareaRef.current?.focus();
  }, [focusNonce]);

  const rangeLabel = formatDiffLineRangeLabel(
    range.side,
    range.startLine,
    range.endLine,
  );
  const fileName = extractPathBasename(filePath);
  const submitShortcut = formatShortcutLabel(
    getShortcutSpec("submit-diff-review"),
    platform,
  );
  const canSave = draft.trim().length > 0;

  const handleSubmit = () => {
    if (!canSave) return;
    onSave(draft);
  };

  return (
    <div
      data-testid="diff-comment-editor"
      className="m-2 rounded-xl border border-border bg-card p-3 font-sans text-foreground"
    >
      <FormField className="gap-2">
        <FormFieldLabel className="flex min-w-0 flex-wrap items-center gap-1.5 text-xs font-normal">
          <span className="font-medium text-foreground">
            {isEditing
              ? t("diffComments.editCommentTitle")
              : t("diffComments.addCommentTitle")}
          </span>
          <span className="truncate font-mono text-subtle-foreground">
            {fileName}
          </span>
          <span
            className={cn(
              "rounded px-1.5 py-px font-mono text-xs tabular-nums",
              range.side === "deletions"
                ? "bg-destructive-surface text-destructive-surface-foreground"
                : "bg-success-surface text-success-surface-foreground",
            )}
          >
            {t(sideLabelKey(range.side))} {rangeLabel}
          </span>
        </FormFieldLabel>

        <AppTextarea
          ref={textareaRef}
          data-testid="diff-comment-textarea"
          value={draft}
          maxLength={MAX_DIFF_COMMENT_BODY_CHARS}
          rows={3}
          placeholder={t("diffComments.placeholder")}
          onChange={(event) => setDraft(event.target.value)}
          onKeyDown={(event) => {
            if (isImeComposing(event.nativeEvent)) return;
            if (event.key === "Escape") {
              event.preventDefault();
              event.stopPropagation();
              onCancel();
              return;
            }
            if (isModEnterSubmit(event.nativeEvent, platform)) {
              event.preventDefault();
              event.stopPropagation();
              handleSubmit();
            }
          }}
          className="min-h-18 resize-y text-sm"
        />

        <FormFieldDescription className="text-xs">
          {t("diffComments.textareaHint", { submitShortcut })}
        </FormFieldDescription>
      </FormField>

      <div className="mt-2 flex items-center justify-end gap-1.5">
        <Button
          type="button"
          variant="ghost"
          size="sm"
          data-testid="diff-comment-cancel"
          onClick={onCancel}
        >
          {t("diffComments.cancel")}
        </Button>
        <Button
          type="button"
          variant="default"
          size="sm"
          data-testid="diff-comment-save"
          disabled={!canSave}
          onClick={handleSubmit}
        >
          {t("diffComments.save")}
        </Button>
      </div>
    </div>
  );
}

// Renders one saved inline diff review comment card with Edit, Delete, and optional Outdated badge.
export function DiffLineCommentCard({
  comment,
  onEdit,
  onDelete,
}: DiffLineCommentCardProps) {
  const { t } = useTranslation();
  const rangeLabel = formatDiffLineRangeLabel(
    comment.side,
    comment.startLine,
    comment.endLine,
  );
  const fileName = extractPathBasename(comment.filePath);

  return (
    <div
      data-testid={`diff-comment-card-${comment.id}`}
      data-diff-comment-outdated={comment.outdated ? "true" : "false"}
      className="m-2 rounded-xl border border-border bg-card p-3 font-sans text-foreground"
    >
      <div className="mb-1.5 flex items-center justify-between gap-2">
        <div className="flex min-w-0 flex-wrap items-center gap-1.5 text-xs">
          <span
            title={comment.filePath}
            className="truncate font-mono font-medium text-foreground"
          >
            {fileName}
          </span>
          <span
            className={cn(
              "rounded px-1.5 py-px font-mono text-xs tabular-nums",
              comment.side === "deletions"
                ? "bg-destructive-surface text-destructive-surface-foreground"
                : "bg-success-surface text-success-surface-foreground",
            )}
          >
            {t(sideLabelKey(comment.side))} {rangeLabel}
          </span>
          {comment.outdated && (
            <StatusBadge
              tone="warning"
              title={t("diffComments.outdatedHint")}
              className="font-normal"
            >
              {t("diffComments.outdatedBadge")}
            </StatusBadge>
          )}
        </div>

        <div className="flex shrink-0 items-center gap-0.5">
          <Button
            type="button"
            variant="ghost"
            size="icon-xs"
            data-testid={`diff-comment-edit-${comment.id}`}
            aria-label={t("diffComments.edit")}
            onClick={() => onEdit(comment)}
            className="text-muted-foreground hover:text-foreground"
          >
            <Pencil className="size-3.5" />
          </Button>
          <Button
            type="button"
            variant="ghost"
            size="icon-xs"
            data-testid={`diff-comment-delete-${comment.id}`}
            aria-label={t("diffComments.delete")}
            onClick={() => onDelete(comment.id)}
            className="text-muted-foreground hover:text-destructive-surface-foreground"
          >
            <Trash2 className="size-3.5" />
          </Button>
        </div>
      </div>

      <p className="m-0 whitespace-pre-wrap break-words text-sm leading-relaxed text-foreground">
        {comment.body}
      </p>
    </div>
  );
}

// Dispatches a `@pierre/diffs` diff annotation payload to either the inline editor or saved comment card.
export function renderDiffCommentAnnotation(
  annotation: DiffLineAnnotation<CodeViewDiffAnnotation>,
  handlers: {
    onSave: (body: string) => boolean;
    onCancel: () => void;
    onEdit: (comment: DiffLineComment) => void;
    onDelete: (commentId: string) => void;
  },
): ReactNode {
  const meta = annotation.metadata;
  if (!meta) return null;
  if (meta.kind === "editor") {
    return (
      <DiffLineCommentEditor
        key={meta.id}
        filePath={meta.filePath}
        range={meta.range}
        initialBody={meta.initialBody}
        isEditing={meta.editingCommentId !== null}
        focusNonce={meta.focusNonce}
        onSave={handlers.onSave}
        onCancel={handlers.onCancel}
      />
    );
  }
  return (
    <DiffLineCommentCard
      key={meta.comment.id}
      comment={meta.comment}
      onEdit={handlers.onEdit}
      onDelete={handlers.onDelete}
    />
  );
}
