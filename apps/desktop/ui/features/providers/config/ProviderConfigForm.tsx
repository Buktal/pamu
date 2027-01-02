/**
 * Instance runtime options form (Card 3): renders flat runtime fields (OpenCode local/remote mode,
 * conditional program path and isolated homes, launchArgs, ACP args, and compact custom environment
 * variables).
 */

import { cn } from "cn";
import { FolderSearch } from "lucide-react";
import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/Button";
import {
  AppSelect,
  FormField,
  FormFieldDescription,
  FormFieldError,
  FormFieldLabel,
} from "@/components/FormField";
import { SettingsCard, SettingsRow } from "@/components/SettingsLayout";
import { Input } from "@/components/ui/input";
import type { ProviderInstanceState } from "@/features/providers/status/useProviderInstances";
import { ProviderConfigFields } from "./ProviderConfigFields";
import { ProviderEnvVarsEditor } from "./ProviderEnvVarsEditor";
import { ProviderExecutableField } from "./ProviderExecutableField";
import {
  type ProviderInstanceFormDraft,
  validateEditInstanceDraft,
} from "./providerFieldSchema";
import { isInstanceDraftDirty } from "./providerFormModel";
import { getManagedApiCredentialEnvKeys } from "./providerPresets";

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
}

// Renders the optional per-instance fixed-point billing multiplier input (`0.01`–`100.0`).
function CostMultiplierField({
  value,
  invalid,
  disabled,
  onChange,
}: {
  value: string;
  invalid: boolean;
  disabled: boolean;
  onChange: (next: string) => void;
}) {
  const { t } = useTranslation();

  return (
    <FormField data-invalid={invalid || undefined}>
      <FormFieldLabel htmlFor="provider-cost-multiplier">
        {t("provider.costMultiplierLabel")}
      </FormFieldLabel>
      <div className="flex items-center gap-1.5">
        <Input
          id="provider-cost-multiplier"
          data-testid="provider-cost-multiplier-input"
          type="text"
          inputMode="decimal"
          disabled={disabled}
          aria-invalid={invalid || undefined}
          value={value}
          onChange={(event) => onChange(event.target.value)}
          placeholder={t("provider.costMultiplierPlaceholder")}
          className={cn(
            "h-8 w-36 border-input-border bg-input font-mono text-sm tabular-nums text-foreground placeholder:text-subtle-foreground",
            invalid && "border-destructive",
          )}
        />
        <span aria-hidden="true" className="text-sm text-muted-foreground">
          ×
        </span>
      </div>
      {invalid ? (
        <FormFieldError data-testid="provider-cost-multiplier-error">
          {t("provider.invalidCostMultiplier")}
        </FormFieldError>
      ) : (
        <FormFieldDescription>
          {t("provider.costMultiplierHint")}
        </FormFieldDescription>
      )}
    </FormField>
  );
}

