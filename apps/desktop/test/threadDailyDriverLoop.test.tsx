/**
 * Unit tests for composer and conversation daily-driver workflows:
 * Copy Markdown buttons, Edit-and-resend action, ↑/↓ prompt history recall,
 * Runtime-backed follow-up queue IPC operations and isolated edit slots,
 * failure recovery, and SQLite draft re-hydration.
 */

import { describe, expect, spyOn, test } from "bun:test";
import type {
  EnqueueThreadFollowupInput,
  FollowupQueuePauseReason,
  FollowupReorderDirection,
  QueuedFollowupItem,
  ThreadFollowupQueueState,
  ThreadSnapshot,
  Turn,
  UpdateThreadFollowupInput,
  WorkspaceReference,
} from "@pamu/contracts";
import { createEditor } from "lexical";
import { renderToStaticMarkup } from "react-dom/server";
import { I18nextProvider } from "react-i18next";
import { threadProjectionStore } from "@/agent/projection";
import { TooltipProvider } from "@/components/ui/tooltip";
import {
  type ComposerAttachmentItem,
  QueuedFollowupsStrip,
  useComposerAttachmentStore,
} from "@/features/threads/composer";
import { ComposerSubmitControls } from "@/features/threads/composer/ThreadComposerSlots";
import {
  readEditorSnapshot,
  replaceEditorWithPlainText,
} from "@/features/threads/composer-editor";
import {
  beginQueuedFollowupEdit,
  enqueueComposerFollowup,
  finishQueuedFollowupEditInComposer,
  followupEditAttachmentScope,
  followupEditQuoteScope,
  formatFailedSubmissionCopyText,
  MAX_QUEUED_FOLLOWUPS_PER_THREAD,
  recoverFailedTurnSubmission,
  removeQueuedFollowupFromComposer,
  reorderQueuedFollowupInComposer,
  resumePausedFollowupQueue,
  sendComposerFollowupNow,
  sendQueuedFollowupNow,
  useFollowupQueueStore,
} from "@/features/threads/submission";
import {
  buildThreadPromptHistory,
  extractAssistantTurnMarkdown,
  stepPromptHistory,
} from "@/features/threads/submission/turnHistory";
import {
  AssistantMessageRow,
  UserMessageRow,
} from "@/features/threads/turn/TurnMessageRows";
import i18n from "@/i18n";
import { serializePromptWithQuotes } from "@/lib/selection-quotes";
import {
  appToast,
  appToastManager,
  MAX_THREAD_DRAFTS,
  mountToastHost,
  TOAST_PERSISTENT_TIMEOUT_MS,
  unmountToastHost,
  useDraftStore,
  useSelectionQuoteStore,
} from "@/state";
import { installFakeTauriBridge } from "./support/fakeTauriBridge";
import {
  createCommandFailure,
  installTestTransports,
} from "./support/transportHarness";

function makeTurn(
  id: string,
  prompt: string,
  assistantTexts: string[],
  kind: Turn["kind"] = "standard",
): Turn {
  return {
    id,
    kind,
    ordinal: Number.parseInt(id, 10) || 1,
    instanceId: "claude",
    provider: "claude",
    modelId: null,
    status: "completed",
    permissionMode: "ask",
    prompt,
    response: assistantTexts.join("\n\n"),
    attachments: [],
    references: [],
    skills: [],
    items: assistantTexts.map((text, idx) => ({
      id: `item-${id}-${idx}`,
      kind: "assistant_text" as const,
      text,
      createdAt: 1_700_000_000_100 + idx,
    })),
    startedAt: 1_700_000_000_000,
    completedAt: 1_700_000_001_000,
    error: null,
    failure: null,
    checkpoint: null,
  };
}

