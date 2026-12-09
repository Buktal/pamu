/**
 * App-shell level host mounting shared Git workflow dialogs (`GitCreateBranchDialog`,
 * `GitBranchSwitchAssistDialog`, `GitCommitDialog`, `GitPushDialog`) and synchronizing `gitWorkflowStore`
 * with `workspaceGitStore` execution-root identity, revisions, shell notices/errors, and query invalidation.
 */
import { useQueryClient } from "@tanstack/react-query";
import { useEffect } from "react";
import { useTranslation } from "react-i18next";
import { THREADS_QUERY_KEY, WORKSPACES_QUERY_KEY } from "@/features/workspaces";
import { useNoticeStore } from "@/state";
import { useWorkspaceGitStore } from "../workspaceGitStore";
import { GitBranchSwitchAssistDialog } from "./GitBranchSwitchAssistDialog";
import { GitCommitDialog } from "./GitCommitDialog";
import { GitCreateBranchDialog } from "./GitCreateBranchDialog";
import { GitPushDialog } from "./GitPushDialog";
import { gitWorkflowStore } from "./gitWorkflowStore";

// Keeps shared Git dialogs mounted at shell level so closing popovers never interrupts active workflows.
export function GitWorkflowHost() {
  const { t } = useTranslation();
  const queryClient = useQueryClient();
  const workspaceId = useWorkspaceGitStore((state) => state.workspaceId);
  const worktreePath = useWorkspaceGitStore((state) => state.worktreePath);
  const rootKey = useWorkspaceGitStore((state) => state.rootKey);
  const revision = useWorkspaceGitStore((state) => state.revision);
  const currentBranch = useWorkspaceGitStore(
    (state) => state.status?.summary.currentBranch ?? null,
  );

  // Syncs execution-root identity, watcher revisions, and external branch switches into the workflow store.
  useEffect(() => {
    gitWorkflowStore.getState().syncWorkspaceGitSnapshot({
      workspaceId,
      worktreePath,
      rootKey,
      revision,
      currentBranch,
    });
  }, [currentBranch, revision, rootKey, workspaceId, worktreePath]);

  // Wires localized success notices, error banners, and workspace/thread metadata query invalidation.
  useEffect(() => {
    gitWorkflowStore.getState().setCallbacks({
      onSuccessNotice: (key, params) => {
        const message = params ? t(key, params) : t(key);
        useNoticeStore.getState().setNoticeMessage(message);
      },
      onErrorFeedback: (key, detail, params) => {
        const message = key
          ? params
            ? t(key, params)
            : t(key)
          : (detail ?? t("git.errorBranchMutationGeneric"));
        useNoticeStore.getState().setErrorMessage(message);
      },
      onMutationSettled: () => {
        void queryClient.invalidateQueries({ queryKey: WORKSPACES_QUERY_KEY });
        void queryClient.invalidateQueries({ queryKey: THREADS_QUERY_KEY });
      },
    });
    return () => {
      gitWorkflowStore.getState().setCallbacks({});
    };
  }, [queryClient, t]);

  return (
    <>
      <GitCreateBranchDialog />
      <GitBranchSwitchAssistDialog />
      <GitCommitDialog />
      <GitPushDialog />
    </>
  );
}
