/**
 * Confirmation dialog guarding against silent data loss when closing a dirty file tab,
 * switching away from a workspace with unsaved buffers, or removing a workspace holding unsaved edits.
 */

import type { UnsavedFileBufferSummary } from "@pamu/contracts";
import { Save } from "lucide-react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/Button";
import { ConfirmDialog, ConfirmDialogBody } from "@/components/ConfirmDialog";
import { Spinner } from "@/components/ui/spinner";
import { extractPathBasename } from "@/features/workspaces";
import type { TranslationKey, TranslationParams } from "@/i18n";
import { UnsavedFileList } from "./UnsavedFileList";
import {
  type UnsavedGuardPrompt,
  useUnsavedGuardStore,
} from "./unsavedGuardStore";

export interface UnsavedChangesDialogBodyProps {
  prompt: UnsavedGuardPrompt;
  saving: boolean;
  onSaveAndContinue: () => void;
  onDiscardAndContinue: () => void;
  onCancel: () => void;
}

// Resolves localized title, description, and button copy for the active guard prompt variant.
function resolveGuardCopy(prompt: UnsavedGuardPrompt): {
  titleKey: TranslationKey;
  titleParams: TranslationParams;
  descriptionKey: TranslationKey;
  descriptionParams: TranslationParams;
  discardKey: TranslationKey;
  saveKey: TranslationKey;
  files: UnsavedFileBufferSummary[];
} {
  if (prompt.kind === "close_tab") {
    return {
      titleKey: "files.unsavedGuardCloseTabTitle",
      titleParams: { name: extractPathBasename(prompt.file.relativePath) },
      descriptionKey: "files.unsavedGuardCloseTabDescription",
      descriptionParams: {},
      discardKey: "files.unsavedGuardDiscardAndClose",
      saveKey: "files.unsavedGuardSaveAndClose",
      files: [prompt.file],
    };
  }
  if (prompt.kind === "remove_workspace") {
    return {
      titleKey: "files.unsavedGuardRemoveWorkspaceTitle",
      titleParams: {},
      descriptionKey: "files.unsavedGuardRemoveWorkspaceDescription",
      descriptionParams: { count: prompt.files.length },
      discardKey: "files.unsavedGuardDiscardAndContinue",
      saveKey: "files.unsavedGuardSaveAllAndContinue",
      files: prompt.files,
    };
  }
  return {
    titleKey: "files.unsavedGuardSwitchWorkspaceTitle",
    titleParams: {},
    descriptionKey: "files.unsavedGuardSwitchWorkspaceDescription",
    descriptionParams: { count: prompt.files.length },
    discardKey: "files.unsavedGuardDiscardAndContinue",
    saveKey: "files.unsavedGuardSaveAllAndContinue",
    files: prompt.files,
  };
}

// Renders the 3-choice action footer shared between the mounted guard modal and static tests.
function UnsavedChangesDialogFooter({
  saving,
  discardKey,
  saveKey,
  onCancel,
  onDiscardAndContinue,
  onSaveAndContinue,
}: {
  saving: boolean;
  discardKey: TranslationKey;
  saveKey: TranslationKey;
  onCancel: () => void;
  onDiscardAndContinue: () => void;
  onSaveAndContinue: () => void;
}) {
  const { t } = useTranslation();

  return (
    <>
      <Button
        type="button"
        variant="outline"
        data-testid="unsaved-guard-cancel"
        disabled={saving}
        onClick={onCancel}
      >
        {t("files.unsavedGuardCancel")}
      </Button>
      <Button
        type="button"
        variant="destructive-outline"
        data-testid="unsaved-guard-discard"
        disabled={saving}
        onClick={onDiscardAndContinue}
      >
        {t(discardKey)}
      </Button>
      <Button
        type="button"
        variant="default"
        data-testid="unsaved-guard-save"
        disabled={saving}
        onClick={onSaveAndContinue}
      >
        {saving ? (
          <>
            <Spinner className="size-3.5" />
            <span>{t("files.unsavedGuardSaving")}</span>
          </>
        ) : (
          <>
            <Save data-icon="inline-start" />
            <span>{t(saveKey)}</span>
          </>
        )}
      </Button>
    </>
  );
}

