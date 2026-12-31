/**
 * Component SSR & batch-submission tests for inline diff line comments:
 * verifies inline editor/card/review-bar rendering, GitChangeList comment badge,
 * active-thread submit (success clears / failure preserves / read-only blocks), and
 * Home-view queueing into `homeQuoteScope(workspaceId)`.
 */
import { beforeEach, describe, expect, test } from "bun:test";
import type { GitChangeEntry, Thread } from "@pamu/contracts";
import type { TFunction } from "i18next";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import {
  CodeView,
  DiffLineCommentCard,
  DiffLineCommentEditor,
  DiffLineCommentTrigger,
  DiffReviewBar,
} from "@/components/code-view";
import { restoreDiffCommentFocus } from "@/components/code-view/useDiffLineComments";
import { TooltipProvider } from "@/components/ui/tooltip";
import { submitDiffReviewComments } from "@/features/shell/useDiffReviewSubmission";
import type { SubmitComposerTurnParams } from "@/features/threads/submission/turnSubmission";
import { GitChangeList } from "@/features/workspace/changes/GitChangeList";
import { GitDiffViewerHeader } from "@/features/workspace/changes/GitDiffViewerHeader";
import {
  buildCheckpointDiffCommentScopeKey,
  type DiffLineComment,
} from "@/lib/diff-comments";
import type { ExecutionRootContext } from "@/lib/executionRoot";
import {
  homeQuoteScope,
  useDiffCommentStore,
  useNavigationStore,
  useSelectionQuoteStore,
} from "@/state";

const ROOT: ExecutionRootContext = {
  workspaceId: "ws-1",
  workspaceName: "pamu",
  workspacePath: "/tmp/pamu",
  worktreePath: null,
  executionPath: "/tmp/pamu",
  rootKey: "ws-1::root",
  executionRootKey: "ws-1::root",
  isWorktree: false,
  workspaceAvailable: true,
  available: true,
  isGitRepo: true,
  gitBranch: "main",
};

const ACTIVE_THREAD: Thread = {
  id: "thread-1",
  workspaceId: "ws-1",
  workspace: "/tmp/pamu",
  worktreePath: null,
  worktreeBranch: null,
  executionRootAvailable: true,
  provider: {
    provider: "codex",
    executablePath: null,
    serverUrl: null,
  },
  instanceId: "inst-1",
  instanceDisplayName: "Codex",
  instanceAccentColor: null,
  instanceDeleted: false,
  title: "Review PR",
  isTitleLocked: false,
  nativeSessionId: null,
  forkedFromThreadId: null,
  forkedFromTurnId: null,
  forkedFromTurnOrdinal: null,
  importSourceProviderId: null,
  isImportHistoryTruncated: false,
  importedAt: null,
  contextUsage: null,
  isContextUsagePending: false,
  permissionMode: "auto_edit",
  modelId: "gpt-5",
  reasoningEffort: "medium",
  pinnedAt: null,
  archivedAt: null,
  createdAt: 1,
  updatedAt: 1,
};

const mockT = ((key: string, opts?: Record<string, unknown>) =>
  opts?.count !== undefined
    ? `${key}:${opts.count}`
    : key) as unknown as TFunction;

