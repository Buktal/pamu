/**
 * Shared updater failure banner displaying localized context, scrubbed error summary,
 * traceable Pamu Error ID, optional retry action, and a privacy-safe GitHub issue report link
 * across Settings -> About and UpdateStatusDialog.
 */

import type { DesktopUpdateState } from "@pamu/contracts";
import { AlertCircle, Bug } from "lucide-react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/Button";
import { StatusAlert } from "@/components/StatusAlert";
import {
  getUpdateErrorContextKey,
  resolveUpdaterBannerMessage,
} from "./updaterFormat";

// Returns whether the updater state carries a visible error banner payload.
export function hasUpdaterError(state: DesktopUpdateState): boolean {
  return (
    state.status === "error" ||
    state.errorId !== null ||
    state.errorContext !== null ||
    (state.messageCode !== null && state.status !== "disabled")
  );
}

// Renders recoverable updater failure details including traceable Pamu Error ID, optional report-issue link, and optional retry CTA.
export function UpdaterErrorBanner({
  state,
  testId,
  retryDisabled = false,
  onRetry,
  onReportIssue,
}: {
  state: DesktopUpdateState;
  testId: string;
  retryDisabled?: boolean;
  onRetry?: () => void;
  onReportIssue?: () => void;
}) {
  const { t } = useTranslation();
  if (!hasUpdaterError(state)) return null;

  const hasActions = Boolean(onReportIssue || (onRetry && state.canRetry));

  return (
    <StatusAlert
      tone="destructive"
      data-testid={testId}
      icon={<AlertCircle />}
      title={t(getUpdateErrorContextKey(state.errorContext))}
      className="rounded-xl px-3.5 py-2.5"
      action={
        hasActions ? (
          <>
            {onReportIssue && (
              <Button
                type="button"
                variant="outline"
                size="xs"
                data-testid={`${testId}-report-issue`}
                onClick={onReportIssue}
              >
                <Bug data-icon="inline-start" />
                {t("updater.reportIssueAction")}
              </Button>
            )}
            {onRetry && state.canRetry && (
              <Button
                type="button"
                variant="outline"
                size="xs"
                disabled={retryDisabled}
                onClick={onRetry}
              >
                {t("updater.retryCheckAction")}
              </Button>
            )}
          </>
        ) : undefined
      }
    >
      <span className="wrap-break-word text-sm">
        {resolveUpdaterBannerMessage(state, t)}
      </span>
      {state.errorId && (
        <span className="font-mono text-xs tabular-nums">
          {t("updater.errorIdLabel")}: {state.errorId}
        </span>
      )}
    </StatusAlert>
  );
}
