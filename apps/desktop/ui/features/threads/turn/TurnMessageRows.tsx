/**
 * Renders individual user and assistant conversation rows, two-level collapsible work items,
 * semantic-token search highlights, calm turn failure cards, and terminal lifecycle badges.
 */

import type {
  SkillReference,
  Turn,
  TurnAttachmentMeta,
  WorkspaceReference,
} from "@pamu/contracts";
import { cn } from "cn";
import { Ban, Check, ChevronDown, ChevronUp, Copy, Pencil } from "lucide-react";
import {
  memo,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { useTranslation } from "react-i18next";
import { isTurnStatusActive } from "@/agent/projection";
import { Button, Pressable } from "@/components/Button";
import {
  findCaseInsensitiveSpans,
  normalizeSearchNeedle,
  WorkspaceReferenceChip,
} from "@/components/markdown";
import {
  AppTooltipContent,
  Tooltip,
  TooltipTrigger,
} from "@/components/Overlays";
import { AppSpinner } from "@/components/Spinner";
import {
  type CheckpointRestoreContext,
  TurnCheckpointCard,
} from "@/features/threads/checkpoints";
import { AssistantCodeCommentCards } from "@/features/threads/code-comments";
import { TurnAttachmentsList } from "@/features/threads/composer";
import {
  ForkDestinationMenu,
  type ThreadForkContext,
} from "@/features/threads/fork";
import { AssistantPreviewCards } from "@/features/threads/preview-cards";
import { SentSelectionQuotesList } from "@/features/threads/selection-quotes";
import type { EditAndResendSource } from "@/features/threads/submission/editAndResend";
import { interruptedReasonKey } from "@/features/threads/submission/recoveryModel";
import { extractAssistantTurnMarkdown } from "@/features/threads/submission/turnHistory";
import {
  isSyntheticForkNoticeTurn,
  resolveSearchTargetHighlight,
  splitTextByMatches,
  type TimelineSearchMatch,
  userPromptTargetId,
} from "@/features/threads/timeline/timelineModel";
import { useCopyFeedback } from "@/lib/clipboard";
import {
  buildCodeReviewCommentTargets,
  type CodeReviewCommentTarget,
} from "@/lib/code-comments";
import { formatTurnTimestampLabel } from "@/lib/format";
import { parsePromptSelectionQuotes } from "@/lib/selection-quotes";
import {
  CompactionDivider,
  resolveTurnCompactionItem,
} from "./CompactionDivider";
import type { SubagentRowControls } from "./SubagentSummaryRow";
import {
  TurnFailureCard,
  type TurnFailureRecoveryActions,
} from "./TurnFailureCard";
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

// Formats elapsed seconds into compact tabular duration text (`12s`, `1m 05s`).
function formatLiveElapsed(startedAt: number | string): string {
  const startMs =
    typeof startedAt === "number" ? startedAt : Date.parse(startedAt);
  if (!Number.isFinite(startMs)) return "0s";
  const totalSec = Math.max(0, Math.floor((Date.now() - startMs) / 1000));
  if (totalSec < 60) return `${totalSec}s`;
  const mins = Math.floor(totalSec / 60);
  const secs = totalSec % 60;
  return `${mins}m ${String(secs).padStart(2, "0")}s`;
}

// Runs a 1-second elapsed-time ticker that pauses while the document is hidden and resyncs immediately on return.
export function startLiveElapsedTicker(
  startedAt: number | string,
  onLabel: (label: string) => void,
): () => void {
  let timer: ReturnType<typeof setInterval> | null = null;
  const sync = () => onLabel(formatLiveElapsed(startedAt));

  const stopTimer = () => {
    if (timer !== null) {
      clearInterval(timer);
      timer = null;
    }
  };

  const startTimer = () => {
    if (timer !== null) return;
    timer = setInterval(sync, 1_000);
  };

  const handleVisibilityChange = () => {
    if (typeof document !== "undefined" && document.hidden) {
      stopTimer();
      return;
    }
    sync();
    startTimer();
  };

  sync();
  if (typeof document === "undefined" || !document.hidden) {
    startTimer();
  }
  if (typeof document !== "undefined") {
    document.addEventListener("visibilitychange", handleVisibilityChange);
  }

  return () => {
    stopTimer();
    if (typeof document !== "undefined") {
      document.removeEventListener("visibilitychange", handleVisibilityChange);
    }
  };
}

// Live 1-second ticking elapsed counter shown alongside the active turn shimmer indicator.
function LiveElapsedCounter({ startedAt }: { startedAt: number | string }) {
  const [label, setLabel] = useState(() => formatLiveElapsed(startedAt));

  useEffect(() => {
    return startLiveElapsedTicker(startedAt, setLabel);
  }, [startedAt]);

  return (
    <span className="font-mono text-sm text-muted-foreground tabular-nums">
      {label}
    </span>
  );
}

// Compact icon-only copy-to-clipboard action button with tooltip and transient Check feedback.
function CopyMarkdownActionButton({
  text,
  testId,
}: {
  text: string;
  testId: string;
}) {
  const { t } = useTranslation();
  const [copied, copyText] = useCopyFeedback(1500);

  const handleCopy = () => {
    if (!text) return;
    void copyText(text);
  };

  const label = copied
    ? t("thread.copiedMarkdownAction")
    : t("thread.copyMarkdownAction");

  return (
    <Tooltip>
      <TooltipTrigger
        render={
          <Button
            type="button"
            variant="ghost"
            size="icon-sm"
            data-testid={testId}
            aria-label={label}
            onClick={handleCopy}
            className="text-muted-foreground hover:text-foreground"
          />
        }
      >
        {copied ? (
          <Check className="size-3.5 text-success" />
        ) : (
          <Copy className="size-3.5" />
        )}
      </TooltipTrigger>
      <AppTooltipContent side="bottom">
        <span className="text-sm">{label}</span>
      </AppTooltipContent>
    </Tooltip>
  );
}

interface UserMessageRowProps {
  threadId?: string;
  turnId?: string;
  text: string;
  attachments?: readonly TurnAttachmentMeta[];
  references?: readonly WorkspaceReference[];
  skills?: readonly SkillReference[];
  searchQuery?: string;
  matches: readonly TimelineSearchMatch[];
  activeMatchIndex: number;
  onEditAndResend?: (source: EditAndResendSource) => void;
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

/** Height threshold above which long user prompts collapse to a faded preview. */
export const USER_BUBBLE_COLLAPSE_THRESHOLD_PX = 121;

/** Collapsed preview height in pixels for long user prompt bubbles. */
export const USER_BUBBLE_COLLAPSED_HEIGHT_PX = 120;

const EMPTY_ATTACHMENTS: readonly TurnAttachmentMeta[] = [];

// Renders one right-aligned user prompt bubble with adaptive width, long-prompt collapse, and Mod+F highlights.
export const UserMessageRow = memo(function UserMessageRow({
  threadId = "",
  turnId,
  text,
  attachments = EMPTY_ATTACHMENTS,
  references,
  skills,
  searchQuery,
  matches,
  activeMatchIndex,
  onEditAndResend,
}: UserMessageRowProps) {
  const { t } = useTranslation();
  const bodyRef = useRef<HTMLDivElement | null>(null);
  const [measuredHeight, setMeasuredHeight] = useState(0);
  const [expanded, setExpanded] = useState(false);

  // Measures natural prompt content height to collapse prompts taller than 121px cleanly.
  useLayoutEffect(() => {
    void text;
    const node = bodyRef.current;
    if (!node) return;
    const measure = () => {
      const nextHeight = node.scrollHeight;
      setMeasuredHeight((prev) => (prev === nextHeight ? prev : nextHeight));
    };
    measure();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(measure);
    observer.observe(node);
    return () => observer.disconnect();
  }, [text]);

  const parsedPrompt = useMemo(() => parsePromptSelectionQuotes(text), [text]);
  const visibleText = parsedPrompt.visiblePrompt;
  const isCollapsible = measuredHeight > USER_BUBBLE_COLLAPSE_THRESHOLD_PX;
  const effectiveExpanded = expanded || matches.length > 0;
  const isCollapsed = isCollapsible && !effectiveExpanded;
  const maxHeightStyle = isCollapsible
    ? {
        maxHeight: `${isCollapsed ? USER_BUBBLE_COLLAPSED_HEIGHT_PX : measuredHeight}px`,
      }
    : undefined;

  return (
    <div
      className="group/user-turn flex flex-col items-end gap-1"
      data-search-target-id={turnId ? userPromptTargetId(turnId) : undefined}
    >
      <div
        data-testid="user-message-bubble"
        data-collapsed={isCollapsed ? "true" : "false"}
        className="flex max-w-full flex-col gap-2 rounded-xl rounded-tr-xs border border-border bg-message-user px-4 py-3 text-base whitespace-pre-wrap break-words text-foreground @[624px]/conversation:max-w-xl"
      >
        <div className="relative min-w-0 flex-1">
          <div
            ref={bodyRef}
            style={maxHeightStyle}
            className={cn(
              isCollapsible &&
                "overflow-hidden transition-[max-height] duration-300 ease-out motion-reduce:transition-none",
              isCollapsed && "pamu-user-bubble-collapsed-mask",
            )}
          >
            {attachments.length > 0 && (
              <TurnAttachmentsList
                threadId={threadId}
                attachments={attachments}
              />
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
                    <WorkspaceReferenceChip
                      key={`${ref.kind}:${ref.relativePath}`}
                      reference={ref}
                    >
                      <HighlightedText
                        text={ref.label}
                        matches={labelMatches}
                        activeMatchIndex={-2}
                      />
                    </WorkspaceReferenceChip>
                  );
                })}
              </div>
            )}
            {parsedPrompt.quotes.length > 0 && (
              <SentSelectionQuotesList quotes={parsedPrompt.quotes} />
            )}
            {visibleText.length > 0 && (
              <div data-conversation-selectable="user">
                <HighlightedText
                  text={visibleText}
                  matches={matches}
                  activeMatchIndex={activeMatchIndex}
                />
              </div>
            )}
          </div>

          {isCollapsible && (
            <div
              className={cn(
                "flex items-center justify-center",
                effectiveExpanded
                  ? "w-full pt-2"
                  : "absolute inset-x-0 bottom-0 mx-auto",
              )}
            >
              <Pressable
                type="button"
                data-testid="user-bubble-collapse-toggle"
                aria-expanded={effectiveExpanded}
                aria-label={
                  effectiveExpanded
                    ? t("thread.collapseUserMessage")
                    : t("thread.expandUserMessage")
                }
                onClick={() => setExpanded((value) => !value)}
                className="inline-flex h-7 cursor-pointer items-center justify-center rounded-full border border-border bg-background px-2.5 text-muted-foreground transition-colors hover:border-border-hover hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
              >
                {effectiveExpanded ? (
                  <ChevronUp className="size-4" />
                ) : (
                  <ChevronDown className="size-4" />
                )}
              </Pressable>
            </div>
          )}
        </div>
      </div>
      {(visibleText.trim().length > 0 ||
        (references?.length ?? 0) > 0 ||
        (skills?.length ?? 0) > 0 ||
        parsedPrompt.quotes.length > 0 ||
        (Boolean(onEditAndResend) && attachments.length > 0)) && (
        <div
          data-testid="user-turn-hover-actions"
          className="flex items-center gap-0.5 opacity-0 transition-opacity duration-150 group-hover/user-turn:opacity-100 group-focus-within/user-turn:opacity-100"
        >
          {visibleText.trim().length > 0 && (
            <CopyMarkdownActionButton
              text={visibleText}
              testId="copy-user-markdown-button"
            />
          )}
          {onEditAndResend && (
            <Tooltip>
              <TooltipTrigger
                render={
                  <Button
                    type="button"
                    variant="ghost"
                    size="icon-sm"
                    data-testid="edit-resend-user-turn-button"
                    aria-label={t("thread.editAndResendAction")}
                    onClick={() =>
                      onEditAndResend({
                        turnId,
                        prompt: visibleText,
                        references: references ?? [],
                        skills: skills ?? [],
                        attachments,
                        quotes: parsedPrompt.quotes,
                      })
                    }
                    className="text-muted-foreground hover:text-foreground"
                  />
                }
              >
                <Pencil className="size-3.5" />
              </TooltipTrigger>
              <AppTooltipContent side="bottom">
                <span className="text-sm">
                  {t("thread.editAndResendAction")}
                </span>
              </AppTooltipContent>
            </Tooltip>
          )}
        </div>
      )}
    </div>
  );
});

