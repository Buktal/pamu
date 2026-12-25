/**
 * Per-provider typed configuration fieldsets rendered from `providerFieldSchema.ts`.
 * Composes `SecretField`, `AcpCommandArgsEditor`, `FormField`, and `Button` across
 * Claude/Codex isolated homes, OpenCode URL/Basic Auth password, Pi launchArgs,
 * and Generic ACP literal commandArgs + authMethodId.
 */

import type { ProviderKind } from "@pamu/contracts";
import { cn } from "cn";
import { FolderOpen } from "lucide-react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/Button";
import {
  FormField,
  FormFieldDescription,
  FormFieldError,
  FormFieldGroup,
  FormFieldLabel,
} from "@/components/FormField";
import { SecretField } from "@/components/secret-field";
import { Input } from "@/components/ui/input";
import { AcpCommandArgsEditor } from "./AcpCommandArgsEditor";
import {
  getProviderEditConfigFields,
  type ProviderFieldDescriptor,
  type ProviderInstanceFormDraft,
} from "./providerFieldSchema";

export interface ProviderConfigFieldsProps {
  providerKind: ProviderKind;
  draft: ProviderInstanceFormDraft;
  hostActionsAvailable: boolean;
  saving: boolean;
  urlInvalid: boolean;
  hideEmptyHomePaths?: boolean;
  hideRemoteFields?: boolean;
  onDraftChange: (
    updater: (prev: ProviderInstanceFormDraft) => ProviderInstanceFormDraft,
  ) => void;
  onBrowseDirectory: () => Promise<string | null>;
}

// Reads a string-valued edit config field from ProviderInstanceFormDraft by schema ID.
function readDraftTextValue(
  draft: ProviderInstanceFormDraft,
  fieldId: ProviderFieldDescriptor["id"],
): string {
  switch (fieldId) {
    case "homePath":
      return draft.homePath;
    case "shadowHomePath":
      return draft.shadowHomePath;
    case "serverUrl":
      return draft.serverUrl;
    case "launchArgs":
      return draft.launchArgs;
    case "authMethodId":
      return draft.authMethodId;
    default:
      return "";
  }
}

// Returns a pure draft updater for a single string-valued edit config field.
function updateDraftTextValue(
  fieldId: ProviderFieldDescriptor["id"],
  value: string,
): (prev: ProviderInstanceFormDraft) => ProviderInstanceFormDraft {
  return (prev) => {
    switch (fieldId) {
      case "homePath":
        return { ...prev, homePath: value };
      case "shadowHomePath":
        return { ...prev, shadowHomePath: value };
      case "serverUrl":
        return { ...prev, serverUrl: value };
      case "launchArgs":
        return { ...prev, launchArgs: value };
      case "authMethodId":
        return { ...prev, authMethodId: value };
      default:
        return prev;
    }
  };
}

