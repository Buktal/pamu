/**
 * Execution-root file explorer mounted in the right side pane's `filesSlot`.
 * Combines path search, cross-file grep, virtualized lazy file tree, and folder-reveal sync;
 * clicking any file opens a top-level preview tab directly in `WorkspaceSidePane`.
 */
import type {
  WorkspaceDirectoryEntry,
  WorkspaceFileEntry,
} from "@pamu/contracts";
import { cn } from "cn";
import {
  FilePlus,
  FolderOpen,
  FolderPlus,
  RefreshCw,
  Search,
  X,
} from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import type { StoreApi, UseBoundStore } from "zustand";
import { Button } from "@/components/Button";
import { EmptyState } from "@/components/EmptyState";
import { openWorkspaceHtmlInBrowser } from "@/components/markdown";
import {
  AppTooltipContent,
  Tooltip,
  TooltipTrigger,
} from "@/components/Overlays";
import {
  getExecutionRootFilePreviewSlice,
  openWorkspaceFileTabInSidePane,
  useWorkspaceFilePreviewStore,
  type WorkspaceFilePreviewStoreState,
} from "@/features/workspace/file-preview";
import { useWorkspaceFileTree } from "@/features/workspace/file-tree/useWorkspaceFileTree";
import { useWorkspaceFileTreeCrud } from "@/features/workspace/file-tree/useWorkspaceFileTreeCrud";
import { WorkspaceFileSearchBar } from "@/features/workspace/file-tree/WorkspaceFileSearchBar";
import { WorkspaceFileTrashDialog } from "@/features/workspace/file-tree/WorkspaceFileTrashDialog";
import { WorkspaceFileTree } from "@/features/workspace/file-tree/WorkspaceFileTree";
import { WorkspaceGrepPanel } from "@/features/workspace/file-tree/WorkspaceGrepPanel";
import type {
  ExecutionRootContext,
  GitFileStatusKind,
} from "@/lib/executionRoot";
import { appToast, useDraftStore, useWorkbenchSyncStore } from "@/state";
import { useWorkspacePathActions } from "./useWorkspacePathActions";

export interface WorkspaceFilesPaneProps {
  executionRoot: ExecutionRootContext | null;
  previewStore?: UseBoundStore<StoreApi<WorkspaceFilePreviewStoreState>>;
  gitStatusByPath?: ReadonlyMap<string, GitFileStatusKind>;
}

// Renders the file search bar alongside new file/folder, grep-panel toggle, and refresh controls.
function FilesTreeHeader({
  executionRoot,
  grepOpen,
  isRefreshing,
  onRevealMatch,
  onNewFile,
  onNewFolder,
  onToggleGrep,
  onRefresh,
}: {
  executionRoot: ExecutionRootContext;
  grepOpen: boolean;
  isRefreshing: boolean;
  onRevealMatch: (entry: WorkspaceFileEntry) => Promise<void>;
  onNewFile: () => void;
  onNewFolder: () => void;
  onToggleGrep: () => void;
  onRefresh: () => void;
}) {
  const { t } = useTranslation();
  return (
    <div className="flex h-9 shrink-0 items-center gap-1 border-b border-border-subtle px-2.5">
      {grepOpen ? (
        <span className="min-w-0 flex-1 truncate px-1 text-sm font-medium text-foreground">
          {t("files.grepToggleLabel")}
        </span>
      ) : (
        <WorkspaceFileSearchBar
          key={executionRoot.rootKey}
          executionRoot={executionRoot}
          onRevealMatch={onRevealMatch}
        />
      )}
      {!grepOpen && (
        <>
          <Tooltip>
            <TooltipTrigger
              render={
                <Button
                  type="button"
                  variant="ghost"
                  size="icon-sm"
                  data-testid="workspace-files-new-file"
                  aria-label={t("files.newFile")}
                  onClick={onNewFile}
                  className="shrink-0 text-muted-foreground"
                />
              }
            >
              <FilePlus />
            </TooltipTrigger>
            <AppTooltipContent side="bottom">
              <span className="text-sm">{t("files.newFile")}</span>
            </AppTooltipContent>
          </Tooltip>
          <Tooltip>
            <TooltipTrigger
              render={
                <Button
                  type="button"
                  variant="ghost"
                  size="icon-sm"
                  data-testid="workspace-files-new-folder"
                  aria-label={t("files.newFolder")}
                  onClick={onNewFolder}
                  className="shrink-0 text-muted-foreground"
                />
              }
            >
              <FolderPlus />
            </TooltipTrigger>
            <AppTooltipContent side="bottom">
              <span className="text-sm">{t("files.newFolder")}</span>
            </AppTooltipContent>
          </Tooltip>
        </>
      )}
      <Tooltip>
        <TooltipTrigger
          render={
            <Button
              type="button"
              variant="ghost"
              size="icon-sm"
              data-testid="workspace-files-grep-toggle"
              aria-label={t("files.grepToggleLabel")}
              aria-pressed={grepOpen}
              onClick={onToggleGrep}
              className={cn(
                "shrink-0 text-muted-foreground",
                grepOpen && "bg-selected text-foreground",
              )}
            />
          }
        >
          {grepOpen ? <X /> : <Search />}
        </TooltipTrigger>
        <AppTooltipContent side="bottom">
          <span className="text-sm">{t("files.grepToggleLabel")}</span>
        </AppTooltipContent>
      </Tooltip>
      {!grepOpen && (
        <Tooltip>
          <TooltipTrigger
            render={
              <Button
                type="button"
                variant="ghost"
                size="icon-sm"
                data-testid="workspace-files-refresh"
                aria-label={t("files.refresh")}
                disabled={isRefreshing}
                onClick={onRefresh}
                className="shrink-0 text-muted-foreground"
              />
            }
          >
            <RefreshCw className={cn(isRefreshing && "animate-spin")} />
          </TooltipTrigger>
          <AppTooltipContent side="bottom">
            <span className="text-sm">{t("files.refresh")}</span>
          </AppTooltipContent>
        </Tooltip>
      )}
    </div>
  );
}

