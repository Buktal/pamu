/**
 * Coverage for toggleable quick edit mode in the workspace file preview pane:
 * store draft/save/conflict lifecycle, external watcher conflict detection,
 * LRU eviction protection for dirty tabs, keyboard indentation, and SSR UI states.
 */
import { afterEach, describe, expect, test } from "bun:test";
import type { WorkspaceFilePreview } from "@pamu/contracts";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { I18nextProvider } from "react-i18next";
import { create } from "zustand";
import { resetAppStateForTests } from "#test/support/resetAppState";
import {
  installTestTransports,
  resetTestTransports,
} from "#test/support/transportHarness";
import { CommandFailure } from "@/agent/errors";
import {
  createWorkspaceFilePreviewStore,
  isTabDirty,
  useWorkspaceFilePreviewStore,
} from "@/features/workspace/file-preview/filePreviewStore";
import {
  applyShiftTabOutdent,
  applyTabIndent,
  resolveQuickEditorKeyAction,
} from "@/features/workspace/file-preview/quickEditHelpers";
import { WorkspaceFilePreviewPane } from "@/features/workspace/file-preview/WorkspaceFilePreviewPane";
import { findDirtyFileSidePaneTabs } from "@/features/workspace/pane/useDirtyFileTabCloseGuard";
import i18n from "@/i18n";
import {
  createExecutionRootTarget,
  type ExecutionRootContext,
} from "@/lib/executionRoot";

const EIGHT_MIB = 8 * 1024 * 1024;

const root: ExecutionRootContext = {
  ...createExecutionRootTarget({
    workspaceId: "edit-ws",
    workspacePath: "/workspace",
  }),
  workspaceName: "EditWS",
  workspacePath: "/workspace",
  executionPath: "/workspace",
  isWorktree: false,
  workspaceAvailable: true,
  available: true,
  isGitRepo: true,
  gitBranch: "main",
};

function makeTextPreview(
  relativePath: string,
  content: string,
  sha: string,
  options?: { truncated?: boolean; byteLength?: number },
): WorkspaceFilePreview {
  const truncated = options?.truncated ?? false;
  return {
    kind: "text",
    relativePath,
    content,
    byteLength:
      options?.byteLength ?? new TextEncoder().encode(content).byteLength,
    lineCount: Math.max(1, content.split("\n").length),
    truncated,
    limitBytes: EIGHT_MIB,
    extension: relativePath.split(".").pop() ?? null,
    contentSha256: truncated ? null : sha,
    modifiedUnixMs: 1_700_000_000_000,
  };
}

afterEach(() => {
  resetAppStateForTests();
  resetTestTransports();
  useWorkspaceFilePreviewStore.getState().reset();
});

