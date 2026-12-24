/**
 * Renders the "Default terminal" setting row inside Settings -> General.
 * Supports manual path/name input, native file picking, reset-to-auto-detect,
 * client-side boundary validation, and an honest PAMU_TERMINAL_SHELL env override notice.
 */

import { MAX_TERMINAL_SHELL_CHARS } from "@pamu/contracts";
import { AlertTriangle } from "lucide-react";
import { useEffect, useMemo, useSyncExternalStore } from "react";
import { useTranslation } from "react-i18next";
import { StatusAlert } from "@/components/StatusAlert";
import { useSettingsStore } from "@/state";
import { PathSettingField } from "./PathSettingField";
import {
  createTerminalShellSettingController,
  type TerminalShellSettingState,
} from "./terminalShellSetting";

export interface TerminalShellSettingRowViewProps {
  state: TerminalShellSettingState;
  onDraftChange: (value: string) => void;
  onSave: () => Promise<boolean>;
  onBrowse: () => Promise<boolean>;
  onResetToAuto: () => Promise<boolean>;
}

// Pure presentational row for Default Terminal inside Settings -> General (exported for SSR tests).
export function TerminalShellSettingRowView({
  state,
  onDraftChange,
  onSave,
  onBrowse,
  onResetToAuto,
}: TerminalShellSettingRowViewProps) {
  const { t } = useTranslation();
  const busy = state.saving || state.picking;
  const canReset =
    !busy && (state.savedShell !== null || state.draft.trim().length > 0);
  const autoDetectedShell = state.shellInfo?.autoDetectedShell ?? null;
  const envOverride =
    state.shellInfo?.source === "envOverride"
      ? (state.shellInfo.envOverride ?? state.shellInfo.effectiveShell)
      : null;

  return (
    <PathSettingField
      testId="settings-terminal-shell-row"
      testIdPrefix="terminal-shell"
      label={t("settings.general.terminalShell.label")}
      description={t("settings.general.terminalShell.description")}
      value={state.draft}
      placeholder={
        autoDetectedShell
          ? t("settings.general.terminalShell.placeholder", {
              shell: autoDetectedShell,
            })
          : t("settings.general.terminalShell.placeholderFallback")
      }
      busy={busy}
      saving={state.saving}
      isDirty={state.isDirty}
      canReset={canReset}
      resetLabel={t("settings.general.terminalShell.resetAction")}
      saveLabel={t("settings.general.terminalShell.saveAction")}
      browseLabel={t("settings.general.terminalShell.browseAction")}
      errorMessage={
        state.errorKey
          ? t(state.errorKey, { max: MAX_TERMINAL_SHELL_CHARS })
          : null
      }
      savedMessage={
        state.savedNotice
          ? t("settings.general.terminalShell.savedNotice")
          : null
      }
      onChange={onDraftChange}
      onSave={() => void onSave()}
      onReset={() => void onResetToAuto()}
      onBrowse={() => void onBrowse()}
    >
      {envOverride !== null && (
        <StatusAlert
          tone="warning"
          role="status"
          density="compact"
          data-testid="terminal-shell-env-override-notice"
          icon={<AlertTriangle />}
          title={t("settings.general.terminalShell.envOverrideTitle")}
          description={t(
            "settings.general.terminalShell.envOverrideDescription",
            {
              shell: envOverride,
            },
          )}
        />
      )}
    </PathSettingField>
  );
}

// Stateful Settings -> General row bound to useSettingsStore and the desktop ShellTransport facade.
export function TerminalShellSettingRow() {
  const savedShell = useSettingsStore((state) => state.settings.terminalShell);

  const controller = useMemo(() => createTerminalShellSettingController(), []);

  const state = useSyncExternalStore(
    controller.subscribe,
    controller.getState,
    controller.getState,
  );

  useEffect(() => {
    controller.syncSavedShell(savedShell);
  }, [controller, savedShell]);

  useEffect(() => {
    void controller.refreshShellInfo();
  }, [controller]);

  return (
    <TerminalShellSettingRowView
      state={state}
      onDraftChange={controller.setDraft}
      onSave={controller.save}
      onBrowse={controller.browse}
      onResetToAuto={controller.resetToAuto}
    />
  );
}
