/**
 * Grouped pull-request CI checks list for popover inspection.
 * Separates deduplicated checks into Attention (failures/action-required/cancelled),
 * In progress (pending/in-progress/queued), and collapsible Completed (collapsed by default
 * with a Show all / Show less toggle), supporting inline expandable failure log excerpts,
 * graceful non-Actions degradation, external Details links, and per-check Send to agent actions.
 */
import type {
  PullRequestCheck,
  PullRequestCheckLogResult,
  PullRequestCheckStatus,
} from "@pamu/contracts";
import {
  AlertCircle,
  AlertTriangle,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  Clock,
  ExternalLink,
  MinusCircle,
  RefreshCw,
  Sparkles,
  XCircle,
} from "lucide-react";
import { useMemo } from "react";
import { useTranslation } from "react-i18next";
import { Button, Pressable } from "@/components/Button";
import { GuardedActionButton } from "@/components/Overlays";
import { AppSpinner } from "@/components/Spinner";
import { StatusAlert } from "@/components/StatusAlert";
import { StatusBadge } from "@/components/StatusBadge";
import type { AgentDispatchAvailability } from "./pullRequestAgentActions";
import {
  groupPullRequestChecks,
  resolveCheckStatusMeta,
} from "./pullRequestModel";
import type { PullRequestCheckLogSlice } from "./pullRequestStoreState";

export interface PullRequestChecksListProps {
  checks: readonly PullRequestCheck[];
  showCompleted: boolean;
  expandedCheckKeys?: ReadonlySet<string>;
  getCheckLogSlice?: (check: PullRequestCheck) => PullRequestCheckLogSlice;
  agentAvailability?: AgentDispatchAvailability;
  onToggleCompleted: () => void;
  onOpenExternalUrl: (url: string) => void;
  onToggleCheckLog?: (check: PullRequestCheck) => void;
  onRetryCheckLog?: (check: PullRequestCheck) => void;
  onSendCheckToAgent?: (
    check: PullRequestCheck,
    logResult?: PullRequestCheckLogResult | null,
  ) => void;
}

// Builds a stable row key for one deduplicated CI check.
export function getPullRequestCheckRowKey(check: PullRequestCheck): string {
  return `${check.workflowName ?? ""}:${check.name}:${check.detailsUrl ?? ""}`;
}

// Renders a semantic status icon matching one CI check's normalized status.
function PullRequestCheckIcon({ status }: { status: PullRequestCheckStatus }) {
  switch (status) {
    case "success":
      return <CheckCircle2 className="size-3.5 shrink-0 text-success" />;
    case "failure":
    case "timed_out":
    case "cancelled":
      return (
        <XCircle className="size-3.5 shrink-0 text-destructive-surface-foreground" />
      );
    case "action_required":
      return (
        <AlertTriangle className="size-3.5 shrink-0 text-warning-surface-foreground" />
      );
    case "in_progress":
      return (
        <AppSpinner className="size-3.5 shrink-0 text-warning-surface-foreground" />
      );
    case "pending":
    case "queued":
      return (
        <Clock className="size-3.5 shrink-0 text-warning-surface-foreground" />
      );
    default:
      return (
        <MinusCircle className="size-3.5 shrink-0 text-muted-foreground" />
      );
  }
}

// Renders a guarded Send-to-agent button for one failing CI check.
function SendCheckButton({
  check,
  logResult,
  agentAvailability,
  onSendCheckToAgent,
}: {
  check: PullRequestCheck;
  logResult?: PullRequestCheckLogResult | null;
  agentAvailability: AgentDispatchAvailability;
  onSendCheckToAgent: (
    check: PullRequestCheck,
    logResult?: PullRequestCheckLogResult | null,
  ) => void;
}) {
  const { t } = useTranslation();
  return (
    <GuardedActionButton
      type="button"
      variant="outline"
      size="xs"
      data-testid={`pr-check-send-${check.name}`}
      disabled={agentAvailability.disabled}
      disabledReason={
        agentAvailability.reasonKey ? t(agentAvailability.reasonKey) : null
      }
      onClick={() => onSendCheckToAgent(check, logResult)}
      className="shrink-0 gap-1"
    >
      <Sparkles className="size-3" />
      <span>{t("pullRequests.sendToAgentAction")}</span>
    </GuardedActionButton>
  );
}

