/**
 * Virtualized lazy workspace file tree built on `@tanstack/react-virtual` and WAI-ARIA `role="tree"`,
 * `material-icon-theme` icons, optional semantic Git status coloring, and a single hoisted shadcn
 * `<ContextMenu>` (copy relative/absolute path, reveal, external open, insert `@` mention).
 */

import type { WorkspaceDirectoryEntry } from "@pamu/contracts";
import { WORKSPACE_DIR_MAX_ENTRIES } from "@pamu/contracts";
import { useVirtualizer } from "@tanstack/react-virtual";
import { cn } from "cn";
import {
  AlertCircle,
  AtSign,
  ChevronRight,
  Copy,
  ExternalLink,
  FolderOpen,
  Globe,
  Link2,
} from "lucide-react";
import {
  type KeyboardEvent,
  useCallback,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
} from "react";
import { useTranslation } from "react-i18next";
import { Button, Pressable } from "@/components/Button";
import { EmptyState } from "@/components/EmptyState";
import { WorkspaceFileIcon } from "@/components/file-icon";
import {
  AppContextMenuContent,
  AppContextMenuItem,
} from "@/components/Overlays";
import { AppSpinner } from "@/components/Spinner";
import { StatusAlert } from "@/components/StatusAlert";
import { StatusBadge } from "@/components/StatusBadge";
import {
  ContextMenu,
  ContextMenuSeparator,
  ContextMenuTrigger,
} from "@/components/ui/context-menu";
import { isHtmlWorkspacePath } from "@/lib/browser-preview";
import { isImeComposing } from "@/lib/shortcuts";
import {
  dispatchTreeRowClick,
  type FlattenedFileTreeRow,
  findTreeTypeaheadMatch,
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
const TYPEAHEAD_RESET_MS = 700;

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
  onToggleDirectory: (relativeDir: string) => void;
  onSelectFile: (relativePath: string) => void;
  onSelectPath: (relativePath: string) => void;
  onCopyRelativePath: (entry: WorkspaceDirectoryEntry) => void;
  onCopyAbsolutePath: (entry: WorkspaceDirectoryEntry) => void;
  onRevealInFileManager: (entry: WorkspaceDirectoryEntry) => void;
  onOpenExternal: (entry: WorkspaceDirectoryEntry) => void;
  onPreviewHtml?: (entry: WorkspaceDirectoryEntry) => void;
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
  onOpenContextMenu: (entry: WorkspaceDirectoryEntry) => void;
}

// Renders one virtualized ARIA `treeitem` row with chevron, Material icon, and Git status color.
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
  onOpenContextMenu,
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
    // biome-ignore lint/a11y/useKeyWithClickEvents: WAI-ARIA treeitem keyboard interaction is handled on the parent role="tree" via aria-activedescendant.
    <div
      id={rowDomId}
      data-tree-row-path={node.id}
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
      onContextMenu={() => {
        onSelectPath(node.id);
        onOpenContextMenu(entry);
      }}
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
      className={cn(
        "group absolute inset-x-0 top-0 flex cursor-pointer items-center rounded-md pr-2 outline-none transition-colors select-none",
        isSelected
          ? "bg-selected text-foreground group-focus-visible/tree:ring-2 group-focus-visible/tree:ring-ring/50 group-focus-visible/tree:ring-inset forced-colors:group-focus-visible/tree:outline-2 forced-colors:group-focus-visible/tree:-outline-offset-2 forced-colors:group-focus-visible/tree:outline-solid"
          : "hover:bg-surface-hover",
        isHighlighted && "bg-find-highlight",
      )}
    >
      <div
        className="flex h-7 w-full min-w-0 items-center"
        style={{ paddingLeft }}
      >
        {isDir ? (
          <Pressable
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
            className="mr-1 flex size-4 shrink-0 items-center justify-center rounded-sm text-subtle-foreground hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring/50 forced-colors:focus-visible:outline-2 forced-colors:focus-visible:outline-solid"
          >
            {node.isLoading ? (
              <AppSpinner className="size-3" />
            ) : (
              <ChevronRight
                className={cn(
                  "size-3.5 transition-transform duration-150",
                  isExpanded && "rotate-90",
                )}
              />
            )}
          </Pressable>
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
          className={cn("min-w-0 flex-1 truncate text-sm", colorClass)}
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
            title={t("files.directoryTruncatedHint", {
              max: WORKSPACE_DIR_MAX_ENTRIES,
            })}
            className="ml-1 shrink-0 font-mono"
          >
            {`${WORKSPACE_DIR_MAX_ENTRIES}+`}
          </StatusBadge>
        )}

        {node.error && (
          <span
            title={node.error}
            className="ml-1 shrink-0 text-destructive-surface-foreground"
          >
            <AlertCircle className="size-3" />
          </span>
        )}

        {badgeLetter && (
          <span
            className={cn(
              "ml-1.5 shrink-0 font-mono text-xs font-medium",
              colorClass,
            )}
          >
            {badgeLetter}
          </span>
        )}
      </div>
    </div>
  );
}

