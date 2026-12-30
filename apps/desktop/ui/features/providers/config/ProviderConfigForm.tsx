/**
 * Instance runtime options form (Card 3): renders flat runtime fields (OpenCode local/remote mode,
 * conditional program path and isolated homes, launchArgs, ACP args, and compact custom environment
 * variables) with a sticky dirty-only Save/Reset bar.
 */

import { FolderSearch, RotateCcw, Save } from "lucide-react";
import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/Button";
import { AppSelect } from "@/components/FormField";
import { SettingsCard, SettingsRow } from "@/components/SettingsLayout";
import { AppSpinner } from "@/components/Spinner";
import { StatusBadge } from "@/components/StatusBadge";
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
  onSave: () => Promise<void>;
  onResetDraft: () => void;
}

// Renders runtime options flat inside Card 3 plus a sticky dirty-only Save/Reset bar.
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
  const managedEnvRows = draft.environment.filter((row) =>
    managedKeys.has(row.name.trim()),
  );
  const customEnvRows = draft.environment.filter(
    (row) => !managedKeys.has(row.name.trim()),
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
          <ProviderEnvVarsEditor
            rows={customEnvRows}
            disabled={saving}
            onChange={(nextCustomRows) =>
              onDraftChange((prev) => ({
                ...prev,
                environment: [...managedEnvRows, ...nextCustomRows],
              }))
            }
          />
        </div>
      </SettingsCard>

      {dirty && (
        <div
          data-testid="provider-save-bar"
          className="sticky bottom-3 z-10 flex items-center justify-between gap-2 rounded-xl border border-border bg-card px-4 py-3"
        >
          <StatusBadge tone="warning" data-testid="provider-unsaved-badge">
            {t("provider.unsavedChanges")}
          </StatusBadge>
          <div className="flex items-center gap-2">
            <Button
              type="button"
              variant="ghost"
              size="default"
              data-testid="provider-reset-button"
              disabled={saving}
              onClick={onResetDraft}
            >
              <RotateCcw data-icon="inline-start" />
              {t("provider.resetChanges")}
            </Button>
            <Button
              type="button"
              variant="default"
              size="default"
              data-testid="provider-save-button"
              disabled={saving || validationError !== null}
              onClick={() => void onSave()}
            >
              {saving ? (
                <AppSpinner data-icon="inline-start" />
              ) : (
                <Save data-icon="inline-start" />
              )}
              {t("provider.saveAndProbe")}
            </Button>
          </div>
        </div>
      )}
    </section>
  );
}
