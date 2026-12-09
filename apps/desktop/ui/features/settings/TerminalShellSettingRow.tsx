/**
 * Renders the "Default terminal shell" setting row inside Settings -> General.
 * Supports manual path/name input, native file picking, reset-to-auto-detect,
 * client-side boundary validation, and an honest PAMU_TERMINAL_SHELL env override notice.
 */

import { MAX_TERMINAL_SHELL_CHARS } from "@pamu/contracts";
import {
  AlertTriangle,
  Check,
  FolderSearch,
  RotateCcw,
  Save,
} from "lucide-react";
import { useEffect, useId, useMemo, useSyncExternalStore } from "react";
import { useTranslation } from "react-i18next";
import { getTerminalShellInfo, pickTerminalShell } from "@/agent/shell";
import { Button } from "@/components/Button";
import {
  FieldContent,
  FormField,
  FormFieldDescription,
  FormFieldLabel,
} from "@/components/FormField";
import { StatusAlert } from "@/components/StatusAlert";
import { Input } from "@/components/ui/input";
import { Spinner } from "@/components/ui/spinner";
import { isImeComposing } from "@/lib/shortcuts";
import { cn } from "@/lib/utils";
import { useSettingsStore } from "@/state";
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

// Renders env-override warning, resolved shell status, inline validation error, and saved confirmation.
function TerminalShellStatusFeedback({
  state,
  errorId,
  errorMessage,
}: {
  state: TerminalShellSettingState;
  errorId: string;
  errorMessage: string | null;
}) {
  const { t } = useTranslation();

  return (
    <>
      {state.shellInfo && state.shellInfo.source === "envOverride" && (
        <StatusAlert
          tone="warning"
          role="status"
          data-testid="terminal-shell-env-override-notice"
          icon={<AlertTriangle />}
          title={t("settings.general.terminalShell.envOverrideTitle")}
        >
          <span className="break-all font-mono text-ui-xs">
            {t("settings.general.terminalShell.envOverrideDescription", {
              shell:
                state.shellInfo.envOverride ?? state.shellInfo.effectiveShell,
            })}
          </span>
        </StatusAlert>
      )}

      {state.shellInfo && state.shellInfo.source !== "envOverride" && (
        <p
          data-testid="terminal-shell-effective-status"
          className="break-all font-mono text-ui-xs text-muted-foreground"
        >
          {state.shellInfo.source === "settings"
            ? t("settings.general.terminalShell.configuredStatus", {
                shell: state.shellInfo.effectiveShell,
                autoShell: state.shellInfo.autoDetectedShell,
              })
            : t("settings.general.terminalShell.autoDetectedStatus", {
                shell: state.shellInfo.autoDetectedShell,
              })}
        </p>
      )}

      {errorMessage && (
        <StatusAlert
          id={errorId}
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
          className="inline-flex items-center gap-1.5 text-ui-xs text-success"
        >
          <Check className="size-3.5 shrink-0" />
          <span>{t("settings.general.terminalShell.savedNotice")}</span>
        </p>
      )}
    </>
  );
}

// Pure presentational row for Default Terminal Shell inside Settings -> General (exported for SSR tests).
export function TerminalShellSettingRowView({
  state,
  onDraftChange,
  onSave,
  onBrowse,
  onResetToAuto,
}: TerminalShellSettingRowViewProps) {
  const { t } = useTranslation();
  const inputId = useId();
  const helperId = useId();
  const errorId = useId();

  const busy = state.saving || state.picking;
  const canReset =
    !busy && (state.savedShell !== null || state.draft.trim().length > 0);
  const autoDetectedShell = state.shellInfo?.autoDetectedShell ?? null;
  const placeholder = autoDetectedShell
    ? t("settings.general.terminalShell.placeholder", {
        shell: autoDetectedShell,
      })
    : t("settings.general.terminalShell.placeholderFallback");
  const errorMessage = state.errorKey
    ? t(state.errorKey, { max: MAX_TERMINAL_SHELL_CHARS })
    : null;
  const describedBy = [helperId, errorMessage ? errorId : null]
    .filter(Boolean)
    .join(" ");

  return (
    <FormField
      data-testid="settings-terminal-shell-row"
      data-invalid={errorMessage !== null}
      className="gap-3 px-5 py-4"
    >
      <div className="flex flex-wrap items-start justify-between gap-4">
        <FieldContent className="min-w-0">
          <FormFieldLabel htmlFor={inputId} className="text-ui-base">
            {t("settings.general.terminalShell.label")}
          </FormFieldLabel>
          <FormFieldDescription id={helperId}>
            {t("settings.general.terminalShell.description")}
          </FormFieldDescription>
        </FieldContent>

        <div className="flex shrink-0 items-center gap-2">
          {canReset && (
            <Button
              type="button"
              variant="ghost"
              size="sm"
              data-testid="terminal-shell-reset"
              disabled={busy}
              onClick={() => void onResetToAuto()}
              className="text-muted-foreground"
            >
              <RotateCcw data-icon="inline-start" />
              {t("settings.general.terminalShell.resetAction")}
            </Button>
          )}
          <Button
            type="button"
            variant={state.isDirty ? "default" : "secondary"}
            size="sm"
            data-testid="terminal-shell-save"
            disabled={busy || !state.isDirty}
            onClick={() => void onSave()}
          >
            {state.saving ? (
              <Spinner data-icon="inline-start" />
            ) : (
              <Save data-icon="inline-start" />
            )}
            {t("settings.general.terminalShell.saveAction")}
          </Button>
        </div>
      </div>

      <div className="flex flex-wrap items-center gap-2">
        <Input
          id={inputId}
          data-testid="terminal-shell-input"
          type="text"
          disabled={busy}
          value={state.draft}
          aria-invalid={errorMessage !== null}
          aria-describedby={describedBy}
          placeholder={placeholder}
          onChange={(event) => onDraftChange(event.target.value)}
          onKeyDown={(event) => {
            if (isImeComposing(event.nativeEvent)) return;
            if (event.key === "Enter" && state.isDirty && !busy) {
              event.preventDefault();
              void onSave();
            }
          }}
          className={cn(
            "h-9 min-w-0 flex-1 rounded-lg border-input-border bg-input font-mono text-ui-control text-foreground placeholder:text-subtle-foreground",
            errorMessage && "border-destructive",
          )}
        />
        <Button
          type="button"
          variant="outline"
          size="default"
          data-testid="terminal-shell-browse"
          disabled={busy}
          onClick={() => void onBrowse()}
          className="h-9 shrink-0 rounded-lg"
        >
          <FolderSearch data-icon="inline-start" />
          {t("settings.general.terminalShell.browseAction")}
        </Button>
      </div>

      <TerminalShellStatusFeedback
        state={state}
        errorId={errorId}
        errorMessage={errorMessage}
      />
    </FormField>
  );
}

// Stateful Settings -> General row bound to useSettingsStore and the desktop ShellTransport facade.
export function TerminalShellSettingRow() {
  const savedShell = useSettingsStore((state) => state.settings.terminalShell);

  const controller = useMemo(
    () =>
      createTerminalShellSettingController({
        getSavedShell: () => useSettingsStore.getState().settings.terminalShell,
        saveShell: (shell) =>
          useSettingsStore.getState().setTerminalShell(shell),
        getTerminalShellInfo,
        pickTerminalShell,
      }),
    [],
  );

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
