/**
 * Grouped model row list (Favorites / All) and empty/no-match states for `ProviderModelsCard`.
 */

import type { CustomModelConfig } from "@pamu/contracts";
import { Fragment } from "react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/Button";
import { CustomModelInlineEditor } from "./CustomModelInlineEditor";
import {
  normalizeModelKey,
  type ProviderModelRowItem,
} from "./modelListHelpers";
import { ProviderModelRow } from "./ProviderModelRow";

export interface ProviderModelsListProps {
  allRows: readonly ProviderModelRowItem[];
  visibleRows: readonly ProviderModelRowItem[];
  isLoadingCatalog: boolean;
  isFiltering: boolean;
  editingModelId: string | null;
  saving: boolean;
  onClearSearch: () => void;
  onToggleFavorite: (modelId: string, favorite: boolean) => void;
  onToggleVisible: (modelId: string, visible: boolean) => void;
  onEditCustom: (modelId: string) => void;
  onDeleteCustom: (modelId: string) => void;
  onSaveEdit: (originalId: string, next: CustomModelConfig) => Promise<void>;
  onCancelEdit: () => void;
}

// Renders empty, no-match, or grouped model rows with inline editing for custom models.
export function ProviderModelsList({
  allRows,
  visibleRows,
  isLoadingCatalog,
  isFiltering,
  editingModelId,
  saving,
  onClearSearch,
  onToggleFavorite,
  onToggleVisible,
  onEditCustom,
  onDeleteCustom,
  onSaveEdit,
  onCancelEdit,
}: ProviderModelsListProps) {
  const { t } = useTranslation();

  if (allRows.length === 0) {
    return (
      <div
        data-testid="provider-models-empty"
        className="px-4 py-6 text-center text-sm text-subtle-foreground"
      >
        {isLoadingCatalog
          ? t("provider.modelsLoading")
          : t("provider.modelsEmpty")}
      </div>
    );
  }

  if (visibleRows.length === 0 && isFiltering) {
    return (
      <div className="flex items-center justify-between px-4 py-5 text-sm text-subtle-foreground">
        <span>{t("provider.modelsNoMatch")}</span>
        <Button type="button" variant="ghost" size="sm" onClick={onClearSearch}>
          {t("provider.modelsClearSearch")}
        </Button>
      </div>
    );
  }

  const hasFavorites = visibleRows.some((item) => item.isFavorite);

  return (
    <div className="flex flex-col divide-y divide-border-subtle">
      {visibleRows.map((row, index) => {
        const prev = visibleRows[index - 1];
        const showGroupLabel =
          hasFavorites && (index === 0 || prev?.isFavorite !== row.isFavorite);
        const isEditing =
          row.isCustom &&
          row.customEntry !== null &&
          editingModelId !== null &&
          normalizeModelKey(editingModelId) === normalizeModelKey(row.id);

        return (
          <Fragment key={row.id}>
            {showGroupLabel && (
              <div className="bg-surface/50 px-4 py-1.5 text-xs font-medium text-subtle-foreground">
                {row.isFavorite
                  ? t("provider.modelsGroupFavorites")
                  : t("provider.modelsGroupAll")}
              </div>
            )}
            <div className="flex flex-col">
              <ProviderModelRow
                row={row}
                busy={saving}
                onToggleFavorite={onToggleFavorite}
                onToggleVisible={onToggleVisible}
                onEditCustom={onEditCustom}
                onDeleteCustom={onDeleteCustom}
              />
              {isEditing && row.customEntry && (
                <CustomModelInlineEditor
                  entry={row.customEntry}
                  allRows={allRows}
                  saving={saving}
                  onSave={onSaveEdit}
                  onCancel={onCancelEdit}
                />
              )}
            </div>
          </Fragment>
        );
      })}
    </div>
  );
}
