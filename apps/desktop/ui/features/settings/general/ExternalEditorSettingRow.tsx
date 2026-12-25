/**
 * Renders the preferred external editor row inside Settings -> General: preset chips,
 * manual command or native file-picked executable path, real saving/error states, and inline saved feedback.
 */

import { cn } from "cn";
import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { isDesktopHost, pickProviderExecutable } from "@/agent/shell";
import { Button } from "@/components/Button";
import { matchesSettingsRowSearch } from "@/components/SettingsLayout";
import { useNavigationStore, useSettingsStore } from "@/state";
import { PathSettingField } from "./PathSettingField";

const EDITOR_PRESETS = [
  { id: "code", label: "VS Code", command: "code" },
  { id: "cursor", label: "Cursor", command: "cursor" },
  { id: "zed", label: "Zed", command: "zed" },
  { id: "webstorm", label: "WebStorm", command: "webstorm" },
] as const;

// Compact row for configuring the preferred external IDE/editor command or executable path.
export function ExternalEditorSettingRow() {
  const { t } = useTranslation();
  const settingsSearch = useNavigationStore((state) => state.settingsSearch);
  const savedEditor = useSettingsStore(
    (state) => state.settings.preferredExternalEditor,
  );
  const setPreferredExternalEditor = useSettingsStore(
    (state) => state.setPreferredExternalEditor,
  );
  const [draft, setDraft] = useState(savedEditor ?? "");
  const [saving, setSaving] = useState(false);
  const [picking, setPicking] = useState(false);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [savedNotice, setSavedNotice] = useState(false);
  const isDirty = draft.trim() !== (savedEditor ?? "").trim();

  useEffect(() => {
    setDraft(savedEditor ?? "");
  }, [savedEditor]);

  const persistValue = async (nextRaw: string) => {
    setSaving(true);
    setErrorMessage(null);
    setSavedNotice(false);
    try {
      const ok = await setPreferredExternalEditor(nextRaw.trim() || null);
      if (ok) {
        setSavedNotice(true);
      } else {
        setErrorMessage(t("settings.general.externalEditor.errorSaveFailed"));
        setDraft(
          useSettingsStore.getState().settings.preferredExternalEditor ?? "",
        );
      }
    } finally {
      setSaving(false);
    }
  };

  const handleBrowse = async () => {
    if (!isDesktopHost() || saving || picking) return;
    setPicking(true);
    setErrorMessage(null);
    try {
      const picked = await pickProviderExecutable();
      if (picked) {
        setDraft(picked);
        await persistValue(picked);
      }
    } finally {
      setPicking(false);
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
      busy={saving || picking}
      saving={saving}
      isDirty={isDirty}
      canReset={Boolean(savedEditor)}
      resetLabel={t("settings.general.externalEditor.clearAction")}
      saveLabel={t("settings.general.externalEditor.saveAction")}
      browseLabel={
        isDesktopHost()
          ? t("settings.general.externalEditor.browseAction")
          : undefined
      }
      errorMessage={errorMessage}
      savedMessage={
        savedNotice ? t("settings.general.externalEditor.savedNotice") : null
      }
      highlighted={matchesSettingsRowSearch(settingsSearch, [
        t("settings.general.externalEditor.label"),
        "editor",
        "ide",
        "vscode",
        "cursor",
        "zed",
        "编辑器",
      ])}
      onChange={(value) => {
        setDraft(value);
        setErrorMessage(null);
        setSavedNotice(false);
      }}
      onSave={() => void persistValue(draft)}
      onBrowse={() => void handleBrowse()}
      onReset={() => {
        setDraft("");
        void persistValue("");
      }}
    >
      <div className="flex flex-wrap items-center gap-1.5">
        {EDITOR_PRESETS.map((preset) => {
          const active = draft.trim().toLowerCase() === preset.command;
          return (
            <Button
              key={preset.id}
              type="button"
              variant="outline"
              size="sm"
              disabled={saving || picking}
              aria-pressed={active}
              data-testid={`external-editor-preset-${preset.id}`}
              onClick={() => {
                setDraft(preset.command);
                void persistValue(preset.command);
              }}
              className={cn(
                "font-normal",
                active && "border-ring bg-selected text-foreground",
              )}
            >
              {preset.label}
            </Button>
          );
        })}
      </div>
    </PathSettingField>
  );
}
