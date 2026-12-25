/**
 * Flat API key, endpoint URL, and one-click service preset fields inside `ProviderConfigForm`.
 * Synchronizes directly with the instance's encrypted `environment` draft rows so API keys
 * remain exclusively in the host's restricted Instance Secret Store.
 */

import type { ProviderKind } from "@pamu/contracts";
import { cn } from "cn";
import { AlertTriangle } from "lucide-react";
import { useState } from "react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/Button";
import {
  FormField,
  FormFieldDescription,
  FormFieldLabel,
} from "@/components/FormField";
import { StatusAlert } from "@/components/StatusAlert";
import { SecretField } from "@/components/secret-field";
import { Input } from "@/components/ui/input";
import type { EnvVarDraftRow } from "./providerFieldSchema";
import {
  applyProviderPresetToEnv,
  clearEnvVarSecrets,
  findOrphanedApiKeyEnvNames,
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
  const orphanedKeys = findOrphanedApiKeyEnvNames(
    providerKind,
    rows,
    activeApiKeyEnv,
  );

  const handleSelectPreset = (preset: ProviderApiEndpointPreset) => {
    setSelectedPresetId(preset.id);
    onChange(applyProviderPresetToEnv(rows, preset));
  };

  return (
    <div
      data-testid="provider-api-credentials-panel"
      data-api-key-env={activeApiKeyEnv}
      className="flex flex-col gap-3"
    >
      {binding.presets.length > 0 && (
        <FormField>
          <FormFieldLabel>{t("provider.apiPresetsLabel")}</FormFieldLabel>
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
                  size="default"
                  disabled={disabled}
                  aria-pressed={isMatched}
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
        </FormField>
      )}

      {orphanedKeys.length > 0 && (
        <StatusAlert
          tone="warning"
          density="compact"
          data-testid="provider-orphaned-keys-warning"
          icon={<AlertTriangle />}
          description={t("provider.orphanedApiKeysWarning", {
            keys: orphanedKeys.join(", "),
          })}
          action={
            <Button
              type="button"
              variant="outline"
              size="sm"
              disabled={disabled}
              data-testid="provider-clear-orphaned-keys"
              onClick={() => onChange(clearEnvVarSecrets(rows, orphanedKeys))}
            >
              {t("provider.clearOrphanedKeysAction")}
            </Button>
          }
        />
      )}

      <div className="flex flex-col gap-1.5">
        <div className="flex flex-wrap items-center gap-2">
          <FormFieldLabel
            htmlFor={`provider-firstclass-apikey-${providerKind}`}
          >
            {t("provider.apiKeyFieldLabel")}
          </FormFieldLabel>
          <code
            data-testid="provider-active-apikey-env"
            className="rounded-sm bg-card px-1.5 py-0.5 font-mono text-xs text-muted-foreground"
          >
            {activeApiKeyEnv}
          </code>
        </div>
        <SecretField
          id={`provider-firstclass-apikey-${providerKind}`}
          draft={currentApiKeyDraft}
          disabled={disabled}
          ariaLabel={`${t("provider.apiKeyFieldLabel")} (${activeApiKeyEnv})`}
          placeholder={t("provider.secretEnterNewPlaceholder")}
          inputTestId="provider-firstclass-apikey-input"
          maskedBadgeTestId="provider-firstclass-apikey-masked"
          replaceTestId="provider-firstclass-apikey-replace"
          clearTestId="provider-firstclass-apikey-clear"
          onChange={(nextSecret) =>
            onChange(upsertSecretEnvVar(rows, activeApiKeyEnv, nextSecret))
          }
        />
      </div>

      <FormField>
        <div className="flex flex-wrap items-center gap-2">
          <FormFieldLabel
            htmlFor={`provider-firstclass-baseurl-${providerKind}`}
          >
            {t("provider.baseUrlFieldLabel")}
          </FormFieldLabel>
          <code className="rounded-sm bg-card px-1.5 py-0.5 font-mono text-xs text-muted-foreground">
            {activeBaseUrlEnv}
          </code>
        </div>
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
        <FormFieldDescription>
          {t("provider.baseUrlFieldHint")}
        </FormFieldDescription>
      </FormField>
    </div>
  );
}
