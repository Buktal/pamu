/**
 * Post-restart recovery confirmation card docked above the composer.
 */
import { History, Play } from "lucide-react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/Button";
import { AppSpinner } from "@/components/Spinner";
import type { ThreadRecoveryBannerModel } from "./submission/recoveryModel";

interface ThreadRecoveryBannerProps {
  recovery: ThreadRecoveryBannerModel;
  workspaceMissing: boolean;
  isConfirming: boolean;
  hasDraft?: boolean;
  onConfirmContinue: () => void;
  onDismiss: () => void;
}

// Docked post-restart confirmation card placed above the composer so interrupted work never resumes automatically.
export function ThreadRecoveryBanner({
  recovery,
  workspaceMissing,
  isConfirming,
  hasDraft = false,
  onConfirmContinue,
  onDismiss,
}: ThreadRecoveryBannerProps) {
  const { t } = useTranslation();

  return (
    <div className="shrink-0 px-6 pb-3">
      <div className="mx-auto flex w-full max-w-4xl flex-wrap items-center justify-between gap-x-3 gap-y-2 rounded-xl border border-border-subtle bg-surface px-3.5 py-2.5">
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
            variant={hasDraft ? "outline" : "default"}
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