// Renders runtime options flat inside Card 3.
export function ProviderConfigForm({
  active,
  draft,
  isDirty,
  hostActionsAvailable,
  saving,
  onDraftChange,
  onBrowseExecutable,
  onBrowseDirectory,
}: ProviderConfigFormProps) {
  const { t } = useTranslation();
  const providerKind = active.instance.providerKind;
  const acpSource =
    active.instance.config.providerKind === "acp"
      ? active.instance.config.source
      : undefined;
  const dirty = isDirty ?? isInstanceDraftDirty(active.instance, draft);
  const validationError = validateEditInstanceDraft(providerKind, draft, {
    acpSource,
  });
  const managedKeys = getManagedApiCredentialEnvKeys(providerKind);
  const [ownedCustomRowIds, setOwnedCustomRowIds] = useState<
    ReadonlySet<string>
  >(() => new Set());
  const customEnvRows = draft.environment.filter(
    (row) =>
      ownedCustomRowIds.has(row.rowId) ||
      !managedKeys.has(row.name.trim().toUpperCase()),
  );

  const hasRemoteOpenCode =
    providerKind === "opencode" &&
    (draft.serverUrl.trim().length > 0 ||
      draft.serverPassword.hasStoredSecret ||
      (draft.serverPassword.mode === "set" &&
        draft.serverPassword.inputValue.trim().length > 0));
  const [opencodeMode, setOpencodeMode] = useState<"local" | "remote">(() =>
    hasRemoteOpenCode ? "remote" : "local",
  );
  const [showCustomPath, setShowCustomPath] = useState(false);

  useEffect(() => {
    if (!dirty) {
      setOpencodeMode(hasRemoteOpenCode ? "remote" : "local");
      setOwnedCustomRowIds((prev) => (prev.size === 0 ? prev : new Set()));
    }
  }, [dirty, hasRemoteOpenCode]);

  const currentExecutableValue =
    providerKind === "acp" ? draft.commandPath : draft.binaryPath;
  const shouldShowExecutableField =
    providerKind === "acp" ||
    !active.readiness.cliAvailable ||
    currentExecutableValue.trim().length > 0 ||
    showCustomPath;

  // Switches OpenCode between local launch and remote server, clearing remote fields when returning to local.
  const handleOpencodeModeChange = (next: "local" | "remote") => {
    setOpencodeMode(next);
    if (next === "local") {
      onDraftChange((prev) => ({
        ...prev,
        serverUrl: "",
        serverPassword: prev.serverPassword.hasStoredSecret
          ? { ...prev.serverPassword, mode: "clear", inputValue: "" }
          : { hasStoredSecret: false, mode: "keep", inputValue: "" },
      }));
    }
  };

  return (
    <section data-testid="provider-config-form" className="flex flex-col gap-4">
      <SettingsCard
        testId="provider-runtime-options-card"
        divided={false}
        className="gap-4 p-4"
      >
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-2">
            <h3 className="text-base font-medium text-foreground">
              {t("provider.runtimeOptionsTitle")}
            </h3>
          </div>
          {!shouldShowExecutableField && (
            <Button
              type="button"
              variant="ghost"
              size="sm"
              data-testid="provider-custom-path-button"
              disabled={saving}
              onClick={() => setShowCustomPath(true)}
            >
              <FolderSearch data-icon="inline-start" />
              {t("provider.customPathAction")}
            </Button>
          )}
        </div>

        <div className="flex flex-col gap-4">
          {providerKind === "opencode" && (
            <SettingsRow
              className="px-0 py-0"
              label={t("provider.opencodeModeLabel")}
              control={
                <AppSelect
                  value={opencodeMode}
                  onValueChange={handleOpencodeModeChange}
                  ariaLabel={t("provider.opencodeModeLabel")}
                  testId="opencode-mode-control"
                  triggerClassName="w-48"
                  options={[
                    {
                      value: "local",
                      label: t("provider.opencodeModeLocal"),
                      testId: "opencode-mode-local",
                    },
                    {
                      value: "remote",
                      label: t("provider.opencodeModeRemote"),
                      testId: "opencode-mode-remote",
                    },
                  ]}
                />
              }
            />
          )}
          {shouldShowExecutableField && (
            <ProviderExecutableField
              providerKind={providerKind}
              draft={draft}
              placeholderWindowsKey={active.meta.pathPlaceholderWindowsKey}
              placeholderUnixKey={active.meta.pathPlaceholderUnixKey}
              invalid={validationError === "provider.acpCommandRequired"}
              disabled={saving}
              hostActionsAvailable={hostActionsAvailable}
              onDraftChange={onDraftChange}
              onBrowseExecutable={onBrowseExecutable}
            />
          )}
          <ProviderConfigFields
            providerKind={providerKind}
            draft={draft}
            hostActionsAvailable={hostActionsAvailable}
            saving={saving}
            urlInvalid={validationError === "provider.invalidServerUrl"}
            hideRemoteFields={
              providerKind === "opencode" && opencodeMode === "local"
            }
            onDraftChange={onDraftChange}
            onBrowseDirectory={onBrowseDirectory}
          />
          <CostMultiplierField
            value={draft.costMultiplier}
            invalid={validationError === "provider.invalidCostMultiplier"}
            disabled={saving}
            onChange={(next) =>
              onDraftChange((prev) => ({ ...prev, costMultiplier: next }))
            }
          />
          <ProviderEnvVarsEditor
            rows={customEnvRows}
            disabled={saving}
            onChange={(nextCustomRows) => {
              const nextCustomIds = new Set(
                nextCustomRows.map((row) => row.rowId),
              );
              setOwnedCustomRowIds(nextCustomIds);
              onDraftChange((prev) => {
                const managedRows = prev.environment.filter(
                  (row) =>
                    !ownedCustomRowIds.has(row.rowId) &&
                    !nextCustomIds.has(row.rowId) &&
                    managedKeys.has(row.name.trim().toUpperCase()),
                );
                return {
                  ...prev,
                  environment: [...managedRows, ...nextCustomRows],
                };
              });
            }}
          />
        </div>
      </SettingsCard>
    </section>
  );
}
