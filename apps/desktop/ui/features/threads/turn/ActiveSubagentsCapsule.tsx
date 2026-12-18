/**
 * Composer-docked 32px active subagents status capsule and 320px bounded popover list.
 * Shows stacked avatars + active count, opens the clicked subagent's read-only detail tab in the side pane,
 * and exposes non-nested, duplicate-click-guarded Stop buttons only when the provider supports cancellation.
 */

import type { Turn } from "@pamu/contracts";
import { ChevronRight, Square } from "lucide-react";
import { useState } from "react";
import { useTranslation } from "react-i18next";
import { Button, Pressable } from "@/components/Button";
import { AppPopoverContent } from "@/components/Overlays";
import { Popover, PopoverTrigger } from "@/components/ui/popover";
import { Spinner } from "@/components/ui/spinner";
import { useLayoutStore } from "@/state";
import {
  isSubagentActiveStatus,
  resolveSubagentTabTitle,
  SUBAGENT_STATUS_LABEL_KEYS,
  type SubagentRowControls,
  SubagentStatusAvatar,
  type SubagentSummaryRowItem,
} from "./SubagentSummaryRow";

export interface ActiveSubagentEntry {
  turnId: string;
  item: SubagentSummaryRowItem;
}

// Collects all currently active (pending/running/waiting) subagent items across loaded thread turns.
export function collectActiveSubagents(
  turns: readonly Turn[],
): ActiveSubagentEntry[] {
  const active: ActiveSubagentEntry[] = [];
  for (const turn of turns) {
    for (const item of turn.items) {
      if (
        item.kind === "subagent_summary" &&
        isSubagentActiveStatus(item.status)
      ) {
        active.push({ turnId: turn.id, item });
      }
    }
  }
  return active;
}

export interface ActiveSubagentsCapsuleProps {
  threadId: string;
  entries: readonly ActiveSubagentEntry[];
  controls?: SubagentRowControls;
  onOpenSubagent?: (entry: ActiveSubagentEntry) => void;
}

// Renders the 32px active subagents pill in the centered bottom dock capsule row alongside plan and Git pills.
export function ActiveSubagentsCapsule({
  threadId,
  entries,
  controls,
  onOpenSubagent,
}: ActiveSubagentsCapsuleProps) {
  const { t } = useTranslation();
  const [open, setOpen] = useState(false);

  if (entries.length === 0) {
    return null;
  }

  const avatarPreview = entries.slice(0, 3);

  const handleOpen = (entry: ActiveSubagentEntry) => {
    setOpen(false);
    if (onOpenSubagent) {
      onOpenSubagent(entry);
      return;
    }
    useLayoutStore.getState().openSubagentTab({
      threadId,
      turnId: entry.turnId,
      itemId: entry.item.id,
      subagentId: entry.item.subagentId,
      nativeSubagentId: entry.item.nativeSubagentId,
      title: resolveSubagentTabTitle(entry.item),
    });
  };

  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger
        render={
          <Pressable
            type="button"
            data-testid="active-subagents-capsule"
            aria-label={t("subagents.activeCapsuleAria", {
              count: entries.length,
            })}
            className="inline-flex h-8 cursor-pointer items-center gap-2 rounded-full border-[0.5px] border-border bg-input/90 px-3 text-sm text-foreground backdrop-blur-md transition-colors hover:border-border-hover hover:bg-surface-hover focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
          />
        }
      >
        <span className="flex items-center -space-x-1.5">
          {avatarPreview.map((entry) => (
            <SubagentStatusAvatar
              key={entry.item.id}
              status={entry.item.status}
              className="size-4.5 ring-1 ring-background"
            />
          ))}
        </span>
        <span className="font-medium">
          {t("subagents.activeCapsuleLabel", { count: entries.length })}
        </span>
      </PopoverTrigger>

      <AppPopoverContent
        side="top"
        align="center"
        sideOffset={8}
        data-testid="active-subagents-popover"
        className="w-80 max-w-[calc(100vw-2rem)] gap-1.5 p-2 shadow-composer-soft"
      >
        <div className="flex items-center justify-between gap-2 px-1.5 pb-1">
          <span className="text-sm font-medium text-foreground">
            {t("subagents.activePopoverTitle")}
          </span>
          <span className="font-mono text-xs text-muted-foreground tabular-nums">
            {entries.length}
          </span>
        </div>

        <ul className="m-0 flex max-h-64 list-none flex-col gap-1 overflow-y-auto p-0">
          {entries.map((entry) => {
            const { item } = entry;
            const cancelling =
              controls?.cancellingIds.has(item.nativeSubagentId) ?? false;
            const showStop = Boolean(
              controls?.canCancel && item.canCancel && controls?.onCancel,
            );
            const statusLabel = t(SUBAGENT_STATUS_LABEL_KEYS[item.status]);
            return (
              <li
                key={item.id}
                data-testid="active-subagent-popover-row"
                data-subagent-id={item.subagentId}
                className="flex min-w-0 items-center gap-1 rounded-lg px-1 py-0.5 hover:bg-surface-hover"
              >
                <Pressable
                  type="button"
                  data-testid={`active-subagent-open-${item.nativeSubagentId}`}
                  onClick={() => handleOpen(entry)}
                  aria-label={t("subagents.openDetailAria", {
                    name: item.name,
                  })}
                  className="flex min-w-0 flex-1 cursor-pointer items-center gap-2 rounded-md px-1 py-1 text-left focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                >
                  <SubagentStatusAvatar status={item.status} />
                  <div className="flex min-w-0 flex-1 flex-col">
                    <div className="flex min-w-0 items-center gap-1.5">
                      <span className="truncate text-sm font-medium text-foreground">
                        {item.name}
                      </span>
                      <span className="shrink-0 text-xs text-subtle-foreground">
                        {statusLabel}
                      </span>
                    </div>
                    {(item.summary ?? item.taskTitle) && (
                      <span className="truncate text-xs text-muted-foreground pamu-shimmer-text">
                        {item.summary ?? item.taskTitle}
                      </span>
                    )}
                  </div>
                  <ChevronRight className="size-3.5 shrink-0 text-subtle-foreground" />
                </Pressable>

                {showStop && (
                  <Button
                    type="button"
                    variant="outline"
                    size="icon-xs"
                    data-testid={`active-subagent-stop-${item.nativeSubagentId}`}
                    aria-label={t("subagents.stopActionAria", {
                      name: item.name,
                    })}
                    title={t("subagents.stopActionAria", { name: item.name })}
                    disabled={cancelling}
                    onClick={(event) => {
                      event.stopPropagation();
                      if (!cancelling) {
                        controls?.onCancel(item.nativeSubagentId);
                      }
                    }}
                    className="size-6 shrink-0 text-muted-foreground hover:text-destructive"
                  >
                    {cancelling ? (
                      <Spinner className="size-3" />
                    ) : (
                      <Square className="size-2.5 fill-current" />
                    )}
                  </Button>
                )}
              </li>
            );
          })}
        </ul>
      </AppPopoverContent>
    </Popover>
  );
}
