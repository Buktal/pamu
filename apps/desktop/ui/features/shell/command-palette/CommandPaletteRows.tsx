/**
 * Presentational row components for the unified Mod+K command palette and thread search dialog:
 * command/workspace/settings action rows, thread search hit rows, and query highlight badges.
 */

import type {
  ThreadSearchHit,
  ThreadSearchMatchKind,
  WorkspaceFileEntry,
} from "@pamu/contracts";
import { cn } from "cn";
import {
  ExternalLink,
  FolderGit2,
  FolderTree,
  GitCompareArrows,
  Info,
  MessageSquareText,
  PanelLeft,
  PanelRight,
  PlusCircle,
  RotateCcw,
  Settings,
  Sparkles,
  SquareTerminal,
  SunMoon,
  Terminal,
  User,
  ZoomIn,
  ZoomOut,
} from "lucide-react";
import { useMemo } from "react";
import { useTranslation } from "react-i18next";
import { Pressable } from "@/components/Button";
import { ShortcutKbd } from "@/components/FormField";
import { WorkspaceFileIcon } from "@/components/file-icon/WorkspaceFileIcon";
import { StatusAlert } from "@/components/StatusAlert";
import { StatusBadge } from "@/components/StatusBadge";
import { formatRelativeTime } from "@/lib/format";
import type {
  CommandPaletteEntry,
  GroupedCommandPaletteEntries,
} from "./commandPaletteModel";
import {
  buildSearchHighlightSegments,
  type GroupedThreadSearchHits,
  searchHitKey,
} from "./threadSearchModel";

// Renders text with safe semantic <mark> spans highlighting matched query terms.
export function HighlightedSnippet({
  text,
  query,
}: {
  text: string;
  query: string;
}) {
  const segments = useMemo(
    () => buildSearchHighlightSegments(text, query),
    [query, text],
  );
  return (
    <>
      {segments.map((segment) =>
        segment.matched ? (
          <mark
            key={`m-${segment.start}`}
            className="rounded-sm bg-find-highlight px-0.5 text-foreground"
          >
            {segment.text}
          </mark>
        ) : (
          <span key={`t-${segment.start}`}>{segment.text}</span>
        ),
      )}
    </>
  );
}

// Maps a search match kind to its localized StatusBadge label and icon.
function MatchKindBadge({ kind }: { kind: ThreadSearchMatchKind }) {
  const { t } = useTranslation();
  if (kind === "title") {
    return (
      <StatusBadge tone="neutral" className="shrink-0 gap-1 font-normal">
        <MessageSquareText className="size-3" />
        <span>{t("threadSearch.kindTitle")}</span>
      </StatusBadge>
    );
  }
  if (kind === "user") {
    return (
      <StatusBadge tone="neutral" className="shrink-0 gap-1 font-normal">
        <User className="size-3" />
        <span>{t("threadSearch.kindUser")}</span>
      </StatusBadge>
    );
  }
  return (
    <StatusBadge tone="neutral" className="shrink-0 gap-1 font-normal">
      <Sparkles className="size-3" />
      <span>{t("threadSearch.kindAssistant")}</span>
    </StatusBadge>
  );
}

const ACTION_ICON_BY_ID: Readonly<Record<string, typeof Terminal>> = {
  "action:new-thread": PlusCircle,
  "action:toggle-sidebar": PanelLeft,
  "action:toggle-side-pane": PanelRight,
  "action:toggle-terminal": SquareTerminal,
  "action:open-settings": Settings,
  "action:open-external-editor": ExternalLink,
  "action:open-files-pane": FolderTree,
  "action:open-changes-pane": GitCompareArrows,
  "action:cycle-theme": SunMoon,
  "action:zoom-in": ZoomIn,
  "action:zoom-out": ZoomOut,
  "action:zoom-reset": RotateCcw,
  "action:open-about": Info,
};

