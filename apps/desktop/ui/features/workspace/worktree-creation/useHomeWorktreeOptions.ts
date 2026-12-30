/**
 * Data-loading hook for `HomeWorktreePicker`.
 * Fetches start refs and reusable managed worktrees whenever the picker opens or switches to existing mode.
 */
import type {
  ManagedWorktreeInfo,
  WorktreeProbeUpdate,
  WorktreeStartRefsResult,
} from "@pamu/contracts";
import { useCallback, useEffect, useRef, useState } from "react";
import { listManagedWorktrees, listWorktreeStartRefs } from "@/agent/client";
import { applyWorktreeProbeUpdate } from "@/features/workspace/worktreeShared";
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
  const requestSeqRef = useRef(0);
  const retry = useCallback(() => {
    setReloadSeq((n) => n + 1);
  }, []);

  // Resets cached branches and worktrees immediately when switching workspaces or disabling Worktree mode.
  useEffect(() => {
    void reloadSeq;
    const requestSeq = ++requestSeqRef.current;
    setStartRefs(null);
    setReusableWorktrees([]);
    setLoadError(null);
    if (!enabled) {
      setLoading(false);
      return;
    }
    let disposed = false;
    let listSettled = false;
    const bufferedProbes = new Map<string, WorktreeProbeUpdate>();
    setLoading(true);
    void Promise.allSettled([
      listWorktreeStartRefs(workspaceId),
      listManagedWorktrees(workspaceId, {
        requestSeq,
        onProbeUpdate: (update) => {
          if (
            disposed ||
            update.requestSeq !== requestSeq ||
            update.workspaceId !== workspaceId
          ) {
            return;
          }
          if (!listSettled) {
            bufferedProbes.set(update.path, update);
            return;
          }
          setReusableWorktrees((prev) =>
            applyWorktreeProbeUpdate(prev, update),
          );
        },
      }),
    ]).then(([refsOutcome, listOutcome]) => {
      if (disposed || requestSeq !== requestSeqRef.current) return;
      listSettled = true;
      setStartRefs(
        refsOutcome.status === "fulfilled" ? refsOutcome.value : null,
      );
      let nextReusable =
        listOutcome.status === "fulfilled"
          ? filterReusableWorktrees(listOutcome.value.worktrees)
          : [];
      for (const update of bufferedProbes.values()) {
        nextReusable = applyWorktreeProbeUpdate(nextReusable, update);
      }
      bufferedProbes.clear();
      setReusableWorktrees(nextReusable);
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
      requestSeqRef.current += 1;
    };
  }, [enabled, reloadSeq, workspaceId]);

  return { loading, startRefs, reusableWorktrees, loadError, retry };
}
