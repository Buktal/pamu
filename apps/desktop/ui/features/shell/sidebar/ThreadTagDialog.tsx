/**
 * Modal dialog for editing custom tags on a single thread or applying additive/subtractive
 * tag updates across a batch of selected threads.
 */

import {
  MAX_TAGS_PER_THREAD,
  MAX_THREAD_TAG_CHARS,
  type Thread,
} from "@pamu/contracts";
import { cn } from "cn";
import { Plus, Tag, X } from "lucide-react";
import { useEffect, useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/Button";
import {
  AppDialogContent,
  AppDialogDescription,
  AppDialogFooter,
  AppDialogHeader,
  AppDialogTitle,
} from "@/components/Overlays";
import { AppSpinner } from "@/components/Spinner";
import { Dialog } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { isImeComposing } from "@/lib/shortcuts";
import {
  deduplicateThreadTags,
  normalizeThreadTagInput,
} from "./sidebarFilterUtils";

export type ThreadTagDialogTarget =
  { mode: "single"; thread: Thread } | { mode: "bulk"; threads: Thread[] };

export interface ThreadTagDialogProps {
  target: ThreadTagDialogTarget | null;
  suggestedTags: readonly string[];
  onSaveSingle: (threadId: string, tags: string[]) => Promise<boolean>;
  onSaveBulk: (
    threadIds: string[],
    addTags: string[],
    removeTags: string[],
  ) => Promise<boolean>;
  onClose: () => void;
}

// Collects distinct tags present on at least one thread in a bulk selection.
function collectSelectedThreadTags(threads: readonly Thread[]): string[] {
  return deduplicateThreadTags(threads.flatMap((thread) => thread.tags ?? []));
}

// Renders removable tag chips for either single-thread editing or bulk add/remove staging.
function TagChipList({
  tags,
  variant = "default",
  onRemove,
}: {
  tags: readonly string[];
  variant?: "default" | "remove";
  onRemove: (tag: string) => void;
}) {
  const { t } = useTranslation();
  return (
    <div className="flex flex-wrap gap-1.5">
      {tags.map((tag) => (
        <span
          key={tag.toLowerCase()}
          className={cn(
            "inline-flex items-center gap-1 rounded-md border px-2 py-0.5 text-xs",
            variant === "remove"
              ? "border-destructive/30 bg-destructive/10 text-destructive"
              : "border-border bg-surface-recessed text-foreground",
          )}
        >
          <span>#{tag}</span>
          <Button
            type="button"
            variant="ghost"
            size="icon-xs"
            aria-label={t("sidebar.removeTagAria", { tag })}
            onClick={() => onRemove(tag)}
            className="size-4 rounded-sm p-0 text-muted-foreground hover:text-foreground"
          >
            <X className="size-3" />
          </Button>
        </span>
      ))}
    </div>
  );
}

// Renders the bulk add/remove staging lists inside ThreadTagDialog.
function BulkTagEditorSection({
  bulkAddTags,
  bulkRemoveTags,
  existingBulkTags,
  onRemoveFromAdd,
  onToggleExistingRemoval,
}: {
  bulkAddTags: readonly string[];
  bulkRemoveTags: readonly string[];
  existingBulkTags: readonly string[];
  onRemoveFromAdd: (tag: string) => void;
  onToggleExistingRemoval: (tag: string, markedForRemoval: boolean) => void;
}) {
  const { t } = useTranslation();
  return (
    <div className="flex flex-col gap-2.5">
      {bulkAddTags.length > 0 && (
        <div className="flex flex-col gap-1">
          <span className="text-xs font-medium text-muted-foreground">
            {t("sidebar.bulkTagsToAdd")}
          </span>
          <TagChipList tags={bulkAddTags} onRemove={onRemoveFromAdd} />
        </div>
      )}

      {existingBulkTags.length > 0 && (
        <div className="flex flex-col gap-1">
          <span className="text-xs font-medium text-muted-foreground">
            {t("sidebar.bulkExistingTags")}
          </span>
          <div className="flex flex-wrap gap-1.5">
            {existingBulkTags.map((tag) => {
              const key = tag.toLowerCase();
              const markedForRemoval = bulkRemoveTags.some(
                (item) => item.toLowerCase() === key,
              );
              return (
                <Button
                  key={key}
                  type="button"
                  variant="ghost"
                  size="xs"
                  aria-pressed={markedForRemoval}
                  onClick={() => onToggleExistingRemoval(tag, markedForRemoval)}
                  className={cn(
                    "h-6 rounded-md border px-2 text-xs font-normal",
                    markedForRemoval
                      ? "border-destructive/40 bg-destructive/10 text-destructive line-through"
                      : "border-border bg-surface-recessed text-foreground hover:bg-sidebar-accent",
                  )}
                >
                  #{tag}
                </Button>
              );
            })}
          </div>
        </div>
      )}
    </div>
  );
}

// Renders the single-thread and multi-thread custom tag editor modal.
export function ThreadTagDialog({
  target,
  suggestedTags,
  onSaveSingle,
  onSaveBulk,
  onClose,
}: ThreadTagDialogProps) {
  const { t } = useTranslation();
  const [inputValue, setInputValue] = useState("");
  const [singleTags, setSingleTags] = useState<string[]>([]);
  const [bulkAddTags, setBulkAddTags] = useState<string[]>([]);
  const [bulkRemoveTags, setBulkRemoveTags] = useState<string[]>([]);
  const [errorText, setErrorText] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    setInputValue("");
    setErrorText(null);
    setSaving(false);
    if (target?.mode === "single") {
      setSingleTags(deduplicateThreadTags(target.thread.tags ?? []));
    } else {
      setSingleTags([]);
    }
    setBulkAddTags([]);
    setBulkRemoveTags([]);
  }, [target]);

  const existingBulkTags = useMemo(
    () =>
      target?.mode === "bulk" ? collectSelectedThreadTags(target.threads) : [],
    [target],
  );

  const quickPickTags = useMemo(() => {
    const activeKeys = new Set(
      (target?.mode === "single" ? singleTags : bulkAddTags).map((tag) =>
        tag.toLowerCase(),
      ),
    );
    return deduplicateThreadTags(suggestedTags).filter(
      (tag) => !activeKeys.has(tag.toLowerCase()),
    );
  }, [bulkAddTags, singleTags, suggestedTags, target?.mode]);

  const addDraftTag = (raw: string) => {
    const trimmed = raw.trim().replace(/^#+/, "").trim();
    if (!trimmed) return;
    if ([...trimmed].length > MAX_THREAD_TAG_CHARS) {
      setErrorText(t("sidebar.tagTooLongError", { max: MAX_THREAD_TAG_CHARS }));
      return;
    }
    const normalized = normalizeThreadTagInput(trimmed);
    if (!normalized) return;
    setErrorText(null);
    if (target?.mode === "single") {
      if (singleTags.length >= MAX_TAGS_PER_THREAD) {
        setErrorText(t("sidebar.tagLimitError", { max: MAX_TAGS_PER_THREAD }));
        return;
      }
      setSingleTags((prev) => deduplicateThreadTags([...prev, normalized]));
    } else {
      const key = normalized.toLowerCase();
      setBulkRemoveTags((prev) =>
        prev.filter((item) => item.toLowerCase() !== key),
      );
      setBulkAddTags((prev) => deduplicateThreadTags([...prev, normalized]));
    }
    setInputValue("");
  };

  const handleSave = async () => {
    if (!target || saving) return;
    const pendingInput = inputValue.trim().replace(/^#+/, "").trim();
    if (pendingInput && [...pendingInput].length > MAX_THREAD_TAG_CHARS) {
      setErrorText(t("sidebar.tagTooLongError", { max: MAX_THREAD_TAG_CHARS }));
      return;
    }
    setSaving(true);
    try {
      const ok =
        target.mode === "single"
          ? await onSaveSingle(
              target.thread.id,
              deduplicateThreadTags(
                pendingInput ? [...singleTags, pendingInput] : singleTags,
              ),
            )
          : await onSaveBulk(
              target.threads.map((thread) => thread.id),
              deduplicateThreadTags(
                pendingInput ? [...bulkAddTags, pendingInput] : bulkAddTags,
              ),
              deduplicateThreadTags(bulkRemoveTags),
            );
      if (ok) onClose();
    } finally {
      setSaving(false);
    }
  };

  return (
    <Dialog
      open={target !== null}
      onOpenChange={(nextOpen) => {
        if (!nextOpen && !saving) onClose();
      }}
    >
      <AppDialogContent
        data-testid="thread-tag-dialog"
        className="max-w-md gap-4 p-5"
      >
        <AppDialogHeader>
          <AppDialogTitle className="flex items-center gap-2">
            <Tag className="size-4 text-muted-foreground" />
            <span>
              {target?.mode === "bulk"
                ? t("sidebar.bulkTagDialogTitle", {
                    count: target.threads.length,
                  })
                : t("sidebar.editTagsDialogTitle")}
            </span>
          </AppDialogTitle>
          <AppDialogDescription>
            {target?.mode === "bulk"
              ? t("sidebar.bulkTagDialogDescription")
              : t("sidebar.editTagsDialogDescription")}
          </AppDialogDescription>
        </AppDialogHeader>

        <div className="flex flex-col gap-3">
          <div className="flex items-center gap-2">
            <Input
              data-testid="thread-tag-input"
              value={inputValue}
              disabled={saving}
              maxLength={MAX_THREAD_TAG_CHARS + 1}
              placeholder={t("sidebar.tagInputPlaceholder")}
              onChange={(event) => {
                setInputValue(event.target.value);
                if (errorText) setErrorText(null);
              }}
              onKeyDown={(event) => {
                if (
                  event.key !== "Enter" ||
                  isImeComposing(event.nativeEvent)
                ) {
                  return;
                }
                event.preventDefault();
                addDraftTag(inputValue);
              }}
            />
            <Button
              type="button"
              variant="outline"
              size="sm"
              data-testid="thread-tag-add-button"
              disabled={saving || inputValue.trim().length === 0}
              onClick={() => addDraftTag(inputValue)}
              className="shrink-0 gap-1"
            >
              <Plus className="size-3.5" />
              <span>{t("sidebar.addTagAction")}</span>
            </Button>
          </div>

          {errorText && (
            <p className="text-xs text-destructive-surface-foreground">
              {errorText}
            </p>
          )}

          {target?.mode === "single" ? (
            singleTags.length > 0 ? (
              <TagChipList
                tags={singleTags}
                onRemove={(tag) =>
                  setSingleTags((prev) =>
                    prev.filter(
                      (item) => item.toLowerCase() !== tag.toLowerCase(),
                    ),
                  )
                }
              />
            ) : (
              <p className="text-xs text-muted-foreground">
                {t("sidebar.noTagsAssigned")}
              </p>
            )
          ) : (
            <BulkTagEditorSection
              bulkAddTags={bulkAddTags}
              bulkRemoveTags={bulkRemoveTags}
              existingBulkTags={existingBulkTags}
              onRemoveFromAdd={(tag) =>
                setBulkAddTags((prev) =>
                  prev.filter(
                    (item) => item.toLowerCase() !== tag.toLowerCase(),
                  ),
                )
              }
              onToggleExistingRemoval={(tag, markedForRemoval) => {
                const key = tag.toLowerCase();
                if (markedForRemoval) {
                  setBulkRemoveTags((prev) =>
                    prev.filter((item) => item.toLowerCase() !== key),
                  );
                } else {
                  setBulkAddTags((prev) =>
                    prev.filter((item) => item.toLowerCase() !== key),
                  );
                  setBulkRemoveTags((prev) =>
                    deduplicateThreadTags([...prev, tag]),
                  );
                }
              }}
            />
          )}

          {quickPickTags.length > 0 && (
            <div className="flex flex-col gap-1">
              <span className="text-xs font-medium text-muted-foreground">
                {t("sidebar.suggestedTagsHeading")}
              </span>
              <div className="flex flex-wrap gap-1">
                {quickPickTags.slice(0, 8).map((tag) => (
                  <Button
                    key={tag.toLowerCase()}
                    type="button"
                    variant="ghost"
                    size="xs"
                    onClick={() => addDraftTag(tag)}
                    className="h-6 rounded-md border border-dashed border-border/80 px-2 text-xs font-normal text-muted-foreground hover:bg-sidebar-accent hover:text-foreground"
                  >
                    +#{tag}
                  </Button>
                ))}
              </div>
            </div>
          )}
        </div>

        <AppDialogFooter flush>
          <Button
            type="button"
            variant="outline"
            disabled={saving}
            onClick={onClose}
          >
            {t("sidebar.tagDialogCancel")}
          </Button>
          <Button
            type="button"
            data-testid="thread-tag-save-button"
            disabled={saving}
            onClick={() => void handleSave()}
          >
            {saving && <AppSpinner className="size-3.5" />}
            <span>{t("sidebar.tagDialogSave")}</span>
          </Button>
        </AppDialogFooter>
      </AppDialogContent>
    </Dialog>
  );
}
