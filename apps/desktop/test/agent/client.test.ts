/**
 * Behavior tests for the Agent Runtime command entry in `client.ts`.
 * The destructured pass-through commands are covered at the desktop adapter seam; this file only
 * verifies the two wrappers that apply business-meaningful argument defaults before delegating.
 */
import { afterEach, describe, expect, test } from "bun:test";
import type { ArchivedThreadsQuery } from "@pamu/contracts";
import {
  installTestTransports,
  resetTestTransports,
} from "#test/support/transportHarness";
import {
  getThreadHistoryPage,
  listArchivedThreadIds,
  listArchivedThreads,
} from "@/agent/client";

afterEach(() => {
  resetTestTransports();
});

describe("client entry defaults", () => {
  test("normalizes listArchivedThreads, listArchivedThreadIds, and getThreadHistoryPage arguments before delegating", async () => {
    const archivedQueries: ArchivedThreadsQuery[] = [];
    const archivedIdQueries: ArchivedThreadsQuery[] = [];
    const historyDirections: Array<string | undefined> = [];

    installTestTransports({
      agent: {
        listArchivedThreads: async (query) => {
          archivedQueries.push(query);
          return {
            items: [],
            totalCount: 0,
            hasMore: false,
            workspaceCounts: [],
          };
        },
        listArchivedThreadIds: async (query) => {
          archivedIdQueries.push(query);
          return [];
        },
        getThreadHistoryPage: async (params) => {
          historyDirections.push(params.direction);
          return {
            threadId: params.threadId,
            seq: 1,
            turns: [],
            olderCursor: null,
            hasMoreHistory: false,
            newerCursor: null,
            hasNewerHistory: false,
            totalTurnCount: 0,
            anchorTurnId: null,
          };
        },
      },
    });

    await listArchivedThreads();
    await listArchivedThreads({
      workspaceId: "ws-2",
      sort: "createdAt",
      limit: 50,
      offset: 100,
    });
    await listArchivedThreadIds({ workspaceId: "ws-2", query: "pay" });
    await listArchivedThreadIds({ unassignedExecutionRoot: "/scratch/a" });
    await getThreadHistoryPage({ threadId: "t-1", cursor: "c-1" });
    await getThreadHistoryPage({
      threadId: "t-1",
      cursor: "c-2",
      direction: "newer",
    });

    expect(archivedQueries).toEqual([
      {
        workspaceId: null,
        unassignedExecutionRoot: null,
        query: null,
        sort: "updatedAt",
        limit: null,
        offset: null,
      },
      {
        workspaceId: "ws-2",
        unassignedExecutionRoot: null,
        query: null,
        sort: "createdAt",
        limit: 50,
        offset: 100,
      },
    ]);
    expect(archivedIdQueries).toEqual([
      {
        workspaceId: "ws-2",
        unassignedExecutionRoot: null,
        query: "pay",
        sort: "updatedAt",
        limit: null,
        offset: null,
      },
      {
        workspaceId: null,
        unassignedExecutionRoot: "/scratch/a",
        query: null,
        sort: "updatedAt",
        limit: null,
        offset: null,
      },
    ]);
    expect(historyDirections).toEqual(["older", "newer"]);
  });
});
