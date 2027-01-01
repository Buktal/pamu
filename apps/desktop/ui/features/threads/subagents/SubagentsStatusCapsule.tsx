/**
 * Composer-docked 32px active/settled subagents status capsule and 320px bounded popover list.
 * Shows stacked animated avatars + count while active and persists as a settled summary once finished,
 * opening the clicked subagent's read-only detail tab in the right side pane.
 */

import { MAX_CAPSULE_SUBAGENT_ENTRIES, type Turn } from "@pamu/contracts";
import type { TFunction } from "i18next";
import { AlertCircle, ChevronRight, CircleStop, Users } from "lucide-react";
import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { AgentAvatar } from "@/components/agent-avatar";
import { Button, Pressable } from "@/components/Button";
import { ScrollFadeViewport } from "@/components/motion";
import { AppPopoverContent } from "@/components/Overlays";
import { AppSpinner } from "@/components/Spinner";
import { useStatusCapsuleOpen } from "@/components/status-capsule";
import { Popover, PopoverTrigger } from "@/components/ui/popover";
import { startLiveElapsedTicker } from "@/features/threads/turn/liveElapsedTicker";
import { useLayoutStore } from "@/state";
import {
  isSubagentActiveStatus,
  resolveSubagentTabTitle,
  SUBAGENT_STATUS_LABEL_KEYS,
  type SubagentRowControls,
  SubagentStatusAvatar,
  type SubagentSummaryRowItem,
} from "./SubagentSummaryRow";

export { MAX_CAPSULE_SUBAGENT_ENTRIES };

