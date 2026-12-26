/**
 * Top and bottom pagination controls for long and anchored conversation timelines.
 * Uses only Pamu semantic design tokens so Light and Dark themes remain consistent.
 */
import { ArrowDown, ArrowUp, History, RefreshCw } from "lucide-react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/Button";
import { AppSpinner } from "@/components/Spinner";

interface ThreadHistoryTopBarProps {
  loadedTurnCount: number;
  totalTurnCount: number;
  hasMoreHistory: boolean;
  loadingOlder: boolean;
  historyError: string | null;
  onLoadOlder: () => void;
}

// Renders the top pagination bar with loaded-range summary, explicit load-older button, and inline retry.
export function ThreadHistoryTopBar({
  loadedTurnCount,
  totalTurnCount,
  hasMoreHistory,
  loadingOlder,
  historyError,
  onLoadOlder,
}: ThreadHistoryTopBarProps) {
  const { t } = useTranslation();

  if (!hasMoreHistory && !historyError) {
    return null;
  }

  return (
    <div
      data-testid="timeline-history-top-bar"
      className="mx-auto mb-4 flex w-full max-w-4xl flex-wrap items-center justify-between gap-2 rounded-xl border border-border-subtle bg-panel px-3 py-2"
    >
      <div className="flex min-w-0 items-center gap-2 text-sm text-muted-foreground">
        <History className="size-3.5 shrink-0 text-subtle-foreground" />
        <span className="min-w-0 truncate">
          {t("thread.historyLoadedSummary", {
            loaded: loadedTurnCount,
            total: Math.max(totalTurnCount, loadedTurnCount),
          })}
        </span>
      </div>

      <div className="flex items-center gap-2">
        {historyError && (
          <span className="text-xs text-destructive-surface-foreground">
            {historyError || t("thread.historyLoadError")}
          </span>
        )}
        {hasMoreHistory && (
          <Button
            type="button"
            variant="outline"
            size="sm"
            data-testid="load-older-history-button"
            disabled={loadingOlder}
            onClick={onLoadOlder}
            className="gap-1.5 bg-surface hover:border-border-hover"
          >
            {loadingOlder ? (
              <AppSpinner />
            ) : historyError ? (
              <RefreshCw />
            ) : (
              <ArrowUp />
            )}
            <span>
              {loadingOlder
                ? t("thread.historyLoadingOlder")
                : historyError
                  ? t("thread.historyRetryLoadAction")
                  : t("thread.historyLoadOlderAction")}
            </span>
          </Button>
        )}
      </div>
    </div>
  );
}

interface ThreadHistoryBottomBarProps {
  hasNewerHistory: boolean;
  loadingNewer: boolean;
  onLoadNewer: () => void;
  onJumpToLatest: () => void;
}

// Renders anchored-window bottom controls so users jumped to an older turn can load newer pages or return to latest.
export function ThreadHistoryBottomBar({
  hasNewerHistory,
  loadingNewer,
  onLoadNewer,
  onJumpToLatest,
}: ThreadHistoryBottomBarProps) {
  const { t } = useTranslation();

  if (!hasNewerHistory) {
    return null;
  }

  return (
    <div
      data-testid="timeline-history-bottom-bar"
      className="mx-auto mt-2 mb-4 flex w-full max-w-4xl flex-wrap items-center justify-between gap-2 rounded-xl border border-border-subtle bg-panel px-3 py-2"
    >
      <span className="text-sm text-muted-foreground">
        {t("thread.historyAnchoredNotice")}
      </span>
      <div className="flex items-center gap-2">
        <Button
          type="button"
          variant="outline"
          size="sm"
          data-testid="load-newer-history-button"
          disabled={loadingNewer}
          onClick={onLoadNewer}
          className="gap-1.5 bg-surface hover:border-border-hover"
        >
          {loadingNewer ? <AppSpinner /> : <ArrowDown />}
          <span>
            {loadingNewer
              ? t("thread.historyLoadingNewer")
              : t("thread.historyLoadNewerAction")}
          </span>
        </Button>
        <Button
          type="button"
          variant="outline"
          size="sm"
          data-testid="jump-to-latest-history-button"
          onClick={onJumpToLatest}
        >
          {t("thread.historyJumpToLatestAction")}
        </Button>
      </div>
    </div>
  );
}
