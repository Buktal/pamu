/**
 * Calm inline turn failure card with modal raw-detail inspection,
 * structured diagnostic clipboard copy (including Pamu Error ID), GitHub issue-report action,
 * and latest-turn retry action.
 */

import type { FailureCategory, FailureDetail } from "@pamu/contracts";
import { cn } from "cn";
import {
  AlertCircle,
  AlertTriangle,
  ArrowLeftRight,
  Bug,
  Check,
  Copy,
  FileArchive,
  FileText,
  RefreshCw,
  RotateCcw,
  Settings,
} from "lucide-react";
import { useEffect, useState } from "react";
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
} from "@/components/Overlays";
import { StatusAlert } from "@/components/StatusAlert";
import { Dialog } from "@/components/ui/dialog";
import type { SearchTargetHighlight } from "@/features/threads/timeline/timelineModel";
import type { TranslationKey } from "@/i18n";
import { useCopyFeedback } from "@/lib/clipboard";
import { formatCountdownMs, resolveRemainingRateLimitMs } from "@/lib/format";
import { openBugReport, useDialogStore } from "@/state";
import { formatFailureDiagnosticsText } from "./turnFailureModel";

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

interface CopyDiagnosticsButtonProps {
  copied: boolean;
  onClick: () => void;
  testId?: string;
}

// Shared copy-diagnostics button reused by both the inline failure card and detail modal.
function CopyDiagnosticsButton({
  copied,
  onClick,
  testId,
  variant = "ghost",
  size = "xs",
}: CopyDiagnosticsButtonProps & {
  variant?: "ghost" | "outline";
  size?: "xs" | "sm";
}) {
  const { t } = useTranslation();
  return (
    <Button
      type="button"
      variant={variant}
      size={size}
      data-testid={testId}
      onClick={onClick}
      className="gap-1.5"
    >
      {copied ? <Check className="text-success" /> : <Copy />}
      <span>
        {copied
          ? t("thread.failureDiagnosticsCopied")
          : t("thread.failureCopyDiagnostics")}
      </span>
    </Button>
  );
}

// Renders the inline action buttons (retry, recovery paths, details, copy diagnostics, bug report) on TurnFailureCard.
function TurnFailureActions({
  category,
  hasDetails,
  copied,
  canRetry,
  retryDisabled,
  canSwitchProvider,
  showProviderRecovery,
  probing,
  onOpenDetails,
  onCopyDiagnostics,
  onExportDiagnostics,
  onReportIssue,
  onRetry,
  onSwitchProvider,
  onReprobe,
  onOpenProviderSettings,
}: {
  category: FailureCategory;
  hasDetails: boolean;
  copied: boolean;
  canRetry: boolean;
  retryDisabled: boolean;
  canSwitchProvider: boolean;
  showProviderRecovery: boolean;
  probing: boolean;
  onOpenDetails: () => void;
  onCopyDiagnostics: () => void;
  onExportDiagnostics: () => void;
  onReportIssue: () => void;
  onRetry: () => void;
  onSwitchProvider?: () => void;
  onReprobe?: () => void;
  onOpenProviderSettings?: () => void;
}) {
  const { t } = useTranslation();
  const isRateLimit = category === "rate_limit";

  return (
    <div className="flex flex-wrap items-center gap-2 pl-6">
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

      {isRateLimit && canSwitchProvider && onSwitchProvider && (
        <Button
          type="button"
          variant="outline"
          size="xs"
          data-testid="turn-failure-switch-provider-button"
          onClick={onSwitchProvider}
          className="gap-1.5"
        >
          <ArrowLeftRight />
          <span>{t("usage.recoverySwitchProvider")}</span>
        </Button>
      )}

      {showProviderRecovery && onReprobe && (
        <Button
          type="button"
          variant="outline"
          size="xs"
          data-testid="turn-failure-reprobe-button"
          disabled={probing}
          onClick={onReprobe}
          className="gap-1.5"
        >
          <RefreshCw className={cn(probing && "animate-spin")} />
          <span>{t("usage.recoveryReprobe")}</span>
        </Button>
      )}

      {showProviderRecovery && onOpenProviderSettings && (
        <Button
          type="button"
          variant="ghost"
          size="xs"
          data-testid="turn-failure-provider-settings-button"
          onClick={onOpenProviderSettings}
          className="gap-1.5 text-muted-foreground hover:text-foreground"
        >
          <Settings />
          <span>{t("usage.recoveryOpenProviderSettings")}</span>
        </Button>
      )}

      {hasDetails && (
        <Button
          type="button"
          variant="ghost"
          size="xs"
          data-testid="turn-failure-details-button"
          onClick={onOpenDetails}
          className="gap-1.5 text-muted-foreground hover:text-foreground"
        >
          <FileText />
          <span>{t("thread.failureViewDetails")}</span>
        </Button>
      )}

      <CopyDiagnosticsButton
        copied={copied}
        onClick={onCopyDiagnostics}
        testId="turn-failure-copy-button"
        variant="ghost"
      />

      <Button
        type="button"
        variant="ghost"
        size="xs"
        data-testid="turn-failure-export-diagnostics-button"
        onClick={onExportDiagnostics}
        className="gap-1.5 text-muted-foreground hover:text-foreground"
      >
        <FileArchive />
        <span>{t("thread.failureExportDiagnostics")}</span>
      </Button>

      <Button
        type="button"
        variant="ghost"
        size="xs"
        data-testid="turn-failure-report-issue-button"
        onClick={onReportIssue}
        className="gap-1.5 text-muted-foreground hover:text-foreground"
      >
        <Bug />
        <span>{t("thread.failureReportIssue")}</span>
      </Button>
    </div>
  );
}