// Renders one selectable command, workspace switch, or settings jump row.
export function CommandPaletteEntryRow({
  entry,
  listboxId,
  linearIndex,
  isSelected,
  query,
  onHover,
}: {
  entry: CommandPaletteEntry;
  listboxId: string;
  linearIndex: number;
  isSelected: boolean;
  query: string;
  onHover: (index: number) => void;
}) {
  const { t } = useTranslation();
  const Icon =
    entry.kind === "workspace"
      ? FolderGit2
      : entry.kind === "settings"
        ? Settings
        : (ACTION_ICON_BY_ID[entry.id] ?? Terminal);
  const primaryLabel = entry.kind === "workspace" ? entry.name : entry.label;

  return (
    <Pressable
      id={`${listboxId}-option-${linearIndex}`}
      type="button"
      role="option"
      aria-selected={isSelected}
      data-testid="command-palette-entry"
      data-entry-kind={entry.kind}
      data-entry-id={entry.id}
      data-search-index={linearIndex}
      onMouseEnter={() => onHover(linearIndex)}
      onClick={entry.execute}
      className={cn(
        "flex min-h-8 w-full items-center justify-between gap-2 rounded-xl px-2.5 py-1.5 text-left transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
        isSelected
          ? "bg-menu-hover text-foreground"
          : "text-foreground hover:bg-menu-hover",
      )}
    >
      <div className="flex min-w-0 flex-1 items-center gap-2">
        <Icon className="size-4 shrink-0 text-subtle-foreground" />
        <span className="min-w-0 truncate text-base font-normal text-foreground">
          {query ? (
            <HighlightedSnippet text={primaryLabel} query={query} />
          ) : (
            primaryLabel
          )}
        </span>
      </div>
      <div className="flex shrink-0 items-center gap-2 text-xs text-subtle-foreground">
        {entry.kind === "workspace" && (
          <>
            <span className="max-w-40 truncate font-mono">{entry.path}</span>
            {entry.isActive && (
              <StatusBadge tone="info">
                {t("threadSearch.activeBadge")}
              </StatusBadge>
            )}
          </>
        )}
        {entry.kind === "action" && entry.shortcutHint && (
          <ShortcutKbd className="inline-flex h-5 min-w-6 items-center justify-center rounded-sm border-0 bg-surface px-1.5 font-sans text-xs leading-none text-muted-foreground">
            {entry.shortcutHint}
          </ShortcutKbd>
        )}
      </div>
    </Pressable>
  );
}

// Renders one selectable search hit row with thread title, workspace metadata, match kind, and highlighted snippet.
export function ThreadSearchHitRow({
  hit,
  listboxId,
  linearIndex,
  isSelected,
  hasQuery,
  trimmedQuery,
  onHover,
  onSelect,
}: {
  hit: ThreadSearchHit;
  listboxId: string;
  linearIndex: number;
  isSelected: boolean;
  hasQuery: boolean;
  trimmedQuery: string;
  onHover: (index: number) => void;
  onSelect: (hit: ThreadSearchHit) => void;
}) {
  const { t, i18n } = useTranslation();
  const titleText = hit.threadTitle ?? t("thread.untitled");
  const workspaceLabel = hit.workspaceName ?? hit.workspacePath;
  const timestamp = formatRelativeTime(hit.matchedAt, i18n.language);
  const isMessageHit = hit.kind !== "title";

  return (
    <Pressable
      id={`${listboxId}-option-${linearIndex}`}
      type="button"
      role="option"
      aria-selected={isSelected}
      data-testid="thread-search-hit"
      data-search-index={linearIndex}
      data-hit-kind={hit.kind}
      data-thread-id={hit.threadId}
      data-turn-id={hit.turnId ?? ""}
      onMouseEnter={() => onHover(linearIndex)}
      onClick={() => onSelect(hit)}
      className={cn(
        "flex min-h-8 w-full flex-col justify-center gap-0.5 rounded-xl px-2.5 py-1.5 text-left transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
        isSelected
          ? "bg-menu-hover text-foreground"
          : "text-foreground hover:bg-menu-hover",
      )}
    >
      <div className="flex min-w-0 items-center justify-between gap-2">
        <div className="flex min-w-0 flex-1 items-center gap-2">
          {hasQuery && <MatchKindBadge kind={hit.kind} />}
          <span className="min-w-0 truncate text-base font-normal text-foreground">
            {hasQuery && hit.kind === "title" ? (
              <HighlightedSnippet text={titleText} query={trimmedQuery} />
            ) : (
              titleText
            )}
          </span>
        </div>
        <div className="flex shrink-0 items-center gap-2 text-xs text-subtle-foreground">
          <span className="max-w-28 truncate">{workspaceLabel}</span>
          <span className="font-sans tabular-nums">{timestamp}</span>
        </div>
      </div>

      {isMessageHit && (
        <p className="line-clamp-2 pl-0.5 text-sm text-muted-foreground">
          <HighlightedSnippet text={hit.snippet} query={trimmedQuery} />
        </p>
      )}
    </Pressable>
  );
}

