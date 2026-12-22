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
  restoreThread,
  setThreadPinned,
} from "@/agent/client";
import { threadProjectionStore } from "@/agent/projection";
import {
  getInstanceExecutablePath,
  pickWorkspaceDirectory,
} from "@/agent/shell";
import { useWorkspaceFilePreviewStore } from "@/features/workspace/file-preview";
import i18n, { resolveCommandFailureMessage } from "@/i18n";
import { buildExecutionRootKey } from "@/lib/executionRoot";
import { buildInstanceProviderSettings } from "@/lib/providerDescriptors";
import { appQueryClient } from "@/lib/queryClient";
import {
  appToast,
  type NoticeErrorKey,
  useDraftStore,
  useNavigationStore,
  useSettingsStore,
  useWorkbenchSyncStore,
} from "@/state";
import { requestWorkspaceTrustConfirmation } from "./workspaceTrustStore";
import { selectNextActiveThreadAfterRemoval } from "./workspaceUtils";

export const WORKSPACES_QUERY_KEY = ["workspaces"] as const;
export const THREADS_QUERY_KEY = ["threads"] as const;
export const ARCHIVED_THREADS_QUERY_KEY = ["archived-threads"] as const;

export interface WorkspaceCommandDeps {
  queryClient?: QueryClient;
  confirmWorkspaceTrust?: (path: string) => Promise<boolean>;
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

interface WorkspaceCommandStoreState {
  pendingCount: number;
  beginCommand: () => void;
  endCommand: () => void;
  reset: () => void;
}

// Tracks in-flight workspace/thread lifecycle commands globally across all views.
export const useWorkspaceCommandStore = create<WorkspaceCommandStoreState>(
  (set) => ({
    pendingCount: 0,
    beginCommand: () =>
      set((state) => ({ pendingCount: state.pendingCount + 1 })),
    endCommand: () =>
      set((state) => ({ pendingCount: Math.max(0, state.pendingCount - 1) })),
    reset: () => set({ pendingCount: 0 }),
  }),
);

// Runs one workspace/thread command while maintaining global busy count and unified error reporting.
async function runWorkspaceCommand<T>(
  fallbackErrorKey: NoticeErrorKey,
  task: () => Promise<T>,
): Promise<T | null> {
  const store = useWorkspaceCommandStore.getState();
  store.beginCommand();
  try {
    return await task();
  } catch (error) {
    appToast.errorFromUnknown(error, fallbackErrorKey);
    return null;
  } finally {
    store.endCommand();
  }
}

// Resolves the target QueryClient, defaulting to the shared application singleton.
function resolveQueryClient(deps?: WorkspaceCommandDeps): QueryClient {
  return deps?.queryClient ?? appQueryClient;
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
export function selectRelocatedWorkspace(
  workspaceId: string,
  deps?: {
    selectWorkspace?: (id: string | null) => void;
  },
): boolean {
  const select =
    deps?.selectWorkspace ?? useNavigationStore.getState().selectWorkspace;
  select(workspaceId);
  return true;
}

// Evicts renderer projection caches and invokes all registered ephemeral cleaners for a removed or archived thread.
async function purgeThreadRendererState(threadId: string): Promise<void> {
  await threadProjectionStore.getState().evictThread(threadId);
  useDraftStore.getState().clearThreadEphemeralState(threadId);
}

// Purges renderer caches for a single removed/archived thread and advances active selection to the next fallback thread.
async function purgeThreadAndSelectFallback(
  thread: Thread,
  queryClient: QueryClient,
): Promise<void> {
  await purgeThreadRendererState(thread.id);
  const nav = useNavigationStore.getState();
  if (nav.activeThreadId !== thread.id) return;

  const currentThreads =
    queryClient.getQueryData<Thread[]>(THREADS_QUERY_KEY) ?? [];
  const fallback = selectNextActiveThreadAfterRemoval(currentThreads, thread);
  if (fallback.nextThreadId !== null) {
    nav.selectThread(fallback.nextThreadId, fallback.workspaceId);
  } else {
    nav.startNewThread(fallback.workspaceId);
  }
}

// Invalidates all workspace, active-thread, archived-thread, queries in parallel.
async function invalidateWorkspaceThreadQueries(
  queryClient: QueryClient,
): Promise<void> {
  const tasks: Array<Promise<void>> = [
    queryClient.invalidateQueries({ queryKey: THREADS_QUERY_KEY }),
    queryClient.invalidateQueries({ queryKey: ARCHIVED_THREADS_QUERY_KEY }),
    queryClient.invalidateQueries({ queryKey: WORKSPACES_QUERY_KEY }),
  ];
  await Promise.all(tasks);
}

// Opens the native OS folder dialog, prompts the non-persistent Layer 1 workspace-trust confirmation,
// registers the selected directory only on explicit confirm, and guards dirty workspace switches.
export async function openWorkspaceWithPicker(
  deps?: WorkspaceCommandDeps,
): Promise<Workspace | null> {
  const queryClient = resolveQueryClient(deps);
  return runWorkspaceCommand("errors.pickWorkspaceFailed", async () => {
    const picked = await pickWorkspaceDirectory();
    if (!picked) return null;
    const confirmTrust =
      deps?.confirmWorkspaceTrust ?? requestWorkspaceTrustConfirmation;
    const confirmed = await confirmTrust(picked);
    if (!confirmed) return null;
    try {
      const registered = await registerWorkspace(picked);
      await queryClient.invalidateQueries({ queryKey: WORKSPACES_QUERY_KEY });
      useNavigationStore.getState().startNewThread(registered.id);
      return registered;
    } catch (error) {
      appToast.errorFromUnknown(error, "errors.registerWorkspaceFailed");
      return null;
    }
  });
}

// Opens the native OS folder dialog to relocate a moved workspace without losing its threads.
export async function relocateWorkspaceWithPicker(
  workspaceId: string,
  deps?: WorkspaceCommandDeps,
): Promise<Workspace | null> {
  const queryClient = resolveQueryClient(deps);
  return runWorkspaceCommand("errors.relocateWorkspaceFailed", async () => {
    const picked = await pickWorkspaceDirectory();
    if (!picked) return null;
    const workspace = await relocateWorkspace(workspaceId, picked);
    await invalidateWorkspaceThreadQueries(queryClient);
    selectRelocatedWorkspace(workspace.id);
    return workspace;
  });
}

// Removes an empty workspace from the recent list, closes its previews, and clears active selection.
export async function removeEmptyWorkspace(
  workspaceId: string,
  deps?: WorkspaceCommandDeps,
): Promise<boolean> {
  const queryClient = resolveQueryClient(deps);
  const result = await runWorkspaceCommand(
    "errors.removeWorkspaceFailed",
    async () => {
      await removeWorkspace(workspaceId);
      useWorkspaceFilePreviewStore.getState().closeWorkspaceTabs(workspaceId);
      useWorkbenchSyncStore
        .getState()
        .notifyExecutionRootRemoved({ workspaceId, worktreePath: null });
      await queryClient.invalidateQueries({ queryKey: WORKSPACES_QUERY_KEY });
      const nav = useNavigationStore.getState();
      if (nav.activeWorkspaceId === workspaceId) {
        nav.selectWorkspace(null);
      }
      return true;
    },
  );
  return result === true;
}

// Creates a new thread bound to the specified workspace and provider instance configuration.
export async function createWorkspaceThread(
  params: CreateWorkspaceThreadParams,
  deps?: WorkspaceCommandDeps,
): Promise<Thread | null> {
  const queryClient = resolveQueryClient(deps);
  return runWorkspaceCommand("errors.createThreadFailed", async () => {
    const { settings } = useSettingsStore.getState();
    const providerInstance = settings.providerInstances[params.instanceId];
    const resolvedPermissionMode =
      params.permissionMode ??
      providerInstance?.lastPermissionMode ??
      "read_only";
    const provider: ProviderLaunchSpec = providerInstance
      ? buildInstanceProviderSettings(providerInstance)
      : {
          provider: params.instanceId,
          instanceId: params.instanceId,
          executablePath: getInstanceExecutablePath(providerInstance),
          serverUrl: null,
          providerConfig: null,
        };
    const thread = await createThread({
      workspace: params.workspace.path,
      worktreeStrategy: params.worktreeStrategy ?? undefined,
      provider,
      instanceId: params.instanceId,
      permissionMode: resolvedPermissionMode,
      modelId:
        params.modelId === undefined
          ? (providerInstance?.lastModelId ?? null)
          : params.modelId,
      reasoningEffort:
        params.reasoningEffort === undefined
          ? (providerInstance?.lastReasoningEffort ?? null)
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
  });
}

// Renames a thread manually and locks its title against future automatic overwrites.
export async function renameWorkspaceThread(
  threadId: string,
  title: string,
  deps?: WorkspaceCommandDeps,
): Promise<Thread | null> {
  const queryClient = resolveQueryClient(deps);
  return runWorkspaceCommand("errors.renameThreadFailed", async () => {
    const updated = await renameThread({ threadId, title });
    await queryClient.invalidateQueries({ queryKey: THREADS_QUERY_KEY });
    return updated;
  });
}

// Pins or unpins an active thread in its workspace list.
export async function toggleThreadPinned(
  threadId: string,
  pinned: boolean,
  deps?: WorkspaceCommandDeps,
): Promise<Thread | null> {
  const queryClient = resolveQueryClient(deps);
  return runWorkspaceCommand("errors.pinThreadFailed", async () => {
    const updated = await setThreadPinned({ threadId, pinned });
    await queryClient.invalidateQueries({ queryKey: THREADS_QUERY_KEY });
    return updated;
  });
}

// Archives an idle thread, purges renderer caches, advances active focus, and invalidates workspace/thread queries.
export async function archiveWorkspaceThread(
  thread: Thread,
  deps?: WorkspaceCommandDeps,
): Promise<Thread | null> {
  const queryClient = resolveQueryClient(deps);
  return runWorkspaceCommand("errors.archiveThreadFailed", async () => {
    const archived = await archiveThread(thread.id);
    await purgeThreadAndSelectFallback(thread, queryClient);
    await invalidateWorkspaceThreadQueries(queryClient);
    return archived;
  });
}

// Restores an archived thread back to its workspace's active thread list and syncs its snapshot if open.
export async function restoreWorkspaceThread(
  threadId: string,
  deps?: WorkspaceCommandDeps,
): Promise<Thread | null> {
  const queryClient = resolveQueryClient(deps);
  return runWorkspaceCommand("errors.restoreThreadFailed", async () => {
    const restored = await restoreThread(threadId);
    await invalidateWorkspaceThreadQueries(queryClient);
    if (useNavigationStore.getState().activeThreadId === restored.id) {
      await threadProjectionStore.getState().syncActiveThreadSnapshot();
    }
    return restored;
  });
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
  deps?: WorkspaceCommandDeps & { options?: DeleteThreadOptions },
): Promise<DeleteThreadResult | null> {
  const queryClient = resolveQueryClient(deps);
  return runWorkspaceCommand("errors.deleteThreadFailed", async () => {
    const result = await deleteThread(thread.id, deps?.options);
    if (result.worktreeRemoval) {
      if (result.worktreeRemoval.status === "removed") {
        if (thread.workspaceId && thread.worktreePath) {
          useWorkspaceFilePreviewStore
            .getState()
            .closeExecutionRootTabs(
              buildExecutionRootKey(thread.workspaceId, thread.worktreePath),
            );
          useWorkbenchSyncStore.getState().notifyExecutionRootRemoved({
            workspaceId: thread.workspaceId,
            worktreePath: thread.worktreePath,
          });
        }
      } else {
        notifyKeptWorktreeAfterDelete(result.worktreeRemoval);
      }
    }
    await purgeThreadAndSelectFallback(thread, queryClient);
    await invalidateWorkspaceThreadQueries(queryClient);
    return result;
  });
}

// Permanently deletes a batch of archived threads, cleans up renderer caches, and resets active view if deleted.
export async function deleteArchivedWorkspaceThreads(
  threadIds: string[],
  deps?: WorkspaceCommandDeps,
): Promise<BatchDeleteThreadsResult | null> {
  const queryClient = resolveQueryClient(deps);
  return runWorkspaceCommand("errors.deleteThreadFailed", async () => {
    const result = await deleteArchivedThreads(threadIds);
    const deletedSet = new Set(result.deletedThreadIds);
    for (const id of result.deletedThreadIds) {
      await purgeThreadRendererState(id);
    }
    const nav = useNavigationStore.getState();
    if (nav.activeThreadId !== null && deletedSet.has(nav.activeThreadId)) {
      nav.startNewThread(nav.activeWorkspaceId);
    }
    await invalidateWorkspaceThreadQueries(queryClient);
    return result;
  });
}

// Re-checks workspace availability, Git branch state, thread lists from the host.
export async function refreshWorkspaces(
  deps?: WorkspaceCommandDeps,
): Promise<void> {
  await invalidateWorkspaceThreadQueries(resolveQueryClient(deps));
}
