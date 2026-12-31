/**
 * Environment variable editor for Provider Instances supporting normal and `sensitive` secret bindings.
 * Delegates row editing and zero-echo 3-state secret transitions to shared `SecretKeyValueRowsEditor`.
 */

import { MAX_ENV_VARS_PER_INSTANCE } from "@pamu/contracts";
import { useTranslation } from "react-i18next";
import { SecretKeyValueRowsEditor } from "@/components/secret-field";
import type { EnvVarDraftRow } from "./providerFieldSchema";

export interface ProviderEnvVarsEditorProps {
  rows: readonly EnvVarDraftRow[];
  disabled?: boolean;
  onChange: (next: EnvVarDraftRow[]) => void;
}

// Mirrors Rust bounds from core/provider-api/src/instances/{mod.rs,patch.rs}.
const MAX_ENV_VAR_NAME_LEN = 128;
const MAX_ENV_VAR_VALUE_BYTES = 8192;

// Renders an editable list of instance environment variables with strict sensitive-value masking.
export function ProviderEnvVarsEditor({
  rows,
  disabled = false,
  onChange,
}: ProviderEnvVarsEditorProps) {
  const { t } = useTranslation();

  return (
    <SecretKeyValueRowsEditor
      rows={rows}
      label={t("provider.envVarsLabel")}
      description={t("provider.envVarsHint")}
      addLabel={t("provider.envAddRow")}
      keyLabel={t("provider.envNamePlaceholder")}
      valueLabel={t("provider.envValuePlaceholder")}
      keyPlaceholder={t("provider.envNamePlaceholder")}
      valuePlaceholder={t("provider.envValuePlaceholder")}
      secretPlaceholder={t("provider.secretEnterNewPlaceholder")}
      sensitiveLabel={t("provider.envSensitiveShort")}
      removeLabel={t("provider.envRemoveRow")}
      disabled={disabled}
      maxRows={MAX_ENV_VARS_PER_INSTANCE}
      maxNameBytes={MAX_ENV_VAR_NAME_LEN}
      maxValueBytes={MAX_ENV_VAR_VALUE_BYTES}
      containerTestId="provider-env-editor"
      addButtonTestId="env-add-row-button"
      rowIdPrefix="env-new"
      getRowTestIds={(_row, index) => ({
        row: `env-row-${index}`,
        valueInput: `env-value-input-${index}`,
        maskedBadge: `env-masked-badge-${index}`,
        replaceSecret: `env-replace-secret-${index}`,
        clearSecret: `env-clear-secret-${index}`,
        keepSecret: `env-keep-secret-${index}`,
        sensitiveToggle: `env-sensitive-toggle-${index}`,
      })}
      onChange={(next) => onChange(next)}
    />
  );
}
