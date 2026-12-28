/**
 * Unit tests for composer and conversation daily-driver workflows:
 * Copy Markdown buttons, Edit-and-resend action, ↑/↓ prompt history recall,
 * bounded follow-up queue (per-thread and thread-key bounds), and SQLite draft re-hydration.
 */

import { describe, expect, spyOn, test } from "bun:test";
import type {
  Turn,
  WorkspaceReference,
  WorkspaceReferenceValidation,
} from "@pamu/contracts";
import { createEditor } from "lexical";
import { renderToStaticMarkup } from "react-dom/server";
import { I18nextProvider } from "react-i18next";
import { TooltipProvider } from "@/components/ui/tooltip";
import {
  type ComposerAttachmentItem,
  QueuedFollowupsStrip,
  useComposerAttachmentStore,
} from "@/features/threads/composer";
import { ComposerSubmitControls } from "@/features/threads/composer/ThreadComposerSlots";
import {
  $collectWorkspaceReferenceNodes,
  loadComposerPayloadIntoEditor,
  readEditorSnapshot,
  replaceEditorWithPlainText,
  WorkspaceReferenceNode,
} from "@/features/threads/composer-editor";
import {
  beginQueuedFollowupEdit,
  type DirectPromptSendOutcome,
  dequeueFollowup,
  enqueueComposerFollowup,
  enqueueFollowup,
  finishQueuedFollowupEditInComposer,
  flushQueuedFollowupOnTransition,
  followupEditAttachmentScope,
  followupEditQuoteScope,
  formatFailedSubmissionCopyText,
  MAX_QUEUED_FOLLOWUPS,
  MAX_QUEUED_THREADS,
  type QueuedFollowupItem,
  recoverFailedTurnSubmission,
  removeQueuedFollowup,
  removeQueuedFollowupFromComposer,
  reorderQueuedFollowup,
  reorderQueuedFollowupInComposer,
  resumePausedFollowupQueue,
  sendQueuedFollowupNow,
  useFollowupQueueStore,
} from "@/features/threads/submission";
import { sendComposerFollowupNow } from "@/features/threads/submission/followupQueueOperations";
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
import { installTestTransports } from "./support/transportHarness";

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
    queue: null,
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

  test("enforces bounded 16-item FIFO follow-up queue with enqueue, dequeue, and remove", () => {
    let queue: ReturnType<typeof enqueueFollowup>["queue"] = [];
    expect(enqueueFollowup(queue, "   ").added).toBe(false);

    for (let i = 0; i < MAX_QUEUED_FOLLOWUPS; i += 1) {
      const res = enqueueFollowup(queue, `follow-up ${i}`);
      expect(res.added).toBe(true);
      queue = res.queue;
    }
    expect(queue.length).toBe(MAX_QUEUED_FOLLOWUPS);

    // Rejects 17th item once cap is reached
    const overflow = enqueueFollowup(queue, "overflow");
    expect(overflow.added).toBe(false);
    expect(overflow.queue.length).toBe(MAX_QUEUED_FOLLOWUPS);

    // FIFO dequeue
    const popped = dequeueFollowup(queue);
    expect(popped.next?.text).toBe("follow-up 0");
    expect(popped.queue.length).toBe(MAX_QUEUED_FOLLOWUPS - 1);

    // Individual remove
    const targetId = popped.queue[0].id;
    const afterRemove = removeQueuedFollowup(popped.queue, targetId);
    expect(afterRemove.length).toBe(MAX_QUEUED_FOLLOWUPS - 2);
    expect(afterRemove.some((item) => item.id === targetId)).toBe(false);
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

  test("bounds followup queue map at MAX_QUEUED_THREADS and removes empty thread entries", () => {
    const store = useFollowupQueueStore.getState();
    store.reset();
    for (let i = 0; i < MAX_QUEUED_THREADS + 2; i += 1) {
      store.enqueue(`thread-${i}`, `msg ${i}`);
    }
    expect(
      Object.keys(useFollowupQueueStore.getState().queuesByThread).length,
    ).toBe(MAX_QUEUED_THREADS);
    expect(
      useFollowupQueueStore.getState().queuesByThread["thread-0"],
    ).toBeUndefined();
    expect(
      useFollowupQueueStore.getState().queuesByThread["thread-1"],
    ).toBeUndefined();
    expect(
      useFollowupQueueStore.getState().queuesByThread[
        `thread-${MAX_QUEUED_THREADS + 1}`
      ],
    ).toBeDefined();

    // Clearing a thread's queue drops its key completely.
    store.clearThread(`thread-${MAX_QUEUED_THREADS + 1}`);
    expect(
      useFollowupQueueStore.getState().queuesByThread[
        `thread-${MAX_QUEUED_THREADS + 1}`
      ],
    ).toBeUndefined();
    expect(
      Object.keys(useFollowupQueueStore.getState().queuesByThread).length,
    ).toBe(MAX_QUEUED_THREADS - 1);
    store.reset();
  });

  test("replaceEditorWithPlainText commits synchronously (discrete: true) so readEditorSnapshot immediately reads new text", () => {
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

  test("useFollowupQueueStore persists per-thread queues synchronously, supports requeueFront rollback, and enforces full cap", () => {
    useFollowupQueueStore.getState().reset();
    try {
      const added = useFollowupQueueStore
        .getState()
        .enqueue("thread-a", "First follow-up");
      expect(added).toMatchObject({ added: true, reason: undefined });
      expect(added.itemId).toBeTruthy();
      expect(
        useFollowupQueueStore.getState().queuesByThread["thread-a"]?.[0]?.text,
      ).toBe("First follow-up");

      // Dequeue + rollback on failed send preserves order at the head of the queue.
      useFollowupQueueStore.getState().enqueue("thread-a", "Second follow-up");
      const popped = useFollowupQueueStore.getState().dequeue("thread-a");
      expect(popped?.text).toBe("First follow-up");
      if (popped) {
        useFollowupQueueStore.getState().requeueFront("thread-a", popped);
      }
      expect(
        useFollowupQueueStore
          .getState()
          .queuesByThread["thread-a"]?.map((item) => item.text),
      ).toEqual(["First follow-up", "Second follow-up"]);

      // Fill to cap and verify reason === "full".
      for (let i = 2; i < MAX_QUEUED_FOLLOWUPS; i += 1) {
        expect(
          useFollowupQueueStore.getState().enqueue("thread-a", `msg-${i}`)
            .added,
        ).toBe(true);
      }
      expect(
        useFollowupQueueStore.getState().enqueue("thread-a", "overflow"),
      ).toEqual({ added: false, reason: "full" });
    } finally {
      useFollowupQueueStore.getState().reset();
    }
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
            isTruncated: false,
            updatedAt: 1_700_000_000_000,
          };
        },
        upsertThreadDraft: async (input) => ({
          threadId: input.threadId,
          prompt: input.prompt,
          richPromptJson: input.richPromptJson ?? null,
          references: input.references ?? [],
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

      // Push MAX_THREAD_DRAFTS newer threads to evict `thread-evicted` from memory.
      for (let i = 0; i < MAX_THREAD_DRAFTS; i += 1) {
        useDraftStore
          .getState()
          .setThreadDraft(`thread-fill-${i}`, `draft ${i}`);
      }
      expect(
        useDraftStore.getState().threadDrafts["thread-evicted"],
      ).toBeUndefined();

      // Reopening the evicted thread must re-hydrate from SQLite rather than staying stuck as hydrated.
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

  test("preserves structured references, intercepts /compact, blocks attachments/switch, and gates auto-dequeue on hydrated completion", async () => {
    const ref: WorkspaceReference = {
      relativePath: "src/main.rs",
      label: "main.rs",
      kind: "file",
    };
    const fakeBridge = installFakeTauriBridge();
    const restore = installTestTransports({
      agent: {
        upsertThreadDraft: async (input) => ({
          threadId: input.threadId,
          prompt: input.prompt,
          richPromptJson: input.richPromptJson ?? null,
          references: input.references ?? [],
          isTruncated: false,
          updatedAt: 1_700_000_000_000,
        }),
        deleteThreadDraft: async () => true,
      },
    });
    const followupMessages = {
      providerSwitchBlocked: "thread.followupProviderSwitchBlocked",
      attachmentsBlocked: "thread.followupAttachmentsBlocked",
      queueFull: "thread.followupQueueFull",
    };

    try {
      useFollowupQueueStore.getState().reset();
      useDraftStore.getState().reset();

      // Store preserves references through enqueue, dequeue, and requeueFront, and bounds busy flags.
      const queuedRes = enqueueFollowup(
        [],
        "Review file",
        MAX_QUEUED_FOLLOWUPS,
        [ref],
      );
      expect(queuedRes.added).toBe(true);
      expect(queuedRes.queue[0]?.references).toEqual([ref]);

      for (let i = 0; i < MAX_QUEUED_THREADS + 2; i += 1) {
        useFollowupQueueStore.getState().setThreadBusy(`busy-${i}`, true);
      }
      expect(
        Object.keys(useFollowupQueueStore.getState().wasBusyByThread).length,
      ).toBe(MAX_QUEUED_THREADS);
      useFollowupQueueStore.getState().reset();

      // `/compact focus` while running delegates to onCompact instead of queueing.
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

      enqueueComposerFollowup({
        threadId: "t-queue",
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
      expect(
        useFollowupQueueStore.getState().queuesByThread["t-queue"],
      ).toBeUndefined();

      // Unready (staging) attachments and pending provider switches block queuing with error banner.
      const stagingAtt: ComposerAttachmentItem = {
        id: "att-staging",
        stagedId: "staged-att-staging",
        fileName: "pending.png",
        mimeType: "image/png",
        sizeBytes: 1024,
        source: "picker",
        status: "staging",
        error: null,
        thumbnailDataUrl: null,
        retryInput: {
          kind: "localFile",
          path: "/tmp/pending.png",
          source: "picker",
        },
        order: 1,
      };
      const readyAtt: ComposerAttachmentItem = {
        ...stagingAtt,
        id: "att-ready",
        stagedId: "staged-att-ready",
        fileName: "ready.png",
        status: "ready",
      };
      useDraftStore.getState().setThreadDraft("t-queue", "Follow up", null);
      useComposerAttachmentStore
        .getState()
        .replaceScopeItems("t-queue", [stagingAtt]);
      enqueueComposerFollowup({
        threadId: "t-queue",
        editorHandle: makeEditorHandle("Follow up", [ref]),
        hasPendingProviderSwitch: false,
        messages: followupMessages,
      });
      expect(useDraftStore.getState().threadSendErrors["t-queue"]).toBe(
        "thread.followupAttachmentsBlocked",
      );
      expect(
        useFollowupQueueStore.getState().queuesByThread["t-queue"],
      ).toBeUndefined();

      useComposerAttachmentStore
        .getState()
        .replaceScopeItems("t-queue", [readyAtt]);
      enqueueComposerFollowup({
        threadId: "t-queue",
        editorHandle: makeEditorHandle("Follow up", [ref]),
        hasPendingProviderSwitch: true,
        messages: followupMessages,
      });
      expect(useDraftStore.getState().threadSendErrors["t-queue"]).toBe(
        "thread.followupProviderSwitchBlocked",
      );

      // Valid queued message preserves references + ready attachments and clears active draft/scope without deleting disk files.
      enqueueComposerFollowup({
        threadId: "t-queue",
        editorHandle: makeEditorHandle("Check [main.rs](./src/main.rs)", [ref]),
        hasPendingProviderSwitch: false,
        messages: followupMessages,
      });
      expect(cleared).toBe(1);
      expect(
        useDraftStore.getState().threadSendErrors["t-queue"],
      ).toBeUndefined();
      expect(
        useComposerAttachmentStore.getState().scopes["t-queue"] ?? [],
      ).toHaveLength(0);
      expect(
        useFollowupQueueStore.getState().queuesByThread["t-queue"]?.[0],
      ).toMatchObject({
        text: "Check [main.rs](./src/main.rs)",
        references: [ref],
        attachments: [readyAtt],
      });

      // Unhydrated render does not clear store `wasBusyByThread` or auto-dispatch.
      useFollowupQueueStore.getState().setThreadBusy("t-queue", true);
      const sentCalls: Array<{
        prompt: string;
        refs: readonly WorkspaceReference[];
      }> = [];
      let resolveFirstSend!: (outcome: DirectPromptSendOutcome) => void;
      flushQueuedFollowupOnTransition({
        threadId: "t-queue",
        turns: [],
        snapshotHydrated: false,
        activeTurnRunning: false,
        isArchived: false,
        exitSettling: false,
        hasPendingRequests: false,
        hasPendingProviderSwitch: false,
        queuedCount: 1,
        onSendDirectPrompt: async (prompt, refs = []) => {
          sentCalls.push({ prompt, refs });
          return { status: "sent" };
        },
      });
      expect(useFollowupQueueStore.getState().wasBusyByThread["t-queue"]).toBe(
        true,
      );
      expect(sentCalls).toHaveLength(0);

      // Blocked hydrated dispatch requeues item at head and releases dispatch lock.
      flushQueuedFollowupOnTransition({
        threadId: "t-queue",
        turns: [makeTurn("1", "Prev", ["Done"])],
        snapshotHydrated: true,
        activeTurnRunning: false,
        isArchived: false,
        exitSettling: false,
        hasPendingRequests: false,
        hasPendingProviderSwitch: false,
        queuedCount: 1,
        onSendDirectPrompt: (prompt, refs = []) => {
          sentCalls.push({ prompt, refs });
          return new Promise<DirectPromptSendOutcome>((resolve) => {
            resolveFirstSend = resolve;
          });
        },
      });
      expect(sentCalls).toEqual([
        { prompt: "Check [main.rs](./src/main.rs)", refs: [ref] },
      ]);
      expect(
        useFollowupQueueStore.getState().dispatchingThreads["t-queue"],
      ).toBe(true);

      resolveFirstSend({ status: "blocked" });
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(
        useFollowupQueueStore.getState().dispatchingThreads["t-queue"],
      ).toBeUndefined();
      expect(
        useFollowupQueueStore.getState().queuesByThread["t-queue"]?.[0]
          ?.references,
      ).toEqual([ref]);

      // Transient blockers preserve `wasBusyByThread` so clearing them flushes automatically.
      useFollowupQueueStore.getState().setThreadBusy("t-queue", true);
      flushQueuedFollowupOnTransition({
        threadId: "t-queue",
        turns: [makeTurn("1", "Prev", ["Done"])],
        snapshotHydrated: true,
        activeTurnRunning: false,
        isArchived: false,
        exitSettling: false,
        hasPendingRequests: true,
        hasPendingProviderSwitch: false,
        queuedCount: 1,
        onSendDirectPrompt: async (prompt, refs = []) => {
          sentCalls.push({ prompt, refs });
          return { status: "sent" };
        },
      });
      expect(sentCalls).toHaveLength(1);
      expect(useFollowupQueueStore.getState().wasBusyByThread["t-queue"]).toBe(
        true,
      );

      flushQueuedFollowupOnTransition({
        threadId: "t-queue",
        turns: [makeTurn("1", "Prev", ["Done"])],
        snapshotHydrated: true,
        activeTurnRunning: false,
        isArchived: false,
        exitSettling: false,
        hasPendingRequests: false,
        hasPendingProviderSwitch: true,
        queuedCount: 1,
        onSendDirectPrompt: async (prompt, refs = []) => {
          sentCalls.push({ prompt, refs });
          return { status: "sent" };
        },
      });
      expect(sentCalls).toHaveLength(1);
      expect(useFollowupQueueStore.getState().wasBusyByThread["t-queue"]).toBe(
        true,
      );

      flushQueuedFollowupOnTransition({
        threadId: "t-queue",
        turns: [makeTurn("1", "Prev", ["Done"])],
        snapshotHydrated: true,
        activeTurnRunning: false,
        isArchived: false,
        exitSettling: false,
        hasPendingRequests: false,
        hasPendingProviderSwitch: false,
        queuedCount: 1,
        onSendDirectPrompt: async (prompt, refs = []) => {
          sentCalls.push({ prompt, refs });
          return { status: "sent" };
        },
      });
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(sentCalls).toHaveLength(2);
      expect(
        useFollowupQueueStore.getState().wasBusyByThread["t-queue"],
      ).toBeUndefined();
      expect(
        useFollowupQueueStore.getState().queuesByThread["t-queue"],
      ).toBeUndefined();

      // Empty turns or non-completed lastTurn do not dispatch and clear busy state.
      useFollowupQueueStore.getState().enqueue("t-queue", "Wait for turn");
      useFollowupQueueStore.getState().setThreadBusy("t-queue", true);
      flushQueuedFollowupOnTransition({
        threadId: "t-queue",
        turns: [],
        snapshotHydrated: true,
        activeTurnRunning: false,
        isArchived: false,
        exitSettling: false,
        hasPendingRequests: false,
        hasPendingProviderSwitch: false,
        queuedCount: 1,
        onSendDirectPrompt: async (prompt, refs = []) => {
          sentCalls.push({ prompt, refs });
          return { status: "sent" };
        },
      });
      expect(sentCalls).toHaveLength(2);
      expect(
        useFollowupQueueStore.getState().wasBusyByThread["t-queue"],
      ).toBeUndefined();

      useFollowupQueueStore.getState().setThreadBusy("t-queue", true);
      flushQueuedFollowupOnTransition({
        threadId: "t-queue",
        turns: [{ ...makeTurn("2", "Prev", []), status: "failed" }],
        snapshotHydrated: true,
        activeTurnRunning: false,
        isArchived: false,
        exitSettling: false,
        hasPendingRequests: false,
        hasPendingProviderSwitch: false,
        queuedCount: 1,
        onSendDirectPrompt: async (prompt, refs = []) => {
          sentCalls.push({ prompt, refs });
          return { status: "sent" };
        },
      });
      expect(sentCalls).toHaveLength(2);
      expect(
        useFollowupQueueStore.getState().wasBusyByThread["t-queue"],
      ).toBeUndefined();
    } finally {
      useFollowupQueueStore.getState().reset();
      useDraftStore.getState().reset();
      useComposerAttachmentStore.getState().resetAll();
      restore();
      fakeBridge.restore();
    }
  });

  test("reorders queued follow-ups, edits in an isolated slot without overwriting unsent draft/attachments, and renders QueuedFollowupsStrip controls", async () => {
    const fakeBridge = installFakeTauriBridge();
    const cancelledStagedIds: string[] = [];
    const restore = installTestTransports({
      agent: {
        cancelStagedAttachment: async (stagedId) => {
          cancelledStagedIds.push(stagedId);
        },
        upsertThreadDraft: async (input) => ({
          threadId: input.threadId,
          prompt: input.prompt,
          richPromptJson: input.richPromptJson ?? null,
          references: input.references ?? [],
          isTruncated: false,
          updatedAt: 1_700_000_000_000,
        }),
        deleteThreadDraft: async () => true,
      },
    });
    const makeAttachment = (
      id: string,
      fileName: string,
    ): ComposerAttachmentItem => ({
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
    });

    try {
      useFollowupQueueStore.getState().reset();
      useDraftStore.getState().reset();
      useComposerAttachmentStore.getState().resetAll();

      const threadId = "t-edit-slot";
      const draftAtt = makeAttachment("att-draft", "draft.png");
      const queuedAtt = makeAttachment("att-queued", "queued.png");

      // Pure reorder swaps adjacent items and safely no-ops at boundaries.
      const baseQueue: QueuedFollowupItem[] = [
        { id: "q1", text: "First" },
        { id: "q2", text: "Second" },
        { id: "q3", text: "Third" },
      ];
      expect(
        reorderQueuedFollowup(baseQueue, "q1", "up").map((i) => i.id),
      ).toEqual(["q1", "q2", "q3"]);
      expect(
        reorderQueuedFollowup(baseQueue, "q2", "up").map((i) => i.id),
      ).toEqual(["q2", "q1", "q3"]);
      expect(
        reorderQueuedFollowup(baseQueue, "q2", "down").map((i) => i.id),
      ).toEqual(["q1", "q3", "q2"]);

      // Seed 2 queued follow-ups (one carrying a staged attachment) and reorder in store.
      useFollowupQueueStore
        .getState()
        .enqueue(threadId, "Queued one", [], { attachments: [queuedAtt] });
      useFollowupQueueStore.getState().enqueue(threadId, "Queued two");
      const initialItems =
        useFollowupQueueStore.getState().queuesByThread[threadId] ?? [];
      expect(initialItems).toHaveLength(2);
      const firstId = initialItems[0]?.id as string;
      const secondId = initialItems[1]?.id as string;
      useFollowupQueueStore.getState().reorder(threadId, secondId, "up");
      expect(
        useFollowupQueueStore
          .getState()
          .queuesByThread[threadId]?.map((item) => item.id),
      ).toEqual([secondId, firstId]);

      // User has an unsent draft + attachment in composer before clicking Edit on `firstId`.
      const editScope = followupEditAttachmentScope(threadId);
      useDraftStore
        .getState()
        .setThreadDraft(threadId, "Unsent WIP draft", null);
      useComposerAttachmentStore
        .getState()
        .replaceScopeItems(threadId, [draftAtt]);

      expect(
        beginQueuedFollowupEdit({
          threadId,
          itemId: firstId,
        }),
      ).toBe(true);
      // Real unsent draft & attachments stay 100% untouched (never overwritten in draftStore/SQLite).
      expect(useDraftStore.getState().threadDrafts[threadId]).toBe(
        "Unsent WIP draft",
      );
      expect(
        useComposerAttachmentStore
          .getState()
          .scopes[threadId]?.map((a) => a.id),
      ).toEqual(["att-draft"]);
      expect(
        useFollowupQueueStore.getState().editingByThread[threadId]?.draftText,
      ).toBe("Queued one");
      expect(
        useComposerAttachmentStore
          .getState()
          .scopes[editScope]?.map((a) => a.id),
      ).toEqual(["att-queued"]);
      expect(cancelledStagedIds).toEqual([]);

      // Removing a queued item's original attachment while editing defers disk deletion; Cancel keeps it intact.
      useComposerAttachmentStore
        .getState()
        .removeAttachment(editScope, "att-queued");
      expect(cancelledStagedIds).toEqual([]);
      expect(
        finishQueuedFollowupEditInComposer({
          threadId,
          mode: "cancel",
        }),
      ).toBe(true);
      expect(cancelledStagedIds).toEqual([]);
      expect(
        useFollowupQueueStore
          .getState()
          .queuesByThread[threadId]?.find((item) => item.id === firstId)
          ?.attachments?.map((a) => a.id),
      ).toEqual(["att-queued"]);

      // Re-open edit on `firstId`, then switch directly to `secondId` without disturbing the unsent draft.
      expect(beginQueuedFollowupEdit({ threadId, itemId: firstId })).toBe(true);
      expect(
        beginQueuedFollowupEdit({
          threadId,
          itemId: secondId,
        }),
      ).toBe(true);
      expect(
        useFollowupQueueStore.getState().editingByThread[threadId]?.draftText,
      ).toBe("Queued two");
      expect(useDraftStore.getState().threadDrafts[threadId]).toBe(
        "Unsent WIP draft",
      );

      // Render QueuedFollowupsStrip in zh-CN verifying edit banner, attachment badge, and action controls.
      await i18n.changeLanguage("zh-CN");
      const stripHtml = renderToStaticMarkup(
        <I18nextProvider i18n={i18n}>
          <QueuedFollowupsStrip
            controls={{
              items:
                useFollowupQueueStore.getState().queuesByThread[threadId] ?? [],
              editingSession:
                useFollowupQueueStore.getState().editingByThread[threadId] ??
                null,
              hasUnsentDraft: true,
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
        'data-testid="queued-followup-editing-banner"',
      );
      expect(stripHtml).toContain(
        `data-testid="queued-followup-send-now-${firstId}"`,
      );
      expect(stripHtml).toContain(
        `data-testid="queued-followup-up-${firstId}"`,
      );
      expect(stripHtml).toContain(
        `data-testid="queued-followup-down-${firstId}"`,
      );
      expect(stripHtml).not.toContain(
        `data-testid="queued-followup-edit-${secondId}"`,
      );
      expect(stripHtml).toContain(
        `data-testid="queued-followup-edit-${firstId}"`,
      );
      expect(stripHtml).toContain(
        `data-testid="queued-followup-remove-${firstId}"`,
      );
      expect(stripHtml).toContain(
        `data-testid="queued-followup-attachments-${firstId}"`,
      );
      expect(stripHtml).not.toContain("待发送队列（");

      // Attempting to save while an attachment is still staging blocks save cleanly without cancelling staging.
      useComposerAttachmentStore
        .getState()
        .replaceScopeItems(editScope, [
          { ...makeAttachment("att-busy", "busy.png"), status: "staging" },
        ]);
      expect(
        finishQueuedFollowupEditInComposer({
          threadId,
          mode: "save",
          attachmentsNotReadyMessage: "Wait for staging",
        }),
      ).toBe(false);
      expect(useDraftStore.getState().threadSendErrors[threadId]).toBe(
        "Wait for staging",
      );
      useComposerAttachmentStore.getState().replaceScopeItems(editScope, []);

      // Modify edited text in isolated edit slot and save: updates queued item while real draft stays untouched.
      useFollowupQueueStore
        .getState()
        .updateEditingDraft(threadId, "Queued two edited", null);
      expect(
        finishQueuedFollowupEditInComposer({
          threadId,
          mode: "save",
        }),
      ).toBe(true);
      expect(
        useFollowupQueueStore
          .getState()
          .queuesByThread[threadId]?.find((item) => item.id === secondId)?.text,
      ).toBe("Queued two edited");
      expect(useDraftStore.getState().threadDrafts[threadId]).toBe(
        "Unsent WIP draft",
      );
      expect(
        useComposerAttachmentStore
          .getState()
          .scopes[threadId]?.map((a) => a.id),
      ).toEqual(["att-draft"]);

      // Removing `firstId` (which owns `att-queued`) cleans up its owned staged file while keeping unsent draft untouched.
      beginQueuedFollowupEdit({ threadId, itemId: firstId });
      removeQueuedFollowupFromComposer({ threadId, itemId: firstId });
      expect(
        useFollowupQueueStore.getState().editingByThread[threadId],
      ).toBeUndefined();
      expect(useDraftStore.getState().threadDrafts[threadId]).toBe(
        "Unsent WIP draft",
      );
      expect(
        useComposerAttachmentStore
          .getState()
          .scopes[threadId]?.map((a) => a.id),
      ).toEqual(["att-draft"]);
      expect(cancelledStagedIds).toEqual(["staged-att-queued"]);
    } finally {
      useFollowupQueueStore.getState().reset();
      useDraftStore.getState().reset();
      useComposerAttachmentStore.getState().resetAll();
      restore();
      fakeBridge.restore();
    }
  });

  test("reflows invalid-reference queued follow-ups into editor with red invalid chips and resumes on save", async () => {
    const fakeBridge = installFakeTauriBridge();
    const restore = installTestTransports({
      agent: {
        upsertThreadDraft: async (input) => ({
          threadId: input.threadId,
          prompt: input.prompt,
          richPromptJson: input.richPromptJson ?? null,
          references: input.references ?? [],
          isTruncated: false,
          updatedAt: 1_700_000_000_000,
        }),
        deleteThreadDraft: async () => true,
      },
    });
    const staleRef: WorkspaceReference = {
      relativePath: "src/deleted.ts",
      label: "deleted.ts",
      kind: "file",
    };
    const validations: WorkspaceReferenceValidation[] = [
      {
        relativePath: "src/deleted.ts",
        valid: false,
        kind: null,
        issue: "missing",
      },
    ];

    try {
      useFollowupQueueStore.getState().reset();
      useDraftStore.getState().reset();
      useComposerAttachmentStore.getState().resetAll();

      const editor = createEditor({
        namespace: "reflow-invalid-ref-test",
        nodes: [WorkspaceReferenceNode],
        onError: (err) => {
          throw err;
        },
      });
      const editorHandle = {
        focus: () => {},
        clear: () => replaceEditorWithPlainText(editor, ""),
        setText: (text: string) => replaceEditorWithPlainText(editor, text),
        loadDraft: (
          payload: Parameters<typeof loadComposerPayloadIntoEditor>[1],
        ) => loadComposerPayloadIntoEditor(editor, payload).snapshot,
        insertMentionTrigger: () => {},
        insertSlashTrigger: () => {},
        insertSkillTrigger: () => {},
        insertSkillMention: () => {},
        insertText: () => {},
        insertWorkspaceReference: () => {},
        applyReferenceValidations: () => 0,
        getSnapshot: () => readEditorSnapshot(editor),
      };

      const threadId = "t-reflow";
      replaceEditorWithPlainText(editor, "Keep my unsent text");
      useDraftStore
        .getState()
        .setThreadDraft(threadId, "Keep my unsent text", null);
      useFollowupQueueStore
        .getState()
        .enqueue(threadId, "Check [deleted.ts](./src/deleted.ts)", [staleRef]);
      useFollowupQueueStore.getState().enqueue(threadId, "Second valid item");
      useFollowupQueueStore.getState().setThreadBusy(threadId, true);

      let reflowedItemId: string | null = null;
      flushQueuedFollowupOnTransition({
        threadId,
        turns: [makeTurn("1", "Prev", ["Done"])],
        snapshotHydrated: true,
        activeTurnRunning: false,
        isArchived: false,
        exitSettling: false,
        hasPendingRequests: false,
        hasPendingProviderSwitch: false,
        queuedCount: 2,
        onSendDirectPrompt: async () => ({
          status: "invalid_references",
          invalidCount: 1,
          validations,
        }),
        onInvalidQueuedItem: (item, count, failedValidations) => {
          reflowedItemId = item.id;
          beginQueuedFollowupEdit({
            threadId,
            itemId: item.id,
            editorHandle,
            invalidValidations: failedValidations,
            invalidErrorMessage: `Blocked ${count} invalid reference`,
          });
        },
      });
      await new Promise((resolve) => setTimeout(resolve, 0));

      expect(reflowedItemId).not.toBeNull();
      const targetReflowId = reflowedItemId as unknown as string;
      // Real unsent draft stays untouched in draftStore while editing slot holds the invalid item.
      expect(useDraftStore.getState().threadDrafts[threadId]).toBe(
        "Keep my unsent text",
      );
      expect(
        useFollowupQueueStore.getState().pausedOnInvalidRefByThread[threadId],
      ).toBe(targetReflowId);
      expect(useDraftStore.getState().threadSendErrors[threadId]).toBe(
        "Blocked 1 invalid reference",
      );

      // Verify the Lexical editor reconstructed the atomic chip and marked it invalid ("missing").
      const chipIssue = editor.getEditorState().read(() => {
        const nodes = $collectWorkspaceReferenceNodes();
        expect(nodes).toHaveLength(1);
        return nodes[0]?.getInvalidIssue() ?? null;
      });
      expect(chipIssue).toBe("missing");
      expect(readEditorSnapshot(editor).hasInvalidReferences).toBe(true);

      // Cancelling edit reloads the real unsent draft while remembering paused state (no stranded queue on later repair).
      expect(
        finishQueuedFollowupEditInComposer({
          threadId,
          mode: "cancel",
          editorHandle,
        }),
      ).toBe(true);
      expect(readEditorSnapshot(editor).text).toBe("Keep my unsent text");
      expect(
        useFollowupQueueStore.getState().pausedOnInvalidRefByThread[threadId],
      ).toBe(targetReflowId);

      // Re-opening and saving repairs the paused item and re-arms idle flush even after a prior cancel.
      expect(
        beginQueuedFollowupEdit({
          threadId,
          itemId: targetReflowId,
          editorHandle,
        }),
      ).toBe(true);
      replaceEditorWithPlainText(editor, "Check without stale file");
      expect(
        finishQueuedFollowupEditInComposer({
          threadId,
          mode: "save",
          editorHandle,
          resumeIdleAfterInvalidSave: true,
        }),
      ).toBe(true);
      expect(useDraftStore.getState().threadDrafts[threadId]).toBe(
        "Keep my unsent text",
      );
      expect(readEditorSnapshot(editor).text).toBe("Keep my unsent text");
      expect(useFollowupQueueStore.getState().wasBusyByThread[threadId]).toBe(
        true,
      );

      // Removing a paused invalid head item when valid items remain also re-arms flush (never strands queue).
      useFollowupQueueStore.getState().setThreadBusy(threadId, false);
      useFollowupQueueStore
        .getState()
        .markInvalidRefPause(threadId, targetReflowId);
      removeQueuedFollowupFromComposer({
        threadId,
        itemId: targetReflowId,
        editorHandle,
        resumeIdleIfPaused: true,
      });
      expect(useFollowupQueueStore.getState().wasBusyByThread[threadId]).toBe(
        true,
      );

      // Reordering a valid item ahead of a paused invalid item also re-arms idle flush.
      const remainingHeadId =
        useFollowupQueueStore.getState().queuesByThread[threadId]?.[0]?.id ??
        "";
      useFollowupQueueStore.getState().enqueue(threadId, "Third valid item");
      const thirdId =
        useFollowupQueueStore.getState().queuesByThread[threadId]?.[1]?.id ??
        "";
      useFollowupQueueStore.getState().setThreadBusy(threadId, false);
      useFollowupQueueStore
        .getState()
        .markInvalidRefPause(threadId, remainingHeadId);
      reorderQueuedFollowupInComposer({
        threadId,
        itemId: thirdId,
        direction: "up",
        resumeIdleIfPaused: true,
      });
      expect(useFollowupQueueStore.getState().wasBusyByThread[threadId]).toBe(
        true,
      );
    } finally {
      useFollowupQueueStore.getState().reset();
      useDraftStore.getState().reset();
      useComposerAttachmentStore.getState().resetAll();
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
    const att: ComposerAttachmentItem = {
      id: "att-fail",
      stagedId: "staged-fail",
      fileName: "trace.log",
      mimeType: "text/plain",
      sizeBytes: 512,
      source: "picker",
      status: "ready",
      error: null,
      thumbnailDataUrl: null,
      retryInput: {
        kind: "localFile",
        path: "/tmp/trace.log",
        source: "picker",
      },
      order: 1,
    };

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

      // Case 1: Composer is empty -> losslessly restores text, richDraft, references, and attachments.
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
      expect(useDraftStore.getState().threadRichDrafts[threadId]).toEqual(
        payload.richDraft,
      );
      expect(
        useComposerAttachmentStore
          .getState()
          .scopes[threadId]?.map((item) => item.id),
      ).toEqual(["att-fail"]);
      expect(useDraftStore.getState().threadSendErrors[threadId]).toBe(
        "Provider disconnected",
      );
      expect(loadedPayloads).toHaveLength(1);

      // Case 1b: Thread unmounted in flight (null handle, null richDraft) still retains references for remount reconstruction.
      useDraftStore.getState().setThreadDraft(threadId, "", null);
      useComposerAttachmentStore.getState().replaceScopeItems(threadId, []);
      const unmountedRestored = recoverFailedTurnSubmission({
        threadId,
        errorMessage: "Provider disconnected",
        toastMessage: "Send failed",
        copyActionLabel: "Copy full message",
        payload: { ...payload, richDraft: null },
        getEditorHandle: () => null,
      });
      expect(unmountedRestored).toEqual({ action: "restored" });
      expect(
        useDraftStore.getState().threadRichDrafts[threadId]?.references,
      ).toEqual([ref]);

      // Case 2: User already wrote a different draft -> keeps new draft and emits persistent Toast with localized copy action.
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
        expect(useDraftStore.getState().threadDrafts[threadId]).toBe(
          "My new follow-up",
        );
        expect(
          useComposerAttachmentStore.getState().scopes[threadId] ?? [],
        ).toHaveLength(0);
        const toastCall = emitted[emitted.length - 1];
        expect(toastCall?.description).toBe(
          "Send failed (Provider disconnected). Draft preserved.",
        );
        expect(toastCall?.timeout).toBe(TOAST_PERSISTENT_TIMEOUT_MS);
        expect(toastCall?.data?.action?.label).toBe("Copy full message");
        toastCall?.data?.action?.onClick();
        expect(copied).toEqual([
          formatFailedSubmissionCopyText(
            payload,
            (names) => `[附件：${names}]`,
          ),
        ]);
        expect(copied[0]).toContain("Inspect crash in [app.ts](./src/app.ts)");
        expect(copied[0]).toContain("[附件：trace.log]");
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

  test("supports Send now promotion across running/interrupted turns, pause/resume, and quote isolation", async () => {
    const fakeBridge = installFakeTauriBridge();
    const restore = installTestTransports({
      agent: {
        upsertThreadDraft: async (input) => ({
          threadId: input.threadId,
          prompt: input.prompt,
          richPromptJson: input.richPromptJson ?? null,
          references: input.references ?? [],
          isTruncated: false,
          updatedAt: 1_700_000_000_000,
        }),
        deleteThreadDraft: async () => true,
      },
    });
    try {
      useFollowupQueueStore.getState().reset();
      useDraftStore.getState().reset();
      useSelectionQuoteStore.getState().reset();
      const threadId = "t-send-now";
      const sent: Array<{ text: string; quotesCount: number }> = [];
      let interrupted = 0;

      // Enqueue a quote-only follow-up via composer and verify quotes move out of composer.
      useSelectionQuoteStore.getState().appendQuote(threadId, {
        id: "q-1",
        text: "Quoted context",
        sourceKind: "assistant",
      });
      const quoteItemId = enqueueComposerFollowup({
        threadId,
        editorHandle: null,
        hasPendingProviderSwitch: false,
        messages: {
          providerSwitchBlocked: "switch",
          attachmentsBlocked: "att",
          queueFull: "full",
        },
      });
      expect(quoteItemId).toBeTruthy();
      expect(
        useSelectionQuoteStore.getState().quotesByScope[threadId],
      ).toBeUndefined();

      // Isolate quotes during edit without disturbing parked composer quotes.
      useSelectionQuoteStore.getState().appendQuote(threadId, {
        id: "q-draft",
        text: "Draft quote",
        sourceKind: "user",
      });
      if (quoteItemId) {
        beginQueuedFollowupEdit({ threadId, itemId: quoteItemId });
        expect(
          useSelectionQuoteStore.getState().quotesByScope[
            followupEditQuoteScope(threadId)
          ]?.[0]?.id,
        ).toBe("q-1");
        finishQueuedFollowupEditInComposer({ threadId, mode: "cancel" });
        expect(
          useSelectionQuoteStore.getState().quotesByScope[
            followupEditQuoteScope(threadId)
          ],
        ).toBeUndefined();
      }

      // Enqueue second item and promote it immediately while turn is running.
      const secondId =
        useFollowupQueueStore.getState().enqueue(threadId, "Urgent msg")
          .itemId ?? "";
      useFollowupQueueStore.getState().setThreadBusy(threadId, true);
      sendQueuedFollowupNow({
        threadId,
        itemId: secondId,
        activeTurnRunning: true,
        canInterrupt: true,
        isArchived: false,
        exitSettling: false,
        hasPendingRequests: false,
        hasPendingProviderSwitch: false,
        onInterrupt: () => {
          interrupted += 1;
        },
        onSendDirectPrompt: async (text, _refs, extras) => {
          sent.push({ text, quotesCount: extras?.quotes?.length ?? 0 });
          return { status: "sent" };
        },
      });
      expect(interrupted).toBe(1);
      expect(
        useFollowupQueueStore.getState().pendingImmediateItemIdByThread[
          threadId
        ],
      ).toBe(secondId);

      // Flush runs the promoted item even when the interrupted turn ended as "interrupted".
      flushQueuedFollowupOnTransition({
        threadId,
        turns: [{ ...makeTurn("1", "Prev", []), status: "interrupted" }],
        snapshotHydrated: true,
        activeTurnRunning: false,
        isArchived: false,
        exitSettling: false,
        hasPendingRequests: false,
        hasPendingProviderSwitch: false,
        queuedCount:
          useFollowupQueueStore.getState().queuesByThread[threadId]?.length ??
          0,
        onSendDirectPrompt: async (text, _refs, extras) => {
          sent.push({ text, quotesCount: extras?.quotes?.length ?? 0 });
          return { status: "sent" };
        },
      });
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(sent).toEqual([{ text: "Urgent msg", quotesCount: 0 }]);

      // Non-completed turn without pending immediate item pauses queue cleanly and exposes Resume.
      useFollowupQueueStore.getState().setThreadBusy(threadId, true);
      flushQueuedFollowupOnTransition({
        threadId,
        turns: [{ ...makeTurn("2", "Prev", []), status: "failed" }],
        snapshotHydrated: true,
        activeTurnRunning: false,
        isArchived: false,
        exitSettling: false,
        hasPendingRequests: false,
        hasPendingProviderSwitch: false,
        queuedCount: 1,
        onSendDirectPrompt: async () => ({ status: "sent" }),
      });
      expect(
        useFollowupQueueStore.getState().pauseReasonByThread[threadId],
      ).toBe("failed");

      resumePausedFollowupQueue({
        threadId,
        activeTurnRunning: false,
        isArchived: false,
        exitSettling: false,
        hasPendingRequests: false,
        hasPendingProviderSwitch: false,
        onSendDirectPrompt: async (text, _refs, extras) => {
          sent.push({ text, quotesCount: extras?.quotes?.length ?? 0 });
          return { status: "sent" };
        },
      });
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(sent).toEqual([
        { text: "Urgent msg", quotesCount: 0 },
        { text: "", quotesCount: 1 },
      ]);
      expect(
        useFollowupQueueStore.getState().pauseReasonByThread[threadId],
      ).toBeUndefined();
    } finally {
      useFollowupQueueStore.getState().reset();
      useDraftStore.getState().reset();
      useSelectionQuoteStore.getState().reset();
      restore();
      fakeBridge.restore();
    }
  });

  test("handles blocked requeue pause, failed interrupt clear, edit-mode quote routing, and full-queue send-now", async () => {
    const fakeBridge = installFakeTauriBridge();
    const restore = installTestTransports({
      agent: {
        upsertThreadDraft: async (input) => ({
          threadId: input.threadId,
          prompt: input.prompt,
          richPromptJson: input.richPromptJson ?? null,
          references: input.references ?? [],
          isTruncated: false,
          updatedAt: 1_700_000_000_000,
        }),
        deleteThreadDraft: async () => true,
      },
    });
    const threadId = "t-queue-races";

    try {
      useFollowupQueueStore.getState().reset();
      useDraftStore.getState().reset();
      useSelectionQuoteStore.getState().reset();

      // Blocked dispatch requeues the item and pauses with "stopped".
      const blockedId =
        useFollowupQueueStore.getState().enqueue(threadId, "Blocked follow-up")
          .itemId ?? "";
      useFollowupQueueStore.getState().setThreadBusy(threadId, true);
      flushQueuedFollowupOnTransition({
        threadId,
        turns: [makeTurn("1", "Prev", ["Done"])],
        snapshotHydrated: true,
        activeTurnRunning: false,
        isArchived: false,
        exitSettling: false,
        hasPendingRequests: false,
        hasPendingProviderSwitch: false,
        queuedCount: 1,
        onSendDirectPrompt: async () => ({ status: "blocked" }),
      });
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(
        useFollowupQueueStore.getState().pauseReasonByThread[threadId],
      ).toBe("stopped");
      expect(
        useFollowupQueueStore.getState().queuesByThread[threadId]?.[0]?.id,
      ).toBe(blockedId);

      // Failed interrupt clears pendingImmediateItemId so the row never spins indefinitely.
      sendQueuedFollowupNow({
        threadId,
        itemId: blockedId,
        activeTurnRunning: true,
        canInterrupt: true,
        isArchived: false,
        exitSettling: false,
        hasPendingRequests: false,
        hasPendingProviderSwitch: false,
        onInterrupt: async () => false,
        onSendDirectPrompt: async () => ({ status: "sent" }),
      });
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(
        useFollowupQueueStore.getState().pendingImmediateItemIdByThread[
          threadId
        ],
      ).toBeUndefined();

      // Edit mode automatically routes resolveTargetQuoteScope into the isolated edit quote slot.
      expect(
        useSelectionQuoteStore.getState().resolveTargetQuoteScope(threadId),
      ).toBe(threadId);
      beginQueuedFollowupEdit({ threadId, itemId: blockedId });
      expect(
        useSelectionQuoteStore.getState().resolveTargetQuoteScope(threadId),
      ).toBe(followupEditQuoteScope(threadId));
      finishQueuedFollowupEditInComposer({ threadId, mode: "cancel" });
      expect(
        useSelectionQuoteStore.getState().resolveTargetQuoteScope(threadId),
      ).toBe(threadId);

      // Fill queue to MAX_QUEUED_FOLLOWUPS and verify immediate send bypasses cap by +1.
      for (let i = 1; i < MAX_QUEUED_FOLLOWUPS; i += 1) {
        useFollowupQueueStore.getState().enqueue(threadId, `Item ${i}`);
      }
      expect(
        useFollowupQueueStore.getState().queuesByThread[threadId],
      ).toHaveLength(MAX_QUEUED_FOLLOWUPS);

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
                showQueuedBanner: false,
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
                  useFollowupQueueStore.getState().queuesByThread[threadId] ??
                  [],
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

      useDraftStore.getState().setThreadDraft(threadId, "Urgent 17th", null);
      let interrupted = 0;
      sendComposerFollowupNow({
        threadId,
        editorHandle: null,
        hasPendingProviderSwitch: false,
        messages: {
          providerSwitchBlocked: "switch",
          attachmentsBlocked: "att",
          queueFull: "full",
        },
        activeTurnRunning: true,
        canInterrupt: true,
        isArchived: false,
        exitSettling: false,
        hasPendingRequests: false,
        onInterrupt: async () => {
          interrupted += 1;
          return true;
        },
        onSendDirectPrompt: async () => ({ status: "sent" }),
      });
      expect(interrupted).toBe(1);
      expect(
        useFollowupQueueStore.getState().queuesByThread[threadId],
      ).toHaveLength(MAX_QUEUED_FOLLOWUPS);
      expect(
        useFollowupQueueStore.getState().pendingImmediateOverflowByThread[
          threadId
        ]?.text,
      ).toBe("Urgent 17th");

      // Failed interrupt on an overflow item clears the hidden slot and restores the draft.
      useFollowupQueueStore.getState().takePendingImmediateOverflow(threadId);
      useDraftStore.getState().setThreadDraft(threadId, "Retry urgent", null);
      sendComposerFollowupNow({
        threadId,
        editorHandle: null,
        hasPendingProviderSwitch: false,
        messages: {
          providerSwitchBlocked: "switch",
          attachmentsBlocked: "att",
          queueFull: "full",
        },
        activeTurnRunning: true,
        canInterrupt: true,
        isArchived: false,
        exitSettling: false,
        hasPendingRequests: false,
        onInterrupt: async () => false,
        onSendDirectPrompt: async () => ({ status: "sent" }),
      });
      await Promise.resolve();
      await Promise.resolve();
      expect(
        useFollowupQueueStore.getState().pendingImmediateOverflowByThread[
          threadId
        ],
      ).toBeUndefined();
      expect(
        useFollowupQueueStore.getState().pendingImmediateItemIdByThread[
          threadId
        ],
      ).toBeUndefined();
      expect(useDraftStore.getState().threadDrafts[threadId]).toBe(
        "Retry urgent",
      );
    } finally {
      useFollowupQueueStore.getState().reset();
      useDraftStore.getState().reset();
      useSelectionQuoteStore.getState().reset();
      restore();
      fakeBridge.restore();
    }
  });
});
