/**
 * React-free workspace and thread lifecycle command module.
 * Owns workspace registration/relocation/removal, thread creation/renaming/pinning/archiving/
 * restoring/deletion, renderer cache cleanup, fallback thread selection, query invalidation,
 * preview cleanup, and shared global command busy state.
 */

import type {
  BatchDeleteThreadsResult,
  DeleteThreadOptions,
  DeleteThreadResult,
  PermissionMode,
  ProviderLaunchSpec,
  RemoveManagedWorktreeResult,
  Thread,
  ThreadWorktreeStrategy,
  Workspace,
} from "@pamu/contracts";
import type { QueryClient } from "@tanstack/react-query";
import { Mutex } from "es-toolkit";
import { create } from "zustand";
import {
  archiveThread,
  createThread,
  deleteArchivedThreads,
  deleteThread,
  registerWorkspace,
  relocateWorkspace,
  removeWorkspace,
  renameThread,
  reorderWorkspaces,
  restoreThread,
  setThreadPinned,
} from "@/agent/client";
import { threadProjectionStore } from "@/agent/projection";
import { pickWorkspaceDirectory } from "@/agent/shell";
import { useWorkspaceFilePreviewStore } from "@/features/workspace/file-preview";
import i18n, { resolveCommandFailureMessage } from "@/i18n";
import { buildExecutionRootKey } from "@/lib/executionRoot";
import {
  buildInstanceProviderSettings,
  getInstanceExecutablePath,
} from "@/lib/providerDescriptors";
import { appQueryClient } from "@/lib/queryClient";
import {
  ARCHIVED_THREADS_QUERY_KEY,
  appToast,
  type NoticeErrorKey,
  resolveWorkspaceExecutionPreset,
  SCHEDULED_TASKS_QUERY_KEY,
  THREADS_QUERY_KEY,
  useDiffCommentStore,
  useDraftStore,
  useNavigationStore,
  useSettingsStore,
  useWorkbenchSyncStore,
  WORKSPACES_QUERY_KEY,
} from "@/state";
import { selectNextActiveThreadAfterRemoval } from "./workspaceUtils";

export { ARCHIVED_THREADS_QUERY_KEY, THREADS_QUERY_KEY, WORKSPACES_QUERY_KEY };

export interface WorkspaceCommandOptions {
  queryClient?: QueryClient;
}

export interface CreateWorkspaceThreadParams {
  workspace: Workspace;
  instanceId: string;
  initialDraft?: string;
  permissionMode?: PermissionMode;
  modelId?: string | null;
  reasoningEffort?: string | null;
  worktreeStrategy?: ThreadWorktreeStrategy | null;
}

export type WorkspaceCommandScope =
  | `workspace:${string}`
  | `thread:${string}`
  | "picker"
  | "cli"
  | "archived-batch"
  | "thread-batch"
  | "threads-batch";

// Builds a stable busy-tracking scope key bound to a specific workspace entity.
export function workspaceCommandScope(
  workspaceId: string,
): WorkspaceCommandScope {
  return `workspace:${workspaceId}`;
}

// Builds a stable busy-tracking scope key bound to a specific thread entity.
export function threadCommandScope(threadId: string): WorkspaceCommandScope {
  return `thread:${threadId}`;
}

interface WorkspaceCommandStoreState {
  pendingCount: number;
  pendingByScope: Record<string, number>;
  beginCommand: (scope: WorkspaceCommandScope) => void;
  endCommand: (scope: WorkspaceCommandScope) => void;
  isScopeBusy: (scope: WorkspaceCommandScope) => boolean;
}

// Tracks in-flight workspace/thread lifecycle commands per target entity scope.
export const useWorkspaceCommandStore = create<WorkspaceCommandStoreState>(
  (set, get) => ({
    pendingCount: 0,
    pendingByScope: {},
    beginCommand: (scope) =>
      set((state) => ({
        pendingCount: state.pendingCount + 1,
        pendingByScope: {
          ...state.pendingByScope,
          [scope]: (state.pendingByScope[scope] ?? 0) + 1,
        },
      })),
    endCommand: (scope) =>
      set((state) => {
        const nextCount = (state.pendingByScope[scope] ?? 0) - 1;
        const nextPendingByScope = { ...state.pendingByScope };
        if (nextCount <= 0) delete nextPendingByScope[scope];
        else nextPendingByScope[scope] = nextCount;
        return {
          pendingCount: Math.max(0, state.pendingCount - 1),
          pendingByScope: nextPendingByScope,
        };
      }),
    isScopeBusy: (scope) => (get().pendingByScope[scope] ?? 0) > 0,
  }),
);