// Renders one selectable workspace file/directory search match row.
export function WorkspaceFileHitRow({
  entry,
  listboxId,
  linearIndex,
  isSelected,
  trimmedQuery,
  onHover,
  onSelect,
}: {
  entry: WorkspaceFileEntry;
  listboxId: string;
  linearIndex: number;
  isSelected: boolean;
  trimmedQuery: string;
  onHover: (index: number) => void;
  onSelect: (entry: WorkspaceFileEntry) => void;
}) {
  return (
    <Pressable
      id={`${listboxId}-option-${linearIndex}`}
      type="button"
      role="option"
      aria-selected={isSelected}
      data-testid="command-palette-file-hit"
      data-search-index={linearIndex}
      data-relative-path={entry.relativePath}
      onMouseEnter={() => onHover(linearIndex)}
      onClick={() => onSelect(entry)}
      className={cn(
        "flex min-h-8 w-full items-center justify-between gap-2 rounded-xl px-2.5 py-1.5 text-left transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
        isSelected
          ? "bg-menu-hover text-foreground"
          : "text-foreground hover:bg-menu-hover",
      )}
    >
      <div className="flex min-w-0 flex-1 items-center gap-2">
        <WorkspaceFileIcon
          name={entry.label}
          kind={entry.kind}
          className="size-4 shrink-0"
        />
        <span className="min-w-0 truncate text-base font-normal text-foreground">
          <HighlightedSnippet text={entry.label} query={trimmedQuery} />
        </span>
      </div>
      <span className="max-w-56 shrink-0 truncate font-mono text-xs text-subtle-foreground">
        <HighlightedSnippet text={entry.relativePath} query={trimmedQuery} />
      </span>
    </Pressable>
  );
}

