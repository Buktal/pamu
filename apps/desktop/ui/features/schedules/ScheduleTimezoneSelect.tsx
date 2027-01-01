/**
 * Searchable timezone selector popover for scheduled tasks.
 * Displays `UTC±HH:MM · Name (System)` on the closed trigger and opens a searchable list
 * pinned with the host system timezone and `UTC+00:00` above all IANA timezone groups.
 */

import { cn } from "cn";
import { Check, ChevronDown } from "lucide-react";
import { useCallback } from "react";
import { useTranslation } from "react-i18next";
import { Pressable } from "@/components/Button";
import {
  SearchableComboboxOption,
  SearchableComboboxPanel,
  SearchableComboboxPopover,
  type UseSearchableComboboxAriaResult,
} from "@/components/searchable-combobox";
import {
  type TimezonePickerOption,
  useScheduleTimezonePicker,
} from "./scheduleTimezones";

export interface ScheduleTimezoneSelectProps {
  timezone: string | null;
  disabled?: boolean;
  onChangeTimezone: (next: string | null) => void;
}

// Renders one selectable timezone row inside the timezone popover listbox.
function TimezoneOptionRow({
  option,
  optionProps,
  selected,
  highlighted,
  activeRef,
  onHover,
  onSelect,
}: {
  option: TimezonePickerOption;
  optionProps: ReturnType<UseSearchableComboboxAriaResult["getOptionProps"]>;
  selected: boolean;
  highlighted: boolean;
  activeRef?: React.Ref<HTMLButtonElement>;
  onHover: () => void;
  onSelect: () => void;
}) {
  return (
    <SearchableComboboxOption
      optionProps={optionProps}
      optionRef={activeRef}
      highlighted={highlighted}
      title={option.title}
      data-testid={`schedule-timezone-option-${option.value}`}
      onMouseEnter={onHover}
      onClick={onSelect}
      className={cn(
        "py-1 text-popover-foreground",
        highlighted && "text-foreground",
      )}
    >
      <span className="truncate">{option.label}</span>
      {selected && <Check className="size-4 shrink-0 text-foreground" />}
    </SearchableComboboxOption>
  );
}

// Renders pinned and full IANA timezone options inside semantic `<fieldset>` group containers.
function TimezoneOptionGroups({
  query,
  selectedValue,
  pinned,
  zones,
  clampedIndex,
  aria,
  activeOptionRef,
  onHoverIndex,
  onSelectTimezone,
}: {
  query: string;
  selectedValue: string;
  pinned: readonly TimezonePickerOption[];
  zones: readonly TimezonePickerOption[];
  clampedIndex: number;
  aria: UseSearchableComboboxAriaResult;
  activeOptionRef?: React.Ref<HTMLButtonElement>;
  onHoverIndex: (index: number) => void;
  onSelectTimezone: (value: string) => void;
}) {
  const pinnedCount = pinned.length;
  const showGroupDivider =
    query.trim().length === 0 && pinnedCount > 0 && zones.length > 0;

  return (
    <>
      {pinnedCount > 0 && (
        <fieldset className="m-0 flex min-w-0 flex-col gap-0.5 border-0 p-0">
          {pinned.map((opt, idx) => {
            const isSelected = selectedValue === opt.value;
            return (
              <TimezoneOptionRow
                key={opt.value}
                option={opt}
                optionProps={aria.getOptionProps(idx, isSelected)}
                selected={isSelected}
                highlighted={clampedIndex === idx}
                activeRef={clampedIndex === idx ? activeOptionRef : undefined}
                onHover={() => onHoverIndex(idx)}
                onSelect={() => onSelectTimezone(opt.value)}
              />
            );
          })}
        </fieldset>
      )}
      {zones.length > 0 && (
        <fieldset
          className={cn(
            "m-0 flex min-w-0 flex-col gap-0.5 border-0 p-0",
            showGroupDivider && "mt-1 border-t border-border-subtle pt-1",
          )}
        >
          {zones.map((opt, zoneIdx) => {
            const flatIdx = pinnedCount + zoneIdx;
            const isSelected = selectedValue === opt.value;
            return (
              <TimezoneOptionRow
                key={opt.value}
                option={opt}
                optionProps={aria.getOptionProps(flatIdx, isSelected)}
                selected={isSelected}
                highlighted={clampedIndex === flatIdx}
                activeRef={
                  clampedIndex === flatIdx ? activeOptionRef : undefined
                }
                onHover={() => onHoverIndex(flatIdx)}
                onSelect={() => onSelectTimezone(opt.value)}
              />
            );
          })}
        </fieldset>
      )}
    </>
  );
}

export interface ScheduleTimezonePopoverContentProps {
  query: string;
  selectedValue: string;
  pinned: readonly TimezonePickerOption[];
  zones: readonly TimezonePickerOption[];
  clampedIndex: number;
  aria: UseSearchableComboboxAriaResult;
  inputRef?: React.Ref<HTMLInputElement>;
  activeOptionRef?: React.Ref<HTMLButtonElement>;
  onSearchChange: (nextQuery: string) => void;
  onClearSearch: () => void;
  onKeyDown: React.KeyboardEventHandler<HTMLInputElement>;
  onCompositionStart?: React.CompositionEventHandler<HTMLInputElement>;
  onCompositionEnd?: React.CompositionEventHandler<HTMLInputElement>;
  onHoverIndex: (index: number) => void;
  onSelectTimezone: (value: string) => void;
}

