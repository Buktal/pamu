/**
 * Regression suite for read-only subagent side-pane tabs, 8-tab LRU eviction, thread-switch pruning,
 * single-line timeline SubagentSummaryRow, SubagentsStatusCapsule, SubagentDetailPane, and
 * WorkspaceSidePane multi-tab header rendering.
 */

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
  MAX_OPEN_SUBAGENT_TABS,
  MAX_SUBAGENT_TRACE_ITEM_BYTES,
  MAX_SUBAGENT_TRACE_ITEMS,
  MAX_SUBAGENT_TRACE_TOTAL_BYTES,
  type Turn,
} from "@pamu/contracts";
import { renderToStaticMarkup } from "react-dom/server";
import { I18nextProvider } from "react-i18next";
import { resetAppStateForTests } from "#test/support/resetAppState";
import { TooltipProvider } from "@/components/ui/tooltip";
import { AssistantCodeCommentCards } from "@/features/threads/code-comments";
import { SubagentDetailPaneContent } from "@/features/threads/subagents/SubagentDetailPane";
import {
  resolveSubagentTabTitle,
  SubagentStatusAvatar,
  SubagentSummaryRow,
  type SubagentSummaryRowItem,
} from "@/features/threads/subagents/SubagentSummaryRow";
import {
  collectThreadSubagents,
  MAX_CAPSULE_SUBAGENT_ENTRIES,
  SubagentsStatusCapsule,
} from "@/features/threads/subagents/SubagentsStatusCapsule";
import { WorkspaceSidePaneView } from "@/features/workspace/pane";
import i18n from "@/i18n";
import { buildSubagentTabId, useLayoutStore } from "@/state";

function renderHtml(element: React.ReactElement): string {
  return renderToStaticMarkup(
    <I18nextProvider i18n={i18n}>
      <TooltipProvider>{element}</TooltipProvider>
    </I18nextProvider>,
  );
}

function makeSubagentItem(
  overrides: Partial<SubagentSummaryRowItem> = {},
): SubagentSummaryRowItem {
  return {
    kind: "subagent_summary",
    id: "subagent-uuid-1",
    subagentId: "uuid-1",
    nativeSubagentId: "native-1",
    name: "Code Scout",
    role: "explore",
    taskTitle: "Inspect authentication guards",
    promptPreview: "Find all token verification branches.",
    status: "running",
    canCancel: true,
    hasDetailedStream: true,
    summary: "Reading middleware.ts",
    error: null,
    traceItems: [
      {
        itemId: "trace-1",
        kind: "assistant_text",
        title: null,
        toolName: null,
        toolKind: null,
        status: null,
        text: "Located 3 middleware entry points.",
        inputPreview: null,
        output: null,
        error: null,
        truncated: false,
        completed: true,
      },
      {
        itemId: "trace-2",
        kind: "tool_call",
        title: "rg verifyToken",
        toolName: "search",
        toolKind: "search",
        status: "running",
        text: null,
        inputPreview: "pattern: verifyToken",
        output: "src/auth.ts:42",
        error: null,
        truncated: false,
        completed: false,
      },
    ],
    traceOmittedCount: 0,
    startedAt: 1_000,
    endedAt: null,
    ...overrides,
  };
}

beforeEach(() => {
  resetAppStateForTests();
});

afterEach(() => {
  resetAppStateForTests();
});

