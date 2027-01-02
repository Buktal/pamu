/**
 * Behavior tests for Lexical rich-token editor, `@` trigger (CJK prefix + email exemption),
 * virtualized token popover, workspace drag-drop, atomic `WorkspaceReferenceNode` Markdown serialization,
 * pre-submit invalid-reference blocking, bounded in-memory rich drafts, hide-not-unmount composer, and
 * UserMessageRow reference rendering with Mod+F search highlighting.
 */
import { afterEach, describe, expect, test } from "bun:test";
import {
  $createNodeSelection,
  $createParagraphNode,
  $createTextNode,
  $getRoot,
  $isElementNode,
  $isTextNode,
  $setSelection,
  createEditor,
} from "lexical";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import "@/i18n";
import type { Thread, WorkspaceReference } from "@pamu/contracts";
import {
  installTestTransports,
  resetTestTransports,
} from "#test/support/transportHarness";
import { annotateReferencesBeforeSubmit } from "@/features/threads/composer-editor/annotateReferencesBeforeSubmit";
import { ComposerTokenPopover } from "@/features/threads/composer-editor/ComposerTokenPopover";
import {
  buildInvalidReferenceIssueMap,
  buildWorkspaceReferenceMarkdown,
  workspaceReferenceIssueMessageKey,
} from "@/features/threads/composer-editor/referenceMarkdown";
import {
  createActiveTokenSnapshot,
  extractActiveMentionTrigger,
  getComposerTriggerSignature,
  getTokenReplacementRange,
  getWrappedPopoverIndex,
  reconcileActiveTokenSnapshot,
  resolveDroppedWorkspacePaths,
  shouldFreezeTriggerWhileComposing,
  shouldInterruptSubmitComposerEnter,
  shouldSubmitComposerEnter,
} from "@/features/threads/composer-editor/tokenTriggers";
import {
  $readCollapsedTextSelection,
  createReconciledTokenReader,
} from "@/features/threads/composer-editor/useLexicalTokenPopover";
import {
  $applyWorkspaceReferenceIssues,
  $collectWorkspaceReferenceNodes,
  $collectWorkspaceReferences,
  $createWorkspaceReferenceNode,
  $getComposerPromptMarkdown,
  WorkspaceReferenceNode,
} from "@/features/threads/composer-editor/WorkspaceReferenceNode";
import { deriveThreadActivity } from "@/features/threads/submission/threadActivityModel";
import { ThreadComposerArea } from "@/features/threads/ThreadComposerArea";
import {
  buildTimelineRows,
  findTimelineMatches,
} from "@/features/threads/timeline/timelineModel";
import { UserMessageRow } from "@/features/threads/turn/TurnMessageRows";
import { isImeComposing } from "@/lib/shortcuts";
import {
  MAX_THREAD_DRAFT_BYTES,
  MAX_THREAD_DRAFTS,
  useDraftStore,
  utf8ByteLength,
} from "@/state";

// Creates a headless Lexical editor registered with WorkspaceReferenceNode for deterministic unit tests.
function createHeadlessComposerEditor() {
  return createEditor({
    namespace: "pamu-composer-test",
    nodes: [WorkspaceReferenceNode],
    onError: (error) => {
      throw error;
    },
  });
}

// Resets scoped transport overrides and ephemeral shell drafts between test cases.
function cleanupTestState() {
  resetTestTransports();
  const state = useDraftStore.getState();
  const ids = new Set([
    ...Object.keys(state.threadDrafts),
    ...Object.keys(state.threadRichDrafts),
    ...Object.keys(state.threadDraftTruncated),
    ...Object.keys(state.threadSendErrors),
  ]);
  for (const id of ids) {
    useDraftStore.getState().clearThreadEphemeralState(id);
  }
}

afterEach(() => {
  cleanupTestState();
});