// Renders the scrollable list of affected dirty files inside the unsaved-changes guard dialog.
function UnsavedChangesDialogFileList({
  files,
}: {
  files: readonly UnsavedFileBufferSummary[];
}) {
  const { t } = useTranslation();

  return (
    <UnsavedFileList
      files={files}
      headingText={t("files.unsavedGuardFilesHeading", {
        count: files.length,
      })}
      statusKeys={{
        modified: "files.unsavedGuardStatusModified",
        conflict: "files.unsavedGuardStatusConflict",
        missing: "files.unsavedGuardStatusMissing",
      }}
      sectionTestId="unsaved-guard-files-list"
      getItemTestId={(file) => `unsaved-guard-file-${file.relativePath}`}
      className="flex max-h-60 flex-col gap-2 overflow-y-auto py-1"
    />
  );
}

// Pure dialog body shared between the portal modal and static-markup tests across locales.
export function UnsavedChangesDialogBody({
  prompt,
  saving,
  onSaveAndContinue,
  onDiscardAndContinue,
  onCancel,
}: UnsavedChangesDialogBodyProps) {
  const { t } = useTranslation();
  const copy = resolveGuardCopy(prompt);

  return (
    <ConfirmDialogBody
      tone="warning"
      busy={saving}
      title={t(copy.titleKey, copy.titleParams)}
      description={t(copy.descriptionKey, copy.descriptionParams)}
      footer={
        <UnsavedChangesDialogFooter
          saving={saving}
          discardKey={copy.discardKey}
          saveKey={copy.saveKey}
          onCancel={onCancel}
          onDiscardAndContinue={onDiscardAndContinue}
          onSaveAndContinue={onSaveAndContinue}
        />
      }
    >
      <UnsavedChangesDialogFileList files={copy.files} />
    </ConfirmDialogBody>
  );
}

// Store-connected confirmation modal mounted at the root shell level for tab-close and workspace navigation guards.
export function UnsavedChangesDialog() {
  const { t } = useTranslation();
  const prompt = useUnsavedGuardStore((state) => state.prompt);
  const saving = useUnsavedGuardStore((state) => state.saving);
  const saveAndContinue = useUnsavedGuardStore(
    (state) => state.saveAndContinue,
  );
  const discardAndContinue = useUnsavedGuardStore(
    (state) => state.discardAndContinue,
  );
  const cancel = useUnsavedGuardStore((state) => state.cancel);

  const copy = prompt ? resolveGuardCopy(prompt) : null;

  // Prevents dismissing the modal while a sequential save is actively writing to disk.
  const handleOpenChange = (nextOpen: boolean) => {
    if (!nextOpen && !saving) {
      cancel();
    }
  };

  return (
    <ConfirmDialog
      open={prompt !== null}
      onOpenChange={handleOpenChange}
      locked={saving}
      tone="warning"
      busy={saving}
      contentTestId="unsaved-guard-dialog"
      title={copy ? t(copy.titleKey, copy.titleParams) : ""}
      description={
        copy ? t(copy.descriptionKey, copy.descriptionParams) : undefined
      }
      footer={
        copy ? (
          <UnsavedChangesDialogFooter
            saving={saving}
            discardKey={copy.discardKey}
            saveKey={copy.saveKey}
            onCancel={cancel}
            onDiscardAndContinue={() => void discardAndContinue()}
            onSaveAndContinue={() => void saveAndContinue()}
          />
        ) : null
      }
    >
      {copy && <UnsavedChangesDialogFileList files={copy.files} />}
    </ConfirmDialog>
  );
}
