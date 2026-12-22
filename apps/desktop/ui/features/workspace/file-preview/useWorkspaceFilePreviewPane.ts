/**
 * Stateful hooks supporting `WorkspaceFilePreviewPane`.
 * Manages clipboard copy feedback timers and execution-root-scoped preview selection state.
 */
import { useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import type { StoreApi, UseBoundStore } from "zustand";
import { useWorkspacePathActions } from "@/features/workspace/pane/useWorkspacePathActions";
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
  previewStore?: UseBoundStore<StoreApi<WorkspaceFilePreviewStoreState>>;
  onNotice?: (message: string) => void;
  onError?: (message: string) => void;
}

// Retains copy feedback briefly and clears its timer when the preview pane unmounts.
export function useCopyPreview(
  onNotice?: (message: string) => void,
  onError?: (message: string) => void,
) {
  const { t } = useTranslation();
  const [copied, setCopied] = useState(false);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(
    () => () => {
      if (timer.current) clearTimeout(timer.current);
    },
    [],
  );
  return {
    copied,
    copy: async (content: string) => {
      try {
        await navigator.clipboard.writeText(content);
        setCopied(true);
        onNotice?.(t("files.copiedContent"));
        if (timer.current) clearTimeout(timer.current);
        timer.current = setTimeout(() => setCopied(false), 1_500);
      } catch {
        onError?.(t("files.copyFailed"));
      }
    },
  };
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

// Binds shared preview state and root-scoped path actions to local image dimensions.
export function usePreviewPaneModel({
  executionRoot,
  previewStore = useWorkspaceFilePreviewStore,
  onNotice,
  onError,
}: WorkspaceFilePreviewPaneProps) {
  const byRoot = previewStore((state) => state.byRoot);
  const fileTreeCollapsed = previewStore((state) => state.fileTreeCollapsed);
  const actions = previewStore.getState();
  const { rootKey } = executionRoot;
  const slice = getExecutionRootFilePreviewSlice(byRoot, rootKey);
  const activeTab = slice.tabs.find(
    (tab) => tab.relativePath === slice.activeTabPath,
  );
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
  const toggleTree = () => actions.setFileTreeCollapsed(!fileTreeCollapsed);

  // biome-ignore lint/correctness/useExhaustiveDependencies: preview identity resets dimensions from the previous image.
  useEffect(() => {
    setImageDimensions(null);
  }, [preview, rootKey]);

  return {
    rootKey,
    slice,
    actions,
    classified,
    fileTreeCollapsed,
    toggleTree,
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
