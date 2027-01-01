/**
 * Isolated live-tail streaming region subscribing directly to active-turn deltas in `threadProjectionStore`.
 * Keeps `ThreadView`, `ConversationTimeline`, and mounted frozen rows idle during 60Hz streaming frames
 * while driving auto-follow and height caching through the shared `liveTailRef` ResizeObserver.
 */

import type { Turn } from "@pamu/contracts";
import { cn } from "cn";
import { memo, type RefObject, useMemo } from "react";
import { useLiveTailTurns } from "@/agent/projection";
import type { CheckpointRestoreContext } from "@/features/threads/checkpoints";
import type { TurnFailureRecoveryActions } from "@/features/threads/failure";
import type { ThreadForkContext } from "@/features/threads/fork";
import type { SubagentRowControls } from "@/features/threads/subagents/SubagentSummaryRow";
import type { EditAndResendSource } from "@/features/threads/submission/editAndResend";
import type { CodeReviewCommentTarget } from "@/lib/code-comments";
import { EMPTY_TIMELINE_MATCHES, TimelineTurnRow } from "./TimelineTurnRow";
import {
  buildSingleTimelineRow,
  type LiveTailRowEntry,
  type TimelineRow,
  type TimelineSearchMatch,
} from "./timelineModel";

export interface LiveTailStreamRegionProps {
  threadId: string;
  liveTailRef: RefObject<HTMLDivElement | null>;
  liveTailRows: readonly LiveTailRowEntry[];
  anchoredTurnId: string | null;
  matchesByRow: ReadonlyMap<number, TimelineSearchMatch[]>;
  searchQuery: string;
  activeMatchIndex: number;
  retryDisabled: boolean;
  onRetryTurn: (turnId: string, prompt: string) => void;
  regenerateDisabled?: boolean;
  onRegenerateTurn?: (turnId: string) => void;
  latestTurnId: string | null;
  latestTurnFailureRecovery?: TurnFailureRecoveryActions;
  showMarkdownFallbackRing: boolean;
  checkpointRestoreContext?: CheckpointRestoreContext;
  onRequestCheckpointRestore?: (turn: Turn) => void;
  cancellingCompaction: boolean;
  onCancelCompaction?: () => void;
  subagentControls?: SubagentRowControls;
  forkContext?: ThreadForkContext;
  executionPath?: string | null;
  onOpenCodeComment?: (comment: CodeReviewCommentTarget) => void;
  onEditAndResend?: (source: EditAndResendSource) => void;
}

// Projects a live-tail row with the freshest Turn from threadProjectionStore when available.
function resolveLiveTailRow(
  row: TimelineRow,
  liveTurn: TimelineRow["turn"] | null | undefined,
): TimelineRow {
  if (!liveTurn || liveTurn === row.turn) {
    return row;
  }
  return buildSingleTimelineRow(
    liveTurn,
    row.hasPendingInteraction,
    row.canRetry,
    row.isLatestStandardTurn,
  );
}

// Renders active streaming tail turns in normal flow while subscribing directly to live-turn deltas.
export const LiveTailStreamRegion = memo(function LiveTailStreamRegion({
  threadId,
  liveTailRef,
  liveTailRows,
  anchoredTurnId,
  matchesByRow,
  searchQuery,
  activeMatchIndex,
  retryDisabled,
  onRetryTurn,
  regenerateDisabled,
  onRegenerateTurn,
  latestTurnId,
  latestTurnFailureRecovery,
  showMarkdownFallbackRing,
  checkpointRestoreContext,
  onRequestCheckpointRestore,
  cancellingCompaction,
  onCancelCompaction,
  subagentControls,
  forkContext,
  executionPath,
  onOpenCodeComment,
  onEditAndResend,
}: LiveTailStreamRegionProps) {
  const liveTailTurnIds = useMemo(
    () => liveTailRows.map((entry) => entry.row.turnId),
    [liveTailRows],
  );
  const liveTurns = useLiveTailTurns(threadId, liveTailTurnIds);

  return (
    <div
      ref={liveTailRef}
      data-testid="timeline-live-tail"
      className="mx-auto flex w-full max-w-4xl flex-col"
    >
      {liveTailRows.map(({ row, rowIndex }, idx) => {
        const effectiveRow = resolveLiveTailRow(row, liveTurns[idx]);
        const isAnchored =
          anchoredTurnId !== null && effectiveRow.turnId === anchoredTurnId;
        return (
          <div
            key={effectiveRow.key}
            data-index={rowIndex}
            data-row-key={effectiveRow.key}
            data-live-tail="true"
            data-anchored-turn={isAnchored ? "true" : undefined}
            className={cn(
              "w-full",
              isAnchored && "rounded-xl ring-2 ring-ring",
            )}
          >
            <TimelineTurnRow
              threadId={threadId}
              row={effectiveRow}
              isFirstRow={rowIndex === 0}
              rowMatches={matchesByRow.get(rowIndex) ?? EMPTY_TIMELINE_MATCHES}
              searchQuery={searchQuery}
              activeMatchIndex={activeMatchIndex}
              retryDisabled={retryDisabled}
              onRetryTurn={onRetryTurn}
              regenerateDisabled={regenerateDisabled}
              onRegenerateTurn={onRegenerateTurn}
              failureRecovery={
                effectiveRow.turnId === latestTurnId
                  ? latestTurnFailureRecovery
                  : undefined
              }
              showMarkdownFallbackRing={showMarkdownFallbackRing}
              checkpointRestoreContext={checkpointRestoreContext}
              onRequestCheckpointRestore={onRequestCheckpointRestore}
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
  );
});
