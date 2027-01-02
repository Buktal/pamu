/**
 * Centered horizontal divider for dedicated context-compaction turns and inline
 * auto-compaction turn items. Shows shimmer text with inline cancel while running, converges to
 * a single-line terminal status (manual / auto / no-op / cancelled / failed), and reveals an
 * optional default-collapsed compaction summary panel on click.
 */

import type { CompactionStatus, Turn, TurnItem } from "@pamu/contracts";
import { cn } from "cn";
import { AlertCircle, Ban, ChevronRight, Clock, Minimize2 } from "lucide-react";
import { useTranslation } from "react-i18next";
import { Pressable } from "@/components/Button";
import { MarkdownContent } from "@/components/markdown";
import { Collapsible, SmoothCollapsibleContent } from "@/components/motion";
import { AppSpinner } from "@/components/Spinner";
import { formatCompactTokenCount } from "@/features/threads/composer";
import { useThreadDisclosure } from "@/features/threads/threadViewMemory";
import type { TranslationKey } from "@/i18n";

export type CompactionTurnItem = Extract<TurnItem, { kind: "compaction" }>;

const NOOP_SUMMARY_RE =
  /^(?:nothing to compact|no compaction needed|already compact|context already compact|无需压缩|上下文无需压缩)\.?$/i;

export interface CompactionDividerProps {
  threadId: string;
  turnId: string;
  item: CompactionTurnItem;
  cancelling?: boolean;
  onCancel?: () => void;
}

// Builds the stable per-thread disclosure key for one expandable compaction summary panel.
export function compactionDisclosureKey(
  turnId: string,
  itemId: string,
): string {
  return `${turnId}:compaction:${itemId}`;
}

// Determines whether a completed compaction result represents a no-op where no tokens needed compression.
export function isCompactionNoop(item: CompactionTurnItem): boolean {
  if (item.status !== "completed") return false;
  const trimmedSummary = item.summary?.trim() ?? "";
  if (trimmedSummary.length > 0 && NOOP_SUMMARY_RE.test(trimmedSummary)) {
    return true;
  }
  return (
    trimmedSummary.length === 0 &&
    item.tokensBefore !== null &&
    item.tokensAfter !== null &&
    item.tokensBefore > 0 &&
    item.tokensAfter >= item.tokensBefore
  );
}

// Maps a dedicated compaction Turn's coarse TurnStatus into a fallback CompactionStatus when no item exists yet.
function fallbackCompactionStatus(turn: Turn): CompactionStatus {
  if (
    turn.status === "starting" ||
    turn.status === "running" ||
    turn.status === "stopping"
  ) {
    return "running";
  }
  if (turn.status === "interrupted") return "cancelled";
  if (turn.status === "failed") return "failed";
  return "completed";
}

// Extracts the primary compaction TurnItem from a dedicated compaction turn, synthesizing a fallback if empty.
export function resolveTurnCompactionItem(turn: Turn): CompactionTurnItem {
  for (let i = turn.items.length - 1; i >= 0; i -= 1) {
    const candidate = turn.items[i];
    if (candidate?.kind === "compaction") {
      return candidate;
    }
  }
  return {
    kind: "compaction",
    id: `${turn.id}:compaction-fallback`,
    trigger: "manual",
    status: fallbackCompactionStatus(turn),
    summary: turn.response.trim().length > 0 ? turn.response.trim() : null,
    tokensBefore: null,
    tokensAfter: null,
    customInstructions: null,
    error: turn.error,
    createdAt: turn.startedAt,
    completedAt: turn.completedAt,
  };
}

// Selects the localized status translation key for one compaction divider item.
function resolveCompactionLabelKey(
  item: CompactionTurnItem,
  isCancelling: boolean,
): TranslationKey {
  if (isCancelling) {
    return "thread.compactionCancelling";
  }
  if (item.status === "queued") {
    return "thread.compactionQueued";
  }
  if (item.status === "running") {
    return item.trigger === "auto"
      ? "thread.compactionRunningAuto"
      : "thread.compactionRunningManual";
  }
  if (item.status === "cancelled") {
    return "thread.compactionCancelled";
  }
  if (item.status === "failed") {
    return "thread.compactionFailed";
  }
  if (isCompactionNoop(item)) {
    return "thread.compactionCompletedNoop";
  }
  return item.trigger === "auto"
    ? "thread.compactionCompletedAuto"
    : "thread.compactionCompletedManual";
}

