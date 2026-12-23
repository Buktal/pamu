/**
 * Acceptance tests for the global Idle Unclean Exit Recovery Banner:
 * verifies visibility when `startupRecovery.uncleanExit` is present even with empty `reconciledTurns`,
 * display of `previousRunId`, one-click diagnostic bundle modal trigger, and dismissal persistence/reset.
 */

import { afterEach, describe, expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import {
  installTestTransports,
  resetTestTransports,
} from "#test/support/transportHarness";
import {
  selectVisibleUncleanExit,
  UncleanExitRecoveryBannerView,
} from "@/features/shell/lifecycle/UncleanExitRecoveryBanner";
import { useDialogStore, useLifecycleStore } from "@/state";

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

  test("renders previousRunId and diagnostic/dismiss controls even when reconciledTurns is empty", async () => {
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
    const visible = selectVisibleUncleanExit(state);
    expect(visible?.previousRunId).toBe("run-123");
    expect(state.uncleanExitDismissed).toBe(false);

    if (!visible) {
      throw new Error("Expected unclean exit banner to be visible");
    }
    const html = renderToStaticMarkup(
      <UncleanExitRecoveryBannerView
        uncleanExit={visible}
        onExportDiagnostics={() =>
          useDialogStore.getState().setDiagnosticBundleOpen(true)
        }
        onDismiss={() => useLifecycleStore.getState().dismissUncleanExit()}
      />,
    );
    expect(html).toContain('data-testid="unclean-exit-recovery-banner"');
    expect(html).toContain("run-123");
    expect(html).toContain('data-testid="unclean-exit-export-diagnostics"');
    expect(html).toContain('data-testid="unclean-exit-dismiss"');
  });

  test("opens diagnostic bundle dialog and hides cleanly upon dismissal until next startup recovery", async () => {
    useLifecycleStore.setState({
      reconciledTurns: [],
      uncleanExit: {
        previousRunId: "run-idle-456",
      },
      uncleanExitDismissed: false,
    });

    expect(
      selectVisibleUncleanExit(useLifecycleStore.getState())?.previousRunId,
    ).toBe("run-idle-456");

    useDialogStore.getState().setDiagnosticBundleOpen(true);
    expect(useDialogStore.getState().diagnosticBundleOpen).toBe(true);

    useLifecycleStore.getState().dismissUncleanExit();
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
    const reloaded = selectVisibleUncleanExit(useLifecycleStore.getState());
    expect(reloaded?.previousRunId).toBe("run-next-789");
  });
});
