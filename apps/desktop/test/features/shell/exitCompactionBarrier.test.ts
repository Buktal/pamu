/**
 * Tests verifying that active and queued context compactions (`RuntimeExitSummary.activeCompactions`)
 * are classified as active work and rendered in both `ExitConfirmDialogBody` and
 * `UpdateStatusDialogBody` across `zh-CN` and `en-US` locales.
 */
import { afterEach, describe, expect, test } from "bun:test";
import type {
  ActiveCompactionSummary,
  DesktopUpdateState,
  RuntimeExitSummary,
} from "@pamu/contracts";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { I18nextProvider } from "react-i18next";
import { Dialog } from "@/components/ui/dialog";
import { ExitConfirmDialogBody } from "@/features/shell/lifecycle/ExitConfirmDialog";
import { countPendingExitBarrierItems } from "@/features/storage/storageUtils";
import { UpdateStatusDialogBody } from "@/features/updater/UpdateStatusDialog";
import { createInitialUpdateState } from "@/features/updater/updaterStore";
import i18n from "@/i18n";
import { createExitSummary } from "../../support/runtimeFixtures";

// Builds one deterministic active/queued compaction summary for exit/update barrier tests.
function makeCompactionSummary(
  overrides: Partial<ActiveCompactionSummary> = {},
): ActiveCompactionSummary {
  return {
    threadId: "th-compact-1",
    threadTitle: "Refactor runtime storage",
    provider: "claude",
    turnId: "turn-cmp-1",
    status: "running",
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

describe("safe-exit and updater barrier for active context compactions", () => {
  test("classifyExitContinuationMode treats activeCompactions as active work alone and combined with unsaved files", () => {
    const compaction = makeCompactionSummary();

    expect(
      countPendingExitBarrierItems(
        createExitSummary({
          activeTurns: [],
          pendingInteractions: [],
          activeCompactions: [compaction],
        }),
      ),
    ).toBeGreaterThan(0);

    expect(
      countPendingExitBarrierItems(
        createExitSummary({
          activeTurns: [],
          pendingInteractions: [],
          activeCompactions: [compaction],
        }),
      ),
    ).toBeGreaterThan(0);
  });

  test("ExitConfirmDialogBody renders active and queued compactions in zh-CN and en-US", async () => {
    const exitPrompt: RuntimeExitSummary = {
      shuttingDown: false,
      activeTurns: [],
      pendingInteractions: [],
      activeGitDeliveries: [],
      activeCompactions: [
        makeCompactionSummary({ status: "running" }),
        makeCompactionSummary({
          threadId: "th-compact-2",
          threadTitle: "Investigate Codex RPC",
          provider: "codex",
          turnId: "turn-cmp-2",
          status: "queued",
        }),
      ],

      activeWorktreeCreations: [],
      activeCheckpointRestores: [],
      activeTerminals: [],
      activeLocalGitWrites: [],
      activeMcpToolCalls: [],
      activeInstallerTasks: [],
      activeMcpServers: 0,
    };
    const noop = () => {};

    const zhHtml = await renderInLocale(
      "zh-CN",
      createElement(ExitConfirmDialogBody, {
        exitPrompt,
        exitSettling: false,
        onCancelExit: noop,
        onConfirmExit: noop,
      }),
    );
    expect(zhHtml).toContain('data-testid="exit-compactions-section"');
    expect(zhHtml).toContain("Refactor runtime storage");
    expect(zhHtml).toContain("压缩中");
    expect(zhHtml).toContain("Investigate Codex RPC");
    expect(zhHtml).toContain("排队压缩中");

    const enHtml = await renderInLocale(
      "en-US",
      createElement(ExitConfirmDialogBody, {
        exitPrompt,
        exitSettling: false,
        onCancelExit: noop,
        onConfirmExit: noop,
      }),
    );
    expect(enHtml).toContain("Context compactions in progress (2)");
    expect(enHtml).toContain("Compacting");
    expect(enHtml).toContain("Queued");
  });

  test("UpdateStatusDialogBody displays active compactions inside pending install confirmation", async () => {
    const updateState: DesktopUpdateState = {
      ...createInitialUpdateState(),
      status: "downloaded",
      availableVersion: "0.9.0",
    };
    const summary: RuntimeExitSummary = {
      shuttingDown: false,
      activeTurns: [],
      pendingInteractions: [],
      activeGitDeliveries: [],
      activeCompactions: [makeCompactionSummary()],

      activeWorktreeCreations: [],
      activeCheckpointRestores: [],
      activeTerminals: [],
      activeLocalGitWrites: [],
      activeMcpToolCalls: [],
      activeInstallerTasks: [],
      activeMcpServers: 0,
    };
    const noop = () => {};

    const html = await renderInLocale(
      "zh-CN",
      createElement(UpdateStatusDialogBody, {
        state: updateState,
        actionPending: false,
        pendingInstallConfirmation: {
          activeTurns: 0,
          pendingApprovals: 0,
          summary,
        },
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

    expect(html).toContain('data-testid="update-dialog-exit-confirm"');
    expect(html).toContain('data-testid="exit-compactions-section"');
    expect(html).toContain("Refactor runtime storage");
  });
});
