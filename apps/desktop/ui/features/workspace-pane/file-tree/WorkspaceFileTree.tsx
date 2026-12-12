/**
 * Virtualized lazy workspace file tree built on `@tanstack/react-virtual` and WAI-ARIA `role="tree"`,
 * `material-icon-theme` icons, optional semantic Git status coloring, and shadcn `<ContextMenu>`
 * actions (copy relative/absolute path, reveal, external open, insert `@` mention).
 */

import type { WorkspaceDirectoryEntry } from "@pamu/contracts";
import { useVirtualizer } from "@tanstack/react-virtual";
import {
  AlertCircle,
  AtSign,
  ChevronRight,
  Copy,
  ExternalLink,
  FolderOpen,
  Link2,
} from "lucide-react";
import {
  type KeyboardEvent,
  useCallback,
  useEffect,
  useId,
  useMemo,
  useRef,
} from "react";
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
import { isImeComposing } from "@/lib/shortcuts";
import { cn } from "@/lib/utils";
import {
  dispatchTreeRowClick,
  type FlattenedFileTreeRow,
  flattenVisibleTreeRows,
  type GitFileStatusKind,
  resolveTreeEntryColorClass,
  resolveTreeKeyAction,
  type WorkspaceFileTreeNode,
} from "./fileTreeModel";
import type { RevealTarget } from "./workspaceFileTreeController";

const TREE_ROW_HEIGHT = 28;
const TREE_OVERSCAN = 12;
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

interface TreeRowProps {
  row: FlattenedFileTreeRow;
  rowDomId: string;
  translateY: number;
  isSelected: boolean;
  isExpanded: boolean;
  isHighlighted: boolean;
  gitStatus?: GitFileStatusKind;
  onToggleDirectory: (relativeDir: string) => void;
  onSelectFile: (relativePath: string) => void;
  onSelectPath: (relativePath: string) => void;
  onCopyRelativePath: (entry: WorkspaceDirectoryEntry) => void;
  onCopyAbsolutePath: (entry: WorkspaceDirectoryEntry) => void;
  onRevealInFileManager: (entry: WorkspaceDirectoryEntry) => void;
  onOpenExternal: (entry: WorkspaceDirectoryEntry) => void;
  onInsertMention: (entry: WorkspaceDirectoryEntry) => void;
}

