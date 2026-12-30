/**
 * Inline quick-add bar for `ProviderModelsCard` supporting continuous Enter-to-add entry.
 */

import { MAX_CUSTOM_MODELS_PER_INSTANCE } from "@pamu/contracts";
import type { RefObject } from "react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/Button";
import {
  FormField,
  FormFieldError,
  FormFieldLabel,
} from "@/components/FormField";
import { AppSpinner } from "@/components/Spinner";
import { Input } from "@/components/ui/input";
import { isImeComposing } from "@/lib/shortcuts";
import {
  CUSTOM_MODEL_ERROR_KEYS,
  type CustomModelValidationError,
} from "./modelListHelpers";

export interface ProviderModelsQuickAddProps {
  inputRef: RefObject<HTMLInputElement | null>;
  value: string;
  error: CustomModelValidationError | null;
  saving: boolean;
  onChange: (value: string) => void;
  onSubmit: () => void;
  onCancel: () => void;
}

// Renders the quick-add input strip with Enter-to-add and Escape-to-dismiss handling.
export function ProviderModelsQuickAdd({
  inputRef,
  value,
  error,
  saving,
  onChange,
  onSubmit,
  onCancel,
}: ProviderModelsQuickAddProps) {
  const { t } = useTranslation();

  return (
    <FormField
      data-testid="provider-models-quick-add"
      data-invalid={Boolean(error) || undefined}
      className="border-b border-border-subtle bg-surface px-4 py-3"
    >
      <FormFieldLabel className="sr-only">
        {t("provider.modelsIdLabel")}
      </FormFieldLabel>
      <div className="flex flex-wrap items-center gap-2">
        <Input
          ref={inputRef}
          type="text"
          autoFocus
          readOnly={saving}
          aria-busy={saving || undefined}
          data-testid="custom-model-input"
          value={value}
          spellCheck={false}
          placeholder={t("provider.modelsQuickAddPlaceholder")}
          onChange={(event) => onChange(event.target.value)}
          onKeyDown={(event) => {
            if (isImeComposing(event.nativeEvent)) return;
            if (event.key === "Enter") {
              event.preventDefault();
              onSubmit();
            } else if (event.key === "Escape") {
              event.preventDefault();
              onCancel();
            }
          }}
          className="h-8 min-w-48 flex-1 border-input-border bg-input font-mono text-sm text-foreground placeholder:text-subtle-foreground"
        />
        <Button
          type="button"
          variant="outline"
          size="lg"
          disabled={saving}
          data-testid="custom-model-quick-add-submit"
          onClick={onSubmit}
        >
          {saving && <AppSpinner data-icon="inline-start" />}
          {t("provider.addModel")}
        </Button>
        <Button
          type="button"
          variant="ghost"
          size="lg"
          disabled={saving}
          onClick={onCancel}
        >
          {t("provider.modelsCancel")}
        </Button>
      </div>
      {error && (
        <FormFieldError data-testid="custom-model-quick-add-error">
          {t(CUSTOM_MODEL_ERROR_KEYS[error], {
            max: MAX_CUSTOM_MODELS_PER_INSTANCE,
          })}
        </FormFieldError>
      )}
    </FormField>
  );
}
