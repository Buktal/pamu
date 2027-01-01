/**
 * Regression suite covering wide thread axis polish, user prompt bubble geometry,
 * selection-safe streaming Markdown reveal, running tool progress indicators, shared bottom dock
 * transitions (with persistent queued follow-ups), and the turn navigator rail.
 */

import { describe, expect, test } from "bun:test";
import type {
  ExecutionPlan,
  InteractionRequest,
  Thread,
  Turn,
} from "@pamu/contracts";
import { renderToStaticMarkup } from "react-dom/server";
import { I18nextProvider } from "react-i18next";
import {
  createStreamingRevealRehypePlugin,
  hasActiveSelectionInside,
  isRevealExcludedNode,
  splitStreamingRevealUnits,
} from "@/components/markdown/useStreamingTextReveal";
import {
  enqueueQueuedSummary,
  resolveQueuedSummaryPlaybackQueue,
} from "@/components/motion";
import { TooltipProvider } from "@/components/ui/tooltip";
import type { ThreadActivityState } from "@/features/threads/submission/threadActivityModel";
import {
  THREAD_BOTTOM_DOCK_ENTER_SEC,
  THREAD_BOTTOM_DOCK_EXIT_SEC,
  ThreadBottomDock,
} from "@/features/threads/ThreadBottomDock";
import {
  buildTurnNavigatorItems,
  resolveTurnTickVisualState,
  shouldShowTurnNavigator,
  TURN_NAVIGATOR_TICK_PITCH_PX,
  TurnNavigatorRail,
} from "@/features/threads/timeline/TurnNavigatorRail";
import type { TimelineRow } from "@/features/threads/timeline/timelineModel";
import { ExecutionPlanCapsule } from "@/features/threads/turn/ExecutionPlanCapsule";
import { ToolCallRow } from "@/features/threads/turn/ToolCallRow";
import {
  USER_BUBBLE_COLLAPSE_THRESHOLD_PX,
  USER_BUBBLE_COLLAPSED_HEIGHT_PX,
  UserMessageRow,
} from "@/features/threads/turn/TurnMessageRows";
import type { ToolCallTurnItem } from "@/features/threads/turn/turnWorkModel";
import {
  buildTurnWorkPresentation,
  resolveStreamingReasoningSummary,
} from "@/features/threads/turn/turnWorkModel";
import i18n from "@/i18n";
import { THREAD_CONTENT_AXIS_CLASS } from "@/lib/utils";

function renderHtml(element: React.ReactElement): string {
  return renderToStaticMarkup(
    <I18nextProvider i18n={i18n}>
      <TooltipProvider>{element}</TooltipProvider>
    </I18nextProvider>,
  );
}

function makeThread(): Thread {
  return {
    id: "thread-stage-1",
    workspaceId: "ws-1",
    title: "Thread stage test",
    provider: {
      provider: "codex",
      instanceId: "inst-1",
      model: "gpt-5.4",
      reasoningEffort: "medium",
    },
    instanceId: "inst-1",
    modelId: "gpt-5.4",
    reasoningEffort: "medium",
    permissionMode: "default",
    status: "idle",
    activeTurnId: null,
    createdAt: 1,
    updatedAt: 2,
    archivedAt: null,
    worktreePath: null,
    worktreeBranch: null,
    worktreeManaged: false,
    worktreeStatus: null,
    contextUsage: null,
    isContextUsagePending: false,
    importSourceProviderId: null,
    isImportHistoryTruncated: false,
  } as unknown as Thread;
}

function makeTurn(id: string, prompt: string): Turn {
  return {
    id,
    threadId: "thread-stage-1",
    prompt,
    response: "Done.",
    status: "completed",
    error: null,
    startedAt: 100,
    completedAt: 200,
    items: [],
    attachments: [],
    references: [],
    checkpoint: null,
  } as unknown as Turn;
}

