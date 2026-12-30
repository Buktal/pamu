/**
 * Thin React shell for the partitioned conversation timeline over `TimelineViewportController`.
 * Renders frozen historical turns inside `@tanstack/react-virtual` with shared row-height caching
 * and mounts the active streaming tail turn in normal flow outside virtualization.
 */

import type { TurnAttachmentMeta } from "@pamu/contracts";
import { cn } from "cn";
import { ArrowDown } from "lucide-react";
import { memo, useMemo } from "react";
import { useTranslation } from "react-i18next";
import { Pressable } from "@/components/Button";
import {
  AppTooltipContent,
  Tooltip,
  TooltipTrigger,
} from "@/components/Overlays";
import { SelectionActionFloatingBar } from "@/components/selection-bar";
import type { CheckpointRestoreContext } from "@/features/threads/checkpoints";
import type { ThreadForkContext } from "@/features/threads/fork";
import type { EditAndResendSource } from "@/features/threads/submission/editAndResend";
import type { SubagentRowControls } from "@/features/threads/turn/SubagentSummaryRow";
import type { TurnFailureRecoveryActions } from "@/features/threads/turn/TurnFailureCard";
import {
  AssistantMessageRow,
  UserMessageRow,
} from "@/features/threads/turn/TurnMessageRows";
import type { CodeReviewCommentTarget } from "@/lib/code-comments";
import {
  ThreadHistoryBottomBar,
  ThreadHistoryTopBar,
} from "./ThreadHistoryControls";
import { TurnNavigatorRail } from "./TurnNavigatorRail";
import type { TimelineRow, TimelineSearchMatch } from "./timelineModel";
import { useTimelineSelectionActions } from "./useTimelineSelectionActions";
import { useTimelineViewport } from "./useTimelineViewport";

interface ConversationTimelineProps {
  threadId: string;
  rows: readonly TimelineRow[];
  isStreaming: boolean;
  isSideChat?: boolean;
  retryDisabled: boolean;
  onRetryTurn: (turnId: string, prompt: string) => void;
  latestTurnId?: string | null;
  latestTurnFailureRecovery?: TurnFailureRecoveryActions;
  searchQuery: string;
  matches: readonly TimelineSearchMatch[];
  activeMatchIndex: number;
  jumpNonce: number;
  loadedTurnCount?: number;
  totalTurnCount?: number;
  hasMoreHistory?: boolean;
  hasNewerHistory?: boolean;
  loadingOlder?: boolean;
  loadingNewer?: boolean;
  historyError?: string | null;
  anchoredTurnId?: string | null;
  anchorNonce?: number;
  onClearAnchoredTurn?: () => void;
  onLoadOlderHistory?: () => void;
  onLoadNewerHistory?: () => void;
  onJumpToLatestHistory?: () => void;
  checkpointRestoreContext?: CheckpointRestoreContext;
  cancellingCompaction?: boolean;
  onCancelCompaction?: () => void;
  subagentControls?: SubagentRowControls;
  forkContext?: ThreadForkContext;
  executionPath?: string | null;
  onOpenCodeComment?: (comment: CodeReviewCommentTarget) => void;
  onEditAndResend?: (source: EditAndResendSource) => void;
}

// Groups search matches by global row index for O(matches-in-row) lookup during rendering.
function indexMatchesByRow(
  matches: readonly TimelineSearchMatch[],
): Map<number, TimelineSearchMatch[]> {
  const map = new Map<number, TimelineSearchMatch[]>();
  for (const match of matches) {
    const bucket = map.get(match.rowIndex);
    if (bucket) {
      bucket.push(match);
    } else {
      map.set(match.rowIndex, [match]);
    }
  }
  return map;
}

const EMPTY_SEARCH_MATCHES: readonly TimelineSearchMatch[] = Object.freeze([]);
const EMPTY_ATTACHMENTS: readonly TurnAttachmentMeta[] = Object.freeze([]);