describe("quickEditHelpers keyboard indentation", () => {
  test("indents single caret and multi-line selections by two spaces", () => {
    const single = applyTabIndent("const a = 1;", 0, 0);
    expect(single).toEqual({
      value: "  const a = 1;",
      selectionStart: 2,
      selectionEnd: 2,
    });

    const multi = applyTabIndent("line1\nline2\nline3", 0, 11);
    expect(multi).toEqual({
      value: "  line1\n  line2\nline3",
      selectionStart: 2,
      selectionEnd: 15,
    });
  });

  test("outdents spaces and tabs cleanly on Shift+Tab", () => {
    const spaces = applyShiftTabOutdent("  line1\n  line2", 2, 15);
    expect(spaces).toEqual({
      value: "line1\nline2",
      selectionStart: 0,
      selectionEnd: 11,
    });

    const tabbed = applyShiftTabOutdent("\talpha", 1, 1);
    expect(tabbed).toEqual({
      value: "alpha",
      selectionStart: 0,
      selectionEnd: 0,
    });

    const noop = applyShiftTabOutdent("plain", 0, 0);
    expect(noop).toEqual({
      value: "plain",
      selectionStart: 0,
      selectionEnd: 0,
    });
  });

  test("handles Tab indentation, Escape-then-Tab focus release, typing disarm, and double Escape cancel", () => {
    const base = {
      shiftKey: false,
      metaKey: false,
      ctrlKey: false,
      altKey: false,
      escapeArmed: false,
      saving: false,
    };

    // Default Tab and Shift+Tab keep indentation active.
    expect(resolveQuickEditorKeyAction({ ...base, key: "Tab" })).toEqual({
      kind: "indent",
      direction: "indent",
      nextEscapeArmed: false,
    });
    expect(
      resolveQuickEditorKeyAction({ ...base, key: "Tab", shiftKey: true }),
    ).toEqual({
      kind: "indent",
      direction: "outdent",
      nextEscapeArmed: false,
    });

    // First Escape arms focus-release mode without cancelling edit mode.
    const firstEscape = resolveQuickEditorKeyAction({
      ...base,
      key: "Escape",
    });
    expect(firstEscape).toEqual({
      kind: "arm_escape",
      nextEscapeArmed: true,
    });

    // Escape followed by Tab releases focus and disarms.
    expect(
      resolveQuickEditorKeyAction({
        ...base,
        key: "Tab",
        escapeArmed: firstEscape.nextEscapeArmed,
      }),
    ).toEqual({
      kind: "release_focus",
      nextEscapeArmed: false,
    });

    // Holding Shift before Shift+Tab preserves armed state until Tab releases focus.
    const shiftDown = resolveQuickEditorKeyAction({
      ...base,
      key: "Shift",
      shiftKey: true,
      escapeArmed: firstEscape.nextEscapeArmed,
    });
    expect(shiftDown).toEqual({
      kind: "noop",
      nextEscapeArmed: true,
    });
    expect(
      resolveQuickEditorKeyAction({
        ...base,
        key: "Tab",
        shiftKey: true,
        escapeArmed: shiftDown.nextEscapeArmed,
      }),
    ).toEqual({
      kind: "release_focus",
      nextEscapeArmed: false,
    });

    // Non-modifier editing keypresses disarm Escape so subsequent Tab indents again.
    const typed = resolveQuickEditorKeyAction({
      ...base,
      key: "a",
      escapeArmed: firstEscape.nextEscapeArmed,
    });
    expect(typed).toEqual({
      kind: "noop",
      nextEscapeArmed: false,
    });
    expect(
      resolveQuickEditorKeyAction({
        ...base,
        key: "Tab",
        escapeArmed: typed.nextEscapeArmed,
      }),
    ).toEqual({
      kind: "indent",
      direction: "indent",
      nextEscapeArmed: false,
    });

    // Double Escape requests cancel and resets armed state.
    expect(
      resolveQuickEditorKeyAction({
        ...base,
        key: "Escape",
        escapeArmed: firstEscape.nextEscapeArmed,
      }),
    ).toEqual({
      kind: "cancel",
      nextEscapeArmed: false,
    });

    // Mod+S saves and disarms, and saving=true suppresses Escape arm/cancel.
    expect(
      resolveQuickEditorKeyAction({
        ...base,
        key: "s",
        metaKey: true,
        escapeArmed: true,
      }),
    ).toEqual({
      kind: "save",
      nextEscapeArmed: false,
    });
    expect(
      resolveQuickEditorKeyAction({
        ...base,
        key: "Escape",
        escapeArmed: true,
        saving: true,
      }),
    ).toEqual({
      kind: "noop",
      nextEscapeArmed: false,
    });
  });
});

