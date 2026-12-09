/**
 * Frontend unit & component tests for native read-only Subagent 4-surface UI:
 * - Plane 1: `SubagentSummaryRow` live step ticker, side-pane navigation, and lightweight Pi card rendering
 * - Plane 2: `SubagentActivityCapsule` stacked active count, duration formatting, and Stop cancellation
 * - Plane 3: `SubagentSidePane` multi-tab switching/closing, trace item rendering, live stream overlay, and 16/17 ended LRU eviction
 * - Plane 4: `ApprovalInteractionCard` & `QuestionInteractionCard` subagent origin badge
 */

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
  type InteractionRequest,
  MAX_CACHED_ENDED_SUBAGENTS_UI,
  type SubagentDetailItem,
  type ThreadSubagentDetail,
  type ThreadSubagentSummary,
} from "@pamu/contracts";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { I18nextProvider } from "react-i18next";
import {
  formatSubagentElapsed,
  SubagentActivityCapsule,
  SubagentSidePaneBody,
  SubagentSummaryRow,
  subagentCacheKey,
  useSubagentStore,
} from "@/features/subagents";
import { ApprovalInteractionCard } from "@/features/threads/interactions/ApprovalInteractionCard";
import { QuestionInteractionCard } from "@/features/threads/interactions/QuestionInteractionCard";
import i18n from "@/i18n";
import { useLayoutStore } from "@/state";
import { installTestTransports } from "../../support/transportHarness";

function makeSubagent(
  overrides: Partial<ThreadSubagentSummary> = {},
): ThreadSubagentSummary {
  return {
    id: overrides.id ?? "sa-1",
    threadId: overrides.threadId ?? "thread-1",
    parentTurnId: overrides.parentTurnId ?? "turn-1",
    parentToolCallId: overrides.parentToolCallId ?? "call-1",
    nativeSubagentId: overrides.nativeSubagentId ?? "native-sa-1",
    name: overrides.name ?? "Researcher",
    role: overrides.role ?? "research",
    taskTitle: overrides.taskTitle ?? "Audit runtime hooks",
    promptPreview: overrides.promptPreview ?? "Inspect core/runtime hooks",
    status: overrides.status ?? "running",
    canCancel: overrides.canCancel ?? true,
    hasDetailedStream: overrides.hasDetailedStream ?? true,
    currentStepSummary: overrides.currentStepSummary ?? "Reading hooks.rs",
    detailsPruned: overrides.detailsPruned ?? false,
    itemCount: overrides.itemCount ?? 2,
    itemsTruncated: overrides.itemsTruncated ?? false,
    startedAt: overrides.startedAt ?? 1_000_000,
    endedAt: overrides.endedAt ?? null,
    updatedAt: overrides.updatedAt ?? 1_003_000,
  };
}

function makeDetail(
  subagent: ThreadSubagentSummary,
  items: SubagentDetailItem[] = [],
): ThreadSubagentDetail {
  return { subagent, items };
}

function renderHtml(node: React.ReactElement): string {
  return renderToStaticMarkup(createElement(I18nextProvider, { i18n }, node));
}

