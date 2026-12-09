/**
 * Unit and static-rendering tests for `InterruptedRestoreBanner`, `InterruptedRestoreBannerView`,
 * and its rollback / dismiss action coordinators. Verifies interrupted file count & path preview,
 * disabled rollback explanation when `preRestoreRefAvailable === false`, workbench sync and
 * `restoreInProgress` locking on rollback, Pamu Error ID surfacing on failure, and confirmed dismiss.
 */
import { afterEach, describe, expect, test } from "bun:test";
import type { InterruptedCheckpointRestore } from "@pamu/contracts";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { I18nextProvider } from "react-i18next";
import { CommandFailure } from "@/agent/errors";
import { createCheckpointRestoreDialogStore } from "@/features/checkpoints/checkpointRestoreDialogStore";
import {
  executeInterruptedRestoreDismiss,
  executeInterruptedRestoreRollback,
  InterruptedRestoreBannerView,
} from "@/features/checkpoints/InterruptedRestoreBanner";
import i18n from "@/i18n";

const NOOP = () => {};

// Builds a deterministic InterruptedCheckpointRestore fixture.
function makeInterrupted(
  overrides: Partial<InterruptedCheckpointRestore> = {},
): InterruptedCheckpointRestore {
  return {
    txId: "tx-int-1",
    threadId: "thread-1",
    targetTurnId: "turn-3",
    scope: "turn",
    executionRoot: "/repo/pamu",
    selectedPaths: ["src/a.ts", "src/b.ts", "src/c.ts", "src/d.ts", "src/e.ts"],
    preRestoreRefAvailable: true,
    errorCode: null,
    errorMessage: null,
    startedAt: 1_000,
    finishedAt: null,
    ...overrides,
  };
}

// Renders InterruptedRestoreBannerView in the given locale for static markup assertions.
async function renderBanner(
  locale: "zh-CN" | "en-US",
  props: Parameters<typeof InterruptedRestoreBannerView>[0],
): Promise<string> {
  await i18n.changeLanguage(locale);
  return renderToStaticMarkup(
    createElement(
      I18nextProvider,
      { i18n },
      createElement(InterruptedRestoreBannerView, props),
    ),
  );
}

afterEach(async () => {
  await i18n.changeLanguage("zh-CN");
});

