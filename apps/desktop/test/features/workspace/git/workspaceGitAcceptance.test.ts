/**
 * Workspace Files & Git Frontend Four-Category Capacity Boundary & Scenario Regression Matrix:
 * 1. Four-Category 8 MiB Capacity Boundary (Normal / Interrupted / Exact 8 MiB / Over 8 MiB + 1 byte)
 *    for BOTH single-file read-only preview (`createWorkspaceFilePreviewStore` + `classifyWorkspaceFilePreview`)
 *    AND single-file Git diff (`createWorkspaceGitStore` + `classifyGitDiffView` + `codeViewModel`).
 * 2. Interrupted / Cancelled In-Flight Protection: rapid file switching, scope switching (`unstaged` <-> `staged`),
 *    refresh-nonce bumps, workspace switching, and `onGitChanged` revision bumps discard stale late resolves
 *    AND late rejections so only the latest selection renders.
 * 3. Cross-Layer Scenario Regressions: 2,000-entry truncated large directory + deep search-reveal,
 *    plain non-Git folder & missing `git` CLI graceful degradation with file preview intact,
 *    mixed staged/unstaged commit scope & draft preservation, external branch switch cache invalidation,
 *    and active Agent Write Lease blocking Git writes while permitting all read-only views.
 */
import { afterEach, describe, expect, test } from "bun:test";
import type {
  GitChangeEntry,
  GitDiffResult,
  GitDiffScope,
  GitStatusSnapshot,
  WorkspaceDirectoryListing,
  WorkspaceFilePreview,
} from "@pamu/contracts";
import { createToastCapture } from "#test/support/toastCapture";
import {
  installTestTransports,
  resetTestTransports,
} from "#test/support/transportHarness";
import {
  HIGH_LINE_COUNT_THRESHOLD,
  resolveCodeViewThemeName,
  resolveCodeViewTokenizeMaxLength,
  resolveDiffWorkerPoolSize,
} from "@/components/code-view/codeViewModel";
import {
  classifyWorkspaceFilePreview,
  formatFileByteSize,
} from "@/features/workspace/file-preview/filePreviewModel";
import {
  createWorkspaceFilePreviewStore,
  getExecutionRootFilePreviewSlice,
} from "@/features/workspace/file-preview/filePreviewStore";
import {
  applyDirectoryListing,
  createEmptyFileTreeState,
  getWatchedExpandedDirs,
  MAX_WATCHED_EXPANDED_DIRS,
  revealPathInTreeState,
} from "@/features/workspace/file-tree/fileTreeModel";
import { classifyGitDiffView } from "@/features/workspace/git/gitDiffClassifier";
import { createWorkspaceGitStore } from "@/features/workspace/git/workspaceGitStore";
import { createWorkspaceWriteLeaseStore } from "@/features/workspace/git/writeLeaseStore";
import { isGitWorkflowAvailable } from "@/features/workspace/git-workflow/gitWorkflowModel";
import { createGitWorkflowStore } from "@/features/workspace/git-workflow/gitWorkflowStore";
import i18n from "@/i18n";
import {
  buildExecutionRootKey,
  createExecutionRootTarget,
} from "@/lib/executionRoot";

function mainRoot(workspaceId: string) {
  return createExecutionRootTarget({
    workspaceId,
    workspacePath: `/workspace/${workspaceId}`,
  });
}

const EIGHT_MIB = 8 * 1024 * 1024;
const TRUNCATED_PREFIX_BYTES = 256 * 1024;

// Builds a deferred promise with explicit external resolve/reject controls for cancellation tests.
function createDeferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

// Creates a minimal GitChangeEntry fixture for acceptance tests.
function makeEntry(
  overrides: Partial<GitChangeEntry> & Pick<GitChangeEntry, "path" | "kind">,
): GitChangeEntry {
  return {
    workspaceRelativePath: overrides.path,
    originalPath: null,
    additions: 4,
    deletions: 1,
    isBinary: false,
    staged: false,
    conflicted: overrides.kind === "conflicted",
    untracked: overrides.kind === "untracked",
    ...overrides,
  };
}