// Renders the hoisted context menu actions for a workspace tree entry.
function WorkspaceFileTreeContextMenu({
  entry,
  onCopyRelativePath,
  onCopyAbsolutePath,
  onRevealInFileManager,
  onOpenExternal,
  onPreviewHtml,
  onInsertMention,
}: {
  entry: WorkspaceDirectoryEntry;
  onCopyRelativePath: (entry: WorkspaceDirectoryEntry) => void;
  onCopyAbsolutePath: (entry: WorkspaceDirectoryEntry) => void;
  onRevealInFileManager: (entry: WorkspaceDirectoryEntry) => void;
  onOpenExternal: (entry: WorkspaceDirectoryEntry) => void;
  onPreviewHtml?: (entry: WorkspaceDirectoryEntry) => void;
  onInsertMention: (entry: WorkspaceDirectoryEntry) => void;
}) {
  const { t } = useTranslation();
  const canPreviewHtml =
    Boolean(onPreviewHtml) &&
    entry.kind === "file" &&
    isHtmlWorkspacePath(entry.relativePath);
  return (
    <AppContextMenuContent className="min-w-52">
      {canPreviewHtml && onPreviewHtml && (
        <>
          <AppContextMenuItem
            onClick={() => onPreviewHtml(entry)}
            className="text-sm"
          >
            <Globe className="size-3.5" />
            <span>{t("markdown.previewHtmlInBrowser")}</span>
          </AppContextMenuItem>
          <ContextMenuSeparator />
        </>
      )}
      <AppContextMenuItem
        onClick={() => onCopyRelativePath(entry)}
        className="text-sm"
      >
        <Copy className="size-3.5" />
        <span>{t("files.copyRelativePath")}</span>
      </AppContextMenuItem>
      <AppContextMenuItem
        onClick={() => onCopyAbsolutePath(entry)}
        className="text-sm"
      >
        <Copy className="size-3.5" />
        <span>{t("files.copyAbsolutePath")}</span>
      </AppContextMenuItem>
      <ContextMenuSeparator />
      <AppContextMenuItem
        onClick={() => onRevealInFileManager(entry)}
        className="text-sm"
      >
        <FolderOpen className="size-3.5" />
        <span>{t("files.revealInFileManager")}</span>
      </AppContextMenuItem>
      <AppContextMenuItem
        onClick={() => onOpenExternal(entry)}
        className="text-sm"
      >
        <ExternalLink className="size-3.5" />
        <span>{t("files.openExternal")}</span>
      </AppContextMenuItem>
      <ContextMenuSeparator />
      <AppContextMenuItem
        onClick={() => onInsertMention(entry)}
        className="text-sm"
      >
        <AtSign className="size-3.5" />
        <span>{t("files.insertMention")}</span>
      </AppContextMenuItem>
    </AppContextMenuContent>
  );
}

