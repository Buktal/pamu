/**
 * Component SSR & batch-submission tests for inline diff line comments:
 * verifies inline editor/card/review-bar rendering, GitChangeList comment badge,
 * active-thread submit (success clears / failure preserves / read-only blocks), and
 * Home-view queueing into `homeQuoteScope(workspaceId)`.
 */
import { beforeEach, describe, expect, test } from "bun:test";
import type {
  GitChangeEntry,
  Thread,
  WorkspaceFilePreview,
} from "@pamu/contracts";
import type { TFunction } from "i18next";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { I18nextProvider } from "react-i18next";
import { create } from "zustand";
import {
  DiffLineCommentCard,
  DiffLineCommentEditor,
  DiffReviewBar,
} from "@/components/code-view";
import { TooltipProvider } from "@/components/ui/tooltip";
import {
  quoteLineSelectionToComposer,
  submitDiffReviewComments,
} from "@/features/shell/useDiffReviewSubmission";
import {
  formatQuoteOriginLabel,
  formatSelectionQuoteChipPreview,
} from "@/features/threads/selection-quotes/SelectionQuotesStrip";
import type { SubmitComposerTurnParams } from "@/features/threads/submission/turnSubmission";
import { GitChangeList } from "@/features/workspace/changes/GitChangeList";
import { WorkspaceChangesPane } from "@/features/workspace/changes/WorkspaceChangesPane";
import { createWorkspaceFilePreviewStore } from "@/features/workspace/file-preview/filePreviewStore";
import { WorkspaceFilePreviewPane } from "@/features/workspace/file-preview/WorkspaceFilePreviewPane";
import { workspaceGitStore } from "@/features/workspace/git";
import i18n from "@/i18n";
import {
  buildBranchDiffCommentScopeKey,
  buildCheckpointDiffCommentScopeKey,
  buildLineRangeSelectionQuote,
  type DiffLineComment,
} from "@/lib/diff-comments";
import type { ExecutionRootContext } from "@/lib/executionRoot";
import {
  followupEditQuoteScope,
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
    workspaceGitStore.setState(workspaceGitStore.getInitialState(), true);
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

  test("supports empty-body one-click Quote into active thread, edit slot, Home composer, and blocks read-only threads", () => {
    const quote = buildLineRangeSelectionQuote({
      filePath: "src/app.ts",
      side: "file",
      startLine: 10,
      endLine: 12,
      codeExcerpt: "const x = 1;\nconst y = 2;\nreturn x + y;",
    });

    // Read-only thread rejects quoting without creating comment or quote records.
    const blocked = quoteLineSelectionToComposer({
      executionRoot: ROOT,
      activeThread: { ...ACTIVE_THREAD, archivedAt: 999 },
      quote,
      t: mockT,
    });
    expect(blocked).toBe(false);
    expect(
      useSelectionQuoteStore.getState().quotesByScope[ACTIVE_THREAD.id] ?? [],
    ).toHaveLength(0);
    expect(useDiffCommentStore.getState().commentsByRoot).toEqual({});

    // Writable active thread appends directly to selection-quote strip with zero comment record.
    const ok = quoteLineSelectionToComposer({
      executionRoot: ROOT,
      activeThread: ACTIVE_THREAD,
      quote,
      t: mockT,
    });
    expect(ok).toBe(true);
    const threadQuotes =
      useSelectionQuoteStore.getState().quotesByScope[ACTIVE_THREAD.id] ?? [];
    expect(threadQuotes).toHaveLength(1);
    expect(threadQuotes[0]?.sourceKind).toBe("file");
    expect(threadQuotes[0]?.diffComment).toBeUndefined();
    expect(useDiffCommentStore.getState().commentsByRoot).toEqual({});

    // Follow-up edit mode routes the quote into the edit quote scope.
    useSelectionQuoteStore.getState().setQuoteEditMode(ACTIVE_THREAD.id, true);
    const editQuote = buildLineRangeSelectionQuote({
      filePath: "src/b.ts",
      side: "additions",
      startLine: 3,
      endLine: 3,
      codeExcerpt: "doWork();",
    });
    expect(
      quoteLineSelectionToComposer({
        executionRoot: ROOT,
        activeThread: ACTIVE_THREAD,
        quote: editQuote,
        t: mockT,
      }),
    ).toBe(true);
    expect(
      useSelectionQuoteStore.getState().quotesByScope[
        followupEditQuoteScope(ACTIVE_THREAD.id)
      ] ?? [],
    ).toHaveLength(1);

    // Home view queues directly into homeQuoteScope and focuses Home composer.
    const prevNonce = useNavigationStore.getState().homeComposerFocusNonce;
    expect(
      quoteLineSelectionToComposer({
        executionRoot: ROOT,
        activeThread: null,
        quote,
        t: mockT,
      }),
    ).toBe(true);
    expect(
      useSelectionQuoteStore.getState().quotesByScope[
        homeQuoteScope(ROOT.workspaceId)
      ] ?? [],
    ).toHaveLength(1);
    expect(
      useNavigationStore.getState().homeComposerFocusNonce,
    ).toBeGreaterThan(prevNonce);
  });

  test("adds pending comments to active thread draft composer without auto-submitting, and supports single-comment draft/send", async () => {
    useDiffCommentStore.getState().addComment(ROOT.rootKey, {
      filePath: "src/plain.ts",
      side: "file",
      startLine: 4,
      endLine: 6,
      codeExcerpt: "const ok = true;",
      body: "Verify null case",
    });
    useDiffCommentStore.getState().addComment(ROOT.rootKey, {
      filePath: "src/diff.ts",
      side: "additions",
      startLine: 8,
      endLine: 8,
      codeExcerpt: "nextStep();",
      body: "Add unit test",
    });

    let submitCalled = false;
    const drafted = await submitDiffReviewComments({
      executionRoot: ROOT,
      activeThread: ACTIVE_THREAD,
      mode: "draft",
      t: mockT,
      submitTurn: async () => {
        submitCalled = true;
        return { status: "sent", threadId: ACTIVE_THREAD.id };
      },
    });

    expect(submitCalled).toBe(false);
    expect(drafted).toEqual({ status: "queued", count: 2 });
    expect(
      useDiffCommentStore.getState().commentsByRoot[ROOT.rootKey] ?? [],
    ).toHaveLength(0);
    const activeQuotes =
      useSelectionQuoteStore.getState().quotesByScope[ACTIVE_THREAD.id] ?? [];
    expect(activeQuotes).toHaveLength(2);
    expect(activeQuotes[0]?.sourceKind).toBe("file");
    expect(activeQuotes[0]?.diffComment?.side).toBe("file");
    expect(activeQuotes[1]?.sourceKind).toBe("diff");

    // Direct single-comment draft/send preserves unrelated saved comments in store.
    useDiffCommentStore.getState().addComment(ROOT.rootKey, {
      filePath: "src/kept.ts",
      side: "file",
      startLine: 1,
      endLine: 1,
      codeExcerpt: "keepMe();",
      body: "Keep saved",
    });
    const transient: DiffLineComment = {
      id: "transient-1",
      rootKey: ROOT.rootKey,
      filePath: "src/inline.ts",
      side: "file",
      startLine: 20,
      endLine: 21,
      codeExcerpt: "run();",
      body: "Send just this one",
      outdated: false,
      createdAt: 1,
      updatedAt: 1,
    };

    const singleDraft = await submitDiffReviewComments({
      executionRoot: ROOT,
      activeThread: ACTIVE_THREAD,
      mode: "draft",
      comments: [transient],
      t: mockT,
    });
    expect(singleDraft).toEqual({ status: "queued", count: 1 });
    expect(
      useDiffCommentStore.getState().commentsByRoot[ROOT.rootKey] ?? [],
    ).toHaveLength(1);
    expect(
      useSelectionQuoteStore.getState().quotesByScope[ACTIVE_THREAD.id] ?? [],
    ).toHaveLength(3);

    const singleSent = await submitDiffReviewComments({
      executionRoot: ROOT,
      activeThread: ACTIVE_THREAD,
      mode: "send",
      comments: [transient],
      t: mockT,
      submitTurn: async (params) => {
        expect(params.explicitQuotes).toHaveLength(1);
        expect(params.explicitQuotes?.[0]?.diffComment?.comment).toBe(
          "Send just this one",
        );
        return { status: "sent", threadId: ACTIVE_THREAD.id };
      },
    });
    expect(singleSent).toEqual({ status: "sent", count: 1 });
    // Unrelated pending comment remains untouched.
    expect(
      useDiffCommentStore.getState().commentsByRoot[ROOT.rootKey] ?? [],
    ).toHaveLength(1);
  });

  test("renders three-state editor controls (empty Quote vs non-empty Add to draft & Send now), file-side badges, and dual-action review bar", () => {
    // 1. Plain file editor with empty body exposes one-click Quote button and neutral L10-L14 label.
    const emptyFileEditor = renderToStaticMarkup(
      createElement(DiffLineCommentEditor, {
        filePath: "src/plain.ts",
        range: { side: "file", startLine: 10, endLine: 14 },
        onSave: () => true,
        onCancel: () => {},
        onQuoteSelection: () => true,
        onAddToDraft: () => true,
        onSendNow: async () => true,
      }),
    );
    expect(emptyFileEditor).toContain("L10-L14");
    expect(emptyFileEditor).not.toContain("+L10-L14");
    expect(emptyFileEditor).toContain('data-testid="diff-comment-quote"');
    expect(emptyFileEditor).toContain('data-testid="diff-comment-save"');

    // 2. Non-empty editor exposes Add to draft and Send now alongside Save.
    const filledEditor = renderToStaticMarkup(
      createElement(DiffLineCommentEditor, {
        filePath: "src/plain.ts",
        range: { side: "file", startLine: 10, endLine: 14 },
        initialBody: "Extract helper function",
        onSave: () => true,
        onCancel: () => {},
        onQuoteSelection: () => true,
        onAddToDraft: () => true,
        onSendNow: async () => true,
      }),
    );
    expect(filledEditor).toContain('data-testid="diff-comment-add-to-draft"');
    expect(filledEditor).toContain('data-testid="diff-comment-send-now"');
    expect(filledEditor).toContain('data-testid="diff-comment-save"');

    // 3. Plain file saved comment card shows neutral L5-L8 label.
    const fileCard = renderToStaticMarkup(
      createElement(DiffLineCommentCard, {
        comment: {
          id: "fc-card",
          rootKey: ROOT.rootKey,
          filePath: "src/plain.ts",
          side: "file",
          startLine: 5,
          endLine: 8,
          codeExcerpt: "const a = 1;",
          body: "Check bounds",
          outdated: false,
          createdAt: 1,
          updatedAt: 1,
        },
        onEdit: () => {},
        onDelete: () => {},
      }),
    );
    expect(fileCard).toContain("L5-L8");
    expect(fileCard).not.toContain("+L5-L8");

    // 4. Review bar renders Add to draft + Send now when active thread can send, and only Add to draft on Home.
    const dualBar = renderToStaticMarkup(
      createElement(
        TooltipProvider,
        null,
        createElement(DiffReviewBar, {
          totalCount: 2,
          fileCount: 1,
          canSendNow: true,
          onClear: () => {},
          onAddToDraft: () => {},
          onSubmit: () => {},
        }),
      ),
    );
    expect(dualBar).toContain('data-testid="diff-review-add-to-draft"');
    expect(dualBar).toContain('data-testid="diff-review-submit"');

    const homeBar = renderToStaticMarkup(
      createElement(
        TooltipProvider,
        null,
        createElement(DiffReviewBar, {
          totalCount: 2,
          fileCount: 1,
          canSendNow: false,
          onClear: () => {},
          onAddToDraft: () => {},
          onSubmit: () => {},
        }),
      ),
    );
    expect(homeBar).toContain('data-testid="diff-review-add-to-draft"');
    expect(homeBar).not.toContain('data-testid="diff-review-submit"');

    // 5. SelectionQuotesStrip origin & preview format plain-file inline comments cleanly.
    expect(
      formatQuoteOriginLabel(
        mockT,
        "file",
        "src/plain.ts",
        undefined,
        undefined,
        {
          side: "file",
          startLine: 10,
          endLine: 14,
          comment: "Check bounds",
        },
      ),
    ).toBe("plain.ts · L10-L14");
    expect(
      formatSelectionQuoteChipPreview({
        sourceKind: "file",
        text: "src/plain.ts:L10-L14\nCheck bounds",
        diffComment: {
          side: "file",
          startLine: 10,
          endLine: 14,
          comment: "Check bounds",
        },
      }),
    ).toBe("Check bounds");
  });

  test("renders WorkspaceFilePreviewPane with unified DiffReviewBar when pending file comments exist", async () => {
    const codePreview: WorkspaceFilePreview = {
      kind: "text",
      relativePath: "src/app.ts",
      content: "export const value = 1;\nexport const next = 2;\n",
      byteLength: 47,
      lineCount: 2,
      truncated: false,
      limitBytes: 8_388_608,
      extension: "ts",
      contentSha256: "sha-app",
      modifiedUnixMs: 1_700_000_000_000,
      editable: true,
    };
    const store = createWorkspaceFilePreviewStore();
    store.setState({
      activeRootKey: ROOT.rootKey,
      byRoot: {
        [ROOT.rootKey]: {
          target: ROOT,
          activeTabPath: "src/app.ts",
          tabs: [
            {
              relativePath: "src/app.ts",
              viewMode: "source",
              wrapLines: false,
              lastUsed: 1,
              edit: null,
              status: {
                kind: "ready",
                preview: codePreview,
                payloadBytes: codePreview.byteLength,
              },
            },
          ],
        },
      },
    });
    const previewStore = create(() => store.getState());

    useDiffCommentStore.getState().addComment(ROOT.rootKey, {
      filePath: "src/app.ts",
      side: "file",
      startLine: 1,
      endLine: 2,
      codeExcerpt: "export const value = 1;\nexport const next = 2;",
      body: "Use named config object",
    });

    for (const lang of ["zh-CN", "en-US"] as const) {
      await i18n.changeLanguage(lang);
      const html = renderToStaticMarkup(
        createElement(
          I18nextProvider,
          { i18n },
          createElement(
            TooltipProvider,
            null,
            createElement(WorkspaceFilePreviewPane, {
              executionRoot: ROOT,
              relativePath: "src/app.ts",
              previewStore,
              canSendDiffReviewNow: true,
              onAddDiffReviewToDraft: () => {},
              onSubmitDiffReview: () => {},
              onQuoteLineSelection: () => true,
            }),
          ),
        ),
      );
      expect(html).toContain('data-testid="workspace-file-preview"');
      expect(html).toContain('data-testid="diff-review-bar"');
      expect(html).toContain('data-testid="diff-review-add-to-draft"');
      expect(html).toContain('data-testid="diff-review-submit"');
    }
  });

  test("isolates Branch vs Base comments from working-tree reconciliation and excludes plain-file and branch-diff comments from working-tree badges", async () => {
    const branchScope = buildBranchDiffCommentScopeKey(ROOT.rootKey);
    expect(branchScope).toBe(`${ROOT.rootKey}::branch-diff`);

    // Seed working-tree diff comment, plain-file comment, and Branch vs Base comment.
    useDiffCommentStore.getState().addComment(ROOT.rootKey, {
      filePath: "src/working.ts",
      side: "additions",
      startLine: 10,
      endLine: 10,
      codeExcerpt: "workingTreeLine();",
      body: "Working tree review note",
    });
    useDiffCommentStore.getState().addComment(ROOT.rootKey, {
      filePath: "src/only-file.ts",
      side: "file",
      startLine: 4,
      endLine: 4,
      codeExcerpt: "plainFileLine();",
      body: "Plain file note",
    });
    useDiffCommentStore.getState().addComment(branchScope, {
      filePath: "src/working.ts",
      side: "additions",
      startLine: 2,
      endLine: 2,
      codeExcerpt: "branchBaseLine();",
      body: "Branch vs Base note",
    });
    useDiffCommentStore.getState().addComment(branchScope, {
      filePath: "src/branch-only.ts",
      side: "additions",
      startLine: 3,
      endLine: 3,
      codeExcerpt: "branchOnlyLine();",
      body: "Branch only note",
    });

    // Reconciling Branch vs Base catalog on src/working.ts must NOT mark the Unstaged comment outdated, and vice versa.
    useDiffCommentStore
      .getState()
      .reconcileFileComments(branchScope, "src/working.ts", {
        additions: new Set([2]),
        deletions: new Set(),
      });
    useDiffCommentStore
      .getState()
      .reconcileFileComments(ROOT.rootKey, "src/working.ts", {
        additions: new Set([10]),
        deletions: new Set(),
      });
    expect(
      useDiffCommentStore
        .getState()
        .commentsByRoot[ROOT.rootKey]?.find(
          (c) => c.filePath === "src/working.ts",
        )?.outdated,
    ).toBe(false);
    expect(
      useDiffCommentStore
        .getState()
        .commentsByRoot[branchScope]?.find(
          (c) => c.filePath === "src/working.ts",
        )?.outdated,
    ).toBe(false);

    // Working-tree GitChangeList shows a badge ONLY for src/working.ts (neither src/only-file.ts nor src/branch-only.ts).
    const makeEntry = (path: string): GitChangeEntry => ({
      path,
      workspaceRelativePath: path,
      originalPath: null,
      kind: "modified",
      additions: 1,
      deletions: 0,
      isBinary: false,
      staged: false,
      conflicted: false,
      untracked: false,
    });
    workspaceGitStore.setState({
      rootKey: ROOT.rootKey,
      loading: false,
      selectedPath: null,
      activeSource: "unstaged",
      status: {
        workspaceId: ROOT.workspaceId,
        worktreePath: ROOT.worktreePath,
        executionRootKey: ROOT.executionRootKey,
        summary: {
          available: true,
          reason: null,
          repoRoot: ROOT.executionPath,
          workspacePrefix: null,
          currentBranch: "feat/scope",
          detachedHead: false,
          headOid: "1111111111111111111111111111111111111111",
          upstreamBranch: null,
          aheadCount: 1,
          behindCount: 0,
          defaultBranch: "main",
          remotes: [],
          dirty: true,
          unstagedCount: 3,
          stagedCount: 0,
          conflictedCount: 0,
          totalAdditions: 3,
          totalDeletions: 0,
          userName: null,
          userEmail: null,
          operationInProgress: null,
          preparedCommitMessage: null,
          headCommitMessage: "feat",
        },
        unstaged: [
          makeEntry("src/working.ts"),
          makeEntry("src/only-file.ts"),
          makeEntry("src/branch-only.ts"),
        ],
        staged: [],
      },
    });
    const originalGitInitialState = workspaceGitStore.getInitialState;
    workspaceGitStore.getInitialState = workspaceGitStore.getState;
    let changesHtml: string;
    try {
      changesHtml = renderToStaticMarkup(
        createElement(
          I18nextProvider,
          { i18n },
          createElement(
            TooltipProvider,
            null,
            createElement(WorkspaceChangesPane, { executionRoot: ROOT }),
          ),
        ),
      );
    } finally {
      workspaceGitStore.getInitialState = originalGitInitialState;
    }
    expect(changesHtml).toContain(
      'data-testid="git-change-comment-count-src/working.ts"',
    );
    expect(changesHtml).not.toContain(
      'data-testid="git-change-comment-count-src/only-file.ts"',
    );
    expect(changesHtml).not.toContain(
      'data-testid="git-change-comment-count-src/branch-only.ts"',
    );

    // Submitting Branch vs Base comments clears only branchScope while preserving working-tree & plain-file comments.
    const outcome = await submitDiffReviewComments({
      executionRoot: ROOT,
      commentScopeKey: branchScope,
      activeThread: ACTIVE_THREAD,
      t: mockT,
      submitTurn: async (params) => {
        expect(params.explicitQuotes).toHaveLength(2);
        return { status: "sent", threadId: ACTIVE_THREAD.id };
      },
    });
    expect(outcome).toEqual({ status: "sent", count: 2 });
    expect(
      useDiffCommentStore.getState().commentsByRoot[branchScope] ?? [],
    ).toHaveLength(0);
    expect(
      useDiffCommentStore.getState().commentsByRoot[ROOT.rootKey] ?? [],
    ).toHaveLength(2);
  });
});