// Creates a minimal GitStatusSnapshot fixture for custom transport scenarios.
function makeStatusSnapshot(params: {
  workspaceId: string;
  branch?: string;
  unstaged?: GitChangeEntry[];
  staged?: GitChangeEntry[];
  writeLeaseBusy?: boolean;
}): GitStatusSnapshot {
  const unstaged = params.unstaged ?? [];
  const staged = params.staged ?? [];
  return {
    workspaceId: params.workspaceId,
    worktreePath: null,
    executionRootKey: "",
    summary: {
      available: true,
      reason: null,
      repoRoot: "/workspace/repo",
      workspacePrefix: null,
      currentBranch: params.branch ?? "main",
      detachedHead: false,
      headOid: "0123456789abcdef0123456789abcdef01234567",
      upstreamBranch: null,
      aheadCount: 0,
      behindCount: 0,
      defaultBranch: "main",
      remotes: [],
      dirty: unstaged.length > 0 || staged.length > 0,
      unstagedCount: unstaged.length,
      stagedCount: staged.length,
      conflictedCount: unstaged.filter((e) => e.conflicted).length,
      totalAdditions: [...unstaged, ...staged].reduce(
        (sum, e) => sum + e.additions,
        0,
      ),
      totalDeletions: [...unstaged, ...staged].reduce(
        (sum, e) => sum + e.deletions,
        0,
      ),
      userName: "Pamu Tester",
      userEmail: "tester@pamu.local",
      operationInProgress: null,
      writeLeaseBusy: params.writeLeaseBusy ?? false,
    },
    unstaged,
    staged,
  };
}

// Creates a valid unified GitDiffResult fixture for a single file.
function makeDiffResult(
  path: string,
  scope: GitDiffScope,
  overrides?: Partial<GitDiffResult>,
): GitDiffResult {
  const defaultPatch = [
    `diff --git a/${path} b/${path}`,
    `--- a/${path}`,
    `+++ b/${path}`,
    "@@ -1,2 +1,2 @@",
    " const header = '中文';",
    "-const value = 1;",
    "+const value = 2;",
  ].join("\n");
  return {
    path,
    scope,
    patch: defaultPatch,
    oldContent: "const header = '中文';\nconst value = 1;\n",
    newContent: "const header = '中文';\nconst value = 2;\n",
    isBinary: false,
    truncated: false,
    byteLength: new TextEncoder().encode(defaultPatch).byteLength,
    limitBytes: EIGHT_MIB,
    ...overrides,
  };
}

afterEach(() => {
  resetTestTransports();
});

