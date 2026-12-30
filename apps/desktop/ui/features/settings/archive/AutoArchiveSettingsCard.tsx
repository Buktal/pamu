/**
 * Flat Settings card controlling background auto-archive preferences.
 * Keeps the retention period dropdown enabled while auto-archive is off so users can configure
 * the threshold before turning scanning on.
 */
import {
  AUTO_ARCHIVE_ALLOWED_DAYS,
  MAX_AUTO_ARCHIVE_AFTER_DAYS,
  MIN_AUTO_ARCHIVE_AFTER_DAYS,
} from "@pamu/contracts";
import { useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { AppSelect } from "@/components/FormField";
import {
  matchesSettingsRowSearch,
  SettingsCard,
  SettingsRow,
} from "@/components/SettingsLayout";
import { ToggleSwitch } from "@/components/ToggleSwitch";
import { Input } from "@/components/ui/input";
import { isImeComposing } from "@/lib/shortcuts";
import {
  type AutoArchiveRetentionDays,
  isAutoArchiveRetentionDays,
  useNavigationStore,
  useSettingsStore,
} from "@/state";
import {
  commitAutoArchiveCustomDays,
  handleAutoArchiveCustomDaysKeyDown,
} from "./archiveUtils";

export interface AutoArchiveSettingsCardViewProps {
  autoArchiveEnabled: boolean;
  autoArchiveAfterDays: number;
  searchQuery: string;
  onToggleEnabled: (enabled: boolean) => void;
  onSelectDays: (days: AutoArchiveRetentionDays) => void;
}

// Stateless flat SettingsCard for auto-archive toggle, presets (3..90d), and custom days (1..365d).
export function AutoArchiveSettingsCardView({
  autoArchiveEnabled,
  autoArchiveAfterDays,
  searchQuery,
  onToggleEnabled,
  onSelectDays,
}: AutoArchiveSettingsCardViewProps) {
  const { t } = useTranslation();
  const skipNextBlurCommitRef = useRef(false);
  const [customDaysDraft, setCustomDaysDraft] = useState(
    String(autoArchiveAfterDays),
  );
  useEffect(() => {
    setCustomDaysDraft(String(autoArchiveAfterDays));
  }, [autoArchiveAfterDays]);

  const isPreset = (AUTO_ARCHIVE_ALLOWED_DAYS as readonly number[]).includes(
    autoArchiveAfterDays,
  );
  const dayOptions = useMemo(
    () =>
      AUTO_ARCHIVE_ALLOWED_DAYS.map((days) => ({
        value: String(days),
        label: t("archive.retentionOptionDays", { count: days }),
        testId: `archive-auto-archive-days-${days}`,
      })),
    [t],
  );

  const commitCustomDays = () => {
    commitAutoArchiveCustomDays({
      draft: customDaysDraft,
      currentDays: autoArchiveAfterDays,
      skipFlag: skipNextBlurCommitRef,
      onSelectDays,
      onResetDraft: setCustomDaysDraft,
    });
  };

  return (
    <SettingsCard testId="archive-auto-archive-card">
      <SettingsRow
        testId="auto-archive-enabled-row"
        label={t("archive.autoArchiveLabel")}
        description={t("archive.autoArchiveDescription")}
        controlWidth="auto"
        highlighted={matchesSettingsRowSearch(searchQuery, [
          t("archive.autoArchiveLabel"),
          "auto",
          "auto-archive",
          "archive",
          "自动归档",
          "自动",
          "归档",
        ])}
        control={
          <ToggleSwitch
            checked={autoArchiveEnabled}
            onCheckedChange={onToggleEnabled}
            ariaLabel={t("archive.autoArchiveLabel")}
            testId="archive-auto-archive-switch"
          />
        }
      />
      <SettingsRow
        testId="auto-archive-days-row"
        label={t("archive.retentionLabel")}
        description={t("archive.retentionDescription")}
        controlWidth="auto"
        highlighted={matchesSettingsRowSearch(searchQuery, [
          t("archive.retentionLabel"),
          "retention",
          "days",
          "auto-archive",
          "保留时长",
          "天数",
          "自动归档",
        ])}
        control={
          <div className="flex items-center gap-2">
            <AppSelect
              value={isPreset ? String(autoArchiveAfterDays) : ""}
              onValueChange={(next) => {
                const parsed = Number(next);
                if (isAutoArchiveRetentionDays(parsed)) {
                  onSelectDays(parsed);
                }
              }}
              options={dayOptions}
              placeholder={t("archive.customRetentionPlaceholder")}
              ariaLabel={t("archive.retentionLabel")}
              testId="archive-auto-archive-days"
              triggerClassName="w-36"
            />
            <Input
              type="number"
              min={MIN_AUTO_ARCHIVE_AFTER_DAYS}
              max={MAX_AUTO_ARCHIVE_AFTER_DAYS}
              aria-label={t("archive.customRetentionLabel")}
              data-testid="archive-auto-archive-custom-days"
              value={customDaysDraft}
              onChange={(event) => setCustomDaysDraft(event.target.value)}
              onBlur={commitCustomDays}
              onKeyDown={(event) => {
                if (isImeComposing(event.nativeEvent)) return;
                handleAutoArchiveCustomDaysKeyDown({
                  event: event.nativeEvent,
                  currentDays: autoArchiveAfterDays,
                  skipFlag: skipNextBlurCommitRef,
                  onResetDraft: setCustomDaysDraft,
                  onBlur: () => event.currentTarget.blur(),
                  onPreventDefault: () => event.preventDefault(),
                  onStopPropagation: () => event.stopPropagation(),
                });
              }}
              className="h-8 w-20 bg-input text-right font-mono text-sm tabular-nums"
            />
          </div>
        }
      />
    </SettingsCard>
  );
}

// Store-connected auto-archive preferences card mounted at the top of Archive Management.
export function AutoArchiveSettingsCard() {
  const settingsSearch = useNavigationStore((state) => state.settingsSearch);
  const autoArchiveEnabled = useSettingsStore(
    (state) => state.settings.autoArchiveEnabled,
  );
  const autoArchiveAfterDays = useSettingsStore(
    (state) => state.settings.autoArchiveAfterDays,
  );
  const setAutoArchiveEnabled = useSettingsStore(
    (state) => state.setAutoArchiveEnabled,
  );
  const setAutoArchiveAfterDays = useSettingsStore(
    (state) => state.setAutoArchiveAfterDays,
  );

  return (
    <AutoArchiveSettingsCardView
      autoArchiveEnabled={autoArchiveEnabled}
      autoArchiveAfterDays={autoArchiveAfterDays}
      searchQuery={settingsSearch}
      onToggleEnabled={(enabled) => void setAutoArchiveEnabled(enabled)}
      onSelectDays={(days) => void setAutoArchiveAfterDays(days)}
    />
  );
}