describe("InterruptedRestoreBannerView and action coordinators", () => {
  test("renders interrupted state, file count, path preview with overflow summary, and both actions in zh-CN and en-US", async () => {
    const restore = makeInterrupted();

    const zhHtml = await renderBanner("zh-CN", {
      restore,
      rollingBack: false,
      dismissing: false,
      error: null,
      onRollback: NOOP,
      onRequestDismiss: NOOP,
    });
    expect(zhHtml).toContain('data-testid="interrupted-restore-banner"');
    expect(zhHtml).toContain("上次工作区文件恢复在完成前中断");
    expect(zhHtml).toContain("src/a.ts");
    expect(zhHtml).toContain("src/b.ts");
    expect(zhHtml).toContain("src/c.ts");
    expect(zhHtml).toContain("等共 5 个文件");
    expect(zhHtml).toContain(
      'data-testid="interrupted-restore-rollback-button"',
    );
    expect(zhHtml).not.toMatch(
      /<button[^>]*data-testid="interrupted-restore-rollback-button"[^>]*\sdisabled(?:=""|\s|>)/,
    );
    expect(zhHtml).toContain(
      'data-testid="interrupted-restore-dismiss-button"',
    );

    const enHtml = await renderBanner("en-US", {
      restore,
      rollingBack: false,
      dismissing: false,
      error: null,
      onRollback: NOOP,
      onRequestDismiss: NOOP,
    });
    expect(enHtml).toContain("interrupted before completion");
    expect(enHtml).toContain("+2 more");
    expect(enHtml).toContain("Roll back to pre-restore state");
    expect(enHtml).toContain("Keep current workspace &amp; dismiss");
  });

  test("disables rollback button with explicit explanation when preRestoreRefAvailable is false and displays error with Pamu Error ID", async () => {
    const html = await renderBanner("en-US", {
      restore: makeInterrupted({
        selectedPaths: ["src/only.ts"],
        preRestoreRefAvailable: false,
      }),
      rollingBack: false,
      dismissing: false,
      error: {
        message: "Pre-restore ref missing",
        errorId: "PAMU-INT-404",
        code: "checkpoint_interrupted_restore_missing",
        isConflictConfirmationRequired: false,
      },
      onRollback: NOOP,
      onRequestDismiss: NOOP,
    });

    expect(html).toContain(
      'data-testid="interrupted-restore-pre-ref-unavailable"',
    );
    expect(html).toMatch(
      /<button[^>]*disabled=""[^>]*data-testid="interrupted-restore-rollback-button"|<button[^>]*data-testid="interrupted-restore-rollback-button"[^>]*\sdisabled(?:=""|\s|>)/,
    );
    expect(html).toContain('data-testid="interrupted-restore-error"');
    expect(html).toContain("PAMU-INT-404");
  });

  test("executeInterruptedRestoreRollback locks restoreInProgress, calls transport, syncs workbench, and surfaces structured error on failure", async () => {
    const restore = makeInterrupted({
      selectedPaths: ["src/a.ts", "src/b.ts"],
    });
    const dialogStore = createCheckpointRestoreDialogStore();
    const syncCalls: Array<{
      executionRoot: string;
      affectedPaths: readonly string[];
    }> = [];
    let observedInProgressDuringCall = false;

    const okOutcome = await executeInterruptedRestoreRollback(restore, {
      dialogStore,
      rollbackInterruptedRestore: async ({ threadId, txId }) => {
        observedInProgressDuringCall = dialogStore.getState().restoreInProgress;
        expect(threadId).toBe("thread-1");
        expect(txId).toBe("tx-int-1");
        return {
          txId,
          threadId,
          restoredPaths: ["src/a.ts", "src/b.ts"],
          finishedAt: 3_000,
        };
      },
      syncWorkbench: async (params) => {
        syncCalls.push({
          executionRoot: params.executionRoot,
          affectedPaths: params.affectedPaths,
        });
      },
    });

    expect(observedInProgressDuringCall).toBe(true);
    expect(dialogStore.getState().restoreInProgress).toBe(false);
    expect(okOutcome.ok).toBe(true);
    expect(syncCalls).toEqual([
      {
        executionRoot: "/repo/pamu",
        affectedPaths: ["src/a.ts", "src/b.ts"],
      },
    ]);

    const failOutcome = await executeInterruptedRestoreRollback(restore, {
      dialogStore,
      rollbackInterruptedRestore: async () => {
        throw new CommandFailure({
          code: "checkpoint_restore_failed",
          errorId: "PAMU-RB-9",
          message: "disk locked",
        });
      },
      syncWorkbench: async () => {},
    });
    expect(dialogStore.getState().restoreInProgress).toBe(false);
    expect(failOutcome.ok).toBe(false);
    if (!failOutcome.ok) {
      expect(failOutcome.error.errorId).toBe("PAMU-RB-9");
    }
  });

  test("executeInterruptedRestoreDismiss invokes transport with threadId and txId and reports structured failures", async () => {
    const restore = makeInterrupted();
    const calls: Array<[string, string]> = [];

    const ok = await executeInterruptedRestoreDismiss(restore, {
      dismissInterruptedRestore: async ({ threadId, txId }) => {
        calls.push([threadId, txId]);
      },
    });
    expect(ok.ok).toBe(true);
    expect(calls).toEqual([["thread-1", "tx-int-1"]]);

    const fail = await executeInterruptedRestoreDismiss(restore, {
      dismissInterruptedRestore: async () => {
        throw new CommandFailure({
          code: "checkpoint_interrupted_restore_missing",
          errorId: "PAMU-DISMISS-1",
          message: "already dismissed",
        });
      },
    });
    expect(fail.ok).toBe(false);
    if (!fail.ok) {
      expect(fail.error.errorId).toBe("PAMU-DISMISS-1");
    }
  });
});