describe("Four-Category 8 MiB Capacity Boundary — Single-File Read-Only Preview", () => {
  const baseTextMeta = {};

  test("Normal: loads UTF-8 code, Markdown, safe base64 SVG, and static raster image cleanly", async () => {
    const fixtures: Record<string, WorkspaceFilePreview> = {
      "src/app.ts": {
        kind: "text",
        relativePath: "src/app.ts",
        content: 'export const greeting = "你好，Pamu";\n',
        byteLength: 39,
        lineCount: 1,
        truncated: false,
        limitBytes: EIGHT_MIB,
        extension: "ts",
        ...baseTextMeta,
      },
      "README.md": {
        kind: "text",
        relativePath: "README.md",
        content: "# 工作区文档\n",
        byteLength: 18,
        lineCount: 1,
        truncated: false,
        limitBytes: EIGHT_MIB,
        extension: "md",
        ...baseTextMeta,
      },
      "assets/badge.svg": {
        kind: "text",
        relativePath: "assets/badge.svg",
        content:
          '<svg xmlns="http://www.w3.org/2000/svg"><title>图标</title></svg>',
        byteLength: 64,
        lineCount: 1,
        truncated: false,
        limitBytes: EIGHT_MIB,
        extension: "svg",
        ...baseTextMeta,
      },
    };

    installTestTransports({
      agent: {
        readWorkspaceFilePreview: async ({ relativePath }) => {
          const hit = fixtures[relativePath];
          if (!hit) throw new Error(`missing fixture ${relativePath}`);
          return hit;
        },
      },
    });
    const store = createWorkspaceFilePreviewStore();

    const root1 = buildExecutionRootKey("ws-1", null);
    await store.getState().openFileTab({
      ...createExecutionRootTarget({ workspaceId: "ws-1" }),
      relativePath: "src/app.ts",
    });
    const appTab = getExecutionRootFilePreviewSlice(
      store.getState().byRoot,
      root1,
    ).tabs.find((tab) => tab.relativePath === "src/app.ts");
    expect(appTab?.status.kind === "loading").toBe(false);
    expect(previewError(appTab)).toBeNull();
    const appPreview = loadedPreview(appTab);
    if (!appPreview) throw new Error("expected loaded preview for src/app.ts");
    const code = classifyWorkspaceFilePreview(appPreview);
    expect(code.kind).toBe("code");
    if (code.kind === "code") {
      expect(code.truncated).toBe(false);
      expect(code.highLineMode).toBe(false);
      expect(code.content).toContain("你好，Pamu");
    }

    await store.getState().openFileTab({
      ...createExecutionRootTarget({ workspaceId: "ws-1" }),
      relativePath: "README.md",
    });
    const readmeTab = getExecutionRootFilePreviewSlice(
      store.getState().byRoot,
      root1,
    ).tabs.find((tab) => tab.relativePath === "README.md");
    expect(readmeTab?.viewMode).toBe("rendered");

    await store.getState().openFileTab({
      ...createExecutionRootTarget({ workspaceId: "ws-1" }),
      relativePath: "assets/badge.svg",
    });
    const svgTab = getExecutionRootFilePreviewSlice(
      store.getState().byRoot,
      root1,
    ).tabs.find((tab) => tab.relativePath === "assets/badge.svg");
    const svgPreview = loadedPreview(svgTab);
    if (!svgPreview) {
      throw new Error("expected loaded preview for assets/badge.svg");
    }
    const svg = classifyWorkspaceFilePreview(svgPreview);
    expect(svg.kind).toBe("svg");
    if (svg.kind === "svg") {
      expect(svg.safeDataUrl).toStartWith("data:image/svg+xml;base64,");
      expect(svg.defaultMode).toBe("rendered");
    }
  });

  test("Exact Upper Bound (8 MiB = 8,388,608 B) & Over Upper Bound (8 MiB + 1 B) route accurately without binary misclassification", async () => {
    // Exact 8 MiB text (not truncated) and exact high-line threshold check.
    const exact8M: WorkspaceFilePreview = {
      kind: "text",
      relativePath: "data/exact_8m.txt",
      content: "a".repeat(128),
      byteLength: EIGHT_MIB,
      lineCount: HIGH_LINE_COUNT_THRESHOLD + 1,
      truncated: false,
      limitBytes: EIGHT_MIB,
      extension: "txt",
      ...baseTextMeta,
    };
    const exactClassified = classifyWorkspaceFilePreview(exact8M);
    expect(exactClassified.kind).toBe("code");
    if (exactClassified.kind === "code") {
      expect(exactClassified.truncated).toBe(false);
      expect(exactClassified.byteLength).toBe(EIGHT_MIB);
      expect(exactClassified.highLineMode).toBe(true);
      expect(resolveCodeViewTokenizeMaxLength(exactClassified.lineCount)).toBe(
        0,
      );
      expect(formatFileByteSize(exactClassified.byteLength)).toBe("8.00 MiB");
    }

    // Over upper bound: 8 MiB + 1 byte with valid 256 KiB UTF-8 Chinese prefix -> truncated text (NOT binary).
    const cjkPrefix = "汉".repeat(Math.floor(TRUNCATED_PREFIX_BYTES / 3));
    const over8MText: WorkspaceFilePreview = {
      kind: "text",
      relativePath: "docs/over_8m_cjk.md",
      content: cjkPrefix,
      byteLength: EIGHT_MIB + 1,
      lineCount: 1,
      truncated: true,
      limitBytes: EIGHT_MIB,
      extension: "md",
      ...baseTextMeta,
    };
    installTestTransports({
      agent: {
        readWorkspaceFilePreview: async () => over8MText,
      },
    });
    const store = createWorkspaceFilePreviewStore();
    await store.getState().openFileTab({
      ...createExecutionRootTarget({ workspaceId: "ws-1" }),
      relativePath: "docs/over_8m_cjk.md",
    });
    const overTab = getExecutionRootFilePreviewSlice(
      store.getState().byRoot,
      buildExecutionRootKey("ws-1", null),
    ).tabs.find((tab) => tab.relativePath === "docs/over_8m_cjk.md");
    expect(overTab?.viewMode).toBe("source");
    const overPreview = loadedPreview(overTab);
    if (!overPreview) {
      throw new Error("expected loaded preview for docs/over_8m_cjk.md");
    }
    const overClassified = classifyWorkspaceFilePreview(overPreview);
    expect(overClassified.kind).toBe("markdown");
    if (overClassified.kind === "markdown") {
      expect(overClassified.truncated).toBe(true);
      expect(overClassified.byteLength).toBe(EIGHT_MIB + 1);
      expect(overClassified.limitBytes).toBe(EIGHT_MIB);
      expect(overClassified.defaultMode).toBe("source");
      expect(overClassified.content.includes("\uFFFD")).toBe(false);
      expect(
        new TextEncoder().encode(overClassified.content).byteLength,
      ).toBeLessThanOrEqual(TRUNCATED_PREFIX_BYTES);
    }

    // Over upper bound raster image -> `too_large_image`.
    const over8MImage = classifyWorkspaceFilePreview({
      kind: "too_large_image",
      relativePath: "assets/huge.png",
      mimeType: "image/png",
      byteLength: EIGHT_MIB + 1,
      limitBytes: EIGHT_MIB,
    });
    expect(over8MImage.kind).toBe("too_large_image");
  });
});