// Renders the centered hairline divider with shimmer status, inline cancel, and collapsible summary.
export function CompactionDivider({
  threadId,
  turnId,
  item,
  cancelling = false,
  onCancel,
}: CompactionDividerProps) {
  const { t } = useTranslation();
  const [expanded, toggleExpanded] = useThreadDisclosure(
    threadId,
    compactionDisclosureKey(turnId, item.id),
  );

  const isActive = item.status === "running" || item.status === "queued";
  const isCancelling = isActive && cancelling;
  const isRunning = item.status === "running" && !isCancelling;
  const label = t(resolveCompactionLabelKey(item, isCancelling));
  const noop = isCompactionNoop(item);
  const trimmedSummary = item.summary?.trim() ?? "";
  const hasExpandableSummary =
    item.status === "completed" && trimmedSummary.length > 0 && !noop;
  const tokenDelta =
    item.status === "completed" &&
    !noop &&
    item.tokensBefore !== null &&
    item.tokensAfter !== null
      ? t("thread.compactionTokenDelta", {
          before: formatCompactTokenCount(item.tokensBefore),
          after: formatCompactTokenCount(item.tokensAfter),
        })
      : null;

  const statusIcon = isCancelling ? (
    <AppSpinner className="size-3 shrink-0 text-subtle-foreground" />
  ) : item.status === "queued" ? (
    <Clock className="size-3 shrink-0 text-subtle-foreground" />
  ) : item.status === "failed" ? (
    <AlertCircle className="size-3 shrink-0 text-destructive-surface-foreground" />
  ) : item.status === "cancelled" ? (
    <Ban className="size-3 shrink-0 text-subtle-foreground" />
  ) : (
    <Minimize2 className="size-3 shrink-0 text-subtle-foreground" />
  );

  const labelNode = (
    <>
      {statusIcon}
      <span
        className={cn(
          "truncate",
          isRunning && "pamu-shimmer-text",
          item.status === "failed" && "text-destructive-surface-foreground",
        )}
      >
        {label}
      </span>
      {tokenDelta && (
        <span className="shrink-0 font-mono text-xs text-subtle-foreground tabular-nums">
          {tokenDelta}
        </span>
      )}
    </>
  );

  return (
    <Collapsible
      open={hasExpandableSummary && expanded}
      onOpenChange={(nextOpen) => {
        if (hasExpandableSummary && nextOpen !== expanded) {
          toggleExpanded();
        }
      }}
      data-testid="compaction-divider"
      data-compaction-status={item.status}
      data-compaction-trigger={item.trigger}
      data-compaction-cancelling={isCancelling ? "true" : undefined}
      className="my-1 flex w-full flex-col items-center gap-2"
    >
      <div className="flex w-full items-center gap-3">
        <div className="h-px flex-1 bg-border" />
        <div className="flex max-w-full min-w-0 items-center gap-2 text-xs text-muted-foreground">
          {hasExpandableSummary ? (
            <Pressable
              type="button"
              data-testid="compaction-summary-toggle"
              aria-expanded={expanded}
              aria-label={t("thread.compactionSummaryToggle")}
              onClick={toggleExpanded}
              className="group/compaction inline-flex min-w-0 cursor-pointer items-center gap-1.5 rounded-md px-1.5 py-0.5 transition-colors hover:bg-surface hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
            >
              {labelNode}
              <ChevronRight
                className={cn(
                  "size-3 shrink-0 text-subtle-foreground transition-transform group-hover/compaction:text-foreground",
                  expanded && "rotate-90",
                )}
              />
            </Pressable>
          ) : (
            <div className="inline-flex min-w-0 items-center gap-1.5 px-1 py-0.5">
              {labelNode}
            </div>
          )}

          {isActive && onCancel && (
            <Pressable
              type="button"
              data-testid="compaction-cancel-button"
              disabled={isCancelling}
              onClick={onCancel}
              className="inline-flex shrink-0 cursor-pointer items-center rounded-md border border-border-subtle bg-surface px-2 py-0.5 text-xs text-muted-foreground transition-colors hover:bg-surface-hover hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:pointer-events-none disabled:cursor-not-allowed disabled:opacity-50"
            >
              <span>{t("thread.compactionCancelAction")}</span>
            </Pressable>
          )}
        </div>
        <div className="h-px flex-1 bg-border" />
      </div>

      {hasExpandableSummary && (
        <SmoothCollapsibleContent className="w-full">
          <div
            data-testid="compaction-summary-panel"
            className="mx-auto w-full max-w-4xl rounded-xl border border-border-subtle bg-surface px-3.5 py-2.5 text-sm text-muted-foreground"
          >
            <MarkdownContent content={trimmedSummary} streaming={false} />
          </div>
        </SmoothCollapsibleContent>
      )}

      {item.status === "failed" && item.error && (
        <p
          data-testid="compaction-error-detail"
          className="max-w-4xl text-center text-xs whitespace-pre-wrap wrap-break-word text-destructive-surface-foreground"
        >
          {item.error}
        </p>
      )}
    </Collapsible>
  );
}
