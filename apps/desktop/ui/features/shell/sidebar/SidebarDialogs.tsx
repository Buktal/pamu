/**
 * Lazy-loaded confirmation and tag-editor dialogs mounted by the workspace sidebar.
 */

import type {
  DeleteThreadOptions,
  Thread,
  Workspace,
  WorkspaceRemovePreview,
} from "@pamu/contracts";
import { lazy, Suspense } from "react";
import { previewBatchThreadDelete, previewThreadDelete } from "@/agent/client";
import type { BatchDeleteTarget } from "@/components/thread-dialogs/BatchThreadDeleteDialog";
import { ThreadTagDialog, type ThreadTagDialogTarget } from "./ThreadTagDialog";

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

export interface SidebarDialogsProps {
  pendingDeleteThread: Thread | null;
  pendingBatchDelete: BatchDeleteTarget | null;
  pendingRemoveWorkspace: {
    workspace: Workspace;
    preview: WorkspaceRemovePreview;
  } | null;
  tagDialogTarget: ThreadTagDialogTarget | null;
  suggestedTags: readonly string[];
  onConfirmDeleteThread: (
    thread: Thread,
    options?: DeleteThreadOptions,
  ) => Promise<boolean>;
  onConfirmBatchDelete: (threadIds: string[]) => Promise<boolean>;
  onConfirmRemoveWorkspace: (workspace: Workspace) => Promise<boolean>;
  onSaveSingleTags: (threadId: string, tags: string[]) => Promise<boolean>;
  onSaveBulkTags: (
    threadIds: string[],
    addTags: string[],
    removeTags: string[],
  ) => Promise<boolean>;
  onCloseDeleteThread: () => void;
  onCloseBatchDelete: () => void;
  onCloseRemoveWorkspace: () => void;
  onCloseTagDialog: () => void;
}

// Renders the lazy-loaded delete, tag-editor, and workspace-removal confirmation modals for the sidebar.
export function SidebarDialogs({
  pendingDeleteThread,
  pendingBatchDelete,
  pendingRemoveWorkspace,
  tagDialogTarget,
  suggestedTags,
  onConfirmDeleteThread,
  onConfirmBatchDelete,
  onConfirmRemoveWorkspace,
  onSaveSingleTags,
  onSaveBulkTags,
  onCloseDeleteThread,
  onCloseBatchDelete,
  onCloseRemoveWorkspace,
  onCloseTagDialog,
}: SidebarDialogsProps) {
  return (
    <>
      <ThreadTagDialog
        target={tagDialogTarget}
        suggestedTags={suggestedTags}
        onSaveSingle={onSaveSingleTags}
        onSaveBulk={onSaveBulkTags}
        onClose={onCloseTagDialog}
      />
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
            onInspectImpact={previewBatchThreadDelete}
            onConfirmDelete={onConfirmBatchDelete}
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
    </>
  );
}
