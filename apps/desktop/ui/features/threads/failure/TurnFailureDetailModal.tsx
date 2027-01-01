/**
 * Structured inspection modal and shared category iconography for turn-level failures.
 * Displays full untruncated summaries, hairline-divided diagnostic metadata, copyable error IDs,
 * redacted raw output, and a clear single-primary footer hierarchy.
 */

import type { FailureCategory, FailureDetail } from "@pamu/contracts";
import { cn } from "cn";
import {
  AlertCircle,
  Check,
  Clock,
  Copy,
  KeyRound,
  RotateCcw,
  Terminal,
  WifiOff,
} from "lucide-react";
import type { ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/Button";
import {
  AppDialogBody,
  AppDialogContent,
  AppDialogDescription,
  AppDialogFooter,
  AppDialogHeader,
  AppDialogTitle,
} from "@/components/Overlays";
import { ScrollableRegion } from "@/components/scrollable-region";
import { Dialog } from "@/components/ui/dialog";
import { useCopyFeedback } from "@/lib/clipboard";
import { formatCountdownMs } from "@/lib/format";
import { FailureDiagnosticsMenu } from "./FailureDiagnosticsMenu";

// Renders the semantic Lucide icon matching the failure category.
export function FailureCategoryIcon({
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

export interface TurnFailureDetailModalProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  categoryName: string;
  summaryText: string;
  detail: FailureDetail;
  reportableErrorId: string | null;
  formattedDetailText: string;
  hasRawDetail: boolean;
  remainingResetMs: number | null;
  formattedTime: string | null;
  copied: boolean;
  canRetry: boolean;
  retryDisabled: boolean;
  onRetry: () => void;
  onCopyDiagnostics: () => void;
  onExportDiagnostics: () => void;
  onReportIssue: () => void;
}

// Renders the structured inspection dialog holding hairline-divided metadata and a single recessed raw-output block.
export function TurnFailureDetailModal({
  open,
  onOpenChange,
  categoryName,
  summaryText,
  detail,
  reportableErrorId,
  formattedDetailText,
  hasRawDetail,
  remainingResetMs,
  formattedTime,
  copied,
  canRetry,
  retryDisabled,
  onRetry,
  onCopyDiagnostics,
  onExportDiagnostics,
  onReportIssue,
}: TurnFailureDetailModalProps) {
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
            <AppDialogTitle>{categoryName}</AppDialogTitle>
          </div>
          <AppDialogDescription className="max-h-28 overflow-y-auto whitespace-pre-wrap break-words">
            {summaryText}
          </AppDialogDescription>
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

            {reportableErrorId && (
              <FailureSpecRow
                label={t("thread.failureErrorIdLabel")}
                value={
                  <code
                    data-testid="turn-failure-error-id"
                    className="font-mono text-sm tabular-nums text-foreground"
                  >
                    {reportableErrorId}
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
                    onClick={() => void copyErrorId(reportableErrorId)}
                    className="shrink-0 text-muted-foreground hover:text-foreground"
                  >
                    {idCopied ? <Check className="text-success" /> : <Copy />}
                  </Button>
                }
              />
            )}
          </dl>

          {hasRawDetail && (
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
              <ScrollableRegion
                as="pre"
                label={t("thread.failureRawOutputLabel")}
                observeDeps={[formattedDetailText]}
                className="pamu-code-body m-0 max-h-80 overflow-auto rounded-lg bg-surface-recessed p-3.5 font-mono whitespace-pre-wrap break-words text-foreground"
              >
                {formattedDetailText}
              </ScrollableRegion>
            </section>
          )}
        </AppDialogBody>

        <AppDialogFooter
          flush={false}
          className="shrink-0 flex-row items-center justify-between gap-3 sm:justify-between"
        >
          <FailureDiagnosticsMenu
            copied={copied}
            triggerVariant="labeled"
            align="start"
            triggerTestId="turn-failure-modal-more-actions-button"
            exportTestId="turn-failure-modal-export-diagnostics-button"
            onCopyDiagnostics={onCopyDiagnostics}
            onExportDiagnostics={onExportDiagnostics}
            onReportIssue={onReportIssue}
          />

          <div className="ml-auto flex shrink-0 items-center gap-2">
            <Button
              type="button"
              variant="outline"
              size="sm"
              onClick={() => onOpenChange(false)}
            >
              {t("common.close")}
            </Button>
            {canRetry && (
              <Button
                type="button"
                variant="default"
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
          </div>
        </AppDialogFooter>
      </AppDialogContent>
    </Dialog>
  );
}
