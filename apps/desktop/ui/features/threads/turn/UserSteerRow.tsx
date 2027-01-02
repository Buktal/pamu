/**
 * Inline chronological bubble rendered when the user injects mid-turn guidance (`UserSteer`)
 * into an active turn, with distinct visual feedback for pending, accepted, and rejected states.
 */

import { cn } from "cn";
import { AlertCircle, CornerUpRight } from "lucide-react";
import { useTranslation } from "react-i18next";
import { WorkspaceReferenceChip } from "@/components/markdown";
import { AppSpinner } from "@/components/Spinner";
import { TurnAttachmentsList } from "@/features/threads/composer";
import { SentSelectionQuotesList } from "@/features/threads/selection-quotes";
import {
  splitTextByMatches,
  type TimelineSearchMatch,
} from "@/features/threads/timeline/timelineModel";
import { parsePromptSelectionQuotes } from "@/lib/selection-quotes";
import type { UserSteerTurnItem } from "./turnWorkModel";

// Renders a mid-turn user steer bubble inline at the exact chronological point where guidance was injected.
export function UserSteerRow({
  threadId,
  item,
  matches,
  activeMatchIndex = -1,
}: {
  threadId: string;
  item: UserSteerTurnItem;
  matches?: readonly TimelineSearchMatch[];
  activeMatchIndex?: number;
}) {
  const { t } = useTranslation();
  const parsed = parsePromptSelectionQuotes(item.prompt);
  const isRejected = item.status === "rejected";
  const statusLabel =
    item.status === "accepted"
      ? t("thread.steerStatusAccepted")
      : isRejected
        ? item.reason
          ? `${t("thread.steerStatusRejected")}: ${item.reason}`
          : t("thread.steerStatusRejected")
        : t("thread.steerStatusPending");

  return (
    <div
      data-testid="user-steer-row"
      data-steer-status={item.status}
      data-search-target-id={item.id}
      className="my-1 flex flex-col items-end gap-1"
    >
      <div
        className={cn(
          "flex max-w-full flex-col gap-1.5 rounded-xl rounded-tr-xs border bg-message-user px-3.5 py-2 text-base whitespace-pre-wrap wrap-break-word text-foreground @[624px]/conversation:max-w-lg",
          isRejected ? "border-destructive/30 opacity-85" : "border-border",
        )}
      >
        {item.attachments.length > 0 && (
          <TurnAttachmentsList
            threadId={threadId}
            attachments={item.attachments}
          />
        )}
        {item.references.length > 0 && (
          <div className="flex flex-wrap gap-1.5">
            {item.references.map((ref) => (
              <WorkspaceReferenceChip
                key={`${ref.kind}:${ref.relativePath}`}
                reference={ref}
              >
                {ref.label}
              </WorkspaceReferenceChip>
            ))}
          </div>
        )}
        {parsed.quotes.length > 0 && (
          <SentSelectionQuotesList quotes={parsed.quotes} />
        )}
        {parsed.visiblePrompt.length > 0 && (
          <div data-conversation-selectable="user">
            {matches && matches.length > 0
              ? splitTextByMatches(
                  parsed.visiblePrompt,
                  matches,
                  activeMatchIndex,
                ).map((segment) =>
                  segment.highlighted ? (
                    <mark
                      key={`m-${segment.start}`}
                      className={cn(
                        "rounded-sm px-0.5",
                        segment.active
                          ? "bg-find-highlight-active font-medium text-find-highlight-active-foreground"
                          : "bg-find-highlight text-foreground",
                      )}
                    >
                      {segment.text}
                    </mark>
                  ) : (
                    <span key={`t-${segment.start}`}>{segment.text}</span>
                  ),
                )
              : parsed.visiblePrompt}
          </div>
        )}
      </div>
      <div
        className={cn(
          "inline-flex max-w-full items-start gap-1 text-xs @[624px]/conversation:max-w-lg",
          isRejected
            ? "text-destructive-surface-foreground"
            : "text-subtle-foreground",
        )}
      >
        {item.status === "pending" ? (
          <AppSpinner className="mt-0.5 size-3 shrink-0" />
        ) : isRejected ? (
          <AlertCircle className="mt-0.5 size-3 shrink-0" />
        ) : (
          <CornerUpRight className="mt-0.5 size-3 shrink-0" />
        )}
        <span className="min-w-0 wrap-break-word">{statusLabel}</span>
      </div>
    </div>
  );
}
