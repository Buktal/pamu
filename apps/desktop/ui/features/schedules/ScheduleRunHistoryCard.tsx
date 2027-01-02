/**
 * Run history table card for a single scheduled task, displaying trigger timestamps,
 * sources, outcomes (with skip reason, gate exit code, command output, or scrubbed error),
 * usage metrics, and one-click navigation back to the resulting chat thread.
 */

import type { ScheduledTaskRun } from "@pamu/contracts";
import { cn } from "cn";
import type { TFunction } from "i18next";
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

// Builds concise status detail summary and optional command output text for one run row.
function resolveRunDetail(
  run: ScheduledTaskRun,
  t: TFunction,
): { summary: string; gateOutput: string; gateOutputPreview: string } {
  const detailParts: string[] = [];
  if (run.skipReason) {
    detailParts.push(formatSkipReason(run.skipReason, t));
  }
  if (run.gateExitCode !== null && run.gateExitCode !== 0) {
    detailParts.push(`exit ${run.gateExitCode}`);
  }
  const errorMessage = run.errorMessage?.trim() ?? "";
  if (errorMessage) {
    detailParts.push(errorMessage);
  }
  const gateOutput = run.gateOutput?.trim() ?? "";
  const gateOutputPreview =
    gateOutput
      .split(/\r?\n/)
      .map((line) => line.trim())
      .find((line) => line.length > 0) ?? "";
  return {
    summary: detailParts.join(" · "),
    gateOutput,
    gateOutputPreview,
  };
}

// Renders one execution history row with inline detail preview and expandable command-output popover.
function ScheduleRunHistoryRow({
  run,
  locale,
  workspaceId,
  onOpenThread,
}: {
  run: ScheduledTaskRun;
  locale: string;
  workspaceId: string;
  onOpenThread: (threadId: string, workspaceId: string) => void;
}) {
  const { t } = useTranslation();
  const presentation = resolveRunStatusPresentation(run.status);
  const { summary, gateOutput, gateOutputPreview } = resolveRunDetail(run, t);
  const hasDetail = summary.length > 0 || gateOutput.length > 0;
  const ariaSummary = summary || gateOutputPreview;
  const threadId = run.threadId;

  return (
    <TableRow
      data-testid="schedules-history-row"
      data-run-status={run.status}
      className="transition-colors hover:bg-hover/40"
    >
      <TableCell className="px-3 py-3 whitespace-nowrap text-foreground tabular-nums first:pl-4">
        {formatScheduleTimestamp(run.startedAt, locale)}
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
        {hasDetail && (
          <div className="mt-0.5 max-w-72">
            <Popover>
              <PopoverTrigger
                render={
                  <Pressable
                    type="button"
                    aria-label={`${t("schedules.viewRunDetailAria")}: ${ariaSummary}`}
                    className="block max-w-full cursor-pointer rounded-sm text-left text-xs text-subtle-foreground hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                  />
                }
              >
                {summary && (
                  <span className="block truncate underline decoration-dotted underline-offset-2">
                    {summary}
                  </span>
                )}
                {gateOutputPreview && (
                  <span
                    data-testid="schedules-run-gate-output-preview"
                    className={cn(
                      "block truncate font-mono text-xs text-muted-foreground",
                      summary
                        ? "mt-0.5"
                        : "underline decoration-dotted underline-offset-2",
                    )}
                  >
                    {gateOutputPreview}
                  </span>
                )}
              </PopoverTrigger>
              <AppPopoverContent
                align="start"
                side="bottom"
                className="max-h-72 w-96 max-w-[calc(100vw-2rem)] overflow-y-auto wrap-break-word p-3 text-xs text-popover-foreground shadow-md"
              >
                {summary && (
                  <div
                    data-testid="schedules-run-detail-summary"
                    className="whitespace-pre-wrap wrap-break-word"
                  >
                    {summary}
                  </div>
                )}
                {gateOutput && (
                  <div
                    className={cn("flex flex-col gap-1", summary && "mt-2.5")}
                  >
                    <span className="text-xs font-medium text-muted-foreground">
                      {t("schedules.gateOutputLabel")}
                    </span>
                    <pre
                      data-testid="schedules-run-gate-output"
                      className="max-h-44 overflow-auto rounded-lg bg-surface-recessed px-2.5 py-2 font-mono text-xs whitespace-pre-wrap wrap-break-word text-foreground"
                    >
                      {gateOutput}
                    </pre>
                  </div>
                )}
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
            {runs.map((run) => (
              <ScheduleRunHistoryRow
                key={run.id}
                run={run}
                locale={i18n.language}
                workspaceId={workspaceId}
                onOpenThread={onOpenThread}
              />
            ))}
          </TableBody>
        </Table>
      </div>
    </SettingsCard>
  );
}
