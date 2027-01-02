/**
 * Flat payload body renderers for the Call Trace step inspector.
 * Displays formatted JSON inputs, ANSI terminal output, Markdown prose, nested subagent traces,
 * and structured failure alerts without nested card-in-card cages.
 */

import type { Thread, Turn, TurnItem } from "@pamu/contracts";
import { cn } from "cn";
import { AlertCircle, CheckCircle2, Circle } from "lucide-react";
import { useTranslation } from "react-i18next";
import type { TurnItemDetailEntry } from "@/agent/projection";
import { WorkspaceFileIcon } from "@/components/file-icon";
import { MarkdownContent } from "@/components/markdown";
import { AppSpinner } from "@/components/Spinner";
import { StatusAlert } from "@/components/StatusAlert";
import { SentSelectionQuotesList } from "@/features/threads/selection-quotes";
import { AnsiOutputBox } from "@/features/threads/turn/AnsiOutputBox";
import {
  resolveReasoningDetailOverlay,
  resolveToolCallDetailOverlay,
} from "@/features/threads/turn/turnWorkModel";
import { formatStructuredJsonText } from "@/lib/format";
import { parsePromptSelectionQuotes } from "@/lib/selection-quotes";
import {
  CodePayloadBlock,
  DetailFetchNotice,
  PayloadSection,
  SubagentTraceList,
  TraceFailureAlert,
} from "./TracePayloadSections";
import type { TraceStepEntry } from "./traceModel";

