/**
 * Direct unit tests for the discriminated-union `FileTabEditState` transitions in
 * `fileEditorTransitions.ts` and `buildTabEditLifecycle` / `withTabEditState` invariants.
 */
import { describe, expect, test } from "bun:test";
import {
  WORKSPACE_PREVIEW_MAX_BYTES,
  type WorkspaceFilePreview,
} from "@pamu/contracts";
import { buildTabEditLifecycle } from "@/features/workspace-pane/file-editor/fileEditorModel";
import { createWorkspaceFileEditorStore } from "@/features/workspace-pane/file-editor/fileEditorStore";
import {
  applyAdoptDiskToTab,
  applyConflictWriteToTab,
  applyDiscardChangesToTab,
  applyDismissSaveErrorToTab,
  applyDraftContentToTab,
  applyEnterEditModeToTab,
  applyExternalConflictToTab,
  applyExternalPathChangeToTab,
  applyPathChangedWriteToTab,
  applyPreviewPathChangeToTab,
  applyPreviewToCleanTab,
  applyPreviewToDirtyTab,
  applyResetTabToCleanPreview,
  applySavedWriteToTab,
  applySaveErrorToTab,
  applySaveStartedToTab,
  applyToggleConflictDiffToTab,
  createInitialTab,
} from "@/features/workspace-pane/file-editor/fileEditorTransitions";
import { buildExecutionRootKey } from "@/lib/executionRoot";

// Creates a minimal editable text preview fixture for transition tests.
function makeTextPreview(
  relativePath: string,
  content: string,
  revision = "rev-1",
): Extract<WorkspaceFilePreview, { kind: "text" }> {
  return {
    kind: "text",
    relativePath,
    content,
    byteLength: new TextEncoder().encode(content).byteLength,
    lineCount: content.split(/\r?\n/).length,
    truncated: false,
    limitBytes: WORKSPACE_PREVIEW_MAX_BYTES,
    extension: relativePath.split(".").pop() ?? null,
    revision,
    modifiedUnixMs: 1_700_000_000_000,
    hasUtf8Bom: false,
    lineEnding: "lf",
  };
}