// Splits elapsed duration seconds into structured i18n formatting components.
function resolveDurationParts(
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

// Formats an active or settled subagent elapsed duration using localized unit templates.
function formatSubagentDuration(
  t: TFunction,
  durationSeconds: number,
  isActive: boolean,
): string {
  const parts = resolveDurationParts(durationSeconds);
  switch (parts.unit) {
    case "seconds":
      return t(
        isActive
          ? "subagents.elapsedRunningSeconds"
          : "subagents.settledDurationSeconds",
        { seconds: parts.seconds },
      );
    case "minutes":
      return t(
        isActive
          ? "subagents.elapsedRunningMinutesSeconds"
          : "subagents.settledDurationMinutesSeconds",
        { minutes: parts.minutes, seconds: parts.seconds },
      );
    case "hours":
      return t(
        isActive
          ? "subagents.elapsedRunningHoursMinutes"
          : "subagents.settledDurationHoursMinutes",
        { hours: parts.hours, minutes: parts.minutes },
      );
  }
}

export interface SubagentCapsuleEntry {
  turnId: string;
  item: SubagentSummaryRowItem;
}

// Collects deduplicated active and settled subagents across loaded turns (active first, bounded to 32).
export function collectThreadSubagents(
  turns: readonly Turn[],
): SubagentCapsuleEntry[] {
  const latestBySubagentId = new Map<string, SubagentCapsuleEntry>();
  for (const turn of turns) {
    for (const item of turn.items) {
      if (item.kind === "subagent_summary") {
        latestBySubagentId.set(item.subagentId, { turnId: turn.id, item });
      }
    }
  }
  const all = Array.from(latestBySubagentId.values()).reverse();
  const active = all.filter((entry) =>
    isSubagentActiveStatus(entry.item.status),
  );
  const settled = all.filter(
    (entry) => !isSubagentActiveStatus(entry.item.status),
  );
  return [...active, ...settled].slice(0, MAX_CAPSULE_SUBAGENT_ENTRIES);
}

// Renders one active or settled subagent entry row inside the 320px capsule popover.
function SubagentCapsuleRow({
  entry,
  now,
  controls,
  onOpen,
}: {
  entry: SubagentCapsuleEntry;
  now: number;
  controls?: SubagentRowControls;
  onOpen: (entry: SubagentCapsuleEntry) => void;
}) {
  const { t } = useTranslation();
  const { item } = entry;
  const isActive = isSubagentActiveStatus(item.status);
  const cancelling =
    controls?.cancellingIds.has(item.nativeSubagentId) ?? false;
  const showStop = Boolean(
    isActive && controls?.canCancel && item.canCancel && controls?.onCancel,
  );
  const rowTitle = item.taskTitle?.trim() || item.name;
  const settledPreview = !isActive
    ? (item.error ??
      (item.summary && item.summary !== rowTitle ? item.summary : null))
    : null;
  const durationSeconds = isActive
    ? Math.max(0, Math.floor((now - item.startedAt) / 1000))
    : Math.max(
        1,
        Math.round(((item.endedAt ?? item.startedAt) - item.startedAt) / 1000),
      );
  const durationLabel = formatSubagentDuration(t, durationSeconds, isActive);

  return (
    <li
      data-testid="subagent-popover-row"
      data-subagent-id={item.subagentId}
      data-subagent-status={item.status}
      className="group relative flex min-w-0 cursor-pointer items-start gap-2 rounded-lg px-2 py-2 transition-colors hover:bg-hover"
    >
      <Pressable
        type="button"
        data-testid={`subagent-popover-open-${item.nativeSubagentId}`}
        onClick={() => onOpen(entry)}
        aria-label={t("subagents.openDetailAria", { name: item.name })}
        className="absolute inset-0 z-0 rounded-lg focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
      />
      <span className="pointer-events-none relative z-[1] flex h-5 w-4 shrink-0 items-center justify-center">
        <SubagentStatusAvatar
          name={item.role || item.name}
          status={item.status}
          showResultBadge={!isActive}
          motionPaused={!isActive}
          badgeStrokeColor="var(--popover)"
        />
      </span>
      <div className="pointer-events-none relative z-[1] flex min-w-0 flex-1 flex-col gap-1">
        <span className="line-clamp-2 text-base leading-snug text-foreground">
          {rowTitle}
        </span>
        {settledPreview && (
          <span className="line-clamp-2 text-sm leading-snug text-muted-foreground">
            {settledPreview}
          </span>
        )}
        <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1">
          <span className="text-sm tabular-nums text-subtle-foreground">
            {isActive
              ? durationLabel
              : `${t(SUBAGENT_STATUS_LABEL_KEYS[item.status])} ${durationLabel}`}
          </span>
          {showStop && (
            <Button
              type="button"
              variant="ghost"
              size="sm"
              data-testid={`subagent-popover-stop-${item.nativeSubagentId}`}
              aria-label={t("subagents.stopActionAria", { name: item.name })}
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
}

export interface SubagentsStatusCapsuleProps {
  threadId: string;
  entries: readonly SubagentCapsuleEntry[];
  controls?: SubagentRowControls;
  onOpenSubagent?: (entry: SubagentCapsuleEntry) => void;
}

// Renders the 32px active/settled subagents pill in the centered bottom dock capsule row alongside plan and Git pills.
export function SubagentsStatusCapsule({
  threadId,
  entries,
  controls,
  onOpenSubagent,
}: SubagentsStatusCapsuleProps) {
  const { t } = useTranslation();
  const [open, setOpen] = useStatusCapsuleOpen("subagents-status");
  const [now, setNow] = useState(() => Date.now());

  const activeEntries = entries.filter((entry) =>
    isSubagentActiveStatus(entry.item.status),
  );
  const settledEntries = entries.filter(
    (entry) => !isSubagentActiveStatus(entry.item.status),
  );
  const hasActive = activeEntries.length > 0;
  const failedCount = entries.filter(
    (entry) => entry.item.status === "failed",
  ).length;

  useEffect(() => {
    if (!open || !hasActive) return;
    return startLiveElapsedTicker(0, () => setNow(Date.now()));
  }, [hasActive, open]);

  if (entries.length === 0) {
    return null;
  }

  const avatarPreview = (hasActive ? activeEntries : settledEntries).slice(
    0,
    3,
  );

  const handleOpen = (entry: SubagentCapsuleEntry) => {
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
            data-testid="subagents-status-capsule"
            data-capsule-state={hasActive ? "active" : "settled"}
            aria-label={
              hasActive
                ? t("subagents.activeCapsuleAria", {
                    count: activeEntries.length,
                  })
                : t("subagents.settledCapsuleAria", {
                    count: settledEntries.length,
                  })
            }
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
                showResultBadge={
                  !hasActive && entry.item.status === "completed"
                }
                motionPaused={!hasActive}
                badgeStrokeColor="var(--input)"
                className="size-4"
              />
            </span>
          ))}
        </span>
        <span className="inline-flex items-center whitespace-nowrap text-base text-foreground tabular-nums">
          <span>
            {hasActive
              ? t("subagents.activeCapsuleShortLabel")
              : t("subagents.settledCapsuleShortLabel")}
          </span>
          <span className="ml-1 text-sm text-subtle-foreground">
            {hasActive ? activeEntries.length : settledEntries.length}
          </span>
          {failedCount > 0 && (
            <>
              <span className="mx-1 text-subtle-foreground" aria-hidden="true">
                ·
              </span>
              <AlertCircle
                className="mr-0.5 size-3.5 text-destructive-surface-foreground"
                aria-hidden="true"
              />
              <span className="text-sm text-subtle-foreground">
                {failedCount}
              </span>
            </>
          )}
        </span>
      </PopoverTrigger>

      <AppPopoverContent
        side="top"
        align="center"
        sideOffset={8}
        data-testid="subagents-status-popover"
        className="flex max-h-[60dvh] w-80 max-w-[calc(100vw-1.5rem)] flex-col gap-0 overflow-hidden rounded-xl p-2 shadow-md"
      >
        <div className="flex items-center gap-1.5 px-2 pt-0.5 pb-1.5 text-xs font-medium text-muted-foreground">
          <Users className="size-3.5 shrink-0" />
          <span>
            {hasActive
              ? t("subagents.activeCapsuleShortLabel")
              : t("subagents.settledCapsuleShortLabel")}
          </span>
        </div>
        <ScrollFadeViewport className="min-h-0 flex-1">
          {activeEntries.length > 0 && (
            <ul className="m-0 flex list-none flex-col gap-0 p-0">
              {activeEntries.map((entry) => (
                <SubagentCapsuleRow
                  key={entry.item.id}
                  entry={entry}
                  now={now}
                  controls={controls}
                  onOpen={handleOpen}
                />
              ))}
            </ul>
          )}
          {activeEntries.length > 0 && settledEntries.length > 0 && (
            <div className="my-1 border-t border-border-subtle" />
          )}
          {settledEntries.length > 0 && (
            <ul className="m-0 flex list-none flex-col gap-0 p-0">
              {settledEntries.map((entry) => (
                <SubagentCapsuleRow
                  key={entry.item.id}
                  entry={entry}
                  now={now}
                  controls={controls}
                  onOpen={handleOpen}
                />
              ))}
            </ul>
          )}
        </ScrollFadeViewport>
        <div className="mt-1 shrink-0 border-t border-border-subtle pt-1">
          <Pressable
            type="button"
            data-testid="subagent-popover-open-directory"
            onClick={() => {
              setOpen(false);
              useLayoutStore.getState().openSubagentDirectoryTab(threadId);
            }}
            className="flex h-8 w-full cursor-pointer items-center gap-2 rounded-lg px-2 text-left text-base text-foreground transition-colors hover:bg-hover focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
          >
            <AgentAvatar
              color="slate"
              motionPaused
              className="size-4 shrink-0"
            />
            <span className="min-w-0 flex-1 truncate">
              {t("subagents.directoryTitle")}
            </span>
            <span className="shrink-0 text-sm tabular-nums text-subtle-foreground">
              {entries.length}
            </span>
            <ChevronRight className="size-4 shrink-0 text-subtle-foreground" />
          </Pressable>
        </div>
      </AppPopoverContent>
    </Popover>
  );
}
