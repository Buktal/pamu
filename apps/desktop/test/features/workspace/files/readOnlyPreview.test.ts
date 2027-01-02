/** Public preview rendering and native-watch synchronization acceptance. */
import { afterEach, expect, test } from "bun:test";
import type {
  WorkspaceDirectoriesChangedEvent,
  WorkspaceFilePreview,
} from "@pamu/contracts";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { I18nextProvider } from "react-i18next";
import { create } from "zustand";
import { resetAppStateForTests } from "#test/support/resetAppState";
import {
  createEventChannel,
  installTestTransports,
} from "#test/support/transportHarness";
import { createWorkspaceFilePreviewStore } from "@/features/workspace/file-preview/filePreviewStore";
import { WorkspaceFilePreviewPane } from "@/features/workspace/file-preview/WorkspaceFilePreviewPane";
import {
  bindWorkspaceFileTree,
  createWorkspaceFileSync,
  workspaceFileSyncStore,
} from "@/features/workspace/file-preview/workspaceFileSync";
import i18n from "@/i18n";
import {
  createExecutionRootTarget,
  type ExecutionRootContext,
} from "@/lib/executionRoot";

const root: ExecutionRootContext = {
  ...createExecutionRootTarget({
    workspaceId: "preview",
    workspacePath: "/workspace",
  }),
  workspaceName: "Preview",
  workspacePath: "/workspace",
  executionPath: "/workspace",
  isWorktree: false,
  workspaceAvailable: true,
  available: true,
  isGitRepo: true,
  gitBranch: "main",
};

function markdownPreview(relativePath: string): WorkspaceFilePreview {
  return {
    kind: "text",
    relativePath,
    content: "# Read-only contents\n",
    byteLength: 21,
    lineCount: 2,
    truncated: false,
    limitBytes: 8_388_608,
    extension: "md",
    contentSha256: `sha256-${relativePath}`,
    modifiedUnixMs: 1_700_000_000_000,
    editable: true,
  };
}

afterEach(() => {
  resetAppStateForTests();
  workspaceFileSyncStore.setState({ tree: null, refresh: null });
});

test("renders read-only Markdown tabs and external path actions in both languages", async () => {
  installTestTransports({
    agent: {
      readWorkspaceFilePreview: async ({ relativePath }) =>
        markdownPreview(relativePath),
    },
  });
  const store = createWorkspaceFilePreviewStore();
  await store.getState().openFileTab({ ...root, relativePath: "README.md" });
  // SSR reads the initial snapshot rather than subsequent client-side store updates.
  const previewStore = create(() => store.getState());
  for (const language of ["zh-CN", "en-US"]) {
    await i18n.changeLanguage(language);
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
    expect(html).toContain("Read-only contents");
    expect(html).toContain('data-testid="file-preview-open-menu"');
    expect(html).toContain(i18n.t("previewCards.openAction"));
    expect(html).toContain(i18n.t("files.copyContent"));
    expect(html).not.toContain('data-testid="workspace-file-tab-bar"');
    expect(html).not.toContain("contenteditable");
    expect(html).not.toContain("file-save");
    expect(html).not.toContain("codemirror");
  }
});

test("retains hidden-tree tab watches and refreshes only matching execution-root directories", async () => {
  const channel = createEventChannel<WorkspaceDirectoriesChangedEvent>();
  const watched: Array<
    Parameters<typeof import("@/agent/client").watchWorkspaceDirectories>[0]
  > = [];
  const reads: string[] = [];
  installTestTransports({
    agent: {
      onWorkspaceDirectoriesChanged: channel.subscribe,
      watchWorkspaceDirectories: async (target) => {
        watched.push(target);
      },
      readWorkspaceFilePreview: async ({ relativePath }) => {
        reads.push(relativePath);
        return markdownPreview(relativePath);
      },
    },
  });
  const store = createWorkspaceFilePreviewStore();
  await store.getState().openFileTab({ ...root, relativePath: "src/file.md" });
  await store
    .getState()
    .openFileTab({ ...root, relativePath: "other/file.md" });
  const unbindTree = bindWorkspaceFileTree(
    root.rootKey,
    root.executionRootKey,
    new Set(["deep"]),
  );
  const sync = createWorkspaceFileSync({
    executionRoot: root,
    previewStore: store,
    sources: {
      subscribeWindowFocus: () => () => {},
      subscribeTurnMetadata: () => () => {},
    },
  });
  try {
    await sync.start();
    await store.getState().selectFileTab(root.rootKey, "other/file.md");
    reads.length = 0;
    channel.emit({
      workspaceId: root.workspaceId,
      worktreePath: "/other",
      executionRootKey: "/other",
      relativeDirs: ["src"],
    });
    expect(reads).toEqual([]);
    channel.emit({
      workspaceId: root.workspaceId,
      worktreePath: null,
      executionRootKey: root.executionRootKey,
      relativeDirs: ["src"],
    });
    await store.getState().selectFileTab(root.rootKey, "src/file.md");
    expect(reads).toEqual(["src/file.md"]);
    unbindTree();
    await Bun.sleep(0);
    expect(watched[watched.length - 1]).toEqual({
      workspaceId: root.workspaceId,
      worktreePath: null,
      relativeDirs: ["", "other", "src"],
    });
  } finally {
    unbindTree();
    sync.dispose();
    await Bun.sleep(0);
  }
  expect(channel.listenerCount()).toBe(0);
  expect(watched[watched.length - 1].workspaceId).toBeNull();
});

