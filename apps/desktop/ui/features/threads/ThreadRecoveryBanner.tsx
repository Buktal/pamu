/**
 * Docked recovery card shown when a thread's latest turn was interrupted by Pamu exit or restart,
 * plus the subtle provenance strip shown on read-only imported native CLI sessions.
 * Explains expired approvals and native session status, requiring explicit user confirmation before resuming.
 */
import type { Thread } from "@pamu/contracts";
import { Download, History, Play, X } from "lucide-react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/Button";
import { StatusBadge } from "@/components/StatusBadge";
import { Spinner } from "@/components/ui/spinner";
import { providerDisplayLabel } from "@/lib/providerLabel";
import type { ThreadRecoveryBannerModel } from "./submission/recoveryModel";

interface ThreadRecoveryBannerProps {
  recovery: ThreadRecoveryBannerModel;
  workspaceMissing: boolean;
  isConfirming: boolean;
  onConfirmContinue: () => void;
  onDismiss: () => void;
}

// Docked post-restart confirmation card placed above the composer so interrupted work never resumes automatically.
export function ThreadRecoveryBanner({
  recovery,
  workspaceMissing,
  isConfirming,
  onConfirmContinue,
  onDismiss,
}: ThreadRecoveryBannerProps) {
  const { t } = useTranslation();

  return (
    <div className="shrink-0 px-6 pb-3">
      <div className="mx-auto flex w-full max-w-3xl flex-col gap-2.5 rounded-2xl border border-warning bg-warning-surface px-4 py-3 text-warning-surface-foreground">
        <div className="flex items-start justify-between gap-3">
          <div className="flex min-w-0 items-start gap-2.5">
            <History className="mt-0.5 size-4 shrink-0 text-warning" />
            <div className="flex min-w-0 flex-col gap-1">
              <div className="flex flex-wrap items-center gap-2">
                <span className="text-sm font-semibold text-warning-surface-foreground">
                  {t("recovery.bannerTitle")}
                </span>
                <StatusBadge
                  tone="neutral"
                  className="bg-card font-normal text-card-foreground"
                >
                  {recovery.hasNativeSession
                    ? t("recovery.nativeSessionReady")
                    : t("recovery.nativeSessionPending")}
                </StatusBadge>
              </div>
              <p className="text-sm text-warning-surface-foreground">
                {recovery.wasNeverStarted
                  ? t("recovery.neverStartedDescription")
                  : t("recovery.interruptedDescription")}
              </p>
            </div>
          </div>

          <Button
            type="button"
            variant="ghost"
            size="icon-xs"
            aria-label={t("recovery.dismissAction")}
            disabled={isConfirming}
            onClick={onDismiss}
            className="shrink-0 text-warning-surface-foreground hover:bg-surface-hover"
          >
            <X />
          </Button>
        </div>

        <div className="flex flex-wrap items-center justify-end gap-2">
          <Button
            type="button"
            variant="outline"
            size="sm"
            disabled={isConfirming}
            onClick={onDismiss}
            className="bg-card text-card-foreground"
          >
            {t("recovery.laterAction")}
          </Button>
          <Button
            type="button"
            size="sm"
            disabled={workspaceMissing || isConfirming}
            onClick={onConfirmContinue}
            className="gap-1.5"
          >
            {isConfirming ? (
              <>
                <Spinner />
                <span>{t("recovery.confirmingAction")}</span>
              </>
            ) : (
              <>
                <Play className="fill-current" />
                <span>
                  {recovery.wasNeverStarted
                    ? t("recovery.resendAction")
                    : t("recovery.continueAction")}
                </span>
              </>
            )}
          </Button>
        </div>
      </div>
    </div>
  );
}

// Quiet provenance strip indicating when a thread was imported read-only from a native CLI session.
export function ImportedThreadOriginBanner({
  thread,
  providerLabel,
}: {
  thread: Thread;
  providerLabel: string;
}) {
  const { t } = useTranslation();

  return (
    <div
      data-testid="imported-thread-origin-banner"
      className="shrink-0 border-b border-border-subtle bg-surface px-6 py-2 text-xs text-muted-foreground"
    >
      <div className="mx-auto flex max-w-3xl items-center gap-2">
        <Download className="size-3.5 shrink-0 text-subtle-foreground" />
        <span>
          {t("sessionImport.threadOriginBanner", {
            provider: thread.importSourceProvider
              ? providerDisplayLabel(thread.importSourceProvider)
              : providerLabel,
          })}
          {thread.importHistoryTruncated
            ? ` ${t("sessionImport.threadOriginTruncatedHint")}`
            : ""}
        </span>
      </div>
    </div>
  );
}
