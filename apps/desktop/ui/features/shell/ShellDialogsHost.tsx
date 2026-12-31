/**
 * Centralized host lazily mounting shell-level modal dialogs only when opened
 * (About, Updater, Diagnostics, Exit, Trust, Command Palette, Git/PR Delivery,
 * Managed Worktrees, Session Import, Checkpoint Restore, and banner-triggered Thread Delete).
 */
import type { DeleteThreadOptions, Thread } from "@pamu/contracts";
import { lazy, Suspense, useCallback } from "react";
import { previewThreadDelete } from "@/agent/client";
import { useSessionImportDialogStore } from "@/features/providers/session-import/sessionImportDialogStore";
import { useUpdaterStore } from "@/features/settings/updater/updaterStore";
import { useCheckpointRestoreDialogStore } from "@/features/threads/checkpoints/checkpointRestoreDialogStore";
import { useRewindDialogStore } from "@/features/threads/rewind/rewindDialogStore";
import { useGitWorkflowStore } from "@/features/workspace/git-workflow/gitWorkflowStore";
import { usePullRequestStore } from "@/features/workspace/pull-requests/pullRequestStore";
import { useWorkspaceScriptsStore } from "@/features/workspace/scripts/workspaceScriptsStore";
import { deleteWorkspaceThread } from "@/features/workspace/workspaceCommands";
import { useWorkspaceTrustStore } from "@/features/workspace/workspaceTrustStore";
import { useWorktreeSetupConfirmStore } from "@/features/workspace/worktree-creation/worktreeSetupConfirmStore";
import { useManagedWorktreesDialogStore } from "@/features/workspace/worktree-manage/managedWorktreesDialogStore";
import {
  useDialogStore,
  useLifecycleStore,
  useSetupTerminalStore,
} from "@/state";

const AboutDialog = lazy(() =>
  import("./titlebar/AboutDialog").then((m) => ({ default: m.AboutDialog })),
);
const UpdateStatusDialog = lazy(() =>
  import("@/features/settings/updater/UpdateStatusDialog").then((m) => ({
    default: m.UpdateStatusDialog,
  })),
);
const DiagnosticBundleDialog = lazy(() =>
  import("./diagnostics/DiagnosticBundleDialog").then((m) => ({
    default: m.DiagnosticBundleDialog,
  })),
);
const ExitConfirmDialog = lazy(() =>
  import("./lifecycle/ExitConfirmDialog").then((m) => ({
    default: m.ExitConfirmDialog,
  })),
);
const WorkspaceTrustDialog = lazy(() =>
  import("@/features/workspace/WorkspaceTrustDialog").then((m) => ({
    default: m.WorkspaceTrustDialog,
  })),
);
const WorktreeSetupConfirmDialog = lazy(() =>
  import(
    "@/features/workspace/worktree-creation/WorktreeSetupConfirmDialog"
  ).then((m) => ({ default: m.WorktreeSetupConfirmDialog })),
);
const WorkspaceScriptsConfigureDialog = lazy(() =>
  import("@/features/workspace/scripts/WorkspaceScriptsConfigureDialog").then(
    (m) => ({ default: m.WorkspaceScriptsConfigureDialog }),
  ),
);
const WorkspaceScriptTrustDialog = lazy(() =>
  import("@/features/workspace/scripts/WorkspaceScriptTrustDialog").then(
    (m) => ({ default: m.WorkspaceScriptTrustDialog }),
  ),
);
const CommandPaletteDialog = lazy(() =>
  import("./command-palette/CommandPaletteDialog").then((m) => ({
    default: m.CommandPaletteDialog,
  })),
);
const ExecutionRootDeliveryHost = lazy(() =>
  import("@/features/workspace/delivery/ExecutionRootDeliveryHost").then(
    (m) => ({ default: m.ExecutionRootDeliveryHost }),
  ),
);
const ManagedWorktreesDialog = lazy(() =>
  import("@/features/workspace/worktree-manage/ManagedWorktreesDialog").then(
    (m) => ({ default: m.ManagedWorktreesDialog }),
  ),
);
const NativeSessionImportDialog = lazy(() =>
  import("@/features/providers/session-import/NativeSessionImportDialog").then(
    (m) => ({ default: m.NativeSessionImportDialog }),
  ),
);
const CheckpointRestoreDialog = lazy(() =>
  import("@/features/threads/checkpoints/CheckpointRestoreDialog").then(
    (m) => ({ default: m.CheckpointRestoreDialog }),
  ),
);
const RewindDialog = lazy(() =>
  import("@/features/threads/rewind/RewindDialog").then((m) => ({
    default: m.RewindDialog,
  })),
);
const ThreadDeleteDialog = lazy(() =>
  import("@/components/thread-dialogs/ThreadDeleteDialog").then((m) => ({
    default: m.ThreadDeleteDialog,
  })),
);
const SetupTerminalModalHost = lazy(() =>
  import("@/features/terminal/SetupTerminalModal").then((m) => ({
    default: m.SetupTerminalModalHost,
  })),
);