function makeTimelineRow(
  id: string,
  prompt: string,
  showUserRow = true,
): TimelineRow {
  const turn = makeTurn(id, prompt);
  return {
    key: id,
    turnId: id,
    turn,
    status: turn.status,
    showUserRow,
    hasPendingInteraction: false,
    canRetry: false,
    isLatestStandardTurn: false,
    presentation: buildTurnWorkPresentation(turn, {
      hasPendingInteraction: false,
    }),
  };
}

function makeActivity(
  overrides: Partial<ThreadActivityState> = {},
): ThreadActivityState {
  return {
    activeTurnRunning: false,
    isStopping: false,
    isArchived: false,
    composerMode: "editable",
    composerEditable: true,
    composerPlusDisabled: false,
    sendDisabled: false,
    retryDisabled: false,
    showInteractionDock: false,
    showRecoveryBanner: false,
    showQueuedBanner: false,
    ...overrides,
  } as ThreadActivityState;
}

interface FakeNode {
  nodeType: number;
  parentNode: FakeElement | null;
}

interface FakeText extends FakeNode {
  nodeType: 3;
  data: string;
  splitText(offset: number): FakeText;
}

interface FakeElement extends FakeNode {
  nodeType: 1;
  tagName: string;
  className: string;
  attributes: Map<string, string>;
  styles: Map<string, string>;
  childNodes: FakeNode[];
  ownerDocument: FakeDocument;
  classList: {
    contains: (cls: string) => boolean;
    add: (cls: string) => void;
  };
  hasAttribute(name: string): boolean;
  setAttribute(name: string, value: string): void;
  removeAttribute(name: string): void;
  style: { setProperty: (name: string, value: string) => void };
  appendChild(child: FakeNode): FakeNode;
  insertBefore(newNode: FakeNode, refNode: FakeNode): FakeNode;
  contains(target: FakeNode | null): boolean;
}

interface FakeDocument {
  createElement(tag: string): FakeElement;
  createTreeWalker(root: FakeElement): { nextNode: () => FakeNode | null };
}

function createFakeDom() {
  const createElement = (tag: string, className = ""): FakeElement => {
    const attrs = new Map<string, string>();
    const styles = new Map<string, string>();
    const el: FakeElement = {
      nodeType: 1,
      tagName: tag.toUpperCase(),
      className,
      attributes: attrs,
      styles,
      childNodes: [],
      parentNode: null,
      ownerDocument: doc,
      classList: {
        contains: (cls: string) =>
          el.className.split(/\s+/).filter(Boolean).includes(cls),
        add: (cls: string) => {
          const tokens = el.className.split(/\s+/).filter(Boolean);
          if (!tokens.includes(cls)) {
            tokens.push(cls);
            el.className = tokens.join(" ");
          }
        },
      },
      hasAttribute: (name: string) => attrs.has(name),
      setAttribute: (name: string, value: string) => {
        attrs.set(name, value);
      },
      removeAttribute: (name: string) => {
        attrs.delete(name);
      },
      style: {
        setProperty: (name: string, value: string) => {
          styles.set(name, value);
        },
      },
      appendChild(child: FakeNode) {
        if (child.parentNode) {
          const prevIdx = child.parentNode.childNodes.indexOf(child);
          if (prevIdx >= 0) child.parentNode.childNodes.splice(prevIdx, 1);
        }
        child.parentNode = el;
        el.childNodes.push(child);
        return child;
      },
      insertBefore(newNode: FakeNode, refNode: FakeNode) {
        if (newNode.parentNode) {
          const prevIdx = newNode.parentNode.childNodes.indexOf(newNode);
          if (prevIdx >= 0) newNode.parentNode.childNodes.splice(prevIdx, 1);
        }
        const idx = el.childNodes.indexOf(refNode);
        newNode.parentNode = el;
        if (idx >= 0) {
          el.childNodes.splice(idx, 0, newNode);
        } else {
          el.childNodes.push(newNode);
        }
        return newNode;
      },
      contains(target: FakeNode | null) {
        let cur: FakeNode | null = target;
        while (cur) {
          if (cur === el) return true;
          cur = cur.parentNode;
        }
        return false;
      },
    };
    return el;
  };

  const createTextNode = (data: string): FakeText => {
    const text: FakeText = {
      nodeType: 3,
      data,
      parentNode: null,
      splitText(offset: number) {
        const tail = createTextNode(text.data.slice(offset));
        text.data = text.data.slice(0, offset);
        if (text.parentNode) {
          const idx = text.parentNode.childNodes.indexOf(text);
          tail.parentNode = text.parentNode;
          text.parentNode.childNodes.splice(idx + 1, 0, tail);
        }
        return tail;
      },
    };
    return text;
  };

  const doc: FakeDocument = {
    createElement: (tag: string) => createElement(tag),
    createTreeWalker(root: FakeElement) {
      const list: FakeNode[] = [];
      const visit = (node: FakeElement) => {
        for (const child of node.childNodes) {
          if (child.nodeType === 3) {
            list.push(child);
          } else if (child.nodeType === 1) {
            visit(child as FakeElement);
          }
        }
      };
      visit(root);
      let cursor = 0;
      return {
        nextNode: () =>
          cursor < list.length ? (list[cursor++] ?? null) : null,
      };
    },
  };

  return { doc, createElement, createTextNode };
}