// Mounts the execution-root file explorer opening selected files as top-level side-pane tabs.
export function WorkspaceFilesPane({
  executionRoot,
  previewStore = useWorkspaceFilePreviewStore,
  gitStatusByPath,
}: WorkspaceFilesPaneProps) {
  const { t } = useTranslation();
  const [grepOpen, setGrepOpen] = useState(false);
  const treeContainerRef = useRef<HTMLDivElement | null>(null);

  const byRoot = previewStore((state) => state.byRoot);
  const openFileTab = previewStore((state) => state.openFileTab);

  const pathActions = useWorkspacePathActions({
    executionRoot,
    onNotice: appToast.info,
    onError: appToast.error,
  });

  const previewSlice = getExecutionRootFilePreviewSlice(
    byRoot,
    executionRoot?.rootKey ?? null,
  );

  // Opens or focuses a clicked file as both a top-level layout tab and a preview-store entry.
  const handleSelectFile = useCallback(
    (relativePath: string, lineNumber?: number, endLineNumber?: number) => {
      if (!executionRoot) return;
      if (previewStore === useWorkspaceFilePreviewStore) {
        openWorkspaceFileTabInSidePane(executionRoot, relativePath, {
          targetLine: lineNumber,
          targetEndLine: endLineNumber,
        });
        return;
      }
      void openFileTab({
        workspaceId: executionRoot.workspaceId,
        worktreePath: executionRoot.worktreePath,
        rootKey: executionRoot.rootKey,
        executionRootKey: executionRoot.executionRootKey,
        workspaceName: executionRoot.workspaceName,
        workspacePath: executionRoot.workspacePath,
        executionPath: executionRoot.executionPath,
        relativePath,
        targetLine: lineNumber,
        targetEndLine: endLineNumber,
      });
    },
    [executionRoot, openFileTab, previewStore],
  );

  const tree = useWorkspaceFileTree({
    executionRoot,
    previewStore,
    onSelectFile: handleSelectFile,
  });

  const handleRestoreTreeFocus = useCallback(() => {
    requestAnimationFrame(() => treeContainerRef.current?.focus());
  }, []);

  const crud = useWorkspaceFileTreeCrud({
    executionRoot,
    tree,
    previewStore,
    onRestoreTreeFocus: handleRestoreTreeFocus,
  });

  const pendingFolderReveal = useWorkbenchSyncStore(
    (state) => state.pendingFolderReveal,
  );

  // Consumes cross-domain file/folder reveal requests triggered from Changes, palette, links, and `@` chips.
  useEffect(() => {
    if (!executionRoot || !pendingFolderReveal) return;
    if (pendingFolderReveal.rootKey !== executionRoot.rootKey) return;
    useWorkbenchSyncStore
      .getState()
      .consumePendingFolderReveal(pendingFolderReveal.seq);
    if (!pendingFolderReveal.relativePath) return;
    const leafName =
      pendingFolderReveal.relativePath.split("/").pop() ??
      pendingFolderReveal.relativePath;
    void tree.revealMatch({
      relativePath: pendingFolderReveal.relativePath,
      label: leafName,
      kind: pendingFolderReveal.kind ?? "directory",
    });
  }, [executionRoot, pendingFolderReveal, tree.revealMatch]);

  const handleCopyRelativePath = useCallback(
    (entry: WorkspaceDirectoryEntry) =>
      pathActions.copyRelativePath(entry.relativePath),
    [pathActions],
  );

  const handleCopyAbsolutePath = useCallback(
    (entry: WorkspaceDirectoryEntry) =>
      pathActions.copyAbsolutePath(entry.relativePath),
    [pathActions],
  );

  const handleRevealInFileManager = useCallback(
    (entry: WorkspaceDirectoryEntry) =>
      pathActions.revealPathInFileManager(entry.relativePath),
    [pathActions],
  );

  const handleOpenExternal = useCallback(
    (entry: WorkspaceDirectoryEntry) =>
      pathActions.openPathExternal(entry.relativePath),
    [pathActions],
  );

  const handleInsertMention = useCallback(
    (entry: WorkspaceDirectoryEntry) => {
      const inserted = useDraftStore.getState().enqueueComposerInsert({
        kind: "reference",
        reference: {
          relativePath: entry.relativePath,
          label: entry.name,
          kind: entry.kind,
        },
      });
      if (inserted) {
        appToast.info(
          t("files.insertedMentionNotice", { path: entry.relativePath }),
        );
      } else {
        appToast.info(t("files.noActiveComposerForMention"));
      }
    },
    [t],
  );

  if (!executionRoot) {
    return (
      <EmptyState
        compact
        data-testid="workspace-files-no-workspace"
        icon={<FolderOpen className="size-4" />}
        title={t("sidePane.noWorkspaceTitle")}
        description={t("sidePane.noWorkspaceDescription")}
        className="min-h-0 flex-1"
      />
    );
  }

  return (
    <div
      data-testid="workspace-files-pane"
      className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden"
    >
      <FilesTreeHeader
        executionRoot={executionRoot}
        grepOpen={grepOpen}
        isRefreshing={tree.isRefreshing}
        onRevealMatch={tree.revealMatch}
        onNewFile={() => crud.startCreate("file")}
        onNewFolder={() => crud.startCreate("directory")}
        onToggleGrep={() => setGrepOpen((open) => !open)}
        onRefresh={() => void tree.refreshAll()}
      />

      {grepOpen ? (
        <WorkspaceGrepPanel
          executionRoot={executionRoot}
          onSelectFile={handleSelectFile}
          onOpenLineExternal={(relativePath, line) =>
            pathActions.openPathExternal(relativePath, line)
          }
        />
      ) : (
        <WorkspaceFileTree
          workspaceName={executionRoot.workspaceName}
          nodes={tree.nodes}
          expandedDirs={tree.state.expandedDirs}
          selectedPath={tree.state.selectedPath ?? previewSlice.activeTabPath}
          highlightedPath={tree.state.highlightedPath}
          revealTarget={tree.revealTarget}
          rootLoading={tree.rootLoading}
          rootError={tree.rootError}
          rootTruncated={tree.rootTruncated}
          gitStatusByPath={gitStatusByPath}
          treeContainerRef={treeContainerRef}
          editSession={crud.editSession}
          inlineError={crud.inlineError}
          inlineSubmitting={crud.submitting}
          onClearInlineError={crud.clearInlineError}
          onSubmitInlineEdit={crud.submitInlineEdit}
          onCancelInlineEdit={crud.cancelInlineEdit}
          onStartCreate={crud.startCreate}
          onStartRename={crud.startRename}
          onRequestTrash={crud.requestTrash}
          onToggleDirectory={tree.toggleDirectory}
          onSelectFile={handleSelectFile}
          onSelectPath={tree.selectPath}
          onCopyRelativePath={handleCopyRelativePath}
          onCopyAbsolutePath={handleCopyAbsolutePath}
          onRevealInFileManager={handleRevealInFileManager}
          onOpenExternal={handleOpenExternal}
          onPreviewHtml={(entry) =>
            openWorkspaceHtmlInBrowser({
              workspaceId: executionRoot.workspaceId,
              relativePath: entry.relativePath,
              worktreePath: executionRoot.worktreePath,
              title: entry.name,
            })
          }
          onInsertMention={handleInsertMention}
          onRetryRoot={() => void tree.refreshAll()}
        />
      )}
      <WorkspaceFileTrashDialog
        target={crud.pendingTrashTarget}
        mode={crud.pendingTrashMode}
        dirtyTabCount={crud.pendingTrashDirtyCount}
        busy={crud.trashing}
        onConfirm={crud.confirmTrash}
        onCancel={crud.cancelTrash}
      />
    </div>
  );
}
