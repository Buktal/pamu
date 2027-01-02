/**
 * Low-level hairline-separated payload primitives, fetch notices, failure alerts,
 * and nested subagent trace lists shared by Call Trace step inspector renderers.
 */

import type {
  FailureCategory,
  SubagentTraceEntry,
  Thread,
  Turn,
} from "@pamu/contracts";
import { cn } from "cn";
import {
  AlertCircle,
  Bug,
  Check,
  ChevronDown,
  ChevronRight,
  Copy,
} from "lucide-react";
import { useState } from "react";
import { useTranslation } from "react-i18next";
import type { TurnItemDetailEntry } from "@/agent/projection";
import { Button, Pressable } from "@/components/Button";
import { AppSpinner } from "@/components/Spinner";
import { StatusAlert } from "@/components/StatusAlert";
import { ToolKindIcon } from "@/features/threads/turn/ToolCallRow";
import { useCopyFeedback } from "@/lib/clipboard";
import { normalizeReportableErrorId } from "@/lib/feedbackLinks";
import { buildThreadBugReportContext, openBugReport } from "@/state";
import { formatSubagentTraceEntryLine } from "./traceModel";

// Renders one full-width hairline-separated payload section with optional collapse and copy controls.
export function PayloadSection({
  title,
  first = false,
  copyText,
  collapsible = false,
  children,
}: {
  title: string;
  first?: boolean;
  copyText?: string | null;
  collapsible?: boolean;
  children: React.ReactNode;
}) {
  const { t } = useTranslation();
  const [copied, copy] = useCopyFeedback();
  const [collapsed, setCollapsed] = useState(false);

  return (
    <section
      className={cn(
        "w-full min-w-0",
        first ? "mt-0" : "mt-4 border-t border-border-subtle pt-4",
      )}
    >
      <div className="mb-2 flex items-center justify-between gap-2">
        {collapsible ? (
          <Pressable
            type="button"
            aria-expanded={!collapsed}
            onClick={() => setCollapsed((prev) => !prev)}
            className="flex min-w-0 items-center gap-1 rounded-sm py-0.5 text-left text-xs font-medium text-muted-foreground transition-colors duration-150 ease-out hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
          >
            {collapsed ? (
              <ChevronRight className="size-3.5 shrink-0 text-subtle-foreground" />
            ) : (
              <ChevronDown className="size-3.5 shrink-0 text-subtle-foreground" />
            )}
            <span className="truncate">{title}</span>
          </Pressable>
        ) : (
          <h3 className="m-0 truncate text-xs font-medium text-muted-foreground">
            {title}
          </h3>
        )}
        {copyText && (
          <Button
            type="button"
            variant="ghost"
            size="icon-sm"
            data-testid="trace-section-copy"
            aria-label={
              copied ? t("trace.copiedPayload") : t("trace.copyPayload")
            }
            onClick={() => void copy(copyText)}
            className="shrink-0 text-subtle-foreground hover:text-foreground"
          >
            {copied ? (
              <Check className="size-3 text-success" />
            ) : (
              <Copy className="size-3" />
            )}
          </Button>
        )}
      </div>
      {!collapsed && <div className="w-full min-w-0">{children}</div>}
    </section>
  );
}

// Renders a flat full-width monospace code block using Pamu's synced `--code-font-size` rules.
export function CodePayloadBlock({ text }: { text: string }) {
  return (
    <pre className="pamu-code-body m-0 max-h-[28rem] w-full min-w-0 overflow-auto rounded-lg border border-border-subtle bg-surface-recessed px-3.5 py-2.5 font-mono whitespace-pre-wrap wrap-break-word text-foreground">
      {text}
    </pre>
  );
}

// Renders on-demand full payload fetch status or retry action for snapshot-capped items.
export function DetailFetchNotice({
  entry,
  onRetry,
}: {
  entry: TurnItemDetailEntry | null;
  onRetry: () => void;
}) {
  const { t } = useTranslation();
  if (entry?.status === "loading") {
    return (
      <div className="mt-3 flex items-center gap-2 text-sm text-subtle-foreground">
        <AppSpinner className="size-3.5" />
        <span>{t("trace.detailLoading")}</span>
      </div>
    );
  }
  if (entry?.status === "error") {
    return (
      <StatusAlert
        tone="destructive"
        density="compact"
        className="mt-3"
        icon={<AlertCircle />}
        title={t("trace.detailLoadError")}
        description={entry.error}
        action={
          <Button type="button" variant="outline" size="xs" onClick={onRetry}>
            {t("trace.retry")}
          </Button>
        }
      />
    );
  }
  return null;
}

