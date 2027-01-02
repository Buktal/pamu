/**
 * Run history table card for a single scheduled task, displaying trigger timestamps,
 * sources, outcomes (with skip reason, gate exit code, or scrubbed error), usage metrics,
 * and one-click navigation back to the resulting chat thread.
 */

import type { ScheduledTaskRun } from "@pamu/contracts";
import { cn } from "cn";
import { ArrowUpRight } from "lucide-react";
import { useTranslation } from "react-i18next";
import { Button, Pressable } from "@/components/Button";
import { AppPopoverContent } from "@/components/Overlays";
import {
  SettingsCard,
  SettingsDashedEmptyState,
} from "@/components/SettingsLayout";
import { AppSpinner } from "@/components/Spinner";
import { Popover, PopoverTrigger } from "@/components/ui/popover";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";
import {
  formatRunMetrics,
  formatScheduleTimestamp,
  formatSkipReason,
} from "./schedulesModel";

export interface ScheduleRunHistoryCardProps {
  runs: readonly ScheduledTaskRun[];
  loading: boolean;
  workspaceId: string;
  onOpenThread: (threadId: string, workspaceId: string) => void;
}

// Resolves the semantic status dot color and localized label for one run row.
function resolveRunStatusPresentation(status: ScheduledTaskRun["status"]): {
  dotClass: string;
  labelKey:
    | "schedules.runStatusRunning"
    | "schedules.runStatusSucceeded"
    | "schedules.runStatusFailed"
    | "schedules.runStatusSkipped"
    | "schedules.runStatusInterrupted";
} {
  switch (status) {
    case "running":
      return {
        dotClass: "bg-info",
        labelKey: "schedules.runStatusRunning",
      };
    case "succeeded":
      return {
        dotClass: "bg-success",
        labelKey: "schedules.runStatusSucceeded",
      };
    case "failed":
      return {
        dotClass: "bg-destructive",
        labelKey: "schedules.runStatusFailed",
      };
    case "skipped":
      return {
        dotClass: "bg-warning",
        labelKey: "schedules.runStatusSkipped",
      };
    case "interrupted":
      return {
        dotClass: "bg-muted-foreground/50",
        labelKey: "schedules.runStatusInterrupted",
      };
  }
}

// Renders the execution history table or empty/loading state for a scheduled task.
export function ScheduleRunHistoryCard({
  runs,
  loading,
  workspaceId,
  onOpenThread,
}: ScheduleRunHistoryCardProps) {
  const { t, i18n } = useTranslation();

  if (loading) {
    return (
      <SettingsCard
        divided={false}
        className="items-center justify-center py-12"
      >
        <AppSpinner className="size-4 text-muted-foreground" />
      </SettingsCard>
    );
  }

  if (runs.length === 0) {
    return (
      <SettingsDashedEmptyState
        testId="schedules-history-empty"
        title={t("schedules.historyEmptyTitle")}
        description={t("schedules.historyEmptyDescription")}
      />
    );
  }

  return (
    <SettingsCard testId="schedules-history-card" divided={false}>
      <div className="w-full overflow-x-auto">
        <Table className="text-sm">
          <TableHeader>
            <TableRow className="border-b border-border bg-surface text-xs font-medium text-muted-foreground hover:bg-surface">
              <TableHead className="px-3 py-2.5 font-medium text-muted-foreground first:pl-4">
                {t("schedules.historyColTime")}
              </TableHead>
              <TableHead className="px-3 py-2.5 font-medium text-muted-foreground">
                {t("schedules.historyColTrigger")}
              </TableHead>
              <TableHead className="px-3 py-2.5 font-medium text-muted-foreground">
                {t("schedules.historyColStatus")}
              </TableHead>
              <TableHead className="px-3 py-2.5 font-medium text-muted-foreground">
                {t("schedules.historyColMetrics")}
              </TableHead>
              <TableHead className="px-3 py-2.5 text-right font-medium text-muted-foreground last:pr-4">
                {t("schedules.historyColAction")}
              </TableHead>
            </TableRow>
          </TableHeader>
          <TableBody className="divide-y divide-border">
            {runs.map((run) => {
              const presentation = resolveRunStatusPresentation(run.status);
              const detailParts: string[] = [];
              if (run.skipReason) {
                detailParts.push(formatSkipReason(run.skipReason, t));
              }
              if (run.gateExitCode !== null && run.gateExitCode !== 0) {
                detailParts.push(`exit ${run.gateExitCode}`);
              }
              if (run.errorMessage && !run.skipReason) {
                detailParts.push(run.errorMessage);
              }
              const detail = detailParts.join(" · ");
              const threadId = run.threadId;
              return (
                <TableRow
                  key={run.id}
                  data-testid="schedules-history-row"
                  data-run-status={run.status}
                  className="transition-colors hover:bg-hover/40"
                >
                  <TableCell className="px-3 py-3 whitespace-nowrap text-foreground tabular-nums first:pl-4">
                    {formatScheduleTimestamp(run.startedAt, i18n.language)}
                  </TableCell>
                  <TableCell className="px-3 py-3 whitespace-nowrap text-muted-foreground">
                    {run.triggerKind === "manual"
                      ? t("schedules.triggerManual")
                      : t("schedules.triggerScheduled")}
                  </TableCell>
                  <TableCell className="max-w-72 px-3 py-3 whitespace-normal">
                    <div className="flex items-center gap-2 text-foreground">
                      <span
                        aria-hidden="true"
                        className={cn(
                          "size-2 shrink-0 rounded-full",
                          presentation.dotClass,
                        )}
                      />
                      <span className="font-medium whitespace-nowrap">
                        {t(presentation.labelKey)}
                      </span>
                    </div>
                    {detail && (
                      <div className="mt-0.5 max-w-72">
                        <Popover>
                          <PopoverTrigger
                            render={
                              <Pressable
                                type="button"
                                aria-label={`${t("schedules.viewRunDetailAria")}: ${detail}`}
                                className="block max-w-full cursor-pointer truncate rounded-sm text-left text-xs text-subtle-foreground underline decoration-dotted underline-offset-2 hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                              />
                            }
                          >
                            {detail}
                          </PopoverTrigger>
                          <AppPopoverContent
                            align="start"
                            side="bottom"
                            className="max-h-60 w-96 max-w-[calc(100vw-2rem)] overflow-y-auto wrap-break-word p-3 text-xs text-popover-foreground shadow-md"
                          >
                            {detail}
                          </AppPopoverContent>
                        </Popover>
                      </div>
                    )}
                  </TableCell>
                  <TableCell className="px-3 py-3 whitespace-nowrap text-subtle-foreground tabular-nums">
                    {formatRunMetrics(run, t)}
                  </TableCell>
                  <TableCell className="px-3 py-3 text-right whitespace-nowrap last:pr-4">
                    {threadId !== null && (
                      <Button
                        type="button"
                        variant="outline"
                        size="sm"
                        data-testid="schedules-open-thread-button"
                        onClick={() => onOpenThread(threadId, workspaceId)}
                      >
                        {t("schedules.openThread")}
                        <ArrowUpRight data-icon="inline-end" />
                      </Button>
                    )}
                  </TableCell>
                </TableRow>
              );
            })}
          </TableBody>
        </Table>
      </div>
    </SettingsCard>
  );
}