// Renders the unportaled timezone combobox body with semantic `<fieldset>` option groups.
export function ScheduleTimezonePopoverContent({
  query,
  selectedValue,
  pinned,
  zones,
  clampedIndex,
  aria,
  inputRef,
  activeOptionRef,
  onSearchChange,
  onClearSearch,
  onKeyDown,
  onCompositionStart,
  onCompositionEnd,
  onHoverIndex,
  onSelectTimezone,
}: ScheduleTimezonePopoverContentProps) {
  const { t } = useTranslation();

  return (
    <SearchableComboboxPanel
      query={query}
      itemCount={pinned.length + zones.length}
      searchLabel={t("schedules.timezoneSearchPlaceholder")}
      searchPlaceholder={t("schedules.timezoneSearchPlaceholder")}
      searchInputTestId="schedule-timezone-search-input"
      clearSearchLabel={t("sidebar.clearSearch")}
      listboxLabel={t("schedules.timezoneLabel")}
      listboxClassName="max-h-72"
      inputRef={inputRef}
      inputAriaProps={aria.inputAriaProps}
      listboxAriaProps={aria.listboxAriaProps}
      onSearchChange={onSearchChange}
      onClearSearch={onClearSearch}
      onKeyDown={onKeyDown}
      onCompositionStart={onCompositionStart}
      onCompositionEnd={onCompositionEnd}
      emptyState={
        <div className="px-2.5 py-2 text-sm text-subtle-foreground">
          {t("schedules.timezoneNoMatches")}
        </div>
      }
    >
      <TimezoneOptionGroups
        query={query}
        selectedValue={selectedValue}
        pinned={pinned}
        zones={zones}
        clampedIndex={clampedIndex}
        aria={aria}
        activeOptionRef={activeOptionRef}
        onHoverIndex={onHoverIndex}
        onSelectTimezone={onSelectTimezone}
      />
    </SearchableComboboxPanel>
  );
}

// Renders the searchable IANA timezone dropdown aligned to `AppSelect` trigger styling.
export function ScheduleTimezoneSelect({
  timezone,
  disabled = false,
  onChangeTimezone,
}: ScheduleTimezoneSelectProps) {
  const { t, i18n } = useTranslation();
  const formatSystem = useCallback(
    (baseLabel: string) =>
      t("schedules.timezoneSystemFormat", { label: baseLabel }),
    [t],
  );
  const picker = useScheduleTimezonePicker({
    timezone,
    locale: i18n.language,
    formatSystem,
    onSelectTimezone: onChangeTimezone,
  });
  const triggerAriaLabel = `${t("schedules.timezoneLabel")}: ${picker.triggerLabel}`;

  return (
    <SearchableComboboxPopover
      open={picker.open}
      onOpenChange={picker.handleOpenChange}
      align="end"
      side="bottom"
      sideOffset={6}
      popoverTestId="schedule-timezone-popover"
      popoverClassName="w-80"
      query={picker.query}
      itemCount={picker.filtered.flat.length}
      searchLabel={t("schedules.timezoneSearchPlaceholder")}
      searchPlaceholder={t("schedules.timezoneSearchPlaceholder")}
      searchInputTestId="schedule-timezone-search-input"
      clearSearchLabel={t("sidebar.clearSearch")}
      listboxLabel={t("schedules.timezoneLabel")}
      listboxClassName="max-h-72"
      inputRef={picker.inputRef}
      inputAriaProps={picker.aria.inputAriaProps}
      listboxAriaProps={picker.aria.listboxAriaProps}
      onSearchChange={picker.handleSearchChange}
      onClearSearch={() => {
        picker.handleSearchChange("");
        picker.inputRef.current?.focus();
      }}
      onKeyDown={picker.handleKeyDown}
      onCompositionStart={picker.handleCompositionStart}
      onCompositionEnd={picker.handleCompositionEnd}
      trigger={
        <Pressable
          type="button"
          disabled={disabled}
          aria-label={triggerAriaLabel}
          data-testid="schedule-timezone-select"
          className="flex h-8 w-full max-w-full min-w-0 cursor-pointer items-center justify-between gap-2 rounded-lg border border-input-border bg-input px-3 text-base font-normal whitespace-nowrap text-foreground transition-colors outline-none hover:border-input-border-hover focus-visible:border-ring focus-visible:ring-3 focus-visible:ring-ring/50 disabled:cursor-not-allowed disabled:opacity-50 sm:w-72"
        />
      }
      triggerChildren={
        <>
          <span className="truncate">{picker.triggerLabel}</span>
          <ChevronDown className="size-3.5 shrink-0 text-subtle-foreground" />
        </>
      }
      emptyState={
        <div className="px-2.5 py-2 text-sm text-subtle-foreground">
          {t("schedules.timezoneNoMatches")}
        </div>
      }
    >
      <TimezoneOptionGroups
        query={picker.query}
        selectedValue={picker.selectedValue}
        pinned={picker.filtered.pinned}
        zones={picker.filtered.zones}
        clampedIndex={picker.clampedIndex}
        aria={picker.aria}
        activeOptionRef={picker.activeOptionRef}
        onHoverIndex={picker.setActiveIndex}
        onSelectTimezone={picker.handleSelect}
      />
    </SearchableComboboxPopover>
  );
}