test("starting root sync reloads an evicted active tab only once instead of duplicating reads", async () => {
  const channel = createEventChannel<WorkspaceDirectoriesChangedEvent>();
  const reads: string[] = [];
  installTestTransports({
    agent: {
      onWorkspaceDirectoriesChanged: channel.subscribe,
      watchWorkspaceDirectories: async () => {},
      readWorkspaceFilePreview: async ({ relativePath }) => {
        reads.push(relativePath);
        return markdownPreview(relativePath);
      },
    },
  });
  const store = createWorkspaceFilePreviewStore();
  await store.getState().openFileTab({ ...root, relativePath: "README.md" });
  store.setState({
    byRoot: {
      ...store.getState().byRoot,
      [root.rootKey]: {
        ...store.getState().byRoot[root.rootKey],
        tabs: store.getState().byRoot[root.rootKey].tabs.map((tab) => ({
          ...tab,
          status: { kind: "evicted" as const },
        })),
      },
    },
  });
  reads.length = 0;

  const sync = createWorkspaceFileSync({
    executionRoot: root,
    previewStore: store,
    sources: {
      subscribeWindowFocus: () => () => {},
      subscribeTurnMetadata: () => () => {},
    },
  });
  try {
    await sync.start();
    await Bun.sleep(10);
    expect(reads).toEqual(["README.md"]);
  } finally {
    sync.dispose();
    await Bun.sleep(0);
  }
});

test("serializes native root switches and ignores a retired binding's late release", async () => {
  const nextRoot = createExecutionRootTarget({
    workspaceId: "next-preview",
    workspacePath: "/next",
  });
  const channel = createEventChannel<WorkspaceDirectoriesChangedEvent>();
  const watched: Array<string | null> = [];
  let release!: () => void;
  const firstRegistration = new Promise<void>((resolve) => {
    release = resolve;
  });
  let active = 0;
  let peak = 0;
  installTestTransports({
    agent: {
      onWorkspaceDirectoriesChanged: channel.subscribe,
      watchWorkspaceDirectories: async ({ workspaceId }) => {
        active += 1;
        peak = Math.max(peak, active);
        watched.push(workspaceId);
        if (workspaceId === root.workspaceId) await firstRegistration;
        active -= 1;
      },
      readWorkspaceFilePreview: async ({ relativePath }) =>
        markdownPreview(relativePath),
    },
  });
  const store = createWorkspaceFilePreviewStore();
  await store.getState().openFileTab({ ...root, relativePath: "README.md" });
  await store
    .getState()
    .openFileTab({ ...nextRoot, relativePath: "README.md" });
  const sources = {
    subscribeWindowFocus: () => () => {},
    subscribeTurnMetadata: () => () => {},
  };
  const first = createWorkspaceFileSync({
    executionRoot: root,
    previewStore: store,
    sources,
  });
  await first.start();
  const next = createWorkspaceFileSync({
    executionRoot: nextRoot,
    previewStore: store,
    sources,
  });
  try {
    await next.start();
    first.dispose();
    release();
    await Bun.sleep(0);
    expect(watched).toEqual([root.workspaceId, nextRoot.workspaceId]);
    expect(peak).toBe(1);
  } finally {
    release();
    first.dispose();
    next.dispose();
    await Bun.sleep(0);
  }
  expect(channel.listenerCount()).toBe(0);
  expect(watched[watched.length - 1]).toBeNull();
});

test("renders non-UTF-8 read-only banner and disabled edit control in both languages", async () => {
  const gbkPreview: WorkspaceFilePreview = {
    kind: "text",
    relativePath: "legacy/gbk.md",
    content: "# 中文日志记录\n",
    byteLength: 15,
    lineCount: 1,
    truncated: false,
    limitBytes: 8_388_608,
    extension: "md",
    contentSha256: null,
    modifiedUnixMs: 1_700_000_000_000,
    editable: false,
    encoding: "GBK",
  };
  installTestTransports({
    agent: {
      readWorkspaceFilePreview: async () => gbkPreview,
    },
  });
  const store = createWorkspaceFilePreviewStore();
  await store
    .getState()
    .openFileTab({ ...root, relativePath: "legacy/gbk.md" });
  const previewStore = create(() => store.getState());
  for (const language of ["zh-CN", "en-US"]) {
    await i18n.changeLanguage(language);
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
    expect(html).toContain('data-testid="file-preview-non-utf8-banner"');
    expect(html).toContain("GBK");
    expect(html).toContain("UTF-8");
    expect(html).toContain(
      i18n.t("files.editDisabledNonUtf8", { encoding: "GBK" }),
    );
    expect(html).toContain("中文日志记录");
    expect(html).toContain('data-testid="file-preview-edit"');
    expect(html).toContain("disabled");
  }
});
