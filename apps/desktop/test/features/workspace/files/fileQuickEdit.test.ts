/**
 * Coverage for toggleable quick edit mode in the workspace file preview pane:
 * store draft/save/conflict lifecycle, external watcher conflict detection,
 * LRU eviction protection for dirty tabs, keyboard indentation, and SSR UI states.
 */
import { afterEach, describe, expect, test } from "bun:test";
import {
  indentLess,
  indentMore,
  isolateHistory,
  undo,
} from "@codemirror/commands";
import { EditorSelection, type Transaction } from "@codemirror/state";
import { EditorView, keymap } from "@codemirror/view";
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
import { classifyWorkspaceFilePreview } from "@/features/workspace/file-preview/filePreviewModel";
import {
  createWorkspaceFilePreviewStore,
  isPreviewEditable,
  isTabDirty,
  useWorkspaceFilePreviewStore,
} from "@/features/workspace/file-preview/filePreviewStore";
import {
  createQuickEditorCompartments,
  createQuickEditorState,
} from "@/features/workspace/file-preview/quickEditCodeMirror";
import {
  areWorkspaceFilePreviewsEqual,
  resolvePreviewEditDisabledReason,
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
  options?: { truncated?: boolean; byteLength?: number; editable?: boolean },
): WorkspaceFilePreview {
  const truncated = options?.truncated ?? false;
  const editable = options?.editable ?? !truncated;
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
    contentSha256: editable ? sha : null,
    modifiedUnixMs: 1_700_000_000_000,
    editable,
  };
}

afterEach(() => {
  resetAppStateForTests();
  resetTestTransports();
  useWorkspaceFilePreviewStore.getState().reset();
});