interface AssistantMessageRowProps {
  threadId: string;
  turn: Turn;
  hasPendingInteraction: boolean;
  presentation?: TurnWorkPresentation;
  canRetry: boolean;
  retryDisabled: boolean;
  onRetryTurn: (turnId: string, prompt: string) => void;
  failureRecovery?: TurnFailureRecoveryActions;
  matches: readonly TimelineSearchMatch[];
  activeMatchIndex: number;
  showRowHighlightRing?: boolean;
  checkpointRestoreContext?: CheckpointRestoreContext;
  onRequestCheckpointRestore?: (turn: Turn) => void;
  cancellingCompaction?: boolean;
  onCancelCompaction?: () => void;
  subagentControls?: SubagentRowControls;
  forkContext?: ThreadForkContext;
  executionPath?: string | null;
  onOpenCodeComment?: (comment: CodeReviewCommentTarget) => void;
}

// Renders completed assistant footer icon actions (copy, fork) beside a quiet completion timestamp.
function AssistantTurnFooterActions({
  turn,
  assistantMarkdown,
  showCopy,
  showFork,
  forkContext,
}: {
  turn: Turn;
  assistantMarkdown: string;
  showCopy: boolean;
  showFork: boolean;
  forkContext?: ThreadForkContext;
}) {
  const { t, i18n } = useTranslation();
  const turnForkAvailability =
    showFork && forkContext
      ? forkContext.resolveTurnForkAvailability(turn)
      : null;
  const isForkingThisTurn =
    showFork &&
    forkContext !== undefined &&
    forkContext.forkingTurnId === turn.id;
  const timestampLabel =
    turn.kind === "standard" &&
    turn.status === "completed" &&
    !isSyntheticForkNoticeTurn(turn)
      ? formatTurnTimestampLabel(
          turn.completedAt ?? turn.startedAt,
          i18n.language,
          (time) => t("thread.turnTimestampYesterday", { time }),
        )
      : null;

  if (
    !showCopy &&
    !(showFork && turnForkAvailability && forkContext) &&
    !timestampLabel
  ) {
    return null;
  }

  return (
    <div
      data-testid="turn-hover-actions"
      className={cn(
        "flex items-center gap-1 pt-0.5 transition-opacity duration-150",
        isForkingThisTurn
          ? "opacity-100"
          : "opacity-0 group-hover/assistant-turn:opacity-100 group-focus-within/assistant-turn:opacity-100",
      )}
    >
      {showCopy && (
        <CopyMarkdownActionButton
          text={assistantMarkdown}
          testId="copy-assistant-markdown-button"
        />
      )}
      {showFork && turnForkAvailability && forkContext && (
        <ForkDestinationMenu
          turnId={turn.id}
          isGitRepo={forkContext.isGitRepo}
          availability={turnForkAvailability}
          isForking={isForkingThisTurn}
          onSelectTarget={(target) => forkContext.onForkAtTurn(turn.id, target)}
        />
      )}
      {timestampLabel && (
        <span
          data-testid="turn-completed-timestamp"
          className="ml-1 select-none text-sm tabular-nums text-subtle-foreground"
        >
          {timestampLabel}
        </span>
      )}
    </div>
  );
}

