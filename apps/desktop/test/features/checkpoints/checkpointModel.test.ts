/**
 * Unit tests for pure workspace checkpoint presentation rules, restore availability guards,
 * bounded `<CodeView>` diff classification, path helpers, and the restore dialog trigger store.
 */
import { afterEach, describe, expect, test } from "bun:test";
import {
  CHECKPOINT_DIFF_MAX_BYTES,
  CHECKPOINT_DIFF_TRUNCATED_MARKER,
  type CheckpointDiffResult,
  type CheckpointStatus,
  type TurnCheckpointSummary,
  type TurnStatus,
} from "@pamu/contracts";
import { createCheckpointRestoreDialogStore } from "@/features/checkpoints";
import {
  classifyCheckpointDiff,
  getCheckpointFileKindBadge,
  isCheckpointCardVisible,
  resolveCheckpointRestoreAvailability,
  resolveCheckpointStatusBadge,
  splitCheckpointPath,
} from "@/features/checkpoints/checkpointModel";
import i18n from "@/i18n";

// Builds a minimal TurnCheckpointSummary fixture for model tests.
function makeCheckpoint(
  overrides: Partial<TurnCheckpointSummary> = {},
): TurnCheckpointSummary {
  return {
    turnId: "turn-1",
    status: "ready",
    executionRoot: "/repo/pamu",
    files: [
      {
        path: "src/app.ts",
        oldPath: null,
        kind: "modified",
        additions: 10,
        deletions: 4,
        isBinary: false,
        beforeBlob: "b1",
        afterBlob: "b2",
      },
    ],
    totalFiles: 1,
    totalAdditions: 10,
    totalDeletions: 4,
    filesTruncated: false,
    errorCode: null,
    errorMessage: null,
    restoredAt: null,
    updatedAt: 1_000,
    ...overrides,
  };
}

const SAMPLE_UNIFIED_PATCH = [
  "diff --git a/src/app.ts b/src/app.ts",
  "index 1111111..2222222 100644",
  "--- a/src/app.ts",
  "+++ b/src/app.ts",
  "@@ -1,3 +1,3 @@",
  " export const version = 1;",
  "-export const mode = 'old';",
  "+export const mode = 'new';",
  " export const ready = true;",
  "",
].join("\n");

afterEach(async () => {
  await i18n.changeLanguage("zh-CN");
});

describe("checkpoint visibility and status badge rules", () => {
  test("renders only visible checkpoint statuses on terminal turns and stays silent for empty, non_git, capturing, or active turns", () => {
    const visibleStatuses: CheckpointStatus[] = [
      "ready",
      "restored",
      "partially_restored",
      "pruned",
      "skipped_timeout",
      "error",
    ];
    for (const status of visibleStatuses) {
      expect(
        isCheckpointCardVisible("completed", makeCheckpoint({ status })),
      ).toBe(true);
      expect(
        isCheckpointCardVisible("interrupted", makeCheckpoint({ status })),
      ).toBe(true);
      expect(
        isCheckpointCardVisible("failed", makeCheckpoint({ status })),
      ).toBe(true);
    }

    const silentStatuses: CheckpointStatus[] = [
      "empty",
      "non_git",
      "capturing",
    ];
    for (const status of silentStatuses) {
      expect(
        isCheckpointCardVisible("completed", makeCheckpoint({ status })),
      ).toBe(false);
    }

    expect(isCheckpointCardVisible("completed", null)).toBe(false);
    expect(isCheckpointCardVisible("completed", undefined)).toBe(false);

    const activeStatuses: TurnStatus[] = [
      "queued",
      "starting",
      "running",
      "stopping",
    ];
    for (const turnStatus of activeStatuses) {
      expect(
        isCheckpointCardVisible(
          turnStatus,
          makeCheckpoint({ status: "ready" }),
        ),
      ).toBe(false);
    }
  });

  test("maps checkpoint statuses to calm semantic badges with no badge clutter for ready", () => {
    expect(resolveCheckpointStatusBadge("ready")).toBeNull();
    expect(resolveCheckpointStatusBadge("restored")).toEqual({
      labelKey: "checkpoints.statusRestored",
      tone: "neutral",
    });
    expect(resolveCheckpointStatusBadge("partially_restored")).toEqual({
      labelKey: "checkpoints.statusPartiallyRestored",
      tone: "warning",
    });
    expect(resolveCheckpointStatusBadge("pruned")).toEqual({
      labelKey: "checkpoints.statusPruned",
      tone: "neutral",
    });
    expect(resolveCheckpointStatusBadge("skipped_timeout")).toEqual({
      labelKey: "checkpoints.statusSkippedTimeout",
      tone: "warning",
    });
    expect(resolveCheckpointStatusBadge("error")).toEqual({
      labelKey: "checkpoints.statusError",
      tone: "destructive",
    });
  });
});