function seedProjectionSnapshot(
  threadId: string,
  overrides: Partial<ThreadSnapshot> = {},
): void {
  const snapshot: ThreadSnapshot = {
    thread: {
      id: threadId,
      workspaceId: "ws-1",
      workspace: "/repo",
      worktreePath: null,
      worktreeBranch: null,
      executionRootAvailable: true,
      provider: {
        provider: "claude",
        instanceId: "claude",
        executablePath: null,
        serverUrl: null,
      },
      instanceId: "claude",
      instanceDisplayName: "Claude",
      instanceAccentColor: null,
      instanceDeleted: false,
      title: "Daily driver",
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
      createdAt: 1_000,
      updatedAt: 1_000,
    },
    seq: 5,
    turns: [],
    requests: [],
    plan: null,
    capabilities: null,
    notices: [],
    olderCursor: null,
    hasMoreHistory: false,
    totalTurnCount: 0,
    compactionStarting: false,
    queuedFollowups: [],
    followupPauseReason: null,
    pendingImmediateFollowupId: null,
    ...overrides,
  };
  threadProjectionStore.setState((state) => ({
    projections: {
      ...state.projections,
      [threadId]: {
        threadId,
        snapshot,
        status: "live",
        error: null,
        gapRecoveries: 0,
        itemDetails: {},
        itemDetailOrder: [],
        hasNewerHistory: false,
        newerCursor: null,
        loadingOlder: false,
        loadingNewer: false,
        historyError: null,
        anchoredTurnId: null,
        anchorNonce: 0,
      },
    },
    projectionOrder: [
      ...state.projectionOrder.filter((id) => id !== threadId),
      threadId,
    ],
  }));
}

function makeAttachment(id: string, fileName: string): ComposerAttachmentItem {
  return {
    id,
    stagedId: `staged-${id}`,
    fileName,
    mimeType: "image/png",
    sizeBytes: 2048,
    source: "picker",
    status: "ready",
    error: null,
    thumbnailDataUrl: null,
    retryInput: {
      kind: "localFile",
      path: `/tmp/${fileName}`,
      source: "picker",
    },
    order: 1,
  };
}

function makeFakeFollowupBackend(initial: QueuedFollowupItem[] = []) {
  let seq = initial.length + 1;
  let items = [...initial];
  let pauseReason: FollowupQueuePauseReason | null = null;
  let pendingImmediateItemId: string | null = null;
  const editingCalls: boolean[] = [];
  const enqueueInputs: EnqueueThreadFollowupInput[] = [];
  const updateCalls: Array<{
    itemId: string;
    input: UpdateThreadFollowupInput;
  }> = [];
  const removeCalls: string[] = [];
  const reorderCalls: Array<{
    itemId: string;
    direction: FollowupReorderDirection;
  }> = [];
  const promoteCalls: string[] = [];
  let resumeCalls = 0;

  const snapshot = (): ThreadFollowupQueueState => ({
    seq: 0,
    items: items.map((item) => ({ ...item })),
    pauseReason,
    pendingImmediateItemId,
  });

  return {
    editingCalls,
    enqueueInputs,
    updateCalls,
    removeCalls,
    reorderCalls,
    promoteCalls,
    getResumeCalls: () => resumeCalls,
    setPauseReason: (reason: FollowupQueuePauseReason | null) => {
      pauseReason = reason;
    },
    snapshot,
    handlers: {
      enqueueThreadFollowup: async ({
        input,
      }: {
        threadId: string;
        input: EnqueueThreadFollowupInput;
      }) => {
        enqueueInputs.push(input);
        if (items.length >= MAX_QUEUED_FOLLOWUPS_PER_THREAD) {
          throw createCommandFailure("followup_queue_full");
        }
        const id = `fq-${seq++}`;
        const created: QueuedFollowupItem = {
          id,
          prompt: input.prompt,
          richPromptJson: input.richPromptJson ?? null,
          references: input.references ?? [],
          skills: input.skills ?? [],
          attachments: input.attachments ?? [],
          createdAt: seq,
          updatedAt: seq,
        };
        items = [...items, created];
        if (input.sendNow) pendingImmediateItemId = id;
        return snapshot();
      },
      updateThreadFollowup: async ({
        itemId,
        input,
      }: {
        threadId: string;
        itemId: string;
        input: UpdateThreadFollowupInput;
      }) => {
        updateCalls.push({ itemId, input });
        if (!items.some((item) => item.id === itemId)) {
          throw createCommandFailure("followup_not_found");
        }
        items = items.map((item) =>
          item.id !== itemId
            ? item
            : {
                ...item,
                prompt: input.prompt,
                richPromptJson: input.richPromptJson ?? null,
                references: input.references ?? [],
                skills: input.skills ?? [],
                attachments: input.attachments ?? [],
                updatedAt: ++seq,
              },
        );
        return snapshot();
      },
      removeThreadFollowup: async ({
        itemId,
      }: {
        threadId: string;
        itemId: string;
      }) => {
        removeCalls.push(itemId);
        if (!items.some((item) => item.id === itemId)) {
          throw createCommandFailure("followup_not_found");
        }
        items = items.filter((item) => item.id !== itemId);
        if (pendingImmediateItemId === itemId) pendingImmediateItemId = null;
        return snapshot();
      },
      reorderThreadFollowup: async ({
        itemId,
        direction,
      }: {
        threadId: string;
        itemId: string;
        direction: FollowupReorderDirection;
      }) => {
        reorderCalls.push({ itemId, direction });
        const idx = items.findIndex((item) => item.id === itemId);
        const targetIdx = direction === "up" ? idx - 1 : idx + 1;
        if (idx >= 0 && targetIdx >= 0 && targetIdx < items.length) {
          const next = [...items];
          const [moved] = next.splice(idx, 1);
          if (moved) next.splice(targetIdx, 0, moved);
          items = next;
        }
        return snapshot();
      },
      promoteThreadFollowup: async ({
        itemId,
      }: {
        threadId: string;
        itemId: string;
      }) => {
        promoteCalls.push(itemId);
        pauseReason = null;
        pendingImmediateItemId = itemId;
        return snapshot();
      },
      resumeThreadFollowups: async () => {
        resumeCalls += 1;
        pauseReason = null;
        return snapshot();
      },
      setThreadFollowupEditing: async ({
        editing,
      }: {
        threadId: string;
        editing: boolean;
      }) => {
        editingCalls.push(editing);
        return snapshot();
      },
    },
  };
}

