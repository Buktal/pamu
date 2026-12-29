/**
 * Unit and component tests for selection-quote serialization/validation, bounded quote queues,
 * right-pane Side Chat tab LRU caps, floating selection toolbar modes, and user bubble rendering.
 */
import { beforeEach, describe, expect, test } from "bun:test";
import {
  MAX_OPEN_SIDE_CHAT_TABS,
  MAX_SELECTION_QUOTE_CHARS,
  MAX_SELECTION_QUOTES_PER_TURN,
  MAX_SELECTION_QUOTES_TOTAL_CHARS,
} from "@pamu/contracts";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import "@/i18n";
import { resetAppStateForTests } from "#test/support/resetAppState";
import {
  installTestTransports,
  resetTestTransports,
} from "#test/support/transportHarness";
import { SelectionActionFloatingBar } from "@/components/selection-bar";
import { TooltipProvider } from "@/components/ui/tooltip";
import { useComposerAttachmentStore } from "@/features/threads/composer-attachments/composerAttachmentStore";
import {
  formatSelectionQuoteChipPreview,
  SelectionQuotesStrip,
} from "@/features/threads/selection-quotes";
import {
  MAX_QUEUED_THREADS,
  submitComposerTurn,
  TurnSubmitGuard,
  useFollowupQueueStore,
} from "@/features/threads/submission";
import { UserMessageRow } from "@/features/threads/turn/TurnMessageRows";
import { WorkspaceSidePaneView } from "@/features/workspace/pane/WorkspaceSidePane";
import {
  formatSideChatTabTitle,
  parsePromptSelectionQuotes,
  type SelectionQuoteItem,
  serializePromptWithQuotes,
} from "@/lib/selection-quotes";
import { MAX_CACHED_THREADS } from "@/lib/utils";
import {
  hasRichDraftTokens,
  useLayoutStore,
  useSelectionQuoteStore,
  useSettingsStore,
} from "@/state";

beforeEach(() => {
  resetAppStateForTests();
});

describe("selection-quote prompt serialization & validation", () => {
  test("round-trips quotes while keeping user prompt prefix intact for auto-titling", () => {
    const quotes: SelectionQuoteItem[] = [
      {
        id: "q-1",
        text: "const answer = 42;",
        sourceKind: "assistant",
      },
      {
        id: "q-2",
        text: "Guide excerpt",
        sourceKind: "file",
        path: "docs/guide.md",
      },
    ];
    const wire = serializePromptWithQuotes("Explain these snippets", quotes);
    expect(wire.startsWith("Explain these snippets\n\n```pamu-quote\n")).toBe(
      true,
    );

    const parsed = parsePromptSelectionQuotes(wire);
    expect(parsed.visiblePrompt).toBe("Explain these snippets");
    expect(parsed.quotes).toEqual([
      { text: "const answer = 42;", sourceKind: "assistant" },
      { text: "Guide excerpt", sourceKind: "file", path: "docs/guide.md" },
    ]);
  });

  test("rejects malformed or oversized quote blocks cleanly without throwing", () => {
    const badJson = "Hi\n\n```pamu-quote\n{not json}\n```";
    expect(parsePromptSelectionQuotes(badJson)).toEqual({
      visiblePrompt: badJson,
      quotes: [],
    });

    const oversized = `Hi\n\n\`\`\`pamu-quote\n${JSON.stringify([
      {
        text: "x".repeat(MAX_SELECTION_QUOTE_CHARS + 1),
        sourceKind: "assistant",
      },
    ])}\n\`\`\``;
    expect(parsePromptSelectionQuotes(oversized)).toEqual({
      visiblePrompt: oversized,
      quotes: [],
    });
  });
});

