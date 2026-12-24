/**
 * Google Antigravity sign-in settings inside the instance settings form: auth method choice,
 * conditional GCP project/location, and a zero-echo API key field. Saved with the shared save bar.
 */

import type { AntigravityAuthMethod } from "@pamu/contracts";
import { cn } from "cn";
import { Check } from "lucide-react";
import { useTranslation } from "react-i18next";
import { Pressable } from "@/components/Button";
import { FormField, FormFieldLabel } from "@/components/FormField";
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
  onDraftChange: (
    updater: (prev: ProviderInstanceFormDraft) => ProviderInstanceFormDraft,
  ) => void;
}

// Renders the Antigravity auth method picker plus the fields that method requires.
export function AntigravityAuthFields({
  draft,
  disabled,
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
    <>
      <FormField>
        <FormFieldLabel>{t("provider.agyAuthMethodLabel")}</FormFieldLabel>
        <div className="flex flex-wrap gap-1.5">
          {ANTIGRAVITY_AUTH_METHODS.map((option) => {
            const selected = draft.authMethod === option.id;
            return (
              <Pressable
                key={option.id}
                type="button"
                disabled={disabled}
                data-testid={`agy-auth-method-${option.id}`}
                aria-pressed={selected}
                onClick={() =>
                  onDraftChange((prev) => ({ ...prev, authMethod: option.id }))
                }
                className={cn(
                  "inline-flex h-7 items-center gap-1.5 rounded-md border px-2.5 text-sm transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
                  selected
                    ? "border-border-hover bg-selected font-medium text-foreground"
                    : "border-border-subtle text-muted-foreground hover:bg-surface-hover hover:text-foreground",
                )}
              >
                {selected && <Check className="size-3.5 shrink-0" />}
                {t(option.labelKey)}
              </Pressable>
            );
          })}
        </div>
      </FormField>

      {needsGcpFields && (
        <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
          <FormField>
            <FormFieldLabel htmlFor="agy-gcp-project">
              {t("provider.agyGcpProjectLabel")}
            </FormFieldLabel>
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
              className="h-8 border-input-border bg-input font-mono text-sm text-foreground placeholder:text-subtle-foreground"
            />
          </FormField>
          <FormField>
            <FormFieldLabel htmlFor="agy-gcp-location">
              {t("provider.agyGcpLocationLabel")}
            </FormFieldLabel>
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
              className="h-8 border-input-border bg-input font-mono text-sm text-foreground placeholder:text-subtle-foreground"
            />
          </FormField>
        </div>
      )}

      {needsApiKey && (
        <SecretField
          id="agy-apikey"
          label={t("provider.agyApiKeyLabel")}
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
      )}
    </>
  );
}