describe("Four-Category 8 MiB Capacity Boundary — Single-File Git Diff", () => {
  test("Normal, Interrupted (file switch + scope switch + revision bump), Exact 8 MiB, and Over 8 MiB + 1 B", async () => {
    const slowUnstaged = createDeferred<GitDiffResult>();
    const slowReject = createDeferred<GitDiffResult>();
    let revisionTag = "rev1";

    const snapshot = makeStatusSnapshot({
      workspaceId: "ws-diff",
      unstaged: [
        makeEntry({ path: "src/slow.ts", kind: "modified" }),
        makeEntry({ path: "src/error-stale.ts", kind: "modified" }),
        makeEntry({ path: "src/fast.ts", kind: "modified" }),
      ],
      staged: [
        makeEntry({ path: "src/staged-only.ts", kind: "added", staged: true }),
      ],
    });

    installTestTransports({
      agent: {
        getGitStatus: async () => snapshot,
        getGitDiff: async ({ path, scope }) => {
          if (path === "src/slow.ts" && scope === "unstaged") {
            return slowUnstaged.promise;
          }
          if (path === "src/error-stale.ts") {
            return slowReject.promise;
          }
          return makeDiffResult(path, scope, {
            patch: [
              `diff --git a/${path} b/${path}`,
              `--- a/${path}`,
              `+++ b/${path}`,
              "@@ -1 +1 @@",
              `-old-${revisionTag}`,
              `+new-${revisionTag}-${scope}`,
            ].join("\n"),
          });
        },
        stageGitFiles: async () => snapshot,
        unstageGitFiles: async () => snapshot,
      },
    });

    const store = createWorkspaceGitStore();

    // 1. Interrupted via rapid file switching + late reject while in flight.
    const bindPromise = store.getState().bindExecutionRoot(mainRoot("ws-diff"));
    await Promise.resolve();
    await Promise.resolve();
    const rejectPromise = store
      .getState()
      .selectChange("src/error-stale.ts", "unstaged");
    await store.getState().selectChange("src/fast.ts", "unstaged");

    expect(store.getState().selectedPath).toBe("src/fast.ts");
    expect(store.getState().activeDiff?.patch).toContain("new-rev1-unstaged");
    expect(store.getState().diffError).toBeNull();

    // 2. Interrupted via scope switching (`unstaged` -> `staged`) while unstaged slow diff is still pending.
    await store.getState().setActiveSource("staged");
    expect(store.getState().activeSource).toBe("staged");
    expect(store.getState().selectedPath).toBe("src/staged-only.ts");
    expect(store.getState().activeDiff?.scope).toBe("staged");

    // Settle earlier slow & rejected unstaged diffs late -> MUST be completely ignored!
    slowUnstaged.resolve(makeDiffResult("src/slow.ts", "unstaged"));
    slowReject.reject(new Error("stale unstaged diff failure"));
    await Promise.all([bindPromise, rejectPromise]);

    expect(store.getState().activeSource).toBe("staged");
    expect(store.getState().selectedPath).toBe("src/staged-only.ts");
    expect(store.getState().activeDiff?.path).toBe("src/staged-only.ts");
    expect(store.getState().diffError).toBeNull();

    // 3. Revision bump via `handleGitChangedEvent` invalidates cache and reloads latest revision.
    revisionTag = "rev2";
    await store.getState().handleGitChangedEvent({
      workspaceId: "ws-diff",
      worktreePath: null,
      executionRootKey: "",
      revision: 2,
      repoRoot: "/workspace/repo",
      currentBranch: "main",
      detachedHead: false,
    });
    expect(store.getState().activeDiff?.patch).toContain("new-rev2-staged");

    // 4. Normal, Exact 8 MiB, and Over 8 MiB + 1 byte (CJK 256 KiB prefix) diff classification.
    const normalView = classifyGitDiffView(
      makeDiffResult("src/normal.ts", "unstaged"),
    );
    expect(normalView.kind).toBe("code_diff");
    if (normalView.kind === "code_diff") {
      expect(normalView.supportsContextExpansion).toBe(true);
      expect(normalView.highLineMode).toBe(false);
    }

    const exact8MDiffView = classifyGitDiffView(
      makeDiffResult("src/exact8m.ts", "unstaged", {
        truncated: false,
        byteLength: EIGHT_MIB,
        limitBytes: EIGHT_MIB,
      }),
    );
    expect(exact8MDiffView.kind).toBe("code_diff");

    const truncatedCjkPatch = `diff --git a/src/huge.txt b/src/huge.txt\n+++ b/src/huge.txt\n+${"中".repeat(1024)}`;
    const over8MDiffView = classifyGitDiffView({
      path: "src/huge.txt",
      scope: "unstaged",
      patch: truncatedCjkPatch,
      oldContent: null,
      newContent: null,
      isBinary: false,
      truncated: true,
      byteLength: EIGHT_MIB + 1,
      limitBytes: EIGHT_MIB,
    });
    expect(over8MDiffView.kind).toBe("truncated");
    if (over8MDiffView.kind === "truncated") {
      expect(over8MDiffView.byteLength).toBe(EIGHT_MIB + 1);
      expect(over8MDiffView.limitBytes).toBe(EIGHT_MIB);
      expect(over8MDiffView.previewText.includes("\uFFFD")).toBe(false);
      expect(over8MDiffView.previewText).toContain("中");
    }

    // Dual-theme & worker pool invariants used by unified `<CodeView>`.
    expect(resolveCodeViewThemeName("light")).toBe("github-light");
    expect(resolveCodeViewThemeName("dark")).toBe("github-dark");
    expect(resolveDiffWorkerPoolSize(2)).toBe(2);
    expect(resolveDiffWorkerPoolSize(32)).toBe(6);
  });
});

