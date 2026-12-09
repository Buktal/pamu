/**
 * Tests verifying that in-flight checkpoint restores (`RuntimeExitSummary.activeCheckpointRestores`)
 * are classified as active work and rendered clearly in both `ExitConfirmDialogBody` and
 * `UpdateStatusDialogBody` across `zh-CN` and `en-US` locales.
 */
import { afterEach, describe, expect, test } from "bun:test";
import type {
  ActiveCheckpointRestoreSummary,
  DesktopUpdateState,
  RuntimeExitSummary,
} from "@pamu/contracts";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { I18nextProvider } from "react-i18next";
import { Dialog } from "@/components/ui/dialog";
import { classifyExitContinuationMode } from "@/features/shell/lifecycle/continuationBarrier";
import { ExitConfirmDialogBody } from "@/features/shell/lifecycle/ExitConfirmDialog";
import { UpdateStatusDialogBody } from "@/features/updater/UpdateStatusDialog";
import {
  createInitialUpdateState,
  useUpdaterStore,
} from "@/features/updater/updaterStore";
import i18n from "@/i18n";
import {
  installTestTransports,
  resetTestTransports,
} from "../../support/transportHarness";
import { resetUpdaterStoreForTesting } from "../updater/resetUpdaterStore";

// Builds one deterministic in-flight checkpoint restore summary for exit/update barrier tests.
function makeRestoreSummary(
  overrides: Partial<ActiveCheckpointRestoreSummary> = {},
): ActiveCheckpointRestoreSummary {
  return {
    txId: "tx-restore-1",
    threadId: "thread-1",
    threadTitle: "Refactor auth guard",
    targetTurnId: "turn-5",
    executionRoot: "/repo/pamu",
    selectedFileCount: 4,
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
  resetTestTransports();
  resetUpdaterStoreForTesting();
  await i18n.changeLanguage("zh-CN");
});

describe("safe-exit and updater barrier for in-flight checkpoint restores", () => {
  test("classifyExitContinuationMode treats activeCheckpointRestores as active work alone and combined with unsaved files", () => {
    const restore = makeRestoreSummary();

    expect(
      classifyExitContinuationMode({
        activeTurns: [],
        pendingInteractions: [],
        unsavedFiles: [],
        activeCheckpointRestores: [restore],
      }),
    ).toBe("active_work_only");

    expect(
      classifyExitContinuationMode({
        activeTurns: 0,
        pendingApprovals: 0,
        unsavedFiles: 1,
        summary: {
          shuttingDown: false,
          activeTurns: [],
          pendingInteractions: [],
          unsavedFiles: [
            {
              workspaceId: "ws-1",
              workspaceName: "Pamu",
              relativePath: "src/app.ts",
              hasConflict: false,
              missingOnDisk: false,
            },
          ],
          activeWorktreeCreations: [],
          activeCheckpointRestores: [restore],
          activeGitDeliveries: [],
          activeCompactions: [],
        },
      }),
    ).toBe("combined");
  });

  test("ExitConfirmDialogBody renders activeCheckpointRestores in zh-CN and en-US", async () => {
    const summary: RuntimeExitSummary = {
      shuttingDown: false,
      activeTurns: [],
      pendingInteractions: [],
      unsavedFiles: [],
      activeWorktreeCreations: [],
      activeCheckpointRestores: [makeRestoreSummary()],
      activeGitDeliveries: [],
      activeCompactions: [],
    };

    const zhHtml = await renderInLocale(
      "zh-CN",
      createElement(ExitConfirmDialogBody, {
        exitPrompt: summary,
        exitSettling: false,
        exitSaving: false,
        onCancelExit: () => {},
        onConfirmExit: () => {},
        onSaveAllAndExit: () => {},
        onDiscardUnsavedAndExit: () => {},
      }),
    );
    expect(zhHtml).toContain('data-testid="exit-checkpoint-restores-section"');
    expect(zhHtml).toContain(
      'data-testid="exit-checkpoint-restore-tx-restore-1"',
    );
    expect(zhHtml).toContain("Refactor auth guard");
    expect(zhHtml).toContain("4 个文件");
    expect(zhHtml).toContain("恢复中");

    const enHtml = await renderInLocale(
      "en-US",
      createElement(ExitConfirmDialogBody, {
        exitPrompt: summary,
        exitSettling: false,
        exitSaving: false,
        onCancelExit: () => {},
        onConfirmExit: () => {},
        onSaveAllAndExit: () => {},
        onDiscardUnsavedAndExit: () => {},
      }),
    );
    expect(enHtml).toContain("Checkpoint restores in progress (1)");
    expect(enHtml).toContain("Refactor auth guard");
    expect(enHtml).toContain("4 files");
    expect(enHtml).toContain("Restoring");
  });

  test("UpdateStatusDialogBody and useUpdaterStore surface activeCheckpointRestores on needs_confirmation", async () => {
    const restore = makeRestoreSummary({
      txId: "tx-update-1",
      threadTitle: "Update barrier thread",
      selectedFileCount: 1,
    });
    const summary: RuntimeExitSummary = {
      shuttingDown: false,
      activeTurns: [],
      pendingInteractions: [],
      unsavedFiles: [],
      activeWorktreeCreations: [],
      activeCheckpointRestores: [restore],
      activeGitDeliveries: [],
      activeCompactions: [],
    };

    installTestTransports({
      shell: {
        syncUnsavedBuffers: async () => {},
        installUpdateAndRestart: async () => ({
          kind: "needs_confirmation",
          activeTurns: 0,
          pendingApprovals: 0,
          unsavedFiles: 0,
          summary,
        }),
      },
    });

    const outcome = await useUpdaterStore
      .getState()
      .installUpdateAndRestart(false);
    expect(outcome.kind).toBe("needs_confirmation");
    const pending = useUpdaterStore.getState().pendingInstallConfirmation;
    expect(pending?.summary.activeCheckpointRestores).toHaveLength(1);

    const downloadedState: DesktopUpdateState = {
      ...createInitialUpdateState(),
      status: "downloaded",
      availableVersion: "0.2.0",
      downloadedVersion: "0.2.0",
      inAppUpdateSupported: true,
    };

    const html = await renderInLocale(
      "en-US",
      createElement(UpdateStatusDialogBody, {
        state: downloadedState,
        actionPending: false,
        pendingInstallConfirmation: pending,
        onClose: () => {},
        onCheckForUpdates: () => {},
        onDownloadUpdate: () => {},
        onRequestInstall: () => {},
        onConfirmInstall: () => {},
        onCancelConfirmation: () => {},
        onOpenExternalUrl: () => {},
        onReportUpdateError: () => {},
      }),
    );
    expect(html).toContain('data-testid="update-dialog-exit-confirm"');
    expect(html).toContain('data-testid="exit-checkpoint-restores-section"');
    expect(html).toContain("Update barrier thread");
    expect(html).toContain("1 file");
    expect(html).toContain("Checkpoint restores in progress (1)");
  });
});