// Runs one workspace/thread command while maintaining scoped busy counts and unified error reporting.
export async function runWorkspaceCommand<T>(
  scope: WorkspaceCommandScope,
  fallbackErrorKey: NoticeErrorKey,
  task: () => Promise<T>,
): Promise<T | null> {
  const store = useWorkspaceCommandStore.getState();
  store.beginCommand(scope);
  try {
    return await task();
  } catch (error) {
    appToast.errorFromUnknown(error, fallbackErrorKey);
    return null;
  } finally {
    store.endCommand(scope);
  }
}

// Resolves the target QueryClient, defaulting to the shared application singleton.
export function resolveQueryClient(
  options?: WorkspaceCommandOptions,
): QueryClient {
  return options?.queryClient ?? appQueryClient;
}

// Serializes workspace reorder IPC mutations so rapid drag/menu actions settle in order.
const workspaceReorderMutex = new Mutex();

// Builds an optimistically reordered workspace array matching `workspaceIds`, keeping any unlisted items at the tail.
function applyOptimisticWorkspaceOrder(
  current: readonly Workspace[],
  workspaceIds: readonly string[],
): Workspace[] {
  const byId = new Map(current.map((ws) => [ws.id, ws]));
  const seen = new Set<string>();
  const ordered: Workspace[] = [];
  for (const id of workspaceIds) {
    const ws = byId.get(id);
    if (ws && !seen.has(id)) {
      seen.add(id);
      ordered.push(ws);
    }
  }
  for (const ws of current) {
    if (!seen.has(ws.id)) {
      seen.add(ws.id);
      ordered.push(ws);
    }
  }
  return ordered;
}

// Persists an explicit sidebar workspace ordering with optimistic cache update and rollback on failure.
export async function reorderWorkspaceList(
  workspaceIds: readonly string[],
  options?: WorkspaceCommandOptions,
): Promise<Workspace[] | null> {
  const queryClient = resolveQueryClient(options);
  await workspaceReorderMutex.acquire();
  try {
    await queryClient.cancelQueries({ queryKey: WORKSPACES_QUERY_KEY });
    const previous =
      queryClient.getQueryData<Workspace[]>(WORKSPACES_QUERY_KEY);
    const previousOrder = previous?.map((ws) => ws.id) ?? null;
    if (previous) {
      queryClient.setQueryData<Workspace[]>(
        WORKSPACES_QUERY_KEY,
        applyOptimisticWorkspaceOrder(previous, workspaceIds),
      );
    }
    try {
      const updated = await reorderWorkspaces([...workspaceIds]);
      queryClient.setQueryData<Workspace[]>(WORKSPACES_QUERY_KEY, updated);
      return updated;
    } catch (error) {
      if (previousOrder) {
        queryClient.setQueryData<Workspace[]>(
          WORKSPACES_QUERY_KEY,
          (current) =>
            current
              ? applyOptimisticWorkspaceOrder(current, previousOrder)
              : current,
        );
      }
      appToast.errorFromUnknown(error, "errors.reorderWorkspacesFailed");
      return null;
    }
  } finally {
    workspaceReorderMutex.release();
  }
}

// Keeps `activeWorkspaceId` pointing to a valid recent workspace whenever the workspace list changes.
export function reconcileActiveWorkspaceSelection(
  workspaces: readonly Workspace[],
): void {
  const { activeWorkspaceId, selectWorkspace } = useNavigationStore.getState();
  if (workspaces.length === 0) {
    if (activeWorkspaceId !== null) {
      selectWorkspace(null);
    }
    return;
  }
  const exists = workspaces.some((ws) => ws.id === activeWorkspaceId);
  if (!exists) {
    const preferred =
      workspaces.find((ws) => ws.available) ?? workspaces[0] ?? null;
    selectWorkspace(preferred ? preferred.id : null);
  }
}

