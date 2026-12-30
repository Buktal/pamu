/**
 * Flat API key, endpoint URL, and preset selector rows synced directly onto the instance's
 * encrypted `environment` draft rows so API keys stay exclusively in the Instance Secret Store.
 */

import type { ProviderKind } from "@pamu/contracts";
import { AlertTriangle, PlugZap } from "lucide-react";
import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/Button";
import { AppSelect, type AppSelectOption } from "@/components/FormField";
import { SettingsRow } from "@/components/SettingsLayout";
import { AppSpinner } from "@/components/Spinner";
import { StatusAlert } from "@/components/StatusAlert";
import { SecretField } from "@/components/secret-field";
import { Input } from "@/components/ui/input";
import type { EnvVarDraftRow } from "./providerFieldSchema";
import {
  type ApiCredentialsValidationError,
  applyProviderPresetToEnv,
  clearEnvVarSecrets,
  findOrphanedApiKeyEnvNames,
  inferProviderPresetFromEnv,
  PROVIDER_API_CREDENTIAL_BINDINGS,
  readPlainEnvVar,
  readSecretEnvVarDraft,
  upsertPlainEnvVar,
  upsertSecretEnvVar,
} from "./providerPresets";

const CUSTOM_PRESET_ID = "custom";

export interface ProviderApiCredentialsPanelProps {
  providerKind: ProviderKind;
  rows: readonly EnvVarDraftRow[];
  disabled: boolean;
  isDirty?: boolean;
  canTestConnection?: boolean;
  isTestingConnection?: boolean;
  validationError?: ApiCredentialsValidationError | null;
  onTestConnection?: () => void;
  onChange: (nextRows: EnvVarDraftRow[]) => void;
}

// Renders the inline Test Connection row with localized draft validation feedback.
function ApiConnectionTestRow({
  disabled,
  canTestConnection,
  isTestingConnection,
  validationError,
  onTestConnection,
}: {
  disabled: boolean;
  canTestConnection: boolean;
  isTestingConnection: boolean;
  validationError: ApiCredentialsValidationError | null;
  onTestConnection: () => void;
}) {
  const { t } = useTranslation();
  const validationMessage =
    validationError === "missing_api_key"
      ? t("provider.apiValidationMissingKey")
      : validationError === "invalid_base_url"
        ? t("provider.apiValidationInvalidBaseUrl")
        : null;

  return (
    <SettingsRow
      testId="provider-api-test-connection-row"
      label={t("provider.testConnectionLabel")}
      description={
        validationMessage ? (
          <span
            data-testid="provider-api-validation-error"
            className="text-sm text-destructive"
          >
            {validationMessage}
          </span>
        ) : (
          t("provider.testConnectionHint")
        )
      }
      control={
        <Button
          type="button"
          variant="outline"
          size="sm"
          data-testid="provider-test-connection-button"
          disabled={disabled || !canTestConnection || isTestingConnection}
          onClick={onTestConnection}
        >
          {isTestingConnection ? (
            <AppSpinner data-icon="inline-start" />
          ) : (
            <PlugZap data-icon="inline-start" />
          )}
          {isTestingConnection
            ? t("provider.testingConnection")
            : t("provider.testConnectionAction")}
        </Button>
      }
    />
  );
}