describe("daily-driver conversation & composer loop", () => {
  test("steps ↑/↓ through chronological prompt history and resets at bottom", () => {
    const history = buildThreadPromptHistory([
      makeTurn("1", "First prompt", ["Reply 1"]),
      makeTurn("2", "First prompt", ["Duplicate adjacent"]),
      makeTurn("3", "Compaction", [], "compaction"),
      makeTurn("4", "Second prompt", ["Reply 2"]),
    ]);
    expect(history).toEqual(["First prompt", "Second prompt"]);

    const s1 = stepPromptHistory(history, null, "up");
    expect(s1).toEqual({ cursor: 1, text: "Second prompt" });
    const s2 = stepPromptHistory(history, s1.cursor, "up");
    expect(s2).toEqual({ cursor: 0, text: "First prompt" });
    const s3 = stepPromptHistory(history, s2.cursor, "up");
    expect(s3).toEqual({ cursor: 0, text: "First prompt" });
    const s4 = stepPromptHistory(history, s3.cursor, "down");
    expect(s4).toEqual({ cursor: 1, text: "Second prompt" });
    const s5 = stepPromptHistory(history, s4.cursor, "down");
    expect(s5).toEqual({ cursor: null, text: "" });
  });

  test("extracts assistant Markdown and renders Copy Markdown + Edit & resend actions", () => {
    const turn = makeTurn("turn-copy", "Explain Rust lifetimes", [
      "## Summary",
      "Lifetimes prevent dangling references.",
    ]);
    expect(extractAssistantTurnMarkdown(turn)).toBe(
      "## Summary\n\nLifetimes prevent dangling references.",
    );

    const userHtml = renderToStaticMarkup(
      <I18nextProvider i18n={i18n}>
        <UserMessageRow
          text={turn.prompt}
          matches={[]}
          activeMatchIndex={-1}
          onEditAndResend={() => {}}
        />
      </I18nextProvider>,
    );
    expect(userHtml).toContain("copy-user-markdown-button");
    expect(userHtml).toContain("edit-resend-user-turn-button");

    const assistantHtml = renderToStaticMarkup(
      <I18nextProvider i18n={i18n}>
        <AssistantMessageRow
          threadId="t-1"
          turn={turn}
          hasPendingInteraction={false}
          canRetry={false}
          retryDisabled={false}
          onRetryTurn={() => {}}
          matches={[]}
          activeMatchIndex={-1}
        />
      </I18nextProvider>,
    );
    expect(assistantHtml).toContain("copy-assistant-markdown-button");
  });

  test("replaceEditorWithPlainText commits synchronously (discrete: true)", () => {
    const editor = createEditor({
      namespace: "composer-discrete-test",
      onError: (err) => {
        throw err;
      },
    });
    replaceEditorWithPlainText(editor, "Recalled prompt\nLine 2");
    expect(readEditorSnapshot(editor).text).toBe("Recalled prompt\nLine 2");
    replaceEditorWithPlainText(editor, "");
    expect(readEditorSnapshot(editor).text).toBe("");
  });

  test("allows re-hydrating a draft from SQLite after 64-thread LRU eviction", async () => {
    let getCalls = 0;
    const fakeBridge = installFakeTauriBridge();
    const restore = installTestTransports({
      agent: {
        getThreadDraft: async (threadId) => {
          getCalls += 1;
          return {
            threadId,
            prompt: `persisted-${threadId}`,
            richPromptJson: null,
            references: [],
            skills: [],
            isTruncated: false,
            updatedAt: 1_700_000_000_000,
          };
        },
        upsertThreadDraft: async (input) => ({
          threadId: input.threadId,
          prompt: input.prompt,
          richPromptJson: input.richPromptJson ?? null,
          references: input.references ?? [],
          skills: input.skills ?? [],
          isTruncated: false,
          updatedAt: 1_700_000_000_000,
        }),
        deleteThreadDraft: async () => true,
      },
    });
    try {
      useDraftStore.getState().reset();
      await useDraftStore.getState().hydrateThreadDraft("thread-evicted");
      expect(useDraftStore.getState().threadDrafts["thread-evicted"]).toBe(
        "persisted-thread-evicted",
      );
      expect(getCalls).toBe(1);

      for (let i = 0; i < MAX_THREAD_DRAFTS; i += 1) {
        useDraftStore
          .getState()
          .setThreadDraft(`thread-fill-${i}`, `draft ${i}`);
      }
      expect(
        useDraftStore.getState().threadDrafts["thread-evicted"],
      ).toBeUndefined();

      await useDraftStore.getState().hydrateThreadDraft("thread-evicted");
      expect(getCalls).toBe(2);
      expect(useDraftStore.getState().threadDrafts["thread-evicted"]).toBe(
        "persisted-thread-evicted",
      );
    } finally {
      useFollowupQueueStore.getState().reset();
      useDraftStore.getState().reset();
      restore();
      fakeBridge.restore();
    }
  });

  test("enqueues via Runtime IPC, intercepts /compact, blocks unready attachments/switch, and handles followup_queue_full", async () => {
    const ref: WorkspaceReference = {
      relativePath: "src/main.rs",
      label: "main.rs",
      kind: "file",
    };
    const backend = makeFakeFollowupBackend();
    const fakeBridge = installFakeTauriBridge();
    const infoSpy = spyOn(appToast, "info");
    const restore = installTestTransports({
      agent: {
        ...backend.handlers,
        upsertThreadDraft: async (input) => ({
          threadId: input.threadId,
          prompt: input.prompt,
          richPromptJson: input.richPromptJson ?? null,
          references: input.references ?? [],
          skills: input.skills ?? [],
          isTruncated: false,
          updatedAt: 1_700_000_000_000,
        }),
        deleteThreadDraft: async () => true,
      },
    });
    const followupMessages = {
      providerSwitchBlocked: "switch blocked",
      attachmentsBlocked: "attachments blocked",
      queueFull: "queue full",
    };

    try {
      useFollowupQueueStore.getState().reset();
      useDraftStore.getState().reset();
      useComposerAttachmentStore.getState().resetAll();
      useSelectionQuoteStore.getState().reset();
      threadProjectionStore.getState().reset();
      const threadId = "t-ipc-queue";
      seedProjectionSnapshot(threadId);

      const compactCalls: Array<{
        instructions: string | null | undefined;
        fromSlash?: boolean;
      }> = [];
      let cleared = 0;
      const makeEditorHandle = (text: string, refs: WorkspaceReference[]) =>
        ({
          focus: () => {},
          clear: () => {
            cleared += 1;
          },
          setText: () => {},
          loadDraft: () => null,
          insertMentionTrigger: () => {},
          insertSlashTrigger: () => {},
          insertSkillTrigger: () => {},
          insertSkillMention: () => {},
          insertText: () => {},
          insertWorkspaceReference: () => {},
          applyReferenceValidations: () => 0,
          getSnapshot: () => ({
            text,
            editorStateJson: "{}",
            references: refs,
            skills: [],
            hasInvalidReferences: false,
          }),
        }) as const;

      await enqueueComposerFollowup({
        threadId,
        editorHandle: makeEditorHandle("/compact keep tests", []),
        hasPendingProviderSwitch: false,
        onCompact: async (instructions, opts) => {
          compactCalls.push({ instructions, fromSlash: opts?.fromSlash });
          return true;
        },
        messages: followupMessages,
      });
      expect(compactCalls).toEqual([
        { instructions: "keep tests", fromSlash: true },
      ]);
      expect(backend.enqueueInputs).toHaveLength(0);

      const stagingAtt: ComposerAttachmentItem = {
        ...makeAttachment("att-staging", "pending.png"),
        status: "staging",
      };
      useComposerAttachmentStore
        .getState()
        .replaceScopeItems(threadId, [stagingAtt]);
      await enqueueComposerFollowup({
        threadId,
        editorHandle: makeEditorHandle("Follow up", [ref]),
        hasPendingProviderSwitch: false,
        messages: followupMessages,
      });
      expect(useDraftStore.getState().threadSendErrors[threadId]).toBe(
        "attachments blocked",
      );

      const readyAtt = makeAttachment("att-ready", "ready.png");
      useComposerAttachmentStore
        .getState()
        .replaceScopeItems(threadId, [readyAtt]);
      await enqueueComposerFollowup({
        threadId,
        editorHandle: makeEditorHandle("Follow up", [ref]),
        hasPendingProviderSwitch: true,
        messages: followupMessages,
      });
      expect(useDraftStore.getState().threadSendErrors[threadId]).toBe(
        "switch blocked",
      );

      useSelectionQuoteStore.getState().appendQuote(threadId, {
        id: "q-1",
        text: "Quoted excerpt",
        sourceKind: "assistant",
      });
      const addedId = await enqueueComposerFollowup({
        threadId,
        editorHandle: makeEditorHandle("Check main.rs", [ref]),
        hasPendingProviderSwitch: false,
        messages: followupMessages,
      });
      expect(addedId).toBe("fq-1");
      expect(cleared).toBe(1);
      expect(backend.enqueueInputs[0]?.prompt).toBe(
        serializePromptWithQuotes("Check main.rs", [
          { id: "q-1", text: "Quoted excerpt", sourceKind: "assistant" },
        ]),
      );
      expect(backend.enqueueInputs[0]?.references).toEqual([ref]);
      expect(backend.enqueueInputs[0]?.attachments?.[0]?.id).toBe(
        "staged-att-ready",
      );
      expect(
        threadProjectionStore.getState().projections[threadId]?.snapshot?.seq,
      ).toBe(5);
      expect(
        threadProjectionStore.getState().projections[threadId]?.snapshot
          ?.queuedFollowups,
      ).toHaveLength(1);
      expect(
        useComposerAttachmentStore.getState().scopes[threadId] ?? [],
      ).toHaveLength(0);
      expect(
        useSelectionQuoteStore.getState().quotesByScope[threadId],
      ).toBeUndefined();

      // Fill up to MAX_QUEUED_FOLLOWUPS_PER_THREAD (64) and assert followup_queue_full toast keeps draft.
      for (let i = 1; i < MAX_QUEUED_FOLLOWUPS_PER_THREAD; i += 1) {
        useDraftStore.getState().setThreadDraft(threadId, `Msg ${i}`, null);
        await enqueueComposerFollowup({
          threadId,
          editorHandle: null,
          hasPendingProviderSwitch: false,
          messages: followupMessages,
        });
      }
      useDraftStore.getState().setThreadDraft(threadId, "Msg overflow", null);
      const overflowId = await enqueueComposerFollowup({
        threadId,
        editorHandle: null,
        hasPendingProviderSwitch: false,
        messages: followupMessages,
      });
      expect(overflowId).toBeNull();
      expect(infoSpy).toHaveBeenCalledWith("queue full");
      expect(useDraftStore.getState().threadDrafts[threadId]).toBe(
        "Msg overflow",
      );

      const fullControlsHtml = renderToStaticMarkup(
        <I18nextProvider i18n={i18n}>
          <TooltipProvider>
            <ComposerSubmitControls
              activity={{
                phase: "streaming",
                composerMode: "interactive",
                activeTurnRunning: true,
                activeTurnStopping: false,
                activeTurnInterruptible: true,
                composerEditable: true,
                composerPlusDisabled: false,
                attachmentsDisabled: false,
                canAcceptTurnSubmission: true,
                canInterrupt: true,
                isStopping: false,
                sendDisabled: true,
                showInteractionDock: false,
                showRecoveryBanner: false,
                canConfirmRecovery: false,
                canRetryLatestFailedTurn: false,
                retryDisabled: true,
                isArchived: false,
                isInstanceDeleted: false,
              }}
              isSubmitting={false}
              exitSettling={false}
              hasQueueableContent
              followupQueue={{
                items:
                  threadProjectionStore.getState().projections[threadId]
                    ?.snapshot?.queuedFollowups ?? [],
                editingSession: null,
                hasUnsentDraft: true,
                onEnqueue: () => {},
                onSendNowFromComposer: () => {},
                onEdit: () => {},
                onSaveEdit: () => {},
                onCancelEdit: () => {},
                onReorder: () => {},
                onRemove: () => {},
              }}
              onInterrupt={() => {}}
              onSend={() => {}}
            />
          </TooltipProvider>
        </I18nextProvider>,
      );
      expect(fullControlsHtml).not.toContain(
        'data-testid="queue-followup-button"',
      );
      expect(fullControlsHtml).toContain(
        'data-testid="send-now-followup-button"',
      );
    } finally {
      infoSpy.mockRestore();
      threadProjectionStore.getState().reset();
      useFollowupQueueStore.getState().reset();
      useDraftStore.getState().reset();
      useComposerAttachmentStore.getState().resetAll();
      useSelectionQuoteStore.getState().reset();
      restore();
      fakeBridge.restore();
    }
  });

  test("edits queued follow-ups in an isolated slot without cancelling claimed attachments and renders restarted pause state", async () => {
    const cancelledStagedIds: string[] = [];
    const quotedPrompt = serializePromptWithQuotes("Queued one", [
      { id: "q-orig", text: "Saved quote", sourceKind: "assistant" },
    ]);
    const item1: QueuedFollowupItem = {
      id: "fq-1",
      prompt: quotedPrompt,
      richPromptJson: null,
      references: [],
      skills: [],
      attachments: [
        {
          id: "claimed-1",
          fileName: "queued.png",
          mimeType: "image/png",
          sizeBytes: 2048,
          source: "picker",
          delivery: "path_reference",
          claimedPath: "/claimed/queued.png",
          thumbnailDataUrl: null,
        },
      ],
      createdAt: 1,
      updatedAt: 1,
    };
    const item2: QueuedFollowupItem = {
      id: "fq-2",
      prompt: "Queued two",
      richPromptJson: null,
      references: [],
      skills: [],
      attachments: [],
      createdAt: 2,
      updatedAt: 2,
    };
    const backend = makeFakeFollowupBackend([item1, item2]);
    backend.setPauseReason("restarted");
    const fakeBridge = installFakeTauriBridge();
    const restore = installTestTransports({
      agent: {
        ...backend.handlers,
        cancelStagedAttachment: async (stagedId) => {
          cancelledStagedIds.push(stagedId);
        },
        upsertThreadDraft: async (input) => ({
          threadId: input.threadId,
          prompt: input.prompt,
          richPromptJson: input.richPromptJson ?? null,
          references: input.references ?? [],
          skills: input.skills ?? [],
          isTruncated: false,
          updatedAt: 1_700_000_000_000,
        }),
        deleteThreadDraft: async () => true,
      },
    });

    try {
      useFollowupQueueStore.getState().reset();
      useDraftStore.getState().reset();
      useComposerAttachmentStore.getState().resetAll();
      useSelectionQuoteStore.getState().reset();
      threadProjectionStore.getState().reset();
      const threadId = "t-edit-slot";
      seedProjectionSnapshot(threadId, {
        queuedFollowups: [item1, item2],
        followupPauseReason: "restarted",
      });

      const editScope = followupEditAttachmentScope(threadId);
      const draftAtt = makeAttachment("att-draft", "draft.png");
      useDraftStore
        .getState()
        .setThreadDraft(threadId, "Unsent WIP draft", null);
      useComposerAttachmentStore
        .getState()
        .replaceScopeItems(threadId, [draftAtt]);

      expect(beginQueuedFollowupEdit({ threadId, itemId: "fq-1" })).toBe(true);
      expect(
        useSelectionQuoteStore.getState().resolveTargetQuoteScope(threadId),
      ).toBe(followupEditQuoteScope(threadId));
      expect(useDraftStore.getState().threadDrafts[threadId]).toBe(
        "Unsent WIP draft",
      );
      expect(
        useFollowupQueueStore.getState().editingByThread[threadId]?.draftText,
      ).toBe("Queued one");
      expect(
        useComposerAttachmentStore
          .getState()
          .scopes[editScope]?.map((a) => a.stagedId),
      ).toEqual(["claimed-1"]);
      expect(
        useSelectionQuoteStore.getState().quotesByScope[
          followupEditQuoteScope(threadId)
        ]?.[0]?.text,
      ).toBe("Saved quote");

      // Add a newly staged attachment in edit mode, then cancel: ONLY the new attachment is cancelled.
      const newEditAtt = makeAttachment("att-new", "new.png");
      useComposerAttachmentStore
        .getState()
        .replaceScopeItems(editScope, [
          ...(useComposerAttachmentStore.getState().scopes[editScope] ?? []),
          newEditAtt,
        ]);
      expect(
        await finishQueuedFollowupEditInComposer({
          threadId,
          mode: "cancel",
        }),
      ).toBe(true);
      expect(cancelledStagedIds).toEqual(["staged-att-new"]);
      expect(
        useSelectionQuoteStore.getState().resolveTargetQuoteScope(threadId),
      ).toBe(threadId);

      // Re-open edit and render QueuedFollowupsStrip verifying parsed quote badge & restarted copy.
      expect(beginQueuedFollowupEdit({ threadId, itemId: "fq-1" })).toBe(true);
      await i18n.changeLanguage("zh-CN");
      const stripHtml = renderToStaticMarkup(
        <I18nextProvider i18n={i18n}>
          <QueuedFollowupsStrip
            controls={{
              items:
                threadProjectionStore.getState().projections[threadId]?.snapshot
                  ?.queuedFollowups ?? [],
              editingSession:
                useFollowupQueueStore.getState().editingByThread[threadId] ??
                null,
              hasUnsentDraft: true,
              pauseReason: "restarted",
              onEnqueue: () => {},
              onSendNow: () => {},
              onResumeQueue: () => {},
              onEdit: () => {},
              onSaveEdit: () => {},
              onCancelEdit: () => {},
              onReorder: () => {},
              onRemove: () => {},
            }}
          />
        </I18nextProvider>,
      );
      expect(stripHtml).toContain(
        i18n.t("thread.queuedFollowupsPausedRestarted"),
      );
      expect(stripHtml).toContain(
        'data-testid="queued-followup-editing-banner"',
      );
      expect(stripHtml).toContain(
        'data-testid="queued-followup-attachments-fq-1"',
      );
      expect(stripHtml).toContain(
        'data-testid="queued-followup-send-now-fq-2"',
      );
      expect(stripHtml).not.toContain("```pamu-quote");

      // Saving an empty edit calls removeThreadFollowup and releases the edit lock if items remain.
      useFollowupQueueStore
        .getState()
        .updateEditingDraft(threadId, "   ", null);
      useComposerAttachmentStore.getState().replaceScopeItems(editScope, []);
      useSelectionQuoteStore
        .getState()
        .clearQuotes(followupEditQuoteScope(threadId));
      expect(
        await finishQueuedFollowupEditInComposer({
          threadId,
          mode: "save",
        }),
      ).toBe(true);
      expect(backend.removeCalls).toEqual(["fq-1"]);
      expect(backend.editingCalls.at(-1)).toBe(false);

      // Reorder, resume, promote, and sendComposerFollowupNow route through IPC.
      await reorderQueuedFollowupInComposer({
        threadId,
        itemId: "fq-2",
        direction: "up",
      });
      expect(backend.reorderCalls).toEqual([
        { itemId: "fq-2", direction: "up" },
      ]);
      await resumePausedFollowupQueue({ threadId });
      expect(backend.getResumeCalls()).toBe(1);
      await sendQueuedFollowupNow({
        threadId,
        itemId: "fq-2",
        activeTurnRunning: true,
        canInterrupt: true,
        isArchived: false,
        exitSettling: false,
        hasPendingRequests: false,
        hasPendingProviderSwitch: false,
      });
      expect(backend.promoteCalls).toEqual(["fq-2"]);
      useDraftStore.getState().setThreadDraft(threadId, "Urgent now", null);
      await sendComposerFollowupNow({
        threadId,
        activeTurnRunning: true,
        canInterrupt: true,
        isArchived: false,
        exitSettling: false,
        hasPendingRequests: false,
        hasPendingProviderSwitch: false,
        messages: {
          providerSwitchBlocked: "switch",
          attachmentsBlocked: "att",
          queueFull: "full",
        },
      });
      expect(backend.enqueueInputs.at(-1)).toMatchObject({
        prompt: "Urgent now",
        sendNow: true,
      });

      // Removing a missing item clears edit state cleanly on followup_not_found.
      beginQueuedFollowupEdit({ threadId, itemId: "fq-2" });
      await removeQueuedFollowupFromComposer({
        threadId,
        itemId: "fq-missing",
      });
      expect(
        useFollowupQueueStore.getState().editingByThread[threadId]
          ?.editingItemId,
      ).toBe("fq-2");
    } finally {
      threadProjectionStore.getState().reset();
      useFollowupQueueStore.getState().reset();
      useDraftStore.getState().reset();
      useComposerAttachmentStore.getState().resetAll();
      useSelectionQuoteStore.getState().reset();
      restore();
      fakeBridge.restore();
    }
  });

  test("recovers failed submissions losslessly into empty composer or preserves new draft with persistent copy Toast", () => {
    const fakeBridge = installFakeTauriBridge();
    const restore = installTestTransports({
      agent: {
        upsertThreadDraft: async (input) => ({
          threadId: input.threadId,
          prompt: input.prompt,
          richPromptJson: input.richPromptJson ?? null,
          references: input.references ?? [],
          skills: input.skills ?? [],
          isTruncated: false,
          updatedAt: 1_700_000_000_000,
        }),
        deleteThreadDraft: async () => true,
      },
    });
    const ref: WorkspaceReference = {
      relativePath: "src/app.ts",
      label: "app.ts",
      kind: "file",
    };
    const att = makeAttachment("att-fail", "trace.log");

    try {
      useDraftStore.getState().reset();
      useComposerAttachmentStore.getState().resetAll();
      appToast.dismissAll();

      const threadId = "t-recover";
      const payload = {
        prompt: "Inspect crash in [app.ts](./src/app.ts)",
        richDraft: { editorStateJson: '{"root":{}}', references: [ref] },
        references: [ref],
        attachments: [att],
      };

      const loadedPayloads: unknown[] = [];
      const restored = recoverFailedTurnSubmission({
        threadId,
        errorMessage: "Provider disconnected",
        toastMessage: "Send failed (Provider disconnected)",
        copyActionLabel: "Copy full message",
        payload,
        getEditorHandle: () => ({
          focus: () => {},
          clear: () => {},
          setText: () => {},
          loadDraft: (p) => {
            loadedPayloads.push(p);
            return {
              text: p.text,
              editorStateJson: payload.richDraft.editorStateJson,
              references: [ref],
              skills: [],
              hasInvalidReferences: false,
            };
          },
          insertMentionTrigger: () => {},
          insertSlashTrigger: () => {},
          insertSkillTrigger: () => {},
          insertSkillMention: () => {},
          insertText: () => {},
          insertWorkspaceReference: () => {},
          applyReferenceValidations: () => 0,
          getSnapshot: () => ({
            text: "",
            editorStateJson: "",
            references: [],
            skills: [],
            hasInvalidReferences: false,
          }),
        }),
      });
      expect(restored).toEqual({ action: "restored" });
      expect(useDraftStore.getState().threadDrafts[threadId]).toBe(
        payload.prompt,
      );
      expect(loadedPayloads).toHaveLength(1);

      useDraftStore
        .getState()
        .setThreadDraft(threadId, "My new follow-up", null);
      useComposerAttachmentStore.getState().replaceScopeItems(threadId, []);
      const copied: string[] = [];
      const emitted: Array<Parameters<typeof appToastManager.add>[0]> = [];
      mountToastHost();
      const addSpy = spyOn(appToastManager, "add").mockImplementation(
        (options) => {
          emitted.push(options);
          return "toast-id";
        },
      );
      try {
        const toasted = recoverFailedTurnSubmission({
          threadId,
          errorMessage: "Provider disconnected",
          toastMessage: "Send failed (Provider disconnected). Draft preserved.",
          copyActionLabel: "Copy full message",
          formatAttachmentsLabel: (names) => `[附件：${names}]`,
          payload,
          copyText: (text) => {
            copied.push(text);
          },
        });
        expect(toasted.action).toBe("toasted");
        const toastCall = emitted[emitted.length - 1];
        expect(toastCall?.timeout).toBe(TOAST_PERSISTENT_TIMEOUT_MS);
        toastCall?.data?.action?.onClick();
        expect(copied).toEqual([
          formatFailedSubmissionCopyText(
            payload,
            (names) => `[附件：${names}]`,
          ),
        ]);
      } finally {
        addSpy.mockRestore();
        unmountToastHost();
      }
    } finally {
      appToast.dismissAll();
      useDraftStore.getState().reset();
      useComposerAttachmentStore.getState().resetAll();
      restore();
      fakeBridge.restore();
    }
  });
});
