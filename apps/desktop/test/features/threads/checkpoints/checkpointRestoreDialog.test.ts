/**
 * Static rendering and interaction-contract tests for `CheckpointRestoreDialogBody`,
 * `CheckpointRestoreInlineDiff`, and shell modal predicate registration. Verifies grouped
 * safe/conflict/unavailable sections, default selection, `turn`/`cumulative` scope switcher,
 * inline dual-mode `<CodeView type="diff" />` with 8 MiB truncation and binary notices,
 * blocked reasons, secondary overwrite confirmation gate, TOCTOU notice, and Pamu Error ID alert.
 */
import { afterEach, describe, expect, test } from "bun:test";
import {
  CHECKPOINT_DIFF_MAX_BYTES,
  CHECKPOINT_DIFF_TRUNCATED_MARKER,
  type CheckpointDiffResult,
  type CheckpointRestorePreview,
  type CheckpointRestorePreviewFile,
} from "@pamu/contracts";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { I18nextProvider } from "react-i18next";
import { Dialog } from "@/components/ui/dialog";
import { TooltipProvider } from "@/components/ui/tooltip";
import { CheckpointRestoreDialogBody } from "@/features/threads/checkpoints/CheckpointRestoreDialog";
import {
  buildInlineDiffCacheKey,
  checkpointRestoreDialogStore,
} from "@/features/threads/checkpoints/checkpointRestoreDialogStore";
import i18n from "@/i18n";
import { isBlockingModalOpen } from "@/state";

const NOOP = () => {};

const SAMPLE_PATCH = [
  "diff --git a/src/app.ts b/src/app.ts",
  "index 1111111..2222222 100644",
  "--- a/src/app.ts",
  "+++ b/src/app.ts",
  "@@ -1,1 +1,1 @@",
  "-export const version = 2;",
  "+export const version = 1;",
  "",
].join("\n");

// Builds a CheckpointRestorePreviewFile fixture.
function makeFile(
  overrides: Partial<CheckpointRestorePreviewFile>,
): CheckpointRestorePreviewFile {
  return {
    path: "src/app.ts",
    oldPath: null,
    kind: "modified",
    classification: "safe",
    defaultSelected: true,
    additions: 4,
    deletions: 2,
    isBinary: false,
    reason: null,
    sourceTurnId: "turn-1",
    ...overrides,
  };
}

// Builds a complete CheckpointRestorePreview fixture spanning all four classifications.
function makeFullPreview(
  overrides: Partial<CheckpointRestorePreview> = {},
): CheckpointRestorePreview {
  const files: CheckpointRestorePreviewFile[] = [
    makeFile({
      path: "src/app.ts",
      kind: "modified",
      classification: "safe",
      defaultSelected: true,
    }),
    makeFile({
      path: "src/created.ts",
      kind: "added",
      classification: "safe",
      defaultSelected: true,
    }),
    makeFile({
      path: "src/removed.ts",
      kind: "deleted",
      classification: "safe",
      defaultSelected: true,
    }),
    makeFile({
      path: "src/ext.ts",
      kind: "modified",
      classification: "external_modified",
      defaultSelected: false,
      reason: "modified_on_disk",
    }),
    makeFile({
      path: "src/secondary-conflict.ts",
      kind: "modified",
      classification: "external_modified",
      defaultSelected: false,
      reason: "modified_on_disk",
    }),
    makeFile({
      path: "src/at-baseline.ts",
      kind: "modified",
      classification: "already_at_baseline",
      defaultSelected: false,
      reason: null,
    }),
    makeFile({
      path: "sub/module",
      kind: "modified",
      classification: "unavailable",
      defaultSelected: false,
      reason: "submodule_unsupported",
    }),
  ];
  return {
    threadId: "thread-1",
    turnId: "turn-1",
    scope: "turn",
    executionRoot: "/repo/pamu",
    includedTurnIds: ["turn-1"],
    files,
    safeCount: 3,
    externalModifiedCount: 1,
    unavailableCount: 1,
    canApply: true,
    blockedReason: null,
    otherActiveThreadCount: 0,
    ...overrides,
  };
}

// Builds default props for rendering CheckpointRestoreDialogBody in static tests.
function makeBaseProps(
  overrides: Partial<Parameters<typeof CheckpointRestoreDialogBody>[0]> = {},
): Parameters<typeof CheckpointRestoreDialogBody>[0] {
  const preview =
    overrides.preview !== undefined ? overrides.preview : makeFullPreview();
  return {
    scope: "turn",
    cumulativeAvailable: false,
    preview,
    previewLoading: false,
    previewError: null,
    selectedPaths: new Set(["src/app.ts", "src/created.ts", "src/removed.ts"]),
    confirmOverwriteConflicts: false,
    submitting: false,
    submitError: null,
    toctouRefreshed: false,
    expandedDiffPath: null,
    inlineDiffMode: "restore_preview",
    inlineDiffCache: {},
    inlineDiffLoading: false,
    inlineDiffError: null,
    onScopeChange: NOOP,
    onRetryPreview: NOOP,
    onToggleFile: NOOP,
    onSetAllSafeSelected: NOOP,
    onConfirmOverwriteChange: NOOP,
    onToggleExpandedDiff: NOOP,
    onInlineDiffModeChange: NOOP,
    onRetryInlineDiff: NOOP,
    onSubmit: NOOP,
    onCancel: NOOP,
    ...overrides,
  };
}

