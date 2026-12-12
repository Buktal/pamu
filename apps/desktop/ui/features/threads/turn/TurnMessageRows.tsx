/**
 * Renders individual user and assistant conversation rows, two-level collapsible work items,
 * semantic-token search highlights, calm turn failure cards, and terminal lifecycle badges.
 */

import type {
  Turn,
  TurnAttachmentMeta,
  WorkspaceReference,
} from "@pamu/contracts";
import { Ban, Check, Copy, FileText, Folder, Pencil } from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { isTurnStatusActive } from "@/agent/projection";
import { Button } from "@/components/Button";
import {
  findCaseInsensitiveSpans,
  normalizeSearchNeedle,
} from "@/components/markdown";
import { Spinner } from "@/components/ui/spinner";
import {
  type CheckpointRestoreContext,
  TurnCheckpointCard,
} from "@/features/threads/checkpoints";
import { TurnAttachmentsList } from "@/features/threads/composer";
import { cn } from "@/lib/utils";
import { ForkDestinationMenu, type ThreadForkContext } from "../fork";
import { extractAssistantTurnMarkdown } from "../submission/followupQueue";
import { interruptedReasonKey } from "../submission/recoveryModel";
import {
  isSyntheticForkNoticeTurn,
  resolveSearchTargetHighlight,
  splitTextByMatches,
  type TimelineSearchMatch,
  userPromptTargetId,
} from "../timeline/timelineModel";
import {
  CompactionDivider,
  resolveTurnCompactionItem,
} from "./CompactionDivider";
import { TurnFailureCard } from "./TurnFailureCard";
import { CompletedWorkFoldRow, TurnSegmentsList } from "./TurnWorkSection";
import { resolveTurnFailure } from "./turnFailureModel";
import {
  buildTurnWorkPresentation,
  failureTargetId,
  type TurnWorkPresentation,
} from "./turnWorkModel";

interface HighlightedTextProps {
  text: string;
  matches: readonly TimelineSearchMatch[];
  activeMatchIndex: number;
}

// Renders plain text with semantic-token search highlights for matched substrings.
function HighlightedText({
  text,
  matches,
  activeMatchIndex,
}: HighlightedTextProps) {
  const segments = splitTextByMatches(text, matches, activeMatchIndex);
  return (
    <>
      {segments.map((segment) =>
        segment.highlighted ? (
          <mark
            key={`m-${segment.start}`}
            className={cn(
              "rounded-sm px-0.5 text-foreground",
              segment.active
                ? "bg-find-highlight-active font-medium"
                : "bg-find-highlight",
            )}
          >
            {segment.text}
          </mark>
        ) : (
          <span key={`t-${segment.start}`}>{segment.text}</span>
        ),
      )}
    </>
  );
}

// Compact copy-to-clipboard button with transient Check feedback.
function CopyMarkdownActionButton({
  text,
  testId,
}: {
  text: string;
  testId: string;
}) {
  const { t } = useTranslation();
  const [copied, setCopied] = useState(false);
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    return () => {
      if (timerRef.current !== null) clearTimeout(timerRef.current);
    };
  }, []);

  const handleCopy = () => {
    if (!text) return;
    void navigator.clipboard?.writeText(text).then(
      () => {
        setCopied(true);
        if (timerRef.current !== null) clearTimeout(timerRef.current);
        timerRef.current = setTimeout(() => setCopied(false), 1500);
      },
      () => {},
    );
  };

  return (
    <Button
      type="button"
      variant="ghost"
      size="xs"
      data-testid={testId}
      aria-label={t("thread.copyMarkdownAction")}
      title={t("thread.copyMarkdownAction")}
      onClick={handleCopy}
      className="gap-1 text-ui-xs text-muted-foreground hover:text-foreground"
    >
      {copied ? (
        <Check className="size-3 text-success" />
      ) : (
        <Copy className="size-3" />
      )}
      <span>
        {copied
          ? t("thread.copiedMarkdownAction")
          : t("thread.copyMarkdownAction")}
      </span>
    </Button>
  );
}

interface UserMessageRowProps {
  threadId?: string;
  turnId?: string;
  text: string;
  attachments?: readonly TurnAttachmentMeta[];
  references?: readonly WorkspaceReference[];
  searchQuery?: string;
  matches: readonly TimelineSearchMatch[];
  activeMatchIndex: number;
  onEditAndResend?: (prompt: string) => void;
}

// Finds inline case-insensitive highlight ranges inside a workspace reference label for Mod+F parity.
function buildReferenceLabelMatches(
  label: string,
  searchQuery: string | undefined,
): TimelineSearchMatch[] {
  const needle = normalizeSearchNeedle(searchQuery ?? "");
  if (!needle) return [];
  return findCaseInsensitiveSpans(label, needle).map((span) => ({
    matchIndex: -1,
    rowIndex: -1,
    rowKey: "",
    targetKind: "user_prompt",
    targetId: null,
    expandKeys: [],
    start: span.start,
    end: span.end,
  }));
}

