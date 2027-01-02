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

// Fetches the latest registered workspaces from the host and updates the React Query cache.
async function fetchAndCacheWorkspaces(
  queryClient: QueryClient,
): Promise<readonly Workspace[]> {
  const fresh = await listWorkspaces();
  queryClient.setQueryData<Workspace[]>(WORKSPACES_QUERY_KEY, fresh);
  return fresh;
}

// Loads known registered workspaces from React Query cache, falling back to a single host query.
async function loadKnownWorkspaces(
  queryClient: QueryClient,
): Promise<readonly Workspace[]> {
  const cached = queryClient.getQueryData<Workspace[]>(WORKSPACES_QUERY_KEY);
  if (cached !== undefined) return cached;
  return fetchAndCacheWorkspaces(queryClient);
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
  let workspaces: readonly Workspace[];
  try {
    workspaces = await loadKnownWorkspaces(queryClient);
  } catch (error) {
    if (!isActive()) return false;
    appToast.error(
      extractErrorMessage(error) ?? i18n.t("sidebar.workspacesLoadFailed"),
    );
    return false;
  }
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
  if (outcome !== "confirm") {
    useDeepLinkStore.getState().clearPending();
    return true;
  }

  store.setBusy(true);
  try {
    const registered = await registerWorkspace(path);
    await queryClient.invalidateQueries({ queryKey: WORKSPACES_QUERY_KEY });
    useDeepLinkStore.getState().clearPending();
    if (isActive()) {
      useNavigationStore.getState().startNewThread(registered.id);
    }
  } catch (error) {
    useDeepLinkStore.getState().clearPending();
    appToast.errorFromUnknown(error, "errors.registerWorkspaceFailed");
  }
  return true;
}

// Resolves a `new-thread` workspace target, refreshing a stale workspace cache once on UUID miss.
async function resolveNewThreadWorkspace(
  workspace: Extract<
    PendingDeepLinkEvent["route"],
    { kind: "new_thread" }
  >["workspace"],
  queryClient: QueryClient,
  isActive: () => boolean,
): Promise<
  | { status: "aborted" }
  | { status: "missing" }
  | {
      status: "resolved";
      workspaceId: string | null;
      workspaceName: string | null;
      displayPath: string;
    }
> {
  const cached = queryClient.getQueryData<Workspace[]>(WORKSPACES_QUERY_KEY);
  const workspaces =
    cached !== undefined ? cached : await fetchAndCacheWorkspaces(queryClient);
  if (!isActive()) return { status: "aborted" };

  if (workspace.kind === "workspace_id") {
    let matched =
      workspaces.find((ws) => ws.id === workspace.workspaceId) ?? null;
    if (!matched && cached !== undefined) {
      const fresh = await fetchAndCacheWorkspaces(queryClient);
      if (!isActive()) return { status: "aborted" };
      matched = fresh.find((ws) => ws.id === workspace.workspaceId) ?? null;
    }
    if (!matched) return { status: "missing" };
    return {
      status: "resolved",
      workspaceId: matched.id,
      workspaceName: matched.name,
      displayPath: matched.path,
    };
  }

  const existing = findWorkspaceByPath(workspaces, workspace.path);
  return {
    status: "resolved",
    workspaceId: existing?.id ?? null,
    workspaceName: existing?.name ?? null,
    displayPath: workspace.path,
  };
}

// Prompts default-Cancel confirmation for `pamu://new-thread` and prefills composer ONLY (never submits).
async function handleNewThreadDeepLink(
  seq: number,
  route: Extract<PendingDeepLinkEvent["route"], { kind: "new_thread" }>,
  queryClient: QueryClient,
  isActive: () => boolean,
): Promise<boolean> {
  let target: Awaited<ReturnType<typeof resolveNewThreadWorkspace>>;
  try {
    target = await resolveNewThreadWorkspace(
      route.workspace,
      queryClient,
      isActive,
    );
  } catch (error) {
    if (!isActive()) return false;
    appToast.error(
      extractErrorMessage(error) ?? i18n.t("sidebar.workspacesLoadFailed"),
    );
    return false;
  }
  if (target.status === "aborted") return false;
  if (target.status === "missing") {
    appToast.info(i18n.t("deepLink.workspaceNotFound"));
    return true;
  }

  const sanitizedPrompt = sanitizeDeepLinkDisplayText(
    route.prompt.replace(/\r\n?/g, "\n"),
  );
  const preview = formatDeepLinkPromptPreview(sanitizedPrompt);
  const store = useDeepLinkStore.getState();
  const outcome = await store.presentConfirmation({
    seq,
    kind: "new_thread",
    workspaceId: target.workspaceId,
    workspaceName: target.workspaceName,
    workspacePath: sanitizeDeepLinkDisplayText(target.displayPath),
    prompt: sanitizedPrompt,
    promptPreview: preview.text,
    promptTruncated: preview.truncated,
  });
  if (outcome === "aborted" || !isActive()) return false;
  if (outcome !== "confirm") {
    useDeepLinkStore.getState().clearPending();
    return true;
  }

  store.setBusy(true);
  try {
    let targetWorkspaceId = target.workspaceId;
    if (targetWorkspaceId === null && route.workspace.kind === "local_path") {
      const registered = await registerWorkspace(route.workspace.path);
      await queryClient.invalidateQueries({ queryKey: WORKSPACES_QUERY_KEY });
      targetWorkspaceId = registered.id;
    }
    useDeepLinkStore.getState().clearPending();
    if (isActive() && targetWorkspaceId !== null) {
      useWorkbenchSyncStore
        .getState()
        .requestPrefillHomeDraft(targetWorkspaceId, sanitizedPrompt);
    }
  } catch (error) {
    useDeepLinkStore.getState().clearPending();
    appToast.errorFromUnknown(error, "errors.registerWorkspaceFailed");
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

  const drain = async () => {
    if (draining) {
      drainRequested = true;
      return;
    }
    draining = true;
    try {
      let current: PendingDeepLinkEvent | null | undefined;
      while (active) {
        if (current === undefined) {
          drainRequested = false;
          current = await peekPendingDeepLink();
        }
        if (!active) break;
        if (!current) {
          if (drainRequested) {
            current = undefined;
            continue;
          }
          break;
        }
        if (current.seq <= lastAckedSeq) {
          current = await ackPendingDeepLink(current.seq);
          continue;
        }
        const shouldAck = await processDeepLinkEvent(
          current,
          queryClient,
          isActive,
        );
        if (!active || !shouldAck) break;
        const next = await ackPendingDeepLink(current.seq);
        lastAckedSeq = current.seq;
        current = next;
      }
      if (active) {
        useDeepLinkStore.getState().clearPending();
      }
    } catch (error) {
      if (active) {
        useDeepLinkStore.getState().clearPending();
        appToast.errorFromUnknown(error, "errors.codes.host_command_failed");
      }
    } finally {
      draining = false;
    }
  };

  const stopSubscription = attachAsyncSubscription(async (isSubActive) => {
    const unlisten = await subscribeDeepLinkReceived(() => {
      if (!isSubActive() || !active) return;
      void drain();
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
