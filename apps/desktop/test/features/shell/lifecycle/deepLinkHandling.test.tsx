/**
 * Acceptance and security tests for OS-level `pamu://` deep-link routing, monotonic `peek`/`ack`
 * StrictMode safety, default-Cancel confirmation modal with queue focus reset, truncated
 * bidi-stripped prompt previews (<= 240 chars / <= 4 lines), and prefill-only `new-thread` flow.
 */

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
  DEEP_LINK_PREVIEW_MAX_CHARS,
  DEEP_LINK_PREVIEW_MAX_LINES,
  type PendingDeepLinkEvent,
  type Thread,
  type ThreadSnapshot,
  type Workspace,
} from "@pamu/contracts";
import { QueryClient } from "@tanstack/react-query";
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { renderToStaticMarkup } from "react-dom/server";
import { resetAppStateForTests } from "#test/support/resetAppState";
import { createToastCapture } from "#test/support/toastCapture";
import {
  createCommandFailure,
  createEventChannel,
  installTestTransports,
} from "#test/support/transportHarness";
import { threadProjectionStore } from "@/agent/projection";
import {
  DeepLinkConfirmDialogBody,
  handleDeepLinkDialogKeyDown,
} from "@/features/shell/lifecycle/DeepLinkConfirmDialog";
import { subscribeDeepLinks } from "@/features/shell/lifecycle/deepLinkCoordinator";
import {
  formatDeepLinkPromptPreview,
  stripUnicodeBidiChars,
  useDeepLinkStore,
  useResetDeepLinkCancelFocus,
} from "@/features/shell/lifecycle/deepLinkStore";
import i18n from "@/i18n";
import {
  useNavigationStore,
  useWorkbenchSyncStore,
  WORKSPACES_QUERY_KEY,
} from "@/state";

function makeWorkspace(overrides: Partial<Workspace> = {}): Workspace {
  return {
    id: "11111111-1111-4111-8111-111111111111",
    name: "pamu-demo",
    path: "/repos/pamu-demo",
    available: true,
    isGitRepo: true,
    gitBranch: "main",
    lastOpenedAt: 100,
    defaultInstanceId: null,
    defaultModelId: null,
    defaultPermissionMode: null,
    autoRunWorktreeSetup: false,
    ...overrides,
  };
}

function makeThread(overrides: Partial<Thread> = {}): Thread {
  return {
    id: "22222222-2222-4222-8222-222222222222",
    workspaceId: "11111111-1111-4111-8111-111111111111",
    workspace: "/repos/pamu-demo",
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
    title: "Deep-linked thread",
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
    origin: "mcp_external",
    mcpCallerLabel: "test-client",
    mcpParentThreadId: null,
    sideChatParentThreadId: null,
    createdAt: 100,
    updatedAt: 200,
    ...overrides,
  };
}

function makeSnapshot(thread: Thread): ThreadSnapshot {
  return {
    thread,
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
    seq: 1,
  };
}

// Polls a synchronous assertion until satisfied or timeout expires.
async function waitUntil(
  predicate: () => boolean,
  timeoutMs = 1000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() >= deadline) {
      throw new Error("waitUntil timed out");
    }
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

// Simulates the Rust host monotonic `peek`/`ack` pending queue for frontend integration tests.
function createFakeHostDeepLinkQueue(initial: PendingDeepLinkEvent[] = []) {
  const queue = [...initial];
  const ackedSeqs: number[] = [];
  const channel = createEventChannel<PendingDeepLinkEvent>();
  return {
    queue,
    ackedSeqs,
    channel,
    peekPendingDeepLink: async () => queue[0] ?? null,
    ackPendingDeepLink: async (seq: number) => {
      ackedSeqs.push(seq);
      while (queue[0] && queue[0].seq <= seq) {
        queue.shift();
      }
      return queue[0] ?? null;
    },
    push(event: PendingDeepLinkEvent) {
      queue.push(event);
      channel.emit(event);
    },
  };
}

