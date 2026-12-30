/**
 * Searchable tab overview popover (`⌄`) anchored at the leading edge of the right side-pane
 * header. Displays all open dynamic tabs with quick close actions and bounded recently-closed
 * tabs with one-click restoration.
 */

import { cn } from "cn";
import {
  Bot,
  ChevronDown,
  FolderTree,
  GitCompareArrows,
  Globe,
  MessageSquareMore,
  Search,
  X,
} from "lucide-react";
import { type ReactNode, useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import { AgentAvatar } from "@/components/agent-avatar";
import { Button, Pressable } from "@/components/Button";
import { WorkspaceFileIcon } from "@/components/file-icon";
import {
  AppPopoverContent,
  AppTooltipContent,
  Tooltip,
  TooltipTrigger,
} from "@/components/Overlays";
import { Input } from "@/components/ui/input";
import { Popover, PopoverTrigger } from "@/components/ui/popover";
import { formatRelativeTime } from "@/lib/format";
import { fuzzyFilter } from "@/lib/fuzzyFilter";
import { isImeComposing } from "@/lib/shortcuts";
import type {
  BrowserSidePaneTab,
  DiffSidePaneTab,
  FileSidePaneTab,
  RecentClosedSidePaneTab,
  SideChatSidePaneTab,
  SubagentSidePaneTab,
} from "@/state";
import {
  resolveOrderedSidePaneTabs,
  type SidePaneTabDescriptor,
  type SidePaneTabVisualKind,
} from "./sidePaneTabCatalog";

export interface SidePaneTabOverviewProps {
  activeSidePaneTabId: string;
  sidePaneTabOrder: readonly string[];
  fileTabs: readonly FileSidePaneTab[];
  diffTabs: readonly DiffSidePaneTab[];
  browserTabs: readonly BrowserSidePaneTab[];
  subagentTabs: readonly SubagentSidePaneTab[];
  sideChatTabs: readonly SideChatSidePaneTab[];
  subagentDirectoryThreadId: string | null;
  builtinTabOpenedAt: Partial<
    Record<"files" | "changes" | "subagent-dir", number>
  >;
  recentClosedTabs: readonly RecentClosedSidePaneTab[];
  renderSubagentTabIcon?: (tab: SubagentSidePaneTab) => ReactNode;
  onSelectTab: (tabId: string) => void;
  onCloseTab: (tabId: string) => void;
  onReopenClosedTab: (closedId: string) => void;
}

// Resolves a compact icon representing an open or recently closed side-pane tab category.
function renderTabCategoryIcon(
  kind: SidePaneTabVisualKind,
  fileName: string,
  subagentIcon?: ReactNode,
): ReactNode {
  if (kind === "files") return <FolderTree className="size-3.5 shrink-0" />;
  if (kind === "changes") {
    return <GitCompareArrows className="size-3.5 shrink-0" />;
  }
  if (kind === "file" || kind === "diff") {
    return (
      <WorkspaceFileIcon
        name={fileName}
        kind="file"
        className="size-3.5 shrink-0"
      />
    );
  }
  if (kind === "browser") return <Globe className="size-3.5 shrink-0" />;
  if (kind === "side-chat") {
    return <MessageSquareMore className="size-3.5 shrink-0" />;
  }
  if (kind === "subagent-dir") {
    return (
      <AgentAvatar color="slate" motionPaused className="size-3.5 shrink-0" />
    );
  }
  return (
    subagentIcon ?? (
      <Bot className="size-3.5 shrink-0 text-info-surface-foreground" />
    )
  );
}

// Renders one open-tab row with an inline relative timestamp that swaps to a close button on hover/focus.
function TabOverviewOpenRow({
  item,
  isActive,
  language,
  renderSubagentTabIcon,
  onSelect,
  onClose,
}: {
  item: SidePaneTabDescriptor;
  isActive: boolean;
  language: string;
  renderSubagentTabIcon?: (tab: SubagentSidePaneTab) => ReactNode;
  onSelect: () => void;
  onClose: () => void;
}) {
  return (
    <div
      className={cn(
        "group flex h-8 items-center gap-1 rounded-lg px-1 transition-colors",
        isActive
          ? "bg-selected text-foreground"
          : "text-foreground hover:bg-hover",
      )}
    >
      <Pressable
        type="button"
        onClick={onSelect}
        className="flex min-w-0 flex-1 items-center gap-2 rounded-lg px-1.5 py-1 text-left text-sm"
      >
        <span className="text-muted-foreground">
          {renderTabCategoryIcon(
            item.kind,
            item.iconFileName ?? item.title,
            item.subagentTab && renderSubagentTabIcon
              ? renderSubagentTabIcon(item.subagentTab)
              : undefined,
          )}
        </span>
        {item.badge && (
          <span className="shrink-0 font-mono text-xs font-semibold text-muted-foreground">
            {item.badge}
          </span>
        )}
        <span className="min-w-0 truncate">{item.title}</span>
      </Pressable>
      <div className="flex shrink-0 items-center justify-end pr-1">
        {item.openedAt !== undefined && (
          <span className="text-xs whitespace-nowrap text-subtle-foreground tabular-nums group-hover:hidden group-focus-within:hidden">
            {formatRelativeTime(item.openedAt, language)}
          </span>
        )}
        <Button
          type="button"
          variant="ghost"
          size="icon-xs"
          data-testid={`side-pane-overview-close-${item.tabId}`}
          aria-label={item.closeAriaLabel}
          onClick={onClose}
          className={cn(
            "shrink-0 text-subtle-foreground hover:text-foreground",
            item.openedAt !== undefined
              ? "size-0 overflow-hidden opacity-0 group-hover:size-5 group-hover:opacity-100 group-focus-within:size-5 group-focus-within:opacity-100"
              : "size-5 opacity-0 transition-opacity group-hover:opacity-100 group-focus-within:opacity-100",
          )}
        >
          <X className="size-3" />
        </Button>
      </div>
    </div>
  );
}

// Renders the searchable dropdown listing open and recently closed right side-pane tabs.
export function SidePaneTabOverview(props: SidePaneTabOverviewProps) {
  const { t, i18n } = useTranslation();
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");

  const openDescriptors = useMemo(
    () => resolveOrderedSidePaneTabs(props, t),
    [props, t],
  );

  const filteredOpen = useMemo(
    () => fuzzyFilter(openDescriptors, query, (item) => item.title),
    [openDescriptors, query],
  );
  const localizedClosed = useMemo(
    () =>
      props.recentClosedTabs.map((entry) => ({
        entry,
        label:
          entry.kind === "files"
            ? t("sidePane.tabFiles")
            : entry.kind === "changes"
              ? t("sidePane.tabChanges")
              : entry.kind === "subagent-dir"
                ? t("subagents.directoryTitle")
                : entry.title,
      })),
    [props.recentClosedTabs, t],
  );
  const filteredClosed = useMemo(
    () => fuzzyFilter(localizedClosed, query, (item) => item.label),
    [localizedClosed, query],
  );

  return (
    <Popover
      open={open}
      onOpenChange={(nextOpen) => {
        setOpen(nextOpen);
        if (!nextOpen) setQuery("");
      }}
    >
      <Tooltip>
        <TooltipTrigger
          render={
            <PopoverTrigger
              render={
                <Button
                  type="button"
                  variant="ghost"
                  size="icon-md"
                  data-testid="side-pane-tab-overview"
                  aria-label={t("sidePane.tabOverview")}
                  className="shrink-0 text-muted-foreground hover:text-foreground"
                />
              }
            >
              <ChevronDown />
            </PopoverTrigger>
          }
        />
        <AppTooltipContent side="bottom">
          <span className="text-sm">{t("sidePane.tabOverview")}</span>
        </AppTooltipContent>
      </Tooltip>

      <AppPopoverContent
        align="start"
        side="bottom"
        sideOffset={6}
        className="w-72 gap-0 overflow-hidden rounded-xl p-0"
      >
        <div className="flex items-center gap-2 rounded-t-xl border-b border-border-subtle px-2.5 py-2 focus-within:ring-2 focus-within:ring-ring/50 focus-within:ring-inset forced-colors:focus-within:outline-2 forced-colors:focus-within:-outline-offset-2 forced-colors:focus-within:outline-solid">
          <Search className="size-3.5 shrink-0 text-subtle-foreground" />
          <Input
            autoFocus
            value={query}
            spellCheck={false}
            autoComplete="off"
            data-testid="side-pane-tab-overview-search"
            placeholder={t("sidePane.searchTabsPlaceholder")}
            aria-label={t("sidePane.searchTabsPlaceholder")}
            onChange={(event) => setQuery(event.target.value)}
            onKeyDown={(event) => {
              if (isImeComposing(event.nativeEvent)) return;
              if (event.key === "Escape" && query.length > 0) {
                event.preventDefault();
                event.stopPropagation();
                setQuery("");
              }
            }}
            className="h-6 min-w-0 flex-1 border-0 bg-transparent px-0 text-sm shadow-none focus-visible:ring-0"
          />
        </div>

        <div className="max-h-80 overflow-y-auto p-1.5">
          {filteredOpen.length > 0 && (
            <div className="flex flex-col gap-0.5">
              <span className="px-2 py-1 text-xs font-medium text-subtle-foreground">
                {t("sidePane.openTabsSection")}
              </span>
              {filteredOpen.map((item) => (
                <TabOverviewOpenRow
                  key={item.tabId}
                  item={item}
                  isActive={item.tabId === props.activeSidePaneTabId}
                  language={i18n.language}
                  renderSubagentTabIcon={props.renderSubagentTabIcon}
                  onSelect={() => {
                    props.onSelectTab(item.tabId);
                    setOpen(false);
                  }}
                  onClose={() => props.onCloseTab(item.tabId)}
                />
              ))}
            </div>
          )}

          {filteredClosed.length > 0 && (
            <div className="mt-1.5 flex flex-col gap-0.5">
              <span className="px-2 py-1 text-xs font-medium text-subtle-foreground">
                {t("sidePane.recentlyClosedSection")}
              </span>
              {filteredClosed.map(({ entry, label }) => (
                <Pressable
                  key={entry.closedId}
                  type="button"
                  data-testid={`side-pane-reopen-${entry.closedId}`}
                  onClick={() => {
                    props.onReopenClosedTab(entry.closedId);
                    setOpen(false);
                  }}
                  className="flex h-8 w-full items-center gap-2 rounded-lg px-2.5 text-left text-sm text-muted-foreground transition-colors hover:bg-hover hover:text-foreground"
                >
                  {renderTabCategoryIcon(entry.kind, entry.title)}
                  <span className="min-w-0 flex-1 truncate">{label}</span>
                  <span className="shrink-0 text-xs text-subtle-foreground tabular-nums">
                    {formatRelativeTime(entry.closedAt, i18n.language)}
                  </span>
                </Pressable>
              ))}
            </div>
          )}

          {filteredOpen.length === 0 && filteredClosed.length === 0 && (
            <p className="px-2 py-6 text-center text-sm text-subtle-foreground">
              {t("sidePane.noMatchingTabs")}
            </p>
          )}
        </div>
      </AppPopoverContent>
    </Popover>
  );
}
