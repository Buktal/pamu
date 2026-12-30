/**
 * Calm inline turn failure card with structured modal detail inspection,
 * category-specific iconography, concise hairline-divided diagnostic metadata,
 * formatted raw output, and recovery actions.
 */

import type { FailureCategory, FailureDetail } from "@pamu/contracts";
import { cn } from "cn";
import {
  AlertCircle,
  ArrowLeftRight,
  Bug,
  Check,
  CheckCircle2,
  ChevronRight,
  Clock,
  Copy,
  FileArchive,
  KeyRound,
  RefreshCw,
  RotateCcw,
  Settings,
  Terminal,
  WifiOff,
} from "lucide-react";
import { type ReactNode, useEffect, useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import { probeProviderInstance } from "@/agent/client";
import { Button } from "@/components/Button";
import {
  AppDialogBody,
  AppDialogContent,
  AppDialogDescription,
  AppDialogFooter,
  AppDialogHeader,
  AppDialogTitle,
  AppTooltipContent,
  Tooltip,
  TooltipTrigger,
} from "@/components/Overlays";
import { Dialog } from "@/components/ui/dialog";
import type { SearchTargetHighlight } from "@/features/threads/timeline/timelineModel";
import type { TranslationKey } from "@/i18n";
import { useCopyFeedback } from "@/lib/clipboard";
import {
  formatCountdownMs,
  formatTurnTimestampLabel,
  resolveRemainingRateLimitMs,
} from "@/lib/format";
import { openBugReport, useDialogStore } from "@/state";
import {
  formatFailureDiagnosticsText,
  formatFailureRawDetail,
  hasDistinctRawDetail,
} from "./turnFailureModel";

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

// Renders the semantic Lucide icon matching the failure category.
function FailureCategoryIcon({
  category,
  className,
}: {
  category: FailureCategory;
  className?: string;
}) {
  const iconClass = cn(
    "size-4 shrink-0 text-destructive-surface-foreground",
    className,
  );
  switch (category) {
    case "auth":
      return <KeyRound aria-hidden="true" className={iconClass} />;
    case "rate_limit":
      return <Clock aria-hidden="true" className={iconClass} />;
    case "network":
      return <WifiOff aria-hidden="true" className={iconClass} />;
    case "process":
      return <Terminal aria-hidden="true" className={iconClass} />;
    default:
      return <AlertCircle aria-hidden="true" className={iconClass} />;
  }
}

// Renders one borderless hairline-divided metadata row inside the failure detail modal.
function FailureSpecRow({
  label,
  value,
  trailing,
}: {
  label: string;
  value: ReactNode;
  trailing?: ReactNode;
}) {
  return (
    <div className="grid grid-cols-1 gap-1 py-2 first:pt-0 last:pb-0 sm:grid-cols-[6.5rem_minmax(0,1fr)] sm:items-center sm:gap-4">
      <dt className="text-sm text-muted-foreground">{label}</dt>
      <dd className="m-0 flex min-w-0 items-center justify-between gap-2 text-sm text-foreground">
        <span className="min-w-0 break-all">{value}</span>
        {trailing}
      </dd>
    </div>
  );
}

// Builds quiet tooltipped diagnostic utilities for the top-right header of the inline failure card.
function renderFailureUtilities({
  copyLabel,
  exportLabel,
  reportLabel,
  copied,
  onCopyDiagnostics,
  onExportDiagnostics,
  onReportIssue,
}: {
  copyLabel: string;
  exportLabel: string;
  reportLabel: string;
  copied: boolean;
  onCopyDiagnostics: () => void;
  onExportDiagnostics: () => void;
  onReportIssue: () => void;
}) {
  return (
    <div className="ml-auto flex shrink-0 items-center gap-0.5 opacity-65 transition-opacity group-hover/failure:opacity-100 focus-within:opacity-100">
      <Tooltip>
        <TooltipTrigger
          data-testid="turn-failure-copy-button"
          aria-label={copyLabel}
          onClick={onCopyDiagnostics}
          render={
            <Button
              type="button"
              variant="ghost"
              size="icon-xs"
              className="text-subtle-foreground hover:text-foreground"
            />
          }
        >
          {copied ? <Check className="text-success" /> : <Copy />}
        </TooltipTrigger>
        <AppTooltipContent>{copyLabel}</AppTooltipContent>
      </Tooltip>

      <Tooltip>
        <TooltipTrigger
          data-testid="turn-failure-export-diagnostics-button"
          aria-label={exportLabel}
          onClick={onExportDiagnostics}
          render={
            <Button
              type="button"
              variant="ghost"
              size="icon-xs"
              className="text-subtle-foreground hover:text-foreground"
            />
          }
        >
          <FileArchive />
        </TooltipTrigger>
        <AppTooltipContent>{exportLabel}</AppTooltipContent>
      </Tooltip>

      <Tooltip>
        <TooltipTrigger
          data-testid="turn-failure-report-issue-button"
          aria-label={reportLabel}
          onClick={onReportIssue}
          render={
            <Button
              type="button"
              variant="ghost"
              size="icon-xs"
              className="text-subtle-foreground hover:text-foreground"
            />
          }
        >
          <Bug />
        </TooltipTrigger>
        <AppTooltipContent>{reportLabel}</AppTooltipContent>
      </Tooltip>
    </div>
  );
}

// Renders the inline action bar with at most one outlined primary recovery CTA (left) and a clean View details link (right).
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

  // Keep strictly one outlined primary CTA per card so recovery controls never compete as a row of boxes.
  const retryIsPrimary = canRetry;
  const switchIsPrimary = !retryIsPrimary && showSwitch;
  const settingsIsPrimary = !retryIsPrimary && !switchIsPrimary && showSettings;
  const reprobeIsPrimary =
    !retryIsPrimary && !switchIsPrimary && !settingsIsPrimary && showReprobe;

  const settingsButton = showSettings && onOpenProviderSettings && (
    <Button
      type="button"
      variant={settingsIsPrimary ? "outline" : "ghost"}
      size="xs"
      data-testid="turn-failure-provider-settings-button"
      onClick={onOpenProviderSettings}
      className={cn(
        "gap-1.5",
        !settingsIsPrimary && "text-muted-foreground hover:text-foreground",
      )}
    >
      <Settings />
      <span>{t("usage.recoveryOpenProviderSettings")}</span>
    </Button>
  );

  const reprobeButton = showReprobe && onReprobe && (
    <Button
      type="button"
      variant={reprobeIsPrimary ? "outline" : "ghost"}
      size="xs"
      data-testid="turn-failure-reprobe-button"
      disabled={probing}
      onClick={onReprobe}
      className={cn(
        "gap-1.5",
        !reprobeIsPrimary && "text-muted-foreground hover:text-foreground",
      )}
    >
      <RefreshCw className={cn(probing && "animate-spin")} />
      <span>{t("usage.recoveryReprobe")}</span>
    </Button>
  );

  return (
    <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1.5 pt-0.5">
      {hasPrimaryActions && (
        <div className="flex flex-wrap items-center gap-1.5">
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

          {settingsIsPrimary ? (
            <>
              {settingsButton}
              {reprobeButton}
            </>
          ) : (
            <>
              {reprobeButton}
              {settingsButton}
            </>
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

// Renders the structured inspection dialog holding hairline-divided metadata and a single recessed raw-output block.
function TurnFailureDetailModal({
  open,
  onOpenChange,
  categoryName,
  summaryText,
  detail,
  formattedDetailText,
  showSummaryInHeader,
  remainingResetMs,
  formattedTime,
  copied,
  canRetry,
  retryDisabled,
  onRetry,
  onCopyDiagnostics,
  onExportDiagnostics,
  onReportIssue,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  categoryName: string;
  summaryText: string;
  detail: FailureDetail;
  formattedDetailText: string;
  showSummaryInHeader: boolean;
  remainingResetMs: number | null;
  formattedTime: string | null;
  copied: boolean;
  canRetry: boolean;
  retryDisabled: boolean;
  onRetry: () => void;
  onCopyDiagnostics: () => void;
  onExportDiagnostics: () => void;
  onReportIssue: () => void;
}) {
  const { t } = useTranslation();
  const [idCopied, copyErrorId] = useCopyFeedback();

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <AppDialogContent
        data-testid="turn-failure-modal"
        className="flex max-h-[85dvh] max-w-2xl flex-col gap-0 overflow-hidden p-0"
      >
        <AppDialogHeader flush className="shrink-0 gap-1.5">
          <div className="flex items-center gap-2">
            <FailureCategoryIcon category={detail.category} />
            <AppDialogTitle className="text-xl">{categoryName}</AppDialogTitle>
          </div>
          {showSummaryInHeader && (
            <AppDialogDescription className="line-clamp-3">
              {summaryText}
            </AppDialogDescription>
          )}
        </AppDialogHeader>

        <AppDialogBody className="flex flex-col gap-5 px-5 py-4 [scrollbar-gutter:auto]">
          <dl className="m-0 divide-y divide-border-subtle">
            {detail.code && (
              <FailureSpecRow
                label={t("thread.failureDiagnosticsCode")}
                value={<span className="font-mono">{detail.code}</span>}
              />
            )}

            {remainingResetMs !== null && remainingResetMs > 0 && (
              <FailureSpecRow
                label={t("thread.failureResetLabel")}
                value={
                  <span className="font-mono tabular-nums text-warning-surface-foreground">
                    {t("provider.quotaResetIn", {
                      countdown: formatCountdownMs(remainingResetMs),
                    })}
                  </span>
                }
              />
            )}

            {formattedTime && (
              <FailureSpecRow
                label={t("thread.failureTimeLabel")}
                value={<span className="tabular-nums">{formattedTime}</span>}
              />
            )}

            <FailureSpecRow
              label={t("thread.failureErrorIdLabel")}
              value={
                <code
                  data-testid="turn-failure-error-id"
                  className="font-mono text-sm tabular-nums text-foreground"
                >
                  {detail.errorId}
                </code>
              }
              trailing={
                <Button
                  type="button"
                  variant="ghost"
                  size="icon-xs"
                  aria-label={
                    idCopied
                      ? t("thread.failureErrorIdCopied")
                      : t("thread.failureCopyErrorId")
                  }
                  onClick={() => void copyErrorId(detail.errorId)}
                  className="shrink-0 text-muted-foreground hover:text-foreground"
                >
                  {idCopied ? <Check className="text-success" /> : <Copy />}
                </Button>
              }
            />
          </dl>

          <section className="flex flex-col gap-2">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex items-center gap-1.5 text-sm">
                <span className="font-medium text-foreground">
                  {t("thread.failureRawOutputLabel")}
                </span>
                <span aria-hidden="true" className="text-subtle-foreground">
                  ·
                </span>
                <span className="text-xs text-subtle-foreground">
                  {t("thread.failureRedactedHint")}
                </span>
              </div>
              {detail.rawDetailTruncated && (
                <span className="text-xs text-warning-surface-foreground">
                  {t("thread.failureDetailTruncatedNotice")}
                </span>
              )}
            </div>

            <pre className="pamu-code-body m-0 max-h-80 overflow-auto rounded-lg bg-surface-recessed p-3.5 font-mono whitespace-pre-wrap break-words text-foreground">
              {formattedDetailText}
            </pre>
          </section>
        </AppDialogBody>

        <AppDialogFooter
          flush={false}
          className="shrink-0 flex-row flex-wrap items-center justify-between gap-3 sm:justify-between"
        >
          <div className="flex items-center gap-1">
            <Button
              type="button"
              variant="ghost"
              size="sm"
              data-testid="turn-failure-modal-export-diagnostics-button"
              onClick={onExportDiagnostics}
              className="gap-1.5 text-muted-foreground hover:text-foreground"
            >
              <FileArchive />
              <span>{t("thread.failureExportDiagnostics")}</span>
            </Button>
            <Button
              type="button"
              variant="ghost"
              size="sm"
              onClick={onReportIssue}
              className="gap-1.5 text-muted-foreground hover:text-foreground"
            >
              <Bug />
              <span>{t("thread.failureReportIssue")}</span>
            </Button>
          </div>

          <div className="ml-auto flex shrink-0 items-center gap-2">
            <Button
              type="button"
              variant={canRetry ? "ghost" : "outline"}
              size="sm"
              onClick={onCopyDiagnostics}
              className={cn(
                "gap-1.5",
                canRetry && "text-muted-foreground hover:text-foreground",
              )}
            >
              {copied ? <Check className="text-success" /> : <Copy />}
              <span>
                {copied
                  ? t("thread.failureDiagnosticsCopied")
                  : t("thread.failureCopyDiagnostics")}
              </span>
            </Button>
            {canRetry && (
              <Button
                type="button"
                variant="outline"
                size="sm"
                disabled={retryDisabled}
                onClick={() => {
                  onOpenChange(false);
                  onRetry();
                }}
                className="gap-1.5"
              >
                <RotateCcw />
                <span>{t("thread.failureRetryAction")}</span>
              </Button>
            )}
            <Button
              type="button"
              variant="outline"
              size="sm"
              onClick={() => onOpenChange(false)}
            >
              {t("common.close")}
            </Button>
          </div>
        </AppDialogFooter>
      </AppDialogContent>
    </Dialog>
  );
}

export interface TurnFailureRecoveryActions {
  instanceId: string;
  canSwitchProvider: boolean;
  onSwitchProvider?: () => void;
  onOpenProviderSettings?: () => void;
}

interface TurnFailureCardProps {
  detail: FailureDetail;
  canRetry: boolean;
  retryDisabled: boolean;
  onRetry: () => void;
  onReportIssue?: () => void;
  recovery?: TurnFailureRecoveryActions;
  turnTimestampMs?: number | null;
  nowMs?: number;
  targetId?: string;
  searchHighlight?: SearchTargetHighlight;
}

interface ProbeFeedbackState {
  ok: boolean;
  message: string;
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

// Renders a unified inline turn-level failure card with grouped recovery actions and structured detail inspection modal.
export function TurnFailureCard({
  detail,
  canRetry,
  retryDisabled,
  onRetry,
  onReportIssue,
  recovery,
  turnTimestampMs,
  nowMs,
  targetId,
  searchHighlight = "none",
}: TurnFailureCardProps) {
  const { t, i18n } = useTranslation();
  const [detailsOpen, setDetailsOpen] = useState(false);
  const [probing, setProbing] = useState(false);
  const [probeFeedback, setProbeFeedback] = useState<ProbeFeedbackState | null>(
    null,
  );
  const [copied, copyText] = useCopyFeedback();

  const isRateLimit = detail.category === "rate_limit";
  const hasResetWindow =
    isRateLimit &&
    (typeof detail.resetAtMs === "number" ||
      typeof detail.retryAfterMs === "number");
  const [liveNowMs, setLiveNowMs] = useState<number>(() => nowMs ?? Date.now());
  const remainingResetMs = isRateLimit
    ? resolveRemainingRateLimitMs(
        detail.resetAtMs,
        detail.retryAfterMs,
        nowMs ?? liveNowMs,
        turnTimestampMs ?? undefined,
      )
    : null;
  const shouldTick =
    nowMs === undefined &&
    hasResetWindow &&
    remainingResetMs !== null &&
    remainingResetMs > 0;

  // Display-only 1-second countdown ticker; stops automatically once the window expires.
  useEffect(() => {
    if (!shouldTick) return;
    const timer = setInterval(() => setLiveNowMs(Date.now()), 1_000);
    return () => clearInterval(timer);
  }, [shouldTick]);

  const categoryName = t(FAILURE_CATEGORY_KEYS[detail.category]);
  const summaryText = detail.summary || t("thread.turnFailedFallback");
  const rawDetailText = detail.rawDetail ?? summaryText;
  const formattedDetailText = useMemo(
    () => formatFailureRawDetail(rawDetailText),
    [rawDetailText],
  );
  const showSummaryInHeader = hasDistinctRawDetail(
    summaryText,
    detail.rawDetail,
  );
  const formattedTime = useMemo(
    () =>
      formatTurnTimestampLabel(
        turnTimestampMs,
        i18n.language,
        (time) => t("thread.turnTimestampYesterday", { time }),
        nowMs ?? liveNowMs,
      ),
    [turnTimestampMs, i18n.language, t, nowMs, liveNowMs],
  );
  const isProviderRecoverable =
    detail.category === "auth" ||
    detail.category === "network" ||
    detail.category === "process" ||
    detail.category === "provider";
  const showProviderRecovery = Boolean(recovery && isProviderRecoverable);

  // Re-probes the failed provider instance when explicitly triggered by the user.
  const handleReprobe = async () => {
    if (!recovery) return;
    setProbing(true);
    setProbeFeedback(null);
    try {
      const status = await probeProviderInstance(recovery.instanceId);
      setProbeFeedback(
        status.status === "available"
          ? { ok: true, message: t("usage.recoveryReprobeOk") }
          : {
              ok: false,
              message: t("usage.recoveryReprobeFailed", {
                reason: status.reason,
              }),
            },
      );
    } catch {
      setProbeFeedback({
        ok: false,
        message: t("usage.recoveryReprobeFailed", { reason: summaryText }),
      });
    } finally {
      setProbing(false);
    }
  };

  // Copies complete structured failure diagnostics including category, summary, Error ID, and raw details.
  const handleCopyDiagnostics = () => {
    const payload = formatFailureDiagnosticsText(detail, {
      heading: t("thread.failureDiagnosticsHeading"),
      categoryLabel: t("thread.failureDiagnosticsCategory"),
      categoryName,
      codeLabel: t("thread.failureDiagnosticsCode"),
      errorIdLabel: t("thread.failureErrorIdLabel"),
      summaryLabel: t("thread.failureDiagnosticsSummary"),
      detailLabel: t("thread.failureDiagnosticsDetail"),
      truncatedNotice: t("thread.failureDetailTruncatedNotice"),
    });
    void copyText(payload);
  };

  // Opens the offline diagnostic bundle export dialog from inline actions or the detail modal.
  const handleExportDiagnostics = () => {
    setDetailsOpen(false);
    useDialogStore.getState().setDiagnosticBundleOpen(true);
  };

  // Opens a privacy-safe prefilled GitHub bug report carrying only version, OS/packaging, and Error ID inside environment.
  const handleReportIssue = () => {
    if (onReportIssue) {
      onReportIssue();
      return;
    }
    openBugReport({
      errorId: detail.errorId,
    });
  };

  return (
    <div
      data-testid="turn-failure-card"
      data-search-target-id={targetId}
      data-failure-category={detail.category}
      className={cn(
        "group/failure flex items-start gap-3 rounded-xl border border-destructive/25 bg-surface px-4 py-3.5 text-foreground",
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
            {renderFailureUtilities({
              copyLabel: copied
                ? t("thread.failureDiagnosticsCopied")
                : t("thread.failureCopyDiagnostics"),
              exportLabel: t("thread.failureExportDiagnostics"),
              reportLabel: t("thread.failureReportIssue"),
              copied,
              onCopyDiagnostics: handleCopyDiagnostics,
              onExportDiagnostics: handleExportDiagnostics,
              onReportIssue: handleReportIssue,
            })}
          </div>
          <p
            className={cn(
              "m-0 text-sm leading-relaxed whitespace-pre-wrap break-words text-muted-foreground",
              Boolean(rawDetailText) && "line-clamp-3",
            )}
          >
            {summaryText}
          </p>
        </div>

        {probeFeedback && (
          <p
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
        )}

        <TurnFailureActions
          category={detail.category}
          hasDetails={Boolean(rawDetailText)}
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
        formattedDetailText={formattedDetailText}
        showSummaryInHeader={showSummaryInHeader}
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
