/**
 * Zustand store managing discovered workspace scripts per execution root,
 * active script selection for the TitleBar Run/Stop split button,
 * local script configuration dialog state, and first-run repo script trust prompts.
 */
import type {
  ResolvedWorkspaceScript,
  WorkspaceScriptDefinition,
  WorkspaceScriptStartResult,
  WorkspaceScriptsSnapshot,
} from "@pamu/contracts";
import { create } from "zustand";
import {
  listWorkspaceScripts,
  saveWorkspaceLocalScripts,
  setWorkspaceTrustedRepoScripts,
  startWorkspaceScript,
  stopTerminal,
} from "@/agent/client";
import { WORKSPACES_QUERY_KEY } from "@/features/workspace/workspaceCommands";
import i18n, { extractErrorMessage } from "@/i18n";
import { buildExecutionRootKey } from "@/lib/executionRoot";
import { appQueryClient } from "@/lib/queryClient";
import {
  appToast,
  type TerminalExecutionRootRef,
  useWorkbenchSyncStore,
} from "@/state";

export interface RepoScriptTrustRequest {
  workspaceId: string;
  workspaceName: string;
  scriptName: string;
  command: string;
}

export interface RepoScriptTrustDecision {
  run: boolean;
  rememberTrust: boolean;
}

interface PendingRepoScriptTrust extends RepoScriptTrustRequest {
  resolve: (decision: RepoScriptTrustDecision) => void;
}

export interface RunWorkspaceScriptParams {
  workspaceId: string;
  workspaceName: string;
  worktreePath: string | null;
  executionRoot: TerminalExecutionRootRef;
  script: ResolvedWorkspaceScript;
}

export interface WorkspaceScriptsStoreState {
  snapshotsByRoot: Record<string, WorkspaceScriptsSnapshot>;
  loadingByRoot: Record<string, boolean>;
  selectedScriptIdByRoot: Record<string, string>;
  configureOpen: boolean;
  configureWorkspaceId: string | null;
  configureWorkspaceName: string | null;
  configureWorktreePath: string | null;
  savingLocal: boolean;
  pendingTrust: PendingRepoScriptTrust | null;
  trustQueue: PendingRepoScriptTrust[];
  loadScripts: (
    workspaceId: string,
    worktreePath: string | null,
  ) => Promise<WorkspaceScriptsSnapshot | null>;
  selectScript: (rootKey: string, scriptId: string) => void;
  runScript: (
    params: RunWorkspaceScriptParams,
  ) => Promise<WorkspaceScriptStartResult | null>;
  stopScriptSession: (terminalId: string) => Promise<void>;
  openConfigureDialog: (params: {
    workspaceId: string;
    workspaceName: string;
    worktreePath: string | null;
  }) => void;
  closeConfigureDialog: () => void;
  saveLocalScripts: (
    workspaceId: string,
    worktreePath: string | null,
    scripts: WorkspaceScriptDefinition[],
  ) => Promise<boolean>;
  requestRepoScriptTrust: (
    request: RepoScriptTrustRequest,
  ) => Promise<RepoScriptTrustDecision>;
  respondRepoScriptTrust: (decision: RepoScriptTrustDecision) => void;
  reset: () => void;
}

const DECLINED_TRUST: RepoScriptTrustDecision = {
  run: false,
  rememberTrust: false,
};

// Updates `trustedRepoScripts` across all cached snapshots belonging to `workspaceId`.
function markWorkspaceTrustedInSnapshots(
  snapshotsByRoot: Record<string, WorkspaceScriptsSnapshot>,
  workspaceId: string,
  trusted: boolean,
): Record<string, WorkspaceScriptsSnapshot> {
  const next: Record<string, WorkspaceScriptsSnapshot> = {};
  for (const [key, snapshot] of Object.entries(snapshotsByRoot)) {
    next[key] =
      snapshot.workspaceId === workspaceId
        ? { ...snapshot, trustedRepoScripts: trusted }
        : snapshot;
  }
  return next;
}

// Runs a workspace script, prompting first-run repo trust when needed, and adopts its PTY tab.
async function executeRunWorkspaceScript(
  get: () => WorkspaceScriptsStoreState,
  set: (
    partial:
      | Partial<WorkspaceScriptsStoreState>
      | ((
          state: WorkspaceScriptsStoreState,
        ) => Partial<WorkspaceScriptsStoreState>),
  ) => void,
  params: RunWorkspaceScriptParams,
): Promise<WorkspaceScriptStartResult | null> {
  const { workspaceId, workspaceName, worktreePath, executionRoot, script } =
    params;
  const rootKey = executionRoot.rootKey;
  const snapshot = get().snapshotsByRoot[rootKey] ?? null;
  if (script.source === "repo" && !snapshot?.trustedRepoScripts) {
    const decision = await get().requestRepoScriptTrust({
      workspaceId,
      workspaceName,
      scriptName: script.name,
      command: script.command,
    });
    if (!decision.run) return null;
    if (decision.rememberTrust) {
      try {
        await setWorkspaceTrustedRepoScripts({ workspaceId, trusted: true });
        set((state) => ({
          snapshotsByRoot: markWorkspaceTrustedInSnapshots(
            state.snapshotsByRoot,
            workspaceId,
            true,
          ),
        }));
        void appQueryClient.invalidateQueries({
          queryKey: WORKSPACES_QUERY_KEY,
        });
      } catch (error) {
        appToast.error(
          extractErrorMessage(error) ?? i18n.t("workspaceScripts.startFailed"),
        );
        return null;
      }
    }
  }

  try {
    const result = await startWorkspaceScript({
      workspaceId,
      worktreePath,
      scriptId: script.id,
      cols: 120,
      rows: 32,
    });
    set((state) => ({
      selectedScriptIdByRoot: {
        ...state.selectedScriptIdByRoot,
        [rootKey]: script.id,
      },
    }));
    useWorkbenchSyncStore.getState().requestAdoptTerminalSession({
      root: executionRoot,
      session: result.terminal,
      openDrawer: true,
    });
    return result;
  } catch (error) {
    appToast.error(
      extractErrorMessage(error) ?? i18n.t("workspaceScripts.startFailed"),
    );
    return null;
  }
}

