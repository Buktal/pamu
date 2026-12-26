/**
 * Renders the "Default terminal" setting row inside Settings -> General as a single right-aligned
 * dropdown that saves immediately on change, retaining any previously saved custom shell path
 * and surfacing inline notices only when overridden by `PAMU_TERMINAL_SHELL` or when saving fails.
 */

import { MAX_TERMINAL_SHELL_CHARS } from "@pamu/contracts";
import { cn } from "cn";
import { AlertTriangle, Check } from "lucide-react";
import { useEffect, useMemo, useSyncExternalStore } from "react";
import { useTranslation } from "react-i18next";
import { AppSelect, type AppSelectOption } from "@/components/FormField";
import {
  matchesSettingsRowSearch,
  SettingsRow,
} from "@/components/SettingsLayout";
import { StatusAlert } from "@/components/StatusAlert";
import { useNavigationStore, useSettingsStore } from "@/state";
import {
  createTerminalShellSettingController,
  type TerminalShellSettingState,
} from "./terminalShellSetting";

const AUTO_SHELL_VALUE = "__auto__";

export interface TerminalShellSettingRowViewProps {
  state: TerminalShellSettingState;
  platform?: "windows" | "macos" | "linux";
  highlighted?: boolean;
  onSelectAuto: () => Promise<boolean>;
  onSelectShell: (shell: string) => Promise<boolean>;
}

// Lists platform shell candidates alongside any detected or previously saved custom shell path.
function resolveShellOptions(
  platform: "windows" | "macos" | "linux" | undefined,
  autoDetectedShell: string | null,
  savedShell: string | null,
): string[] {
  const candidates =
    platform === "windows"
      ? ["pwsh", "powershell.exe", "cmd.exe"]
      : ["/bin/zsh", "/bin/bash", "/usr/bin/fish", "/bin/sh"];
  const set = new Set<string>();
  if (savedShell) set.add(savedShell);
  if (autoDetectedShell) set.add(autoDetectedShell);
  for (const item of candidates) set.add(item);
  return [...set];
}

// Pure presentational single-dropdown row for Default Terminal inside Settings -> General.
export function TerminalShellSettingRowView({
  state,
  platform,
  highlighted = false,
  onSelectAuto,
  onSelectShell,
}: TerminalShellSettingRowViewProps) {
  const { t } = useTranslation();
  const busy = state.saving || state.picking;
  const autoDetectedShell = state.info?.autoDetectedShell ?? null;
  const envOverride =
    state.info?.source === "envOverride"
      ? (state.info.envOverride ?? state.info.effectiveShell)
      : null;
  const shellOptions = resolveShellOptions(
    platform,
    autoDetectedShell,
    state.savedValue,
  );
  const selectedValue = state.savedValue ?? AUTO_SHELL_VALUE;
  const selectOptions: AppSelectOption<string>[] = [
    {
      value: AUTO_SHELL_VALUE,
      label: t("settings.general.terminalShell.presetAuto"),
    },
    ...shellOptions.map((shell) => ({
      value: shell,
      label: shell,
      mono: true,
    })),
  ];
  const errorMessage = state.errorKey
    ? t(state.errorKey, { max: MAX_TERMINAL_SHELL_CHARS })
    : null;
  const showExtras =
    envOverride !== null || errorMessage !== null || state.savedNotice;

  return (
    <div
      data-testid="settings-terminal-shell-row"
      data-highlighted={highlighted ? "true" : undefined}
      className={cn("transition-colors", highlighted && "bg-selected")}
    >
      <SettingsRow
        label={t("settings.general.terminalShell.label")}
        description={t("settings.general.terminalShell.description")}
        control={
          <AppSelect
            value={selectedValue}
            disabled={busy}
            options={selectOptions}
            ariaLabel={t("settings.general.terminalShell.label")}
            testId="terminal-shell-preset-trigger"
            onValueChange={(next) => {
              if (next === AUTO_SHELL_VALUE) {
                void onSelectAuto();
              } else {
                void onSelectShell(next);
              }
            }}
          />
        }
      />

      {showExtras && (
        <div className="flex flex-col gap-2 px-4 pb-3">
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
                { shell: envOverride },
              )}
            />
          )}

          {errorMessage && (
            <StatusAlert
              tone="destructive"
              data-testid="terminal-shell-error"
              icon={<AlertTriangle />}
              description={errorMessage}
            />
          )}

          {state.savedNotice && !errorMessage && (
            <p
              data-testid="terminal-shell-saved-notice"
              role="status"
              className="inline-flex items-center gap-1.5 text-sm text-success-surface-foreground"
            >
              <Check className="size-3.5 shrink-0" />
              <span>{t("settings.general.terminalShell.savedNotice")}</span>
            </p>
          )}
        </div>
      )}
    </div>
  );
}

// Stateful Settings -> General row bound to useSettingsStore and the desktop ShellTransport facade.
export function TerminalShellSettingRow() {
  const { t } = useTranslation();
  const settingsSearch = useNavigationStore((state) => state.settingsSearch);
  const savedShell = useSettingsStore((state) => state.settings.terminalShell);
  const platform = useSettingsStore((state) => state.hostInfo.platform);

  const controller = useMemo(() => createTerminalShellSettingController(), []);

  const state = useSyncExternalStore(
    controller.subscribe,
    controller.getState,
    controller.getState,
  );

  useEffect(() => {
    controller.syncSaved(savedShell);
  }, [controller, savedShell]);

  useEffect(() => {
    void controller.refreshInfo();
  }, [controller]);

  return (
    <TerminalShellSettingRowView
      state={state}
      platform={platform}
      highlighted={matchesSettingsRowSearch(settingsSearch, [
        t("settings.general.terminalShell.label"),
        "terminal",
        "shell",
        "pwsh",
        "bash",
        "zsh",
        "终端",
        "默认终端",
      ])}
      onSelectAuto={controller.reset}
      onSelectShell={async (shell) => {
        controller.setDraft(shell);
        return controller.save();
      }}
    />
  );
}
