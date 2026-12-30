/**
 * Guards side-pane tab close actions against silently losing unsaved inline file edits.
 * Prompts via confirmation dialog whenever a single or batch close includes dirty file tabs.
 */
import { useCallback, useState } from "react";
import {
  isTabDirty,
  useWorkspaceFilePreviewStore,
} from "@/features/workspace/file-preview/filePreviewStore";
import type { FileSidePaneTab } from "@/state";

export interface PendingDirtyTabClose {
  dirtyTabs: readonly FileSidePaneTab[];
  execute: () => void;
}

// Filters a set of file tabs down to those currently holding unsaved inline edits.
export function findDirtyFileSidePaneTabs(
  fileTabs: readonly FileSidePaneTab[],
): FileSidePaneTab[] {
  const { byRoot } = useWorkspaceFilePreviewStore.getState();
  return fileTabs.filter((fileTab) => {
    const previewTab = byRoot[fileTab.rootKey]?.tabs.find(
      (item) => item.relativePath === fileTab.relativePath,
    );
    return previewTab !== undefined && isTabDirty(previewTab);
  });
}

// Wraps side-pane close handlers so dirty file tabs require explicit discard confirmation.
export function useDirtyFileTabCloseGuard({
  fileTabs,
  onCloseTab,
  onCloseOtherTabs,
  onCloseAllTabs,
}: {
  fileTabs: readonly FileSidePaneTab[];
  onCloseTab: (tabId: string) => void;
  onCloseOtherTabs: (tabId: string) => void;
  onCloseAllTabs: () => void;
}) {
  const [pendingClose, setPendingClose] = useState<PendingDirtyTabClose | null>(
    null,
  );

  const guardedCloseTab = useCallback(
    (tabId: string) => {
      const target = fileTabs.filter((tab) => tab.tabId === tabId);
      const dirtyTabs = findDirtyFileSidePaneTabs(target);
      if (dirtyTabs.length === 0) {
        onCloseTab(tabId);
        return;
      }
      setPendingClose({ dirtyTabs, execute: () => onCloseTab(tabId) });
    },
    [fileTabs, onCloseTab],
  );

  const guardedCloseOtherTabs = useCallback(
    (tabId: string) => {
      const targets = fileTabs.filter((tab) => tab.tabId !== tabId);
      const dirtyTabs = findDirtyFileSidePaneTabs(targets);
      if (dirtyTabs.length === 0) {
        onCloseOtherTabs(tabId);
        return;
      }
      setPendingClose({ dirtyTabs, execute: () => onCloseOtherTabs(tabId) });
    },
    [fileTabs, onCloseOtherTabs],
  );

  const guardedCloseAllTabs = useCallback(() => {
    const dirtyTabs = findDirtyFileSidePaneTabs(fileTabs);
    if (dirtyTabs.length === 0) {
      onCloseAllTabs();
      return;
    }
    setPendingClose({ dirtyTabs, execute: onCloseAllTabs });
  }, [fileTabs, onCloseAllTabs]);

  const confirmPendingClose = useCallback(() => {
    if (!pendingClose) return;
    const store = useWorkspaceFilePreviewStore.getState();
    for (const tab of pendingClose.dirtyTabs) {
      store.cancelEditMode(tab.rootKey, tab.relativePath);
    }
    const execute = pendingClose.execute;
    setPendingClose(null);
    execute();
  }, [pendingClose]);

  const cancelPendingClose = useCallback(() => {
    setPendingClose(null);
  }, []);

  return {
    pendingClose,
    guardedCloseTab,
    guardedCloseOtherTabs,
    guardedCloseAllTabs,
    confirmPendingClose,
    cancelPendingClose,
  };
}
