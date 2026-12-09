/**
 * Virtualized lazy workspace file tree built on `react-aria-components` `<Tree>` + `<Virtualizer>`
 * (`ListLayout`), `material-icon-theme` icons, optional semantic Git status coloring, and shadcn
 * `<ContextMenu>` actions (copy relative/absolute path, reveal, external open, insert `@` mention).
 */

import type { WorkspaceDirectoryEntry } from "@pamu/contracts";
import {
  AlertCircle,
  AtSign,
  ChevronRight,
  Copy,
  ExternalLink,
  FolderOpen,
  Link2,
} from "lucide-react";
import { useCallback, useEffect, useMemo, useRef } from "react";
import {
  Collection,
  type Key,
  ListLayout,
  Button as RacButton,
  type Selection,
  Tree,
  TreeItem,
  TreeItemContent,
  Virtualizer,
} from "react-aria-components";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/Button";
import { EmptyState } from "@/components/EmptyState";
import { WorkspaceFileIcon } from "@/components/file-icon";
import { AppContextMenuContent } from "@/components/Overlays";
import { StatusAlert } from "@/components/StatusAlert";
import { StatusBadge } from "@/components/StatusBadge";
import {
  ContextMenu,
  ContextMenuItem,
  ContextMenuSeparator,
  ContextMenuTrigger,
} from "@/components/ui/context-menu";
import { Spinner } from "@/components/ui/spinner";
import { cn } from "@/lib/utils";
import {
  dispatchTreeRowClick,
  flattenVisibleNodeIds,
  type GitFileStatusKind,
  resolveTreeEntryColorClass,
  type WorkspaceFileTreeNode,
} from "./fileTreeModel";
import type { RevealTarget } from "./workspaceFileTreeController";

const TREE_ROW_HEIGHT = 28;
const INDENT_PX = 14;
const BASE_PADDING_PX = 8;

export interface WorkspaceFileTreeProps {
  workspaceName: string;
  nodes: WorkspaceFileTreeNode[];
  expandedDirs: ReadonlySet<string>;
  selectedPath: string | null;
  highlightedPath: string | null;
  revealTarget: RevealTarget | null;
  rootLoading: boolean;
  rootError: string | null;
  rootTruncated: boolean;
  gitStatusByPath?: ReadonlyMap<string, GitFileStatusKind>;
  dirtyPaths?: ReadonlySet<string>;
  onExpandedDirsChange: (next: Set<string>) => void;
  onToggleDirectory: (relativeDir: string) => void;
  onSelectFile: (relativePath: string) => void;
  onSelectPath: (relativePath: string) => void;
  onCopyRelativePath: (entry: WorkspaceDirectoryEntry) => void;
  onCopyAbsolutePath: (entry: WorkspaceDirectoryEntry) => void;
  onRevealInFileManager: (entry: WorkspaceDirectoryEntry) => void;
  onOpenExternal: (entry: WorkspaceDirectoryEntry) => void;
  onInsertMention: (entry: WorkspaceDirectoryEntry) => void;
  onRetryRoot: () => void;
}

// Maps optional Git status to a compact single-letter semantic indicator for tree rows.
function gitStatusBadgeLetter(status?: GitFileStatusKind): string | null {
  if (status === "modified") return "M";
  if (status === "added") return "A";
  if (status === "untracked") return "U";
  if (status === "deleted") return "D";
  if (status === "conflicted") return "!";
  return null;
}

