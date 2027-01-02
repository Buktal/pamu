/**
 * Settings -> Keyboard shortcuts interactive editor.
 * Renders the Send message key selector card above the two-column Global and Chat & input cards,
 * supporting click-to-record shortcut remapping, inline conflict warnings, and per-row / global resets.
 */

import type { ComposerSendKey } from "@pamu/contracts";
import { cn } from "cn";
import type { TFunction } from "i18next";
import { Lock } from "lucide-react";
import { Fragment, useCallback, useId } from "react";
import { useTranslation } from "react-i18next";
import { Button, Pressable } from "@/components/Button";
import {
  AppSelect,
  type AppSelectOption,
  ShortcutKbd,
} from "@/components/FormField";
import {
  SettingsCard,
  SettingsPageHeader,
  SettingsRow,
} from "@/components/SettingsLayout";
import {
  APP_SHORTCUTS,
  formatShortcutKeys,
  getShortcutSpec,
  isShortcutOverridden,
  isShortcutRebindable,
  type ShortcutId,
  type ShortcutScope,
} from "@/lib/shortcuts";
import { useSettingsStore } from "@/state";
import {
  type ShortcutRecordAnnouncement,
  type ShortcutRecordFeedback,
  useShortcutRecorder,
} from "./useShortcutRecorder";

interface ShortcutDisplayRow {
  id: string;
  shortcutId?: ShortcutId;
  label: string;
  keys: readonly string[];
  separator?: "/";
  rebindable?: boolean;
  locked?: boolean;
  modified?: boolean;
}

interface ShortcutRowItemProps {
  row: ShortcutDisplayRow;
  isRecording: boolean;
  errorMessage: string | null;
  onStartRecording: (id: ShortcutId) => void;
  onResetRow: (id: ShortcutId) => void;
}

// Renders one shortcut row with optional click-to-record capture, Modified indicator, inline error, and Reset control.
export function ShortcutRowItem({
  row,
  isRecording,
  errorMessage,
  onStartRecording,
  onResetRow,
}: ShortcutRowItemProps) {
  const { t } = useTranslation();
  const shortcutId = row.shortcutId;
  const keycapGroup = (
    <span className="inline-flex shrink-0 items-center gap-1 whitespace-nowrap">
      {row.keys.map((keyLabel, index) => (
        <Fragment key={`${row.id}-${keyLabel}`}>
          {row.separator && index > 0 && (
            <span
              aria-hidden="true"
              className="px-0.5 text-xs text-subtle-foreground select-none"
            >
              {row.separator}
            </span>
          )}
          <ShortcutKbd
            className={cn(
              "h-6 min-w-6 rounded-md px-1.5",
              row.locked && "text-subtle-foreground",
            )}
          >
            {keyLabel}
          </ShortcutKbd>
        </Fragment>
      ))}
    </span>
  );

  return (
    <div
      data-testid={`shortcut-row-${row.id}`}
      data-recording={isRecording ? "true" : undefined}
      className={cn(
        "flex min-h-10 flex-col justify-center gap-1 px-4 py-2.5 transition-colors",
        isRecording
          ? "bg-selected ring-1 ring-inset ring-ring"
          : row.locked
            ? "bg-surface/40"
            : "hover:bg-hover",
      )}
    >
      <div className="flex items-center justify-between gap-3">
        <div className="flex min-w-0 items-center gap-2">
          <span
            className={cn(
              "truncate text-base",
              row.locked ? "text-muted-foreground" : "text-foreground",
            )}
          >
            {row.label}
          </span>
          {row.locked && (
            <Lock
              role="img"
              aria-label={t("settings.shortcutLockedTooltip")}
              className="size-3.5 shrink-0 text-subtle-foreground"
            />
          )}
          {row.modified && !isRecording && (
            <span
              data-testid={`shortcut-modified-${row.id}`}
              className="inline-flex shrink-0 items-center gap-1 text-xs font-medium text-info"
            >
              <span
                aria-hidden="true"
                className="size-1.5 rounded-full bg-info"
              />
              {t("settings.shortcutModified")}
            </span>
          )}
        </div>

        <div className="flex shrink-0 items-center gap-2">
          {row.modified && shortcutId && !isRecording && (
            <Button
              type="button"
              variant="ghost"
              size="xs"
              data-testid={`shortcut-reset-${row.id}`}
              aria-label={t("settings.shortcutResetAriaLabel", {
                action: row.label,
              })}
              onClick={() => onResetRow(shortcutId)}
            >
              {t("settings.shortcutReset")}
            </Button>
          )}
          {row.rebindable && shortcutId ? (
            <Pressable
              type="button"
              data-testid={`shortcut-record-${row.id}`}
              aria-pressed={isRecording}
              aria-label={t(
                isRecording
                  ? "settings.shortcutRecordingAriaLabel"
                  : "settings.shortcutRecordAriaLabel",
                {
                  action: row.label,
                },
              )}
              onClick={() => onStartRecording(shortcutId)}
              className={cn(
                "inline-flex items-center rounded-md",
                isRecording &&
                  "h-6 border border-ring bg-card px-2.5 text-xs font-medium whitespace-nowrap text-foreground",
              )}
            >
              {isRecording ? t("settings.shortcutPressKeys") : keycapGroup}
            </Pressable>
          ) : (
            keycapGroup
          )}
        </div>
      </div>

      {errorMessage && (
        <p
          role="alert"
          data-testid={`shortcut-error-${row.id}`}
          className="text-xs text-destructive"
        >
          {errorMessage}
        </p>
      )}
    </div>
  );
}

