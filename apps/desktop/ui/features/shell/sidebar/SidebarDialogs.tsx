/**
 * Lazy-loaded confirmation modals and workspace-removal staging helper owned by the left sidebar.
 * Hosts single thread deletion, active-scope batch thread deletion, and cascading workspace removal.
 */

import type {
  DeleteThreadOptions,
  Thread,
  Workspace,
  WorkspaceRemovePreview,
} from "@pamu/contracts";
import { lazy, Suspense } from "react";
import {
  previewBatchThreadDelete,
  previewThreadDelete,
  previewWorkspaceRemove,
} from "@/agent/client";
import type { BatchDeleteTarget } from "@/components/thread-dialogs";
import { removeWorkspaceFromList } from "@/features/workspace/workspaceCommands";
import { appToast } from "@/state";

const ThreadDeleteDialog = lazy(() =>
  import("@/components/thread-dialogs/ThreadDeleteDialog").then((m) => ({
    default: m.ThreadDeleteDialog,
  })),
);
const BatchThreadDeleteDialog = lazy(() =>
  import("@/components/thread-dialogs/BatchThreadDeleteDialog").then((m) => ({
    default: m.BatchThreadDeleteDialog,
  })),
);
const WorkspaceRemoveDialog = lazy(() =>
  import("@/features/workspace/WorkspaceRemoveDialog").then((m) => ({
    default: m.WorkspaceRemoveDialog,
  })),
);

export interface PendingWorkspaceRemoval {
  workspace: Workspace;
  preview: WorkspaceRemovePreview;
}

// Removes empty workspaces immediately and stages a confirmation dialog when records would cascade.
export async function requestRemoveWorkspace(
  workspace: Workspace,
  onStageConfirm: (target: PendingWorkspaceRemoval) => void,
): Promise<void> {
  try {
    const preview = await previewWorkspaceRemove(workspace.id);
    if (
      preview.activeThreadCount === 0 &&
      preview.archivedThreadCount === 0 &&
      preview.scheduledTaskCount === 0
    ) {
      await removeWorkspaceFromList(workspace.id);
      return;
    }
    onStageConfirm({ workspace, preview });
  } catch (error) {
    appToast.errorFromUnknown(error, "errors.removeWorkspaceFailed");
  }
}

// Renders lazy-loaded single-delete, batch-delete, and workspace-removal confirmation modals.
export function SidebarDialogs({
  pendingDeleteThread,
  pendingBatchDelete,
  pendingRemoveWorkspace,
  onConfirmDeleteThread,
  onConfirmBatchDeleteThreads,
  onConfirmRemoveWorkspace,
  onCloseDeleteThread,
  onCloseBatchDelete,
  onCloseRemoveWorkspace,
}: {
  pendingDeleteThread: Thread | null;
  pendingBatchDelete: BatchDeleteTarget | null;
  pendingRemoveWorkspace: PendingWorkspaceRemoval | null;
  onConfirmDeleteThread: (
    thread: Thread,
    options?: DeleteThreadOptions,
  ) => Promise<boolean>;
  onConfirmBatchDeleteThreads: (threadIds: string[]) => Promise<boolean>;
  onConfirmRemoveWorkspace: (workspace: Workspace) => Promise<boolean>;
  onCloseDeleteThread: () => void;
  onCloseBatchDelete: () => void;
  onCloseRemoveWorkspace: () => void;
}) {
  return (
    <Suspense fallback={null}>
      {pendingDeleteThread !== null && (
        <ThreadDeleteDialog
          thread={pendingDeleteThread}
          onInspectImpact={previewThreadDelete}
          onConfirmDelete={onConfirmDeleteThread}
          onClose={onCloseDeleteThread}
        />
      )}
      {pendingBatchDelete !== null && (
        <BatchThreadDeleteDialog
          target={pendingBatchDelete}
          scope="active"
          onInspectImpact={previewBatchThreadDelete}
          onConfirmDelete={onConfirmBatchDeleteThreads}
          onClose={onCloseBatchDelete}
        />
      )}
      {pendingRemoveWorkspace !== null && (
        <WorkspaceRemoveDialog
          workspace={pendingRemoveWorkspace.workspace}
          preview={pendingRemoveWorkspace.preview}
          onConfirm={onConfirmRemoveWorkspace}
          onClose={onCloseRemoveWorkspace}
        />
      )}
    </Suspense>
  );
}