describe("Native Subagent 4-Surface UI", () => {
  let restoreTransport: (() => void) | null = null;

  beforeEach(async () => {
    await i18n.changeLanguage("zh-CN");
    useSubagentStore.getState().reset();
    useLayoutStore.setState({ sidePaneOpen: false, sidePaneTab: "files" });
  });

  afterEach(() => {
    restoreTransport?.();
    restoreTransport = null;
  });

  test("Plane 1: renders single-line summary with live step ticker and Pi lightweight disclosure metadata", () => {
    const richSummary = makeSubagent({
      id: "sa-rich",
      name: "Explorer",
      taskTitle: "Check adapters",
      currentStepSummary: "Scanning codex/src/session.rs",
      hasDetailedStream: true,
    });
    const html = renderHtml(
      createElement(SubagentSummaryRow, {
        threadId: "thread-1",
        item: {
          id: "subagent-sa-rich",
          subagentId: "sa-rich",
          nativeSubagentId: "native-rich",
          name: "Explorer",
          role: "research",
          taskTitle: "Check adapters",
          status: "running",
          summary: "Scanning codex/src/session.rs",
          startedAt: 1_000,
          endedAt: null,
        },
        liveSummary: richSummary,
      }),
    );

    expect(html).toContain("subagent-summary-row");
    expect(html).toContain("Explorer");
    expect(html).toContain("Check adapters");
    expect(html).toContain("Scanning codex/src/session.rs");
    expect(html).toContain("subagent-live-step");

    // Lightweight Pi card marks aria-expanded="false" initially so clicking expands inline instead of opening side pane.
    const piSummary = makeSubagent({
      id: "sa-pi",
      name: "Planner",
      taskTitle: "Outline refactor",
      hasDetailedStream: false,
      canCancel: false,
      status: "completed",
    });
    const piHtml = renderHtml(
      createElement(SubagentSummaryRow, {
        threadId: "thread-1",
        item: {
          id: "subagent-sa-pi",
          subagentId: "sa-pi",
          nativeSubagentId: "native-pi",
          name: "Planner",
          role: "planner",
          taskTitle: "Outline refactor",
          status: "completed",
          summary: "Done",
          startedAt: 1_000,
          endedAt: 2_000,
        },
        liveSummary: piSummary,
      }),
    );
    expect(piHtml).toContain('aria-expanded="false"');
    expect(piHtml).toContain("已完成");
  });

  test("Plane 2: renders stacked active capsule above composer, formats elapsed time, and cancels subagent", async () => {
    const cancelled: Array<{ threadId: string; subagentId: string }> = [];
    restoreTransport = installTestTransports({
      agent: {
        cancelThreadSubagent: async (req) => {
          cancelled.push(req);
        },
      },
    });

    const running = makeSubagent({
      id: "sa-run-1",
      taskTitle: "Runtime timeline audit",
      status: "running",
      canCancel: true,
    });
    const completed = makeSubagent({
      id: "sa-done-2",
      taskTitle: "Finished check",
      status: "completed",
      canCancel: false,
      endedAt: 1_005_000,
    });

    const html = renderHtml(
      createElement(SubagentActivityCapsule, {
        threadId: "thread-1",
        subagents: [running, completed],
      }),
    );
    expect(html).toContain("subagent-activity-capsule");
    expect(html).toContain("活跃中 1");

    const elapsedShort = formatSubagentElapsed(
      1_000,
      null,
      4_500,
      (key, vars) => i18n.t(key, vars),
    );
    expect(elapsedShort).toContain("3");
    const elapsedMin = formatSubagentElapsed(0, null, 125_000, (key, vars) =>
      i18n.t(key, vars),
    );
    expect(elapsedMin).toContain("2");
    expect(elapsedMin).toContain("5");

    await useSubagentStore.getState().cancelSubagent("thread-1", "sa-run-1");
    expect(cancelled).toEqual([
      { threadId: "thread-1", subagentId: "sa-run-1" },
    ]);
  });

  test("Plane 3: enforces strict 16-entry ended LRU eviction, streams live items, and renders multi-tab side pane", async () => {
    const fetchCounts = new Map<string, number>();
    restoreTransport = installTestTransports({
      agent: {
        getThreadSubagentDetail: async ({ threadId, subagentId }) => {
          fetchCounts.set(subagentId, (fetchCounts.get(subagentId) ?? 0) + 1);
          return makeDetail(
            makeSubagent({
              id: subagentId,
              threadId,
              taskTitle: `Task ${subagentId}`,
              status: "completed",
              canCancel: false,
              endedAt: 2_000_000,
            }),
            [
              {
                itemId: "item-1",
                ordinal: 1,
                kind: "assistant_text",
                title: null,
                toolName: null,
                toolKind: null,
                status: null,
                text: `Trace output for ${subagentId}`,
                inputPreview: null,
                output: null,
                outputTruncated: false,
                error: null,
                createdAt: 1_000_000,
                completedAt: 1_001_000,
              },
            ],
          );
        },
      },
    });

    // Load 16 ended subagents -> all 16 stay cached.
    for (let i = 1; i <= MAX_CACHED_ENDED_SUBAGENTS_UI; i += 1) {
      await useSubagentStore
        .getState()
        .loadSubagentDetail("thread-1", `ended-${i}`);
    }
    expect(useSubagentStore.getState().endedLruOrder.length).toBe(
      MAX_CACHED_ENDED_SUBAGENTS_UI,
    );
    expect(
      useSubagentStore.getState().detailsByKey[
        subagentCacheKey("thread-1", "ended-1")
      ],
    ).toBeDefined();

    // Load 17th ended subagent -> oldest (`ended-1`) is evicted from cache!
    await useSubagentStore
      .getState()
      .loadSubagentDetail("thread-1", "ended-17");
    expect(useSubagentStore.getState().endedLruOrder.length).toBe(
      MAX_CACHED_ENDED_SUBAGENTS_UI,
    );
    expect(
      useSubagentStore.getState().detailsByKey[
        subagentCacheKey("thread-1", "ended-1")
      ],
    ).toBeUndefined();
    expect(
      useSubagentStore.getState().detailsByKey[
        subagentCacheKey("thread-1", "ended-17")
      ],
    ).toBeDefined();

    // Open two tabs in SubagentSidePane, stream a live tool item, and verify rendered HTML.
    useSubagentStore.getState().openSubagent("thread-1", "ended-16");
    useSubagentStore.getState().openSubagent("thread-1", "ended-17");
    expect(useLayoutStore.getState().sidePaneOpen).toBe(true);
    expect(useLayoutStore.getState().sidePaneTab).toBe("subagents");

    useSubagentStore.getState().applyLiveSubagentItem("thread-1", "ended-17", {
      itemId: "tool:1",
      ordinal: 2,
      kind: "tool_call",
      title: "Read hooks.rs",
      toolName: "Read",
      toolKind: "file_read",
      status: "completed",
      text: null,
      inputPreview: '{"path":"hooks.rs"}',
      output: "ok",
      outputTruncated: false,
      error: null,
      createdAt: 1_002_000,
      completedAt: 1_003_000,
    });

    const storeState = useSubagentStore.getState();
    const paneHtml = renderHtml(
      createElement(SubagentSidePaneBody, {
        threadId: "thread-1",
        subagents: [],
        openTabs: storeState.openTabsByThread["thread-1"] ?? [],
        activeTabId: storeState.activeTabByThread["thread-1"] ?? null,
        detailsByKey: storeState.detailsByKey,
        cancellingByKey: storeState.cancellingByKey,
        onSelectTab: storeState.selectSubagentTab,
        onCloseTab: storeState.closeSubagentTab,
        onRetryLoad: () => {},
        onCancelSubagent: () => {},
      }),
    );
    expect(paneHtml).toContain("subagent-side-pane");
    expect(paneHtml).toContain("Task ended-16");
    expect(paneHtml).toContain("Task ended-17");
    expect(paneHtml).toContain("Trace output for ended-17");
    expect(paneHtml).toContain("Read hooks.rs");

    // Closing tabs falls back cleanly to sibling tab, then back to Files when empty.
    useSubagentStore.getState().closeSubagentTab("thread-1", "ended-17");
    expect(useSubagentStore.getState().activeTabByThread["thread-1"]).toBe(
      "ended-16",
    );
    useSubagentStore.getState().closeSubagentTab("thread-1", "ended-16");
    expect(useLayoutStore.getState().sidePaneTab).toBe("files");
  });

  test("Plane 4: renders SubagentOriginBadge on bubbled Approval and Question interaction cards", () => {
    const approvalReq: Extract<InteractionRequest, { kind: "approval" }> = {
      id: "req-1",
      turnId: "turn-1",
      kind: "approval",
      title: "Bash",
      detail: "git diff",
      options: [{ id: "allow", label: "Allow", description: null }],
      subagentOrigin: {
        subagentId: "sa-9",
        name: "CodeReviewer",
        role: "reviewer",
      },
    };
    const approvalHtml = renderHtml(
      createElement(ApprovalInteractionCard, {
        request: approvalReq,
        queueCount: 1,
        submitting: false,
        errorMessage: null,
        onRespond: () => {},
      }),
    );
    expect(approvalHtml).toContain("subagent-origin-badge");
    expect(approvalHtml).toContain("来自子 Agent：CodeReviewer");

    const questionReq: Extract<InteractionRequest, { kind: "question" }> = {
      id: "req-2",
      turnId: "turn-1",
      kind: "question",
      questions: [
        {
          id: "q1",
          prompt: "Proceed with refactor?",
          options: [{ id: "yes", label: "Yes", description: null }],
          multiple: false,
          allowsText: true,
          sensitive: false,
        },
      ],
      subagentOrigin: {
        subagentId: "sa-10",
        name: "Architect",
        role: "architect",
      },
    };
    const questionHtml = renderHtml(
      createElement(QuestionInteractionCard, {
        request: questionReq,
        queueCount: 1,
        draft: {},
        submitting: false,
        errorMessage: null,
        onDraftChange: () => {},
        onRespond: () => {},
      }),
    );
    expect(questionHtml).toContain("subagent-origin-badge");
    expect(questionHtml).toContain("来自子 Agent：Architect");
  });
});
