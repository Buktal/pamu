/**
 * Search, sort, and conditional workspace filter toolbar for Settings -> Archive Management.
 * Uses DESIGN.md `AppInputGroup` (with CJK IME-safe Escape clearing) and `AppSelect` dropdowns
 * without decorative icons inside the select triggers.
 */
import type { ArchivedThreadSort } from "@pamu/contracts";
import { cn } from "cn";
import { Search, X } from "lucide-react";
import { useId, useMemo, useRef } from "react";
import { useTranslation } from "react-i18next";
import {
  AppInputGroup,
  AppInputGroupInput,
  AppSelect,
  InputGroupAddon,
  InputGroupButton,
} from "@/components/FormField";
import type { TranslationKey } from "@/i18n";
import { isImeComposing } from "@/lib/shortcuts";
import {
  ARCHIVE_WORKSPACE_FILTER_ALL,
  type ArchiveWorkspaceOption,
  shouldClearSearchOnEscape,
} from "./archiveUtils";

const SORT_OPTIONS: readonly {
  value: ArchivedThreadSort;
  labelKey: TranslationKey;
}[] = [
  { value: "updatedAt", labelKey: "archive.sortUpdated" },
  { value: "createdAt", labelKey: "archive.sortCreated" },
];

export interface ArchiveFiltersToolbarProps {
  query: string;
  sort: ArchivedThreadSort;
  effectiveWorkspaceFilter: string;
  workspaceOptions: readonly ArchiveWorkspaceOption[];
  onQueryChange: (value: string) => void;
  onSortChange: (value: ArchivedThreadSort) => void;
  onWorkspaceFilterChange: (value: string) => void;
}

// Renders the search input, external sort label + AppSelect, and conditional workspace filter.
export function ArchiveFiltersToolbar({
  query,
  sort,
  effectiveWorkspaceFilter,
  workspaceOptions,
  onQueryChange,
  onSortChange,
  onWorkspaceFilterChange,
}: ArchiveFiltersToolbarProps) {
  const { t } = useTranslation();
  const sortId = useId();
  const searchInputRef = useRef<HTMLInputElement>(null);

  const showWorkspaceFilter =
    workspaceOptions.length > 1 ||
    effectiveWorkspaceFilter !== ARCHIVE_WORKSPACE_FILTER_ALL;

  const sortSelectOptions = useMemo(
    () =>
      SORT_OPTIONS.map((option) => ({
        value: option.value,
        label: t(option.labelKey),
        testId: `archive-sort-${option.value}`,
      })),
    [t],
  );

  const workspaceSelectOptions = useMemo(
    () => [
      {
        value: ARCHIVE_WORKSPACE_FILTER_ALL,
        label: t("archive.allWorkspaces"),
        testId: "archive-workspace-all",
      },
      ...workspaceOptions.map((option) => ({
        value: option.id,
        label: (
          <span className="flex w-full min-w-0 items-center justify-between gap-3">
            <span className="min-w-0 truncate">{option.name}</span>
            <span className="shrink-0 font-mono text-xs tabular-nums text-subtle-foreground">
              {option.count}
            </span>
          </span>
        ),
        testId: `archive-workspace-option-${option.id}`,
      })),
    ],
    [t, workspaceOptions],
  );

  // Clears the search text on non-composing Escape without closing the Settings overlay.
  const handleSearchKeyDown = (
    event: React.KeyboardEvent<HTMLInputElement>,
  ) => {
    if (event.defaultPrevented) return;
    if (isImeComposing(event.nativeEvent)) {
      if (event.key === "Escape" || event.key === "Process") {
        event.stopPropagation();
      }
      return;
    }
    if (shouldClearSearchOnEscape(event.nativeEvent, query)) {
      event.preventDefault();
      event.stopPropagation();
      onQueryChange("");
    }
  };

  return (
    <div
      data-testid="archive-filters"
      className={cn(
        "grid min-w-0 grid-cols-1 gap-2 sm:grid-cols-2",
        showWorkspaceFilter
          ? "lg:grid-cols-[minmax(0,1fr)_auto_minmax(0,13rem)]"
          : "lg:grid-cols-[minmax(0,1fr)_auto]",
      )}
    >
      <AppInputGroup
        className={cn(
          "h-8 rounded-lg sm:col-span-2 lg:col-span-1",
          !showWorkspaceFilter && "sm:col-span-1",
        )}
      >
        <InputGroupAddon align="inline-start">
          <Search className="size-4 text-subtle-foreground" />
        </InputGroupAddon>
        <AppInputGroupInput
          ref={searchInputRef}
          type="text"
          role="searchbox"
          spellCheck={false}
          autoComplete="off"
          data-testid="archive-search"
          value={query}
          onChange={(event) => onQueryChange(event.target.value)}
          onKeyDown={handleSearchKeyDown}
          placeholder={t("archive.searchPlaceholder")}
          aria-label={t("archive.searchPlaceholder")}
        />
        {query.length > 0 && (
          <InputGroupAddon align="inline-end">
            <InputGroupButton
              size="icon-xs"
              aria-label={t("sidebar.clearSearch")}
              onClick={() => {
                onQueryChange("");
                searchInputRef.current?.focus();
              }}
              className="text-subtle-foreground hover:bg-surface-hover hover:text-foreground"
            >
              <X className="size-3" />
            </InputGroupButton>
          </InputGroupAddon>
        )}
      </AppInputGroup>

      <div className="flex min-w-0 items-center justify-end gap-2">
        <label
          htmlFor={sortId}
          className="shrink-0 text-sm text-muted-foreground"
        >
          {t("archive.sortLabel")}
        </label>
        <AppSelect
          id={sortId}
          value={sort}
          onValueChange={onSortChange}
          options={sortSelectOptions}
          ariaLabel={t("archive.sortLabel")}
          testId="archive-sort"
          triggerClassName="w-36"
        />
      </div>

      {showWorkspaceFilter && (
        <AppSelect
          value={effectiveWorkspaceFilter}
          onValueChange={onWorkspaceFilterChange}
          options={workspaceSelectOptions}
          ariaLabel={t("archive.workspaceFilterLabel")}
          testId="archive-workspace-filter"
          triggerClassName="w-full"
          popupClassName="min-w-56"
        />
      )}
    </div>
  );
}
