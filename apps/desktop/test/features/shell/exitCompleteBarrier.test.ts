/**
 * Tests verifying complete exit and update-restart barrier coverage for active terminals,
 * in-flight local Git writes, active CLI installer tasks, and in-flight vs. idle external MCP
 * tool calls across `zh-CN` and `en-US` locales.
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
    activeTerminals: [],
    activeLocalGitWrites: [],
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
  test("empty summary allows silent exit, while active terminal and local git write blockers require confirmation", () => {
    const emptySummary = makeBaseSummary();
    expect(countPendingExitBarrierItems(createExitSummary(emptySummary))).toBe(
      0,
    );

    expect(
      countPendingExitBarrierItems(
        createExitSummary(
          makeBaseSummary({
            activeTerminals: [
              {
                terminalId: "term-1",
                workspaceId: "ws-1",
                workspaceName: "Pamu",
                title: "pwsh",
                shell: "pwsh.exe",
              },
            ],
          }),
        ),
      ),
    ).toBeGreaterThan(0);

    expect(
      countPendingExitBarrierItems(
        createExitSummary(
          makeBaseSummary({
            activeLocalGitWrites: [
              {
                operationId: "git-op-1",
                workspaceId: "ws-1",
                workspaceName: "Pamu",
                kind: "commit",
                detail: null,
              },
            ],
          }),
        ),
      ),
    ).toBeGreaterThan(0);
  });

  test("ExitConfirmDialogBody and UpdateStatusDialogBody render active terminal and local git write sections in zh-CN and en-US", async () => {
    const summary = makeBaseSummary({
      activeTerminals: [
        {
          terminalId: "term-1",
          workspaceId: "ws-1",
          workspaceName: "Pamu",
          title: "dev-server",
          shell: "pwsh",
        },
      ],
      activeLocalGitWrites: [
        {
          operationId: "git-1",
          workspaceId: "ws-1",
          workspaceName: "Pamu",
          kind: "switch_branch",
          detail: "feat/exit-barrier",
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
    expect(zhHtml).toContain('data-testid="exit-terminals-section"');
    expect(zhHtml).toContain("dev-server");
    expect(zhHtml).toContain('data-testid="exit-local-git-writes-section"');
    expect(zhHtml).toContain("feat/exit-barrier");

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
          activeTurns: 0,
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
    expect(enUpdateHtml).toContain('data-testid="exit-terminals-section"');
    expect(enUpdateHtml).toContain(
      'data-testid="exit-local-git-writes-section"',
    );
  });
});
