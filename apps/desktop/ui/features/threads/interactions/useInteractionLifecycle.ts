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

// Resolves the live request matching `(requestId, generationId, actionId)` or null when stale.
function matchLiveInteractionRequest(
  requests: readonly InteractionRequest[],
  requestId: string,
  expected?: { generationId?: string | null; actionId?: string | null },
): InteractionRequest | null {
  const live = requests.find((req) => req.id === requestId);
  if (!live) return null;
  if (
    expected?.generationId !== undefined &&
    (live.generationId ?? null) !== (expected.generationId ?? null)
  ) {
    return null;
  }
  if (
    expected?.actionId !== undefined &&
    (live.actionId ?? null) !== (expected.actionId ?? null)
  ) {
    return null;
  }
  return live;
}

// Persists a workspace command rule, submits the interaction reply, and rolls back on failure.
async function saveCommandRuleAndRespond(params: {
  threadId: string;
  requestId: string;
  workspacePath: string;
  effect: CommandRuleEffect;
  pattern: string;
  reply: InteractionReply;
  live: InteractionRequest;
  clearQuestionDraft: (requestId: string) => void;
}): Promise<boolean> {
  const ruleId = createClientId("rule");
  const saved = await useSettingsStore
    .getState()
    .upsertWorkspaceCommandRule(params.workspacePath, {
      id: ruleId,
      effect: params.effect,
      pattern: params.pattern,
      createdAt: Date.now(),
    });
  if (!saved) return false;
  try {
    await respondInteraction({
      threadId: params.threadId,
      requestId: params.requestId,
      reply: params.reply,
      generationId: params.live.generationId ?? null,
      actionId: params.live.actionId ?? null,
    });
    params.clearQuestionDraft(params.requestId);
    return true;
  } catch (error) {
    try {
      const rolledBack = await useSettingsStore
        .getState()
        .deleteWorkspaceCommandRule(params.workspacePath, ruleId);
      if (!rolledBack) {
        appToast.errorKey("errors.saveSettingsFailed");
      }
    } catch (rollbackError) {
      appToast.errorFromUnknown(rollbackError, "errors.saveSettingsFailed");
    }
    throw error;
  }
}

// Sends an interaction reply if the target request still matches the live `(id, generationId, actionId)`.
async function respondToLiveInteraction(params: {
  threadId: string;
  requests: readonly InteractionRequest[];
  requestId: string;
  reply: InteractionReply;
  expected?: { generationId?: string | null; actionId?: string | null };
  clearQuestionDraft: (requestId: string) => void;
}): Promise<boolean> {
  const live = matchLiveInteractionRequest(
    params.requests,
    params.requestId,
    params.expected,
  );
  if (!live) {
    params.clearQuestionDraft(params.requestId);
    return true;
  }
  await respondInteraction({
    threadId: params.threadId,
    requestId: params.requestId,
    reply: params.reply,
    generationId: live.generationId ?? null,
    actionId: live.actionId ?? null,
  });
  params.clearQuestionDraft(params.requestId);
  return true;
}

// Validates a live interaction request and saves a workspace command rule before replying.
async function saveLiveCommandRuleAndRespond(params: {
  threadId: string;
  requests: readonly InteractionRequest[];
  workspacePath: string | null;
  requestId: string;
  effect: CommandRuleEffect;
  pattern: string;
  reply: InteractionReply;
  expected?: { generationId?: string | null; actionId?: string | null };
  clearQuestionDraft: (requestId: string) => void;
}): Promise<boolean> {
  if (!params.workspacePath) return false;
  const live = matchLiveInteractionRequest(
    params.requests,
    params.requestId,
    params.expected,
  );
  if (!live) {
    params.clearQuestionDraft(params.requestId);
    return true;
  }
  return saveCommandRuleAndRespond({
    threadId: params.threadId,
    requestId: params.requestId,
    workspacePath: params.workspacePath,
    effect: params.effect,
    pattern: params.pattern,
    reply: params.reply,
    live,
    clearQuestionDraft: params.clearQuestionDraft,
  });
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
  const requestsRef = useRef(requests);
  requestsRef.current = requests;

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

  const handleRespond = (
    requestId: string,
    reply: InteractionReply,
    expected?: { generationId?: string | null; actionId?: string | null },
  ) =>
    runGuarded(requestId, () =>
      respondToLiveInteraction({
        threadId,
        requests: requestsRef.current,
        requestId,
        reply,
        expected,
        clearQuestionDraft,
      }),
    );

  const handleSaveCommandRule = (
    requestId: string,
    effect: CommandRuleEffect,
    pattern: string,
    reply: InteractionReply,
    expected?: { generationId?: string | null; actionId?: string | null },
  ): Promise<boolean> =>
    runGuarded(requestId, () =>
      saveLiveCommandRuleAndRespond({
        threadId,
        requests: requestsRef.current,
        workspacePath: trimmedWorkspacePath,
        requestId,
        effect,
        pattern,
        reply,
        expected,
        clearQuestionDraft,
      }),
    );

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
