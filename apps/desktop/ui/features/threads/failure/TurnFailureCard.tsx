/**
 * Calm inline turn failure card pairing category-specific iconography, concise summary,
 * quiet resting utility actions, stable recovery ordering, and `TurnFailureDetailModal`.
 */

import type { FailureCategory, FailureDetail } from "@pamu/contracts";
import { cn } from "cn";
import {
  AlertCircle,
  ArrowLeftRight,
  CheckCircle2,
  ChevronRight,
  RefreshCw,
  RotateCcw,
  Settings,
} from "lucide-react";
import { useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/Button";
import type { SearchTargetHighlight } from "@/features/threads/timeline/timelineModel";
import type { SimpleTranslateFn, TranslationKey } from "@/i18n";
import { useCopyFeedback } from "@/lib/clipboard";
import {
  normalizeReportableErrorId,
  type ThreadBugReportContext,
} from "@/lib/feedbackLinks";
import {
  formatCountdownMs,
  formatStructuredJsonText,
  formatTurnTimestampLabel,
  resolveRemainingRateLimitMs,
} from "@/lib/format";
import { openBugReport, useDialogStore } from "@/state";
import { FailureDiagnosticsMenu } from "./FailureDiagnosticsMenu";
import {
  FailureCategoryIcon,
  TurnFailureDetailModal,
} from "./TurnFailureDetailModal";
import {
  formatFailureDiagnosticsText,
  hasDistinctRawDetail,
} from "./turnFailureModel";
import {
  useFailureProviderReprobe,
  useRateLimitLiveNowMs,
} from "./useFailureProviderReprobe";

/** Localized category labels indexed exhaustively by FailureCategory. */
const FAILURE_CATEGORY_KEYS: Record<FailureCategory, TranslationKey> = {
  auth: "thread.failureCategoryAuth",
  rate_limit: "thread.failureCategoryRateLimit",
  network: "thread.failureCategoryNetwork",
  provider: "thread.failureCategoryProvider",
  process: "thread.failureCategoryProcess",
  internal: "thread.failureCategoryInternal",
  unknown: "thread.failureCategoryUnknown",
};

// Renders the inline action bar with stable Settings -> Reprobe order and one outlined primary CTA.
function TurnFailureActions({
  category,
  hasDetails,
  canRetry,
  retryDisabled,
  canSwitchProvider,
  showProviderRecovery,
  probing,
  onOpenDetails,
  onRetry,
  onSwitchProvider,
  onReprobe,
  onOpenProviderSettings,
}: {
  category: FailureCategory;
  hasDetails: boolean;
  canRetry: boolean;
  retryDisabled: boolean;
  canSwitchProvider: boolean;
  showProviderRecovery: boolean;
  probing: boolean;
  onOpenDetails: () => void;
  onRetry: () => void;
  onSwitchProvider?: () => void;
  onReprobe?: () => void;
  onOpenProviderSettings?: () => void;
}) {
  const { t } = useTranslation();
  const isRateLimit = category === "rate_limit";
  const showSwitch =
    isRateLimit && canSwitchProvider && Boolean(onSwitchProvider);
  const showSettings = showProviderRecovery && Boolean(onOpenProviderSettings);
  const showReprobe = showProviderRecovery && Boolean(onReprobe);
  const hasPrimaryActions =
    canRetry || showSwitch || showSettings || showReprobe;

  if (!hasPrimaryActions && !hasDetails) {
    return null;
  }

  // Keep strictly one outlined primary CTA per card so recovery controls never compete as boxes.
  const retryIsPrimary = canRetry;
  const switchIsPrimary = !retryIsPrimary && showSwitch;
  const settingsIsPrimary = !retryIsPrimary && !switchIsPrimary && showSettings;
  const reprobeIsPrimary =
    !retryIsPrimary && !switchIsPrimary && !settingsIsPrimary && showReprobe;

  return (
    <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1.5 pt-0.5">
      {hasPrimaryActions && (
        <div className="flex flex-wrap items-center gap-2">
          {canRetry && (
            <Button
              type="button"
              variant="outline"
              size="xs"
              data-testid="turn-failure-retry-button"
              disabled={retryDisabled}
              onClick={onRetry}
              className="gap-1.5"
            >
              <RotateCcw />
              <span>{t("thread.failureRetryAction")}</span>
            </Button>
          )}

          {showSwitch && onSwitchProvider && (
            <Button
              type="button"
              variant={switchIsPrimary ? "outline" : "ghost"}
              size="xs"
              data-testid="turn-failure-switch-provider-button"
              onClick={onSwitchProvider}
              className={cn(
                "gap-1.5",
                !switchIsPrimary &&
                  "text-muted-foreground hover:text-foreground",
              )}
            >
              <ArrowLeftRight />
              <span>{t("usage.recoverySwitchProvider")}</span>
            </Button>
          )}

          {showSettings && onOpenProviderSettings && (
            <Button
              type="button"
              variant={settingsIsPrimary ? "outline" : "ghost"}
              size="xs"
              data-testid="turn-failure-provider-settings-button"
              onClick={onOpenProviderSettings}
              className={cn(
                "gap-1.5",
                !settingsIsPrimary &&
                  "text-muted-foreground hover:text-foreground",
              )}
            >
              <Settings />
              <span>{t("usage.recoveryOpenProviderSettings")}</span>
            </Button>
          )}

          {showReprobe && onReprobe && (
            <Button
              type="button"
              variant={reprobeIsPrimary ? "outline" : "ghost"}
              size="xs"
              data-testid="turn-failure-reprobe-button"
              disabled={probing}
              onClick={onReprobe}
              className={cn(
                "gap-1.5",
                !reprobeIsPrimary &&
                  "text-muted-foreground hover:text-foreground",
              )}
            >
              <RefreshCw className={cn(probing && "animate-spin")} />
              <span>{t("usage.recoveryReprobe")}</span>
            </Button>
          )}
        </div>
      )}

      {hasDetails && (
        <Button
          type="button"
          variant="ghost"
          size="xs"
          data-testid="turn-failure-details-button"
          onClick={onOpenDetails}
          className="ml-auto gap-1 text-muted-foreground hover:text-foreground"
        >
          <span>{t("thread.failureViewDetails")}</span>
          <ChevronRight className="size-3.5" />
        </Button>
      )}
    </div>
  );
}

export interface TurnFailureRecoveryActions {
  instanceId: string;
  canSwitchProvider: boolean;
  onSwitchProvider?: () => void;
  onOpenProviderSettings?: () => void;
}

export interface TurnFailureCardProps {
  detail: FailureDetail;
  turnId?: string;
  canRetry: boolean;
  retryDisabled: boolean;
  onRetry: () => void;
  onReportIssue?: () => void;
  bugReportContext?: ThreadBugReportContext;
  recovery?: TurnFailureRecoveryActions;
  turnTimestampMs?: number | null;
  nowMs?: number;
  targetId?: string;
  searchHighlight?: SearchTargetHighlight;
}

// Renders the inline failure title line with category name and optional code or active rate-limit countdown.
function TurnFailureHeading({
  categoryName,
  detail,
  remainingResetMs,
}: {
  categoryName: string;
  detail: FailureDetail;
  remainingResetMs: number | null;
}) {
  const { t } = useTranslation();

  return (
    <div className="flex min-w-0 flex-wrap items-baseline gap-x-1.5 gap-y-0.5 text-sm">
      <span className="font-medium text-foreground">{categoryName}</span>
      {detail.code && (
        <>
          <span aria-hidden="true" className="text-subtle-foreground">
            ·
          </span>
          <span className="font-mono text-xs text-subtle-foreground">
            {detail.code}
          </span>
        </>
      )}
      {remainingResetMs !== null && remainingResetMs > 0 && (
        <>
          <span aria-hidden="true" className="text-subtle-foreground">
            ·
          </span>
          <span
            data-testid="turn-failure-reset-hint"
            className="font-mono text-xs tabular-nums text-warning-surface-foreground"
          >
            {t("provider.quotaResetIn", {
              countdown: formatCountdownMs(remainingResetMs),
            })}
          </span>
        </>
      )}
    </div>
  );
}

// Renders the inline status feedback emitted after a manual provider reprobe.
function TurnFailureProbeFeedback({
  probeFeedback,
}: {
  probeFeedback: { ok: boolean; message: string } | null;
}) {
  if (!probeFeedback) return null;
  return (
    <p
      role={probeFeedback.ok ? "status" : "alert"}
      data-testid="turn-failure-probe-feedback"
      className={cn(
        "m-0 flex items-center gap-1.5 text-xs",
        probeFeedback.ok
          ? "text-success-surface-foreground"
          : "text-destructive-surface-foreground",
      )}
    >
      {probeFeedback.ok ? (
        <CheckCircle2 aria-hidden="true" className="size-3.5 shrink-0" />
      ) : (
        <AlertCircle aria-hidden="true" className="size-3.5 shrink-0" />
      )}
      <span>{probeFeedback.message}</span>
    </p>
  );
}

// Formats diagnostic clipboard text for a failed turn using active locale copy.
function buildFailureDiagnosticsCopy(
  detail: TurnFailureCardProps["detail"],
  categoryName: string,
  reportableErrorId: string | null,
  t: SimpleTranslateFn,
): string {
  return formatFailureDiagnosticsText(
    detail,
    {
      heading: t("thread.failureDiagnosticsHeading"),
      categoryLabel: t("thread.failureDiagnosticsCategory"),
      categoryName,
      codeLabel: t("thread.failureDiagnosticsCode"),
      errorIdLabel: t("thread.failureErrorIdLabel"),
      summaryLabel: t("thread.failureDiagnosticsSummary"),
      detailLabel: t("thread.failureDiagnosticsDetail"),
      truncatedNotice: t("thread.failureDetailTruncatedNotice"),
    },
    reportableErrorId,
  );
}

// Renders a unified inline turn-level failure card with grouped recovery actions and detail inspection modal.
export function TurnFailureCard({
  detail,
  turnId,
  canRetry,
  retryDisabled,
  onRetry,
  onReportIssue,
  bugReportContext,
  recovery,
  turnTimestampMs,
  nowMs,
  targetId,
  searchHighlight = "none",
}: TurnFailureCardProps) {
  const { t, i18n } = useTranslation();
  const [detailsOpen, setDetailsOpen] = useState(false);
  const [copied, copyText] = useCopyFeedback();

  const isRateLimit = detail.category === "rate_limit";
  const hasResetWindow =
    isRateLimit &&
    (typeof detail.resetAtMs === "number" ||
      typeof detail.retryAfterMs === "number");
  const initialRemaining = isRateLimit
    ? resolveRemainingRateLimitMs(
        detail.resetAtMs,
        detail.retryAfterMs,
        nowMs ?? Date.now(),
        turnTimestampMs ?? undefined,
      )
    : null;
  const effectiveNowMs = useRateLimitLiveNowMs(
    nowMs,
    hasResetWindow,
    initialRemaining,
  );
  const remainingResetMs = isRateLimit
    ? resolveRemainingRateLimitMs(
        detail.resetAtMs,
        detail.retryAfterMs,
        effectiveNowMs,
        turnTimestampMs ?? undefined,
      )
    : null;

  const categoryName = t(FAILURE_CATEGORY_KEYS[detail.category]);
  const summaryText = detail.summary || t("thread.turnFailedFallback");
  const { probing, probeFeedback, handleReprobe } = useFailureProviderReprobe({
    instanceId: recovery?.instanceId ?? null,
    summaryText,
    reprobeOkMessage: t("usage.recoveryReprobeOk"),
    formatReprobeFailed: (reason) =>
      t("usage.recoveryReprobeFailed", { reason }),
  });
  const hasRawDetail = hasDistinctRawDetail(summaryText, detail.rawDetail);
  const formattedDetailText = useMemo(
    () =>
      hasRawDetail && detail.rawDetail
        ? formatStructuredJsonText(detail.rawDetail)
        : "",
    [hasRawDetail, detail.rawDetail],
  );
  const reportableErrorId = normalizeReportableErrorId(detail.errorId, turnId);
  const hasModalDetails = hasRawDetail || reportableErrorId !== null;
  const formattedTime = useMemo(
    () =>
      formatTurnTimestampLabel(
        turnTimestampMs,
        i18n.language,
        (time) => t("thread.turnTimestampYesterday", { time }),
        effectiveNowMs,
      ),
    [turnTimestampMs, i18n.language, t, effectiveNowMs],
  );
  const showProviderRecovery = Boolean(
    recovery &&
      (detail.category === "auth" ||
        detail.category === "network" ||
        detail.category === "process" ||
        detail.category === "provider"),
  );
  const handleCopyDiagnostics = () =>
    void copyText(
      buildFailureDiagnosticsCopy(detail, categoryName, reportableErrorId, t),
    );
  const handleExportDiagnostics = () => {
    setDetailsOpen(false);
    useDialogStore.getState().setDiagnosticBundleOpen(true);
  };
  const handleReportIssue = () => {
    if (onReportIssue) {
      onReportIssue();
      return;
    }
    openBugReport({
      errorId: reportableErrorId,
      threadContext: bugReportContext
        ? { ...bugReportContext, errorId: reportableErrorId }
        : undefined,
    });
  };

  return (
    <div
      data-testid="turn-failure-card"
      data-search-target-id={targetId}
      data-failure-category={detail.category}
      className={cn(
        "flex items-start gap-3 rounded-xl border border-destructive/25 bg-surface px-4 py-3.5 text-foreground",
        searchHighlight === "active" && "ring-1 ring-ring",
        searchHighlight === "match" && "ring-1 ring-border-hover",
      )}
    >
      <FailureCategoryIcon category={detail.category} className="mt-0.5" />
      <div className="flex min-w-0 flex-1 flex-col gap-2.5">
        <div className="flex min-w-0 flex-col gap-1">
          <div className="flex items-center justify-between gap-2">
            <TurnFailureHeading
              categoryName={categoryName}
              detail={detail}
              remainingResetMs={remainingResetMs}
            />
            <FailureDiagnosticsMenu
              copied={copied}
              triggerVariant="icon"
              align="end"
              triggerTestId="turn-failure-more-actions-button"
              copyTestId="turn-failure-copy-button"
              exportTestId="turn-failure-export-diagnostics-button"
              reportTestId="turn-failure-report-issue-button"
              onCopyDiagnostics={handleCopyDiagnostics}
              onExportDiagnostics={handleExportDiagnostics}
              onReportIssue={handleReportIssue}
            />
          </div>
          <p
            className={cn(
              "m-0 text-sm leading-relaxed whitespace-pre-wrap wrap-break-word text-muted-foreground",
              hasRawDetail && "line-clamp-3",
            )}
          >
            {summaryText}
          </p>
        </div>
        <TurnFailureProbeFeedback probeFeedback={probeFeedback} />
        <TurnFailureActions
          category={detail.category}
          hasDetails={hasModalDetails}
          canRetry={canRetry}
          retryDisabled={retryDisabled}
          canSwitchProvider={Boolean(recovery?.canSwitchProvider)}
          showProviderRecovery={showProviderRecovery}
          probing={probing}
          onOpenDetails={() => setDetailsOpen(true)}
          onRetry={onRetry}
          onSwitchProvider={recovery?.onSwitchProvider}
          onReprobe={() => void handleReprobe()}
          onOpenProviderSettings={recovery?.onOpenProviderSettings}
        />
      </div>
      <TurnFailureDetailModal
        open={detailsOpen}
        onOpenChange={setDetailsOpen}
        categoryName={categoryName}
        summaryText={summaryText}
        detail={detail}
        reportableErrorId={reportableErrorId}
        formattedDetailText={formattedDetailText}
        hasRawDetail={hasRawDetail}
        remainingResetMs={remainingResetMs}
        formattedTime={formattedTime}
        copied={copied}
        canRetry={canRetry}
        retryDisabled={retryDisabled}
        onRetry={onRetry}
        onCopyDiagnostics={handleCopyDiagnostics}
        onExportDiagnostics={handleExportDiagnostics}
        onReportIssue={handleReportIssue}
      />
    </div>
  );
}
