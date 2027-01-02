import { afterEach, expect, test } from "bun:test";
import { undo } from "@codemirror/commands";
import { Transaction } from "@codemirror/state";
import type { WorkspaceFilePreview } from "@pamu/contracts";
import {
  createCommandFailure,
  installTestTransports,
  resetTestTransports,
} from "#test/support/transportHarness";
import {
  MAX_PENDING_READS,
  PreviewReadQueue,
} from "@/features/workspace/file-preview/filePreviewRequests";
import { createWorkspaceFilePreviewStore } from "@/features/workspace/file-preview/filePreviewStore";
import {
  createQuickEditorCompartments,
  createQuickEditorState,
  detectLineSeparator,
  externalSyncAnnotation,
  serializeQuickEditorDoc,
} from "@/features/workspace/file-preview/quickEditCodeMirror";
import { createWorkspaceGitStore } from "@/features/workspace/git/workspaceGitStore";
import { createExecutionRootTarget } from "@/lib/executionRoot";
import { useSettingsStore } from "@/state";
import { DEFAULT_DESKTOP_SETTINGS } from "@/state/settings/desktopSettingsModel";

afterEach(() => {
  resetTestTransports();
  useSettingsStore.setState({ settings: DEFAULT_DESKTOP_SETTINGS });
});

const mainRoot = createExecutionRootTarget({
  workspaceId: "workspace",
  workspacePath: "/workspace",
});
const worktreeRoot = createExecutionRootTarget({
  workspaceId: "workspace",
  worktreePath: "/worktree",
});

function textPreview(
  relativePath: string,
  content: string,
): WorkspaceFilePreview {
  const preview = {
    kind: "text" as const,
    relativePath,
    content,
    byteLength: new TextEncoder().encode(content).byteLength,
    lineCount: 1,
    truncated: false,
    limitBytes: 8_388_608,
    extension: "txt",
    contentSha256: `sha256-${relativePath}-${content.length}`,
    modifiedUnixMs: 1_700_000_000_000,
    editable: true,
  };
  return preview;
}

test("read-only tabs isolate previews and view settings by execution root", async () => {
  installTestTransports({
    agent: {
      readWorkspaceFilePreview: async (request) =>
        textPreview(request.relativePath, request.worktreePath ?? "main"),
    },
  });
  const store = createWorkspaceFilePreviewStore();
  await store.getState().openFileTab({
    ...mainRoot,
    relativePath: "same.txt",
  });
  store.getState().setTabViewMode(mainRoot.rootKey, "same.txt", "source");
  store.getState().toggleTabWrapLines(mainRoot.rootKey, "same.txt");
  await store.getState().openFileTab({
    ...worktreeRoot,
    relativePath: "same.txt",
  });

  const main = store.getState().byRoot[mainRoot.rootKey].tabs[0];
  const worktree = store.getState().byRoot[worktreeRoot.rootKey].tabs[0];
  expect(main.viewMode).toBe("source");
  expect(main.wrapLines).toBe(true);
  expect(main.status).toMatchObject({
    kind: "ready",
    preview: { content: "main" },
  });
  expect(worktree.viewMode).toBe("rendered");
  expect(worktree.status).toMatchObject({
    kind: "ready",
    preview: { content: "/worktree" },
  });
  store.getState().closeExecutionRootTabs(mainRoot.rootKey);
  expect(Object.keys(store.getState().byRoot)).toEqual([worktreeRoot.rootKey]);
});

test("the global tab limit closes the least recently selected root", async () => {
  installTestTransports({
    agent: {
      readWorkspaceFilePreview: async (request) =>
        textPreview(request.relativePath, "preview"),
    },
  });
  const store = createWorkspaceFilePreviewStore();
  const roots = Array.from({ length: 65 }, (_, index) =>
    createExecutionRootTarget({
      workspaceId: `root-${index}`,
      workspacePath: `/root/${index}`,
    }),
  );
  for (const root of roots.slice(0, 64))
    await store.getState().openFileTab({
      ...root,
      relativePath: "file.txt",
    });
  await store.getState().selectFileTab(roots[0].rootKey, "file.txt");
  await store.getState().openFileTab({
    ...roots[64],
    relativePath: "file.txt",
  });
  const retained = store.getState().byRoot;
  expect(Object.keys(retained)).toHaveLength(64);
  expect(retained[roots[0].rootKey].activeTabPath).toBe("file.txt");
  expect(retained[roots[1].rootKey]).toBeUndefined();
  expect(retained[roots[64].rootKey].activeTabPath).toBe("file.txt");
  store.getState().closeWorkspaceTabs("root-64");
  expect(Object.keys(store.getState().byRoot)).toHaveLength(63);
});

