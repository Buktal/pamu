/**
 * Section 3 of the Provider Instance detail panel: driver-specific strongly typed configuration form.
 * Composes schema-driven executable path input, `ProviderConfigFields`, custom models list,
 * `ProviderEnvVarsEditor`, dirty-state indicator, and Save/Reset controls.
 */

import { cn } from "cn";
import { FolderSearch, Plus, RotateCcw, Save, X } from "lucide-react";
import { useState } from "react";
import { useTranslation } from "react-i18next";
import { Button, Pressable } from "@/components/Button";
import {
  FormField,
  FormFieldError,
  FormFieldLabel,
} from "@/components/FormField";
import { StatusBadge } from "@/components/StatusBadge";
import { Input } from "@/components/ui/input";
import { Spinner } from "@/components/ui/spinner";
import type { ProviderInstanceState } from "@/features/providers/status/useProviderInstances";
import { isImeComposing } from "@/lib/shortcuts";
import { useSettingsStore } from "@/state";
import { ProviderApiCredentialsPanel } from "./ProviderApiCredentialsPanel";
import { ProviderConfigFields } from "./ProviderConfigFields";
import { ProviderEnvVarsEditor } from "./ProviderEnvVarsEditor";
import {
  getProviderExecutableField,
  type ProviderInstanceFormDraft,
  validateEditInstanceDraft,
} from "./providerFieldSchema";
import { isInstanceDraftDirty } from "./providerFormModel";

export interface ProviderConfigFormProps {
  active: ProviderInstanceState;
  draft: ProviderInstanceFormDraft;
  isDirty?: boolean;
  hostActionsAvailable: boolean;
  saving: boolean;
  onDraftChange: (
    updater: (prev: ProviderInstanceFormDraft) => ProviderInstanceFormDraft,
  ) => void;
  onBrowseExecutable: () => Promise<string | null>;
  onBrowseDirectory: () => Promise<string | null>;
  onSave: () => Promise<void>;
  onResetDraft: () => void;
}

