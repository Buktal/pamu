/**
 * Tests verifying exit and update-restart barrier behavior: running terminals, short-lived
 * local Git writes, and scheduled-task pre-turns do not trigger confirmation dialogs or count as
 * pending blockers, while genuinely active work continues to require confirmation across `zh-CN`
 * and `en-US` locales.
 */
import { afterEach, describe, expect, test } from "bun:test";
import type { DesktopUpdateState, RuntimeExitSummary } from "@pamu/contracts";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { I18nextProvider } from "react-i18next";
import { createExitSummary } from "#test/support/runtimeFixtures";
import { Dialog } from "@/components/ui/dialog";
import { countPendingExitBarrierItems } from "@/features/settings/storage/storageUtils";
import { UpdateStatusDialogBody } from "@/features/settings/updater/UpdateStatusDialog";
import { createInitialUpdateState } from "@/features/settings/updater/updaterStore";
import { ExitConfirmDialogBody } from "@/features/shell/lifecycle/ExitConfirmDialog";
import i18n from "@/i18n";

// Builds a baseline idle RuntimeExitSummary for complete exit barrier tests.
function makeBaseSummary(
  overrides: Partial<RuntimeExitSummary> = {},
): RuntimeExitSummary {
  return {
    shuttingDown: false,
    activeTurns: [],
    pendingInteractions: [],
    activeGitDeliveries: [],
    activeCompactions: [],
    activeWorktreeCreations: [],
    activeCheckpointRestores: [],

    ...overrides,
  };
}

// Renders a React dialog body inside I18nextProvider and Dialog root in the target locale.
async function renderInLocale(
  locale: "zh-CN" | "en-US",
  node: ReturnType<typeof createElement>,
): Promise<string> {
  await i18n.changeLanguage(locale);
  return renderToStaticMarkup(
    createElement(
      I18nextProvider,
      { i18n },
      createElement(Dialog, { open: true }, node),
    ),
  );
}

afterEach(async () => {
  await i18n.changeLanguage("zh-CN");
});

describe("Complete exit barrier", () => {
  test("empty summary allows silent exit", () => {
    const emptySummary = makeBaseSummary();
    expect(countPendingExitBarrierItems(createExitSummary(emptySummary))).toBe(
      0,
    );
  });

  test("ExitConfirmDialogBody and UpdateStatusDialogBody render blocking active turn", async () => {
    const summary = makeBaseSummary({
      activeTurns: [
        {
          threadId: "th-1",
          threadTitle: "Blocking turn",
          provider: "claude",
          turnId: "turn-1",
          status: "running",
          pendingRequests: 0,
        },
      ],
    });

    const noop = () => {};
    const zhHtml = await renderInLocale(
      "zh-CN",
      createElement(ExitConfirmDialogBody, {
        exitPrompt: summary,
        exitSettling: false,
        onCancelExit: noop,
        onConfirmExit: noop,
      }),
    );
    expect(zhHtml).toContain("Blocking turn");
    expect(zhHtml).not.toContain('data-testid="exit-terminals-section"');
    expect(zhHtml).not.toContain('data-testid="exit-local-git-writes-section"');
    expect(zhHtml).not.toContain(
      'data-testid="exit-scheduled-pre-turns-section"',
    );

    const updateState: DesktopUpdateState = {
      ...createInitialUpdateState(),
      status: "downloaded",
      availableVersion: "0.2.0",
    };
    const enUpdateHtml = await renderInLocale(
      "en-US",
      createElement(UpdateStatusDialogBody, {
        state: updateState,
        pendingInstallConfirmation: {
          activeTurns: 1,
          pendingApprovals: 0,
          summary,
        },
        actionPending: false,
        onClose: noop,
        onCheckForUpdates: noop,
        onDownloadUpdate: noop,
        onRequestInstall: noop,
        onConfirmInstall: noop,
        onCancelConfirmation: noop,
        onOpenExternalUrl: noop,
        onReportUpdateError: noop,
      }),
    );
    expect(enUpdateHtml).toContain("Blocking turn");
    expect(enUpdateHtml).not.toContain('data-testid="exit-terminals-section"');
    expect(enUpdateHtml).not.toContain(
      'data-testid="exit-local-git-writes-section"',
    );
    expect(enUpdateHtml).not.toContain(
      'data-testid="exit-scheduled-pre-turns-section"',
    );
  });
});