test("queued reads remain serial and closed or evicted tabs never receive late data", async () => {
  let releaseFirst!: () => void;
  const gate = new Promise<void>((resolve) => {
    releaseFirst = resolve;
  });
  const calls: string[] = [];
  let active = 0;
  let peak = 0;
  installTestTransports({
    agent: {
      readWorkspaceFilePreview: async (request) => {
        calls.push(request.relativePath);
        active += 1;
        peak = Math.max(peak, active);
        if (request.relativePath === "file-0.txt") await gate;
        else await Promise.resolve();
        active -= 1;
        return textPreview(request.relativePath, "display");
      },
    },
  });
  const store = createWorkspaceFilePreviewStore();
  const reads = Array.from({ length: 66 }, (_, index) =>
    store.getState().openFileTab({
      ...mainRoot,
      relativePath: `file-${index}.txt`,
    }),
  );
  await Promise.resolve();
  expect(store.getState().byRoot[mainRoot.rootKey].tabs).toHaveLength(64);
  expect(calls).toEqual(["file-0.txt"]);
  store.getState().closeFileTab(mainRoot.rootKey, "file-65.txt");
  releaseFirst();
  await Promise.all(reads);
  expect(peak).toBe(1);
  expect(calls).toHaveLength(64);
  expect(calls).not.toContain("file-1.txt");
  expect(calls).not.toContain("file-65.txt");
  expect(store.getState().byRoot[mainRoot.rootKey].tabs).toHaveLength(63);
  expect(
    store
      .getState()
      .byRoot[mainRoot.rootKey].tabs.every(
        (tab) => tab.status.kind === "ready",
      ),
  ).toBe(true);
});

test("payload overflow evicts inactive content and preserves display settings on reload", async () => {
  const content = "x".repeat(8 * 1024 * 1024);
  const calls: string[] = [];
  installTestTransports({
    agent: {
      readWorkspaceFilePreview: async (request) => {
        calls.push(request.relativePath);
        return textPreview(request.relativePath, content);
      },
    },
  });
  const store = createWorkspaceFilePreviewStore();
  for (const relativePath of ["a.txt", "b.txt", "c.txt", "d.txt"])
    await store.getState().openFileTab({
      ...mainRoot,
      relativePath,
    });
  store.getState().setTabViewMode(mainRoot.rootKey, "b.txt", "source");
  store.getState().toggleTabWrapLines(mainRoot.rootKey, "b.txt");
  await store.getState().selectFileTab(mainRoot.rootKey, "a.txt");
  await store.getState().openFileTab({
    ...mainRoot,
    relativePath: "e.txt",
  });
  const before = store.getState().byRoot[mainRoot.rootKey].tabs;
  expect(before.filter((tab) => tab.status.kind === "ready")).toHaveLength(4);
  expect(before.find((tab) => tab.relativePath === "b.txt")?.status.kind).toBe(
    "evicted",
  );
  await store.getState().selectFileTab(mainRoot.rootKey, "b.txt");
  const reloaded = store
    .getState()
    .byRoot[mainRoot.rootKey].tabs.find((tab) => tab.relativePath === "b.txt");
  expect(reloaded).toMatchObject({
    status: { kind: "ready" },
    viewMode: "source",
    wrapLines: true,
  });
  expect(calls.filter((path) => path === "b.txt")).toHaveLength(2);
  expect(
    store
      .getState()
      .byRoot[mainRoot.rootKey].tabs.filter(
        (tab) => tab.status.kind === "ready",
      ),
  ).toHaveLength(4);
});

