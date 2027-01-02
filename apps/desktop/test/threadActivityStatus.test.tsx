/**
 * Unit tests for sidebar thread live status dots (running / pending-approval / unread-complete),
 * bounded unread tracking, and status transitions.
 */

import { beforeEach, describe, expect, test } from "bun:test";
import type {
  Thread,
  ThreadActivityEvent,
  ThreadSnapshot,
  Turn,
} from "@pamu/contracts";
import { renderToStaticMarkup } from "react-dom/server";
import { I18nextProvider } from "react-i18next";
import { SidebarThreadRow } from "@/features/shell/sidebar/SidebarThreadRow";
import i18n from "@/i18n";
import {
  countUnreadAttentionThreads,
  MAX_UNREAD_THREADS,
  resolveThreadLiveStatus,
  useThreadActivityStore,
} from "@/state";

function makeThread(id: string): Thread {
  return {
    id,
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
      providerConfig: null,
    },
    instanceId: "claude",
    instanceDisplayName: null,
    instanceAccentColor: null,
    instanceDeleted: false,
    title: `Thread ${id}`,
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
    createdAt: 1_700_000_000_000,
    updatedAt: 1_700_000_000_000,
  };
}

function makeSnapshot(
  threadId: string,
  turnStatus: Turn["status"],
  pendingRequestCount = 0,
): ThreadSnapshot {
  const turn: Turn = {
    id: `turn-${threadId}`,
    kind: "standard",
    ordinal: 1,
    instanceId: "claude",
    provider: "claude",
    modelId: null,
    status: turnStatus,
    permissionMode: "ask",
    prompt: "hello",
    response: "",
    attachments: [],
    references: [],
    skills: [],
    error: null,
    items: [],
    startedAt: 1_700_000_000_000,
    completedAt: turnStatus === "completed" ? 1_700_000_001_000 : null,
    failure: null,
    checkpoint: null,
  };
  const requests: ThreadSnapshot["requests"] = Array.from(
    { length: pendingRequestCount },
    (_, idx) => ({
      id: `req-${idx}`,
      turnId: turn.id,
      kind: "approval" as const,
      title: "Run shell command",
      detail: "echo hi",
      options: [],
    }),
  );
  return {
    thread: makeThread(threadId),
    seq: 1,
    turns: [turn],
    requests,
    plan: null,
    capabilities: null,
    notices: [],
    olderCursor: null,
    hasMoreHistory: false,
    totalTurnCount: 1,
    compactionStarting: false,
    queuedFollowups: [],
    followupPauseReason: null,
    pendingImmediateFollowupId: null,
  };
}

function makeActivityEvent(
  threadId: string,
  overrides: Partial<ThreadActivityEvent> = {},
): ThreadActivityEvent {
  return {
    threadId,
    workspaceId: "ws-1",
    sideChatParentThreadId: null,
    turnId: `turn-${threadId}`,
    status: "running",
    hasPendingInteraction: false,
    completedAt: null,
    ...overrides,
  };
}

