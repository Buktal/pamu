/**
 * Renders the three-state batch Native Session Import summary report (`imported / skipped / failed`)
 * with an asymmetric summary strip, flat hairline-divided outcome rows, leading status icons,
 * special-status notices, and direct jump links to imported or existing Pamu threads.
 */

import type {
  ImportNativeSessionOutcome,
  ImportNativeSessionsResult,
} from "@pamu/contracts";
import { cn } from "cn";
import {
  AlertCircle,
  ArrowLeft,
  ArrowUpRight,
  CheckCircle2,
  Link2,
  ShieldAlert,
  SkipForward,
} from "lucide-react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/Button";
import { ScrollFadeViewport } from "@/components/motion";
import { AppDialogFooter } from "@/components/Overlays";
import { StatusBadge } from "@/components/StatusBadge";
import {
  isTranslationKey,
  type SimpleTranslateFn,
  type TranslationKey,
} from "@/i18n";
import {
  formatShortNativeSessionId,
  getOutcomeNavigableThreadId,
  getOutcomeWorkspaceId,
} from "./sessionImportModel";

export interface NativeSessionImportReportViewProps {
  report: ImportNativeSessionsResult;
  onJumpToThread: (threadId: string, workspaceId: string | null) => void;
  onBackToList: () => void;
  onClose: () => void;
}

// Resolves accessible status label and icon color for one batch import outcome.
function resolveOutcomeStatusMeta(kind: ImportNativeSessionOutcome["kind"]): {
  labelKey: TranslationKey;
  iconClassName: string;
} {
  switch (kind) {
    case "imported":
      return {
        labelKey: "sessionImport.reportStatusImported",
        iconClassName: "text-success-surface-foreground",
      };
    case "already_imported":
      return {
        labelKey: "sessionImport.reportStatusAlreadyImported",
        iconClassName: "text-info-surface-foreground",
      };
    case "skipped":
      return {
        labelKey: "sessionImport.reportStatusSkipped",
        iconClassName: "text-subtle-foreground",
      };
    case "failed":
      return {
        labelKey: "sessionImport.reportStatusFailed",
        iconClassName: "text-destructive-surface-foreground",
      };
  }
}

// Renders a leading semantic status icon for an outcome row instead of a title-prefix badge.
function OutcomeStatusIcon({
  kind,
  label,
}: {
  kind: ImportNativeSessionOutcome["kind"];
  label: string;
}) {
  const { iconClassName } = resolveOutcomeStatusMeta(kind);

  return (
    <span
      role="img"
      aria-label={label}
      title={label}
      className={cn("mt-0.5 inline-flex shrink-0", iconClassName)}
    >
      {kind === "imported" ? (
        <CheckCircle2 className="size-4" />
      ) : kind === "already_imported" ? (
        <Link2 className="size-4" />
      ) : kind === "failed" ? (
        <AlertCircle className="size-4" />
      ) : (
        <SkipForward className="size-4" />
      )}
    </span>
  );
}

// Resolves a localized error detail for a failed or skipped outcome from its structured failure code.
function resolveOutcomeMessage(
  outcome: ImportNativeSessionOutcome,
  translate: SimpleTranslateFn,
): string | null {
  if (outcome.failureCode) {
    const key = `errors.codes.${outcome.failureCode}`;
    if (isTranslationKey(key)) {
      return translate(key);
    }
  }
  if (outcome.message && outcome.message.trim().length > 0) {
    return outcome.message.trim();
  }
  if (outcome.kind === "already_imported") {
    return translate("sessionImport.reportAlreadyImportedHint");
  }
  if (outcome.kind === "failed") {
    return translate("sessionImport.reportImportFailedFallback");
  }
  return null;
}