function createHookContainer(): HTMLElement {
  const ownerDocument = {
    nodeType: 9,
    defaultView: null,
    addEventListener() {},
    removeEventListener() {},
  };
  return {
    nodeType: 1,
    tagName: "DIV",
    nodeName: "DIV",
    ownerDocument,
    childNodes: [],
    firstChild: null,
    lastChild: null,
    textContent: "",
    appendChild() {},
    removeChild() {},
    insertBefore() {},
    addEventListener() {},
    removeEventListener() {},
  } as unknown as HTMLElement;
}

function FocusResetHarness({
  seq,
  cancelRef,
}: {
  seq: number | null;
  cancelRef: { current: { focus: () => void } | null };
}) {
  useResetDeepLinkCancelFocus(seq, cancelRef);
  return null;
}

describe("OS deep-link routing, confirmation modal, and StrictMode peek/ack", () => {
  beforeEach(() => {
    resetAppStateForTests();
  });

  afterEach(() => {
    resetAppStateForTests();
  });

  test("strips Unicode bidi control chars and truncates new-thread previews to <= 240 chars and <= 4 lines", () => {
    expect(
      stripUnicodeBidiChars(
        "safe\u202Eevil\u2066iso\u2069\u200F\u200E\u061Cend",
      ),
    ).toBe("safeevilisoend");

    const fiveLines = formatDeepLinkPromptPreview("L1\nL2\nL3\nL4\nL5");
    expect(fiveLines.truncated).toBe(true);
    expect(fiveLines.text.split("\n")).toHaveLength(
      DEEP_LINK_PREVIEW_MAX_LINES,
    );
    expect(fiveLines.text).toBe("L1\nL2\nL3\nL4");

    const overChars = formatDeepLinkPromptPreview(
      `Prefix\u202E${"x".repeat(300)}`,
    );
    expect(overChars.truncated).toBe(true);
    expect([...overChars.text]).toHaveLength(DEEP_LINK_PREVIEW_MAX_CHARS);
    expect(overChars.text).not.toContain("\u202E");

    const exactFit = formatDeepLinkPromptPreview("Line 1\nLine 2");
    expect(exactFit.truncated).toBe(false);
    expect(exactFit.text).toBe("Line 1\nLine 2");
  });

  test("renders Cancel-first default focus, sanitized path, truncated bidi-free preview, and resets focus to Cancel across queued items", async () => {
    const preview = formatDeepLinkPromptPreview(
      `Review\u202E line 1\nline 2\nline 3\nline 4\nline 5 ${"z".repeat(260)}`,
    );
    const html = renderToStaticMarkup(
      createElement(DeepLinkConfirmDialogBody, {
        item: {
          seq: 2,
          kind: "new_thread",
          workspaceId: "ws-1",
          workspaceName: "alpha",
          workspacePath: "/repos/alpha",
          prompt: "Review line 1",
          promptPreview: preview.text,
          promptTruncated: preview.truncated,
        },
        onCancel: () => {},
        onConfirm: () => {},
      }),
    );

    expect(html).toContain('data-testid="deep-link-workspace-path"');
    expect(html).toContain("/repos/alpha");
    expect(html).toContain('data-testid="deep-link-prompt-preview"');
    expect(html).toContain('data-testid="deep-link-prompt-truncated"');
    expect(html).not.toContain("\u202E");
    expect(html).toContain('data-testid="deep-link-confirm-cancel"');
    expect(html).toContain('data-default-focus="true"');
    // Confirm button must NEVER carry default-focus marker.
    const acceptTag = html.match(
      /<button[^>]*data-testid="deep-link-confirm-accept"[^>]*>/,
    )?.[0];
    expect(acceptTag).toBeDefined();
    expect(acceptTag).not.toContain('data-default-focus="true"');
    const cancelTag = html.match(
      /<button[^>]*data-testid="deep-link-confirm-cancel"[^>]*>/,
    )?.[0];
    expect(cancelTag).toContain('data-default-focus="true"');

    // Blocks global Enter key outside native buttons, while allowing Enter on any focused button (including corner Close).
    let prevented = false;
    expect(
      handleDeepLinkDialogKeyDown({
        key: "Enter",
        target: {
          tagName: "DIV",
          getAttribute: () => null,
        } as unknown as EventTarget,
        preventDefault: () => {
          prevented = true;
        },
      }),
    ).toBe(true);
    expect(prevented).toBe(true);

    let cornerClosePrevented = false;
    expect(
      handleDeepLinkDialogKeyDown({
        key: "Enter",
        target: {
          tagName: "BUTTON",
          getAttribute: () => null,
        } as unknown as EventTarget,
        preventDefault: () => {
          cornerClosePrevented = true;
        },
      }),
    ).toBe(false);
    expect(cornerClosePrevented).toBe(false);

    // Explicitly resets focus to Cancel on initial open AND whenever pending seq advances (1 -> 2).
    const originalActEnv = (globalThis as Record<string, unknown>)
      .IS_REACT_ACT_ENVIRONMENT;
    const originalWindow = globalThis.window;
    const originalDocument = globalThis.document;
    let root: Root | null = null;
    try {
      (globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;
      const container = createHookContainer();
      Object.defineProperty(globalThis, "document", {
        value: container.ownerDocument,
        configurable: true,
        writable: true,
      });
      Object.defineProperty(globalThis, "window", {
        value: {
          event: undefined,
          HTMLIFrameElement: class {},
          addEventListener() {},
          removeEventListener() {},
          document: container.ownerDocument,
        },
        configurable: true,
        writable: true,
      });
      const focusState: {
        activeTarget: "cancel" | "confirm" | null;
        cancelFocusCount: number;
      } = {
        activeTarget: null,
        cancelFocusCount: 0,
      };
      const readActiveTarget = () => focusState.activeTarget;
      const cancelRef = {
        current: {
          focus: () => {
            focusState.cancelFocusCount += 1;
            focusState.activeTarget = "cancel";
          },
        },
      };
      root = createRoot(container);
      await act(async () => {
        root?.render(createElement(FocusResetHarness, { seq: 1, cancelRef }));
      });
      expect(focusState.cancelFocusCount).toBe(1);
      expect(readActiveTarget()).toBe("cancel");

      // Simulate user moving focus to Confirm before advancing to queued deep link seq=2.
      focusState.activeTarget = "confirm";
      await act(async () => {
        root?.render(createElement(FocusResetHarness, { seq: 2, cancelRef }));
      });
      expect(focusState.cancelFocusCount).toBe(2);
      expect(readActiveTarget()).toBe("cancel");
    } finally {
      try {
        if (root) {
          await act(async () => {
            root?.unmount();
          });
        }
      } finally {
        if (originalWindow === undefined) {
          Reflect.deleteProperty(globalThis, "window");
        } else {
          Object.defineProperty(globalThis, "window", {
            value: originalWindow,
            configurable: true,
            writable: true,
          });
        }
        if (originalDocument === undefined) {
          Reflect.deleteProperty(globalThis, "document");
        } else {
          Object.defineProperty(globalThis, "document", {
            value: originalDocument,
            configurable: true,
            writable: true,
          });
        }
        (globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT =
          originalActEnv;
      }
    }
  });

  test("routes pamu://thread/<uuid> directly for active and archived primary threads, and shows non-blocking toasts for side-chat or missing UUIDs", async () => {
    const queryClient = new QueryClient();
    const toasts = createToastCapture();
    const activeThread = makeThread({
      id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
      archivedAt: null,
    });
    const archivedThread = makeThread({
      id: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb",
      archivedAt: 1700000000000,
    });
    const sideChatThread = makeThread({
      id: "cccccccc-cccc-4ccc-8ccc-cccccccccccc",
      sideChatParentThreadId: activeThread.id,
    });
    const missingId = "dddddddd-dddd-4ddd-8ddd-dddddddddddd";

    const snapshots = new Map<string, ThreadSnapshot>([
      [activeThread.id, makeSnapshot(activeThread)],
      [archivedThread.id, makeSnapshot(archivedThread)],
      [sideChatThread.id, makeSnapshot(sideChatThread)],
    ]);
    const hostQueue = createFakeHostDeepLinkQueue([
      { seq: 1, route: { kind: "thread", threadId: activeThread.id } },
    ]);

    installTestTransports({
      shell: {
        peekPendingDeepLink: hostQueue.peekPendingDeepLink,
        ackPendingDeepLink: hostQueue.ackPendingDeepLink,
        subscribeDeepLinkReceived: hostQueue.channel.subscribe,
      },
      agent: {
        fetchThreadSnapshot: async (threadId) => {
          const snap = snapshots.get(threadId);
          if (!snap) throw createCommandFailure("thread_not_found");
          return snap;
        },
        subscribeThread: async (threadId, onMessage) => {
          const snap = snapshots.get(threadId);
          if (snap) onMessage({ type: "snapshot", snapshot: snap });
          return {
            subscriptionId: `sub-${threadId}`,
            unsubscribe: async () => {},
          };
        },
      },
    });

    const dispose = subscribeDeepLinks(queryClient);
    try {
      // 1. Active primary thread navigates directly with zero confirmation modal.
      await waitUntil(
        () => useNavigationStore.getState().activeThreadId === activeThread.id,
      );
      expect(useDeepLinkStore.getState().pending).toBeNull();
      expect(hostQueue.ackedSeqs).toEqual([1]);

      // 2. Archived primary thread switches directly to read-only archive preview with zero modal.
      hostQueue.push({
        seq: 2,
        route: { kind: "thread", threadId: archivedThread.id },
      });
      await waitUntil(
        () =>
          useNavigationStore.getState().activeThreadId === archivedThread.id,
      );
      expect(
        threadProjectionStore.getState().projections[archivedThread.id]
          ?.snapshot?.thread.archivedAt,
      ).toBe(1700000000000);
      expect(useDeepLinkStore.getState().pending).toBeNull();
      expect(hostQueue.ackedSeqs).toEqual([1, 2]);

      // 3. Side-chat thread keeps current navigation and emits a non-blocking notice.
      hostQueue.push({
        seq: 3,
        route: { kind: "thread", threadId: sideChatThread.id },
      });
      await waitUntil(() => hostQueue.ackedSeqs.length === 3);
      expect(useNavigationStore.getState().activeThreadId).toBe(
        archivedThread.id,
      );
      expect(toasts.toasts.length).toBeGreaterThanOrEqual(1);

      // 4. Missing UUID keeps current navigation and emits a non-blocking notice.
      const beforeMissing = toasts.toasts.length;
      hostQueue.push({
        seq: 4,
        route: { kind: "thread", threadId: missingId },
      });
      await waitUntil(() => hostQueue.ackedSeqs.length === 4);
      expect(useNavigationStore.getState().activeThreadId).toBe(
        archivedThread.id,
      );
      expect(toasts.toasts.length).toBe(beforeMissing + 1);
    } finally {
      dispose();
      toasts.dispose();
    }
  });

  test("queues workspace/open then new-thread confirmations and prefills composer without ever auto-submitting", async () => {
    const queryClient = new QueryClient();
    const existingWs = makeWorkspace({
      id: "11111111-1111-4111-8111-111111111111",
      name: "alpha",
      path: "/repos/alpha",
    });
    queryClient.setQueryData(WORKSPACES_QUERY_KEY, [existingWs]);

    const registeredPaths: string[] = [];
    let createThreadCalls = 0;
    let sendTurnCalls = 0;
    const hostQueue = createFakeHostDeepLinkQueue([
      {
        seq: 1,
        route: { kind: "workspace_open", path: "/repos/new-project" },
      },
      {
        seq: 2,
        route: {
          kind: "new_thread",
          workspace: { kind: "workspace_id", workspaceId: existingWs.id },
          prompt: `Review\u202E line 1\nline 2\nline 3\nline 4\nline 5 ${"z".repeat(260)}`,
        },
      },
    ]);

    installTestTransports({
      shell: {
        peekPendingDeepLink: hostQueue.peekPendingDeepLink,
        ackPendingDeepLink: hostQueue.ackPendingDeepLink,
        subscribeDeepLinkReceived: hostQueue.channel.subscribe,
      },
      agent: {
        listWorkspaces: async () => [existingWs],
        registerWorkspace: async (path) => {
          registeredPaths.push(path);
          return makeWorkspace({
            id: "99999999-9999-4999-8999-999999999999",
            name: "new-project",
            path,
          });
        },
        createThread: async () => {
          createThreadCalls += 1;
          throw new Error("deep link must never create a thread automatically");
        },
        sendTurn: async () => {
          sendTurnCalls += 1;
          throw new Error("deep link must never auto-submit a turn");
        },
      },
    });

    const dispose = subscribeDeepLinks(queryClient);
    try {
      await waitUntil(() => useDeepLinkStore.getState().pending?.seq === 1);
      expect(useDeepLinkStore.getState().pending).toMatchObject({
        seq: 1,
        kind: "workspace_open",
        path: "/repos/new-project",
      });

      // Confirm seq=1 -> registers workspace and advances directly to seq=2.
      useDeepLinkStore.getState().respond(true);
      await waitUntil(() => useDeepLinkStore.getState().pending?.seq === 2);
      expect(hostQueue.ackedSeqs).toEqual([1]);
      expect(registeredPaths).toEqual(["/repos/new-project"]);

      const pending2 = useDeepLinkStore.getState().pending;
      expect(pending2?.kind).toBe("new_thread");
      if (pending2?.kind === "new_thread") {
        expect(pending2.promptPreview).not.toContain("\u202E");
        expect(pending2.promptPreview.split("\n").length).toBeLessThanOrEqual(
          DEEP_LINK_PREVIEW_MAX_LINES,
        );
        expect([...pending2.promptPreview].length).toBeLessThanOrEqual(
          DEEP_LINK_PREVIEW_MAX_CHARS,
        );
        expect(pending2.promptTruncated).toBe(true);
      }

      // Confirm seq=2 -> prefills Home composer ONLY; NEVER creates or sends a turn.
      useDeepLinkStore.getState().respond(true);
      await waitUntil(
        () =>
          hostQueue.ackedSeqs.length === 2 &&
          useDeepLinkStore.getState().pending === null,
      );
      const prefill = useWorkbenchSyncStore.getState().pendingHomeDraftPrefill;
      expect(prefill).not.toBeNull();
      expect(prefill?.workspaceId).toBe(existingWs.id);
      expect(prefill?.prompt).not.toContain("\u202E");
      expect(prefill?.prompt).toContain("Review line 1");
      expect(useNavigationStore.getState().activeView).toBe("home");
      expect(useNavigationStore.getState().activeWorkspaceId).toBe(
        existingWs.id,
      );
      expect(useNavigationStore.getState().activeThreadId).toBeNull();
      expect(createThreadCalls).toBe(0);
      expect(sendTurnCalls).toBe(0);
    } finally {
      dispose();
    }
  });

  test("cancelling workspace/open never registers the workspace and StrictMode remount never loses cold-start deep links", async () => {
    const queryClient = new QueryClient();
    queryClient.setQueryData(WORKSPACES_QUERY_KEY, []);
    let registerCalls = 0;

    const hostQueue = createFakeHostDeepLinkQueue([
      {
        seq: 1,
        route: { kind: "workspace_open", path: "/repos/cold-start-dir" },
      },
    ]);

    installTestTransports({
      shell: {
        peekPendingDeepLink: hostQueue.peekPendingDeepLink,
        ackPendingDeepLink: hostQueue.ackPendingDeepLink,
        subscribeDeepLinkReceived: hostQueue.channel.subscribe,
      },
      agent: {
        registerWorkspace: async (path) => {
          registerCalls += 1;
          return makeWorkspace({ path });
        },
      },
    });

    // Simulate React StrictMode mount -> immediate unmount -> remount before user responds.
    const disposeFirst = subscribeDeepLinks(queryClient);
    await waitUntil(() => useDeepLinkStore.getState().pending?.seq === 1);
    disposeFirst();
    expect(hostQueue.ackedSeqs).toEqual([]);
    expect(hostQueue.queue).toHaveLength(1);

    // Second mount re-peeks the exact unacknowledged seq=1 item cleanly.
    const disposeSecond = subscribeDeepLinks(queryClient);
    try {
      await waitUntil(() => useDeepLinkStore.getState().pending?.seq === 1);
      useDeepLinkStore.getState().respond(false);
      await waitUntil(
        () =>
          hostQueue.ackedSeqs.length === 1 &&
          useDeepLinkStore.getState().pending === null,
      );
      expect(registerCalls).toBe(0);
    } finally {
      disposeSecond();
    }
  });

  test("handles new-thread with unregistered local path (register on confirm, prefill only) and missing workspace UUID toast", async () => {
    const queryClient = new QueryClient();
    const toasts = createToastCapture();
    queryClient.setQueryData(WORKSPACES_QUERY_KEY, []);
    const registeredPaths: string[] = [];

    const hostQueue = createFakeHostDeepLinkQueue([
      {
        seq: 1,
        route: {
          kind: "new_thread",
          workspace: {
            kind: "workspace_id",
            workspaceId: "eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee",
          },
          prompt: "Missing workspace prompt",
        },
      },
      {
        seq: 2,
        route: {
          kind: "new_thread",
          workspace: { kind: "local_path", path: "/repos/fresh-dir" },
          prompt: "Prefill after register",
        },
      },
    ]);

    installTestTransports({
      shell: {
        peekPendingDeepLink: hostQueue.peekPendingDeepLink,
        ackPendingDeepLink: hostQueue.ackPendingDeepLink,
        subscribeDeepLinkReceived: hostQueue.channel.subscribe,
      },
      agent: {
        listWorkspaces: async () => [],
        registerWorkspace: async (path) => {
          registeredPaths.push(path);
          return makeWorkspace({
            id: "77777777-7777-4777-8777-777777777777",
            name: "fresh-dir",
            path,
          });
        },
      },
    });

    const dispose = subscribeDeepLinks(queryClient);
    try {
      await waitUntil(
        () =>
          hostQueue.ackedSeqs.length === 1 &&
          useDeepLinkStore.getState().pending?.seq === 2,
      );
      expect(toasts.toasts.length).toBeGreaterThanOrEqual(1);

      useDeepLinkStore.getState().respond(true);
      await waitUntil(
        () =>
          hostQueue.ackedSeqs.length === 2 &&
          useDeepLinkStore.getState().pending === null,
      );
      expect(registeredPaths).toEqual(["/repos/fresh-dir"]);
      expect(useWorkbenchSyncStore.getState().pendingHomeDraftPrefill).toEqual({
        seq: 1,
        workspaceId: "77777777-7777-4777-8777-777777777777",
        prompt: "Prefill after register",
      });
    } finally {
      dispose();
      toasts.dispose();
    }
  });

  test("preserves queue head under warm push race and clears modal before navigation/prefill or async ack", async () => {
    const queryClient = new QueryClient();
    queryClient.setQueryData(WORKSPACES_QUERY_KEY, []);

    const hostQueue = createFakeHostDeepLinkQueue([
      {
        seq: 1,
        route: { kind: "workspace_open", path: "/repos/head-first" },
      },
    ]);
    let resolveDelayedAck!: () => void;
    let delayFirstAck = true;
    const ackedSeqs: number[] = [];

    installTestTransports({
      shell: {
        peekPendingDeepLink: hostQueue.peekPendingDeepLink,
        ackPendingDeepLink: async (seq) => {
          ackedSeqs.push(seq);
          if (delayFirstAck) {
            delayFirstAck = false;
            await new Promise<void>((resolve) => {
              resolveDelayedAck = resolve;
            });
          }
          return hostQueue.ackPendingDeepLink(seq);
        },
        subscribeDeepLinkReceived: async (listener) => {
          const unlisten = await hostQueue.channel.subscribe(listener);
          // Push seq=2 synchronously BEFORE initial cold-start drain runs to simulate warm push race.
          hostQueue.push({
            seq: 2,
            route: { kind: "workspace_open", path: "/repos/warm-second" },
          });
          return unlisten;
        },
      },
      agent: {
        registerWorkspace: async (path) =>
          makeWorkspace({
            id: "88888888-8888-4888-8888-888888888888",
            name: "warm-second",
            path,
          }),
      },
    });

    let pendingAtNavigationStart: unknown = "unset";
    const unsubNav = useNavigationStore.subscribe((next, prev) => {
      if (next.homeComposerFocusNonce !== prev.homeComposerFocusNonce) {
        pendingAtNavigationStart = useDeepLinkStore.getState().pending;
      }
    });

    const dispose = subscribeDeepLinks(queryClient);
    try {
      // Must process head seq=1 first, never jumping ahead to warm push seq=2.
      await waitUntil(() => useDeepLinkStore.getState().pending?.seq === 1);
      expect(useDeepLinkStore.getState().pending).toMatchObject({
        seq: 1,
        kind: "workspace_open",
        path: "/repos/head-first",
      });

      // Cancelling seq=1 clears the modal immediately BEFORE async ack resolves.
      useDeepLinkStore.getState().respond(false);
      await waitUntil(() => ackedSeqs.includes(1));
      expect(useDeepLinkStore.getState().pending).toBeNull();

      // Completing ack for seq=1 now advances cleanly to seq=2 (never discarded).
      resolveDelayedAck();
      await waitUntil(() => useDeepLinkStore.getState().pending?.seq === 2);
      expect(useDeepLinkStore.getState().pending).toMatchObject({
        seq: 2,
        kind: "workspace_open",
        path: "/repos/warm-second",
      });

      // Confirming seq=2 clears the modal BEFORE startNewThread bumps composer focus.
      useDeepLinkStore.getState().respond(true);
      await waitUntil(
        () =>
          ackedSeqs.includes(2) && useDeepLinkStore.getState().pending === null,
      );
      expect(pendingAtNavigationStart).toBeNull();
      expect(useNavigationStore.getState().activeWorkspaceId).toBe(
        "88888888-8888-4888-8888-888888888888",
      );
    } finally {
      unsubNav();
      dispose();
    }
  });

  test("refreshes stale WORKSPACES_QUERY_KEY cache once on new-thread workspace_id miss before reporting not found", async () => {
    const queryClient = new QueryClient();
    const toasts = createToastCapture();
    const staleWs = makeWorkspace({
      id: "11111111-1111-4111-8111-111111111111",
      name: "stale-ws",
      path: "/repos/stale",
    });
    const freshWs = makeWorkspace({
      id: "66666666-6666-4666-8666-666666666666",
      name: "fresh-ws",
      path: "/repos/fresh",
    });
    // Cache only holds staleWs; host already knows about freshWs.
    queryClient.setQueryData(WORKSPACES_QUERY_KEY, [staleWs]);
    let listCalls = 0;

    const hostQueue = createFakeHostDeepLinkQueue([
      {
        seq: 1,
        route: {
          kind: "new_thread",
          workspace: { kind: "workspace_id", workspaceId: freshWs.id },
          prompt: "Inspect fresh workspace",
        },
      },
    ]);

    installTestTransports({
      shell: {
        peekPendingDeepLink: hostQueue.peekPendingDeepLink,
        ackPendingDeepLink: hostQueue.ackPendingDeepLink,
        subscribeDeepLinkReceived: hostQueue.channel.subscribe,
      },
      agent: {
        listWorkspaces: async () => {
          listCalls += 1;
          return [staleWs, freshWs];
        },
      },
    });

    let pendingAtPrefill: unknown = "unset";
    const unsubSync = useWorkbenchSyncStore.subscribe((next, prev) => {
      if (next.pendingHomeDraftPrefill !== prev.pendingHomeDraftPrefill) {
        pendingAtPrefill = useDeepLinkStore.getState().pending;
      }
    });

    const dispose = subscribeDeepLinks(queryClient);
    try {
      await waitUntil(() => useDeepLinkStore.getState().pending?.seq === 1);
      expect(listCalls).toBe(1);
      expect(toasts.toasts).toHaveLength(0);
      expect(useDeepLinkStore.getState().pending).toMatchObject({
        seq: 1,
        kind: "new_thread",
        workspaceId: freshWs.id,
        workspaceName: "fresh-ws",
        workspacePath: "/repos/fresh",
      });
      expect(
        queryClient.getQueryData<Workspace[]>(WORKSPACES_QUERY_KEY),
      ).toEqual([staleWs, freshWs]);

      useDeepLinkStore.getState().respond(true);
      await waitUntil(
        () =>
          hostQueue.ackedSeqs.length === 1 &&
          useDeepLinkStore.getState().pending === null,
      );
      expect(pendingAtPrefill).toBeNull();
      expect(useWorkbenchSyncStore.getState().pendingHomeDraftPrefill).toEqual({
        seq: 1,
        workspaceId: freshWs.id,
        prompt: "Inspect fresh workspace",
      });
    } finally {
      unsubSync();
      dispose();
      toasts.dispose();
    }
  });

  test("surfaces error toast without reporting Workspace not found or ACKing when listWorkspaces fails", async () => {
    const queryClient = new QueryClient();
    const toasts = createToastCapture();
    const hostQueue = createFakeHostDeepLinkQueue([
      {
        seq: 1,
        route: {
          kind: "new_thread",
          workspace: {
            kind: "workspace_id",
            workspaceId: "11111111-1111-4111-8111-111111111111",
          },
          prompt: "Do not drop on transient IPC failure",
        },
      },
    ]);

    installTestTransports({
      shell: {
        peekPendingDeepLink: hostQueue.peekPendingDeepLink,
        ackPendingDeepLink: hostQueue.ackPendingDeepLink,
        subscribeDeepLinkReceived: hostQueue.channel.subscribe,
      },
      agent: {
        listWorkspaces: async () => {
          throw createCommandFailure("database_error", "workspaces table busy");
        },
      },
    });

    const dispose = subscribeDeepLinks(queryClient);
    try {
      await waitUntil(() => toasts.toasts.length > 0);
      expect(toasts.latestError()).toContain("workspaces table busy");
      expect(
        toasts.toasts.some((item) =>
          item.description.includes(i18n.t("deepLink.workspaceNotFound")),
        ),
      ).toBe(false);
      // Pending deep link must remain unacknowledged in the host queue.
      expect(hostQueue.ackedSeqs).toEqual([]);
      expect(hostQueue.queue).toHaveLength(1);
    } finally {
      dispose();
      toasts.dispose();
    }
  });

  test("surfaces error toast when peekPendingDeepLink rejects instead of silently swallowing", async () => {
    const queryClient = new QueryClient();
    const toasts = createToastCapture();
    const channel = createEventChannel<PendingDeepLinkEvent>();

    installTestTransports({
      shell: {
        peekPendingDeepLink: async () => {
          throw new Error("deep link bridge unavailable");
        },
        ackPendingDeepLink: async () => null,
        subscribeDeepLinkReceived: channel.subscribe,
      },
    });

    const dispose = subscribeDeepLinks(queryClient);
    try {
      await waitUntil(() => toasts.toasts.length > 0);
      expect(toasts.latestError()).toContain("deep link bridge unavailable");
    } finally {
      dispose();
      toasts.dispose();
    }
  });
});
