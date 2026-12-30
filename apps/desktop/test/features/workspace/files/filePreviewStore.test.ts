import { afterEach, expect, test } from "bun:test";
import type { WorkspaceFilePreview } from "@pamu/contracts";
import {
  installTestTransports,
  resetTestTransports,
} from "#test/support/transportHarness";
import {
  MAX_PENDING_READS,
  PreviewReadQueue,
} from "@/features/workspace/file-preview/filePreviewRequests";
import { createWorkspaceFilePreviewStore } from "@/features/workspace/file-preview/filePreviewStore";
import { createExecutionRootTarget } from "@/lib/executionRoot";

afterEach(() => {
  resetTestTransports();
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
