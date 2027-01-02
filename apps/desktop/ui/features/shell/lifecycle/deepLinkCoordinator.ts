/**
 * StrictMode-safe monotonic `peek`/`ack` coordinator routing host-validated OS deep links across
 * `workspace/open`, `thread/<uuid>`, and `new-thread` (confirm-gated and prefill-only).
 */

import type { PendingDeepLinkEvent, Workspace } from "@pamu/contracts";
import type { QueryClient } from "@tanstack/react-query";
import {
  fetchThreadSnapshot,
  listWorkspaces,
  registerWorkspace,
} from "@/agent/client";
import { hasCommandFailureCode } from "@/agent/errors";
import {
  ackPendingDeepLink,
  peekPendingDeepLink,
  subscribeDeepLinkReceived,
} from "@/agent/shell";
import i18n, { extractErrorMessage } from "@/i18n";
import { attachAsyncSubscription } from "@/lib/asyncSubscription";
import { normalizeExecutionRootPathKey } from "@/lib/executionRoot";
import {
  appToast,
  THREADS_QUERY_KEY,
  useNavigationStore,
  useThreadActivityStore,
  useWorkbenchSyncStore,
  WORKSPACES_QUERY_KEY,
} from "@/state";
import {
  formatDeepLinkPromptPreview,
  sanitizeDeepLinkDisplayText,
  useDeepLinkStore,
} from "./deepLinkStore";

// Loads known registered workspaces from React Query cache, falling back to a single host query.
async function loadKnownWorkspaces(
  queryClient: QueryClient,
): Promise<readonly Workspace[]> {
  const cached = queryClient.getQueryData<Workspace[]>(WORKSPACES_QUERY_KEY);
  if (cached !== undefined) return cached;
  try {
    const fresh = await listWorkspaces();
    queryClient.setQueryData<Workspace[]>(WORKSPACES_QUERY_KEY, fresh);
    return fresh;
  } catch {
    return [];
  }
}

// Finds a registered workspace matching `localPath` via separator/case-normalized path comparison.
function findWorkspaceByPath(
  workspaces: readonly Workspace[],
  localPath: string,
): Workspace | null {
  const normalizedTarget = normalizeExecutionRootPathKey(localPath);
  return (
    workspaces.find(
      (ws) => normalizeExecutionRootPathKey(ws.path) === normalizedTarget,
    ) ?? null
  );
}

// Routes `pamu://thread/<uuid>` directly to active or archived primary threads without workspace confirmation.
async function handleThreadDeepLink(
  threadId: string,
  queryClient: QueryClient,
  isActive: () => boolean,
): Promise<boolean> {
  try {
    const snapshot = await fetchThreadSnapshot(threadId);
    if (!isActive()) return false;
    if (snapshot.thread.sideChatParentThreadId !== null) {
      appToast.info(i18n.t("deepLink.sideChatNotSupported"));
      return true;
    }
    useNavigationStore
      .getState()
      .selectThread(snapshot.thread.id, snapshot.thread.workspaceId);
    useThreadActivityStore.getState().markThreadViewed(snapshot.thread.id);
    void queryClient.invalidateQueries({ queryKey: THREADS_QUERY_KEY });
    return true;
  } catch (error) {
    if (!isActive()) return false;
    if (hasCommandFailureCode(error, "thread_not_found")) {
      appToast.info(i18n.t("deepLink.threadNotFound"));
      return true;
    }
    appToast.error(
      extractErrorMessage(error) ?? i18n.t("deepLink.threadOpenFailed"),
    );
    return true;
  }
}

// Prompts default-Cancel confirmation for `pamu://workspace/open?path=...` and opens/registers on confirm.
async function handleWorkspaceOpenDeepLink(
  seq: number,
  path: string,
  queryClient: QueryClient,
  isActive: () => boolean,
): Promise<boolean> {
  const workspaces = await loadKnownWorkspaces(queryClient);
  if (!isActive()) return false;
  const existing = findWorkspaceByPath(workspaces, path);
  const store = useDeepLinkStore.getState();
  const outcome = await store.presentConfirmation({
    seq,
    kind: "workspace_open",
    path: sanitizeDeepLinkDisplayText(path),
    existingWorkspaceName: existing?.name ?? null,
  });
  if (outcome === "aborted" || !isActive()) return false;
  if (outcome !== "confirm") return true;

  store.setBusy(true);
  try {
    const registered = await registerWorkspace(path);
    await queryClient.invalidateQueries({ queryKey: WORKSPACES_QUERY_KEY });
    if (isActive()) {
      useNavigationStore.getState().startNewThread(registered.id);
    }
  } catch (error) {
    appToast.errorFromUnknown(error, "errors.registerWorkspaceFailed");
  } finally {
    useDeepLinkStore.getState().setBusy(false);
  }
  return true;
}