test("read failures remain visible and can be retried without allocating empty roots", async () => {
  let failed = false;
  installTestTransports({
    agent: {
      readWorkspaceFilePreview: (request) => {
        if (!failed) {
          failed = true;
          throw new Error("/workspace/unreadable file");
        }
        return Promise.resolve(textPreview(request.relativePath, "recovered"));
      },
    },
  });
  const store = createWorkspaceFilePreviewStore();
  await store.getState().setActiveRoot(mainRoot.rootKey);
  expect(Object.keys(store.getState().byRoot)).toHaveLength(0);
  await store.getState().openFileTab({
    ...mainRoot,
    relativePath: "file.txt",
  });
  expect(store.getState().byRoot[mainRoot.rootKey].tabs[0].status).toEqual({
    kind: "error",
    error: "/unreadable file",
  });
  await store.getState().refreshExecutionRoot(mainRoot.rootKey);
  expect(
    store.getState().byRoot[mainRoot.rootKey].tabs[0].status,
  ).toMatchObject({ kind: "ready", preview: { content: "recovered" } });
  store.getState().closeExecutionRootTabs(mainRoot.rootKey);
  expect(Object.keys(store.getState().byRoot)).toHaveLength(0);
});

test("explicit refresh replaces an in-flight preview and coalesces queued replacements", async () => {
  let settleFirst!: (preview: WorkspaceFilePreview) => void;
  const firstRead = new Promise<WorkspaceFilePreview>((resolve) => {
    settleFirst = resolve;
  });
  let calls = 0;
  installTestTransports({
    agent: {
      readWorkspaceFilePreview: (request) => {
        calls += 1;
        return calls === 1
          ? firstRead
          : Promise.resolve(
              textPreview(request.relativePath, "latest disk contents"),
            );
      },
    },
  });
  const store = createWorkspaceFilePreviewStore();
  const opened = store
    .getState()
    .openFileTab({ ...mainRoot, relativePath: "refresh.txt" });
  await Promise.resolve();
  const firstRefresh = store
    .getState()
    .refreshExecutionRoot(mainRoot.rootKey, ["refresh.txt"]);
  const latestRefresh = store
    .getState()
    .refreshExecutionRoot(mainRoot.rootKey, ["refresh.txt"]);
  settleFirst(textPreview("refresh.txt", "stale disk contents"));
  await Promise.all([opened, firstRefresh, latestRefresh]);
  expect(calls).toBe(2);
  expect(
    store.getState().byRoot[mainRoot.rootKey].tabs[0].status,
  ).toMatchObject({
    kind: "ready",
    preview: { content: "latest disk contents" },
  });
});

test("missing roots and already-closed tabs are ignored safely without throwing", async () => {
  installTestTransports({
    agent: {
      readWorkspaceFilePreview: async (request) =>
        textPreview(request.relativePath, "ok"),
    },
  });
  const store = createWorkspaceFilePreviewStore();
  await store.getState().openFileTab({ ...mainRoot, relativePath: "a.txt" });
  store.getState().closeFileTab(mainRoot.rootKey, "missing.txt");
  store.getState().closeFileTab("missing-root", "a.txt");
  store.getState().setTabViewMode("missing-root", "a.txt", "source");
  store.getState().toggleTabWrapLines("missing-root", "a.txt");
  await store.getState().selectFileTab(mainRoot.rootKey, "missing.txt");
  await store.getState().selectFileTab("missing-root", "a.txt");
  expect(store.getState().byRoot[mainRoot.rootKey].tabs).toHaveLength(1);
});

test("PreviewReadQueue caps queued entries at MAX_PENDING_READS and evicts the oldest overflow item", async () => {
  let releaseFirst!: () => void;
  const gate = new Promise<void>((resolve) => {
    releaseFirst = resolve;
  });
  const started: string[] = [];
  const evicted: string[] = [];
  const queue = new PreviewReadQueue(
    async (target) => {
      started.push(target.relativePath);
      if (target.relativePath === "item-0.txt") await gate;
      return textPreview(target.relativePath, "ok");
    },
    (request, result) => {
      if (result.kind === "evicted") {
        evicted.push(request.relativePath);
      }
    },
  );

  // Enqueue 1 active + MAX_PENDING_READS + 1 queued requests; item-1.txt must be evicted from the queue.
  const total = MAX_PENDING_READS + 2;
  const promises = Array.from({ length: total }, (_, index) =>
    queue.enqueue({
      workspaceId: "workspace",
      worktreePath: null,
      rootKey: mainRoot.rootKey,
      relativePath: `item-${index}.txt`,
      token: index + 1,
    }),
  );
  await Promise.resolve();
  expect(started).toEqual(["item-0.txt"]);
  releaseFirst();
  await Promise.all(promises);
  expect(started).toHaveLength(MAX_PENDING_READS + 1);
  expect(started).not.toContain("item-1.txt");
  expect(evicted).toEqual(["item-1.txt"]);
  expect(started).toContain(`item-${total - 1}.txt`);
});

