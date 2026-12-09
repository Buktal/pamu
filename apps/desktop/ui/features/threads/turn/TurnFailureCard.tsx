/**
 * Calm inline turn failure card with modal raw-detail inspection,
 * structured diagnostic clipboard copy (including Pamu Error ID), GitHub issue-report action,
 * and latest-turn retry action.
 */

import type { FailureCategory, FailureDetail } from "@pamu/contracts";
import {
  AlertCircle,
  AlertTriangle,
  Bug,
  Check,
  Copy,
  FileText,
  RotateCcw,
} from "lucide-react";
import { useState } from "react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/Button";
import {
  AppDialogContent,
  AppDialogDescription,
  AppDialogTitle,
} from "@/components/Overlays";
import { StatusAlert } from "@/components/StatusAlert";
import { StatusBadge } from "@/components/StatusBadge";
import { Dialog, DialogHeader } from "@/components/ui/dialog";
import { openBugReport } from "@/features/shell/diagnostics";
import {
  formatCountdownMs,
  resolveRemainingRateLimitMs,
} from "@/features/usage";
import type { TranslationKey } from "@/i18n";
import { useCopyFeedback } from "@/lib/useCopyFeedback";
import { cn } from "@/lib/utils";
import { useModalScope } from "@/state";
import type { SearchTargetHighlight } from "../timeline/timelineModel";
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
}: CopyDiagnosticsButtonProps) {
  const { t } = useTranslation();
  return (
    <Button
      type="button"
      variant="secondary"
      size="xs"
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

// Renders the inline action buttons (details, copy diagnostics, GitHub bug report, retry) on TurnFailureCard.
function TurnFailureActions({
  hasDetails,
  copied,
  canRetry,
  retryDisabled,
  onOpenDetails,
  onCopyDiagnostics,
  onReportIssue,
  onRetry,
}: {
  hasDetails: boolean;
  copied: boolean;
  canRetry: boolean;
  retryDisabled: boolean;
  onOpenDetails: () => void;
  onCopyDiagnostics: () => void;
  onReportIssue: () => void;
  onRetry: () => void;
}) {
  const { t } = useTranslation();

  return (
    <div className="flex flex-wrap items-center gap-2 pl-6">
      {hasDetails && (
        <Button
          type="button"
          variant="secondary"
          size="xs"
          data-testid="turn-failure-details-button"
          onClick={onOpenDetails}
          className="gap-1.5"
        >
          <FileText />
          <span>{t("thread.failureViewDetails")}</span>
        </Button>
      )}

      <CopyDiagnosticsButton
        copied={copied}
        onClick={onCopyDiagnostics}
        testId="turn-failure-copy-button"
      />

      <Button
        type="button"
        variant="secondary"
        size="xs"
        data-testid="turn-failure-report-issue-button"
        onClick={onReportIssue}
        className="gap-1.5"
      >
        <Bug />
        <span>{t("thread.failureReportIssue")}</span>
      </Button>

      {canRetry && (
        <Button
          type="button"
          variant="secondary"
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
    </div>
  );
}

// Renders the modal dialog holding full redacted turn failure details without causing timeline scroll jumps.
function TurnFailureDetailModal({
  open,
  onOpenChange,
  categoryName,
  detail,
  modalDetailText,
  copied,
  onCopyDiagnostics,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  categoryName: string;
  detail: FailureDetail;
  modalDetailText: string;
  copied: boolean;
  onCopyDiagnostics: () => void;
}) {
  const { t } = useTranslation();
  useModalScope("turn-failure-detail", open);

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <AppDialogContent data-testid="turn-failure-modal" className="max-w-2xl">
        <DialogHeader className="gap-1.5">
          <AppDialogTitle className="text-ui-lg">
            {t("thread.failureModalTitle")}
          </AppDialogTitle>
          <AppDialogDescription>
            {t("thread.failureModalDescription")}
          </AppDialogDescription>
        </DialogHeader>

        <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-border-subtle bg-surface px-3 py-2 text-ui-xs text-muted-foreground">
          <div className="flex flex-wrap items-center gap-2">
            <span className="font-medium text-foreground">{categoryName}</span>
            <span>{t("thread.failureErrorIdLabel")}</span>
            <code className="font-mono tabular-nums text-foreground">
              {detail.errorId}
            </code>
          </div>
          <CopyDiagnosticsButton copied={copied} onClick={onCopyDiagnostics} />
        </div>

        {detail.rawDetailTruncated && (
          <StatusAlert
            tone="warning"
            density="compact"
            icon={<AlertTriangle />}
            description={t("thread.failureDetailTruncatedNotice")}
          />
        )}

        <pre className="pamu-code-body m-0 max-h-[55vh] overflow-auto rounded-xl border border-border-subtle bg-panel p-3 font-mono whitespace-pre-wrap break-words text-foreground">
          {modalDetailText}
        </pre>
      </AppDialogContent>
    </Dialog>
  );
}

interface TurnFailureCardProps {
  detail: FailureDetail;
  canRetry: boolean;
  retryDisabled: boolean;
  onRetry: () => void;
  onReportIssue?: () => void;
  targetId?: string;
  searchHighlight?: SearchTargetHighlight;
}

// Renders the inline failure header: severity category badge, optional code, summary, and Pamu Error ID.
function TurnFailureHeader({
  categoryName,
  summaryText,
  detail,
}: {
  categoryName: string;
  summaryText: string;
  detail: FailureDetail;
}) {
  const { t } = useTranslation();
  const remainingResetMs =
    detail.category === "rate_limit"
      ? resolveRemainingRateLimitMs(
          detail.resetAtMs,
          detail.retryAfterMs,
          Date.now(),
        )
      : null;

  return (
    <div className="flex items-start gap-2.5">
      <AlertCircle className="mt-0.5 size-4 shrink-0 text-destructive" />
      <div className="flex min-w-0 flex-1 flex-col gap-1">
        <div className="flex flex-wrap items-center gap-1.5">
          <StatusBadge tone="destructive" className="border-0">
            {categoryName}
          </StatusBadge>
          {detail.code && (
            <span className="font-mono text-ui-xs text-muted-foreground">
              {detail.code}
            </span>
          )}
          {remainingResetMs !== null && remainingResetMs > 0 && (
            <span
              data-testid="turn-failure-reset-hint"
              className="rounded-full bg-warning-surface px-2 py-0.5 font-mono text-ui-xs tabular-nums text-warning-surface-foreground"
            >
              {t("usage.runtimeResetIn", {
                countdown: formatCountdownMs(remainingResetMs),
              })}
            </span>
          )}
        </div>
        <p className="m-0 text-ui-control whitespace-pre-wrap break-words text-foreground">
          {summaryText}
        </p>
        <div className="flex flex-wrap items-center gap-1.5 text-ui-xs text-muted-foreground">
          <span>{t("thread.failureErrorIdLabel")}</span>
          <code
            data-testid="turn-failure-error-id"
            className="rounded-sm bg-markdown-inline-code px-1.5 py-0.5 font-mono text-ui-xs tabular-nums text-foreground"
          >
            {detail.errorId}
          </code>
        </div>
      </div>
    </div>
  );
}

// Renders a turn-level failure banner inline, keeping full raw details inside a modal dialog to avoid scroll jumps.
export function TurnFailureCard({
  detail,
  canRetry,
  retryDisabled,
  onRetry,
  onReportIssue,
  targetId,
  searchHighlight = "none",
}: TurnFailureCardProps) {
  const { t } = useTranslation();
  const [detailsOpen, setDetailsOpen] = useState(false);
  const [copied, copyText] = useCopyFeedback();

  const categoryName = t(FAILURE_CATEGORY_KEYS[detail.category]);
  const summaryText = detail.summary || t("thread.turnFailedFallback");
  // Offer the details modal whenever redacted raw details exist or summary itself is long/multi-line.
  const modalDetailText =
    detail.rawDetail ??
    (summaryText.includes("\n") || summaryText.length > 200
      ? summaryText
      : null);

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

  // Opens a privacy-safe prefilled GitHub bug report carrying only version, environment, area, and Pamu Error ID.
  const handleReportIssue = () => {
    if (onReportIssue) {
      onReportIssue();
      return;
    }
    openBugReport({
      area: "Thread & Turn Execution",
      errorId: detail.errorId,
    });
  };

  return (
    <div
      data-testid="turn-failure-card"
      data-search-target-id={targetId}
      data-failure-category={detail.category}
      className={cn(
        "flex flex-col gap-2.5 rounded-xl border border-border bg-surface px-3.5 py-2.5 text-foreground",
        searchHighlight === "active" && "ring-1 ring-ring",
        searchHighlight === "match" && "ring-1 ring-border-hover",
      )}
    >
      <TurnFailureHeader
        categoryName={categoryName}
        summaryText={summaryText}
        detail={detail}
      />

      <TurnFailureActions
        hasDetails={Boolean(modalDetailText)}
        copied={copied}
        canRetry={canRetry}
        retryDisabled={retryDisabled}
        onOpenDetails={() => setDetailsOpen(true)}
        onCopyDiagnostics={handleCopyDiagnostics}
        onReportIssue={handleReportIssue}
        onRetry={onRetry}
      />

      {modalDetailText && (
        <TurnFailureDetailModal
          open={detailsOpen}
          onOpenChange={setDetailsOpen}
          categoryName={categoryName}
          detail={detail}
          modalDetailText={modalDetailText}
          copied={copied}
          onCopyDiagnostics={handleCopyDiagnostics}
        />
      )}
    </div>
  );
}
