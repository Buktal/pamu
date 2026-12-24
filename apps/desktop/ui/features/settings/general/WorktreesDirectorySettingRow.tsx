/**
 * Renders the "Worktree copy folder" setting row inside Settings -> General.
 * Mirrors TerminalShellSettingRow ergonomics with manual path input, native folder picker,
 * reset-to-default, and client-side validation; the default folder is shown as the placeholder.
 */

import { MAX_WORKTREE_DIRECTORY_CHARS } from "@pamu/contracts";
import { useEffect, useMemo, useSyncExternalStore } from "react";
import { useTranslation } from "react-i18next";
import { useSettingsStore } from "@/state";
import { PathSettingField } from "./PathSettingField";
import {
  createWorktreesDirectorySettingController,
  type WorktreesDirectorySettingState,
} from "./worktreesDirectorySetting";

export interface WorktreesDirectorySettingRowViewProps {
  state: WorktreesDirectorySettingState;
  onDraftChange: (value: string) => void;
  onSave: () => Promise<boolean>;
  onBrowse: () => Promise<boolean>;
  onResetToDefault: () => Promise<boolean>;
}

// Pure presentational row for the worktree copy folder inside Settings -> General (exported for SSR tests).
export function WorktreesDirectorySettingRowView({
  state,
  onDraftChange,
  onSave,
  onBrowse,
  onResetToDefault,
}: WorktreesDirectorySettingRowViewProps) {
  const { t } = useTranslation();
  const busy = state.saving || state.picking;
  const canReset =
    !busy && (state.savedDirectory !== null || state.draft.trim().length > 0);
  const defaultDir = state.info?.defaultDirectory ?? null;

  return (
    <PathSettingField
      testId="settings-worktrees-directory-row"
      testIdPrefix="worktrees-directory"
      label={t("settings.general.worktreesDirectory.label")}
      description={t("settings.general.worktreesDirectory.description")}
      value={state.draft}
      placeholder={
        defaultDir
          ? t("settings.general.worktreesDirectory.placeholder", {
              dir: defaultDir,
            })
          : t("settings.general.worktreesDirectory.placeholderFallback")
      }
      busy={busy}
      saving={state.saving}
      isDirty={state.isDirty}
      canReset={canReset}
      resetLabel={t("settings.general.worktreesDirectory.resetAction")}
      saveLabel={t("settings.general.worktreesDirectory.saveAction")}
      browseLabel={t("settings.general.worktreesDirectory.browseAction")}
      errorMessage={
        state.errorKey
          ? t(state.errorKey, { max: MAX_WORKTREE_DIRECTORY_CHARS })
          : null
      }
      savedMessage={
        state.savedNotice
          ? t("settings.general.worktreesDirectory.savedNotice")
          : null
      }
      onChange={onDraftChange}
      onSave={() => void onSave()}
      onReset={() => void onResetToDefault()}
      onBrowse={() => void onBrowse()}
    />
  );
}

// Stateful Settings -> General row bound to useSettingsStore and the desktop ShellTransport facade.
export function WorktreesDirectorySettingRow() {
  const savedDirectory = useSettingsStore(
    (state) => state.settings.worktreesDirectory,
  );

  const controller = useMemo(
    () => createWorktreesDirectorySettingController(),
    [],
  );

  const state = useSyncExternalStore(
    controller.subscribe,
    controller.getState,
    controller.getState,
  );

  useEffect(() => {
    controller.syncSavedDirectory(savedDirectory);
  }, [controller, savedDirectory]);

  useEffect(() => {
    void controller.refreshInfo();
  }, [controller]);

  return (
    <WorktreesDirectorySettingRowView
      state={state}
      onDraftChange={controller.setDraft}
      onSave={controller.save}
      onBrowse={controller.browse}
      onResetToDefault={controller.resetToDefault}
    />
  );
}