test("PreviewReadQueue keeps microtask-enqueued reads tracked and cancellable while draining", async () => {
  let releaseFirst!: () => void;
  const gate = new Promise<void>((resolve) => {
    releaseFirst = resolve;
  });
  const started: string[] = [];
  const queue = new PreviewReadQueue(
    async (target) => {
      started.push(target.relativePath);
      if (target.relativePath === "r1.txt") await gate;
      return textPreview(target.relativePath, "ok");
    },
    () => {},
  );

  const p1 = queue.enqueue({
    workspaceId: "workspace",
    worktreePath: null,
    rootKey: mainRoot.rootKey,
    relativePath: "r1.txt",
    token: 1,
  });
  const p2 = queue.enqueue({
    workspaceId: "workspace",
    worktreePath: null,
    rootKey: mainRoot.rootKey,
    relativePath: "r2.txt",
    token: 2,
  });

  let p3: Promise<void> | undefined;
  const microtask = p1.then(() => {
    p3 = queue.enqueue({
      workspaceId: "workspace",
      worktreePath: null,
      rootKey: mainRoot.rootKey,
      relativePath: "r3.txt",
      token: 3,
    });
    queue.cancel(mainRoot.rootKey, "r3.txt");
  });

  releaseFirst();
  await Promise.all([p1, p2, microtask]);
  await p3;

  expect(started).toEqual(["r1.txt", "r2.txt"]);
});

test("openFileTab propagates targetLine to new and existing tabs and switches to source view", async () => {
  installTestTransports({
    agent: {
      readWorkspaceFilePreview: async (request) =>
        textPreview(request.relativePath, "line 1\nline 2\nline 3"),
    },
  });
  const store = createWorkspaceFilePreviewStore();

  await store.getState().openFileTab({
    ...mainRoot,
    relativePath: "README.md",
    targetLine: 42,
  });

  const firstTab = store.getState().byRoot[mainRoot.rootKey]?.tabs[0];
  expect(firstTab?.viewMode).toBe("source");
  expect(firstTab?.targetLine?.line).toBe(42);
  const firstNonce = firstTab?.targetLine?.nonce ?? 0;

  store.getState().setTabViewMode(mainRoot.rootKey, "README.md", "rendered");
  await store.getState().openFileTab({
    ...mainRoot,
    relativePath: "README.md",
    targetLine: 77,
  });

  const updatedTab = store.getState().byRoot[mainRoot.rootKey]?.tabs[0];
  expect(updatedTab?.viewMode).toBe("source");
  expect(updatedTab?.targetLine?.line).toBe(77);
  expect((updatedTab?.targetLine?.nonce ?? 0) > firstNonce).toBe(true);
});

test("openFileTab switches Markdown tabs to source view for file-level reviewComment without startLine", async () => {
  installTestTransports({
    agent: {
      readWorkspaceFilePreview: async (request) =>
        textPreview(request.relativePath, "# Heading\nBody"),
    },
  });
  const store = createWorkspaceFilePreviewStore();

  await store.getState().openFileTab({
    ...mainRoot,
    relativePath: "NOTES.md",
    reviewComment: {
      id: "comment-file-level",
      relativePath: "NOTES.md",
      title: "Tighten wording",
      body: "Clarify scope.",
    },
  });

  const tab = store.getState().byRoot[mainRoot.rootKey]?.tabs[0];
  expect(tab?.viewMode).toBe("source");
  expect(tab?.reviewComment?.id).toBe("comment-file-level");

  // Reopening an existing tab with a file-level comment clears stale targetLine ranges.
  await store.getState().openFileTab({
    ...mainRoot,
    relativePath: "NOTES.md",
    targetLine: 42,
  });
  expect(
    store.getState().byRoot[mainRoot.rootKey]?.tabs[0]?.targetLine?.line,
  ).toBe(42);
  await store.getState().openFileTab({
    ...mainRoot,
    relativePath: "NOTES.md",
    reviewComment: {
      id: "comment-file-level-2",
      relativePath: "NOTES.md",
      title: "Whole file note",
      body: "Clarify heading.",
    },
  });
  const reopened = store.getState().byRoot[mainRoot.rootKey]?.tabs[0];
  expect(reopened?.viewMode).toBe("source");
  expect(reopened?.targetLine).toBeUndefined();
  expect(reopened?.reviewComment?.id).toBe("comment-file-level-2");
});

