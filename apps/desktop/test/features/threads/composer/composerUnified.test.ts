/**
 * Behavior tests for unified composer toolbar, `+` quick action menu,
 * imperative `@` / `/` trigger insertion helpers, HomeView & ThreadComposerArea parity, and
 * Home -> Thread first-turn failure handoff preserving idempotent `turnId`, Lexical rich draft,
 * staged attachments, and structured `@` references.
 */
import { afterEach, describe, expect, test } from "bun:test";
import {
  $createParagraphNode,
  $createTextNode,
  $getRoot,
  $getSelection,
  $isRangeSelection,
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
import {
  ComposerActionMenu,
  ComposerActionMenuBody,
} from "@/features/threads/composer/ComposerActionMenu";
import { ComposerToolbar } from "@/features/threads/composer/ComposerToolbar";
import {
  HOME_ATTACHMENT_SCOPE,
  useComposerAttachmentStore,
} from "@/features/threads/composer-attachments/composerAttachmentStore";
import {
  insertMentionTriggerInEditor,
  insertSlashTriggerInEditor,
} from "@/features/threads/composer-editor/ComposerEditor";
import {
  insertSkillMentionInEditor,
  SkillMentionNode,
} from "@/features/threads/composer-editor/SkillMentionNode";
import { SlashCommandNode } from "@/features/threads/composer-editor/SlashCommandNode";
import { createPromptStartSlashSnapshot } from "@/features/threads/composer-editor/slashCommandHelpers";
import { extractActiveMentionTrigger } from "@/features/threads/composer-editor/tokenTriggers";
import {
  $createWorkspaceReferenceNode,
  WorkspaceReferenceNode,
} from "@/features/threads/composer-editor/WorkspaceReferenceNode";
import { deriveThreadActivity } from "@/features/threads/submission/threadActivityModel";
import { handoffFailedHomeSubmission } from "@/features/threads/submission/turnSubmission";
import {
  dispatchIdempotentTurn,
  TurnSubmitGuard,
  threadSubmitRegistry,
} from "@/features/threads/submission/turnSubmitGuard";
import { ThreadComposerArea } from "@/features/threads/ThreadComposerArea";
import { useDraftStore } from "@/state";

// Creates a headless Lexical editor with WorkspaceReferenceNode, SlashCommandNode, and SkillMentionNode for trigger insertion tests.
function createTestEditor() {
  return createEditor({
    namespace: "pamu-unified-composer-test",
    nodes: [WorkspaceReferenceNode, SlashCommandNode, SkillMentionNode],
    onError: (error) => {
      throw error;
    },
  });
}

// Reads full plain text and cursor offset in the first text node of a Lexical editor.
function readFirstBlockTextAndCaret(
  editor: ReturnType<typeof createTestEditor>,
) {
  let fullText = "";
  let textBeforeCursor = "";
  let cursorOffset = 0;
  editor.getEditorState().read(() => {
    fullText = $getRoot().getTextContent();
    const sel = $getSelection();
    if ($isRangeSelection(sel) && sel.anchor.type === "text") {
      cursorOffset = sel.anchor.offset;
      textBeforeCursor = sel.anchor
        .getNode()
        .getTextContent()
        .slice(0, cursorOffset);
    }
  });
  return { fullText, textBeforeCursor, cursorOffset };
}

afterEach(() => {
  useComposerAttachmentStore.getState().resetAll();
  resetTestTransports();
  const state = useDraftStore.getState();
  for (const id of Object.keys(state.threadDrafts)) {
    useDraftStore.getState().clearThreadEphemeralState(id);
  }
});

describe("+ quick action menu and unified ComposerToolbar", () => {
  test("renders + action menu with Add attachments, Insert @ ref, Insert / slash command, and @ / hint strip", () => {
    const triggerHtml = renderToStaticMarkup(
      createElement(ComposerActionMenu, {
        disabled: false,
        workspaceAvailable: true,
        onPickAttachments: () => {},
        onInsertMention: () => {},
        onInsertSlash: () => {},
      }),
    );
    expect(triggerHtml).toContain('data-testid="composer-plus-menu-trigger"');

    const bodyHtml = renderToStaticMarkup(
      createElement(ComposerActionMenuBody, {
        workspaceAvailable: true,
        onPickAttachments: () => {},
        onInsertMention: () => {},
        onInsertSlash: () => {},
        onInsertSkill: () => {},
        skills: [
          {
            id: "skill-demo",
            name: "review",
            description: "Review recent code changes",
            descriptionTruncated: false,
            scope: "workspace",
            recognizedBy: ["claude"],
            userInvocable: true,
            userInvocationOnly: false,
            sourceLabel: ".agents/skills/review/SKILL.md",
            displayPath: ".agents/skills/review/SKILL.md",
            relativePath: ".agents/skills/review/SKILL.md",
            workspaceId: "ws-1",
            shadowsUserGlobal: false,
            shadowedByWorkspace: false,
            disabledInWorkspace: false,
            canonicalSlug: "review",
            managedByPamu: false,
            syncConflicts: [],
          },
        ],
        onSelectSkill: () => {},
      }),
    );
    expect(bodyHtml).toContain('data-testid="composer-plus-add-attachments"');
    expect(bodyHtml).toContain('data-testid="composer-plus-insert-mention"');
    expect(bodyHtml).toContain('data-testid="composer-plus-insert-slash"');
    expect(bodyHtml).toContain('data-testid="composer-plus-insert-skill"');
    expect(bodyHtml).toContain('data-testid="composer-plus-skill-review"');
    expect(bodyHtml).not.toContain(
      'data-testid="composer-plus-shortcut-hints"',
    );
    expect(bodyHtml).toContain('data-slot="kbd"');
    expect(bodyHtml).toContain("@");
    expect(bodyHtml).toContain("/");
    expect(bodyHtml).toContain("$");
  });

  test("renders unified ComposerToolbar and ThreadComposerArea with deterministic collapse priority markers", () => {
    const toolbarHtml = renderToStaticMarkup(
      createElement(ComposerToolbar, {
        providerSettings: {
          provider: "claude",
          executablePath: null,
          serverUrl: null,
        },
        providerLabel: "Claude Code",
        workspacePath: "/repo",
        workspaceAvailable: true,
        permissionMode: "auto_edit",
        modelId: "claude-sonnet-4-6",
        reasoningEffort: "high",
        plusDisabled: false,
        permissionDisabled: false,
        modelDisabled: false,
        onPickAttachments: () => {},
        onInsertMention: () => {},
        onInsertSlash: () => {},
        onPermissionModeChange: () => {},
        onExecutionSettingsChange: () => {},
        submitControl: createElement("button", { type: "button" }, "Send"),
      }),
    );
    expect(toolbarHtml).toContain('data-testid="composer-toolbar"');
    expect(toolbarHtml).toContain("data-composer-leading-actions");
    expect(toolbarHtml).toContain("data-composer-leading-content");
    expect(toolbarHtml).toContain("data-composer-trailing-actions");
    expect(toolbarHtml).toContain('data-testid="composer-plus-menu-trigger"');
    expect(toolbarHtml).toContain('data-composer-collapse-priority="0"');
    expect(toolbarHtml).toContain('data-composer-collapse-priority="3"');

    // ThreadComposerArea uses the exact same unified toolbar (+ menu instead of bare Paperclip).
    const thread: Thread = {
      id: "thread-unified-1",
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
      title: "Unified toolbar test",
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
      modelId: "gpt-5.4",
      reasoningEffort: "medium",
      pinnedAt: null,
      archivedAt: null,
      createdAt: 1,
      updatedAt: 1,
    };
    const threadHtml = renderToStaticMarkup(
      createElement(ThreadComposerArea, {
        thread,
        workspace: { path: "/repo" },
        provider: { label: "Codex" },
        activity: deriveThreadActivity({
          isArchived: false,
          isInstanceDeleted: false,
          activeTurn: null,
          hasPendingInteraction: false,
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
          draft: "",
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
    expect(threadHtml).toContain('data-testid="composer-toolbar"');
    expect(threadHtml).toContain('data-testid="composer-plus-menu-trigger"');
    expect(threadHtml).toContain('data-composer-collapse-priority="0"');
  });
});

describe("Imperative @ and / trigger insertion from + action menu", () => {
  test("inserts @ cleanly on empty editor, after CJK, and adds separating space after ASCII identifier", () => {
    const editor = createTestEditor();

    // 1. Empty editor -> "@"
    insertMentionTriggerInEditor(editor);
    const emptyState = readFirstBlockTextAndCaret(editor);
    expect(emptyState.fullText).toBe("@");
    expect(extractActiveMentionTrigger(emptyState.textBeforeCursor)).toEqual({
      trigger: "@",
      query: "",
    });

    // 2. After ASCII word -> inserts " @" so it triggers mention instead of looking like an email address.
    editor.update(
      () => {
        const root = $getRoot();
        root.clear();
        const p = $createParagraphNode();
        const t = $createTextNode("inspect");
        p.append(t);
        root.append(p);
        t.selectEnd();
      },
      { discrete: true },
    );
    insertMentionTriggerInEditor(editor);
    const asciiState = readFirstBlockTextAndCaret(editor);
    expect(asciiState.fullText).toBe("inspect @");
    expect(extractActiveMentionTrigger(asciiState.textBeforeCursor)).toEqual({
      trigger: "@",
      query: "",
    });

    // 3. After CJK character -> inserts "@" directly without redundant space.
    editor.update(
      () => {
        const root = $getRoot();
        root.clear();
        const p = $createParagraphNode();
        const t = $createTextNode("请检查");
        p.append(t);
        root.append(p);
        t.selectEnd();
      },
      { discrete: true },
    );
    insertMentionTriggerInEditor(editor);
    const cjkState = readFirstBlockTextAndCaret(editor);
    expect(cjkState.fullText).toBe("请检查@");
    expect(extractActiveMentionTrigger(cjkState.textBeforeCursor)).toEqual({
      trigger: "@",
      query: "",
    });
  });

  test("inserts / strictly at prompt start without duplicating an existing leading slash", () => {
    const editor = createTestEditor();

    // 1. Empty editor -> "/" at offset 0, caret at offset 1.
    insertSlashTriggerInEditor(editor);
    const emptySlash = readFirstBlockTextAndCaret(editor);
    expect(emptySlash.fullText).toBe("/");
    expect(emptySlash.cursorOffset).toBe(1);
    expect(
      createPromptStartSlashSnapshot(
        {
          cursorOffset: emptySlash.cursorOffset,
          nodeKey: "n1",
          text: emptySlash.fullText,
          textBeforeCursor: emptySlash.textBeforeCursor,
        },
        true,
      ),
    ).toMatchObject({ trigger: "/", query: "" });

    // 2. Existing leading "/" -> does not double-insert "//", keeps caret right after "/".
    insertSlashTriggerInEditor(editor);
    const dedupSlash = readFirstBlockTextAndCaret(editor);
    expect(dedupSlash.fullText).toBe("/");
    expect(dedupSlash.cursorOffset).toBe(1);

    // 3. Existing plain text -> prepends "/" at prompt start and places caret at offset 1.
    editor.update(
      () => {
        const root = $getRoot();
        root.clear();
        const p = $createParagraphNode();
        const t = $createTextNode("check diff");
        p.append(t);
        root.append(p);
        t.selectEnd();
      },
      { discrete: true },
    );
    insertSlashTriggerInEditor(editor);
    const prefixedSlash = readFirstBlockTextAndCaret(editor);
    expect(prefixedSlash.fullText).toBe("/ check diff");
    expect(prefixedSlash.cursorOffset).toBe(1);
  });

  test("inserts $skill cleanly on empty editor, after CJK, and adds separating space after ASCII identifier", () => {
    const editor = createTestEditor();

    // 1. Empty editor -> "$review "
    insertSkillMentionInEditor(editor, {
      name: "review",
      path: null,
      userInvocationOnly: false,
    });
    expect(readFirstBlockTextAndCaret(editor).fullText).toBe("$review ");

    // 2. After CJK character -> "$review " directly without redundant leading space.
    editor.update(
      () => {
        const root = $getRoot();
        root.clear();
        const p = $createParagraphNode();
        const t = $createTextNode("请帮我");
        p.append(t);
        root.append(p);
        t.selectEnd();
      },
      { discrete: true },
    );
    insertSkillMentionInEditor(editor, {
      name: "review",
      path: null,
      userInvocationOnly: false,
    });
    expect(readFirstBlockTextAndCaret(editor).fullText).toBe("请帮我$review ");

    // 3. After ASCII word -> inserts leading space before "$review ".
    editor.update(
      () => {
        const root = $getRoot();
        root.clear();
        const p = $createParagraphNode();
        const t = $createTextNode("check");
        p.append(t);
        root.append(p);
        t.selectEnd();
      },
      { discrete: true },
    );
    insertSkillMentionInEditor(editor, {
      name: "review",
      path: null,
      userInvocationOnly: false,
    });
    expect(readFirstBlockTextAndCaret(editor).fullText).toBe("check $review ");
  });
});

describe("Home -> Thread first-turn failure handoff", () => {
  test("preserves idempotent turnId, Lexical rich draft, @ refs, staged attachments, and error for retry", async () => {
    const editor = createTestEditor();
    const ref: WorkspaceReference = {
      relativePath: "src/main.rs",
      label: "main.rs",
      kind: "file",
    };
    editor.update(
      () => {
        const root = $getRoot();
        root.clear();
        const p = $createParagraphNode();
        p.append($createTextNode("Audit "), $createWorkspaceReferenceNode(ref));
        root.append(p);
      },
      { discrete: true },
    );
    const richDraft = {
      editorStateJson: JSON.stringify(editor.getEditorState().toJSON()),
      references: [ref],
    };

    // Stage one attachment in Home scope before failing first-turn send.
    installTestTransports({
      agent: {
        stageAttachment: async ({ input, stagingId }) => ({
          id: stagingId ?? `pending-${crypto.randomUUID()}`,
          fileName:
            input.kind === "inlineBytes" ? input.fileName : "pasted.txt",
          mimeType: "text/plain",
          sizeBytes: 16_000,
          source: input.source ?? "picker",
          thumbnailDataUrl: null,
        }),
        cancelStagedAttachment: async () => {},
      },
    });
    useComposerAttachmentStore
      .getState()
      .enqueueOversizedText(HOME_ATTACHMENT_SCOPE, "log\n".repeat(4000));
    await new Promise((r) => setTimeout(r, 25));
    expect(
      useComposerAttachmentStore.getState().scopes[HOME_ATTACHMENT_SCOPE]
        ?.length,
    ).toBe(1);

    const createdThreadId = "thread-handoff-retry-1";
    const originalTurnId = "11111111-1111-4111-8111-111111111111";
    const homeGuard = new TurnSubmitGuard(() => originalTurnId);

    const sentTurnIds: string[] = [];
    let attempts = 0;

    // First send from Home fails.
    const firstOk = await dispatchIdempotentTurn({
      guard: homeGuard,
      threadId: createdThreadId,
      readDraft: () => "Audit [main.rs](./src/main.rs)",
      allowEmptyPrompt: true,
      send: async ({ turnId }) => {
        attempts += 1;
        sentTurnIds.push(turnId);
        throw new Error("Simulated transient network error");
      },
      onSubmittingChange: () => {},
      onBeforeSend: () => {},
      onSuccess: () => {},
      onFailure: (message, submission) => {
        handoffFailedHomeSubmission({
          threadId: createdThreadId,
          submission,
          richDraft,
          hasAttachments: true,
          errorMessage: message,
        });
      },
      fallbackError: "Send failed",
    });
    expect(firstOk).toBe(false);
    expect(attempts).toBe(1);

    // Verify all state transferred cleanly to ThreadView stores.
    const drafts = useDraftStore.getState();
    expect(drafts.threadDrafts[createdThreadId]).toBe(
      "Audit [main.rs](./src/main.rs)",
    );
    expect(drafts.threadRichDrafts[createdThreadId]).toEqual(richDraft);
    expect(drafts.threadSendErrors[createdThreadId]).toBe(
      "Simulated transient network error",
    );
    expect(
      useComposerAttachmentStore.getState().scopes[HOME_ATTACHMENT_SCOPE],
    ).toBeUndefined();
    expect(
      useComposerAttachmentStore.getState().scopes[createdThreadId]?.length,
    ).toBe(1);

    // Retrying from ThreadView via `threadSubmitRegistry` reuses the EXACT same turnId.
    const threadGuard = threadSubmitRegistry.get(createdThreadId);
    const retryOk = await dispatchIdempotentTurn({
      guard: threadGuard,
      threadId: createdThreadId,
      readDraft: () =>
        useDraftStore.getState().threadDrafts[createdThreadId] ?? "",
      allowEmptyPrompt: true,
      send: async ({ turnId }) => {
        attempts += 1;
        sentTurnIds.push(turnId);
      },
      onSubmittingChange: () => {},
      onBeforeSend: () => {},
      onSuccess: () => {},
      onFailure: () => {},
      fallbackError: "Send failed",
    });
    expect(retryOk).toBe(true);
    expect(attempts).toBe(2);
    expect(sentTurnIds).toEqual([originalTurnId, originalTurnId]);
  });
});
