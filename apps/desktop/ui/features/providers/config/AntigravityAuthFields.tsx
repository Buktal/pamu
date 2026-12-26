/**
 * Google Antigravity authentication rows: dropdown method picker ordered before
 * conditional GCP project/region fields and zero-echo API key input.
 */

import type { AntigravityAuthMethod } from "@pamu/contracts";
import type { ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { AppSelect } from "@/components/FormField";
import { SettingsRow } from "@/components/SettingsLayout";
import { SecretField } from "@/components/secret-field";
import { Input } from "@/components/ui/input";
import type { TranslationKey } from "@/i18n";
import type { ProviderInstanceFormDraft } from "./providerFieldSchema";

const ANTIGRAVITY_AUTH_METHODS: readonly {
  id: AntigravityAuthMethod;
  labelKey: TranslationKey;
}[] = [
  { id: "oauth-personal", labelKey: "provider.agyAuthOauthPersonal" },
  { id: "oauth-business", labelKey: "provider.agyAuthOauthBusiness" },
  { id: "gemini-api-key", labelKey: "provider.agyAuthGeminiApiKey" },
  { id: "agent-platform", labelKey: "provider.agyAuthAgentPlatform" },
];

export interface AntigravityAuthFieldsProps {
  draft: ProviderInstanceFormDraft;
  disabled: boolean;
  /** Optional inline auth status or diagnostic replacing the default mode hint. */
  authStatusNote?: ReactNode;
  onDraftChange: (
    updater: (prev: ProviderInstanceFormDraft) => ProviderInstanceFormDraft,
  ) => void;
}

// Renders the Antigravity auth method dropdown plus aligned 320px conditional credential rows.
export function AntigravityAuthFields({
  draft,
  disabled,
  authStatusNote,
  onDraftChange,
}: AntigravityAuthFieldsProps) {
  const { t } = useTranslation();
  const needsApiKey =
    draft.authMethod === "gemini-api-key" ||
    draft.authMethod === "agent-platform";
  const needsGcpFields =
    draft.authMethod === "oauth-business" ||
    draft.authMethod === "agent-platform";

  return (
    <div
      data-testid="agy-auth-fields"
      data-auth-method={draft.authMethod}
      className="divide-y divide-border"
    >
      <SettingsRow
        label={t("provider.agyAuthMethodLabel")}
        description={authStatusNote ?? t("provider.agyAuthMethodHint")}
        control={
          <AppSelect
            value={draft.authMethod}
            onValueChange={(next) =>
              onDraftChange((prev) => ({ ...prev, authMethod: next }))
            }
            ariaLabel={t("provider.agyAuthMethodLabel")}
            testId="agy-auth-method-select"
            disabled={disabled}
            triggerClassName="w-48"
            options={ANTIGRAVITY_AUTH_METHODS.map((option) => ({
              value: option.id,
              label: t(option.labelKey),
              testId: `agy-auth-method-${option.id}`,
            }))}
          />
        }
      />

      {needsGcpFields && (
        <>
          <SettingsRow
            controlWidth="input"
            label={
              <label htmlFor="agy-gcp-project">
                {t("provider.agyGcpProjectLabel")}
              </label>
            }
            description={t("provider.agyGcpProjectHint")}
            control={
              <Input
                id="agy-gcp-project"
                data-testid="agy-gcp-project-input"
                type="text"
                disabled={disabled}
                value={draft.gcpProject}
                onChange={(event) =>
                  onDraftChange((prev) => ({
                    ...prev,
                    gcpProject: event.target.value,
                  }))
                }
                placeholder={t("provider.agyGcpProjectPlaceholder")}
                className="h-8 w-full border-input-border bg-input font-mono text-sm text-foreground placeholder:text-subtle-foreground"
              />
            }
          />

          <SettingsRow
            controlWidth="input"
            label={
              <label htmlFor="agy-gcp-location">
                {t("provider.agyGcpLocationLabel")}
              </label>
            }
            description={t("provider.agyGcpLocationHint")}
            control={
              <Input
                id="agy-gcp-location"
                data-testid="agy-gcp-location-input"
                type="text"
                disabled={disabled}
                value={draft.gcpLocation}
                onChange={(event) =>
                  onDraftChange((prev) => ({
                    ...prev,
                    gcpLocation: event.target.value,
                  }))
                }
                placeholder={t("provider.agyGcpLocationPlaceholder")}
                className="h-8 w-full border-input-border bg-input font-mono text-sm text-foreground placeholder:text-subtle-foreground"
              />
            }
          />
        </>
      )}

      {needsApiKey && (
        <SettingsRow
          controlWidth="input"
          label={
            <label htmlFor="agy-apikey">{t("provider.agyApiKeyLabel")}</label>
          }
          description={t("provider.agyApiKeyHint")}
          control={
            <SecretField
              compact
              className="w-full"
              id="agy-apikey"
              ariaLabel={t("provider.agyApiKeyLabel")}
              draft={draft.apiKey}
              disabled={disabled}
              placeholder={t("provider.secretEnterNewPlaceholder")}
              maskedBadgeTestId="agy-apikey-masked-badge"
              replaceTestId="agy-apikey-replace"
              clearTestId="agy-apikey-clear"
              inputTestId="agy-apikey-input"
              onChange={(next) =>
                onDraftChange((prev) => ({ ...prev, apiKey: next }))
              }
            />
          }
        />
      )}
    </div>
  );
}