// Renders a structured failure banner with Error ID copy and privacy-bounded Bug Report action.
export function TraceFailureAlert({
  thread,
  turn,
  totalTurnCount,
  summary,
  errorId,
  detail,
  failureCategory,
}: {
  thread: Thread;
  turn: Turn;
  totalTurnCount: number;
  summary: string;
  errorId: string | null;
  detail: string | null;
  failureCategory: FailureCategory | null;
}) {
  const { t } = useTranslation();
  const [copied, copy] = useCopyFeedback();
  const reportableErrorId = normalizeReportableErrorId(errorId, turn.id);

  const canReportIssue = Boolean(reportableErrorId || failureCategory);

  return (
    <div className="mb-4 w-full min-w-0 space-y-3">
      <StatusAlert
        tone="destructive"
        icon={<AlertCircle />}
        title={summary}
        description={
          reportableErrorId
            ? t("trace.errorIdLabel", { id: reportableErrorId })
            : undefined
        }
        action={
          reportableErrorId || canReportIssue ? (
            <div className="flex shrink-0 items-center gap-2">
              {reportableErrorId && (
                <Button
                  type="button"
                  variant="outline"
                  size="xs"
                  onClick={() => void copy(reportableErrorId)}
                  className="gap-1.5"
                >
                  {copied ? <Check className="text-success" /> : <Copy />}
                  <span>
                    {copied ? t("trace.copiedErrorId") : t("trace.copyErrorId")}
                  </span>
                </Button>
              )}
              {canReportIssue && (
                <Button
                  type="button"
                  variant="outline"
                  size="xs"
                  data-testid="trace-report-issue"
                  onClick={() =>
                    openBugReport({
                      errorId: reportableErrorId,
                      threadContext: {
                        ...buildThreadBugReportContext(thread),
                        providerKind: turn.provider ?? thread.provider.provider,
                        modelId: turn.modelId ?? thread.modelId,
                        permissionMode: turn.permissionMode,
                        turnCount: totalTurnCount,
                        latestTurnStatus: turn.status,
                        failureCategory,
                        errorId: reportableErrorId,
                      },
                    })
                  }
                  className="gap-1.5"
                >
                  <Bug className="size-3.5" />
                  <span>{t("trace.reportIssue")}</span>
                </Button>
              )}
            </div>
          ) : undefined
        }
      />
      {detail && <CodePayloadBlock text={detail} />}
    </div>
  );
}

// Renders chronological nested subagent tool/reasoning steps cleanly with vertical guide hairlines.
export function SubagentTraceList({
  items,
  omittedCount,
}: {
  items: readonly SubagentTraceEntry[];
  omittedCount: number;
}) {
  const { t } = useTranslation();
  if (items.length === 0 && omittedCount === 0) {
    return (
      <p className="text-sm text-subtle-foreground">
        {t("trace.sectionSubagentEmpty")}
      </p>
    );
  }
  return (
    <div className="space-y-1.5 border-l border-border-subtle pl-3">
      {omittedCount > 0 && (
        <p className="text-xs text-subtle-foreground">
          {t("trace.sectionSubagentOmitted", { count: omittedCount })}
        </p>
      )}
      {items.map((entry) => {
        const failed = entry.status === "failed";
        return (
          <div
            key={entry.itemId}
            className="flex items-start gap-2 py-1 text-sm text-foreground"
          >
            <ToolKindIcon
              kind={entry.toolKind ?? "other"}
              className={cn(
                "mt-0.5 size-3.5",
                failed
                  ? "text-destructive-surface-foreground"
                  : "text-muted-foreground",
              )}
            />
            <span
              className={cn(
                "min-w-0 flex-1 wrap-break-word font-mono text-xs",
                failed
                  ? "text-destructive-surface-foreground"
                  : "text-muted-foreground",
              )}
            >
              {formatSubagentTraceEntryLine(entry)}
            </span>
          </div>
        );
      })}
    </div>
  );
}