// Renders a mid-turn user steer item with its prompt, attachments, references, and optional rejection reason.
function UserSteerPayload({
  item,
}: {
  item: Extract<TurnItem, { kind: "user_steer" }>;
}) {
  const { t } = useTranslation();
  const parsed = parsePromptSelectionQuotes(item.prompt);
  const hasExtra = item.references.length > 0 || item.attachments.length > 0;
  const promptBody = (
    <>
      <SentSelectionQuotesList quotes={parsed.quotes} />
      {parsed.visiblePrompt ? (
        <p className="m-0 w-full min-w-0 whitespace-pre-wrap wrap-break-word text-base leading-[1.7] text-foreground">
          {parsed.visiblePrompt}
        </p>
      ) : parsed.quotes.length === 0 ? (
        <p className="m-0 w-full min-w-0 whitespace-pre-wrap wrap-break-word text-base leading-[1.7] text-subtle-foreground">
          {t("trace.emptyPayload")}
        </p>
      ) : null}
    </>
  );
  return (
    <>
      {item.status === "rejected" && item.reason && (
        <StatusAlert
          tone="destructive"
          icon={<AlertCircle />}
          description={item.reason}
          className="mb-3"
        />
      )}
      {hasExtra ? (
        <PayloadSection
          title={t("trace.sectionPrompt")}
          first={item.status !== "rejected" || !item.reason}
          copyText={parsed.visiblePrompt || null}
        >
          {promptBody}
        </PayloadSection>
      ) : (
        <div className="w-full min-w-0">{promptBody}</div>
      )}
      {item.references.length > 0 && (
        <PayloadSection title={t("trace.sectionReferences")}>
          <ul className="m-0 list-none space-y-1 p-0 font-mono text-sm text-muted-foreground">
            {item.references.map((ref) => (
              <li
                key={`${ref.kind}:${ref.relativePath}`}
                className="flex items-center gap-2"
              >
                <WorkspaceFileIcon
                  name={ref.relativePath}
                  kind={ref.kind === "directory" ? "directory" : "file"}
                  className="size-3.5 shrink-0"
                />
                <span className="min-w-0 truncate">{ref.relativePath}</span>
              </li>
            ))}
          </ul>
        </PayloadSection>
      )}
      {item.attachments.length > 0 && (
        <PayloadSection title={t("trace.sectionAttachments")}>
          <ul className="m-0 list-none space-y-1 p-0 font-mono text-sm text-muted-foreground">
            {item.attachments.map((att) => (
              <li key={att.id} className="flex items-center gap-2">
                <WorkspaceFileIcon
                  name={att.fileName}
                  kind="file"
                  className="size-3.5 shrink-0"
                />
                <span className="min-w-0 truncate">{att.fileName}</span>
              </li>
            ))}
          </ul>
        </PayloadSection>
      )}
    </>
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
  const hasExtraSections =
    step.turn.references.length > 0 || step.turn.attachments.length > 0;
  const promptBody = (
    <>
      <SentSelectionQuotesList quotes={parsedPrompt.quotes} />
      {parsedPrompt.visiblePrompt ? (
        <p className="m-0 w-full min-w-0 whitespace-pre-wrap wrap-break-word text-base leading-[1.7] text-foreground">
          {parsedPrompt.visiblePrompt}
        </p>
      ) : parsedPrompt.quotes.length === 0 ? (
        <p className="m-0 w-full min-w-0 whitespace-pre-wrap wrap-break-word text-base leading-[1.7] text-subtle-foreground">
          {t("trace.emptyPayload")}
        </p>
      ) : null}
    </>
  );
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
      {hasExtraSections || step.turn.failure ? (
        <PayloadSection
          title={t("trace.sectionPrompt")}
          first={!step.turn.failure}
          copyText={parsedPrompt.visiblePrompt || null}
        >
          {promptBody}
        </PayloadSection>
      ) : (
        <div className="w-full min-w-0">{promptBody}</div>
      )}
      {step.turn.references.length > 0 && (
        <PayloadSection title={t("trace.sectionReferences")}>
          <ul className="m-0 list-none space-y-1 p-0 font-mono text-sm text-muted-foreground">
            {step.turn.references.map((ref) => (
              <li
                key={`${ref.kind}:${ref.relativePath}`}
                className="flex items-center gap-2"
              >
                <WorkspaceFileIcon
                  name={ref.relativePath}
                  kind={ref.kind === "directory" ? "directory" : "file"}
                  className="size-3.5 shrink-0"
                />
                <span className="min-w-0 truncate">{ref.relativePath}</span>
              </li>
            ))}
          </ul>
        </PayloadSection>
      )}
      {step.turn.attachments.length > 0 && (
        <PayloadSection title={t("trace.sectionAttachments")}>
          <ul className="m-0 list-none space-y-1 p-0 font-mono text-sm text-muted-foreground">
            {step.turn.attachments.map((att) => (
              <li key={att.id} className="flex items-center gap-2">
                <WorkspaceFileIcon
                  name={att.fileName}
                  kind="file"
                  className="size-3.5 shrink-0"
                />
                <span className="min-w-0 truncate">{att.fileName}</span>
              </li>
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
  const sectionCount =
    Number(Boolean(item.command)) +
    Number(Boolean(resolved.input)) +
    Number(Boolean(resolved.output || resolved.outputSpans.length > 0)) +
    Number(Boolean(resolved.result));
  const collapsible = sectionCount > 1;
  const formattedInput = resolved.input
    ? formatStructuredJsonText(resolved.input)
    : null;
  const formattedResult = resolved.result
    ? formatStructuredJsonText(resolved.result)
    : null;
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
        <PayloadSection
          title={t("trace.sectionCommand")}
          first={!resolved.error}
          copyText={item.command}
          collapsible={collapsible}
        >
          <CodePayloadBlock text={`$ ${item.command}`} />
        </PayloadSection>
      )}
      {formattedInput && (
        <PayloadSection
          title={t("trace.sectionInput")}
          first={!resolved.error && !item.command}
          copyText={formattedInput}
          collapsible={collapsible}
        >
          <CodePayloadBlock text={formattedInput} />
        </PayloadSection>
      )}
      {(resolved.output || resolved.outputSpans.length > 0) && (
        <PayloadSection
          title={t("trace.sectionOutput")}
          first={!resolved.error && !item.command && !formattedInput}
          copyText={resolved.output || null}
          collapsible={collapsible}
        >
          <AnsiOutputBox
            text={resolved.output ?? ""}
            spans={resolved.outputSpans}
            streaming={item.status === "running"}
            truncated={resolved.outputTruncated}
            maxHeightClassName="max-h-[28rem]"
            className="pamu-terminal-body w-full min-w-0 border border-border-subtle bg-surface-recessed"
          />
        </PayloadSection>
      )}
      {formattedResult && (
        <PayloadSection
          title={t("trace.sectionResult")}
          first={
            !resolved.error &&
            !item.command &&
            !formattedInput &&
            !resolved.output &&
            resolved.outputSpans.length === 0
          }
          copyText={formattedResult}
          collapsible={collapsible}
        >
          <CodePayloadBlock text={formattedResult} />
        </PayloadSection>
      )}
      {!hasAny && (
        <p className="m-0 text-sm text-subtle-foreground">
          {t("trace.emptyPayload")}
        </p>
      )}
    </>
  );
}

// Renders subagent prompt, result, error, and nested trace entries.
function SubagentSummaryPayload({
  thread,
  turn,
  totalTurnCount,
  item,
}: {
  thread: Thread;
  turn: Turn;
  totalTurnCount: number;
  item: Extract<
    NonNullable<TraceStepEntry["item"]>,
    { kind: "subagent_summary" }
  >;
}) {
  const { t } = useTranslation();
  return (
    <>
      {item.error && (
        <TraceFailureAlert
          thread={thread}
          turn={turn}
          totalTurnCount={totalTurnCount}
          summary={item.error}
          errorId={null}
          detail={null}
          failureCategory={null}
        />
      )}
      {item.promptPreview && (
        <PayloadSection title={t("trace.sectionPrompt")} first={!item.error}>
          <p className="m-0 whitespace-pre-wrap wrap-break-word text-sm leading-[1.6] text-muted-foreground">
            {item.promptPreview}
          </p>
        </PayloadSection>
      )}
      {item.summary && (
        <PayloadSection
          title={t("trace.sectionResult")}
          first={!item.error && !item.promptPreview}
        >
          <MarkdownContent content={item.summary} />
        </PayloadSection>
      )}
      <PayloadSection
        title={t("trace.sectionSubagentTrace")}
        first={!item.error && !item.promptPreview && !item.summary}
      >
        <SubagentTraceList
          items={item.traceItems}
          omittedCount={item.traceOmittedCount}
        />
      </PayloadSection>
    </>
  );
}

// Renders structured plan updates inside the trace inspector.
function PlanUpdatePayload({
  item,
}: {
  item: Extract<NonNullable<TraceStepEntry["item"]>, { kind: "plan_update" }>;
}) {
  const { t } = useTranslation();
  return (
    <PayloadSection title={t("trace.sectionPlan")} first>
      {item.explanation && (
        <p className="mb-2 text-sm text-muted-foreground">{item.explanation}</p>
      )}
      <ul className="m-0 list-none space-y-1.5 p-0 text-sm text-foreground">
        {item.steps.map((planStep) => (
          <li key={planStep.id} className="flex items-start gap-2">
            {planStep.status === "completed" ? (
              <CheckCircle2
                aria-hidden="true"
                className="mt-0.5 size-3.5 shrink-0 text-success"
              />
            ) : planStep.status === "in_progress" ? (
              <AppSpinner
                aria-hidden="true"
                className="mt-0.5 size-3.5 shrink-0 text-info-surface-foreground"
              />
            ) : (
              <Circle
                aria-hidden="true"
                className="mt-0.5 size-3.5 shrink-0 text-subtle-foreground"
              />
            )}
            <span>{planStep.content}</span>
          </li>
        ))}
      </ul>
    </PayloadSection>
  );
}

// Renders compaction summary and optional failure banner.
function CompactionPayload({
  thread,
  turn,
  totalTurnCount,
  item,
}: {
  thread: Thread;
  turn: Turn;
  totalTurnCount: number;
  item: Extract<NonNullable<TraceStepEntry["item"]>, { kind: "compaction" }>;
}) {
  const { t } = useTranslation();
  return (
    <>
      {item.error && (
        <TraceFailureAlert
          thread={thread}
          turn={turn}
          totalTurnCount={totalTurnCount}
          summary={item.error}
          errorId={null}
          detail={null}
          failureCategory={null}
        />
      )}
      {item.summary &&
        (item.error ? (
          <PayloadSection title={t("trace.sectionContent")}>
            <MarkdownContent content={item.summary} />
          </PayloadSection>
        ) : (
          <div className="w-full min-w-0">
            <MarkdownContent content={item.summary} />
          </div>
        ))}
    </>
  );
}

// Renders workspace command rule audit decision, command, and matched pattern.
function RuleAuditPayload({
  item,
}: {
  item: Extract<
    NonNullable<TraceStepEntry["item"]>,
    { kind: "permission_rule_audit" }
  >;
}) {
  const { t } = useTranslation();
  const outcomeLabel =
    item.effect === "deny"
      ? t("trace.statusRuleDenied")
      : t("trace.statusRuleAllowed");
  return (
    <>
      <PayloadSection title={t("trace.ruleAuditOutcome")} first>
        <span
          className={cn(
            "text-sm font-medium",
            item.effect === "deny"
              ? "text-destructive-surface-foreground"
              : "text-foreground",
          )}
        >
          {outcomeLabel}
        </span>
      </PayloadSection>
      <PayloadSection
        title={t("trace.sectionCommand")}
        copyText={`$ ${item.command}`}
      >
        <CodePayloadBlock text={`$ ${item.command}`} />
      </PayloadSection>
      <PayloadSection
        title={t("trace.ruleAuditPattern")}
        copyText={item.pattern}
      >
        <CodePayloadBlock text={item.pattern} />
      </PayloadSection>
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

  switch (item.kind) {
    case "tool_call":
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
    case "reasoning": {
      const resolved = resolveReasoningDetailOverlay(item, detailEntry);
      return (
        <div className="w-full min-w-0">
          <DetailFetchNotice entry={detailEntry} onRetry={onRetryDetail} />
          {resolved.truncated && (
            <p className="m-0 mb-3 text-xs text-subtle-foreground">
              {t("trace.detailTruncatedNotice")}
            </p>
          )}
          <div
            data-testid="trace-reasoning-content"
            className="w-full min-w-0 whitespace-pre-wrap wrap-break-word text-base leading-[1.7] text-foreground"
          >
            {resolved.text || t("trace.emptyPayload")}
          </div>
        </div>
      );
    }
    case "assistant_text":
      return (
        <div className="w-full min-w-0">
          <MarkdownContent content={item.text} />
        </div>
      );
    case "subagent_summary":
      return (
        <SubagentSummaryPayload
          thread={thread}
          turn={step.turn}
          totalTurnCount={totalTurnCount}
          item={item}
        />
      );
    case "failure":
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
    case "plan_update":
      return <PlanUpdatePayload item={item} />;
    case "compaction":
      return (
        <CompactionPayload
          thread={thread}
          turn={step.turn}
          totalTurnCount={totalTurnCount}
          item={item}
        />
      );
    case "permission_rule_audit":
      return <RuleAuditPayload item={item} />;
    case "user_steer":
      return <UserSteerPayload item={item} />;
    default:
      return (
        <p className="m-0 text-sm text-subtle-foreground">
          {step.preview || t("trace.emptyPayload")}
        </p>
      );
  }
}
