/**
 * Inline comment editor and saved comment card rendered inside `@pierre/diffs`
 * annotation slots beneath the anchored line or range across plain files and diffs.
 */
import type { LineAnnotation } from "@pierre/diffs";
import { ListPlus, Pencil, Quote, SendHorizontal, Trash2 } from "lucide-react";
import { type ReactNode, useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/Button";
import { AppTextarea } from "@/components/FormField";
import { StatusBadge } from "@/components/StatusBadge";
import {
  type DiffCommentSide,
  type DiffLineComment,
  type DiffLineRange,
  formatDiffLineRangeLabel,
  MAX_DIFF_COMMENT_BODY_CHARS,
} from "@/lib/diff-comments";
import {
  createImeCompositionGuard,
  isSubmitEnterBlocked,
  shouldSuppressImeKeyEvent,
} from "@/lib/ime";
import { isModEnterSubmit } from "@/lib/shortcuts";
import { useSettingsStore } from "@/state";
import type { CodeViewDiffAnnotation } from "./codeViewModel";

export interface DiffLineCommentEditorProps {
  filePath: string;
  range: DiffLineRange;
  initialBody?: string;
  isEditing?: boolean;
  canSendNow?: boolean;
  onSave: (body: string) => boolean;
  onCancel: () => void;
  onQuoteSelection?: () => boolean;
  onAddToDraft?: (body: string) => boolean | Promise<boolean>;
  onSendNow?: (body: string) => boolean | Promise<boolean>;
}

export interface DiffLineCommentCardProps {
  comment: DiffLineComment;
  onEdit: (comment: DiffLineComment) => void;
  onDelete: (commentId: string) => void;
}

// Resolves semantic badge tone for file, addition, or deletion line ranges.
function resolveRangeBadgeTone(
  side: DiffCommentSide,
): "neutral" | "success" | "destructive" {
  if (side === "file") return "neutral";
  return side === "deletions" ? "destructive" : "success";
}

// Formats the concise range badge label (`L10-L14` for plain files, prefixed side label for diffs).
function formatRangeBadgeText(
  side: DiffCommentSide,
  rangeLabel: string,
  t: (
    key: "diffComments.sideAdditions" | "diffComments.sideDeletions",
  ) => string,
): string {
  if (side === "file") return rangeLabel;
  const sideLabel = t(
    side === "deletions"
      ? "diffComments.sideDeletions"
      : "diffComments.sideAdditions",
  );
  return `${sideLabel} ${rangeLabel}`;
}

// Renders the inline comment composer supporting empty-body Quote, Save, Add to draft, and Send now.
export function DiffLineCommentEditor({
  filePath,
  range,
  initialBody = "",
  isEditing = false,
  canSendNow = true,
  onSave,
  onCancel,
  onQuoteSelection,
  onAddToDraft,
  onSendNow,
}: DiffLineCommentEditorProps) {
  const { t } = useTranslation();
  const platform = useSettingsStore((state) => state.hostInfo.platform);
  const [draft, setDraft] = useState(initialBody);
  const [busy, setBusy] = useState(false);
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);
  const imeGuardRef = useRef(createImeCompositionGuard());

  useEffect(() => {
    setDraft(initialBody);
  }, [initialBody]);

  useEffect(() => {
    textareaRef.current?.focus();
    return () => imeGuardRef.current.reset();
  }, []);

  const rangeLabel = formatDiffLineRangeLabel(
    range.side,
    range.startLine,
    range.endLine,
  );
  const canSave = draft.trim().length > 0;

  const handleSubmit = () => {
    if (!canSave || busy) return;
    onSave(draft);
  };

  const handleDirectAction = (
    action: ((body: string) => boolean | Promise<boolean>) | undefined,
  ) => {
    if (!canSave || !action || busy) return;
    setBusy(true);
    void Promise.resolve(action(draft)).finally(() => setBusy(false));
  };

  return (
    <div
      data-testid="diff-comment-editor"
      className="m-2 rounded-lg border border-border bg-card p-3 font-sans text-foreground"
    >
      <div className="mb-2 flex items-center justify-between gap-2">
        <div className="flex min-w-0 flex-wrap items-center gap-1.5 text-xs">
          <span className="font-medium text-foreground">
            {isEditing
              ? t("diffComments.editCommentTitle")
              : t("diffComments.addCommentTitle")}
          </span>
          <StatusBadge
            tone={resolveRangeBadgeTone(range.side)}
            className="font-mono font-normal tabular-nums"
          >
            {formatRangeBadgeText(range.side, rangeLabel, t)}
          </StatusBadge>
        </div>
      </div>

      <AppTextarea
        ref={textareaRef}
        data-testid="diff-comment-textarea"
        aria-label={`${isEditing ? t("diffComments.editCommentTitle") : t("diffComments.addCommentTitle")} (${filePath} ${rangeLabel})`}
        value={draft}
        maxLength={MAX_DIFF_COMMENT_BODY_CHARS}
        rows={3}
        placeholder={t("diffComments.placeholder")}
        onChange={(event) => setDraft(event.target.value)}
        onCompositionStart={() => imeGuardRef.current.onCompositionStart()}
        onCompositionEnd={() => imeGuardRef.current.onCompositionEnd()}
        onKeyDown={(event) => {
          if (shouldSuppressImeKeyEvent(event, imeGuardRef.current)) return;
          if (event.key === "Escape") {
            event.preventDefault();
            event.stopPropagation();
            onCancel();
            return;
          }
          if (isModEnterSubmit(event.nativeEvent, platform)) {
            if (isSubmitEnterBlocked(event.nativeEvent, imeGuardRef.current)) {
              return;
            }
            event.preventDefault();
            event.stopPropagation();
            handleSubmit();
          }
        }}
        className="min-h-18 resize-y text-sm"
      />

      <div className="mt-2 flex flex-wrap items-center justify-end gap-1.5">
        <Button
          type="button"
          variant="ghost"
          size="sm"
          data-testid="diff-comment-cancel"
          disabled={busy}
          onClick={onCancel}
        >
          {t("diffComments.cancel")}
        </Button>
        {!isEditing && !canSave && onQuoteSelection && (
          <Button
            type="button"
            variant="outline"
            size="sm"
            data-testid="diff-comment-quote"
            disabled={busy}
            onClick={() => onQuoteSelection()}
            className="gap-1"
          >
            <Quote className="size-3" />
            <span>{t("diffComments.quoteSelection")}</span>
          </Button>
        )}
        {!isEditing && canSave && onAddToDraft && (
          <Button
            type="button"
            variant="ghost"
            size="sm"
            data-testid="diff-comment-add-to-draft"
            disabled={busy}
            onClick={() => handleDirectAction(onAddToDraft)}
            className="gap-1"
          >
            <ListPlus className="size-3.5" />
            <span>{t("diffComments.addToDraft")}</span>
          </Button>
        )}
        {!isEditing && canSave && canSendNow && onSendNow && (
          <Button
            type="button"
            variant="ghost"
            size="sm"
            data-testid="diff-comment-send-now"
            disabled={busy}
            onClick={() => handleDirectAction(onSendNow)}
            className="gap-1"
          >
            <SendHorizontal className="size-3" />
            <span>{t("diffComments.sendNow")}</span>
          </Button>
        )}
        <Button
          type="button"
          variant="outline"
          size="sm"
          data-testid="diff-comment-save"
          disabled={!canSave || busy}
          onClick={handleSubmit}
        >
          {t("diffComments.save")}
        </Button>
      </div>
    </div>
  );
}

