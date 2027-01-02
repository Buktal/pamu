/**
 * Compact status filter pills, active tag filter chips, and clear-filter empty state
 * rendered directly below `SidebarThreadListHeader` in the left navigation rail.
 */

import { cn } from "cn";
import { FilterX, Hash } from "lucide-react";
import { useTranslation } from "react-i18next";
import { Button, Pressable } from "@/components/Button";
import {
  SIDEBAR_STATUS_FILTERS,
  type SidebarStatusFilter,
  type SidebarTagCount,
} from "./sidebarFilterUtils";

const STATUS_LABEL_KEY: Record<
  SidebarStatusFilter,
  | "sidebar.filterAll"
  | "sidebar.filterRunning"
  | "sidebar.filterWaiting"
  | "sidebar.filterUnread"
  | "sidebar.filterPinned"
> = {
  all: "sidebar.filterAll",
  running: "sidebar.filterRunning",
  waiting: "sidebar.filterWaiting",
  unread: "sidebar.filterUnread",
  pinned: "sidebar.filterPinned",
};

interface SidebarFilterStripProps {
  statusFilter: SidebarStatusFilter;
  selectedTagKeys: ReadonlySet<string>;
  tagCounts: readonly SidebarTagCount[];
  onSelectStatus: (status: SidebarStatusFilter) => void;
  onToggleTag: (tagKey: string) => void;
}

// Renders compact status filter pills and optional tag filter chips with counts below the Projects heading.
export function SidebarFilterStrip({
  statusFilter,
  selectedTagKeys,
  tagCounts,
  onSelectStatus,
  onToggleTag,
}: SidebarFilterStripProps) {
  const { t } = useTranslation();

  return (
    <div
      data-testid="sidebar-filter-strip"
      className="flex shrink-0 flex-col gap-1.5 px-3 pb-2"
    >
      <fieldset
        aria-label={t("sidebar.statusFiltersAria")}
        className="m-0 flex flex-wrap items-center gap-1 border-0 p-0"
      >
        {SIDEBAR_STATUS_FILTERS.map((status) => {
          const active = statusFilter === status;
          return (
            <Pressable
              key={status}
              type="button"
              data-testid={`sidebar-status-filter-${status}`}
              aria-pressed={active}
              onClick={() => onSelectStatus(status)}
              className={cn(
                "inline-flex h-6 items-center rounded-md px-2 text-xs font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
                active
                  ? "bg-foreground text-background"
                  : "bg-sidebar-accent/60 text-muted-foreground hover:bg-sidebar-accent hover:text-foreground",
              )}
            >
              {t(STATUS_LABEL_KEY[status])}
            </Pressable>
          );
        })}
      </fieldset>

      {tagCounts.length > 0 && (
        <fieldset
          aria-label={t("sidebar.tagFiltersAria")}
          className="m-0 flex flex-wrap items-center gap-1 border-0 p-0"
        >
          {tagCounts.map((tag) => {
            const active = selectedTagKeys.has(tag.key);
            return (
              <Pressable
                key={tag.key}
                type="button"
                data-testid={`sidebar-tag-filter-${tag.key}`}
                aria-pressed={active}
                onClick={() => onToggleTag(tag.key)}
                className={cn(
                  "inline-flex h-5 max-w-36 items-center gap-1 rounded-md border px-1.5 text-[11px] font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
                  active
                    ? "border-primary/40 bg-primary/15 text-foreground"
                    : "border-border/70 bg-transparent text-muted-foreground hover:border-border hover:bg-sidebar-accent hover:text-foreground",
                )}
              >
                <Hash className="size-2.5 shrink-0 opacity-70" />
                <span className="truncate">{tag.label}</span>
                <span className="shrink-0 text-[10px] tabular-nums opacity-70">
                  {tag.count}
                </span>
              </Pressable>
            );
          })}
        </fieldset>
      )}
    </div>
  );
}

// Renders a compact empty state inside the sidebar scroll viewport when active filters match zero threads.
export function SidebarFilterEmptyState({
  onClearFilters,
}: {
  onClearFilters: () => void;
}) {
  const { t } = useTranslation();

  return (
    <div
      data-testid="sidebar-filter-empty-state"
      className="flex flex-col items-center gap-2 px-4 py-8 text-center"
    >
      <FilterX className="size-5 text-subtle-foreground" />
      <p className="text-sm text-muted-foreground">
        {t("sidebar.filterEmptyTitle")}
      </p>
      <Button
        type="button"
        variant="outline"
        size="xs"
        data-testid="sidebar-clear-filters-button"
        onClick={onClearFilters}
      >
        {t("sidebar.clearFilters")}
      </Button>
    </div>
  );
}