// Renders one right-aligned user prompt bubble with attachment thumbnails/chips, workspace reference chips, and Mod+F highlights.
export function UserMessageRow({
  threadId = "",
  turnId,
  text,
  attachments = [],
  references,
  searchQuery,
  matches,
  activeMatchIndex,
  onEditAndResend,
}: UserMessageRowProps) {
  const { t } = useTranslation();
  return (
    <div
      className="group/user-turn flex flex-col items-end gap-1"
      data-search-target-id={turnId ? userPromptTargetId(turnId) : undefined}
    >
      <div className="max-w-2xl rounded-2xl bg-message-user px-4 py-2.5 text-ui-reading whitespace-pre-wrap break-words text-message-user-foreground">
        {attachments.length > 0 && (
          <TurnAttachmentsList threadId={threadId} attachments={attachments} />
        )}
        {references && references.length > 0 && (
          <div
            data-testid="user-message-references"
            className="mb-1.5 flex flex-wrap gap-1.5"
          >
            {references.map((ref) => {
              const labelMatches = buildReferenceLabelMatches(
                ref.label,
                searchQuery,
              );
              return (
                <span
                  key={`${ref.kind}:${ref.relativePath}`}
                  title={ref.relativePath}
                  data-testid="user-message-reference-chip"
                  data-workspace-ref={ref.relativePath}
                  className="inline-flex max-w-full items-center gap-1 rounded-md border border-border-subtle bg-surface px-1.5 py-0.5 text-ui-xs font-medium text-foreground"
                >
                  {ref.kind === "directory" ? (
                    <Folder className="size-3 shrink-0 text-muted-foreground" />
                  ) : (
                    <FileText className="size-3 shrink-0 text-muted-foreground" />
                  )}
                  <span className="truncate">
                    <HighlightedText
                      text={ref.label}
                      matches={labelMatches}
                      activeMatchIndex={-2}
                    />
                  </span>
                </span>
              );
            })}
          </div>
        )}
        {text.length > 0 && (
          <HighlightedText
            text={text}
            matches={matches}
            activeMatchIndex={activeMatchIndex}
          />
        )}
      </div>
      {text.trim().length > 0 && (
        <div
          data-testid="user-turn-hover-actions"
          className="flex items-center gap-1 opacity-0 transition-opacity group-hover/user-turn:opacity-100 group-focus-within/user-turn:opacity-100"
        >
          <CopyMarkdownActionButton
            text={text}
            testId="copy-user-markdown-button"
          />
          {onEditAndResend && (
            <Button
              type="button"
              variant="ghost"
              size="xs"
              data-testid="edit-resend-user-turn-button"
              aria-label={t("thread.editAndResendAction")}
              title={t("thread.editAndResendAction")}
              onClick={() => onEditAndResend(text)}
              className="gap-1 text-ui-xs text-muted-foreground hover:text-foreground"
            >
              <Pencil className="size-3" />
              <span>{t("thread.editAndResendAction")}</span>
            </Button>
          )}
        </div>
      )}
    </div>
  );
}

interface AssistantMessageRowProps {
  threadId: string;
  turn: Turn;
  hasPendingInteraction: boolean;
  presentation?: TurnWorkPresentation;
  canRetry: boolean;
  retryDisabled: boolean;
  onRetryTurn: (turnId: string, prompt: string) => void;
  matches: readonly TimelineSearchMatch[];
  activeMatchIndex: number;
  showRowHighlightRing?: boolean;
  checkpointRestoreContext?: CheckpointRestoreContext;
  cancellingCompaction?: boolean;
  onCancelCompaction?: () => void;
  forkContext?: ThreadForkContext;
}

