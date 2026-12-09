/**
 * Environment variable editor for Provider Instances supporting normal and `sensitive` secret bindings.
 * Reuses `SecretField` (compact mode) for sensitive rows so stored values are never echoed and
 * keep/set/clear transitions stay consistent across every secret channel.
 */

import { Plus, Trash2 } from "lucide-react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/Button";
import { FormFieldDescription, FormFieldLabel } from "@/components/FormField";
import { StatusBadge } from "@/components/StatusBadge";
import { ToggleSwitch } from "@/components/ToggleSwitch";
import { Input } from "@/components/ui/input";
import type { EnvVarDraftRow } from "./driverFieldSchema";
import { SecretField, type SecretFieldDraft } from "./SecretField";

export interface ProviderEnvVarsEditorProps {
  rows: readonly EnvVarDraftRow[];
  disabled?: boolean;
  onChange: (next: EnvVarDraftRow[]) => void;
}

// Projects a sensitive EnvVarDraftRow onto a SecretFieldDraft for the shared SecretField editor.
function envRowToSecretDraft(row: EnvVarDraftRow): SecretFieldDraft {
  return {
    hasStoredSecret: row.hasStoredSecret,
    mode: row.secretMode,
    inputValue: row.value,
  };
}

// Applies a SecretFieldDraft transition back onto an EnvVarDraftRow without echoing stored values.
function applySecretDraftToEnvRow(
  row: EnvVarDraftRow,
  secret: SecretFieldDraft,
): EnvVarDraftRow {
  return {
    ...row,
    hasStoredSecret: secret.hasStoredSecret,
    secretMode: secret.mode,
    value: secret.inputValue,
  };
}

// Renders an editable list of instance environment variables with strict sensitive-value masking.
export function ProviderEnvVarsEditor({
  rows,
  disabled = false,
  onChange,
}: ProviderEnvVarsEditorProps) {
  const { t } = useTranslation();

  // Updates a single environment variable row identified by rowId.
  const updateRow = (
    rowId: string,
    updater: (row: EnvVarDraftRow) => EnvVarDraftRow,
  ) => {
    onChange(rows.map((row) => (row.rowId === rowId ? updater(row) : row)));
  };

  // Appends a blank non-sensitive environment variable row.
  const addRow = () => {
    const nextRow: EnvVarDraftRow = {
      rowId: `env-new-${Date.now()}-${rows.length}`,
      name: "",
      sensitive: false,
      value: "",
      hasStoredSecret: false,
      secretMode: "set",
    };
    onChange([...rows, nextRow]);
  };

  // Removes an environment variable row by rowId.
  const removeRow = (rowId: string) => {
    onChange(rows.filter((row) => row.rowId !== rowId));
  };

  return (
    <div
      data-testid="provider-env-editor"
      className="flex flex-col gap-2.5 rounded-xl border border-border-subtle bg-card p-3.5"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex min-w-0 flex-col gap-0.5">
          <div className="flex items-center gap-2">
            <FormFieldLabel>{t("provider.envVarsLabel")}</FormFieldLabel>
            {rows.length > 0 && (
              <StatusBadge tone="neutral" className="font-mono tabular-nums">
                {rows.length}
              </StatusBadge>
            )}
          </div>
          <FormFieldDescription className="text-ui-xs">
            {t("provider.envVarsHint")}
          </FormFieldDescription>
        </div>
        <Button
          type="button"
          variant="outline"
          size="xs"
          data-testid="env-add-row-button"
          disabled={disabled}
          onClick={addRow}
        >
          <Plus data-icon="inline-start" />
          {t("provider.envAddRow")}
        </Button>
      </div>

      {rows.length === 0 ? (
        <p className="text-ui-xs text-subtle-foreground">
          {t("provider.envEmpty")}
        </p>
      ) : (
        <div className="flex flex-col gap-2">
          {rows.map((row, index) => (
            <div
              key={row.rowId}
              data-testid={`env-row-${index}`}
              className="flex flex-wrap items-center gap-2 rounded-lg border border-border-subtle bg-panel p-2"
            >
              <Input
                type="text"
                aria-label={t("provider.envNamePlaceholder")}
                placeholder={t("provider.envNamePlaceholder")}
                disabled={disabled}
                value={row.name}
                onChange={(event) =>
                  updateRow(row.rowId, (prev) => ({
                    ...prev,
                    name: event.target.value,
                  }))
                }
                className="h-8 w-40 shrink-0 border-input-border bg-input font-mono text-ui-sm text-foreground placeholder:text-subtle-foreground"
              />

              {row.sensitive ? (
                <SecretField
                  compact
                  draft={envRowToSecretDraft(row)}
                  disabled={disabled}
                  ariaLabel={t("provider.envValuePlaceholder")}
                  placeholder={t("provider.secretEnterNewPlaceholder")}
                  maskedBadgeTestId={`env-masked-badge-${index}`}
                  replaceTestId={`env-replace-secret-${index}`}
                  clearTestId={`env-clear-secret-${index}`}
                  keepTestId={`env-keep-secret-${index}`}
                  inputTestId={`env-value-input-${index}`}
                  onChange={(nextSecret) =>
                    updateRow(row.rowId, (prev) =>
                      applySecretDraftToEnvRow(prev, nextSecret),
                    )
                  }
                />
              ) : (
                <Input
                  type="text"
                  autoComplete="off"
                  data-testid={`env-value-input-${index}`}
                  aria-label={t("provider.envValuePlaceholder")}
                  placeholder={t("provider.envValuePlaceholder")}
                  disabled={disabled}
                  value={row.value}
                  onChange={(event) =>
                    updateRow(row.rowId, (prev) => ({
                      ...prev,
                      value: event.target.value,
                    }))
                  }
                  className="h-8 min-w-0 flex-1 border-input-border bg-input font-mono text-ui-sm text-foreground placeholder:text-subtle-foreground"
                />
              )}

              <div className="flex shrink-0 items-center gap-1.5">
                <ToggleSwitch
                  checked={row.sensitive}
                  disabled={disabled}
                  ariaLabel={t("provider.envSensitiveLabel")}
                  testId={`env-sensitive-toggle-${index}`}
                  onCheckedChange={(nextSensitive) =>
                    updateRow(row.rowId, (prev) => ({
                      ...prev,
                      sensitive: nextSensitive,
                      value: nextSensitive ? "" : prev.value,
                      secretMode: nextSensitive
                        ? prev.hasStoredSecret
                          ? "keep"
                          : "set"
                        : "keep",
                    }))
                  }
                />
                <span className="text-ui-xs text-muted-foreground">
                  {t("provider.envSensitiveShort")}
                </span>
              </div>

              <Button
                type="button"
                variant="ghost"
                size="icon-xs"
                disabled={disabled}
                aria-label={t("provider.envRemoveRow")}
                onClick={() => removeRow(row.rowId)}
                className="shrink-0 text-muted-foreground hover:text-destructive"
              >
                <Trash2 />
              </Button>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}
