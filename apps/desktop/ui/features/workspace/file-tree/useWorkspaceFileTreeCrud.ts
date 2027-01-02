/**
 * Orchestrates inline file/folder creation, inline rename, and OS trash confirmation
 * for `WorkspaceFilesPane`, keeping preview tabs, layout tabs, expanded folders, and focus in sync.
 */
import type { WorkspaceDirectoryEntry } from "@pamu/contracts";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import type { StoreApi, UseBoundStore } from "zustand";
import {
  createWorkspaceDirectory,
  createWorkspaceFile,
  deleteWorkspaceEntryPermanently,
  renameWorkspaceEntry,
  trashWorkspaceEntry,
} from "@/agent/client";
import { hasCommandFailureCode } from "@/agent/errors";
import {
  useWorkspaceFilePreviewStore,
  type WorkspaceFilePreviewStoreState,
} from "@/features/workspace/file-preview";
import {
  isTabDirty,
  matchesRelativePathOrDescendant,
} from "@/features/workspace/file-preview/quickEditHelpers";
import { extractErrorMessage } from "@/i18n";
import {
  type ExecutionRootContext,
  type ExecutionRootTarget,
  extractPathBasename,
  getAncestorDirs,
  getParentRelativeDir,
  normalizeRelativePath,
} from "@/lib/executionRoot";
import { appToast, useLayoutStore } from "@/state";
import {
  flattenVisibleTreeRows,
  type InlineTreeEditSession,
  resolveCreateTargetDir,
  resolveNextFocusPathAfterTrash,
  validateInlineEntryName,
} from "./fileTreeModel";
import type { UseWorkspaceFileTreeResult } from "./useWorkspaceFileTree";

export type WorkspaceFileDeleteMode = "trash" | "permanent";

export type TrashConfirmationOutcome =
  | { kind: "deleted"; mode: WorkspaceFileDeleteMode }
  | { kind: "require_permanent_confirmation" }
  | { kind: "error"; error: unknown };

export interface UseWorkspaceFileTreeCrudResult {
  editSession: InlineTreeEditSession | null;
  inlineError: string | null;
  submitting: boolean;
  pendingTrashTarget: WorkspaceDirectoryEntry | null;
  pendingTrashMode: WorkspaceFileDeleteMode;
  pendingTrashDirtyCount: number;
  trashing: boolean;
  clearInlineError: () => void;
  startCreate: (kind: "file" | "directory", explicitParentDir?: string) => void;
  startRename: (entry: WorkspaceDirectoryEntry) => void;
  cancelInlineEdit: () => void;
  submitInlineEdit: (rawValue: string) => Promise<void>;
  requestTrash: (entry: WorkspaceDirectoryEntry) => void;
  cancelTrash: () => void;
  confirmTrash: () => Promise<void>;
}

// Rewrites expanded directory keys when a folder is renamed so open subtrees stay expanded.
function remapExpandedDirs(
  expandedDirs: ReadonlySet<string>,
  fromPath: string,
  toPath: string,
): Set<string> {
  const next = new Set<string>();
  for (const dir of expandedDirs) {
    if (dir === fromPath) next.add(toPath);
    else if (dir.startsWith(`${fromPath}/`))
      next.add(`${toPath}${dir.slice(fromPath.length)}`);
    else next.add(dir);
  }
  return next;
}

// Executes a file/folder creation IPC call, refreshes loaded ancestors, and reveals the new entry.
async function executeCreateMutation(params: {
  executionRoot: ExecutionRootContext;
  kind: "file" | "directory";
  fullPath: string;
  tree: UseWorkspaceFileTreeResult;
}): Promise<void> {
  const { executionRoot, kind, fullPath, tree } = params;
  const result =
    kind === "directory"
      ? await createWorkspaceDirectory({
          workspaceId: executionRoot.workspaceId,
          relativePath: fullPath,
          worktreePath: executionRoot.worktreePath,
        })
      : await createWorkspaceFile({
          workspaceId: executionRoot.workspaceId,
          relativePath: fullPath,
          worktreePath: executionRoot.worktreePath,
        });
  const loadedAncestors = getAncestorDirs(result.relativePath).filter((dir) =>
    tree.state.loadedDirs.has(dir),
  );
  if (loadedAncestors.length > 0) {
    await tree.refreshDirectories(loadedAncestors, true);
  }
  await tree.revealMatch({
    relativePath: result.relativePath,
    label: extractPathBasename(result.relativePath),
    kind: result.kind,
  });
}