// Virtualized ARIA tree rendering lazy-loaded workspace folders and files with context menus.
export function WorkspaceFileTree({
  workspaceName,
  nodes,
  expandedDirs,
  selectedPath,
  highlightedPath,
  revealTarget,
  rootLoading,
  rootError,
  rootTruncated,
  gitStatusByPath,
  dirtyPaths,
  onExpandedDirsChange,
  onToggleDirectory,
  onSelectFile,
  onSelectPath,
  onCopyRelativePath,
  onCopyAbsolutePath,
  onRevealInFileManager,
  onOpenExternal,
  onInsertMention,
  onRetryRoot,
}: WorkspaceFileTreeProps) {
  const { t } = useTranslation();
  const treeRef = useRef<HTMLDivElement | null>(null);

  const visibleIds = useMemo(() => flattenVisibleNodeIds(nodes), [nodes]);
  const selectedKeys = useMemo(
    () => (selectedPath ? new Set<Key>([selectedPath]) : new Set<Key>()),
    [selectedPath],
  );
  const expandedKeys = useMemo(
    () => new Set<Key>(expandedDirs),
    [expandedDirs],
  );

  // Scrolls the virtualized tree container cleanly to a search-revealed node even if far outside the viewport.
  useEffect(() => {
    if (!revealTarget || !treeRef.current) return;
    const index = visibleIds.indexOf(revealTarget.path);
    if (index === -1) return;
    const container = treeRef.current;
    const targetTop = index * TREE_ROW_HEIGHT;
    const viewTop = container.scrollTop;
    const viewBottom = viewTop + container.clientHeight;
    if (targetTop < viewTop || targetTop + TREE_ROW_HEIGHT > viewBottom) {
      container.scrollTop = Math.max(
        0,
        targetTop - Math.floor(container.clientHeight / 3),
      );
    }
  }, [revealTarget, visibleIds]);

  // Bridges React Aria expanded key sets to normalized string directory paths.
  const handleExpandedChange = useCallback(
    (keys: Set<Key>) => {
      const next = new Set<string>();
      for (const key of keys) {
        next.add(String(key));
      }
      onExpandedDirsChange(next);
    },
    [onExpandedDirsChange],
  );

  // Opens selected files in preview or updates folder selection on keyboard/pointer selection.
  const handleSelectionChange = useCallback(
    (selection: Selection) => {
      if (selection === "all") return;
      const first = selection.values().next().value;
      if (first === undefined) return;
      const path = String(first);
      onSelectPath(path);
    },
    [onSelectPath],
  );

  // Recursively renders one ARIA `TreeItem` with lazy chevron, Material icon, Git color, and context menu.
  const renderTreeNode = useCallback(
    (node: WorkspaceFileTreeNode) => {
      const { entry } = node;
      const isDir = entry.kind === "directory";
      const gitStatus = gitStatusByPath?.get(node.id);
      const colorClass = resolveTreeEntryColorClass({
        gitStatus,
        ignored: entry.ignored,
        hidden: entry.hidden,
      });
      const badgeLetter = gitStatusBadgeLetter(gitStatus);
      const isHighlighted = highlightedPath === node.id;
      const isDirty = !isDir && Boolean(dirtyPaths?.has(node.id));

      return (
        <TreeItem
          key={node.id}
          id={node.id}
          textValue={entry.name}
          hasChildItems={isDir}
          onAction={() => {
            onSelectPath(node.id);
            if (isDir) {
              onToggleDirectory(node.id);
            } else {
              onSelectFile(node.id);
            }
          }}
          className={({ isSelected, isFocusVisible }) =>
            cn(
              "group flex h-7 w-full cursor-default items-center rounded-md outline-none transition-colors select-none",
              isSelected
                ? "bg-selected text-foreground"
                : "hover:bg-surface-hover",
              isHighlighted && "bg-find-highlight",
              isFocusVisible && "ring-1 ring-ring ring-inset",
            )
          }
        >
          <TreeItemContent>
            {({ isExpanded, level }) => {
              const paddingLeft =
                BASE_PADDING_PX + Math.max(0, level - 1) * INDENT_PX;
              return (
                <ContextMenu>
                  <ContextMenuTrigger
                    className="flex h-7 w-full min-w-0 items-center pr-2"
                    style={{ paddingLeft }}
                    onClick={(event) => {
                      dispatchTreeRowClick({
                        target: event.target,
                        nodeId: node.id,
                        isDirectory: isDir,
                        onSelectPath,
                        onToggleDirectory,
                        onSelectFile,
                      });
                    }}
                  >
                    {isDir ? (
                      <RacButton
                        slot="chevron"
                        data-tree-chevron="true"
                        aria-label={
                          isExpanded
                            ? t("files.collapseFolder", { name: entry.name })
                            : t("files.expandFolder", { name: entry.name })
                        }
                        onPress={() => onSelectPath(node.id)}
                        className="mr-1 flex size-4 shrink-0 items-center justify-center rounded-sm text-subtle-foreground outline-none hover:text-foreground"
                      >
                        {node.isLoading ? (
                          <Spinner className="size-3" />
                        ) : (
                          <ChevronRight
                            className={cn(
                              "size-3.5 transition-transform duration-150",
                              isExpanded && "rotate-90",
                            )}
                          />
                        )}
                      </RacButton>
                    ) : (
                      <span className="mr-1 inline-block size-4 shrink-0" />
                    )}

                    <WorkspaceFileIcon
                      name={entry.name}
                      kind={entry.kind}
                      expanded={isExpanded}
                      className="mr-1.5 size-4"
                    />

                    <span
                      title={entry.relativePath}
                      className={cn(
                        "min-w-0 flex-1 truncate text-ui-control",
                        colorClass,
                      )}
                    >
                      {entry.name}
                    </span>

                    {entry.isSymlink && (
                      <Link2
                        aria-hidden="true"
                        className="ml-1 size-3 shrink-0 text-subtle-foreground"
                      />
                    )}

                    {node.truncated && (
                      <StatusBadge
                        tone="neutral"
                        title={t("files.directoryTruncatedHint")}
                        className="ml-1 shrink-0 font-mono"
                      >
                        2000+
                      </StatusBadge>
                    )}

                    {node.error && (
                      <span
                        title={node.error}
                        className="ml-1 shrink-0 text-destructive"
                      >
                        <AlertCircle className="size-3" />
                      </span>
                    )}

                    {badgeLetter && (
                      <span
                        className={cn(
                          "ml-1.5 shrink-0 font-mono text-ui-xs font-medium",
                          colorClass,
                        )}
                      >
                        {badgeLetter}
                      </span>
                    )}

                    {isDirty && (
                      <>
                        <span
                          aria-hidden="true"
                          title={t("files.tabUnsavedIndicator")}
                          data-testid={`file-tree-dirty-dot-${node.id}`}
                          className="ml-1.5 size-1.5 shrink-0 rounded-full bg-info"
                        />
                        <span className="sr-only">
                          {t("files.tabUnsavedIndicator")}
                        </span>
                      </>
                    )}
                  </ContextMenuTrigger>

                  <AppContextMenuContent className="w-52">
                    <ContextMenuItem
                      onClick={() => onCopyRelativePath(entry)}
                      className="text-ui-control"
                    >
                      <Copy className="size-3.5" />
                      <span>{t("files.copyRelativePath")}</span>
                    </ContextMenuItem>
                    <ContextMenuItem
                      onClick={() => onCopyAbsolutePath(entry)}
                      className="text-ui-control"
                    >
                      <Copy className="size-3.5" />
                      <span>{t("files.copyAbsolutePath")}</span>
                    </ContextMenuItem>
                    <ContextMenuSeparator />
                    <ContextMenuItem
                      onClick={() => onRevealInFileManager(entry)}
                      className="text-ui-control"
                    >
                      <FolderOpen className="size-3.5" />
                      <span>{t("files.revealInFileManager")}</span>
                    </ContextMenuItem>
                    <ContextMenuItem
                      onClick={() => onOpenExternal(entry)}
                      className="text-ui-control"
                    >
                      <ExternalLink className="size-3.5" />
                      <span>{t("files.openExternal")}</span>
                    </ContextMenuItem>
                    <ContextMenuSeparator />
                    <ContextMenuItem
                      onClick={() => onInsertMention(entry)}
                      className="text-ui-control"
                    >
                      <AtSign className="size-3.5" />
                      <span>{t("files.insertMention")}</span>
                    </ContextMenuItem>
                  </AppContextMenuContent>
                </ContextMenu>
              );
            }}
          </TreeItemContent>
          <Collection items={node.children}>{renderTreeNode}</Collection>
        </TreeItem>
      );
    },
    [
      dirtyPaths,
      gitStatusByPath,
      highlightedPath,
      onCopyAbsolutePath,
      onCopyRelativePath,
      onInsertMention,
      onOpenExternal,
      onRevealInFileManager,
      onSelectFile,
      onSelectPath,
      onToggleDirectory,
      t,
    ],
  );

  if (rootLoading) {
    return (
      <div
        data-testid="workspace-file-tree-loading"
        className="flex min-h-0 flex-1 items-center justify-center gap-2 px-4 py-8 text-ui-sm text-muted-foreground"
      >
        <Spinner className="size-4" />
        <span>{t("files.loadingDirectory")}</span>
      </div>
    );
  }

  if (rootError) {
    return (
      <EmptyState
        compact
        data-testid="workspace-file-tree-error"
        icon={<AlertCircle className="size-4 text-destructive" />}
        title={rootError}
        action={
          <Button
            type="button"
            variant="outline"
            size="xs"
            onClick={onRetryRoot}
          >
            {t("files.retry")}
          </Button>
        }
        className="min-h-0 flex-1"
      />
    );
  }

  if (nodes.length === 0) {
    return (
      <EmptyState
        compact
        data-testid="workspace-file-tree-empty"
        title={t("files.emptyDirectoryTitle")}
        description={t("files.emptyDirectoryDescription")}
        className="min-h-0 flex-1"
      />
    );
  }

  return (
    <div className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden">
      {rootTruncated && (
        <div className="shrink-0 border-b border-border-subtle px-2 py-1.5">
          <StatusAlert
            tone="warning"
            density="compact"
            description={t("files.directoryTruncatedHint")}
          />
        </div>
      )}
      <Virtualizer
        layout={ListLayout}
        layoutOptions={{ rowHeight: TREE_ROW_HEIGHT }}
      >
        <Tree
          ref={treeRef}
          aria-label={t("files.treeAriaLabel", { name: workspaceName })}
          data-testid="workspace-file-tree"
          selectionMode="single"
          selectedKeys={selectedKeys}
          onSelectionChange={handleSelectionChange}
          expandedKeys={expandedKeys}
          onExpandedChange={handleExpandedChange}
          items={nodes}
          className="min-h-0 flex-1 overflow-auto px-1.5 py-1 outline-none"
        >
          {renderTreeNode}
        </Tree>
      </Virtualizer>
    </div>
  );
}