// Renders schema-declared provider-specific configuration fields for the active ProviderKind.
export function ProviderConfigFields({
  providerKind,
  draft,
  hostActionsAvailable,
  saving,
  urlInvalid,
  hideEmptyHomePaths = false,
  hideRemoteFields = false,
  onDraftChange,
  onBrowseDirectory,
}: ProviderConfigFieldsProps) {
  const { t } = useTranslation();
  const fields = getProviderEditConfigFields(providerKind).filter((field) => {
    if (
      hideRemoteFields &&
      (field.id === "serverUrl" || field.id === "serverPassword")
    ) {
      return false;
    }
    if (
      hideEmptyHomePaths &&
      (field.id === "homePath" || field.id === "shadowHomePath") &&
      readDraftTextValue(draft, field.id).trim().length === 0
    ) {
      return false;
    }
    return true;
  });

  if (fields.length === 0) {
    return null;
  }

  // Opens the native directory picker and populates the target isolated home directory field.
  const handleBrowseFolder = async (field: "homePath" | "shadowHomePath") => {
    const picked = await onBrowseDirectory();
    if (!picked) return;
    onDraftChange((prev) => ({ ...prev, [field]: picked }));
  };

  return (
    <FormFieldGroup className="gap-3">
      {fields.map((field) => {
        if (field.kind === "secret") {
          return (
            <SecretField
              key={field.id}
              id={field.editInputId}
              label={t(field.labelKey)}
              draft={draft.serverPassword}
              disabled={saving}
              placeholder={
                field.placeholderKey ? t(field.placeholderKey) : undefined
              }
              maskedBadgeTestId={field.maskedBadgeTestId}
              replaceTestId={field.replaceTestId}
              clearTestId={field.clearTestId}
              inputTestId={field.editTestId}
              onChange={(nextSecret) =>
                onDraftChange((prev) => ({
                  ...prev,
                  serverPassword: nextSecret,
                }))
              }
            />
          );
        }

        if (field.kind === "literalArgs") {
          return (
            <AcpCommandArgsEditor
              key={field.id}
              args={draft.commandArgs}
              disabled={saving}
              framed
              allowReorder
              showHint
              showEmptyHint
              addButtonTestId="acp-add-arg-button"
              inputTestIdPrefix={field.editTestId ?? "acp-arg-input"}
              onChange={(nextArgs) =>
                onDraftChange((prev) => ({ ...prev, commandArgs: nextArgs }))
              }
            />
          );
        }

        if (field.kind === "directory") {
          const directoryField =
            field.id === "shadowHomePath" ? "shadowHomePath" : "homePath";
          return (
            <FormField key={field.id}>
              <FormFieldLabel htmlFor={field.editInputId}>
                {t(field.labelKey)}
              </FormFieldLabel>
              {field.hintKey && (
                <FormFieldDescription>{t(field.hintKey)}</FormFieldDescription>
              )}
              <div className="flex flex-wrap items-center gap-2">
                <Input
                  id={field.editInputId}
                  data-testid={field.editTestId}
                  type="text"
                  disabled={saving}
                  value={readDraftTextValue(draft, field.id)}
                  onChange={(event) =>
                    onDraftChange(
                      updateDraftTextValue(field.id, event.target.value),
                    )
                  }
                  placeholder={
                    field.placeholderKey ? t(field.placeholderKey) : undefined
                  }
                  className="h-8 min-w-0 flex-1 border-input-border bg-input font-mono text-sm text-foreground placeholder:text-subtle-foreground"
                />
                {hostActionsAvailable && (
                  <Button
                    type="button"
                    variant="outline"
                    size="lg"
                    disabled={saving}
                    onClick={() => void handleBrowseFolder(directoryField)}
                    className="shrink-0"
                  >
                    <FolderOpen data-icon="inline-start" />
                    {t("provider.browse")}
                  </Button>
                )}
              </div>
            </FormField>
          );
        }

        const isUrlError = field.kind === "url" && urlInvalid;
        return (
          <FormField key={field.id} data-invalid={isUrlError}>
            <FormFieldLabel htmlFor={field.editInputId}>
              {t(field.labelKey)}
            </FormFieldLabel>
            <Input
              id={field.editInputId}
              data-testid={field.editTestId}
              type="text"
              disabled={saving}
              aria-invalid={isUrlError}
              value={readDraftTextValue(draft, field.id)}
              onChange={(event) =>
                onDraftChange(
                  updateDraftTextValue(field.id, event.target.value),
                )
              }
              placeholder={
                field.placeholderKey ? t(field.placeholderKey) : undefined
              }
              className={cn(
                "h-8 border-input-border bg-input font-mono text-sm text-foreground placeholder:text-subtle-foreground",
                isUrlError && "border-destructive",
              )}
            />
            {isUrlError && field.errorKey ? (
              <FormFieldError>{t(field.errorKey)}</FormFieldError>
            ) : field.hintKey ? (
              <FormFieldDescription>{t(field.hintKey)}</FormFieldDescription>
            ) : null}
          </FormField>
        );
      })}
    </FormFieldGroup>
  );
}