// Executes a rename IPC call, retargets open preview/layout tabs, and refreshes the parent folder.
async function executeRenameMutation(params: {
  executionRoot: ExecutionRootContext;
  session: Extract<InlineTreeEditSession, { mode: "rename" }>;
  fullPath: string;
  tree: UseWorkspaceFileTreeResult;
  previewStore: UseBoundStore<StoreApi<WorkspaceFilePreviewStoreState>>;
}): Promise<void> {
  const { executionRoot, session, fullPath, tree, previewStore } = params;
  const result = await renameWorkspaceEntry({
    workspaceId: executionRoot.workspaceId,
    fromRelativePath: session.targetPath,
    toRelativePath: fullPath,
    worktreePath: executionRoot.worktreePath,
  });
  previewStore
    .getState()
    .retargetPaths(
      executionRoot.rootKey,
      session.targetPath,
      result.relativePath,
    );
  if (previewStore === useWorkspaceFilePreviewStore) {
    useLayoutStore
      .getState()
      .retargetFileTabs(
        executionRoot.rootKey,
        session.targetPath,
        result.relativePath,
      );
  }
  if (session.kind === "directory") {
    tree.setExpandedDirs(
      remapExpandedDirs(
        tree.state.expandedDirs,
        session.targetPath,
        result.relativePath,
      ),
    );
  }
  await tree.refreshDirectories([result.parentDir], true);
  tree.selectPath(result.relativePath);
}

// Executes an OS trash or confirmed permanent delete IPC call, closes affected preview/layout tabs,
// refreshes the parent folder, or signals permanent-delete escalation strictly on `trash_unavailable`.
export async function executeWorkspaceEntryDeleteAction(params: {
  executionRoot: ExecutionRootTarget;
  target: WorkspaceDirectoryEntry;
  mode: WorkspaceFileDeleteMode;
  nextFocusPath: string | null;
  tree: Pick<UseWorkspaceFileTreeResult, "refreshDirectories" | "selectPath">;
  previewStore: UseBoundStore<StoreApi<WorkspaceFilePreviewStoreState>>;
}): Promise<TrashConfirmationOutcome> {
  const { executionRoot, target, mode, nextFocusPath, tree, previewStore } =
    params;
  try {
    const result =
      mode === "permanent"
        ? await deleteWorkspaceEntryPermanently({
            workspaceId: executionRoot.workspaceId,
            relativePath: target.relativePath,
            worktreePath: executionRoot.worktreePath,
          })
        : await trashWorkspaceEntry({
            workspaceId: executionRoot.workspaceId,
            relativePath: target.relativePath,
            worktreePath: executionRoot.worktreePath,
          });
    previewStore
      .getState()
      .closeTabsForPath(executionRoot.rootKey, result.relativePath);
    if (previewStore === useWorkspaceFilePreviewStore) {
      useLayoutStore
        .getState()
        .closeFileTabsForPath(executionRoot.rootKey, result.relativePath);
    }
    await tree.refreshDirectories([result.parentDir], true);
    if (nextFocusPath) tree.selectPath(nextFocusPath);
    return { kind: "deleted", mode };
  } catch (error) {
    if (mode === "trash" && hasCommandFailureCode(error, "trash_unavailable")) {
      return { kind: "require_permanent_confirmation" };
    }
    return { kind: "error", error };
  }
}

// Counts dirty open preview tabs matching `target` or its descendants in `rootKey`.
function countDirtyTabsForTarget(
  byRoot: WorkspaceFilePreviewStoreState["byRoot"],
  rootKey: string | undefined,
  target: WorkspaceDirectoryEntry | null,
): number {
  if (!rootKey || !target) return 0;
  const root = byRoot[rootKey];
  if (!root) return 0;
  const clean = normalizeRelativePath(target.relativePath);
  return root.tabs.filter(
    (tab) =>
      matchesRelativePathOrDescendant(tab.relativePath, clean) &&
      isTabDirty(tab),
  ).length;
}