describe("FileTabEditState discriminated-union transitions", () => {
  test("couples every FileTabEditState variant to mutually exclusive read-only flags", () => {
    expect(buildTabEditLifecycle({ kind: "clean" })).toMatchObject({
      dirty: false,
      saving: false,
      saveError: null,
      conflict: null,
      missingOnDisk: null,
    });

    expect(
      buildTabEditLifecycle({ kind: "dirty", saving: true }),
    ).toMatchObject({
      dirty: true,
      saving: true,
      saveError: null,
      conflict: null,
      missingOnDisk: null,
    });

    const saveErr = { message: "Disk full", errorId: "err-1", code: null };
    expect(
      buildTabEditLifecycle({ kind: "save_error", error: saveErr }),
    ).toMatchObject({
      dirty: true,
      saving: false,
      saveError: saveErr,
      conflict: null,
      missingOnDisk: null,
    });

    const conflict = {
      currentRevision: "rev-2",
      currentByteLength: 4,
      currentModifiedUnixMs: 1_700_000_001_000,
      diskContent: { kind: "binary" as const },
      detectedAt: 1_700_000_001_000,
      showingDiff: false,
    };
    expect(
      buildTabEditLifecycle({ kind: "conflict", conflict, saving: false }),
    ).toMatchObject({
      dirty: true,
      saving: false,
      saveError: null,
      conflict,
      missingOnDisk: null,
    });

    const pathChange = {
      reason: "deleted" as const,
      detectedAt: 1_700_000_002_000,
    };
    expect(
      buildTabEditLifecycle({ kind: "missing", dirty: false, pathChange }),
    ).toMatchObject({
      dirty: false,
      saving: false,
      saveError: null,
      conflict: null,
      missingOnDisk: pathChange,
    });
    expect(
      buildTabEditLifecycle({
        kind: "missing",
        dirty: true,
        saving: true,
        pathChange,
      }),
    ).toMatchObject({
      dirty: true,
      saving: true,
      saveError: null,
      conflict: null,
      missingOnDisk: pathChange,
    });
  });

  test("transitions cleanly across clean -> dirty -> save_error -> saving -> saved (clean & still-dirty)", () => {
    const preview = makeTextPreview("src/a.ts", "v0\n", "rev-0");
    let tab = createInitialTab("src/a.ts", 1);
    expect(tab.editState).toEqual({ kind: "clean" });

    tab = applyPreviewToCleanTab(tab, preview, false);
    expect(tab.editState).toEqual({ kind: "clean" });
    // Re-applying identical clean snapshot is a reference no-op and does not bump editorResetNonce.
    expect(applyPreviewToCleanTab(tab, preview, true)).toBe(tab);

    tab = applyEnterEditModeToTab(tab, preview);
    expect(tab.mode).toBe("edit");
    expect(tab.editState).toEqual({ kind: "clean" });

    tab = applyDraftContentToTab(tab, "v1\n", true, 3);
    expect(tab.editState).toEqual({ kind: "dirty", saving: false });

    tab = applySaveStartedToTab(tab);
    expect(tab.editState).toEqual({ kind: "dirty", saving: true });

    const errorInfo = { message: "IO fail", errorId: "err-42", code: null };
    tab = applySaveErrorToTab(tab, errorInfo);
    expect(tab.editState).toEqual({ kind: "save_error", error: errorInfo });
    expect(tab.saveError).toEqual(errorInfo);
    expect(tab.dirty).toBe(true);
    expect(tab.saving).toBe(false);

    // Dismissing save error returns directly to plain dirty state.
    const dismissed = applyDismissSaveErrorToTab(tab);
    expect(dismissed.editState).toEqual({ kind: "dirty", saving: false });
    expect(dismissed.saveError).toBeNull();

    // Newer draft arriving before save settles keeps tab dirty after save completes.
    let midEdit = applySaveStartedToTab(tab);
    midEdit = applyDraftContentToTab(midEdit, "v2\n", true, 3);
    const savedStillDirty = applySavedWriteToTab(midEdit, "v1\n", {
      kind: "saved",
      relativePath: "src/a.ts",
      revision: "rev-1",
      byteLength: 3,
      modifiedUnixMs: 1_700_000_001_000,
      hasUtf8Bom: false,
      lineEnding: "lf",
    });
    expect(savedStillDirty.editState).toEqual({ kind: "dirty", saving: false });
    expect(savedStillDirty.baseRevision).toBe("rev-1");

    // Saving latest content transitions cleanly back to `{ kind: "clean" }`.
    const savedClean = applySavedWriteToTab(savedStillDirty, "v2\n", {
      kind: "saved",
      relativePath: "src/a.ts",
      revision: "rev-2",
      byteLength: 3,
      modifiedUnixMs: 1_700_000_002_000,
      hasUtf8Bom: false,
      lineEnding: "lf",
    });
    expect(savedClean.editState).toEqual({ kind: "clean" });
    expect(savedClean.dirty).toBe(false);
    expect(savedClean.conflict).toBeNull();
    expect(savedClean.missingOnDisk).toBeNull();
  });

  test("enforces mutual exclusivity between conflict and missing states and bumps editorResetNonce on resets", () => {
    const preview = makeTextPreview("src/shared.ts", "orig\n", "rev-1");
    let tab = applyPreviewToCleanTab(
      createInitialTab("src/shared.ts", 1),
      preview,
      false,
    );
    tab = applyEnterEditModeToTab(tab, preview);
    tab = applyDraftContentToTab(tab, "edited\n", true, 7);

    // CAS conflict clears missing/error and supports diff toggling and saving flag during overwrite.
    tab = applyConflictWriteToTab(tab, {
      kind: "conflict",
      relativePath: "src/shared.ts",
      currentRevision: "rev-2",
      currentByteLength: 6,
      currentModifiedUnixMs: 1_700_000_005_000,
      diskContent: {
        kind: "text",
        content: "agent\n",
        hasUtf8Bom: false,
        lineEnding: "lf",
      },
    });
    expect(tab.editState.kind).toBe("conflict");
    expect(tab.missingOnDisk).toBeNull();

    tab = applyToggleConflictDiffToTab(tab, true);
    expect(
      tab.editState.kind === "conflict" && tab.editState.conflict.showingDiff,
    ).toBe(true);

    const savingConflict = applySaveStartedToTab(tab);
    expect(savingConflict.editState.kind).toBe("conflict");
    expect(savingConflict.saving).toBe(true);

    // Transitioning to path_changed replaces conflict cleanly (mutually exclusive).
    const pathChanged = applyPathChangedWriteToTab(tab, {
      kind: "path_changed",
      relativePath: "src/shared.ts",
      reason: "deleted",
    });
    expect(pathChanged.editState.kind).toBe("missing");
    expect(pathChanged.dirty).toBe(true);
    expect(pathChanged.conflict).toBeNull();
    expect(pathChanged.missingOnDisk?.reason).toBe("deleted");

    // External conflict replaces missing cleanly (mutually exclusive).
    const externalConflict = applyExternalConflictToTab(pathChanged, {
      currentRevision: "rev-3",
      currentByteLength: 6,
      currentModifiedUnixMs: 1_700_000_006_000,
      diskContent: { kind: "binary" },
    });
    expect(externalConflict.editState.kind).toBe("conflict");
    expect(externalConflict.missingOnDisk).toBeNull();

    // Adopting disk preview or resetting to clean preview bumps `editorResetNonce`.
    const nonceBefore = externalConflict.editorResetNonce;
    const adopted = applyAdoptDiskToTab(
      externalConflict,
      makeTextPreview("src/shared.ts", "agent\n", "rev-3"),
    );
    expect(adopted.editState).toEqual({ kind: "clean" });
    expect(adopted.editorResetNonce).toBe(nonceBefore + 1);

    const resetPreview = applyResetTabToCleanPreview(externalConflict);
    expect(resetPreview.editState).toEqual({ kind: "clean" });
    expect(resetPreview.mode).toBe("preview");
    expect(resetPreview.editorResetNonce).toBe(nonceBefore + 1);

    // Discarding edits on a dirty missing tab preserves clean missing state and bumps `editorResetNonce`.
    const discardedMissing = applyDiscardChangesToTab(pathChanged);
    expect(discardedMissing.editState.kind).toBe("missing");
    expect(discardedMissing.dirty).toBe(false);
    expect(discardedMissing.mode).toBe("preview");
    expect(discardedMissing.editorResetNonce).toBe(
      pathChanged.editorResetNonce + 1,
    );

    // Clean external path change bumps `editorResetNonce` and exits edit mode.
    const cleanMissing = applyPreviewPathChangeToTab(adopted, "deleted");
    expect(cleanMissing.editState.kind).toBe("missing");
    expect(cleanMissing.dirty).toBe(false);
    expect(cleanMissing.mode).toBe("preview");
    expect(cleanMissing.editorResetNonce).toBe(adopted.editorResetNonce + 1);

    // External path change on a dirty tab keeps dirty true; same-revision dirty preview clears conflict/missing.
    const dirtyAgain = applyDraftContentToTab(
      applyEnterEditModeToTab(adopted, preview),
      "dirty-2\n",
      true,
      8,
    );
    const extMissing = applyExternalPathChangeToTab(
      dirtyAgain,
      "replaced_by_directory",
    );
    expect(extMissing.editState.kind).toBe("missing");
    expect(extMissing.dirty).toBe(true);
    const reconciled = applyPreviewToDirtyTab(
      extMissing,
      makeTextPreview("src/shared.ts", "agent\n", "rev-3"),
    );
    expect(reconciled.editState).toEqual({ kind: "dirty", saving: false });
    expect(reconciled.missingOnDisk).toBeNull();
  });

  test("preserves in-flight saving state when edits arrive mid-save on dirty and missing tabs", () => {
    const preview = makeTextPreview("src/inflight.ts", "base\n", "rev-1");
    let tab = applyPreviewToCleanTab(
      createInitialTab("src/inflight.ts", 1),
      preview,
      false,
    );
    tab = applyEnterEditModeToTab(tab, preview);
    tab = applyDraftContentToTab(tab, "v1\n", true, 3);
    tab = applySaveStartedToTab(tab);
    expect(tab.saving).toBe(true);

    // Typing while a dirty save is in flight must keep `saving: true` to block overlapping saves.
    const editedDirty = applyDraftContentToTab(tab, "v2\n", true, 3);
    expect(editedDirty.editState).toEqual({ kind: "dirty", saving: true });
    expect(editedDirty.saving).toBe(true);

    // Typing while recreating a missing file is in flight must keep `saving: true`.
    let missingTab = applyExternalPathChangeToTab(
      applyDraftContentToTab(
        applyEnterEditModeToTab(
          applyPreviewToCleanTab(
            createInitialTab("src/missing.ts", 1),
            makeTextPreview("src/missing.ts", "base\n", "rev-1"),
            false,
          ),
          makeTextPreview("src/missing.ts", "base\n", "rev-1"),
        ),
        "v1\n",
        true,
        3,
      ),
      "deleted",
    );
    missingTab = applySaveStartedToTab(missingTab);
    expect(missingTab.saving).toBe(true);
    const editedMissing = applyDraftContentToTab(missingTab, "v2\n", true, 3);
    expect(editedMissing.editState.kind).toBe("missing");
    expect(editedMissing.saving).toBe(true);
  });

  test("preserves conflict and missing recovery context when overwrite or recreate fails and is dismissed", () => {
    const preview = makeTextPreview("src/recovery.ts", "base\n", "rev-1");
    let tab = applyPreviewToCleanTab(
      createInitialTab("src/recovery.ts", 1),
      preview,
      false,
    );
    tab = applyEnterEditModeToTab(tab, preview);
    tab = applyDraftContentToTab(tab, "edited\n", true, 7);

    const err = { message: "Permission denied", errorId: "err-9", code: null };

    // Conflict overwrite failure keeps `conflict` variant with attached `saveError`.
    let conflictTab = applyConflictWriteToTab(tab, {
      kind: "conflict",
      relativePath: "src/recovery.ts",
      currentRevision: "rev-2",
      currentByteLength: 5,
      currentModifiedUnixMs: 1_700_000_005_000,
      diskContent: { kind: "binary" },
    });
    conflictTab = applySaveStartedToTab(conflictTab);
    conflictTab = applySaveErrorToTab(conflictTab, err);
    expect(conflictTab.editState.kind).toBe("conflict");
    expect(conflictTab.conflict?.currentRevision).toBe("rev-2");
    expect(conflictTab.saveError).toEqual(err);
    expect(conflictTab.saving).toBe(false);

    const conflictDismissed = applyDismissSaveErrorToTab(conflictTab);
    expect(conflictDismissed.editState.kind).toBe("conflict");
    expect(conflictDismissed.conflict?.currentRevision).toBe("rev-2");
    expect(conflictDismissed.saveError).toBeNull();

    // Missing-file recreate failure keeps `missing` variant with attached `saveError`.
    let missingTab = applyPathChangedWriteToTab(tab, {
      kind: "path_changed",
      relativePath: "src/recovery.ts",
      reason: "deleted",
    });
    missingTab = applySaveStartedToTab(missingTab);
    missingTab = applySaveErrorToTab(missingTab, err);
    expect(missingTab.editState.kind).toBe("missing");
    expect(missingTab.missingOnDisk?.reason).toBe("deleted");
    expect(missingTab.saveError).toEqual(err);
    expect(missingTab.saving).toBe(false);

    const missingDismissed = applyDismissSaveErrorToTab(missingTab);
    expect(missingDismissed.editState.kind).toBe("missing");
    expect(missingDismissed.missingOnDisk?.reason).toBe("deleted");
    expect(missingDismissed.saveError).toBeNull();
  });

  test("retains non-zero draftByteLength when a conflicted tab is undone back to baseContent", async () => {
    const wsId = "ws-conflict-budget";
    const rootKey = buildExecutionRootKey(wsId, null);
    const preview = makeTextPreview("src/budget.ts", "base content\n", "rev-1");
    const store = createWorkspaceFileEditorStore({
      readWorkspaceFilePreview: async () => preview,
      writeWorkspaceFile: async () => ({
        kind: "conflict",
        relativePath: "src/budget.ts",
        currentRevision: "rev-2",
        currentByteLength: 9,
        currentModifiedUnixMs: 1_700_000_009_000,
        diskContent: { kind: "binary" },
      }),
    });

    await store.getState().openFileTab({
      workspaceId: wsId,
      relativePath: "src/budget.ts",
    });
    store.getState().enterEditMode(rootKey, "src/budget.ts");
    store
      .getState()
      .updateDraftContent(rootKey, "src/budget.ts", "edited content\n");
    store.getState().applyExternalConflict(rootKey, "src/budget.ts", {
      currentRevision: "rev-2",
      currentByteLength: 9,
      currentModifiedUnixMs: 1_700_000_009_000,
      diskContent: { kind: "binary" },
    });

    // Undo draft back to `baseContent` while still conflicted against newer disk revision.
    store
      .getState()
      .updateDraftContent(rootKey, "src/budget.ts", "base content\n");

    const tab = store
      .getState()
      .byRoot[rootKey]?.tabs.find(
        (entry) => entry.relativePath === "src/budget.ts",
      );
    const expectedBytes = new TextEncoder().encode("base content\n").byteLength;
    expect(tab?.editState.kind).toBe("conflict");
    expect(tab?.dirty).toBe(true);
    expect(tab?.draftByteLength).toBe(expectedBytes);
    expect(store.getState().getTotalDirtyBytesForRoot(rootKey)).toBe(
      expectedBytes,
    );
    store.getState().resetForTests();
  });
});
