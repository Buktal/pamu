/**
 * Complete Files workbench view mounted in the right sibling sheet's `filesSlot`.
 * Combines execution-root path search, virtualized collapsible lazy file tree,
 * expanded-directory watching, and persistent per-execution-root multi-tab preview & read-only preview.
 */

import type {
  WorkspaceDirectoryEntry,
  WorkspaceFileEntry,
} from "@pamu/contracts";
import { cn } from "cn";
import { FolderOpen, RefreshCw, Search, X } from "lucide-react";
import { type ReactNode, useCallback, useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import type { StoreApi, UseBoundStore } from "zustand";
import { Button } from "@/components/Button";
import { EmptyState } from "@/components/EmptyState";
import { openWorkspaceHtmlInBrowser } from "@/components/markdown/links/workspaceLinkOpener";
import {
  AppTooltipContent,
  Tooltip,
  TooltipTrigger,
} from "@/components/Overlays";
import {
  ResizableHandle,
  ResizablePanel,
  ResizablePanelGroup,
} from "@/components/ui/resizable";
import {
  getExecutionRootFilePreviewSlice,
  useWorkspaceFilePreviewStore,
  type WorkspaceFilePreviewStoreState,
} from "@/features/workspace/file-preview/filePreviewStore";
import { WorkspaceFilePreviewPane } from "@/features/workspace/file-preview/WorkspaceFilePreviewPane";
import { useWorkspaceFileTree } from "@/features/workspace/file-tree/useWorkspaceFileTree";
import { WorkspaceFileSearchBar } from "@/features/workspace/file-tree/WorkspaceFileSearchBar";
import { WorkspaceFileTree } from "@/features/workspace/file-tree/WorkspaceFileTree";
import { WorkspaceGrepPanel } from "@/features/workspace/file-tree/WorkspaceGrepPanel";
import type {
  ExecutionRootContext,
  GitFileStatusKind,
} from "@/lib/executionRoot";
import { appToast, useDraftStore, useWorkbenchSyncStore } from "@/state";
import { useWideSplitPane } from "./useWideSplitPane";
import { useWorkspacePathActions } from "./useWorkspacePathActions";

export interface WorkspaceFilesPaneProps {
  executionRoot: ExecutionRootContext | null;
  previewStore?: UseBoundStore<StoreApi<WorkspaceFilePreviewStoreState>>;
  gitStatusByPath?: ReadonlyMap<string, GitFileStatusKind>;
}

// Renders the file search bar alongside grep-panel toggle and manual refresh controls.
function FilesTreeHeader({
  executionRoot,
  grepOpen,
  isRefreshing,
  onRevealMatch,
  onToggleGrep,
  onRefresh,
}: {
  executionRoot: ExecutionRootContext;
  grepOpen: boolean;
  isRefreshing: boolean;
  onRevealMatch: (entry: WorkspaceFileEntry) => Promise<void>;
  onToggleGrep: () => void;
  onRefresh: () => void;
}) {
  const { t } = useTranslation();
  return (
    <div className="flex h-9 shrink-0 items-center gap-1.5 border-b border-border-subtle px-2.5">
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

// Renders collapsed preview, horizontal split, vertical stack, or tree-only layout.
function FilesSplitLayout({
  fileTreeCollapsed,
  isWideLayout,
  hasOpenTabs,
  treeSection,
  previewSection,
}: {
  fileTreeCollapsed: boolean;
  isWideLayout: boolean;
  hasOpenTabs: boolean;
  treeSection: ReactNode;
  previewSection: ReactNode;
}) {
  if (fileTreeCollapsed) return previewSection;
  if (isWideLayout) {
    return (
      <ResizablePanelGroup
        key="files-horizontal"
        orientation="horizontal"
        className="min-h-0 min-w-0 flex-1"
      >
        <ResizablePanel
          id="files-tree"
          defaultSize="38%"
          minSize={180}
          maxSize="60%"
          className="flex min-h-0 min-w-0"
        >
          {treeSection}
        </ResizablePanel>
        <ResizableHandle className="w-px bg-border-subtle hover:bg-border-hover focus-visible:ring-1 focus-visible:ring-ring" />
        <ResizablePanel
          id="files-preview"
          defaultSize="62%"
          minSize={240}
          className="flex min-h-0 min-w-0"
        >
          {previewSection}
        </ResizablePanel>
      </ResizablePanelGroup>
    );
  }
  if (hasOpenTabs) {
    return (
      <ResizablePanelGroup
        key="files-vertical"
        orientation="vertical"
        className="min-h-0 min-w-0 flex-1"
      >
        <ResizablePanel
          id="files-tree-stack"
          defaultSize="42%"
          minSize={120}
          className="flex min-h-0 min-w-0"
        >
          {treeSection}
        </ResizablePanel>
        <ResizableHandle className="h-px bg-border-subtle hover:bg-border-hover focus-visible:ring-1 focus-visible:ring-ring" />
        <ResizablePanel
          id="files-preview-stack"
          defaultSize="58%"
          minSize={160}
          className="flex min-h-0 min-w-0"
        >
          {previewSection}
        </ResizablePanel>
      </ResizablePanelGroup>
    );
  }
  return treeSection;
}

// Mounts the execution-root file explorer + multi-tab preview split inside the right sibling sheet.
export function WorkspaceFilesPane({
  executionRoot,
  previewStore = useWorkspaceFilePreviewStore,
  gitStatusByPath,
}: WorkspaceFilesPaneProps) {
  const { t } = useTranslation();
  const [grepOpen, setGrepOpen] = useState(false);

  const fileTreeCollapsed = previewStore((state) => state.fileTreeCollapsed);
  const byRoot = previewStore((state) => state.byRoot);
  const openFileTab = previewStore((state) => state.openFileTab);

  const { containerRef, isWideLayout } = useWideSplitPane();
  const pathActions = useWorkspacePathActions({
    executionRoot,
    onNotice: appToast.info,
    onError: appToast.error,
  });

  const previewSlice = getExecutionRootFilePreviewSlice(
    byRoot,
    executionRoot?.rootKey ?? null,
  );
  const hasOpenTabs = previewSlice.tabs.length > 0;

  // Opens or focuses a clicked file (optionally targeting a source line range) inside the persistent multi-file tab store.
  const handleSelectFile = useCallback(
    (relativePath: string, lineNumber?: number, endLineNumber?: number) => {
      if (!executionRoot) return;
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
    [executionRoot, openFileTab],
  );

  const tree = useWorkspaceFileTree({
    executionRoot,
    previewStore,
    onSelectFile: handleSelectFile,
  });

  const pendingFileOpen = useWorkbenchSyncStore(
    (state) => state.pendingFileOpen,
  );
  const pendingFolderReveal = useWorkbenchSyncStore(
    (state) => state.pendingFolderReveal,
  );

  // Consumes cross-domain file open requests (such as clicked message/terminal path links) for this execution root.
  useEffect(() => {
    if (!executionRoot || !pendingFileOpen) return;
    if (pendingFileOpen.rootKey !== executionRoot.rootKey) return;
    useWorkbenchSyncStore
      .getState()
      .consumePendingFileOpen(pendingFileOpen.seq);
    handleSelectFile(
      pendingFileOpen.relativePath,
      pendingFileOpen.line,
      pendingFileOpen.endLine,
    );
  }, [executionRoot, handleSelectFile, pendingFileOpen]);

  // Consumes cross-domain file/folder reveal requests triggered from Changes, palette, links, and `@` chips.
  useEffect(() => {
    if (!executionRoot || !pendingFolderReveal) return;
    if (pendingFolderReveal.rootKey !== executionRoot.rootKey) return;
    useWorkbenchSyncStore
      .getState()
      .consumePendingFolderReveal(pendingFolderReveal.seq);
    if (previewStore.getState().fileTreeCollapsed) {
      previewStore.getState().setFileTreeCollapsed(false);
    }
    if (!pendingFolderReveal.relativePath) return;
    const leafName =
      pendingFolderReveal.relativePath.split("/").pop() ??
      pendingFolderReveal.relativePath;
    void tree.revealMatch({
      relativePath: pendingFolderReveal.relativePath,
      label: leafName,
      kind: pendingFolderReveal.kind ?? "directory",
    });
  }, [executionRoot, pendingFolderReveal, previewStore, tree.revealMatch]);

  // Copies a POSIX relative path from the tree context menu.
  const handleCopyRelativePath = useCallback(
    (entry: WorkspaceDirectoryEntry) =>
      pathActions.copyRelativePath(entry.relativePath),
    [pathActions],
  );

  // Copies the execution-root entry's native absolute path from the tree context menu.
  const handleCopyAbsolutePath = useCallback(
    (entry: WorkspaceDirectoryEntry) =>
      pathActions.copyAbsolutePath(entry.relativePath),
    [pathActions],
  );

  // Reveals a file or folder in the OS file manager through the host boundary command.
  const handleRevealInFileManager = useCallback(
    (entry: WorkspaceDirectoryEntry) =>
      pathActions.revealPathInFileManager(entry.relativePath),
    [pathActions],
  );

  // Opens a file or folder with the OS default application through the host boundary command.
  const handleOpenExternal = useCallback(
    (entry: WorkspaceDirectoryEntry) =>
      pathActions.openPathExternal(entry.relativePath),
    [pathActions],
  );

  // Inserts a structured `@` workspace reference into whichever Lexical composer is active.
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

  const treeSection = (
    <div className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden">
      <FilesTreeHeader
        executionRoot={executionRoot}
        grepOpen={grepOpen}
        isRefreshing={tree.isRefreshing}
        onRevealMatch={tree.revealMatch}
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
          selectedPath={previewSlice.activeTabPath ?? tree.state.selectedPath}
          highlightedPath={tree.state.highlightedPath}
          revealTarget={tree.revealTarget}
          rootLoading={tree.rootLoading}
          rootError={tree.rootError}
          rootTruncated={tree.rootTruncated}
          gitStatusByPath={gitStatusByPath}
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
    </div>
  );

  const previewSection = (
    <WorkspaceFilePreviewPane
      executionRoot={executionRoot}
      previewStore={previewStore}
      onNotice={appToast.info}
      onError={appToast.error}
    />
  );

  return (
    <div
      ref={containerRef}
      data-testid="workspace-files-pane"
      data-tree-collapsed={fileTreeCollapsed ? "true" : "false"}
      className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden"
    >
      <FilesSplitLayout
        fileTreeCollapsed={fileTreeCollapsed}
        isWideLayout={isWideLayout}
        hasOpenTabs={hasOpenTabs}
        treeSection={treeSection}
        previewSection={previewSection}
      />
    </div>
  );
}