// Renders one flat hairline-divided outcome detail row inside the batch import summary.
function OutcomeDetailRow({
  outcome,
  onJumpToThread,
}: {
  outcome: ImportNativeSessionOutcome;
  onJumpToThread: (threadId: string, workspaceId: string | null) => void;
}) {
  const { t } = useTranslation();
  const translate: SimpleTranslateFn = (key) => String(t(key));
  const statusMeta = resolveOutcomeStatusMeta(outcome.kind);
  const message = resolveOutcomeMessage(outcome, translate);
  const navigableThreadId = getOutcomeNavigableThreadId(outcome);
  const workspaceId = getOutcomeWorkspaceId(outcome);
  const shortId = formatShortNativeSessionId(outcome.nativeSessionId);
  const customTitle = outcome.thread?.title?.trim() || null;
  const displayTitle = customTitle ?? shortId;
  const showMetaRow = outcome.kind === "imported" || customTitle !== null;

  return (
    <div
      data-testid={`import-outcome-row-${outcome.nativeSessionId}`}
      data-outcome-kind={outcome.kind}
      className="flex items-start gap-3 px-5 py-3"
    >
      <OutcomeStatusIcon kind={outcome.kind} label={t(statusMeta.labelKey)} />

      <div className="flex min-w-0 flex-1 flex-col gap-1">
        <div className="flex items-center justify-between gap-3">
          <span
            title={customTitle ? undefined : outcome.nativeSessionId}
            className={cn(
              "truncate text-sm font-medium text-foreground",
              !customTitle && "font-mono",
            )}
          >
            {displayTitle}
          </span>

          {navigableThreadId !== null && (
            <Button
              type="button"
              variant="outline"
              size="xs"
              data-testid={`import-outcome-open-${outcome.nativeSessionId}`}
              onClick={() => onJumpToThread(navigableThreadId, workspaceId)}
              className="shrink-0 gap-1"
            >
              <span>
                {outcome.kind === "imported"
                  ? t("sessionImport.reportOpenThreadAction")
                  : t("sessionImport.reportJumpExistingAction")}
              </span>
              <ArrowUpRight className="size-3 shrink-0" />
            </Button>
          )}
        </div>

        {showMetaRow && (
          <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-muted-foreground">
            {outcome.kind === "imported" && (
              <span className="tabular-nums">
                {t("sessionImport.reportRestoredTurns", {
                  count: outcome.importedTurnCount,
                })}
              </span>
            )}
            {outcome.kind === "imported" && customTitle !== null && (
              <span aria-hidden="true" className="text-subtle-foreground">
                ·
              </span>
            )}
            {customTitle !== null && (
              <span
                title={outcome.nativeSessionId}
                className="font-mono text-subtle-foreground"
              >
                {shortId}
              </span>
            )}
            {outcome.kind === "imported" && outcome.permissionClamped && (
              <StatusBadge tone="warning" className="gap-1">
                <ShieldAlert className="size-3 shrink-0" />
                <span>{t("sessionImport.reportPermissionClamped")}</span>
              </StatusBadge>
            )}
            {outcome.kind === "imported" && outcome.historyTruncated && (
              <StatusBadge tone="info">
                {t("sessionImport.reportHistoryTruncated")}
              </StatusBadge>
            )}
          </div>
        )}

        {message && (
          <p
            className={cn(
              "text-xs leading-snug",
              outcome.kind === "failed"
                ? "text-destructive-surface-foreground"
                : "text-muted-foreground",
            )}
          >
            {message}
          </p>
        )}
      </div>
    </div>
  );
}

// Renders the aggregated three-state report (`imported / skipped / failed`) with asymmetric summary strip.
export function NativeSessionImportReportView({
  report,
  onJumpToThread,
  onBackToList,
  onClose,
}: NativeSessionImportReportViewProps) {
  const { t } = useTranslation();
  const emphasizeFailed = report.importedCount === 0 && report.failedCount > 0;

  return (
    <div
      data-testid="native-session-import-report"
      className="flex min-h-0 flex-1 flex-col"
    >
      <div className="flex flex-wrap items-center gap-x-5 gap-y-2 border-b border-border-subtle bg-surface/40 px-5 py-3.5">
        <div
          data-testid="import-report-count-imported"
          className="flex items-baseline gap-2"
        >
          <span
            className={cn(
              "font-mono font-semibold tabular-nums",
              emphasizeFailed ? "text-base" : "text-xl",
              report.importedCount > 0
                ? "text-success-surface-foreground"
                : "text-subtle-foreground",
            )}
          >
            {report.importedCount}
          </span>
          <span className="text-sm text-muted-foreground">
            {t("sessionImport.reportSummaryImported")}
          </span>
        </div>

        <span aria-hidden="true" className="h-4 w-px bg-border-subtle" />

        <div
          data-testid="import-report-count-skipped"
          className="flex items-baseline gap-2"
        >
          <span
            className={cn(
              "font-mono text-base font-semibold tabular-nums",
              report.skippedCount > 0
                ? "text-foreground"
                : "text-subtle-foreground",
            )}
          >
            {report.skippedCount}
          </span>
          <span className="text-sm text-muted-foreground">
            {t("sessionImport.reportSummarySkipped")}
          </span>
        </div>

        <span aria-hidden="true" className="h-4 w-px bg-border-subtle" />

        <div
          data-testid="import-report-count-failed"
          className="flex items-baseline gap-2"
        >
          <span
            className={cn(
              "font-mono font-semibold tabular-nums",
              emphasizeFailed ? "text-xl" : "text-base",
              report.failedCount > 0
                ? "text-destructive-surface-foreground"
                : "text-subtle-foreground",
            )}
          >
            {report.failedCount}
          </span>
          <span className="text-sm text-muted-foreground">
            {t("sessionImport.reportSummaryFailed")}
          </span>
        </div>
      </div>

      <ScrollFadeViewport className="flex min-h-0 flex-1 flex-col [scrollbar-gutter:auto]">
        <div className="divide-y divide-border-subtle/70">
          {report.outcomes.map((outcome) => (
            <OutcomeDetailRow
              key={outcome.nativeSessionId}
              outcome={outcome}
              onJumpToThread={onJumpToThread}
            />
          ))}
        </div>
      </ScrollFadeViewport>

      <AppDialogFooter flush={false} className="shrink-0 sm:justify-between">
        <Button
          type="button"
          variant="outline"
          size="default"
          data-testid="import-report-back-to-list"
          onClick={onBackToList}
        >
          <ArrowLeft data-icon="inline-start" />
          <span>{t("sessionImport.reportBackToListAction")}</span>
        </Button>

        <Button
          type="button"
          variant="outline"
          size="default"
          data-testid="import-report-close"
          onClick={onClose}
        >
          {t("sessionImport.closeAction")}
        </Button>
      </AppDialogFooter>
    </div>
  );
}
