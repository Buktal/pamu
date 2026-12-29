/**
 * Searchable timezone selector popover for scheduled tasks.
 * Displays `UTC±HH:MM · Name (System)` on the closed trigger and opens a searchable list
 * pinned with the host system timezone and `UTC+00:00` above all IANA timezone groups.
 */

import { cn } from "cn";
import { Check, ChevronDown, Search, X } from "lucide-react";
import { useCallback } from "react";
import { useTranslation } from "react-i18next";
import { Pressable } from "@/components/Button";
import {
  AppInputGroup,
  AppInputGroupInput,
  InputGroupAddon,
  InputGroupButton,
} from "@/components/FormField";
import { AppPopoverContent } from "@/components/Overlays";
import { Popover, PopoverTrigger } from "@/components/ui/popover";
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
  selected,
  highlighted,
  activeRef,
  onHover,
  onSelect,
}: {
  option: TimezonePickerOption;
  selected: boolean;
  highlighted: boolean;
  activeRef?: React.Ref<HTMLButtonElement>;
  onHover: () => void;
  onSelect: () => void;
}) {
  return (
    <Pressable
      ref={activeRef}
      type="button"
      role="option"
      aria-selected={selected}
      title={option.title}
      data-testid={`schedule-timezone-option-${option.value}`}
      onMouseEnter={onHover}
      onClick={onSelect}
      className={cn(
        "flex min-h-8 w-full cursor-pointer items-center justify-between gap-2 rounded-lg px-2.5 py-1 text-left text-base text-popover-foreground transition-colors outline-none select-none focus-visible:ring-2 focus-visible:ring-ring",
        highlighted ? "bg-menu-hover text-foreground" : "hover:bg-menu-hover",
      )}
    >
      <span className="truncate">{option.label}</span>
      {selected && <Check className="size-4 shrink-0 text-foreground" />}
    </Pressable>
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
  const showDivider =
    picker.query.trim().length === 0 &&
    picker.filtered.pinned.length > 0 &&
    picker.filtered.zones.length > 0;
  const pinnedCount = picker.filtered.pinned.length;

  return (
    <Popover open={picker.open} onOpenChange={picker.handleOpenChange}>
      <PopoverTrigger
        render={
          <Pressable
            type="button"
            disabled={disabled}
            aria-label={t("schedules.timezoneLabel")}
            data-testid="schedule-timezone-select"
            className="flex h-8 w-full max-w-full min-w-0 cursor-pointer items-center justify-between gap-2 rounded-lg border border-input-border bg-input px-3 text-base font-normal whitespace-nowrap text-foreground transition-colors outline-none hover:border-input-border-hover focus-visible:border-ring focus-visible:ring-3 focus-visible:ring-ring/50 disabled:cursor-not-allowed disabled:opacity-50 sm:w-72"
          />
        }
      >
        <span className="truncate">{picker.triggerLabel}</span>
        <ChevronDown className="size-3.5 shrink-0 text-subtle-foreground" />
      </PopoverTrigger>

      <AppPopoverContent
        align="end"
        side="bottom"
        sideOffset={6}
        data-testid="schedule-timezone-popover"
        className="w-80 overflow-hidden rounded-xl border border-border bg-menu p-0 shadow-md"
      >
        <div className="border-b border-border-subtle p-1.5">
          <AppInputGroup className="h-8 rounded-lg">
            <InputGroupAddon align="inline-start">
              <Search
                aria-hidden="true"
                className="size-3.5 text-subtle-foreground"
              />
            </InputGroupAddon>
            <AppInputGroupInput
              ref={picker.inputRef}
              type="text"
              role="searchbox"
              spellCheck={false}
              autoComplete="off"
              value={picker.query}
              data-testid="schedule-timezone-search-input"
              aria-label={t("schedules.timezoneSearchPlaceholder")}
              placeholder={t("schedules.timezoneSearchPlaceholder")}
              onChange={(event) =>
                picker.handleSearchChange(event.target.value)
              }
              onKeyDown={picker.handleKeyDown}
              className="text-sm"
            />
            {picker.query.length > 0 && (
              <InputGroupAddon align="inline-end">
                <InputGroupButton
                  size="icon-xs"
                  aria-label={t("sidebar.clearSearch")}
                  onClick={() => {
                    picker.handleSearchChange("");
                    picker.inputRef.current?.focus();
                  }}
                >
                  <X className="size-3" />
                </InputGroupButton>
              </InputGroupAddon>
            )}
          </AppInputGroup>
        </div>

        <div
          role="listbox"
          aria-label={t("schedules.timezoneLabel")}
          className="flex max-h-72 flex-col gap-0.5 overflow-y-auto p-1"
        >
          {picker.filtered.flat.length === 0 ? (
            <div className="px-2.5 py-2 text-sm text-subtle-foreground">
              {t("schedules.timezoneNoMatches")}
            </div>
          ) : (
            <>
              {picker.filtered.pinned.map((opt, idx) => (
                <TimezoneOptionRow
                  key={opt.value}
                  option={opt}
                  selected={picker.selectedValue === opt.value}
                  highlighted={picker.clampedIndex === idx}
                  activeRef={
                    picker.clampedIndex === idx
                      ? picker.activeOptionRef
                      : undefined
                  }
                  onHover={() => picker.setActiveIndex(idx)}
                  onSelect={() => picker.handleSelect(opt.value)}
                />
              ))}
              {showDivider && (
                <hr className="my-1 border-0 border-t border-border-subtle" />
              )}
              {picker.filtered.zones.map((opt, zoneIdx) => {
                const flatIdx = pinnedCount + zoneIdx;
                return (
                  <TimezoneOptionRow
                    key={opt.value}
                    option={opt}
                    selected={picker.selectedValue === opt.value}
                    highlighted={picker.clampedIndex === flatIdx}
                    activeRef={
                      picker.clampedIndex === flatIdx
                        ? picker.activeOptionRef
                        : undefined
                    }
                    onHover={() => picker.setActiveIndex(flatIdx)}
                    onSelect={() => picker.handleSelect(opt.value)}
                  />
                );
              })}
            </>
          )}
        </div>
      </AppPopoverContent>
    </Popover>
  );
}
