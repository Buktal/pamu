/**
 * Renders the active settings section inside the floating main canvas,
 * paired with SettingsSidebar on the left.
 */

import type { DeleteThreadOptions, Thread } from "@pamu/contracts";
import { FileArchive } from "lucide-react";
import type { ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/Button";
import { ConfirmDialog } from "@/components/ConfirmDialog";
import { SettingsPageContainer } from "@/components/SettingsLayout";
import { AppearanceSettingsSection } from "@/features/settings/appearance";
import { ArchiveManagementSection } from "@/features/settings/archive";
import { GeneralSettingsSection } from "@/features/settings/general";
import { PermissionsSettingsSection } from "@/features/settings/permissions";
import { DataStorageSection } from "@/features/settings/storage";
import {
  type SettingsSection,
  useDialogStore,
  useNavigationStore,
} from "@/state";
import { AboutSettingsSection } from "./AboutSettingsSection";
import { ShortcutsSettingsSection } from "./ShortcutsSettingsSection";

export interface SettingsViewProps {
  section?: SettingsSection;
  providersSlot?: ReactNode;
  extensionsMcpSlot?: ReactNode;
  extensionsSkillsSlot?: ReactNode;
  extensionsRulesSlot?: ReactNode;
  usageSlot?: ReactNode;
  onImportNativeSessions?: () => void;
  onRestoreArchivedThread?: (threadId: string) => Promise<unknown>;
  onDeleteArchivedThread?: (
    thread: Thread,
    options?: DeleteThreadOptions,
  ) => Promise<boolean>;
  onDeleteArchivedThreads?: (threadIds: string[]) => Promise<boolean>;
}

// Shared warning dialog confirming discard of unsaved Settings edits before completing navigation.
function SettingsDiscardChangesDialog() {
  const { t } = useTranslation();
  const pendingNavigation = useNavigationStore(
    (state) => state.pendingSettingsNavigation,
  );
  const confirmPendingNavigation = useNavigationStore(
    (state) => state.confirmPendingSettingsNavigation,
  );
  const cancelPendingNavigation = useNavigationStore(
    (state) => state.cancelPendingSettingsNavigation,
  );

  return (
    <ConfirmDialog
      open={pendingNavigation !== null}
      onOpenChange={(open) => {
        if (!open) cancelPendingNavigation();
      }}
      tone="warning"
      contentTestId="settings-discard-changes-dialog"
      title={t("settings.discardChangesTitle")}
      description={t("settings.discardChangesDescription")}
      footer={
        <>
          <Button
            type="button"
            variant="outline"
            size="default"
            data-testid="settings-discard-changes-cancel"
            onClick={cancelPendingNavigation}
          >
            {t("settings.keepEditingAction")}
          </Button>
          <Button
            type="button"
            variant="default"
            size="default"
            data-testid="settings-discard-changes-confirm"
            onClick={confirmPendingNavigation}
          >
            {t("settings.discardChangesConfirm")}
          </Button>
        </>
      }
    />
  );
}

// Right-hand settings canvas rendering the currently selected section.
export function SettingsView({
  section: sectionOverride,
  providersSlot,
  extensionsMcpSlot,
  extensionsSkillsSlot,
  extensionsRulesSlot,
  usageSlot,
  onImportNativeSessions,
  onRestoreArchivedThread,
  onDeleteArchivedThread,
  onDeleteArchivedThreads,
}: SettingsViewProps) {
  const { t } = useTranslation();
  const storeSection = useNavigationStore((state) => state.settingsSection);
  const section = sectionOverride ?? storeSection;
  const setDiagnosticBundleOpen = useDialogStore(
    (state) => state.setDiagnosticBundleOpen,
  );

  if (section === "providers") {
    return (
      <>
        <div
          data-testid="settings-providers-section"
          className="flex min-h-0 flex-1 flex-col overflow-hidden"
        >
          {providersSlot}
        </div>
        <SettingsDiscardChangesDialog />
      </>
    );
  }

  return (
    <>
      <div className="min-h-0 flex-1 overflow-x-hidden overflow-y-auto overscroll-x-none px-4 pt-4 pb-10 [scrollbar-gutter:stable] lg:px-8">
        <SettingsPageContainer className="gap-6">
          {section === "general" && <GeneralSettingsSection />}

          {section === "appearance" && <AppearanceSettingsSection />}

          {section === "shortcuts" && <ShortcutsSettingsSection />}

          {section === "extensions-mcp" && extensionsMcpSlot}

          {section === "extensions-skills" && extensionsSkillsSlot}

          {section === "extensions-rules" && extensionsRulesSlot}

          {section === "permissions" && <PermissionsSettingsSection />}

          {section === "usage" && usageSlot}

          {section === "archive" && (
            <ArchiveManagementSection
              onRestoreThread={onRestoreArchivedThread}
              onDeleteThread={onDeleteArchivedThread}
              onDeleteArchivedThreads={onDeleteArchivedThreads}
            />
          )}

          {section === "data-storage" && (
            <DataStorageSection
              onImportNativeSessions={onImportNativeSessions}
            />
          )}

          {section === "about" && (
            <AboutSettingsSection
              diagnosticActionsSlot={
                <Button
                  type="button"
                  variant="outline"
                  size="lg"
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
      <SettingsDiscardChangesDialog />
    </>
  );
}
