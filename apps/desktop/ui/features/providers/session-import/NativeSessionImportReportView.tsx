/**
 * Renders the three-state batch Native Session Import summary report (`imported / skipped / failed`)
 * with per-item permission-clamping and history-truncation badges, localized failure reasons,
 * and direct jump links to newly imported or existing converged Pamu threads.
 */

import type {
  ImportNativeSessionOutcome,
  ImportNativeSessionsResult,
} from "@pamu/contracts";
import {
  AlertCircle,
  ArrowLeft,
  ArrowUpRight,
  CheckCircle2,
  ShieldAlert,
  SkipForward,
} from "lucide-react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/Button";
import { AppDialogFooter } from "@/components/Overlays";
import { StatusBadge, type StatusBadgeTone } from "@/components/StatusBadge";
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

// Resolves the badge tone and localized status label key for one batch import outcome.
function resolveOutcomeBadge(kind: ImportNativeSessionOutcome["kind"]): {
  tone: StatusBadgeTone;
  labelKey: TranslationKey;
} {
  switch (kind) {
    case "imported":
      return {
        tone: "success",
        labelKey: "sessionImport.reportStatusImported",
      };
    case "already_imported":
      return {
        tone: "info",
        labelKey: "sessionImport.reportStatusAlreadyImported",
      };
    case "skipped":
      return {
        tone: "neutral",
        labelKey: "sessionImport.reportStatusSkipped",
      };
    case "failed":
      return {
        tone: "destructive",
        labelKey: "sessionImport.reportStatusFailed",
      };
  }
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

// Renders one outcome detail row inside the three-state batch import summary.
function OutcomeDetailRow({
  outcome,
  onJumpToThread,
}: {
  outcome: ImportNativeSessionOutcome;
  onJumpToThread: (threadId: string, workspaceId: string | null) => void;
}) {
  const { t } = useTranslation();
  const translate: SimpleTranslateFn = (key) => String(t(key));
  const badge = resolveOutcomeBadge(outcome.kind);
  const message = resolveOutcomeMessage(outcome, translate);
  const navigableThreadId = getOutcomeNavigableThreadId(outcome);
  const workspaceId = getOutcomeWorkspaceId(outcome);
  const displayTitle =
    outcome.thread?.title?.trim() ||
    formatShortNativeSessionId(outcome.nativeSessionId);

  return (
    <div
      data-testid={`import-outcome-row-${outcome.nativeSessionId}`}
      data-outcome-kind={outcome.kind}
      className="flex flex-col gap-1.5 rounded-xl border border-border-subtle bg-card px-3.5 py-3"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex min-w-0 items-center gap-2">
          <StatusBadge tone={badge.tone}>{t(badge.labelKey)}</StatusBadge>
          <span className="truncate text-sm font-medium text-foreground">
            {displayTitle}
          </span>
          <span
            title={outcome.nativeSessionId}
            className="shrink-0 font-mono text-xs text-subtle-foreground"
          >
            {formatShortNativeSessionId(outcome.nativeSessionId)}
          </span>
        </div>

        {navigableThreadId !== null && (
          <Button
            type="button"
            variant="outline"
            size="xs"
            data-testid={`import-outcome-open-${outcome.nativeSessionId}`}
            onClick={() => onJumpToThread(navigableThreadId, workspaceId)}
            className="shrink-0 gap-1 bg-surface"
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

      {outcome.kind === "imported" && (
        <div className="flex flex-wrap items-center gap-1.5 text-xs text-muted-foreground">
          <span>
            {t("sessionImport.reportRestoredTurns", {
              count: outcome.importedTurnCount,
            })}
          </span>
          {outcome.permissionClamped && (
            <StatusBadge tone="warning" className="gap-1">
              <ShieldAlert className="size-3 shrink-0" />
              <span>{t("sessionImport.reportPermissionClamped")}</span>
            </StatusBadge>
          )}
          {outcome.historyTruncated && (
            <StatusBadge tone="info">
              {t("sessionImport.reportHistoryTruncated")}
            </StatusBadge>
          )}
        </div>
      )}

      {message && <p className="text-xs text-muted-foreground">{message}</p>}
    </div>
  );
}

// Renders the aggregated three-state report (`imported / skipped / failed`) with per-item drilldown.
export function NativeSessionImportReportView({
  report,
  onJumpToThread,
  onBackToList,
  onClose,
}: NativeSessionImportReportViewProps) {
  const { t } = useTranslation();

  return (
    <div
      data-testid="native-session-import-report"
      className="flex min-h-0 flex-1 flex-col gap-4"
    >
      <div className="grid grid-cols-3 gap-2.5">
        <div
          data-testid="import-report-count-imported"
          className="flex items-center justify-between rounded-xl border border-success/30 bg-success-surface px-3.5 py-2.5 text-success-surface-foreground"
        >
          <span className="inline-flex items-center gap-1.5 text-sm font-medium">
            <CheckCircle2 className="size-4 shrink-0" />
            <span>{t("sessionImport.reportSummaryImported")}</span>
          </span>
          <span className="font-mono text-lg font-semibold tabular-nums">
            {report.importedCount}
          </span>
        </div>

        <div
          data-testid="import-report-count-skipped"
          className="flex items-center justify-between rounded-xl border border-border-subtle bg-surface px-3.5 py-2.5 text-foreground"
        >
          <span className="inline-flex items-center gap-1.5 text-sm font-medium text-muted-foreground">
            <SkipForward className="size-4 shrink-0" />
            <span>{t("sessionImport.reportSummarySkipped")}</span>
          </span>
          <span className="font-mono text-lg font-semibold tabular-nums">
            {report.skippedCount}
          </span>
        </div>

        <div
          data-testid="import-report-count-failed"
          className="flex items-center justify-between rounded-xl border border-destructive/30 bg-destructive-surface px-3.5 py-2.5 text-destructive-surface-foreground"
        >
          <span className="inline-flex items-center gap-1.5 text-sm font-medium">
            <AlertCircle className="size-4 shrink-0" />
            <span>{t("sessionImport.reportSummaryFailed")}</span>
          </span>
          <span className="font-mono text-lg font-semibold tabular-nums">
            {report.failedCount}
          </span>
        </div>
      </div>

      <div className="flex min-h-0 flex-1 flex-col gap-2 overflow-y-auto pr-1 [scrollbar-gutter:stable]">
        {report.outcomes.map((outcome) => (
          <OutcomeDetailRow
            key={outcome.nativeSessionId}
            outcome={outcome}
            onJumpToThread={onJumpToThread}
          />
        ))}
      </div>

      <AppDialogFooter className="shrink-0 sm:justify-between">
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
