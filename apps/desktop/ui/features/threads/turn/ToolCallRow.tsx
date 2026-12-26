/**
 * Compact single-line tool call row with 7-kind icons, shimmer active state (no per-row spinners),
 * inline tool-level error tooltip/copy, on-demand historical detail loading, and per-kind / ANSI output expansion.
 */

import type { AnsiSpan, ToolKind } from "@pamu/contracts";
import { cn } from "cn";
import { clamp } from "es-toolkit";
import {
  Check,
  ChevronDown,
  ChevronRight,
  Copy,
  FilePenLine,
  FileText,
  Globe,
  Plug,
  RefreshCw,
  Search,
  Terminal,
  Wrench,
} from "lucide-react";
import { useState } from "react";
import { useTranslation } from "react-i18next";
import type { TurnItemDetailEntry } from "@/agent/projection";
import { Button, Pressable } from "@/components/Button";
import { WorkspaceFileIcon } from "@/components/file-icon";
import { Collapsible, SmoothCollapsibleContent } from "@/components/motion";
import {
  AppTooltipContent,
  Tooltip,
  TooltipTrigger,
} from "@/components/Overlays";
import { StatusAlert } from "@/components/StatusAlert";
import { useThreadDisclosure } from "@/features/threads/threadViewMemory";
import type { SearchTargetHighlight } from "@/features/threads/timeline/timelineModel";
import type { TranslationKey } from "@/i18n";
import { useCopyFeedback } from "@/lib/clipboard";
import { AnsiOutputBox } from "./AnsiOutputBox";
import {
  deriveToolDisplaySummary,
  extractNonCommandDetailSummary,
  resolveToolCallDetailOverlay,
  type ToolCallTurnItem,
  toolDisclosureKey,
} from "./turnWorkModel";
import { useLazyTurnItemDetail } from "./useLazyTurnItemDetail";
import { useElementVerticalOverflow } from "./useTurnWorkScroll";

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

// Formats a structured JSON string with indentation when valid, falling back cleanly to raw text.
function formatStructuredText(raw: string): string {
  const trimmed = raw.trim();
  if (
    (trimmed.startsWith("{") && trimmed.endsWith("}")) ||
    (trimmed.startsWith("[") && trimmed.endsWith("]"))
  ) {
    try {
      return JSON.stringify(JSON.parse(trimmed), null, 2);
    } catch {
      return raw;
    }
  }
  return raw;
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
                    className="cursor-help border-b border-dashed border-destructive bg-transparent p-0 text-xs font-medium text-destructive-surface-foreground focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
                  />
                }
              >
                {t("thread.toolStatusFailed")}
              </TooltipTrigger>
              <AppTooltipContent
                side="top"
                className="max-w-sm whitespace-pre-wrap break-words"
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

// Shared loading and retry alert block for lazy-loaded tool call details.
export function ToolDetailLoadState({
  detailEntry,
  onRetry,
}: {
  detailEntry: TurnItemDetailEntry | null;
  onRetry: () => void;
}) {
  const { t } = useTranslation();
  if (detailEntry?.status === "loading") {
    return (
      <div className="text-xs text-muted-foreground">
        {t("thread.toolDetailLoading")}
      </div>
    );
  }
  if (detailEntry?.status === "error") {
    return (
      <StatusAlert
        tone="destructive"
        density="compact"
        description={detailEntry.error || t("thread.toolDetailLoadFailed")}
        action={
          <Button
            type="button"
            size="xs"
            variant="outline"
            onClick={onRetry}
            className="gap-1"
          >
            <RefreshCw />
            <span>{t("thread.toolDetailRetry")}</span>
          </Button>
        }
      />
    );
  }
  return null;
}

interface CommandExecutionPanelProps {
  item: ToolCallTurnItem;
  commandText: string | null;
  detailEntry: TurnItemDetailEntry | null;
  effectiveOutput: string | null;
  effectiveOutputSpans: AnsiSpan[];
  effectiveOutputTruncated: boolean;
  effectiveError: string | null;
  onRetryDetail: () => void;
}

