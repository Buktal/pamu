/**
 * Global top-of-shell recovery banner displayed whenever `startupRecovery.uncleanExit` is present,
 * including idle crashes where `reconciledTurns` is empty. Offers one-click diagnostic bundle export
 * and explicit dismissal without blocking the rest of the workspace.
 */

import type { UncleanExitInfo } from "@pamu/contracts";
import { AlertTriangle, FileArchive, X } from "lucide-react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/Button";
import { StatusAlert } from "@/components/StatusAlert";
import { useDialogStore, useLifecycleStore } from "@/state";

export interface UncleanExitRecoveryBannerViewProps {
  uncleanExit: UncleanExitInfo;
  onExportDiagnostics: () => void;
  onDismiss: () => void;
}

// Presentational recovery banner rendering the previous run ID, diagnostic export button, and dismiss action.
export function UncleanExitRecoveryBannerView({
  uncleanExit,
  onExportDiagnostics,
  onDismiss,
}: UncleanExitRecoveryBannerViewProps) {
  const { t } = useTranslation();

  return (
    <div
      data-testid="unclean-exit-recovery-banner"
      className="shrink-0 border-b border-border-subtle px-4 py-2"
    >
      <StatusAlert
        tone="warning"
        density="compact"
        icon={<AlertTriangle aria-hidden="true" />}
        title={t("uncleanExit.title")}
        description={t("uncleanExit.description", {
          runId: uncleanExit.previousRunId,
        })}
        action={
          <div className="flex items-center gap-1.5">
            <Button
              type="button"
              variant="outline"
              size="xs"
              data-testid="unclean-exit-export-diagnostics"
              onClick={onExportDiagnostics}
              className="bg-card text-card-foreground"
            >
              <FileArchive className="size-3.5" />
              <span>{t("uncleanExit.exportDiagnostic")}</span>
            </Button>
            <Button
              type="button"
              variant="ghost"
              size="icon-xs"
              data-testid="unclean-exit-dismiss"
              aria-label={t("uncleanExit.dismiss")}
              onClick={onDismiss}
              className="text-warning-surface-foreground hover:bg-surface-hover"
            >
              <X className="size-3.5" />
            </Button>
          </div>
        }
      />
    </div>
  );
}

// Returns the active unclean-exit payload when the banner should be shown, or `null` once dismissed.
export function selectVisibleUncleanExit(state: {
  uncleanExit: UncleanExitInfo | null;
  uncleanExitDismissed: boolean;
}): UncleanExitInfo | null {
  return state.uncleanExitDismissed ? null : state.uncleanExit;
}

// Opens the diagnostic bundle dialog directly from the unclean-exit recovery banner action.
export function openUncleanExitDiagnostics(): void {
  useDialogStore.getState().setDiagnosticBundleOpen(true);
}

// Dismisses the active unclean-exit recovery banner until the next startup recovery reload.
export function dismissUncleanExitBanner(): void {
  useLifecycleStore.getState().dismissUncleanExit();
}

// Store-connected shell banner surfacing idle or active unclean exits from `useLifecycleStore`.
export function UncleanExitRecoveryBanner() {
  const visibleUncleanExit = useLifecycleStore(selectVisibleUncleanExit);

  if (!visibleUncleanExit) {
    return null;
  }

  return (
    <UncleanExitRecoveryBannerView
      uncleanExit={visibleUncleanExit}
      onExportDiagnostics={openUncleanExitDiagnostics}
      onDismiss={dismissUncleanExitBanner}
    />
  );
}
