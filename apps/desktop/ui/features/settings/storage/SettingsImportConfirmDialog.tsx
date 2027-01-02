/**
 * Confirmation modal for importing a portable `settings.json` file with `merge` vs `replace`
 * preview, skipped field/entry warnings, credential handling notice, and automatic backup notice.
 */
import type {
  SettingsImportMode,
  SettingsImportPreview,
} from "@pamu/contracts";
import { FileUp } from "lucide-react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/Button";
import { ConfirmDialog } from "@/components/ConfirmDialog";
import { SegmentedControl } from "@/components/SegmentedControl";
import { AppSpinner } from "@/components/Spinner";
import { StatusAlert } from "@/components/StatusAlert";

function SettingsImportPreviewSummary({
  preview,
  loadingPreview,
}: {
  preview: SettingsImportPreview;
  loadingPreview: boolean;
}) {
  const { t } = useTranslation();
  const changeParts: string[] = [];
  if (preview.changedPreferenceCount > 0) {
    changeParts.push(
      t("dataStorage.importSettingsSummaryPreferences", {
        count: preview.changedPreferenceCount,
      }),
    );
  }
  if (preview.changedProviderCount > 0) {
    changeParts.push(
      t("dataStorage.importSettingsSummaryProviders", {
        count: preview.changedProviderCount,
      }),
    );
  }
  if (preview.changedExternalMcpCount > 0) {
    changeParts.push(
      t("dataStorage.importSettingsSummaryExternalMcps", {
        count: preview.changedExternalMcpCount,
      }),
    );
  }
  if (preview.changedShortcutCount > 0) {
    changeParts.push(
      t("dataStorage.importSettingsSummaryShortcuts", {
        count: preview.changedShortcutCount,
      }),
    );
  }
  if (preview.changedCommandRuleScopeCount > 0) {
    changeParts.push(
      t("dataStorage.importSettingsSummaryCommandRules", {
        count: preview.changedCommandRuleScopeCount,
      }),
    );
  }

  const credentialNotes: string[] = [];
  if (preview.preservedLocalSecretRefs > 0) {
    credentialNotes.push(
      t("dataStorage.importSettingsSummarySecretsPreserved", {
        count: preview.preservedLocalSecretRefs,
      }),
    );
  }
  if (preview.strippedSecretRefs > 0) {
    credentialNotes.push(
      t("dataStorage.importSettingsSummarySecretsStripped", {
        count: preview.strippedSecretRefs,
      }),
    );
  }
  if (credentialNotes.length === 0) {
    credentialNotes.push(t("dataStorage.importSettingsSummarySecretsExcluded"));
  }

  const skippedItems = [...preview.skippedKeys, ...preview.skippedEntries];
  const changeText =
    changeParts.length > 0
      ? changeParts.join(" · ")
      : t("dataStorage.importSettingsSummaryNoChanges");

  return (
    <dl
      data-testid="settings-import-preview-summary"
      className="grid grid-cols-1 divide-y divide-border-subtle border-y border-border-subtle sm:grid-cols-[max-content_minmax(0,1fr)] sm:gap-x-3"
    >
      <div className="grid grid-cols-1 gap-1 py-2 text-sm sm:col-span-2 sm:grid-cols-subgrid sm:items-baseline sm:gap-y-1">
        <dt className="whitespace-nowrap font-medium text-foreground">
          {t("dataStorage.importSettingsSummaryChangesLabel")}
        </dt>
        <dd className="m-0 min-w-0 text-pretty text-foreground">
          {loadingPreview ? (
            <span className="inline-flex items-center gap-1.5 text-muted-foreground">
              <AppSpinner />
              <span>{t("dataStorage.importSettingsLoadingPreview")}</span>
            </span>
          ) : (
            changeText
          )}
        </dd>
      </div>
      {skippedItems.length > 0 && (
        <div className="grid grid-cols-1 gap-1 py-2 text-sm sm:col-span-2 sm:grid-cols-subgrid sm:items-baseline sm:gap-y-1">
          <dt className="whitespace-nowrap font-medium text-muted-foreground">
            {t("dataStorage.importSettingsSummarySkippedLabel")}
          </dt>
          <dd
            data-testid="settings-import-skipped-items"
            className="m-0 min-w-0 font-mono text-xs break-words [overflow-wrap:anywhere] text-muted-foreground"
          >
            {t("dataStorage.importSettingsSummarySkippedItems", {
              items: skippedItems.join(", "),
            })}
          </dd>
        </div>
      )}
      <div className="grid grid-cols-1 gap-1 py-2 text-sm sm:col-span-2 sm:grid-cols-subgrid sm:items-baseline sm:gap-y-1">
        <dt className="whitespace-nowrap font-medium text-muted-foreground">
          {t("dataStorage.importSettingsSummarySecretsLabel")}
        </dt>
        <dd className="m-0 min-w-0 text-pretty text-muted-foreground">
          {credentialNotes.join(" ")}
        </dd>
      </div>
      <div className="grid grid-cols-1 gap-1 py-2 text-sm sm:col-span-2 sm:grid-cols-subgrid sm:items-baseline sm:gap-y-1">
        <dt className="whitespace-nowrap font-medium text-muted-foreground">
          {t("dataStorage.importSettingsSummaryBackupLabel")}
        </dt>
        <dd className="m-0 min-w-0 text-pretty text-muted-foreground">
          {t("dataStorage.importSettingsSummaryBackupHint")}
        </dd>
      </div>
    </dl>
  );
}