// Renders a single outer panel for command execution with `$ command` disclosure and inline fade-masked output.
function CommandExecutionPanel({
  item,
  commandText,
  detailEntry,
  effectiveOutput,
  effectiveOutputSpans,
  effectiveOutputTruncated,
  effectiveError,
  onRetryDetail,
}: CommandExecutionPanelProps) {
  const { t } = useTranslation();
  const [commandExpanded, setCommandExpanded] = useState(false);
  const { contentRef, overflowing } = useElementVerticalOverflow(
    commandText,
    commandExpanded,
  );
  const isRunning = item.status === "running";
  const hasOutput = effectiveOutput !== null && effectiveOutput.length > 0;

  return (
    <div
      data-testid="tool-call-detail"
      className="ml-5 flex flex-col gap-3 rounded-xl border border-border bg-panel px-4 py-3"
    >
      <ToolDetailLoadState detailEntry={detailEntry} onRetry={onRetryDetail} />

      {commandText && (
        <div className="flex flex-col gap-1">
          <div
            ref={contentRef}
            className={cn(
              "min-w-0",
              commandExpanded
                ? "max-h-[10lh] overflow-y-auto"
                : "max-h-[3lh] overflow-hidden",
            )}
          >
            <div className="flex items-start gap-2 font-mono">
              <span
                data-testid="tool-command-prompt"
                className="shrink-0 select-none text-subtle-foreground"
              >
                $
              </span>
              <pre className="pamu-code-body m-0 min-w-0 flex-1 whitespace-pre-wrap break-words text-foreground">
                {commandText}
              </pre>
              {item.exitCode !== null && item.exitCode !== 0 && (
                <span className="shrink-0 rounded-sm bg-destructive-surface px-1.5 py-0.5 font-mono text-xs tabular-nums text-destructive-surface-foreground">
                  {t("thread.toolExitCode", { code: item.exitCode })}
                </span>
              )}
            </div>
          </div>
          {(overflowing || commandExpanded) && (
            <Pressable
              type="button"
              aria-expanded={commandExpanded}
              onClick={() => {
                if (contentRef.current) contentRef.current.scrollTop = 0;
                setCommandExpanded((value) => !value);
              }}
              className="inline-flex w-fit items-center gap-1 pl-[2ch] text-sm text-subtle-foreground transition-colors hover:text-foreground focus-visible:outline-none focus-visible:underline"
            >
              <span>
                {commandExpanded
                  ? t("thread.toolCommandCollapse")
                  : t("thread.toolCommandExpand")}
              </span>
              <ChevronDown
                className={cn(
                  "size-3 transition-transform",
                  commandExpanded && "rotate-180",
                )}
              />
            </Pressable>
          )}
        </div>
      )}

      {hasOutput ? (
        <AnsiOutputBox
          variant="inline"
          text={effectiveOutput}
          spans={effectiveOutputSpans}
          streaming={isRunning}
          truncated={effectiveOutputTruncated}
        />
      ) : effectiveError ? (
        <pre className="pamu-code-body m-0 max-h-[5lh] overflow-y-auto font-mono whitespace-pre-wrap break-words text-destructive-surface-foreground">
          {effectiveError}
        </pre>
      ) : (
        !isRunning &&
        detailEntry?.status !== "loading" && (
          <p className="m-0 font-mono text-sm text-subtle-foreground">
            {t("thread.toolCommandNoOutput")}
          </p>
        )
      )}
    </div>
  );
}

interface ToolCallDetailPanelProps {
  item: ToolCallTurnItem;
  detailEntry: TurnItemDetailEntry | null;
  effectiveInput: string | null;
  effectiveInputTruncated: boolean;
  effectiveOutput: string | null;
  effectiveOutputTruncated: boolean;
  effectiveResult: string | null;
  effectiveError: string | null;
  onRetryDetail: () => void;
}

