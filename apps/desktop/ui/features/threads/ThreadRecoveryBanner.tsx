/**
 * Thread status and recovery banners: post-restart recovery confirmation card, read-only imported
 * session provenance strip, and top alerts for deleted instances, missing workspaces, and stream errors.
 */
import type { Thread, Workspace } from "@pamu/contracts";
import {
  AlertCircle,
  AlertTriangle,
  Download,
  History,
  Play,
  RefreshCw,
  X,
} from "lucide-react";
import type { ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/Button";
import { StatusAlert } from "@/components/StatusAlert";
import { StatusBadge } from "@/components/StatusBadge";
import { Spinner } from "@/components/ui/spinner";
import { providerDisplayLabel } from "@/lib/providerDescriptors";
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
      <div className="mx-auto flex w-full max-w-6xl flex-col gap-2.5 rounded-2xl border border-warning bg-warning-surface px-4 py-3 text-warning-surface-foreground">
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
      <div className="mx-auto flex w-full max-w-6xl items-center gap-2">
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

export interface ThreadTopStatusAlertsProps {
  isInstanceDeleted: boolean;
  providerLabel: string;
  canStartRepairSwitch: boolean;
  onStartRepairSwitch: () => void;
  workspaceMissing: boolean;
  workspace: Workspace | null;
  onRelocateWorkspace: (workspaceId: string) => void;
  missingWorktreeBanner?: ReactNode;
  streamError: string | null;
  onRetryStream: () => void;
}

// Renders top-of-thread alerts for deleted provider instances, missing workspaces, worktrees, and stream errors.
export function ThreadTopStatusAlerts({
  isInstanceDeleted,
  providerLabel,
  canStartRepairSwitch,
  onStartRepairSwitch,
  workspaceMissing,
  workspace,
  onRelocateWorkspace,
  missingWorktreeBanner,
  streamError,
  onRetryStream,
}: ThreadTopStatusAlertsProps) {
  const { t } = useTranslation();

  return (
    <>
      {isInstanceDeleted && (
        <div className="shrink-0 px-6 pt-4">
          <StatusAlert
            tone="warning"
            icon={<AlertTriangle />}
            title={t("thread.instanceDeletedTitle")}
            description={t("thread.instanceDeletedDescription", {
              instance: providerLabel,
            })}
            action={
              canStartRepairSwitch ? (
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  data-testid="deleted-instance-banner-switch-cta"
                  onClick={onStartRepairSwitch}
                  className="border-warning bg-card text-foreground"
                >
                  {t("providerSwitch.switchInstanceRepairCta")}
                </Button>
              ) : undefined
            }
            className="rounded-xl px-4 py-3"
          />
        </div>
      )}

      {workspaceMissing && workspace && (
        <div className="shrink-0 px-6 pt-4">
          <StatusAlert
            tone="warning"
            icon={<AlertTriangle />}
            title={t("thread.workspaceMissingTitle")}
            description={t("thread.workspaceMissingDescription", {
              path: workspace.path,
            })}
            className="rounded-xl px-4 py-3"
            action={
              <Button
                type="button"
                size="sm"
                variant="outline"
                onClick={() => onRelocateWorkspace(workspace.id)}
                className="gap-1.5 border-warning bg-card text-foreground"
              >
                <RefreshCw />
                <span>{t("thread.relocateAction")}</span>
              </Button>
            }
          />
        </div>
      )}

      {missingWorktreeBanner}

      {streamError !== null && (
        <div className="shrink-0 px-6 pt-3">
          <StatusAlert
            tone="destructive"
            icon={<AlertCircle />}
            title={t("thread.streamErrorTitle")}
            description={streamError.length > 0 ? streamError : undefined}
            className="rounded-xl px-4 py-3"
            action={
              <Button
                type="button"
                size="sm"
                variant="outline"
                onClick={onRetryStream}
                className="gap-1.5 border-destructive bg-card text-foreground"
              >
                <RefreshCw />
                <span>{t("thread.streamRetryAction")}</span>
              </Button>
            }
          />
        </div>
      )}
    </>
  );
}