// Renders one complete turn (optional user bubble + assistant response) inside either frozen or live-tail flow.
const TimelineTurnRow = memo(function TimelineTurnRow({
  threadId,
  row,
  isFirstRow,
  rowMatches,
  searchQuery,
  activeMatchIndex,
  retryDisabled,
  onRetryTurn,
  failureRecovery,
  showMarkdownFallbackRing,
  checkpointRestoreContext,
  cancellingCompaction,
  onCancelCompaction,
  subagentControls,
  forkContext,
  executionPath,
  onOpenCodeComment,
  onEditAndResend,
}: {
  threadId: string;
  row: TimelineRow;
  isFirstRow: boolean;
  rowMatches: readonly TimelineSearchMatch[];
  searchQuery: string;
  activeMatchIndex: number;
  retryDisabled: boolean;
  onRetryTurn: (turnId: string, prompt: string) => void;
  failureRecovery?: TurnFailureRecoveryActions;
  showMarkdownFallbackRing: boolean;
  checkpointRestoreContext?: CheckpointRestoreContext;
  cancellingCompaction: boolean;
  onCancelCompaction?: () => void;
  subagentControls?: SubagentRowControls;
  forkContext?: ThreadForkContext;
  executionPath?: string | null;
  onOpenCodeComment?: (comment: CodeReviewCommentTarget) => void;
  onEditAndResend?: (source: EditAndResendSource) => void;
}) {
  const userMatches =
    rowMatches.length > 0
      ? rowMatches.filter((m) => m.targetKind === "user_prompt")
      : EMPTY_SEARCH_MATCHES;
  const assistantMatches =
    rowMatches.length > 0
      ? rowMatches.filter((m) => m.targetKind !== "user_prompt")
      : EMPTY_SEARCH_MATCHES;

  return (
    <div
      data-turn-selectable-scope={row.turnId}
      className={cn(
        "flex flex-col gap-5 pb-5",
        row.showUserRow ? (isFirstRow ? "pt-6" : "pt-10") : "pt-0",
      )}
    >
      {row.showUserRow && (
        <UserMessageRow
          threadId={threadId}
          turnId={row.turnId}
          text={row.turn.prompt}
          attachments={row.turn.attachments ?? EMPTY_ATTACHMENTS}
          references={row.turn.references}
          skills={row.turn.skills}
          searchQuery={searchQuery}
          matches={userMatches}
          activeMatchIndex={activeMatchIndex}
          onEditAndResend={onEditAndResend}
        />
      )}
      <AssistantMessageRow
        threadId={threadId}
        turn={row.turn}
        hasPendingInteraction={row.hasPendingInteraction}
        presentation={row.presentation}
        canRetry={row.canRetry}
        retryDisabled={retryDisabled}
        onRetryTurn={onRetryTurn}
        failureRecovery={failureRecovery}
        matches={assistantMatches}
        activeMatchIndex={activeMatchIndex}
        showRowHighlightRing={showMarkdownFallbackRing}
        checkpointRestoreContext={checkpointRestoreContext}
        cancellingCompaction={cancellingCompaction}
        onCancelCompaction={onCancelCompaction}
        subagentControls={subagentControls}
        forkContext={forkContext}
        executionPath={executionPath}
        onOpenCodeComment={onOpenCodeComment}
      />
    </div>
  );
});

