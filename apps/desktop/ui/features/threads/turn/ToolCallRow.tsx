/**
 * Compact single-line tool call row with 7-kind icons, shimmer active state (no per-row spinners),
 * hover-revealed side-pane opener for file tools, inline error tooltip/copy, and detail expansion.
 */

import type { ToolKind } from "@pamu/contracts";
import { cn } from "cn";
import { clamp } from "es-toolkit";
import {
  Check,
  ChevronRight,
  Copy,
  FilePenLine,
  FileText,
  Globe,
  PanelRightOpen,
  Plug,
  Search,
  Terminal,
  Wrench,
} from "lucide-react";
import { useTranslation } from "react-i18next";
import { Button, Pressable } from "@/components/Button";
import {
  openWorkspaceLinkTarget,
  useMarkdownWorkspaceContext,
} from "@/components/markdown";
import { Collapsible, SmoothCollapsibleContent } from "@/components/motion";
import {
  AppTooltipContent,
  Tooltip,
  TooltipTrigger,
} from "@/components/Overlays";
import { useThreadDisclosure } from "@/features/threads/threadViewMemory";
import type { SearchTargetHighlight } from "@/features/threads/timeline/timelineModel";
import type { TranslationKey } from "@/i18n";
import { useCopyFeedback } from "@/lib/clipboard";
import {
  CommandExecutionPanel,
  resolveToolPrimaryWorkspaceTarget,
  ToolCallDetailPanel,
  ToolDetailLoadState,
} from "./tool-detail";
import {
  deriveToolDisplaySummary,
  resolveToolCallDetailOverlay,
  type ToolCallTurnItem,
  toolDisclosureKey,
} from "./turnWorkModel";
import { useLazyTurnItemDetail } from "./useLazyTurnItemDetail";

export { ToolDetailLoadState };

/** Localized action-label i18n keys indexed exhaustively by ToolKind. */
export const TOOL_KIND_LABEL_KEYS: Record<ToolKind, TranslationKey> = {
  command: "thread.toolKindCommand",
  file_read: "thread.toolKindFileRead",
  file_change: "thread.toolKindFileChange",
  search: "thread.toolKindSearch",
  web: "thread.toolKindWeb",
  mcp: "thread.toolKindMcp",
  other: "thread.toolKindOther",
};

// Returns the Lucide icon component matching one of the seven normalized ToolKind categories.
export function ToolKindIcon({
  kind,
  className,
}: {
  kind: ToolKind;
  className?: string;
}) {
  const iconClass = cn("size-4 shrink-0", className);
  switch (kind) {
    case "command":
      return <Terminal className={iconClass} />;
    case "file_read":
      return <FileText className={iconClass} />;
    case "file_change":
      return <FilePenLine className={iconClass} />;
    case "search":
      return <Search className={iconClass} />;
    case "web":
      return <Globe className={iconClass} />;
    case "mcp":
      return <Plug className={iconClass} />;
    default:
      return <Wrench className={iconClass} />;
  }
}

interface ToolCallRowProps {
  threadId: string;
  turnId: string;
  item: ToolCallTurnItem;
  searchHighlight?: SearchTargetHighlight;
}

/** Shared inline compact progress indicator rendered inside active tool calls and running activity groups. */
export function ToolProgressBar({
  progress = null,
  message = null,
  testId = "tool-call-progress",
}: {
  progress?: number | null;
  message?: string | null;
  testId?: string;
}) {
  const determinate = typeof progress === "number" && Number.isFinite(progress);
  const clamped = determinate ? clamp(progress, 0, 100) : null;

  return (
    <span
      data-testid={testId}
      data-progress-mode={determinate ? "determinate" : "indeterminate"}
      role="progressbar"
      aria-valuemin={0}
      aria-valuemax={100}
      aria-valuenow={clamped ?? undefined}
      className="inline-flex min-w-0 shrink-0 items-center gap-2"
    >
      <span className="text-subtle-foreground" aria-hidden="true">
        ·
      </span>
      <span className="relative inline-block h-1 w-16 shrink-0 overflow-hidden rounded-full bg-surface-hover">
        {determinate && clamped !== null ? (
          <span
            className="absolute inset-y-0 left-0 rounded-full bg-info transition-[width] duration-200 ease-out motion-reduce:transition-none"
            style={{ width: `${clamped}%` }}
          />
        ) : (
          <span className="pamu-tool-progress-indeterminate absolute inset-y-0 w-1/3 rounded-full bg-info" />
        )}
      </span>
      {message && (
        <span className="min-w-0 truncate text-sm text-muted-foreground">
          {message}
        </span>
      )}
    </span>
  );
}

