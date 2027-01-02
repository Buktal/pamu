/**
 * Virtualized Git change list powered by `@tanstack/react-virtual`.
 * Renders optional section headers (Conflicted, Modified, Untracked) under the unstaged view,
 * Material file icons, semantic Git status badges, `+N / -M` counters, inline single-file
 * stage/unstage buttons, and right-click context menus.
 */

import type { GitChangeEntry, GitDiffScope } from "@pamu/contracts";
import { useVirtualizer } from "@tanstack/react-virtual";
import { cn } from "cn";
import {
  Copy,
  FolderOpen,
  FolderTree,
  MessageSquare,
  Minus,
  Plus,
  Undo2,
} from "lucide-react";
import { useMemo, useRef } from "react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/Button";
import { WorkspaceFileIcon } from "@/components/file-icon";
import {
  AppContextMenuContent,
  AppContextMenuItem,
  AppTooltipContent,
  Tooltip,
  TooltipTrigger,
} from "@/components/Overlays";
import { StatusBadge } from "@/components/StatusBadge";
import {
  ContextMenu,
  ContextMenuSeparator,
  ContextMenuTrigger,
} from "@/components/ui/context-menu";
import {
  buildStagedChangeRows,
  buildUnstagedChangeRows,
  type GitChangeSectionKind,
  type GitChangeVirtualRow,
  getGitChangeBadgeMeta,
  splitChangePath,
} from "@/features/workspace/git";
import type { TranslationKey } from "@/i18n";

const SECTION_ROW_HEIGHT = 26;
const ENTRY_ROW_HEIGHT = 32;

export interface GitChangeListProps {
  scope: GitDiffScope;
  entries: readonly GitChangeEntry[];
  selectedPath: string | null;
  mutating: boolean;
  readOnly?: boolean;
  commentCountByPath?: Readonly<Record<string, number>>;
  onSelectEntry: (entry: GitChangeEntry) => void;
  onToggleStageEntry: (entry: GitChangeEntry) => void;
  onDiscardEntry?: (entry: GitChangeEntry) => void;
  onRevealInTree: (entry: GitChangeEntry) => void;
  onRevealInFileManager: (entry: GitChangeEntry) => void;
  onCopyRelativePath: (entry: GitChangeEntry) => void;
  onCopyAbsolutePath: (entry: GitChangeEntry) => void;
}

// Resolves the localized status label for one GitChangeKind using static i18n keys.
function statusLabelKey(kind: GitChangeEntry["kind"]): TranslationKey {
  switch (kind) {
    case "added":
      return "git.statusAdded";
    case "deleted":
      return "git.statusDeleted";
    case "renamed":
      return "git.statusRenamed";
    case "untracked":
      return "git.statusUntracked";
    case "conflicted":
      return "git.statusConflicted";
    default:
      return "git.statusModified";
  }
}

// Resolves the localized section label for an unstaged change group header.
function sectionLabelKey(section: GitChangeSectionKind): TranslationKey {
  if (section === "conflicted") return "git.sectionConflicted";
  if (section === "untracked") return "git.sectionUntracked";
  return "git.sectionModified";
}