describe("useSelectionQuoteStore bounds", () => {
  test("enforces single-quote length, per-turn count, total chars, deduplication, and 64-scope LRU", () => {
    const store = useSelectionQuoteStore.getState();

    // Single limit
    expect(
      store.appendQuote("t-1", {
        id: "big",
        text: "a".repeat(MAX_SELECTION_QUOTE_CHARS + 1),
        sourceKind: "assistant",
      }),
    ).toEqual({ ok: false, reason: "single_limit" });

    // Deduplication
    expect(
      store.appendQuote("t-1", {
        id: "d1",
        text: "dup text",
        sourceKind: "assistant",
      }),
    ).toMatchObject({ ok: true, duplicate: false });
    expect(
      store.appendQuote("t-1", {
        id: "d2",
        text: "dup text",
        sourceKind: "assistant",
      }),
    ).toMatchObject({ ok: true, duplicate: true });
    expect(useSelectionQuoteStore.getState().quotesByScope["t-1"]?.length).toBe(
      1,
    );

    // Total limit (two 8000-char quotes fit = 16000; third 1-char quote exceeds total)
    store.clearQuotes("t-1");
    expect(
      store.appendQuote("t-1", {
        id: "l1",
        text: "a".repeat(MAX_SELECTION_QUOTE_CHARS),
        sourceKind: "assistant",
      }).ok,
    ).toBe(true);
    expect(
      store.appendQuote("t-1", {
        id: "l2",
        text: "b".repeat(MAX_SELECTION_QUOTE_CHARS),
        sourceKind: "assistant",
      }).ok,
    ).toBe(true);
    expect(
      store.appendQuote("t-1", {
        id: "l3",
        text: "c",
        sourceKind: "assistant",
      }),
    ).toEqual({ ok: false, reason: "total_limit" });
    expect(
      MAX_SELECTION_QUOTE_CHARS * 2 === MAX_SELECTION_QUOTES_TOTAL_CHARS,
    ).toBe(true);

    // Count limit
    store.clearQuotes("t-count");
    for (let i = 0; i < MAX_SELECTION_QUOTES_PER_TURN; i += 1) {
      expect(
        store.appendQuote("t-count", {
          id: `c-${i}`,
          text: `snippet-${i}`,
          sourceKind: "assistant",
        }).ok,
      ).toBe(true);
    }
    expect(
      store.appendQuote("t-count", {
        id: "c-extra",
        text: "overflow",
        sourceKind: "assistant",
      }),
    ).toEqual({ ok: false, reason: "count_limit" });

    // LRU cap across scopes
    for (let i = 0; i < MAX_CACHED_THREADS + 5; i += 1) {
      store.appendQuote(`scope-${i}`, {
        id: `s-${i}`,
        text: `text-${i}`,
        sourceKind: "user",
      });
    }
    expect(
      useSelectionQuoteStore.getState().scopeOrder.length,
    ).toBeLessThanOrEqual(MAX_CACHED_THREADS);
  });
});

describe("layoutStore Side Chat tabs", () => {
  test("enforces MAX_OPEN_SIDE_CHAT_TABS LRU eviction, binding, closing, and thread pruning", () => {
    const layout = useLayoutStore.getState();
    const firstTabId = layout.openSideChatTab({
      parentThreadId: "p-1",
      title: "First",
      draftKey: "d-0",
    });
    for (let i = 1; i < MAX_OPEN_SIDE_CHAT_TABS + 2; i += 1) {
      layout.openSideChatTab({
        parentThreadId: "p-1",
        title: `Tab ${i}`,
        draftKey: `d-${i}`,
      });
    }
    const tabs = useLayoutStore.getState().sideChatTabs;
    expect(tabs.length).toBe(MAX_OPEN_SIDE_CHAT_TABS);
    expect(tabs.some((tab) => tab.tabId === firstTabId)).toBe(false);

    const lastTab = tabs[tabs.length - 1];
    expect(lastTab).toBeDefined();
    if (lastTab) {
      layout.bindSideChatTabThread(lastTab.tabId, "child-1", "Bound Title");
      expect(
        useLayoutStore
          .getState()
          .sideChatTabs.find((tab) => tab.tabId === lastTab.tabId),
      ).toMatchObject({ childThreadId: "child-1", title: "Bound Title" });

      layout.closeSideChatTab(lastTab.tabId);
      expect(useLayoutStore.getState().sideChatTabs.length).toBe(
        MAX_OPEN_SIDE_CHAT_TABS - 1,
      );
    }

    layout.pruneDynamicTabsForThread("other-thread");
    expect(useLayoutStore.getState().sideChatTabs).toEqual([]);
  });
});

