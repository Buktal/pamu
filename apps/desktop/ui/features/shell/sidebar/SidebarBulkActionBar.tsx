/**
 * Renders the sticky elevated bulk action bar at the bottom of the sidebar
 * during multi-select mode (selected count, select-all toggle, Archive, Tag, Delete, Cancel).
 */

import { Archive, CheckSquare, Square, Tag, Trash2, X } from "lucide-react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/Button";

export interface SidebarBulkActionBarProps {
  selectedCount: number;
  visibleCount: number;
  allVisibleSelected: boolean;
  busy?: boolean;
  onToggleSelectAll: () => void;
  onArchive: () => void;
  onEditTags: () => void;
  onDelete: () => void;
  onCancel: () => void;
}

// Sticky bulk action bar rendered above ShellSidebarFooter when sidebar selection mode is active.
export function SidebarBulkActionBar({
  selectedCount,
  visibleCount,
  allVisibleSelected,
  busy = false,
  onToggleSelectAll,
  onArchive,
  onEditTags,
  onDelete,
  onCancel,
}: SidebarBulkActionBarProps) {
  const { t } = useTranslation();
  const hasSelection = selectedCount > 0;

  return (
    <section
      aria-label={t("sidebar.selectedCount", { count: selectedCount })}
      data-testid="sidebar-bulk-action-bar"
      className="mx-2 mb-2 flex shrink-0 flex-col gap-1.5 rounded-xl border border-border bg-popover p-2 shadow-sm"
    >
      <div className="flex items-center justify-between gap-1">
        <div className="flex min-w-0 items-center gap-1.5">
          <Button
            type="button"
            variant="ghost"
            size="icon-xs"
            data-testid="sidebar-bulk-select-all"
            disabled={visibleCount === 0 || busy}
            aria-label={
              allVisibleSelected
                ? t("sidebar.clearSelection")
                : t("sidebar.selectAllVisible")
            }
            title={
              allVisibleSelected
                ? t("sidebar.clearSelection")
                : t("sidebar.selectAllVisible")
            }
            onClick={onToggleSelectAll}
            className="text-muted-foreground hover:text-foreground"
          >
            {allVisibleSelected ? (
              <CheckSquare className="size-3.5 text-primary" />
            ) : (
              <Square className="size-3.5" />
            )}
          </Button>
          <span
            data-testid="sidebar-bulk-selected-count"
            className="truncate text-xs font-medium text-foreground tabular-nums"
          >
            {t("sidebar.selectedCount", { count: selectedCount })}
          </span>
        </div>

        <Button
          type="button"
          variant="ghost"
          size="icon-xs"
          data-testid="sidebar-bulk-cancel"
          aria-label={t("sidebar.bulkCancel")}
          title={t("sidebar.bulkCancel")}
          disabled={busy}
          onClick={onCancel}
          className="text-muted-foreground hover:text-foreground"
        >
          <X className="size-3.5" />
        </Button>
      </div>

      <div className="grid grid-cols-3 gap-1">
        <Button
          type="button"
          variant="outline"
          size="xs"
          data-testid="sidebar-bulk-archive"
          disabled={!hasSelection || busy}
          onClick={onArchive}
          className="h-7 gap-1 px-1.5 text-xs"
        >
          <Archive className="size-3 shrink-0" />
          <span className="truncate">{t("sidebar.bulkArchive")}</span>
        </Button>
        <Button
          type="button"
          variant="outline"
          size="xs"
          data-testid="sidebar-bulk-tag"
          disabled={!hasSelection || busy}
          onClick={onEditTags}
          className="h-7 gap-1 px-1.5 text-xs"
        >
          <Tag className="size-3 shrink-0" />
          <span className="truncate">{t("sidebar.bulkTag")}</span>
        </Button>
        <Button
          type="button"
          variant="outline"
          size="xs"
          data-testid="sidebar-bulk-delete"
          disabled={!hasSelection || busy}
          onClick={onDelete}
          className="h-7 gap-1 border-destructive/30 px-1.5 text-xs text-destructive-surface-foreground hover:bg-destructive-surface hover:text-destructive-surface-foreground"
        >
          <Trash2 className="size-3 shrink-0" />
          <span className="truncate">{t("sidebar.bulkDelete")}</span>
        </Button>
      </div>
    </section>
  );
}