export interface ShellDialogsHostProps {
  pendingBannerDelete: Thread | null;
  onCloseBannerDelete: () => void;
}

// Mounts application-wide modal hosts on demand and wires banner-triggered permanent thread deletion.
export function ShellDialogsHost({
  pendingBannerDelete,
  onCloseBannerDelete,
}: ShellDialogsHostProps) {
  const aboutOpen = useDialogStore((state) => state.aboutOpen);
  const commandPaletteOpen = useDialogStore(
    (state) => state.commandPaletteOpen,
  );
  const diagnosticBundleOpen = useDialogStore(
    (state) => state.diagnosticBundleOpen,
  );
  const updaterDialogOpen = useUpdaterStore((state) => state.dialogOpen);
  const exitPromptOpen = useLifecycleStore(
    (state) => state.exitPrompt !== null,
  );
  const trustDialogOpen = useWorkspaceTrustStore(
    (state) => state.pending !== null,
  );
  const worktreeSetupConfirmOpen = useWorktreeSetupConfirmStore(
    (state) => state.pending !== null,
  );
  const workspaceScriptsConfigureOpen = useWorkspaceScriptsStore(
    (state) => state.configureOpen,
  );
  const workspaceScriptTrustOpen = useWorkspaceScriptsStore(
    (state) => state.pendingTrust !== null,
  );
  const gitWorkflowDialogOpen = useGitWorkflowStore(
    (state) =>
      state.createBranchOpen ||
      state.commitDialogOpen ||
      state.pushDialogOpen ||
      state.switchAssistStep !== null,
  );
  const pullRequestDialogOpen = usePullRequestStore(
    (state) => state.dialogOpen,
  );
  const managedWorktreesOpen = useManagedWorktreesDialogStore(
    (state) => state.open || state.confirmTarget !== null,
  );
  const sessionImportOpen = useSessionImportDialogStore((state) => state.open);
  const checkpointRestoreOpen = useCheckpointRestoreDialogStore(
    (state) => state.open,
  );
  const setupTerminalOpen = useSetupTerminalStore(
    (state) => state.request !== null,
  );
  const rewindDialogOpen = useRewindDialogStore((state) => state.open);

  const handleConfirmBannerDelete = useCallback(
    async (thread: Thread, options?: DeleteThreadOptions): Promise<boolean> => {
      const result = await deleteWorkspaceThread(thread, { options });
      return result !== null;
    },
    [],
  );

  return (
    <Suspense fallback={null}>
      {aboutOpen && <AboutDialog />}
      {updaterDialogOpen && <UpdateStatusDialog />}
      {diagnosticBundleOpen && <DiagnosticBundleDialog />}
      {exitPromptOpen && <ExitConfirmDialog />}
      {trustDialogOpen && <WorkspaceTrustDialog />}
      {worktreeSetupConfirmOpen && <WorktreeSetupConfirmDialog />}
      {workspaceScriptsConfigureOpen && <WorkspaceScriptsConfigureDialog />}
      {workspaceScriptTrustOpen && <WorkspaceScriptTrustDialog />}
      {commandPaletteOpen && <CommandPaletteDialog />}
      {(gitWorkflowDialogOpen || pullRequestDialogOpen) && (
        <ExecutionRootDeliveryHost />
      )}
      {managedWorktreesOpen && <ManagedWorktreesDialog />}
      {sessionImportOpen && <NativeSessionImportDialog />}
      {checkpointRestoreOpen && <CheckpointRestoreDialog />}
      {setupTerminalOpen && <SetupTerminalModalHost />}
      {rewindDialogOpen && <RewindDialog />}
      {pendingBannerDelete !== null && (
        <ThreadDeleteDialog
          thread={pendingBannerDelete}
          onInspectImpact={previewThreadDelete}
          onConfirmDelete={handleConfirmBannerDelete}
          onClose={onCloseBannerDelete}
        />
      )}
    </Suspense>
  );
}