test("saveFileTab skips IPC write when clean or conflicted without forceOverwrite", async () => {
  let writeCalls = 0;
  let shouldConflict = true;
  installTestTransports({
    agent: {
      readWorkspaceFilePreview: async (request) =>
        textPreview(request.relativePath, "hello"),
      writeWorkspaceFile: async (params) => {
        writeCalls += 1;
        if (shouldConflict && !params.request.forceOverwrite) {
          throw createCommandFailure("workspace_file_conflict", "conflict");
        }
        return textPreview(params.request.relativePath, params.request.content);
      },
    },
  });
  const store = createWorkspaceFilePreviewStore();
  await store.getState().openFileTab({ ...mainRoot, relativePath: "a.txt" });
  store.getState().enterEditMode(mainRoot.rootKey, "a.txt");

  // Clean buffer short-circuits with zero IPC writes.
  expect(await store.getState().saveFileTab(mainRoot.rootKey, "a.txt")).toEqual(
    { ok: false },
  );
  expect(writeCalls).toBe(0);

  // Dirty save hits conflict once, then subsequent non-forced saves short-circuit without IPC writes.
  store.getState().updateDraftContent(mainRoot.rootKey, "a.txt", "changed");
  expect(await store.getState().saveFileTab(mainRoot.rootKey, "a.txt")).toEqual(
    { ok: false, conflict: true },
  );
  expect(writeCalls).toBe(1);
  expect(await store.getState().saveFileTab(mainRoot.rootKey, "a.txt")).toEqual(
    { ok: false, conflict: true },
  );
  expect(writeCalls).toBe(1);

  // Explicit forceOverwrite proceeds with the write.
  shouldConflict = false;
  expect(
    await store
      .getState()
      .saveFileTab(mainRoot.rootKey, "a.txt", { forceOverwrite: true }),
  ).toEqual({ ok: true });
  expect(writeCalls).toBe(2);
});

test("quickEditCodeMirror preserves CRLF/CR/LF line endings and keeps history clean on external sync", () => {
  expect(detectLineSeparator("a\r\nb\r\n")).toBe("\r\n");
  expect(detectLineSeparator("a\rb\r")).toBe("\r");
  expect(detectLineSeparator("a\nb\n")).toBe("\n");
  // Dominant line-ending wins on mixed files; ties default to LF.
  expect(detectLineSeparator("a\r\nb\nc\nd\n")).toBe("\n");
  expect(detectLineSeparator("a\r\nb\r\nc\n")).toBe("\r\n");
  expect(detectLineSeparator("a\r\nb\n")).toBe("\n");
  expect(detectLineSeparator("")).toBe("\n");

  const echoed: string[] = [];
  let lineSeparator = detectLineSeparator("line1\r\nline2");
  const compartments = createQuickEditorCompartments();
  let state = createQuickEditorState({
    initialDoc: "line1\r\nline2",
    wrapLines: false,
    saving: false,
    ariaLabel: "editor",
    compartments,
    callbacks: {
      getSaving: () => false,
      getLineSeparator: () => lineSeparator,
      onChangeDraft: (content) => echoed.push(content),
      onSave: () => {},
      onRequestCancel: () => {},
    },
  });

  expect(serializeQuickEditorDoc(state.doc, "\r\n")).toBe("line1\r\nline2");
  expect(serializeQuickEditorDoc(state.doc, "\r")).toBe("line1\rline2");
  expect(serializeQuickEditorDoc(state.doc, "\n")).toBe("line1\nline2");

  // External sync replaces using `toText` and `state.doc.length` with `addToHistory: false` without RangeError.
  const nextRaw = "reloaded\r\nfile";
  lineSeparator = detectLineSeparator(nextRaw);
  const nextDoc = state.toText(nextRaw);
  const synced = state.update({
    changes: { from: 0, to: state.doc.length, insert: nextDoc },
    annotations: [
      externalSyncAnnotation.of(true),
      Transaction.addToHistory.of(false),
    ],
  });
  state = synced.state;
  expect(serializeQuickEditorDoc(state.doc, lineSeparator)).toBe(
    "reloaded\r\nfile",
  );
  expect(echoed).toEqual([]);

  let undone = false;
  undo({
    state,
    dispatch: () => {
      undone = true;
    },
  });
  expect(undone).toBe(false);
});

