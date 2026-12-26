/**
 * Compact floating in-thread search bar triggered via Mod+F.
 * Supports CJK IME composition, match counting across virtualized rows, and wrap-around Enter/Shift+Enter navigation.
 */

import { cn } from "cn";
import { ChevronDown, ChevronUp, History, Search, X } from "lucide-react";
import { useEffect, useRef } from "react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/Button";
import { AppSpinner } from "@/components/Spinner";
import { Input } from "@/components/ui/input";
import { Separator } from "@/components/ui/separator";
import { createImeCompositionGuard, isSubmitEnterBlocked } from "@/lib/ime";
import { isImeComposing } from "@/lib/shortcuts";

interface ThreadSearchBarProps {
  query: string;
  matchCount: number;
  activeMatchIndex: number;
  focusNonce: number;
  loadedTurnCount?: number;
  totalTurnCount?: number;
  hasMoreHistory?: boolean;
  hasNewerHistory?: boolean;
  loadingOlder?: boolean;
  onLoadOlderHistory?: () => void;
  onQueryChange: (nextQuery: string) => void;
  onCompositionChange?: (composing: boolean) => void;
  onNext: () => void;
  onPrev: () => void;
  onClose: () => void;
}

// Determines whether the in-thread search bar must display a partial-history scope notice.
export function shouldShowSearchScopeNotice(params: {
  hasMoreHistory?: boolean;
  hasNewerHistory?: boolean;
  loadedTurnCount?: number;
  totalTurnCount?: number;
}): boolean {
  if (params.hasMoreHistory || params.hasNewerHistory) {
    return true;
  }
  if (
    params.loadedTurnCount !== undefined &&
    params.totalTurnCount !== undefined &&
    params.totalTurnCount > params.loadedTurnCount
  ) {
    return true;
  }
  return false;
}

// Floating top-right search bar driving virtualized in-thread match highlighting, navigation, and partial-history notice.
export function ThreadSearchBar({
  query,
  matchCount,
  activeMatchIndex,
  focusNonce,
  loadedTurnCount,
  totalTurnCount,
  hasMoreHistory = false,
  hasNewerHistory = false,
  loadingOlder = false,
  onLoadOlderHistory,
  onQueryChange,
  onCompositionChange,
  onNext,
  onPrev,
  onClose,
}: ThreadSearchBarProps) {
  const { t } = useTranslation();
  const inputRef = useRef<HTMLInputElement | null>(null);
  const imeGuardRef = useRef(createImeCompositionGuard());
  const hasQuery = query.trim().length > 0;
  const hasMatches = matchCount > 0;
  const showScopeNotice = shouldShowSearchScopeNotice({
    hasMoreHistory,
    hasNewerHistory,
    loadedTurnCount,
    totalTurnCount,
  });

  // Focuses and selects the input whenever the search bar opens or Mod+F is pressed again.
  useEffect(() => {
    if (focusNonce <= 0) return;
    const node = inputRef.current;
    if (!node) return;
    node.focus();
    node.select();
  }, [focusNonce]);

  // Handles Enter/Shift+Enter match stepping and Escape dismissal while yielding to IME composition.
  const handleKeyDown = (event: React.KeyboardEvent<HTMLInputElement>) => {
    if (isImeComposing(event.nativeEvent)) return;
    if (event.key === "Escape") {
      if (imeGuardRef.current.isComposingOrRecentlyEnded()) return;
      event.preventDefault();
      event.stopPropagation();
      onClose();
      return;
    }
    if (event.key === "Enter") {
      if (isSubmitEnterBlocked(event.nativeEvent, imeGuardRef.current)) return;
      event.preventDefault();
      if (!hasMatches) return;
      if (event.shiftKey) {
        onPrev();
      } else {
        onNext();
      }
    }
  };

  return (
    <search
      aria-label={t("thread.searchLabel")}
      className="flex flex-col rounded-xl border border-border bg-popover text-popover-foreground shadow-composer-soft focus-within:border-border-hover focus-within:ring-2 focus-within:ring-ring/50"
    >
      <div className="flex items-center gap-1.5 px-2.5 py-1.5">
        <Search className="size-3.5 shrink-0 text-subtle-foreground" />
        <Input
          ref={inputRef}
          type="text"
          value={query}
          onCompositionStart={() => {
            imeGuardRef.current.onCompositionStart();
            onCompositionChange?.(true);
          }}
          onCompositionEnd={(event) => {
            imeGuardRef.current.onCompositionEnd();
            onQueryChange(event.currentTarget.value);
            onCompositionChange?.(false);
          }}
          onChange={(event) => onQueryChange(event.target.value)}
          onKeyDown={handleKeyDown}
          placeholder={t("thread.searchPlaceholder")}
          aria-label={t("thread.searchLabel")}
          className="h-7 w-48 min-w-0 border-0 bg-transparent px-0 text-sm text-foreground shadow-none placeholder:text-subtle-foreground focus-visible:ring-0 sm:w-56 dark:bg-transparent"
        />

        <span
          aria-live="polite"
          className={cn(
            "min-w-14 shrink-0 text-right font-mono text-xs tabular-nums",
            hasQuery && !hasMatches
              ? "text-warning-surface-foreground"
              : "text-muted-foreground",
          )}
        >
          {hasQuery
            ? hasMatches
              ? `${activeMatchIndex + 1} / ${matchCount}`
              : t("thread.searchNoMatches")
            : ""}
        </span>

        <Separator orientation="vertical" className="h-4 bg-border-subtle" />

        <Button
          type="button"
          variant="ghost"
          size="icon-sm"
          disabled={!hasMatches}
          aria-label={t("thread.searchPrev")}
          onClick={onPrev}
          className="text-muted-foreground"
        >
          <ChevronUp />
        </Button>
        <Button
          type="button"
          variant="ghost"
          size="icon-sm"
          disabled={!hasMatches}
          aria-label={t("thread.searchNext")}
          onClick={onNext}
          className="text-muted-foreground"
        >
          <ChevronDown />
        </Button>
        <Button
          type="button"
          variant="ghost"
          size="icon-sm"
          aria-label={t("thread.searchClose")}
          onClick={onClose}
          className="text-muted-foreground"
        >
          <X />
        </Button>
      </div>

      {showScopeNotice && (
        <div
          data-testid="thread-search-scope-notice"
          className="flex items-center justify-between gap-2 border-t border-border-subtle px-2.5 py-1.5 text-xs text-muted-foreground"
        >
          <span className="flex min-w-0 items-center gap-1.5">
            <History className="size-3 shrink-0 text-subtle-foreground" />
            <span className="min-w-0 truncate">
              {t("thread.searchScopeLoadedNotice", {
                loaded: loadedTurnCount ?? 0,
                total: totalTurnCount ?? loadedTurnCount ?? 0,
              })}
            </span>
          </span>
          {hasMoreHistory && onLoadOlderHistory && (
            <Button
              type="button"
              variant="ghost"
              size="xs"
              data-testid="thread-search-load-older"
              disabled={loadingOlder}
              onClick={onLoadOlderHistory}
              className="shrink-0 gap-1 px-1.5 text-foreground"
            >
              {loadingOlder && <AppSpinner />}
              <span>{t("thread.searchLoadOlderAction")}</span>
            </Button>
          )}
        </div>
      )}
    </search>
  );
}