// Virtualized ARIA tree rendering lazy-loaded workspace folders and files with a hoisted context menu.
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
  onPreviewHtml,
  onInsertMention,
  onRetryRoot,
}: WorkspaceFileTreeProps) {
  const { t } = useTranslation();
  const treeId = useId();
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const typeaheadBufferRef = useRef("");
  const typeaheadTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const [contextEntry, setContextEntry] =
    useState<WorkspaceDirectoryEntry | null>(null);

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

  // Clears any pending typeahead reset timer on unmount.
  useEffect(
    () => () => {
      if (typeaheadTimerRef.current !== null) {
        clearTimeout(typeaheadTimerRef.current);
      }
    },
    [],
  );

  // Scrolls the virtualized tree cleanly to a search-revealed node even when far outside the viewport.
  useEffect(() => {
    if (!revealTarget) return;
    const index = rows.findIndex((row) => row.node.id === revealTarget.path);
    if (index === -1) return;
    virtualizer.scrollToIndex(index, { align: "center" });
  }, [revealTarget, rows, virtualizer]);

  // Handles standard WAI-ARIA TreeView keyboard navigation and buffered typeahead while ignoring portaled menus and IME.
  const handleKeyDown = useCallback(
    (event: KeyboardEvent<HTMLDivElement>) => {
      if (isImeComposing(event.nativeEvent)) return;
      if (
        event.target instanceof Node &&
        !event.currentTarget.contains(event.target)
      ) {
        return;
      }

      const action = resolveTreeKeyAction({
        key: event.key,
        rows,
        activeIndex: selectedIndex,
        expandedDirs,
      });
      if (action) {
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
        return;
      }

      // Printable single-character WAI-ARIA typeahead without modifier keys.
      if (
        event.key.length === 1 &&
        !event.ctrlKey &&
        !event.metaKey &&
        !event.altKey &&
        (event.key !== " " || typeaheadBufferRef.current.length > 0)
      ) {
        const nextQuery = `${typeaheadBufferRef.current}${event.key}`;
        typeaheadBufferRef.current = nextQuery;
        if (typeaheadTimerRef.current !== null) {
          clearTimeout(typeaheadTimerRef.current);
        }
        typeaheadTimerRef.current = setTimeout(() => {
          typeaheadBufferRef.current = "";
          typeaheadTimerRef.current = null;
        }, TYPEAHEAD_RESET_MS);

        const match =
          findTreeTypeaheadMatch({
            rows,
            activeIndex: selectedIndex,
            query: nextQuery,
          }) ??
          (nextQuery.length > 1
            ? findTreeTypeaheadMatch({
                rows,
                activeIndex: selectedIndex,
                query: event.key,
              })
            : null);
        if (match) {
          event.preventDefault();
          onSelectPath(match.path);
          virtualizer.scrollToIndex(match.index, { align: "auto" });
        }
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
        className="flex min-h-0 flex-1 items-center justify-center gap-2 px-4 py-8 text-sm text-muted-foreground"
      >
        <AppSpinner className="size-4" />
        <span>{t("files.loadingDirectory")}</span>
      </div>
    );
  }

  if (rootError) {
    return (
      <EmptyState
        compact
        data-testid="workspace-file-tree-error"
        icon={
          <AlertCircle className="size-4 text-destructive-surface-foreground" />
        }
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

  const virtualItems = virtualizer.getVirtualItems();
  const isSelectedMounted =
    selectedIndex >= 0 &&
    virtualItems.some((virtualRow) => virtualRow.index === selectedIndex);
  const activeDescendantId = isSelectedMounted
    ? `${treeId}-row-${selectedIndex}`
    : undefined;

  return (
    <div className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden">
      {rootTruncated && (
        <StatusAlert
          flush
          tone="warning"
          density="compact"
          description={t("files.directoryTruncatedHint", {
            max: WORKSPACE_DIR_MAX_ENTRIES,
          })}
          className="shrink-0 border-b border-border-subtle"
        />
      )}
      <ContextMenu
        open={contextEntry !== null}
        onOpenChange={(open) => {
          if (!open) setContextEntry(null);
        }}
      >
        <ContextMenuTrigger
          className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden"
          onContextMenu={(event) => {
            if (
              !(event.target instanceof Element) ||
              !event.target.closest("[data-tree-row-path]")
            ) {
              setContextEntry(null);
            }
          }}
        >
          <div
            ref={scrollRef}
            role="tree"
            tabIndex={0}
            aria-label={t("files.treeAriaLabel", { name: workspaceName })}
            aria-activedescendant={activeDescendantId}
            data-testid="workspace-file-tree"
            onKeyDown={handleKeyDown}
            className="group/tree min-h-0 flex-1 overflow-auto px-1.5 py-1 outline-none focus-visible:ring-1 focus-visible:ring-ring focus-visible:ring-inset"
          >
            <div
              className="relative w-full"
              style={{ height: virtualizer.getTotalSize() }}
            >
              {virtualItems.map((virtualRow) => {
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
                    onOpenContextMenu={setContextEntry}
                  />
                );
              })}
            </div>
          </div>
        </ContextMenuTrigger>

        {contextEntry && (
          <WorkspaceFileTreeContextMenu
            entry={contextEntry}
            onCopyRelativePath={onCopyRelativePath}
            onCopyAbsolutePath={onCopyAbsolutePath}
            onRevealInFileManager={onRevealInFileManager}
            onOpenExternal={onOpenExternal}
            onPreviewHtml={onPreviewHtml}
            onInsertMention={onInsertMention}
          />
        )}
      </ContextMenu>
    </div>
  );
}