interface TreeCrudParams {
  executionRoot: ExecutionRootContext | null;
  tree: UseWorkspaceFileTreeResult;
  previewStore: UseBoundStore<StoreApi<WorkspaceFilePreviewStoreState>>;
  onRestoreTreeFocus?: () => void;
}

// Expands `parentDir` before inline creation, loading unloaded folders via `toggleDirectory`.
function expandParentForCreate(
  tree: UseWorkspaceFileTreeResult,
  parentDir: string,
): void {
  if (!parentDir || tree.state.expandedDirs.has(parentDir)) return;
  if (parentDir in tree.state.childrenByDir) {
    tree.setExpandedDirs(new Set([...tree.state.expandedDirs, parentDir]));
  } else {
    void tree.toggleDirectory(parentDir);
  }
}

// Manages inline create and rename sessions for the workspace file tree.
function useInlineTreeEdit({
  executionRoot,
  tree,
  previewStore,
  onRestoreTreeFocus,
}: TreeCrudParams) {
  const { t } = useTranslation();
  const [editSession, setEditSession] = useState<InlineTreeEditSession | null>(
    null,
  );
  const [inlineError, setInlineError] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const rootKey = executionRoot?.rootKey ?? null;
  const prevRootKeyRef = useRef<string | null>(rootKey);

  useEffect(() => {
    if (prevRootKeyRef.current === rootKey) return;
    prevRootKeyRef.current = rootKey;
    setEditSession(null);
    setInlineError(null);
  }, [rootKey]);

  const clearInlineError = useCallback(() => setInlineError(null), []);
  const cancelInlineEdit = useCallback(() => {
    setEditSession(null);
    setInlineError(null);
    onRestoreTreeFocus?.();
  }, [onRestoreTreeFocus]);

  const startCreate = useCallback(
    (kind: "file" | "directory", explicitParentDir?: string) => {
      if (!executionRoot) return;
      const parentDir =
        explicitParentDir !== undefined
          ? normalizeRelativePath(explicitParentDir)
          : resolveCreateTargetDir(
              tree.state.selectedPath,
              tree.state.childrenByDir,
            );
      expandParentForCreate(tree, parentDir);
      setInlineError(null);
      setEditSession({ mode: "create", kind, parentDir });
    },
    [executionRoot, tree],
  );

  const startRename = useCallback(
    (entry: WorkspaceDirectoryEntry) => {
      if (!executionRoot) return;
      const targetPath = normalizeRelativePath(entry.relativePath);
      setInlineError(null);
      setEditSession({
        mode: "rename",
        kind: entry.kind,
        targetPath,
        parentDir: getParentRelativeDir(targetPath),
        initialName: entry.name,
      });
    },
    [executionRoot],
  );

  const submitInlineEdit = useCallback(
    async (rawValue: string) => {
      if (!executionRoot || !editSession || submitting) return;
      const v = validateInlineEntryName(rawValue, editSession.mode);
      if (!v.ok) return setInlineError(t(v.errorKey));
      if (
        editSession.mode === "rename" &&
        v.normalized === editSession.initialName
      ) {
        return cancelInlineEdit();
      }
      const fullPath = editSession.parentDir
        ? `${editSession.parentDir}/${v.normalized}`
        : v.normalized;
      setSubmitting(true);
      setInlineError(null);
      try {
        if (editSession.mode === "create") {
          await executeCreateMutation({
            executionRoot,
            kind: editSession.kind,
            fullPath,
            tree,
          });
          setEditSession(null);
        } else {
          await executeRenameMutation({
            executionRoot,
            session: editSession,
            fullPath,
            tree,
            previewStore,
          });
          setEditSession(null);
          onRestoreTreeFocus?.();
        }
      } catch (error) {
        setInlineError(extractErrorMessage(error) ?? String(error));
      } finally {
        setSubmitting(false);
      }
    },
    [
      cancelInlineEdit,
      editSession,
      executionRoot,
      onRestoreTreeFocus,
      previewStore,
      submitting,
      t,
      tree,
    ],
  );

  return {
    editSession,
    inlineError,
    submitting,
    clearInlineError,
    startCreate,
    startRename,
    cancelInlineEdit,
    submitInlineEdit,
  };
}

