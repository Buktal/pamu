/**
 * Acceptance tests for the global Idle Unclean Exit Recovery Banner:
 * verifies container rendering when `startupRecovery.uncleanExit` is present with empty
 * `reconciledTurns`, a calm single-line message without the raw run ID, real export/dismiss
 * action handlers, and reset on the next startup recovery.
 */

import { afterEach, describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { renderToStaticMarkup } from "react-dom/server";
import { I18nextProvider } from "react-i18next";
import { decodeHtml } from "#test/support/html";
import {
  installTestTransports,
  resetTestTransports,
} from "#test/support/transportHarness";
import {
  dismissUncleanExitBanner,
  openUncleanExitDiagnostics,
  selectVisibleUncleanExit,
  UncleanExitRecoveryBanner,
  UncleanExitRecoveryBannerView,
} from "@/features/shell/lifecycle/UncleanExitRecoveryBanner";
import i18n from "@/i18n";
import { useDialogStore, useLifecycleStore } from "@/state";

function renderBannerView(previousRunId: string): string {
  const visible = selectVisibleUncleanExit(useLifecycleStore.getState());
  if (!visible) {
    return "";
  }
  expect(visible.previousRunId).toBe(previousRunId);
  return renderToStaticMarkup(
    <I18nextProvider i18n={i18n}>
      <UncleanExitRecoveryBannerView
        onExportDiagnostics={openUncleanExitDiagnostics}
        onDismiss={dismissUncleanExitBanner}
      />
    </I18nextProvider>,
  );
}

describe("Idle unclean exit recovery banner", () => {
  afterEach(() => {
    resetTestTransports();
    useLifecycleStore.setState({
      reconciledTurns: [],
      uncleanExit: null,
      uncleanExitDismissed: false,
      dismissedUncleanRunId: null,
    });
    useDialogStore.setState({
      diagnosticBundleOpen: false,
    });
  });

  test("container wires selector and action handlers and renders a calm line without the run ID", async () => {
    expect(typeof UncleanExitRecoveryBanner).toBe("function");
    const bannerSource = readFileSync(
      resolve(
        import.meta.dir,
        "../../../../ui/features/shell/lifecycle/UncleanExitRecoveryBanner.tsx",
      ),
      "utf8",
    );
    expect(bannerSource).toContain(
      "useLifecycleStore(selectVisibleUncleanExit)",
    );
    expect(bannerSource).toContain(
      "onExportDiagnostics={openUncleanExitDiagnostics}",
    );
    expect(bannerSource).toContain("onDismiss={dismissUncleanExitBanner}");

    installTestTransports({
      shell: {
        getStartupRecovery: async () => ({
          reconciledTurns: [],
          uncleanExit: {
            previousRunId: "run-123",
          },
          settingsRecovery: null,
          vaultError: null,
        }),
      },
    });

    await useLifecycleStore.getState().loadStartupRecovery();

    const state = useLifecycleStore.getState();
    expect(state.reconciledTurns).toEqual([]);
    expect(state.uncleanExitDismissed).toBe(false);

    const html = renderBannerView("run-123");
    expect(html).toContain('data-testid="unclean-exit-recovery-banner"');
    expect(decodeHtml(html)).toContain(i18n.t("uncleanExit.message"));
    expect(html).not.toContain("run-123");
    expect(html).not.toContain("border-warning");
    expect(html).toContain('data-testid="unclean-exit-export-diagnostics"');
    expect(html).toContain('data-variant="outline"');
    expect(html).not.toContain('data-variant="default"');
    expect(html).toContain('data-testid="unclean-exit-dismiss"');
  });

  test("banner action handlers open diagnostic bundle dialog, notify host on dismiss, and keep same runId suppressed", async () => {
    let dismissCalls = 0;
    useLifecycleStore.setState({
      reconciledTurns: [],
      uncleanExit: {
        previousRunId: "run-idle-456",
      },
      uncleanExitDismissed: false,
      dismissedUncleanRunId: null,
    });

    const viewHtml = renderBannerView("run-idle-456");
    expect(viewHtml).toContain('data-testid="unclean-exit-recovery-banner"');

    openUncleanExitDiagnostics();
    expect(useDialogStore.getState().diagnosticBundleOpen).toBe(true);

    installTestTransports({
      shell: {
        dismissUncleanExit: async () => {
          dismissCalls += 1;
        },
        getStartupRecovery: async () => ({
          reconciledTurns: [],
          uncleanExit: {
            previousRunId: "run-idle-456",
          },
          settingsRecovery: null,
          vaultError: null,
        }),
      },
    });
    dismissUncleanExitBanner();
    await Bun.sleep(0);
    expect(dismissCalls).toBe(1);
    expect(useLifecycleStore.getState().uncleanExitDismissed).toBe(true);
    expect(selectVisibleUncleanExit(useLifecycleStore.getState())).toBeNull();

    // Re-loading the exact same previousRunId remains suppressed.
    await useLifecycleStore.getState().loadStartupRecovery();
    expect(useLifecycleStore.getState().uncleanExitDismissed).toBe(true);
    expect(selectVisibleUncleanExit(useLifecycleStore.getState())).toBeNull();

    installTestTransports({
      shell: {
        getStartupRecovery: async () => ({
          reconciledTurns: [],
          uncleanExit: {
            previousRunId: "run-next-789",
          },
          settingsRecovery: null,
          vaultError: null,
        }),
      },
    });
    await useLifecycleStore.getState().loadStartupRecovery();
    expect(useLifecycleStore.getState().uncleanExitDismissed).toBe(false);
    expect(renderBannerView("run-next-789")).toContain(
      'data-testid="unclean-exit-recovery-banner"',
    );
  });
});
