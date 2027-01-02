/**
 * Compact dialog for adding or removing custom tags on a single thread or a multi-selected batch.
 * Enforces the 32-character limit, case-insensitive deduplication, and 16-tags-per-thread bound.
 */

import {
  MAX_TAGS_PER_THREAD,
  MAX_THREAD_TAG_CHARS,
  type Thread,
} from "@pamu/contracts";
import { cn } from "cn";
import { Check, Minus, Plus, Tag } from "lucide-react";
import { type FormEvent, useEffect, useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import { Button, Pressable } from "@/components/Button";
import {
  AppDialogContent,
  AppDialogDescription,
  AppDialogFooter,
  AppDialogHeader,
  AppDialogTitle,
} from "@/components/Overlays";
import { Dialog } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import {
  normalizeThreadTagInput,
  type SidebarTagSummary,
} from "@/features/workspace/workspaceUtils";

type TagSelectionState = "all" | "some" | "none";

interface TagEntry {
  key: string;
  label: string;
  initial: TagSelectionState;
}

export interface SidebarTagDialogProps {
  threads: readonly Thread[];
  suggestedTags: readonly SidebarTagSummary[];
  onSave: (params: {
    threadIds: string[];
    addTags: string[];
    removeTags: string[];
  }) => Promise<boolean>;
  onClose: () => void;
}

// Computes the initial union of tags across target threads and workspace suggestions.
function buildInitialTagEntries(
  threads: readonly Thread[],
  suggestedTags: readonly SidebarTagSummary[],
): TagEntry[] {
  const byKey = new Map<string, { label: string; count: number }>();
  for (const thread of threads) {
    const seen = new Set<string>();
    for (const raw of thread.tags ?? []) {
      const normalized = normalizeThreadTagInput(raw);
      if (!normalized) continue;
      const key = normalized.toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      const prev = byKey.get(key);
      if (prev) {
        prev.count += 1;
      } else {
        byKey.set(key, { label: normalized, count: 1 });
      }
    }
  }
  const entries: TagEntry[] = [];
  for (const [key, info] of byKey) {
    entries.push({
      key,
      label: info.label,
      initial: info.count === threads.length ? "all" : "some",
    });
  }
  for (const suggestion of suggestedTags) {
    if (!byKey.has(suggestion.key)) {
      entries.push({
        key: suggestion.key,
        label: suggestion.label,
        initial: "none",
      });
    }
  }
  return entries;
}

// Renders the single-thread or bulk tag editor dialog.
export function SidebarTagDialog({
  threads,
  suggestedTags,
  onSave,
  onClose,
}: SidebarTagDialogProps) {
  const { t } = useTranslation();
  const open = threads.length > 0;
  const [inputValue, setInputValue] = useState("");
  const [errorText, setErrorText] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [customAdded, setCustomAdded] = useState<
    Array<{ key: string; label: string }>
  >([]);
  const [overrides, setOverrides] = useState<Record<string, "add" | "remove">>(
    {},
  );

  const threadIdsKey = threads.map((item) => item.id).join(",");
  useEffect(() => {
    if (!threadIdsKey) return;
    setInputValue("");
    setErrorText(null);
    setSaving(false);
    setCustomAdded([]);
    setOverrides({});
  }, [threadIdsKey]);

  const baseEntries = useMemo(
    () => buildInitialTagEntries(threads, suggestedTags),
    [suggestedTags, threads],
  );

  const allEntries = useMemo(() => {
    const knownKeys = new Set(baseEntries.map((entry) => entry.key));
    const extras: TagEntry[] = customAdded
      .filter((item) => !knownKeys.has(item.key))
      .map((item) => ({ key: item.key, label: item.label, initial: "none" }));
    return [...baseEntries, ...extras];
  }, [baseEntries, customAdded]);

  const resolveState = (entry: TagEntry): TagSelectionState => {
    const override = overrides[entry.key];
    if (override === "add") return "all";
    if (override === "remove") return "none";
    return entry.initial;
  };

  const activeCount = allEntries.filter(
    (entry) => resolveState(entry) !== "none",
  ).length;

  const handleToggleTag = (entry: TagEntry) => {
    setErrorText(null);
    const current = resolveState(entry);
    if (current === "all") {
      setOverrides((prev) => ({ ...prev, [entry.key]: "remove" }));
      return;
    }
    if (current === "none" && activeCount >= MAX_TAGS_PER_THREAD) {
      setErrorText(t("sidebar.tagLimitError", { max: MAX_TAGS_PER_THREAD }));
      return;
    }
    setOverrides((prev) => ({ ...prev, [entry.key]: "add" }));
  };

  const handleAddTag = (event: FormEvent) => {
    event.preventDefault();
    const cleaned = inputValue
      .trim()
      .replace(/^#+/, "")
      .trim()
      .replace(/\s+/g, " ");
    if (cleaned.length === 0) return;
    if (Array.from(cleaned).length > MAX_THREAD_TAG_CHARS) {
      setErrorText(t("sidebar.tagTooLongError", { max: MAX_THREAD_TAG_CHARS }));
      return;
    }
    const key = cleaned.toLowerCase();
    const existing = allEntries.find((entry) => entry.key === key);
    if (existing) {
      if (resolveState(existing) !== "all") {
        setOverrides((prev) => ({ ...prev, [key]: "add" }));
      }
      setInputValue("");
      setErrorText(null);
      return;
    }
    if (activeCount >= MAX_TAGS_PER_THREAD) {
      setErrorText(t("sidebar.tagLimitError", { max: MAX_TAGS_PER_THREAD }));
      return;
    }
    setCustomAdded((prev) => [...prev, { key, label: cleaned }]);
    setOverrides((prev) => ({ ...prev, [key]: "add" }));
    setInputValue("");
    setErrorText(null);
  };

  const handleSave = async () => {
    if (saving || threads.length === 0) return;
    const addTags: string[] = [];
    const removeTags: string[] = [];
    for (const entry of allEntries) {
      const override = overrides[entry.key];
      if (override === "add" && entry.initial !== "all") {
        addTags.push(entry.label);
      } else if (override === "remove" && entry.initial !== "none") {
        removeTags.push(entry.label);
      }
    }
    if (addTags.length === 0 && removeTags.length === 0) {
      onClose();
      return;
    }
    setSaving(true);
    try {
      const ok = await onSave({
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

  return (
    <Dialog
      open={open}
      onOpenChange={(nextOpen) => {
        if (!nextOpen && !saving) onClose();
      }}
    >
      <AppDialogContent
        data-testid="sidebar-tag-dialog"
        className="max-w-sm gap-4"
      >
        <AppDialogHeader>
          <AppDialogTitle className="flex items-center gap-2">
            <Tag className="size-4 text-muted-foreground" />
            <span>
              {threads.length === 1
                ? t("sidebar.tagDialogTitleSingle")
                : t("sidebar.tagDialogTitleBatch", { count: threads.length })}
            </span>
          </AppDialogTitle>
          <AppDialogDescription>
            {t("sidebar.tagDialogDescription")}
          </AppDialogDescription>
        </AppDialogHeader>

        <form onSubmit={handleAddTag} className="flex items-center gap-2">
          <Input
            data-testid="sidebar-tag-input"
            value={inputValue}
            onChange={(event) => {
              setInputValue(event.target.value);
              if (errorText) setErrorText(null);
            }}
            placeholder={t("sidebar.tagInputPlaceholder", {
              max: MAX_THREAD_TAG_CHARS,
            })}
            maxLength={MAX_THREAD_TAG_CHARS + 8}
            disabled={saving}
            className="h-8 flex-1 text-sm"
          />
          <Button
            type="submit"
            variant="outline"
            size="sm"
            data-testid="sidebar-tag-add-button"
            disabled={saving || inputValue.trim().length === 0}
            className="h-8 gap-1 px-2.5"
          >
            <Plus className="size-3.5" />
            <span>{t("sidebar.tagAddAction")}</span>
          </Button>
        </form>

        {errorText ? (
          <p
            data-testid="sidebar-tag-error"
            className="text-xs text-destructive-surface-foreground"
          >
            {errorText}
          </p>
        ) : null}

        <div className="flex min-h-14 flex-wrap content-start gap-1.5 rounded-lg bg-surface-recessed p-2.5">
          {allEntries.length === 0 ? (
            <span className="text-xs text-muted-foreground">
              {t("sidebar.tagEmptyHint")}
            </span>
          ) : (
            allEntries.map((entry) => {
              const state = resolveState(entry);
              return (
                <Pressable
                  key={entry.key}
                  type="button"
                  data-testid={`sidebar-tag-chip-${entry.key}`}
                  aria-pressed={state === "all"}
                  title={
                    state === "some" ? t("sidebar.tagPartialHint") : undefined
                  }
                  onClick={() => handleToggleTag(entry)}
                  className={cn(
                    "inline-flex h-6 max-w-full items-center gap-1 rounded-full border px-2 text-xs transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
                    state === "all"
                      ? "border-primary/40 bg-primary-surface font-medium text-primary-surface-foreground"
                      : state === "some"
                        ? "border-border bg-sidebar-accent font-medium text-foreground"
                        : "border-border/70 bg-background text-muted-foreground hover:bg-sidebar-accent hover:text-foreground",
                  )}
                >
                  {state === "all" ? (
                    <Check className="size-3 shrink-0" />
                  ) : state === "some" ? (
                    <Minus className="size-3 shrink-0" />
                  ) : (
                    <Plus className="size-3 shrink-0 opacity-60" />
                  )}
                  <span className="truncate">#{entry.label}</span>
                </Pressable>
              );
            })
          )}
        </div>

        <AppDialogFooter>
          <Button
            type="button"
            variant="outline"
            disabled={saving}
            onClick={onClose}
          >
            {t("sidebar.tagCancelAction")}
          </Button>
          <Button
            type="button"
            data-testid="sidebar-tag-save-button"
            disabled={saving}
            onClick={() => void handleSave()}
          >
            {t("sidebar.tagSaveAction")}
          </Button>
        </AppDialogFooter>
      </AppDialogContent>
    </Dialog>
  );
}