// Renders CheckpointRestoreDialogBody inside Dialog + TooltipProvider + I18nextProvider.
async function renderBody(
  locale: "zh-CN" | "en-US",
  props: Parameters<typeof CheckpointRestoreDialogBody>[0],
): Promise<string> {
  await i18n.changeLanguage(locale);
  return renderToStaticMarkup(
    createElement(
      I18nextProvider,
      { i18n },
      createElement(
        TooltipProvider,
        { delay: 0 },
        createElement(
          Dialog,
          { open: true },
          createElement(CheckpointRestoreDialogBody, props),
        ),
      ),
    ),
  );
}

afterEach(async () => {
  checkpointRestoreDialogStore.getState().reset();
  await i18n.changeLanguage("zh-CN");
});

describe("CheckpointRestoreDialogBody", () => {
  test("renders safe, conflict, and unavailable groups with action badges, reasons, and hidden scope toggle when cumulative unavailable", async () => {
    const zhHtml = await renderBody("zh-CN", makeBaseProps());
    expect(zhHtml).toContain('data-testid="checkpoint-restore-group-safe"');
    expect(zhHtml).toContain(
      'data-testid="checkpoint-restore-group-conflicts"',
    );
    expect(zhHtml).toContain(
      'data-testid="checkpoint-restore-group-unchanged"',
    );
    expect(zhHtml).toContain(
      'data-testid="checkpoint-restore-group-unavailable"',
    );
    expect(zhHtml).not.toContain(
      'data-testid="checkpoint-restore-scope-toggle"',
    );
    expect(zhHtml).not.toContain("还原内容");
    expect(zhHtml).toContain("删除新建文件");
    expect(zhHtml).toContain("恢复已删文件");
    expect(zhHtml).not.toContain("外部已修改");
    expect(zhHtml).not.toContain("编辑器未保存");
    expect(zhHtml).toContain("不支持自动恢复 Git 子模块");
    // No secondary overwrite gate when only safe files are selected.
    expect(zhHtml).not.toContain(
      'data-testid="checkpoint-restore-overwrite-gate"',
    );

    const enHtml = await renderBody(
      "en-US",
      makeBaseProps({ cumulativeAvailable: true }),
    );
    expect(enHtml).toContain('data-testid="checkpoint-restore-scope-toggle"');
    expect(enHtml).toContain("This reply only");
    expect(enHtml).toContain("Cumulative through latest");
    expect(enHtml).toContain("Delete created file");
    expect(enHtml).toContain("Restore deleted file");
    expect(enHtml).not.toContain("Modified externally");
    expect(enHtml).not.toContain("Unsaved in editor");
  });

  test("renders inline CodeView diff with restore_preview/turn mode toggle, 8 MiB truncation warning, and binary notice", async () => {
    const cacheKey = buildInlineDiffCacheKey(
      "turn",
      "restore_preview",
      "src/app.ts",
    );
    const diffHtml = await renderBody(
      "en-US",
      makeBaseProps({
        expandedDiffPath: "src/app.ts",
        inlineDiffMode: "restore_preview",
        inlineDiffCache: {
          [cacheKey]: {
            threadId: "thread-1",
            turnId: "turn-1",
            mode: "restore_preview",
            path: "src/app.ts",
            diff: SAMPLE_PATCH,
            truncated: false,
            totalBytes: SAMPLE_PATCH.length,
          },
        },
      }),
    );
    expect(diffHtml).toContain('data-testid="checkpoint-restore-inline-diff"');
    expect(diffHtml).toContain(
      'data-testid="checkpoint-restore-inline-diff-mode"',
    );
    expect(diffHtml).toContain("Restore impact");
    expect(diffHtml).toContain("Reply changes");
    expect(diffHtml).toContain("pamu-code-view-surface");

    const truncatedDiff: CheckpointDiffResult = {
      threadId: "thread-1",
      turnId: "turn-1",
      mode: "turn",
      path: "src/app.ts",
      diff: `${SAMPLE_PATCH}${CHECKPOINT_DIFF_TRUNCATED_MARKER}`,
      truncated: true,
      totalBytes: CHECKPOINT_DIFF_MAX_BYTES + 1024 * 1024,
    };
    const truncatedKey = buildInlineDiffCacheKey("turn", "turn", "src/app.ts");
    const truncatedHtml = await renderBody(
      "zh-CN",
      makeBaseProps({
        expandedDiffPath: "src/app.ts",
        inlineDiffMode: "turn",
        inlineDiffCache: { [truncatedKey]: truncatedDiff },
      }),
    );
    expect(truncatedHtml).toContain(
      'data-testid="checkpoint-restore-inline-diff-truncated"',
    );
    expect(truncatedHtml).toContain("8 MiB");

    const binaryPreview = makeFullPreview({
      files: [
        makeFile({
          path: "assets/logo.png",
          kind: "added",
          isBinary: true,
          additions: 0,
          deletions: 0,
        }),
      ],
    });
    const binaryKey = buildInlineDiffCacheKey(
      "turn",
      "restore_preview",
      "assets/logo.png",
    );
    const binaryHtml = await renderBody(
      "en-US",
      makeBaseProps({
        preview: binaryPreview,
        selectedPaths: new Set(["assets/logo.png"]),
        expandedDiffPath: "assets/logo.png",
        inlineDiffCache: {
          [binaryKey]: {
            threadId: "thread-1",
            turnId: "turn-1",
            mode: "restore_preview",
            path: "assets/logo.png",
            diff: "",
            truncated: false,
            totalBytes: 0,
          },
        },
      }),
    );
    expect(binaryHtml).toContain(
      'data-testid="checkpoint-restore-inline-diff-binary"',
    );
    expect(binaryHtml).toContain("logo.png");
  });

  test("renders secondary overwrite gate, blocked reason, TOCTOU notice, and submit error with Pamu Error ID", async () => {
    // Conflict selected without confirmation -> overwrite gate shown and submit button disabled.
    const conflictHtml = await renderBody(
      "zh-CN",
      makeBaseProps({
        selectedPaths: new Set(["src/app.ts", "src/ext.ts"]),
        confirmOverwriteConflicts: false,
      }),
    );
    expect(conflictHtml).toContain(
      'data-testid="checkpoint-restore-overwrite-gate"',
    );
    expect(conflictHtml).toContain(
      'data-testid="checkpoint-restore-overwrite-checkbox"',
    );
    expect(conflictHtml).toMatch(
      /<button[^>]*disabled=""[^>]*data-testid="checkpoint-restore-submit-button"|<button[^>]*data-testid="checkpoint-restore-submit-button"[^>]*\sdisabled(?:=""|\s|>)/,
    );

    // Non-blocking warning when other threads are active in the same execution root.
    const siblingWarnHtml = await renderBody(
      "en-US",
      makeBaseProps({
        preview: makeFullPreview({
          canApply: true,
          blockedReason: null,
          otherActiveThreadCount: 2,
        }),
      }),
    );
    expect(siblingWarnHtml).toContain(
      'data-testid="checkpoint-restore-other-active-warning"',
    );
    expect(siblingWarnHtml).toContain("2 other task(s) are active");
    expect(siblingWarnHtml).not.toMatch(
      /<button[^>]*disabled=""[^>]*data-testid="checkpoint-restore-submit-button"|<button[^>]*data-testid="checkpoint-restore-submit-button"[^>]*\sdisabled(?:=""|\s|>)/,
    );

    // Blocked reason + TOCTOU notice + submit error with Pamu Error ID.
    const alertHtml = await renderBody(
      "en-US",
      makeBaseProps({
        preview: makeFullPreview({
          canApply: false,
          blockedReason: "turn_active",
        }),
        toctouRefreshed: true,
        submitError: {
          message: "Checkpoint restore failed.",
          errorId: "PAMU-ERR-777",
          code: "checkpoint_restore_failed",
          isConflictConfirmationRequired: false,
        },
      }),
    );
    expect(alertHtml).toContain(
      'data-testid="checkpoint-restore-blocked-alert"',
    );
    expect(alertHtml).toContain(
      'data-testid="checkpoint-restore-toctou-notice"',
    );
    expect(alertHtml).toContain(
      'data-testid="checkpoint-restore-submit-error"',
    );
    expect(alertHtml).toContain("PAMU-ERR-777");
    expect(alertHtml).toMatch(
      /<button[^>]*disabled=""[^>]*data-testid="checkpoint-restore-submit-button"|<button[^>]*data-testid="checkpoint-restore-submit-button"[^>]*\sdisabled(?:=""|\s|>)/,
    );
  });

  test("checkpointRestoreDialogStore.openDialog updates open state without duplicating OverlayModalScope", () => {
    expect(isBlockingModalOpen()).toBe(false);
    checkpointRestoreDialogStore.getState().openDialog({
      threadId: "thread-1",
      turnId: "turn-1",
      checkpoint: {
        turnId: "turn-1",
        status: "ready",
        executionRoot: "/repo/pamu",
        files: [],
        fileCount: 1,
        additionCount: 1,
        deletionCount: 0,
        filesTruncated: false,
        headChanged: false,
        concurrentSiblingTurn: false,
        errorCode: null,
        errorMessage: null,
        restoredAt: null,
        updatedAt: 1000,
      },
      executionRoot: "/repo/pamu",
    });
    expect(checkpointRestoreDialogStore.getState().open).toBe(true);
    expect(isBlockingModalOpen()).toBe(false);
    checkpointRestoreDialogStore.getState().closeDialog();
    expect(checkpointRestoreDialogStore.getState().open).toBe(false);
  });
});
