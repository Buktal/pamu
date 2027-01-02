/**
 * Sticky bottom bulk-action bar shown inside the sidebar while multi-select mode is active.
 * Displays selected count, select-all toggle for visible filtered rows, Archive, Tag, Delete, and Cancel.
 */

import { Archive, CheckSquare, Tag, Trash2, X } from "lucide-react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/Button";
import { AppSpinner } from "@/components/Spinner";

export interface SidebarBulkActionBarProps {
  selectedCount: number;
  visibleCount: number;
  allVisibleSelected: boolean;
  busy?: boolean;
  onToggleSelectAll: () => void;
  onArchiveSelected: () => void;
  onTagSelected: () => void;
  onDeleteSelected: () => void;
  onCancel: () => void;
}

// Renders the sticky elevated bulk-action bar above the sidebar footer during multi-select mode.
export function SidebarBulkActionBar({
  selectedCount,
  visibleCount,
  allVisibleSelected,
  busy = false,
  onToggleSelectAll,
  onArchiveSelected,
  onTagSelected,
  onDeleteSelected,
  onCancel,
}: SidebarBulkActionBarProps) {
  const { t } = useTranslation();
  const actionsDisabled = busy || selectedCount === 0;

  return (
    <section
      data-testid="sidebar-bulk-action-bar"
      aria-label={t("sidebar.bulkActionsLabel")}
      className="mx-2 mb-2 shrink-0 rounded-xl border border-border/80 bg-surface-elevated p-2 shadow-sm"
    >
      <div className="mb-1.5 flex items-center justify-between gap-1.5 px-0.5">
        <span
          data-testid="sidebar-bulk-selected-count"
          className="truncate text-xs font-medium text-foreground tabular-nums"
        >
          {t("sidebar.bulkSelectedCount", { count: selectedCount })}
        </span>
        <div className="flex shrink-0 items-center gap-0.5">
          {visibleCount > 0 && (
            <Button
              type="button"
              variant="ghost"
              size="xs"
              data-testid="sidebar-bulk-select-all"
              disabled={busy}
              onClick={onToggleSelectAll}
              className="h-6 gap-1 px-1.5 text-xs font-normal text-muted-foreground hover:text-foreground"
            >
              <CheckSquare className="size-3" />
              <span>
                {allVisibleSelected
                  ? t("sidebar.bulkDeselectAll")
                  : t("sidebar.bulkSelectAll")}
              </span>
            </Button>
          )}
          <Button
            type="button"
            variant="ghost"
            size="icon-xs"
            data-testid="sidebar-bulk-cancel"
            aria-label={t("sidebar.bulkCancel")}
            disabled={busy}
            onClick={onCancel}
            className="size-6 text-muted-foreground hover:text-foreground"
          >
            <X className="size-3.5" />
          </Button>
        </div>
      </div>

      <div className="flex items-center gap-1">
        <Button
          type="button"
          variant="outline"
          size="xs"
          data-testid="sidebar-bulk-archive"
          disabled={actionsDisabled}
          onClick={onArchiveSelected}
          className="h-7 min-w-0 flex-1 gap-1 px-1.5 text-xs"
        >
          {busy ? (
            <AppSpinner className="size-3 shrink-0" />
          ) : (
            <Archive className="size-3 shrink-0" />
          )}
          <span className="truncate">{t("sidebar.archiveThread")}</span>
        </Button>

        <Button
          type="button"
          variant="outline"
          size="xs"
          data-testid="sidebar-bulk-tag"
          disabled={actionsDisabled}
          onClick={onTagSelected}
          className="h-7 shrink-0 gap-1 px-2 text-xs"
        >
          <Tag className="size-3 shrink-0" />
          <span>{t("sidebar.bulkTagAction")}</span>
        </Button>

        <Button
          type="button"
          variant="outline"
          size="xs"
          data-testid="sidebar-bulk-delete"
          disabled={actionsDisabled}
          onClick={onDeleteSelected}
          className="h-7 min-w-0 flex-1 gap-1 px-1.5 text-xs text-destructive hover:bg-destructive/10 hover:text-destructive"
        >
          <Trash2 className="size-3 shrink-0" />
          <span className="truncate">{t("sidebar.deleteThread")}</span>
        </Button>
      </div>
    </section>
  );
}
