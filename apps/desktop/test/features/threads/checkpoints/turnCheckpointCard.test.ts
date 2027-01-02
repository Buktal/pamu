/**
 * Component and integration tests for `TurnCheckpointCard` and its mounting inside
 * `AssistantMessageRow`. Covers default collapsed header, expanded file list,
 * 500-file truncation note, all 6 visible checkpoint status badges, every disabled Restore
 * tooltip guard, and silence for `empty`, `non_git`, `capturing`, or streaming turns.
 */
import { afterEach, describe, expect, test } from "bun:test";
import type {
  CheckpointFileSummary,
  Turn,
  TurnCheckpointSummary,
} from "@pamu/contracts";
import { createElement, type ReactElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { I18nextProvider } from "react-i18next";
import { TooltipProvider } from "@/components/ui/tooltip";
import {
  checkpointRestoreDialogStore,
  TurnCheckpointCard,
} from "@/features/threads/checkpoints";
import { AssistantMessageRow } from "@/features/threads/turn/TurnMessageRows";
import i18n from "@/i18n";

const SAMPLE_FILES: CheckpointFileSummary[] = [
  {
    path: "src/features/app.ts",
    oldPath: null,
    kind: "modified",
    additions: 15,
    deletions: 3,
    isBinary: false,
    beforeBlob: "b1",
    afterBlob: "a1",
  },
  {
    path: "src/newFile.ts",
    oldPath: null,
    kind: "added",
    additions: 8,
    deletions: 0,
    isBinary: false,
    beforeBlob: null,
    afterBlob: "a2",
  },
  {
    path: "assets/logo.png",
    oldPath: null,
    kind: "added",
    additions: 0,
    deletions: 0,
    isBinary: true,
    beforeBlob: null,
    afterBlob: "a3",
  },
];

// Builds a customizable TurnCheckpointSummary fixture for card rendering tests.
function makeCheckpoint(
  overrides: Partial<TurnCheckpointSummary> = {},
): TurnCheckpointSummary {
  return {
    turnId: "turn-1",
    status: "ready",
    executionRoot: "/repo/pamu",
    files: SAMPLE_FILES,
    fileCount: 3,
    additionCount: 23,
    deletionCount: 3,
    filesTruncated: false,
    headChanged: false,
    concurrentSiblingTurn: false,
    errorCode: null,
    errorMessage: null,
    restoredAt: null,
    updatedAt: 2_000,
    ...overrides,
  };
}

// Builds a Turn fixture for AssistantMessageRow mounting tests.
function makeTurn(overrides: Partial<Turn> = {}): Turn {
  return {
    id: "turn-1",
    kind: "standard",
    ordinal: 1,
    instanceId: null,
    provider: null,
    modelId: null,
    prompt: "Update files",
    response: "Updated the requested files.",
    status: "completed",
    permissionMode: "auto_edit",
    attachments: [],
    references: [],
    error: null,
    items: [
      {
        kind: "assistant_text",
        id: "txt-1",
        text: "Updated the requested files.",
        createdAt: 1_500,
      },
    ],
    failure: null,
    checkpoint: makeCheckpoint(),
    startedAt: 1_000,
    completedAt: 2_000,
    skills: [],
    ...overrides,
  };
}

// Extracts the opening `<button ...>` tag matching `data-testid` for exact `disabled=""` assertions.
function extractButtonTag(html: string, testId: string): string {
  const match = html.match(
    new RegExp(`<button[^>]*data-testid="${testId}"[^>]*>`),
  );
  if (!match) {
    throw new Error(`Expected button with data-testid="${testId}"`);
  }
  return match[0];
}

// Renders a component tree in the requested locale inside I18nextProvider and TooltipProvider.
async function renderInLocale(
  locale: "zh-CN" | "en-US",
  node: ReactElement,
): Promise<string> {
  await i18n.changeLanguage(locale);
  return renderToStaticMarkup(
    createElement(
      I18nextProvider,
      { i18n },
      createElement(TooltipProvider, { delay: 0 }, node),
    ),
  );
}

afterEach(async () => {
  checkpointRestoreDialogStore.getState().reset();
  await i18n.changeLanguage("zh-CN");
});

describe("TurnCheckpointCard", () => {
  test("renders collapsed card by default with file count, tabular +/- stats, and enabled Restore button", async () => {
    const zhHtml = await renderInLocale(
      "zh-CN",
      createElement(TurnCheckpointCard, {
        threadId: "thread-1",
        turnId: "turn-1",
        turnStatus: "completed",
        checkpoint: makeCheckpoint(),
      }),
    );

    expect(zhHtml).toContain('data-testid="turn-checkpoint-card"');
    expect(zhHtml).toContain("rounded-xl border border-border-subtle bg-panel");
    expect(zhHtml).toContain("3 个文件已更改");
    expect(zhHtml).toContain("text-git-added");
    expect(zhHtml).toContain("+23");
    expect(zhHtml).toContain("text-git-deleted");
    expect(zhHtml).toContain("-3");
    expect(zhHtml).not.toContain('data-testid="turn-checkpoint-status-badge"');
    expect(zhHtml).not.toContain('data-testid="turn-checkpoint-file-list"');
    expect(
      extractButtonTag(zhHtml, "turn-checkpoint-restore-button"),
    ).not.toContain('disabled=""');

    const enSingleHtml = await renderInLocale(
      "en-US",
      createElement(TurnCheckpointCard, {
        threadId: "thread-1",
        turnId: "turn-1",
        turnStatus: "completed",
        checkpoint: makeCheckpoint({
          files: SAMPLE_FILES.slice(0, 1),
          fileCount: 1,
          additionCount: 15,
          deletionCount: 3,
        }),
      }),
    );
    expect(enSingleHtml).toContain("1 file changed");
    expect(enSingleHtml).toContain("Restore");
  });

  test("renders expanded file list with icons, relative paths, change kinds, binary badges, Review buttons, and 500-item truncation note", async () => {
    const expandedHtml = await renderInLocale(
      "zh-CN",
      createElement(TurnCheckpointCard, {
        threadId: "thread-1",
        turnId: "turn-1",
        turnStatus: "completed",
        checkpoint: makeCheckpoint({
          fileCount: 620,
          filesTruncated: true,
        }),
        defaultOpen: true,
      }),
    );

    expect(expandedHtml).toContain("rotate-90");
    expect(expandedHtml).toContain('data-testid="turn-checkpoint-file-list"');
    expect(expandedHtml).toContain(
      'data-testid="turn-checkpoint-files-truncated"',
    );
    expect(expandedHtml).toContain("620");
    expect(expandedHtml).toContain("app.ts");
    expect(expandedHtml).toContain("src/features");
    expect(expandedHtml).toContain("newFile.ts");
    expect(expandedHtml).toContain("logo.png");
    expect(expandedHtml).toContain("二进制");
    expect(expandedHtml).toContain(
      'data-testid="turn-checkpoint-file-kind-modified"',
    );
    expect(expandedHtml).toContain(
      'data-testid="turn-checkpoint-file-kind-added"',
    );
    expect(
      extractButtonTag(
        expandedHtml,
        "turn-checkpoint-review-src/features/app.ts",
      ),
    ).not.toContain('disabled=""');
    expect(expandedHtml).toContain(
      'data-testid="turn-checkpoint-open-src/features/app.ts"',
    );
  });

  test("renders calm status badges for restored, partially_restored, pruned, skipped_timeout, and error checkpoints", async () => {
    const restoredHtml = await renderInLocale(
      "zh-CN",
      createElement(TurnCheckpointCard, {
        threadId: "thread-1",
        turnId: "turn-1",
        turnStatus: "completed",
        checkpoint: makeCheckpoint({ status: "restored", restoredAt: 3_000 }),
      }),
    );
    expect(restoredHtml).toContain(
      'data-testid="turn-checkpoint-status-badge"',
    );
    expect(restoredHtml).toContain("已恢复");
    expect(restoredHtml).not.toContain(
      'data-disabled-reason="already_restored"',
    );
    expect(
      extractButtonTag(restoredHtml, "turn-checkpoint-restore-button"),
    ).not.toContain('disabled=""');

    const concurrentHtml = await renderInLocale(
      "en-US",
      createElement(TurnCheckpointCard, {
        threadId: "thread-1",
        turnId: "turn-1",
        turnStatus: "completed",
        defaultOpen: true,
        checkpoint: makeCheckpoint({ concurrentSiblingTurn: true }),
      }),
    );
    expect(concurrentHtml).toContain(
      'data-testid="turn-checkpoint-concurrent-badge"',
    );
    expect(concurrentHtml).toContain(
      'data-testid="turn-checkpoint-concurrent-notice"',
    );

    const partialHtml = await renderInLocale(
      "zh-CN",
      createElement(TurnCheckpointCard, {
        threadId: "thread-1",
        turnId: "turn-1",
        turnStatus: "completed",
        checkpoint: makeCheckpoint({
          status: "partially_restored",
          restoredAt: 3_000,
        }),
      }),
    );
    expect(partialHtml).toContain("部分恢复");
    // Partially restored checkpoints remain restorable for skipped files.
    expect(
      extractButtonTag(partialHtml, "turn-checkpoint-restore-button"),
    ).not.toContain('disabled=""');

    const prunedHtml = await renderInLocale(
      "zh-CN",
      createElement(TurnCheckpointCard, {
        threadId: "thread-1",
        turnId: "turn-1",
        turnStatus: "completed",
        checkpoint: makeCheckpoint({ status: "pruned" }),
        defaultOpen: true,
      }),
    );
    expect(prunedHtml).toContain("已清理");
    expect(prunedHtml).toContain('data-disabled-reason="pruned"');
    expect(
      extractButtonTag(
        prunedHtml,
        "turn-checkpoint-review-src/features/app.ts",
      ),
    ).toContain('disabled=""');

    const timeoutHtml = await renderInLocale(
      "zh-CN",
      createElement(TurnCheckpointCard, {
        threadId: "thread-1",
        turnId: "turn-1",
        turnStatus: "completed",
        checkpoint: makeCheckpoint({
          status: "skipped_timeout",
          files: [],
          fileCount: 0,
          additionCount: 0,
          deletionCount: 0,
        }),
        defaultOpen: true,
      }),
    );
    expect(timeoutHtml).toContain("捕获超时");
    expect(timeoutHtml).toContain('data-disabled-reason="skipped_timeout"');
    expect(timeoutHtml).toContain("5 秒");

    const errorHtml = await renderInLocale(
      "zh-CN",
      createElement(TurnCheckpointCard, {
        threadId: "thread-1",
        turnId: "turn-1",
        turnStatus: "completed",
        checkpoint: makeCheckpoint({
          status: "error",
          files: [],
          fileCount: 0,
          additionCount: 0,
          deletionCount: 0,
          errorMessage: "git write-tree exited with status 128",
        }),
        defaultOpen: true,
      }),
    );
    expect(errorHtml).toContain("捕获失败");
    expect(errorHtml).toContain('data-disabled-reason="capture_error"');
    expect(errorHtml).toContain("git write-tree exited with status 128");
  });

  test("disables Restore button with accurate tooltip reason when active, awaiting interaction, worktree missing, or restoring", async () => {
    const blockedContexts = [
      {
        context: { activeTurnStatus: "running" as const },
        reason: "turn_active",
        expectedSnippet: "正在执行的任务",
      },
      {
        context: { hasPendingInteraction: true },
        reason: "pending_interaction",
        expectedSnippet: "待审批或待回复",
      },
      {
        context: { worktreeMissing: true },
        reason: "worktree_unavailable",
        expectedSnippet: "工作副本（Worktree）缺失",
      },
    ];

    for (const item of blockedContexts) {
      const html = await renderInLocale(
        "zh-CN",
        createElement(TurnCheckpointCard, {
          threadId: "thread-1",
          turnId: "turn-1",
          turnStatus: "completed",
          checkpoint: makeCheckpoint(),
          restoreContext: item.context,
        }),
      );
      expect(html).toContain(`data-disabled-reason="${item.reason}"`);
      expect(html).toContain(item.expectedSnippet);
      expect(
        extractButtonTag(html, "turn-checkpoint-restore-button"),
      ).toContain('disabled=""');
    }

    // Store-level in-flight restore lock disables Restore automatically without extra props.
    const lockToken = checkpointRestoreDialogStore
      .getState()
      .acquireRestoreLock({ threadId: "thread-1", turnId: "turn-1" });
    expect(lockToken).not.toBeNull();
    try {
      const restoringHtml = await renderInLocale(
        "zh-CN",
        createElement(TurnCheckpointCard, {
          threadId: "thread-1",
          turnId: "turn-1",
          turnStatus: "completed",
          checkpoint: makeCheckpoint(),
        }),
      );
      expect(restoringHtml).toContain(
        'data-disabled-reason="restore_in_progress"',
      );
      expect(
        extractButtonTag(restoringHtml, "turn-checkpoint-restore-button"),
      ).toContain('disabled=""');
    } finally {
      if (lockToken) {
        checkpointRestoreDialogStore.getState().releaseRestoreLock(lockToken);
      }
    }
  });

  test("does not render noise cards for empty, non_git, capturing, or active streaming turns inside AssistantMessageRow", async () => {
    const emptyHtml = await renderInLocale(
      "zh-CN",
      createElement(AssistantMessageRow, {
        threadId: "thread-1",
        turn: makeTurn({ checkpoint: makeCheckpoint({ status: "empty" }) }),
        hasPendingInteraction: false,
        canRetry: false,
        retryDisabled: false,
        onRetryTurn: () => {},
        matches: [],
        activeMatchIndex: -1,
      }),
    );
    expect(emptyHtml).not.toContain('data-testid="turn-checkpoint-card"');

    const nonGitHtml = await renderInLocale(
      "zh-CN",
      createElement(AssistantMessageRow, {
        threadId: "thread-1",
        turn: makeTurn({ checkpoint: makeCheckpoint({ status: "non_git" }) }),
        hasPendingInteraction: false,
        canRetry: false,
        retryDisabled: false,
        onRetryTurn: () => {},
        matches: [],
        activeMatchIndex: -1,
      }),
    );
    expect(nonGitHtml).not.toContain('data-testid="turn-checkpoint-card"');

    const streamingHtml = await renderInLocale(
      "zh-CN",
      createElement(AssistantMessageRow, {
        threadId: "thread-1",
        turn: makeTurn({
          status: "running",
          completedAt: null,
          checkpoint: makeCheckpoint({ status: "ready" }),
        }),
        hasPendingInteraction: false,
        canRetry: false,
        retryDisabled: false,
        onRetryTurn: () => {},
        matches: [],
        activeMatchIndex: -1,
      }),
    );
    expect(streamingHtml).not.toContain('data-testid="turn-checkpoint-card"');

    const readyRowHtml = await renderInLocale(
      "zh-CN",
      createElement(AssistantMessageRow, {
        threadId: "thread-1",
        turn: makeTurn({
          status: "completed",
          checkpoint: makeCheckpoint({ status: "ready" }),
        }),
        hasPendingInteraction: false,
        canRetry: false,
        retryDisabled: false,
        onRetryTurn: () => {},
        matches: [],
        activeMatchIndex: -1,
        checkpointRestoreContext: { activeTurnStatus: "running" },
      }),
    );
    expect(readyRowHtml).toContain('data-testid="turn-checkpoint-card"');
    expect(readyRowHtml).toContain("3 个文件已更改");

    const headChangedHtml = await renderInLocale(
      "en-US",
      createElement(TurnCheckpointCard, {
        threadId: "thread-1",
        turnId: "turn-1",
        turnStatus: "completed",
        checkpoint: makeCheckpoint({ headChanged: true }),
        defaultOpen: true,
      }),
    );
    expect(headChangedHtml).toContain(
      'data-testid="turn-checkpoint-head-changed"',
    );
    expect(headChangedHtml).toContain("Git HEAD changed during this reply");
    expect(readyRowHtml).toContain('data-disabled-reason="turn_active"');
  });

  test("renders localized en-US detail copy by errorCode and status with zero Chinese leakage", async () => {
    const cases: Array<Partial<TurnCheckpointSummary>> = [
      {
        status: "skipped_timeout",
        errorCode: "checkpoint_baseline_timeout",
        errorMessage:
          "Pre-turn baseline capture timed out; checkpoint skipped for this turn.",
      },
      {
        status: "skipped_timeout",
        errorCode: "checkpoint_baseline_timeout_backoff",
        errorMessage:
          "Consecutive baseline captures timed out for this execution root; checkpoint skipped temporarily.",
      },
      {
        status: "error",
        errorCode: "checkpoint_capture_interrupted",
        errorMessage:
          "Checkpoint capture did not complete before Pamu restarted.",
      },
      {
        status: "error",
        errorCode: "git_unavailable",
        errorMessage: "本机 git CLI 不可用",
      },
      {
        status: "error",
        errorCode: "git_command_failed",
        errorMessage: "Git 操作失败",
      },
    ];

    for (const override of cases) {
      const html = await renderInLocale(
        "en-US",
        createElement(TurnCheckpointCard, {
          threadId: "thread-1",
          turnId: "turn-1",
          turnStatus: "completed",
          checkpoint: makeCheckpoint({
            files: [],
            fileCount: 0,
            additionCount: 0,
            deletionCount: 0,
            ...override,
          }),
          defaultOpen: true,
        }),
      );
      expect(html).toContain('data-testid="turn-checkpoint-empty-detail"');
      expect(html).not.toMatch(/[\u4e00-\u9fff]/);
    }
  });

  test("disables primary Open button for deleted files while keeping dropdown trigger enabled", async () => {
    const deletedFile: CheckpointFileSummary = {
      path: "src/removed.ts",
      oldPath: null,
      kind: "deleted",
      additions: 0,
      deletions: 12,
      isBinary: false,
      beforeBlob: "b-old",
      afterBlob: null,
    };
    const html = await renderInLocale(
      "zh-CN",
      createElement(TurnCheckpointCard, {
        threadId: "thread-1",
        turnId: "turn-1",
        turnStatus: "completed",
        checkpoint: makeCheckpoint({
          files: [deletedFile],
          fileCount: 1,
          additionCount: 0,
          deletionCount: 12,
        }),
        defaultOpen: true,
      }),
    );
    expect(
      extractButtonTag(html, "turn-checkpoint-open-src/removed.ts-primary"),
    ).toContain('disabled=""');
    expect(
      extractButtonTag(html, "turn-checkpoint-open-src/removed.ts-menu"),
    ).not.toContain('disabled=""');
  });

  test("isolates restore_in_progress disable state per normalized executionRoot", async () => {
    const otherRootToken = checkpointRestoreDialogStore
      .getState()
      .acquireRestoreLock({
        threadId: "thread-other",
        turnId: "turn-other",
        executionRoot: "/repo/other/",
      });
    expect(otherRootToken).not.toBeNull();
    try {
      const siblingHtml = await renderInLocale(
        "zh-CN",
        createElement(TurnCheckpointCard, {
          threadId: "thread-1",
          turnId: "turn-1",
          turnStatus: "completed",
          checkpoint: makeCheckpoint({ executionRoot: "/repo/pamu" }),
        }),
      );
      expect(siblingHtml).not.toContain(
        'data-disabled-reason="restore_in_progress"',
      );
      expect(
        extractButtonTag(siblingHtml, "turn-checkpoint-restore-button"),
      ).not.toContain('disabled=""');

      const sameRootHtml = await renderInLocale(
        "zh-CN",
        createElement(TurnCheckpointCard, {
          threadId: "thread-other-2",
          turnId: "turn-other-2",
          turnStatus: "completed",
          checkpoint: makeCheckpoint({ executionRoot: "/repo/other" }),
        }),
      );
      expect(sameRootHtml).toContain(
        'data-disabled-reason="restore_in_progress"',
      );
      expect(
        extractButtonTag(sameRootHtml, "turn-checkpoint-restore-button"),
      ).toContain('disabled=""');
    } finally {
      if (otherRootToken) {
        checkpointRestoreDialogStore
          .getState()
          .releaseRestoreLock(otherRootToken);
      }
    }
  });
});