// Persists local SQLite workspace script overrides, refreshes cache, and closes the configure dialog.
async function executeSaveLocalScripts(
  get: () => WorkspaceScriptsStoreState,
  set: (partial: Partial<WorkspaceScriptsStoreState>) => void,
  workspaceId: string,
  worktreePath: string | null,
  scripts: WorkspaceScriptDefinition[],
): Promise<boolean> {
  set({ savingLocal: true });
  try {
    await saveWorkspaceLocalScripts({ workspaceId, scripts });
    await appQueryClient.invalidateQueries({ queryKey: WORKSPACES_QUERY_KEY });
    await get().loadScripts(workspaceId, worktreePath);
    set({ savingLocal: false, configureOpen: false });
    appToast.success(i18n.t("workspaceScripts.saveSuccess"));
    return true;
  } catch (error) {
    set({ savingLocal: false });
    appToast.error(
      extractErrorMessage(error) ?? i18n.t("workspaceScripts.saveFailed"),
    );
    return false;
  }
}

export const useWorkspaceScriptsStore = create<WorkspaceScriptsStoreState>(
  (set, get) => ({
    snapshotsByRoot: {},
    loadingByRoot: {},
    selectedScriptIdByRoot: {},
    configureOpen: false,
    configureWorkspaceId: null,
    configureWorkspaceName: null,
    configureWorktreePath: null,
    savingLocal: false,
    pendingTrust: null,
    trustQueue: [],

    loadScripts: async (workspaceId, worktreePath) => {
      const rootKey = buildExecutionRootKey(workspaceId, worktreePath);
      set((state) => ({
        loadingByRoot: { ...state.loadingByRoot, [rootKey]: true },
      }));
      try {
        const snapshot = await listWorkspaceScripts({
          workspaceId,
          worktreePath,
        });
        set((state) => ({
          snapshotsByRoot: { ...state.snapshotsByRoot, [rootKey]: snapshot },
          loadingByRoot: { ...state.loadingByRoot, [rootKey]: false },
        }));
        return snapshot;
      } catch {
        set((state) => ({
          loadingByRoot: { ...state.loadingByRoot, [rootKey]: false },
        }));
        return null;
      }
    },

    selectScript: (rootKey, scriptId) => {
      set((state) => ({
        selectedScriptIdByRoot: {
          ...state.selectedScriptIdByRoot,
          [rootKey]: scriptId,
        },
      }));
    },

    runScript: (params) => executeRunWorkspaceScript(get, set, params),

    stopScriptSession: async (terminalId) => {
      try {
        await stopTerminal(terminalId);
      } catch (error) {
        appToast.error(
          extractErrorMessage(error) ?? i18n.t("workspaceScripts.stopFailed"),
        );
      }
    },

    openConfigureDialog: ({ workspaceId, workspaceName, worktreePath }) => {
      set({
        configureOpen: true,
        configureWorkspaceId: workspaceId,
        configureWorkspaceName: workspaceName,
        configureWorktreePath: worktreePath,
      });
      void get().loadScripts(workspaceId, worktreePath);
    },

    closeConfigureDialog: () => {
      set({
        configureOpen: false,
        configureWorkspaceId: null,
        configureWorkspaceName: null,
        configureWorktreePath: null,
      });
    },

    saveLocalScripts: (workspaceId, worktreePath, scripts) =>
      executeSaveLocalScripts(get, set, workspaceId, worktreePath, scripts),

    requestRepoScriptTrust: (request) =>
      new Promise<RepoScriptTrustDecision>((resolve) => {
        set((state) => {
          const nextQueue = [...state.trustQueue, { ...request, resolve }];
          return { trustQueue: nextQueue, pendingTrust: nextQueue[0] ?? null };
        });
      }),

    respondRepoScriptTrust: (decision) => {
      const [current, ...rest] = get().trustQueue;
      if (!current) return;
      set({ trustQueue: rest, pendingTrust: rest[0] ?? null });
      current.resolve(decision);
    },

    reset: () => {
      const items = get().trustQueue;
      set({
        snapshotsByRoot: {},
        loadingByRoot: {},
        selectedScriptIdByRoot: {},
        configureOpen: false,
        configureWorkspaceId: null,
        configureWorkspaceName: null,
        configureWorktreePath: null,
        savingLocal: false,
        pendingTrust: null,
        trustQueue: [],
      });
      for (const item of items) {
        item.resolve(DECLINED_TRUST);
      }
    },
  }),
);

// Requests first-run confirmation before executing a repository-defined script or archiveCommand.
export function requestRepoScriptTrustConfirmation(
  request: RepoScriptTrustRequest,
): Promise<RepoScriptTrustDecision> {
  return useWorkspaceScriptsStore.getState().requestRepoScriptTrust(request);
}