describe("resolveCheckpointRestoreAvailability", () => {
  test("allows restore for ready and partially_restored checkpoints when no operational guard is active", () => {
    expect(
      resolveCheckpointRestoreAvailability(
        makeCheckpoint({ status: "ready" }),
        {},
      ),
    ).toEqual({
      canRestore: true,
      disabledReason: null,
      tooltipKey: null,
    });

    expect(
      resolveCheckpointRestoreAvailability(
        makeCheckpoint({ status: "partially_restored" }),
        {},
      ),
    ).toEqual({
      canRestore: true,
      disabledReason: null,
      tooltipKey: null,
    });
  });

  test("reports exact disabled reasons and valid bilingual tooltip keys for every blocked state", async () => {
    const cases = [
      {
        name: "already restored",
        checkpoint: makeCheckpoint({ status: "restored" }),
        context: {},
        expectedReason: "already_restored",
      },
      {
        name: "pruned",
        checkpoint: makeCheckpoint({ status: "pruned" }),
        context: {},
        expectedReason: "pruned",
      },
      {
        name: "capture timeout",
        checkpoint: makeCheckpoint({ status: "skipped_timeout" }),
        context: {},
        expectedReason: "skipped_timeout",
      },
      {
        name: "capture error",
        checkpoint: makeCheckpoint({ status: "error" }),
        context: {},
        expectedReason: "capture_error",
      },
      {
        name: "archived thread",
        checkpoint: makeCheckpoint(),
        context: { isArchived: true },
        expectedReason: "thread_archived",
      },
      {
        name: "workspace missing",
        checkpoint: makeCheckpoint(),
        context: { workspaceMissing: true },
        expectedReason: "workspace_missing",
      },
      {
        name: "worktree missing",
        checkpoint: makeCheckpoint(),
        context: { worktreeMissing: true },
        expectedReason: "worktree_unavailable",
      },
      {
        name: "restore in progress",
        checkpoint: makeCheckpoint(),
        context: { restoreInProgress: true },
        expectedReason: "restore_in_progress",
      },
      {
        name: "interrupted restore pending",
        checkpoint: makeCheckpoint(),
        context: { hasInterruptedRestore: true },
        expectedReason: "interrupted_restore_pending",
      },
      {
        name: "pending interaction",
        checkpoint: makeCheckpoint(),
        context: { hasPendingInteraction: true },
        expectedReason: "pending_interaction",
      },
      {
        name: "queued turn",
        checkpoint: makeCheckpoint(),
        context: { activeTurnStatus: "queued" as const },
        expectedReason: "turn_queued",
      },
      {
        name: "running turn",
        checkpoint: makeCheckpoint(),
        context: { activeTurnStatus: "running" as const },
        expectedReason: "turn_active",
      },
      {
        name: "write lease busy",
        checkpoint: makeCheckpoint(),
        context: { writeLeaseBusy: true },
        expectedReason: "write_lease_busy",
      },
    ] as const;

    for (const item of cases) {
      const availability = resolveCheckpointRestoreAvailability(
        item.checkpoint,
        item.context,
      );
      expect(availability.canRestore).toBe(false);
      expect(availability.disabledReason).toBe(item.expectedReason);
      expect(availability.tooltipKey).not.toBeNull();

      if (availability.tooltipKey) {
        await i18n.changeLanguage("zh-CN");
        const zh = i18n.t(availability.tooltipKey);
        expect(zh.trim().length).toBeGreaterThan(0);
        expect(zh).not.toContain("线程");

        await i18n.changeLanguage("en-US");
        const en = i18n.t(availability.tooltipKey);
        expect(en.trim().length).toBeGreaterThan(0);
        expect(en.toLowerCase()).not.toContain("session");
      }
    }
  });
});