// Manages OS trash confirmation state, `trash_unavailable` permanent-delete escalation,
// dirty-tab counts, and post-delete focus restoration.
function useTrashTreeEntry({
  executionRoot,
  tree,
  previewStore,
  onRestoreTreeFocus,
}: TreeCrudParams) {
  const { t } = useTranslation();
  const [pendingTrashTarget, setPendingTrashTarget] =
    useState<WorkspaceDirectoryEntry | null>(null);
  const [pendingTrashMode, setPendingTrashMode] =
    useState<WorkspaceFileDeleteMode>("trash");
  const [trashing, setTrashing] = useState(false);
  const byRoot = previewStore((state) => state.byRoot);
  const rootKey = executionRoot?.rootKey ?? null;
  const prevRootKeyRef = useRef<string | null>(rootKey);

  useEffect(() => {
    if (prevRootKeyRef.current === rootKey) return;
    prevRootKeyRef.current = rootKey;
    setPendingTrashTarget(null);
    setPendingTrashMode("trash");
  }, [rootKey]);

  const pendingTrashDirtyCount = useMemo(
    () =>
      countDirtyTabsForTarget(
        byRoot,
        executionRoot?.rootKey,
        pendingTrashTarget,
      ),
    [byRoot, executionRoot?.rootKey, pendingTrashTarget],
  );

  const requestTrash = useCallback((entry: WorkspaceDirectoryEntry) => {
    setPendingTrashMode("trash");
    setPendingTrashTarget(entry);
  }, []);

  const cancelTrash = useCallback(() => {
    if (!trashing) {
      setPendingTrashTarget(null);
      setPendingTrashMode("trash");
      onRestoreTreeFocus?.();
    }
  }, [onRestoreTreeFocus, trashing]);

  const confirmTrash = useCallback(async () => {
    if (!executionRoot || !pendingTrashTarget || trashing) return;
    const target = pendingTrashTarget;
    const mode = pendingTrashMode;
    const nextFocusPath = resolveNextFocusPathAfterTrash(
      flattenVisibleTreeRows(tree.nodes),
      target.relativePath,
    );
    setTrashing(true);
    try {
      const outcome = await executeWorkspaceEntryDeleteAction({
        executionRoot,
        target,
        mode,
        nextFocusPath,
        tree,
        previewStore,
      });
      if (outcome.kind === "require_permanent_confirmation") {
        setPendingTrashMode("permanent");
        return;
      }
      if (outcome.kind === "error") {
        appToast.error(
          extractErrorMessage(outcome.error) ?? String(outcome.error),
        );
        return;
      }
      setPendingTrashTarget(null);
      setPendingTrashMode("trash");
      onRestoreTreeFocus?.();
      appToast.info(
        t(
          outcome.mode === "permanent"
            ? "files.deletedPermanentlyNotice"
            : "files.trashedNotice",
          { name: target.name },
        ),
      );
    } finally {
      setTrashing(false);
    }
  }, [
    executionRoot,
    onRestoreTreeFocus,
    pendingTrashMode,
    pendingTrashTarget,
    previewStore,
    t,
    trashing,
    tree,
  ]);

  return {
    pendingTrashTarget,
    pendingTrashMode,
    pendingTrashDirtyCount,
    trashing,
    requestTrash,
    cancelTrash,
    confirmTrash,
  };
}

// Connects inline create, rename, and OS trash actions to backend IPC, tree state, and open tabs.
export function useWorkspaceFileTreeCrud(
  params: TreeCrudParams,
): UseWorkspaceFileTreeCrudResult {
  const inlineEdit = useInlineTreeEdit(params);
  const trash = useTrashTreeEntry(params);
  return { ...inlineEdit, ...trash };
}
