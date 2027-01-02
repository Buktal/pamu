/**
 * Compact copy-to-clipboard button and assistant-turn footer action row (copy Markdown,
 * regenerate latest settled reply, fork at turn, and quiet completion timestamp).
 */

import type { Turn } from "@pamu/contracts";
import { cn } from "cn";
import { Check, Copy, RotateCcw } from "lucide-react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/Button";
import {
  AppTooltipContent,
  Tooltip,
  TooltipTrigger,
} from "@/components/Overlays";
import {
  ForkDestinationMenu,
  type ThreadForkContext,
} from "@/features/threads/fork";
import { isSyntheticForkNoticeTurn } from "@/features/threads/timeline/timelineModel";
import { useCopyFeedback } from "@/lib/clipboard";
import { formatTurnTimestampLabel } from "@/lib/format";

// Compact icon-only copy-to-clipboard action button with tooltip and transient Check feedback.
export function CopyMarkdownActionButton({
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

// Renders completed/interrupted assistant footer icon actions (copy, regenerate, fork) beside completion timestamp.
export function AssistantTurnFooterActions({
  turn,
  assistantMarkdown,
  showCopy,
  showRegenerate = false,
  regenerateDisabled = false,
  onRegenerate,
  showFork,
  forkContext,
}: {
  turn: Turn;
  assistantMarkdown: string;
  showCopy: boolean;
  showRegenerate?: boolean;
  regenerateDisabled?: boolean;
  onRegenerate?: () => void;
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
    !(showRegenerate && onRegenerate) &&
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
        isForkingThisTurn || turn.status === "interrupted"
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
      {showRegenerate && onRegenerate && (
        <Tooltip>
          <TooltipTrigger
            render={
              <Button
                type="button"
                variant="ghost"
                size="icon-sm"
                data-testid="regenerate-assistant-turn-button"
                aria-label={t("thread.regenerateReplyAction")}
                disabled={regenerateDisabled}
                onClick={onRegenerate}
                className="text-muted-foreground hover:text-foreground"
              />
            }
          >
            <RotateCcw className="size-3.5" />
          </TooltipTrigger>
          <AppTooltipContent side="bottom">
            <span className="text-sm">{t("thread.regenerateReplyAction")}</span>
          </AppTooltipContent>
        </Tooltip>
      )}
      {showFork && turnForkAvailability && forkContext && (
        <ForkDestinationMenu
          turnId={turn.id}
          isGitRepo={forkContext.isGitRepo}
          hasUncommittedChanges={forkContext.hasUncommittedChanges}
          availability={turnForkAvailability}
          isForking={isForkingThisTurn}
          onSelectTarget={(target, options) =>
            forkContext.onForkAtTurn(turn.id, target, options)
          }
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
