/**
 * Custom model ID list field for the instance settings form (Enter or Add appends a trimmed,
 * deduplicated ID; each chip removes itself).
 */

import { Plus, X } from "lucide-react";
import { useState } from "react";
import { useTranslation } from "react-i18next";
import { Button, Pressable } from "@/components/Button";
import { FormField, FormFieldLabel } from "@/components/FormField";
import { StatusBadge } from "@/components/StatusBadge";
import { Input } from "@/components/ui/input";
import { isImeComposing } from "@/lib/shortcuts";

export interface ProviderCustomModelsFieldProps {
  models: readonly string[];
  disabled: boolean;
  onChange: (next: string[]) => void;
}

// Renders the custom model input plus removable model chips.
export function ProviderCustomModelsField({
  models,
  disabled,
  onChange,
}: ProviderCustomModelsFieldProps) {
  const { t } = useTranslation();
  const [input, setInput] = useState("");

  // Appends the trimmed model ID when it is new, then clears the input.
  const handleAdd = () => {
    const trimmed = input.trim();
    if (!trimmed) return;
    if (!models.includes(trimmed)) onChange([...models, trimmed]);
    setInput("");
  };

  return (
    <FormField>
      <FormFieldLabel htmlFor="provider-custom-model-input">
        {t("provider.customModelsLabel")}
      </FormFieldLabel>
      <div className="flex items-center gap-2">
        <Input
          id="provider-custom-model-input"
          type="text"
          data-testid="custom-model-input"
          disabled={disabled}
          value={input}
          onChange={(event) => setInput(event.target.value)}
          onKeyDown={(event) => {
            if (isImeComposing(event.nativeEvent)) return;
            if (event.key === "Enter") {
              event.preventDefault();
              handleAdd();
            }
          }}
          placeholder={t("provider.customModelsPlaceholder")}
          className="h-8 flex-1 border-input-border bg-input font-mono text-sm text-foreground placeholder:text-subtle-foreground"
        />
        <Button
          type="button"
          variant="outline"
          size="lg"
          disabled={disabled || input.trim().length === 0}
          onClick={handleAdd}
          className="shrink-0"
        >
          <Plus data-icon="inline-start" />
          {t("provider.addModel")}
        </Button>
      </div>
      {models.length > 0 && (
        <div className="flex flex-wrap gap-1.5">
          {models.map((model) => (
            <StatusBadge
              key={model}
              tone="neutral"
              className="inline-flex items-center gap-1 px-2 py-0.5 font-mono text-foreground"
            >
              <span>{model}</span>
              <Pressable
                type="button"
                aria-label={t("provider.removeModel")}
                disabled={disabled}
                onClick={() =>
                  onChange(models.filter((item) => item !== model))
                }
                className="rounded-sm text-muted-foreground hover:text-destructive-surface-foreground"
              >
                <X className="size-3" />
              </Pressable>
            </StatusBadge>
          ))}
        </div>
      )}
    </FormField>
  );
}
