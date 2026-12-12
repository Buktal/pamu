/**
 * First-class API Key, Base URL, and one-click endpoint preset section inside `ProviderConfigForm`.
 * Synchronizes directly with the instance's encrypted `environment` draft rows so API keys
 * remain exclusively in the host's restricted Instance Secret Store.
 */

import type { ProviderDriverKind } from "@pamu/contracts";
import { KeyRound } from "lucide-react";
import { useState } from "react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/Button";
import {
  FormField,
  FormFieldDescription,
  FormFieldLabel,
} from "@/components/FormField";
import { Input } from "@/components/ui/input";
import { cn } from "@/lib/utils";
import type { EnvVarDraftRow } from "./driverFieldSchema";
import {
  applyProviderPresetToEnv,
  DRIVER_API_CREDENTIAL_BINDINGS,
  type ProviderApiEndpointPreset,
  readPlainEnvVar,
  readSecretEnvVarDraft,
  upsertPlainEnvVar,
  upsertSecretEnvVar,
} from "./providerPresets";
import { SecretField } from "./SecretField";

export interface ProviderApiCredentialsPanelProps {
  driver: ProviderDriverKind;
  rows: readonly EnvVarDraftRow[];
  disabled: boolean;
  onChange: (nextRows: EnvVarDraftRow[]) => void;
}

// Renders curated endpoint preset chips plus first-class API Key (SecretField) and Base URL inputs.
export function ProviderApiCredentialsPanel({
  driver,
  rows,
  disabled,
  onChange,
}: ProviderApiCredentialsPanelProps) {
  const { t } = useTranslation();
  const binding = DRIVER_API_CREDENTIAL_BINDINGS[driver];
  const [selectedPreset, setSelectedPreset] =
    useState<ProviderApiEndpointPreset | null>(null);

  if (!binding) return null;

  const activeApiKeyEnv =
    selectedPreset?.apiKeyEnvName ?? binding.defaultApiKeyEnvName;
  const activeBaseUrlEnv =
    selectedPreset?.baseUrlEnvName ?? binding.defaultBaseUrlEnvName;

  const currentBaseUrl = readPlainEnvVar(rows, activeBaseUrlEnv);
  const currentApiKeyDraft = readSecretEnvVarDraft(rows, activeApiKeyEnv);

  const handleSelectPreset = (preset: ProviderApiEndpointPreset) => {
    setSelectedPreset(preset);
    onChange(applyProviderPresetToEnv(rows, preset));
  };

  return (
    <div
      data-testid="provider-api-credentials-panel"
      className="flex flex-col gap-3 rounded-lg border border-border-subtle bg-surface p-3"
    >
      <div className="flex flex-col gap-0.5">
        <div className="flex items-center gap-1.5 text-ui-control font-medium text-foreground">
          <KeyRound className="size-3.5 text-muted-foreground" />
          <span>{t("provider.apiCredentialsTitle")}</span>
        </div>
        <p className="text-ui-xs text-muted-foreground">
          {t("provider.apiCredentialsDescription")}
        </p>
      </div>

      {binding.presets.length > 0 && (
        <div className="flex flex-col gap-1.5">
          <span className="text-ui-xs font-medium text-muted-foreground">
            {t("provider.apiPresetsLabel")}
          </span>
          <div className="flex flex-wrap gap-1.5">
            {binding.presets.map((preset) => {
              const isMatched =
                currentBaseUrl.trim() === preset.baseUrl &&
                (selectedPreset === null || selectedPreset.id === preset.id);
              return (
                <Button
                  key={preset.id}
                  type="button"
                  variant="outline"
                  size="xs"
                  disabled={disabled}
                  data-testid={`provider-preset-${preset.id}`}
                  onClick={() => handleSelectPreset(preset)}
                  className={cn(
                    "font-normal",
                    isMatched && "border-ring bg-selected text-foreground",
                  )}
                >
                  {preset.label}
                </Button>
              );
            })}
          </div>
        </div>
      )}

      <SecretField
        id={`provider-firstclass-apikey-${driver}`}
        label={`${t("provider.apiKeyFieldLabel")} (${activeApiKeyEnv})`}
        draft={currentApiKeyDraft}
        disabled={disabled}
        placeholder={t("provider.secretEnterNewPlaceholder")}
        inputTestId="provider-firstclass-apikey-input"
        maskedBadgeTestId="provider-firstclass-apikey-masked"
        replaceTestId="provider-firstclass-apikey-replace"
        clearTestId="provider-firstclass-apikey-clear"
        onChange={(nextSecret) =>
          onChange(upsertSecretEnvVar(rows, activeApiKeyEnv, nextSecret))
        }
      />

      <FormField>
        <FormFieldLabel htmlFor={`provider-firstclass-baseurl-${driver}`}>
          {`${t("provider.baseUrlFieldLabel")} (${activeBaseUrlEnv})`}
        </FormFieldLabel>
        <Input
          id={`provider-firstclass-baseurl-${driver}`}
          data-testid="provider-firstclass-baseurl-input"
          type="text"
          disabled={disabled}
          value={currentBaseUrl}
          onChange={(event) =>
            onChange(
              upsertPlainEnvVar(rows, activeBaseUrlEnv, event.target.value),
            )
          }
          placeholder={binding.baseUrlPlaceholder}
          className="h-8 border-input-border bg-input font-mono text-ui-sm text-foreground placeholder:text-subtle-foreground"
        />
        <FormFieldDescription className="text-ui-xs">
          {t("provider.baseUrlFieldHint")}
        </FormFieldDescription>
      </FormField>
    </div>
  );
}
