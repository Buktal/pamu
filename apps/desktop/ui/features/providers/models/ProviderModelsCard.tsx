/**
 * Dedicated Settings -> Agent Management -> Models card (`SettingsCard`).
 * Combines CLI-discovered models with structured user-defined custom models, auto-activates search
 * and folding past 8 models, supports continuous Enter-to-add, inline capability editing,
 * favorite pinning, and chat-picker visibility switches persisted immediately via `onUpdate`.
 */

import type {
  CustomModelConfig,
  ModelInfo,
  ProviderInstanceConfig,
  UpdateProviderInstanceInput,
} from "@pamu/contracts";
import { AlertCircle, ChevronDown, ChevronUp } from "lucide-react";
import { useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/Button";
import { SettingsCard } from "@/components/SettingsLayout";
import { StatusAlert } from "@/components/StatusAlert";
import { localizeProviderAuthDetail } from "@/features/providers/status/localizeProviderProbe";
import {
  AUTO_FOLD_MODEL_THRESHOLD,
  buildDeletedModelPatch,
  buildEditedModelPatch,
  buildQuickAddModelPatch,
  filterAndFoldModelRows,
  mergeProviderModelRows,
  normalizeModelKey,
  toggleModelPreferenceId,
  validateNewCustomModelId,
} from "./modelListHelpers";
import { ProviderModelsHeader } from "./ProviderModelsHeader";
import { ProviderModelsList } from "./ProviderModelsList";
import { ProviderModelsQuickAdd } from "./ProviderModelsQuickAdd";

interface ProviderModelsCardViewProps {
  instance: ProviderInstanceConfig;
  discoveredModels: readonly ModelInfo[];
  isLoadingCatalog: boolean;
  isRefreshingCatalog: boolean;
  canRefreshCatalog: boolean;
  catalogError?: string | null;
  saving: boolean;
  onRefreshCatalog: () => void;
  onUpdate: (
    input: UpdateProviderInstanceInput,
  ) => Promise<ProviderInstanceConfig | null>;
}

// Pure Models card view (exported separately for deterministic SSR unit testing).
export function ProviderModelsCardView({
  instance,
  discoveredModels,
  isLoadingCatalog,
  isRefreshingCatalog,
  canRefreshCatalog,
  catalogError = null,
  saving,
  onRefreshCatalog,
  onUpdate,
}: ProviderModelsCardViewProps) {
  const { t } = useTranslation();
  const [searchQuery, setSearchQuery] = useState("");
  const [showAll, setShowAll] = useState(false);
  const [adding, setAdding] = useState(false);
  const [newModelId, setNewModelId] = useState("");
  const [addError, setAddError] =
    useState<ReturnType<typeof validateNewCustomModelId>>(null);
  const [editingModelId, setEditingModelId] = useState<string | null>(null);
  const [mutating, setMutating] = useState(false);
  const quickAddRef = useRef<HTMLInputElement>(null);
  const busy = saving || mutating;

  const allRows = mergeProviderModelRows({ instance, discoveredModels });
  const visibleCount = allRows.filter((row) => !row.isHidden).length;
  const { visible, hiddenFoldCount, shouldShowSearch, isFiltering } =
    filterAndFoldModelRows({ rows: allRows, query: searchQuery, showAll });

  const runMutation = async (
    patch: UpdateProviderInstanceInput,
  ): Promise<boolean> => {
    if (busy) return false;
    setMutating(true);
    try {
      return Boolean(await onUpdate(patch));
    } finally {
      setMutating(false);
    }
  };

  const handleQuickAdd = async () => {
    if (busy) return;
    const problem = validateNewCustomModelId(
      newModelId,
      allRows,
      instance.config.customModels.length,
    );
    if (problem) {
      setAddError(problem);
      return;
    }
    if (await runMutation(buildQuickAddModelPatch(instance, newModelId))) {
      setNewModelId("");
      setAddError(null);
      if (allRows.length >= AUTO_FOLD_MODEL_THRESHOLD && !showAll) {
        setShowAll(true);
      }
      if (typeof requestAnimationFrame === "function") {
        requestAnimationFrame(() => quickAddRef.current?.focus());
      } else {
        quickAddRef.current?.focus();
      }
    }
  };

  const handleSaveEdit = async (
    originalId: string,
    next: CustomModelConfig,
  ) => {
    if (await runMutation(buildEditedModelPatch(instance, originalId, next))) {
      setEditingModelId(null);
    }
  };

  const handleDeleteCustom = (modelId: string) => {
    if (busy) return;
    const key = normalizeModelKey(modelId);
    if (editingModelId && normalizeModelKey(editingModelId) === key) {
      setEditingModelId(null);
    }
    void runMutation(buildDeletedModelPatch(instance, modelId));
  };

  const showFoldToggle =
    hiddenFoldCount > 0 ||
    (showAll && allRows.length > AUTO_FOLD_MODEL_THRESHOLD && !isFiltering);

  return (
    <SettingsCard testId="provider-models-card" divided={false}>
      <ProviderModelsHeader
        totalCount={allRows.length}
        visibleCount={visibleCount}
        shouldShowSearch={shouldShowSearch}
        searchQuery={searchQuery}
        canRefreshCatalog={canRefreshCatalog}
        isLoadingCatalog={isLoadingCatalog}
        isRefreshingCatalog={isRefreshingCatalog}
        saving={busy}
        onSearchChange={setSearchQuery}
        onRefreshCatalog={onRefreshCatalog}
        onToggleAdd={() => {
          setAdding((prev) => {
            const next = !prev;
            if (next) setEditingModelId(null);
            return next;
          });
          setAddError(null);
        }}
      />
      {adding && (
        <ProviderModelsQuickAdd
          inputRef={quickAddRef}
          value={newModelId}
          error={addError}
          saving={busy}
          onChange={(val) => {
            setNewModelId(val);
            if (addError) setAddError(null);
          }}
          onSubmit={() => void handleQuickAdd()}
          onCancel={() => {
            setAdding(false);
            setAddError(null);
          }}
        />
      )}
      {catalogError && (
        <div className="border-b border-border-subtle px-4 py-3">
          <StatusAlert
            tone="destructive"
            density="compact"
            data-testid="provider-models-error"
            icon={<AlertCircle />}
            description={localizeProviderAuthDetail(catalogError, t)}
          />
        </div>
      )}
      <ProviderModelsList
        allRows={allRows}
        visibleRows={visible}
        isLoadingCatalog={isLoadingCatalog}
        isFiltering={isFiltering}
        editingModelId={editingModelId}
        saving={busy}
        onClearSearch={() => setSearchQuery("")}
        onToggleFavorite={(id, nextFav) =>
          void runMutation({
            id: instance.id,
            favoriteModels: toggleModelPreferenceId(
              instance.favoriteModels,
              id,
              nextFav,
            ),
          })
        }
        onToggleVisible={(id, nextVisible) =>
          void runMutation({
            id: instance.id,
            hiddenModels: toggleModelPreferenceId(
              instance.hiddenModels,
              id,
              !nextVisible,
            ),
          })
        }
        onEditCustom={(id) => {
          setAdding(false);
          setAddError(null);
          setEditingModelId((curr) =>
            curr && normalizeModelKey(curr) === normalizeModelKey(id)
              ? null
              : id,
          );
        }}
        onDeleteCustom={handleDeleteCustom}
        onSaveEdit={handleSaveEdit}
        onCancelEdit={() => setEditingModelId(null)}
      />
      {showFoldToggle && (
        <Button
          type="button"
          variant="ghost"
          size="sm"
          data-testid="provider-models-fold-toggle"
          onClick={() => setShowAll((prev) => !prev)}
          className="w-full rounded-none border-t border-border-subtle py-2.5 text-xs text-muted-foreground hover:text-foreground"
        >
          {showAll ? (
            <>
              <ChevronUp data-icon="inline-start" />
              {t("provider.modelsCollapse")}
            </>
          ) : (
            <>
              <ChevronDown data-icon="inline-start" />
              {t("provider.modelsExpandRemaining", { count: hiddenFoldCount })}
            </>
          )}
        </Button>
      )}
    </SettingsCard>
  );
}