// Renders expanded per-kind file-change, key-value, structured code, and error detail panels for non-command tools.
function ToolCallDetailPanel({
  item,
  detailEntry,
  effectiveInput,
  effectiveInputTruncated,
  effectiveOutput,
  effectiveOutputTruncated,
  effectiveResult,
  effectiveError,
  onRetryDetail,
}: ToolCallDetailPanelProps) {
  const { t } = useTranslation();
  const isRunning = item.status === "running";
  const nonCommandSummary = extractNonCommandDetailSummary(
    item.toolKind,
    effectiveInput,
  );

  return (
    <div
      data-testid="tool-call-detail"
      className="ml-5 flex flex-col gap-2 rounded-xl border border-border-subtle bg-panel p-2.5"
    >
      <ToolDetailLoadState detailEntry={detailEntry} onRetry={onRetryDetail} />

      {nonCommandSummary && nonCommandSummary.fileChanges.length > 0 && (
        <div className="flex flex-col gap-1">
          <span className="text-xs font-medium text-subtle-foreground">
            {t("thread.toolKindFileChange")}
          </span>
          <ul className="m-0 flex list-none flex-col gap-1 rounded-lg border border-border-subtle bg-surface px-2.5 py-1.5 p-0">
            {nonCommandSummary.fileChanges.map((entry) => {
              const fileName = entry.path.split(/[\\/]/).pop() ?? entry.path;
              return (
                <li
                  key={`${entry.action ?? "edit"}-${entry.path}`}
                  className="flex items-center justify-between gap-2 px-2 py-0.5 font-mono text-xs text-foreground"
                >
                  <span className="flex min-w-0 items-center gap-1.5">
                    <WorkspaceFileIcon
                      name={fileName}
                      kind="file"
                      className="size-3.5 shrink-0"
                    />
                    <span className="min-w-0 truncate">{entry.path}</span>
                  </span>
                  {entry.action && (
                    <span className="shrink-0 rounded-sm bg-panel px-1.5 py-0.5 text-xs text-muted-foreground">
                      {entry.action}
                    </span>
                  )}
                </li>
              );
            })}
          </ul>
        </div>
      )}

      {effectiveInput &&
        (nonCommandSummary &&
        nonCommandSummary.keyValues.length > 0 &&
        !effectiveInputTruncated ? (
          <div className="flex flex-col gap-1">
            <span className="text-xs font-medium text-subtle-foreground">
              {t("thread.toolSectionInput")}
            </span>
            <dl className="m-0 grid grid-cols-[auto_1fr] gap-x-3 gap-y-1 rounded-lg border border-border-subtle bg-surface px-2.5 py-2 text-xs">
              {nonCommandSummary.keyValues.map((kv) => (
                <div key={kv.key} className="contents">
                  <dt className="font-mono text-subtle-foreground">{kv.key}</dt>
                  <dd className="m-0 min-w-0 font-mono break-words text-foreground">
                    {kv.value}
                  </dd>
                </div>
              ))}
            </dl>
          </div>
        ) : (
          <StructuredDetailBlock
            label={t("thread.toolSectionInput")}
            content={formatStructuredText(effectiveInput)}
          />
        ))}

      {effectiveOutput && (
        <AnsiOutputBox
          text={effectiveOutput}
          streaming={isRunning}
          truncated={effectiveOutputTruncated}
        />
      )}

      {effectiveResult && (
        <StructuredDetailBlock
          label={t("thread.toolSectionResult")}
          content={formatStructuredText(effectiveResult)}
        />
      )}

      {effectiveError && (
        <div className="flex flex-col gap-1">
          <div className="flex items-center justify-between gap-2">
            <span className="text-xs font-medium text-destructive-surface-foreground">
              {t("thread.toolSectionError")}
            </span>
            {item.exitCode !== null && (
              <span className="rounded-sm bg-destructive-surface px-1.5 py-0.5 font-mono text-xs tabular-nums text-destructive-surface-foreground">
                {t("thread.toolExitCode", { code: item.exitCode })}
              </span>
            )}
          </div>
          <pre className="pamu-code-body m-0 max-h-48 overflow-auto rounded-lg border border-destructive/30 bg-destructive-surface px-2.5 py-2 font-mono whitespace-pre-wrap break-words text-destructive-surface-foreground">
            {effectiveError}
          </pre>
        </div>
      )}

      {!effectiveInput &&
        !effectiveOutput &&
        !effectiveResult &&
        !effectiveError &&
        detailEntry?.status !== "loading" && (
          <p className="m-0 text-xs text-subtle-foreground">
            {t("thread.toolEmptyDetail")}
          </p>
        )}
    </div>
  );
}

interface StructuredDetailBlockProps {
  label: string;
  content: string;
}

// Renders a bounded monospace detail section for structured tool inputs and results.
function StructuredDetailBlock({ label, content }: StructuredDetailBlockProps) {
  return (
    <div className="flex flex-col gap-1">
      <span className="text-xs font-medium text-subtle-foreground">
        {label}
      </span>
      <div className="overflow-hidden rounded-lg border border-border-subtle bg-surface">
        <pre className="pamu-code-body m-0 max-h-56 overflow-auto px-2.5 py-2 font-mono whitespace-pre-wrap break-words text-foreground">
          {content}
        </pre>
      </div>
    </div>
  );
}
