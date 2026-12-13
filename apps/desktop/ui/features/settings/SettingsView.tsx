/**
 * Renders the active settings section inside the floating main canvas,
 * paired with SettingsSidebar on the left.
 */

import {
  DEFAULT_UI_ZOOM_PERCENT,
  type DeleteThreadOptions,
  type LanguagePreference,
  MAX_UI_ZOOM_PERCENT,
  MIN_UI_ZOOM_PERCENT,
  type ThemePreference,
  type Thread,
} from "@pamu/contracts";
import { cn } from "cn";
import {
  Check,
  ChevronDown,
  FileArchive,
  Minus,
  Monitor,
  Moon,
  Plus,
  RotateCcw,
  Save,
  Sun,
} from "lucide-react";
import { type ReactNode, useEffect, useId, useState } from "react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/Button";
import {
  FieldContent,
  FormField,
  FormFieldDescription,
  FormFieldLabel,
  FormFieldTitle,
  ShortcutKbd,
} from "@/components/FormField";
import {
  AppDropdownMenuContent,
  AppDropdownMenuItem,
} from "@/components/Overlays";
import { ToggleSwitch } from "@/components/ToggleSwitch";
import {
  DropdownMenu,
  DropdownMenuGroup,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { Input } from "@/components/ui/input";
import { DataStorageSection } from "@/features/settings/storage";
import type { TranslationKey } from "@/i18n";
import { APP_SHORTCUTS, formatShortcutKeys } from "@/lib/shortcuts";
import {
  type SettingsSection,
  useDialogStore,
  useNavigationStore,
  useSettingsStore,
} from "@/state";
import { AboutSettingsSection } from "./AboutSettingsSection";
import { ArchiveManagementSection } from "./ArchiveManagementSection";
import { OutboundProxySettingRow } from "./OutboundProxySettingRow";
import { TerminalShellSettingRow } from "./TerminalShellSettingRow";
import { WorktreesDirectorySettingRow } from "./WorktreesDirectorySettingRow";

interface SelectOption<T extends string> {
  value: T;
  labelKey: TranslationKey;
  icon?: typeof Monitor;
}

const LANGUAGE_OPTIONS: readonly SelectOption<LanguagePreference>[] = [
  { value: "system", labelKey: "settings.languageSystem" },
  { value: "zh-cn", labelKey: "settings.languageZh" },
  { value: "en-us", labelKey: "settings.languageEn" },
];

const THEME_OPTIONS: readonly SelectOption<ThemePreference>[] = [
  { value: "system", labelKey: "settings.themeSystem", icon: Monitor },
  { value: "dark", labelKey: "settings.themeDark", icon: Moon },
  { value: "light", labelKey: "settings.themeLight", icon: Sun },
];

// Reusable settings dropdown selector supporting optional leading icons and active checkmark.
function SettingsSelectDropdown<T extends string>({
  ariaLabel,
  value,
  options,
  onSelect,
}: {
  ariaLabel: string;
  value: T;
  options: readonly SelectOption<T>[];
  onSelect: (next: T) => void;
}) {
  const { t } = useTranslation();
  const activeOption =
    options.find((item) => item.value === value) ?? options[0];
  const ActiveIcon = activeOption?.icon;

  return (
    <DropdownMenu>
      <DropdownMenuTrigger
        render={
          <Button
            type="button"
            variant="outline"
            aria-label={ariaLabel}
            className="h-9 min-w-44 justify-between gap-2 bg-surface px-3 font-normal hover:border-border-hover"
          />
        }
      >
        <span className="inline-flex items-center gap-2">
          {ActiveIcon && (
            <ActiveIcon className="size-3.5 text-muted-foreground" />
          )}
          <span>{activeOption ? t(activeOption.labelKey) : ""}</span>
        </span>
        <ChevronDown className="size-3.5 text-subtle-foreground" />
      </DropdownMenuTrigger>

      <AppDropdownMenuContent
        align="end"
        side="bottom"
        sideOffset={6}
        className="w-44 rounded-xl p-1.5"
      >
        <DropdownMenuGroup>
          {options.map((option) => {
            const OptionIcon = option.icon;
            return (
              <AppDropdownMenuItem
                key={option.value}
                onClick={() => onSelect(option.value)}
                className="flex items-center justify-between gap-2 rounded-lg px-2.5 py-2"
              >
                <span className="inline-flex items-center gap-2">
                  {OptionIcon && (
                    <OptionIcon className="size-3.5 text-muted-foreground" />
                  )}
                  <span>{t(option.labelKey)}</span>
                </span>
                {option.value === value && (
                  <Check className="size-3.5 shrink-0 text-foreground" />
                )}
              </AppDropdownMenuItem>
            );
          })}
        </DropdownMenuGroup>
      </AppDropdownMenuContent>
    </DropdownMenu>
  );
}

// Compact row for configuring the preferred external IDE/editor command or executable path.
function ExternalEditorSettingRow() {
  const { t } = useTranslation();
  const savedEditor = useSettingsStore(
    (state) => state.settings.preferredExternalEditor,
  );
  const setPreferredExternalEditor = useSettingsStore(
    (state) => state.setPreferredExternalEditor,
  );
  const [draft, setDraft] = useState(savedEditor ?? "");
  const [savedNotice, setSavedNotice] = useState(false);
  const inputId = useId();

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
    <FormField
      orientation="vertical"
      data-testid="external-editor-setting-row"
      className="gap-2.5 px-5 py-4"
    >
      <FieldContent>
        <FormFieldLabel htmlFor={inputId}>
          {t("settings.general.externalEditor.label")}
        </FormFieldLabel>
        <FormFieldDescription>
          {t("settings.general.externalEditor.description")}
        </FormFieldDescription>
      </FieldContent>

      <div className="flex flex-wrap items-center gap-2">
        <Input
          id={inputId}
          data-testid="external-editor-input"
          value={draft}
          onChange={(event) => {
            setDraft(event.target.value);
            setSavedNotice(false);
          }}
          placeholder={t("settings.general.externalEditor.placeholder")}
          className="h-8 min-w-0 flex-1 bg-input font-mono text-sm"
        />
        <Button
          type="button"
          size="sm"
          data-testid="external-editor-save-button"
          onClick={() => void handleSave()}
        >
          <Save data-icon="inline-start" />
          {t("settings.general.externalEditor.saveAction")}
        </Button>
        {savedEditor && (
          <Button
            type="button"
            variant="outline"
            size="sm"
            onClick={() => {
              setDraft("");
              setSavedNotice(false);
              void setPreferredExternalEditor(null);
            }}
          >
            {t("settings.general.externalEditor.clearAction")}
          </Button>
        )}
      </div>

      {savedNotice && (
        <p
          role="status"
          className="inline-flex items-center gap-1.5 text-xs text-success"
        >
          <Check className="size-3.5 shrink-0" />
          <span>{t("settings.general.externalEditor.savedNotice")}</span>
        </p>
      )}
    </FormField>
  );
}

