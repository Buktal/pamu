/**
 * Stateful hooks supporting `WorkspaceFilePreviewPane`.
 * Manages clipboard copy feedback timers and execution-root-scoped preview selection state.
 */
import { useCallback, useEffect, useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import type { StoreApi, UseBoundStore } from "zustand";
import { useWorkspacePathActions } from "@/features/workspace/pane/useWorkspacePathActions";
import { useCopyFeedback } from "@/lib/clipboard";
import type { ExecutionRootContext } from "@/lib/executionRoot";
import {
  classifyWorkspaceFilePreview,
  splitBreadcrumbSegments,
} from "./filePreviewModel";
import {
  getExecutionRootFilePreviewSlice,
  useWorkspaceFilePreviewStore,
  type WorkspaceFilePreviewStoreState,
  type WorkspaceFilePreviewTab,
} from "./filePreviewStore";

export interface WorkspaceFilePreviewPaneProps {
  executionRoot: ExecutionRootContext;
  relativePath?: string;
  previewStore?: UseBoundStore<StoreApi<WorkspaceFilePreviewStoreState>>;
  onNotice?: (message: string) => void;
  onError?: (message: string) => void;
}

// Retains copy feedback briefly via the shared clipboard hook and forwards notice/error callbacks.
export function useCopyPreview(
  onNotice?: (message: string) => void,
  onError?: (message: string) => void,
) {
  const { t } = useTranslation();
  const [copied, copyFeedback] = useCopyFeedback(1_500);
  const copy = useCallback(
    async (content: string) => {
      const ok = await copyFeedback(content);
      if (ok) {
        onNotice?.(t("files.copiedContent"));
      } else {
        onError?.(t("files.copyFailed"));
      }
    },
    [copyFeedback, onError, onNotice, t],
  );
  return { copied, copy };
}

// Derives display controls from the current preview without storing redundant metadata.
function describeActivePreview(
  tab: WorkspaceFilePreviewTab,
  classified: ReturnType<typeof classifyWorkspaceFilePreview> | null,
) {
  const segments = splitBreadcrumbSegments(tab.relativePath);
  return {
    segments,
    fileName: segments[segments.length - 1],
    content: classified && "content" in classified ? classified.content : null,
    modeToggle:
      (classified?.kind === "markdown" && !classified.truncated) ||
      (classified?.kind === "svg" && classified.safeDataUrl !== null),
    codeView:
      classified?.kind === "code" ||
      ((classified?.kind === "markdown" || classified?.kind === "svg") &&
        tab.viewMode === "source"),
  };
}

// Binds shared preview state and root-scoped path actions for a single top-level file tab.
export function usePreviewPaneModel({
  executionRoot,
  relativePath,
  previewStore = useWorkspaceFilePreviewStore,
  onNotice,
  onError,
}: WorkspaceFilePreviewPaneProps) {
  const byRoot = previewStore((state) => state.byRoot);
  const actions = previewStore.getState();
  const { rootKey } = executionRoot;
  const slice = getExecutionRootFilePreviewSlice(byRoot, rootKey);
  const targetPath = relativePath ?? slice.activeTabPath;
  const activeTab = targetPath
    ? slice.tabs.find((tab) => tab.relativePath === targetPath)
    : undefined;
  const preview =
    activeTab?.status.kind === "ready" ? activeTab.status.preview : null;
  const classified = useMemo(
    () => (preview ? classifyWorkspaceFilePreview(preview) : null),
    [preview],
  );
  const [imageDimensions, setImageDimensions] = useState<{
    width: number;
    height: number;
  } | null>(null);
  const paths = useWorkspacePathActions({ executionRoot, onNotice, onError });

  // Loads missing or LRU-evicted preview content when a top-level file tab is shown or reopened.
  useEffect(() => {
    if (!relativePath) return;
    if (!activeTab) {
      void actions.openFileTab({
        workspaceId: executionRoot.workspaceId,
        worktreePath: executionRoot.worktreePath,
        rootKey: executionRoot.rootKey,
        executionRootKey: executionRoot.executionRootKey,
        workspaceName: executionRoot.workspaceName,
        workspacePath: executionRoot.workspacePath,
        executionPath: executionRoot.executionPath,
        relativePath,
      });
      return;
    }
    if (
      activeTab.status.kind === "evicted" ||
      slice.activeTabPath !== relativePath
    ) {
      void actions.selectFileTab(rootKey, relativePath);
    }
  }, [
    actions,
    activeTab,
    executionRoot,
    relativePath,
    rootKey,
    slice.activeTabPath,
  ]);

  // biome-ignore lint/correctness/useExhaustiveDependencies: preview identity resets dimensions from the previous image.
  useEffect(() => {
    setImageDimensions(null);
  }, [preview, rootKey]);

  return {
    workspaceId: executionRoot.workspaceId,
    worktreePath: executionRoot.worktreePath,
    rootKey,
    slice,
    actions,
    classified,
    paths,
    imageDimensions,
    setImageDimensions,
    onNotice,
    onError,
    active: activeTab
      ? {
          tab: activeTab,
          display: describeActivePreview(activeTab, classified),
        }
      : null,
  };
}

type PreviewPaneModel = ReturnType<typeof usePreviewPaneModel>;
export type ActivePreviewPaneModel = PreviewPaneModel & {
  active: NonNullable<PreviewPaneModel["active"]>;
};