describe("filePreviewStore quick edit lifecycle", () => {
  test("enters edit mode, tracks dirty state, and atomically saves with updated SHA-256", async () => {
    const writes: Array<{
      relativePath: string;
      content: string;
      expectedSha256: string | null;
      forceOverwrite: boolean;
    }> = [];
    installTestTransports({
      agent: {
        readWorkspaceFilePreview: async ({ relativePath }) =>
          makeTextPreview(relativePath, "const x = 1;\n", "sha-v1"),
        writeWorkspaceFile: async ({ request }) => {
          writes.push({
            relativePath: request.relativePath,
            content: request.content,
            expectedSha256: request.expectedSha256 ?? null,
            forceOverwrite: Boolean(request.forceOverwrite),
          });
          return makeTextPreview(
            request.relativePath,
            request.content,
            "sha-v2",
          );
        },
      },
    });

    const store = createWorkspaceFilePreviewStore();
    await store.getState().openFileTab({ ...root, relativePath: "src/app.ts" });
    store.getState().enterEditMode(root.rootKey, "src/app.ts");

    let tab = store.getState().byRoot[root.rootKey].tabs[0];
    expect(tab.edit).not.toBeNull();
    expect(isTabDirty(tab)).toBe(false);

    store
      .getState()
      .updateDraftContent(root.rootKey, "src/app.ts", "const x = 2;\n");
    tab = store.getState().byRoot[root.rootKey].tabs[0];
    expect(isTabDirty(tab)).toBe(true);

    const saved = await store
      .getState()
      .saveFileTab(root.rootKey, "src/app.ts");
    expect(saved).toEqual({ ok: true });
    expect(writes).toEqual([
      {
        relativePath: "src/app.ts",
        content: "const x = 2;\n",
        expectedSha256: "sha-v1",
        forceOverwrite: false,
      },
    ]);

    tab = store.getState().byRoot[root.rootKey].tabs[0];
    expect(isTabDirty(tab)).toBe(false);
    expect(tab.edit?.baseSha256).toBe("sha-v2");
    expect(tab.status).toMatchObject({
      kind: "ready",
      preview: { content: "const x = 2;\n", contentSha256: "sha-v2" },
    });
  });

  test("marks dirty tabs conflicted on external refresh or save mismatch without clobbering draft", async () => {
    let diskContent = "initial\n";
    let diskSha = "sha-v1";
    let failWithConflict = true;

    installTestTransports({
      agent: {
        readWorkspaceFilePreview: async ({ relativePath }) =>
          makeTextPreview(relativePath, diskContent, diskSha),
        writeWorkspaceFile: async ({ request }) => {
          if (failWithConflict && !request.forceOverwrite) {
            throw new CommandFailure({
              code: "workspace_file_conflict",
              errorId: "err-conflict",
              detail: "modified externally",
            });
          }
          diskContent = request.content;
          diskSha = "sha-v3";
          return makeTextPreview(request.relativePath, diskContent, diskSha);
        },
      },
    });

    const store = createWorkspaceFilePreviewStore();
    await store.getState().openFileTab({ ...root, relativePath: "notes.txt" });
    store.getState().enterEditMode(root.rootKey, "notes.txt");
    store
      .getState()
      .updateDraftContent(root.rootKey, "notes.txt", "local draft\n");

    // Simulate external file change detected by watcher / agent turn refresh.
    diskContent = "external change\n";
    diskSha = "sha-v2";
    await store.getState().refreshExecutionRoot(root.rootKey, ["notes.txt"]);

    let tab = store.getState().byRoot[root.rootKey].tabs[0];
    expect(tab.edit?.conflict).toBe(true);
    expect(tab.edit?.draftContent).toBe("local draft\n");

    // Saving without forceOverwrite surfaces conflict while preserving draft.
    const conflictRes = await store
      .getState()
      .saveFileTab(root.rootKey, "notes.txt");
    expect(conflictRes).toEqual({ ok: false, conflict: true });
    expect(
      store.getState().byRoot[root.rootKey].tabs[0].edit?.draftContent,
    ).toBe("local draft\n");

    // Overwriting with forceOverwrite: true persists draft and clears conflict.
    const overwriteRes = await store
      .getState()
      .saveFileTab(root.rootKey, "notes.txt", { forceOverwrite: true });
    expect(overwriteRes).toEqual({ ok: true });
    tab = store.getState().byRoot[root.rootKey].tabs[0];
    expect(tab.edit?.conflict).toBe(false);
    expect(isTabDirty(tab)).toBe(false);
    expect(diskContent).toBe("local draft\n");

    // Discard & reload exits edit mode and loads latest disk content.
    failWithConflict = false;
    store.getState().updateDraftContent(root.rootKey, "notes.txt", "throwaway");
    diskContent = "fresh from disk\n";
    diskSha = "sha-v4";
    await store.getState().discardAndReloadTab(root.rootKey, "notes.txt");
    tab = store.getState().byRoot[root.rootKey].tabs[0];
    expect(tab.edit).toBeNull();
    expect(tab.status).toMatchObject({
      kind: "ready",
      preview: { content: "fresh from disk\n", contentSha256: "sha-v4" },
    });
  });

  test("protects dirty tabs from LRU eviction when global tab limit is exceeded", async () => {
    installTestTransports({
      agent: {
        readWorkspaceFilePreview: async ({ relativePath }) =>
          makeTextPreview(relativePath, "body", `sha-${relativePath}`),
      },
    });
    const store = createWorkspaceFilePreviewStore();
    const roots = Array.from({ length: 65 }, (_, index) =>
      createExecutionRootTarget({
        workspaceId: `lru-${index}`,
        workspacePath: `/lru/${index}`,
      }),
    );

    await store
      .getState()
      .openFileTab({ ...roots[0], relativePath: "dirty.txt" });
    store.getState().enterEditMode(roots[0].rootKey, "dirty.txt");
    store
      .getState()
      .updateDraftContent(roots[0].rootKey, "dirty.txt", "unsaved edits");

    for (const item of roots.slice(1)) {
      await store
        .getState()
        .openFileTab({ ...item, relativePath: "clean.txt" });
    }

    const retained = store.getState().byRoot;
    expect(retained[roots[0].rootKey]?.tabs[0].edit?.draftContent).toBe(
      "unsaved edits",
    );
    expect(retained[roots[1].rootKey]).toBeUndefined();
  });

  test("rejects edit mode for non-editable binary, image, document, and truncated files", async () => {
    const previews: Record<string, WorkspaceFilePreview> = {
      "app.wasm": {
        kind: "binary",
        relativePath: "app.wasm",
        byteLength: 1024,
        extension: "wasm",
        mimeType: "application/wasm",
      },
      "photo.png": {
        kind: "image",
        relativePath: "photo.png",
        mimeType: "image/png",
        byteLength: 512,
        dataBase64: "iVBORw0KGgo=",
      },
      "huge.log": makeTextPreview("huge.log", "prefix", "unused", {
        truncated: true,
        byteLength: EIGHT_MIB + 100,
      }),
    };
    installTestTransports({
      agent: {
        readWorkspaceFilePreview: async ({ relativePath }) =>
          previews[relativePath],
      },
    });

    const store = createWorkspaceFilePreviewStore();
    for (const path of Object.keys(previews)) {
      await store.getState().openFileTab({ ...root, relativePath: path });
      store.getState().enterEditMode(root.rootKey, path);
      const tab = store
        .getState()
        .byRoot[root.rootKey].tabs.find((item) => item.relativePath === path);
      expect(tab?.edit).toBeNull();
    }

    await i18n.changeLanguage("en-US");
    await store.getState().selectFileTab(root.rootKey, "huge.log");
    const previewStore = create(() => store.getState());
    const html = renderToStaticMarkup(
      createElement(
        I18nextProvider,
        { i18n },
        createElement(WorkspaceFilePreviewPane, {
          executionRoot: root,
          previewStore,
        }),
      ),
    );
    expect(html).toContain('data-testid="file-preview-edit"');
    expect(html).toContain("disabled");
    expect(html).toContain(i18n.t("files.editDisabledTruncated"));
  });

  test("renders inline quick editor controls and conflict banner in edit mode", async () => {
    installTestTransports({
      agent: {
        readWorkspaceFilePreview: async ({ relativePath }) =>
          makeTextPreview(relativePath, "line 1\nline 2\n", "sha-1"),
      },
    });
    const store = createWorkspaceFilePreviewStore();
    await store.getState().openFileTab({ ...root, relativePath: "src/a.ts" });
    store.getState().enterEditMode(root.rootKey, "src/a.ts");
    store
      .getState()
      .updateDraftContent(root.rootKey, "src/a.ts", "line 1\nedited\n");
    // Simulate conflict flag for banner rendering check.
    const currentByRoot = store.getState().byRoot;
    store.setState({
      byRoot: {
        ...currentByRoot,
        [root.rootKey]: {
          ...currentByRoot[root.rootKey],
          tabs: currentByRoot[root.rootKey].tabs.map((item) =>
            item.edit
              ? { ...item, edit: { ...item.edit, conflict: true } }
              : item,
          ),
        },
      },
    });

    await i18n.changeLanguage("en-US");
    const previewStore = create(() => store.getState());
    const html = renderToStaticMarkup(
      createElement(
        I18nextProvider,
        { i18n },
        createElement(WorkspaceFilePreviewPane, {
          executionRoot: root,
          previewStore,
        }),
      ),
    );
    expect(html).toContain('data-testid="workspace-file-quick-editor"');
    expect(html).toContain('data-testid="file-preview-save"');
    expect(html).toContain('data-testid="file-preview-cancel"');
    expect(html).toContain('data-testid="file-preview-unsaved-badge"');
    expect(html).toContain('data-testid="file-preview-conflict-overwrite"');
    expect(html).toContain('data-testid="file-preview-conflict-reload"');
    expect(html).toContain('data-testid="workspace-file-quick-editor-hint"');
    expect(html).toContain(i18n.t("files.editFocusExitHint"));
    expect(html).toContain('role="status"');
    expect(html).toContain('aria-live="polite"');
    expect(html).toContain("focus-visible:outline-none");
    expect(html).toContain("focus-visible:ring-2");
    expect(html).toContain("focus-visible:ring-inset");
    expect(html).toContain("focus-visible:ring-ring");
    const describedByMatch = html.match(/aria-describedby="([^"]+)"/);
    expect(describedByMatch?.[1]).toBeTruthy();
    expect(html).toContain(
      `id="${describedByMatch?.[1] ?? ""}" data-testid="workspace-file-quick-editor-hint"`,
    );
  });

  test("findDirtyFileSidePaneTabs identifies only tabs with unsaved drafts", async () => {
    installTestTransports({
      agent: {
        readWorkspaceFilePreview: async ({ relativePath }) =>
          makeTextPreview(relativePath, "clean", `sha-${relativePath}`),
      },
    });
    await useWorkspaceFilePreviewStore
      .getState()
      .openFileTab({ ...root, relativePath: "dirty.ts" });
    await useWorkspaceFilePreviewStore
      .getState()
      .openFileTab({ ...root, relativePath: "clean.ts" });
    useWorkspaceFilePreviewStore
      .getState()
      .enterEditMode(root.rootKey, "dirty.ts");
    useWorkspaceFilePreviewStore
      .getState()
      .updateDraftContent(root.rootKey, "dirty.ts", "modified");

    const dirty = findDirtyFileSidePaneTabs([
      {
        tabId: "file:dirty",
        rootKey: root.rootKey,
        workspaceId: root.workspaceId,
        worktreePath: root.worktreePath,
        relativePath: "dirty.ts",
        title: "dirty.ts",
        openedAt: 1,
        lastAccessedAt: 1,
      },
      {
        tabId: "file:clean",
        rootKey: root.rootKey,
        workspaceId: root.workspaceId,
        worktreePath: root.worktreePath,
        relativePath: "clean.ts",
        title: "clean.ts",
        openedAt: 2,
        lastAccessedAt: 2,
      },
    ]);
    expect(dirty.map((tab) => tab.relativePath)).toEqual(["dirty.ts"]);
  });
});