// Renders the General settings section (language, proxy, external editor, tray, terminal shell, worktrees).
export function GeneralSettingsSection() {
  const { t } = useTranslation();
  const settings = useSettingsStore((state) => state.settings);
  const hostInfo = useSettingsStore((state) => state.hostInfo);
  const setLanguage = useSettingsStore((state) => state.setLanguage);
  const setCloseToTray = useSettingsStore((state) => state.setCloseToTray);

  return (
    <>
      <div className="flex flex-col gap-1.5">
        <h1 className="text-xl font-semibold tracking-tight text-foreground">
          {t("settings.generalTitle")}
        </h1>
        <p className="text-sm text-muted-foreground">
          {t("settings.generalDescription")}
        </p>
      </div>

      <div className="flex flex-col divide-y divide-border-subtle rounded-xl border border-border-subtle bg-panel">
        <FormField
          orientation="horizontal"
          className="flex-wrap items-center justify-between gap-4 px-5 py-4 has-[>[data-slot=field-content]]:items-center"
        >
          <FieldContent>
            <FormFieldTitle>{t("settings.languageLabel")}</FormFieldTitle>
            <FormFieldDescription>
              {t("settings.languageHint")}
            </FormFieldDescription>
          </FieldContent>

          <SettingsSelectDropdown
            ariaLabel={t("settings.languageLabel")}
            value={settings.language}
            options={LANGUAGE_OPTIONS}
            onSelect={(next) => void setLanguage(next)}
          />
        </FormField>

        {hostInfo.platform !== "macos" && (
          <FormField
            orientation="horizontal"
            data-testid="close-to-tray-setting-row"
            className="flex-wrap items-center justify-between gap-4 px-5 py-4 has-[>[data-slot=field-content]]:items-center"
          >
            <FieldContent>
              <FormFieldTitle>
                {t("settings.general.closeToTray.label")}
              </FormFieldTitle>
              <FormFieldDescription>
                {t("settings.general.closeToTray.description")}
              </FormFieldDescription>
            </FieldContent>

            <ToggleSwitch
              checked={settings.closeToTray}
              onCheckedChange={(checked) => void setCloseToTray(checked)}
              ariaLabel={t("settings.general.closeToTray.label")}
              testId="close-to-tray-toggle"
            />
          </FormField>
        )}

        <OutboundProxySettingRow />
        <ExternalEditorSettingRow />
        <TerminalShellSettingRow />
        <WorktreesDirectorySettingRow />
      </div>
    </>
  );
}

