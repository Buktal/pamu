/**
 * Renders the compact two-row sidebar filter strip (status pills + custom tag pills)
 * and the clear-filter empty state when active filters exclude all threads.
 */

import { cn } from "cn";
import { RotateCcw } from "lucide-react";
import { useTranslation } from "react-i18next";
import { Button, Pressable } from "@/components/Button";
import type {
  SidebarStatusFilter,
  SidebarTagSummary,
} from "@/features/workspace/workspaceUtils";

const STATUS_FILTERS: ReadonlyArray<{
  id: SidebarStatusFilter;
  labelKey:
    | "sidebar.filterAll"
    | "sidebar.filterRunning"
    | "sidebar.filterWaiting"
    | "sidebar.filterUnread"
    | "sidebar.filterPinned";
  dotClassName?: string;
}> = [
  { id: "all", labelKey: "sidebar.filterAll" },
  {
    id: "running",
    labelKey: "sidebar.filterRunning",
    dotClassName: "bg-info",
  },
  {
    id: "waiting",
    labelKey: "sidebar.filterWaiting",
    dotClassName: "bg-warning",
  },
  {
    id: "unread",
    labelKey: "sidebar.filterUnread",
    dotClassName: "bg-success",
  },
  { id: "pinned", labelKey: "sidebar.filterPinned" },
];

export interface SidebarFilterStripProps {
  statusFilter: SidebarStatusFilter;
  tagFilter: string | null;
  availableTags: readonly SidebarTagSummary[];
  onChangeStatusFilter: (next: SidebarStatusFilter) => void;
  onChangeTagFilter: (next: string | null) => void;
}

// Renders compact horizontally scrollable status and custom-tag filter pills below the Workspaces header.
export function SidebarFilterStrip({
  statusFilter,
  tagFilter,
  availableTags,
  onChangeStatusFilter,
  onChangeTagFilter,
}: SidebarFilterStripProps) {
  const { t } = useTranslation();
  const normalizedTagFilter = tagFilter?.trim().toLowerCase() ?? null;
  const showTagRow = availableTags.length > 0 || normalizedTagFilter !== null;

  return (
    <div
      data-testid="sidebar-filter-strip"
      className="flex shrink-0 flex-col gap-1 px-2.5 pb-2"
    >
      <fieldset
        aria-label={t("sidebar.filterStatusGroupAria")}
        className="m-0 flex min-w-0 items-center gap-1 overflow-x-auto border-0 p-0 [scrollbar-width:none] [&::-webkit-scrollbar]:hidden"
      >
        {STATUS_FILTERS.map((item) => {
          const active = statusFilter === item.id;
          return (
            <Pressable
              key={item.id}
              type="button"
              data-testid={`sidebar-filter-status-${item.id}`}
              aria-pressed={active}
              onClick={() => onChangeStatusFilter(item.id)}
              className={cn(
                "inline-flex h-6 shrink-0 items-center gap-1.5 rounded-full px-2.5 text-xs transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
                active
                  ? "bg-primary-surface font-medium text-primary-surface-foreground"
                  : "font-normal text-muted-foreground hover:bg-sidebar-accent hover:text-foreground",
              )}
            >
              {item.dotClassName ? (
                <span
                  aria-hidden="true"
                  className={cn(
                    "size-1.5 shrink-0 rounded-full",
                    item.dotClassName,
                  )}
                />
              ) : null}
              <span>{t(item.labelKey)}</span>
            </Pressable>
          );
        })}
      </fieldset>

      {showTagRow ? (
        <fieldset
          aria-label={t("sidebar.filterTagsGroupAria")}
          className="m-0 flex min-w-0 items-center gap-1 overflow-x-auto border-0 p-0 [scrollbar-width:none] [&::-webkit-scrollbar]:hidden"
        >
          {availableTags.map((tag) => {
            const active = normalizedTagFilter === tag.key;
            return (
              <Pressable
                key={tag.key}
                type="button"
                data-testid={`sidebar-filter-tag-${tag.key}`}
                aria-pressed={active}
                onClick={() => onChangeTagFilter(active ? null : tag.label)}
                className={cn(
                  "inline-flex h-5.5 max-w-32 shrink-0 items-center rounded-full border px-2 text-xs transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
                  active
                    ? "border-primary/40 bg-primary-surface font-medium text-primary-surface-foreground"
                    : "border-border/70 bg-surface-recessed/70 font-normal text-muted-foreground hover:bg-sidebar-accent hover:text-foreground",
                )}
              >
                <span className="truncate">#{tag.label}</span>
              </Pressable>
            );
          })}
        </fieldset>
      ) : null}
    </div>
  );
}

// Renders the quiet empty state with a Clear filters action when active filters match no threads.
export function SidebarFilteredEmptyState({
  onClearFilters,
}: {
  onClearFilters: () => void;
}) {
  const { t } = useTranslation();
  return (
    <div
      data-testid="sidebar-filtered-empty"
      className="mx-3 my-4 flex flex-col items-start gap-2 rounded-lg border border-border/60 bg-surface-recessed/60 p-3"
    >
      <div className="flex flex-col gap-0.5">
        <span className="text-sm font-medium text-foreground">
          {t("sidebar.filterEmptyTitle")}
        </span>
        <span className="text-xs text-muted-foreground">
          {t("sidebar.filterEmptyDescription")}
        </span>
      </div>
      <Button
        type="button"
        variant="outline"
        size="xs"
        data-testid="sidebar-clear-filters-button"
        onClick={onClearFilters}
        className="gap-1.5"
      >
        <RotateCcw className="size-3" />
        <span>{t("sidebar.clearFilters")}</span>
      </Button>
    </div>
  );
}