describe("Single-source subagent capacity contracts and LRU side-pane tab management", () => {
  test("exports Rust single-source capacity constants to @pamu/contracts", () => {
    expect(MAX_SUBAGENT_TRACE_ITEMS).toBe(128);
    expect(MAX_SUBAGENT_TRACE_ITEM_BYTES).toBe(65536);
    expect(MAX_SUBAGENT_TRACE_TOTAL_BYTES).toBe(262144);
    expect(MAX_OPEN_SUBAGENT_TABS).toBe(8);
    expect(MAX_CAPSULE_SUBAGENT_ENTRIES).toBe(32);
  });

  test("opens, deduplicates, enforces 8-tab LRU eviction, closes with neighbor fallback, and prunes on thread switch", () => {
    const store = useLayoutStore.getState();

    // Open 8 distinct tabs on thread-1.
    for (let i = 1; i <= MAX_OPEN_SUBAGENT_TABS; i += 1) {
      store.openSubagentTab({
        threadId: "thread-1",
        turnId: "turn-1",
        itemId: `subagent-id-${i}`,
        subagentId: `id-${i}`,
        nativeSubagentId: `native-${i}`,
        title: `Worker ${i}`,
      });
    }

    let state = useLayoutStore.getState();
    expect(state.sidePaneOpen).toBe(true);
    expect(state.subagentTabs).toHaveLength(MAX_OPEN_SUBAGENT_TABS);
    expect(state.activeSidePaneTabId).toBe(
      buildSubagentTabId("thread-1", "id-8"),
    );

    // Touch id-1 so id-2 becomes least-recently-accessed.
    state.setActiveSidePaneTabId(buildSubagentTabId("thread-1", "id-1"));

    // Opening a 9th tab must evict id-2 (not id-1 which is active/most recent).
    state.openSubagentTab({
      threadId: "thread-1",
      turnId: "turn-1",
      itemId: "subagent-id-9",
      subagentId: "id-9",
      nativeSubagentId: "native-9",
      title: "Worker 9",
    });

    state = useLayoutStore.getState();
    expect(state.subagentTabs).toHaveLength(MAX_OPEN_SUBAGENT_TABS);
    expect(state.subagentTabs.some((t) => t.subagentId === "id-2")).toBe(false);
    expect(state.subagentTabs.some((t) => t.subagentId === "id-1")).toBe(true);
    expect(state.subagentTabs.some((t) => t.subagentId === "id-9")).toBe(true);
    expect(state.activeSidePaneTabId).toBe(
      buildSubagentTabId("thread-1", "id-9"),
    );

    // Closing active tab id-9 falls back to previous neighbor (id-8).
    state.closeSubagentTab(buildSubagentTabId("thread-1", "id-9"));
    state = useLayoutStore.getState();
    expect(state.activeSidePaneTabId).toBe(
      buildSubagentTabId("thread-1", "id-8"),
    );

    // Switching to another thread prunes all thread-1 subagent tabs and falls back to the new-tab launcher.
    state.pruneDynamicTabsForThread("thread-2");
    state = useLayoutStore.getState();
    expect(state.subagentTabs).toHaveLength(0);
    expect(state.activeSidePaneTabId).toBe("new-tab");
  });
});

