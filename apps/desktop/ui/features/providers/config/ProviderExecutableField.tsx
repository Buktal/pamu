/**
 * Program path field for the instance settings form: built-in agents auto-detect when blank,
 * while generic ACP instances require an explicit launch command.
 */

import type { ProviderKind } from "@pamu/contracts";
import { cn } from "cn";
import { FolderSearch } from "lucide-react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/Button";
import {
  FormField,
  FormFieldDescription,
  FormFieldError,
  FormFieldLabel,
} from "@/components/FormField";
import { Input } from "@/components/ui/input";
import type { TranslationKey } from "@/i18n";
import { useSettingsStore } from "@/state";
import {
  getProviderExecutableField,
  type ProviderInstanceFormDraft,
} from "./providerFieldSchema";

export interface ProviderExecutableFieldProps {
  providerKind: ProviderKind;
  draft: ProviderInstanceFormDraft;
  placeholderWindowsKey: TranslationKey;
  placeholderUnixKey: TranslationKey;
  invalid: boolean;
  disabled: boolean;
  hostActionsAvailable: boolean;
  onDraftChange: (
    updater: (prev: ProviderInstanceFormDraft) => ProviderInstanceFormDraft,
  ) => void;
  onBrowseExecutable: () => Promise<string | null>;
}

// Renders the executable/command path input with an optional native Browse action.
export function ProviderExecutableField({
  providerKind,
  draft,
  placeholderWindowsKey,
  placeholderUnixKey,
  invalid,
  disabled,
  hostActionsAvailable,
  onDraftChange,
  onBrowseExecutable,
}: ProviderExecutableFieldProps) {
  const { t } = useTranslation();
  const platform = useSettingsStore((state) => state.hostInfo.platform);
  const field = getProviderExecutableField(providerKind);
  const isCommand = field.id === "commandPath";
  const value = isCommand ? draft.commandPath : draft.binaryPath;

  // Writes a new path into the provider's executable or ACP command draft field.
  const setValue = (next: string) =>
    onDraftChange((prev) =>
      isCommand
        ? { ...prev, commandPath: next }
        : { ...prev, binaryPath: next },
    );

  // Opens the native file picker and applies the chosen executable path.
  const handleBrowse = async () => {
    const picked = await onBrowseExecutable();
    if (picked) setValue(picked);
  };

  return (
    <FormField data-invalid={invalid}>
      <FormFieldLabel htmlFor={field.editInputId}>
        {t(field.labelKey)}
      </FormFieldLabel>
      <div className="flex items-center gap-2">
        <Input
          id={field.editInputId}
          data-testid={field.editTestId}
          type="text"
          disabled={disabled}
          aria-invalid={invalid}
          value={value}
          onChange={(event) => setValue(event.target.value)}
          placeholder={t(
            platform === "windows" ? placeholderWindowsKey : placeholderUnixKey,
          )}
          className={cn(
            "h-8 min-w-0 flex-1 border-input-border bg-input font-mono text-sm text-foreground placeholder:text-subtle-foreground",
            invalid && "border-destructive",
          )}
        />
        {hostActionsAvailable && (
          <Button
            type="button"
            variant="outline"
            size="lg"
            disabled={disabled}
            onClick={() => void handleBrowse()}
            className="shrink-0"
          >
            <FolderSearch data-icon="inline-start" />
            {t("provider.browse")}
          </Button>
        )}
      </div>
      {invalid && field.errorKey ? (
        <FormFieldError>{t(field.errorKey)}</FormFieldError>
      ) : field.hintKey ? (
        <FormFieldDescription>{t(field.hintKey)}</FormFieldDescription>
      ) : null}
    </FormField>
  );
}
