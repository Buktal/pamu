/**
 * Acceptance tests for the global Startup Vault Recovery Banner:
 * verifies rendering for `keyring_unavailable` and `credential_vault_unreadable`,
 * actionable retry / Data & Backup navigation / dismiss controls, and automatic clearing
 * when a subsequent vault operation succeeds or credentials are reset.
 */

import { afterEach, describe, expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { I18nextProvider } from "react-i18next";
import { decodeHtml } from "#test/support/html";
import {
  installTestTransports,
  resetTestTransports,
} from "#test/support/transportHarness";
import {
  dismissVaultRecoveryBanner,
  openVaultDataStorageSettings,
  retryVaultRecoveryAction,
  selectVisibleVaultError,
  VaultRecoveryBanner,
  VaultRecoveryBannerView,
} from "@/features/shell/lifecycle/VaultRecoveryBanner";
import i18n from "@/i18n";
import { useLifecycleStore, useNavigationStore } from "@/state";

function renderVisibleVaultBanner(): string {
  const visible = selectVisibleVaultError(useLifecycleStore.getState());
  if (!visible) return "";
  return renderToStaticMarkup(
    <I18nextProvider i18n={i18n}>
      <VaultRecoveryBannerView
        vaultError={visible}
        retrying={useLifecycleStore.getState().retryingVaultRecovery}
        onRetry={retryVaultRecoveryAction}
        onOpenDataStorage={openVaultDataStorageSettings}
        onDismiss={dismissVaultRecoveryBanner}
      />
    </I18nextProvider>,
  );
}

describe("Startup vault recovery banner", () => {
  afterEach(() => {
    resetTestTransports();
    useLifecycleStore.setState({
      reconciledTurns: [],
      uncleanExit: null,
      uncleanExitDismissed: false,
      dismissedUncleanRunId: null,
      vaultError: null,
      vaultErrorDismissedId: null,
      retryingVaultRecovery: false,
    });
    useNavigationStore.setState({
      activeView: "home",
      settingsSection: "general",
    });
  });

  test("renders actionable warning banner for keyring_unavailable and auto-clears on retry success", async () => {
    expect(typeof VaultRecoveryBanner).toBe("function");
    let recoveryCalls = 0;
    installTestTransports({
      shell: {
        getStartupRecovery: async () => {
          recoveryCalls += 1;
          return {
            reconciledTurns: [],
            uncleanExit: null,
            settingsRecovery: null,
            vaultError:
              recoveryCalls === 1
                ? {
                    code: "keyring_unavailable",
                    errorId: "err-vault-001",
                  }
                : null,
          };
        },
      },
    });

    await useLifecycleStore.getState().loadStartupRecovery();
    const html = renderVisibleVaultBanner();
    expect(html).toContain('data-testid="vault-recovery-banner"');
    expect(html).toContain('data-vault-error-code="keyring_unavailable"');
    expect(decodeHtml(html)).toContain(i18n.t("vaultRecovery.keyringTitle"));
    expect(html).toContain("err-vault-001");
    expect(html).toContain('data-testid="vault-recovery-retry"');
    expect(html).toContain('data-testid="vault-recovery-open-settings"');
    expect(html).toContain('data-testid="vault-recovery-dismiss"');

    // Clicking Open Data & Backup routes directly to Settings -> Data & Backup.
    openVaultDataStorageSettings();
    expect(useNavigationStore.getState().activeView).toBe("settings");
    expect(useNavigationStore.getState().settingsSection).toBe("data-storage");

    // Clicking Retry re-probes startup recovery and clears the banner once healthy.
    await useLifecycleStore.getState().retryVaultRecovery();
    expect(recoveryCalls).toBe(2);
    expect(useLifecycleStore.getState().vaultError).toBeNull();
    expect(selectVisibleVaultError(useLifecycleStore.getState())).toBeNull();
  });

  test("renders unreadable vault copy, respects per-errorId dismissal, and clears via clearVaultError", async () => {
    installTestTransports({
      shell: {
        getStartupRecovery: async () => ({
          reconciledTurns: [],
          uncleanExit: null,
          settingsRecovery: null,
          vaultError: {
            code: "credential_vault_unreadable",
            errorId: "err-vault-corrupt-1",
          },
        }),
      },
    });

    await useLifecycleStore.getState().loadStartupRecovery();
    const html = renderVisibleVaultBanner();
    expect(html).toContain(
      'data-vault-error-code="credential_vault_unreadable"',
    );
    expect(decodeHtml(html)).toContain(i18n.t("vaultRecovery.unreadableTitle"));

    dismissVaultRecoveryBanner();
    expect(selectVisibleVaultError(useLifecycleStore.getState())).toBeNull();

    // Same errorId stays dismissed across passive refreshes.
    await useLifecycleStore.getState().loadStartupRecovery();
    expect(selectVisibleVaultError(useLifecycleStore.getState())).toBeNull();

    // Explicit clear resets banner state completely.
    useLifecycleStore.getState().clearVaultError();
    expect(useLifecycleStore.getState().vaultError).toBeNull();
    expect(useLifecycleStore.getState().vaultErrorDismissedId).toBeNull();
  });
});