// Renders driver-specific typed configuration fields, custom models, env vars, and Save/Reset controls.
export function ProviderConfigForm({
  active,
  draft,
  isDirty,
  hostActionsAvailable,
  saving,
  onDraftChange,
  onBrowseExecutable,
  onBrowseDirectory,
  onSave,
  onResetDraft,
}: ProviderConfigFormProps) {
  const { t } = useTranslation();
  const platform = useSettingsStore((state) => state.hostInfo.platform);
  const [newModelInput, setNewModelInput] = useState("");
  const providerKind = active.instance.providerKind;

  const dirty = isDirty ?? isInstanceDraftDirty(active.instance, draft);
  const executableField = getProviderExecutableField(providerKind);
  const validationError = validateEditInstanceDraft(providerKind, draft);
  const urlInvalid = validationError === "provider.invalidServerUrl";
  const commandPathInvalid = validationError === "provider.acpCommandRequired";

  // Opens the native file picker and populates the provider's executable or ACP command path.
  const handleBrowseBinary = async () => {
    const picked = await onBrowseExecutable();
    if (!picked) return;
    onDraftChange((prev) =>
      executableField.id === "commandPath"
        ? { ...prev, commandPath: picked }
        : { ...prev, binaryPath: picked },
    );
  };

  // Appends a trimmed, deduplicated custom model ID to the draft list.
  const handleAddCustomModel = () => {
    const trimmed = newModelInput.trim();
    if (!trimmed) return;
    if (!draft.customModels.includes(trimmed)) {
      onDraftChange((prev) => ({
        ...prev,
        customModels: [...prev.customModels, trimmed],
      }));
    }
    setNewModelInput("");
  };

  return (
    <div
      data-testid="provider-config-form"
      className="flex flex-col gap-4 rounded-xl border border-border-subtle bg-card p-4"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-col gap-0.5">
          <div className="flex items-center gap-2">
            <h3 className="text-base font-medium text-foreground">
              {t("provider.configSectionTitle")}
            </h3>
            {dirty && (
              <StatusBadge
                tone="warning"
                shape="pill"
                data-testid="provider-unsaved-badge"
              >
                {t("provider.unsavedChanges")}
              </StatusBadge>
            )}
          </div>
          <p className="text-xs text-muted-foreground">
            {t("provider.configSectionSubtitle")}
          </p>
        </div>
      </div>

      {/* Executable or ACP command path */}
      <FormField data-invalid={commandPathInvalid}>
        <FormFieldLabel htmlFor={executableField.editInputId}>
          {t(executableField.labelKey)}
        </FormFieldLabel>
        <div className="flex flex-wrap items-center gap-2">
          <Input
            id={executableField.editInputId}
            data-testid={executableField.editTestId}
            type="text"
            disabled={saving}
            aria-invalid={commandPathInvalid}
            value={
              executableField.id === "commandPath"
                ? draft.commandPath
                : draft.binaryPath
            }
            onChange={(event) => {
              const value = event.target.value;
              onDraftChange((prev) =>
                executableField.id === "commandPath"
                  ? { ...prev, commandPath: value }
                  : { ...prev, binaryPath: value },
              );
            }}
            placeholder={
              platform === "windows"
                ? t(active.meta.pathPlaceholderWindowsKey)
                : t(active.meta.pathPlaceholderUnixKey)
            }
            className={cn(
              "h-8 min-w-0 flex-1 border-input-border bg-input font-mono text-sm text-foreground placeholder:text-subtle-foreground",
              commandPathInvalid && "border-destructive",
            )}
          />
          {hostActionsAvailable && (
            <Button
              type="button"
              variant="outline"
              size="sm"
              disabled={saving}
              onClick={() => void handleBrowseBinary()}
              className="shrink-0"
            >
              <FolderSearch data-icon="inline-start" />
              {t("provider.browse")}
            </Button>
          )}
        </div>
        {commandPathInvalid && executableField.errorKey && (
          <FormFieldError>{t(executableField.errorKey)}</FormFieldError>
        )}
      </FormField>

      {/* Provider-specific configuration fields */}
      <ProviderConfigFields
        providerKind={providerKind}
        draft={draft}
        hostActionsAvailable={hostActionsAvailable}
        saving={saving}
        urlInvalid={urlInvalid}
        onDraftChange={onDraftChange}
        onBrowseDirectory={onBrowseDirectory}
      />

      {/* First-class API Key, Base URL, and endpoint presets synced to encrypted environment rows */}
      <ProviderApiCredentialsPanel
        key={active.instance.id}
        providerKind={providerKind}
        rows={draft.environment}
        disabled={saving}
        onChange={(nextEnv) =>
          onDraftChange((prev) => ({ ...prev, environment: nextEnv }))
        }
      />

      {/* Custom models list */}
      <FormField className="gap-2">
        <FormFieldLabel htmlFor="provider-custom-model-input">
          {t("provider.customModelsLabel")}
        </FormFieldLabel>
        <div className="flex items-center gap-2">
          <Input
            id="provider-custom-model-input"
            type="text"
            data-testid="custom-model-input"
            disabled={saving}
            value={newModelInput}
            onChange={(event) => setNewModelInput(event.target.value)}
            onKeyDown={(event) => {
              if (isImeComposing(event.nativeEvent)) return;
              if (event.key === "Enter") {
                event.preventDefault();
                handleAddCustomModel();
              }
            }}
            placeholder={t("provider.customModelsPlaceholder")}
            className="h-8 flex-1 border-input-border bg-input font-mono text-sm text-foreground placeholder:text-subtle-foreground"
          />
          <Button
            type="button"
            variant="outline"
            size="sm"
            disabled={saving || newModelInput.trim().length === 0}
            onClick={handleAddCustomModel}
            className="shrink-0"
          >
            <Plus data-icon="inline-start" />
            {t("provider.addModel")}
          </Button>
        </div>
        {draft.customModels.length > 0 && (
          <div className="flex flex-wrap gap-1.5">
            {draft.customModels.map((model) => (
              <StatusBadge
                key={model}
                tone="neutral"
                className="inline-flex items-center gap-1 px-2 py-0.5 font-mono text-foreground"
              >
                <span>{model}</span>
                <Pressable
                  type="button"
                  aria-label={t("provider.removeModel")}
                  disabled={saving}
                  onClick={() =>
                    onDraftChange((prev) => ({
                      ...prev,
                      customModels: prev.customModels.filter(
                        (item) => item !== model,
                      ),
                    }))
                  }
                  className="rounded-sm text-muted-foreground hover:text-destructive"
                >
                  <X className="size-3" />
                </Pressable>
              </StatusBadge>
            ))}
          </div>
        )}
      </FormField>

      {/* Custom environment variables with sensitive masking */}
      <ProviderEnvVarsEditor
        rows={draft.environment}
        disabled={saving}
        onChange={(nextEnv) =>
          onDraftChange((prev) => ({ ...prev, environment: nextEnv }))
        }
      />

      <div className="flex flex-wrap items-center justify-end gap-2 border-t border-border-subtle pt-3">
        <Button
          type="button"
          variant="ghost"
          size="sm"
          data-testid="provider-reset-button"
          disabled={saving || !dirty}
          onClick={onResetDraft}
          className="text-muted-foreground"
        >
          <RotateCcw data-icon="inline-start" />
          {t("provider.resetChanges")}
        </Button>
        <Button
          type="button"
          size="sm"
          data-testid="provider-save-button"
          disabled={saving || validationError !== null}
          onClick={() => void onSave()}
        >
          {saving ? (
            <Spinner data-icon="inline-start" />
          ) : (
            <Save data-icon="inline-start" />
          )}
          {t("provider.saveAndProbe")}
        </Button>
      </div>
    </div>
  );
}