test("quickEditHelpers skips tabs currently saving during eviction", async () => {
  const {
    evictExcessPreviewPayloads,
    findOldestEvictableTab,
    hasAvailableFileTabSlot,
  } = await import("@/features/workspace/file-preview/quickEditHelpers");
  const savingTab = {
    relativePath: "saving.txt",
    lastUsed: 1,
    status: { kind: "ready", payloadBytes: 100 },
    edit: {
      draftContent: "same",
      baseContent: "same",
      baseSha256: null,
      baseModifiedUnixMs: null,
      editEpoch: 1,
      saving: true,
      saveError: null,
      conflict: false,
    },
  };
  const byRoot = {
    rootA: {
      tabs: [savingTab],
      activeTabPath: null,
    },
  };
  expect(hasAvailableFileTabSlot(byRoot, "rootB", "new.txt", 1)).toBe(false);
  expect(findOldestEvictableTab(byRoot)).toBeUndefined();
  const afterEvict = evictExcessPreviewPayloads(byRoot, null, 10);
  expect(afterEvict.rootA.tabs[0]?.status.kind).toBe("ready");
});

test("round9: stale checkExternalModification started before saveFileTab cannot revert saved edits or raise conflict", async () => {
  let resolveStaleRead!: (value: WorkspaceFilePreview) => void;
  let readCall = 0;
  const sha1: WorkspaceFilePreview = {
    kind: "text",
    relativePath: "note.txt",
    content: "v1",
    byteLength: 2,
    lineCount: 1,
    truncated: false,
    limitBytes: 8_388_608,
    extension: "txt",
    contentSha256: "sha-v1",
    modifiedUnixMs: 1,
    editable: true,
  };
  const sha2: WorkspaceFilePreview = {
    kind: "text",
    relativePath: "note.txt",
    content: "v2",
    byteLength: 2,
    lineCount: 1,
    truncated: false,
    limitBytes: 8_388_608,
    extension: "txt",
    contentSha256: "sha-v2",
    modifiedUnixMs: 2,
    editable: true,
  };
  installTestTransports({
    agent: {
      readWorkspaceFilePreview: async () => {
        readCall += 1;
        if (readCall === 1) return sha1;
        return new Promise<WorkspaceFilePreview>((resolve) => {
          resolveStaleRead = resolve;
        });
      },
      writeWorkspaceFile: async () => sha2,
    },
  });
  const root = createExecutionRootTarget({
    workspaceId: "ws-r9",
    workspacePath: "/repo",
  });
  const store = createWorkspaceFilePreviewStore();
  await store.getState().openFileTab({
    ...root,
    relativePath: "note.txt",
  });
  store.getState().enterEditMode(root.rootKey, "note.txt");
  store.getState().updateDraftContent(root.rootKey, "note.txt", "v2");

  const staleRefresh = store
    .getState()
    .refreshExecutionRoot(root.rootKey, ["note.txt"]);
  await store.getState().saveFileTab(root.rootKey, "note.txt");
  resolveStaleRead(sha1);
  await staleRefresh;

  const tab = store.getState().byRoot[root.rootKey]?.tabs[0];
  expect(tab?.edit?.baseSha256).toBe("sha-v2");
  expect(tab?.edit?.draftContent).toBe("v2");
  expect(tab?.edit?.conflict).toBe(false);
});