// Renders the modal dialog holding full redacted turn failure details and Error ID without causing timeline scroll jumps.
function TurnFailureDetailModal({
  open,
  onOpenChange,
  categoryName,
  detail,
  modalDetailText,
  copied,
  onCopyDiagnostics,
  onExportDiagnostics,
  onReportIssue,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  categoryName: string;
  detail: FailureDetail;
  modalDetailText: string;
  copied: boolean;
  onCopyDiagnostics: () => void;
  onExportDiagnostics: () => void;
  onReportIssue: () => void;
}) {
  const { t } = useTranslation();

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <AppDialogContent
        data-testid="turn-failure-modal"
        className="flex max-h-[85dvh] max-w-2xl flex-col gap-0 overflow-hidden p-0 sm:max-w-2xl"
      >
        <AppDialogHeader flush className="shrink-0 gap-1">
          <AppDialogTitle className="text-xl">
            {t("thread.failureModalTitle")}
          </AppDialogTitle>
          <AppDialogDescription>
            {t("thread.failureModalDescription")}
          </AppDialogDescription>
        </AppDialogHeader>

        <AppDialogBody className="flex flex-col gap-3 px-5 py-4">
          <div className="flex flex-wrap items-center gap-x-3 gap-y-1 rounded-lg bg-surface-recessed px-3 py-2 text-xs text-muted-foreground">
            <span className="font-medium text-foreground">{categoryName}</span>
            {detail.code && (
              <>
                <span aria-hidden="true">·</span>
                <span className="font-mono">{detail.code}</span>
              </>
            )}
            <span aria-hidden="true">·</span>
            <span>{t("thread.failureErrorIdLabel")}</span>
            <code
              data-testid="turn-failure-error-id"
              className="font-mono tabular-nums text-foreground"
            >
              {detail.errorId}
            </code>
          </div>

          {detail.rawDetailTruncated && (
            <StatusAlert
              tone="warning"
              density="compact"
              icon={<AlertTriangle />}
              description={t("thread.failureDetailTruncatedNotice")}
            />
          )}

          <pre className="pamu-code-body m-0 overflow-auto rounded-lg bg-surface-recessed p-3 font-mono whitespace-pre-wrap break-words text-foreground">
            {modalDetailText}
          </pre>
        </AppDialogBody>

        <AppDialogFooter flush={false} className="shrink-0">
          <CopyDiagnosticsButton
            copied={copied}
            onClick={onCopyDiagnostics}
            variant="ghost"
            size="sm"
          />
          <Button
            type="button"
            variant="ghost"
            size="sm"
            data-testid="turn-failure-modal-export-diagnostics-button"
            onClick={onExportDiagnostics}
            className="gap-1.5"
          >
            <FileArchive />
            <span>{t("thread.failureExportDiagnostics")}</span>
          </Button>
          <Button
            type="button"
            variant="ghost"
            size="sm"
            onClick={onReportIssue}
            className="gap-1.5"
          >
            <Bug />
            <span>{t("thread.failureReportIssue")}</span>
          </Button>
          <Button
            type="button"
            variant="outline"
            size="sm"
            onClick={() => onOpenChange(false)}
          >
            {t("common.close")}
          </Button>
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

// Renders the inline failure header with live 1-second rate-limit countdown, category badge, and summary.
function TurnFailureHeader({
  categoryName,
  summaryText,
  detail,
  turnTimestampMs,
  nowMs,
}: {
  categoryName: string;
  summaryText: string;
  detail: FailureDetail;
  turnTimestampMs?: number | null;
  nowMs?: number;
}) {
  const { t } = useTranslation();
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

  return (
    <div className="flex items-start gap-2.5">
      <AlertCircle className="mt-0.5 size-4 shrink-0 text-destructive-surface-foreground" />
      <div className="flex min-w-0 flex-1 flex-col gap-1">
        <div className="flex flex-wrap items-baseline gap-1.5 text-sm">
          <span className="font-medium text-foreground">{categoryName}</span>
          {detail.code && (
            <span className="font-mono text-xs text-muted-foreground">
              · {detail.code}
            </span>
          )}
          {remainingResetMs !== null && remainingResetMs > 0 && (
            <span
              data-testid="turn-failure-reset-hint"
              className="font-mono text-xs tabular-nums text-warning-surface-foreground"
            >
              ·{" "}
              {t("provider.quotaResetIn", {
                countdown: formatCountdownMs(remainingResetMs),
              })}
            </span>
          )}
        </div>
        <p className="m-0 text-sm whitespace-pre-wrap break-words text-muted-foreground">
          {summaryText}
        </p>
      </div>
    </div>
  );
}

// Renders a unified inline turn-level failure card with optional recovery actions and modal Error ID / raw detail view.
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
  const { t } = useTranslation();
  const [detailsOpen, setDetailsOpen] = useState(false);
  const [probing, setProbing] = useState(false);
  const [probeFeedback, setProbeFeedback] = useState<string | null>(null);
  const [copied, copyText] = useCopyFeedback();

  const categoryName = t(FAILURE_CATEGORY_KEYS[detail.category]);
  const summaryText = detail.summary || t("thread.turnFailedFallback");
  const modalDetailText = detail.rawDetail ?? summaryText;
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
          ? t("usage.recoveryReprobeOk")
          : t("usage.recoveryReprobeFailed", { reason: status.reason }),
      );
    } catch {
      setProbeFeedback(
        t("usage.recoveryReprobeFailed", { reason: summaryText }),
      );
    } finally {
      setProbing(false);
    }
  };

  // Copies complete structured failure diagnostics including category, summary, Pamu Error ID, and raw details.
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

  // Opens a privacy-safe prefilled GitHub bug report carrying only version, OS/packaging, and Pamu Error ID inside environment.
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
        "flex flex-col gap-2.5 rounded-xl border border-destructive/20 bg-surface px-3.5 py-2.5 text-foreground",
        searchHighlight === "active" && "ring-1 ring-ring",
        searchHighlight === "match" && "ring-1 ring-border-hover",
      )}
    >
      <TurnFailureHeader
        categoryName={categoryName}
        summaryText={summaryText}
        detail={detail}
        turnTimestampMs={turnTimestampMs}
        nowMs={nowMs}
      />

      {probeFeedback && (
        <p
          data-testid="turn-failure-probe-feedback"
          className="m-0 ml-6 rounded-lg bg-panel px-2.5 py-1.5 text-xs text-foreground"
        >
          {probeFeedback}
        </p>
      )}

      <TurnFailureActions
        category={detail.category}
        hasDetails={Boolean(modalDetailText)}
        copied={copied}
        canRetry={canRetry}
        retryDisabled={retryDisabled}
        canSwitchProvider={Boolean(recovery?.canSwitchProvider)}
        showProviderRecovery={showProviderRecovery}
        probing={probing}
        onOpenDetails={() => setDetailsOpen(true)}
        onCopyDiagnostics={handleCopyDiagnostics}
        onExportDiagnostics={handleExportDiagnostics}
        onReportIssue={handleReportIssue}
        onRetry={onRetry}
        onSwitchProvider={recovery?.onSwitchProvider}
        onReprobe={() => void handleReprobe()}
        onOpenProviderSettings={recovery?.onOpenProviderSettings}
      />

      <TurnFailureDetailModal
        open={detailsOpen}
        onOpenChange={setDetailsOpen}
        categoryName={categoryName}
        detail={detail}
        modalDetailText={modalDetailText}
        copied={copied}
        onCopyDiagnostics={handleCopyDiagnostics}
        onExportDiagnostics={handleExportDiagnostics}
        onReportIssue={handleReportIssue}
      />
    </div>
  );
}
