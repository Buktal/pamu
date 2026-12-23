/**
 * Shared interaction lifecycle hooks keeping question-draft pruning and the 5-second
 * expired-interaction notice unified between `ThreadBottomDock` and `InteractionDock`.
 */

import type { InteractionRequest } from "@pamu/contracts";
import { useEffect, useState } from "react";
import { useQuestionDraftStore } from "./questionDraftStore";

export const EXPIRED_INTERACTION_NOTICE_MS = 5_000;

// Prunes cached question drafts for `threadId` once the authoritative snapshot confirms closed requests.
export function usePruneClosedQuestionDrafts(
  threadId: string,
  requests: readonly InteractionRequest[],
  enabled: boolean,
): void {
  const pruneThreadClosedDrafts = useQuestionDraftStore(
    (state) => state.pruneThreadClosedDrafts,
  );
  useEffect(() => {
    if (!enabled) return;
    pruneThreadClosedDrafts(
      threadId,
      requests.map((request) => request.id),
    );
  }, [enabled, pruneThreadClosedDrafts, requests, threadId]);
}

// Tracks a transient expired-interaction banner that auto-clears after 5 seconds.
export function useTransientExpiredNotice(): [
  boolean,
  (visible: boolean) => void,
] {
  const [visible, setVisible] = useState(false);

  useEffect(() => {
    if (!visible) return;
    const timer = window.setTimeout(
      () => setVisible(false),
      EXPIRED_INTERACTION_NOTICE_MS,
    );
    return () => window.clearTimeout(timer);
  }, [visible]);

  return [visible, setVisible];
}
