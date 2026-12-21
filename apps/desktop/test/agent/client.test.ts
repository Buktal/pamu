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
import { getThreadHistoryPage, listArchivedThreads } from "@/agent/client";

afterEach(() => {
  resetTestTransports();
});

describe("client entry defaults", () => {
  test("normalizes listArchivedThreads and getThreadHistoryPage arguments before delegating", async () => {
    const archivedQueries: ArchivedThreadsQuery[] = [];
    const historyDirections: Array<string | undefined> = [];

    installTestTransports({
      agent: {
        listArchivedThreads: async (query) => {
          archivedQueries.push(query);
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
    await listArchivedThreads({ workspaceId: "ws-2", sort: "createdAt" });
    await getThreadHistoryPage({ threadId: "t-1", cursor: "c-1" });
    await getThreadHistoryPage({
      threadId: "t-1",
      cursor: "c-2",
      direction: "newer",
    });

    expect(archivedQueries).toEqual([
      { workspaceId: null, query: null, sort: "updatedAt" },
      { workspaceId: "ws-2", query: null, sort: "createdAt" },
    ]);
    expect(historyDirections).toEqual(["older", "newer"]);
  });
});
