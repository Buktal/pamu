/**
 * Instance settings form: every real setting for the agent shown flat under one "Settings" heading
 * (sign-in method, API key and endpoint, program path, provider fields, custom models, environment
 * variables) with short labels, one-line hints, and a single dirty-gated save bar.
 */

import { RotateCcw, Save } from "lucide-react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/Button";
import { StatusBadge } from "@/components/StatusBadge";
import { Spinner } from "@/components/ui/spinner";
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
  onDraftChange: (
    updater: (prev: ProviderInstanceFormDraft) => ProviderInstanceFormDraft,
  ) => void;
  onBrowseExecutable: () => Promise<string | null>;
  onBrowseDirectory: () => Promise<string | null>;
  onSave: () => Promise<void>;
  onResetDraft: () => void;
}

// Renders all instance settings flat with one Reset/Save bar.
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
  const dirty = isDirty ?? isInstanceDraftDirty(active.instance, draft);
  const validationError = validateEditInstanceDraft(providerKind, draft);
  const managedKeys = getManagedApiCredentialEnvKeys(providerKind);
  const managedEnvRows = draft.environment.filter((row) =>
    managedKeys.has(row.name.trim()),
  );
  const customEnvRows = draft.environment.filter(
    (row) => !managedKeys.has(row.name.trim()),
  );

  return (
    <section
      data-testid="provider-config-form"
      className="flex flex-col gap-4 border-t border-border-subtle pt-4"
    >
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

      <div className="flex flex-col gap-4">
        {providerKind === "antigravity" && (
          <AntigravityAuthFields
            draft={draft}
            disabled={saving}
            onDraftChange={onDraftChange}
          />
        )}
        <ProviderApiCredentialsPanel
          key={active.instance.id}
          providerKind={providerKind}
          rows={draft.environment}
          disabled={saving}
          onChange={(nextEnv) =>
            onDraftChange((prev) => ({ ...prev, environment: nextEnv }))
          }
        />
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
        <ProviderConfigFields
          providerKind={providerKind}
          draft={draft}
          hostActionsAvailable={hostActionsAvailable}
          saving={saving}
          urlInvalid={validationError === "provider.invalidServerUrl"}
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

      <div className="flex items-center justify-end gap-2 border-t border-border-subtle pt-3">
        <Button
          type="button"
          variant="ghost"
          size="sm"
          data-testid="provider-reset-button"
          disabled={saving || !dirty}
          onClick={onResetDraft}
        >
          <RotateCcw data-icon="inline-start" />
          {t("provider.resetChanges")}
        </Button>
        <Button
          type="button"
          variant={dirty ? "default" : "outline"}
          size="sm"
          data-testid="provider-save-button"
          disabled={saving || !dirty || validationError !== null}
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
    </section>
  );
}