describe("Wide thread axis and UserMessageRow bubble styling", () => {
  test("defines 1152px wide thread axis and renders rounded-tr-xs surface user bubble", () => {
    expect(THREAD_CONTENT_AXIS_CLASS).toBe("mx-auto w-full max-w-6xl");
    expect(USER_BUBBLE_COLLAPSE_THRESHOLD_PX).toBe(121);
    expect(USER_BUBBLE_COLLAPSED_HEIGHT_PX).toBe(120);

    const html = renderHtml(
      <UserMessageRow
        turnId="turn-1"
        text="Inspect the layout axis and bubble corner styling"
        matches={[]}
        activeMatchIndex={-1}
      />,
    );

    expect(html).toContain('data-testid="user-message-bubble"');
    expect(html).toContain("bg-message-user");
    expect(html).toContain("rounded-xl");
    expect(html).toContain("rounded-tr-xs");
    expect(html).toContain("@[624px]/conversation:max-w-xl");
  });
});

describe("Selection-safe streaming Markdown text reveal", () => {
  test("splits English words and CJK characters into reveal units and excludes code, table, svg, and katex blocks", () => {
    expect(splitStreamingRevealUnits("Hello world")).toEqual([
      "Hello",
      " ",
      "world",
    ]);
    expect(splitStreamingRevealUnits("你好世界")).toEqual([
      "你",
      "好",
      "世",
      "界",
    ]);

    const { createElement, createTextNode } = createFakeDom();
    const root = createElement("div");
    const paragraph = createElement("p");
    const proseText = createTextNode("Hello ");
    paragraph.appendChild(proseText);

    const pre = createElement("pre");
    const code = createElement("code");
    const codeText = createTextNode("const x = 1;");
    code.appendChild(codeText);
    pre.appendChild(code);

    const table = createElement("table");
    const cellText = createTextNode("cell");
    table.appendChild(cellText);

    const katex = createElement("span", "katex");
    const mathText = createTextNode("x^2");
    katex.appendChild(mathText);

    root.appendChild(paragraph);
    root.appendChild(pre);
    root.appendChild(table);
    root.appendChild(katex);

    const rootEl = root as unknown as HTMLElement;
    expect(isRevealExcludedNode(proseText as unknown as Node, rootEl)).toBe(
      false,
    );
    expect(isRevealExcludedNode(codeText as unknown as Node, rootEl)).toBe(
      true,
    );
    expect(isRevealExcludedNode(cellText as unknown as Node, rootEl)).toBe(
      true,
    );
    expect(isRevealExcludedNode(mathText as unknown as Node, rootEl)).toBe(
      true,
    );

    const stateRef = {
      current: { initialized: true, revealedUnits: 0, streaming: true },
    };
    const plugin = createStreamingRevealRehypePlugin(stateRef) as () => (
      tree: unknown,
    ) => void;
    const transformer = plugin();
    const hastTree = {
      type: "root",
      children: [
        {
          type: "element",
          tagName: "p",
          properties: {},
          children: [{ type: "text", value: "Hello 世界" }],
        },
        {
          type: "element",
          tagName: "pre",
          properties: {},
          children: [
            {
              type: "element",
              tagName: "code",
              properties: {},
              children: [{ type: "text", value: "const x = 1;" }],
            },
          ],
        },
      ],
    };
    transformer(hastTree);
    const pChildren = hastTree.children[0]?.children ?? [];
    expect(pChildren.length).toBeGreaterThanOrEqual(3);
    const preCodeChildren =
      (hastTree.children[1]?.children?.[0] as { children?: unknown[] })
        ?.children ?? [];
    expect(preCodeChildren).toHaveLength(1);
  });

  test("detects active text selection overlapping the Markdown container", () => {
    const { createElement, createTextNode } = createFakeDom();
    const root = createElement("div");
    const text = createTextNode("Selectable text");
    root.appendChild(text);

    const originalWindow = Object.getOwnPropertyDescriptor(
      globalThis,
      "window",
    );
    const hadWindow = originalWindow !== undefined;
    Object.defineProperty(globalThis, "window", {
      value: {
        getSelection: () => ({
          isCollapsed: false,
          rangeCount: 1,
          anchorNode: text,
          focusNode: text,
          getRangeAt: () => ({ startContainer: text, endContainer: text }),
        }),
      },
      configurable: true,
      writable: true,
    });

    try {
      expect(hasActiveSelectionInside(root as unknown as HTMLElement)).toBe(
        true,
      );
    } finally {
      if (hadWindow && originalWindow) {
        Object.defineProperty(globalThis, "window", originalWindow);
      } else {
        delete (globalThis as { window?: unknown }).window;
      }
    }
  });
});