// Renders one virtualized file change row with icon, path, line stats, status badge, inline stage action, and context menu.
function GitChangeRow({
  entry,
  scope,
  isSelected,
  mutating,
  readOnly,
  commentCount,
  onSelectEntry,
  onToggleStageEntry,
  onDiscardEntry,
  onRevealInTree,
  onRevealInFileManager,
  onCopyRelativePath,
  onCopyAbsolutePath,
}: {
  entry: GitChangeEntry;
  scope: GitDiffScope;
  isSelected: boolean;
  mutating: boolean;
  readOnly: boolean;
  commentCount: number;
  onSelectEntry: (entry: GitChangeEntry) => void;
  onToggleStageEntry: (entry: GitChangeEntry) => void;
  onDiscardEntry?: (entry: GitChangeEntry) => void;
  onRevealInTree: (entry: GitChangeEntry) => void;
  onRevealInFileManager: (entry: GitChangeEntry) => void;
  onCopyRelativePath: (entry: GitChangeEntry) => void;
  onCopyAbsolutePath: (entry: GitChangeEntry) => void;
}) {
  const { t } = useTranslation();
  const displayPath = entry.workspaceRelativePath ?? entry.path;
  const { fileName, parentDir } = splitChangePath(displayPath);
  const badge = getGitChangeBadgeMeta(entry.kind);
  const isStagedScope = scope === "staged";
  const stageDisabled = mutating;
  const canRevealInWorkspace =
    entry.workspaceRelativePath !== null && entry.kind !== "deleted";
  const stageActionLabel = isStagedScope
    ? t("git.unstageFile")
    : t("git.stageFile");
  const stageTooltip = stageActionLabel;
  const pathTitle = entry.originalPath
    ? `${entry.originalPath} -> ${displayPath}`
    : displayPath;

  return (
    <ContextMenu>
      <ContextMenuTrigger
        data-testid={`git-change-row-${entry.path}`}
        onClick={() => onSelectEntry(entry)}
        className={cn(
          "group flex h-full w-full min-w-0 cursor-default items-center gap-2 rounded-md px-2 text-left transition-colors select-none",
          isSelected ? "bg-selected text-foreground" : "hover:bg-surface-hover",
        )}
      >
        <WorkspaceFileIcon
          name={fileName}
          kind="file"
          className="size-4 shrink-0"
        />

        <div
          title={pathTitle}
          className="flex min-w-0 flex-1 items-baseline gap-1.5 overflow-hidden"
        >
          <span
            className={cn(
              "max-w-[65%] shrink-0 truncate text-base font-normal",
              entry.kind === "deleted"
                ? "text-muted-foreground line-through"
                : "text-foreground",
            )}
          >
            {fileName}
          </span>
          {parentDir && (
            <span className="min-w-0 truncate text-sm text-subtle-foreground">
              {parentDir}
            </span>
          )}
        </div>

        {commentCount > 0 && (
          <StatusBadge
            tone="neutral"
            data-testid={`git-change-comment-count-${entry.path}`}
            className="shrink-0 gap-1 px-1.5 font-mono tabular-nums text-foreground"
          >
            <span className="sr-only">
              {t("diffComments.fileCommentCountAria", {
                count: commentCount,
              })}
            </span>
            <MessageSquare
              aria-hidden="true"
              className="size-3 text-primary-surface-foreground"
            />
            <span aria-hidden="true">{commentCount}</span>
          </StatusBadge>
        )}

        <div
          className={cn(
            "relative flex shrink-0 items-center justify-end",
            !readOnly && !isStagedScope && onDiscardEntry
              ? "min-w-13"
              : "min-w-7",
          )}
        >
          <div
            className={cn(
              "flex items-center gap-1.5 font-mono text-sm tabular-nums transition-opacity",
              !readOnly &&
                (isSelected
                  ? "pointer-events-none opacity-0"
                  : "group-hover:pointer-events-none group-hover:opacity-0 group-focus-within:pointer-events-none group-focus-within:opacity-0"),
            )}
          >
            {entry.isBinary ? (
              <span className="text-subtle-foreground">
                {t("git.binaryShort")}
              </span>
            ) : (
              <>
                {entry.additions > 0 && (
                  <span className="text-git-added">+{entry.additions}</span>
                )}
                {entry.deletions > 0 && (
                  <span className="text-git-deleted">-{entry.deletions}</span>
                )}
              </>
            )}

            <span
              title={t(statusLabelKey(entry.kind))}
              className={cn(
                "w-3.5 text-center font-semibold",
                badge.colorClass,
              )}
            >
              {badge.letter}
            </span>
          </div>

          {!readOnly && (
            <div
              className={cn(
                "absolute right-0 flex shrink-0 items-center gap-0.5 transition-opacity",
                isSelected
                  ? "opacity-100"
                  : "pointer-events-none opacity-0 group-hover:pointer-events-auto group-hover:opacity-100 group-focus-within:pointer-events-auto group-focus-within:opacity-100",
              )}
            >
              {!isStagedScope && onDiscardEntry && (
                <Tooltip>
                  <TooltipTrigger
                    render={
                      <Button
                        type="button"
                        variant="ghost"
                        size="icon-sm"
                        data-testid={`git-row-discard-action-${entry.path}`}
                        aria-label={`${t("git.discardFile")}: ${displayPath}`}
                        disabled={stageDisabled}
                        onClick={(event) => {
                          event.stopPropagation();
                          onDiscardEntry(entry);
                        }}
                        className="shrink-0 text-muted-foreground hover:bg-surface hover:text-destructive-surface-foreground"
                      />
                    }
                  >
                    <Undo2 className="size-3.5" />
                  </TooltipTrigger>
                  <AppTooltipContent side="left">
                    <span className="text-sm">
                      {t("git.discardFileTooltip")}
                    </span>
                  </AppTooltipContent>
                </Tooltip>
              )}

              <Tooltip>
                <TooltipTrigger
                  render={
                    <Button
                      type="button"
                      variant="ghost"
                      size="icon-sm"
                      data-testid={`git-row-stage-action-${entry.path}`}
                      aria-label={`${stageActionLabel}: ${displayPath}`}
                      disabled={stageDisabled}
                      onClick={(event) => {
                        event.stopPropagation();
                        onToggleStageEntry(entry);
                      }}
                      className="shrink-0 text-muted-foreground hover:bg-surface"
                    />
                  }
                >
                  {isStagedScope ? (
                    <Minus className="size-3.5" />
                  ) : (
                    <Plus className="size-3.5" />
                  )}
                </TooltipTrigger>
                <AppTooltipContent side="left">
                  <span className="text-sm">{stageTooltip}</span>
                </AppTooltipContent>
              </Tooltip>
            </div>
          )}
        </div>
      </ContextMenuTrigger>

      <AppContextMenuContent className="min-w-52">
        {!readOnly && (
          <>
            <AppContextMenuItem
              disabled={stageDisabled}
              onClick={() => onToggleStageEntry(entry)}
            >
              {isStagedScope ? (
                <Minus className="size-3.5" />
              ) : (
                <Plus className="size-3.5" />
              )}
              <span>{stageActionLabel}</span>
            </AppContextMenuItem>
            {!isStagedScope && onDiscardEntry && (
              <AppContextMenuItem
                disabled={stageDisabled}
                onClick={() => onDiscardEntry(entry)}
                className="text-destructive-surface-foreground focus:text-destructive-surface-foreground"
              >
                <Undo2 className="size-3.5" />
                <span>{t("git.discardFile")}</span>
              </AppContextMenuItem>
            )}
            <ContextMenuSeparator />
          </>
        )}
        <AppContextMenuItem
          disabled={!canRevealInWorkspace}
          onClick={() => onRevealInTree(entry)}
        >
          <FolderTree className="size-3.5" />
          <span>{t("git.revealInFileTree")}</span>
        </AppContextMenuItem>
        <AppContextMenuItem
          disabled={!canRevealInWorkspace}
          onClick={() => onRevealInFileManager(entry)}
        >
          <FolderOpen className="size-3.5" />
          <span>{t("files.revealInFileManager")}</span>
        </AppContextMenuItem>
        <ContextMenuSeparator />
        <AppContextMenuItem onClick={() => onCopyRelativePath(entry)}>
          <Copy className="size-3.5" />
          <span>{t("files.copyRelativePath")}</span>
        </AppContextMenuItem>
        <AppContextMenuItem onClick={() => onCopyAbsolutePath(entry)}>
          <Copy className="size-3.5" />
          <span>{t("files.copyAbsolutePath")}</span>
        </AppContextMenuItem>
      </AppContextMenuContent>
    </ContextMenu>
  );
}