interface ShortcutGroupCardProps {
  title: string;
  rows: readonly ShortcutDisplayRow[];
  recordingId: ShortcutId | null;
  errorById: Partial<Record<ShortcutId, string>>;
  onStartRecording: (id: ShortcutId) => void;
  onResetRow: (id: ShortcutId) => void;
}

// Renders one grouped shortcut card with a lifted surface header strip and interactive rows.
function ShortcutGroupCard({
  title,
  rows,
  recordingId,
  errorById,
  onStartRecording,
  onResetRow,
}: ShortcutGroupCardProps) {
  const headingId = useId();
  return (
    <section aria-labelledby={headingId} className="min-w-0">
      <SettingsCard divided={false}>
        <div className="border-b border-border bg-surface px-4 py-2.5">
          <h3
            id={headingId}
            className="text-sm font-medium text-muted-foreground"
          >
            {title}
          </h3>
        </div>
        <div className="divide-y divide-border">
          {rows.map((row) => (
            <ShortcutRowItem
              key={row.id}
              row={row}
              isRecording={Boolean(
                row.shortcutId && recordingId === row.shortcutId,
              )}
              errorMessage={
                row.shortcutId ? (errorById[row.shortcutId] ?? null) : null
              }
              onStartRecording={onStartRecording}
              onResetRow={onResetRow}
            />
          ))}
        </div>
      </SettingsCard>
    </section>
  );
}

// Formats a recording validation or conflict feedback item into a localized inline message.
function formatRecordFeedback(
  detail: ShortcutRecordFeedback,
  modLabel: string,
  t: TFunction,
): string {
  if (detail.kind === "missing-modifier") {
    return t("settings.shortcutErrorMissingModifier", { modKey: modLabel });
  }
  if (detail.kind === "reserved") {
    return t("settings.shortcutErrorReserved");
  }
  const conflictSpec = getShortcutSpec(detail.conflictId);
  return t("settings.shortcutErrorConflict", {
    action: t(conflictSpec.labelKey),
  });
}

// Formats a recorder lifecycle transition into a localized polite live-region announcement.
function formatRecorderAnnouncement(
  announcement: ShortcutRecordAnnouncement | null,
  t: TFunction,
): string {
  if (!announcement) return "";
  const action = t(getShortcutSpec(announcement.id).labelKey);
  if (announcement.kind === "recording") {
    return t("settings.shortcutStatusRecording", { action });
  }
  if (announcement.kind === "cancelled") {
    return t("settings.shortcutStatusCancelled", { action });
  }
  return t("settings.shortcutStatusSaved", { action });
}

