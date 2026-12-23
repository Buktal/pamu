/**
 * First-class API Key, Base URL, and one-click endpoint preset section inside `ProviderConfigForm`.
 * Synchronizes directly with the instance's encrypted `environment` draft rows so API keys
 * remain exclusively in the host's restricted Instance Secret Store.
 */

import type { ProviderKind } from "@pamu/contracts";
import { cn } from "cn";
import { KeyRound } from "lucide-react";
import { useState } from "react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/Button";
import {
  FormField,
  FormFieldDescription,
  FormFieldLabel,
} from "@/components/FormField";
import { SecretField } from "@/components/secret-field";
import { Input } from "@/components/ui/input";
import type { EnvVarDraftRow } from "./providerFieldSchema";
import {
  applyProviderPresetToEnv,
  inferProviderPresetFromEnv,
  PROVIDER_API_CREDENTIAL_BINDINGS,
  type ProviderApiEndpointPreset,
  readPlainEnvVar,
  readSecretEnvVarDraft,
  upsertPlainEnvVar,
  upsertSecretEnvVar,
} from "./providerPresets";

export interface ProviderApiCredentialsPanelProps {
  providerKind: ProviderKind;
  rows: readonly EnvVarDraftRow[];
  disabled: boolean;
  onChange: (nextRows: EnvVarDraftRow[]) => void;
}

// Renders curated endpoint preset chips plus first-class API Key (SecretField) and Base URL inputs.
export function ProviderApiCredentialsPanel({
  providerKind,
  rows,
  disabled,
  onChange,
}: ProviderApiCredentialsPanelProps) {
  const { t } = useTranslation();
  const binding = PROVIDER_API_CREDENTIAL_BINDINGS[providerKind];
  const [selectedPresetId, setSelectedPresetId] = useState<string | null>(null);

  if (!binding) return null;

  const manualPreset =
    selectedPresetId === null
      ? null
      : (binding.presets.find((preset) => preset.id === selectedPresetId) ??
        null);
  const inferredPreset = inferProviderPresetFromEnv(providerKind, rows);
  const activePreset = manualPreset ?? inferredPreset;

  const activeApiKeyEnv =
    activePreset?.apiKeyEnvName ?? binding.defaultApiKeyEnvName;
  const activeBaseUrlEnv =
    activePreset?.baseUrlEnvName ?? binding.defaultBaseUrlEnvName;

  const currentBaseUrl = readPlainEnvVar(rows, activeBaseUrlEnv);
  const currentApiKeyDraft = readSecretEnvVarDraft(rows, activeApiKeyEnv);

  const handleSelectPreset = (preset: ProviderApiEndpointPreset) => {
    setSelectedPresetId(preset.id);
    onChange(applyProviderPresetToEnv(rows, preset));
  };

  return (
    <div
      data-testid="provider-api-credentials-panel"
      className="flex flex-col gap-3 rounded-lg border border-border-subtle bg-surface p-3"
    >
      <div className="flex flex-col gap-0.5">
        <div className="flex items-center gap-1.5 text-sm font-medium text-foreground">
          <KeyRound className="size-3.5 text-muted-foreground" />
          <span>{t("provider.apiCredentialsTitle")}</span>
        </div>
        <p className="text-xs text-muted-foreground">
          {t("provider.apiCredentialsDescription")}
        </p>
      </div>

      {binding.presets.length > 0 && (
        <div className="flex flex-col gap-1.5">
          <span className="text-xs font-medium text-muted-foreground">
            {t("provider.apiPresetsLabel")}
          </span>
          <div className="flex flex-wrap gap-1.5">
            {binding.presets.map((preset) => {
              const isMatched =
                activePreset?.id === preset.id &&
                readPlainEnvVar(rows, preset.baseUrlEnvName).trim() ===
                  preset.baseUrl;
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
        id={`provider-firstclass-apikey-${providerKind}`}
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
        <FormFieldLabel htmlFor={`provider-firstclass-baseurl-${providerKind}`}>
          {`${t("provider.baseUrlFieldLabel")} (${activeBaseUrlEnv})`}
        </FormFieldLabel>
        <Input
          id={`provider-firstclass-baseurl-${providerKind}`}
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
          className="h-8 border-input-border bg-input font-mono text-sm text-foreground placeholder:text-subtle-foreground"
        />
        <FormFieldDescription className="text-xs">
          {t("provider.baseUrlFieldHint")}
        </FormFieldDescription>
      </FormField>
    </div>
  );
}
