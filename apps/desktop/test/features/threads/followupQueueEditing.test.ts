/**
 * Unit tests for follow-up inline edit-lock ordering, `followup_not_found` release,
 * and `MAX_EDITING_FOLLOWUP_THREADS` LRU bounding in `useFollowupQueueStore`.
 */

import { afterEach, describe, expect, test } from "bun:test";
import type {
  QueuedFollowupItem,
  ThreadFollowupQueueState,
  ThreadSnapshot,
} from "@pamu/contracts";
import { resetAppStateForTests } from "#test/support/resetAppState";
import {
  createCommandFailure,
  installTestTransports,
} from "#test/support/transportHarness";
import { threadProjectionStore } from "@/agent/projection";
import {
  beginQueuedFollowupEdit,
  finishQueuedFollowupEditInComposer,
  removeQueuedFollowupFromComposer,
  resumePausedFollowupQueue,
  sendQueuedFollowupNow,
} from "@/features/threads/submission/followupQueueOperations";
import {
  followupEditQuoteScope,
  MAX_EDITING_FOLLOWUP_THREADS,
  useFollowupQueueStore,
} from "@/features/threads/submission/followupQueueStore";
import { useDraftStore, useSelectionQuoteStore } from "@/state";

// Builds a minimal queued follow-up item fixture.
function makeItem(id: string, prompt: string): QueuedFollowupItem {
  return {
    id,
    prompt,
    richPromptJson: null,
    references: [],
    skills: [],
    attachments: [],
    createdAt: 1,
    updatedAt: 1,
  };
}

// Seeds one thread projection holding `items`.
function seedQueue(threadId: string, items: QueuedFollowupItem[]): void {
  const snapshot: ThreadSnapshot = {
    seq: 1,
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
      title: "t",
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
    },
    turns: [],
    requests: [],
    plan: null,
    notices: [],
    capabilities: null,
    olderCursor: null,
    hasMoreHistory: false,
    totalTurnCount: 0,
    compactionStarting: false,
    queuedFollowups: items,
    followupPauseReason: null,
    pendingImmediateFollowupId: null,
  };
  threadProjectionStore.setState((state) => ({
    projections: {
      ...state.projections,
      [threadId]: {
        threadId,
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
        snapshot,
      },
    },
  }));
}

afterEach(() => {
  useFollowupQueueStore.getState().reset();
  resetAppStateForTests();
});

