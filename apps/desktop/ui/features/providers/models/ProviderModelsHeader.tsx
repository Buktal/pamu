/**
 * Header toolbar for `ProviderModelsCard`, hosting title, counts, auto-activated search input,
 * optional catalog refresh button, and quick-add toggle.
 */

import { Plus, RefreshCw, Search, X } from "lucide-react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/Button";
import {
  AppInputGroup,
  AppInputGroupInput,
  InputGroupAddon,
  InputGroupButton,
} from "@/components/FormField";
import { AppSpinner } from "@/components/Spinner";
import { handleImeSafeSearchEscape } from "@/lib/ime";

export interface ProviderModelsHeaderProps {
  totalCount: number;
  visibleCount: number;
  shouldShowSearch: boolean;
  searchQuery: string;
  canRefreshCatalog: boolean;
  isLoadingCatalog: boolean;
  isRefreshingCatalog: boolean;
  saving: boolean;
  onSearchChange: (value: string) => void;
  onRefreshCatalog: () => void;
  onToggleAdd: () => void;
}

// Renders the title row and toolbar actions for the per-instance Models card.
export function ProviderModelsHeader({
  totalCount,
  visibleCount,
  shouldShowSearch,
  searchQuery,
  canRefreshCatalog,
  isLoadingCatalog,
  isRefreshingCatalog,
  saving,
  onSearchChange,
  onRefreshCatalog,
  onToggleAdd,
}: ProviderModelsHeaderProps) {
  const { t } = useTranslation();

  return (
    <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border px-4 py-3">
      <div className="flex min-w-0 items-baseline gap-2">
        <h3 className="text-base font-medium text-foreground">
          {t("provider.modelsCardTitle")}
        </h3>
        {totalCount > 0 && (
          <span className="font-mono text-xs tabular-nums text-subtle-foreground">
            {t("provider.modelsCountSummary", {
              total: totalCount,
              visible: visibleCount,
            })}
          </span>
        )}
      </div>
      <div className="flex flex-wrap items-center gap-2">
        {shouldShowSearch && (
          <AppInputGroup className="h-8 w-44 rounded-lg border-input-border bg-input">
            <InputGroupAddon align="inline-start">
              <Search className="size-3.5 text-subtle-foreground" />
            </InputGroupAddon>
            <AppInputGroupInput
              type="text"
              role="searchbox"
              value={searchQuery}
              data-testid="provider-models-search"
              aria-label={t("provider.modelsSearchPlaceholder")}
              placeholder={t("provider.modelsSearchPlaceholder")}
              spellCheck={false}
              autoComplete="off"
              onChange={(event) => onSearchChange(event.target.value)}
              onKeyDown={(event) =>
                handleImeSafeSearchEscape(event, searchQuery, () =>
                  onSearchChange(""),
                )
              }
            />
            {searchQuery && (
              <InputGroupAddon align="inline-end">
                <InputGroupButton
                  size="icon-xs"
                  aria-label={t("provider.modelsClearSearch")}
                  onClick={() => onSearchChange("")}
                >
                  <X className="size-3" />
                </InputGroupButton>
              </InputGroupAddon>
            )}
          </AppInputGroup>
        )}
        {canRefreshCatalog && (
          <Button
            type="button"
            variant="outline"
            size="icon-lg"
            disabled={saving || isLoadingCatalog || isRefreshingCatalog}
            data-testid="provider-models-refresh"
            aria-label={t("provider.modelsRefreshAria")}
            onClick={onRefreshCatalog}
          >
            {isLoadingCatalog || isRefreshingCatalog ? (
              <AppSpinner className="size-4" />
            ) : (
              <RefreshCw />
            )}
          </Button>
        )}
        <Button
          type="button"
          variant="outline"
          size="lg"
          disabled={saving}
          data-testid="provider-models-add-toggle"
          onClick={onToggleAdd}
        >
          <Plus data-icon="inline-start" />
          {t("provider.modelsAddAction")}
        </Button>
      </div>
    </div>
  );
}