describe("Running tool progress bar and 32px frosted plan capsule", () => {
  test("renders an indeterminate thin progress bar for running tool calls", () => {
    const runningTool: ToolCallTurnItem = {
      kind: "tool_call",
      id: "tool-1",
      toolKind: "command",
      toolName: "shell",
      title: "Run tests",
      command: "bun test",
      status: "running",
      input: null,
      inputTruncated: false,
      output: null,
      outputSpans: [],
      outputTruncated: false,
      result: null,
      resultTruncated: false,
      error: null,
      exitCode: null,
      hasMoreDetail: false,
      createdAt: 1,
      completedAt: null,
    } as unknown as ToolCallTurnItem;

    const html = renderHtml(
      <ToolCallRow threadId="thread-1" turnId="turn-1" item={runningTool} />,
    );
    expect(html).toContain('data-testid="tool-call-progress"');
    expect(html).toContain('data-progress-mode="indeterminate"');
    expect(html).toContain("pamu-tool-progress-indeterminate");
  });

  test("uses 32px frosted glass capsule geometry for ExecutionPlanCapsule", () => {
    const plan: ExecutionPlan = {
      explanation: "Steps",
      steps: [
        { id: "s1", content: "Inspect files", status: "completed" },
        { id: "s2", content: "Verify build", status: "in_progress" },
      ],
      updatedAt: 1_700_000_000_000,
    };
    const html = renderHtml(<ExecutionPlanCapsule plan={plan} />);
    expect(html).toContain('data-testid="execution-plan-capsule"');
    expect(html).toContain("h-8");
    expect(html).not.toContain("backdrop-blur-md");
  });
});

