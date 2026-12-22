/**
 * Unit tests for workspace full-text search transport delegation, highlight segmentation,
 * keyboard navigation stepping, threadNavigationStore jump staging, and race-free cross-page anchor jumps.
 */
import { afterEach, describe, expect, test } from "bun:test";
import {
  SEARCH_MAX_RESULTS,
  type StreamMessage,
  type Thread,
  type ThreadHistoryPage,
  type ThreadSearchQuery,
  type ThreadSearchResponse,
  type ThreadSnapshot,
  type Turn,
} from "@pamu/contracts";
import {
  installTestTransports,
  resetTestTransports,
} from "#test/support/transportHarness";
import { searchThreads } from "@/agent/client";
import {
  createThreadProjectionStore,
  type ThreadStreamTransport,
} from "@/agent/projection";
import {
  buildSearchHighlightSegments,
  groupSearchHits,
  resolveDefaultSearchScope,
  searchHitKey,
  stepSearchSelectionIndex,
} from "@/features/shell/sidebar/threadSearchModel";
import {
  useDialogStore,
  useNavigationStore,
  useThreadNavigationStore,
} from "@/state";

// Creates a minimal thread fixture for search and projection tests.
function makeThread(
  id: string,
  workspaceId: string,
  overrides: Partial<Thread> = {},
): Thread {
  return {
    id,
    workspaceId,
    workspace: `D:/Work/${workspaceId}`,
    worktreePath: null,
    worktreeBranch: null,
    executionRootAvailable: true,
    provider: { provider: "codex", executablePath: null, serverUrl: null },
    instanceId: "codex",
    instanceDisplayName: "Codex",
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
    permissionMode: "read_only",
    modelId: null,
    reasoningEffort: null,
    pinnedAt: null,
    archivedAt: null,
    createdAt: 1_000,
    updatedAt: 2_000,
    ...overrides,
  };
}

// Creates a completed turn fixture with optional custom items.
function makeTurn(
  id: string,
  prompt: string,
  response: string,
  startedAt: number,
  items: Turn["items"] = [],
): Turn {
  return {
    id,
    kind: "standard",
    ordinal: 1,
    instanceId: null,
    provider: null,
    modelId: null,
    prompt,
    response,
    status: "completed",
    permissionMode: "read_only",
    attachments: [],
    references: [],
    queue: null,
    error: null,
    items,
    failure: null,
    checkpoint: null,
    startedAt,
    completedAt: startedAt + 10,
  };
}

afterEach(() => {
  resetTestTransports();
  useNavigationStore.setState({
    activeView: "home",
    activeWorkspaceId: null,
    activeThreadId: null,
  });
  useDialogStore.setState({ searchDialogOpen: false });
  useThreadNavigationStore.getState().reset();
});

