/**
 * Lazy-loaded confirmation modals, tag editor dialog, and workspace-removal staging helper owned by the left sidebar.
 * Hosts single thread deletion, active-scope batch thread deletion, cascading workspace removal, and thread tag editing.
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
import type { SidebarTagSummary } from "@/features/workspace/workspaceUtils";
import { appToast } from "@/state";
import { SidebarTagDialog } from "./SidebarTagDialog";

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

export interface SidebarDialogsProps {
  pendingDeleteThread: Thread | null;
  pendingBatchDelete: BatchDeleteTarget | null;
  pendingRemoveWorkspace: PendingWorkspaceRemoval | null;
  tagDialogThreads?: readonly Thread[];
  suggestedTags?: readonly SidebarTagSummary[];
  onConfirmDeleteThread: (
    thread: Thread,
    options?: DeleteThreadOptions,
  ) => Promise<boolean>;
  onConfirmBatchDeleteThreads: (threadIds: string[]) => Promise<boolean>;
  onConfirmRemoveWorkspace: (workspace: Workspace) => Promise<boolean>;
  onSaveThreadTags?: (params: {
    threadIds: string[];
    addTags: string[];
    removeTags: string[];
  }) => Promise<boolean>;
  onCloseDeleteThread: () => void;
  onCloseBatchDelete: () => void;
  onCloseRemoveWorkspace: () => void;
  onCloseTagDialog?: () => void;
}

// Renders lazy-loaded single-delete, batch-delete, workspace-removal confirmation modals, and tag editor.
export function SidebarDialogs({
  pendingDeleteThread,
  pendingBatchDelete,
  pendingRemoveWorkspace,
  tagDialogThreads = [],
  suggestedTags = [],
  onConfirmDeleteThread,
  onConfirmBatchDeleteThreads,
  onConfirmRemoveWorkspace,
  onSaveThreadTags,
  onCloseDeleteThread,
  onCloseBatchDelete,
  onCloseRemoveWorkspace,
  onCloseTagDialog,
}: SidebarDialogsProps) {
  return (
    <>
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

      {tagDialogThreads.length > 0 && onSaveThreadTags && onCloseTagDialog && (
        <SidebarTagDialog
          threads={tagDialogThreads}
          suggestedTags={suggestedTags}
          onSave={onSaveThreadTags}
          onClose={onCloseTagDialog}
        />
      )}
    </>
  );
}