// Renders grouped command palette actions, workspaces, settings sections, thread hits, and workspace file hits.
export function CommandPaletteResultsList({
  listboxId,
  groupedCommands,
  groupedHits,
  fileHits = [],
  shouldSearchThreads,
  threadSearchError = null,
  trimmedQuery,
  activeSelectedIndex,
  onHover,
  onSelectHit,
  onSelectFile,
}: {
  listboxId: string;
  groupedCommands: GroupedCommandPaletteEntries;
  groupedHits: GroupedThreadSearchHits;
  fileHits?: readonly WorkspaceFileEntry[];
  shouldSearchThreads: boolean;
  threadSearchError?: string | null;
  trimmedQuery: string;
  activeSelectedIndex: number;
  onHover: (index: number) => void;
  onSelectHit: (hit: ThreadSearchHit) => void;
  onSelectFile?: (entry: WorkspaceFileEntry) => void;
}) {
  const { t } = useTranslation();
  const workspacesOffset = groupedCommands.actions.length;
  const settingsOffset = workspacesOffset + groupedCommands.workspaces.length;
  const hitsOffset = settingsOffset + groupedCommands.settings.length;
  const filesOffset = hitsOffset + groupedHits.flatHits.length;

  return (
    <div className="flex flex-col gap-2">
      {groupedCommands.actions.length > 0 && (
        <div
          data-testid="command-palette-group-actions"
          className="flex flex-col gap-0.5"
        >
          <div className="px-2.5 py-1.5 text-sm font-medium text-muted-foreground">
            {t("threadSearch.commandsHeading")}
          </div>
          {groupedCommands.actions.map((entry, idx) => (
            <CommandPaletteEntryRow
              key={entry.id}
              entry={entry}
              listboxId={listboxId}
              linearIndex={idx}
              isSelected={idx === activeSelectedIndex}
              query={trimmedQuery}
              onHover={onHover}
            />
          ))}
        </div>
      )}

      {groupedCommands.workspaces.length > 0 && (
        <div
          data-testid="command-palette-group-workspaces"
          className="flex flex-col gap-0.5"
        >
          <div className="px-2.5 py-1.5 text-sm font-medium text-muted-foreground">
            {t("threadSearch.workspacesHeading")}
          </div>
          {groupedCommands.workspaces.map((entry, idx) => (
            <CommandPaletteEntryRow
              key={entry.id}
              entry={entry}
              listboxId={listboxId}
              linearIndex={workspacesOffset + idx}
              isSelected={workspacesOffset + idx === activeSelectedIndex}
              query={trimmedQuery}
              onHover={onHover}
            />
          ))}
        </div>
      )}

      {groupedCommands.settings.length > 0 && (
        <div
          data-testid="command-palette-group-settings"
          className="flex flex-col gap-0.5"
        >
          <div className="px-2.5 py-1.5 text-sm font-medium text-muted-foreground">
            {t("threadSearch.settingsHeading")}
          </div>
          {groupedCommands.settings.map((entry, idx) => (
            <CommandPaletteEntryRow
              key={entry.id}
              entry={entry}
              listboxId={listboxId}
              linearIndex={settingsOffset + idx}
              isSelected={settingsOffset + idx === activeSelectedIndex}
              query={trimmedQuery}
              onHover={onHover}
            />
          ))}
        </div>
      )}

      {!shouldSearchThreads && groupedHits.flatHits.length > 0 && (
        <div className="flex flex-col gap-0.5">
          <div className="px-2.5 py-1.5 text-sm font-medium text-muted-foreground">
            {t("threadSearch.recentHeading")}
          </div>
          {groupedHits.flatHits.map((hit, idx) => (
            <ThreadSearchHitRow
              key={searchHitKey(hit)}
              hit={hit}
              listboxId={listboxId}
              linearIndex={hitsOffset + idx}
              isSelected={hitsOffset + idx === activeSelectedIndex}
              hasQuery={false}
              trimmedQuery=""
              onHover={onHover}
              onSelect={onSelectHit}
            />
          ))}
        </div>
      )}

      {shouldSearchThreads && threadSearchError && (
        <StatusAlert
          data-testid="thread-search-inline-error"
          tone="destructive"
          density="compact"
          description={threadSearchError}
          className="mx-2 my-1"
        />
      )}

      {shouldSearchThreads && groupedHits.titleHits.length > 0 && (
        <div
          data-testid="thread-search-group-title"
          className="flex flex-col gap-0.5"
        >
          <div className="px-2.5 py-1.5 text-sm font-medium text-muted-foreground">
            {t("threadSearch.titleMatchesHeading")}
          </div>
          {groupedHits.titleHits.map((hit, idx) => (
            <ThreadSearchHitRow
              key={searchHitKey(hit)}
              hit={hit}
              listboxId={listboxId}
              linearIndex={hitsOffset + idx}
              isSelected={hitsOffset + idx === activeSelectedIndex}
              hasQuery={true}
              trimmedQuery={trimmedQuery}
              onHover={onHover}
              onSelect={onSelectHit}
            />
          ))}
        </div>
      )}

      {shouldSearchThreads && groupedHits.messageHits.length > 0 && (
        <div
          data-testid="thread-search-group-messages"
          className="flex flex-col gap-0.5"
        >
          <div className="px-2.5 py-1.5 text-sm font-medium text-muted-foreground">
            {t("threadSearch.messageMatchesHeading")}
          </div>
          {groupedHits.messageHits.map((hit, idx) => (
            <ThreadSearchHitRow
              key={searchHitKey(hit)}
              hit={hit}
              listboxId={listboxId}
              linearIndex={hitsOffset + groupedHits.titleHits.length + idx}
              isSelected={
                hitsOffset + groupedHits.titleHits.length + idx ===
                activeSelectedIndex
              }
              hasQuery={true}
              trimmedQuery={trimmedQuery}
              onHover={onHover}
              onSelect={onSelectHit}
            />
          ))}
        </div>
      )}

      {shouldSearchThreads && fileHits.length > 0 && onSelectFile && (
        <div
          data-testid="command-palette-group-files"
          className="flex flex-col gap-0.5"
        >
          <div className="px-2.5 py-1.5 text-sm font-medium text-muted-foreground">
            {t("threadSearch.filesHeading")}
          </div>
          {fileHits.map((entry, idx) => (
            <WorkspaceFileHitRow
              key={entry.relativePath}
              entry={entry}
              listboxId={listboxId}
              linearIndex={filesOffset + idx}
              isSelected={filesOffset + idx === activeSelectedIndex}
              trimmedQuery={trimmedQuery}
              onHover={onHover}
              onSelect={onSelectFile}
            />
          ))}
        </div>
      )}
    </div>
  );
}
