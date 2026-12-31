/**
 * Flat API key, endpoint URL, and preset selector rows synced directly onto the instance's
 * encrypted `environment` draft rows so API keys stay exclusively in the Instance Secret Store.
 */

import type { ProviderKind } from "@pamu/contracts";
import { AlertTriangle, PlugZap } from "lucide-react";
import { useEffect, useId, useRef, useState } from "react";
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
  clearNonDefaultPresetBaseUrls,
  findOrphanedApiKeyEnvNames,
  formatApiCredentialErrorMessage,
  type PinnedPresetEnv,
  PROVIDER_API_CREDENTIAL_BINDINGS,
  readPlainEnvVar,
  readSecretEnvVarDraft,
  resolveActiveApiCredentialEnvNames,
  upsertPlainEnvVar,
  upsertSecretEnvVar,
} from "./providerPresets";

const CUSTOM_PRESET_ID = "custom";

export interface ProviderApiCredentialsPanelProps {
  providerKind: ProviderKind;
  rows: readonly EnvVarDraftRow[];
  disabled: boolean;
  isDirty?: boolean;
  customSelected?: boolean;
  onCustomSelectedChange?: (next: boolean) => void;
  pinnedPresetEnv?: PinnedPresetEnv | null;
  onPinnedPresetEnvChange?: (next: PinnedPresetEnv | null) => void;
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
  validationErrorId,
  onTestConnection,
}: {
  disabled: boolean;
  canTestConnection: boolean;
  isTestingConnection: boolean;
  validationError: ApiCredentialsValidationError | null;
  validationErrorId: string;
  onTestConnection: () => void;
}) {
  const { t } = useTranslation();
  const validationMessage = formatApiCredentialErrorMessage(validationError, t);

  return (
    <SettingsRow
      testId="provider-api-test-connection-row"
      label={t("provider.testConnectionLabel")}
      description={
        validationMessage ? (
          <span
            id={validationErrorId}
            role="alert"
            data-testid="provider-api-validation-error"
            className="text-sm text-destructive-surface-foreground"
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
          aria-describedby={validationMessage ? validationErrorId : undefined}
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
  customSelected: controlledCustomSelected,
  onCustomSelectedChange,
  pinnedPresetEnv: controlledPinnedPresetEnv,
  onPinnedPresetEnvChange,
  canTestConnection = true,
  isTestingConnection = false,
  validationError = null,
  onTestConnection,
  onChange,
}: ProviderApiCredentialsPanelProps) {
  const { t } = useTranslation();
  const validationErrorId = useId();
  const binding = PROVIDER_API_CREDENTIAL_BINDINGS[providerKind];
  const [uncontrolledCustomSelected, setUncontrolledCustomSelected] =
    useState(false);
  const [uncontrolledPinnedPresetEnv, setUncontrolledPinnedPresetEnv] =
    useState<PinnedPresetEnv | null>(null);
  const customSelected = controlledCustomSelected ?? uncontrolledCustomSelected;
  const pinnedPresetEnv =
    controlledPinnedPresetEnv !== undefined
      ? controlledPinnedPresetEnv
      : uncontrolledPinnedPresetEnv;
  const setCustomSelected = (next: boolean) => {
    if (onCustomSelectedChange) {
      onCustomSelectedChange(next);
    } else {
      setUncontrolledCustomSelected(next);
    }
  };
  const setPinnedPresetEnv = (next: PinnedPresetEnv | null) => {
    if (onPinnedPresetEnvChange) {
      onPinnedPresetEnvChange(next);
    } else {
      setUncontrolledPinnedPresetEnv(next);
    }
  };

  const prevProviderKindRef = useRef(providerKind);
  useEffect(() => {
    if (prevProviderKindRef.current !== providerKind) {
      prevProviderKindRef.current = providerKind;
      if (controlledPinnedPresetEnv === undefined) {
        setUncontrolledPinnedPresetEnv(null);
      }
      if (controlledCustomSelected === undefined) {
        setUncontrolledCustomSelected(false);
      }
    }
  }, [controlledCustomSelected, controlledPinnedPresetEnv, providerKind]);

  if (!binding) return null;

  const resolved = resolveActiveApiCredentialEnvNames(providerKind, rows, {
    customSelected,
    pinnedPresetEnv,
  });
  const inferredPreset = resolved.inferredPreset;
  const activeApiKeyEnv = resolved.activeApiKeyEnv;
  const activeBaseUrlEnv = resolved.activeBaseUrlEnv;
  const selectedPresetValue =
    !customSelected && inferredPreset ? inferredPreset.id : CUSTOM_PRESET_ID;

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

  // Switches endpoint preset or enables custom compatible endpoint editing, clearing stale non-default preset URLs.
  const handleSelectPreset = (presetId: string) => {
    setPinnedPresetEnv(null);
    if (presetId === CUSTOM_PRESET_ID) {
      setCustomSelected(true);
      const cleaned = clearNonDefaultPresetBaseUrls(providerKind, rows);
      if (cleaned.length !== rows.length) {
        onChange(cleaned);
      }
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
            ariaInvalid={validationError === "missing_api_key"}
            ariaDescribedBy={
              validationError === "missing_api_key"
                ? validationErrorId
                : undefined
            }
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
            aria-invalid={
              validationError === "invalid_base_url" ? true : undefined
            }
            aria-describedby={
              validationError === "invalid_base_url"
                ? validationErrorId
                : undefined
            }
            disabled={disabled}
            value={currentBaseUrl}
            onChange={(event) => {
              const nextValue = event.target.value;
              if (
                !customSelected &&
                inferredPreset !== null &&
                nextValue.trim() !== inferredPreset.baseUrl
              ) {
                setPinnedPresetEnv({
                  apiKeyEnvName: inferredPreset.apiKeyEnvName,
                  baseUrlEnvName: inferredPreset.baseUrlEnvName,
                });
              }
              onChange(upsertPlainEnvVar(rows, activeBaseUrlEnv, nextValue));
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
          validationErrorId={validationErrorId}
          onTestConnection={onTestConnection}
        />
      )}
    </div>
  );
}