// Selects a relocated workspace after its directory has been updated.
export function selectRelocatedWorkspace(workspaceId: string): boolean {
  useNavigationStore.getState().selectWorkspace(workspaceId);
  return true;
}

// Evicts renderer projection caches and invokes all registered ephemeral cleaners for a removed or archived thread.
export async function purgeThreadRendererState(
  threadId: string,
): Promise<void> {
  await threadProjectionStore.getState().evictThread(threadId);
  useDraftStore.getState().clearThreadEphemeralState(threadId);
}

// Purges renderer caches for one or more removed/archived threads and advances active selection past all of them.
async function purgeThreadsAndSelectFallback(
  removedThreads: readonly Thread[],
  queryClient: QueryClient,
): Promise<void> {
  for (const thread of removedThreads) {
    await purgeThreadRendererState(thread.id);
  }
  const nav = useNavigationStore.getState();
  if (nav.activeThreadId === null) return;
  const activeRemoved = removedThreads.find(
    (thread) => thread.id === nav.activeThreadId,
  );
  if (!activeRemoved) return;

  const removedIdSet = new Set(removedThreads.map((thread) => thread.id));
  const survivingThreads = (
    queryClient.getQueryData<Thread[]>(THREADS_QUERY_KEY) ?? []
  ).filter(
    (thread) => thread.id === activeRemoved.id || !removedIdSet.has(thread.id),
  );
  const fallback = selectNextActiveThreadAfterRemoval(
    survivingThreads,
    activeRemoved,
  );
  if (fallback.nextThreadId !== null) {
    nav.selectThread(fallback.nextThreadId, fallback.workspaceId);
  } else {
    nav.startNewThread(fallback.workspaceId);
  }
}

// Purges renderer caches for a single removed/archived thread and advances active selection to the next fallback thread.
async function purgeThreadAndSelectFallback(
  thread: Thread,
  queryClient: QueryClient,
): Promise<void> {
  await purgeThreadsAndSelectFallback([thread], queryClient);
}

// Invalidates all workspace, active-thread, and archived-thread queries in parallel.
export async function invalidateWorkspaceThreadQueries(
  queryClient: QueryClient,
): Promise<void> {
  await Promise.all([
    queryClient.invalidateQueries({ queryKey: THREADS_QUERY_KEY }),
    queryClient.invalidateQueries({ queryKey: ARCHIVED_THREADS_QUERY_KEY }),
    queryClient.invalidateQueries({ queryKey: WORKSPACES_QUERY_KEY }),
  ]);
}

// Opens the native OS folder dialog, registers the selected directory, and selects it for a new thread.
export async function openWorkspaceWithPicker(
  options?: WorkspaceCommandOptions,
): Promise<Workspace | null> {
  const queryClient = resolveQueryClient(options);
  const picked = await runWorkspaceCommand(
    "picker",
    "errors.pickWorkspaceFailed",
    () => pickWorkspaceDirectory(),
  );
  if (!picked) return null;
  return runWorkspaceCommand(
    "picker",
    "errors.registerWorkspaceFailed",
    async () => {
      const registered = await registerWorkspace(picked);
      await queryClient.invalidateQueries({ queryKey: WORKSPACES_QUERY_KEY });
      useNavigationStore.getState().startNewThread(registered.id);
      return registered;
    },
  );
}

// Registers (idempotently) and focuses a host-validated local workspace directory opened via `pamu .` / `pamu <dir>`.
export async function openWorkspaceFromCli(
  path: string,
  options?: WorkspaceCommandOptions,
): Promise<Workspace | null> {
  const queryClient = resolveQueryClient(options);
  return runWorkspaceCommand(
    "cli",
    "errors.registerWorkspaceFailed",
    async () => {
      const registered = await registerWorkspace(path);
      await queryClient.invalidateQueries({ queryKey: WORKSPACES_QUERY_KEY });
      useNavigationStore.getState().startNewThread(registered.id);
      return registered;
    },
  );
}