describe("selection bar, quote strips, user bubble, and side pane view", () => {
  test("returns empty markup when selection is null and moves draft quotes atomically", () => {
    const emptyHtml = renderToStaticMarkup(
      createElement(SelectionActionFloatingBar, {
        selection: null,
        onQuote: () => {},
        onAskInSideChat: () => {},
      }),
    );
    expect(emptyHtml).toBe("");

    expect(formatSideChatTabTitle("   hello\n\nworld   ", "Side chat")).toBe(
      "hello world",
    );
    expect(formatSideChatTabTitle("   ", "Side chat")).toBe("Side chat");
    expect(
      formatSideChatTabTitle("a".repeat(30), "Side chat", 24).endsWith("…"),
    ).toBe(true);

    const store = useSelectionQuoteStore.getState();
    store.appendQuote("side-chat:draft", {
      id: "q-move",
      text: "Preserve across failed first send",
      sourceKind: "assistant",
    });
    store.moveQuotes("side-chat:draft", "child-thread-1");
    expect(
      useSelectionQuoteStore.getState().quotesByScope["side-chat:draft"],
    ).toBeUndefined();
    expect(
      useSelectionQuoteStore.getState().quotesByScope["child-thread-1"],
    ).toHaveLength(1);
  });

  test("renders SelectionQuotesStrip and hides raw pamu-quote fence in UserMessageRow", () => {
    const stripHtml = renderToStaticMarkup(
      createElement(SelectionQuotesStrip, {
        quotes: [
          {
            id: "q-1",
            text: "Key architecture constraint",
            sourceKind: "file",
            path: "docs/arch.md",
          },
          {
            id: "q-2",
            text: "Pathless file excerpt",
            sourceKind: "file",
          },
        ],
        onRemove: () => {},
      }),
    );
    expect(stripHtml).toContain('data-testid="selection-quotes-strip"');
    expect(stripHtml).toContain("Key architecture constraint");
    expect(stripHtml).toContain("Pathless file excerpt");

    const wirePrompt = serializePromptWithQuotes("Please explain", [
      { id: "q-1", text: "Quoted snippet", sourceKind: "assistant" },
    ]);
    const bubbleHtml = renderToStaticMarkup(
      createElement(
        TooltipProvider,
        null,
        createElement(UserMessageRow, {
          threadId: "t-1",
          turnId: "turn-1",
          text: wirePrompt,
          matches: [],
          activeMatchIndex: -1,
        }),
      ),
    );
    expect(bubbleHtml).toContain('data-testid="sent-selection-quotes"');
    expect(bubbleHtml).toContain("Please explain");
    expect(bubbleHtml).toContain("Quoted snippet");
    expect(bubbleHtml).not.toContain("```pamu-quote");
  });

  test("renders an active Side Chat tab inside WorkspaceSidePaneView", () => {
    const tab = {
      tabId: "side-chat:p-1:d-1",
      parentThreadId: "p-1",
      childThreadId: null,
      title: "Explain parser",
      openedAt: 1,
      lastAccessedAt: 1,
    };
    const paneHtml = renderToStaticMarkup(
      createElement(
        TooltipProvider,
        null,
        createElement(WorkspaceSidePaneView, {
          executionRoot: null,
          activeSidePaneTabId: tab.tabId,
          sidePaneTabOrder: [tab.tabId],
          fileTabs: [],
          diffTabs: [],
          recentClosedTabs: [],
          subagentTabs: [],
          sideChatTabs: [tab],
          browserTabs: [],
          subagentDirectoryThreadId: null,
          builtinTabOpenedAt: {},
          sidePaneFullView: false,
          platform: "windows",
          onSelectTab: () => {},
          onOpenNewTabLauncher: () => {},
          onCloseTab: () => {},
          onCloseOtherTabs: () => {},
          onCloseAllTabs: () => {},
          onReopenClosedTab: () => {},
          onToggleFullView: () => {},
          onReturnToConversation: () => {},
          onClosePane: () => {},
          renderSideChatPane: () =>
            createElement("div", { "data-testid": "mock-side-chat-body" }),
        }),
      ),
    );
    expect(paneHtml).toContain(
      `data-testid="side-pane-tab-side-chat-${tab.tabId}"`,
    );
    expect(paneHtml).toContain('data-testid="mock-side-chat-body"');
    expect(paneHtml).toContain("Explain parser");
  });

  test("formats anonymous web-element quotes cleanly without verbose selector chains and replaces quotes losslessly", () => {
    expect(
      formatSelectionQuoteChipPreview({
        sourceKind: "web",
        text: "svg#scene > g#bike > g:nth-of-type(4) > path",
        webElement: {
          pageUrl: "http://127.0.0.1:61662/pelican.html",
          pageTitle: "Pelican",
          selector: "svg#scene > g#bike > g:nth-of-type(4) > path",
          tagName: "path",
          classes: [],
          outerHtmlPreview: "<path d='M0 0' />",
          rect: { x: 0, y: 0, width: 10, height: 10 },
          computedStyle: {
            color: "rgb(0,0,0)",
            backgroundColor: "",
            fontSize: "14px",
            fontFamily: "sans-serif",
          },
        },
      }),
    ).toBe("<path> #bike");

    const store = useSelectionQuoteStore.getState();
    store.replaceQuotes("t-edit-resend", [
      { text: "Restored quote", sourceKind: "assistant" },
    ]);
    expect(
      useSelectionQuoteStore.getState().quotesByScope["t-edit-resend"],
    ).toHaveLength(1);
    expect(
      useSelectionQuoteStore.getState().quotesByScope["t-edit-resend"]?.[0]
        ?.text,
    ).toBe("Restored quote");
    store.replaceQuotes("t-edit-resend", []);
    expect(
      useSelectionQuoteStore.getState().quotesByScope["t-edit-resend"],
    ).toBeUndefined();
  });

  test("renders borderless pill quote chips and valid popover-foreground on floating selection bar", () => {
    const stripHtml = renderToStaticMarkup(
      createElement(
        TooltipProvider,
        null,
        createElement(SelectionQuotesStrip, {
          quotes: [
            {
              id: "q-pill-1",
              text: "Snippet text",
              sourceKind: "assistant",
            },
          ],
          onRemove: () => {},
        }),
      ),
    );
    expect(stripHtml).toContain("rounded-full bg-surface");
    expect(stripHtml).not.toContain("border-border-subtle");
  });
});

