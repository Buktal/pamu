/**
 * Surface 2: stacked-avatar active subagent pill rendered alongside the changes
 * and execution-plan pills above the thread composer.
 * Expands a compact popover listing active/recent subagents, live elapsed durations, optional
 * individual Stop buttons, and click-to-inspect navigation into the right side pane.
 */

import type { ThreadSubagentSummary } from "@pamu/contracts";
import { Bot, Square } from "lucide-react";
import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/Button";
import { AppPopoverContent } from "@/components/Overlays";
import { Popover, PopoverTrigger } from "@/components/ui/popover";
import { cn } from "@/lib/utils";
import { SubagentStatusAvatar } from "./SubagentSummaryRow";
import {
  isSubagentActiveStatus,
  subagentCacheKey,
  useSubagentStore,
} from "./subagentStore";

export interface SubagentActivityCapsuleProps {
  threadId: string;
  subagents: readonly ThreadSubagentSummary[];
}

// Formats elapsed wall-clock duration for a running or settled subagent into concise localized prose.
export function formatSubagentElapsed(
  startedAt: number,
  endedAt: number | null,
  nowMs: number,
  t: (
    key: "subagents.elapsedSeconds" | "subagents.elapsedMinutes",
    vars: Record<string, number>,
  ) => string,
): string {
  const end = endedAt ?? nowMs;
  const totalSeconds = Math.max(0, Math.floor((end - startedAt) / 1000));
  if (totalSeconds < 60) {
    return t("subagents.elapsedSeconds", { seconds: totalSeconds });
  }
  const minutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds % 60;
  return t("subagents.elapsedMinutes", { minutes, seconds });
}

// Renders the stacked-avatar Subagent pill above the thread composer and its expandable list popover.
export function SubagentActivityCapsule({
  threadId,
  subagents,
}: SubagentActivityCapsuleProps) {
  const { t } = useTranslation();
  const openSubagent = useSubagentStore((state) => state.openSubagent);
  const cancelSubagent = useSubagentStore((state) => state.cancelSubagent);
  const cancellingByKey = useSubagentStore((state) => state.cancellingByKey);
  const [open, setOpen] = useState(false);
  const [nowMs, setNowMs] = useState(() => Date.now());

  const activeSubagents = subagents.filter((s) =>
    isSubagentActiveStatus(s.status),
  );
  const hasActive = activeSubagents.length > 0;

  // Ticks elapsed timers once per second only while the popover is open and at least one subagent is active.
  useEffect(() => {
    if (!open || !hasActive) return;
    setNowMs(Date.now());
    const timer = window.setInterval(() => setNowMs(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, [hasActive, open]);

  if (subagents.length === 0) return null;

  const badgeSubagents = (hasActive ? activeSubagents : subagents).slice(0, 3);
  const label = hasActive
    ? t("subagents.activeCapsule", { count: activeSubagents.length })
    : t("subagents.recentCapsule", { count: subagents.length });

  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger
        render={
          <button
            type="button"
            data-testid="subagent-activity-capsule"
            className="inline-flex h-7 cursor-pointer items-center gap-1.5 rounded-full border border-border-subtle bg-surface px-2.5 text-ui-control text-foreground transition-colors hover:border-border-hover hover:bg-surface-hover focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
          />
        }
      >
        <span className="flex items-center -space-x-1">
          {badgeSubagents.map((subagent) => (
            <span
              key={subagent.id}
              className={cn(
                "inline-flex size-4 items-center justify-center rounded-full border border-background bg-info text-primary-foreground",
                !isSubagentActiveStatus(subagent.status) &&
                  "bg-muted text-muted-foreground",
              )}
            >
              <Bot className="size-3" />
            </span>
          ))}
        </span>
        <span className="font-medium tabular-nums">{label}</span>
      </PopoverTrigger>

      <AppPopoverContent
        side="top"
        align="center"
        sideOffset={8}
        className="w-80 p-1.5"
      >
        <div
          data-testid="subagent-activity-popover"
          className="flex max-h-72 flex-col gap-1 overflow-y-auto"
        >
          {subagents.map((subagent) => {
            const active = isSubagentActiveStatus(subagent.status);
            const key = subagentCacheKey(threadId, subagent.id);
            const cancelling = Boolean(cancellingByKey[key]);
            const displayTitle = subagent.taskTitle || subagent.name;
            const elapsed = formatSubagentElapsed(
              subagent.startedAt,
              subagent.endedAt,
              nowMs,
              (k, vars) => t(k, vars),
            );
            return (
              <div
                key={subagent.id}
                data-testid="subagent-popover-row"
                data-subagent-id={subagent.id}
                className="flex items-center gap-2 rounded-lg px-2 py-1.5 transition-colors hover:bg-surface-hover"
              >
                <button
                  type="button"
                  onClick={() => {
                    if (subagent.hasDetailedStream) {
                      openSubagent(threadId, subagent.id);
                      setOpen(false);
                    }
                  }}
                  className={cn(
                    "flex min-w-0 flex-1 items-start gap-2 text-left focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring rounded-md",
                    subagent.hasDetailedStream && "cursor-pointer",
                  )}
                >
                  <SubagentStatusAvatar
                    status={subagent.status}
                    className="mt-0.5"
                  />
                  <div className="flex min-w-0 flex-1 flex-col">
                    <span className="truncate text-ui-control font-medium text-foreground">
                      {displayTitle}
                    </span>
                    <span className="truncate text-ui-xs text-muted-foreground tabular-nums">
                      {active
                        ? subagent.currentStepSummary
                          ? `${elapsed} · ${subagent.currentStepSummary}`
                          : elapsed
                        : subagent.currentStepSummary || elapsed}
                    </span>
                  </div>
                </button>

                {active && subagent.canCancel && (
                  <Button
                    type="button"
                    size="xs"
                    variant="ghost"
                    data-testid="subagent-stop-button"
                    disabled={cancelling}
                    onClick={() => void cancelSubagent(threadId, subagent.id)}
                    className="shrink-0 gap-1 text-muted-foreground hover:text-destructive"
                  >
                    <Square className="size-3" />
                    <span>
                      {cancelling
                        ? t("subagents.stoppingAction")
                        : t("subagents.stopAction")}
                    </span>
                  </Button>
                )}
              </div>
            );
          })}
        </div>
      </AppPopoverContent>
    </Popover>
  );
}