describe("ThreadBottomDock shared slot and persistent follow-up queue", () => {
  test("keeps QueuedFollowupsStrip mounted above blocking interaction cards and switches dock mode cleanly", () => {
    expect(THREAD_BOTTOM_DOCK_ENTER_SEC).toBe(0.26);
    expect(THREAD_BOTTOM_DOCK_EXIT_SEC).toBe(0.18);

    const approvalRequest: InteractionRequest = {
      id: "req-1",
      kind: "approval",
      title: "Bash",
      detail: JSON.stringify({ command: "git status" }),
      options: [
        { id: "allow", label: "Allow once", description: null },
        { id: "deny", label: "Deny", description: null },
      ],
      createdAt: 1,
      subagentId: null,
      subagentTitle: null,
    } as unknown as InteractionRequest;

    const followupQueue = {
      items: [
        {
          id: "fq-1",
          prompt: "Follow up after approval",
          richPromptJson: null,
          references: [],
          skills: [],
          attachments: [],
          createdAt: 1,
          updatedAt: 1,
        },
      ],
      editingSession: null,
      hasUnsentDraft: false,
      onEnqueue: () => {},
      onReorder: () => {},
      onEdit: () => {},
      onSaveEdit: () => {},
      onCancelEdit: () => {},
      onRemove: () => {},
    };

    const baseComposerProps = {
      thread: makeThread(),
      workspace: { path: "/repo" },
      provider: { label: "Codex" },
      activity: makeActivity({
        showInteractionDock: true,
        composerMode: "hidden_by_interaction",
        composerEditable: false,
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
      followupQueue,
    };

    const interactionHtml = renderHtml(
      <ThreadBottomDock
        threadId="thread-stage-1"
        pendingRequests={[approvalRequest]}
        snapshotHydrated
        executionPlan={null}
        showExecutionPlanCapsule={false}
        showComposerGitPill={false}
        composerProps={baseComposerProps}
      />,
    );

    expect(interactionHtml).toContain('data-testid="queued-followups-strip"');
    expect(interactionHtml).toContain("Follow up after approval");
    expect(interactionHtml).toContain('data-dock-mode="interaction"');
    expect(interactionHtml).toContain('data-interaction-dock="true"');
    expect(interactionHtml).toContain("max-h-[min(72dvh,42rem)]");
    expect(interactionHtml).toContain("max-w-4xl");

    const composerHtml = renderHtml(
      <ThreadBottomDock
        threadId="thread-stage-1"
        pendingRequests={[]}
        snapshotHydrated
        executionPlan={null}
        showExecutionPlanCapsule={false}
        showComposerGitPill={false}
        composerProps={{
          ...baseComposerProps,
          // Active non-archived threads always have showInteractionDock=true even when no blocking request is pending.
          activity: makeActivity({
            showInteractionDock: true,
            composerMode: "interactive",
            composerEditable: true,
          }),
        }}
      />,
    );

    expect(composerHtml).toContain('data-dock-mode="composer"');
    expect(composerHtml).toContain('data-testid="thread-composer-area"');
    expect(composerHtml).toContain('data-testid="queued-followups-strip"');
  });
});

describe("TurnNavigatorRail thresholds, bounding, and weighted tick rendering", () => {
  test("enforces >= 2 real user turns and >= 800px width thresholds with bounded slicing", () => {
    expect(shouldShowTurnNavigator(1, 1200)).toBe(false);
    expect(shouldShowTurnNavigator(2, 799)).toBe(false);
    expect(shouldShowTurnNavigator(2, 800)).toBe(true);

    const rows = [
      makeTimelineRow("t1", "First user prompt", true),
      makeTimelineRow("t-sys", "Synthetic notice", false),
      makeTimelineRow("t2", "Second user prompt", true),
    ];
    const items = buildTurnNavigatorItems(rows);
    expect(items).toHaveLength(2);
    expect(items[0]?.userTurnNumber).toBe(1);
    expect(items[1]?.userTurnNumber).toBe(2);
    expect(items[1]?.rowIndex).toBe(2);

    const idle = resolveTurnTickVisualState(undefined);
    expect(idle.scaleX).toBe(1);
    expect(idle.colorTone).toBe("muted");

    const hoveredPeak = resolveTurnTickVisualState(0);
    const hoveredNeighbor1 = resolveTurnTickVisualState(1);
    const hoveredNeighbor2 = resolveTurnTickVisualState(2);
    const hoveredFar = resolveTurnTickVisualState(3);
    expect(hoveredPeak.scaleX).toBe(3);
    expect(hoveredPeak.colorTone).toBe("focus");
    expect(hoveredPeak.scaleX).toBeGreaterThan(hoveredNeighbor1.scaleX);
    expect(hoveredNeighbor1.scaleX).toBeGreaterThan(hoveredNeighbor2.scaleX);
    expect(hoveredNeighbor2.scaleX).toBeGreaterThan(hoveredFar.scaleX);
    expect(hoveredFar.scaleX).toBe(1);
  });

  test("renders dense 10px virtualized turn navigator rail and skips stale queued summaries on lag", () => {
    expect(TURN_NAVIGATOR_TICK_PITCH_PX).toBe(10);
    expect(resolveQueuedSummaryPlaybackQueue(["a", "b", "c"], 100)).toEqual([
      "a",
      "b",
      "c",
    ]);
    expect(resolveQueuedSummaryPlaybackQueue(["a", "b", "c"], 300)).toEqual([
      "c",
    ]);
    // A -> B -> A must retain the trailing A2 target so playback never freezes on stale B.
    expect(
      enqueueQueuedSummary([{ key: "B", v: 1 }], { key: "A", v: 2 }),
    ).toEqual([
      { key: "B", v: 1 },
      { key: "A", v: 2 },
    ]);
    // A -> B -> C -> B2 cancels superseded C and settles cleanly on B2.
    expect(
      enqueueQueuedSummary(
        [
          { key: "B", v: 1 },
          { key: "C", v: 1 },
        ],
        { key: "B", v: 2 },
      ),
    ).toEqual([{ key: "B", v: 2 }]);
    // A -> B -> C -> C2 merges trailing C in place.
    expect(
      enqueueQueuedSummary(
        [
          { key: "B", v: 1 },
          { key: "C", v: 1 },
        ],
        { key: "C", v: 2 },
      ),
    ).toEqual([
      { key: "B", v: 1 },
      { key: "C", v: 2 },
    ]);

    const items = buildTurnNavigatorItems([
      makeTimelineRow("t1", "Audit database indexes"),
      makeTimelineRow("t2", "Refactor bottom dock transitions"),
    ]);

    const html = renderHtml(
      <TurnNavigatorRail
        items={items}
        activeIndex={1}
        onSelectTurn={() => {}}
      />,
    );

    expect(html).toContain('data-testid="turn-navigator-rail"');
    expect(html).toContain("h-2.5");
    expect(html).toContain("height:20px");
    expect(html).toContain("pamu-turn-nav-enter");
  });

  test("keys streaming reasoning ticker by line index instead of partial token prefixes", () => {
    expect(resolveStreamingReasoningSummary("")).toBeNull();
    expect(resolveStreamingReasoningSummary("  \n\r\n  ")).toBeNull();
    expect(resolveStreamingReasoningSummary("First")).toEqual({
      lineKey: "0",
      text: "First",
    });
    expect(resolveStreamingReasoningSummary("First line growing")).toEqual({
      lineKey: "0",
      text: "First line growing",
    });
    expect(
      resolveStreamingReasoningSummary("First line\n\nSecond line\n  "),
    ).toEqual({
      lineKey: "2",
      text: "Second line",
    });
  });

  test("round11: TurnNavigatorRail strips pamu-quote JSON fences from preview and aria-label", () => {
    const quotedPrompt = [
      "Summarize this snippet",
      "```pamu-quote",
      JSON.stringify([
        {
          sourceKind: "assistant",
          text: "quoted text",
        },
      ]),
      "```",
    ].join("\n");
    const items = buildTurnNavigatorItems([
      makeTimelineRow("t-q", quotedPrompt),
      makeTimelineRow("t-2", "Follow-up question"),
    ]);
    expect(items[0]?.preview).toBe("Summarize this snippet");
    expect(items[0]?.preview).not.toContain("pamu-quote");

    const html = renderHtml(
      <TurnNavigatorRail
        items={items}
        activeIndex={0}
        onSelectTurn={() => {}}
      />,
    );
    expect(html).not.toContain("pamu-quote");
  });
});