export interface SettingsImportConfirmContentProps {
  filePath: string | null;
  mode: SettingsImportMode;
  preview: SettingsImportPreview | null;
  loadingPreview: boolean;
  busy: boolean;
  errorText: string | null;
  onModeChange: (mode: SettingsImportMode) => void;
}

// Renders the modal body (file path, Merge/Replace segmented control, and preview summary).
export function SettingsImportConfirmContent({
  filePath,
  mode,
  preview,
  loadingPreview,
  busy,
  errorText,
  onModeChange,
}: SettingsImportConfirmContentProps) {
  const { t } = useTranslation();

  return (
    <div className="flex flex-col gap-3">
      {errorText && (
        <StatusAlert tone="destructive" role="alert" title={errorText} />
      )}
      {filePath && (
        <div
          data-testid="import-settings-file-path"
          className="max-h-20 overflow-auto rounded-lg bg-surface-recessed px-3.5 py-2 font-mono text-xs break-words [overflow-wrap:anywhere] text-foreground select-all"
        >
          {filePath}
        </div>
      )}
      <div className="flex flex-col gap-1.5">
        <div className="flex items-center justify-between gap-2">
          <span className="text-sm font-medium text-foreground">
            {t("dataStorage.importSettingsModeLabel")}
          </span>
          <SegmentedControl<SettingsImportMode>
            value={mode}
            onValueChange={onModeChange}
            ariaLabel={t("dataStorage.importSettingsModeLabel")}
            disabled={busy || loadingPreview}
            testId="import-settings-mode-control"
            options={[
              {
                value: "merge",
                label: t("dataStorage.importSettingsModeMerge"),
                testId: "import-settings-mode-merge",
              },
              {
                value: "replace",
                label: t("dataStorage.importSettingsModeReplace"),
                testId: "import-settings-mode-replace",
              },
            ]}
          />
        </div>
        <p className="m-0 text-xs text-muted-foreground">
          {mode === "merge"
            ? t("dataStorage.importSettingsModeMergeHint")
            : t("dataStorage.importSettingsModeReplaceHint")}
        </p>
      </div>
      {preview && (
        <SettingsImportPreviewSummary
          preview={preview}
          loadingPreview={loadingPreview}
        />
      )}
    </div>
  );
}

export interface SettingsImportConfirmDialogProps {
  open: boolean;
  busy: boolean;
  filePath: string | null;
  mode: SettingsImportMode;
  preview: SettingsImportPreview | null;
  loadingPreview: boolean;
  errorText: string | null;
  onModeChange: (mode: SettingsImportMode) => void;
  onCancel: () => void;
  onConfirm: () => void;
}

// Renders the preview-before-commit modal for importing a portable settings.json file.
export function SettingsImportConfirmDialog({
  open,
  busy,
  filePath,
  mode,
  preview,
  loadingPreview,
  errorText,
  onModeChange,
  onCancel,
  onConfirm,
}: SettingsImportConfirmDialogProps) {
  const { t } = useTranslation();

  return (
    <ConfirmDialog
      open={open}
      onOpenChange={(nextOpen) => {
        if (!nextOpen) onCancel();
      }}
      locked={busy}
      busy={busy}
      icon={<FileUp />}
      closeLabel={t("dataStorage.cancel")}
      contentTestId="import-settings-confirm-dialog"
      title={t("dataStorage.confirmImportSettings")}
      description={t("dataStorage.importSettingsDescriptionModal")}
      footer={
        <>
          <Button
            size="default"
            variant="outline"
            disabled={busy}
            onClick={onCancel}
          >
            {t("dataStorage.cancel")}
          </Button>
          <Button
            size="default"
            variant="default"
            disabled={busy || loadingPreview || preview === null}
            data-testid="confirm-import-settings-button"
            onClick={onConfirm}
          >
            {busy && <AppSpinner data-icon="inline-start" />}
            <span>{t("dataStorage.confirmImportSettingsAction")}</span>
          </Button>
        </>
      }
    >
      <SettingsImportConfirmContent
        filePath={filePath}
        mode={mode}
        preview={preview}
        loadingPreview={loadingPreview}
        busy={busy}
        errorText={errorText}
        onModeChange={onModeChange}
      />
    </ConfirmDialog>
  );
}