describe("@ trigger extraction, CJK prefix, email exemption, IME safety, and keyboard navigation", () => {
  test("triggers at line start, after whitespace, and after CJK characters while exempting email addresses", () => {
    expect(extractActiveMentionTrigger("@")).toEqual({
      trigger: "@",
      query: "",
    });
    expect(extractActiveMentionTrigger("@src/main.rs")).toEqual({
      trigger: "@",
      query: "src/main.rs",
    });
    expect(extractActiveMentionTrigger("inspect @App.tsx")).toEqual({
      trigger: "@",
      query: "App.tsx",
    });
    expect(extractActiveMentionTrigger("请查看@README.md")).toEqual({
      trigger: "@",
      query: "README.md",
    });
    expect(extractActiveMentionTrigger("看看，@core/src/lib.rs")).toEqual({
      trigger: "@",
      query: "core/src/lib.rs",
    });
    expect(extractActiveMentionTrigger("检查@")).toEqual({
      trigger: "@",
      query: "",
    });

    // Email addresses must NEVER trigger `@` mention completion.
    expect(extractActiveMentionTrigger("foo@example.com")).toBeNull();
    expect(extractActiveMentionTrigger("user.name+tag@company.io")).toBeNull();
    expect(extractActiveMentionTrigger("contact dev_1@test.org")).toBeNull();
    expect(extractActiveMentionTrigger("a-b@sub")).toBeNull();
  });

  test("preserves active token across selection-only caret moves, tracks Escape signature, and wraps arrow navigation", () => {
    const initial = createActiveTokenSnapshot({
      cursorOffset: 9,
      nodeKey: "n1",
      text: "open @src/app",
      textBeforeCursor: "open @src",
    });
    expect(initial).toMatchObject({
      trigger: "@",
      query: "src",
      tokenStart: 5,
      tokenEnd: 9,
    });

    // Moving caret left inside `@src` without mutating text keeps the snapshot stable.
    const reconciled = reconcileActiveTokenSnapshot(
      initial,
      {
        cursorOffset: 7,
        nodeKey: "n1",
        text: "open @src/app",
        textBeforeCursor: "open @s",
      },
      true,
    );
    expect(reconciled).toBe(initial);
    expect(
      getTokenReplacementRange(reconciled, {
        cursorOffset: 7,
        nodeKey: "n1",
        text: "open @src/app",
        textBeforeCursor: "open @s",
      }),
    ).toEqual({ start: 5, end: 9 });

    // Escape dismissal signature stays identical until query or token position changes.
    const sig1 = getComposerTriggerSignature(initial);
    const changed = createActiveTokenSnapshot({
      cursorOffset: 10,
      nodeKey: "n1",
      text: "open @src/",
      textBeforeCursor: "open @src/",
    });
    expect(sig1).not.toBe(getComposerTriggerSignature(changed));

    // Wrap-around ArrowUp / ArrowDown navigation.
    expect(getWrappedPopoverIndex(0, -1, 4)).toBe(3);
    expect(getWrappedPopoverIndex(3, 1, 4)).toBe(0);
    expect(getWrappedPopoverIndex(1, 1, 4)).toBe(2);
  });

  test("protects CJK IME composition from Enter submit and @ popover recalculation", () => {
    expect(shouldFreezeTriggerWhileComposing(true)).toBe(true);
    expect(shouldFreezeTriggerWhileComposing(false)).toBe(false);

    expect(
      isImeComposing({
        isComposing: false,
        keyCode: 229,
      } as KeyboardEvent),
    ).toBe(true);
    expect(
      isImeComposing({
        isComposing: true,
        keyCode: 13,
      } as KeyboardEvent),
    ).toBe(true);

    expect(
      shouldSubmitComposerEnter({
        isComposing: true,
        popoverOpen: false,
        hasContent: true,
      }),
    ).toBe(false);
    expect(
      shouldSubmitComposerEnter({
        isComposing: false,
        popoverOpen: true,
        hasContent: true,
      }),
    ).toBe(false);
    expect(
      shouldSubmitComposerEnter({
        shiftKey: true,
        isComposing: false,
        popoverOpen: false,
        hasContent: true,
      }),
    ).toBe(false);
    expect(
      shouldSubmitComposerEnter({
        isComposing: false,
        popoverOpen: false,
        hasContent: true,
      }),
    ).toBe(true);

    // Mod+Enter mode: plain Enter inserts newline, Mod+Enter submits, Mod+Shift+Enter interrupts.
    expect(
      shouldSubmitComposerEnter({
        sendKey: "mod_enter",
        platform: "macos",
        hasContent: true,
      }),
    ).toBe(false);
    expect(
      shouldSubmitComposerEnter({
        sendKey: "mod_enter",
        platform: "macos",
        metaKey: true,
        hasContent: true,
      }),
    ).toBe(true);
    expect(
      shouldSubmitComposerEnter({
        sendKey: "mod_enter",
        platform: "windows",
        ctrlKey: true,
        hasContent: true,
      }),
    ).toBe(true);
    expect(
      shouldSubmitComposerEnter({
        sendKey: "mod_enter",
        platform: "macos",
        metaKey: true,
        shiftKey: true,
        hasContent: true,
      }),
    ).toBe(false);
    expect(
      shouldInterruptSubmitComposerEnter({
        sendKey: "enter",
        platform: "macos",
        metaKey: true,
        hasContent: true,
      }),
    ).toBe(true);
    expect(
      shouldInterruptSubmitComposerEnter({
        sendKey: "mod_enter",
        platform: "macos",
        metaKey: true,
        hasContent: true,
      }),
    ).toBe(false);
    expect(
      shouldInterruptSubmitComposerEnter({
        sendKey: "mod_enter",
        platform: "macos",
        metaKey: true,
        shiftKey: true,
        hasContent: true,
      }),
    ).toBe(true);
    expect(
      shouldInterruptSubmitComposerEnter({
        sendKey: "mod_enter",
        platform: "windows",
        ctrlKey: true,
        shiftKey: true,
        hasContent: true,
      }),
    ).toBe(true);
  });
});