// Renders one assistant response row with two-level work folding, Markdown prose, calm failure card, and status banners.
export function AssistantMessageRow({
  threadId,
  turn,
  hasPendingInteraction,
  presentation: providedPresentation,
  canRetry,
  retryDisabled,
  onRetryTurn,
  matches,
  activeMatchIndex,
  showRowHighlightRing = true,
  checkpointRestoreContext,
  cancellingCompaction = false,
  onCancelCompaction,
  forkContext,
}: AssistantMessageRowProps) {
  const { t } = useTranslation();
  const active = isTurnStatusActive(turn.status);
  const reasonKey = interruptedReasonKey(turn.error);
  const interruptedNotice = reasonKey
    ? t(reasonKey)
    : (turn.error ?? t("thread.turnInterruptedNotice"));
  const activeHint =
    turn.status === "stopping"
      ? t("thread.stoppingTurnNotice")
      : turn.status === "queued"
        ? t("thread.statusQueuedHint")
        : turn.status === "starting"
          ? t("thread.statusStartingHint")
          : t("thread.statusRunningHint");

  const presentation = useMemo(
    () =>
      providedPresentation ??
      buildTurnWorkPresentation(turn, { hasPendingInteraction }),
    [hasPendingInteraction, providedPresentation, turn],
  );
  const failureDetail = useMemo(() => resolveTurnFailure(turn), [turn]);
  const assistantMarkdown = useMemo(
    () =>
      turn.status === "completed" ? extractAssistantTurnMarkdown(turn) : "",
    [turn],
  );

  // Dedicated compaction turns render strictly as a centered horizontal divider with no generic thinking hint or failure card.
  if (turn.kind === "compaction") {
    return (
      <CompactionDivider
        threadId={threadId}
        turnId={turn.id}
        item={resolveTurnCompactionItem(turn)}
        cancelling={cancellingCompaction}
        onCancel={onCancelCompaction}
      />
    );
  }

  const { hasActiveRunningWork } = presentation;
  const hasVisibleContent =
    presentation.workFold !== null || presentation.segments.length > 0;
  const hasActiveMatch = matches.some(
    (match) => match.matchIndex === activeMatchIndex,
  );
  const hasAnyMatch = matches.length > 0;
  const failureTarget = failureTargetId(turn.id);
  const showTurnForkAction =
    forkContext !== undefined &&
    turn.kind === "standard" &&
    turn.status === "completed" &&
    !isSyntheticForkNoticeTurn(turn);
  const showAssistantCopyAction =
    turn.kind === "standard" &&
    turn.status === "completed" &&
    assistantMarkdown.length > 0 &&
    !isSyntheticForkNoticeTurn(turn);
  const turnForkAvailability = showTurnForkAction
    ? forkContext.resolveTurnForkAvailability(turn)
    : null;
  const isForkingThisTurn =
    showTurnForkAction && forkContext.forkingTurnId === turn.id;

  return (
    <div
      className={cn(
        "group/assistant-turn flex flex-col gap-2 rounded-lg transition-colors",
        showRowHighlightRing &&
          (hasActiveMatch
            ? "ring-1 ring-ring"
            : hasAnyMatch && "ring-1 ring-border-hover"),
      )}
    >
      {presentation.workFold && (
        <CompletedWorkFoldRow
          threadId={threadId}
          turnId={turn.id}
          startedAt={turn.startedAt}
          completedAt={turn.completedAt}
          fold={presentation.workFold}
          matches={matches}
          activeMatchIndex={activeMatchIndex}
        />
      )}

      {presentation.segments.length > 0 && (
        <TurnSegmentsList
          threadId={threadId}
          turnId={turn.id}
          segments={presentation.segments}
          streaming={active}
          matches={matches}
          activeMatchIndex={activeMatchIndex}
          cancellingCompaction={cancellingCompaction}
          onCancelCompaction={onCancelCompaction}
          onJumpToParentThread={forkContext?.onJumpToParentThread}
        />
      )}

      {!hasVisibleContent && turn.status === "completed" && (
        <p className="text-ui-sm text-subtle-foreground">
          {t("thread.emptyResponse")}
        </p>
      )}

      {active && (turn.status === "stopping" || !hasActiveRunningWork) && (
        <div className="flex items-center gap-2 text-ui-sm text-muted-foreground">
          {turn.status === "stopping" && (
            <Spinner className="size-3.5 shrink-0" />
          )}
          <span
            className={cn(turn.status !== "stopping" && "pamu-shimmer-text")}
          >
            {activeHint}
          </span>
        </div>
      )}

      {turn.status === "failed" && failureDetail && (
        <TurnFailureCard
          detail={failureDetail}
          canRetry={canRetry}
          retryDisabled={retryDisabled}
          onRetry={() => onRetryTurn(turn.id, turn.prompt)}
          targetId={failureTarget}
          searchHighlight={resolveSearchTargetHighlight(
            matches,
            activeMatchIndex,
            failureTarget,
          )}
        />
      )}

      {turn.status === "interrupted" && (
        <div className="inline-flex w-fit items-center gap-1.5 rounded-lg border border-border-subtle bg-surface px-2.5 py-1 text-ui-xs text-muted-foreground">
          <Ban className="size-3 shrink-0" />
          <span>{interruptedNotice}</span>
        </div>
      )}

      <TurnCheckpointCard
        threadId={threadId}
        turnId={turn.id}
        turnStatus={turn.status}
        checkpoint={turn.checkpoint}
        restoreContext={checkpointRestoreContext}
      />

      {(showAssistantCopyAction ||
        (showTurnForkAction && turnForkAvailability && forkContext)) && (
        <div
          data-testid="turn-hover-actions"
          className={cn(
            "flex items-center gap-1 pt-0.5 transition-opacity",
            isForkingThisTurn
              ? "opacity-100"
              : "opacity-0 group-hover/assistant-turn:opacity-100 group-focus-within/assistant-turn:opacity-100",
          )}
        >
          {showAssistantCopyAction && (
            <CopyMarkdownActionButton
              text={assistantMarkdown}
              testId="copy-assistant-markdown-button"
            />
          )}
          {showTurnForkAction && turnForkAvailability && forkContext && (
            <ForkDestinationMenu
              turnId={turn.id}
              isGitRepo={forkContext.isGitRepo}
              availability={turnForkAvailability}
              isForking={isForkingThisTurn}
              onSelectTarget={(target) =>
                forkContext.onForkAtTurn(turn.id, target)
              }
            />
          )}
        </div>
      )}
    </div>
  );
}