export interface SettingsViewProps {
  section?: SettingsSection;
  providersSlot?: ReactNode;
  extensionsMcpSlot?: ReactNode;
  extensionsRulesSkillsSlot?: ReactNode;
  usageSlot?: ReactNode;
  onRestoreArchivedThread?: (threadId: string) => Promise<unknown>;
  onDeleteArchivedThread?: (
    thread: Thread,
    options?: DeleteThreadOptions,
  ) => Promise<boolean>;
  onDeleteArchivedThreads?: (threadIds: string[]) => Promise<boolean>;
  renderArchivedThreadActions?: (
    thread: Thread,
    options: { busy: boolean },
  ) => ReactNode;
}

// Right-hand settings canvas rendering the currently selected section and dropdown controls.
export function SettingsView({
  section: sectionOverride,
  providersSlot,
  extensionsMcpSlot,
  extensionsRulesSkillsSlot,
  usageSlot,
  onRestoreArchivedThread,
  onDeleteArchivedThread,
  onDeleteArchivedThreads,
  renderArchivedThreadActions,
}: SettingsViewProps) {
  const { t } = useTranslation();
  const storeSection = useNavigationStore((state) => state.settingsSection);
  const section = sectionOverride ?? storeSection;
  const settings = useSettingsStore((state) => state.settings);
  const hostInfo = useSettingsStore((state) => state.hostInfo);
  const setTheme = useSettingsStore((state) => state.setTheme);
  const adjustUiZoom = useSettingsStore((state) => state.adjustUiZoom);
  const resetUiZoom = useSettingsStore((state) => state.resetUiZoom);
  const setDiagnosticBundleOpen = useDialogStore(
    (state) => state.setDiagnosticBundleOpen,
  );

  if (section === "providers") {
    return (
      <div
        data-testid="settings-providers-section"
        className="flex min-h-0 flex-1 flex-col overflow-hidden"
      >
        {providersSlot}
      </div>
    );
  }

  return (
    <div className="min-h-0 flex-1 overflow-y-auto px-10 pt-4 pb-12">
      <div
        className={cn(
          "mx-auto flex w-full flex-col gap-6",
          section === "usage" ? "max-w-5xl" : "max-w-3xl",
        )}
      >
        {section === "general" && <GeneralSettingsSection />}

        {section === "appearance" && (
          <>
            <div className="flex flex-col gap-1.5">
              <h1 className="text-xl font-semibold tracking-tight text-foreground">
                {t("settings.appearanceTitle")}
              </h1>
              <p className="text-sm text-muted-foreground">
                {t("settings.appearanceDescription")}
              </p>
            </div>

            <div className="flex flex-col divide-y divide-border-subtle rounded-xl border border-border-subtle bg-panel">
              <FormField
                orientation="horizontal"
                className="flex-wrap items-center justify-between gap-4 px-5 py-4 has-[>[data-slot=field-content]]:items-center"
              >
                <FieldContent>
                  <FormFieldTitle>{t("settings.themeLabel")}</FormFieldTitle>
                  <FormFieldDescription>
                    {t("settings.themeHint")}
                  </FormFieldDescription>
                </FieldContent>

                <SettingsSelectDropdown
                  ariaLabel={t("settings.themeLabel")}
                  value={settings.theme}
                  options={THEME_OPTIONS}
                  onSelect={(next) => void setTheme(next)}
                />
              </FormField>

              <FormField
                orientation="horizontal"
                data-testid="ui-zoom-setting-row"
                className="flex-wrap items-center justify-between gap-4 px-5 py-4 has-[>[data-slot=field-content]]:items-center"
              >
                <FieldContent>
                  <FormFieldTitle>{t("settings.uiZoomLabel")}</FormFieldTitle>
                  <FormFieldDescription>
                    {t("settings.uiZoomHint")}
                  </FormFieldDescription>
                </FieldContent>

                <div className="flex items-center gap-1.5">
                  <Button
                    type="button"
                    variant="outline"
                    size="icon-sm"
                    aria-label={t("settings.uiZoomDecreaseAria")}
                    data-testid="ui-zoom-decrease-button"
                    disabled={settings.uiZoomPercent <= MIN_UI_ZOOM_PERCENT}
                    onClick={() => void adjustUiZoom(-10)}
                  >
                    <Minus />
                  </Button>
                  <span
                    data-testid="ui-zoom-value"
                    className="min-w-14 text-center font-mono text-sm tabular-nums text-foreground"
                  >
                    {settings.uiZoomPercent}%
                  </span>
                  <Button
                    type="button"
                    variant="outline"
                    size="icon-sm"
                    aria-label={t("settings.uiZoomIncreaseAria")}
                    data-testid="ui-zoom-increase-button"
                    disabled={settings.uiZoomPercent >= MAX_UI_ZOOM_PERCENT}
                    onClick={() => void adjustUiZoom(10)}
                  >
                    <Plus />
                  </Button>
                  {settings.uiZoomPercent !== DEFAULT_UI_ZOOM_PERCENT && (
                    <Button
                      type="button"
                      variant="ghost"
                      size="sm"
                      data-testid="ui-zoom-reset-button"
                      onClick={() => void resetUiZoom()}
                    >
                      <RotateCcw data-icon="inline-start" />
                      {t("settings.uiZoomReset")}
                    </Button>
                  )}
                </div>
              </FormField>
            </div>
          </>
        )}

        {section === "shortcuts" && (
          <>
            <div className="flex flex-col gap-1.5">
              <h1 className="text-xl font-semibold tracking-tight text-foreground">
                {t("settings.shortcutsTitle")}
              </h1>
              <p className="text-sm text-muted-foreground">
                {t("settings.shortcutsDescription")}
              </p>
            </div>

            <div className="flex flex-col divide-y divide-border-subtle rounded-xl border border-border-subtle bg-panel">
              {APP_SHORTCUTS.map((spec) => (
                <div
                  key={spec.id}
                  className="flex items-center justify-between gap-4 px-5 py-3.5"
                >
                  <span className="text-base text-foreground">
                    {t(spec.labelKey)}
                  </span>
                  <div className="flex items-center gap-1">
                    {formatShortcutKeys(spec, hostInfo.platform).map((key) => (
                      <ShortcutKbd key={key}>{key}</ShortcutKbd>
                    ))}
                  </div>
                </div>
              ))}
            </div>
          </>
        )}

        {section === "extensions-mcp" && extensionsMcpSlot}

        {section === "extensions-rules-skills" && extensionsRulesSkillsSlot}

        {section === "usage" && usageSlot}

        {section === "archive" && (
          <ArchiveManagementSection
            onRestoreThread={onRestoreArchivedThread}
            onDeleteThread={onDeleteArchivedThread}
            onDeleteArchivedThreads={onDeleteArchivedThreads}
            renderThreadExtraActions={renderArchivedThreadActions}
          />
        )}

        {section === "data-storage" && <DataStorageSection />}

        {section === "about" && (
          <AboutSettingsSection
            diagnosticActionsSlot={
              <Button
                type="button"
                size="sm"
                data-testid="about-export-diagnostic-bundle-button"
                onClick={() => setDiagnosticBundleOpen(true)}
              >
                <FileArchive data-icon="inline-start" />
                {t("settings.exportDiagnosticBundle")}
              </Button>
            }
          />
        )}
      </div>
    </div>
  );
}
