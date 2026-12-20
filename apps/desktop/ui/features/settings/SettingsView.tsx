/**
 * Renders the active settings section inside the floating main canvas,
 * paired with SettingsSidebar on the left.
 */

import type {
  DeleteThreadOptions,
  LanguagePreference,
  Thread,
} from "@pamu/contracts";
import { Check, ChevronDown, FileArchive, Save } from "lucide-react";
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
import {
  SettingsCard,
  SettingsPageContainer,
  SettingsPageHeader,
} from "@/components/SettingsLayout";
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
import { AppearanceSettingsSection } from "./AppearanceSettingsSection";
import { ArchiveManagementSection } from "./ArchiveManagementSection";
import { OutboundProxySettingRow } from "./OutboundProxySettingRow";
import { TerminalShellSettingRow } from "./TerminalShellSettingRow";
import { WorktreesDirectorySettingRow } from "./WorktreesDirectorySettingRow";

interface SelectOption<T extends string> {
  value: T;
  labelKey: TranslationKey;
}

const LANGUAGE_OPTIONS: readonly SelectOption<LanguagePreference>[] = [
  { value: "system", labelKey: "settings.languageSystem" },
  { value: "zh-cn", labelKey: "settings.languageZh" },
  { value: "en-us", labelKey: "settings.languageEn" },
];

// Reusable settings dropdown selector with active checkmark.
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

  return (
    <DropdownMenu>
      <DropdownMenuTrigger
        render={
          <Button
            type="button"
            variant="outline"
            aria-label={ariaLabel}
            className="h-8 w-full max-w-[260px] justify-between gap-2 rounded-lg border-input-border bg-input px-3 text-base font-normal hover:border-border-hover"
          />
        }
      >
        <span>{activeOption ? t(activeOption.labelKey) : ""}</span>
        <ChevronDown className="size-4 text-subtle-foreground" />
      </DropdownMenuTrigger>

      <AppDropdownMenuContent
        align="end"
        side="bottom"
        sideOffset={6}
        className="w-[260px] rounded-lg p-1"
      >
        <DropdownMenuGroup>
          {options.map((option) => (
            <AppDropdownMenuItem
              key={option.value}
              onClick={() => onSelect(option.value)}
              className="flex items-center justify-between gap-2 rounded-lg px-2.5 py-2"
            >
              <span>{t(option.labelKey)}</span>
              {option.value === value && (
                <Check className="size-3.5 shrink-0 text-foreground" />
              )}
            </AppDropdownMenuItem>
          ))}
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
      className="gap-2.5 px-4 py-3"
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
      <SettingsPageHeader
        title={t("settings.generalTitle")}
        description={t("settings.generalDescription")}
      />

      <div className="flex flex-col gap-4">
        <SettingsCard>
          <FormField
            orientation="horizontal"
            className="flex-wrap items-center justify-between gap-4 px-4 py-3 has-[>[data-slot=field-content]]:items-center"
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
              className="flex-wrap items-center justify-between gap-4 px-4 py-3 has-[>[data-slot=field-content]]:items-center"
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
        </SettingsCard>

        <SettingsCard>
          <OutboundProxySettingRow />
        </SettingsCard>

        <SettingsCard>
          <ExternalEditorSettingRow />
          <TerminalShellSettingRow />
        </SettingsCard>

        <SettingsCard>
          <WorktreesDirectorySettingRow />
        </SettingsCard>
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
  const hostInfo = useSettingsStore((state) => state.hostInfo);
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
    <div className="min-h-0 flex-1 overflow-y-auto px-4 pt-4 pb-10 [scrollbar-gutter:stable] lg:px-8">
      <SettingsPageContainer>
        {section === "general" && <GeneralSettingsSection />}

        {section === "appearance" && <AppearanceSettingsSection />}

        {section === "shortcuts" && (
          <>
            <SettingsPageHeader
              title={t("settings.shortcutsTitle")}
              description={t("settings.shortcutsDescription")}
            />

            <SettingsCard>
              <div className="grid grid-cols-[minmax(0,1fr)_auto] items-center gap-4 bg-surface px-4 py-2.5 text-sm font-medium text-muted-foreground">
                <span>{t("settings.shortcutColumnAction")}</span>
                <span>{t("settings.shortcutColumnKeys")}</span>
              </div>
              {APP_SHORTCUTS.map((spec) => (
                <div
                  key={spec.id}
                  className="flex items-center justify-between gap-4 px-4 py-3"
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
            </SettingsCard>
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
      </SettingsPageContainer>
    </div>
  );
}