describe("WorkspaceReferenceNode, workspace drag-drop, and pre-submit invalid-reference blocking", () => {
  test("serializes atomic WorkspaceReferenceNode to clean Markdown relative links and round-trips JSON", () => {
    const editor = createHeadlessComposerEditor();
    editor.update(
      () => {
        const root = $getRoot();
        root.clear();
        const paragraph = $createParagraphNode();
        paragraph.append(
          $createTextNode("Review "),
          $createWorkspaceReferenceNode({
            relativePath: "src/main.rs",
            label: "main.rs",
            kind: "file",
          }),
          $createTextNode(" and "),
          $createWorkspaceReferenceNode({
            relativePath: "core/src",
            label: "src",
            kind: "directory",
          }),
        );
        root.append(paragraph);
      },
      { discrete: true },
    );

    let markdown = "";
    let refs: WorkspaceReference[] = [];
    editor.getEditorState().read(() => {
      markdown = $getComposerPromptMarkdown();
      refs = $collectWorkspaceReferences();
    });

    expect(markdown).toBe(
      "Review [main.rs](./src/main.rs) and [src](./core/src/)",
    );
    expect(refs).toEqual([
      { relativePath: "src/main.rs", label: "main.rs", kind: "file" },
      { relativePath: "core/src", label: "src", kind: "directory" },
    ]);

    // Round-trip serialized Lexical state JSON (used by pure in-memory per-thread drafts).
    const serialized = JSON.stringify(editor.getEditorState().toJSON());
    const restoredEditor = createHeadlessComposerEditor();
    restoredEditor.setEditorState(restoredEditor.parseEditorState(serialized));
    restoredEditor.getEditorState().read(() => {
      expect($getComposerPromptMarkdown()).toBe(markdown);
      expect($collectWorkspaceReferences()).toEqual(refs);
    });
  });

  test("resolves in-workspace dropped paths (Windows, POSIX, file:// URI) and ignores external or .git paths", () => {
    const winDropped = resolveDroppedWorkspacePaths(
      [
        "d:\\project\\pamu\\src\\App.tsx",
        "file:///D:/Project/Pamu/core/src/",
        "D:\\OtherRepo\\secret.txt",
        "D:\\Project\\Pamu\\.git\\HEAD",
      ],
      "D:\\Project\\Pamu",
    );
    expect(winDropped).toEqual([
      { relativePath: "src/App.tsx", label: "App.tsx", kind: "file" },
      { relativePath: "core/src", label: "src", kind: "directory" },
    ]);

    const posixDropped = resolveDroppedWorkspacePaths(
      ["/repo/README.md", "/etc/passwd"],
      "/repo",
    );
    expect(posixDropped).toEqual([
      { relativePath: "README.md", label: "README.md", kind: "file" },
    ]);
  });

  test("blocks submit on missing/out_of_workspace/unreadable refs, unblocks after one-click remove, and ignores plain-text @", async () => {
    installTestTransports({
      agent: {
        validateWorkspaceReferences: async ({ references }) =>
          references.map((reference) => {
            if (reference.relativePath === "src/valid.ts") {
              return {
                relativePath: reference.relativePath,
                valid: true,
                kind: reference.kind,
                issue: null,
              };
            }
            if (reference.relativePath === "src/locked.ts") {
              return {
                relativePath: reference.relativePath,
                valid: false,
                kind: null,
                issue: "unreadable",
              };
            }
            return {
              relativePath: reference.relativePath,
              valid: false,
              kind: null,
              issue: "missing",
            };
          }),
      },
    });

    const editor = createHeadlessComposerEditor();
    editor.update(
      () => {
        const root = $getRoot();
        root.clear();
        const paragraph = $createParagraphNode();
        paragraph.append(
          $createTextNode("Check "),
          $createWorkspaceReferenceNode({
            relativePath: "src/valid.ts",
            label: "valid.ts",
            kind: "file",
          }),
          $createTextNode(" "),
          $createWorkspaceReferenceNode({
            relativePath: "src/deleted.ts",
            label: "deleted.ts",
            kind: "file",
          }),
          $createTextNode(" "),
          $createWorkspaceReferenceNode({
            relativePath: "src/locked.ts",
            label: "locked.ts",
            kind: "file",
          }),
        );
        root.append(paragraph);
      },
      { discrete: true },
    );

    const collectRefs = () => {
      let refs: WorkspaceReference[] = [];
      editor.getEditorState().read(() => {
        refs = $collectWorkspaceReferences();
      });
      return refs;
    };

    const applyValidations = (
      validations: Parameters<typeof buildInvalidReferenceIssueMap>[0],
    ) => {
      let count = 0;
      editor.update(
        () => {
          count = $applyWorkspaceReferenceIssues(
            buildInvalidReferenceIssueMap(validations),
          );
        },
        { discrete: true },
      );
      return count;
    };

    const checked = await annotateReferencesBeforeSubmit({
      workspaceId: "ws-editor-test",
      references: collectRefs(),
      applyValidations,
    });
    expect(checked.warningCount).toBe(2);
    expect(checked.references).toHaveLength(3);

    // Verify exact per-node warning issues were applied in-place inside Lexical without blocking.
    editor.getEditorState().read(() => {
      const nodes = $collectWorkspaceReferenceNodes();
      expect(nodes[0]?.getInvalidIssue()).toBeNull();
      expect(nodes[1]?.getInvalidIssue()).toBe("missing");
      expect(nodes[2]?.getInvalidIssue()).toBe("unreadable");
    });

    // Removing the warned reference chips keeps the valid reference cleanly with zero warnings.
    editor.update(
      () => {
        for (const node of $collectWorkspaceReferenceNodes()) {
          if (node.getInvalidIssue() !== null) {
            node.remove();
          }
        }
      },
      { discrete: true },
    );

    const unblocked = await annotateReferencesBeforeSubmit({
      workspaceId: "ws-editor-test",
      references: collectRefs(),
      applyValidations,
    });
    expect(unblocked.warningCount).toBe(0);
    expect(unblocked.references).toEqual([
      { relativePath: "src/valid.ts", label: "valid.ts", kind: "file" },
    ]);

    // Plain-text `@everyone`, emails, and `@decorator` have no structured references and never block submit.
    const plainOnly = await annotateReferencesBeforeSubmit({
      workspaceId: "ws-editor-test",
      references: [],
      applyValidations,
    });
    expect(plainOnly).toEqual({
      references: [],
      warningCount: 0,
      validations: [],
    });

    expect(workspaceReferenceIssueMessageKey("missing")).toBe(
      "composer.refIssueMissing",
    );
    expect(workspaceReferenceIssueMessageKey("out_of_workspace")).toBe(
      "composer.refIssueOutOfWorkspace",
    );
    expect(workspaceReferenceIssueMessageKey("unreadable")).toBe(
      "composer.refIssueUnreadable",
    );
    expect(
      buildWorkspaceReferenceMarkdown({
        relativePath: "src/app.ts",
        label: "app.ts",
        kind: "file",
      }),
    ).toBe("[app.ts](./src/app.ts)");
  });
});

