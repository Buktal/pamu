/**
 * Renders the "Default terminal" setting row inside Settings -> General.
 * Supports manual path/name input, native file picking, reset-to-auto-detect,
 * client-side boundary validation, and an honest PAMU_TERMINAL_SHELL env override notice.
 */

import { MAX_TERMINAL_SHELL_CHARS } from "@pamu/contracts";
import { AlertTriangle, Check, ChevronDown } from "lucide-react";
import { useEffect, useMemo, useSyncExternalStore } from "react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/Button";
import {
  AppDropdownMenuContent,
  AppDropdownMenuItem,
} from "@/components/Overlays";
import { matchesSettingsRowSearch } from "@/components/SettingsLayout";
import { StatusAlert } from "@/components/StatusAlert";
import {
  DropdownMenu,
  DropdownMenuGroup,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { useNavigationStore, useSettingsStore } from "@/state";
import { PathSettingField } from "./PathSettingField";
import {
  createTerminalShellSettingController,
  type TerminalShellSettingState,
} from "./terminalShellSetting";

export interface TerminalShellSettingRowViewProps {
  state: TerminalShellSettingState;
  platform?: "windows" | "macos" | "linux";
  highlighted?: boolean;
  onDraftChange: (value: string) => void;
  onSave: () => Promise<boolean>;
  onBrowse: () => Promise<boolean>;
  onResetToAuto: () => Promise<boolean>;
}

// Lists common shell choices for the active platform alongside the backend-detected default.
function resolveShellOptions(
  platform: "windows" | "macos" | "linux" | undefined,
  autoDetectedShell: string | null,
): string[] {
  const candidates =
    platform === "windows"
      ? ["pwsh", "powershell", "cmd"]
      : ["/bin/zsh", "/bin/bash", "/usr/bin/fish", "/bin/sh"];
  const set = new Set<string>();
  if (autoDetectedShell) set.add(autoDetectedShell);
  for (const item of candidates) set.add(item);
  return [...set];
}

// Pure presentational row for Default Terminal inside Settings -> General (exported for SSR tests).
export function TerminalShellSettingRowView({
  state,
  platform,
  highlighted = false,
  onDraftChange,
  onSave,
  onBrowse,
  onResetToAuto,
}: TerminalShellSettingRowViewProps) {
  const { t } = useTranslation();
  const busy = state.saving || state.picking;
  const canReset =
    !busy && (state.savedValue !== null || state.draft.trim().length > 0);
  const autoDetectedShell = state.info?.autoDetectedShell ?? null;
  const envOverride =
    state.info?.source === "envOverride"
      ? (state.info.envOverride ?? state.info.effectiveShell)
      : null;
  const shellOptions = resolveShellOptions(platform, autoDetectedShell);
  const trimmedDraft = state.draft.trim();
  const selectedLabel =
    trimmedDraft.length === 0
      ? t("settings.general.terminalShell.presetAuto")
      : shellOptions.includes(trimmedDraft)
        ? trimmedDraft
        : t("settings.general.terminalShell.presetCustom");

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
      highlighted={highlighted}
      onChange={onDraftChange}
      onSave={() => void onSave()}
      onReset={() => void onResetToAuto()}
      onBrowse={() => void onBrowse()}
    >
      <div className="flex flex-wrap items-center gap-2">
        <DropdownMenu>
          <DropdownMenuTrigger
            render={
              <Button
                type="button"
                variant="outline"
                size="sm"
                disabled={busy}
                data-testid="terminal-shell-preset-trigger"
                aria-label={t("settings.general.terminalShell.presetLabel")}
                className="font-normal"
              />
            }
          >
            <span>{selectedLabel}</span>
            <ChevronDown data-icon="inline-end" />
          </DropdownMenuTrigger>
          <AppDropdownMenuContent align="start" className="min-w-48">
            <DropdownMenuGroup>
              <AppDropdownMenuItem
                onClick={() => void onResetToAuto()}
                className="justify-between gap-2"
              >
                <span>{t("settings.general.terminalShell.presetAuto")}</span>
                {trimmedDraft.length === 0 && <Check className="size-3.5" />}
              </AppDropdownMenuItem>
              <DropdownMenuSeparator />
              {shellOptions.map((shell) => (
                <AppDropdownMenuItem
                  key={shell}
                  onClick={() => {
                    onDraftChange(shell);
                  }}
                  className="justify-between gap-2 font-mono text-sm"
                >
                  <span className="truncate">{shell}</span>
                  {trimmedDraft === shell && <Check className="size-3.5" />}
                </AppDropdownMenuItem>
              ))}
            </DropdownMenuGroup>
          </AppDropdownMenuContent>
        </DropdownMenu>
      </div>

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
      onDraftChange={controller.setDraft}
      onSave={controller.save}
      onBrowse={controller.browse}
      onResetToAuto={controller.reset}
    />
  );
}
