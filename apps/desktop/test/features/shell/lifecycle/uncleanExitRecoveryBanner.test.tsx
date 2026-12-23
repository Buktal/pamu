/**
 * Acceptance tests for the global Idle Unclean Exit Recovery Banner:
 * verifies container rendering when `startupRecovery.uncleanExit` is present with empty
 * `reconciledTurns`, display of `previousRunId`, real export/dismiss action handlers, and reset.
 */

import { afterEach, describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { renderToStaticMarkup } from "react-dom/server";
import { I18nextProvider } from "react-i18next";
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
        uncleanExit={visible}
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
    });
    useDialogStore.setState({
      diagnosticBundleOpen: false,
    });
  });

  test("container wires selector and action handlers and renders previousRunId even when reconciledTurns is empty", async () => {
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
        }),
      },
    });

    await useLifecycleStore.getState().loadStartupRecovery();

    const state = useLifecycleStore.getState();
    expect(state.reconciledTurns).toEqual([]);
    expect(state.uncleanExitDismissed).toBe(false);

    const html = renderBannerView("run-123");
    expect(html).toContain('data-testid="unclean-exit-recovery-banner"');
    expect(html).toContain("run-123");
    expect(html).toContain('data-testid="unclean-exit-export-diagnostics"');
    expect(html).toContain('data-testid="unclean-exit-dismiss"');
  });

  test("banner action handlers open diagnostic bundle dialog and hide container until next startup recovery", async () => {
    useLifecycleStore.setState({
      reconciledTurns: [],
      uncleanExit: {
        previousRunId: "run-idle-456",
      },
      uncleanExitDismissed: false,
    });

    const viewHtml = renderBannerView("run-idle-456");
    expect(viewHtml).toContain("run-idle-456");

    openUncleanExitDiagnostics();
    expect(useDialogStore.getState().diagnosticBundleOpen).toBe(true);

    dismissUncleanExitBanner();
    expect(useLifecycleStore.getState().uncleanExitDismissed).toBe(true);
    expect(selectVisibleUncleanExit(useLifecycleStore.getState())).toBeNull();

    installTestTransports({
      shell: {
        getStartupRecovery: async () => ({
          reconciledTurns: [],
          uncleanExit: {
            previousRunId: "run-next-789",
          },
        }),
      },
    });
    await useLifecycleStore.getState().loadStartupRecovery();
    expect(useLifecycleStore.getState().uncleanExitDismissed).toBe(false);
    expect(renderBannerView("run-next-789")).toContain("run-next-789");
  });
});
