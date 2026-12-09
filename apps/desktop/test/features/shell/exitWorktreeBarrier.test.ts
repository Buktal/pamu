/**
 * Tests verifying that in-flight managed worktree creations are classified as active work
 * and surfaced clearly in both `ExitConfirmDialogBody` and `UpdateStatusDialogBody`
 * across zh-CN and en-US locales.
 */
import { afterEach, describe, expect, test } from "bun:test";
import type {
  ActiveWorktreeCreationSummary,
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

// Builds one deterministic in-flight managed worktree creation summary for exit/update barrier tests.
function makeCreationSummary(
  overrides: Partial<ActiveWorktreeCreationSummary> = {},
): ActiveWorktreeCreationSummary {
  return {
    operationId: "wt-op-1",
    workspaceId: "ws-1",
    workspaceName: "Pamu",
    branchName: "pamu/a1b2c3d4",
    worktreePath: "/data/worktrees/a1b2c3d4/pamu",
    ...overrides,
  };
}

// Renders a React dialog body under I18nextProvider and Dialog root in the target locale.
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

afterEach(() => {
  resetTestTransports();
  resetUpdaterStoreForTesting();
});

describe("safe-exit and updater barrier for in-flight worktree creations", () => {
  test("classifyExitContinuationMode treats activeWorktreeCreations as active work alone and combined with unsaved files", () => {
    const creation = makeCreationSummary();

    expect(
      classifyExitContinuationMode({
        activeTurns: [],
        pendingInteractions: [],
        unsavedFiles: [],
        activeWorktreeCreations: [creation],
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
          activeWorktreeCreations: [creation],
          activeGitDeliveries: [],
          activeCompactions: [],
        },
      }),
    ).toBe("combined");
  });

  test("ExitConfirmDialogBody renders active worktree creations in zh-CN and en-US", async () => {
    const summary: RuntimeExitSummary = {
      shuttingDown: false,
      activeTurns: [],
      pendingInteractions: [],
      unsavedFiles: [],
      activeWorktreeCreations: [makeCreationSummary()],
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
    expect(zhHtml).toContain('data-testid="exit-worktree-creations-section"');
    expect(zhHtml).toContain('data-testid="exit-worktree-creation-wt-op-1"');
    expect(zhHtml).toContain("pamu/a1b2c3d4");
    expect(zhHtml).toContain("Pamu");
    expect(zhHtml).toContain("创建中");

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
    expect(enHtml).toContain("Worktree creations in progress (1)");
    expect(enHtml).toContain("pamu/a1b2c3d4");
    expect(enHtml).toContain("Creating");
  });

  test("UpdateStatusDialogBody and useUpdaterStore surface activeWorktreeCreations on needs_confirmation", async () => {
    const creation = makeCreationSummary({
      operationId: "wt-op-update",
      branchName: "feat/isolated",
    });
    const summary: RuntimeExitSummary = {
      shuttingDown: false,
      activeTurns: [],
      pendingInteractions: [],
      unsavedFiles: [],
      activeWorktreeCreations: [creation],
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
    expect(pending?.summary.activeWorktreeCreations).toHaveLength(1);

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
    expect(html).toContain('data-testid="exit-worktree-creations-section"');
    expect(html).toContain("feat/isolated");
    expect(html).toContain("Worktree creations in progress (1)");
  });
});
