/**
 * Global top-of-shell recovery notice displayed whenever `startupRecovery.uncleanExit` is present,
 * including idle crashes where `reconciledTurns` is empty. Renders one calm line with a diagnostic
 * bundle export action and explicit dismissal without blocking the rest of the workspace.
 */

import type { UncleanExitInfo } from "@pamu/contracts";
import { AlertTriangle, FileArchive, X } from "lucide-react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/Button";
import { useDialogStore, useLifecycleStore } from "@/state";

export interface UncleanExitRecoveryBannerViewProps {
  onExportDiagnostics: () => void;
  onDismiss: () => void;
}

// Presentational single-line recovery notice with a diagnostic export action and dismiss control.
export function UncleanExitRecoveryBannerView({
  onExportDiagnostics,
  onDismiss,
}: UncleanExitRecoveryBannerViewProps) {
  const { t } = useTranslation();

  return (
    <div
      data-testid="unclean-exit-recovery-banner"
      role="status"
      className="shrink-0 px-4 pt-2"
    >
      <div className="flex min-w-0 items-center gap-2 rounded-lg border border-border-subtle bg-surface py-1 pr-1 pl-3 text-sm text-muted-foreground">
        <AlertTriangle
          aria-hidden="true"
          className="size-3.5 shrink-0 text-warning-surface-foreground"
        />
        <span
          title={t("uncleanExit.message")}
          className="min-w-0 flex-1 truncate"
        >
          {t("uncleanExit.message")}
        </span>
        <Button
          type="button"
          variant="outline"
          size="sm"
          data-testid="unclean-exit-export-diagnostics"
          onClick={onExportDiagnostics}
        >
          <FileArchive />
          <span>{t("uncleanExit.exportDiagnostic")}</span>
        </Button>
        <Button
          type="button"
          variant="ghost"
          size="icon-sm"
          data-testid="unclean-exit-dismiss"
          aria-label={t("uncleanExit.dismiss")}
          title={t("uncleanExit.dismiss")}
          onClick={onDismiss}
          className="text-muted-foreground"
        >
          <X />
        </Button>
      </div>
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
      onExportDiagnostics={openUncleanExitDiagnostics}
      onDismiss={dismissUncleanExitBanner}
    />
  );
}
