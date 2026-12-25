/**
 * Instance settings form: renders runtime options flat (OpenCode local/remote toggle,
 * conditional program path and isolated homes, custom models, launchArgs, ACP args,
 * and compact environment variables) with a sticky dirty-only Save/Reset bar.
 */

import { FolderSearch, RotateCcw, Save } from "lucide-react";
import { useState } from "react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/Button";
import { SegmentedControl } from "@/components/SegmentedControl";
import { AppSpinner } from "@/components/Spinner";
import { StatusBadge } from "@/components/StatusBadge";
import type { ProviderInstanceState } from "@/features/providers/status/useProviderInstances";
import { AntigravityAuthFields } from "./AntigravityAuthFields";
import { ProviderApiCredentialsPanel } from "./ProviderApiCredentialsPanel";
import { ProviderConfigFields } from "./ProviderConfigFields";
import { ProviderCustomModelsField } from "./ProviderCustomModelsField";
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
  /** Hides auth/API credentials owned by Card 1 when rendered inside `ProviderDetailSection`. */
  showConnectionFields?: boolean;
  onDraftChange: (
    updater: (prev: ProviderInstanceFormDraft) => ProviderInstanceFormDraft,
  ) => void;
  onBrowseExecutable: () => Promise<string | null>;
  onBrowseDirectory: () => Promise<string | null>;
  onSave: () => Promise<void>;
  onResetDraft: () => void;
}

// Renders runtime options flat inside Card 2 plus a sticky dirty-only Save/Reset bar.
export function ProviderConfigForm({
  active,
  draft,
  isDirty,
  hostActionsAvailable,
  saving,
  showConnectionFields = true,
  onDraftChange,
  onBrowseExecutable,
  onBrowseDirectory,
  onSave,
  onResetDraft,
}: ProviderConfigFormProps) {
  const { t } = useTranslation();
  const providerKind = active.instance.providerKind;
  const dirty = isDirty ?? isInstanceDraftDirty(active.instance, draft);
  const validationError = validateEditInstanceDraft(providerKind, draft);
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

  const currentExecutableValue =
    providerKind === "acp" ? draft.commandPath : draft.binaryPath;
  const shouldShowExecutableField =
    providerKind === "acp" ||
    !active.readiness.cliAvailable ||
    currentExecutableValue.trim().length > 0 ||
    showCustomPath;
  const hideEmptyHomePaths = active.instance.builtinDefault;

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
      <div
        data-testid="provider-runtime-options-card"
        className="flex flex-col gap-4 rounded-xl border border-border-subtle bg-surface p-4"
      >
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-2">
            <h3 className="text-base font-medium text-foreground">
              {showConnectionFields
                ? t("provider.configSectionTitle")
                : t("provider.runtimeOptionsTitle")}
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
          {showConnectionFields && providerKind === "antigravity" && (
            <AntigravityAuthFields
              draft={draft}
              disabled={saving}
              onDraftChange={onDraftChange}
            />
          )}
          {showConnectionFields && (
            <ProviderApiCredentialsPanel
              key={active.instance.id}
              providerKind={providerKind}
              rows={draft.environment}
              disabled={saving}
              onChange={(nextEnv) =>
                onDraftChange((prev) => ({ ...prev, environment: nextEnv }))
              }
            />
          )}
          {providerKind === "opencode" && (
            <div className="flex flex-wrap items-center justify-between gap-2">
              <span className="text-sm font-medium text-foreground">
                {t("provider.opencodeModeLabel")}
              </span>
              <SegmentedControl
                value={opencodeMode}
                onValueChange={handleOpencodeModeChange}
                ariaLabel={t("provider.opencodeModeLabel")}
                testId="opencode-mode-control"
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
            </div>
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
            hideEmptyHomePaths={hideEmptyHomePaths}
            hideRemoteFields={
              providerKind === "opencode" && opencodeMode === "local"
            }
            onDraftChange={onDraftChange}
            onBrowseDirectory={onBrowseDirectory}
          />
          <ProviderCustomModelsField
            models={draft.customModels}
            disabled={saving}
            onChange={(next) =>
              onDraftChange((prev) => ({ ...prev, customModels: next }))
            }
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
      </div>

      {dirty && (
        <div
          data-testid="provider-save-bar"
          className="sticky bottom-0 z-10 -mx-5 -mb-5 flex items-center justify-end gap-2 rounded-br-xl border-t border-border bg-card px-5 py-3"
        >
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
      )}
    </section>
  );
}
