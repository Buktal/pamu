/**
 * Expandable command execution and non-command tool-call detail panels extracted from `ToolCallRow`
 * with clickable workspace `fileChanges` rows linking directly into `Changes` or `Files`.
 */
import type { AnsiSpan } from "@pamu/contracts";
import { cn } from "cn";
import { ChevronDown, RefreshCw } from "lucide-react";
import { useState } from "react";
import { useTranslation } from "react-i18next";
import type { TurnItemDetailEntry } from "@/agent/projection";
import { Button, Pressable } from "@/components/Button";
import { WorkspaceFileIcon } from "@/components/file-icon";
import {
  openWorkspaceLinkTarget,
  useMarkdownWorkspaceContext,
} from "@/components/markdown";
import { StatusAlert } from "@/components/StatusAlert";
import { ScrollableRegion } from "@/components/scrollable-region";
import { AnsiOutputBox } from "@/features/threads/turn/AnsiOutputBox";
import {
  extractNonCommandDetailSummary,
  type ToolCallTurnItem,
} from "@/features/threads/turn/turnWorkModel";
import { useElementVerticalOverflow } from "@/features/threads/turn/useTurnWorkScroll";
import { formatStructuredJsonText } from "@/lib/format";
import { resolveWorkspaceMarkdownTarget } from "@/lib/markdown-links";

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
export function CommandExecutionPanel({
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
              <pre
                data-conversation-selectable="tool"
                className="pamu-code-body m-0 min-w-0 flex-1 whitespace-pre-wrap break-words text-foreground"
              >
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
        <div data-conversation-selectable="tool">
          <AnsiOutputBox
            variant="inline"
            text={effectiveOutput}
            spans={effectiveOutputSpans}
            streaming={isRunning}
            truncated={effectiveOutputTruncated}
          />
        </div>
      ) : effectiveError ? (
        <ScrollableRegion
          as="pre"
          label={t("thread.toolSectionError")}
          observeDeps={[effectiveError]}
          data-conversation-selectable="tool"
          className="pamu-code-body m-0 max-h-[5lh] overflow-y-auto rounded-sm font-mono whitespace-pre-wrap break-words text-destructive-surface-foreground"
        >
          {effectiveError}
        </ScrollableRegion>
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
export function ToolCallDetailPanel({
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
  const workspaceCtx = useMarkdownWorkspaceContext();
  const isRunning = item.status === "running";
  const nonCommandSummary = extractNonCommandDetailSummary(
    item.toolKind,
    effectiveInput,
  );

  return (
    <div
      data-testid="tool-call-detail"
      className="ml-5 flex flex-col gap-3 rounded-xl border border-border bg-panel px-4 py-3"
    >
      <ToolDetailLoadState detailEntry={detailEntry} onRetry={onRetryDetail} />

      {nonCommandSummary && nonCommandSummary.fileChanges.length > 0 && (
        <div className="flex flex-col gap-1.5">
          <span className="text-xs font-medium text-subtle-foreground">
            {t("thread.toolKindFileChange")}
          </span>
          <ul className="m-0 flex list-none flex-col divide-y divide-border-subtle p-0">
            {nonCommandSummary.fileChanges.map((entry) => {
              const fileName = entry.path.split(/[\\/]/).pop() ?? entry.path;
              const target = workspaceCtx
                ? resolveWorkspaceMarkdownTarget(
                    entry.path,
                    workspaceCtx.executionPath,
                  )
                : null;
              const rowInner = (
                <>
                  <span className="flex min-w-0 items-center gap-1.5">
                    <WorkspaceFileIcon
                      name={fileName}
                      kind="file"
                      className="size-3.5 shrink-0"
                    />
                    <span className="min-w-0 truncate">{entry.path}</span>
                  </span>
                  {entry.action && (
                    <span className="shrink-0 text-xs text-muted-foreground">
                      {entry.action}
                    </span>
                  )}
                </>
              );
              return (
                <li
                  key={`${entry.action ?? "edit"}-${entry.path}`}
                  className="py-1 first:pt-0 last:pb-0"
                >
                  {target && workspaceCtx ? (
                    <Pressable
                      type="button"
                      data-testid="tool-file-change-link"
                      onClick={(event) => {
                        event.preventDefault();
                        void openWorkspaceLinkTarget(workspaceCtx, target, {
                          preferChangesDiff: true,
                          preferExternalEditor: event.metaKey || event.ctrlKey,
                        });
                      }}
                      className="flex w-full cursor-pointer items-center justify-between gap-2 rounded-md px-1.5 py-0.5 text-left font-mono text-xs text-foreground transition-colors hover:bg-hover focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                    >
                      {rowInner}
                    </Pressable>
                  ) : (
                    <div className="flex items-center justify-between gap-2 px-1.5 py-0.5 font-mono text-xs text-foreground">
                      {rowInner}
                    </div>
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
          <div className="flex flex-col gap-1.5 border-t border-border-subtle pt-3 first:border-t-0 first:pt-0">
            <span className="text-xs font-medium text-subtle-foreground">
              {t("thread.toolSectionInput")}
            </span>
            <dl
              data-conversation-selectable="tool"
              className="m-0 grid grid-cols-[auto_1fr] gap-x-3 gap-y-1 text-xs"
            >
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
            content={formatStructuredJsonText(effectiveInput)}
          />
        ))}

      {effectiveOutput && (
        <div
          data-conversation-selectable="tool"
          className="border-t border-border-subtle pt-3 first:border-t-0 first:pt-0"
        >
          <AnsiOutputBox
            variant="inline"
            text={effectiveOutput}
            streaming={isRunning}
            truncated={effectiveOutputTruncated}
          />
        </div>
      )}

      {effectiveResult && (
        <StructuredDetailBlock
          label={t("thread.toolSectionResult")}
          content={formatStructuredJsonText(effectiveResult)}
        />
      )}

      {effectiveError && (
        <div className="flex flex-col gap-1.5 border-t border-border-subtle pt-3 first:border-t-0 first:pt-0">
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
          <ScrollableRegion
            as="pre"
            label={t("thread.toolSectionError")}
            observeDeps={[effectiveError]}
            data-conversation-selectable="tool"
            className="pamu-code-body m-0 max-h-48 overflow-auto rounded-sm font-mono whitespace-pre-wrap break-words text-destructive-surface-foreground"
          >
            {effectiveError}
          </ScrollableRegion>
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

// Renders a bounded monospace detail section for structured tool inputs and results separated by hairlines.
function StructuredDetailBlock({
  label,
  content,
}: {
  label: string;
  content: string;
}) {
  return (
    <div className="flex flex-col gap-1.5 border-t border-border-subtle pt-3 first:border-t-0 first:pt-0">
      <span className="text-xs font-medium text-subtle-foreground">
        {label}
      </span>
      <ScrollableRegion
        as="pre"
        label={label}
        observeDeps={[content]}
        data-conversation-selectable="tool"
        className="pamu-code-body m-0 max-h-56 overflow-auto rounded-sm font-mono whitespace-pre-wrap break-words text-foreground"
      >
        {content}
      </ScrollableRegion>
    </div>
  );
}
