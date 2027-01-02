/**
 * Recessed inline editor rendered directly beneath a custom model row inside `ProviderModelsCard`.
 * Keeps controls focused on the fields developers actually configure: display name, model ID,
 * reasoning effort levels, vision input support, and copying capabilities from an existing model.
 */

import {
  type CustomModelConfig,
  MAX_CUSTOM_MODELS_PER_INSTANCE,
} from "@pamu/contracts";
import { useId, useState } from "react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/Button";
import {
  FormField,
  FormFieldError,
  FormFieldLabel,
} from "@/components/FormField";
import { AppSpinner } from "@/components/Spinner";
import { StatusBadge } from "@/components/StatusBadge";
import { Input } from "@/components/ui/input";
import { isImeComposing } from "@/lib/shortcuts";
import { CustomModelCapabilityControls } from "./CustomModelCapabilityControls";
import { CustomModelPricingControls } from "./CustomModelPricingControls";
import {
  compileCustomModelPricingDraft,
  createCustomModelPricingDraft,
} from "./customModelPricing";
import {
  CUSTOM_MODEL_ERROR_KEYS,
  type CustomModelValidationError,
  type ProviderModelRowItem,
  resolveCustomModelDefaultEffort,
  validateCustomModelEdit,
} from "./modelListHelpers";

export interface CustomModelInlineEditorProps {
  entry: CustomModelConfig;
  allRows: readonly ProviderModelRowItem[];
  saving: boolean;
  onSave: (originalId: string, next: CustomModelConfig) => Promise<void>;
  onCancel: () => void;
}

// Renders the clean inline capability editor for one structured custom model entry.
export function CustomModelInlineEditor({
  entry,
  allRows,
  saving,
  onSave,
  onCancel,
}: CustomModelInlineEditorProps) {
  const { t } = useTranslation();
  const errorId = useId();
  const [draft, setDraft] = useState<CustomModelConfig>(() => ({
    ...entry,
    effortLevels: [...entry.effortLevels],
  }));
  const [pricingDraft, setPricingDraft] = useState(() =>
    createCustomModelPricingDraft(entry.pricing),
  );
  const [errorCode, setErrorCode] = useState<CustomModelValidationError | null>(
    null,
  );
  const copySources = allRows.filter(
    (row) => row.id.toLowerCase() !== entry.id.toLowerCase(),
  );

  // Validates and persists the edited custom model entry including orthogonal 3-state pricing.
  const handleCommit = async () => {
    if (saving) return;
    const problem = validateCustomModelEdit(entry.id, draft, allRows);
    if (problem) {
      setErrorCode(problem);
      return;
    }
    const compiledPricing = compileCustomModelPricingDraft(pricingDraft);
    if (!compiledPricing.ok) {
      setErrorCode("invalidPricing");
      return;
    }
    setErrorCode(null);
    await onSave(entry.id, {
      id: draft.id.trim(),
      displayName: draft.displayName?.trim() || null,
      supportsVision: draft.supportsVision,
      effortLevels: draft.effortLevels,
      defaultEffort: resolveCustomModelDefaultEffort(
        draft.effortLevels,
        draft.defaultEffort,
      ),
      pricing: compiledPricing.value,
    });
  };

  return (
    <fieldset
      aria-label={draft.displayName?.trim() || draft.id || entry.id}
      data-testid={`custom-model-editor-${entry.id}`}
      className="mx-3 mt-1 mb-3 flex min-w-0 flex-col gap-3 rounded-lg border border-border bg-surface p-3.5"
      onKeyDown={(event) => {
        if (isImeComposing(event.nativeEvent)) return;
        if (event.key === "Escape") {
          event.preventDefault();
          event.stopPropagation();
          onCancel();
        }
      }}
    >
      <div className="flex flex-wrap items-center gap-2">
        <span className="truncate text-sm font-medium text-foreground">
          {draft.displayName?.trim() || draft.id || entry.id}
        </span>
        <StatusBadge tone="neutral">
          {t("provider.modelsCustomTag")}
        </StatusBadge>
        <code className="truncate font-mono text-xs text-subtle-foreground">
          {draft.id}
        </code>
      </div>

      <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
        <FormField className="gap-1">
          <FormFieldLabel
            htmlFor={`model-display-name-${entry.id}`}
            className="text-xs text-muted-foreground"
          >
            {t("provider.modelsDisplayNameLabel")}
          </FormFieldLabel>
          <Input
            id={`model-display-name-${entry.id}`}
            data-testid="custom-model-display-name-input"
            type="text"
            disabled={saving}
            value={draft.displayName ?? ""}
            onChange={(event) =>
              setDraft((prev) => ({ ...prev, displayName: event.target.value }))
            }
            placeholder={draft.id}
            className="h-8 border-input-border bg-input text-sm text-foreground"
          />
        </FormField>

        <FormField
          className="gap-1"
          data-invalid={Boolean(errorCode) || undefined}
        >
          <FormFieldLabel
            htmlFor={`model-id-${entry.id}`}
            className="text-xs text-muted-foreground"
          >
            {t("provider.modelsIdLabel")}
          </FormFieldLabel>
          <Input
            id={`model-id-${entry.id}`}
            data-testid="custom-model-id-input"
            type="text"
            disabled={saving}
            aria-invalid={Boolean(errorCode) || undefined}
            aria-describedby={errorCode ? errorId : undefined}
            value={draft.id}
            onChange={(event) => {
              setDraft((prev) => ({ ...prev, id: event.target.value }));
              if (errorCode) setErrorCode(null);
            }}
            spellCheck={false}
            className="h-8 border-input-border bg-input font-mono text-sm text-foreground"
          />
        </FormField>
      </div>

      <CustomModelCapabilityControls
        draft={draft}
        copySources={copySources}
        saving={saving}
        onDraftChange={setDraft}
      />

      <CustomModelPricingControls
        modelId={entry.id}
        draft={pricingDraft}
        invalid={errorCode === "invalidPricing"}
        saving={saving}
        onChange={(updater) => {
          setPricingDraft(updater);
          if (errorCode === "invalidPricing") setErrorCode(null);
        }}
      />

      <div className="flex flex-wrap items-center justify-between gap-2 border-t border-border-subtle pt-2.5">
        <div className="min-w-0 flex-1">
          {errorCode && (
            <FormFieldError
              id={errorId}
              role="status"
              aria-live="polite"
              data-testid="custom-model-editor-error"
            >
              {t(CUSTOM_MODEL_ERROR_KEYS[errorCode], {
                max: MAX_CUSTOM_MODELS_PER_INSTANCE,
              })}
            </FormFieldError>
          )}
        </div>
        <div className="flex shrink-0 items-center gap-2">
          <Button
            type="button"
            variant="ghost"
            size="sm"
            disabled={saving}
            onClick={onCancel}
          >
            {t("provider.modelsCancel")}
          </Button>
          <Button
            type="button"
            variant="outline"
            size="sm"
            disabled={saving}
            data-testid="custom-model-save-button"
            onClick={() => void handleCommit()}
          >
            {saving && <AppSpinner data-icon="inline-start" />}
            {t("provider.modelsSave")}
          </Button>
        </div>
      </div>
    </fieldset>
  );
}
