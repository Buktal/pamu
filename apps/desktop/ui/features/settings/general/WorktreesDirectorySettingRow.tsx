/**
 * Renders the "Worktree copy folder" setting row inside Settings -> General.
 * Uses a read-only base directory picker with native folder selection and an explicit Save action,
 * appending the fixed `.pamu/worktrees` suffix beneath the chosen or home directory.
 */

import { MAX_WORKTREE_DIRECTORY_CHARS } from "@pamu/contracts";
import { cn } from "cn";
import { AlertTriangle, Check, FolderOpen } from "lucide-react";
import { useEffect, useId, useMemo, useSyncExternalStore } from "react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/Button";
import {
  AppInputGroup,
  AppInputGroupInput,
  InputGroupAddon,
} from "@/components/FormField";
import {
  matchesSettingsRowSearch,
  SettingsRow,
} from "@/components/SettingsLayout";
import { AppSpinner } from "@/components/Spinner";
import { StatusAlert } from "@/components/StatusAlert";
import { useNavigationStore, useSettingsStore } from "@/state";
import {
  createWorktreesDirectorySettingController,
  type WorktreesDirectorySettingState,
} from "./worktreesDirectorySetting";

export interface WorktreesDirectorySettingRowViewProps {
  state: WorktreesDirectorySettingState;
  highlighted?: boolean;
  onSave: () => Promise<boolean>;
  onBrowse: () => Promise<boolean>;
  onResetToDefault: () => Promise<boolean>;
}

// Pure presentational row for the worktree base directory picker inside Settings -> General.
export function WorktreesDirectorySettingRowView({
  state,
  highlighted = false,
  onSave,
  onBrowse,
  onResetToDefault,
}: WorktreesDirectorySettingRowViewProps) {
  const { t } = useTranslation();
  const inputId = useId();
  const busy = state.saving || state.picking;
  const defaultBaseDir = state.info?.defaultBaseDirectory ?? "";
  const displayBaseDir = state.isDirty
    ? state.draft.trim() || defaultBaseDir
    : (state.savedValue ?? defaultBaseDir);
  const canReset = !busy && state.savedValue !== null;
  const errorMessage = state.errorKey
    ? t(state.errorKey, { max: MAX_WORKTREE_DIRECTORY_CHARS })
    : null;
  const showExtras = errorMessage !== null || state.savedNotice;

  return (
    <div
      data-testid="settings-worktrees-directory-row"
      data-highlighted={highlighted ? "true" : undefined}
      className={cn("transition-colors", highlighted && "bg-selected")}
    >
      <SettingsRow
        label={
          <label htmlFor={inputId}>
            {t("settings.general.worktreesDirectory.label")}
          </label>
        }
        description={t("settings.general.worktreesDirectory.description")}
        controlWidth="auto"
        control={
          <div className="flex w-full max-w-80 min-w-0 flex-col gap-2 sm:w-80">
            <AppInputGroup
              className={cn(
                "h-8 w-full rounded-lg border-input-border bg-input",
                errorMessage && "border-destructive",
              )}
            >
              <InputGroupAddon align="inline-start">
                <FolderOpen
                  aria-hidden="true"
                  className="size-4 shrink-0 text-subtle-foreground"
                />
              </InputGroupAddon>
              <AppInputGroupInput
                id={inputId}
                data-testid="worktrees-directory-input"
                type="text"
                readOnly
                disabled={busy}
                value={displayBaseDir}
                title={displayBaseDir || undefined}
                aria-invalid={errorMessage !== null}
                placeholder={t(
                  "settings.general.worktreesDirectory.placeholderFallback",
                )}
                className="h-8 min-w-0 flex-1 font-mono text-sm text-foreground placeholder:text-subtle-foreground"
              />
            </AppInputGroup>

            <div className="flex items-center justify-end gap-2">
              {canReset && (
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  data-testid="worktrees-directory-reset"
                  disabled={busy}
                  onClick={() => void onResetToDefault()}
                  className="mr-auto text-muted-foreground"
                >
                  {t("settings.general.worktreesDirectory.resetAction")}
                </Button>
              )}
              <Button
                type="button"
                variant="outline"
                size="sm"
                data-testid="worktrees-directory-browse"
                disabled={busy}
                onClick={() => void onBrowse()}
              >
                {t("settings.general.worktreesDirectory.browseAction")}
              </Button>
              <Button
                type="button"
                variant="default"
                size="sm"
                data-testid="worktrees-directory-save"
                disabled={!state.isDirty || busy}
                onClick={() => void onSave()}
              >
                {state.saving && <AppSpinner data-icon="inline-start" />}
                {t("settings.general.worktreesDirectory.saveAction")}
              </Button>
            </div>
          </div>
        }
      />

      {showExtras && (
        <div className="flex flex-col gap-2 px-4 pb-3">
          {errorMessage && (
            <StatusAlert
              tone="destructive"
              data-testid="worktrees-directory-error"
              icon={<AlertTriangle />}
              description={errorMessage}
            />
          )}

          {state.savedNotice && !errorMessage && (
            <p
              data-testid="worktrees-directory-saved-notice"
              role="status"
              className="inline-flex items-center gap-1.5 text-sm text-success-surface-foreground"
            >
              <Check className="size-3.5 shrink-0" />
              <span>
                {t("settings.general.worktreesDirectory.savedNotice")}
              </span>
            </p>
          )}
        </div>
      )}
    </div>
  );
}

// Stateful Settings -> General row bound to useSettingsStore and the desktop ShellTransport facade.
export function WorktreesDirectorySettingRow() {
  const { t } = useTranslation();
  const settingsSearch = useNavigationStore((state) => state.settingsSearch);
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
    controller.syncSaved(savedDirectory);
  }, [controller, savedDirectory]);

  useEffect(() => {
    void controller.refreshInfo();
  }, [controller]);

  return (
    <WorktreesDirectorySettingRowView
      state={state}
      highlighted={matchesSettingsRowSearch(settingsSearch, [
        t("settings.general.worktreesDirectory.label"),
        "worktree",
        "worktrees",
        "git",
        "工作副本",
        "受管",
        "目录",
        "存储",
      ])}
      onSave={controller.save}
      onBrowse={controller.browse}
      onResetToDefault={controller.reset}
    />
  );
}
