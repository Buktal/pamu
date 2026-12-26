/**
 * Thin wrapper wiring the shared text-selection floating bar to `ConversationTimeline`.
 */
import type { RefObject } from "react";
import { useScopedSelectionActions } from "@/components/selection-bar";

// Tracks selectable ranges inside `rootRef` and dispatches Quote / Ask in side chat actions.
export function useTimelineSelectionActions(params: {
  threadId: string;
  rootRef: RefObject<HTMLElement | null>;
  enabled: boolean;
  isSideChat: boolean;
}) {
  return useScopedSelectionActions({
    targetThreadId: params.threadId,
    rootRef: params.rootRef,
    enabled: params.enabled,
    allowSideChat: !params.isSideChat,
  });
}