// Virtualized change list rendering grouped unstaged changes or flat staged changes smoothly at scale.
export function GitChangeList({
  scope,
  entries,
  selectedPath,
  mutating,
  readOnly = false,
  commentCountByPath,
  onSelectEntry,
  onToggleStageEntry,
  onDiscardEntry,
  onRevealInTree,
  onRevealInFileManager,
  onCopyRelativePath,
  onCopyAbsolutePath,
}: GitChangeListProps) {
  const { t } = useTranslation();
  const scrollRef = useRef<HTMLDivElement | null>(null);

  const effectiveReadOnly = readOnly || scope === "branch_vs_base";
  const rows = useMemo<GitChangeVirtualRow[]>(
    () =>
      scope === "unstaged"
        ? buildUnstagedChangeRows(entries)
        : buildStagedChangeRows(entries, scope),
    [entries, scope],
  );

  const virtualizer = useVirtualizer({
    count: rows.length,
    getScrollElement: () => scrollRef.current,
    estimateSize: (index) =>
      rows[index]?.kind === "section" ? SECTION_ROW_HEIGHT : ENTRY_ROW_HEIGHT,
    initialRect: { width: 320, height: 480 },
    overscan: 14,
  });

  return (
    <div
      ref={scrollRef}
      data-testid="git-change-list"
      className="min-h-0 flex-1 overflow-y-auto px-1.5 py-1"
    >
      <div
        className="relative w-full"
        style={{ height: `${virtualizer.getTotalSize()}px` }}
      >
        {virtualizer.getVirtualItems().map((virtualRow) => {
          const row = rows[virtualRow.index];
          if (!row) return null;

          return (
            <div
              key={row.id}
              data-index={virtualRow.index}
              className="absolute top-0 left-0 w-full"
              style={{
                height: `${virtualRow.size}px`,
                transform: `translateY(${virtualRow.start}px)`,
              }}
            >
              {row.kind === "section" ? (
                <div
                  data-testid={`git-change-section-${row.section}`}
                  className="flex h-full items-center justify-between px-2 text-xs font-medium text-muted-foreground select-none"
                >
                  <span
                    className={cn(
                      row.section === "conflicted" && "text-git-deleted",
                    )}
                  >
                    {t(sectionLabelKey(row.section))}
                  </span>
                  <span className="font-mono tabular-nums text-subtle-foreground">
                    {row.count}
                  </span>
                </div>
              ) : (
                <GitChangeRow
                  entry={row.entry}
                  scope={row.scope}
                  isSelected={selectedPath === row.entry.path}
                  mutating={mutating}
                  readOnly={effectiveReadOnly}
                  commentCount={commentCountByPath?.[row.entry.path] ?? 0}
                  onSelectEntry={onSelectEntry}
                  onToggleStageEntry={onToggleStageEntry}
                  onDiscardEntry={onDiscardEntry}
                  onRevealInTree={onRevealInTree}
                  onRevealInFileManager={onRevealInFileManager}
                  onCopyRelativePath={onCopyRelativePath}
                  onCopyAbsolutePath={onCopyAbsolutePath}
                />
              )}
            </div>
          );
        })}
      </div>
    </div>
  );
}
