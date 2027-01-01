/**
 * Renders the active settings section inside the floating main canvas,
 * paired with SettingsSidebar on the left.
 */

import type { DeleteThreadOptions, Thread } from "@pamu/contracts";
import type { ReactNode } from "react";
import { SettingsPageContainer } from "@/components/SettingsLayout";
import { AppearanceSettingsSection } from "@/features/settings/appearance";
import { ArchiveManagementSection } from "@/features/settings/archive";
import { GeneralSettingsSection } from "@/features/settings/general";
import { PermissionsSettingsSection } from "@/features/settings/permissions";
import { DataStorageSection } from "@/features/settings/storage";
import { type SettingsSection, useNavigationStore } from "@/state";
import { ShortcutsSettingsSection } from "./ShortcutsSettingsSection";

export interface SettingsViewProps {
  section?: SettingsSection;
  providersSlot?: ReactNode;
  extensionsSlot?: ReactNode;
  usageSlot?: ReactNode;
  onImportNativeSessions?: () => void;
  onRestoreArchivedThread?: (threadId: string) => Promise<unknown>;
  onDeleteArchivedThread?: (
    thread: Thread,
    options?: DeleteThreadOptions,
  ) => Promise<boolean>;
  onDeleteArchivedThreads?: (threadIds: string[]) => Promise<boolean>;
}

// Right-hand settings canvas rendering the currently selected section.
export function SettingsView({
  section: sectionOverride,
  providersSlot,
  extensionsSlot,
  usageSlot,
  onImportNativeSessions,
  onRestoreArchivedThread,
  onDeleteArchivedThread,
  onDeleteArchivedThreads,
}: SettingsViewProps) {
  const storeSection = useNavigationStore((state) => state.settingsSection);
  const section = sectionOverride ?? storeSection;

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
    <div className="min-h-0 flex-1 overflow-x-hidden overflow-y-auto overscroll-x-none px-4 pt-4 pb-10 [scrollbar-gutter:stable] lg:px-8">
      <SettingsPageContainer className="gap-6">
        {section === "general" && <GeneralSettingsSection />}

        {section === "appearance" && <AppearanceSettingsSection />}

        {section === "shortcuts" && <ShortcutsSettingsSection />}

        {section === "extensions" && extensionsSlot}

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
          <DataStorageSection onImportNativeSessions={onImportNativeSessions} />
        )}
      </SettingsPageContainer>
    </div>
  );
}
