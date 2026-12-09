/**
 * Centralized host mounting all shell-level modal dialogs (About, Updater, Diagnostics, Exit,
 * Unsaved Changes, Thread Search, Git Workflow, and banner-triggered Thread Delete confirmation).
 */
import type { DeleteThreadOptions, Thread } from "@pamu/contracts";
import { useCallback } from "react";
import { previewThreadDelete } from "@/agent/client";
import { CheckpointRestoreDialog } from "@/features/checkpoints";
import { GitWorkflowHost } from "@/features/git";
import { PullRequestHost } from "@/features/pull-requests";
import { NativeSessionImportDialog } from "@/features/session-import";
import { UpdateStatusDialog } from "@/features/updater";
import { UnsavedChangesDialog } from "@/features/workspace-pane";
import {
  deleteWorkspaceThread,
  FolderTrustDialog,
} from "@/features/workspaces";
import { ManagedWorktreesDialog } from "@/features/worktrees/manage";
import { DiagnosticBundleDialog } from "./diagnostics";
import { ExitConfirmDialog } from "./lifecycle";
import { ThreadDeleteDialog, ThreadSearchDialog } from "./sidebar";
import { AboutDialog } from "./titlebar";

export interface ShellDialogsHostProps {
  pendingBannerDelete: Thread | null;
  onCloseBannerDelete: () => void;
}

// Mounts all application-wide modal hosts and wires banner-triggered permanent thread deletion.
export function ShellDialogsHost({
  pendingBannerDelete,
  onCloseBannerDelete,
}: ShellDialogsHostProps) {
  const handleConfirmBannerDelete = useCallback(
    async (thread: Thread, options?: DeleteThreadOptions): Promise<boolean> => {
      const result = await deleteWorkspaceThread(thread, { options });
      return result !== null;
    },
    [],
  );

  return (
    <>
      <AboutDialog />
      <UpdateStatusDialog />
      <DiagnosticBundleDialog />
      <ExitConfirmDialog />
      <FolderTrustDialog />
      <UnsavedChangesDialog />
      <ThreadSearchDialog />
      <GitWorkflowHost />
      <PullRequestHost />
      <ManagedWorktreesDialog />
      <NativeSessionImportDialog />
      <CheckpointRestoreDialog />
      <ThreadDeleteDialog
        thread={pendingBannerDelete}
        onInspectImpact={previewThreadDelete}
        onConfirmDelete={handleConfirmBannerDelete}
        onClose={onCloseBannerDelete}
      />
    </>
  );
}
