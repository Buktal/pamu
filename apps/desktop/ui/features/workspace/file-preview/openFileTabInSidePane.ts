/**
 * Single-source right-pane file-tab opener enforcing the global dirty-tab cap
 * across both `ExecutionRootContext` previews and minimal `BrowserPreviewPane` source links.
 */
import i18n from "@/i18n";
import type { CodeReviewCommentTarget } from "@/lib/code-comments";
import {
  type ExecutionRootContext,
  extractPathBasename,
} from "@/lib/executionRoot";
import { appToast, MAX_OPEN_FILE_TABS, useLayoutStore } from "@/state";
import { useWorkspaceFilePreviewStore } from "./filePreviewStore";
import {
  hasAvailableFileTabSlot,
  MAX_FILE_PREVIEW_TABS,
} from "./quickEditHelpers";

// Checks global dirty-tab capacity and opens the layout side-pane tab if a slot is available.
export function openFileLayoutTabIfAllowed(params: {
  rootKey: string;
  workspaceId: string;
  worktreePath: string | null;
  relativePath: string;
}): boolean {
  const previewState = useWorkspaceFilePreviewStore.getState();
  if (
    !hasAvailableFileTabSlot(
      previewState.byRoot,
      params.rootKey,
      params.relativePath,
    )
  ) {
    appToast.error(
      i18n.t("files.previewCacheDirtyLimitReached", {
        max: MAX_FILE_PREVIEW_TABS,
      }),
    );
    return false;
  }
  const openedTabId = useLayoutStore.getState().openFileTab({
    rootKey: params.rootKey,
    workspaceId: params.workspaceId,
    worktreePath: params.worktreePath,
    relativePath: params.relativePath,
    title: extractPathBasename(params.relativePath),
  });
  if (!openedTabId) {
    appToast.error(
      i18n.t("files.dirtyTabLimitReached", { max: MAX_OPEN_FILE_TABS }),
    );
    return false;
  }
  return true;
}

// Opens a workspace file in both the top-level right-pane tab strip and the read-only preview store.
export function openWorkspaceFileTabInSidePane(
  executionRoot: ExecutionRootContext,
  relativePath: string,
  options?: {
    targetLine?: number;
    targetEndLine?: number;
    reviewComment?: CodeReviewCommentTarget | null;
  },
): void {
  if (
    !openFileLayoutTabIfAllowed({
      rootKey: executionRoot.rootKey,
      workspaceId: executionRoot.workspaceId,
      worktreePath: executionRoot.worktreePath,
      relativePath,
    })
  ) {
    return;
  }
  void useWorkspaceFilePreviewStore.getState().openFileTab({
    ...executionRoot,
    relativePath,
    ...(options?.targetLine !== undefined
      ? { targetLine: options.targetLine }
      : {}),
    ...(options?.targetEndLine !== undefined
      ? { targetEndLine: options.targetEndLine }
      : {}),
    ...(options?.reviewComment !== undefined
      ? { reviewComment: options.reviewComment }
      : {}),
  });
}
