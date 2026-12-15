/**
 * Unit tests for sidebar thread live status dots (running / pending-approval / unread-complete),
 * bounded unread tracking, and status transitions.
 */

import { beforeEach, describe, expect, test } from "bun:test";
import type { Thread, ThreadSnapshot, Turn } from "@pamu/contracts";
import { renderToStaticMarkup } from "react-dom/server";
import { I18nextProvider } from "react-i18next";
import { SidebarThreadRow } from "@/features/shell/sidebar/SidebarThreadRow";
import i18n from "@/i18n";
import {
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
      driverConfig: null,
    },
    instanceId: "claude",
    instanceDisplayName: null,
    instanceAccentColor: null,
    instanceDeleted: false,
    title: `Thread ${id}`,
    titleLocked: false,
    nativeSession: null,
    forkedFromThreadId: null,
    forkedFromTurnId: null,
    forkedFromTurnOrdinal: null,
    importedFromNative: false,
    importSourceProvider: null,
    importHistoryTruncated: false,
    importedAt: null,
    contextUsage: null,
    contextUsagePending: false,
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
    queue: null,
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
  };
}

describe("sidebar thread activity store & status dots", () => {
  beforeEach(() => {
    useThreadActivityStore.getState().reset();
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

  test("enforces bounded 128-entry unread FIFO eviction", () => {
    const store = useThreadActivityStore.getState();
    for (let i = 0; i < MAX_UNREAD_THREADS + 5; i += 1) {
      const id = `t-${i}`;
      store.syncProjectionSnapshot(id, makeSnapshot(id, "running", 0), null);
      store.syncProjectionSnapshot(id, makeSnapshot(id, "completed", 0), null);
    }
    const state = useThreadActivityStore.getState();
    expect(state.unreadOrder.length).toBe(MAX_UNREAD_THREADS);
    expect(state.unreadCompleteThreadIds["t-0"]).toBeUndefined();
    expect(state.unreadCompleteThreadIds[`t-${MAX_UNREAD_THREADS + 4}`]).toBe(
      true,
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
      onExport: async () => {},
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
  });
});