test("round11: stale saveFileTab completion and error cannot overwrite a newer edit session", async () => {
  let rejectStaleWrite!: (err: Error) => void;
  let resolveStaleWrite!: (value: WorkspaceFilePreview) => void;
  let attempt = 0;
  installTestTransports({
    agent: {
      readWorkspaceFilePreview: async () => textPreview("race.txt", "v1"),
      writeWorkspaceFile: async () => {
        attempt += 1;
        if (attempt === 1) {
          return new Promise<WorkspaceFilePreview>((resolve) => {
            resolveStaleWrite = resolve;
          });
        }
        return new Promise<WorkspaceFilePreview>((_, reject) => {
          rejectStaleWrite = reject;
        });
      },
    },
  });
  const store = createWorkspaceFilePreviewStore();
  await store.getState().openFileTab({ ...mainRoot, relativePath: "race.txt" });
  store.getState().enterEditMode(mainRoot.rootKey, "race.txt");
  store.getState().updateDraftContent(mainRoot.rootKey, "race.txt", "old-save");
  const firstSave = store.getState().saveFileTab(mainRoot.rootKey, "race.txt");

  store.getState().cancelEditMode(mainRoot.rootKey, "race.txt");
  store.getState().enterEditMode(mainRoot.rootKey, "race.txt");
  store
    .getState()
    .updateDraftContent(mainRoot.rootKey, "race.txt", "fresh-draft");

  resolveStaleWrite(textPreview("race.txt", "old-save"));
  await firstSave;
  let tab = store.getState().byRoot[mainRoot.rootKey]?.tabs[0];
  expect(tab?.edit?.draftContent).toBe("fresh-draft");
  expect(tab?.edit?.baseContent).toBe("v1");

  const secondSave = store.getState().saveFileTab(mainRoot.rootKey, "race.txt");
  store.getState().cancelEditMode(mainRoot.rootKey, "race.txt");
  store.getState().enterEditMode(mainRoot.rootKey, "race.txt");
  store
    .getState()
    .updateDraftContent(mainRoot.rootKey, "race.txt", "newest-draft");
  rejectStaleWrite(new Error("stale disk failure"));
  await secondSave;
  tab = store.getState().byRoot[mainRoot.rootKey]?.tabs[0];
  expect(tab?.edit?.draftContent).toBe("newest-draft");
  expect(tab?.edit?.saveError).toBeNull();
});

test("retargetPaths remaps renamed files and folder subtrees while preserving dirty drafts", async () => {
  installTestTransports({
    agent: {
      readWorkspaceFilePreview: async (request) =>
        textPreview(request.relativePath, "original"),
    },
  });
  const store = createWorkspaceFilePreviewStore();
  await store
    .getState()
    .openFileTab({ ...mainRoot, relativePath: "src/utils/a.ts" });
  await store
    .getState()
    .openFileTab({ ...mainRoot, relativePath: "README.md" });
  store.getState().enterEditMode(mainRoot.rootKey, "src/utils/a.ts");
  store
    .getState()
    .updateDraftContent(mainRoot.rootKey, "src/utils/a.ts", "unsaved-edit");
  await store.getState().selectFileTab(mainRoot.rootKey, "src/utils/a.ts");

  store.getState().retargetPaths(mainRoot.rootKey, "src/utils", "src/helpers");

  const root = store.getState().byRoot[mainRoot.rootKey];
  expect(root?.activeTabPath).toBe("src/helpers/a.ts");
  expect(root?.tabs.map((item) => item.relativePath)).toEqual([
    "src/helpers/a.ts",
    "README.md",
  ]);
  expect(root?.tabs[0]?.edit?.draftContent).toBe("unsaved-edit");
});

test("closeTabsForPath closes trashed files and directory descendants and picks fallback active tab", async () => {
  installTestTransports({
    agent: {
      readWorkspaceFilePreview: async (request) =>
        textPreview(request.relativePath, "content"),
    },
  });
  const store = createWorkspaceFilePreviewStore();
  await store
    .getState()
    .openFileTab({ ...mainRoot, relativePath: "README.md" });
  await store.getState().openFileTab({ ...mainRoot, relativePath: "src/a.ts" });
  await store
    .getState()
    .openFileTab({ ...mainRoot, relativePath: "src/nested/b.ts" });

  store.getState().closeTabsForPath(mainRoot.rootKey, "src");

  const root = store.getState().byRoot[mainRoot.rootKey];
  expect(root?.tabs.map((item) => item.relativePath)).toEqual(["README.md"]);
  expect(root?.activeTabPath).toBe("README.md");
});

