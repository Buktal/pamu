/**
 * Composer-docked 32px active subagents status capsule and 320px bounded popover list.
 * Shows stacked avatars + active count, opens the clicked subagent's read-only detail tab in the side pane,
 * and exposes non-nested, duplicate-click-guarded Stop buttons only when the provider supports cancellation.
 */

import type { Turn } from "@pamu/contracts";
import { CircleStop } from "lucide-react";
import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { Button, Pressable } from "@/components/Button";
import { AppPopoverContent } from "@/components/Overlays";
import { AppSpinner } from "@/components/Spinner";
import { useStatusCapsuleOpen } from "@/components/status-capsule";
import { Popover, PopoverTrigger } from "@/components/ui/popover";
import { useLayoutStore } from "@/state";
import {
  isSubagentActiveStatus,
  resolveSubagentTabTitle,
  type SubagentRowControls,
  SubagentStatusAvatar,
  type SubagentSummaryRowItem,
} from "./SubagentSummaryRow";

// Splits elapsed running seconds into structured i18n formatting components.
function resolveElapsedRunningParts(
  elapsedSeconds: number,
):
  | { unit: "seconds"; seconds: number }
  | { unit: "minutes"; minutes: number; seconds: number }
  | { unit: "hours"; hours: number; minutes: number } {
  const safeSeconds = Math.max(0, Math.floor(elapsedSeconds));
  if (safeSeconds < 60) {
    return { unit: "seconds", seconds: safeSeconds };
  }
  const totalMinutes = Math.floor(safeSeconds / 60);
  if (totalMinutes < 60) {
    return {
      unit: "minutes",
      minutes: totalMinutes,
      seconds: safeSeconds % 60,
    };
  }
  return {
    unit: "hours",
    hours: Math.floor(totalMinutes / 60),
    minutes: totalMinutes % 60,
  };
}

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
  const [open, setOpen] = useStatusCapsuleOpen("active-subagents");
  const [now, setNow] = useState(() => Date.now());

  useEffect(() => {
    if (!open || entries.length === 0) return;
    setNow(Date.now());
    const interval = window.setInterval(() => {
      setNow(Date.now());
    }, 1000);
    return () => window.clearInterval(interval);
  }, [entries.length, open]);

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
            className="inline-flex h-8 cursor-pointer items-center gap-1.5 rounded-full border-[0.5px] border-input-border bg-input bg-clip-border pr-2.5 pl-2 text-base text-foreground shadow-composer-soft transition-colors hover:border-border-hover hover:bg-surface-hover focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
          />
        }
      >
        <span className="flex items-center -space-x-1.5">
          {avatarPreview.map((entry, index) => (
            <span
              key={entry.item.id}
              className="relative size-4 shrink-0"
              style={{ zIndex: index + 1 }}
            >
              <SubagentStatusAvatar
                name={entry.item.role || entry.item.name}
                status={entry.item.status}
                showResultBadge={false}
                ringClassName="ring-input"
                className="size-4 ring-1 ring-input"
              />
            </span>
          ))}
        </span>
        <span className="whitespace-nowrap text-base text-foreground tabular-nums">
          <span>{t("subagents.activeCapsuleShortLabel")}</span>{" "}
          <span className="text-sm text-subtle-foreground">
            {entries.length}
          </span>
        </span>
      </PopoverTrigger>

      <AppPopoverContent
        side="top"
        align="center"
        sideOffset={8}
        data-testid="active-subagents-popover"
        className="max-h-[60dvh] w-80 max-w-[calc(100vw-1.5rem)] gap-0 overflow-y-auto rounded-xl p-2 shadow-lg [scrollbar-gutter:stable]"
      >
        <ul className="m-0 flex list-none flex-col gap-0 p-0">
          {entries.map((entry) => {
            const { item } = entry;
            const cancelling =
              controls?.cancellingIds.has(item.nativeSubagentId) ?? false;
            const showStop = Boolean(
              controls?.canCancel && item.canCancel && controls?.onCancel,
            );
            const elapsedSeconds = Math.max(
              0,
              Math.floor((now - item.startedAt) / 1000),
            );
            const elapsedParts = resolveElapsedRunningParts(elapsedSeconds);
            const elapsedLabel =
              elapsedParts.unit === "seconds"
                ? t("subagents.elapsedRunningSeconds", {
                    seconds: elapsedParts.seconds,
                  })
                : elapsedParts.unit === "minutes"
                  ? t("subagents.elapsedRunningMinutesSeconds", {
                      minutes: elapsedParts.minutes,
                      seconds: elapsedParts.seconds,
                    })
                  : t("subagents.elapsedRunningHoursMinutes", {
                      hours: elapsedParts.hours,
                      minutes: elapsedParts.minutes,
                    });
            const rowTitle = item.taskTitle?.trim() || item.name;
            return (
              <li
                key={item.id}
                data-testid="active-subagent-popover-row"
                data-subagent-id={item.subagentId}
                className="group relative flex min-w-0 cursor-pointer items-start gap-2 rounded-lg px-2 py-2 transition-colors hover:bg-hover"
              >
                <Pressable
                  type="button"
                  data-testid={`active-subagent-open-${item.nativeSubagentId}`}
                  onClick={() => handleOpen(entry)}
                  aria-label={t("subagents.openDetailAria", {
                    name: item.name,
                  })}
                  className="absolute inset-0 z-0 rounded-lg focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
                />
                <span className="pointer-events-none relative z-[1] flex h-5 w-4 shrink-0 items-center justify-center">
                  <SubagentStatusAvatar
                    name={item.role || item.name}
                    status={item.status}
                    showResultBadge={false}
                  />
                </span>
                <div className="pointer-events-none relative z-[1] flex min-w-0 flex-1 flex-col gap-1.5">
                  <span className="line-clamp-2 text-base leading-snug text-foreground">
                    {rowTitle}
                  </span>
                  <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1">
                    <span className="text-sm tabular-nums text-subtle-foreground">
                      {elapsedLabel}
                    </span>
                    {showStop && (
                      <Button
                        type="button"
                        variant="ghost"
                        size="sm"
                        data-testid={`active-subagent-stop-${item.nativeSubagentId}`}
                        aria-label={t("subagents.stopActionAria", {
                          name: item.name,
                        })}
                        disabled={cancelling}
                        onClick={(event) => {
                          event.stopPropagation();
                          if (!cancelling) {
                            controls?.onCancel(item.nativeSubagentId);
                          }
                        }}
                        className="pointer-events-auto relative z-[2] ml-auto h-6 shrink-0 gap-1 px-1.5 text-base text-foreground hover:text-destructive-surface-foreground"
                      >
                        {cancelling ? (
                          <AppSpinner className="size-3" />
                        ) : (
                          <CircleStop className="size-3.5" />
                        )}
                        <span>{t("subagents.stopAction")}</span>
                      </Button>
                    )}
                  </div>
                </div>
              </li>
            );
          })}
        </ul>
      </AppPopoverContent>
    </Popover>
  );
}
