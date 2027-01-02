/**
 * Global top-of-shell recovery banner displayed whenever `startupRecovery.vaultError` is active.
 * Surfaces actionable keyring/vault recovery actions (retry, jump to Data & Backup settings,
 * or dismiss) and automatically hides once a subsequent vault operation succeeds.
 */

import type { StartupVaultError } from "@pamu/contracts";
import { KeyRound, RefreshCw, Settings, X } from "lucide-react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/Button";
import { StatusAlert } from "@/components/StatusAlert";
import { useLifecycleStore, useNavigationStore } from "@/state";

export interface VaultRecoveryBannerViewProps {
  vaultError: StartupVaultError;
  retrying: boolean;
  onRetry: () => void;
  onOpenDataStorage: () => void;
  onDismiss: () => void;
}

// Presentational flush warning banner for startup keyring/vault failures with recovery actions.
export function VaultRecoveryBannerView({
  vaultError,
  retrying,
  onRetry,
  onOpenDataStorage,
  onDismiss,
}: VaultRecoveryBannerViewProps) {
  const { t } = useTranslation();
  const isKeyringUnavailable = vaultError.code === "keyring_unavailable";
  const title = isKeyringUnavailable
    ? t("vaultRecovery.keyringTitle")
    : t("vaultRecovery.unreadableTitle");
  const message = isKeyringUnavailable
    ? t("vaultRecovery.keyringDescription")
    : t("vaultRecovery.unreadableDescription");

  return (
    <StatusAlert
      data-testid="vault-recovery-banner"
      data-vault-error-code={vaultError.code}
      tone="warning"
      density="compact"
      flush
      role="alert"
      icon={<KeyRound />}
      title={title}
      description={
        <span>
          {message}{" "}
          <span className="font-mono opacity-80">
            ({t("vaultRecovery.errorCodeLabel", { id: vaultError.errorId })})
          </span>
        </span>
      }
      action={
        <>
          <Button
            type="button"
            variant="outline"
            size="sm"
            data-testid="vault-recovery-retry"
            disabled={retrying}
            onClick={onRetry}
          >
            <RefreshCw className={retrying ? "animate-spin" : undefined} />
            <span>
              {retrying
                ? t("vaultRecovery.retrying")
                : t("vaultRecovery.retry")}
            </span>
          </Button>
          <Button
            type="button"
            variant="outline"
            size="sm"
            data-testid="vault-recovery-open-settings"
            onClick={onOpenDataStorage}
          >
            <Settings />
            <span>{t("vaultRecovery.openDataStorage")}</span>
          </Button>
          <Button
            type="button"
            variant="ghost"
            size="icon-sm"
            data-testid="vault-recovery-dismiss"
            aria-label={t("vaultRecovery.dismiss")}
            title={t("vaultRecovery.dismiss")}
            onClick={onDismiss}
          >
            <X />
          </Button>
        </>
      }
    />
  );
}

// Returns the active vault error when visible, or `null` when absent or dismissed for this error ID.
export function selectVisibleVaultError(state: {
  vaultError: StartupVaultError | null;
  vaultErrorDismissedId: string | null;
}): StartupVaultError | null {
  if (
    state.vaultError === null ||
    state.vaultError.errorId === state.vaultErrorDismissedId
  ) {
    return null;
  }
  return state.vaultError;
}

// Re-probes credential vault health via host startup recovery IPC.
export function retryVaultRecoveryAction(): void {
  void useLifecycleStore.getState().retryVaultRecovery();
}

// Navigates directly to Settings -> Data & Backup where users can reset saved credentials.
export function openVaultDataStorageSettings(): void {
  useNavigationStore.getState().openDataStorageSettings();
}

// Dismisses the active startup vault error banner for its current error ID.
export function dismissVaultRecoveryBanner(): void {
  useLifecycleStore.getState().dismissVaultError();
}

// Store-connected top-of-shell banner surfacing startup keyring or credential-vault errors.
export function VaultRecoveryBanner() {
  const visibleVaultError = useLifecycleStore(selectVisibleVaultError);
  const retrying = useLifecycleStore((state) => state.retryingVaultRecovery);

  if (!visibleVaultError) {
    return null;
  }

  return (
    <VaultRecoveryBannerView
      vaultError={visibleVaultError}
      retrying={retrying}
      onRetry={retryVaultRecoveryAction}
      onOpenDataStorage={openVaultDataStorageSettings}
      onDismiss={dismissVaultRecoveryBanner}
    />
  );
}
