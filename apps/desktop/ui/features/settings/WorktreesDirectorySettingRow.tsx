/**
 * Renders the "Managed worktree directory" setting row inside Settings -> General.
 * Mirrors TerminalShellSettingRow ergonomics with manual path input, native folder picker,
 * reset-to-default, client-side validation, effective root status, and historical directory notice.
 */

import { MAX_WORKTREE_DIRECTORY_CHARS } from "@pamu/contracts";
import {
  AlertTriangle,
  Check,
  FolderSearch,
  RotateCcw,
  Save,
} from "lucide-react";
import { useEffect, useId, useMemo, useSyncExternalStore } from "react";
import { useTranslation } from "react-i18next";
import {
  getWorktreesDirectoryInfo,
  pickWorktreesDirectory,
} from "@/agent/shell";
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

// Renders effective directory status, preserved history roots notice, inline error, and saved confirmation.
function WorktreesDirectoryStatusFeedback({
  state,
  errorId,
  errorMessage,
}: {
  state: WorktreesDirectorySettingState;
  errorId: string;
  errorMessage: string | null;
}) {
  const { t } = useTranslation();

  return (
    <>
      {state.info && (
        <p
          data-testid="worktrees-directory-effective-status"
          className="break-all font-mono text-ui-xs text-muted-foreground"
        >
          {state.info.configuredDirectory
            ? t("settings.general.worktreesDirectory.configuredStatus", {
                dir: state.info.effectiveDirectory,
                defaultDir: state.info.defaultDirectory,
              })
            : t("settings.general.worktreesDirectory.defaultStatus", {
                dir: state.info.defaultDirectory,
              })}
        </p>
      )}

      {state.info && state.info.previousDirectories.length > 0 && (
        <p
          data-testid="worktrees-directory-previous-notice"
          className="text-ui-xs text-subtle-foreground"
        >
          {t("settings.general.worktreesDirectory.previousDirectoriesNotice", {
            count: state.info.previousDirectories.length,
          })}
        </p>
      )}

      {errorMessage && (
        <StatusAlert
          id={errorId}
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
          className="inline-flex items-center gap-1.5 text-ui-xs text-success"
        >
          <Check className="size-3.5 shrink-0" />
          <span>{t("settings.general.worktreesDirectory.savedNotice")}</span>
        </p>
      )}
    </>
  );
}

// Renders the title, description, Reset, and Save controls above the directory path input.
function WorktreesDirectoryHeader({
  inputId,
  helperId,
  busy,
  canReset,
  isDirty,
  saving,
  onResetToDefault,
  onSave,
}: {
  inputId: string;
  helperId: string;
  busy: boolean;
  canReset: boolean;
  isDirty: boolean;
  saving: boolean;
  onResetToDefault: () => Promise<boolean>;
  onSave: () => Promise<boolean>;
}) {
  const { t } = useTranslation();
  return (
    <div className="flex flex-wrap items-start justify-between gap-4">
      <FieldContent className="min-w-0">
        <FormFieldLabel htmlFor={inputId} className="text-ui-base">
          {t("settings.general.worktreesDirectory.label")}
        </FormFieldLabel>
        <FormFieldDescription id={helperId}>
          {t("settings.general.worktreesDirectory.description")}
        </FormFieldDescription>
      </FieldContent>

      <div className="flex shrink-0 items-center gap-2">
        {canReset && (
          <Button
            type="button"
            variant="ghost"
            size="sm"
            data-testid="worktrees-directory-reset"
            disabled={busy}
            onClick={() => void onResetToDefault()}
            className="text-muted-foreground"
          >
            <RotateCcw data-icon="inline-start" />
            {t("settings.general.worktreesDirectory.resetAction")}
          </Button>
        )}
        <Button
          type="button"
          variant={isDirty ? "default" : "secondary"}
          size="sm"
          data-testid="worktrees-directory-save"
          disabled={busy || !isDirty}
          onClick={() => void onSave()}
        >
          {saving ? (
            <Spinner data-icon="inline-start" />
          ) : (
            <Save data-icon="inline-start" />
          )}
          {t("settings.general.worktreesDirectory.saveAction")}
        </Button>
      </div>
    </div>
  );
}

// Pure presentational row for Managed Worktree Directory inside Settings -> General (exported for SSR tests).
export function WorktreesDirectorySettingRowView({
  state,
  onDraftChange,
  onSave,
  onBrowse,
  onResetToDefault,
}: WorktreesDirectorySettingRowViewProps) {
  const { t } = useTranslation();
  const inputId = useId();
  const helperId = useId();
  const errorId = useId();

  const busy = state.saving || state.picking;
  const canReset =
    !busy && (state.savedDirectory !== null || state.draft.trim().length > 0);
  const defaultDir = state.info?.defaultDirectory ?? null;
  const placeholder = defaultDir
    ? t("settings.general.worktreesDirectory.placeholder", { dir: defaultDir })
    : t("settings.general.worktreesDirectory.placeholderFallback");
  const errorMessage = state.errorKey
    ? t(state.errorKey, { max: MAX_WORKTREE_DIRECTORY_CHARS })
    : null;
  const describedBy = [helperId, errorMessage ? errorId : null]
    .filter(Boolean)
    .join(" ");

  return (
    <FormField
      data-testid="settings-worktrees-directory-row"
      data-invalid={errorMessage !== null}
      className="gap-3 px-5 py-4"
    >
      <WorktreesDirectoryHeader
        inputId={inputId}
        helperId={helperId}
        busy={busy}
        canReset={canReset}
        isDirty={state.isDirty}
        saving={state.saving}
        onResetToDefault={onResetToDefault}
        onSave={onSave}
      />

      <div className="flex flex-wrap items-center gap-2">
        <Input
          id={inputId}
          data-testid="worktrees-directory-input"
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
          data-testid="worktrees-directory-browse"
          disabled={busy}
          onClick={() => void onBrowse()}
          className="h-9 shrink-0 rounded-lg"
        >
          <FolderSearch data-icon="inline-start" />
          {t("settings.general.worktreesDirectory.browseAction")}
        </Button>
      </div>

      <WorktreesDirectoryStatusFeedback
        state={state}
        errorId={errorId}
        errorMessage={errorMessage}
      />
    </FormField>
  );
}

// Stateful Settings -> General row bound to useSettingsStore and the desktop ShellTransport facade.
export function WorktreesDirectorySettingRow() {
  const savedDirectory = useSettingsStore(
    (state) => state.settings.worktreesDirectory,
  );

  const controller = useMemo(
    () =>
      createWorktreesDirectorySettingController({
        getSavedDirectory: () =>
          useSettingsStore.getState().settings.worktreesDirectory,
        saveDirectory: (directory) =>
          useSettingsStore.getState().setWorktreesDirectory(directory),
        getWorktreesDirectoryInfo,
        pickWorktreesDirectory,
      }),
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
