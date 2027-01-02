/**
 * Renders the sidebar confirmation and organization dialogs:
 * single-thread delete, batch active-thread delete, workspace removal, and thread tag editor.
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
import type { SidebarTagSummary } from "@/features/workspace/workspaceUtils";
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

export interface SidebarDialogsProps {
  pendingDeleteThread: Thread | null;
  pendingBatchDelete: BatchDeleteTarget | null;
  pendingRemoveWorkspace: {
    workspace: Workspace;
    preview: WorkspaceRemovePreview;
  } | null;
  tagDialogThreads: readonly Thread[];
  suggestedTags: readonly SidebarTagSummary[];
  onConfirmDeleteThread: (
    thread: Thread,
    options?: DeleteThreadOptions,
  ) => Promise<boolean>;
  onConfirmBatchDelete: (threadIds: string[]) => Promise<boolean>;
  onConfirmRemoveWorkspace: (workspace: Workspace) => Promise<boolean>;
  onSaveThreadTags: (params: {
    threadIds: string[];
    addTags: string[];
    removeTags: string[];
  }) => Promise<boolean>;
  onCloseDeleteThread: () => void;
  onCloseBatchDelete: () => void;
  onCloseRemoveWorkspace: () => void;
  onCloseTagDialog: () => void;
}

// Mounts lazy confirmation dialogs and the tag editor modal for sidebar thread/workspace actions.
export function SidebarDialogs({
  pendingDeleteThread,
  pendingBatchDelete,
  pendingRemoveWorkspace,
  tagDialogThreads,
  suggestedTags,
  onConfirmDeleteThread,
  onConfirmBatchDelete,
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
            mode="active"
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

      {tagDialogThreads.length > 0 && (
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