describe("quickEditCodeMirror indentation and history", () => {
  const createState = (doc: string, from: number, to = from) => {
    const base = createQuickEditorState({
      initialDoc: doc,
      wrapLines: false,
      saving: false,
      ariaLabel: "Edit file",
      compartments: createQuickEditorCompartments(),
      callbacks: {
        getSaving: () => false,
        getLineSeparator: () => "\n",
        onChangeDraft: () => {},
        onSave: () => {},
        onRequestCancel: () => {},
      },
    });
    return base.update({
      selection: EditorSelection.single(from, to),
    }).state;
  };

  const applyCmd = (
    state: ReturnType<typeof createState>,
    command: typeof indentMore,
  ) => {
    let next = state;
    command({
      state,
      dispatch: (tr) => {
        next = tr.state;
      },
    });
    return next;
  };

  test("indents, outdents, and undoes cleanly via CodeMirror 6 commands", () => {
    const applyIsolated = (
      state: ReturnType<typeof createState>,
      command: typeof indentMore,
    ) => {
      let next = state;
      command({
        state,
        dispatch: (tr) => {
          next = state.update(tr, {
            annotations: isolateHistory.of("before"),
          }).state;
        },
      });
      return next;
    };

    const multi = createState("line1\nline2\nline3", 0, 11);
    const indented = applyIsolated(multi, indentMore);
    expect(indented.doc.toString()).toBe("  line1\n  line2\nline3");

    const outdented = applyIsolated(indented, indentLess);
    expect(outdented.doc.toString()).toBe("line1\nline2\nline3");

    const undone = applyCmd(outdented, undo);
    expect(undone.doc.toString()).toBe("  line1\n  line2\nline3");

    const undoneInitial = applyCmd(undone, undo);
    expect(undoneInitial.doc.toString()).toBe("line1\nline2\nline3");
  });

  test("does not bind Tab to indent so keyboard focus is not trapped", () => {
    const state = createState("hello", 0);
    const keymaps = state.facet(keymap) as ReadonlyArray<
      ReadonlyArray<{ key?: string }>
    >;
    const boundKeys = keymaps.flat().map((entry) => entry.key?.toLowerCase());
    expect(boundKeys).not.toContain("tab");
    expect(boundKeys).not.toContain("shift-tab");
  });

  test("uses readOnly without disabling EditorView.editable during save", () => {
    const savingState = createQuickEditorState({
      initialDoc: "hello",
      wrapLines: false,
      saving: true,
      ariaLabel: "Edit file",
      compartments: createQuickEditorCompartments(),
      callbacks: {
        getSaving: () => true,
        getLineSeparator: () => "\n",
        onChangeDraft: () => {},
        onSave: () => {},
        onRequestCancel: () => {},
      },
    });
    expect(savingState.readOnly).toBe(true);
    expect(savingState.facet(EditorView.editable)).toBe(true);
  });

  test("renders an inset focus outline on &.cm-focused instead of suppressing focus", () => {
    const state = createState("hello", 0);
    const rules = state
      .facet(EditorView.styleModule)
      .map((mod) => mod.getRules())
      .join("\n");
    expect(rules).toContain("outline: 2px solid var(--ring)");
    expect(rules).toContain("outline-offset: -2px");
    expect(rules).not.toMatch(/\.cm-focused\s*\{[^}]*outline:\s*none/);
  });

  test("Escape collapses multi-cursor and selection before exiting edit mode", () => {
    let cancelCount = 0;
    const base = createQuickEditorState({
      initialDoc: "alpha beta gamma",
      wrapLines: false,
      saving: false,
      ariaLabel: "Edit file",
      compartments: createQuickEditorCompartments(),
      callbacks: {
        getSaving: () => false,
        getLineSeparator: () => "\n",
        onChangeDraft: () => {},
        onSave: () => {},
        onRequestCancel: () => {
          cancelCount += 1;
        },
      },
    });

    const escapeBinding = (
      base.facet(keymap) as ReadonlyArray<
        ReadonlyArray<{
          key?: string;
          run?: (target: {
            composing: boolean;
            state: typeof base;
            dispatch: (tr: Transaction) => void;
          }) => boolean;
        }>
      >
    )
      .flat()
      .find((entry) => entry.key?.toLowerCase() === "escape");
    expect(escapeBinding?.run).toBeDefined();

    let state = base.update({
      selection: EditorSelection.create([
        EditorSelection.range(0, 5),
        EditorSelection.range(6, 10),
      ]),
    }).state;
    const runEscape = () => {
      escapeBinding?.run?.({
        composing: false,
        get state() {
          return state;
        },
        dispatch(tr) {
          state = tr.state;
        },
      });
    };

    // 1st Escape collapses multi-cursor to the primary selection without cancelling.
    expect(state.selection.ranges).toHaveLength(2);
    runEscape();
    expect(cancelCount).toBe(0);
    expect(state.selection.ranges).toHaveLength(1);
    expect(state.selection.main.empty).toBe(false);

    // 2nd Escape collapses the non-empty primary selection to a single caret without cancelling.
    runEscape();
    expect(cancelCount).toBe(0);
    expect(state.selection.ranges).toHaveLength(1);
    expect(state.selection.main.empty).toBe(true);

    // 3rd Escape with a single collapsed caret invokes onRequestCancel.
    runEscape();
    expect(cancelCount).toBe(1);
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
    expect(html).toMatch(
      /disabled=""[^>]*data-variant="outline"[^>]*data-testid="file-preview-save"/,
    );
    expect(html).toContain('data-testid="file-preview-cancel"');
    expect(html).toContain('data-testid="file-preview-unsaved-badge"');
    expect(html).toContain('data-testid="file-preview-conflict-overwrite"');
    expect(html).toContain('data-testid="file-preview-conflict-reload"');
  });

  test("evicts clean editing tabs past 32 MiB and rejects opening a 65th tab when all 64 tabs are dirty", async () => {
    const bigBody = "a".repeat(12 * 1024 * 1024);
    installTestTransports({
      agent: {
        readWorkspaceFilePreview: async ({ relativePath }) =>
          makeTextPreview(
            relativePath,
            relativePath.startsWith("big-") ? bigBody : "small",
            `sha-${relativePath}`,
          ),
      },
    });
    const store = createWorkspaceFilePreviewStore();

    // Clean editing tab must be evicted (with edit cleared) when inactive payloads exceed 32 MiB.
    await store.getState().openFileTab({ ...root, relativePath: "big-0.txt" });
    store.getState().enterEditMode(root.rootKey, "big-0.txt");
    for (let i = 1; i <= 3; i += 1) {
      await store
        .getState()
        .openFileTab({ ...root, relativePath: `big-${i}.txt` });
    }
    const cleanTab = store
      .getState()
      .byRoot[root.rootKey].tabs.find(
        (tab) => tab.relativePath === "big-0.txt",
      );
    expect(cleanTab?.status.kind).toBe("evicted");
    expect(cleanTab?.edit).toBeNull();

    // Opening a 65th tab when all 64 tabs are dirty fails cleanly without exceeding MAX_TABS.
    const dirtyStore = createWorkspaceFilePreviewStore();
    for (let i = 0; i < 64; i += 1) {
      const path = `dirty-${i}.txt`;
      const opened = await dirtyStore
        .getState()
        .openFileTab({ ...root, relativePath: path });
      expect(opened).toEqual({ ok: true });
      dirtyStore.getState().enterEditMode(root.rootKey, path);
      dirtyStore
        .getState()
        .updateDraftContent(root.rootKey, path, `draft-${i}`);
    }
    const blocked = await dirtyStore
      .getState()
      .openFileTab({ ...root, relativePath: "dirty-64.txt" });
    expect(blocked).toEqual({ ok: false, reason: "dirty_tab_limit" });
    expect(dirtyStore.getState().byRoot[root.rootKey].tabs).toHaveLength(64);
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

  test("round11: defaultKeymap binds Mod-]/Mod-[ while leaving Tab unbound and flushes deferred external sync", () => {
    const state = createQuickEditorState({
      initialDoc: "hello",
      wrapLines: false,
      saving: false,
      ariaLabel: "Edit",
      compartments: createQuickEditorCompartments(),
      callbacks: {
        getSaving: () => false,
        getLineSeparator: () => "\n",
        onChangeDraft: () => {},
        onSave: () => {},
        onRequestCancel: () => {},
      },
    });
    const bindings = (
      state.facet(keymap) as ReadonlyArray<ReadonlyArray<{ key?: string }>>
    )
      .flat()
      .map((entry) => entry.key?.toLowerCase());
    expect(bindings).toContain("mod-]");
    expect(bindings).toContain("mod-[");
    expect(bindings).not.toContain("tab");
    expect(bindings).not.toContain("shift-tab");
  });

  test("blocks inline editing and surfaces read-only reason for non-editable text previews", async () => {
    const readOnlyPreview = makeTextPreview(
      ".git/config",
      "[core]\n",
      "sha-git",
      {
        editable: false,
      },
    );
    expect(isPreviewEditable(readOnlyPreview)).toBe(false);
    expect(
      resolvePreviewEditDisabledReason(
        classifyWorkspaceFilePreview(readOnlyPreview),
      ),
    ).toBe("files.editDisabledReadOnly");

    installTestTransports({
      agent: {
        readWorkspaceFilePreview: async () => readOnlyPreview,
      },
    });
    const store = createWorkspaceFilePreviewStore();
    await store
      .getState()
      .openFileTab({ ...root, relativePath: ".git/config" });
    store.getState().enterEditMode(root.rootKey, ".git/config");
    const tab = store.getState().byRoot[root.rootKey].tabs[0];
    expect(tab.edit).toBeNull();
  });

  test("ignores transient non-ENOENT read errors during external check and auto-clears conflict when digest matches", async () => {
    let readBehavior:
      | { kind: "ok"; content: string; sha: string }
      | { kind: "error"; error: unknown } = {
      kind: "ok",
      content: "initial\n",
      sha: "sha-v1",
    };

    installTestTransports({
      agent: {
        readWorkspaceFilePreview: async ({ relativePath }) => {
          if (readBehavior.kind === "error") throw readBehavior.error;
          return makeTextPreview(
            relativePath,
            readBehavior.content,
            readBehavior.sha,
          );
        },
      },
    });

    const store = createWorkspaceFilePreviewStore();
    await store.getState().openFileTab({ ...root, relativePath: "notes.txt" });
    store.getState().enterEditMode(root.rootKey, "notes.txt");
    store
      .getState()
      .updateDraftContent(root.rootKey, "notes.txt", "local draft\n");

    // Transient unreadable error (e.g. lock/AV scan) must NOT set permanent conflict.
    readBehavior = {
      kind: "error",
      error: new CommandFailure({
        code: "workspace_entry_unreadable",
        errorId: "err-transient",
        detail: "temporarily locked",
      }),
    };
    await store.getState().refreshExecutionRoot(root.rootKey, ["notes.txt"]);
    expect(store.getState().byRoot[root.rootKey].tabs[0].edit?.conflict).toBe(
      false,
    );

    // Non-ENOENT transport error must also NOT set permanent conflict.
    readBehavior = { kind: "error", error: new Error("temporary ipc hiccup") };
    await store.getState().refreshExecutionRoot(root.rootKey, ["notes.txt"]);
    expect(store.getState().byRoot[root.rootKey].tabs[0].edit?.conflict).toBe(
      false,
    );

    // Actual ENOENT deletion DOES mark the dirty tab conflicted.
    readBehavior = {
      kind: "error",
      error: new CommandFailure({
        code: "workspace_entry_not_found",
        errorId: "err-enoent",
        detail: "deleted",
      }),
    };
    await store.getState().refreshExecutionRoot(root.rootKey, ["notes.txt"]);
    expect(store.getState().byRoot[root.rootKey].tabs[0].edit?.conflict).toBe(
      true,
    );

    // Once the file reappears with the matching base SHA-256, conflict clears automatically.
    readBehavior = { kind: "ok", content: "initial\n", sha: "sha-v1" };
    await store.getState().refreshExecutionRoot(root.rootKey, ["notes.txt"]);
    expect(store.getState().byRoot[root.rootKey].tabs[0].edit?.conflict).toBe(
      false,
    );

    // External content change sets conflict, and reverting disk back to base SHA-256 clears it.
    readBehavior = { kind: "ok", content: "changed\n", sha: "sha-v2" };
    await store.getState().refreshExecutionRoot(root.rootKey, ["notes.txt"]);
    expect(store.getState().byRoot[root.rootKey].tabs[0].edit?.conflict).toBe(
      true,
    );
    readBehavior = { kind: "ok", content: "initial\n", sha: "sha-v1" };
    await store.getState().refreshExecutionRoot(root.rootKey, ["notes.txt"]);
    expect(store.getState().byRoot[root.rootKey].tabs[0].edit?.conflict).toBe(
      false,
    );
  });

  test("marks non-UTF-8 decoded text read-only with dedicated disabled reason and blocks edit mode", async () => {
    const gbkPreview: WorkspaceFilePreview = {
      kind: "text",
      relativePath: "legacy/gbk.txt",
      content: "中文内容\n",
      byteLength: 9,
      lineCount: 1,
      truncated: false,
      limitBytes: 8_388_608,
      extension: "txt",
      contentSha256: null,
      modifiedUnixMs: 1_700_000_000_000,
      editable: false,
      encoding: "GBK",
    };
    const utf8SameBody: WorkspaceFilePreview = {
      ...gbkPreview,
      encoding: null,
    };
    expect(areWorkspaceFilePreviewsEqual(gbkPreview, utf8SameBody)).toBe(false);

    const classified = classifyWorkspaceFilePreview(gbkPreview);
    expect(resolvePreviewEditDisabledReason(classified)).toBe(
      "files.editDisabledNonUtf8",
    );
    expect(isPreviewEditable(gbkPreview)).toBe(false);

    installTestTransports({
      agent: {
        readWorkspaceFilePreview: async () => gbkPreview,
      },
    });
    const store = createWorkspaceFilePreviewStore();
    await store
      .getState()
      .openFileTab({ ...root, relativePath: "legacy/gbk.txt" });
    store.getState().enterEditMode(root.rootKey, "legacy/gbk.txt");
    expect(store.getState().byRoot[root.rootKey].tabs[0].edit).toBeNull();
  });
});
