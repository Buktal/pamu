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
} from "lucide-react";
import type { ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/Button";
import { AppSpinner } from "@/components/Spinner";
import { StatusAlert } from "@/components/StatusAlert";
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
      <div className="mx-auto flex w-full max-w-4xl flex-wrap items-center justify-between gap-x-3 gap-y-2 rounded-2xl border border-border-subtle bg-surface px-3.5 py-2.5">
        <div className="flex min-w-0 flex-1 items-start gap-2.5">
          <History className="mt-0.5 size-4 shrink-0 text-warning-surface-foreground" />
          <div className="flex min-w-0 flex-col gap-0.5">
            <span className="text-sm font-medium text-foreground">
              {t("recovery.bannerTitle")}
            </span>
            <p className="text-sm text-muted-foreground">
              {recovery.wasNeverStarted
                ? t("recovery.neverStartedDescription")
                : t("recovery.interruptedDescription")}
            </p>
          </div>
        </div>

        <div className="flex shrink-0 items-center gap-2">
          <Button
            type="button"
            variant="ghost"
            size="sm"
            disabled={isConfirming}
            onClick={onDismiss}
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
                <AppSpinner />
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
      <div className="mx-auto flex w-full max-w-4xl items-center gap-2">
        <Download className="size-3.5 shrink-0 text-subtle-foreground" />
        <span>
          {t("sessionImport.threadOriginBanner", {
            provider: thread.importSourceProviderId
              ? providerDisplayLabel(thread.importSourceProviderId)
              : providerLabel,
          })}
          {thread.isImportHistoryTruncated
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
                >
                  {t("providerSwitch.switchInstanceRepairCta")}
                </Button>
              ) : undefined
            }
            className="rounded-2xl px-4 py-3"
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
            className="rounded-2xl px-4 py-3"
            action={
              <Button
                type="button"
                size="sm"
                variant="outline"
                onClick={() => onRelocateWorkspace(workspace.id)}
                className="gap-1.5"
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
            className="rounded-2xl px-4 py-3"
            action={
              <Button
                type="button"
                size="sm"
                variant="outline"
                onClick={onRetryStream}
                className="gap-1.5"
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
