/**
 * Modal dialog for assigning or removing custom tags on a single thread or a batch of selected threads.
 * Enforces the 32-character tag limit, CJK-IME-safe Enter submission, and quick-toggle suggestions.
 */

import type { Thread } from "@pamu/contracts";
import { Hash, Plus, Tag, X } from "lucide-react";
import { useEffect, useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import { Button, Pressable } from "@/components/Button";
import {
  AppDialogBody,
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
  computeTagMembership,
  MAX_THREAD_TAG_CHARS,
  normalizeTagKey,
  type SidebarTagCount,
  validateThreadTagInput,
} from "./sidebarFilterUtils";

interface ThreadTagEditorDialogProps {
  threads: readonly Thread[];
  availableTags: readonly SidebarTagCount[];
  onSubmit: (params: {
    threadIds: string[];
    addTags: string[];
    removeTags: string[];
  }) => Promise<boolean>;
  onClose: () => void;
}

// Renders a tag editor dialog supporting both single-thread and multi-thread bulk tag assignment.
export function ThreadTagEditorDialog({
  threads,
  availableTags,
  onSubmit,
  onClose,
}: ThreadTagEditorDialogProps) {
  const { t } = useTranslation();
  const open = threads.length > 0;
  const [draft, setDraft] = useState("");
  const [errorKey, setErrorKey] = useState<
    "sidebar.tagErrorEmpty" | "sidebar.tagErrorTooLong" | null
  >(null);
  const [pendingAdd, setPendingAdd] = useState<Map<string, string>>(
    () => new Map(),
  );
  const [pendingRemove, setPendingRemove] = useState<Set<string>>(
    () => new Set(),
  );
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    if (!open) return;
    setDraft("");
    setErrorKey(null);
    setPendingAdd(new Map());
    setPendingRemove(new Set());
    setSaving(false);
  }, [open]);

  const baseMembership = useMemo(
    () => computeTagMembership(threads),
    [threads],
  );

  // Computes effective tag pills after applying local staged additions and removals.
  const effectiveTags = useMemo(() => {
    const byKey = new Map<
      string,
      { key: string; label: string; state: "all" | "some" }
    >();
    for (const item of baseMembership) {
      if (!pendingRemove.has(item.key)) {
        byKey.set(item.key, {
          key: item.key,
          label: item.label,
          state: item.state,
        });
      }
    }
    for (const [key, label] of pendingAdd) {
      byKey.set(key, { key, label, state: "all" });
    }
    return [...byKey.values()].sort((a, b) => a.label.localeCompare(b.label));
  }, [baseMembership, pendingAdd, pendingRemove]);

  const effectiveKeys = useMemo(
    () => new Set(effectiveTags.map((tag) => tag.key)),
    [effectiveTags],
  );

  const suggestions = useMemo(
    () => availableTags.filter((tag) => !effectiveKeys.has(tag.key)),
    [availableTags, effectiveKeys],
  );

  const stageAddTag = (raw: string): boolean => {
    const validated = validateThreadTagInput(raw);
    if (!validated.ok) {
      setErrorKey(
        validated.reason === "too-long"
          ? "sidebar.tagErrorTooLong"
          : "sidebar.tagErrorEmpty",
      );
      return false;
    }
    const key = normalizeTagKey(validated.tag);
    setErrorKey(null);
    setPendingRemove((prev) => {
      if (!prev.has(key)) return prev;
      const next = new Set(prev);
      next.delete(key);
      return next;
    });
    setPendingAdd((prev) => {
      const next = new Map(prev);
      next.set(key, validated.tag);
      return next;
    });
    setDraft("");
    return true;
  };

  const stageRemoveTag = (key: string) => {
    setPendingAdd((prev) => {
      if (!prev.has(key)) return prev;
      const next = new Map(prev);
      next.delete(key);
      return next;
    });
    if (baseMembership.some((item) => item.key === key)) {
      setPendingRemove((prev) => new Set(prev).add(key));
    }
  };

  const hasChanges = pendingAdd.size > 0 || pendingRemove.size > 0;

  const handleSave = async () => {
    if (saving || threads.length === 0) return;
    const addTags = [...pendingAdd.values()];
    const removeTags = [...pendingRemove.values()];

    // Also include any valid uncommitted text left in the input when clicking Save.
    if (draft.trim().length > 0) {
      const validated = validateThreadTagInput(draft);
      if (!validated.ok) {
        setErrorKey(
          validated.reason === "too-long"
            ? "sidebar.tagErrorTooLong"
            : "sidebar.tagErrorEmpty",
        );
        return;
      }
      const key = normalizeTagKey(validated.tag);
      if (!pendingAdd.has(key)) {
        addTags.push(validated.tag);
      }
    }

    if (addTags.length === 0 && removeTags.length === 0) {
      onClose();
      return;
    }

    setSaving(true);
    try {
      const ok = await onSubmit({
        threadIds: threads.map((item) => item.id),
        addTags,
        removeTags,
      });
      if (ok) {
        onClose();
      }
    } finally {
      setSaving(false);
    }
  };

  const singleThread = threads.length === 1 ? threads[0] : null;
  const titleText = singleThread
    ? t("sidebar.tagDialogTitleSingle")
    : t("sidebar.tagDialogTitleBulk", { count: threads.length });

  return (
    <Dialog
      open={open}
      onOpenChange={(nextOpen) => {
        if (!nextOpen && !saving) onClose();
      }}
    >
      <AppDialogContent
        data-testid="thread-tag-editor-dialog"
        className="max-w-md"
      >
        <AppDialogHeader>
          <AppDialogTitle className="flex items-center gap-2">
            <Tag className="size-4 text-muted-foreground" />
            <span>{titleText}</span>
          </AppDialogTitle>
          <AppDialogDescription>
            {singleThread
              ? (singleThread.title ?? t("sidebar.tagDialogDescriptionSingle"))
              : t("sidebar.tagDialogDescriptionBulk", {
                  count: threads.length,
                })}
          </AppDialogDescription>
        </AppDialogHeader>

        <AppDialogBody className="flex flex-col gap-3">
          <div className="flex items-center gap-2">
            <Input
              data-testid="thread-tag-input"
              value={draft}
              disabled={saving}
              placeholder={t("sidebar.tagInputPlaceholder")}
              maxLength={MAX_THREAD_TAG_CHARS + 8}
              onChange={(event) => {
                setDraft(event.target.value);
                if (errorKey) setErrorKey(null);
              }}
              onKeyDown={(event) => {
                if (event.key !== "Enter") return;
                if (isImeComposing(event.nativeEvent)) return;
                event.preventDefault();
                stageAddTag(draft);
              }}
              className="h-8 flex-1 text-sm"
            />
            <Button
              type="button"
              variant="outline"
              size="sm"
              data-testid="thread-tag-add-button"
              disabled={saving || draft.trim().length === 0}
              onClick={() => stageAddTag(draft)}
              className="h-8 gap-1"
            >
              <Plus className="size-3.5" />
              <span>{t("sidebar.tagAddAction")}</span>
            </Button>
          </div>

          {errorKey && (
            <p
              role="alert"
              data-testid="thread-tag-error"
              className="text-xs text-destructive"
            >
              {t(errorKey, { max: MAX_THREAD_TAG_CHARS })}
            </p>
          )}

          <div className="flex flex-col gap-1.5">
            <span className="text-xs font-medium text-muted-foreground">
              {t("sidebar.tagAssignedHeading")}
            </span>
            {effectiveTags.length === 0 ? (
              <span className="text-xs text-subtle-foreground">
                {t("sidebar.tagAssignedEmpty")}
              </span>
            ) : (
              <div className="flex flex-wrap gap-1.5">
                {effectiveTags.map((tag) => (
                  <span
                    key={tag.key}
                    data-testid={`thread-tag-chip-${tag.key}`}
                    className="inline-flex h-6 items-center gap-1 rounded-md border border-border bg-surface-recessed px-2 text-xs text-foreground"
                  >
                    <Hash className="size-3 text-muted-foreground" />
                    <span>{tag.label}</span>
                    {tag.state === "some" && (
                      <span className="text-[10px] text-subtle-foreground">
                        ({t("sidebar.tagPartialBadge")})
                      </span>
                    )}
                    <Pressable
                      type="button"
                      disabled={saving}
                      aria-label={t("sidebar.tagRemoveAria", {
                        tag: tag.label,
                      })}
                      onClick={() => stageRemoveTag(tag.key)}
                      className="ml-0.5 rounded-sm p-0.5 text-muted-foreground hover:bg-sidebar-accent hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                    >
                      <X className="size-3" />
                    </Pressable>
                  </span>
                ))}
              </div>
            )}
          </div>

          {suggestions.length > 0 && (
            <div className="flex flex-col gap-1.5">
              <span className="text-xs font-medium text-muted-foreground">
                {t("sidebar.tagSuggestionsHeading")}
              </span>
              <div className="flex flex-wrap gap-1.5">
                {suggestions.map((tag) => (
                  <Pressable
                    key={tag.key}
                    type="button"
                    disabled={saving}
                    data-testid={`thread-tag-suggestion-${tag.key}`}
                    onClick={() => stageAddTag(tag.label)}
                    className="inline-flex h-6 items-center gap-1 rounded-md border border-dashed border-border px-2 text-xs text-muted-foreground transition-colors hover:border-foreground/40 hover:bg-sidebar-accent hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                  >
                    <Plus className="size-3" />
                    <span>{tag.label}</span>
                  </Pressable>
                ))}
              </div>
            </div>
          )}
        </AppDialogBody>

        <AppDialogFooter>
          <Button
            type="button"
            variant="outline"
            disabled={saving}
            onClick={onClose}
          >
            {t("deleteThreadDialog.cancel")}
          </Button>
          <Button
            type="button"
            data-testid="thread-tag-save-button"
            disabled={saving || (!hasChanges && draft.trim().length === 0)}
            onClick={() => void handleSave()}
          >
            {saving ? (
              <>
                <AppSpinner className="size-3.5" />
                <span>{t("sidebar.tagSaving")}</span>
              </>
            ) : (
              <span>{t("sidebar.tagSaveAction")}</span>
            )}
          </Button>
        </AppDialogFooter>
      </AppDialogContent>
    </Dialog>
  );
}
