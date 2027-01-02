/**
 * Compact two-row sidebar filter strip below the Workspaces header.
 * Row 1: status filter pills (All, Running, Waiting, Unread, Pinned).
 * Row 2: active custom tag pills (#tag) collected from active threads.
 */

import { cn } from "cn";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/Button";
import type {
  SidebarStatusFilter,
  SidebarTagSummary,
} from "./sidebarFilterUtils";

const STATUS_OPTIONS: ReadonlyArray<{
  id: SidebarStatusFilter;
  labelKey:
    | "sidebar.filterAll"
    | "sidebar.filterRunning"
    | "sidebar.filterWaiting"
    | "sidebar.filterUnread"
    | "sidebar.filterPinned";
}> = [
  { id: "all", labelKey: "sidebar.filterAll" },
  { id: "running", labelKey: "sidebar.filterRunning" },
  { id: "waiting", labelKey: "sidebar.filterWaiting" },
  { id: "unread", labelKey: "sidebar.filterUnread" },
  { id: "pinned", labelKey: "sidebar.filterPinned" },
];

export interface SidebarFilterBarProps {
  statusFilter: SidebarStatusFilter;
  availableTags: readonly SidebarTagSummary[];
  selectedTagKeys: ReadonlySet<string>;
  onChangeStatusFilter: (next: SidebarStatusFilter) => void;
  onToggleTagFilter: (tagKey: string) => void;
}

// Renders compact status and tag filter pills directly under the sidebar Workspaces header.
export function SidebarFilterBar({
  statusFilter,
  availableTags,
  selectedTagKeys,
  onChangeStatusFilter,
  onToggleTagFilter,
}: SidebarFilterBarProps) {
  const { t } = useTranslation();

  return (
    <div
      data-testid="sidebar-filter-bar"
      className="flex shrink-0 flex-col gap-1.5 px-2.5 pb-2"
    >
      <fieldset
        aria-label={t("sidebar.statusFilterGroup")}
        className="m-0 flex flex-wrap items-center gap-1 border-0 p-0"
      >
        {STATUS_OPTIONS.map((option) => {
          const active = statusFilter === option.id;
          return (
            <Button
              key={option.id}
              type="button"
              variant="ghost"
              size="xs"
              data-testid={`sidebar-filter-status-${option.id}`}
              aria-pressed={active}
              onClick={() => onChangeStatusFilter(option.id)}
              className={cn(
                "h-6 rounded-full border px-2 text-xs font-normal transition-colors",
                active
                  ? "border-border bg-selected font-medium text-foreground hover:bg-selected"
                  : "border-transparent bg-sidebar-accent/55 text-muted-foreground hover:bg-sidebar-accent hover:text-foreground",
              )}
            >
              {t(option.labelKey)}
            </Button>
          );
        })}
      </fieldset>

      {availableTags.length > 0 && (
        <fieldset
          aria-label={t("sidebar.tagFilterGroup")}
          className="m-0 flex flex-wrap items-center gap-1 border-0 p-0"
        >
          {availableTags.map((tag) => {
            const active = selectedTagKeys.has(tag.key);
            return (
              <Button
                key={tag.key}
                type="button"
                variant="ghost"
                size="xs"
                data-testid={`sidebar-filter-tag-${tag.key}`}
                aria-pressed={active}
                onClick={() => onToggleTagFilter(tag.key)}
                className={cn(
                  "h-5.5 max-w-32 rounded-md border px-1.5 text-xs font-normal transition-colors",
                  active
                    ? "border-primary/40 bg-primary/12 font-medium text-primary hover:bg-primary/15"
                    : "border-border/60 bg-transparent text-muted-foreground hover:bg-sidebar-accent hover:text-foreground",
                )}
              >
                <span className="truncate">#{tag.label}</span>
              </Button>
            );
          })}
        </fieldset>
      )}
    </div>
  );
}