// Opens the native OS folder dialog to relocate a moved workspace without losing its threads.
export async function relocateWorkspaceWithPicker(
  workspaceId: string,
  deps?: WorkspaceCommandOptions,
): Promise<Workspace | null> {
  const queryClient = resolveQueryClient(deps);
  const picked = await runWorkspaceCommand(
    "picker",
    "errors.relocateWorkspaceFailed",
    () => pickWorkspaceDirectory(),
  );
  if (!picked) return null;
  return runWorkspaceCommand(
    workspaceCommandScope(workspaceId),
    "errors.relocateWorkspaceFailed",
    async () => {
      const workspace = await relocateWorkspace(workspaceId, picked);
      await invalidateWorkspaceThreadQueries(queryClient);
      selectRelocatedWorkspace(workspace.id);
      return workspace;
    },
  );
}

// Removes a workspace from Pamu, evicting its cached threads, closing previews, and clearing active selection.
export async function removeWorkspaceFromList(
  workspaceId: string,
  deps?: WorkspaceCommandOptions,
): Promise<boolean> {
  const queryClient = resolveQueryClient(deps);
  const result = await runWorkspaceCommand(
    workspaceCommandScope(workspaceId),
    "errors.removeWorkspaceFailed",
    async () => {
      const activeThreads =
        queryClient.getQueryData<Thread[]>(THREADS_QUERY_KEY) ?? [];
      const ownedIdSet = new Set(
        activeThreads
          .filter((thread) => thread.workspaceId === workspaceId)
          .map((thread) => thread.id),
      );
      // Include cached archived/active thread projections and cascaded side-chat projections for this workspace.
      const projections = Object.values(
        threadProjectionStore.getState().projections,
      );
      for (const projection of projections) {
        const thread = projection.snapshot?.thread;
        if (thread?.workspaceId === workspaceId) {
          ownedIdSet.add(thread.id);
        }
      }
      for (const projection of projections) {
        const thread = projection.snapshot?.thread;
        const parentId = thread?.sideChatParentThreadId ?? null;
        if (thread && parentId !== null && ownedIdSet.has(parentId)) {
          ownedIdSet.add(thread.id);
        }
      }

      await removeWorkspace(workspaceId);
      for (const threadId of ownedIdSet) {
        await purgeThreadRendererState(threadId);
      }
      useWorkspaceFilePreviewStore.getState().closeWorkspaceTabs(workspaceId);
      useDiffCommentStore.getState().clearWorkspaceComments(workspaceId);
      useWorkbenchSyncStore
        .getState()
        .notifyExecutionRootRemoved({ workspaceId, worktreePath: null });
      await Promise.all([
        invalidateWorkspaceThreadQueries(queryClient),
        queryClient.invalidateQueries({ queryKey: SCHEDULED_TASKS_QUERY_KEY }),
      ]);
      const nav = useNavigationStore.getState();
      if (
        nav.activeWorkspaceId === workspaceId ||
        (nav.activeThreadId !== null && ownedIdSet.has(nav.activeThreadId))
      ) {
        nav.startNewThread(null);
      }
      return true;
    },
  );
  return result === true;
}