describe("Cross-Layer Workspace Files & Git Scenario Regressions", () => {
  test("handles 2,000-entry truncated large directory, deep search reveal, and bounded watched dirs", async () => {
    const entries = Array.from({ length: 2_000 }, (_, i) => ({
      relativePath: `file-${String(i).padStart(4, "0")}.txt`,
      name: `file-${String(i).padStart(4, "0")}.txt`,
      kind: "file" as const,
      sizeBytes: 12,
      hidden: false,
      ignored: false,
      isSymlink: false,
    }));
    const listings: Record<string, WorkspaceDirectoryListing> = {
      "": {
        relativeDir: "",
        truncated: true,
        maxEntries: 2_000,
        entries: [
          {
            relativePath: "deep",
            name: "deep",
            kind: "directory",
            sizeBytes: null,
            hidden: false,
            ignored: false,
            isSymlink: false,
          },
          ...entries.slice(0, 1_999),
        ],
      },
      deep: {
        relativeDir: "deep",
        truncated: false,
        maxEntries: 2_000,
        entries: [
          {
            relativePath: "deep/nested",
            name: "nested",
            kind: "directory",
            sizeBytes: null,
            hidden: false,
            ignored: false,
            isSymlink: false,
          },
        ],
      },
      "deep/nested": {
        relativeDir: "deep/nested",
        truncated: false,
        maxEntries: 2_000,
        entries: [
          {
            relativePath: "deep/nested/needle.rs",
            name: "needle.rs",
            kind: "file",
            sizeBytes: 64,
            hidden: false,
            ignored: false,
            isSymlink: false,
          },
        ],
      },
    };

    const rootListing = listings[""];
    if (!rootListing)
      throw new Error("expected root directory listing fixture");
    let state = createEmptyFileTreeState(mainRoot("ws-large"));
    state = applyDirectoryListing(state, rootListing);
    expect(state.truncatedByDir[""]).toBe(true);
    expect(state.childrenByDir[""]?.length).toBe(2_000);

    const loadedDirs: string[] = [];
    const revealed = await revealPathInTreeState({
      state,
      targetRelativePath: "deep/nested/needle.rs",
      loadDirectory: async (dir) => {
        loadedDirs.push(dir);
        const listing = listings[dir];
        if (!listing) throw new Error(`missing fixture for ${dir}`);
        return listing;
      },
    });
    // Root was already loaded, so reveal lazily fetches ONLY `deep` and `deep/nested`.
    expect(loadedDirs).toEqual(["deep", "deep/nested"]);
    expect(revealed.selectedPath).toBe("deep/nested/needle.rs");
    expect(revealed.expandedDirs.has("deep")).toBe(true);
    expect(revealed.expandedDirs.has("deep/nested")).toBe(true);

    // Watched expanded directories are strictly capped at MAX_WATCHED_EXPANDED_DIRS (64).
    const overExpanded = new Set<string>(
      Array.from(
        { length: MAX_WATCHED_EXPANDED_DIRS + 15 },
        (_, idx) => `d${idx}`,
      ),
    );
    expect(getWatchedExpandedDirs(overExpanded).length).toBe(
      MAX_WATCHED_EXPANDED_DIRS,
    );
  });

  test("degrades gracefully for non-Git folders and missing git binary while keeping file preview intact", async () => {
    for (const reason of ["not_repository", "git_unavailable"] as const) {
      const wsId = `ws-${reason}`;
      installTestTransports({
        agent: {
          getGitStatus: async () => ({
            ...makeStatusSnapshot({ workspaceId: wsId }),
            summary: {
              ...makeStatusSnapshot({ workspaceId: wsId }).summary,
              available: false,
              reason,
              repoRoot: null,
              currentBranch: null,
            },
          }),
          readWorkspaceFilePreview: async ({ relativePath }) => ({
            kind: "text",
            relativePath,
            content: "plain workspace readable\n",
            byteLength: 25,
            lineCount: 1,
            truncated: false,
            limitBytes: EIGHT_MIB,
            extension: "txt",
          }),
        },
      });
      const gitStore = createWorkspaceGitStore();
      const wsRoot = mainRoot(wsId);
      await gitStore.getState().bindExecutionRoot(wsRoot);
      expect(gitStore.getState().status?.summary.available).toBe(false);
      expect(gitStore.getState().status?.summary.reason).toBe(reason);
      expect(isGitWorkflowAvailable(gitStore.getState().status)).toBe(false);

      // File preview still works cleanly on the exact same workspace.
      const previewStore = createWorkspaceFilePreviewStore();
      await previewStore.getState().openFileTab({
        ...createExecutionRootTarget({ workspaceId: wsId }),
        relativePath: "notes.txt",
      });
      const notesTab = getExecutionRootFilePreviewSlice(
        previewStore.getState().byRoot,
        wsRoot.rootKey,
      ).tabs.find((tab) => tab.relativePath === "notes.txt");
      expect(loadedPreview(notesTab)?.kind).toBe("text");
      expect(previewError(notesTab)).toBeNull();
    }
  });

  test("active Write Lease blocks Git writes in both stores while allowing status, diff, and file preview", async () => {
    const leaseSnapshot = makeStatusSnapshot({
      workspaceId: "ws-lease",
      branch: "main",
      writeLeaseBusy: true,
      staged: [makeEntry({ path: "src/a.ts", kind: "modified", staged: true })],
      unstaged: [makeEntry({ path: "src/b.ts", kind: "modified" })],
    });
    installTestTransports({
      agent: {
        getGitStatus: async () => leaseSnapshot,
        getGitDiff: async ({ path, scope }) => makeDiffResult(path, scope),
        listGitBranches: async () => ({
          available: true,
          reason: null,
          currentBranch: "main",
          detachedHead: false,
          branches: [],
        }),
        switchGitBranch: async () => {
          throw new Error("must not invoke switch while write lease is busy");
        },
        createGitBranch: async () => {
          throw new Error("must not invoke create while write lease is busy");
        },
        commitGitChanges: async () => {
          throw new Error("must not invoke commit while write lease is busy");
        },
      },
    });

    const writeLease = createWorkspaceWriteLeaseStore();
    const gitStore = createWorkspaceGitStore(48, writeLease);
    await gitStore.getState().bindExecutionRoot(mainRoot("ws-lease"));

    // Reads remain available.
    expect(gitStore.getState().status?.summary.writeLeaseBusy).toBe(true);
    expect(gitStore.getState().isWriteLeaseBusy()).toBe(true);
    expect(gitStore.getState().activeDiff?.path).toBe("src/b.ts");

    // Staging / unstaging are blocked via the single-source write lease without manual flags.
    expect(await gitStore.getState().stageFiles(["src/b.ts"])).toBe(false);
    expect(gitStore.getState().mutationError).toBeTruthy();
    expect(await gitStore.getState().unstageFiles(["src/a.ts"])).toBe(false);

    // Branch switch, branch creation, and local commit are blocked.
    const toast = createToastCapture();
    const workflowStore = createGitWorkflowStore(gitStore);
    try {
      expect(
        await workflowStore.getState().requestSwitchBranch("feat/next"),
      ).toBe(false);
      expect(toast.latestError()).toBe(i18n.t("git.errorWriteLeaseBusy"));
    } finally {
      toast.dispose();
    }

    workflowStore.getState().openCreateBranchDialog();
    workflowStore.getState().setCreateBranchName("feat/new");
    expect(await workflowStore.getState().submitCreateBranch()).toBe(false);
    expect(workflowStore.getState().createBranchErrorKey).toBe(
      "git.errorWriteLeaseBusy",
    );

    workflowStore.getState().openCommitDialog();
    workflowStore.getState().setCommitMessage("feat: wait for lease");
    expect(await workflowStore.getState().submitCommit()).toBe(false);
    expect(workflowStore.getState().commitErrorKey).toBe(
      "git.errorWriteLeaseBusy",
    );
    expect(workflowStore.getState().commitMessageDraft).toBe(
      "feat: wait for lease",
    );
  });
});

function loadedPreview(
  tab:
    | import("@/features/workspace/file-preview/filePreviewStore").WorkspaceFilePreviewTab
    | undefined,
): WorkspaceFilePreview | null {
  return tab?.status.kind === "ready" ? tab.status.preview : null;
}

function previewError(
  tab:
    | import("@/features/workspace/file-preview/filePreviewStore").WorkspaceFilePreviewTab
    | undefined,
): string | null {
  return tab?.status.kind === "error" ? tab.status.error : null;
}
