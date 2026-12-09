/**
 * Shared React hook triggering on-demand `agent_get_turn_item_detail` IPC loading
 * the first time a snapshot-truncated historical tool or reasoning item is expanded.
 */
import { useCallback, useEffect } from "react";
import {
  type TurnItemDetailEntry,
  threadProjectionStore,
  useTurnItemDetail,
} from "@/agent/projection";

// Subscribes to one item's cached detail entry and auto-loads it on expansion when snapshot fields were truncated.
export function useLazyTurnItemDetail(
  threadId: string,
  turnId: string,
  itemId: string,
  hasMoreDetail: boolean,
  expanded: boolean,
): { entry: TurnItemDetailEntry | null; retry: () => void } {
  const entry = useTurnItemDetail(threadId, turnId, itemId);

  useEffect(() => {
    if (!expanded || !hasMoreDetail) return;
    if (
      entry?.status === "loaded" ||
      entry?.status === "loading" ||
      entry?.status === "error"
    ) {
      return;
    }
    void threadProjectionStore
      .getState()
      .loadTurnItemDetail(threadId, turnId, itemId);
  }, [entry?.status, expanded, hasMoreDetail, itemId, threadId, turnId]);

  const retry = useCallback(() => {
    void threadProjectionStore
      .getState()
      .loadTurnItemDetail(threadId, turnId, itemId);
  }, [itemId, threadId, turnId]);

  return { entry, retry };
}