describe("Bounded in-memory rich drafts, hide-not-unmount composer, popover, and UserMessageRow", () => {
  test("preserves rich Lexical drafts within 64-thread LRU and 256 KiB cap and cleans up on send/archive/delete", () => {
    const sampleRef: WorkspaceReference = {
      relativePath: "src/main.rs",
      label: "main.rs",
      kind: "file",
    };

    for (let i = 1; i <= MAX_THREAD_DRAFTS; i += 1) {
      useDraftStore.getState().setThreadDraft(`rich-${i}`, `Prompt ${i}`, {
        editorStateJson: JSON.stringify({ id: i }),
        references: [sampleRef],
      });
    }
    // Refresh rich-1 so rich-2 becomes the LRU eviction candidate on the 65th thread.
    useDraftStore.getState().setThreadDraft("rich-1", "Updated 1", {
      editorStateJson: JSON.stringify({ id: "1-updated" }),
      references: [sampleRef],
    });
    useDraftStore
      .getState()
      .setThreadDraft(`rich-${MAX_THREAD_DRAFTS + 1}`, "Prompt 65", {
        editorStateJson: JSON.stringify({ id: 65 }),
        references: [sampleRef],
      });

    const state = useDraftStore.getState();
    expect(Object.keys(state.threadRichDrafts)).toHaveLength(MAX_THREAD_DRAFTS);
    expect(state.threadRichDrafts["rich-1"]?.references).toEqual([sampleRef]);
    expect(state.threadRichDrafts["rich-2"]).toBeUndefined();

    // Over-256 KiB draft reserves space for structured references, truncates body into remaining bytes, and clears rich JSON.
    const oversized = "x".repeat(MAX_THREAD_DRAFT_BYTES + 64);
    useDraftStore.getState().setThreadDraft("cap-rich", oversized, {
      editorStateJson: oversized,
      references: [sampleRef],
    });
    const refBytes = utf8ByteLength(JSON.stringify([sampleRef]));
    expect(
      utf8ByteLength(useDraftStore.getState().threadDrafts["cap-rich"] ?? ""),
    ).toBe(MAX_THREAD_DRAFT_BYTES - refBytes);
    expect(useDraftStore.getState().threadRichDrafts["cap-rich"]).toEqual({
      editorStateJson: "",
      references: [sampleRef],
    });
    expect(useDraftStore.getState().threadDraftTruncated["cap-rich"]).toBe(
      true,
    );

    // Archive/delete cleanup removes rich draft immediately.
    useDraftStore.getState().clearThreadEphemeralState("rich-1");
    expect(useDraftStore.getState().threadRichDrafts["rich-1"]).toBeUndefined();
  });

  test("hides ThreadComposerArea via CSS hidden instead of unmounting when InteractionDock is active", () => {
    const thread: Thread = {
      id: "thread-1",
      workspaceId: "ws-1",
      workspace: "/repo",
      worktreePath: null,
      worktreeBranch: null,
      executionRootAvailable: true,
      provider: { provider: "codex", executablePath: null, serverUrl: null },
      instanceId: "codex",
      instanceDisplayName: "Codex",
      instanceAccentColor: null,
      instanceDeleted: false,
      title: "Approval test",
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
      permissionMode: "ask",
      modelId: null,
      reasoningEffort: null,
      pinnedAt: null,
      archivedAt: null,
      createdAt: 1,
      updatedAt: 1,
    };
    const html = renderToStaticMarkup(
      createElement(ThreadComposerArea, {
        thread,
        workspace: { path: "/repo" },
        provider: { label: "Codex" },
        activity: deriveThreadActivity({
          isArchived: false,
          isInstanceDeleted: false,
          activeTurn: null,
          hasPendingInteraction: true,
          hasPendingRecovery: false,
          workspaceMissing: false,
          exitSettling: false,
          isSubmitting: false,
          isConfirmingRecovery: false,
          isInterrupting: false,
          latestTurnId: null,
          retriedFailedTurnId: null,
          hasSubmitContent: true,
          attachmentsCanSubmit: true,
        }),
        draftState: {
          draft: "Keep my unsent draft intact",
          truncated: false,
          sendError: null,
          onChange: () => {},
          onDismissTruncated: () => {},
          onDismissSendError: () => {},
        },
        execution: {
          exitSettling: false,
          isSubmitting: false,
          permissionModeUpdating: false,
          onPermissionModeChange: () => {},
          onInterrupt: () => {},
          onSend: () => {},
        },
        lifecycle: {
          canRestoreArchived: false,
          isRestoringArchive: false,
          onRestoreArchived: () => {},
        },
      }),
    );
    expect(html).toContain('data-testid="thread-composer-area"');
    expect(html).toContain('aria-hidden="true"');
    expect(html).toContain("hidden");
    expect(html).toContain('data-testid="composer-editor-container"');
  });

  test("renders ComposerTokenPopover and UserMessageRow with validated references and Mod+F search highlight", () => {
    const popoverHtml = renderToStaticMarkup(
      createElement(ComposerTokenPopover, {
        open: true,
        trigger: "@",
        title: "Workspace files",
        items: [],
        selectedIndex: 0,
        emptyText: "No matches",
        onSelect: () => {},
      }),
    );
    expect(popoverHtml).toContain('data-testid="composer-token-popover"');
    expect(popoverHtml).toContain('data-trigger="@"');
    expect(popoverHtml).toContain("rounded-xl");
    expect(popoverHtml).toContain("No matches");

    const slashHtml = renderToStaticMarkup(
      createElement(ComposerTokenPopover, {
        open: true,
        trigger: "/",
        title: "Commands",
        showHeader: true,
        hasQuery: false,
        searchHint: "Type to search commands",
        items: [
          {
            id: "native:compact",
            label: "/compact",
            secondary: "Compact conversation history",
            kind: "command",
            hideIcon: true,
          },
        ],
        selectedIndex: 0,
        emptyText: "No commands",
        onSelect: () => {},
      }),
    );
    expect(slashHtml).toContain("pamu-scrollbar-hidden");
    expect(slashHtml).toContain('data-testid="composer-token-popover-hint"');
    expect(slashHtml).toContain("Type to search commands");
    expect(slashHtml).not.toContain("lucide-terminal");

    const filteredSlashHtml = renderToStaticMarkup(
      createElement(ComposerTokenPopover, {
        open: true,
        trigger: "/",
        title: "Commands",
        showHeader: true,
        hasQuery: true,
        searchHint: "Type to search commands",
        items: [],
        selectedIndex: 0,
        emptyText: "No matches",
        onSelect: () => {},
      }),
    );
    expect(filteredSlashHtml).not.toContain(
      'data-testid="composer-token-popover-hint"',
    );

    const emptySlashHtml = renderToStaticMarkup(
      createElement(ComposerTokenPopover, {
        open: true,
        trigger: "/",
        title: "Commands",
        showHeader: true,
        hasQuery: false,
        searchHint: "Type to search commands",
        items: [],
        selectedIndex: 0,
        emptyText: "No commands",
        onSelect: () => {},
      }),
    );
    expect(emptySlashHtml).toContain(
      'data-testid="composer-token-popover-empty"',
    );
    expect(emptySlashHtml).not.toContain(
      'data-testid="composer-token-popover-hint"',
    );

    const rows = buildTimelineRows([
      {
        id: "turn-ref-1",
        kind: "standard",
        ordinal: 1,
        instanceId: null,
        provider: null,
        modelId: null,
        prompt: "Inspect [main.rs](./src/main.rs)",
        response: "Looks good",
        status: "completed",
        permissionMode: "read_only",
        attachments: [],
        references: [
          { relativePath: "src/main.rs", label: "main.rs", kind: "file" },
        ],
        error: null,
        items: [],
        failure: null,
        checkpoint: null,
        startedAt: 1,
        completedAt: 2,
        skills: [],
      },
    ]);
    const matches = findTimelineMatches(rows, "main.rs");
    expect(matches.length).toBeGreaterThan(0);

    const turnRow = rows[0];
    expect(turnRow?.showUserRow).toBe(true);
    if (turnRow) {
      const userHtml = renderToStaticMarkup(
        createElement(UserMessageRow, {
          turnId: turnRow.turnId,
          text: turnRow.turn.prompt,
          references: turnRow.turn.references,
          searchQuery: "main.rs",
          matches,
          activeMatchIndex: 0,
        }),
      );
      expect(userHtml).toContain('data-testid="user-message-references"');
      expect(userHtml).toContain('data-workspace-ref="src/main.rs"');
      expect(userHtml).toContain("<mark");
    }
  });

  test("suppresses Enter/Tab/Escape during the 50ms IME grace window while letting arrows move post-composition", async () => {
    const { createImeCompositionGuard } = await import("@/lib/ime");
    const { createTokenPopoverKeyController } = await import(
      "@/features/threads/composer-editor/useLexicalTokenPopover"
    );
    let nowMs = 1_000;
    let activeComposing = false;
    const guard = createImeCompositionGuard(() => nowMs);
    let committed = 0;
    let dismissed = 0;
    let selected = 0;

    const controller = createTokenPopoverKeyController({
      getItemCount: () => 2,
      getSelectedIndex: () => selected,
      setSelectedIndex: (next) => {
        selected = next;
      },
      onCommitIndex: () => {
        committed += 1;
      },
      onDismiss: () => {
        dismissed += 1;
      },
      isStepBlocked: () => activeComposing,
      isCommitOrEscapeBlocked: () => guard.isComposingOrRecentlyEnded(),
    });

    // While composing: both arrows and Enter/Escape are suppressed.
    activeComposing = true;
    guard.onCompositionStart();
    expect(controller.step(null, 1)).toBe(false);
    expect(controller.commit(null)).toBe(false);
    expect(controller.escape(null)).toBe(false);

    // Immediately after compositionend (within 50ms): arrows work, Enter/Escape stay suppressed.
    activeComposing = false;
    guard.onCompositionEnd();
    nowMs = 1_020;
    expect(controller.step(null, 1)).toBe(true);
    expect(selected).toBe(1);
    expect(controller.commit(null)).toBe(false);
    expect(controller.escape(null)).toBe(false);
    expect(committed).toBe(0);
    expect(dismissed).toBe(0);

    // After the 50ms grace window expires, Enter and Escape resume normally.
    nowMs = 1_055;
    expect(controller.commit(null)).toBe(true);
    expect(controller.escape(null)).toBe(true);
    expect(committed).toBe(1);
    expect(dismissed).toBe(1);
  });

  test("$readCollapsedTextSelection guards null, expanded, and non-text selections and snapshots collapsed TextNodes", () => {
    const editor = createHeadlessComposerEditor();
    let textKey = "";
    let chipKey = "";

    editor.update(
      () => {
        const root = $getRoot();
        root.clear();
        const paragraph = $createParagraphNode();
        const textNode = $createTextNode("open @src/app.ts");
        const chipNode = $createWorkspaceReferenceNode({
          relativePath: "src/app.ts",
          label: "app.ts",
          kind: "file",
        });
        textKey = textNode.getKey();
        chipKey = chipNode.getKey();
        paragraph.append(textNode, chipNode);
        root.append(paragraph);
        $setSelection(null);
      },
      { discrete: true },
    );

    // Null selection returns null.
    expect(
      editor.getEditorState().read(() => $readCollapsedTextSelection()),
    ).toBeNull();

    // Expanded range selection returns null.
    editor.update(
      () => {
        const paragraph = $getRoot().getFirstChild();
        const textNode = $isElementNode(paragraph)
          ? paragraph.getFirstChild()
          : null;
        if ($isTextNode(textNode)) {
          textNode.select(5, 9);
        }
      },
      { discrete: true },
    );
    expect(
      editor.getEditorState().read(() => $readCollapsedTextSelection()),
    ).toBeNull();

    // Element-anchored collapsed selection returns null.
    editor.update(
      () => {
        const paragraph = $getRoot().getFirstChild();
        if ($isElementNode(paragraph)) {
          paragraph.select(0, 0);
        }
      },
      { discrete: true },
    );
    expect(
      editor.getEditorState().read(() => $readCollapsedTextSelection()),
    ).toBeNull();

    // NodeSelection on a decorator chip returns null.
    editor.update(
      () => {
        const nodeSelection = $createNodeSelection();
        nodeSelection.add(chipKey);
        $setSelection(nodeSelection);
      },
      { discrete: true },
    );
    expect(
      editor.getEditorState().read(() => $readCollapsedTextSelection()),
    ).toBeNull();

    // Collapsed TextNode selection returns the node and exact snapshot.
    editor.update(
      () => {
        const paragraph = $getRoot().getFirstChild();
        const textNode = $isElementNode(paragraph)
          ? paragraph.getFirstChild()
          : null;
        if ($isTextNode(textNode)) {
          textNode.select(9, 9);
        }
      },
      { discrete: true },
    );
    editor.getEditorState().read(() => {
      const current = $readCollapsedTextSelection();
      expect(current).not.toBeNull();
      expect(current?.node.getKey()).toBe(textKey);
      expect(current?.snapshot).toEqual({
        cursorOffset: 9,
        nodeKey: textKey,
        text: "open @src/app.ts",
        textBeforeCursor: "open @src",
      });
    });
  });

  test("createReconciledTokenReader reconciles @ and $ triggers and clears on expanded or non-text selections", () => {
    const editor = createHeadlessComposerEditor();
    const readMention = createReconciledTokenReader(["@"]);
    const readSkill = createReconciledTokenReader(["$"]);

    let textKey = "";
    editor.update(
      () => {
        const root = $getRoot();
        root.clear();
        const paragraph = $createParagraphNode();
        const textNode = $createTextNode("open @src/app");
        textKey = textNode.getKey();
        paragraph.append(textNode);
        root.append(paragraph);
        textNode.select(9, 9);
      },
      { discrete: true },
    );

    const initial = readMention({
      editorState: editor.getEditorState(),
      previousToken: null,
      selectionOnly: false,
      isComposing: false,
    });
    expect(initial.nextToken).toEqual({
      trigger: "@",
      query: "src",
      nodeKey: textKey,
      tokenStart: 5,
      tokenEnd: 9,
      tokenText: "@src",
    });

    // A `$` reader ignores `@` tokens.
    expect(
      readSkill({
        editorState: editor.getEditorState(),
        previousToken: null,
        selectionOnly: false,
        isComposing: false,
      }),
    ).toEqual({ nextToken: null });

    // Selection-only caret move inside `@src` preserves the previous token snapshot reference.
    editor.update(
      () => {
        const paragraph = $getRoot().getFirstChild();
        const textNode = $isElementNode(paragraph)
          ? paragraph.getFirstChild()
          : null;
        if ($isTextNode(textNode)) {
          textNode.select(7, 7);
        }
      },
      { discrete: true },
    );
    const reconciled = readMention({
      editorState: editor.getEditorState(),
      previousToken: initial.nextToken,
      selectionOnly: true,
      isComposing: false,
    });
    expect(reconciled.nextToken).toBe(initial.nextToken);

    // Expanded selection clears the active token.
    editor.update(
      () => {
        const paragraph = $getRoot().getFirstChild();
        const textNode = $isElementNode(paragraph)
          ? paragraph.getFirstChild()
          : null;
        if ($isTextNode(textNode)) {
          textNode.select(5, 9);
        }
      },
      { discrete: true },
    );
    expect(
      readMention({
        editorState: editor.getEditorState(),
        previousToken: initial.nextToken,
        selectionOnly: true,
        isComposing: false,
      }),
    ).toEqual({ nextToken: null });

    // `$` trigger extraction works via the shared reader.
    editor.update(
      () => {
        const root = $getRoot();
        root.clear();
        const paragraph = $createParagraphNode();
        const textNode = $createTextNode("run $deploy");
        textKey = textNode.getKey();
        paragraph.append(textNode);
        root.append(paragraph);
        textNode.select(11, 11);
      },
      { discrete: true },
    );
    expect(
      readSkill({
        editorState: editor.getEditorState(),
        previousToken: null,
        selectionOnly: false,
        isComposing: false,
      }),
    ).toEqual({
      nextToken: {
        trigger: "$",
        query: "deploy",
        nodeKey: textKey,
        tokenStart: 4,
        tokenEnd: 11,
        tokenText: "$deploy",
      },
    });
  });
});
