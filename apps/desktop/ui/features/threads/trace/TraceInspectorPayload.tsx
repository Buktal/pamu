/**
 * Flat payload body renderers for the Call Trace step inspector.
 * Displays formatted JSON inputs, ANSI terminal output, Markdown prose, nested subagent traces,
 * and structured failure alerts without nested card-in-card cages.
 */

import type {
  FailureCategory,
  SubagentTraceEntry,
  Thread,
  Turn,
  TurnItemDetail,
} from "@pamu/contracts";
import { AlertCircle, Bug, Check, Copy } from "lucide-react";
import { useTranslation } from "react-i18next";
import type { TurnItemDetailEntry } from "@/agent/projection";
import { Button } from "@/components/Button";
import { MarkdownContent } from "@/components/markdown";
import { AppSpinner } from "@/components/Spinner";
import { StatusAlert } from "@/components/StatusAlert";
import { SentSelectionQuotesList } from "@/features/threads/selection-quotes";
import { AnsiOutputBox } from "@/features/threads/turn/AnsiOutputBox";
import { ToolKindIcon } from "@/features/threads/turn/ToolCallRow";
import {
  resolveReasoningDetailOverlay,
  resolveToolCallDetailOverlay,
} from "@/features/threads/turn/turnWorkModel";
import { useCopyFeedback } from "@/lib/clipboard";
import { normalizeReportableErrorId } from "@/lib/feedbackLinks";
import { formatStructuredJsonText } from "@/lib/format";
import { parsePromptSelectionQuotes } from "@/lib/selection-quotes";
import { buildThreadBugReportContext, openBugReport } from "@/state";
import {
  formatSubagentTraceEntryLine,
  type TraceStepEntry,
} from "./traceModel";

// Renders one hairline-separated labeled payload section directly on `bg-background`.
function PayloadSection({
  title,
  children,
}: {
  title: string;
  children: React.ReactNode;
}) {
  return (
    <section className="mt-5 border-t border-border-subtle pt-4">
      <h3 className="mb-2 text-sm font-medium text-muted-foreground">
        {title}
      </h3>
      {children}
    </section>
  );
}

// Renders a flat monospace code block using Pamu's synced `--code-font-size` rules.
function CodePayloadBlock({ text }: { text: string }) {
  return (
    <pre className="pamu-code-body m-0 max-h-96 overflow-auto rounded-lg border border-border-subtle bg-panel px-3.5 py-2.5 font-mono whitespace-pre-wrap break-words text-foreground">
      {text}
    </pre>
  );
}

