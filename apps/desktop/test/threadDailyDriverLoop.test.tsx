/**
 * Unit tests for composer and conversation daily-driver workflows:
 * Copy Markdown buttons, Edit-and-resend action, ↑/↓ prompt history recall,
 * bounded follow-up queue (per-thread and thread-key bounds), and SQLite draft re-hydration.
 */

import { describe, expect, test } from "bun:test";
import type { Turn, WorkspaceReference } from "@pamu/contracts";
import { createEditor } from "lexical";
import { renderToStaticMarkup } from "react-dom/server";
import { I18nextProvider } from "react-i18next";
import {
  readEditorSnapshot,
  replaceEditorWithPlainText,
} from "@/features/threads/composer-editor";
import {
  buildThreadPromptHistory,
  dequeueFollowup,
  enqueueComposerFollowup,
  enqueueFollowup,
  extractAssistantTurnMarkdown,
  flushQueuedFollowupOnTransition,
  MAX_QUEUED_FOLLOWUPS,
  MAX_QUEUED_THREADS,
  type QueuedFollowupItem,
  removeQueuedFollowup,
  setThreadFollowupQueue,
  stepPromptHistory,
  useFollowupQueueStore,
} from "@/features/threads/submission";
import {
  AssistantMessageRow,
  UserMessageRow,
} from "@/features/threads/turn/TurnMessageRows";
import i18n from "@/i18n";
import { MAX_THREAD_DRAFTS, useDraftStore } from "@/state";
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
    let map: Record<string, QueuedFollowupItem[]> = {};
    for (let i = 0; i < MAX_QUEUED_THREADS + 2; i += 1) {
      map = setThreadFollowupQueue(map, `thread-${i}`, [
        { id: `f-${i}`, text: `msg ${i}` },
      ]);
    }
    expect(Object.keys(map).length).toBe(MAX_QUEUED_THREADS);
    expect(map["thread-0"]).toBeUndefined();
    expect(map["thread-1"]).toBeUndefined();
    expect(map[`thread-${MAX_QUEUED_THREADS + 1}`]).toBeDefined();

    // Clearing a thread's queue drops its key completely.
    map = setThreadFollowupQueue(map, `thread-${MAX_QUEUED_THREADS + 1}`, []);
    expect(map[`thread-${MAX_QUEUED_THREADS + 1}`]).toBeUndefined();
    expect(Object.keys(map).length).toBe(MAX_QUEUED_THREADS - 1);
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
      expect(added).toEqual({ added: true, reason: undefined });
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
        getComposerDraft: async (threadId) => {
          getCalls += 1;
          return {
            threadId,
            text: `persisted-${threadId}`,
            richDocJson: null,
            referencesJson: null,
            truncated: false,
            updatedAt: 1_700_000_000_000,
          };
        },
        upsertComposerDraft: async (input) => ({
          threadId: input.threadId,
          text: input.text,
          richDocJson: input.richDocJson ?? null,
          referencesJson: input.referencesJson ?? null,
          truncated: false,
          updatedAt: 1_700_000_000_000,
        }),
        deleteComposerDraft: async () => true,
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
        upsertComposerDraft: async (input) => ({
          threadId: input.threadId,
          text: input.text,
          richDocJson: input.richDocJson ?? null,
          referencesJson: input.referencesJson ?? null,
          truncated: false,
          updatedAt: 1_700_000_000_000,
        }),
        deleteComposerDraft: async () => true,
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
          insertMentionTrigger: () => {},
          insertSlashTrigger: () => {},
          insertWorkspaceReference: () => {},
          applyReferenceValidations: () => 0,
          getSnapshot: () => ({
            text,
            editorStateJson: "{}",
            references: refs,
            hasInvalidReferences: false,
          }),
        }) as const;

      enqueueComposerFollowup({
        threadId: "t-queue",
        editorHandle: makeEditorHandle("/compact keep tests", []),
        hasAttachmentsPendingOrReady: false,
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

      // Attachments and pending provider switches block queuing with error banner.
      useDraftStore.getState().setThreadDraft("t-queue", "Follow up", null);
      enqueueComposerFollowup({
        threadId: "t-queue",
        editorHandle: makeEditorHandle("Follow up", [ref]),
        hasAttachmentsPendingOrReady: true,
        hasPendingProviderSwitch: false,
        messages: followupMessages,
      });
      expect(useDraftStore.getState().threadSendErrors["t-queue"]).toBe(
        "thread.followupAttachmentsBlocked",
      );
      expect(
        useFollowupQueueStore.getState().queuesByThread["t-queue"],
      ).toBeUndefined();

      enqueueComposerFollowup({
        threadId: "t-queue",
        editorHandle: makeEditorHandle("Follow up", [ref]),
        hasAttachmentsPendingOrReady: false,
        hasPendingProviderSwitch: true,
        messages: followupMessages,
      });
      expect(useDraftStore.getState().threadSendErrors["t-queue"]).toBe(
        "thread.followupProviderSwitchBlocked",
      );

      // Valid queued message preserves references and clears draft & send error.
      enqueueComposerFollowup({
        threadId: "t-queue",
        editorHandle: makeEditorHandle("Check [main.rs](./src/main.rs)", [ref]),
        hasAttachmentsPendingOrReady: false,
        hasPendingProviderSwitch: false,
        messages: followupMessages,
      });
      expect(cleared).toBe(1);
      expect(
        useDraftStore.getState().threadSendErrors["t-queue"],
      ).toBeUndefined();
      expect(
        useFollowupQueueStore.getState().queuesByThread["t-queue"]?.[0],
      ).toMatchObject({
        text: "Check [main.rs](./src/main.rs)",
        references: [ref],
      });

      // Unhydrated render does not clear store `wasBusyByThread` or auto-dispatch.
      useFollowupQueueStore.getState().setThreadBusy("t-queue", true);
      const sentCalls: Array<{
        prompt: string;
        refs: readonly WorkspaceReference[];
      }> = [];
      let resolveFirstSend!: (ok: boolean) => void;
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
          return true;
        },
      });
      expect(useFollowupQueueStore.getState().wasBusyByThread["t-queue"]).toBe(
        true,
      );
      expect(sentCalls).toHaveLength(0);

      // Failed hydrated dispatch requeues item at head and releases dispatch lock.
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
          return new Promise<boolean>((resolve) => {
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

      resolveFirstSend(false);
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
          return true;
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
          return true;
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
          return true;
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
          return true;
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
          return true;
        },
      });
      expect(sentCalls).toHaveLength(2);
      expect(
        useFollowupQueueStore.getState().wasBusyByThread["t-queue"],
      ).toBeUndefined();
    } finally {
      useFollowupQueueStore.getState().reset();
      useDraftStore.getState().reset();
      restore();
      fakeBridge.restore();
    }
  });
});