test("global default codeWordWrap seeds newly opened file previews and Git diffs while preserving per-view temporary toggles", async () => {
  installTestTransports({
    agent: {
      readWorkspaceFilePreview: async (request) =>
        textPreview(request.relativePath, "very long line"),
      getGitStatus: async (workspaceId, worktreePath) => ({
        workspaceId,
        worktreePath: worktreePath ?? null,
        executionRootKey: worktreePath ?? "/workspace",
        summary: {
          available: true,
          reason: null,
          repoRoot: "/workspace",
          workspacePrefix: null,
          currentBranch: "main",
          detachedHead: false,
          headOid: "abc123",
          upstreamBranch: null,
          aheadCount: 0,
          behindCount: 0,
          defaultBranch: "main",
          remotes: [],
          dirty: false,
          unstagedCount: 0,
          stagedCount: 0,
          conflictedCount: 0,
          totalAdditions: 0,
          totalDeletions: 0,
          userName: null,
          userEmail: null,
          operationInProgress: null,
          preparedCommitMessage: null,
          headCommitMessage: "init",
        },
        staged: [],
        unstaged: [],
      }),
    },
  });

  // Enable global default code word wrap.
  useSettingsStore.setState({
    settings: { ...DEFAULT_DESKTOP_SETTINGS, codeWordWrap: true },
  });

  const previewStore = createWorkspaceFilePreviewStore();
  await previewStore
    .getState()
    .openFileTab({ ...mainRoot, relativePath: "src/wrapped.ts" });
  expect(
    previewStore.getState().byRoot[mainRoot.rootKey]?.tabs[0]?.wrapLines,
  ).toBe(true);

  // Per-tab temporary toggle flips only this tab without mutating global default.
  previewStore
    .getState()
    .toggleTabWrapLines(mainRoot.rootKey, "src/wrapped.ts");
  expect(
    previewStore.getState().byRoot[mainRoot.rootKey]?.tabs[0]?.wrapLines,
  ).toBe(false);
  expect(useSettingsStore.getState().settings.codeWordWrap).toBe(true);

  // Newly opened second tab still inherits global default `true`.
  await previewStore
    .getState()
    .openFileTab({ ...mainRoot, relativePath: "src/second.ts" });
  expect(
    previewStore.getState().byRoot[mainRoot.rootKey]?.tabs[1]?.wrapLines,
  ).toBe(true);

  // Git Changes store initializes from global default on bind, supports per-view toggle, and resets on root switch.
  const gitStore = createWorkspaceGitStore();
  await gitStore.getState().bindExecutionRoot(mainRoot);
  expect(gitStore.getState().wrapLines).toBe(true);
  expect(gitStore.getState().wrapLinesOverride).toBeNull();

  gitStore.getState().toggleWrapLines();
  expect(gitStore.getState().wrapLines).toBe(false);
  expect(gitStore.getState().wrapLinesOverride).toBe(false);
  expect(useSettingsStore.getState().settings.codeWordWrap).toBe(true);

  // Switching to another execution root resets per-view override back to global default.
  await gitStore.getState().bindExecutionRoot(worktreeRoot);
  expect(gitStore.getState().wrapLines).toBe(true);
  expect(gitStore.getState().wrapLinesOverride).toBeNull();
});

test("refreshExecutionRoot silently compares ready previews without loading flashes and updates in-place on change", async () => {
  let diskContent = "line 1\nline 2";
  installTestTransports({
    agent: {
      readWorkspaceFilePreview: async (request) =>
        textPreview(request.relativePath, diskContent),
    },
  });
  const store = createWorkspaceFilePreviewStore();
  await store.getState().openFileTab({ ...mainRoot, relativePath: "notes.md" });

  const initialTab = store.getState().byRoot[mainRoot.rootKey]?.tabs[0];
  expect(initialTab?.status.kind).toBe("ready");
  const initialPreviewRef =
    initialTab?.status.kind === "ready" ? initialTab.status.preview : null;

  const observedStatuses: string[] = [];
  const unsubscribe = store.subscribe((state) => {
    const status = state.byRoot[mainRoot.rootKey]?.tabs[0]?.status.kind;
    if (status) observedStatuses.push(status);
  });

  // Unchanged content must neither emit loading nor replace the ready preview reference.
  await store.getState().refreshExecutionRoot(mainRoot.rootKey, ["notes.md"]);
  expect(observedStatuses).toEqual([]);
  const afterSame = store.getState().byRoot[mainRoot.rootKey]?.tabs[0];
  expect(afterSame?.status.kind).toBe("ready");
  expect(
    afterSame?.status.kind === "ready" ? afterSame.status.preview : null,
  ).toBe(initialPreviewRef);

  // Changed content must transition directly ready -> ready with zero loading flash.
  diskContent = "line 1\nline 2\nline 3";
  await store.getState().refreshExecutionRoot(mainRoot.rootKey, ["notes.md"]);
  unsubscribe();

  expect(observedStatuses).not.toContain("loading");
  expect(observedStatuses).toEqual(["ready"]);
  const afterChange = store.getState().byRoot[mainRoot.rootKey]?.tabs[0];
  expect(afterChange?.status).toMatchObject({
    kind: "ready",
    preview: { content: "line 1\nline 2\nline 3" },
  });
});