// Creates a new thread bound to the specified workspace and provider instance configuration.
export async function createWorkspaceThread(
  params: CreateWorkspaceThreadParams,
  deps?: WorkspaceCommandOptions,
): Promise<Thread | null> {
  const queryClient = resolveQueryClient(deps);
  return runWorkspaceCommand(
    workspaceCommandScope(params.workspace.id),
    "errors.createThreadFailed",
    async () => {
      const { settings } = useSettingsStore.getState();
      const providerInstance = settings.providerInstances[params.instanceId];
      const resolvedPreset = resolveWorkspaceExecutionPreset({
        workspace: params.workspace,
        fallbackInstanceId: params.instanceId,
        enabledInstanceIds: new Set(
          Object.values(settings.providerInstances)
            .filter((instance) => instance.enabled)
            .map((instance) => instance.id),
        ),
        targetInstanceId: params.instanceId,
        settings,
      });
      const resolvedPermissionMode =
        params.permissionMode ?? resolvedPreset.permissionMode;
      const provider: ProviderLaunchSpec = providerInstance
        ? buildInstanceProviderSettings(providerInstance)
        : {
            provider: params.instanceId,
            instanceId: params.instanceId,
            executablePath: getInstanceExecutablePath(providerInstance),
            serverUrl: null,
            providerConfig: null,
          };
      const { thread } = await createThread({
        workspace: params.workspace.path,
        worktreeStrategy: params.worktreeStrategy ?? undefined,
        provider,
        instanceId: params.instanceId,
        permissionMode: resolvedPermissionMode,
        modelId:
          params.modelId === undefined
            ? resolvedPreset.modelId
            : params.modelId,
        reasoningEffort:
          params.reasoningEffort === undefined
            ? resolvedPreset.reasoningEffort
            : params.reasoningEffort,
      });

      await Promise.all([
        queryClient.invalidateQueries({ queryKey: WORKSPACES_QUERY_KEY }),
        queryClient.invalidateQueries({ queryKey: THREADS_QUERY_KEY }),
      ]);
      if (params.initialDraft && params.initialDraft.trim().length > 0) {
        useDraftStore.getState().setThreadDraft(thread.id, params.initialDraft);
      }
      useNavigationStore.getState().selectThread(thread.id, thread.workspaceId);
      return thread;
    },
  );
}

// Renames a thread manually and locks its title against future automatic overwrites.
export async function renameWorkspaceThread(
  threadId: string,
  title: string,
  deps?: WorkspaceCommandOptions,
): Promise<Thread | null> {
  const queryClient = resolveQueryClient(deps);
  return runWorkspaceCommand(
    threadCommandScope(threadId),
    "errors.renameThreadFailed",
    async () => {
      const updated = await renameThread({ threadId, title });
      await queryClient.invalidateQueries({ queryKey: THREADS_QUERY_KEY });
      return updated;
    },
  );
}

// Pins or unpins an active thread in its workspace list.
export async function toggleThreadPinned(
  threadId: string,
  pinned: boolean,
  deps?: WorkspaceCommandOptions,
): Promise<Thread | null> {
  const queryClient = resolveQueryClient(deps);
  return runWorkspaceCommand(
    threadCommandScope(threadId),
    "errors.pinThreadFailed",
    async () => {
      const updated = await setThreadPinned({ threadId, pinned });
      await queryClient.invalidateQueries({ queryKey: THREADS_QUERY_KEY });
      return updated;
    },
  );
}

// Archives an idle thread, purges renderer caches, advances active focus, and invalidates workspace/thread queries.
export async function archiveWorkspaceThread(
  thread: Thread,
  deps?: WorkspaceCommandOptions,
): Promise<Thread | null> {
  const queryClient = resolveQueryClient(deps);
  return runWorkspaceCommand(
    threadCommandScope(thread.id),
    "errors.archiveThreadFailed",
    async () => {
      const archived = await archiveThread(thread.id);
      await purgeThreadAndSelectFallback(thread, queryClient);
      await invalidateWorkspaceThreadQueries(queryClient);
      return archived;
    },
  );
}

// Restores an archived thread back to its workspace's active thread list and syncs its snapshot if open.
export async function restoreWorkspaceThread(
  threadId: string,
  deps?: WorkspaceCommandOptions,
): Promise<Thread | null> {
  const queryClient = resolveQueryClient(deps);
  return runWorkspaceCommand(
    threadCommandScope(threadId),
    "errors.restoreThreadFailed",
    async () => {
      const restored = await restoreThread(threadId);
      await invalidateWorkspaceThreadQueries(queryClient);
      if (useNavigationStore.getState().activeThreadId === restored.id) {
        await threadProjectionStore.getState().syncActiveThreadSnapshot();
      }
      return restored;
    },
  );
}

// Resolves a user-displayable localized error message for a failed managed worktree removal outcome.
export function resolveWorktreeRemovalFailureMessage(
  result: Pick<RemoveManagedWorktreeResult, "failureCode" | "errorMessage">,
): string {
  return (
    resolveCommandFailureMessage(result.failureCode, result.errorMessage) ??
    i18n.t("worktreeManage.removeFailed")
  );
}