describe("diffLineComments widgets and batch submission", () => {
  beforeEach(() => {
    useDiffCommentStore.getState().reset();
    useSelectionQuoteStore.getState().reset();
  });

  test("renders inline comment editor, active/outdated cards, and sticky review bar", () => {
    const editorHtml = renderToStaticMarkup(
      createElement(DiffLineCommentEditor, {
        filePath: "src/app.ts",
        range: { side: "additions", startLine: 10, endLine: 14 },
        onSave: () => true,
        onCancel: () => {},
      }),
    );
    expect(editorHtml).toContain('data-testid="diff-comment-editor"');
    expect(editorHtml).toContain("+L10-L14");
    expect(editorHtml).toContain('data-testid="diff-comment-save"');
    expect(editorHtml).toContain('data-testid="diff-comment-cancel"');
    // Verify FormField programmatic label and description ARIA association on the textarea.
    const textareaIdMatch = editorHtml.match(
      /<textarea[^>]*data-testid="diff-comment-textarea"[^>]*id="([^"]+)"/,
    );
    const textareaDescribedByMatch = editorHtml.match(
      /<textarea[^>]*data-testid="diff-comment-textarea"[^>]*aria-describedby="([^"]+)"/,
    );
    expect(textareaIdMatch?.[1]).toBeTruthy();
    expect(textareaDescribedByMatch?.[1]).toBeTruthy();
    expect(editorHtml).toContain(`for="${textareaIdMatch?.[1]}"`);
    expect(editorHtml).toContain(`id="${textareaDescribedByMatch?.[1]}"`);

    const outdatedComment: DiffLineComment = {
      id: "c-outdated",
      rootKey: ROOT.rootKey,
      filePath: "src/app.ts",
      side: "deletions",
      startLine: 5,
      endLine: 5,
      codeExcerpt: "oldLine();",
      body: "Verify backward compatibility",
      outdated: true,
      createdAt: 1,
      updatedAt: 1,
    };
    const cardHtml = renderToStaticMarkup(
      createElement(DiffLineCommentCard, {
        comment: outdatedComment,
        onEdit: () => {},
        onDelete: () => {},
      }),
    );
    expect(cardHtml).toContain('data-testid="diff-comment-card-c-outdated"');
    expect(cardHtml).toContain("-L5");
    expect(cardHtml).toContain("Verify backward compatibility");
    expect(cardHtml).toContain('data-testid="diff-comment-edit-c-outdated"');
    expect(cardHtml).toContain('data-testid="diff-comment-delete-c-outdated"');

    const emptyBar = renderToStaticMarkup(
      createElement(
        TooltipProvider,
        null,
        createElement(DiffReviewBar, {
          totalCount: 0,
          fileCount: 0,
          onClear: () => {},
          onSubmit: () => {},
        }),
      ),
    );
    expect(emptyBar).toBe("");

    const activeBar = renderToStaticMarkup(
      createElement(
        TooltipProvider,
        null,
        createElement(DiffReviewBar, {
          totalCount: 3,
          fileCount: 2,
          outdatedCount: 1,
          onClear: () => {},
          onSubmit: () => {},
        }),
      ),
    );
    expect(activeBar).toContain('data-testid="diff-review-bar"');
    expect(activeBar).toContain('data-testid="diff-review-clear"');
    expect(activeBar).toContain('data-testid="diff-review-submit"');
    expect(activeBar).toContain('data-variant="outline"');
  });

  test("renders GitChangeList without crashing when commentCountByPath is provided", () => {
    const entries: GitChangeEntry[] = [
      {
        path: "src/app.ts",
        workspaceRelativePath: "src/app.ts",
        originalPath: null,
        kind: "modified",
        additions: 4,
        deletions: 1,
        isBinary: false,
        staged: false,
        conflicted: false,
        untracked: false,
      },
    ];
    const html = renderToStaticMarkup(
      createElement(GitChangeList, {
        scope: "unstaged",
        entries,
        selectedPath: "src/app.ts",
        mutating: false,
        commentCountByPath: { "src/app.ts": 2 },
        onSelectEntry: () => {},
        onToggleStageEntry: () => {},
        onRevealInTree: () => {},
        onRevealInFileManager: () => {},
        onCopyRelativePath: () => {},
        onCopyAbsolutePath: () => {},
      }),
    );
    expect(html).toContain('data-testid="git-change-list"');
  });

  test("submits batch comments to active thread and clears pending comments only on success", async () => {
    useDiffCommentStore.getState().addComment(ROOT.rootKey, {
      filePath: "src/a.ts",
      side: "additions",
      startLine: 10,
      endLine: 12,
      codeExcerpt: "const x = 1;",
      body: "Use let instead",
    });
    useDiffCommentStore.getState().addComment(ROOT.rootKey, {
      filePath: "src/b.ts",
      side: "deletions",
      startLine: 4,
      endLine: 4,
      codeExcerpt: "legacy();",
      body: "Keep fallback",
    });

    const captured: SubmitComposerTurnParams[] = [];
    const failed = await submitDiffReviewComments({
      executionRoot: ROOT,
      activeThread: ACTIVE_THREAD,
      t: mockT,
      submitTurn: async (params) => {
        captured.push(params);
        return { status: "failed", message: "network timeout" };
      },
    });
    expect(failed).toEqual({ status: "failed", message: "network timeout" });
    // Failure MUST preserve all pending comments.
    expect(
      useDiffCommentStore.getState().commentsByRoot[ROOT.rootKey],
    ).toHaveLength(2);
    expect(captured[0]?.explicitQuotes).toHaveLength(2);
    expect(captured[0]?.explicitQuotes?.[0]?.sourceKind).toBe("diff");

    const sent = await submitDiffReviewComments({
      executionRoot: ROOT,
      activeThread: ACTIVE_THREAD,
      t: mockT,
      submitTurn: async () => ({ status: "sent", threadId: ACTIVE_THREAD.id }),
    });
    expect(sent).toEqual({ status: "sent", count: 2 });
    // Success clears pending comments for that execution root.
    expect(
      useDiffCommentStore.getState().commentsByRoot[ROOT.rootKey] ?? [],
    ).toHaveLength(0);
  });

  test("blocks submission on read-only active threads and preserves pending comments", async () => {
    useDiffCommentStore.getState().addComment(ROOT.rootKey, {
      filePath: "src/a.ts",
      side: "additions",
      startLine: 3,
      endLine: 3,
      codeExcerpt: "return null;",
      body: "Handle error",
    });

    let called = false;
    const blocked = await submitDiffReviewComments({
      executionRoot: ROOT,
      activeThread: { ...ACTIVE_THREAD, archivedAt: 12345 },
      t: mockT,
      submitTurn: async () => {
        called = true;
        return { status: "sent", threadId: ACTIVE_THREAD.id };
      },
    });

    expect(called).toBe(false);
    expect(blocked).toEqual({ status: "blocked" });
    expect(
      useDiffCommentStore.getState().commentsByRoot[ROOT.rootKey],
    ).toHaveLength(1);
  });

  test("queues diff comments into homeQuoteScope and focuses Home composer when no thread is open", async () => {
    useDiffCommentStore.getState().addComment(ROOT.rootKey, {
      filePath: "src/a.ts",
      side: "additions",
      startLine: 8,
      endLine: 9,
      codeExcerpt: "const value = 42;",
      body: "Extract constant",
    });

    const prevFocusNonce = useNavigationStore.getState().homeComposerFocusNonce;
    const outcome = await submitDiffReviewComments({
      executionRoot: ROOT,
      activeThread: null,
      t: mockT,
    });

    expect(outcome).toEqual({ status: "queued", count: 1 });
    expect(
      useDiffCommentStore.getState().commentsByRoot[ROOT.rootKey] ?? [],
    ).toHaveLength(0);

    const homeQuotes =
      useSelectionQuoteStore.getState().quotesByScope[
        homeQuoteScope(ROOT.workspaceId)
      ] ?? [];
    expect(homeQuotes).toHaveLength(1);
    expect(homeQuotes[0]?.sourceKind).toBe("diff");
    expect(homeQuotes[0]?.path).toBe("src/a.ts");
    expect(homeQuotes[0]?.diffComment?.comment).toBe("Extract constant");
    expect(
      useNavigationStore.getState().homeComposerFocusNonce,
    ).toBeGreaterThan(prevFocusNonce);
  });

  test("renders DiffLineCommentTrigger in GitDiffViewerHeader only when lineCommentsEnabled is true", () => {
    const entry: GitChangeEntry = {
      path: "src/app.ts",
      workspaceRelativePath: "src/app.ts",
      originalPath: null,
      kind: "modified",
      additions: 4,
      deletions: 1,
      isBinary: false,
      staged: false,
      conflicted: false,
      untracked: false,
    };
    const triggerHtml = renderToStaticMarkup(
      createElement(
        TooltipProvider,
        null,
        createElement(DiffLineCommentTrigger, {
          onClick: () => {},
          testId: "custom-add-comment",
        }),
      ),
    );
    expect(triggerHtml).toContain('data-testid="custom-add-comment"');
    expect(triggerHtml).toContain('aria-label="');

    const headerEnabled = renderToStaticMarkup(
      createElement(
        TooltipProvider,
        null,
        createElement(GitDiffViewerHeader, {
          entry,
          scope: "unstaged",
          displayPath: "src/app.ts",
          highLineMode: false,
          showDiffLayoutControls: true,
          showWrapControl: true,
          canOpenWorkspaceFile: true,
          diffStyle: "unified",
          wrapLines: false,
          mutating: false,
          lineCommentsEnabled: true,
          onOpenLineCommentPicker: () => {},
          onDiffStyleChange: () => {},
          onToggleWrapLines: () => {},
          onToggleStageEntry: () => {},
          onOpenExternal: () => {},
        }),
      ),
    );
    expect(headerEnabled).toContain('data-testid="git-diff-add-comment"');

    const headerDisabled = renderToStaticMarkup(
      createElement(
        TooltipProvider,
        null,
        createElement(GitDiffViewerHeader, {
          entry,
          scope: "unstaged",
          displayPath: "src/app.ts",
          highLineMode: false,
          showDiffLayoutControls: true,
          showWrapControl: true,
          canOpenWorkspaceFile: true,
          diffStyle: "unified",
          wrapLines: false,
          mutating: false,
          lineCommentsEnabled: false,
          onOpenLineCommentPicker: () => {},
          onDiffStyleChange: () => {},
          onToggleWrapLines: () => {},
          onToggleStageEntry: () => {},
          onOpenExternal: () => {},
        }),
      ),
    );
    expect(headerDisabled).not.toContain('data-testid="git-diff-add-comment"');
  });

  test("renders visible focus-visible outline classes on CodeView surface", () => {
    const fileHtml = renderToStaticMarkup(
      createElement(CodeView, {
        type: "file",
        path: "src/app.ts",
        content: "export const ok = true;\n",
      }),
    );
    expect(fileHtml).toContain("focus-visible:outline-ring");
    expect(fileHtml).toContain("focus-visible:outline-2");
  });

  test("restores focus to connected invoking control or falls back to paneRef", () => {
    let invokerFocused = 0;
    let paneFocused = 0;
    const connectedInvoker = {
      isConnected: true,
      focus: () => {
        invokerFocused += 1;
      },
    } as unknown as HTMLElement;
    const pane = {
      isConnected: true,
      focus: () => {
        paneFocused += 1;
      },
    } as unknown as HTMLElement;

    const invokerRef: { current: HTMLElement | null } = {
      current: connectedInvoker,
    };
    const paneRef: { current: HTMLElement | null } = { current: pane };

    restoreDiffCommentFocus(invokerRef, paneRef);
    expect(invokerFocused).toBe(1);
    expect(paneFocused).toBe(0);
    expect(invokerRef.current).toBeNull();

    // Disconnected invoker falls back to paneRef.current.
    invokerRef.current = {
      isConnected: false,
      focus: () => {
        invokerFocused += 1;
      },
    } as unknown as HTMLElement;
    restoreDiffCommentFocus(invokerRef, paneRef);
    expect(invokerFocused).toBe(1);
    expect(paneFocused).toBe(1);
  });

  test("preserves comments added mid-flight during async submission", async () => {
    useDiffCommentStore.getState().addComment(ROOT.rootKey, {
      filePath: "src/a.ts",
      side: "additions",
      startLine: 1,
      endLine: 1,
      codeExcerpt: "const a = 1;",
      body: "Submitted comment",
    });

    const outcome = await submitDiffReviewComments({
      executionRoot: ROOT,
      activeThread: ACTIVE_THREAD,
      t: mockT,
      submitTurn: async () => {
        useDiffCommentStore.getState().addComment(ROOT.rootKey, {
          filePath: "src/b.ts",
          side: "additions",
          startLine: 2,
          endLine: 2,
          codeExcerpt: "const b = 2;",
          body: "Added while sending",
        });
        return { status: "sent", threadId: ACTIVE_THREAD.id };
      },
    });

    expect(outcome).toEqual({ status: "sent", count: 1 });
    const remaining =
      useDiffCommentStore.getState().commentsByRoot[ROOT.rootKey] ?? [];
    expect(remaining).toHaveLength(1);
    expect(remaining[0]?.body).toBe("Added while sending");
  });

  test("rejects Home composer queueing atomically when combined quotes exceed limit", async () => {
    const scopeId = homeQuoteScope(ROOT.workspaceId);
    for (let i = 0; i < 7; i += 1) {
      useSelectionQuoteStore.getState().appendQuote(scopeId, {
        id: `existing-${i}`,
        sourceKind: "assistant",
        text: `existing quote ${i}`,
      });
    }
    useDiffCommentStore.getState().addComment(ROOT.rootKey, {
      filePath: "src/a.ts",
      side: "additions",
      startLine: 1,
      endLine: 1,
      codeExcerpt: "const a = 1;",
      body: "Comment 1",
    });
    useDiffCommentStore.getState().addComment(ROOT.rootKey, {
      filePath: "src/b.ts",
      side: "additions",
      startLine: 2,
      endLine: 2,
      codeExcerpt: "const b = 2;",
      body: "Comment 2",
    });

    const outcome = await submitDiffReviewComments({
      executionRoot: ROOT,
      activeThread: null,
      t: mockT,
    });
    expect(outcome.status).toBe("failed");
    expect(
      useDiffCommentStore.getState().commentsByRoot[ROOT.rootKey] ?? [],
    ).toHaveLength(2);
    expect(
      useSelectionQuoteStore.getState().quotesByScope[scopeId] ?? [],
    ).toHaveLength(7);
  });

  test("isolates checkpoint diff comments from working-tree comments during reconcile and submit", async () => {
    const checkpointScope = buildCheckpointDiffCommentScopeKey(
      ROOT.rootKey,
      ACTIVE_THREAD.id,
      "turn-7",
    );
    expect(checkpointScope).not.toBe(ROOT.rootKey);

    useDiffCommentStore.getState().addComment(ROOT.rootKey, {
      filePath: "src/app.ts",
      side: "additions",
      startLine: 10,
      endLine: 10,
      codeExcerpt: "live();",
      body: "Working tree comment",
    });
    useDiffCommentStore.getState().addComment(checkpointScope, {
      filePath: "src/app.ts",
      side: "additions",
      startLine: 2,
      endLine: 2,
      codeExcerpt: "old();",
      body: "Checkpoint comment",
    });

    // Reconciling checkpoint catalog must NOT mark working-tree comments outdated.
    useDiffCommentStore
      .getState()
      .reconcileFileComments(checkpointScope, "src/app.ts", {
        additions: new Set([2]),
        deletions: new Set(),
      });
    const liveAfter =
      useDiffCommentStore.getState().commentsByRoot[ROOT.rootKey] ?? [];
    expect(liveAfter).toHaveLength(1);
    expect(liveAfter[0]?.outdated).toBe(false);

    // Submitting checkpoint scope clears only checkpoint comments.
    const outcome = await submitDiffReviewComments({
      executionRoot: ROOT,
      commentScopeKey: checkpointScope,
      activeThread: ACTIVE_THREAD,
      t: mockT,
      submitTurn: async (params) => {
        expect(params.explicitQuotes).toHaveLength(1);
        expect(params.explicitQuotes?.[0]?.diffComment?.comment).toBe(
          "Checkpoint comment",
        );
        return { status: "sent", threadId: ACTIVE_THREAD.id };
      },
    });
    expect(outcome).toEqual({ status: "sent", count: 1 });
    expect(
      useDiffCommentStore.getState().commentsByRoot[checkpointScope] ?? [],
    ).toHaveLength(0);
    expect(
      useDiffCommentStore.getState().commentsByRoot[ROOT.rootKey] ?? [],
    ).toHaveLength(1);
  });
});
