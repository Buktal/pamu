/**
 * Memoized per-turn timeline row rendering an optional user prompt bubble and assistant response
 * inside either the virtualized frozen-history zone or the live-tail streaming region.
 */

import type { Turn } from "@pamu/contracts";
import { cn } from "cn";
import { memo, useMemo } from "react";
import type { CheckpointRestoreContext } from "@/features/threads/checkpoints";
import type { TurnFailureRecoveryActions } from "@/features/threads/failure";
import type { ThreadForkContext } from "@/features/threads/fork";
import type { SubagentRowControls } from "@/features/threads/subagents/SubagentSummaryRow";
import type { EditAndResendSource } from "@/features/threads/submission/editAndResend";
import {
  AssistantMessageRow,
  UserMessageRow,
} from "@/features/threads/turn/TurnMessageRows";
import type { CodeReviewCommentTarget } from "@/lib/code-comments";
import type { TimelineRow, TimelineSearchMatch } from "./timelineModel";

/** Shared immutable empty search-match list preventing per-render array allocations. */
export const EMPTY_TIMELINE_MATCHES: readonly TimelineSearchMatch[] = [];

export interface TimelineTurnRowProps {
  threadId: string;
  row: TimelineRow;
  isFirstRow: boolean;
  rowMatches: readonly TimelineSearchMatch[];
  searchQuery: string;
  activeMatchIndex: number;
  retryDisabled: boolean;
  onRetryTurn: (turnId: string, prompt: string) => void;
  regenerateDisabled?: boolean;
  onRegenerateTurn?: (turnId: string) => void;
  failureRecovery?: TurnFailureRecoveryActions;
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

// Renders one complete turn (optional user bubble + assistant response) inside either frozen or live-tail flow.
export const TimelineTurnRow = memo(function TimelineTurnRow({
  threadId,
  row,
  isFirstRow,
  rowMatches,
  searchQuery,
  activeMatchIndex,
  retryDisabled,
  onRetryTurn,
  regenerateDisabled,
  onRegenerateTurn,
  failureRecovery,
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
}: TimelineTurnRowProps) {
  const userMatches = useMemo(
    () =>
      rowMatches.length > 0
        ? rowMatches.filter((m) => m.targetKind === "user_prompt")
        : EMPTY_TIMELINE_MATCHES,
    [rowMatches],
  );
  const assistantMatches = useMemo(
    () =>
      rowMatches.length > 0
        ? rowMatches.filter((m) => m.targetKind !== "user_prompt")
        : EMPTY_TIMELINE_MATCHES,
    [rowMatches],
  );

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
          attachments={row.turn.attachments}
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
        isLatestStandardTurn={row.isLatestStandardTurn}
        regenerateDisabled={regenerateDisabled}
        onRegenerateTurn={onRegenerateTurn}
        failureRecovery={failureRecovery}
        matches={assistantMatches}
        activeMatchIndex={activeMatchIndex}
        showRowHighlightRing={showMarkdownFallbackRing}
        checkpointRestoreContext={checkpointRestoreContext}
        onRequestCheckpointRestore={onRequestCheckpointRestore}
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