// Prompts default-Cancel confirmation for `pamu://new-thread` and prefills composer ONLY (never submits).
async function handleNewThreadDeepLink(
  seq: number,
  route: Extract<PendingDeepLinkEvent["route"], { kind: "new_thread" }>,
  queryClient: QueryClient,
  isActive: () => boolean,
): Promise<boolean> {
  const workspaces = await loadKnownWorkspaces(queryClient);
  if (!isActive()) return false;

  let resolvedWorkspaceId: string | null = null;
  let resolvedWorkspaceName: string | null = null;
  let displayPath: string;
  if (route.workspace.kind === "workspace_id") {
    const requestedWorkspaceId = route.workspace.workspaceId;
    const matched =
      workspaces.find((ws) => ws.id === requestedWorkspaceId) ?? null;
    if (!matched) {
      appToast.info(i18n.t("deepLink.workspaceNotFound"));
      return true;
    }
    resolvedWorkspaceId = matched.id;
    resolvedWorkspaceName = matched.name;
    displayPath = matched.path;
  } else {
    const existing = findWorkspaceByPath(workspaces, route.workspace.path);
    resolvedWorkspaceId = existing?.id ?? null;
    resolvedWorkspaceName = existing?.name ?? null;
    displayPath = route.workspace.path;
  }

  const sanitizedPrompt = sanitizeDeepLinkDisplayText(
    route.prompt.replace(/\r\n?/g, "\n"),
  );
  const preview = formatDeepLinkPromptPreview(sanitizedPrompt);
  const store = useDeepLinkStore.getState();
  const outcome = await store.presentConfirmation({
    seq,
    kind: "new_thread",
    workspaceId: resolvedWorkspaceId,
    workspaceName: resolvedWorkspaceName,
    workspacePath: sanitizeDeepLinkDisplayText(displayPath),
    prompt: sanitizedPrompt,
    promptPreview: preview.text,
    promptTruncated: preview.truncated,
  });
  if (outcome === "aborted" || !isActive()) return false;
  if (outcome !== "confirm") return true;

  store.setBusy(true);
  try {
    let targetWorkspaceId = resolvedWorkspaceId;
    if (targetWorkspaceId === null && route.workspace.kind === "local_path") {
      const registered = await registerWorkspace(route.workspace.path);
      await queryClient.invalidateQueries({ queryKey: WORKSPACES_QUERY_KEY });
      targetWorkspaceId = registered.id;
    }
    if (isActive() && targetWorkspaceId !== null) {
      useWorkbenchSyncStore
        .getState()
        .requestPrefillHomeDraft(targetWorkspaceId, sanitizedPrompt);
    }
  } catch (error) {
    appToast.errorFromUnknown(error, "errors.registerWorkspaceFailed");
  } finally {
    useDeepLinkStore.getState().setBusy(false);
  }
  return true;
}

// Dispatches one validated pending deep link; returns true when it should be acknowledged on the host.
async function processDeepLinkEvent(
  event: PendingDeepLinkEvent,
  queryClient: QueryClient,
  isActive: () => boolean,
): Promise<boolean> {
  switch (event.route.kind) {
    case "thread":
      return handleThreadDeepLink(event.route.threadId, queryClient, isActive);
    case "workspace_open":
      return handleWorkspaceOpenDeepLink(
        event.seq,
        event.route.path,
        queryClient,
        isActive,
      );
    case "new_thread":
      return handleNewThreadDeepLink(
        event.seq,
        event.route,
        queryClient,
        isActive,
      );
  }
}

// Subscribes to `pamu://deep-link-received` and drains the monotonic `peek`/`ack` queue safely across StrictMode.
export function subscribeDeepLinks(queryClient: QueryClient): () => void {
  let active = true;
  let draining = false;
  let drainRequested = false;
  let lastAckedSeq = 0;
  const isActive = () => active;

  const drain = async (initialCandidate?: PendingDeepLinkEvent | null) => {
    if (draining) {
      drainRequested = true;
      return;
    }
    draining = true;
    try {
      let current: PendingDeepLinkEvent | null | undefined = initialCandidate;
      while (active) {
        if (current === undefined) {
          current = await peekPendingDeepLink().catch(() => null);
        }
        if (!active) break;
        if (!current) {
          if (drainRequested) {
            drainRequested = false;
            current = undefined;
            continue;
          }
          break;
        }
        if (current.seq <= lastAckedSeq) {
          current = await ackPendingDeepLink(current.seq).catch(() => null);
          continue;
        }
        const shouldAck = await processDeepLinkEvent(
          current,
          queryClient,
          isActive,
        );
        if (!active || !shouldAck) break;
        lastAckedSeq = current.seq;
        const next = await ackPendingDeepLink(current.seq).catch(() => null);
        current = next;
      }
      if (active) {
        useDeepLinkStore.getState().clearPending();
      }
    } finally {
      draining = false;
    }
  };

  const stopSubscription = attachAsyncSubscription(async (isSubActive) => {
    const unlisten = await subscribeDeepLinkReceived((event) => {
      if (!isSubActive() || !active) return;
      void drain(event);
    });
    if (isSubActive() && active) {
      void drain();
    }
    return unlisten;
  });

  return () => {
    active = false;
    stopSubscription();
    useDeepLinkStore.getState().clearPending();
  };
}
