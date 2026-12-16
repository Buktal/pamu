/**
 * Centered horizontal divider rendered at the end of copied read-only history
 * inside a forked child thread. Displays source thread provenance, optional turn ordinal,
 * the workspace-files-unchanged boundary hint, and a direct click-to-jump parent thread link.
 */

import type { TurnItem } from "@pamu/contracts";
import { ArrowUpRight, GitFork } from "lucide-react";
import { useTranslation } from "react-i18next";
import { Pressable } from "@/components/Button";
import { useThreadNavigationStore } from "@/state";

export type ForkNoticeTurnItem = Extract<TurnItem, { kind: "fork_notice" }>;

export interface ForkNoticeDividerProps {
  item: ForkNoticeTurnItem;
  onJumpToParent?: (
    sourceThreadId: string,
    sourceTurnId: string | null,
  ) => void;
}

// Renders the centered hairline ForkNotice divider with parent provenance, file boundary hint, and jump button.
export function ForkNoticeDivider({
  item,
  onJumpToParent,
}: ForkNoticeDividerProps) {
  const { t } = useTranslation();
  const sourceTitle = item.sourceThreadTitle?.trim() || t("thread.untitled");
  const provenanceLabel =
    item.sourceTurnOrdinal !== null
      ? t("thread.forkNoticeFromTurn", {
          title: sourceTitle,
          ordinal: item.sourceTurnOrdinal,
        })
      : t("thread.forkNoticeFromThread", {
          title: sourceTitle,
        });

  // Navigates back to the parent source thread (anchoring on the fork source turn when present).
  const handleJump = () => {
    if (onJumpToParent) {
      onJumpToParent(item.sourceThreadId, item.sourceTurnId);
      return;
    }
    useThreadNavigationStore.getState().openThreadAtTurn({
      threadId: item.sourceThreadId,
      turnId: item.sourceTurnId,
    });
  };

  return (
    <div
      data-testid="fork-notice-divider"
      data-source-thread-id={item.sourceThreadId}
      data-source-turn-id={item.sourceTurnId ?? ""}
      className="my-2 flex w-full flex-col items-center gap-1"
    >
      <div className="flex w-full items-center gap-3">
        <div className="h-px flex-1 bg-border" />
        <div className="flex max-w-full min-w-0 items-center gap-2 text-xs text-muted-foreground">
          <div className="inline-flex min-w-0 items-center gap-1.5 px-1 py-0.5">
            <GitFork className="size-3 shrink-0 text-subtle-foreground" />
            <span className="truncate">{provenanceLabel}</span>
          </div>
          <Pressable
            type="button"
            data-testid="fork-notice-jump-parent"
            onClick={handleJump}
            className="inline-flex shrink-0 cursor-pointer items-center gap-1 rounded-md border border-border-subtle bg-surface px-2 py-0.5 text-xs text-muted-foreground transition-colors hover:bg-surface-hover hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
          >
            <span>{t("thread.forkNoticeJumpToParent")}</span>
            <ArrowUpRight className="size-3 shrink-0" />
          </Pressable>
        </div>
        <div className="h-px flex-1 bg-border" />
      </div>

      <p
        data-testid="fork-notice-files-hint"
        className="text-center text-xs text-subtle-foreground"
      >
        {t("thread.forkNoticeFilesUnchanged")}
      </p>
    </div>
  );
}