describe("SubagentSummaryRow, SubagentsStatusCapsule, SubagentDetailPane, and WorkspaceSidePane multi-tab bar", () => {
  test("renders single-line SubagentSummaryRow without inline expansion box", () => {
    const item = makeSubagentItem();
    expect(resolveSubagentTabTitle(item)).toBe(
      "Code Scout · Inspect authentication guards",
    );

    const html = renderHtml(
      <SubagentSummaryRow
        threadId="thread-1"
        turnId="turn-1"
        item={item}
        canCancel
        onCancel={() => {}}
      />,
    );
    expect(html).toContain('data-testid="subagent-summary-row"');
    expect(html).toContain('data-testid="subagent-summary-open-button"');
    expect(html).toContain('data-testid="subagent-cancel-native-1"');
    expect(html).not.toContain('data-testid="subagent-inline-detail"');
  });

  test("collects active and settled subagents and renders 32px SubagentsStatusCapsule", () => {
    const activeItem = makeSubagentItem({ status: "running" });
    const doneItem = makeSubagentItem({
      id: "subagent-uuid-done",
      subagentId: "uuid-done",
      nativeSubagentId: "native-done",
      status: "completed",
      canCancel: false,
    });
    const turns = [
      {
        id: "turn-1",
        items: [activeItem, doneItem],
      },
    ] as unknown as Turn[];

    const threadEntries = collectThreadSubagents(turns);
    expect(threadEntries).toHaveLength(2);
    expect(threadEntries[0]?.item.subagentId).toBe("uuid-1");
    expect(threadEntries[1]?.item.subagentId).toBe("uuid-done");

    const html = renderHtml(
      <SubagentsStatusCapsule
        threadId="thread-1"
        entries={threadEntries}
        controls={{
          canCancel: true,
          cancellingIds: new Set(),
          onCancel: () => {},
        }}
      />,
    );
    expect(html).toContain('data-testid="subagents-status-capsule"');
    expect(html).toContain('data-capsule-state="active"');
    expect(html).toContain("data-agent-avatar");
    expect(html).toContain("h-8");
    expect(html).not.toContain("backdrop-blur-md");

    const settledOnly = collectThreadSubagents([
      { id: "turn-done", items: [doneItem] },
    ] as unknown as Turn[]);
    expect(settledOnly).toHaveLength(1);
    const settledHtml = renderHtml(
      <SubagentsStatusCapsule threadId="thread-1" entries={settledOnly} />,
    );
    expect(settledHtml).toContain('data-testid="subagents-status-capsule"');
    expect(settledHtml).toContain('data-capsule-state="settled"');
    expect(settledHtml).toContain("data-agent-avatar");

    // At-limit (32) retains every entry without truncation.
    const atLimitItems = Array.from(
      { length: MAX_CAPSULE_SUBAGENT_ENTRIES },
      (_, idx) =>
        makeSubagentItem({
          id: `subagent-limit-${idx}`,
          subagentId: `limit-${idx}`,
          nativeSubagentId: `native-limit-${idx}`,
          status: "completed",
          canCancel: false,
        }),
    );
    expect(
      collectThreadSubagents([
        { id: "turn-at-limit", items: atLimitItems },
      ] as unknown as Turn[]),
    ).toHaveLength(MAX_CAPSULE_SUBAGENT_ENTRIES);

    // Over-limit (33 settled + 3 active = 36) keeps all 3 active entries first,
    // followed by the 29 most recent settled entries, dropping the 4 oldest settled.
    const overLimitItems: SubagentSummaryRowItem[] = [];
    for (let idx = 0; idx < 33; idx += 1) {
      overLimitItems.push(
        makeSubagentItem({
          id: `subagent-settled-${idx}`,
          subagentId: `settled-${idx}`,
          nativeSubagentId: `native-settled-${idx}`,
          status: "completed",
          canCancel: false,
        }),
      );
    }
    for (let idx = 0; idx < 3; idx += 1) {
      overLimitItems.push(
        makeSubagentItem({
          id: `subagent-active-${idx}`,
          subagentId: `active-${idx}`,
          nativeSubagentId: `native-active-${idx}`,
          status: "running",
          canCancel: true,
        }),
      );
    }
    const overLimitResult = collectThreadSubagents([
      { id: "turn-over-limit", items: overLimitItems },
    ] as unknown as Turn[]);
    expect(overLimitResult).toHaveLength(MAX_CAPSULE_SUBAGENT_ENTRIES);
    expect(
      overLimitResult.slice(0, 3).map((entry) => entry.item.subagentId),
    ).toEqual(["active-2", "active-1", "active-0"]);
    expect(overLimitResult[3]?.item.subagentId).toBe("settled-32");
    expect(overLimitResult[31]?.item.subagentId).toBe("settled-4");
  });

  test("renders SubagentDetailPaneContent with detailed trace + omission notice and honest summary-only fallback", () => {
    const detailedHtml = renderHtml(
      <SubagentDetailPaneContent
        item={makeSubagentItem({ traceOmittedCount: 5 })}
        canCancel
        onCancel={() => {}}
      />,
    );
    expect(detailedHtml).toContain('data-testid="subagent-detail-pane"');
    expect(detailedHtml).toContain('data-detailed-stream="true"');
    expect(detailedHtml).toContain('data-testid="subagent-detail-stop-button"');
    expect(detailedHtml).toContain(
      'data-testid="subagent-trace-omitted-notice"',
    );
    expect(detailedHtml).toContain('data-trace-kind="assistant_text"');
    expect(detailedHtml).toContain('data-trace-kind="tool_call"');
    expect(detailedHtml).toContain(
      'data-testid="subagent-trace-tool-progress"',
    );

    const summaryOnlyHtml = renderHtml(
      <SubagentDetailPaneContent
        item={makeSubagentItem({
          status: "completed",
          canCancel: false,
          hasDetailedStream: false,
          traceItems: [],
          summary: "Summarized auth module.",
        })}
      />,
    );
    expect(summaryOnlyHtml).toContain('data-detailed-stream="false"');
    expect(summaryOnlyHtml).toContain(
      'data-testid="subagent-summary-only-notice"',
    );
    expect(summaryOnlyHtml).toContain("Summarized auth module.");

    const reasoningHtml = renderHtml(
      <SubagentDetailPaneContent
        item={makeSubagentItem({
          traceItems: [
            {
              itemId: "trace-reasoning",
              kind: "reasoning",
              title: "Thinking",
              toolName: null,
              toolKind: null,
              status: null,
              text: "Checking token expiry branch.",
              inputPreview: null,
              output: null,
              error: "expand-for-ssr",
              truncated: false,
              completed: true,
            },
          ],
        })}
      />,
    );
    expect(reasoningHtml).toContain('data-trace-kind="reasoning"');
    expect(reasoningHtml).toContain("border-l border-border");
    expect(reasoningHtml).not.toContain(
      "rounded-xl border border-border-subtle bg-panel",
    );
  });

  test("renders WorkspaceSidePaneView with dynamic tab strip and closable subagent tab slot", () => {
    const tabId = useLayoutStore.getState().openSubagentTab({
      threadId: "thread-1",
      turnId: "turn-1",
      itemId: "subagent-uuid-1",
      subagentId: "uuid-1",
      nativeSubagentId: "native-1",
      title: "Code Scout",
    });
    const state = useLayoutStore.getState();

    const html = renderHtml(
      <WorkspaceSidePaneView
        executionRoot={null}
        activeSidePaneTabId={tabId}
        sidePaneTabOrder={state.sidePaneTabOrder}
        fileTabs={state.fileTabs}
        diffTabs={state.diffTabs}
        recentClosedTabs={state.recentClosedTabs}
        subagentTabs={state.subagentTabs}
        sideChatTabs={state.sideChatTabs}
        browserTabs={[]}
        subagentDirectoryThreadId={null}
        builtinTabOpenedAt={state.builtinTabOpenedAt}
        sidePaneFullView={false}
        platform="windows"
        onSelectTab={() => {}}
        onOpenNewTabLauncher={() => {}}
        onCloseTab={() => {}}
        onCloseOtherTabs={() => {}}
        onCloseAllTabs={() => {}}
        onReopenClosedTab={() => {}}
        onToggleFullView={() => {}}
        onReturnToConversation={() => {}}
        onClosePane={() => {}}
        renderSubagentDetailPane={(tab) => (
          <div data-testid="injected-subagent-slot">{tab.title}</div>
        )}
      />,
    );

    expect(html).toContain('data-testid="side-pane-tab-overview"');
    expect(html).not.toContain('data-testid="side-pane-tab-files"');
    expect(html).not.toContain('data-testid="side-pane-tab-changes"');
    expect(html).toContain('data-testid="side-pane-tab-subagent-uuid-1"');
    expect(html).toContain('data-testid="side-pane-close-subagent-uuid-1"');
    expect(html).toContain('data-testid="injected-subagent-slot"');
  });

  test("opens closable subagent directory tab, renders outer bottom-left SVG outcome badge, and renders settled capsule count", () => {
    const dirTabId = useLayoutStore
      .getState()
      .openSubagentDirectoryTab("thread-1");
    const state = useLayoutStore.getState();
    expect(state.subagentDirectoryThreadId).toBe("thread-1");
    expect(state.activeSidePaneTabId).toBe(dirTabId);

    const paneHtml = renderHtml(
      <WorkspaceSidePaneView
        executionRoot={null}
        activeSidePaneTabId={dirTabId}
        sidePaneTabOrder={state.sidePaneTabOrder}
        fileTabs={state.fileTabs}
        diffTabs={state.diffTabs}
        recentClosedTabs={state.recentClosedTabs}
        subagentTabs={state.subagentTabs}
        sideChatTabs={state.sideChatTabs}
        browserTabs={[]}
        subagentDirectoryThreadId={state.subagentDirectoryThreadId}
        builtinTabOpenedAt={state.builtinTabOpenedAt}
        sidePaneFullView={false}
        platform="windows"
        onSelectTab={() => {}}
        onOpenNewTabLauncher={() => {}}
        onCloseTab={() => useLayoutStore.getState().closeSubagentDirectoryTab()}
        onCloseOtherTabs={() => {}}
        onCloseAllTabs={() => {}}
        onReopenClosedTab={() => {}}
        onToggleFullView={() => {}}
        onReturnToConversation={() => {}}
        onClosePane={() => {}}
        renderSubagentDirectoryPane={(threadId) => (
          <div data-testid="injected-directory-slot">{threadId}</div>
        )}
      />,
    );
    expect(paneHtml).toContain(
      'data-testid="side-pane-tab-subagent-directory"',
    );
    expect(paneHtml).toContain(
      'data-testid="side-pane-close-subagent-directory"',
    );
    expect(paneHtml).toContain('data-testid="injected-directory-slot"');

    const avatarHtml = renderHtml(
      <SubagentStatusAvatar
        name="reviewer"
        status="completed"
        showResultBadge
        motionPaused
      />,
    );
    expect(avatarHtml).toContain('cx="3"');
    expect(avatarHtml).toContain('cy="17"');
    expect(avatarHtml).toContain('r="5.5"');

    const settledHtml = renderHtml(
      <SubagentsStatusCapsule
        threadId="thread-1"
        entries={[
          {
            turnId: "turn-1",
            item: makeSubagentItem({ status: "completed", canCancel: false }),
          },
        ]}
      />,
    );
    expect(settledHtml).toContain(i18n.t("subagents.settledCapsuleShortLabel"));
    expect(settledHtml).toContain(">1</span>");

    const commentCardsHtml = renderHtml(
      <AssistantCodeCommentCards
        cards={[
          {
            id: "c-1",
            relativePath: "src/app.ts",
            title: "Guard null input",
            body: "Return early when null.",
            startLine: 12,
            endLine: 15,
            priority: 1,
          },
        ]}
      />,
    );
    expect(commentCardsHtml).toContain(
      'data-testid="assistant-code-comment-cards"',
    );
    expect(commentCardsHtml).toContain(
      i18n.t("thread.codeCommentsCountOne", { count: 1 }),
    );
  });
});