// Renders the expanded inline log preview (or graceful unavailable notice) under a failing check.
function PullRequestCheckLogPreview({
  check,
  logSlice,
  agentAvailability,
  onRetryCheckLog,
  onSendCheckToAgent,
}: {
  check: PullRequestCheck;
  logSlice?: PullRequestCheckLogSlice;
  agentAvailability?: AgentDispatchAvailability;
  onRetryCheckLog?: (check: PullRequestCheck) => void;
  onSendCheckToAgent?: (
    check: PullRequestCheck,
    logResult?: PullRequestCheckLogResult | null,
  ) => void;
}) {
  const { t } = useTranslation();
  const result = logSlice?.result ?? null;

  if (logSlice?.loading) {
    return (
      <div
        data-testid={`pr-check-log-loading-${check.name}`}
        className="flex items-center gap-2 rounded-md bg-surface-recessed px-2.5 py-2 text-xs text-muted-foreground"
      >
        <AppSpinner className="size-3.5 shrink-0" />
        <span>{t("pullRequests.checkLogLoading")}</span>
      </div>
    );
  }

  if (!logSlice?.loaded && !logSlice?.error && !result) {
    return (
      <div
        data-testid={`pr-check-log-idle-${check.name}`}
        className="flex items-center justify-between gap-2 rounded-md bg-surface-recessed px-2.5 py-2 text-xs text-muted-foreground"
      >
        <span>{t("pullRequests.checkLogUnavailableGeneric")}</span>
        {onRetryCheckLog && (
          <Button
            type="button"
            variant="outline"
            size="xs"
            data-testid={`pr-check-log-retry-${check.name}`}
            onClick={() => onRetryCheckLog(check)}
          >
            <RefreshCw />
            <span>{t("pullRequests.linkedThreadsRetry")}</span>
          </Button>
        )}
      </div>
    );
  }

  if (logSlice?.error) {
    return (
      <StatusAlert
        tone="destructive"
        density="compact"
        data-testid={`pr-check-log-error-${check.name}`}
        icon={<AlertCircle />}
        title={t("pullRequests.checkLogErrorTitle")}
        description={logSlice.error}
        action={
          onRetryCheckLog ? (
            <Button
              type="button"
              variant="outline"
              size="xs"
              onClick={() => onRetryCheckLog(check)}
            >
              <RefreshCw />
              <span>{t("pullRequests.linkedThreadsRetry")}</span>
            </Button>
          ) : undefined
        }
      />
    );
  }

  const unavailableKey =
    result?.unavailableReason === "non_github_actions"
      ? "pullRequests.checkLogUnavailableExternal"
      : result?.unavailableReason === "logs_expired"
        ? "pullRequests.checkLogUnavailableExpired"
        : "pullRequests.checkLogUnavailableGeneric";

  return (
    <div
      data-testid={`pr-check-log-panel-${check.name}`}
      className="flex flex-col gap-1.5 rounded-md bg-surface-recessed p-2"
    >
      {result?.available && result.excerpt ? (
        <>
          <pre
            data-testid={`pr-check-log-excerpt-${check.name}`}
            className="m-0 max-h-40 overflow-auto whitespace-pre-wrap wrap-break-word font-mono text-xs text-foreground"
          >
            {result.excerpt}
          </pre>
          {result.truncated && (
            <span className="text-xs text-subtle-foreground">
              {result.totalLines != null
                ? t("pullRequests.checkLogTruncatedNotice", {
                    totalLines: result.totalLines,
                  })
                : t("pullRequests.checkLogStreamTruncatedNotice")}
            </span>
          )}
        </>
      ) : (
        <p
          data-testid={`pr-check-log-unavailable-${check.name}`}
          className="m-0 text-xs text-muted-foreground"
        >
          {t(unavailableKey)}
        </p>
      )}

      {onSendCheckToAgent && agentAvailability && (
        <div className="flex items-center justify-end">
          <SendCheckButton
            check={check}
            logResult={result}
            agentAvailability={agentAvailability}
            onSendCheckToAgent={onSendCheckToAgent}
          />
        </div>
      )}
    </div>
  );
}

