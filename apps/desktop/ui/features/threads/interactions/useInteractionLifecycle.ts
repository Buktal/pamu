/**
 * Shared interaction lifecycle hooks keeping question-draft pruning and the 5-second
 * expired-interaction notice unified between `ThreadBottomDock` and `InteractionDock`.
 */

import type {
  CommandRuleEffect,
  InteractionReply,
  InteractionRequest,
} from "@pamu/contracts";
import { useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { respondInteraction } from "@/agent/client";
import { threadProjectionStore } from "@/agent/projection";
import { extractErrorMessage } from "@/i18n";
import { createClientId } from "@/lib/utils";
import { appToast, useSettingsStore } from "@/state";
import {
  InteractionResponseGuard,
  isStaleInteractionError,
} from "./interactionModel";
import { useQuestionDraftStore } from "./questionDraftStore";

export const EXPIRED_INTERACTION_NOTICE_MS = 5_000;

// Executes a single interaction request under duplicate-click locking and stale-request settlement.
async function runGuardedInteractionAction(params: {
  requestId: string;
  threadId: string;
  guard: InteractionResponseGuard;
  isStillActive: () => boolean;
  action: () => Promise<boolean>;
  clearQuestionDraft: (requestId: string) => void;
  setSubmittingRequestId: React.Dispatch<React.SetStateAction<string | null>>;
  setResponseError: (
    next: { requestId: string; message: string } | null,
  ) => void;
  onInteractionExpired?: () => void;
  setExpiredNoticeVisible: (visible: boolean) => void;
  fallbackErrorMessage: string;
}): Promise<boolean> {
  const { requestId, threadId, guard, isStillActive } = params;
  if (!guard.begin(requestId)) return false;
  params.setSubmittingRequestId(requestId);
  params.setResponseError(null);
  let keepSettled = false;
  try {
    const settled = await params.action();
    if (!settled) return false;
    keepSettled = true;
    guard.markSettled(requestId);
    return true;
  } catch (error) {
    if (isStaleInteractionError(error)) {
      keepSettled = true;
      guard.markSettled(requestId);
      params.clearQuestionDraft(requestId);
      if (isStillActive()) {
        if (params.onInteractionExpired) {
          params.onInteractionExpired();
        } else {
          params.setExpiredNoticeVisible(true);
        }
      }
      void threadProjectionStore.getState().syncThreadSnapshot(threadId);
    } else if (isStillActive()) {
      params.setResponseError({
        requestId,
        message: extractErrorMessage(error) || params.fallbackErrorMessage,
      });
    }
    return false;
  } finally {
    if (!keepSettled) {
      guard.finish(requestId);
      if (isStillActive()) {
        params.setSubmittingRequestId((current) =>
          current === requestId ? null : current,
        );
      }
    }
  }
}

// Manages interaction submission locking, command-rule persistence/rollback, and thread-switch resets.
export function useInteractionSubmissionController(params: {
  threadId: string;
  requests: readonly InteractionRequest[];
  workspacePath?: string | null;
  onInteractionExpired?: () => void;
}) {
  const { threadId, requests, workspacePath, onInteractionExpired } = params;
  const { t } = useTranslation();
  const clearQuestionDraft = useQuestionDraftStore(
    (state) => state.clearQuestionDraft,
  );
  const guardRef = useRef(new InteractionResponseGuard());
  const [submittingRequestId, setSubmittingRequestId] = useState<string | null>(
    null,
  );
  const [responseError, setResponseError] = useState<{
    requestId: string;
    message: string;
  } | null>(null);
  const [expiredNoticeVisible, setExpiredNoticeVisible] =
    useTransientExpiredNotice();
  const mountedRef = useRef(true);
  const activeThreadIdRef = useRef(threadId);
  activeThreadIdRef.current = threadId;

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const prevThreadIdRef = useRef(threadId);
  useEffect(() => {
    if (prevThreadIdRef.current === threadId) return;
    prevThreadIdRef.current = threadId;
    setSubmittingRequestId(null);
    setResponseError(null);
    setExpiredNoticeVisible(false);
  }, [setExpiredNoticeVisible, threadId]);

  useEffect(() => {
    const openIds = new Set(requests.map((req) => req.id));
    guardRef.current.pruneClosed(openIds);
    setSubmittingRequestId((current) =>
      current !== null && !openIds.has(current) ? null : current,
    );
  }, [requests]);

  const runGuarded = (requestId: string, action: () => Promise<boolean>) =>
    runGuardedInteractionAction({
      requestId,
      threadId,
      guard: guardRef.current,
      isStillActive: () =>
        mountedRef.current && activeThreadIdRef.current === threadId,
      action,
      clearQuestionDraft,
      setSubmittingRequestId,
      setResponseError,
      onInteractionExpired,
      setExpiredNoticeVisible,
      fallbackErrorMessage: t("errors.respondInteractionFailed"),
    });

  const trimmedWorkspacePath = workspacePath?.trim() || null;

  const handleRespond = (requestId: string, reply: InteractionReply) =>
    runGuarded(requestId, async () => {
      await respondInteraction({ threadId, requestId, reply });
      clearQuestionDraft(requestId);
      return true;
    });

  const handleSaveCommandRule = (
    requestId: string,
    effect: CommandRuleEffect,
    pattern: string,
    reply: InteractionReply,
  ): Promise<boolean> =>
    runGuarded(requestId, async () => {
      if (!trimmedWorkspacePath) return false;
      const ruleId = createClientId("rule");
      const saved = await useSettingsStore
        .getState()
        .upsertWorkspaceCommandRule(trimmedWorkspacePath, {
          id: ruleId,
          effect,
          pattern,
          createdAt: Date.now(),
        });
      if (!saved) return false;
      try {
        await respondInteraction({ threadId, requestId, reply });
        clearQuestionDraft(requestId);
        return true;
      } catch (error) {
        try {
          const rolledBack = await useSettingsStore
            .getState()
            .deleteWorkspaceCommandRule(trimmedWorkspacePath, ruleId);
          if (!rolledBack) {
            appToast.errorKey("errors.saveSettingsFailed");
          }
        } catch (rollbackError) {
          appToast.errorFromUnknown(rollbackError, "errors.saveSettingsFailed");
        }
        throw error;
      }
    });

  return {
    trimmedWorkspacePath,
    submittingRequestId,
    responseError,
    expiredNoticeVisible,
    setExpiredNoticeVisible,
    handleRespond,
    handleSaveCommandRule,
  };
}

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
