/**
 * Compact floating in-thread search bar triggered via Mod+F.
 * Supports CJK IME composition, match counting across virtualized rows, and wrap-around Enter/Shift+Enter navigation.
 */

import { cn } from "cn";
import { History } from "lucide-react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/Button";
import { FloatingSearchBar } from "@/components/floating-search-bar";
import { AppSpinner } from "@/components/Spinner";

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
  const hasQuery = query.trim().length > 0;
  const hasMatches = matchCount > 0;
  const showScopeNotice = shouldShowSearchScopeNotice({
    hasMoreHistory,
    hasNewerHistory,
    loadedTurnCount,
    totalTurnCount,
  });

  const footer = showScopeNotice ? (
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
  ) : undefined;

  return (
    <FloatingSearchBar
      query={query}
      focusNonce={focusNonce}
      canStep={hasMatches}
      stopEnterPropagation={false}
      ariaLabel={t("thread.searchLabel")}
      placeholder={t("thread.searchPlaceholder")}
      prevLabel={t("thread.searchPrev")}
      nextLabel={t("thread.searchNext")}
      closeLabel={t("thread.searchClose")}
      rowClassName="gap-1.5 px-2.5 py-1.5"
      inputClassName="w-48 min-w-0 px-0 sm:w-56"
      footer={footer}
      onQueryChange={onQueryChange}
      onCompositionChange={onCompositionChange}
      onNext={onNext}
      onPrev={onPrev}
      onClose={onClose}
    >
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
    </FloatingSearchBar>
  );
}