describe("classifyCheckpointDiff and file helpers", () => {
  test("classifies binary, 8 MiB truncated, empty, parsed unified diff, high-line mode, and raw fallback", () => {
    const baseResult: CheckpointDiffResult = {
      threadId: "thread-1",
      turnId: "turn-1",
      mode: "turn",
      path: "src/app.ts",
      diff: SAMPLE_UNIFIED_PATCH,
      truncated: false,
      totalBytes: SAMPLE_UNIFIED_PATCH.length,
    };

    const parsed = classifyCheckpointDiff(baseResult);
    expect(parsed.kind).toBe("code_diff");
    if (parsed.kind === "code_diff") {
      expect(parsed.fileDiffs.length).toBe(1);
      expect(parsed.highLineMode).toBe(false);
    }

    const highLine = classifyCheckpointDiff(baseResult, null, 1);
    expect(highLine.kind).toBe("code_diff");
    if (highLine.kind === "code_diff") {
      expect(highLine.highLineMode).toBe(true);
    }

    const binaryByMeta = classifyCheckpointDiff(
      { ...baseResult, path: "assets/logo.png", diff: "" },
      { path: "assets/logo.png", isBinary: true },
    );
    expect(binaryByMeta.kind).toBe("binary");

    const binaryByPatch = classifyCheckpointDiff({
      ...baseResult,
      path: "assets/logo.png",
      diff: "diff --git a/assets/logo.png b/assets/logo.png\nBinary files a/assets/logo.png and b/assets/logo.png differ\n",
    });
    expect(binaryByPatch.kind).toBe("binary");

    const truncated = classifyCheckpointDiff({
      ...baseResult,
      diff: `${SAMPLE_UNIFIED_PATCH}${CHECKPOINT_DIFF_TRUNCATED_MARKER}`,
      truncated: true,
      totalBytes: CHECKPOINT_DIFF_MAX_BYTES + 4096,
    });
    expect(truncated.kind).toBe("truncated");
    if (truncated.kind === "truncated") {
      expect(truncated.totalBytes).toBe(CHECKPOINT_DIFF_MAX_BYTES + 4096);
      expect(truncated.limitBytes).toBe(CHECKPOINT_DIFF_MAX_BYTES);
      expect(truncated.previewText).toContain(CHECKPOINT_DIFF_TRUNCATED_MARKER);
    }

    const empty = classifyCheckpointDiff({
      ...baseResult,
      diff: "   \n",
      totalBytes: 0,
    });
    expect(empty.kind).toBe("empty");

    const raw = classifyCheckpointDiff({
      ...baseResult,
      diff: "plain non-patch diagnostic output",
      totalBytes: 33,
    });
    expect(raw.kind).toBe("raw_fallback");
  });

  test("maps file change kinds to semantic Git tokens and splits workspace-relative paths", () => {
    expect(getCheckpointFileKindBadge("added")).toMatchObject({
      letter: "A",
      colorClass: "text-git-added",
    });
    expect(getCheckpointFileKindBadge("modified")).toMatchObject({
      letter: "M",
      colorClass: "text-git-modified",
    });
    expect(getCheckpointFileKindBadge("deleted")).toMatchObject({
      letter: "D",
      colorClass: "text-git-deleted",
    });
    expect(getCheckpointFileKindBadge("renamed")).toMatchObject({
      letter: "R",
      colorClass: "text-git-modified",
    });

    expect(splitCheckpointPath("src/features/checkpoints/card.tsx")).toEqual({
      fileName: "card.tsx",
      parentDir: "src/features/checkpoints",
    });
    expect(splitCheckpointPath("README.md")).toEqual({
      fileName: "README.md",
      parentDir: null,
    });
  });

  test("manages restore dialog request and in-progress lock cleanly inside checkpointRestoreDialogStore", () => {
    const store = createCheckpointRestoreDialogStore();
    const checkpoint = makeCheckpoint();

    expect(store.getState().open).toBe(false);
    expect(store.getState().request).toBeNull();
    expect(store.getState().restoreInProgress).toBe(false);

    store.getState().openDialog({
      threadId: "thread-1",
      turnId: "turn-1",
      checkpoint,
      executionRoot: checkpoint.executionRoot,
    });
    expect(store.getState().open).toBe(true);
    expect(store.getState().request).toEqual({
      threadId: "thread-1",
      turnId: "turn-1",
      checkpoint,
      executionRoot: "/repo/pamu",
      scope: "turn",
    });

    store
      .getState()
      .setRestoreInProgress(true, { threadId: "thread-1", turnId: "turn-1" });
    expect(store.getState().restoreInProgress).toBe(true);
    expect(store.getState().activeRestoreThreadId).toBe("thread-1");
    expect(store.getState().activeRestoreTurnId).toBe("turn-1");

    store.getState().closeDialog();
    expect(store.getState().open).toBe(false);
    expect(store.getState().request).toBeNull();
    // Closing dialog does not falsely clear an in-flight backend restore lock.
    expect(store.getState().restoreInProgress).toBe(true);

    store.getState().reset();
    expect(store.getState().restoreInProgress).toBe(false);
    expect(store.getState().activeRestoreThreadId).toBeNull();
  });
});
