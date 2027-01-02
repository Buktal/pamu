/**
 * Sticky bottom bulk-action bar shown above the sidebar footer while multi-select mode is active.
 * Provides select-all toggle, selected count, Archive, Tag, Delete, and Cancel controls.
 */

import { Archive, Tag, Trash2, X } from "lucide-react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/Button";
import { AppCheckbox } from "@/components/FormField";

interface SidebarBulkActionBarProps {
  selectedCount: number;
  visibleCount: number;
  allVisibleSelected: boolean;
  someVisibleSelected: boolean;
  busy?: boolean;
  onToggleSelectAll: () => void;
  onArchiveSelected: () => void;
  onTagSelected: () => void;
  onDeleteSelected: () => void;
  onCancel: () => void;
}

// Renders the sticky bottom toolbar for batch-archiving, tagging, or deleting selected sidebar threads.
export function SidebarBulkActionBar({
  selectedCount,
  visibleCount,
  allVisibleSelected,
  someVisibleSelected,
  busy = false,
  onToggleSelectAll,
  onArchiveSelected,
  onTagSelected,
  onDeleteSelected,
  onCancel,
}: SidebarBulkActionBarProps) {
  const { t } = useTranslation();
  const hasSelection = selectedCount > 0;
  const actionsDisabled = !hasSelection || busy;

  return (
    <div
      data-testid="sidebar-bulk-action-bar"
      className="flex shrink-0 flex-col gap-2 border-t border-border/70 bg-surface-recessed/90 px-3 py-2 backdrop-blur-sm"
    >
      <div className="flex items-center justify-between gap-2">
        <div className="flex min-w-0 items-center gap-2 text-xs font-medium text-foreground">
          <AppCheckbox
            data-testid="sidebar-bulk-select-all"
            checked={allVisibleSelected}
            indeterminate={!allVisibleSelected && someVisibleSelected}
            disabled={visibleCount === 0 || busy}
            onCheckedChange={onToggleSelectAll}
            aria-label={t("sidebar.bulkSelectAll")}
          />
          <span className="truncate tabular-nums">
            {t("sidebar.bulkSelectedCount", { count: selectedCount })}
          </span>
        </div>

        <Button
          type="button"
          variant="ghost"
          size="xs"
          data-testid="sidebar-bulk-cancel"
          disabled={busy}
          onClick={onCancel}
          className="h-6 gap-1 px-1.5 text-xs text-muted-foreground hover:text-foreground"
        >
          <X className="size-3" />
          <span>{t("sidebar.bulkCancel")}</span>
        </Button>
      </div>

      <div className="grid grid-cols-3 gap-1.5">
        <Button
          type="button"
          variant="outline"
          size="xs"
          data-testid="sidebar-bulk-archive"
          disabled={actionsDisabled}
          onClick={onArchiveSelected}
          className="h-7 justify-center gap-1 px-2 text-xs"
        >
          <Archive className="size-3.5 shrink-0" />
          <span className="truncate">{t("sidebar.bulkArchive")}</span>
        </Button>

        <Button
          type="button"
          variant="outline"
          size="xs"
          data-testid="sidebar-bulk-tag"
          disabled={actionsDisabled}
          onClick={onTagSelected}
          className="h-7 justify-center gap-1 px-2 text-xs"
        >
          <Tag className="size-3.5 shrink-0" />
          <span className="truncate">{t("sidebar.bulkTag")}</span>
        </Button>

        <Button
          type="button"
          variant="outline"
          size="xs"
          data-testid="sidebar-bulk-delete"
          disabled={actionsDisabled}
          onClick={onDeleteSelected}
          className="h-7 justify-center gap-1 border-destructive/40 px-2 text-xs text-destructive hover:bg-destructive/10 hover:text-destructive"
        >
          <Trash2 className="size-3.5 shrink-0" />
          <span className="truncate">{t("sidebar.bulkDelete")}</span>
        </Button>
      </div>
    </div>
  );
}
