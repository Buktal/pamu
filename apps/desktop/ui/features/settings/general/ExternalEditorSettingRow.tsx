/**
 * Renders the preferred external editor row inside Settings -> General: a command or executable
 * path saved on demand, cleared back to auto-detection, with inline saved feedback.
 */

import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { useSettingsStore } from "@/state";
import { PathSettingField } from "./PathSettingField";

// Compact row for configuring the preferred external IDE/editor command or executable path.
export function ExternalEditorSettingRow() {
  const { t } = useTranslation();
  const savedEditor = useSettingsStore(
    (state) => state.settings.preferredExternalEditor,
  );
  const setPreferredExternalEditor = useSettingsStore(
    (state) => state.setPreferredExternalEditor,
  );
  const [draft, setDraft] = useState(savedEditor ?? "");
  const [savedNotice, setSavedNotice] = useState(false);
  const isDirty = draft.trim() !== (savedEditor ?? "").trim();

  useEffect(() => {
    setDraft(savedEditor ?? "");
  }, [savedEditor]);

  const handleSave = async () => {
    const ok = await setPreferredExternalEditor(draft.trim() || null);
    if (ok) {
      setSavedNotice(true);
    } else {
      setDraft(
        useSettingsStore.getState().settings.preferredExternalEditor ?? "",
      );
    }
  };

  return (
    <PathSettingField
      testId="external-editor-setting-row"
      testIdPrefix="external-editor"
      label={t("settings.general.externalEditor.label")}
      description={t("settings.general.externalEditor.description")}
      value={draft}
      placeholder={t("settings.general.externalEditor.placeholder")}
      busy={false}
      saving={false}
      isDirty={isDirty}
      canReset={Boolean(savedEditor)}
      resetLabel={t("settings.general.externalEditor.clearAction")}
      saveLabel={t("settings.general.externalEditor.saveAction")}
      errorMessage={null}
      savedMessage={
        savedNotice ? t("settings.general.externalEditor.savedNotice") : null
      }
      onChange={(value) => {
        setDraft(value);
        setSavedNotice(false);
      }}
      onSave={() => void handleSave()}
      onReset={() => {
        setDraft("");
        setSavedNotice(false);
        void setPreferredExternalEditor(null);
      }}
    />
  );
}
