/**
 * Grouped pull-request CI checks list for popover inspection.
 * Separates deduplicated checks into Attention (failures/action-required/cancelled),
 * In progress (pending/in-progress/queued), and collapsible Completed (collapsed by default
 * with a Show all / Show less toggle), each row carrying a semantic icon, tooltip, and external Details link.
 */
import type { PullRequestCheck, PullRequestCheckStatus } from "@pamu/contracts";
import {
  AlertTriangle,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  Clock,
  ExternalLink,
  MinusCircle,
  XCircle,
} from "lucide-react";
import { useMemo } from "react";
import { useTranslation } from "react-i18next";
import { Button, Pressable } from "@/components/Button";
import {
  AppTooltipContent,
  Tooltip,
  TooltipTrigger,
} from "@/components/Overlays";
import { AppSpinner } from "@/components/Spinner";
import { StatusBadge } from "@/components/StatusBadge";
import {
  groupPullRequestChecks,
  resolveCheckStatusMeta,
} from "./pullRequestModel";

export interface PullRequestChecksListProps {
  checks: readonly PullRequestCheck[];
  showCompleted: boolean;
  onToggleCompleted: () => void;
  onOpenExternalUrl: (url: string) => void;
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

// Renders one CI check row with semantic icon, tooltipped name, required tag, status label, and Details button.
function PullRequestCheckRow({
  check,
  onOpenExternalUrl,
}: {
  check: PullRequestCheck;
  onOpenExternalUrl: (url: string) => void;
}) {
  const { t } = useTranslation();
  const statusMeta = resolveCheckStatusMeta(check.status);
  const tooltipText = check.description?.trim()
    ? `${check.name} — ${check.description.trim()}`
    : check.name;

  return (
    <li className="flex min-w-0 items-center justify-between gap-2 rounded-lg px-2 py-1 text-sm transition-colors hover:bg-surface-hover">
      <div className="flex min-w-0 flex-1 items-center gap-2">
        <PullRequestCheckIcon status={check.status} />
        <Tooltip>
          <TooltipTrigger
            render={
              <span className="min-w-0 truncate text-sm text-foreground">
                {check.name}
              </span>
            }
          />
          <AppTooltipContent side="top">
            <span className="text-sm">{tooltipText}</span>
          </AppTooltipContent>
        </Tooltip>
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
        {check.detailsUrl && (
          <Pressable
            type="button"
            data-testid={`pr-check-details-${check.name}`}
            onClick={() => onOpenExternalUrl(check.detailsUrl as string)}
            className="inline-flex shrink-0 cursor-pointer items-center gap-0.5 text-xs font-medium text-primary-surface-foreground hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
          >
            <span>{t("pullRequests.checksDetailsAction")}</span>
            <ExternalLink className="size-3" />
          </Pressable>
        )}
      </div>
    </li>
  );
}

// Renders one titled CI checks group (`attention`, `running`, or `completed`).
function PullRequestChecksGroupSection({
  testId,
  heading,
  checks,
  onOpenExternalUrl,
}: {
  testId: string;
  heading: string;
  checks: readonly PullRequestCheck[];
  onOpenExternalUrl: (url: string) => void;
}) {
  if (checks.length === 0) return null;
  return (
    <div data-testid={testId} className="flex flex-col gap-1">
      <span className="px-2 text-xs font-medium text-muted-foreground">
        {heading}
      </span>
      <ul className="m-0 flex list-none flex-col gap-0.5 p-0">
        {checks.map((check) => (
          <PullRequestCheckRow
            key={`${check.workflowName ?? ""}:${check.name}:${check.detailsUrl ?? ""}`}
            check={check}
            onOpenExternalUrl={onOpenExternalUrl}
          />
        ))}
      </ul>
    </div>
  );
}

// Renders deduplicated PR CI checks grouped into Attention, In progress, and collapsible Completed slices.
export function PullRequestChecksList({
  checks,
  showCompleted,
  onToggleCompleted,
  onOpenExternalUrl,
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
      <div className="flex max-h-52 flex-col gap-2 overflow-y-auto [scrollbar-gutter:stable]">
        <PullRequestChecksGroupSection
          testId="pr-checks-group-attention"
          heading={t("pullRequests.checksGroupAttention", {
            count: grouped.attentionCount,
          })}
          checks={grouped.attention}
          onOpenExternalUrl={onOpenExternalUrl}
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
