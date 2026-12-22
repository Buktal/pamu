/**
 * Centralized host mounting all shell-level modal dialogs (About, Updater, Diagnostics, Exit,
 * Thread Search, Git Workflow, and banner-triggered Thread Delete confirmation).
 */
import type { DeleteThreadOptions, Thread } from "@pamu/contracts";
import { useCallback } from "react";
import { previewThreadDelete } from "@/agent/client";
import { NativeSessionImportDialog } from "@/features/providers/session-import";
import { UpdateStatusDialog } from "@/features/settings/updater";
import { CheckpointRestoreDialog } from "@/features/threads/checkpoints";
import {
  deleteWorkspaceThread,
  WorkspaceTrustDialog,
} from "@/features/workspace";
import { GitWorkflowHost } from "@/features/workspace/git";
import { PullRequestHost } from "@/features/workspace/pull-requests";
import { ManagedWorktreesDialog } from "@/features/workspace/worktree-manage";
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
      <WorkspaceTrustDialog />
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