// Renders endpoint preset dropdown (always including Custom) plus aligned 320px API Key and Base URL rows.
export function ProviderApiCredentialsPanel({
  providerKind,
  rows,
  disabled,
  isDirty = false,
  canTestConnection = true,
  isTestingConnection = false,
  validationError = null,
  onTestConnection,
  onChange,
}: ProviderApiCredentialsPanelProps) {
  const { t } = useTranslation();
  const binding = PROVIDER_API_CREDENTIAL_BINDINGS[providerKind];
  const [customSelected, setCustomSelected] = useState(false);

  useEffect(() => {
    if (!isDirty) setCustomSelected(false);
  }, [isDirty]);

  if (!binding) return null;

  const inferredPreset = customSelected
    ? null
    : inferProviderPresetFromEnv(providerKind, rows);
  const selectedPresetValue =
    !customSelected && inferredPreset ? inferredPreset.id : CUSTOM_PRESET_ID;

  const activeApiKeyEnv =
    inferredPreset?.apiKeyEnvName ?? binding.defaultApiKeyEnvName;
  const activeBaseUrlEnv =
    inferredPreset?.baseUrlEnvName ?? binding.defaultBaseUrlEnvName;

  const currentBaseUrl = readPlainEnvVar(rows, activeBaseUrlEnv);
  const currentApiKeyDraft = readSecretEnvVarDraft(rows, activeApiKeyEnv);
  const orphanedKeys = findOrphanedApiKeyEnvNames(
    providerKind,
    rows,
    activeApiKeyEnv,
  );

  const presetOptions: AppSelectOption<string>[] = [
    ...binding.presets.map((preset) => ({
      value: preset.id,
      label: preset.label,
      testId: `provider-preset-${preset.id}`,
    })),
    {
      value: CUSTOM_PRESET_ID,
      label: t("provider.apiPresetCustom"),
      testId: "provider-preset-custom",
    },
  ];

  // Switches endpoint preset or enables custom compatible endpoint editing without wiping drafts.
  const handleSelectPreset = (presetId: string) => {
    if (presetId === CUSTOM_PRESET_ID) {
      setCustomSelected(true);
      return;
    }
    const preset = binding.presets.find((item) => item.id === presetId);
    if (!preset) return;
    setCustomSelected(false);
    onChange(applyProviderPresetToEnv(rows, preset));
  };

  return (
    <div
      data-testid="provider-api-credentials-panel"
      data-api-key-env={activeApiKeyEnv}
      data-selected-preset={selectedPresetValue}
      className="divide-y divide-border"
    >
      {binding.presets.length > 0 && (
        <SettingsRow
          label={t("provider.apiPresetsLabel")}
          description={t("provider.apiPresetsHint")}
          control={
            <AppSelect
              value={selectedPresetValue}
              onValueChange={handleSelectPreset}
              ariaLabel={t("provider.apiPresetsLabel")}
              testId="provider-preset-select"
              disabled={disabled}
              triggerClassName="w-48"
              options={presetOptions}
            />
          }
        />
      )}

      {orphanedKeys.length > 0 && (
        <div className="px-4 py-3">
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
        </div>
      )}

      <SettingsRow
        controlWidth="input"
        label={
          <label htmlFor={`provider-firstclass-apikey-${providerKind}`}>
            {t("provider.apiKeyFieldLabel")}
          </label>
        }
        description={
          <span
            data-testid="provider-active-apikey-env"
            className="font-mono text-sm text-subtle-foreground"
          >
            {activeApiKeyEnv}
          </span>
        }
        control={
          <SecretField
            compact
            className="w-full"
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
        }
      />

      <SettingsRow
        controlWidth="input"
        label={
          <label htmlFor={`provider-firstclass-baseurl-${providerKind}`}>
            {t("provider.baseUrlFieldLabel")}
          </label>
        }
        description={
          <span className="flex flex-wrap items-center gap-x-2 gap-y-0.5">
            <span>{t("provider.baseUrlFieldHint")}</span>
            <span className="font-mono text-sm">{activeBaseUrlEnv}</span>
          </span>
        }
        control={
          <Input
            id={`provider-firstclass-baseurl-${providerKind}`}
            data-testid="provider-firstclass-baseurl-input"
            type="text"
            disabled={disabled}
            value={currentBaseUrl}
            onChange={(event) => {
              setCustomSelected(false);
              onChange(
                upsertPlainEnvVar(rows, activeBaseUrlEnv, event.target.value),
              );
            }}
            placeholder={binding.baseUrlPlaceholder}
            className="h-8 w-full border-input-border bg-input font-mono text-sm text-foreground placeholder:text-subtle-foreground"
          />
        }
      />

      {onTestConnection && (
        <ApiConnectionTestRow
          disabled={disabled}
          canTestConnection={canTestConnection}
          isTestingConnection={isTestingConnection}
          validationError={validationError}
          onTestConnection={onTestConnection}
        />
      )}
    </div>
  );
}