// Surfaces a visible toast when post-delete worktree cleanup left the exclusive worktree on disk.
function notifyKeptWorktreeAfterDelete(
  removal: RemoveManagedWorktreeResult,
): void {
  switch (removal.status) {
    case "removed":
      return;
    case "blocked":
      appToast.error(i18n.t("deleteThreadDialog.worktreeKeptBlocked"));
      return;
    case "requires_force":
      appToast.error(i18n.t("deleteThreadDialog.worktreeKeptRequiresForce"));
      return;
    case "failed": {
      const reason = resolveWorktreeRemovalFailureMessage(removal);
      appToast.error(
        i18n.t("deleteThreadDialog.worktreeKeptFailed", { reason }),
      );
    }
  }
}

// Permanently deletes a local thread, optionally removes its exclusive managed worktree, cleans up caches.
export async function deleteWorkspaceThread(
  thread: Thread,
  deps?: WorkspaceCommandOptions & { options?: DeleteThreadOptions },
): Promise<DeleteThreadResult | null> {
  const queryClient = resolveQueryClient(deps);
  return runWorkspaceCommand(
    threadCommandScope(thread.id),
    "errors.deleteThreadFailed",
    async () => {
      const result = await deleteThread(thread.id, deps?.options);
      if (result.worktreeRemoval) {
        if (result.worktreeRemoval.status !== "removed") {
          notifyKeptWorktreeAfterDelete(result.worktreeRemoval);
        } else if (thread.workspaceId && thread.worktreePath) {
          const removedRootKey = buildExecutionRootKey(
            thread.workspaceId,
            thread.worktreePath,
          );
          useWorkspaceFilePreviewStore
            .getState()
            .closeExecutionRootTabs(removedRootKey);
          useDiffCommentStore
            .getState()
            .clearExecutionRootComments(removedRootKey);
          useWorkbenchSyncStore.getState().notifyExecutionRootRemoved({
            workspaceId: thread.workspaceId,
            worktreePath: thread.worktreePath,
          });
        }
      }
      useDiffCommentStore.getState().clearThreadCheckpointComments(thread.id);
      await purgeThreadAndSelectFallback(thread, queryClient);
      await invalidateWorkspaceThreadQueries(queryClient);
      return result;
    },
  );
}

// Permanently deletes a batch of archived threads, cleans up renderer caches, and resets active view if deleted.
export async function deleteArchivedWorkspaceThreads(
  threadIds: string[],
  deps?: WorkspaceCommandOptions,
): Promise<BatchDeleteThreadsResult | null> {
  const queryClient = resolveQueryClient(deps);
  return runWorkspaceCommand(
    "archived-batch",
    "errors.deleteThreadFailed",
    async () => {
      const result = await deleteArchivedThreads(threadIds);
      const deletedSet = new Set(result.deletedThreadIds);
      for (const id of result.deletedThreadIds) {
        useDiffCommentStore.getState().clearThreadCheckpointComments(id);
        await purgeThreadRendererState(id);
      }
      const nav = useNavigationStore.getState();
      if (nav.activeThreadId !== null && deletedSet.has(nav.activeThreadId)) {
        nav.startNewThread(nav.activeWorkspaceId);
      }
      await invalidateWorkspaceThreadQueries(queryClient);
      return result;
    },
  );
}

// Executes a batch of per-item workspace mutations under one shared busy scope and unified error toast.
async function runBatchThreadMutation<TItem, TResult>(
  items: readonly TItem[],
  getId: (item: TItem) => string,
  fallbackErrorKey: NoticeErrorKey,
  mutate: (item: TItem) => Promise<TResult>,
): Promise<{ succeeded: TResult[]; failedIds: string[] }> {
  const store = useWorkspaceCommandStore.getState();
  store.beginCommand("thread-batch");
  const seen = new Set<string>();
  const succeeded: TResult[] = [];
  const failedIds: string[] = [];
  let firstError: unknown = null;
  try {
    for (const item of items) {
      const id = getId(item);
      if (seen.has(id)) continue;
      seen.add(id);
      try {
        succeeded.push(await mutate(item));
      } catch (error) {
        failedIds.push(id);
        if (firstError === null) firstError = error;
      }
    }
    if (firstError !== null) {
      appToast.errorFromUnknown(firstError, fallbackErrorKey);
    }
    return { succeeded, failedIds };
  } finally {
    store.endCommand("thread-batch");
  }
}