describe("threadSearchModel helpers", () => {
  test("resolves default scope from active workspace presence", () => {
    expect(resolveDefaultSearchScope("ws-1")).toBe("current");
    expect(resolveDefaultSearchScope(null)).toBe("all");
  });

  test("segments CJK, multi-word, case-insensitive, and punctuation queries safely", () => {
    const exactSegments = buildSearchHighlightSegments(
      "检查 OAuth(v2) 认证流程与 OAUTH 回调",
      "oauth(v2) 认证",
    );
    expect(exactSegments.filter((s) => s.matched).map((s) => s.text)).toEqual([
      "OAuth(v2) 认证",
    ]);
    expect(exactSegments.map((s) => s.text).join("")).toBe(
      "检查 OAuth(v2) 认证流程与 OAUTH 回调",
    );

    const splitSegments = buildSearchHighlightSegments(
      "检查 OAuth(v2) 网关与 认证回调",
      "oauth(v2) 认证",
    );
    expect(splitSegments.filter((s) => s.matched).map((s) => s.text)).toEqual([
      "OAuth(v2)",
      "认证",
    ]);
  });

  test("groups title hits ahead of message hits and wraps keyboard selection cleanly", () => {
    const grouped = groupSearchHits([
      {
        threadId: "t1",
        workspaceId: "ws1",
        workspaceName: "Alpha",
        workspacePath: "/alpha",
        threadTitle: "Auth",
        turnId: "turn-1",
        kind: "assistant",
        snippet: "assistant hit",
        matchedAt: 100,
        threadUpdatedAt: 200,
      },
      {
        threadId: "t2",
        workspaceId: "ws1",
        workspaceName: "Alpha",
        workspacePath: "/alpha",
        threadTitle: "Auth Gateway",
        turnId: null,
        kind: "title",
        snippet: "Auth Gateway",
        matchedAt: 300,
        threadUpdatedAt: 300,
      },
    ]);
    expect(grouped.titleHits).toHaveLength(1);
    expect(grouped.messageHits).toHaveLength(1);
    expect(grouped.flatHits.map((hit) => hit.kind)).toEqual([
      "title",
      "assistant",
    ]);

    expect(stepSearchSelectionIndex(-1, 3, 1)).toBe(0);
    expect(stepSearchSelectionIndex(-1, 3, -1)).toBe(2);
    expect(stepSearchSelectionIndex(2, 3, 1)).toBe(0);
    expect(stepSearchSelectionIndex(0, 3, -1)).toBe(2);
    expect(stepSearchSelectionIndex(0, 0, 1)).toBe(-1);
  });
});

describe("searchThreads transport seam and response grouping", () => {
  test("forwards workspace-scoped queries through AgentTransport and groups short_scan and truncated results cleanly", async () => {
    const receivedQueries: ThreadSearchQuery[] = [];
    installTestTransports({
      agent: {
        searchThreads: async (query): Promise<ThreadSearchResponse> => {
          receivedQueries.push(query);
          if (query.query === "认证") {
            return {
              query: query.query,
              mode: "short_scan",
              degradedShortQuery: true,
              truncated: false,
              hits: [
                {
                  threadId: "t-b",
                  workspaceId: query.workspaceId ?? "ws-b",
                  workspaceName: "Beta",
                  workspacePath: "D:/Work/Beta",
                  threadTitle: "Beta Deploy",
                  turnId: "turn-b1",
                  kind: "assistant",
                  snippet: "认证已通过",
                  matchedAt: 1_500,
                  threadUpdatedAt: 2_000,
                },
                {
                  threadId: "t-a",
                  workspaceId: "ws-a",
                  workspaceName: "Alpha",
                  workspacePath: "D:/Work/Alpha",
                  threadTitle: "网关认证排查",
                  turnId: null,
                  kind: "title",
                  snippet: "网关认证排查",
                  matchedAt: 2_000,
                  threadUpdatedAt: 2_000,
                },
              ],
            };
          }
          return {
            query: query.query,
            mode: "fts_trigram",
            degradedShortQuery: false,
            truncated: true,
            hits: Array.from({ length: SEARCH_MAX_RESULTS }, (_, idx) => ({
              threadId: "t-a",
              workspaceId: "ws-a",
              workspaceName: "Alpha",
              workspacePath: "D:/Work/Alpha",
              threadTitle: "Boundary",
              turnId: `turn-cap-${idx}`,
              kind: "user" as const,
              snippet: `capword-${idx}`,
              matchedAt: 2_000 + idx,
              threadUpdatedAt: 3_000,
            })),
          };
        },
      },
    });

    const shortRes = await searchThreads({
      query: "认证",
      workspaceId: "ws-a",
      limit: null,
      includeArchived: false,
    });
    expect(receivedQueries[0]).toEqual({
      query: "认证",
      workspaceId: "ws-a",
      limit: null,
      includeArchived: false,
    });
    expect(shortRes.mode).toBe("short_scan");
    expect(shortRes.degradedShortQuery).toBe(true);

    const grouped = groupSearchHits(shortRes.hits);
    expect(grouped.flatHits.map((hit) => searchHitKey(hit))).toEqual([
      "title:t-a:title",
      "assistant:t-b:turn-b1",
    ]);

    const cappedRes = await searchThreads({
      query: "capword",
      workspaceId: null,
      limit: SEARCH_MAX_RESULTS,
      includeArchived: true,
    });
    expect(cappedRes.mode).toBe("fts_trigram");
    expect(cappedRes.hits).toHaveLength(SEARCH_MAX_RESULTS);
    expect(cappedRes.truncated).toBe(true);
  });
});