describe("sidebar thread activity store & status dots", () => {
  beforeEach(() => {
    useThreadActivityStore.setState(
      useThreadActivityStore.getInitialState(),
      true,
    );
  });

  test("tracks running -> pending-approval -> unread-complete transitions and clears on view", () => {
    const store = useThreadActivityStore.getState();

    // Start running
    const r1 = store.syncProjectionSnapshot(
      "t-1",
      makeSnapshot("t-1", "running", 0),
      "t-other",
    );
    expect(r1.notify).toBeNull();
    expect(
      resolveThreadLiveStatus(useThreadActivityStore.getState(), "t-1"),
    ).toBe("running");

    // Pending approval takes priority over running and requests approval notification
    const r2 = store.syncProjectionSnapshot(
      "t-1",
      makeSnapshot("t-1", "running", 1),
      "t-other",
    );
    expect(r2.notify).toBe("approval");
    expect(
      resolveThreadLiveStatus(useThreadActivityStore.getState(), "t-1"),
    ).toBe("pending-approval");

    // Completion while not viewing marks unread-complete and notifies
    const r3 = store.syncProjectionSnapshot(
      "t-1",
      makeSnapshot("t-1", "completed", 0),
      "t-other",
    );
    expect(r3.notify).toBe("completed");
    expect(
      resolveThreadLiveStatus(useThreadActivityStore.getState(), "t-1"),
    ).toBe("unread-complete");

    // Viewing the thread clears the unread indicator
    store.markThreadViewed("t-1");
    expect(
      resolveThreadLiveStatus(useThreadActivityStore.getState(), "t-1"),
    ).toBe("idle");
  });

  test("applies global ThreadActivityEvent transitions across running, pending-approval, completed, failed, interrupted, and idle", () => {
    const store = useThreadActivityStore.getState();

    // Background running -> approval -> completed, deduplicated against subsequent snapshot hydration
    expect(
      store.applyThreadActivityEvent(makeActivityEvent("t-bg"), "t-active")
        .notify,
    ).toBeNull();
    expect(
      resolveThreadLiveStatus(useThreadActivityStore.getState(), "t-bg"),
    ).toBe("running");

    expect(
      store.applyThreadActivityEvent(
        makeActivityEvent("t-bg", { hasPendingInteraction: true }),
        "t-active",
      ).notify,
    ).toBe("approval");
    expect(
      resolveThreadLiveStatus(useThreadActivityStore.getState(), "t-bg"),
    ).toBe("pending-approval");

    expect(
      store.applyThreadActivityEvent(
        makeActivityEvent("t-bg", {
          status: "completed",
          hasPendingInteraction: false,
          completedAt: 1_700_000_002_000,
        }),
        "t-active",
      ).notify,
    ).toBe("completed");
    expect(
      resolveThreadLiveStatus(useThreadActivityStore.getState(), "t-bg"),
    ).toBe("unread-complete");
    expect(
      useThreadActivityStore.getState().unreadOutcomeByThreadId["t-bg"],
    ).toBe("completed");

    // Subsequent identical projection state must not emit a duplicate notification
    expect(
      store.syncProjectionSnapshot(
        "t-bg",
        makeSnapshot("t-bg", "completed", 0),
        "t-active",
      ).notify,
    ).toBeNull();

    // Failed transition marks unread-failed and clears when a new turn starts running
    expect(
      store.applyThreadActivityEvent(makeActivityEvent("t-fail"), "t-active")
        .notify,
    ).toBeNull();
    expect(
      store.applyThreadActivityEvent(
        makeActivityEvent("t-fail", { status: "failed" }),
        "t-active",
      ).notify,
    ).toBe("failed");
    expect(
      resolveThreadLiveStatus(useThreadActivityStore.getState(), "t-fail"),
    ).toBe("unread-failed");
    expect(
      useThreadActivityStore.getState().unreadOutcomeByThreadId["t-fail"],
    ).toBe("failed");

    store.applyThreadActivityEvent(makeActivityEvent("t-fail"), "t-active");
    expect(
      resolveThreadLiveStatus(useThreadActivityStore.getState(), "t-fail"),
    ).toBe("running");
    expect(
      useThreadActivityStore.getState().unreadOutcomeByThreadId["t-fail"],
    ).toBeUndefined();

    // Interrupted settles back to idle without unread badge or notification
    expect(
      store.applyThreadActivityEvent(makeActivityEvent("t-int"), "t-active")
        .notify,
    ).toBeNull();
    expect(
      store.applyThreadActivityEvent(
        makeActivityEvent("t-int", { status: "interrupted" }),
        "t-active",
      ).notify,
    ).toBeNull();
    expect(
      resolveThreadLiveStatus(useThreadActivityStore.getState(), "t-int"),
    ).toBe("idle");

    // Viewed focused thread notifies without setting unread; unfocused window marks unread
    store.applyThreadActivityEvent(makeActivityEvent("t-focused"), "t-focused");
    expect(
      store.applyThreadActivityEvent(
        makeActivityEvent("t-focused", { status: "completed" }),
        "t-focused",
        true,
      ).notify,
    ).toBe("completed");
    expect(
      resolveThreadLiveStatus(useThreadActivityStore.getState(), "t-focused"),
    ).toBe("idle");

    store.applyThreadActivityEvent(
      makeActivityEvent("t-unfocused"),
      "t-unfocused",
      false,
    );
    expect(
      store.applyThreadActivityEvent(
        makeActivityEvent("t-unfocused", { status: "completed" }),
        "t-unfocused",
        false,
      ).notify,
    ).toBe("completed");
    expect(
      resolveThreadLiveStatus(useThreadActivityStore.getState(), "t-unfocused"),
    ).toBe("unread-complete");
    store.applyThreadActivityEvent(
      makeActivityEvent("t-unfocused", { status: "idle" }),
      "t-unfocused",
      false,
    );
    expect(
      useThreadActivityStore.getState().runningThreadIds["t-unfocused"],
    ).toBeUndefined();
    expect(
      resolveThreadLiveStatus(useThreadActivityStore.getState(), "t-unfocused"),
    ).toBe("idle");
    expect(
      useThreadActivityStore.getState().unreadOutcomeByThreadId["t-unfocused"],
    ).toBeUndefined();
  });

  test("enforces bounded 128-entry unread FIFO eviction across completion and failure outcomes", () => {
    const store = useThreadActivityStore.getState();
    for (let i = 0; i < MAX_UNREAD_THREADS + 5; i += 1) {
      const id = `t-${i}`;
      store.syncProjectionSnapshot(id, makeSnapshot(id, "running", 0), null);
      store.syncProjectionSnapshot(
        id,
        makeSnapshot(id, i % 2 === 0 ? "failed" : "completed", 0),
        null,
      );
    }
    const state = useThreadActivityStore.getState();
    expect(state.unreadOrder.length).toBe(MAX_UNREAD_THREADS);
    expect(state.unreadOutcomeByThreadId["t-0"]).toBeUndefined();
    expect(state.unreadOutcomeByThreadId[`t-${MAX_UNREAD_THREADS + 4}`]).toBe(
      "failed",
    );
    expect(Object.keys(state.unreadOutcomeByThreadId).length).toBe(
      MAX_UNREAD_THREADS,
    );
  });

  test("renders semantic status dots inside SidebarThreadRow", () => {
    const thread = makeThread("t-render");
    const baseProps = {
      thread,
      isSelected: false,
      locale: "en-US",
      onSelect: () => {},
      onRename: async () => true,
      onTogglePin: async () => {},
      onArchive: async () => {},
      onRequestDelete: () => {},
    };

    const store = useThreadActivityStore.getState();
    store.syncProjectionSnapshot(
      thread.id,
      makeSnapshot(thread.id, "running", 0),
      null,
    );
    const runningHtml = renderToStaticMarkup(
      <I18nextProvider i18n={i18n}>
        <SidebarThreadRow
          {...baseProps}
          liveStatus={resolveThreadLiveStatus(
            useThreadActivityStore.getState(),
            thread.id,
          )}
        />
      </I18nextProvider>,
    );
    expect(runningHtml).toContain("thread-status-dot-running");

    store.syncProjectionSnapshot(
      thread.id,
      makeSnapshot(thread.id, "running", 1),
      null,
    );
    const approvalHtml = renderToStaticMarkup(
      <I18nextProvider i18n={i18n}>
        <SidebarThreadRow
          {...baseProps}
          liveStatus={resolveThreadLiveStatus(
            useThreadActivityStore.getState(),
            thread.id,
          )}
        />
      </I18nextProvider>,
    );
    expect(approvalHtml).toContain("thread-status-dot-pending-approval");

    store.syncProjectionSnapshot(
      thread.id,
      makeSnapshot(thread.id, "completed", 0),
      null,
    );
    const unreadHtml = renderToStaticMarkup(
      <I18nextProvider i18n={i18n}>
        <SidebarThreadRow
          {...baseProps}
          liveStatus={resolveThreadLiveStatus(
            useThreadActivityStore.getState(),
            thread.id,
          )}
        />
      </I18nextProvider>,
    );
    expect(unreadHtml).toContain("thread-status-dot-unread-complete");

    store.applyThreadActivityEvent(
      makeActivityEvent(thread.id, { status: "running" }),
      null,
    );
    store.applyThreadActivityEvent(
      makeActivityEvent(thread.id, { status: "failed" }),
      null,
    );
    const failedHtml = renderToStaticMarkup(
      <I18nextProvider i18n={i18n}>
        <SidebarThreadRow
          {...baseProps}
          liveStatus={resolveThreadLiveStatus(
            useThreadActivityStore.getState(),
            thread.id,
          )}
        />
      </I18nextProvider>,
    );
    expect(failedHtml).toContain("thread-status-dot-unread-failed");
    expect(failedHtml).toContain("bg-destructive");
  });

  test("keeps relative timestamp visible at rest and swaps to quick Archive button on hover/focus", () => {
    const thread = makeThread("t-selected");
    const html = renderToStaticMarkup(
      <I18nextProvider i18n={i18n}>
        <SidebarThreadRow
          thread={thread}
          isSelected
          locale="zh-CN"
          onSelect={() => {}}
          onRename={async () => true}
          onTogglePin={async () => {}}
          onArchive={async () => {}}
          onRequestDelete={() => {}}
        />
      </I18nextProvider>,
    );
    expect(html).toContain('data-testid="sidebar-thread-timestamp"');
    expect(html).toContain('data-testid="sidebar-thread-hover-archive"');
    expect(html).toContain("h-8");
    expect(html).toContain("group-has-[:focus-visible]/thread:opacity-0");
    expect(html).not.toContain("group-focus-within/thread:opacity-0");
    expect(html).not.toContain('aria-label="更多对话操作"');
    expect(html).not.toContain("sidebar-export-markdown");
  });

  test("marks hover Archive button aria-disabled while running or awaiting approval", () => {
    const thread = makeThread("t-running");
    for (const status of ["running", "pending-approval"] as const) {
      const html = renderToStaticMarkup(
        <I18nextProvider i18n={i18n}>
          <SidebarThreadRow
            thread={thread}
            isSelected={false}
            liveStatus={status}
            locale="zh-CN"
            onSelect={() => {}}
            onRename={async () => true}
            onTogglePin={async () => {}}
            onArchive={async () => {}}
            onRequestDelete={() => {}}
          />
        </I18nextProvider>,
      );
      expect(html).toContain('data-testid="sidebar-thread-hover-archive"');
      expect(html).toContain('aria-disabled="true"');
      expect(html).toContain("cursor-not-allowed");
    }
  });

  test("ignores side-chat thread activity events in the global activity store", () => {
    const store = useThreadActivityStore.getState();
    expect(
      store.applyThreadActivityEvent(
        makeActivityEvent("side-1", {
          sideChatParentThreadId: "parent-1",
          status: "running",
        }),
        "parent-1",
      ),
    ).toEqual({ notify: null });
    expect(
      store.applyThreadActivityEvent(
        makeActivityEvent("side-1", {
          sideChatParentThreadId: "parent-1",
          status: "completed",
        }),
        "parent-1",
      ),
    ).toEqual({ notify: null });
    expect(
      resolveThreadLiveStatus(useThreadActivityStore.getState(), "side-1"),
    ).toBe("idle");

    // Explicit side-chat approval maps child -> parent so both resolve pending-approval without double-counting.
    expect(store.syncSideChatApproval("side-1", true, "parent-1")).toEqual({
      notify: "approval",
    });
    expect(
      useThreadActivityStore.getState().pendingSideChatApprovalByThreadId,
    ).toEqual({ "side-1": "parent-1" });
    expect(
      resolveThreadLiveStatus(useThreadActivityStore.getState(), "side-1"),
    ).toBe("pending-approval");
    expect(
      resolveThreadLiveStatus(useThreadActivityStore.getState(), "parent-1"),
    ).toBe("pending-approval");
    expect(countUnreadAttentionThreads(useThreadActivityStore.getState())).toBe(
      1,
    );
    expect(store.syncSideChatApproval("side-1", true, "parent-1")).toEqual({
      notify: null,
    });
    // Missing parentThreadId is ignored without polluting unread counts.
    expect(store.syncSideChatApproval("side-orphan", true)).toEqual({
      notify: null,
    });
    expect(
      useThreadActivityStore.getState().pendingSideChatApprovalByThreadId[
        "side-orphan"
      ],
    ).toBeUndefined();

    store.syncSideChatApproval("side-1", false);
    expect(
      resolveThreadLiveStatus(useThreadActivityStore.getState(), "side-1"),
    ).toBe("idle");
    expect(
      resolveThreadLiveStatus(useThreadActivityStore.getState(), "parent-1"),
    ).toBe("idle");
    expect(countUnreadAttentionThreads(useThreadActivityStore.getState())).toBe(
      0,
    );

    // Clearing a parent thread also drops all pending side-chat approvals mapped to it.
    store.syncSideChatApproval("side-2", true, "parent-1");
    store.syncSideChatApproval("side-other", true, "parent-2");
    store.clearThreadActivity("parent-1");
    expect(
      useThreadActivityStore.getState().pendingSideChatApprovalByThreadId,
    ).toEqual({ "side-other": "parent-2" });
    expect(
      resolveThreadLiveStatus(useThreadActivityStore.getState(), "parent-1"),
    ).toBe("idle");
    expect(
      resolveThreadLiveStatus(useThreadActivityStore.getState(), "parent-2"),
    ).toBe("pending-approval");
  });
});
