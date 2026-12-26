/**
 * Connects the TitleBar unified thread action menu to live activity status, fork availability,
 * export state, host log paths, and single-source workspace/thread lifecycle commands.
 */

import type {
  ForkThreadTarget,
  Thread,
  ThreadSnapshot,
  Workspace,
} from "@pamu/contracts";
import { useCallback, useMemo, useState } from "react";
import { isDesktopHost } from "@/agent/shell";
import { useProviderInstances } from "@/features/providers/status";
import {
  archiveThreadWithUndoToast,
  buildSharedThreadMenuCallbacks,
  resolveActiveLogFilePath,
  resolveThreadExecutionPath,
} from "@/features/shell/thread-menu";
import { useThreadExport } from "@/features/threads/export";
import {
  evaluateSidebarThreadForkAvailability,
  executeForkThread,
} from "@/features/threads/fork";
import {
  renameWorkspaceThread,
  restoreWorkspaceThread,
  toggleThreadPinned,
} from "@/features/workspace/workspaceCommands";
import {
  resolveThreadLiveStatus,
  useSettingsStore,
  useThreadActivityStore,
} from "@/state";
import type { TitleBarThreadTitleMenuConfig } from "./TitleBarThreadTitle";

// Builds TitleBar thread menu props wired to the same shared actions used by sidebar context menus.
export function useTitleBarThreadMenu(params: {
  thread: Thread | null;
  snapshot?: ThreadSnapshot | null;
  workspace: Workspace | null;
  workspaceAvailable: boolean;
  isGitRepo: boolean;
  onRequestDelete: (thread: Thread) => void;
}): TitleBarThreadTitleMenuConfig | null {
  const {
    thread,
    snapshot = null,
    workspace,
    workspaceAvailable,
    isGitRepo,
    onRequestDelete,
  } = params;
  const hostInfo = useSettingsStore((state) => state.hostInfo);
  const { instances } = useProviderInstances();
  const { exportingThreadId, runExport } = useThreadExport();
  const [forkingThreadId, setForkingThreadId] = useState<string | null>(null);

  const liveStatus = useThreadActivityStore((state) =>
    thread ? resolveThreadLiveStatus(state, thread.id) : "idle",
  );
  const availableInstanceIds = useMemo(
    () => new Set(instances.map((entry) => entry.instance.id)),
    [instances],
  );
  const logFilePath = resolveActiveLogFilePath(hostInfo.logDir);
  const hostActionsAvailable = isDesktopHost();

  const handleRename = useCallback(
    async (target: Thread, nextTitle: string): Promise<boolean> => {
      const updated = await renameWorkspaceThread(target.id, nextTitle);
      return updated !== null;
    },
    [],
  );

  const handleTogglePin = useCallback(
    async (target: Thread, pinned: boolean): Promise<void> => {
      await toggleThreadPinned(target.id, pinned);
    },
    [],
  );

  const handleFork = useCallback(
    async (target: Thread, forkTarget: ForkThreadTarget): Promise<void> => {
      if (forkingThreadId !== null) return;
      setForkingThreadId(target.id);
      try {
        await executeForkThread({
          sourceThreadId: target.id,
          target: forkTarget,
        });
      } finally {
        setForkingThreadId((current) =>
          current === target.id ? null : current,
        );
      }
    },
    [forkingThreadId],
  );

  const handleArchive = useCallback(async (target: Thread): Promise<void> => {
    await archiveThreadWithUndoToast(target);
  }, []);

  const handleRestore = useCallback(async (target: Thread): Promise<void> => {
    await restoreWorkspaceThread(target.id);
  }, []);

  if (!thread) return null;

  const executionPath = resolveThreadExecutionPath(thread);
  const forkAvailability = workspace
    ? evaluateSidebarThreadForkAvailability({
        thread,
        workspace,
        availableInstanceIds,
      })
    : undefined;

  return {
    thread,
    liveStatus,
    platform: hostInfo.platform,
    isGitRepo,
    forkAvailability,
    isForking: forkingThreadId === thread.id,
    isExporting: exportingThreadId === thread.id,
    logFilePath,
    hostActionsAvailable,
    workspaceAvailable,
    onRename: handleRename,
    onTogglePin: handleTogglePin,
    onFork: handleFork,
    onArchive: handleArchive,
    onRestore: handleRestore,
    ...buildSharedThreadMenuCallbacks({
      thread,
      snapshot,
      executionPath,
      logFilePath,
      workspaceAvailable,
      hostActionsAvailable,
    }),
    onExport: (target, format) => {
      void runExport(target, format);
    },
    onRequestDelete,
  };
}
