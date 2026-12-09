/**
 * Tests verifying that in-flight Git remote deliveries (`RuntimeExitSummary.activeGitDeliveries`)
 * are classified as active work and rendered clearly in both `ExitConfirmDialogBody` and
 * `UpdateStatusDialogBody` across `zh-CN` and `en-US` locales.
 */
import { afterEach, describe, expect, test } from "bun:test";
import type {
  ActiveGitDeliverySummary,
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

// Builds one deterministic in-flight Git delivery summary for exit/update barrier tests.
function makeGitDeliverySummary(
  overrides: Partial<ActiveGitDeliverySummary> = {},
): ActiveGitDeliverySummary {
  return {
    operationId: "git-delivery-1",
    kind: "push",
    workspaceId: "ws-1",
    workspaceName: "Pamu",
    executionRoot: "/repo/pamu",
    branchName: "feat/remote-push",
    remoteName: "origin",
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

describe("safe-exit and updater barrier for in-flight Git deliveries", () => {
  test("classifyExitContinuationMode treats activeGitDeliveries as active work alone and combined with unsaved files", () => {
    const delivery = makeGitDeliverySummary();

    expect(
      classifyExitContinuationMode({
        activeTurns: [],
        pendingInteractions: [],
        unsavedFiles: [],
        activeGitDeliveries: [delivery],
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
          activeCheckpointRestores: [],
          activeGitDeliveries: [delivery],
          activeCompactions: [],
        },
      }),
    ).toBe("combined");
  });

  test("ExitConfirmDialogBody renders activeGitDeliveries for push and PR creation in zh-CN and en-US", async () => {
    const summary: RuntimeExitSummary = {
      shuttingDown: false,
      activeTurns: [],
      pendingInteractions: [],
      unsavedFiles: [],
      activeWorktreeCreations: [],
      activeCheckpointRestores: [],
      activeGitDeliveries: [
        makeGitDeliverySummary(),
        makeGitDeliverySummary({
          operationId: "git-delivery-2",
          kind: "create_pull_request",
          branchName: "feat/pr-review",
          remoteName: null,
        }),
      ],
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
    expect(zhHtml).toContain('data-testid="exit-git-deliveries-section"');
    expect(zhHtml).toContain('data-testid="exit-git-delivery-git-delivery-1"');
    expect(zhHtml).toContain('data-testid="exit-git-delivery-git-delivery-2"');
    expect(zhHtml).toContain("feat/remote-push");
    expect(zhHtml).toContain("origin");
    expect(zhHtml).toContain("推送中");
    expect(zhHtml).toContain("创建 PR 中");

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
    expect(enHtml).toContain("Remote Git deliveries in progress (2)");
    expect(enHtml).toContain("feat/remote-push");
    expect(enHtml).toContain("Pushing");
    expect(enHtml).toContain("Creating PR");
  });

  test("UpdateStatusDialogBody and useUpdaterStore surface activeGitDeliveries on needs_confirmation", async () => {
    const delivery = makeGitDeliverySummary({
      operationId: "git-delivery-update-1",
      branchName: "feat/release",
      remoteName: "upstream",
      workspaceName: "Core Repo",
    });
    const summary: RuntimeExitSummary = {
      shuttingDown: false,
      activeTurns: [],
      pendingInteractions: [],
      unsavedFiles: [],
      activeWorktreeCreations: [],
      activeCheckpointRestores: [],
      activeGitDeliveries: [delivery],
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
    expect(pending?.summary.activeGitDeliveries).toHaveLength(1);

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
    expect(html).toContain('data-testid="exit-git-deliveries-section"');
    expect(html).toContain("feat/release");
    expect(html).toContain("upstream");
    expect(html).toContain("Core Repo");
    expect(html).toContain("Remote Git deliveries in progress (1)");
  });
});
