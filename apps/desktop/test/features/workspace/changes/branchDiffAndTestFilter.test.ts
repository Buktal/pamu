/**
 * Tests for Workspace Changes test-file filtering, persisted preferences,
 * read-only Branch vs Base diff review with inline comments, and narrow-width toolbar rendering.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import type { GitChangeEntry, GitDiffResult } from "@pamu/contracts";
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { renderToStaticMarkup } from "react-dom/server";
import { I18nextProvider } from "react-i18next";
import {
  installTestTransports,
  resetTestTransports,
} from "#test/support/transportHarness";
import { TooltipProvider } from "@/components/ui/tooltip";
import {
  BranchDiffListSection,
  HiddenTestFilesBar,
} from "@/features/workspace/changes/BranchDiffListSection";
import {
  CHANGES_PREFS_STORAGE_KEY,
  filterChangeEntries,
  isTestChangePath,
  useWorkspaceChangesPrefsStore,
} from "@/features/workspace/changes/changesFilter";
import { GitChangeList } from "@/features/workspace/changes/GitChangeList";
import { GitDiffViewerPane } from "@/features/workspace/changes/GitDiffViewerPane";
import {
  type GitBranchDiffState,
  useGitBranchDiff,
} from "@/features/workspace/changes/useGitBranchDiff";
import {
  ChangesAllTestsHiddenState,
  ChangesBranchDiffEmptyState,
  ChangesBranchDiffUnavailableState,
} from "@/features/workspace/changes/WorkspaceChangesEmptyStates";
import {
  WorkspaceChangesToolbar,
  type WorkspaceChangesToolbarProps,
} from "@/features/workspace/changes/WorkspaceChangesToolbar";
import i18n from "@/i18n";
import { createExecutionRootTarget } from "@/lib/executionRoot";
import { useDiffCommentStore } from "@/state";

describe("Workspace Changes test-file filter rules", () => {
  test("matches every specified test-file pattern and rejects non-test lookalikes", () => {
    const matched = [
      // *.test.*
      "src/app.test.ts",
      "src/components/Button.test.tsx",
      "packages/core/parser.integration.test.js",
      "foo.test.snap",
      // *.spec.*
      "src/router.spec.ts",
      "e2e/login.e2e.spec.mjs",
      // *_test.*
      "pkg/handler_test.go",
      "core/git_test.rs",
      "scripts/helper_test.py",
      // tests.rs
      "tests.rs",
      "core/runtime/src/git/tests.rs",
      "core\\runtime\\src\\git\\tests.rs",
      // **/__tests__/**
      "__tests__/smoke.ts",
      "src/features/__tests__/fixture.ts",
      "src\\features\\__tests__\\Button.tsx",
      // **/test/**
      "test/setup.ts",
      "apps/desktop/test/support/fakeTauriBridge.ts",
      "apps/desktop/test/fixtures/sample.json",
      // **/tests/**
      "tests/smoke.rs",
      "core/runtime/tests/integration/workspace_git_acceptance.rs",
      // Case insensitivity
      "src/App.Test.TSX",
      "src/Tests/helper.rs",
    ];

    for (const path of matched) {
      expect(isTestChangePath(path)).toBe(true);
    }

    const notMatched = [
      "src/app.ts",
      "src/test.ts",
      "src/testing.ts",
      "src/spec.ts",
      "src/specification.ts",
      "src/contest/app.ts",
      "src/attestation/verify.ts",
      "src/latest_release.ts",
      "src/tests_helper.rs",
      "src/my_tests.rs",
      "src/foo.test",
      "src/foo.spec",
      "README.md",
      "",
    ];

    for (const path of notMatched) {
      expect(isTestChangePath(path)).toBe(false);
    }
  });

  test("filters entries cleanly and reports exact hidden test file count", () => {
    const entries = [
      { path: "src/app.ts" },
      { path: "src/app.test.ts" },
      { path: "core/runtime/src/git/diff.rs" },
      { path: "core/runtime/src/git/tests.rs" },
      { path: "apps/desktop/test/support/fake.ts" },
    ];

    const unfiltered = filterChangeEntries(entries, false);
    expect(unfiltered.visible).toEqual(entries);
    expect(unfiltered.hiddenCount).toBe(0);

    const filtered = filterChangeEntries(entries, true);
    expect(filtered.visible).toEqual([
      { path: "src/app.ts" },
      { path: "core/runtime/src/git/diff.rs" },
    ]);
    expect(filtered.hiddenCount).toBe(3);
  });
});

function createMemoryStorage(): Storage {
  const map = new Map<string, string>();
  return {
    get length() {
      return map.size;
    },
    clear() {
      map.clear();
    },
    getItem(key: string) {
      return map.get(key) ?? null;
    },
    key(index: number) {
      return [...map.keys()][index] ?? null;
    },
    removeItem(key: string) {
      map.delete(key);
    },
    setItem(key: string, value: string) {
      map.set(key, value);
    },
  };
}

describe("Workspace Changes persisted preferences", () => {
  beforeEach(() => {
    useWorkspaceChangesPrefsStore.getState().reset();
  });

  afterEach(() => {
    useWorkspaceChangesPrefsStore.getState().reset();
  });

  test("persists hideTestFiles across store rehydration and recovers from corrupt storage", async () => {
    const prevStorage = Object.getOwnPropertyDescriptor(
      globalThis,
      "localStorage",
    );
    const memoryStorage = createMemoryStorage();
    Object.defineProperty(globalThis, "localStorage", {
      value: memoryStorage,
      configurable: true,
      writable: true,
    });
    try {
      expect(useWorkspaceChangesPrefsStore.getState().hideTestFiles).toBe(
        false,
      );

      useWorkspaceChangesPrefsStore.getState().toggleHideTestFiles();
      expect(useWorkspaceChangesPrefsStore.getState().hideTestFiles).toBe(true);
      const persistedRaw = memoryStorage.getItem(CHANGES_PREFS_STORAGE_KEY);
      expect(persistedRaw).toBeTruthy();

      // Simulate app restart: reset memory, restore prior persisted blob, and rehydrate.
      useWorkspaceChangesPrefsStore.getState().reset();
      expect(useWorkspaceChangesPrefsStore.getState().hideTestFiles).toBe(
        false,
      );
      memoryStorage.setItem(CHANGES_PREFS_STORAGE_KEY, persistedRaw ?? "");
      await useWorkspaceChangesPrefsStore.persist.rehydrate();
      expect(useWorkspaceChangesPrefsStore.getState().hideTestFiles).toBe(true);

      // Corrupt storage payload must safely fall back to current default without throwing.
      useWorkspaceChangesPrefsStore.getState().reset();
      memoryStorage.setItem(
        CHANGES_PREFS_STORAGE_KEY,
        JSON.stringify({
          state: { hideTestFiles: "not-a-boolean" },
          version: 0,
        }),
      );
      await useWorkspaceChangesPrefsStore.persist.rehydrate();
      expect(useWorkspaceChangesPrefsStore.getState().hideTestFiles).toBe(
        false,
      );
    } finally {
      if (prevStorage) {
        Object.defineProperty(globalThis, "localStorage", prevStorage);
      } else {
        Reflect.deleteProperty(globalThis, "localStorage");
      }
    }
  });
});

const SAMPLE_ENTRY: GitChangeEntry = {
  path: "src/feature.ts",
  workspaceRelativePath: "src/feature.ts",
  originalPath: null,
  kind: "modified",
  additions: 5,
  deletions: 2,
  isBinary: false,
  staged: false,
  conflicted: false,
  untracked: false,
};

const SAMPLE_DIFF: GitDiffResult = {
  path: "src/feature.ts",
  scope: "staged",
  patch: [
    "diff --git a/src/feature.ts b/src/feature.ts",
    "--- a/src/feature.ts",
    "+++ b/src/feature.ts",
    "@@ -1,2 +1,2 @@",
    "-export const version = 1;",
    "+export const version = 2;",
  ].join("\n"),
  oldContent: "export const version = 1;\n",
  newContent: "export const version = 2;\n",
  isBinary: false,
  truncated: false,
  byteLength: 120,
  limitBytes: 8 * 1024 * 1024,
};

describe("GitDiffViewerPane readOnly vs allowLineComments decoupling", () => {
  beforeEach(() => {
    useDiffCommentStore.getState().reset();
  });

  afterEach(() => {
    useDiffCommentStore.getState().reset();
  });

  test("enables DiffReviewBar while hiding stage controls when readOnly and allowLineComments are both true", () => {
    const rootKey = "ws-branch::main";
    useDiffCommentStore.getState().addComment(rootKey, {
      filePath: "src/feature.ts",
      side: "additions",
      startLine: 1,
      endLine: 1,
      codeExcerpt: "export const version = 2;",
      body: "Confirm version bump",
    });

    const branchHtml = renderToStaticMarkup(
      createElement(
        I18nextProvider,
        { i18n },
        createElement(
          TooltipProvider,
          null,
          createElement(GitDiffViewerPane, {
            rootKey,
            entry: SAMPLE_ENTRY,
            scope: "staged",
            diff: SAMPLE_DIFF,
            loading: false,
            error: null,
            diffStyle: "unified",
            wrapLines: false,
            mutating: false,
            readOnly: true,
            allowLineComments: true,
            canSendDiffReviewNow: true,
            onSubmitDiffReview: () => {},
            onAddDiffReviewToDraft: () => {},
            onDiffStyleChange: () => {},
            onToggleWrapLines: () => {},
            onToggleStageEntry: () => {},
            onOpenExternal: () => {},
            onRevealInFileManager: () => {},
            onRetryDiff: () => {},
          }),
        ),
      ),
    );

    expect(branchHtml).not.toContain('data-testid="git-diff-stage-button"');
    expect(branchHtml).toContain('data-testid="diff-review-bar"');
    expect(branchHtml).toContain('data-testid="diff-review-add-to-draft"');
    expect(branchHtml).toContain('data-testid="diff-review-submit"');

    // Pure read-only History mode (`readOnly` without `allowLineComments`) hides BOTH stage and DiffReviewBar.
    const historyHtml = renderToStaticMarkup(
      createElement(
        I18nextProvider,
        { i18n },
        createElement(
          TooltipProvider,
          null,
          createElement(GitDiffViewerPane, {
            rootKey,
            entry: SAMPLE_ENTRY,
            scope: "staged",
            diff: SAMPLE_DIFF,
            loading: false,
            error: null,
            diffStyle: "unified",
            wrapLines: false,
            mutating: false,
            readOnly: true,
            canSendDiffReviewNow: true,
            onSubmitDiffReview: () => {},
            onAddDiffReviewToDraft: () => {},
            onDiffStyleChange: () => {},
            onToggleWrapLines: () => {},
            onToggleStageEntry: () => {},
            onOpenExternal: () => {},
            onRevealInFileManager: () => {},
            onRetryDiff: () => {},
          }),
        ),
      ),
    );

    expect(historyHtml).not.toContain('data-testid="git-diff-stage-button"');
    expect(historyHtml).not.toContain('data-testid="diff-review-bar"');
  });

  test("GitChangeList hides stage and discard actions when readOnly is true while preserving comment badge and row stats", () => {
    const writableHtml = renderToStaticMarkup(
      createElement(
        I18nextProvider,
        { i18n },
        createElement(
          TooltipProvider,
          null,
          createElement(GitChangeList, {
            scope: "unstaged",
            entries: [SAMPLE_ENTRY],
            selectedPath: SAMPLE_ENTRY.path,
            mutating: false,
            commentCountByPath: { [SAMPLE_ENTRY.path]: 1 },
            onSelectEntry: () => {},
            onToggleStageEntry: () => {},
            onDiscardEntry: () => {},
            onRevealInTree: () => {},
            onRevealInFileManager: () => {},
            onCopyRelativePath: () => {},
            onCopyAbsolutePath: () => {},
          }),
        ),
      ),
    );
    expect(writableHtml).toContain(
      `data-testid="git-change-row-${SAMPLE_ENTRY.path}"`,
    );
    expect(writableHtml).toContain(
      `data-testid="git-row-stage-action-${SAMPLE_ENTRY.path}"`,
    );
    expect(writableHtml).toContain(
      `data-testid="git-row-discard-action-${SAMPLE_ENTRY.path}"`,
    );

    const readOnlyHtml = renderToStaticMarkup(
      createElement(
        I18nextProvider,
        { i18n },
        createElement(
          TooltipProvider,
          null,
          createElement(GitChangeList, {
            scope: "staged",
            readOnly: true,
            entries: [SAMPLE_ENTRY],
            selectedPath: SAMPLE_ENTRY.path,
            mutating: false,
            commentCountByPath: { [SAMPLE_ENTRY.path]: 2 },
            onSelectEntry: () => {},
            onToggleStageEntry: () => {},
            onDiscardEntry: () => {},
            onRevealInTree: () => {},
            onRevealInFileManager: () => {},
            onCopyRelativePath: () => {},
            onCopyAbsolutePath: () => {},
          }),
        ),
      ),
    );

    expect(readOnlyHtml).toContain('data-testid="git-change-list"');
    expect(readOnlyHtml).toContain(
      `data-testid="git-change-row-${SAMPLE_ENTRY.path}"`,
    );
    expect(readOnlyHtml).toContain(
      `data-testid="git-change-comment-count-${SAMPLE_ENTRY.path}"`,
    );
    expect(readOnlyHtml).not.toContain(
      `data-testid="git-row-stage-action-${SAMPLE_ENTRY.path}"`,
    );
    expect(readOnlyHtml).not.toContain(
      `data-testid="git-row-discard-action-${SAMPLE_ENTRY.path}"`,
    );
  });
});

function makeToolbarProps(
  overrides: Partial<WorkspaceChangesToolbarProps> = {},
): WorkspaceChangesToolbarProps {
  return {
    activeSource: "unstaged",
    unstagedCount: 3,
    stagedCount: 1,
    branchDiffCount: 4,
    visibleCount: 2,
    totalChangeCount: 4,
    hideTestFiles: false,
    aheadCount: 1,
    currentBranch: "feat/branch-diff",
    upstreamBranch: "origin/feat/branch-diff",
    remotes: ["origin"],
    hasRemotes: true,
    detachedHead: false,
    branchPullRequest: null,
    mutating: false,
    refreshing: false,
    displayedMutationError: null,
    onSourceChange: () => {},
    onToggleHideTestFiles: () => {},
    onBatchStageAction: () => {},
    onOpenCommitDialog: () => {},
    onOpenPushDialog: () => {},
    onOpenCreatePullRequest: () => {},
    onManualRefresh: () => {},
    onDismissMutationError: () => {},
    ...overrides,
  };
}

describe("WorkspaceChangesToolbar compact 240px layout, filter toggle, and empty states", () => {
  afterEach(async () => {
    await i18n.changeLanguage("zh-CN");
  });

  test("renders compact AppSelect scope switcher and Hide test files toggle across working-tree, branch_vs_base, and history", async () => {
    await i18n.changeLanguage("en-US");
    const renderToolbar = (overrides: Partial<WorkspaceChangesToolbarProps>) =>
      renderToStaticMarkup(
        createElement(
          I18nextProvider,
          { i18n },
          createElement(
            TooltipProvider,
            null,
            createElement(WorkspaceChangesToolbar, makeToolbarProps(overrides)),
          ),
        ),
      );

    // 1. Working-tree mode shows AppSelect, Hide test files toggle (unpressed), and batch Stage action.
    const unstagedHtml = renderToolbar({
      activeSource: "unstaged",
      hideTestFiles: false,
    });
    expect(unstagedHtml).toContain('data-testid="workspace-changes-toolbar"');
    expect(unstagedHtml).toContain("flex-wrap");
    expect(unstagedHtml).toContain(
      'data-testid="workspace-changes-toolbar-actions"',
    );
    const actionsClusterTag = unstagedHtml.match(
      /<div[^>]*data-testid="workspace-changes-toolbar-actions"[^>]*>/,
    )?.[0];
    expect(actionsClusterTag).toBeDefined();
    expect(actionsClusterTag).toContain("min-w-0");
    expect(actionsClusterTag).toContain("max-w-full");
    expect(actionsClusterTag).toContain("flex-wrap");
    expect(actionsClusterTag).toContain("justify-end");
    expect(actionsClusterTag).not.toContain("shrink-0");
    expect(actionsClusterTag).not.toContain("flex-nowrap");
    expect(unstagedHtml).toContain('data-testid="git-source-select"');
    expect(unstagedHtml).toContain("Unstaged");
    expect(unstagedHtml).toContain(
      'data-testid="git-changes-hide-tests-toggle"',
    );
    expect(unstagedHtml).toContain('aria-pressed="false"');
    expect(unstagedHtml).toContain('data-testid="git-batch-stage-action"');

    // 2. Branch vs Base mode hides batch Stage action, keeps Hide test files toggle (pressed), and shows Branch vs Base.
    const branchHtml = renderToolbar({
      activeSource: "branch_vs_base",
      hideTestFiles: true,
    });
    expect(branchHtml).toContain('data-testid="git-source-select"');
    expect(branchHtml).toContain("Branch vs Base");
    expect(branchHtml).toContain('data-testid="git-changes-hide-tests-toggle"');
    expect(branchHtml).toContain('aria-pressed="true"');
    expect(branchHtml).not.toContain('data-testid="git-batch-stage-action"');

    // 3. History mode hides both batch Stage and Hide test files toggle.
    const historyHtml = renderToolbar({ activeSource: "history" });
    expect(historyHtml).toContain("History");
    expect(historyHtml).not.toContain(
      'data-testid="git-changes-hide-tests-toggle"',
    );
    expect(historyHtml).not.toContain('data-testid="git-batch-stage-action"');

    // 4. zh-CN localized label for Branch vs Base renders cleanly.
    await i18n.changeLanguage("zh-CN");
    const zhBranchHtml = renderToolbar({ activeSource: "branch_vs_base" });
    expect(zhBranchHtml).toContain("分支对比基准");
  });

  test("renders hidden test files bar, all-tests-hidden state, and branch diff empty/unavailable states in both locales", async () => {
    for (const locale of ["zh-CN", "en-US"] as const) {
      await i18n.changeLanguage(locale);
      const wrap = (node: ReturnType<typeof createElement>) =>
        renderToStaticMarkup(createElement(I18nextProvider, { i18n }, node));

      const hiddenBar = wrap(
        createElement(HiddenTestFilesBar, {
          hiddenCount: 3,
          onShowTestFiles: () => {},
        }),
      );
      expect(hiddenBar).toContain('data-testid="git-changes-hidden-tests-bar"');
      expect(hiddenBar).toContain(
        'data-testid="git-changes-show-tests-button"',
      );
      expect(hiddenBar).toContain("3");

      const allHidden = wrap(
        createElement(ChangesAllTestsHiddenState, {
          hiddenCount: 5,
          onShowTestFiles: () => {},
        }),
      );
      expect(allHidden).toContain(
        'data-testid="workspace-changes-all-tests-hidden"',
      );
      expect(allHidden).toContain(
        'data-testid="git-changes-show-tests-button"',
      );
      expect(allHidden).toContain("5");

      for (const reason of [
        "no_commits",
        "detached_head",
        "no_base_ref",
        "no_merge_base",
      ] as const) {
        const unavailable = wrap(
          createElement(ChangesBranchDiffUnavailableState, { reason }),
        );
        expect(unavailable).toContain(
          `data-testid="workspace-branch-diff-unavailable-${reason}"`,
        );
      }

      const emptyBranch = wrap(
        createElement(ChangesBranchDiffEmptyState, {
          currentBranch: "feat/demo",
          baseRef: "main",
        }),
      );
      expect(emptyBranch).toContain(
        'data-testid="workspace-branch-diff-empty"',
      );
      expect(emptyBranch).toContain("feat/demo");
      expect(emptyBranch).toContain("main");
    }
  });

  test("renders branch_vs_base viewer header baseRef and empty-selection copy cleanly", async () => {
    await i18n.changeLanguage("en-US");
    const emptySelectionHtml = renderToStaticMarkup(
      createElement(
        I18nextProvider,
        { i18n },
        createElement(
          TooltipProvider,
          null,
          createElement(GitDiffViewerPane, {
            rootKey: "ws-1::main",
            entry: null,
            scope: "branch_vs_base",
            diff: null,
            loading: false,
            error: null,
            diffStyle: "unified",
            wrapLines: false,
            mutating: false,
            readOnly: true,
            allowLineComments: true,
            baseRef: "main",
            onDiffStyleChange: () => {},
            onToggleWrapLines: () => {},
            onToggleStageEntry: () => {},
            onOpenExternal: () => {},
            onRevealInFileManager: () => {},
            onRetryDiff: () => {},
          }),
        ),
      ),
    );
    expect(emptySelectionHtml).toContain("cumulative diff");
    expect(emptySelectionHtml).not.toContain("Expand any commit");

    const activeHeaderHtml = renderToStaticMarkup(
      createElement(
        I18nextProvider,
        { i18n },
        createElement(
          TooltipProvider,
          null,
          createElement(GitDiffViewerPane, {
            rootKey: "ws-1::main",
            entry: SAMPLE_ENTRY,
            scope: "branch_vs_base",
            diff: { ...SAMPLE_DIFF, scope: "branch_vs_base" },
            loading: false,
            error: null,
            diffStyle: "unified",
            wrapLines: false,
            mutating: false,
            readOnly: true,
            allowLineComments: true,
            baseRef: "origin/main",
            onDiffStyleChange: () => {},
            onToggleWrapLines: () => {},
            onToggleStageEntry: () => {},
            onOpenExternal: () => {},
            onRevealInFileManager: () => {},
            onRetryDiff: () => {},
          }),
        ),
      ),
    );
    expect(activeHeaderHtml).toContain('data-testid="git-diff-base-ref"');
    expect(activeHeaderHtml).toContain("origin/main");
    expect(activeHeaderHtml).not.toContain(
      'data-testid="git-diff-stage-button"',
    );
  });
});

// Runs an async callback inside a minimal DOM + React 19 `act` host for hook tests.
async function withBranchDiffHookHost(
  run: (root: Root) => Promise<void>,
): Promise<void> {
  const ownerDocument = {
    nodeType: 9,
    defaultView: null,
    documentElement: {
      classList: {
        contains: () => false,
      },
    },
    addEventListener() {},
    removeEventListener() {},
  };
  const container = {
    nodeType: 1,
    tagName: "DIV",
    nodeName: "DIV",
    ownerDocument,
    childNodes: [],
    firstChild: null,
    lastChild: null,
    textContent: "",
    appendChild() {},
    removeChild() {},
    insertBefore() {},
    addEventListener() {},
    removeEventListener() {},
  } as unknown as HTMLElement;

  const originalActEnv = (globalThis as Record<string, unknown>)
    .IS_REACT_ACT_ENVIRONMENT;
  const originalWindow = globalThis.window;
  const originalDocument = globalThis.document;
  let reactRoot: Root | null = null;
  try {
    (globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;
    Object.defineProperty(globalThis, "document", {
      value: ownerDocument,
      configurable: true,
      writable: true,
    });
    Object.defineProperty(globalThis, "window", {
      value: {
        event: undefined,
        HTMLIFrameElement: class {},
        addEventListener() {},
        removeEventListener() {},
        document: ownerDocument,
      },
      configurable: true,
      writable: true,
    });
    reactRoot = createRoot(container);
    await run(reactRoot);
  } finally {
    try {
      if (reactRoot) {
        await act(async () => {
          reactRoot?.unmount();
        });
      }
    } finally {
      if (originalWindow === undefined) {
        Reflect.deleteProperty(globalThis, "window");
      } else {
        Object.defineProperty(globalThis, "window", {
          value: originalWindow,
          configurable: true,
          writable: true,
        });
      }
      if (originalDocument === undefined) {
        Reflect.deleteProperty(globalThis, "document");
      } else {
        Object.defineProperty(globalThis, "document", {
          value: originalDocument,
          configurable: true,
          writable: true,
        });
      }
      (globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT =
        originalActEnv;
    }
  }
}

describe("useGitBranchDiff behavioral matrix", () => {
  afterEach(() => {
    resetTestTransports();
  });

  test("loads branch_vs_base files, filters test files with selection reconciliation, and ignores stale late responses", async () => {
    let resolveSlow!: (diff: GitDiffResult) => void;
    let diffCalls = 0;

    const files: GitChangeEntry[] = [
      {
        ...SAMPLE_ENTRY,
        path: "src/app.test.ts",
        workspaceRelativePath: "src/app.test.ts",
      },
      {
        ...SAMPLE_ENTRY,
        path: "src/core.ts",
        workspaceRelativePath: "src/core.ts",
      },
      {
        ...SAMPLE_ENTRY,
        path: "src/extra.ts",
        workspaceRelativePath: "src/extra.ts",
      },
    ];

    installTestTransports({
      agent: {
        getGitBranchDiffFiles: async () => ({
          available: true,
          reason: null,
          currentBranch: "feat/review",
          baseRef: "main",
          mergeBaseOid: "1111111111111111111111111111111111111111",
          headOid: "2222222222222222222222222222222222222222",
          commitCount: 2,
          totalAdditions: 15,
          totalDeletions: 6,
          files,
        }),
        getGitDiff: async ({ path, scope }) => {
          expect(scope).toBe("branch_vs_base");
          diffCalls += 1;
          if (path === "src/extra.ts" && diffCalls === 3) {
            return new Promise<GitDiffResult>((resolve) => {
              resolveSlow = resolve;
            });
          }
          return {
            ...SAMPLE_DIFF,
            path,
            scope: "branch_vs_base",
            patch: `diff --git a/${path} b/${path}\n@@ -1 +1 @@\n-old\n+${path}\n`,
          };
        },
      },
    });

    const root = createExecutionRootTarget({
      workspaceId: "ws-branch",
      workspacePath: "/repo/branch",
    });
    const latest: { current: GitBranchDiffState | null } = { current: null };
    const onState = (state: GitBranchDiffState) => {
      latest.current = state;
    };

    await withBranchDiffHookHost(async (reactRoot) => {
      // 1. Load with hideTestFiles = false -> selects first entry (`src/app.test.ts`).
      await act(async () => {
        reactRoot.render(
          createElement(BranchDiffHarness, {
            root,
            active: true,
            hideTestFiles: false,
            branchSignature: "feat/review:222:msg:main:2:0",
            onState,
          }),
        );
      });
      expect(latest.current?.selectedPath).toBe("src/app.test.ts");
      expect(latest.current?.activeDiff?.path).toBe("src/app.test.ts");

      // 2. Toggle hideTestFiles = true -> reconciles selection away from hidden test file onto `src/core.ts`.
      await act(async () => {
        reactRoot.render(
          createElement(BranchDiffHarness, {
            root,
            active: true,
            hideTestFiles: true,
            branchSignature: "feat/review:222:msg:main:2:0",
            onState,
          }),
        );
      });
      expect(latest.current?.selectedPath).toBe("src/core.ts");
      expect(latest.current?.activeDiff?.path).toBe("src/core.ts");
      expect(latest.current?.hiddenTestCount).toBe(1);

      // 3. Stale late diff response for `src/extra.ts` is discarded when user switches back to `src/core.ts`.
      const coreEntry = files[1];
      const extraEntry = files[2];
      if (!coreEntry || !extraEntry) {
        throw new Error("Expected core and extra branch-diff entries");
      }
      await act(async () => {
        latest.current?.selectFile(extraEntry);
        await new Promise<void>((resolve) => setTimeout(resolve, 0));
      });
      await act(async () => {
        latest.current?.selectFile(coreEntry);
        await new Promise<void>((resolve) => setTimeout(resolve, 0));
      });
      await act(async () => {
        resolveSlow({
          ...SAMPLE_DIFF,
          path: "src/extra.ts",
          scope: "branch_vs_base",
        });
        await new Promise<void>((resolve) => setTimeout(resolve, 0));
      });
      expect(latest.current?.selectedPath).toBe("src/core.ts");
      expect(latest.current?.activeDiff?.path).toBe("src/core.ts");

      // 4. BranchDiffListSection renders summary bar + hidden test bar cleanly.
      const snapshot = latest.current;
      if (!snapshot) throw new Error("Expected branchDiff snapshot");
      const sectionHtml = renderToStaticMarkup(
        createElement(
          I18nextProvider,
          { i18n },
          createElement(
            TooltipProvider,
            null,
            createElement(BranchDiffListSection, {
              branchDiff: snapshot,
              fallbackCurrentBranch: "feat/review",
              commentCountByPath: { "src/core.ts": 1 },
              onShowTestFiles: () => {},
              onToggleStageEntry: () => {},
              onRevealInTree: () => {},
              onRevealInFileManager: () => {},
              onCopyRelativePath: () => {},
              onCopyAbsolutePath: () => {},
            }),
          ),
        ),
      );
      expect(sectionHtml).toContain(
        'data-testid="git-branch-diff-summary-bar"',
      );
      expect(sectionHtml).toContain(
        'data-testid="git-changes-hidden-tests-bar"',
      );
      expect(sectionHtml).toContain('data-testid="git-change-row-src/core.ts"');
      expect(sectionHtml).not.toContain(
        'data-testid="git-row-stage-action-src/core.ts"',
      );
    });
  });

  test("skips diff fetches when branch diff is unavailable (detached HEAD)", async () => {
    let diffCalls = 0;
    installTestTransports({
      agent: {
        getGitBranchDiffFiles: async () => ({
          available: false,
          reason: "detached_head",
          currentBranch: null,
          baseRef: null,
          mergeBaseOid: null,
          headOid: null,
          commitCount: 0,
          totalAdditions: 0,
          totalDeletions: 0,
          files: [],
        }),
        getGitDiff: async () => {
          diffCalls += 1;
          return SAMPLE_DIFF;
        },
      },
    });

    const latest: { current: GitBranchDiffState | null } = { current: null };
    await withBranchDiffHookHost(async (reactRoot) => {
      await act(async () => {
        reactRoot.render(
          createElement(BranchDiffHarness, {
            root: createExecutionRootTarget({
              workspaceId: "ws-detached",
              workspacePath: "/repo/detached",
            }),
            active: true,
            branchSignature: "detached:000",
            onState: (state) => {
              latest.current = state;
            },
          }),
        );
      });
    });

    expect(latest.current?.result?.reason).toBe("detached_head");
    expect(latest.current?.selectedPath).toBeNull();
    expect(latest.current?.activeDiff).toBeNull();
    expect(diffCalls).toBe(0);
  });

  test("useGitBranchDiff resets stale file counts when switching workspaces or branches while inactive", async () => {
    const rootA = createExecutionRootTarget({
      workspaceId: "ws-a",
      workspacePath: "/repo/a",
    });
    const rootB = createExecutionRootTarget({
      workspaceId: "ws-b",
      workspacePath: "/repo/b",
    });
    const filesA: GitChangeEntry[] = [
      {
        ...SAMPLE_ENTRY,
        path: "src/a1.ts",
        workspaceRelativePath: "src/a1.ts",
      },
      {
        ...SAMPLE_ENTRY,
        path: "src/a2.ts",
        workspaceRelativePath: "src/a2.ts",
      },
      {
        ...SAMPLE_ENTRY,
        path: "src/a3.ts",
        workspaceRelativePath: "src/a3.ts",
      },
    ];
    const filesB: GitChangeEntry[] = [
      {
        ...SAMPLE_ENTRY,
        path: "src/b1.ts",
        workspaceRelativePath: "src/b1.ts",
      },
      {
        ...SAMPLE_ENTRY,
        path: "src/b2.ts",
        workspaceRelativePath: "src/b2.ts",
      },
    ];

    installTestTransports({
      agent: {
        getGitBranchDiffFiles: async (workspaceId) => ({
          available: true,
          reason: null,
          currentBranch: workspaceId === "ws-a" ? "feat/a" : "feat/b",
          baseRef: "main",
          mergeBaseOid: "1111111111111111111111111111111111111111",
          headOid: "2222222222222222222222222222222222222222",
          commitCount: 1,
          totalAdditions: 5,
          totalDeletions: 1,
          files: workspaceId === "ws-a" ? filesA : filesB,
        }),
        getGitDiff: async ({ path }) => ({
          ...SAMPLE_DIFF,
          path,
          scope: "branch_vs_base",
        }),
      },
    });

    const latest: { current: GitBranchDiffState | null } = { current: null };
    const onState = (state: GitBranchDiffState) => {
      latest.current = state;
    };

    await withBranchDiffHookHost(async (reactRoot) => {
      // 1. Activate Branch vs Base on rootA -> loads 3 files.
      await act(async () => {
        reactRoot.render(
          createElement(BranchDiffHarness, {
            root: rootA,
            active: true,
            branchSignature: "feat/a:111:msg:main:1:0",
            onState,
          }),
        );
      });
      expect(latest.current?.root?.rootKey).toBe(rootA.rootKey);
      expect(latest.current?.files).toHaveLength(3);

      // 2. Deactivate on same root & branch -> keeps cached count cleanly.
      await act(async () => {
        reactRoot.render(
          createElement(BranchDiffHarness, {
            root: rootA,
            active: false,
            branchSignature: "feat/a:111:msg:main:1:0",
            onState,
          }),
        );
      });
      expect(latest.current?.files).toHaveLength(3);

      // 3. Switch to rootB while STILL inactive -> resets immediately (no leaked count from rootA).
      await act(async () => {
        reactRoot.render(
          createElement(BranchDiffHarness, {
            root: rootB,
            active: false,
            branchSignature: "feat/b:222:msg:main:1:0",
            onState,
          }),
        );
      });
      expect(latest.current?.root).toBeNull();
      expect(latest.current?.result).toBeNull();
      expect(latest.current?.files).toHaveLength(0);

      // 4. Activate on rootB -> loads 2 files; then switch branch while inactive -> resets immediately.
      await act(async () => {
        reactRoot.render(
          createElement(BranchDiffHarness, {
            root: rootB,
            active: true,
            branchSignature: "feat/b:222:msg:main:1:0",
            onState,
          }),
        );
      });
      expect(latest.current?.root?.rootKey).toBe(rootB.rootKey);
      expect(latest.current?.files).toHaveLength(2);

      await act(async () => {
        reactRoot.render(
          createElement(BranchDiffHarness, {
            root: rootB,
            active: false,
            branchSignature: "main:333:msg:main:0:0",
            onState,
          }),
        );
      });
      expect(latest.current?.root).toBeNull();
      expect(latest.current?.result).toBeNull();
      expect(latest.current?.files).toHaveLength(0);
    });
  });
});

function BranchDiffHarness(props: {
  root: ReturnType<typeof createExecutionRootTarget> | null;
  active: boolean;
  hideTestFiles?: boolean;
  refreshNonce?: number;
  branchSignature: string;
  onState: (state: GitBranchDiffState) => void;
}) {
  const state = useGitBranchDiff(
    props.root,
    props.active,
    props.hideTestFiles ?? false,
    props.refreshNonce ?? 0,
    props.branchSignature,
  );
  props.onState(state);
  return null;
}
