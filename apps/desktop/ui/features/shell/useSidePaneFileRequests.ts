/**
 * Shell-level hook synchronizing cross-domain `pendingFileOpen` requests and cleaning up
 * `useWorkspaceFilePreviewStore` payloads whenever top-level layout file tabs close or evict.
 */
import { useEffect, useRef } from "react";
import {
  openWorkspaceFileTabInSidePane,
  useWorkspaceFilePreviewStore,
} from "@/features/workspace/file-preview";
import type { ExecutionRootContext } from "@/lib/executionRoot";
import { useLayoutStore, useWorkbenchSyncStore } from "@/state";

// Consumes pending file-open requests and closes preview payloads for removed layout file tabs.
export function useSidePaneFileRequests(
  executionRoot: ExecutionRootContext | null,
): void {
  const pendingFileOpen = useWorkbenchSyncStore(
    (state) => state.pendingFileOpen,
  );
  const fileTabs = useLayoutStore((state) => state.fileTabs);
  const prevTabsRef = useRef<
    Map<string, { rootKey: string; relativePath: string }>
  >(new Map());

  useEffect(() => {
    if (!executionRoot || !pendingFileOpen) return;
    if (pendingFileOpen.rootKey !== executionRoot.rootKey) return;
    useWorkbenchSyncStore
      .getState()
      .consumePendingFileOpen(pendingFileOpen.seq);
    openWorkspaceFileTabInSidePane(
      executionRoot,
      pendingFileOpen.relativePath,
      {
        targetLine: pendingFileOpen.line,
        targetEndLine: pendingFileOpen.endLine,
      },
    );
  }, [executionRoot, pendingFileOpen]);

  useEffect(() => {
    const nextMap = new Map<
      string,
      { rootKey: string; relativePath: string }
    >();
    for (const tab of fileTabs) {
      nextMap.set(tab.tabId, {
        rootKey: tab.rootKey,
        relativePath: tab.relativePath,
      });
    }
    const previewStore = useWorkspaceFilePreviewStore.getState();
    for (const [tabId, prev] of prevTabsRef.current) {
      if (!nextMap.has(tabId)) {
        previewStore.closeFileTab(prev.rootKey, prev.relativePath);
      }
    }
    prevTabsRef.current = nextMap;
  }, [fileTabs]);
}