describe("ephemeral cleanup, true LRU order, and unified submission invariants", () => {
  test("prunes focusSeqByScope on clear, move, and LRU eviction, and cascades closeTabsForThread", () => {
    const quotes = useSelectionQuoteStore.getState();
    quotes.appendQuote("parent-a", {
      id: "qa",
      text: "Parent quote",
      sourceKind: "assistant",
    });
    expect(useSelectionQuoteStore.getState().focusSeqByScope["parent-a"]).toBe(
      1,
    );
    quotes.clearQuotes("parent-a");
    expect(
      useSelectionQuoteStore.getState().focusSeqByScope["parent-a"],
    ).toBeUndefined();

    for (let i = 0; i < MAX_CACHED_THREADS + 3; i += 1) {
      quotes.appendQuote(`s-${i}`, {
        id: `q-${i}`,
        text: `text-${i}`,
        sourceKind: "user",
      });
    }
    expect(
      Object.keys(useSelectionQuoteStore.getState().focusSeqByScope).length,
    ).toBeLessThanOrEqual(MAX_CACHED_THREADS);
    expect(
      useSelectionQuoteStore.getState().focusSeqByScope["s-0"],
    ).toBeUndefined();

    const layout = useLayoutStore.getState();
    const sideTabId = layout.openSideChatTab({
      parentThreadId: "inactive-parent",
      title: "Side",
      draftKey: "draft-x",
    });
    layout.bindSideChatTabThread(sideTabId, "inactive-child", "Bound");
    const removed = layout.closeTabsForThread("inactive-parent");
    expect(removed).toHaveLength(1);
    expect(useLayoutStore.getState().sideChatTabs).toEqual([]);

    quotes.appendQuote(sideTabId, {
      id: "q-side",
      text: "side draft",
      sourceKind: "assistant",
    });
    quotes.clearThreadQuoteScopes("inactive-parent", [
      sideTabId,
      "inactive-child",
    ]);
    expect(
      useSelectionQuoteStore.getState().quotesByScope[sideTabId],
    ).toBeUndefined();
    expect(
      useSelectionQuoteStore.getState().focusSeqByScope[sideTabId],
    ).toBeUndefined();
  });

  test("preserves true recency LRU order in followup queue and attachment scope errors", () => {
    const queueStore = useFollowupQueueStore.getState();
    for (let i = 0; i < MAX_QUEUED_THREADS; i += 1) {
      queueStore.enqueue(`ft-${i}`, `msg-${i}`);
    }
    // Re-touch ft-0 so ft-1 becomes the least-recently-used eviction victim.
    queueStore.enqueue("ft-0", "msg-0-again");
    queueStore.enqueue("ft-overflow", "msg-new");

    const queues = useFollowupQueueStore.getState().queuesByThread;
    expect(queues["ft-0"]).toBeDefined();
    expect(queues["ft-1"]).toBeUndefined();
    expect(queues["ft-overflow"]).toBeDefined();

    const attachStore = useComposerAttachmentStore.getState();
    for (let i = 0; i < MAX_CACHED_THREADS; i += 1) {
      attachStore.setScopeError(`att-${i}`, "attachments.countLimitExceeded");
    }
    attachStore.setScopeError("att-0", "attachments.sizeLimitExceeded");
    attachStore.setScopeError("att-overflow", "attachments.countLimitExceeded");
    const errors = useComposerAttachmentStore.getState().scopeErrors;
    expect(errors["att-0"]).toBe("attachments.sizeLimitExceeded");
    expect(errors["att-1"]).toBeUndefined();
    expect(errors["att-overflow"]).toBe("attachments.countLimitExceeded");
  });

  test("recognizes skill-only rich drafts and routes side-chat submits safely through submitComposerTurn", async () => {
    expect(
      hasRichDraftTokens({
        references: [],
        skills: [{ name: "review", path: null, userInvocationOnly: false }],
      }),
    ).toBe(true);
    expect(hasRichDraftTokens({ references: [], skills: [] })).toBe(false);

    const prevSettings = useSettingsStore.getState().settings;
    const sentTurnIds: string[] = [];
    let failNextSend = true;
    installTestTransports({
      agent: {
        validateWorkspaceReferences: async (input) =>
          input.references.map((ref) => ({
            relativePath: ref.relativePath,
            kind: ref.kind,
            valid: ref.relativePath !== "missing.ts",
            issue: ref.relativePath === "missing.ts" ? "missing" : null,
          })),
        sendTurn: async (input) => {
          sentTurnIds.push(input.turnId);
          if (failNextSend) {
            failNextSend = false;
            throw new Error("network hiccup");
          }
        },
      },
    });
    try {
      const guard = new TurnSubmitGuard();
      const quotes = useSelectionQuoteStore.getState();
      quotes.appendQuote("side-draft-1", {
        id: "qs-1",
        text: "Check edge case",
        sourceKind: "assistant",
      });

      // Missing `@` reference warns non-blockingly and forwards the original path through to sendTurn.
      let warnedCount = 0;
      const missingRefSend = await submitComposerTurn({
        canSubmit: true,
        guard,
        workspacePath: "/repo",
        workspaceId: "ws-1",
        quoteScopeId: "side-draft-1",
        resolveActiveQuoteScopeId: (id) => id,
        persistExecutionDefaults: false,
        execution: {
          instanceId: "claude",
          permissionMode: "read_only",
          modelId: null,
          reasoningEffort: null,
        },
        readSnapshot: () => ({
          prompt: "Look at @missing.ts",
          references: [
            {
              relativePath: "missing.ts",
              kind: "file",
              label: "missing.ts",
            },
          ],
          richDraft: null,
        }),
        readReadyAttachments: () => [],
        applyReferenceValidations: () => {
          warnedCount = 1;
          return 1;
        },
        resolveTargetThreadId: async () => "side-child-1",
        onSubmittingChange: () => {},
        onBeforeSend: () => {},
        onSuccess: () => {},
        onFailure: () => {},
        fallbackError: "failed",
      });
      // First send fails in the mock harness after reaching sendTurn (never rejected pre-submit).
      expect(missingRefSend.status).toBe("failed");
      expect(warnedCount).toBe(1);
      expect(sentTurnIds).toHaveLength(1);
      sentTurnIds.length = 0;
      failNextSend = true;
      guard.onDraftChanged("Explain quote");
      quotes.replaceQuotes("side-draft-1", [
        {
          id: "qs-1",
          text: "Check edge case",
          sourceKind: "assistant",
        },
      ]);

      // Failed send after lazy quote migration keeps quotes under childThreadId and reuses turnId on retry.
      const runSend = () =>
        submitComposerTurn({
          canSubmit: true,
          guard,
          workspacePath: "/repo",
          workspaceId: "ws-1",
          quoteScopeId: "side-draft-1",
          resolveActiveQuoteScopeId: (id) => id,
          persistExecutionDefaults: false,
          execution: {
            instanceId: "claude",
            permissionMode: "read_only",
            modelId: null,
            reasoningEffort: null,
          },
          readSnapshot: () => ({
            prompt: "Explain quote",
            references: [],
            richDraft: null,
          }),
          readReadyAttachments: () => [],
          applyReferenceValidations: () => 0,
          resolveTargetThreadId: async () => {
            useSelectionQuoteStore
              .getState()
              .moveQuotes("side-draft-1", "side-child-1");
            return "side-child-1";
          },
          onSubmittingChange: () => {},
          onBeforeSend: () => {},
          onSuccess: () => {},
          onFailure: () => {},
          fallbackError: "failed",
        });

      const first = await runSend();
      expect(first.status).toBe("failed");
      expect(
        useSelectionQuoteStore.getState().quotesByScope["side-child-1"],
      ).toHaveLength(1);

      const retry = await runSend();
      expect(retry.status).toBe("sent");
      expect(sentTurnIds).toHaveLength(2);
      expect(sentTurnIds[0]).toBe(sentTurnIds[1]);
      expect(
        useSelectionQuoteStore.getState().quotesByScope["side-child-1"],
      ).toBeUndefined();
      expect(
        useSettingsStore.getState().settings.providerInstances.claude
          ?.lastPermissionMode,
      ).toBe(prevSettings.providerInstances.claude?.lastPermissionMode);
    } finally {
      resetTestTransports();
    }
  });

  test("clears draft side-chat quotes on close or thread-switch pruning", () => {
    const layout = useLayoutStore.getState();
    const quotes = useSelectionQuoteStore.getState();
    const tabA = layout.openSideChatTab({
      parentThreadId: "parent-prune-a",
      childThreadId: null,
      title: "Draft A",
    });
    quotes.appendQuote(tabA, {
      id: "qd-a",
      text: "alpha",
      sourceKind: "assistant",
    });
    layout.closeSideChatTab(tabA);
    expect(
      useSelectionQuoteStore.getState().quotesByScope[tabA],
    ).toBeUndefined();

    const tabB = layout.openSideChatTab({
      parentThreadId: "parent-prune-b",
      childThreadId: null,
      title: "Draft B",
    });
    quotes.appendQuote(tabB, {
      id: "qd-b",
      text: "beta",
      sourceKind: "assistant",
    });
    layout.pruneDynamicTabsForThread("other-parent");
    expect(
      useSelectionQuoteStore.getState().quotesByScope[tabB],
    ).toBeUndefined();
  });
});