// Renders one CI check row with semantic icon, optional inline failure log disclosure, and Details button.
function PullRequestCheckRow({
  check,
  expanded,
  logSlice,
  agentAvailability,
  onOpenExternalUrl,
  onToggleCheckLog,
  onRetryCheckLog,
  onSendCheckToAgent,
}: {
  check: PullRequestCheck;
  expanded: boolean;
  logSlice?: PullRequestCheckLogSlice;
  agentAvailability?: AgentDispatchAvailability;
  onOpenExternalUrl: (url: string) => void;
  onToggleCheckLog?: (check: PullRequestCheck) => void;
  onRetryCheckLog?: (check: PullRequestCheck) => void;
  onSendCheckToAgent?: (
    check: PullRequestCheck,
    logResult?: PullRequestCheckLogResult | null,
  ) => void;
}) {
  const { t } = useTranslation();
  const detailsUrl = check.detailsUrl;
  const statusMeta = resolveCheckStatusMeta(check.status);
  const canExpandLog = check.group === "attention" && Boolean(onToggleCheckLog);
  const tooltipText = check.description?.trim()
    ? `${check.name} — ${check.description.trim()}`
    : check.name;

  return (
    <li className="flex min-w-0 flex-col gap-1.5 rounded-lg px-2 py-1 text-sm transition-colors hover:bg-surface-hover">
      <div className="flex min-w-0 items-center justify-between gap-2">
        <div className="flex min-w-0 flex-1 items-center gap-1.5">
          {canExpandLog ? (
            <Pressable
              type="button"
              data-testid={`pr-check-expand-${check.name}`}
              aria-expanded={expanded}
              title={tooltipText}
              aria-label={
                expanded
                  ? t("pullRequests.checkLogCollapseAria", { name: check.name })
                  : t("pullRequests.checkLogExpandAria", { name: check.name })
              }
              onClick={() => onToggleCheckLog?.(check)}
              className="flex min-w-0 cursor-pointer items-center gap-1.5 rounded-sm text-left text-sm text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
            >
              {expanded ? (
                <ChevronDown className="size-3.5 shrink-0 text-muted-foreground" />
              ) : (
                <ChevronRight className="size-3.5 shrink-0 text-muted-foreground" />
              )}
              <PullRequestCheckIcon status={check.status} />
              <span className="min-w-0 truncate">{check.name}</span>
            </Pressable>
          ) : (
            <>
              <PullRequestCheckIcon status={check.status} />
              <span
                title={tooltipText}
                className="min-w-0 truncate text-sm text-foreground"
              >
                {check.name}
              </span>
            </>
          )}
          {check.isRequired && (
            <StatusBadge tone="neutral" className="shrink-0">
              {t("pullRequests.checksRequiredBadge")}
            </StatusBadge>
          )}
        </div>

        <div className="flex shrink-0 items-center gap-2">
          <span className="whitespace-nowrap text-xs text-muted-foreground">
            {t(statusMeta.labelKey)}
          </span>
          {detailsUrl && (
            <Pressable
              type="button"
              data-testid={`pr-check-details-${check.name}`}
              onClick={() => onOpenExternalUrl(detailsUrl)}
              className="inline-flex shrink-0 cursor-pointer items-center gap-0.5 text-xs font-medium text-primary-surface-foreground hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
            >
              <span>{t("pullRequests.checksDetailsAction")}</span>
              <ExternalLink className="size-3" />
            </Pressable>
          )}
        </div>
      </div>

      {canExpandLog && expanded && (
        <PullRequestCheckLogPreview
          check={check}
          logSlice={logSlice}
          agentAvailability={agentAvailability}
          onRetryCheckLog={onRetryCheckLog}
          onSendCheckToAgent={onSendCheckToAgent}
        />
      )}
    </li>
  );
}

