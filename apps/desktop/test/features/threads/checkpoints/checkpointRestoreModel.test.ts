/**
 * Unit tests for pure checkpoint restore preview grouping, default selection, conflict overwrite
 * confirmation gates, restore action badges, blocked/reason localization, cumulative scope detection,
 * and structured TOCTOU / Pamu Error ID error parsing.
 */
import { afterEach, describe, expect, test } from "bun:test";
import type {
  CheckpointRestoreBlockedReason,
  CheckpointRestorePreview,
  CheckpointRestorePreviewFile,
  Turn,
  TurnCheckpointSummary,
} from "@pamu/contracts";
import { CommandFailure } from "@/agent/errors";
import {
  canSubmitCheckpointRestore,
  createDefaultRestoreSelection,
  getRestoreActionBadge,
  getRestoreBlockedReasonKey,
  getRestoreFileReasonKey,
  getSelectedConflictPaths,
  groupCheckpointRestoreFiles,
  hasLaterRestorableCheckpoint,
  parseCheckpointError,
  requiresConflictOverwriteConfirmation,
  toggleRestoreFileSelection,
} from "@/features/threads/checkpoints/checkpointRestoreModel";
import i18n from "@/i18n";

// Builds a minimal CheckpointRestorePreviewFile fixture for restore model tests.
function makePreviewFile(
  overrides: Partial<CheckpointRestorePreviewFile> = {},
): CheckpointRestorePreviewFile {
  return {
    path: "src/app.ts",
    oldPath: null,
    kind: "modified",
    classification: "safe",
    defaultSelected: true,
    additions: 3,
    deletions: 1,
    isBinary: false,
    reason: null,
    sourceTurnId: "turn-1",
    ...overrides,
  };
}

// Builds a minimal CheckpointRestorePreview fixture for restore model tests.
function makePreview(
  files: CheckpointRestorePreviewFile[],
  overrides: Partial<CheckpointRestorePreview> = {},
): CheckpointRestorePreview {
  return {
    threadId: "thread-1",
    turnId: "turn-1",
    scope: "turn",
    executionRoot: "/repo/pamu",
    includedTurnIds: ["turn-1"],
    files,
    safeCount: files.filter((f) => f.classification === "safe").length,
    externalModifiedCount: files.filter(
      (f) => f.classification === "external_modified",
    ).length,
    unavailableCount: files.filter((f) => f.classification === "unavailable")
      .length,
    canApply: true,
    blockedReason: null,
    otherActiveThreadCount: 0,
    ...overrides,
  };
}

// Builds a minimal Turn fixture with an optional checkpoint for cumulative scope detection tests.
function makeTurn(
  id: string,
  checkpoint?: Partial<TurnCheckpointSummary> | null,
): Turn {
  return {
    id,
    kind: "standard",
    ordinal: 1,
    instanceId: null,
    provider: null,
    modelId: null,
    prompt: "edit",
    response: "done",
    status: "completed",
    permissionMode: "auto_edit",
    attachments: [],
    references: [],
    error: null,
    items: [],
    failure: null,
    checkpoint:
      checkpoint === null
        ? null
        : checkpoint
          ? {
              turnId: id,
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
              ...checkpoint,
            }
          : null,
    startedAt: 1000,
    completedAt: 2000,
    skills: [],
  };
}

afterEach(async () => {
  await i18n.changeLanguage("zh-CN");
});

