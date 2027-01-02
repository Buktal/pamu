/**
 * Orthogonal three-state pricing selector (`Follow catalog` / `Free ($0)` / `Custom rates`)
 * and USD-per-1M-token manual rate grid rendered inside `CustomModelInlineEditor`.
 */

import { useTranslation } from "react-i18next";
import {
  FormField,
  FormFieldDescription,
  FormFieldLabel,
} from "@/components/FormField";
import { SegmentedControl } from "@/components/SegmentedControl";
import { Input } from "@/components/ui/input";
import type {
  CustomModelPricingDraft,
  CustomModelPricingMode,
} from "./customModelPricing";

export interface CustomModelPricingControlsProps {
  modelId: string;
  draft: CustomModelPricingDraft;
  invalid: boolean;
  saving: boolean;
  onChange: (
    updater: (prev: CustomModelPricingDraft) => CustomModelPricingDraft,
  ) => void;
}

// Renders the 3-state pricing selector and optional 4-bucket USD-per-1M-token inputs.
export function CustomModelPricingControls({
  modelId,
  draft,
  invalid,
  saving,
  onChange,
}: CustomModelPricingControlsProps) {
  const { t } = useTranslation();

  return (
    <div
      data-testid="custom-model-pricing-controls"
      className="flex flex-col gap-2.5 border-t border-border-subtle pt-2.5"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <span className="text-xs text-muted-foreground">
          {t("provider.modelsPricingLabel")}
        </span>
        <SegmentedControl<CustomModelPricingMode>
          size="xs"
          variant="recessed"
          disabled={saving}
          ariaLabel={t("provider.modelsPricingLabel")}
          testId="custom-model-pricing-mode"
          value={draft.mode}
          onValueChange={(mode) => onChange((prev) => ({ ...prev, mode }))}
          options={[
            {
              value: "catalog",
              label: t("provider.modelsPricingModeCatalog"),
              testId: "custom-model-pricing-mode-catalog",
            },
            {
              value: "free",
              label: t("provider.modelsPricingModeFree"),
              testId: "custom-model-pricing-mode-free",
            },
            {
              value: "custom",
              label: t("provider.modelsPricingModeCustom"),
              testId: "custom-model-pricing-mode-custom",
            },
          ]}
        />
      </div>

      {draft.mode === "free" && (
        <FormFieldDescription className="text-xs">
          {t("provider.modelsPricingFreeHint")}
        </FormFieldDescription>
      )}

      {draft.mode === "custom" && (
        <div className="flex flex-col gap-2">
          <FormFieldDescription className="text-xs">
            {t("provider.modelsPricingCustomHint")}
          </FormFieldDescription>
          <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-2">
            <FormField className="gap-1" data-invalid={invalid || undefined}>
              <FormFieldLabel
                htmlFor={`model-price-input-${modelId}`}
                className="text-xs text-muted-foreground"
              >
                {t("provider.modelsPricingInputLabel")}
              </FormFieldLabel>
              <Input
                id={`model-price-input-${modelId}`}
                data-testid="custom-model-price-input"
                type="text"
                inputMode="decimal"
                disabled={saving}
                value={draft.inputUsdPerMillion}
                onChange={(event) =>
                  onChange((prev) => ({
                    ...prev,
                    inputUsdPerMillion: event.target.value,
                  }))
                }
                placeholder="3.0"
                className="h-8 border-input-border bg-input font-mono text-sm tabular-nums text-foreground placeholder:text-subtle-foreground"
              />
            </FormField>

            <FormField className="gap-1" data-invalid={invalid || undefined}>
              <FormFieldLabel
                htmlFor={`model-price-output-${modelId}`}
                className="text-xs text-muted-foreground"
              >
                {t("provider.modelsPricingOutputLabel")}
              </FormFieldLabel>
              <Input
                id={`model-price-output-${modelId}`}
                data-testid="custom-model-price-output"
                type="text"
                inputMode="decimal"
                disabled={saving}
                value={draft.outputUsdPerMillion}
                onChange={(event) =>
                  onChange((prev) => ({
                    ...prev,
                    outputUsdPerMillion: event.target.value,
                  }))
                }
                placeholder="15.0"
                className="h-8 border-input-border bg-input font-mono text-sm tabular-nums text-foreground placeholder:text-subtle-foreground"
              />
            </FormField>

            <FormField className="gap-1" data-invalid={invalid || undefined}>
              <FormFieldLabel
                htmlFor={`model-price-cache-read-${modelId}`}
                className="text-xs text-muted-foreground"
              >
                {t("provider.modelsPricingCacheReadLabel")}
              </FormFieldLabel>
              <Input
                id={`model-price-cache-read-${modelId}`}
                data-testid="custom-model-price-cache-read"
                type="text"
                inputMode="decimal"
                disabled={saving}
                value={draft.cacheReadUsdPerMillion}
                onChange={(event) =>
                  onChange((prev) => ({
                    ...prev,
                    cacheReadUsdPerMillion: event.target.value,
                  }))
                }
                placeholder={t("provider.modelsPricingOptionalPlaceholder")}
                className="h-8 border-input-border bg-input font-mono text-sm tabular-nums text-foreground placeholder:text-subtle-foreground"
              />
            </FormField>

            <FormField className="gap-1" data-invalid={invalid || undefined}>
              <FormFieldLabel
                htmlFor={`model-price-cache-write-${modelId}`}
                className="text-xs text-muted-foreground"
              >
                {t("provider.modelsPricingCacheWriteLabel")}
              </FormFieldLabel>
              <Input
                id={`model-price-cache-write-${modelId}`}
                data-testid="custom-model-price-cache-write"
                type="text"
                inputMode="decimal"
                disabled={saving}
                value={draft.cacheWriteUsdPerMillion}
                onChange={(event) =>
                  onChange((prev) => ({
                    ...prev,
                    cacheWriteUsdPerMillion: event.target.value,
                  }))
                }
                placeholder={t("provider.modelsPricingOptionalPlaceholder")}
                className="h-8 border-input-border bg-input font-mono text-sm tabular-nums text-foreground placeholder:text-subtle-foreground"
              />
            </FormField>
          </div>
        </div>
      )}
    </div>
  );
}