// Partitioned conversation message stage delegating scroll, anchoring, and jump state to TimelineViewportController.
export function ConversationTimeline({
  threadId,
  rows,
  isStreaming,
  isSideChat = false,
  retryDisabled,
  onRetryTurn,
  latestTurnId = null,
  latestTurnFailureRecovery,
  searchQuery,
  matches,
  activeMatchIndex,
  jumpNonce,
  loadedTurnCount = 0,
  totalTurnCount = 0,
  hasMoreHistory = false,
  hasNewerHistory = false,
  loadingOlder = false,
  loadingNewer = false,
  historyError = null,
  anchoredTurnId = null,
  anchorNonce = 0,
  onClearAnchoredTurn,
  onLoadOlderHistory,
  onLoadNewerHistory,
  onJumpToLatestHistory,
  checkpointRestoreContext,
  cancellingCompaction = false,
  onCancelCompaction,
  subagentControls,
  forkContext,
  executionPath = null,
  onOpenCodeComment,
  onEditAndResend,
}: ConversationTimelineProps) {
  const { t } = useTranslation();
  const matchesByRow = useMemo(() => indexMatchesByRow(matches), [matches]);

  const {
    scrollContainerRef,
    setFrozenHistoryElement,
    liveTailRef,
    pinnedToBottom,
    frozenRows,
    liveTailRows,
    navItems,
    showTurnNavigator,
    activeNavIndex,
    virtualizer,
    virtualItems,
    showMarkdownFallbackRing,
    scrollToBottom,
    handlePointerDown,
    handleWheel,
    handleScroll,
    handleSelectNavTurn,
  } = useTimelineViewport({
    threadId,
    rows,
    searchQuery,
    matches,
    activeMatchIndex,
    jumpNonce,
    hasMoreHistory,
    loadingOlder,
    anchoredTurnId,
    anchorNonce,
    onClearAnchoredTurn,
    onLoadOlderHistory,
  });

  const selectionBar = useTimelineSelectionActions({
    threadId,
    rootRef: scrollContainerRef,
    enabled: rows.length > 0,
    isSideChat,
  });

  const scrollButtonLabel = isStreaming
    ? t("thread.scrollToBottomStreaming")
    : t("thread.scrollToBottom");

  return (
    <div className="@container/conversation relative flex min-h-0 flex-1 flex-col">
      {showTurnNavigator && (
        <TurnNavigatorRail
          items={navItems}
          activeIndex={activeNavIndex}
          onSelectTurn={handleSelectNavTurn}
        />
      )}

      <div
        ref={scrollContainerRef}
        onPointerDown={handlePointerDown}
        onScroll={handleScroll}
        onWheel={handleWheel}
        data-testid="conversation-timeline"
        data-turn-navigator-visible={showTurnNavigator ? "true" : "false"}
        className="pamu-timeline-scroll min-h-0 flex-1 overflow-x-hidden overflow-y-auto [scrollbar-gutter:stable_both-edges]"
      >
        <div
          className={cn(
            "pamu-conversation-inset flex min-h-full flex-col",
            showTurnNavigator &&
              "@min-[800px]/conversation:[--conversation-inset:48px]",
          )}
        >
          {onLoadOlderHistory && (
            <ThreadHistoryTopBar
              loadedTurnCount={loadedTurnCount}
              totalTurnCount={totalTurnCount}
              hasMoreHistory={hasMoreHistory}
              loadingOlder={loadingOlder}
              historyError={historyError}
              onLoadOlder={onLoadOlderHistory}
            />
          )}

          {frozenRows.length > 0 && (
            <div
              ref={setFrozenHistoryElement}
              data-testid="timeline-frozen-history"
              className="relative mx-auto w-full max-w-4xl"
            >
              {virtualItems.map((virtualRow) => {
                const row = frozenRows[virtualRow.index];
                if (!row) return null;
                const isAnchored =
                  anchoredTurnId !== null && row.turnId === anchoredTurnId;
                return (
                  <div
                    key={row.key}
                    ref={virtualizer.measureElement}
                    data-index={virtualRow.index}
                    data-row-key={row.key}
                    data-anchored-turn={isAnchored ? "true" : undefined}
                    className={cn(
                      "absolute top-0 left-0 w-full",
                      isAnchored && "rounded-xl ring-2 ring-ring",
                    )}
                  >
                    <TimelineTurnRow
                      threadId={threadId}
                      row={row}
                      isFirstRow={virtualRow.index === 0}
                      rowMatches={
                        matchesByRow.get(virtualRow.index) ??
                        EMPTY_SEARCH_MATCHES
                      }
                      searchQuery={searchQuery}
                      activeMatchIndex={activeMatchIndex}
                      retryDisabled={retryDisabled}
                      onRetryTurn={onRetryTurn}
                      failureRecovery={
                        row.turnId === latestTurnId
                          ? latestTurnFailureRecovery
                          : undefined
                      }
                      showMarkdownFallbackRing={showMarkdownFallbackRing}
                      checkpointRestoreContext={checkpointRestoreContext}
                      cancellingCompaction={cancellingCompaction}
                      onCancelCompaction={onCancelCompaction}
                      subagentControls={subagentControls}
                      forkContext={forkContext}
                      executionPath={executionPath}
                      onOpenCodeComment={onOpenCodeComment}
                      onEditAndResend={onEditAndResend}
                    />
                  </div>
                );
              })}
            </div>
          )}

          {liveTailRows.length > 0 && (
            <div
              ref={liveTailRef}
              data-testid="timeline-live-tail"
              className="mx-auto flex w-full max-w-4xl flex-col"
            >
              {liveTailRows.map(({ row, rowIndex }) => {
                const isAnchored =
                  anchoredTurnId !== null && row.turnId === anchoredTurnId;
                return (
                  <div
                    key={row.key}
                    data-index={rowIndex}
                    data-row-key={row.key}
                    data-live-tail="true"
                    data-anchored-turn={isAnchored ? "true" : undefined}
                    className={cn(
                      "w-full",
                      isAnchored && "rounded-xl ring-2 ring-ring",
                    )}
                  >
                    <TimelineTurnRow
                      threadId={threadId}
                      row={row}
                      isFirstRow={rowIndex === 0}
                      rowMatches={
                        matchesByRow.get(rowIndex) ?? EMPTY_SEARCH_MATCHES
                      }
                      searchQuery={searchQuery}
                      activeMatchIndex={activeMatchIndex}
                      retryDisabled={retryDisabled}
                      onRetryTurn={onRetryTurn}
                      failureRecovery={
                        row.turnId === latestTurnId
                          ? latestTurnFailureRecovery
                          : undefined
                      }
                      showMarkdownFallbackRing={showMarkdownFallbackRing}
                      checkpointRestoreContext={checkpointRestoreContext}
                      cancellingCompaction={cancellingCompaction}
                      onCancelCompaction={onCancelCompaction}
                      subagentControls={subagentControls}
                      forkContext={forkContext}
                      executionPath={executionPath}
                      onOpenCodeComment={onOpenCodeComment}
                      onEditAndResend={onEditAndResend}
                    />
                  </div>
                );
              })}
            </div>
          )}

          {onLoadNewerHistory && onJumpToLatestHistory && (
            <ThreadHistoryBottomBar
              hasNewerHistory={hasNewerHistory}
              loadingNewer={loadingNewer}
              onLoadNewer={onLoadNewerHistory}
              onJumpToLatest={onJumpToLatestHistory}
            />
          )}
        </div>
      </div>

      <div
        aria-hidden="true"
        className="pointer-events-none absolute inset-x-0 bottom-0 z-10 h-6 bg-gradient-to-t from-background to-transparent"
      />

      {!pinnedToBottom && rows.length > 0 && (
        <div className="pointer-events-none absolute right-0 bottom-4 left-0 z-20 flex justify-center">
          <Tooltip>
            <TooltipTrigger
              render={
                <Pressable
                  type="button"
                  data-testid="scroll-to-bottom-button"
                  aria-label={scrollButtonLabel}
                  onClick={scrollToBottom}
                  className={cn(
                    "pointer-events-auto relative inline-flex size-8 cursor-pointer items-center justify-center rounded-full border-[0.5px] border-input-border bg-input bg-clip-border text-foreground shadow-md transition-colors hover:border-border-hover hover:bg-surface-hover focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
                    isStreaming && "pamu-scroll-to-bottom-streaming",
                  )}
                />
              }
            >
              <ArrowDown className="size-4" />
            </TooltipTrigger>
            <AppTooltipContent side="top">
              <span className="text-sm">{scrollButtonLabel}</span>
            </AppTooltipContent>
          </Tooltip>
        </div>
      )}

      <SelectionActionFloatingBar
        selection={selectionBar.selection}
        onQuote={selectionBar.handleQuote}
        onAskInSideChat={selectionBar.handleAskInSideChat}
      />
    </div>
  );
}