describe("checkpointRestoreModel grouping, selection, and confirmation gates", () => {
  test("groups preview files into safe, conflicts, and unavailable and selects only safe files by default", () => {
    const safeAdded = makePreviewFile({
      path: "src/new.ts",
      kind: "added",
      classification: "safe",
      defaultSelected: true,
    });
    const safeModified = makePreviewFile({
      path: "src/app.ts",
      kind: "modified",
      classification: "safe",
      defaultSelected: true,
    });
    const externalModified = makePreviewFile({
      path: "src/ext.ts",
      kind: "modified",
      classification: "external_modified",
      defaultSelected: false,
      reason: "modified_on_disk",
    });
    const unsaved = makePreviewFile({
      path: "src/draft.ts",
      kind: "modified",
      classification: "external_modified",
      defaultSelected: false,
      reason: "modified_on_disk",
    });
    const unavailable = makePreviewFile({
      path: "sub/mod",
      kind: "modified",
      classification: "unavailable",
      defaultSelected: false,
      reason: "submodule_unsupported",
    });

    const files = [
      safeAdded,
      externalModified,
      unavailable,
      safeModified,
      unsaved,
      makePreviewFile({
        path: "src/unchanged.ts",
        kind: "modified",
        classification: "already_at_baseline",
        defaultSelected: false,
      }),
    ];
    const groups = groupCheckpointRestoreFiles(files);
    expect(groups.safe.map((f) => f.path)).toEqual([
      "src/new.ts",
      "src/app.ts",
    ]);
    expect(groups.conflicts.map((f) => f.path)).toEqual([
      "src/ext.ts",
      "src/draft.ts",
    ]);
    expect(groups.unchanged.map((f) => f.path)).toEqual(["src/unchanged.ts"]);
    expect(groups.unavailable.map((f) => f.path)).toEqual(["sub/mod"]);

    const toggled = toggleRestoreFileSelection(
      files,
      new Set(["src/app.ts"]),
      "src/unchanged.ts",
    );
    expect([...toggled]).toEqual(["src/app.ts"]);
    expect(requiresConflictOverwriteConfirmation(files, toggled)).toBe(false);

    const selected = createDefaultRestoreSelection(files);
    expect([...selected]).toEqual(["src/new.ts", "src/app.ts"]);
    expect(getSelectedConflictPaths(files, selected)).toEqual([]);
    expect(requiresConflictOverwriteConfirmation(files, selected)).toBe(false);
  });

  test("allows toggling safe and conflict files, ignores unavailable files, and gates submit on selection, blockedReason, and conflict confirmation", () => {
    const files = [
      makePreviewFile({ path: "src/safe.ts", classification: "safe" }),
      makePreviewFile({
        path: "src/ext.ts",
        classification: "external_modified",
        defaultSelected: false,
        reason: "modified_on_disk",
      }),
      makePreviewFile({
        path: "src/draft.ts",
        classification: "external_modified",
        defaultSelected: false,
        reason: "modified_on_disk",
      }),
      makePreviewFile({
        path: "sub/mod",
        classification: "unavailable",
        defaultSelected: false,
        reason: "submodule_unsupported",
      }),
    ];
    const preview = makePreview(files);

    let selected = createDefaultRestoreSelection(files);
    // Toggling an unavailable file must be a no-op.
    selected = toggleRestoreFileSelection(files, selected, "sub/mod");
    expect(selected.has("sub/mod")).toBe(false);

    // Safe-only selection can submit without secondary conflict confirmation.
    expect(
      canSubmitCheckpointRestore({
        preview,
        selectedPaths: selected,
        confirmOverwriteConflicts: false,
        submitting: false,
        loading: false,
      }),
    ).toBe(true);

    // Checking a conflict path requires explicit secondary confirmation.
    selected = toggleRestoreFileSelection(files, selected, "src/ext.ts");
    expect(getSelectedConflictPaths(files, selected)).toEqual(["src/ext.ts"]);
    expect(requiresConflictOverwriteConfirmation(files, selected)).toBe(true);
    expect(
      canSubmitCheckpointRestore({
        preview,
        selectedPaths: selected,
        confirmOverwriteConflicts: false,
        submitting: false,
        loading: false,
      }),
    ).toBe(false);
    expect(
      canSubmitCheckpointRestore({
        preview,
        selectedPaths: selected,
        confirmOverwriteConflicts: true,
        submitting: false,
        loading: false,
      }),
    ).toBe(true);

    // Blocked preview disables submit even when files and confirmation are checked.
    expect(
      canSubmitCheckpointRestore({
        preview: makePreview(files, {
          canApply: false,
          blockedReason: "turn_active",
        }),
        selectedPaths: selected,
        confirmOverwriteConflicts: true,
        submitting: false,
        loading: false,
      }),
    ).toBe(false);

    // Zero selected files disables submit.
    expect(
      canSubmitCheckpointRestore({
        preview,
        selectedPaths: new Set(),
        confirmOverwriteConflicts: false,
        submitting: false,
        loading: false,
      }),
    ).toBe(false);
  });

  test("maps restore action badges, file reasons, and blocked reasons to valid bilingual copy", async () => {
    const kinds = ["added", "modified", "deleted", "renamed"] as const;
    for (const kind of kinds) {
      const badge = getRestoreActionBadge(kind);
      await i18n.changeLanguage("zh-CN");
      expect(i18n.t(badge.labelKey).trim().length).toBeGreaterThan(0);
      await i18n.changeLanguage("en-US");
      const en = i18n.t(badge.labelKey);
      expect(en.trim().length).toBeGreaterThan(0);
      expect(en.toLowerCase()).not.toContain("session");
    }

    const fileReasonCases: Array<{
      classification: CheckpointRestorePreviewFile["classification"];
      reason: CheckpointRestorePreviewFile["reason"];
    }> = [
      { classification: "external_modified", reason: "modified_on_disk" },
      { classification: "external_modified", reason: "deleted_on_disk" },
      { classification: "external_modified", reason: "recreated_on_disk" },
      { classification: "external_modified", reason: "modified_on_disk" },
      { classification: "unavailable", reason: "invalid_path" },
      { classification: "unavailable", reason: "checkpoint_ref_missing" },
      { classification: "unavailable", reason: "submodule_unsupported" },
      { classification: "unavailable", reason: "unreadable_disk_entry" },
      { classification: "unavailable", reason: "type_incompatible" },
      { classification: "unavailable", reason: null },
    ];
    for (const item of fileReasonCases) {
      const key = getRestoreFileReasonKey(item.classification, item.reason);
      expect(key).not.toBeNull();
      if (key) {
        await i18n.changeLanguage("zh-CN");
        expect(i18n.t(key).trim().length).toBeGreaterThan(0);
        await i18n.changeLanguage("en-US");
        expect(i18n.t(key).trim().length).toBeGreaterThan(0);
      }
    }

    const blockedReasons: CheckpointRestoreBlockedReason[] = [
      "turn_active",
      "pending_interaction",
      "restore_in_progress",
      "worktree_unavailable",
      "checkpoint_unavailable",
    ];
    for (const reason of blockedReasons) {
      const key = getRestoreBlockedReasonKey(reason);
      await i18n.changeLanguage("zh-CN");
      const zh = i18n.t(key);
      expect(zh.trim().length).toBeGreaterThan(0);
      expect(zh).not.toContain("会话");
      await i18n.changeLanguage("en-US");
      const en = i18n.t(key);
      expect(en.trim().length).toBeGreaterThan(0);
      expect(en.toLowerCase()).not.toContain("session");
    }
  });

  test("detects cumulative scope availability only when a later restorable checkpoint exists in the same execution root", () => {
    const turns: Turn[] = [
      makeTurn("t1", { status: "ready", executionRoot: "D:\\Repo\\Pamu" }),
      makeTurn("t2", { status: "empty", executionRoot: "D:\\Repo\\Pamu" }),
      makeTurn("t3", {
        status: "partially_restored",
        executionRoot: "d:/repo/pamu/",
      }),
      makeTurn("t4", { status: "pruned", executionRoot: "D:\\Repo\\Pamu" }),
    ];

    expect(hasLaterRestorableCheckpoint(turns, "t1", "D:\\Repo\\Pamu")).toBe(
      true,
    );
    expect(hasLaterRestorableCheckpoint(turns, "t3", "D:\\Repo\\Pamu")).toBe(
      false,
    );
    expect(hasLaterRestorableCheckpoint(turns, "t1", "D:\\Other\\Repo")).toBe(
      false,
    );
    const withRestored: Turn[] = [
      makeTurn("t1", { status: "ready", executionRoot: "D:\\Repo\\Pamu" }),
      makeTurn("t2", { status: "restored", executionRoot: "D:\\Repo\\Pamu" }),
    ];
    expect(
      hasLaterRestorableCheckpoint(withRestored, "t1", "D:\\Repo\\Pamu"),
    ).toBe(true);
  });

  test("parses structured CommandFailure errors including TOCTOU conflict confirmation and Pamu Error ID", async () => {
    await i18n.changeLanguage("en-US");
    const toctou = parseCheckpointError(
      new CommandFailure({
        code: "checkpoint_conflict_confirmation_required",
        errorId: "PAMU-TOCTOU-1",
        message: "conflict",
      }),
    );
    expect(toctou.isConflictConfirmationRequired).toBe(true);
    expect(toctou.code).toBe("checkpoint_conflict_confirmation_required");
    expect(toctou.errorId).toBe("PAMU-TOCTOU-1");
    expect(toctou.message.length).toBeGreaterThan(0);

    const generic = parseCheckpointError(
      new CommandFailure({
        code: "checkpoint_restore_failed",
        errorId: "PAMU-ERR-99",
        message: "disk busy",
      }),
    );
    expect(generic.isConflictConfirmationRequired).toBe(false);
    expect(generic.errorId).toBe("PAMU-ERR-99");
    expect(generic.message).toContain("Checkpoint restore failed");
  });
});