// Renders one assistant response row with two-level work folding, Markdown prose, calm failure card, and status banners.
export const AssistantMessageRow = memo(function AssistantMessageRow({
  threadId,
  turn,
  hasPendingInteraction,
  presentation: providedPresentation,
  canRetry,
  retryDisabled,
  onRetryTurn,
  failureRecovery,
  matches,
  activeMatchIndex,
  showRowHighlightRing = true,
  checkpointRestoreContext,
  onRequestCheckpointRestore,
  cancellingCompaction = false,
  onCancelCompaction,
  subagentControls,
  forkContext,
  executionPath = null,
  onOpenCodeComment,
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
  const settledAssistantMarkdown = useMemo(
    () =>
      !active || turn.status === "completed"
        ? extractAssistantTurnMarkdown(turn)
        : "",
    [active, turn],
  );
  const assistantMarkdown =
    turn.status === "completed" ? settledAssistantMarkdown : "";
  const checkpointFilePaths = useMemo(
    () => turn.checkpoint?.files.map((file) => file.path) ?? [],
    [turn.checkpoint],
  );
  const codeCommentCards = useMemo(() => {
    const texts: string[] = [];
    for (const item of turn.items) {
      if (item.kind === "assistant_text" && item.text) {
        texts.push(item.text);
      } else if (item.kind === "subagent_summary") {
        let hasAssistantTextTrace = false;
        for (const trace of item.traceItems) {
          if (trace.kind === "assistant_text" && trace.text?.trim()) {
            texts.push(trace.text);
            hasAssistantTextTrace = true;
          }
        }
        if (!hasAssistantTextTrace && item.summary?.trim()) {
          texts.push(item.summary);
        }
      }
    }
    return buildCodeReviewCommentTargets(texts, executionPath);
  }, [executionPath, turn.items]);

  // Dedicated compaction turns render strictly as a centered horizontal divider with no generic thinking hint or failure card.
  if (turn.kind === "compaction") {
    return (
      <CompactionDivider
        threadId={threadId}
        turnId={turn.id}
        item={resolveTurnCompactionItem(turn)}
        cancelling={cancellingCompaction || turn.status === "stopping"}
        onCancel={onCancelCompaction}
      />
    );
  }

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
          subagentControls={subagentControls}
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
          cancellingCompaction={
            cancellingCompaction || turn.status === "stopping"
          }
          onCancelCompaction={onCancelCompaction}
          subagentControls={subagentControls}
          onJumpToParentThread={forkContext?.onJumpToParentThread}
        />
      )}

      {!hasVisibleContent && turn.status === "completed" && (
        <p className="text-sm text-subtle-foreground">
          {t("thread.emptyResponse")}
        </p>
      )}

      {active && (
        <div className="flex items-center gap-2 pt-1 text-base text-muted-foreground">
          <AppSpinner className="size-4 shrink-0 text-muted-foreground" />
          <span
            className={cn(
              turn.status !== "stopping" &&
                "pamu-shimmer-text pamu-shimmer-text-foreground",
            )}
          >
            {activeHint}
          </span>
          {turn.status !== "stopping" && turn.startedAt && (
            <LiveElapsedCounter startedAt={turn.startedAt} />
          )}
        </div>
      )}

      {turn.status === "failed" && failureDetail && (
        <TurnFailureCard
          detail={failureDetail}
          canRetry={canRetry}
          retryDisabled={retryDisabled}
          onRetry={() => onRetryTurn(turn.id, turn.prompt)}
          recovery={failureRecovery}
          turnTimestampMs={turn.completedAt ?? turn.startedAt}
          targetId={failureTarget}
          searchHighlight={resolveSearchTargetHighlight(
            matches,
            activeMatchIndex,
            failureTarget,
          )}
        />
      )}

      {turn.status === "interrupted" && (
        <div className="inline-flex w-fit items-center gap-1.5 rounded-lg border border-border-subtle bg-surface px-2.5 py-1 text-xs text-muted-foreground">
          <Ban className="size-3 shrink-0" />
          <span>{interruptedNotice}</span>
        </div>
      )}

      <AssistantPreviewCards
        markdown={settledAssistantMarkdown}
        changedPaths={checkpointFilePaths}
        enabled={!active && turn.kind === "standard"}
      />

      <TurnCheckpointCard
        threadId={threadId}
        turnId={turn.id}
        turnStatus={turn.status}
        checkpoint={turn.checkpoint}
        restoreContext={checkpointRestoreContext}
        onRequestRestore={
          onRequestCheckpointRestore
            ? () => onRequestCheckpointRestore(turn)
            : undefined
        }
      />

      {codeCommentCards.length > 0 && (
        <AssistantCodeCommentCards
          cards={codeCommentCards}
          onOpenComment={onOpenCodeComment}
        />
      )}

      <AssistantTurnFooterActions
        turn={turn}
        assistantMarkdown={assistantMarkdown}
        showCopy={showAssistantCopyAction}
        showFork={showTurnForkAction}
        forkContext={forkContext}
      />
    </div>
  );
});
