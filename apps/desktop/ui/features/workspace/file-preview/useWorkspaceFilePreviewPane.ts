/**
 * Stateful hooks supporting `WorkspaceFilePreviewPane`.
 * Manages clipboard copy feedback timers and execution-root-scoped preview selection state.
 */
import { useCallback, useEffect, useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import type { StoreApi, UseBoundStore } from "zustand";
import { useWorkspacePathActions } from "@/features/workspace/pane/useWorkspacePathActions";
import { useCopyFeedback } from "@/lib/clipboard";
import type { DiffLineComment } from "@/lib/diff-comments";
import type { ExecutionRootContext } from "@/lib/executionRoot";
import type { SelectionQuoteItem } from "@/lib/selection-quotes";
import { useLayoutStore } from "@/state";
import {
  classifyWorkspaceFilePreview,
  splitBreadcrumbSegments,
} from "./filePreviewModel";
import {
  getExecutionRootFilePreviewSlice,
  isPreviewEditable,
  isTabDirty,
  MAX_FILE_PREVIEW_TABS,
  useWorkspaceFilePreviewStore,
  type WorkspaceFilePreviewStoreState,
  type WorkspaceFilePreviewTab,
} from "./filePreviewStore";
import { resolvePreviewEditDisabledReason } from "./quickEditHelpers";

export interface WorkspaceFilePreviewPaneProps {
  executionRoot: ExecutionRootContext;
  relativePath?: string;
  previewStore?: UseBoundStore<StoreApi<WorkspaceFilePreviewStoreState>>;
  submittingDiffReview?: boolean;
  canSendDiffReviewNow?: boolean;
  onSubmitDiffReview?: () => void;
  onAddDiffReviewToDraft?: () => void;
  onQuoteLineSelection?: (quote: SelectionQuoteItem) => boolean;
  onAddSingleCommentToDraft?: (comment: DiffLineComment) => Promise<boolean>;
  onSendSingleCommentNow?: (comment: DiffLineComment) => Promise<boolean>;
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

// Manages save, cancel, and discard-confirmation callbacks for an active preview tab.
function useQuickEditActions({
  actions,
  activeTab,
  rootKey,
  onNotice,
  onError,
}: {
  actions: WorkspaceFilePreviewStoreState;
  activeTab: WorkspaceFilePreviewTab | undefined;
  rootKey: string;
  onNotice?: (message: string) => void;
  onError?: (message: string) => void;
}) {
  const { t } = useTranslation();
  const [discardConfirmOpen, setDiscardConfirmOpen] = useState(false);

  const saveEdit = useCallback(
    async (forceOverwrite = false) => {
      if (!activeTab) return;
      const result = await actions.saveFileTab(
        rootKey,
        activeTab.relativePath,
        { forceOverwrite },
      );
      if (result.ok) {
        const segments = splitBreadcrumbSegments(activeTab.relativePath);
        onNotice?.(
          t("files.savedNotice", { name: segments[segments.length - 1] }),
        );
      } else if (result.error) {
        onError?.(result.error);
      }
    },
    [actions, activeTab, onError, onNotice, rootKey, t],
  );

  const requestCancelEdit = useCallback(() => {
    if (!activeTab?.edit) return;
    if (isTabDirty(activeTab)) {
      setDiscardConfirmOpen(true);
      return;
    }
    actions.cancelEditMode(rootKey, activeTab.relativePath);
  }, [actions, activeTab, rootKey]);

  const confirmDiscardEdit = useCallback(() => {
    setDiscardConfirmOpen(false);
    if (!activeTab) return;
    actions.cancelEditMode(rootKey, activeTab.relativePath);
  }, [actions, activeTab, rootKey]);

  return {
    discardConfirmOpen,
    setDiscardConfirmOpen,
    saveEdit,
    requestCancelEdit,
    confirmDiscardEdit,
  };
}

// Resolves the localized reason text explaining why inline editing is disabled for `classified`.
function useEditDisabledReason(
  classified: ReturnType<typeof classifyWorkspaceFilePreview> | null,
  canEdit: boolean,
): string | null {
  const { t } = useTranslation();
  if (canEdit) return null;
  const key = resolvePreviewEditDisabledReason(classified);
  if (!key) return null;
  if (
    key === "files.editDisabledNonUtf8" &&
    classified &&
    "encoding" in classified &&
    classified.encoding
  ) {
    return t("files.editDisabledNonUtf8", { encoding: classified.encoding });
  }
  return t(key);
}

// Keeps the requested top-level file tab loaded and selected when shown or restored from LRU eviction.
function useEnsurePreviewTabLoaded(params: {
  actions: WorkspaceFilePreviewStoreState;
  activeTab: WorkspaceFilePreviewTab | undefined;
  activeTabPath: string | null;
  executionRoot: ExecutionRootContext;
  relativePath?: string;
  onError?: (message: string) => void;
}) {
  const {
    actions,
    activeTab,
    activeTabPath,
    executionRoot,
    relativePath,
    onError,
  } = params;
  const { t } = useTranslation();
  const { rootKey } = executionRoot;

  useEffect(() => {
    if (!relativePath) return;
    if (!activeTab) {
      let cancelled = false;
      void actions
        .openFileTab({
          workspaceId: executionRoot.workspaceId,
          worktreePath: executionRoot.worktreePath,
          rootKey: executionRoot.rootKey,
          executionRootKey: executionRoot.executionRootKey,
          workspaceName: executionRoot.workspaceName,
          workspacePath: executionRoot.workspacePath,
          executionPath: executionRoot.executionPath,
          relativePath,
        })
        .then((result) => {
          if (cancelled || result.ok || result.reason !== "dirty_tab_limit") {
            return;
          }
          onError?.(
            t("files.previewCacheDirtyLimitReached", {
              max: MAX_FILE_PREVIEW_TABS,
            }),
          );
          const layout = useLayoutStore.getState();
          const tab = layout.fileTabs.find(
            (item) =>
              item.relativePath === relativePath &&
              item.rootKey === executionRoot.rootKey,
          );
          if (tab) layout.closeFileTab(tab.tabId, { recordClosed: false });
        });
      return () => {
        cancelled = true;
      };
    }
    if (activeTab.status.kind === "evicted" || activeTabPath !== relativePath) {
      void actions.selectFileTab(rootKey, relativePath);
    }
  }, [
    actions,
    activeTab,
    activeTabPath,
    executionRoot,
    onError,
    relativePath,
    rootKey,
    t,
  ]);
}

// Binds shared preview state and root-scoped path actions for a single top-level file tab.
export function usePreviewPaneModel({
  executionRoot,
  relativePath,
  previewStore = useWorkspaceFilePreviewStore,
  submittingDiffReview = false,
  canSendDiffReviewNow = true,
  onSubmitDiffReview,
  onAddDiffReviewToDraft,
  onQuoteLineSelection,
  onAddSingleCommentToDraft,
  onSendSingleCommentNow,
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
  const canEdit = isPreviewEditable(preview);
  const editDisabledReason = useEditDisabledReason(classified, canEdit);
  const isDirty = activeTab ? isTabDirty(activeTab) : false;
  const editActions = useQuickEditActions({
    actions,
    activeTab,
    rootKey,
    onNotice,
    onError,
  });

  useEnsurePreviewTabLoaded({
    actions,
    activeTab,
    activeTabPath: slice.activeTabPath,
    executionRoot,
    relativePath,
    onError,
  });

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
    canEdit,
    editDisabledReason,
    isDirty,
    ...editActions,
    submittingDiffReview,
    canSendDiffReviewNow,
    onSubmitDiffReview,
    onAddDiffReviewToDraft,
    onQuoteLineSelection,
    onAddSingleCommentToDraft,
    onSendSingleCommentNow,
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