// Renders one saved inline code/diff comment card with Edit, Delete, and optional Outdated badge.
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

  return (
    <div
      data-testid={`diff-comment-card-${comment.id}`}
      data-diff-comment-outdated={comment.outdated ? "true" : "false"}
      className="m-2 rounded-lg border border-border bg-card p-3 font-sans text-foreground"
    >
      <div className="mb-1.5 flex items-center justify-between gap-2">
        <div className="flex min-w-0 flex-wrap items-center gap-1.5 text-xs">
          <StatusBadge
            tone={resolveRangeBadgeTone(comment.side)}
            className="font-mono font-normal tabular-nums"
          >
            {formatRangeBadgeText(comment.side, rangeLabel, t)}
          </StatusBadge>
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

      <p className="m-0 whitespace-pre-wrap wrap-break-word text-sm leading-relaxed text-foreground">
        {comment.body}
      </p>
    </div>
  );
}

// Dispatches a `@pierre/diffs` file or diff annotation payload to either the inline editor or saved card.
export function renderDiffCommentAnnotation(
  annotation: Pick<LineAnnotation<CodeViewDiffAnnotation>, "metadata">,
  handlers: {
    onSave: (body: string) => boolean;
    onCancel: () => void;
    onEdit: (comment: DiffLineComment) => void;
    onDelete: (commentId: string) => void;
    onQuoteSelection?: () => boolean;
    onAddToDraft?: (body: string) => boolean | Promise<boolean>;
    onSendNow?: (body: string) => boolean | Promise<boolean>;
    canSendNow?: boolean;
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
        canSendNow={handlers.canSendNow}
        onSave={handlers.onSave}
        onCancel={handlers.onCancel}
        onQuoteSelection={handlers.onQuoteSelection}
        onAddToDraft={handlers.onAddToDraft}
        onSendNow={handlers.onSendNow}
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
