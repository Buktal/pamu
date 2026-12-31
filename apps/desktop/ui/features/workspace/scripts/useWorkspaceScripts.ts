/**
 * React hook synchronizing discovered workspace scripts for the active execution root.
 * Extracted into a `.ts` module to comply with the repo invariant disallowing top-level hooks in `.tsx`.
 */
import type {
  ResolvedWorkspaceScript,
  WorkspaceScriptsSnapshot,
} from "@pamu/contracts";
import { useEffect } from "react";
import { buildExecutionRootKey } from "@/lib/executionRoot";
import { useWorkspaceScriptsStore } from "./workspaceScriptsStore";

export interface ActiveWorkspaceScriptsResult {
  rootKey: string | null;
  snapshot: WorkspaceScriptsSnapshot | null;
  scripts: readonly ResolvedWorkspaceScript[];
  loading: boolean;
  selectedScriptId: string | null;
}

// Loads and subscribes to discovered workspace scripts for `workspaceId` + optional `worktreePath`.
export function useWorkspaceScripts(
  workspaceId: string | null,
  worktreePath: string | null,
): ActiveWorkspaceScriptsResult {
  const rootKey = workspaceId
    ? buildExecutionRootKey(workspaceId, worktreePath)
    : null;
  const snapshot = useWorkspaceScriptsStore((state) =>
    rootKey ? (state.snapshotsByRoot[rootKey] ?? null) : null,
  );
  const loading = useWorkspaceScriptsStore((state) =>
    rootKey ? Boolean(state.loadingByRoot[rootKey]) : false,
  );
  const selectedScriptId = useWorkspaceScriptsStore((state) =>
    rootKey ? (state.selectedScriptIdByRoot[rootKey] ?? null) : null,
  );
  const loadScripts = useWorkspaceScriptsStore((state) => state.loadScripts);

  useEffect(() => {
    if (!workspaceId) return;
    void loadScripts(workspaceId, worktreePath);
  }, [workspaceId, worktreePath, loadScripts]);

  return {
    rootKey,
    snapshot,
    scripts: snapshot?.scripts ?? [],
    loading,
    selectedScriptId,
  };
}