describe("cross-page search jump coordination", () => {
  test("openSearchHit exits Settings, selects the hit thread, and primes thread search directly without relay", () => {
    useNavigationStore.getState().setActiveView("settings");
    useDialogStore.getState().setSearchDialogOpen(true);

    useThreadNavigationStore.getState().openSearchHit({
      threadId: "t-target",
      workspaceId: "ws-2",
      turnId: "turn-5",
      query: "认证",
    });

    const nav = useNavigationStore.getState();
    const dialogs = useDialogStore.getState();
    const threadNav = useThreadNavigationStore.getState();
    expect(nav.activeView).toBe("home");
    expect(nav.activeThreadId).toBe("t-target");
    expect(nav.activeWorkspaceId).toBe("ws-2");
    expect(dialogs.searchDialogOpen).toBe(false);
    expect(threadNav.subscribedThreadId).toBe("t-target");
    expect(threadNav.searchOpen).toBe(true);
    expect(threadNav.primedSearch).toMatchObject({
      turnId: "turn-5",
      query: "认证",
    });
  });

  test("activateThread with anchorTurnId loads buried turn after async initial snapshot without race", async () => {
    const thread = makeThread("t-long", "ws-1");
    const page1Turn = makeTurn(
      "turn-250",
      "latest prompt",
      "latest reply",
      250,
    );
    const buriedTurn = makeTurn("turn-5", "ancient prompt", "ancient reply", 5);

    const latestSnapshot: ThreadSnapshot = {
      thread,
      seq: 10,
      turns: [page1Turn],
      requests: [],
      plan: null,
      capabilities: null,
      notices: [],
      olderCursor: "v1:250:turn-250",
      hasMoreHistory: true,
      totalTurnCount: 250,
    };
    const anchorPage: ThreadHistoryPage = {
      threadId: thread.id,
      seq: 10,
      turns: [buriedTurn],
      olderCursor: "v1:5:turn-5",
      hasMoreHistory: true,
      newerCursor: "v1:5:turn-5",
      hasNewerHistory: true,
      totalTurnCount: 250,
      anchorTurnId: buriedTurn.id,
    };

    const delivery: { onMessage: ((msg: StreamMessage) => void) | null } = {
      onMessage: null,
    };
    let anchorCalls = 0;

    const transport: ThreadStreamTransport = {
      subscribeThread: async (_threadId, onMessage) => {
        delivery.onMessage = onMessage;
        return {
          subscriptionId: "sub-1",
          unsubscribe: async () => {},
        };
      },
      fetchThreadSnapshot: async () => latestSnapshot,
      getThreadHistoryPage: async () => anchorPage,
      getThreadHistoryAroundTurn: async ({ turnId }) => {
        anchorCalls += 1;
        expect(turnId).toBe(buriedTurn.id);
        return anchorPage;
      },
      getTurnItemDetail: async () => {
        throw new Error("unused");
      },
    };

    const store = createThreadProjectionStore(transport);
    await store.getState().activateThread(thread.id, {
      anchorTurnId: buriedTurn.id,
    });

    // Simulate async Tauri IPC delivery of the initial latest-page snapshot.
    delivery.onMessage?.({ type: "snapshot", snapshot: latestSnapshot });
    await Promise.resolve();
    await Promise.resolve();

    const projection = store.getState().projections[thread.id];
    expect(anchorCalls).toBe(1);
    expect(projection?.anchoredTurnId).toBe(buriedTurn.id);
    expect(projection?.hasNewerHistory).toBe(true);
    expect(projection?.snapshot?.turns.map((turn) => turn.id)).toEqual([
      buriedTurn.id,
    ]);
  });
});