// Renders on-demand full payload fetch status or retry action for snapshot-capped items.
function DetailFetchNotice({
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
function TraceFailureAlert({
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
  const reportableErrorId = normalizeReportableErrorId(errorId);

  return (
    <div className="mt-4 space-y-3">
      <StatusAlert
        tone="destructive"
        icon={<AlertCircle />}
        title={summary}
        description={
          reportableErrorId ? `Error ID: ${reportableErrorId}` : undefined
        }
        action={
          <div className="flex shrink-0 items-center gap-1.5">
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
          </div>
        }
      />
      {detail && <CodePayloadBlock text={detail} />}
    </div>
  );
}

// Renders chronological nested subagent tool/reasoning steps cleanly with vertical guide hairlines.
function SubagentTraceList({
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
      {items.map((entry) => (
        <div
          key={entry.itemId}
          className="flex items-start gap-2 py-1 text-sm text-foreground"
        >
          <ToolKindIcon
            kind={entry.toolKind ?? "other"}
            className="mt-0.5 size-3.5 text-muted-foreground"
          />
          <span className="min-w-0 flex-1 break-words font-mono text-xs text-muted-foreground">
            {formatSubagentTraceEntryLine(entry)}
          </span>
        </div>
      ))}
    </div>
  );
}

// Renders prompt, failure banner, references, and attachments for a `user_turn` step.
function UserTurnPayload({
  thread,
  step,
  totalTurnCount,
}: {
  thread: Thread;
  step: TraceStepEntry;
  totalTurnCount: number;
}) {
  const { t } = useTranslation();
  const parsedPrompt = parsePromptSelectionQuotes(step.turn.prompt);
  return (
    <>
      {step.turn.failure && (
        <TraceFailureAlert
          thread={thread}
          turn={step.turn}
          totalTurnCount={totalTurnCount}
          summary={step.turn.failure.summary}
          errorId={step.turn.failure.errorId}
          detail={step.turn.failure.rawDetail ?? null}
          failureCategory={step.turn.failure.category}
        />
      )}
      <PayloadSection title={t("trace.sectionPrompt")}>
        <SentSelectionQuotesList quotes={parsedPrompt.quotes} />
        {parsedPrompt.visiblePrompt ? (
          <p className="m-0 whitespace-pre-wrap break-words text-base leading-[1.65] text-foreground">
            {parsedPrompt.visiblePrompt}
          </p>
        ) : parsedPrompt.quotes.length === 0 ? (
          <p className="m-0 whitespace-pre-wrap break-words text-base leading-[1.65] text-foreground">
            {t("trace.emptyPayload")}
          </p>
        ) : null}
      </PayloadSection>
      {step.turn.references.length > 0 && (
        <PayloadSection title={t("trace.sectionReferences")}>
          <ul className="m-0 list-none space-y-1 p-0 font-mono text-sm text-muted-foreground">
            {step.turn.references.map((ref) => (
              <li key={`${ref.kind}:${ref.relativePath}`}>
                {ref.relativePath}
              </li>
            ))}
          </ul>
        </PayloadSection>
      )}
      {step.turn.attachments.length > 0 && (
        <PayloadSection title={t("trace.sectionAttachments")}>
          <ul className="m-0 list-none space-y-1 p-0 font-mono text-sm text-muted-foreground">
            {step.turn.attachments.map((att) => (
              <li key={att.id}>{att.fileName}</li>
            ))}
          </ul>
        </PayloadSection>
      )}
    </>
  );
}

// Renders command, structured JSON input, ANSI terminal output, result, and error for a `tool_call`.
function ToolCallPayload({
  thread,
  turn,
  totalTurnCount,
  item,
  detailEntry,
  onRetryDetail,
}: {
  thread: Thread;
  turn: Turn;
  totalTurnCount: number;
  item: Extract<NonNullable<TraceStepEntry["item"]>, { kind: "tool_call" }>;
  detailEntry: TurnItemDetailEntry | null;
  onRetryDetail: () => void;
}) {
  const { t } = useTranslation();
  const resolved = resolveToolCallDetailOverlay(item, detailEntry);
  const hasAny = Boolean(
    item.command ||
      resolved.input ||
      resolved.output ||
      resolved.outputSpans.length > 0 ||
      resolved.result ||
      resolved.error,
  );
  return (
    <>
      <DetailFetchNotice entry={detailEntry} onRetry={onRetryDetail} />
      {resolved.error && (
        <TraceFailureAlert
          thread={thread}
          turn={turn}
          totalTurnCount={totalTurnCount}
          summary={resolved.error}
          errorId={null}
          detail={null}
          failureCategory={null}
        />
      )}
      {item.command && (
        <PayloadSection title={t("trace.sectionCommand")}>
          <CodePayloadBlock text={`$ ${item.command}`} />
        </PayloadSection>
      )}
      {resolved.input && (
        <PayloadSection title={t("trace.sectionInput")}>
          <CodePayloadBlock text={formatStructuredJsonText(resolved.input)} />
        </PayloadSection>
      )}
      {(resolved.output || resolved.outputSpans.length > 0) && (
        <PayloadSection title={t("trace.sectionOutput")}>
          <AnsiOutputBox
            text={resolved.output ?? ""}
            spans={resolved.outputSpans}
            streaming={item.status === "running"}
            truncated={resolved.outputTruncated}
          />
        </PayloadSection>
      )}
      {resolved.result && (
        <PayloadSection title={t("trace.sectionResult")}>
          <CodePayloadBlock text={formatStructuredJsonText(resolved.result)} />
        </PayloadSection>
      )}
      {!hasAny && (
        <p className="mt-5 text-sm text-subtle-foreground">
          {t("trace.emptyPayload")}
        </p>
      )}
    </>
  );
}

// Dispatches detailed payload rendering across every trace step variant.
export function TraceInspectorPayload({
  thread,
  step,
  totalTurnCount,
  detailEntry,
  onRetryDetail,
}: {
  thread: Thread;
  step: TraceStepEntry;
  totalTurnCount: number;
  detailEntry: TurnItemDetailEntry | null;
  onRetryDetail: () => void;
}) {
  const { t } = useTranslation();
  if (step.kind === "user_turn") {
    return (
      <UserTurnPayload
        thread={thread}
        step={step}
        totalTurnCount={totalTurnCount}
      />
    );
  }
  const item = step.item;
  if (!item) return null;

  if (item.kind === "tool_call") {
    return (
      <ToolCallPayload
        thread={thread}
        turn={step.turn}
        totalTurnCount={totalTurnCount}
        item={item}
        detailEntry={detailEntry}
        onRetryDetail={onRetryDetail}
      />
    );
  }
  if (item.kind === "reasoning") {
    const resolved = resolveReasoningDetailOverlay(item, detailEntry);
    return (
      <>
        <DetailFetchNotice entry={detailEntry} onRetry={onRetryDetail} />
        {resolved.truncated && (
          <p className="mt-3 text-xs text-subtle-foreground">
            {t("trace.detailTruncatedNotice")}
          </p>
        )}
        <PayloadSection title={t("trace.sectionContent")}>
          <div className="max-w-prose whitespace-pre-wrap break-words text-base leading-[1.7] text-foreground">
            {resolved.text || t("trace.emptyPayload")}
          </div>
        </PayloadSection>
      </>
    );
  }
  if (item.kind === "assistant_text") {
    return (
      <PayloadSection title={t("trace.sectionContent")}>
        <MarkdownContent content={item.text} />
      </PayloadSection>
    );
  }
  if (item.kind === "subagent_summary") {
    return (
      <>
        {item.error && (
          <TraceFailureAlert
            thread={thread}
            turn={step.turn}
            totalTurnCount={totalTurnCount}
            summary={item.error}
            errorId={null}
            detail={null}
            failureCategory={null}
          />
        )}
        {item.promptPreview && (
          <PayloadSection title={t("trace.sectionPrompt")}>
            <p className="m-0 whitespace-pre-wrap break-words text-sm leading-[1.6] text-muted-foreground">
              {item.promptPreview}
            </p>
          </PayloadSection>
        )}
        {item.summary && (
          <PayloadSection title={t("trace.sectionResult")}>
            <MarkdownContent content={item.summary} />
          </PayloadSection>
        )}
        <PayloadSection title={t("trace.sectionSubagentTrace")}>
          <SubagentTraceList
            items={item.traceItems}
            omittedCount={item.traceOmittedCount}
          />
        </PayloadSection>
      </>
    );
  }
  if (item.kind === "failure") {
    return (
      <TraceFailureAlert
        thread={thread}
        turn={step.turn}
        totalTurnCount={totalTurnCount}
        summary={item.detail.summary}
        errorId={item.detail.errorId}
        detail={item.detail.rawDetail ?? null}
        failureCategory={item.detail.category}
      />
    );
  }
  if (item.kind === "plan_update") {
    return (
      <PayloadSection title={t("trace.sectionPlan")}>
        {item.explanation && (
          <p className="mb-2 text-sm text-muted-foreground">
            {item.explanation}
          </p>
        )}
        <ul className="m-0 list-none space-y-1.5 p-0 text-sm text-foreground">
          {item.steps.map((planStep) => (
            <li key={planStep.id} className="flex items-start gap-2">
              <span className="mt-0.5 font-mono text-xs text-subtle-foreground">
                [
                {planStep.status === "completed"
                  ? "x"
                  : planStep.status === "in_progress"
                    ? "~"
                    : " "}
                ]
              </span>
              <span>{planStep.content}</span>
            </li>
          ))}
        </ul>
      </PayloadSection>
    );
  }
  if (item.kind === "compaction") {
    return (
      <>
        {item.error && (
          <TraceFailureAlert
            thread={thread}
            turn={step.turn}
            totalTurnCount={totalTurnCount}
            summary={item.error}
            errorId={null}
            detail={null}
            failureCategory={null}
          />
        )}
        {item.summary && (
          <PayloadSection title={t("trace.sectionContent")}>
            <MarkdownContent content={item.summary} />
          </PayloadSection>
        )}
      </>
    );
  }
  return (
    <p className="mt-5 text-sm text-subtle-foreground">
      {step.preview || t("trace.emptyPayload")}
    </p>
  );
}

// Extracts a plain-text copyable representation of the currently inspected trace step.
export function extractCopyableTracePayload(
  step: TraceStepEntry,
  detail: TurnItemDetail | null | undefined,
): string {
  if (step.kind === "user_turn") return step.turn.prompt;
  const item = step.item;
  if (!item) return step.preview;
  if (item.kind === "tool_call") {
    const loaded = detail?.kind === "tool_call" ? detail : null;
    return [
      item.command ? `$ ${item.command}` : null,
      loaded?.input ?? item.input,
      loaded?.output ?? item.output,
      loaded?.result ?? item.result,
      loaded?.error ?? item.error,
    ]
      .filter(Boolean)
      .join("\n\n");
  }
  if (item.kind === "reasoning") {
    return detail?.kind === "reasoning" ? detail.text : item.text;
  }
  if (item.kind === "assistant_text") return item.text;
  if (item.kind === "subagent_summary") {
    return [item.promptPreview, item.summary, item.error]
      .filter(Boolean)
      .join("\n\n");
  }
  if (item.kind === "failure") {
    return [item.detail.summary, item.detail.errorId, item.detail.rawDetail]
      .filter(Boolean)
      .join("\n\n");
  }
  return step.preview;
}