// Renders interactive keyboard shortcut settings with send-key selector, click-to-record rebinding, and reset controls.
export function ShortcutsSettingsSection() {
  const { t } = useTranslation();
  const platform = useSettingsStore((state) => state.hostInfo.platform);
  const composerSendKey = useSettingsStore(
    (state) => state.settings.composerSendKey,
  );
  const shortcutOverrides = useSettingsStore(
    (state) => state.settings.shortcutOverrides,
  );
  const setComposerSendKey = useSettingsStore(
    (state) => state.setComposerSendKey,
  );
  const setShortcutOverride = useSettingsStore(
    (state) => state.setShortcutOverride,
  );
  const resetAllShortcuts = useSettingsStore(
    (state) => state.resetAllShortcuts,
  );

  const modKey = platform === "macos" ? "⌘" : "Ctrl";
  const modLabel = platform === "macos" ? "Cmd" : "Ctrl";
  const shiftKey = platform === "macos" ? "⇧" : "Shift";

  const handleCommitBinding = useCallback(
    (id: ShortcutId, binding: Parameters<typeof setShortcutOverride>[1]) => {
      void setShortcutOverride(id, binding);
    },
    [setShortcutOverride],
  );

  const recorder = useShortcutRecorder({
    platform,
    overrides: shortcutOverrides,
    onCommit: handleCommitBinding,
  });

  const handleResetRow = useCallback(
    (id: ShortcutId) => {
      recorder.clearFeedback();
      void setShortcutOverride(id, null);
    },
    [recorder, setShortcutOverride],
  );

  const handleResetAll = useCallback(() => {
    recorder.cancelRecording();
    recorder.clearFeedback();
    void resetAllShortcuts();
  }, [recorder, resetAllShortcuts]);

  const scopedRows = (scope: ShortcutScope): ShortcutDisplayRow[] =>
    APP_SHORTCUTS.filter(
      (spec) =>
        spec.scope === scope &&
        !(spec.id === "quit-app" && platform === "windows"),
    ).map((spec) => {
      const rebindable = isShortcutRebindable(spec.id);
      return {
        id: spec.id,
        shortcutId: spec.id,
        label: t(spec.labelKey),
        keys: formatShortcutKeys(spec, platform, shortcutOverrides),
        rebindable,
        locked: !rebindable,
        modified: isShortcutOverridden(spec.id, shortcutOverrides),
      };
    });

  const globalRows = scopedRows("global");
  const isModEnterMode = composerSendKey === "mod_enter";
  const chatAndInputRows: ShortcutDisplayRow[] = [
    ...scopedRows("thread"),
    ...scopedRows("composer"),
    {
      id: "composer-send",
      label: t("settings.shortcutComposerSend"),
      keys: isModEnterMode ? [modKey, "Enter"] : ["Enter"],
    },
    {
      id: "composer-newline",
      label: t("settings.shortcutComposerNewline"),
      keys: isModEnterMode ? ["Enter"] : [shiftKey, "Enter"],
    },
    {
      id: "composer-send-mod",
      label: t("settings.shortcutComposerSendAlt"),
      keys: isModEnterMode ? [modKey, shiftKey, "Enter"] : [modKey, "Enter"],
    },
    {
      id: "composer-triggers",
      label: t("settings.shortcutComposerTriggers"),
      keys: ["@", "$", "/"],
    },
    {
      id: "composer-history",
      label: t("settings.shortcutComposerHistory"),
      keys: ["↑", "↓"],
      separator: "/",
    },
    {
      id: "terminal-link-open",
      label: t("settings.shortcutTerminalLinkOpen"),
      keys: [
        platform === "macos" ? "⌥" : "Alt",
        t("settings.shortcutClickKey"),
      ],
    },
  ];

  const errorById: Partial<Record<ShortcutId, string>> = recorder.feedback
    ? {
        [recorder.feedback.id]: formatRecordFeedback(
          recorder.feedback.detail,
          modLabel,
          t,
        ),
      }
    : {};

  const hasCustomizations =
    composerSendKey !== "enter" ||
    Object.keys(shortcutOverrides).some((id) =>
      isShortcutOverridden(id as ShortcutId, shortcutOverrides),
    );

  const sendKeyOptions: readonly AppSelectOption<ComposerSendKey>[] = [
    {
      value: "mod_enter",
      label: `${modLabel}+Enter`,
      mono: true,
      testId: "composer-send-key-mod-enter",
    },
    {
      value: "enter",
      label: "Enter",
      mono: true,
      testId: "composer-send-key-enter",
    },
  ];

  const statusMessage = formatRecorderAnnouncement(recorder.announcement, t);

  return (
    <>
      <div
        role="status"
        aria-live="polite"
        aria-atomic="true"
        data-testid="shortcut-recorder-status"
        className="sr-only"
      >
        {statusMessage && recorder.announcement ? (
          <span key={recorder.announcement.seq}>{statusMessage}</span>
        ) : null}
      </div>

      <SettingsPageHeader
        title={t("settings.shortcutsTitle")}
        actions={
          <Button
            type="button"
            variant="outline"
            size="sm"
            data-testid="shortcuts-reset-all-button"
            disabled={!hasCustomizations}
            onClick={handleResetAll}
          >
            {t("settings.shortcutResetAll")}
          </Button>
        }
      />

      <SettingsCard divided={false} testId="composer-send-key-card">
        <SettingsRow
          testId="composer-send-key-row"
          label={t("settings.sendKeyLabel")}
          description={t("settings.sendKeyDescription", { modKey: modLabel })}
          control={
            <AppSelect
              value={composerSendKey}
              onValueChange={(next) => void setComposerSendKey(next)}
              options={sendKeyOptions}
              ariaLabel={t("settings.sendKeyLabel")}
              testId="composer-send-key-control"
            />
          }
        />
      </SettingsCard>

      <div className="grid grid-cols-1 items-start gap-4 lg:grid-cols-2">
        <ShortcutGroupCard
          title={t("settings.shortcutsGroupGlobal")}
          rows={globalRows}
          recordingId={recorder.recordingId}
          errorById={errorById}
          onStartRecording={recorder.startRecording}
          onResetRow={handleResetRow}
        />
        <ShortcutGroupCard
          title={t("settings.shortcutsGroupChatInput")}
          rows={chatAndInputRows}
          recordingId={recorder.recordingId}
          errorById={errorById}
          onStartRecording={recorder.startRecording}
          onResetRow={handleResetRow}
        />
      </div>
    </>
  );
}