// Renders one virtualized ARIA `treeitem` row with chevron, Material icon, Git color, and context menu.
function WorkspaceFileTreeRow({
  row,
  rowDomId,
  translateY,
  isSelected,
  isExpanded,
  isHighlighted,
  gitStatus,
  onToggleDirectory,
  onSelectFile,
  onSelectPath,
  onCopyRelativePath,
  onCopyAbsolutePath,
  onRevealInFileManager,
  onOpenExternal,
  onInsertMention,
}: TreeRowProps) {
  const { t } = useTranslation();
  const { node, level, posInSet, setSize } = row;
  const { entry } = node;
  const isDir = entry.kind === "directory";
  const colorClass = resolveTreeEntryColorClass({
    gitStatus,
    ignored: entry.ignored,
    hidden: entry.hidden,
  });
  const badgeLetter = gitStatusBadgeLetter(gitStatus);
  const paddingLeft = BASE_PADDING_PX + Math.max(0, level - 1) * INDENT_PX;

  return (
    <div
      id={rowDomId}
      role="treeitem"
      tabIndex={-1}
      aria-level={level}
      aria-posinset={posInSet}
      aria-setsize={setSize}
      aria-selected={isSelected}
      aria-expanded={isDir ? isExpanded : undefined}
      style={{
        height: TREE_ROW_HEIGHT,
        transform: `translateY(${translateY}px)`,
      }}
      className={cn(
        "group absolute inset-x-0 top-0 flex cursor-default items-center rounded-md outline-none transition-colors select-none",
        isSelected ? "bg-selected text-foreground" : "hover:bg-surface-hover",
        isHighlighted && "bg-find-highlight",
      )}
    >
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
            <button
              type="button"
              tabIndex={-1}
              data-tree-chevron="true"
              aria-label={
                isExpanded
                  ? t("files.collapseFolder", { name: entry.name })
                  : t("files.expandFolder", { name: entry.name })
              }
              onClick={(event) => {
                event.stopPropagation();
                onSelectPath(node.id);
                onToggleDirectory(node.id);
              }}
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
            </button>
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
            <span title={node.error} className="ml-1 shrink-0 text-destructive">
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
    </div>
  );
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
  const treeId = useId();
  const scrollRef = useRef<HTMLDivElement | null>(null);

  const rows = useMemo(() => flattenVisibleTreeRows(nodes), [nodes]);
  const selectedIndex = useMemo(
    () =>
      selectedPath ? rows.findIndex((row) => row.node.id === selectedPath) : -1,
    [rows, selectedPath],
  );

  const virtualizer = useVirtualizer({
    count: rows.length,
    getScrollElement: () => scrollRef.current,
    estimateSize: () => TREE_ROW_HEIGHT,
    overscan: TREE_OVERSCAN,
  });

  // Scrolls the virtualized tree cleanly to a search-revealed node even when far outside the viewport.
  useEffect(() => {
    if (!revealTarget) return;
    const index = rows.findIndex((row) => row.node.id === revealTarget.path);
    if (index === -1) return;
    virtualizer.scrollToIndex(index, { align: "center" });
  }, [revealTarget, rows, virtualizer]);

  // Handles standard WAI-ARIA TreeView keyboard navigation while yielding during CJK IME composition.
  const handleKeyDown = useCallback(
    (event: KeyboardEvent<HTMLDivElement>) => {
      if (isImeComposing(event.nativeEvent)) return;
      const action = resolveTreeKeyAction({
        key: event.key,
        rows,
        activeIndex: selectedIndex,
        expandedDirs,
      });
      if (!action) return;
      event.preventDefault();
      if (action.type === "focus") {
        onSelectPath(action.path);
        virtualizer.scrollToIndex(action.index, { align: "auto" });
      } else if (action.type === "toggleDir") {
        onSelectPath(action.path);
        onToggleDirectory(action.path);
      } else {
        onSelectPath(action.path);
        onSelectFile(action.path);
      }
    },
    [
      expandedDirs,
      onSelectFile,
      onSelectPath,
      onToggleDirectory,
      rows,
      selectedIndex,
      virtualizer,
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

  if (rows.length === 0) {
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

  const activeDescendantId =
    selectedIndex >= 0 ? `${treeId}-row-${selectedIndex}` : undefined;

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
      <div
        ref={scrollRef}
        role="tree"
        tabIndex={0}
        aria-label={t("files.treeAriaLabel", { name: workspaceName })}
        aria-activedescendant={activeDescendantId}
        data-testid="workspace-file-tree"
        onKeyDown={handleKeyDown}
        className="min-h-0 flex-1 overflow-auto px-1.5 py-1 outline-none focus-visible:ring-1 focus-visible:ring-ring focus-visible:ring-inset"
      >
        <div
          className="relative w-full"
          style={{ height: virtualizer.getTotalSize() }}
        >
          {virtualizer.getVirtualItems().map((virtualRow) => {
            const row = rows[virtualRow.index];
            if (!row) return null;
            return (
              <WorkspaceFileTreeRow
                key={row.node.id}
                row={row}
                rowDomId={`${treeId}-row-${virtualRow.index}`}
                translateY={virtualRow.start}
                isSelected={selectedPath === row.node.id}
                isExpanded={expandedDirs.has(row.node.id)}
                isHighlighted={highlightedPath === row.node.id}
                gitStatus={gitStatusByPath?.get(row.node.id)}
                onToggleDirectory={onToggleDirectory}
                onSelectFile={onSelectFile}
                onSelectPath={onSelectPath}
                onCopyRelativePath={onCopyRelativePath}
                onCopyAbsolutePath={onCopyAbsolutePath}
                onRevealInFileManager={onRevealInFileManager}
                onOpenExternal={onOpenExternal}
                onInsertMention={onInsertMention}
              />
            );
          })}
        </div>
      </div>
    </div>
  );
}