describe("followupQueueEditing", () => {
  test("bounds editingByThread at MAX_EDITING_FOLLOWUP_THREADS with LRU eviction", () => {
    const store = useFollowupQueueStore.getState();
    for (let i = 0; i < MAX_EDITING_FOLLOWUP_THREADS; i += 1) {
      store.startEditing(`th-${i}`, makeItem(`item-${i}`, `msg-${i}`));
    }
    expect(
      Object.keys(useFollowupQueueStore.getState().editingByThread),
    ).toHaveLength(MAX_EDITING_FOLLOWUP_THREADS);

    // Refresh th-0 so th-1 becomes the oldest entry evicted on the 65th insert.
    useSelectionQuoteStore
      .getState()
      .replaceQuotes(followupEditQuoteScope("th-1"), [
        {
          id: "q-1",
          sourceKind: "assistant",
          text: "quoted text",
        },
      ]);
    store.updateEditingDraft("th-0", "updated-0", null);
    store.startEditing("th-overflow", makeItem("item-ov", "msg-ov"));
    const editing = useFollowupQueueStore.getState().editingByThread;
    expect(Object.keys(editing)).toHaveLength(MAX_EDITING_FOLLOWUP_THREADS);
    expect(editing["th-0"]).toBeDefined();
    expect(editing["th-1"]).toBeUndefined();
    expect(editing["th-overflow"]).toBeDefined();
    expect(
      useSelectionQuoteStore.getState().editingQuoteThreads["th-1"],
    ).toBeUndefined();
    expect(
      useSelectionQuoteStore.getState().quotesByScope[
        followupEditQuoteScope("th-1")
      ],
    ).toBeUndefined();
  });

  test("ignores stale IPC queue snapshots with seq below projection seq", () => {
    const threadId = "th-stale-seq";
    const freshItem = makeItem("fq-fresh", "fresh");
    const staleItem = makeItem("fq-stale", "stale");
    seedQueue(threadId, [freshItem]);
    threadProjectionStore.setState((state) => {
      const existing = state.projections[threadId];
      if (!existing?.snapshot) return state;
      return {
        projections: {
          ...state.projections,
          [threadId]: {
            ...existing,
            snapshot: {
              ...existing.snapshot,
              seq: 10,
            },
          },
        },
      };
    });
    threadProjectionStore.getState().applyFollowupQueueState(threadId, {
      seq: 5,
      items: [staleItem],
      pauseReason: null,
      pendingImmediateItemId: null,
    });
    expect(
      threadProjectionStore.getState().projections[threadId]?.snapshot
        ?.queuedFollowups,
    ).toEqual([freshItem]);
    threadProjectionStore.getState().applyFollowupQueueState(threadId, {
      seq: 10,
      items: [],
      pauseReason: null,
      pendingImmediateItemId: null,
    });
    expect(
      threadProjectionStore.getState().projections[threadId]?.snapshot
        ?.queuedFollowups,
    ).toEqual([]);
  });

  test("waits for pending edit-start before save/remove/resume and releases editing on followup_not_found", async () => {
    const threadId = "th-edit-order";
    const item = makeItem("fq-1", "hello");
    seedQueue(threadId, [item]);
    const events: string[] = [];
    let resolveEditStart!: (state: ThreadFollowupQueueState) => void;
    let removeNotFound = false;

    const restore = installTestTransports({
      agent: {
        setThreadFollowupEditing: async (params) => {
          events.push(`editing:${String(params.editing)}`);
          if (params.editing) {
            return await new Promise<ThreadFollowupQueueState>((resolve) => {
              resolveEditStart = resolve;
            });
          }
          return {
            seq: 0,
            items: [],
            pauseReason: null,
            pendingImmediateItemId: null,
          };
        },
        updateThreadFollowup: async () => {
          events.push("update");
          return {
            seq: 0,
            items: [item],
            pauseReason: null,
            pendingImmediateItemId: null,
          };
        },
        removeThreadFollowup: async () => {
          events.push("remove");
          if (removeNotFound) {
            throw createCommandFailure("followup_not_found");
          }
          return {
            seq: 0,
            items: [],
            pauseReason: null,
            pendingImmediateItemId: null,
          };
        },
        resumeThreadFollowups: async () => {
          events.push("resume");
          return {
            seq: 0,
            items: [],
            pauseReason: null,
            pendingImmediateItemId: null,
          };
        },
        promoteThreadFollowup: async () => {
          events.push("promote");
          return {
            seq: 0,
            items: [item],
            pauseReason: null,
            pendingImmediateItemId: null,
          };
        },
      },
    });

    try {
      // 1. Save must await pending edit:true before issuing update.
      expect(beginQueuedFollowupEdit({ threadId, itemId: "fq-1" })).toBe(true);
      const savePromise = finishQueuedFollowupEditInComposer({
        threadId,
        mode: "save",
      });
      await new Promise((resolve) => setTimeout(resolve, 10));
      expect(events).toEqual(["editing:true"]);
      resolveEditStart({
        seq: 0,
        items: [item],
        pauseReason: null,
        pendingImmediateItemId: null,
      });
      expect(await savePromise).toBe(true);
      expect(events).toEqual(["editing:true", "update"]);

      // 2. followup_not_found on remove must still release backend editing:false.
      events.length = 0;
      removeNotFound = true;
      useFollowupQueueStore.getState().startEditing(threadId, item);
      await removeQueuedFollowupFromComposer({ threadId, itemId: "fq-1" });
      expect(events).toEqual(["remove", "editing:false"]);

      // 3. Resume must wait for in-flight edit:true before calling resumeThreadFollowups,
      //    tear down the stale edit slot, and restore the parked draft into the editor handle.
      events.length = 0;
      const restoredDrafts: string[] = [];
      const mockEditorHandle = {
        loadDraft: (payload: { text: string }) => {
          restoredDrafts.push(payload.text);
        },
        readDraft: () => ({ text: "", richDraft: null }),
        readSerializedDraft: () => ({ text: "", references: [], skills: [] }),
        hasContent: () => false,
        clear: () => {},
        focus: () => {},
      };
      useDraftStore.getState().setThreadDraft(threadId, "parked unsent draft");
      seedQueue(threadId, [item]);
      expect(beginQueuedFollowupEdit({ threadId, itemId: "fq-1" })).toBe(true);
      const resumePromise = resumePausedFollowupQueue({
        threadId,
        getEditorHandle: () => mockEditorHandle as never,
      });
      await new Promise((resolve) => setTimeout(resolve, 10));
      expect(events).toEqual(["editing:true"]);
      resolveEditStart({
        seq: 0,
        items: [item],
        pauseReason: null,
        pendingImmediateItemId: null,
      });
      await resumePromise;
      expect(events).toEqual(["editing:true", "resume"]);
      expect(restoredDrafts).toContain("parked unsent draft");
      expect(
        useFollowupQueueStore.getState().editingByThread[threadId],
      ).toBeUndefined();

      // 4. Promoting another item while editing tears down the stale edit slot.
      events.length = 0;
      const otherItem = makeItem("fq-2", "other");
      seedQueue(threadId, [item, otherItem]);
      useFollowupQueueStore.getState().startEditing(threadId, item);
      await sendQueuedFollowupNow({
        threadId,
        itemId: "fq-2",
        activeTurnRunning: false,
        isArchived: false,
        exitSettling: false,
        hasPendingRequests: false,
        hasPendingProviderSwitch: false,
      });
      expect(events).toEqual(["promote"]);
      expect(
        useFollowupQueueStore.getState().editingByThread[threadId],
      ).toBeUndefined();
    } finally {
      restore();
    }
  });

  test("serializes chained edit:true RPCs and blocks beginQueuedFollowupEdit while cancel/save is in flight", async () => {
    const threadId = "t-edit-race";
    const itemA = makeItem("fq-a", "first");
    const itemB = makeItem("fq-b", "second");
    seedQueue(threadId, [itemA, itemB]);

    const events: string[] = [];
    const editStartResolvers: Array<(s: ThreadFollowupQueueState) => void> = [];
    let releaseCancel!: (s: ThreadFollowupQueueState) => void;
    const emptyState: ThreadFollowupQueueState = {
      seq: 0,
      items: [itemA, itemB],
      pauseReason: null,
      pendingImmediateItemId: null,
    };

    const restore = installTestTransports({
      agent: {
        setThreadFollowupEditing: ({ editing }) => {
          events.push(`editing:${editing}`);
          if (editing) {
            return new Promise<ThreadFollowupQueueState>((resolve) => {
              editStartResolvers.push(resolve);
            });
          }
          return new Promise<ThreadFollowupQueueState>((resolve) => {
            releaseCancel = resolve;
          });
        },
        updateThreadFollowup: async () => emptyState,
        removeThreadFollowup: async () => emptyState,
        reorderThreadFollowup: async () => emptyState,
        resumeThreadFollowups: async () => emptyState,
        promoteThreadFollowup: async () => emptyState,
      },
    });

    try {
      // Rapid Edit A -> Edit B chains editing:true rather than overwriting A's promise.
      expect(beginQueuedFollowupEdit({ threadId, itemId: "fq-a" })).toBe(true);
      expect(beginQueuedFollowupEdit({ threadId, itemId: "fq-b" })).toBe(true);
      const cancelPromise = finishQueuedFollowupEditInComposer({
        threadId,
        mode: "cancel",
      });
      // Re-entering edit while cancel (editing:false) is in flight must return false.
      expect(beginQueuedFollowupEdit({ threadId, itemId: "fq-a" })).toBe(false);
      await new Promise((resolve) => setTimeout(resolve, 10));
      expect(events).toEqual(["editing:true"]);
      editStartResolvers.shift()?.(emptyState);
      await new Promise((resolve) => setTimeout(resolve, 10));
      expect(events).toEqual(["editing:true", "editing:true"]);
      editStartResolvers.shift()?.(emptyState);
      await new Promise((resolve) => setTimeout(resolve, 10));
      expect(events).toEqual(["editing:true", "editing:true", "editing:false"]);
      releaseCancel(emptyState);
      expect(await cancelPromise).toBe(true);
    } finally {
      restore();
    }
  });

  test("blocks beginQueuedFollowupEdit while promoteThreadFollowup or resumeThreadFollowups is in flight", async () => {
    const threadId = "t-promote-resume-lock";
    const item = makeItem("fq-1", "queued");
    seedQueue(threadId, [item]);
    const emptyState: ThreadFollowupQueueState = {
      seq: 0,
      items: [],
      pauseReason: null,
      pendingImmediateItemId: null,
    };
    let resolvePromote!: (s: ThreadFollowupQueueState) => void;
    let resolveResume!: (s: ThreadFollowupQueueState) => void;

    const restore = installTestTransports({
      agent: {
        setThreadFollowupEditing: async () => emptyState,
        updateThreadFollowup: async () => emptyState,
        removeThreadFollowup: async () => emptyState,
        reorderThreadFollowup: async () => emptyState,
        promoteThreadFollowup: () =>
          new Promise<ThreadFollowupQueueState>((resolve) => {
            resolvePromote = resolve;
          }),
        resumeThreadFollowups: () =>
          new Promise<ThreadFollowupQueueState>((resolve) => {
            resolveResume = resolve;
          }),
      },
    });

    try {
      const promotePromise = sendQueuedFollowupNow({
        threadId,
        itemId: "fq-1",
        activeTurnRunning: false,
        isArchived: false,
        exitSettling: false,
        hasPendingRequests: false,
        hasPendingProviderSwitch: false,
      });
      await new Promise((resolve) => setTimeout(resolve, 10));
      expect(beginQueuedFollowupEdit({ threadId, itemId: "fq-1" })).toBe(false);
      resolvePromote(emptyState);
      await promotePromise;

      const resumePromise = resumePausedFollowupQueue({ threadId });
      await new Promise((resolve) => setTimeout(resolve, 10));
      expect(beginQueuedFollowupEdit({ threadId, itemId: "fq-1" })).toBe(false);
      resolveResume(emptyState);
      await resumePromise;
    } finally {
      restore();
    }
  });
});