// Pins or unpins a batch of active threads with a single query invalidation.
export async function setWorkspaceThreadsPinnedBatch(
  threadIds: readonly string[],
  pinned: boolean,
  deps?: WorkspaceCommandOptions,
): Promise<{ succeededIds: string[]; failedIds: string[] }> {
  const queryClient = resolveQueryClient(deps);
  const { succeeded, failedIds } = await runBatchThreadMutation(
    threadIds,
    (id) => id,
    "errors.pinThreadFailed",
    async (threadId) => {
      await setThreadPinned({ threadId, pinned });
      return threadId;
    },
  );
  if (succeeded.length > 0) {
    await queryClient.invalidateQueries({ queryKey: THREADS_QUERY_KEY });
  }
  return { succeededIds: succeeded, failedIds };
}

// Archives a batch of idle threads, purges caches once, advances active selection, and refreshes queries.
export async function archiveWorkspaceThreadsBatch(
  threads: readonly Thread[],
  deps?: WorkspaceCommandOptions,
): Promise<{ archivedThreads: Thread[]; failedIds: string[] }> {
  const queryClient = resolveQueryClient(deps);
  const { succeeded, failedIds } = await runBatchThreadMutation(
    threads,
    (thread) => thread.id,
    "errors.archiveThreadFailed",
    (thread) => archiveThread(thread.id),
  );
  if (succeeded.length > 0) {
    await purgeThreadsAndSelectFallback(succeeded, queryClient);
    await invalidateWorkspaceThreadQueries(queryClient);
  }
  return { archivedThreads: succeeded, failedIds };
}

// Restores a batch of archived threads back to active workspace lists in one refresh cycle.
export async function restoreWorkspaceThreadsBatch(
  threadIds: readonly string[],
  deps?: WorkspaceCommandOptions,
): Promise<{ restoredIds: string[]; failedIds: string[] }> {
  const queryClient = resolveQueryClient(deps);
  const { succeeded, failedIds } = await runBatchThreadMutation(
    threadIds,
    (id) => id,
    "errors.restoreThreadFailed",
    async (threadId) => (await restoreThread(threadId)).id,
  );
  if (succeeded.length > 0) {
    await invalidateWorkspaceThreadQueries(queryClient);
    const activeThreadId = useNavigationStore.getState().activeThreadId;
    if (activeThreadId !== null && succeeded.includes(activeThreadId)) {
      await threadProjectionStore.getState().syncActiveThreadSnapshot();
    }
  }
  return { restoredIds: succeeded, failedIds };
}

// Permanently deletes a batch of active threads via `deleteThread` cascading cleanup and refreshes once.
export async function deleteWorkspaceThreadsBatch(
  threads: readonly Thread[],
  deps?: WorkspaceCommandOptions,
): Promise<{ deletedIds: string[]; failedIds: string[] }> {
  const queryClient = resolveQueryClient(deps);
  const { succeeded, failedIds } = await runBatchThreadMutation(
    threads,
    (thread) => thread.id,
    "errors.deleteThreadFailed",
    async (thread) => {
      await deleteThread(thread.id);
      return thread;
    },
  );
  if (succeeded.length > 0) {
    for (const thread of succeeded) {
      useDiffCommentStore.getState().clearThreadCheckpointComments(thread.id);
    }
    await purgeThreadsAndSelectFallback(succeeded, queryClient);
    await invalidateWorkspaceThreadQueries(queryClient);
  }
  return { deletedIds: succeeded.map((thread) => thread.id), failedIds };
}

// Re-checks workspace availability, Git branch state, thread lists from the host.
export async function refreshWorkspaces(
  deps?: WorkspaceCommandOptions,
): Promise<void> {
  await invalidateWorkspaceThreadQueries(resolveQueryClient(deps));
}