// Renders one compact tool call row and toggles its expandable command or per-kind detail panel.
export function ToolCallRow({
  threadId,
  turnId,
  item,
  searchHighlight = "none",
}: ToolCallRowProps) {
  const { t } = useTranslation();
  const workspaceCtx = useMarkdownWorkspaceContext();
  const [expanded, toggleExpanded] = useThreadDisclosure(
    threadId,
    toolDisclosureKey(turnId, item.id),
  );
  const [copiedError, copyError] = useCopyFeedback();

  const { entry: detailEntry, retry: handleRetryDetail } =
    useLazyTurnItemDetail(
      threadId,
      turnId,
      item.id,
      item.hasMoreDetail,
      expanded,
    );

  const {
    input: effectiveInput,
    inputTruncated: effectiveInputTruncated,
    output: effectiveOutput,
    outputSpans: effectiveOutputSpans,
    outputTruncated: effectiveOutputTruncated,
    result: effectiveResult,
    error: effectiveError,
  } = resolveToolCallDetailOverlay(item, detailEntry);

  const isRunning = item.status === "running";
  const isFailed = item.status === "failed";
  const isInterrupted = item.status === "interrupted";
  const summary = deriveToolDisplaySummary(item);
  const actionLabel =
    item.toolKind === "mcp" && item.toolName
      ? item.toolName
      : t(TOOL_KIND_LABEL_KEYS[item.toolKind]);
  const useMonoSummary =
    item.toolKind === "command" ||
    item.toolKind === "file_read" ||
    item.toolKind === "file_change" ||
    item.toolKind === "search";
  const commandText =
    item.command ?? (item.toolKind === "command" ? summary : null);
  const errorPreview =
    effectiveError ??
    (item.exitCode !== null
      ? t("thread.toolExitCode", { code: item.exitCode })
      : t("thread.toolStatusFailed"));
  const hasExpandableDetail =
    item.hasMoreDetail ||
    commandText !== null ||
    effectiveInput !== null ||
    effectiveOutput !== null ||
    effectiveResult !== null ||
    effectiveError !== null ||
    item.exitCode !== null;
  const primaryTarget = workspaceCtx
    ? resolveToolPrimaryWorkspaceTarget(
        item,
        workspaceCtx.executionPath,
        effectiveInput,
      )
    : null;
  const openSidePaneLabel =
    primaryTarget?.preferChangesDiff && workspaceCtx?.isGitRepo
      ? t("markdown.viewGitChanges")
      : t("markdown.openInSidePane");

  return (
    <Collapsible
      open={hasExpandableDetail && expanded}
      onOpenChange={(nextOpen) => {
        if (hasExpandableDetail && nextOpen !== expanded) {
          toggleExpanded();
        }
      }}
      data-testid="tool-call-row"
      data-search-target-id={item.id}
      data-tool-kind={item.toolKind}
      data-tool-status={item.status}
      className={cn(
        "@container/tool-row flex flex-col gap-1.5 rounded-md",
        searchHighlight === "active" && "bg-find-highlight ring-1 ring-ring",
        searchHighlight === "match" && "ring-1 ring-border-hover",
      )}
    >
      <div className="group/tool-row flex min-w-0 items-center gap-2">
        <Pressable
          type="button"
          aria-expanded={expanded}
          disabled={!hasExpandableDetail}
          onClick={() => {
            if (hasExpandableDetail) toggleExpanded();
          }}
          className={cn(
            "flex min-w-0 flex-1 items-center gap-2 text-left text-base transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
            hasExpandableDetail ? "cursor-pointer" : "cursor-default",
          )}
        >
          <ToolKindIcon
            kind={item.toolKind}
            className={cn(
              "text-subtle-foreground transition-colors group-hover/tool-row:text-foreground",
              isFailed && "text-destructive-surface-foreground",
            )}
          />
          <span
            className={cn(
              "shrink-0 text-base text-muted-foreground transition-colors group-hover/tool-row:text-foreground @max-[420px]/tool-row:hidden",
              isRunning && "pamu-shimmer-text pamu-shimmer-text-subtle",
            )}
          >
            {actionLabel}
          </span>
          <span
            title={summary}
            className={cn(
              "min-w-0 flex-1 truncate text-base transition-colors group-hover/tool-row:text-foreground",
              useMonoSummary && "font-mono text-sm",
              isRunning && "pamu-shimmer-text pamu-shimmer-text-subtle",
              !isRunning && !isFailed && "text-muted-foreground",
              isFailed && "text-foreground",
            )}
          >
            {summary}
          </span>
          {isRunning && <ToolProgressBar />}
          {hasExpandableDetail && (
            <ChevronRight
              className={cn(
                "size-4 shrink-0 text-subtle-foreground transition-[opacity,transform]",
                expanded
                  ? "rotate-90 opacity-100 text-muted-foreground"
                  : "opacity-0 group-hover/tool-row:opacity-100 group-focus-within/tool-row:opacity-100",
              )}
            />
          )}
        </Pressable>

        {primaryTarget && workspaceCtx && (
          <Tooltip>
            <TooltipTrigger
              render={
                <Button
                  type="button"
                  variant="ghost"
                  size="icon-xs"
                  data-testid="tool-open-side-pane"
                  aria-label={openSidePaneLabel}
                  onClick={(event) => {
                    event.stopPropagation();
                    void openWorkspaceLinkTarget(
                      workspaceCtx,
                      primaryTarget.target,
                      {
                        preferChangesDiff: primaryTarget.preferChangesDiff,
                        preferExternalEditor: event.metaKey || event.ctrlKey,
                      },
                    );
                  }}
                  className="shrink-0 text-subtle-foreground opacity-0 transition-opacity hover:text-foreground group-hover/tool-row:opacity-100 group-focus-within/tool-row:opacity-100 focus-visible:opacity-100"
                />
              }
            >
              <PanelRightOpen className="size-3.5" />
            </TooltipTrigger>
            <AppTooltipContent side="top">
              <span className="text-sm">{openSidePaneLabel}</span>
            </AppTooltipContent>
          </Tooltip>
        )}

        {isInterrupted && (
          <span className="shrink-0 text-xs text-subtle-foreground">
            {t("thread.toolStatusInterrupted")}
          </span>
        )}

        {isFailed && (
          <div className="flex shrink-0 items-center gap-1">
            <Tooltip>
              <TooltipTrigger
                render={
                  <Pressable
                    type="button"
                    data-testid="tool-error-badge"
                    onClick={() => {
                      if (hasExpandableDetail) toggleExpanded();
                    }}
                    className="cursor-help border-b border-dashed border-destructive/50 bg-transparent p-0 text-xs font-medium text-destructive-surface-foreground focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
                  />
                }
              >
                {t("thread.toolStatusFailed")}
              </TooltipTrigger>
              <AppTooltipContent
                side="top"
                className="max-w-sm whitespace-pre-wrap wrap-break-word"
              >
                {errorPreview.slice(0, 320)}
              </AppTooltipContent>
            </Tooltip>
            <Tooltip>
              <TooltipTrigger
                render={
                  <Pressable
                    type="button"
                    aria-label={t("thread.toolCopyError")}
                    onClick={(event) => {
                      event.stopPropagation();
                      void copyError(errorPreview);
                    }}
                    className="inline-flex size-6 items-center justify-center rounded-sm text-destructive-surface-foreground transition-colors hover:bg-destructive-surface focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
                  />
                }
              >
                {copiedError ? (
                  <Check className="size-3.5" />
                ) : (
                  <Copy className="size-3.5" />
                )}
              </TooltipTrigger>
              <AppTooltipContent side="top">
                <span className="text-sm">
                  {copiedError
                    ? t("markdown.copied")
                    : t("thread.toolCopyError")}
                </span>
              </AppTooltipContent>
            </Tooltip>
          </div>
        )}
      </div>

      {hasExpandableDetail && (
        <SmoothCollapsibleContent>
          {item.toolKind === "command" ? (
            <CommandExecutionPanel
              item={item}
              commandText={commandText}
              detailEntry={detailEntry}
              effectiveOutput={effectiveOutput}
              effectiveOutputSpans={effectiveOutputSpans}
              effectiveOutputTruncated={effectiveOutputTruncated}
              effectiveError={effectiveError}
              onRetryDetail={handleRetryDetail}
            />
          ) : (
            <ToolCallDetailPanel
              item={item}
              detailEntry={detailEntry}
              effectiveInput={effectiveInput}
              effectiveInputTruncated={effectiveInputTruncated}
              effectiveOutput={effectiveOutput}
              effectiveOutputTruncated={effectiveOutputTruncated}
              effectiveResult={effectiveResult}
              effectiveError={effectiveError}
              onRetryDetail={handleRetryDetail}
            />
          )}
        </SmoothCollapsibleContent>
      )}
    </Collapsible>
  );
}
