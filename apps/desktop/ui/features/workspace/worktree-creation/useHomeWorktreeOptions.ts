/**
 * Data-loading hook for `HomeWorktreePicker`.
 * Fetches start refs and reusable managed worktrees whenever the picker opens or switches to existing mode.
 */
import type {
  ManagedWorktreeInfo,
  WorktreeStartRefsResult,
} from "@pamu/contracts";
import { useCallback, useEffect, useState } from "react";
import { listManagedWorktrees, listWorktreeStartRefs } from "@/agent/client";
import i18n, { extractErrorMessage } from "@/i18n";
import { filterReusableWorktrees } from "./worktreeCreationModel";

// Loads fresh start refs and reusable worktrees whenever the picker opens or switches to existing mode.
export function useHomeWorktreeOptions(
  workspaceId: string,
  enabled: boolean,
): {
  loading: boolean;
  startRefs: WorktreeStartRefsResult | null;
  reusableWorktrees: ManagedWorktreeInfo[];
  loadError: string | null;
  retry: () => void;
} {
  const [loading, setLoading] = useState(false);
  const [startRefs, setStartRefs] = useState<WorktreeStartRefsResult | null>(
    null,
  );
  const [reusableWorktrees, setReusableWorktrees] = useState<
    ManagedWorktreeInfo[]
  >([]);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [reloadSeq, setReloadSeq] = useState(0);
  const retry = useCallback(() => {
    setReloadSeq((n) => n + 1);
  }, []);

  // Resets cached branches and worktrees immediately when switching workspaces or disabling Worktree mode.
  useEffect(() => {
    void reloadSeq;
    setStartRefs(null);
    setReusableWorktrees([]);
    setLoadError(null);
    if (!enabled) {
      setLoading(false);
      return;
    }
    let disposed = false;
    setLoading(true);
    void Promise.allSettled([
      listWorktreeStartRefs(workspaceId),
      listManagedWorktrees(workspaceId),
    ]).then(([refsOutcome, listOutcome]) => {
      if (disposed) return;
      setStartRefs(
        refsOutcome.status === "fulfilled" ? refsOutcome.value : null,
      );
      setReusableWorktrees(
        listOutcome.status === "fulfilled"
          ? filterReusableWorktrees(listOutcome.value.worktrees)
          : [],
      );
      const firstError =
        refsOutcome.status === "rejected"
          ? refsOutcome.reason
          : listOutcome.status === "rejected"
            ? listOutcome.reason
            : null;
      setLoadError(
        firstError !== null
          ? (extractErrorMessage(firstError) ??
              String(i18n.t("worktreeFlow.loadOptionsFailed")))
          : null,
      );
      setLoading(false);
    });
    return () => {
      disposed = true;
    };
  }, [enabled, reloadSeq, workspaceId]);

  return { loading, startRefs, reusableWorktrees, loadError, retry };
}