// Renders one titled CI checks group (`attention`, `running`, or `completed`).
function PullRequestChecksGroupSection({
  testId,
  heading,
  checks,
  expandedCheckKeys,
  getCheckLogSlice,
  agentAvailability,
  onOpenExternalUrl,
  onToggleCheckLog,
  onRetryCheckLog,
  onSendCheckToAgent,
}: {
  testId: string;
  heading: string;
  checks: readonly PullRequestCheck[];
  expandedCheckKeys?: ReadonlySet<string>;
  getCheckLogSlice?: (check: PullRequestCheck) => PullRequestCheckLogSlice;
  agentAvailability?: AgentDispatchAvailability;
  onOpenExternalUrl: (url: string) => void;
  onToggleCheckLog?: (check: PullRequestCheck) => void;
  onRetryCheckLog?: (check: PullRequestCheck) => void;
  onSendCheckToAgent?: (
    check: PullRequestCheck,
    logResult?: PullRequestCheckLogResult | null,
  ) => void;
}) {
  if (checks.length === 0) return null;
  return (
    <div data-testid={testId} className="flex flex-col gap-1">
      <span className="px-2 text-xs font-medium text-muted-foreground">
        {heading}
      </span>
      <ul className="m-0 flex list-none flex-col gap-0.5 p-0">
        {checks.map((check) => {
          const rowKey = getPullRequestCheckRowKey(check);
          return (
            <PullRequestCheckRow
              key={rowKey}
              check={check}
              expanded={Boolean(expandedCheckKeys?.has(rowKey))}
              logSlice={getCheckLogSlice?.(check)}
              agentAvailability={agentAvailability}
              onOpenExternalUrl={onOpenExternalUrl}
              onToggleCheckLog={onToggleCheckLog}
              onRetryCheckLog={onRetryCheckLog}
              onSendCheckToAgent={onSendCheckToAgent}
            />
          );
        })}
      </ul>
    </div>
  );
}

// Renders deduplicated PR CI checks grouped into Attention, In progress, and collapsible Completed slices.
export function PullRequestChecksList({
  checks,
  showCompleted,
  expandedCheckKeys,
  getCheckLogSlice,
  agentAvailability,
  onToggleCompleted,
  onOpenExternalUrl,
  onToggleCheckLog,
  onRetryCheckLog,
  onSendCheckToAgent,
}: PullRequestChecksListProps) {
  const { t } = useTranslation();
  const grouped = useMemo(() => groupPullRequestChecks(checks), [checks]);

  if (grouped.totalCount === 0) {
    return (
      <p
        data-testid="pr-checks-empty"
        className="m-0 px-2 py-1.5 text-xs text-muted-foreground"
      >
        {t("pullRequests.checksEmpty")}
      </p>
    );
  }

  return (
    <div className="flex flex-col gap-2">
      <div className="flex flex-col gap-2">
        <PullRequestChecksGroupSection
          testId="pr-checks-group-attention"
          heading={t("pullRequests.checksGroupAttention", {
            count: grouped.attentionCount,
          })}
          checks={grouped.attention}
          expandedCheckKeys={expandedCheckKeys}
          getCheckLogSlice={getCheckLogSlice}
          agentAvailability={agentAvailability}
          onOpenExternalUrl={onOpenExternalUrl}
          onToggleCheckLog={onToggleCheckLog}
          onRetryCheckLog={onRetryCheckLog}
          onSendCheckToAgent={onSendCheckToAgent}
        />

        <PullRequestChecksGroupSection
          testId="pr-checks-group-running"
          heading={t("pullRequests.checksGroupRunning", {
            count: grouped.runningCount,
          })}
          checks={grouped.running}
          onOpenExternalUrl={onOpenExternalUrl}
        />

        {showCompleted && (
          <PullRequestChecksGroupSection
            testId="pr-checks-group-completed"
            heading={t("pullRequests.checksGroupCompleted", {
              count: grouped.completedCount,
            })}
            checks={grouped.completed}
            onOpenExternalUrl={onOpenExternalUrl}
          />
        )}
      </div>

      {grouped.canCollapseCompleted && (
        <div className="flex items-center justify-start px-1">
          <Button
            type="button"
            variant="ghost"
            size="xs"
            data-testid="pr-checks-completed-toggle"
            aria-expanded={showCompleted}
            onClick={onToggleCompleted}
            className="text-muted-foreground hover:text-foreground"
          >
            {showCompleted ? <ChevronDown /> : <ChevronRight />}
            <span>
              {showCompleted
                ? t("pullRequests.checksShowLess")
                : t("pullRequests.checksShowAll", {
                    count: grouped.completedCount,
                  })}
            </span>
          </Button>
        </div>
      )}
    </div>
  );
}
